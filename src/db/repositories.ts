import type { Kysely, Selectable } from 'kysely';
import type {
  Candidate,
  CandidateSkill,
  CandidateVacancyMatch,
  Decision,
  Discrepancy,
  RequirementMatch,
  RequirementReview,
  Resume,
  ResumeExtraction,
  ReviewState,
  ScoringConfig,
  SkillKind,
  SourceChannel,
  TextCheck,
  TextFragment,
  TextVerdict,
  Vacancy,
  VacancyRequirement,
  Verdict,
} from '../domain/types.ts';
import { DEFAULT_SCORING, REVIEW_STATES, SOURCE_CHANNELS, SKILL_KINDS, TEXT_VERDICTS, VERDICTS } from '../domain/types.ts';
import { looksLikePersonName } from '../modules/parsing/validate.ts';
import { newId, nowIso } from '../lib/ids.ts';
import type { Database } from './schema.ts';

/**
 * Репозитории: единственное место, где доменные объекты встречаются с БД.
 *
 * Обязанности слоя:
 *  - маппинг snake_case ↔ camelCase;
 *  - десериализация JSON-полей и нормализация значений (bool, enum);
 *  - аудит изменений (таблица audit_log);
 *  - никакой бизнес-логики: только данные.
 */

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

function toJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function asBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function asSourceChannel(value: string | null | undefined): SourceChannel {
  return (SOURCE_CHANNELS as readonly string[]).includes(value ?? '') ? (value as SourceChannel) : 'other';
}

function asSkillKind(value: string): SkillKind {
  return (SKILL_KINDS as readonly string[]).includes(value) ? (value as SkillKind) : 'hard';
}

function asVerdict(value: string): Verdict {
  return (VERDICTS as readonly string[]).includes(value) ? (value as Verdict) : 'hold';
}

function asTextVerdict(value: string): TextVerdict {
  return (TEXT_VERDICTS as readonly string[]).includes(value) ? (value as TextVerdict) : 'human';
}

/** Запись в журнал изменений. Экспортируется для сервисов вне этого файла. */
export async function audit(
  db: Kysely<Database>,
  entity: string,
  entityId: string,
  action: string,
  payload: Record<string, unknown> = {},
  actor: string | null = null,
): Promise<void> {
  await db
    .insertInto('audit_log')
    .values({
      id: newId(),
      entity,
      entity_id: entityId,
      action,
      actor,
      payload: toJson(payload),
      created_at: nowIso(),
    })
    .execute();
}

/* ------------------------------------------------------------------ */
/* Вакансии                                                            */
/* ------------------------------------------------------------------ */

type VacancyRow = Selectable<Database['vacancies']>;
type RequirementRow = Selectable<Database['vacancy_requirements']>;

export function mapVacancy(row: VacancyRow, requirements?: VacancyRequirement[]): Vacancy {
  return {
    id: row.id,
    code: row.code,
    title: row.title,
    department: row.department,
    description: row.description,
    company: row.company,
    scoring: { ...DEFAULT_SCORING, ...parseJson<Partial<ScoringConfig>>(row.scoring, {}) },
    isArchived: asBool(row.is_archived),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(requirements ? { requirements } : {}),
  };
}

export function mapRequirement(row: RequirementRow): VacancyRequirement {
  return {
    id: row.id,
    vacancyId: row.vacancy_id,
    seq: row.seq,
    text: row.text,
    critical: asBool(row.critical),
    verificationMethod: row.verification_method,
    weight: row.weight ?? 1,
    note: row.note,
  };
}

export interface VacancyListFilter {
  includeArchived?: boolean;
}

export class VacancyRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async list(filter: VacancyListFilter = {}): Promise<Vacancy[]> {
    let query = this.db.selectFrom('vacancies').selectAll().orderBy('created_at', 'asc');
    if (!filter.includeArchived) query = query.where('is_archived', '=', false);
    const rows = await query.execute();
    return rows.map((row) => mapVacancy(row));
  }

  async listWithRequirements(filter: VacancyListFilter = {}): Promise<Vacancy[]> {
    const vacancies = await this.list(filter);
    if (vacancies.length === 0) return [];
    const reqs = await this.db
      .selectFrom('vacancy_requirements')
      .selectAll()
      .where(
        'vacancy_id',
        'in',
        vacancies.map((v) => v.id),
      )
      .orderBy('seq', 'asc')
      .execute();
    const byVacancy = new Map<string, VacancyRequirement[]>();
    for (const row of reqs) {
      const list = byVacancy.get(row.vacancy_id) ?? [];
      list.push(mapRequirement(row));
      byVacancy.set(row.vacancy_id, list);
    }
    return vacancies.map((v) => ({ ...v, requirements: byVacancy.get(v.id) ?? [] }));
  }

  async findById(id: string): Promise<Vacancy | null> {
    const row = await this.db.selectFrom('vacancies').selectAll().where('id', '=', id).executeTakeFirst();
    if (!row) return null;
    const requirements = await this.requirements(id);
    return mapVacancy(row, requirements);
  }

  async findByCode(code: string): Promise<Vacancy | null> {
    const row = await this.db.selectFrom('vacancies').selectAll().where('code', '=', code).executeTakeFirst();
    return row ? mapVacancy(row) : null;
  }

  async requirements(vacancyId: string): Promise<VacancyRequirement[]> {
    const rows = await this.db
      .selectFrom('vacancy_requirements')
      .selectAll()
      .where('vacancy_id', '=', vacancyId)
      .orderBy('seq', 'asc')
      .execute();
    return rows.map(mapRequirement);
  }

  async create(input: {
    title: string;
    department?: string | null;
    description?: string | null;
    company?: string;
    code?: string | null;
    scoring?: Partial<ScoringConfig>;
    requirements?: Array<{ text: string; critical?: boolean; verificationMethod?: string; weight?: number; note?: string | null }>;
  }): Promise<Vacancy> {
    const now = nowIso();
    const id = newId();
    await this.db
      .insertInto('vacancies')
      .values({
        id,
        code: input.code ?? null,
        title: input.title,
        department: input.department ?? null,
        description: input.description ?? null,
        company: input.company ?? 'Уральские локомотивы',
        scoring: toJson({ ...DEFAULT_SCORING, ...(input.scoring ?? {}) }),
        is_archived: false,
        created_at: now,
        updated_at: now,
      })
      .execute();
    if (input.requirements?.length) {
      await this.replaceRequirements(id, input.requirements);
    }
    await audit(this.db, 'vacancy', id, 'created', { title: input.title });
    const created = await this.findById(id);
    if (!created) throw new Error('Не удалось создать вакансию');
    return created;
  }

  async update(
    id: string,
    patch: Partial<{
      title: string;
      department: string | null;
      description: string | null;
      company: string;
      scoring: Partial<ScoringConfig>;
      isArchived: boolean;
      code: string | null;
    }>,
  ): Promise<Vacancy> {
    const update: Record<string, unknown> = { updated_at: nowIso() };
    if (patch.title !== undefined) update.title = patch.title;
    if (patch.department !== undefined) update.department = patch.department;
    if (patch.description !== undefined) update.description = patch.description;
    if (patch.company !== undefined) update.company = patch.company;
    if (patch.code !== undefined) update.code = patch.code;
    if (patch.isArchived !== undefined) update.is_archived = patch.isArchived;
    if (patch.scoring !== undefined) {
      const current = await this.findById(id);
      update.scoring = toJson({ ...(current?.scoring ?? DEFAULT_SCORING), ...patch.scoring });
    }
    await this.db.updateTable('vacancies').set(update).where('id', '=', id).execute();
    await audit(this.db, 'vacancy', id, 'updated', patch as Record<string, unknown>);
    const updated = await this.findById(id);
    if (!updated) throw new Error('Вакансия не найдена после обновления');
    return updated;
  }

  async replaceRequirements(
    vacancyId: string,
    requirements: Array<{ text: string; critical?: boolean; verificationMethod?: string; weight?: number; note?: string | null }>,
  ): Promise<VacancyRequirement[]> {
    await this.db.deleteFrom('vacancy_requirements').where('vacancy_id', '=', vacancyId).execute();
    const now = nowIso();
    const values = requirements.map((req, index) => ({
      id: newId(),
      vacancy_id: vacancyId,
      seq: index + 1,
      text: req.text,
      critical: req.critical ?? false,
      verification_method: req.verificationMethod ?? 'Резюме',
      weight: req.weight ?? 1,
      note: req.note ?? null,
      created_at: now,
    }));
    if (values.length) {
      await this.db.insertInto('vacancy_requirements').values(values).execute();
    }
    await this.db.updateTable('vacancies').set({ updated_at: now }).where('id', '=', vacancyId).execute();
    await audit(this.db, 'vacancy', vacancyId, 'requirements_replaced', { count: values.length });
    return this.requirements(vacancyId);
  }

  async remove(id: string): Promise<void> {
    await this.db.deleteFrom('vacancies').where('id', '=', id).execute();
    await audit(this.db, 'vacancy', id, 'deleted');
  }
}

