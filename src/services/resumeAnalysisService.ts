import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { CandidateRepository } from '../db/repositories.ts';
import { NotFoundError, ValidationError, type ResumeExtraction } from '../domain/types.ts';
import { LlmClient, PromptRegistry, createLlmClient, extractJson } from '../modules/llm/index.ts';
import { mergeExtractions, normalizeExtraction, validateExtraction } from '../modules/parsing/index.ts';
import { childLogger } from '../lib/logger.ts';

/**
 * Модуль обогащения профиля кандидата через LLM.
 *
 * Зачем он нужен отдельно от парсера:
 *  - парсер (PDF → текст → правила) работает детерминированно и объяснимо, но
 *    не умеет читать свободные формулировки («отвечал за участок сборки»);
 *  - LLM хорошо достаёт структуру из произвольного текста, но не гарантирует
 *    повторяемость и не является источником юридически значимых выводов.
 *
 * Поэтому принят принцип «правила — основа, ИИ — надстройка»:
 *  1. базовый разбор всегда делается парсером и сохраняется;
 *  2. LLM вызывается для уточнения и ДОПОЛНЕНИЯ полей, которые парсер не нашёл;
 *  3. результат сливается (`mergeExtractions`): скалярные поля LLM заполняет
 *     только если у парсера пусто, массивы объединяются, confidence берётся максимум;
 *  4. в БД пишется и снимок разбора, и запись в llm_calls (промпт, версия шаблона,
 *     модель, токены, задержка) — решение воспроизводимо и объяснимо.
 *
 * При `LLM_PROVIDER=mock` (значение по умолчанию) модуль полностью работоспособен
 * без внешних ключей: заглушка отвечает детерминированным JSON, поэтому сквозной
 * сценарий «загрузил PDF → прогнал через ИИ → увидел результат» проверяем в CI.
 */

const log = childLogger({ module: 'resume-analysis' });

export interface EnrichmentSummary {
  candidateId: string;
  resumeId: string;
  /** Поля, которые LLM дополнил или уточнил (человекочитаемо, для интерфейса). */
  improvedFields: string[];
  /** Профиль до и после: интерфейс показывает разницу. */
  base: ResumeExtraction;
  enriched: ResumeExtraction;
  /** Ответ модели и метаданные вызова — вывод «результата LLM» для HR. */
  llm: {
    provider: string;
    model: string;
    latencyMs: number;
    usage: { promptTokens: number | null; completionTokens: number | null };
    raw: string;
    /** Разобранный JSON ответа (то, что вернула модель). */
    parsed: Record<string, unknown>;
    promptTemplateCode: string;
    promptTemplateVersion: number;
    missingVariables: string[];
    stub: boolean;
  };
  warnings: string[];
}

export interface EnrichmentOptions {
  /** Код шаблона промпта: по умолчанию resume_extract. */
  promptCode?: string;
  /** Перезаписать текстовые поля, даже если парсер их уже заполнил. */
  force?: boolean;
}

export class ResumeAnalysisService {
  private readonly db: Kysely<Database>;
  private readonly candidates: CandidateRepository;
  private readonly prompts: PromptRegistry;
  private readonly llm: LlmClient;

  constructor(db: Kysely<Database>, llm?: LlmClient) {
    this.db = db;
    this.candidates = new CandidateRepository(db);
    this.prompts = new PromptRegistry(db);
    this.llm = llm ?? createLlmClient({ db });
  }

  /** Провайдер-заглушка: интерфейс помечает такой ответ как демонстрационный. */
  private get isStub(): boolean {
    return this.llm.provider.name === 'mock';
  }

