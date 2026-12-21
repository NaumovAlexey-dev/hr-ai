import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { CandidateRepository, MatchRepository, TextCheckRepository } from '../db/repositories.ts';
import {
  NotFoundError,
  ValidationError,
  type Candidate,
  type Resume,
  type ResumeExtraction,
  type SourceChannel,
} from '../domain/types.ts';
import {
  normaliseTextResume,
  parseResumeFile,
  RESUME_PARSER_VERSION,
  type ParseResumeOutput,
} from '../modules/parsing/index.ts';
import { extractExperienceYears, extractSkills } from '../modules/matching/text.ts';
import { looksLikePersonName } from '../modules/parsing/validate.ts';
import { childLogger } from '../lib/logger.ts';
import { newId } from '../lib/ids.ts';
import { HeuristicTextCheckEngine } from '../modules/textcheck/detector.ts';
import { getConfig } from '../config/env.ts';
import { ResumeAnalysisService, type EnrichmentSummary } from './resumeAnalysisService.ts';
import { deleteResumeFile, readResumeFile, saveResumeFile, verifyFileSignature } from './resumeStorage.ts';
import { JobService } from './jobService.ts';

/**
 * Сценарий «загрузить резюме → получить профиль кандидата».
 *
 * Ключевое архитектурное решение: резюме и кандидат — РАЗНЫЕ сущности.
 * Один кандидат может прислать обновлённое резюме, а одно резюме может быть
 * источником профиля. Поэтому текст резюме хранится отдельно (таблица resumes)
 * с версией парсера и снимком извлечения: при улучшении парсера можно
 * переразобрать старые резюме и сравнить результат.
 */

const log = childLogger({ module: 'candidate-service' });

export interface UploadResumeInput {
  /**
   * Готовый текст резюме. Если передан — файл не требуется: используется, когда
   * HR вставил текст вручную или когда интерфейс демостенда отправляет уже
   * распознанный текст. Сервер в этом случае выполняет тот же пайплайн разбора,
   * что и для PDF (нормализация → извлечение → валидация).
   */
  resumeText?: string | null;
  fileName: string;
  mimeType: string;
  buffer: Uint8Array;
  /** Если передан — резюме привязывается к существующему кандидату (обновление профиля). */
  candidateId?: string | null;
  fullName?: string | null;
  sourceChannel?: SourceChannel;
  age?: number | null;
  recruiterNote?: string | null;
  /**
   * Прогнать разбор через LLM-обогащение (модуль resumeAnalysisService).
   * По умолчанию берётся из конфигурации RESUME_LLM_ENRICH; интерфейс может
   * запросить принудительно.
   */
  enrich?: boolean;
  /**
   * `sync` (по умолчанию) — разобрать сразу в этом же запросе.
   * `queue` — сохранить файл и поставить разбор в очередь, ответив сразу.
   */
  mode?: 'sync' | 'queue';
  /** Переопределить поля, извлечённые парсером (ручная правка HR имеет приоритет). */
  overrides?: {
    fullName?: string;
    experienceYears?: number | null;
    experienceText?: string | null;
    education?: string | null;
    educationLevel?: string | null;
  } | null;
}

/**
 * Результат постановки резюме в очередь: кандидат создан по данным формы,
 * разбор и обогащение выполняются фоновой задачей.
 */
export interface QueuedResumeResult {
  queued: true;
  jobId: string;
  candidate: Candidate;
  resumeId: string;
  fileName: string;
}

export interface UploadResumeResult {
  candidate: Candidate;
  resume: Resume;
  parse: ParseResumeOutput;
  /** Названия навыков, записанных в профиль. */
  skills: string[];
  /** Результат LLM-обогащения, если оно выполнялось (иначе null). */
  enrichment: EnrichmentSummary | null;
}

export class CandidateService {
  private readonly candidates: CandidateRepository;
  private readonly matches: MatchRepository;
  private readonly textChecks: TextCheckRepository;
  private readonly detector = new HeuristicTextCheckEngine();

  private readonly db: Kysely<Database>;
  private readonly analysis: ResumeAnalysisService;
  private readonly jobs: JobService;