/* ------------------------------------------------------------------ */
/* Кандидаты и резюме                                                  */
/* ------------------------------------------------------------------ */

/**
 * Проверяет, соответствует ли кандидат поисковому запросу.
 *
 * Ищем по ФИО, опыту, образованию, контактам и навыкам: рекрутер ищет и по
 * фамилии, и по технологии («SolidWorks»). Запрос уже приведён к нижнему
 * регистру вызывающим кодом.
 */
function matchesCandidate(row: CandidateRow, skills: CandidateSkill[], term: string): boolean {
  const haystack = [
    row.full_name,
    row.experience_text,
    row.education,
    row.education_level,
    row.recruiter_note,
  ]
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.toLowerCase());

  const contacts = parseJson<{ emails?: string[]; phones?: string[] }>(row.contacts, {});
  for (const email of contacts.emails ?? []) haystack.push(email.toLowerCase());
  for (const phone of contacts.phones ?? []) haystack.push(phone.toLowerCase().replace(/[^0-9+]/g, ''));
  for (const skill of skills) haystack.push(skill.name.toLowerCase());

  if (haystack.some((value) => value.includes(term))) return true;

  // Телефон: пользователь может ввести цифры без разделителей.
  const digits = term.replace(/[^0-9+]/g, '');
  if (digits.length >= 5) {
    return (contacts.phones ?? []).some((phone) => phone.replace(/[^0-9+]/g, '').includes(digits));
  }
  return false;
}

type ResumeRow = Selectable<Database['resumes']>;

/** Единый маппер резюме: одно место, где строки БД превращаются в домен. */
function mapResume(row: ResumeRow): Resume {
  return {
    id: row.id,
    candidateId: row.candidate_id,
    fileName: row.file_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    rawText: row.raw_text,
    pageCount: row.page_count,
    parserVersion: row.parser_version,
    extraction: parseJson<ResumeExtraction>(row.extraction, {} as ResumeExtraction),
    fromOcrNeeded: asBool(row.ocr_needed),
    storagePath: row.storage_path,
    checksumSha256: row.checksum_sha256,
    createdAt: row.created_at,
  };
}

type CandidateRow = Selectable<Database['candidates']>;

export function mapCandidate(row: CandidateRow, skills?: CandidateSkill[]): Candidate {
  const contacts = parseJson<{ emails?: string[]; phones?: string[] }>(row.contacts, {});
  return {
    id: row.id,
    fullName: row.full_name,
    nameVerified: row.name_verified !== 0,
    age: row.age,
    sourceChannel: asSourceChannel(row.source_channel),
    experienceText: row.experience_text,
    experienceYears: row.experience_years,
    education: row.education,
    educationLevel: row.education_level,
    resumeId: row.resume_id,
    recruiterNote: row.recruiter_note,
    contacts: { emails: contacts.emails ?? [], phones: contacts.phones ?? [] },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(skills ? { skills } : {}),
  };
}