  async enrichCandidate(candidateId: string, options: EnrichmentOptions = {}): Promise<EnrichmentSummary> {
    const candidate = await this.candidates.findById(candidateId);
    if (!candidate) throw new NotFoundError('candidate', candidateId);
    const resume = await this.candidates.resumeOfCandidate(candidateId);
    if (!resume) throw new NotFoundError('resume', candidateId);
    if (!resume.rawText.trim()) {
      throw new ValidationError(
        'Текст резюме пуст (вероятно, скан без текстового слоя): обогащение через LLM невозможно, нужен OCR или текстовая версия.',
        { candidateId, ocrNeeded: resume.fromOcrNeeded },
      );
    }

    const code = options.promptCode ?? 'resume_extract';
    const rendered = await this.prompts.render(
      code,
      { resumeText: truncate(resume.rawText, 18000), fileName: resume.fileName },
      { strict: false },
    );

    const response = await this.llm.completeWithRetry(
      'resume_enrich',
      {
        messages: [{ role: 'user', content: rendered.text }],
        json: true,
      },
      { candidateId, promptTemplateId: rendered.templateId, promptTemplateVersion: rendered.version },
    );

    let parsed: Record<string, unknown>;
    try {
      parsed = extractJson<Record<string, unknown>>(response.text);
    } catch (error) {
      throw new ValidationError(
        `LLM вернула ответ, который не удалось разобрать как JSON: ${error instanceof Error ? error.message : String(error)}`,
        { candidateId, answerPreview: truncate(response.text, 800) },
      );
    }

    const llmExtraction = normalizeExtraction(toExtraction(parsed, resume.extraction, candidate.fullName));
    const base = resume.extraction;
    const enriched = options.force
      ? mergeExtractions(llmExtraction, base)
      : mergeExtractions(base, llmExtraction);
    const improvedFields = diffFields(base, enriched);

    if (improvedFields.length > 0) {
      await this.candidates.updateResumeExtraction(resume.id, enriched, `${resume.parserVersion}+llm`);
      await this.applyToProfile(candidateId, enriched);
    } else {
      log.debug({ candidateId }, 'LLM не добавила новых полей — профиль оставлен как есть');
    }

    const validation = validateExtraction(enriched);
    const warnings = [...(enriched.warnings ?? []), ...validation.issues];
    if (rendered.missing.length) {
      warnings.push(`В промпт не переданы переменные: ${rendered.missing.join(', ')}`);
    }

    log.info(
      {
        candidateId,
        provider: response.provider,
        model: response.model,
        latencyMs: response.latencyMs,
        improved: improvedFields.length,
        stub: this.isStub,
      },
      'профиль обогащён через LLM',
    );

    return {
      candidateId,
      resumeId: resume.id,
      improvedFields,
      base,
      enriched,
      llm: {
        provider: response.provider,
        model: response.model,
        latencyMs: response.latencyMs,
        usage: response.usage,
        raw: response.text,
        parsed,
        promptTemplateCode: code,
        promptTemplateVersion: rendered.version,
        missingVariables: rendered.missing,
        stub: this.isStub,
      },
      warnings,
    };
  }

  /** Переносит ключевые поля профиля в карточку кандидата (если парсер их не нашёл). */
  private async applyToProfile(candidateId: string, extraction: ResumeExtraction): Promise<void> {
    const current = await this.candidates.findById(candidateId);
    if (!current) return;
    const patch: Parameters<CandidateRepository['update']>[1] = {};
    if (!current.experienceYears && extraction.experienceYears) patch.experienceYears = extraction.experienceYears;
    if ((!current.experienceText || current.experienceText === 'не указано') && extraction.experienceText) {
      patch.experienceText = extraction.experienceText;
    }
    if (!current.education && extraction.education) patch.education = extraction.education;
    if (!current.educationLevel && extraction.educationLevel) patch.educationLevel = extraction.educationLevel;
    if (!current.age && extraction.age) patch.age = extraction.age;
    const contacts = {
      emails: [...new Set([...(current.contacts?.emails ?? []), ...(extraction.emails ?? [])])],
      phones: [...new Set([...(current.contacts?.phones ?? []), ...(extraction.phones ?? [])])],
    };
    if (contacts.emails.length !== (current.contacts?.emails ?? []).length || contacts.phones.length !== (current.contacts?.phones ?? []).length) {
      patch.contacts = contacts;
    }
    if (Object.keys(patch).length > 0) {
      await this.candidates.update(candidateId, patch);
      log.debug({ candidateId, fields: Object.keys(patch) }, 'профиль кандидата дополнен данными LLM');
    }

    // Навыки: добавляем те, которых нет в профиле (источник помечаем как llm).
    const existing = new Set((current.skills ?? []).map((skill) => skill.name.toLowerCase()));
    const additions: Array<{ name: string; kind: 'hard' | 'soft' | 'tool' | 'language'; source: string; confidence: number }> = [];
    for (const name of extraction.skills ?? []) {
      if (!existing.has(name.toLowerCase())) additions.push({ name, kind: 'hard', source: 'llm', confidence: 0.7 });
    }
    for (const name of extraction.tools ?? []) {
      if (!existing.has(name.toLowerCase())) additions.push({ name, kind: 'tool', source: 'llm', confidence: 0.75 });
    }
    for (const name of extraction.softSkills ?? []) {
      if (!existing.has(name.toLowerCase())) additions.push({ name, kind: 'soft', source: 'llm', confidence: 0.6 });
    }
    if (additions.length > 0) {
      await this.candidates.replaceSkills(candidateId, [
        ...(current.skills ?? []).map((skill) => ({
          name: skill.name,
          kind: skill.kind,
          source: skill.source,
          confidence: skill.confidence,
          years: skill.years,
        })),
        ...additions,
      ]);
    }
  }
}