  constructor(db: Kysely<Database>) {
    this.db = db;
    this.candidates = new CandidateRepository(db);
    this.matches = new MatchRepository(db);
    this.textChecks = new TextCheckRepository(db);
    this.analysis = new ResumeAnalysisService(db);
    this.jobs = new JobService(db);
  }

  async list(): Promise<Candidate[]> {
    return this.candidates.listWithSkills();
  }

  async get(id: string): Promise<Candidate> {
    const candidate = await this.candidates.findById(id);
    if (!candidate) throw new NotFoundError('candidate', id);
    return candidate;
  }

  async resumeText(candidateId: string): Promise<string> {
    return this.candidates.resumeText(candidateId);
  }

  async findResume(resumeId: string): Promise<Resume> {
    const resume = await this.candidates.findResume(resumeId);
    if (!resume) throw new NotFoundError('resume', resumeId);
    return resume;
  }

  /**
   * Оригинал файла резюме для скачивания.
   *
   * Возвращает содержимое и метаданные; если файла нет в хранилище (например,
   * резюме загружено до появления хранилища или файл удалили вручную), сервис
   * отдаёт понятную ошибку 404 — администратор увидит это в админке как сироту.
   */
  async readResumeOriginal(resumeId: string): Promise<{ content: Buffer; fileName: string; mimeType: string; checksumSha256: string | null }> {
    const resume = await this.findResume(resumeId);
    if (!resume.storagePath) {
      throw new ValidationError('У этого резюме нет сохранённого оригинала: доступен только извлечённый текст', {
        resumeId,
      });
    }
    const content = await readResumeFile(resume.storagePath);
    return {
      content,
      fileName: resume.fileName,
      mimeType: resume.mimeType || 'application/octet-stream',
      checksumSha256: resume.checksumSha256,
    };
  }

  /**
   * Разбор файла без создания кандидата — «предпросмотр» для UI:
   * HR видит, что извлекла система, и может поправить до сохранения.
   */
  async previewResume(input: { fileName: string; mimeType: string; buffer: Uint8Array }): Promise<ParseResumeOutput> {
    return parseResumeFile(input);
  }

  async uploadResume(input: UploadResumeInput): Promise<UploadResumeResult | QueuedResumeResult> {
    if ((input.mode ?? 'sync') === 'queue') {
      return this.storeAndEnqueue(input);
    }
    return this.uploadResumeSync(input);
  }