export class CandidateRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async list(): Promise<Candidate[]> {
    const rows = await this.db.selectFrom('candidates').selectAll().orderBy('full_name', 'asc').execute();
    return rows.map((row) => mapCandidate(row));
  }

  /**
   * Поиск и пагинация кандидатов.
   *
   * Почему фильтрация выполняется в приложении, а не через SQL `LIKE`:
   * встроенный SQLite считает `LIKE` регистронезависимым только для латиницы —
   * «Волков» не находился по запросу «волков», а для HR это основной сценарий.
   * Приведение регистра в SQL тоже не помогает: `lower()` в SQLite не меняет
   * кириллицу. Поэтому нормализуем строки в JS (toLowerCase корректно работает с
   * юникодом) и фильтруем в памяти.
   *
   * Объём данных здесь ограничен: база кандидатов предприятия — тысячи записей,
   * поиск по ним занимает единицы миллисекунд, а предсказуемость важнее
   * микрооптимизации на стороне СУБД.
   */
  async search(params: {
    search?: string;
    limit?: number;
    offset?: number;
    sourceChannel?: SourceChannel;
    /** Подгрузить навыки для найденных кандидатов (нужно интерфейсу). */
    withSkills?: boolean;
  } = {}): Promise<{ items: Candidate[]; total: number }> {
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    const offset = Math.max(params.offset ?? 0, 0);
    const term = params.search?.trim().toLowerCase() ?? '';

    let query = this.db.selectFrom('candidates').selectAll().orderBy('full_name', 'asc');
    if (params.sourceChannel) query = query.where('source_channel', '=', params.sourceChannel);
    const rows = await query.execute();

    // Навыки нужны и для поиска по ним, и для отображения в списке.
    const needSkills = params.withSkills || term.length > 0;
    const skillsByCandidate = new Map<string, CandidateSkill[]>();
    if (needSkills && rows.length > 0) {
      const skillRows = await this.db
        .selectFrom('candidate_skills')
        .selectAll()
        .where(
          'candidate_id',
          'in',
          rows.map((row) => row.id),
        )
        .execute();
      for (const row of skillRows) {
        const list = skillsByCandidate.get(row.candidate_id) ?? [];
        list.push({
          id: row.id,
          candidateId: row.candidate_id,
          name: row.name,
          kind: asSkillKind(row.kind),
          source: row.source,
          confidence: row.confidence ?? 1,
          years: row.years,
        });
        skillsByCandidate.set(row.candidate_id, list);
      }
    }

    const matched = rows.filter((row) => {
      if (!term) return true;
      const skills = skillsByCandidate.get(row.id) ?? [];
      return matchesCandidate(row, skills, term);
    });

    const page = matched.slice(offset, offset + limit).map((row) => {
      const candidate = mapCandidate(row);
      const skills = skillsByCandidate.get(row.id);
      return skills ? { ...candidate, skills } : candidate;
    });

    return { items: page, total: matched.length };
  }

  async listWithSkills(): Promise<Candidate[]> {
    const candidates = await this.list();
    if (!candidates.length) return [];
    const skills = await this.db
      .selectFrom('candidate_skills')
      .selectAll()
      .where(
        'candidate_id',
        'in',
        candidates.map((c) => c.id),
      )
      .execute();
    const byCandidate = new Map<string, CandidateSkill[]>();
    for (const row of skills) {
      const list = byCandidate.get(row.candidate_id) ?? [];
      list.push({
        id: row.id,
        candidateId: row.candidate_id,
        name: row.name,
        kind: asSkillKind(row.kind),
        source: row.source,
        confidence: row.confidence ?? 1,
        years: row.years,
      });
      byCandidate.set(row.candidate_id, list);
    }
    return candidates.map((c) => ({ ...c, skills: byCandidate.get(c.id) ?? [] }));
  }

  async findById(id: string): Promise<Candidate | null> {
    const row = await this.db.selectFrom('candidates').selectAll().where('id', '=', id).executeTakeFirst();
    if (!row) return null;
    const skills = await this.skills(id);
    return mapCandidate(row, skills);
  }

  async skills(candidateId: string): Promise<CandidateSkill[]> {
    const rows = await this.db.selectFrom('candidate_skills').selectAll().where('candidate_id', '=', candidateId).execute();
    return rows.map((row) => ({
      id: row.id,
      candidateId: row.candidate_id,
      name: row.name,
      kind: asSkillKind(row.kind),
      source: row.source,
      confidence: row.confidence ?? 1,
      years: row.years,
    }));
  }

  async create(input: {
    fullName: string;
    /**
     * Явное указание, подтверждено ли ФИО.
     *
     * Если не задано, значение определяется проверкой `looksLikePersonName`:
     * правило должно работать для ВСЕХ путей создания кандидата (загрузка
     * резюме, ручное добавление, импорт), иначе произвольный текст,
     * введённый вместо имени, снова попадёт в базу как достоверное ФИО.
     */
    nameVerified?: boolean;
    age?: number | null;
    sourceChannel?: SourceChannel;
    experienceText?: string | null;
    experienceYears?: number | null;
    education?: string | null;
    educationLevel?: string | null;
    resumeId?: string | null;
    recruiterNote?: string | null;
    contacts?: { emails: string[]; phones: string[] };
    skills?: Array<{ name: string; kind: SkillKind; source?: string; confidence?: number; years?: number | null }>;
  }): Promise<Candidate> {
    const now = nowIso();
    const id = newId();
    await this.db
      .insertInto('candidates')
      .values({
        id,
        full_name: input.fullName,
        name_verified: (input.nameVerified ?? looksLikePersonName(input.fullName)) ? 1 : 0,
        age: input.age ?? null,
        source_channel: input.sourceChannel ?? 'other',
        experience_text: input.experienceText ?? null,
        experience_years: input.experienceYears ?? null,
        education: input.education ?? null,
        education_level: input.educationLevel ?? null,
        resume_id: input.resumeId ?? null,
        recruiter_note: input.recruiterNote ?? null,
        contacts: toJson(input.contacts ?? { emails: [], phones: [] }),
        created_at: now,
        updated_at: now,
      })
      .execute();
    if (input.skills?.length) await this.replaceSkills(id, input.skills);
    await audit(this.db, 'candidate', id, 'created', { fullName: input.fullName });
    const created = await this.findById(id);
    if (!created) throw new Error('Не удалось создать кандидата');
    return created;
  }

  async update(
    id: string,
    patch: Partial<{
      fullName: string;
      /** Подтверждено ли ФИО разбором (см. `Candidate.nameVerified`). */
      nameVerified: boolean;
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
    const update: Record<string, unknown> = { updated_at: nowIso() };
    if (patch.fullName !== undefined) {
      update.full_name = patch.fullName;
      // Имя меняет человек — правило проверки применяется и здесь, иначе через
      // ручное редактирование можно снова записать произвольный текст как ФИО.
      update.name_verified = (patch.nameVerified ?? looksLikePersonName(patch.fullName)) ? 1 : 0;
    } else if (patch.nameVerified !== undefined) {
      update.name_verified = patch.nameVerified ? 1 : 0;
    }
    if (patch.age !== undefined) update.age = patch.age;
    if (patch.sourceChannel !== undefined) update.source_channel = patch.sourceChannel;
    if (patch.experienceText !== undefined) update.experience_text = patch.experienceText;
    if (patch.experienceYears !== undefined) update.experience_years = patch.experienceYears;
    if (patch.education !== undefined) update.education = patch.education;
    if (patch.educationLevel !== undefined) update.education_level = patch.educationLevel;
    if (patch.recruiterNote !== undefined) update.recruiter_note = patch.recruiterNote;
    if (patch.contacts !== undefined) update.contacts = toJson(patch.contacts);
    await this.db.updateTable('candidates').set(update).where('id', '=', id).execute();
    await audit(this.db, 'candidate', id, 'updated', patch as Record<string, unknown>);
    const updated = await this.findById(id);
    if (!updated) throw new Error('Кандидат не найден после обновления');
    return updated;
  }

  async replaceSkills(
    candidateId: string,
    skills: Array<{ name: string; kind: SkillKind; source?: string; confidence?: number; years?: number | null }>,
  ): Promise<void> {
    await this.db.deleteFrom('candidate_skills').where('candidate_id', '=', candidateId).execute();
    if (!skills.length) return;
    const now = nowIso();
    // Дедупликация по (name, kind): в резюме один навык может встретиться дважды.
    const seen = new Set<string>();
    const values = skills
      .filter((s) => {
        const key = `${s.name.toLowerCase()}|${s.kind}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((s) => ({
        id: newId(),
        candidate_id: candidateId,
        name: s.name,
        kind: s.kind,
        source: s.source ?? 'resume_text',
        confidence: s.confidence ?? 1,
        years: s.years ?? null,
        created_at: now,
      }));
    await this.db.insertInto('candidate_skills').values(values).execute();
  }

  async remove(id: string): Promise<void> {
    await this.db.deleteFrom('candidates').where('id', '=', id).execute();
    await audit(this.db, 'candidate', id, 'deleted');
  }

  /* --------------------------- резюме --------------------------- */

  async saveResume(input: {
    /** Идентификатор задаётся заранее: он же используется в имени файла. */
    id?: string;
    candidateId?: string | null;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    rawText: string;
    pageCount: number;
    parserVersion: string;
    extraction: ResumeExtraction;
    ocrNeeded: boolean;
    /** Оригинал файла: путь в хранилище и контрольная сумма. */
    storagePath?: string | null;
    checksumSha256?: string | null;
  }): Promise<Resume> {
    const id = input.id ?? newId();
    const now = nowIso();
    await this.db
      .insertInto('resumes')
      .values({
        id,
        candidate_id: input.candidateId ?? null,
        file_name: input.fileName,
        mime_type: input.mimeType,
        size_bytes: input.sizeBytes,
        raw_text: input.rawText,
        page_count: input.pageCount,
        parser_version: input.parserVersion,
        extraction: toJson(input.extraction),
        ocr_needed: input.ocrNeeded,
        storage_path: input.storagePath ?? null,
        checksum_sha256: input.checksumSha256 ?? null,
        created_at: now,
      })
      .execute();
    return {
      id,
      candidateId: input.candidateId ?? null,
      fileName: input.fileName,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      rawText: input.rawText,
      pageCount: input.pageCount,
      parserVersion: input.parserVersion,
      extraction: input.extraction,
      fromOcrNeeded: input.ocrNeeded,
      storagePath: input.storagePath ?? null,
      checksumSha256: input.checksumSha256 ?? null,
      createdAt: now,
    };
  }

  async attachResume(candidateId: string, resumeId: string): Promise<void> {
    await this.db.updateTable('resumes').set({ candidate_id: candidateId }).where('id', '=', resumeId).execute();
    await this.db
      .updateTable('candidates')
      .set({ resume_id: resumeId, updated_at: nowIso() })
      .where('id', '=', candidateId)
      .execute();
  }

  async findResume(resumeId: string): Promise<Resume | null> {
    const row = await this.db.selectFrom('resumes').selectAll().where('id', '=', resumeId).executeTakeFirst();
    if (!row) return null;
    return mapResume(row);
  }

  /** Обновление снимка разбора резюме (например, после LLM-обогащения). */
  async updateResumeExtraction(
    resumeId: string,
    extraction: ResumeExtraction,
    parserVersion?: string,
  ): Promise<void> {
    const update: Record<string, unknown> = { extraction: toJson(extraction) };
    if (parserVersion) update.parser_version = parserVersion;
    await this.db.updateTable('resumes').set(update).where('id', '=', resumeId).execute();
    await audit(this.db, 'resume', resumeId, 'extraction_updated', {
      parserVersion: parserVersion ?? null,
      confidence: extraction.confidence,
    });
  }

  /**
   * Записывает результат разбора текста в резюме.
   *
   * В асинхронном режиме резюме создаётся «пустым» (текст появится позже),
   * поэтому извлечённый текст и число страниц нужно сохранить отдельно. Без
   * этого ломается всё, что читает текст резюме: LLM-обогащение получало пустой
   * документ, а поиск по резюме не работал.
   */
  async updateResumeText(
    resumeId: string,
    input: { rawText: string; pageCount: number; parserVersion: string; ocrNeeded: boolean; extraction: ResumeExtraction },
  ): Promise<void> {
    await this.db
      .updateTable('resumes')
      .set({
        raw_text: input.rawText,
        page_count: input.pageCount,
        parser_version: input.parserVersion,
        ocr_needed: input.ocrNeeded,
        extraction: toJson(input.extraction),
      })
      .where('id', '=', resumeId)
      .execute();
    await audit(this.db, 'resume', resumeId, 'text_extracted', {
      pageCount: input.pageCount,
      chars: input.rawText.length,
      ocrNeeded: input.ocrNeeded,
    });
  }

  /** Резюме, привязанное к кандидату (последнее по времени). */
  async resumeOfCandidate(candidateId: string): Promise<Resume | null> {
    const row = await this.db
      .selectFrom('resumes')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    if (!row) return null;
    return mapResume(row);
  }

  async resumeText(candidateId: string): Promise<string> {
    const candidate = await this.db
      .selectFrom('candidates')
      .select(['resume_id'])
      .where('id', '=', candidateId)
      .executeTakeFirst();
    if (!candidate?.resume_id) return '';
    const resume = await this.db
      .selectFrom('resumes')
      .select(['raw_text'])
      .where('id', '=', candidate.resume_id)
      .executeTakeFirst();
    return resume?.raw_text ?? '';
  }
}

/* ------------------------------------------------------------------ */
/* Матчи кандидат × вакансия                                           */
/* ------------------------------------------------------------------ */

export class MatchRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async upsertCandidateVacancy(input: {
    candidateId: string;
    vacancyId: string;
    score: number;
    criticalCoverage: number | null;
    niceCoverage: number | null;
    missingCritical: string[];
  }): Promise<CandidateVacancyMatch> {
    const now = nowIso();
    const existing = await this.db
      .selectFrom('candidate_vacancies')
      .select(['id'])
      .where('candidate_id', '=', input.candidateId)
      .where('vacancy_id', '=', input.vacancyId)
      .executeTakeFirst();
    const id = existing?.id ?? newId();
    if (existing) {
      await this.db
        .updateTable('candidate_vacancies')
        .set({
          score: input.score,
          critical_coverage: input.criticalCoverage,
          nice_coverage: input.niceCoverage,
          missing_critical: toJson(input.missingCritical),
          computed_at: now,
        })
        .where('id', '=', id)
        .execute();
    } else {
      await this.db
        .insertInto('candidate_vacancies')
        .values({
          id,
          candidate_id: input.candidateId,
          vacancy_id: input.vacancyId,
          score: input.score,
          critical_coverage: input.criticalCoverage,
          nice_coverage: input.niceCoverage,
          missing_critical: toJson(input.missingCritical),
          computed_at: now,
          created_at: now,
        })
        .execute();
    }
    return {
      id,
      candidateId: input.candidateId,
      vacancyId: input.vacancyId,
      score: input.score,
      criticalCoverage: input.criticalCoverage,
      niceCoverage: input.niceCoverage,
      missingCritical: input.missingCritical,
      computedAt: now,
    };
  }

  async findCandidateVacancy(candidateId: string, vacancyId: string): Promise<CandidateVacancyMatch | null> {
    const row = await this.db
      .selectFrom('candidate_vacancies')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .executeTakeFirst();
    if (!row) return null;
    return {
      id: row.id,
      candidateId: row.candidate_id,
      vacancyId: row.vacancy_id,
      score: row.score,
      criticalCoverage: row.critical_coverage,
      niceCoverage: row.nice_coverage,
      missingCritical: parseJson<string[]>(row.missing_critical, []),
      computedAt: row.computed_at,
    };
  }

  async listByVacancy(vacancyId: string): Promise<CandidateVacancyMatch[]> {
    const rows = await this.db
      .selectFrom('candidate_vacancies')
      .selectAll()
      .where('vacancy_id', '=', vacancyId)
      .orderBy('score', 'desc')
      .execute();
    return rows.map((row) => ({
      id: row.id,
      candidateId: row.candidate_id,
      vacancyId: row.vacancy_id,
      score: row.score,
      criticalCoverage: row.critical_coverage,
      niceCoverage: row.nice_coverage,
      missingCritical: parseJson<string[]>(row.missing_critical, []),
      computedAt: row.computed_at,
    }));
  }

  async listByCandidate(candidateId: string): Promise<CandidateVacancyMatch[]> {
    const rows = await this.db
      .selectFrom('candidate_vacancies')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .orderBy('score', 'desc')
      .execute();
    return rows.map((row) => ({
      id: row.id,
      candidateId: row.candidate_id,
      vacancyId: row.vacancy_id,
      score: row.score,
      criticalCoverage: row.critical_coverage,
      niceCoverage: row.nice_coverage,
      missingCritical: parseJson<string[]>(row.missing_critical, []),
      computedAt: row.computed_at,
    }));
  }

  async replaceRequirementMatches(
    candidateId: string,
    vacancyId: string,
    matches: Array<{
      requirementId: string;
      covered: boolean;
      method: string;
      evidence: string | null;
      confidence: number;
    }>,
  ): Promise<void> {
    await this.db
      .deleteFrom('candidate_requirement_matches')
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .execute();
    if (!matches.length) return;
    const now = nowIso();
    await this.db
      .insertInto('candidate_requirement_matches')
      .values(
        matches.map((m) => ({
          id: newId(),
          candidate_id: candidateId,
          vacancy_id: vacancyId,
          requirement_id: m.requirementId,
          covered: m.covered,
          method: m.method,
          evidence: m.evidence,
          confidence: m.confidence,
          created_at: now,
        })),
      )
      .execute();
  }

  async requirementMatches(candidateId: string, vacancyId: string): Promise<RequirementMatch[]> {
    const rows = await this.db
      .selectFrom('candidate_requirement_matches')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .execute();
    return rows.map((row) => ({
      id: row.id,
      candidateId: row.candidate_id,
      vacancyId: row.vacancy_id,
      requirementId: row.requirement_id,
      covered: asBool(row.covered),
      method: row.method as RequirementMatch['method'],
      evidence: row.evidence,
      confidence: row.confidence ?? 0,
    }));
  }

  /** Удаление расчётов кандидата — при обновлении профиля/требований. */
  async invalidateCandidate(candidateId: string, vacancyId?: string): Promise<void> {
    let query = this.db.deleteFrom('candidate_vacancies').where('candidate_id', '=', candidateId);
    let matchQuery = this.db.deleteFrom('candidate_requirement_matches').where('candidate_id', '=', candidateId);
    if (vacancyId) {
      query = query.where('vacancy_id', '=', vacancyId);
      matchQuery = matchQuery.where('vacancy_id', '=', vacancyId);
    }
    await query.execute();
    await matchQuery.execute();
  }
}

/* ------------------------------------------------------------------ */
/* Семантические выводы модели                                         */
/* ------------------------------------------------------------------ */

type SemanticRow = Selectable<Database['semantic_matches']>;

/**
 * Хранилище выводов модели по требованиям.
 *
 * Отдельно от решений HR намеренно: это разные источники с разной
 * ответственностью. Модель предлагает трактовку, человек принимает решение, и
 * в протоколе должно быть видно, кто именно закрыл требование.
 */
export class SemanticMatchRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  /** Выводы по паре кандидат×вакансия в виде карты по требованию. */
  async mapForCandidateVacancy(
    candidateId: string,
    vacancyId: string,
  ): Promise<Map<string, { covered: boolean; evidence: string | null; confidence: number; reason: string | null }>> {
    const rows = await this.db
      .selectFrom('semantic_matches')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .execute();
    const map = new Map<string, { covered: boolean; evidence: string | null; confidence: number; reason: string | null }>();
    for (const row of rows) {
      map.set(row.requirement_id, {
        covered: row.covered === 1,
        evidence: row.evidence,
        confidence: row.confidence,
        reason: row.reason,
      });
    }
    return map;
  }

  async listForCandidateVacancy(candidateId: string, vacancyId: string): Promise<SemanticRow[]> {
    return this.db
      .selectFrom('semantic_matches')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .execute();
  }

  /**
   * Заменяет выводы по паре кандидат×вакансия результатами нового прохода.
   *
   * Полная замена, а не слияние: проход моделью — это цельный снимок. Если
   * требование из вакансии удалили, его вывод тоже должен исчезнуть.
   */
  async replace(
    candidateId: string,
    vacancyId: string,
    findings: Array<{
      requirementId: string;
      covered: boolean;
      evidence: string | null;
      confidence: number;
      reason: string | null;
    }>,
    model: string | null,
  ): Promise<void> {
    await this.db
      .deleteFrom('semantic_matches')
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .execute();
    if (!findings.length) return;
    const now = nowIso();
    await this.db
      .insertInto('semantic_matches')
      .values(
        findings.map((finding) => ({
          id: newId(),
          candidate_id: candidateId,
          vacancy_id: vacancyId,
          requirement_id: finding.requirementId,
          covered: finding.covered ? 1 : 0,
          evidence: finding.evidence,
          confidence: finding.confidence,
          reason: finding.reason,
          model,
          created_at: now,
        })),
      )
      .execute();
    await audit(this.db, 'semantic_match', `${candidateId}/${vacancyId}`, 'updated', {
      vacancyId,
      count: findings.length,
      confirmed: findings.filter((finding) => finding.covered).length,
      model,
    });
  }

  /** Удаление выводов: используется при сбросе и очистке данных. */
  async removeForCandidate(candidateId: string, vacancyId?: string): Promise<void> {
    let query = this.db.deleteFrom('semantic_matches').where('candidate_id', '=', candidateId);
    if (vacancyId) query = query.where('vacancy_id', '=', vacancyId);
    await query.execute();
  }
}

/* ------------------------------------------------------------------ */
/* Разбор комментария до фиксации решения                              */
/* ------------------------------------------------------------------ */

/**
 * Хранилище разбора комментария, подготовленного до решения.
 *
 * Ключ (кандидат, вакансия) уникален: у пары один актуальный разбор. Запись
 * живёт от разбора до создания решения, после чего удаляется.
 */
export class PendingCommentAnalysisRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async save(input: {
    candidateId: string;
    vacancyId: string;
    analysis: unknown;
    comment: string;
    analyzedBy: string | null;
  }): Promise<void> {
    const now = nowIso();
    // Заменяем прежний разбор по паре: актуален последний.
    await this.db
      .deleteFrom('pending_comment_analysis')
      .where('candidate_id', '=', input.candidateId)
      .where('vacancy_id', '=', input.vacancyId)
      .execute();
    await this.db
      .insertInto('pending_comment_analysis')
      .values({
        id: newId(),
        candidate_id: input.candidateId,
        vacancy_id: input.vacancyId,
        analysis: toJson(input.analysis),
        comment: input.comment,
        analyzed_by: input.analyzedBy,
        created_at: now,
      })
      .execute();
  }

  async take(
    candidateId: string,
    vacancyId: string,
  ): Promise<{ analysis: unknown; comment: string; analyzedBy: string | null } | null> {
    const row = await this.db
      .selectFrom('pending_comment_analysis')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .executeTakeFirst();
    if (!row) return null;
    return {
      analysis: parseJson<unknown>(row.analysis, null),
      comment: row.comment,
      analyzedBy: row.analyzed_by,
    };
  }

  /** Удаляет разбор после того, как он попал в решение. */
  async clear(candidateId: string, vacancyId: string): Promise<void> {
    await this.db
      .deleteFrom('pending_comment_analysis')
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .execute();
  }
}

/* ------------------------------------------------------------------ */
/* Проверочные вопросы к интервью                                      */
/* ------------------------------------------------------------------ */

/**
 * Хранилище проверочных вопросов.
 *
 * Ключ (кандидат, вакансия, требование) уникален: у требования один актуальный
 * вопрос. Храним, чтобы вопрос не менялся между генерацией и интервью — иначе
 * рекрутер придёт на встречу с другим списком, чем видел вчера.
 */
export class InterviewQuestionRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async mapForCandidateVacancy(
    candidateId: string,
    vacancyId: string,
  ): Promise<
    Map<string, { question: string; lookFor: string | null; proof: string | null; verificationMethod: string | null; model: string | null }>
  > {
    const rows = await this.db
      .selectFrom('interview_questions')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .execute();
    const map = new Map<
      string,
      { question: string; lookFor: string | null; proof: string | null; verificationMethod: string | null; model: string | null }
    >();
    for (const row of rows) {
      map.set(row.requirement_id, {
        question: row.question,
        lookFor: row.look_for,
        proof: row.proof,
        verificationMethod: row.verification_method,
        model: row.model,
      });
    }
    return map;
  }

  /** Заменяет вопросы по паре кандидат×вакансия результатами новой генерации. */
  async replace(
    candidateId: string,
    vacancyId: string,
    items: Array<{ requirementId: string; question: string; lookFor: string | null; proof: string | null; verificationMethod: string | null }>,
    model: string | null,
  ): Promise<void> {
    await this.db
      .deleteFrom('interview_questions')
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .execute();
    if (!items.length) return;
    const now = nowIso();
    await this.db
      .insertInto('interview_questions')
      .values(
        items.map((item) => ({
          id: newId(),
          candidate_id: candidateId,
          vacancy_id: vacancyId,
          requirement_id: item.requirementId,
          question: item.question,
          look_for: item.lookFor,
          proof: item.proof,
          verification_method: item.verificationMethod,
          model,
          created_at: now,
        })),
      )
      .execute();
    await audit(this.db, 'interview_questions', `${candidateId}/${vacancyId}`, 'updated', {
      vacancyId,
      count: items.length,
      model,
    });
  }
}

/* ------------------------------------------------------------------ */
/* Ручные решения HR по требованиям                                    */
/* ------------------------------------------------------------------ */

type ReviewRow = Selectable<Database['requirement_reviews']>;

function mapReview(row: ReviewRow): RequirementReview {
  return {
    id: row.id,
    candidateId: row.candidate_id,
    vacancyId: row.vacancy_id,
    requirementId: row.requirement_id,
    state: (REVIEW_STATES as readonly string[]).includes(row.state) ? (row.state as ReviewState) : 'needs_check',
    comment: row.comment,
    reviewedBy: row.reviewed_by,
    reviewedByName: row.reviewed_by_name,
    reviewedAt: row.reviewed_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Хранилище ручных решений HR по требованиям.
 *
 * Ключ (кандидат, вакансия, требование) уникален: у требования одна актуальная
 * оценка человека. История изменений живёт в `audit_log`, а не в этой таблице —
 * иначе пришлось бы усложнять выборку «последнее решение» на каждом запросе.
 */
export class RequirementReviewRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  /** Все решения по паре кандидат×вакансия, в виде карты по требованию. */
  async mapForCandidateVacancy(candidateId: string, vacancyId: string): Promise<Map<string, RequirementReview>> {
    const rows = await this.db
      .selectFrom('requirement_reviews')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .execute();
    const map = new Map<string, RequirementReview>();
    for (const row of rows) map.set(row.requirement_id, mapReview(row));
    return map;
  }

  async listForCandidateVacancy(candidateId: string, vacancyId: string): Promise<RequirementReview[]> {
    const rows = await this.db
      .selectFrom('requirement_reviews')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .execute();
    return rows.map(mapReview);
  }

  /** Создаёт или заменяет решение HR по требованию. */
  async upsert(input: {
    candidateId: string;
    vacancyId: string;
    requirementId: string;
    state: ReviewState;
    comment: string | null;
    reviewedBy: string | null;
    reviewedByName: string | null;
  }): Promise<RequirementReview> {
    const now = nowIso();
    const existing = await this.db
      .selectFrom('requirement_reviews')
      .select(['id'])
      .where('candidate_id', '=', input.candidateId)
      .where('vacancy_id', '=', input.vacancyId)
      .where('requirement_id', '=', input.requirementId)
      .executeTakeFirst();

    const values = {
      state: input.state,
      comment: input.comment,
      reviewed_by: input.reviewedBy,
      reviewed_by_name: input.reviewedByName,
      reviewed_at: now,
      updated_at: now,
    };

    if (existing) {
      await this.db.updateTable('requirement_reviews').set(values).where('id', '=', existing.id).execute();
    } else {
      await this.db
        .insertInto('requirement_reviews')
        .values({ id: newId(), candidate_id: input.candidateId, vacancy_id: input.vacancyId, requirement_id: input.requirementId, created_at: now, ...values })
        .execute();
    }

    await audit(this.db, 'requirement_review', `${input.candidateId}/${input.requirementId}`, existing ? 'updated' : 'created', {
      state: input.state,
      comment: input.comment,
      vacancyId: input.vacancyId,
      by: input.reviewedByName ?? input.reviewedBy,
    });

    const row = await this.db
      .selectFrom('requirement_reviews')
      .selectAll()
      .where('candidate_id', '=', input.candidateId)
      .where('vacancy_id', '=', input.vacancyId)
      .where('requirement_id', '=', input.requirementId)
      .executeTakeFirstOrThrow();
    return mapReview(row);
  }

  /** Удаление решения: требование снова оценивается системой. */
  async remove(candidateId: string, vacancyId: string, requirementId: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom('requirement_reviews')
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .where('requirement_id', '=', requirementId)
      .executeTakeFirst();
    const removed = Number(result.numDeletedRows ?? 0) > 0;
    if (removed) {
      await audit(this.db, 'requirement_review', `${candidateId}/${requirementId}`, 'deleted', { vacancyId });
    }
    return removed;
  }
}

/* ------------------------------------------------------------------ */
/* Решения                                                             */
/* ------------------------------------------------------------------ */

type DecisionRow = Selectable<Database['decisions']>;

function mapDecision(row: DecisionRow): Decision {
  return {
    id: row.id,
    candidateId: row.candidate_id,
    vacancyId: row.vacancy_id,
    candidateVacancyId: row.candidate_vacancy_id,
    systemScore: row.system_score,
    criticalCoverage: row.critical_coverage,
    niceCoverage: row.nice_coverage,
    hrScore: row.hr_score,
    hrWeight: row.hr_weight,
    systemWeight: row.system_weight,
    rawScore: row.raw_score,
    finalScore: row.final_score,
    verdict: asVerdict(row.verdict),
    manualOverride: asBool(row.manual_override),
    overrideReason: row.override_reason,
    hrVerdict: row.hr_verdict ? asVerdict(row.hr_verdict) : null,
    recruiterComment: row.recruiter_comment,
    stage: (row.stage === 'screening' ? 'screening' : 'final') as Decision['stage'],
    commentAnalysis: parseJson<Decision['commentAnalysis']>(row.comment_analysis, null),
    interviewedBy: row.interviewed_by,
    previousDecisionId: row.previous_decision_id,
    modelVersion: row.model_version,
    modelHash: row.model_hash,
    stageScores: {
      lexical: row.lexical_score,
      semantic: row.semantic_score,
      review: row.review_score,
      model: row.model_score,
    },
    missingCritical: parseJson<string[]>(row.missing_critical, []),
    reasons: parseJson<string[]>(row.reasons, []),
    discrepancies: parseJson<Discrepancy[]>(row.discrepancies, []),
    aiText: parseJson<{ percent: number; verdict: TextVerdict } | null>(row.ai_check, null),
    decidedBy: row.decided_by,
    createdAt: row.created_at,
  };
}

export class DecisionRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async create(input: Omit<Decision, 'id' | 'createdAt'>): Promise<Decision> {
    const id = newId();
    const now = nowIso();
    await this.db
      .insertInto('decisions')
      .values({
        id,
        candidate_id: input.candidateId,
        vacancy_id: input.vacancyId,
        candidate_vacancy_id: input.candidateVacancyId,
        system_score: input.systemScore,
        critical_coverage: input.criticalCoverage,
        nice_coverage: input.niceCoverage,
        hr_score: input.hrScore,
        hr_weight: input.hrWeight,
        system_weight: input.systemWeight,
        raw_score: input.rawScore,
        final_score: input.finalScore,
        verdict: input.verdict,
        manual_override: input.manualOverride,
        override_reason: input.overrideReason,
        hr_verdict: input.hrVerdict,
        recruiter_comment: input.recruiterComment,
        stage: input.stage,
        comment_analysis: input.commentAnalysis ? toJson(input.commentAnalysis) : null,
        interviewed_by: input.interviewedBy,
        previous_decision_id: input.previousDecisionId,
        model_version: input.modelVersion,
        model_hash: input.modelHash,
        lexical_score: input.stageScores?.lexical ?? null,
        semantic_score: input.stageScores?.semantic ?? null,
        review_score: input.stageScores?.review ?? null,
        model_score: input.stageScores?.model ?? null,
        missing_critical: toJson(input.missingCritical),
        reasons: toJson(input.reasons),
        discrepancies: toJson(input.discrepancies),
        ai_check: input.aiText === null ? null : toJson(input.aiText),
        decided_by: input.decidedBy,
        created_at: now,
      })
      .execute();
    await audit(this.db, 'decision', id, 'created', {
      candidateId: input.candidateId,
      vacancyId: input.vacancyId,
      verdict: input.verdict,
      finalScore: input.finalScore,
    });
    return { ...input, id, createdAt: now };
  }

  async findById(id: string): Promise<Decision | null> {
    const row = await this.db.selectFrom('decisions').selectAll().where('id', '=', id).executeTakeFirst();
    return row ? mapDecision(row) : null;
  }

  /**
   * Прикладывает разбор комментария к уже принятому решению.
   *
   * Отдельный метод, а не update всего решения: решение неизменяемо, но
   * комментарий и его разбор — это пояснение к нему, и рекрутер может внести их
   * после фиксации.
   */
  async attachCommentAnalysis(
    decisionId: string,
    input: { comment: string; analysis: unknown; interviewedBy: string | null },
  ): Promise<void> {
    await this.db
      .updateTable('decisions')
      .set({
        recruiter_comment: input.comment,
        comment_analysis: toJson(input.analysis),
        interviewed_by: input.interviewedBy,
      })
      .where('id', '=', decisionId)
      .execute();
    await audit(this.db, 'decision', decisionId, 'comment_analysis_added', {
      commentLength: input.comment.length,
      interviewedBy: input.interviewedBy,
    });
  }

  async listByCandidate(candidateId: string): Promise<Decision[]> {
    const rows = await this.db
      .selectFrom('decisions')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .orderBy('created_at', 'desc')
      .execute();
    return rows.map(mapDecision);
  }

  /** Последнее решение кандидата по вакансии — для колонки статуса в рейтинге. */
  async latestForVacancy(vacancyId: string): Promise<Map<string, Decision>> {
    const rows = await this.db
      .selectFrom('decisions')
      .selectAll()
      .where('vacancy_id', '=', vacancyId)
      .orderBy('created_at', 'asc')
      .execute();
    const map = new Map<string, Decision>();
    for (const row of rows) map.set(row.candidate_id, mapDecision(row));
    return map;
  }

  async list(filter: { vacancyId?: string; from?: string; to?: string; verdict?: string } = {}): Promise<Decision[]> {
    let query = this.db.selectFrom('decisions').selectAll().orderBy('created_at', 'desc');
    if (filter.vacancyId) query = query.where('vacancy_id', '=', filter.vacancyId);
    if (filter.from) query = query.where('created_at', '>=', filter.from);
    if (filter.to) query = query.where('created_at', '<=', filter.to);
    if (filter.verdict) query = query.where('verdict', '=', filter.verdict);
    const rows = await query.execute();
    return rows.map(mapDecision);
  }

  /**
   * Поиск по истории решений с пагинацией.
   *
   * Ищем по имени кандидата и названию вакансии (join), потому что в интерфейсе
   * пользователь ищет «Иванов» или «Инженер-технолог», а не идентификаторы.
   */
  async search(params: {
    search?: string;
    vacancyId?: string;
    /** Фильтр по вердикту: удобно смотреть только отказы или только рекомендации. */
    verdict?: Verdict;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<{ items: Decision[]; total: number }> {
    const term = params.search?.trim().toLowerCase();
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    const offset = Math.max(params.offset ?? 0, 0);

    let base = this.db
      .selectFrom('decisions')
      .innerJoin('candidates', 'candidates.id', 'decisions.candidate_id')
      .innerJoin('vacancies', 'vacancies.id', 'decisions.vacancy_id');

    if (params.vacancyId) base = base.where('decisions.vacancy_id', '=', params.vacancyId);
    if (params.verdict) base = base.where('decisions.verdict', '=', params.verdict);
    if (params.from) base = base.where('decisions.created_at', '>=', params.from);
    if (params.to) base = base.where('decisions.created_at', '<=', params.to);
    // Поиск по имени/вакансии выполняем в приложении: см. комментарий в
    // CandidateRepository.search — SQLite не умеет регистронезависимый LIKE для
    // кириллицы, а HR ищет именно «Иванов» или «инженер».
    const rowsAll = await base
      .select([
        'decisions.id',
        'decisions.candidate_id',
        'decisions.vacancy_id',
        'decisions.candidate_vacancy_id',
        'decisions.system_score',
        'decisions.critical_coverage',
        'decisions.nice_coverage',
        'decisions.hr_score',
        'decisions.hr_weight',
        'decisions.system_weight',
        'decisions.raw_score',
        'decisions.final_score',
        'decisions.verdict',
        'decisions.manual_override',
        'decisions.override_reason',
        'decisions.hr_verdict',
        'decisions.recruiter_comment',
        'decisions.stage',
        'decisions.comment_analysis',
        'decisions.interviewed_by',
        'decisions.previous_decision_id',
        'decisions.model_version',
        'decisions.model_hash',
        'decisions.lexical_score',
        'decisions.semantic_score',
        'decisions.review_score',
        'decisions.model_score',
        'decisions.missing_critical',
        'decisions.reasons',
        'decisions.discrepancies',
        'decisions.ai_check',
        'decisions.decided_by',
        'decisions.created_at',
        'candidates.full_name as candidate_name',
        'vacancies.title as vacancy_title',
      ])
      .orderBy('decisions.created_at', 'desc')
      .execute();

    const filtered = term
      ? rowsAll.filter((row) => `${row.candidate_name} ${row.vacancy_title}`.toLowerCase().includes(term))
      : rowsAll;

    return {
      items: filtered.slice(offset, offset + limit).map((row) => mapDecision(row)),
      total: filtered.length,
    };
  }

  /** Строки для bias-аудита: группа по каналу отклика + вердикт. */
  async auditRows(filter: { vacancyId?: string | null } = {}): Promise<
    Array<{ sourceChannel: SourceChannel; verdict: Verdict; vacancyId: string; finalScore: number; createdAt: string }>
  > {
    let query = this.db
      .selectFrom('decisions')
      .innerJoin('candidates', 'candidates.id', 'decisions.candidate_id')
      .select([
        'candidates.source_channel as source_channel',
        'decisions.verdict as verdict',
        'decisions.vacancy_id as vacancy_id',
        'decisions.final_score as final_score',
        'decisions.created_at as created_at',
      ])
      .orderBy('decisions.created_at', 'asc');
    if (filter.vacancyId) query = query.where('decisions.vacancy_id', '=', filter.vacancyId);
    const rows = await query.execute();
    return rows.map((row) => ({
      sourceChannel: asSourceChannel(row.source_channel),
      verdict: asVerdict(row.verdict),
      vacancyId: row.vacancy_id,
      finalScore: row.final_score,
      createdAt: row.created_at,
    }));
  }
}

/* ------------------------------------------------------------------ */
/* Проверка текста (детектор ИИ-текста)                                */
/* ------------------------------------------------------------------ */

export class TextCheckRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async save(input: {
    candidateId: string;
    resumeId: string | null;
    percent: number;
    verdict: TextVerdict;
    fragments: TextFragment[];
    engine: string;
  }): Promise<TextCheck> {
    const id = newId();
    const now = nowIso();
    await this.db
      .insertInto('text_checks')
      .values({
        id,
        candidate_id: input.candidateId,
        resume_id: input.resumeId,
        percent: input.percent,
        verdict: input.verdict,
        fragments: toJson(input.fragments),
        engine: input.engine,
        created_at: now,
      })
      .execute();
    return { ...input, id, createdAt: now };
  }

  async latest(candidateId: string): Promise<TextCheck | null> {
    const row = await this.db
      .selectFrom('text_checks')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    if (!row) return null;
    return {
      id: row.id,
      candidateId: row.candidate_id,
      resumeId: row.resume_id,
      percent: row.percent,
      verdict: asTextVerdict(row.verdict),
      fragments: parseJson<TextFragment[]>(row.fragments, []),
      engine: row.engine,
      createdAt: row.created_at,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Аудит изменений (для API)                                           */
/* ------------------------------------------------------------------ */

export interface AuditEntry {
  id: string;
  entity: string;
  entityId: string;
  action: string;
  actor: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export class AuditRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async list(filter: { entity?: string; entityId?: string; action?: string; from?: string; to?: string; limit?: number } = {}): Promise<AuditEntry[]> {
    let query = this.db.selectFrom('audit_log').selectAll().orderBy('created_at', 'desc').limit(filter.limit ?? 100);
    if (filter.entity) query = query.where('entity', '=', filter.entity);
    if (filter.entityId) query = query.where('entity_id', '=', filter.entityId);
    if (filter.action) query = query.where('action', '=', filter.action);
    if (filter.from) query = query.where('created_at', '>=', filter.from);
    if (filter.to) query = query.where('created_at', '<=', filter.to);
    const rows = await query.execute();
    return rows.map((row) => ({
      id: row.id,
      entity: row.entity,
      entityId: row.entity_id,
      action: row.action,
      actor: row.actor,
      payload: parseJson<Record<string, unknown>>(row.payload, {}),
      createdAt: row.created_at,
    }));
  }

  /** Список сущностей и действий, встречающихся в журнале: для фильтров в UI. */
  async facets(): Promise<{ entities: string[]; actions: string[] }> {
    const rows = await this.db.selectFrom('audit_log').select(['entity', 'action']).execute();
    return {
      entities: [...new Set(rows.map((row) => row.entity))].sort(),
      actions: [...new Set(rows.map((row) => row.action))].sort(),
    };
  }
}

export { parseJson, toJson, asBool };