/**
 * Приводит произвольный JSON модели к форме ResumeExtraction.
 *
 * Модели свойственно называть поля по-своему (`hardSkills` vs `skills`,
 * `experience_years` vs `experienceYears`), поэтому поддерживаются оба стиля,
 * а значения аккуратно приводятся к нужным типам. Незнакомые поля игнорируются:
 * доверять «сырому» ответу модели в бизнес-логике нельзя.
 */
export function toExtraction(
  payload: Record<string, unknown>,
  fallback: ResumeExtraction,
  fallbackName: string,
): ResumeExtraction {
  const pick = (...keys: string[]): unknown => {
    for (const key of keys) {
      if (payload[key] !== undefined && payload[key] !== null) return payload[key];
    }
    return undefined;
  };
  const asArray = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.map((item) => String(item)).filter((item) => item.trim().length > 0);
    if (typeof value === 'string') {
      return value
        .split(/[,;\n]/)
        .map((item) => item.trim())
        .filter(Boolean);
    }
    return [];
  };
  const asNumber = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const parsed = Number.parseFloat(value.replace(',', '.'));
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  };
  const asText = (value: unknown): string | null => {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number') return String(value);
    return null;
  };

  const warnings = asArray(pick('warnings'));
  return {
    fullName: asText(pick('fullName', 'full_name', 'name')) ?? fallback.fullName ?? fallbackName ?? null,
    position: asText(pick('position', 'title')) ?? fallback.position,
    experienceText: asText(pick('experienceText', 'experience_text', 'experience')) ?? fallback.experienceText,
    experienceYears: asNumber(pick('experienceYears', 'experience_years', 'totalExperienceYears')) ?? fallback.experienceYears,
    education: asText(pick('education')) ?? fallback.education,
    educationLevel: asText(pick('educationLevel', 'education_level')) ?? fallback.educationLevel,
    skills: [...new Set([...asArray(pick('hardSkills', 'hard_skills', 'skills')), ...(fallback.skills ?? [])])],
    softSkills: [...new Set([...asArray(pick('softSkills', 'soft_skills')), ...(fallback.softSkills ?? [])])],
    tools: [...new Set([...asArray(pick('tools', 'toolSkills')), ...(fallback.tools ?? [])])],
    languages: [...new Set([...asArray(pick('languages')), ...(fallback.languages ?? [])])],
    emails: [...new Set([...asArray(pick('emails', 'email')), ...(fallback.emails ?? [])])],
    phones: [...new Set([...asArray(pick('phones', 'phone')), ...(fallback.phones ?? [])])],
    cities: [...new Set([...asArray(pick('cities', 'city')), ...(fallback.cities ?? [])])],
    companies: [...new Set([...asArray(pick('companies')), ...(fallback.companies ?? [])])],
    age: asNumber(pick('age')) ?? fallback.age,
    confidence: 0.85,
    warnings,
    rawSections: { ...(fallback.rawSections ?? {}), llm: JSON.stringify(payload).slice(0, 4000) },
  };
}

/** Человекочитаемый список полей, которые LLM дополнила (для вывода в интерфейсе). */
export function diffFields(base: ResumeExtraction, enriched: ResumeExtraction): string[] {
  const labels: Array<[keyof ResumeExtraction, string]> = [
    ['fullName', 'ФИО'],
    ['position', 'должность'],
    ['experienceYears', 'стаж в годах'],
    ['experienceText', 'описание опыта'],
    ['education', 'образование'],
    ['educationLevel', 'уровень образования'],
    ['age', 'возраст'],
    ['companies', 'компании'],
    ['cities', 'города'],
    ['emails', 'e-mail'],
    ['phones', 'телефон'],
    ['languages', 'языки'],
  ];
  const improved: string[] = [];
  for (const [key, label] of labels) {
    const before = base[key];
    const after = enriched[key];
    if (isEmpty(before) && !isEmpty(after)) improved.push(label);
    else if (!isEmpty(before) && !isEmpty(after) && JSON.stringify(before) !== JSON.stringify(after)) improved.push(`${label} (уточнено)`);
  }
  const beforeSkills = new Set([...(base.skills ?? []), ...(base.tools ?? [])].map((s) => s.toLowerCase()));
  const addedSkills = [...(enriched.skills ?? []), ...(enriched.tools ?? [])].filter((skill) => !beforeSkills.has(skill.toLowerCase()));
  if (addedSkills.length) improved.push(`навыки (+${addedSkills.length})`);
  return improved;
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…[сокращено ${text.length - limit} символов]`;
}