  /**
   * Быстрый путь: сохранить оригинал и запись резюме, поставить разбор в очередь.
   *
   * Что делается синхронно: проверка размера и формата, запись файла в
   * хранилище, создание карточки кандидата (ФИО и канал отклика из формы) и
   * постановка задачи. Всё остальное — извлечение текста, разбор профиля,
   * навыки, проверка текста, LLM и пересчёт соответствий — выполняет воркер.
   *
   * Почему так: разбор PDF и обращение к модели занимают секунды, а запрос
   * пользователя должен отвечать мгновенно и не бояться таймаута.
   */
  private async storeAndEnqueue(input: UploadResumeInput): Promise<QueuedResumeResult> {
    const fullName = (input.fullName ?? '').trim();
    if (!fullName) {
      throw new ValidationError('Укажите ФИО кандидата: при фоновом разборе его нельзя угадать заранее', {
        fileName: input.fileName,
      });
    }

    // Проверяем сигнатуру ДО постановки в очередь: задача, которая заведомо
    // упадёт, только засоряет журнал и пугает пользователя.
    if (input.buffer.byteLength > 0) {
      const signatureIssue = verifyFileSignature(input.fileName, input.buffer);
      if (signatureIssue) {
        throw new ValidationError(signatureIssue, { fileName: input.fileName });
      }
    }

    const resumeId = newId();
    // Текстовое резюме может прийти вообще без файла — тогда сохранять нечего.
    const stored =
      input.buffer.byteLength > 0 ? await saveResumeFile(resumeId, input.fileName, input.buffer) : null;

    const existing = input.candidateId ? await this.candidates.findById(input.candidateId) : null;

    let candidate: Candidate;
    try {
      if (existing) {
        candidate = await this.candidates.update(existing.id, {
          fullName,
          ...(input.age !== undefined ? { age: input.age } : {}),
          ...(input.sourceChannel !== undefined ? { sourceChannel: input.sourceChannel } : {}),
          ...(input.recruiterNote !== undefined ? { recruiterNote: input.recruiterNote } : {}),
        });
      } else {
        candidate = await this.candidates.create({
          fullName,
          age: input.age ?? null,
          sourceChannel: input.sourceChannel ?? 'other',
          recruiterNote: input.recruiterNote ?? null,
          contacts: { emails: [], phones: [] },
        });
      }
    } catch (error) {
      if (stored) await deleteResumeFile(stored.storagePath);
      throw error;
    }

    let resume: Resume;
    try {
      resume = await this.candidates.saveResume({
        id: resumeId,
        candidateId: candidate.id,
        fileName: input.fileName,
        mimeType: input.mimeType,
        sizeBytes: stored?.sizeBytes ?? input.buffer.byteLength,
        // Текст и снимок разбора появятся после обработки воркером.
        rawText: input.resumeText ?? '',
        pageCount: 0,
        parserVersion: 'pending',
        extraction: emptyExtraction(fullName),
        ocrNeeded: false,
        storagePath: stored?.storagePath ?? null,
        checksumSha256: stored?.checksumSha256 ?? null,
      });
    } catch (error) {
      if (stored) await deleteResumeFile(stored.storagePath);
      throw error;
    }
    await this.candidates.attachResume(candidate.id, resume.id);

    const job = await this.jobs.enqueue('resume_parse', {
      resumeId: resume.id,
      candidateId: candidate.id,
      enrich: input.enrich ?? getConfig().RESUME_LLM_ENRICH,
      // Текст передаём в задаче, чтобы не читать файл, которого может не быть.
      resumeText: input.resumeText ?? null,
      fileName: input.fileName,
      fullName,
    });

    log.info({ candidateId: candidate.id, resumeId: resume.id, jobId: job.id }, 'резюме принято, разбор поставлен в очередь');
    return { queued: true, jobId: job.id, candidate, resumeId: resume.id, fileName: input.fileName };
  }

  /** Синхронный разбор: используется по умолчанию и в тестах. */
  private async uploadResumeSync(input: UploadResumeInput): Promise<UploadResumeResult> {
    const parse = input.resumeText
      ? parseResumeTextDirect(input.resumeText, input.fileName)
      : await parseResumeFile({
          fileName: input.fileName,
          mimeType: input.mimeType,
          buffer: input.buffer,
        });

    if (!parse.rawText.trim()) {
      throw new ValidationError(
        'Из файла не удалось извлечь текст. Если это скан, требуется OCR — загрузите текстовую версию резюме.',
        { fileName: input.fileName, ocrNeeded: parse.ocrNeeded },
      );
    }

    const extraction = parse.extraction;
    const overrides = input.overrides ?? {};
    const fullName = (overrides.fullName ?? input.fullName ?? extraction.fullName ?? '').trim();
    if (!fullName) {
      throw new ValidationError('Не удалось определить ФИО кандидата — укажите его вручную', {
        fileName: input.fileName,
      });
    }

    const experienceYears =
      overrides.experienceYears !== undefined
        ? overrides.experienceYears
        : (extraction.experienceYears ?? extractExperienceYears(parse.rawText).years);
    const education = overrides.education ?? extraction.education;
    const educationLevel = overrides.educationLevel ?? extraction.educationLevel;

    const existing = input.candidateId ? await this.candidates.findById(input.candidateId) : null;

    // Оригинал файла сохраняем в хранилище: HR должен иметь возможность открыть
    // исходный документ, а не только извлечённый текст. Идентификатор резюме
    // генерируется заранее, чтобы имя файла было детерминированным.
    const resumeId = newId();
    let stored: { storagePath: string; sizeBytes: number; checksumSha256: string } | null = null;
    if (input.buffer.byteLength > 0) {
      stored = await saveResumeFile(resumeId, input.fileName, input.buffer);
    }

    let resume: Resume;
    try {
      resume = await this.candidates.saveResume({
        id: resumeId,
        candidateId: existing?.id ?? null,
        fileName: input.fileName,
        mimeType: input.mimeType,
        sizeBytes: stored?.sizeBytes ?? input.buffer.byteLength,
        rawText: parse.rawText,
        pageCount: parse.pageCount,
        parserVersion: parse.parserVersion,
        extraction,
        ocrNeeded: parse.ocrNeeded,
        storagePath: stored?.storagePath ?? null,
        checksumSha256: stored?.checksumSha256 ?? null,
      });
    } catch (error) {
      // Запись в БД не удалась — не оставляем файл-сироту в хранилище.
      if (stored) await deleteResumeFile(stored.storagePath);
      throw error;
    }

    let candidate: Candidate;
    if (existing) {
      await this.candidates.attachResume(existing.id, resume.id);
      candidate = await this.candidates.update(existing.id, {
        fullName,
        // При повторной загрузке имя могло быть извлечено из документа: тогда
        // снимаем прежнюю пометку «не подтверждено».
        nameVerified: looksLikePersonName(fullName),
        experienceYears,
        experienceText: overrides.experienceText ?? extraction.experienceText ?? existing.experienceText,
        education,
        educationLevel,
        ...(input.age !== undefined ? { age: input.age } : {}),
        ...(input.sourceChannel !== undefined ? { sourceChannel: input.sourceChannel } : {}),
        ...(input.recruiterNote !== undefined ? { recruiterNote: input.recruiterNote } : {}),
        contacts: {
          emails: merge(existing.contacts.emails, extraction.emails),
          phones: merge(existing.contacts.phones, extraction.phones),
        },
      });
      // Профиль изменился — прежние расчёты недействительны.
      await this.matches.invalidateCandidate(existing.id);
    } else {
      candidate = await this.candidates.create({
        fullName,
        // Имя подтверждено, только если оно похоже на ФИО. Введённый вручную
        // произвольный текст («вот кандидат кандидатов») помечаем как
        // непроверенный, чтобы интерфейс не показывал его наравне с
        // извлечённым из документа.
        nameVerified: looksLikePersonName(fullName),
        age: input.age ?? extraction.age ?? null,
        sourceChannel: input.sourceChannel ?? 'other',
        experienceText: overrides.experienceText ?? extraction.experienceText,
        experienceYears,
        education,
        educationLevel,
        resumeId: resume.id,
        recruiterNote: input.recruiterNote ?? null,
        contacts: { emails: extraction.emails, phones: extraction.phones },
      });
      await this.candidates.attachResume(candidate.id, resume.id);
    }

    // Аналитическая часть общая с фоновым путём: синхронный и асинхронный
    // разбор обязаны давать одинаковый результат.
    const { skills: skillNames, enrichment } = await this.analyzeAndEnrich(candidate.id, parse, {
      enrich: input.enrich ?? getConfig().RESUME_LLM_ENRICH,
    });

    const refreshed = await this.candidates.findById(candidate.id);
    if (!refreshed) throw new NotFoundError('candidate', candidate.id);

    log.info(
      {
        candidateId: candidate.id,
        fileName: input.fileName,
        pageCount: parse.pageCount,
        skills: skillNames.length,
        ocrNeeded: parse.ocrNeeded,
        warnings: parse.warnings.length,
      },
      'резюме загружено и разобрано',
    );

    return { candidate: refreshed, resume, parse, skills: skillNames, enrichment };
  }

  /**
   * Аналитическая часть обработки резюме: применяется и при синхронной
   * загрузке, и из фоновой задачи. Именно поэтому вынесена в отдельный метод —
   * синхронный и асинхронный пути обязаны давать одинаковый результат.
   *
   * Шаги: навыки → проверка естественности текста → (опционально) LLM-обогащение.
   */
  private async analyzeAndEnrich(
    candidateId: string,
    parse: ParseResumeOutput,
    options: { enrich: boolean; onStage?: (stage: string, progress: number) => Promise<void> | void },
  ): Promise<{ skills: string[]; enrichment: EnrichmentSummary | null }> {
    await options.onStage?.('извлекаем навыки', 45);
    const skillNames = await this.applySkills(candidateId, parse);

    await options.onStage?.('проверяем естественность текста', 60);
    const detection = await this.detector.detect(parse.rawText);
    const candidate = await this.candidates.findById(candidateId);
    await this.textChecks.save({
      candidateId,
      resumeId: candidate?.resumeId ?? null,
      percent: detection.percent,
      verdict: detection.verdict,
      fragments: detection.frags,
      engine: this.detector.name,
    });

    // Обогащение через LLM: дополняет профиль тем, что не нашёл парсер.
    // Ошибка модели не должна ломать обработку — базовый разбор уже готов и
    // сохранён, поэтому сбой фиксируется предупреждением, а не исключением.
    let enrichment: EnrichmentSummary | null = null;
    if (options.enrich) {
      await options.onStage?.('уточняем профиль через ИИ', 75);
      try {
        enrichment = await this.analysis.enrichCandidate(candidateId);
      } catch (error) {
        log.warn(
          { candidateId, err: error instanceof Error ? error.message : String(error) },
          'LLM-обогащение не выполнено — профиль остаётся по результатам парсера',
        );
      }
    }
    return { skills: skillNames, enrichment };
  }

  /**
   * Обрабатывает УЖЕ СОХРАНЁННОЕ резюме: используется фоновым воркером.
   *
   * Вход — идентификаторы из полезной нагрузки задачи. Отдельно принимает
   * `resumeText` для случая, когда резюме вставлено текстом (файла нет).
   */
  async processStoredResume(
    resumeId: string,
    options: {
      enrich: boolean;
      resumeText?: string | null;
      overrides?: UploadResumeInput['overrides'];
      fullName?: string | null;
      onStage?: (stage: string, progress: number) => Promise<void> | void;
    },
  ): Promise<{ candidate: Candidate; parse: ParseResumeOutput; skills: string[]; enrichment: EnrichmentSummary | null }> {
    const resume = await this.candidates.findResume(resumeId);
    if (!resume) throw new NotFoundError('resume', resumeId);
    const candidateId = resume.candidateId;
    if (!candidateId) throw new ValidationError('Резюме не привязано к кандидату', { resumeId });

    await options.onStage?.('извлекаем текст документа', 20);
    let parse: ParseResumeOutput;
    if (options.resumeText) {
      parse = parseResumeTextDirect(options.resumeText, resume.fileName);
    } else if (resume.storagePath) {
      const content = await readResumeFile(resume.storagePath);
      parse = await parseResumeFile({ fileName: resume.fileName, mimeType: resume.mimeType, buffer: new Uint8Array(content) });
    } else {
      throw new ValidationError('Нет ни текста, ни оригинала файла для разбора', { resumeId });
    }

    if (!parse.rawText.trim()) {
      throw new ValidationError(
        'Из файла не удалось извлечь текст. Если это скан, требуется OCR — загрузите текстовую версию резюме.',
        { resumeId, ocrNeeded: parse.ocrNeeded },
      );
    }

    await options.onStage?.('разбираем профиль', 35);
    const overrides = options.overrides ?? {};
    const extraction = parse.extraction;
    // Сохраняем именно результат разбора целиком: текст, число страниц, версию
    // парсера и снимок профиля. В очереди резюме создаётся пустым, поэтому без
    // этого шага текст в БД не попадал бы вовсе.
    await this.candidates.updateResumeText(resumeId, {
      rawText: parse.rawText,
      pageCount: parse.pageCount,
      parserVersion: parse.parserVersion,
      ocrNeeded: parse.ocrNeeded,
      extraction,
    });

    const candidate = await this.candidates.findById(candidateId);
    if (!candidate) throw new NotFoundError('candidate', candidateId);
    const fullName = (overrides.fullName ?? options.fullName ?? extraction.fullName ?? candidate.fullName ?? '').trim();
    await this.candidates.update(candidateId, {
      ...(fullName ? { fullName } : {}),
      experienceYears:
        overrides.experienceYears !== undefined
          ? overrides.experienceYears
          : (extraction.experienceYears ?? extractExperienceYears(parse.rawText).years),
      experienceText: overrides.experienceText ?? extraction.experienceText ?? candidate.experienceText,
      education: overrides.education ?? extraction.education ?? candidate.education,
      educationLevel: overrides.educationLevel ?? extraction.educationLevel ?? candidate.educationLevel,
      ...(candidate.age ?? extraction.age ? { age: candidate.age ?? extraction.age } : {}),
      contacts: {
        emails: merge(candidate.contacts.emails, extraction.emails),
        phones: merge(candidate.contacts.phones, extraction.phones),
      },
    });
    // Профиль изменился — прежние расчёты недействительны.
    await this.matches.invalidateCandidate(candidateId);

    const { skills, enrichment } = await this.analyzeAndEnrich(candidateId, parse, {
      enrich: options.enrich,
      onStage: options.onStage,
    });

    const refreshed = await this.candidates.findById(candidateId);
    if (!refreshed) throw new NotFoundError('candidate', candidateId);
    log.info(
      { candidateId, resumeId, pageCount: parse.pageCount, skills: skills.length, warnings: parse.warnings.length },
      'фоновый разбор резюме завершён',
    );
    return { candidate: refreshed, parse, skills, enrichment };
  }

  private async applySkills(candidateId: string, parse: ParseResumeOutput): Promise<string[]> {
    const extraction = parse.extraction;
    const byName = new Map<string, { name: string; kind: 'hard' | 'soft' | 'tool' | 'language' | 'education'; source: string; confidence: number }>();
    const add = (name: string, kind: 'hard' | 'soft' | 'tool' | 'language', confidence: number): void => {
      const key = name.toLowerCase();
      if (!byName.has(key)) byName.set(key, { name, kind, source: 'resume_text', confidence });
    };
    for (const skill of extraction.skills) add(skill, 'hard', 0.8);
    for (const tool of extraction.tools) add(tool, 'tool', 0.85);
    for (const skill of extraction.softSkills) add(skill, 'soft', 0.6);
    for (const language of extraction.languages) add(language, 'language', 0.8);
    if (extraction.educationLevel) add(extraction.educationLevel, 'education' as 'hard', 0.7);

    // Дополняем словарным прогоном по «сырому» тексту: парсер мог пропустить
    // инструмент, который упомянут вне секции навыков.
    const dictionary = extractSkills(parse.rawText, extraction.skills);
    for (const tool of dictionary.tools) add(tool, 'tool', 0.85);
    for (const skill of dictionary.hardSkills) add(skill, 'hard', 0.75);

    const skills = [...byName.values()];
    await this.candidates.replaceSkills(candidateId, skills);
    return skills.map((s) => s.name);
  }

  async update(
    id: string,
    patch: Partial<{
      fullName: string;
      age: number | null;
      sourceChannel: SourceChannel;
      experienceText: string | null;
      experienceYears: number | null;
      education: string | null;
      educationLevel: string | null;
      recruiterNote: string | null;
      contacts: { emails: string[]; phones: string[] };
    }>,
  ): Promise<Candidate> {
    const candidate = await this.candidates.update(id, patch);
    // Любая правка профиля инвалидирует расчёты: решение должно опираться на
    // актуальные данные, а не на устаревший снимок соответствия.
    await this.matches.invalidateCandidate(id);
    return candidate;
  }

  async remove(id: string): Promise<void> {
    await this.candidates.remove(id);
  }
}

function merge(a: string[] = [], b: string[] = []): string[] {
  return [...new Set([...a, ...b])];
}

/**
 * Разбор текста резюме, введённого вручную: используется тот же парсер, что и
 * для PDF, поэтому формат ответа и качество извлечения совпадают.
 */
function parseResumeTextDirect(text: string, fileName: string): ParseResumeOutput {
  return normaliseTextResume(text, fileName, RESUME_PARSER_VERSION);
}

/**
 * Пустой снимок разбора для резюме, которое ещё не обработано.
 * Нужен, чтобы структура записи была валидной до завершения фонового разбора.
 */
function emptyExtraction(fullName: string): ResumeExtraction {
  return {
    fullName,
    position: null,
    experienceText: null,
    experienceYears: null,
    education: null,
    educationLevel: null,
    skills: [],
    softSkills: [],
    tools: [],
    languages: [],
    emails: [],
    phones: [],
    cities: [],
    companies: [],
    age: null,
    confidence: 0,
    warnings: ['Резюме ожидает фоновой обработки'],
    rawSections: {},
  };
}
