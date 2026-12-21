import { z } from 'zod';
import { DECISION_STAGES, SOURCE_CHANNELS, VERIFICATION_METHODS, VERDICTS } from './types.ts';

/**
 * Схемы запросов API (валидация на входе).
 *
 * Принцип: валидация происходит на границе системы (HTTP), в одном месте —
 * дальше по коду данные уже считаются проверенными. Это убирает «защитное
 * программирование» из сервисов и делает контракт API явным для фронтенда.
 */

const uuid = z.string().min(1).max(64);

export const scoringSchema = z.object({
  criticalWeight: z.number().min(0).max(1).optional(),
  hrWeightDefault: z.number().min(0).max(1).optional(),
  approveThreshold: z.number().min(0).max(100).optional(),
  rejectThreshold: z.number().min(0).max(100).optional(),
});

export const requirementInputSchema = z.object({
  text: z.string().min(2).max(500),
  critical: z.boolean().optional(),
  verificationMethod: z.enum(VERIFICATION_METHODS).or(z.string().min(2).max(120)).optional(),
  weight: z.number().min(0.1).max(10).optional(),
  note: z.string().max(500).nullable().optional(),
});

export const createVacancySchema = z
  .object({
    title: z.string().min(2).max(200),
    department: z.string().max(200).nullable().optional(),
    description: z.string().max(5000).nullable().optional(),
    company: z.string().max(200).optional(),
    code: z.string().max(60).nullable().optional(),
    scoring: scoringSchema.optional(),
    requirements: z.array(requirementInputSchema).max(100).optional(),
    requirementsRaw: z.string().max(20000).optional(),
  })
  .refine((data) => (data.requirements?.length ?? 0) > 0 || (data.requirementsRaw ?? '').trim().length > 0, {
    message: 'Нужно передать требования: массив `requirements` или текст `requirementsRaw`',
    path: ['requirements'],
  });

export const updateVacancySchema = z.object({
  title: z.string().min(2).max(200).optional(),
  department: z.string().max(200).nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
  company: z.string().max(200).optional(),
  code: z.string().max(60).nullable().optional(),
  isArchived: z.boolean().optional(),
  scoring: scoringSchema.optional(),
});

export const replaceRequirementsSchema = z.object({
  requirements: z.array(requirementInputSchema).min(1).max(100),
});

export const parseRequirementsSchema = z.object({
  raw: z.string().min(3).max(20000),
});

export const createCandidateSchema = z.object({
  fullName: z.string().min(2).max(200),
  age: z.number().int().min(14).max(80).nullable().optional(),
  sourceChannel: z.enum(SOURCE_CHANNELS).optional(),
  experienceText: z.string().max(200).nullable().optional(),
  experienceYears: z.number().min(0).max(60).nullable().optional(),
  education: z.string().max(500).nullable().optional(),
  educationLevel: z.string().max(120).nullable().optional(),
  recruiterNote: z.string().max(4000).nullable().optional(),
  contacts: z
    .object({ emails: z.array(z.string().email()).max(10), phones: z.array(z.string().max(40)).max(10) })
    .optional(),
  skills: z
    .array(
      z.object({
        name: z.string().min(1).max(120),
        kind: z.enum(['hard', 'soft', 'education', 'tool', 'language']),
        confidence: z.number().min(0).max(1).optional(),
        years: z.number().min(0).max(60).nullable().optional(),
      }),
    )
    .max(200)
    .optional(),
});

export const updateCandidateSchema = createCandidateSchema.partial();

export const uploadResumeQuerySchema = z.object({
  candidateId: uuid.optional(),
  /** Прогнать разбор через LLM сразу после загрузки (иначе — по конфигу). */
  enrich: z
    .preprocess((value) => (value === 'true' ? true : value === 'false' ? false : value), z.boolean())
    .optional(),
  /** true — разобрать в этом же запросе, не ставя задачу в очередь. */
  sync: z
    .preprocess((value) => (value === 'true' ? true : value === 'false' ? false : value), z.boolean())
    .optional(),
  /**
   * Готовый текст резюме. Используется интерфейсом, когда файла нет (текст
   * введён вручную): сервер применяет тот же пайплайн разбора, что и для PDF.
   */
  resumeText: z.string().max(200000).optional(),
  fullName: z.string().min(2).max(200).optional(),
  sourceChannel: z.enum(SOURCE_CHANNELS).optional(),
  age: z.coerce.number().int().min(14).max(80).optional(),
  recruiterNote: z.string().max(4000).optional(),
});

/** Разбор комментария рекрутера: структура, которую готовит сервис разбора. */
export const commentAnalysisPayloadSchema = z.object({
  confirmed: z.array(z.string().max(500)).max(20),
  refuted: z.array(z.string().max(500)).max(20),
  risks: z.array(z.string().max(500)).max(20),
  toVerify: z.array(z.string().max(500)).max(20),
  contradictions: z.array(z.string().max(500)).max(20),
  summary: z.string().max(1000).nullable(),
  model: z.string().max(200).nullable(),
  analyzedBy: z.string().max(200).nullable(),
  createdAt: z.string().max(40),
});

export const decisionSchema = z
  .object({
    candidateId: uuid,
    vacancyId: uuid,
    hrScore: z.number().min(0).max(100),
    hrWeight: z.number().min(0).max(1).optional(),
    recruiterComment: z.string().max(4000).nullable().optional(),
    /**
     * Этап процесса. Если не указан, определяется по наличию комментария:
     * комментарий по итогам собеседования означает итоговое решение.
     */
    stage: z.enum(DECISION_STAGES).optional(),
    /** Разбор комментария моделью: приходит с клиента уже готовым. */
    commentAnalysis: commentAnalysisPayloadSchema.nullable().optional(),
    /** Кто провёл собеседование и внёс комментарий. */
    interviewedBy: z.string().max(200).nullable().optional(),
    hrVerdict: z.enum(VERDICTS).nullable().optional(),
    manualOverride: z.boolean().optional(),
    overrideReason: z.string().max(2000).nullable().optional(),
    decidedBy: z.string().max(200).nullable().optional(),
    recompute: z.boolean().optional(),
  })
  .refine((data) => !data.manualOverride || (data.overrideReason ?? '').trim().length >= 3, {
    message: 'Ручное решение требует обоснования (минимум 3 символа)',
    path: ['overrideReason'],
  });

export const rankingQuerySchema = z.object({ vacancyId: uuid });

/**
 * Массовое решение по списку кандидатов.
 *
 * Оценка HR выводится из вердикта (рекомендую → 85, на паузе → 55,
 * отказать → 25) и подписывается как групповая: это осознанное действие
 * «пачкой», а не индивидуальная оценка после собеседования. Так массовая
 * работа не подменяет собой решение по конкретному человеку.
 */
export const batchDecisionSchema = z.object({
  vacancyId: uuid,
  candidateIds: z.array(uuid).min(1).max(200),
  verdict: z.enum(VERDICTS),
  comment: z.string().max(4000).nullable().optional(),
  dryRun: z.boolean().optional(),
});

/**
 * Разбор комментария рекрутера по итогам собеседования.
 *
 * `save=true` — сразу приложить разбор к ближайшему решению по паре
 * кандидат×вакансия, чтобы он попал в протокол.
 */
export const commentAnalysisSchema = z.object({
  comment: z.string().min(1).max(4000),
  promptCode: z.string().min(2).max(80).optional(),
  save: z.boolean().optional(),
});

/** Параметры генерации проверочных вопросов к интервью. */
export const interviewQuestionsSchema = z.object({
  promptCode: z.string().min(2).max(80).optional(),
  /** true — перегенерировать, даже если сохранённые вопросы есть. */
  regenerate: z.boolean().optional(),
});

export const BATCH_SCORE_BY_VERDICT = { approved: 85, hold: 55, rejected: 25 } as const;

export const auditQuerySchema = z.object({
  vacancyId: uuid.optional(),
  threshold: z.coerce.number().min(0).max(1).optional(),
  minSample: z.coerce.number().int().min(1).max(1000).optional(),
  format: z.enum(['json', 'csv']).optional(),
  persist: z
    .preprocess((value) => (value === 'true' ? true : value === 'false' ? false : value), z.boolean())
    .optional(),
});

export const promptCreateSchema = z.object({
  code: z.string().min(2).max(80),
  title: z.string().min(2).max(200),
  body: z.string().min(10).max(40000),
  variables: z.array(z.string().max(80)).max(50).optional(),
  providerHint: z.string().max(200).nullable().optional(),
});

export const enrichResumeSchema = z.object({
  candidateId: uuid,
  /** Код шаблона промпта; по умолчанию resume_extract. */
  promptCode: z.string().min(2).max(80).optional(),
  /** true — перезаписать поля, которые парсер уже заполнил. */
  force: z.boolean().optional(),
});

export const llmRunSchema = z.object({
  code: z.string().min(2).max(80),
  variables: z.record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.record(z.unknown())])),
  operation: z.string().max(80).optional(),
  candidateId: uuid.optional(),
  vacancyId: uuid.optional(),
  json: z.boolean().optional(),
});

/**
 * Админка: массовое удаление. Требует либо явного списка id, либо флага «все»
 * вместе с текстовым подтверждением — защита от случайного клика.
 */
export const adminBulkDeleteSchema = z.object({
  entity: z.enum(['vacancies', 'candidates', 'decisions', 'resumes', 'text_checks', 'llm_calls', 'audit_log']),
  ids: z.array(z.string().min(1).max(64)).max(500).optional(),
  all: z.boolean().optional(),
  confirm: z.string().max(40).optional(),
});

/** Список файлов хранилища для обслуживания (только админ). */
export const adminStorageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export const adminResetSchema = z.object({
  confirm: z.string().max(40),
});

/** Вход в систему. */
export const loginSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(200),
});

/** Смена собственного пароля. */
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(8).max(200),
});

/** Создание пользователя администратором. */
export const createUserSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(8).max(200),
  role: z.enum(['admin', 'manager', 'recruiter', 'viewer']),
  fullName: z.string().min(2).max(200),
  mustChangePassword: z.boolean().optional(),
});

/** Правка пользователя: роль, имя, активность. */
export const updateUserSchema = z.object({
  role: z.enum(['admin', 'manager', 'recruiter', 'viewer']).optional(),
  fullName: z.string().min(2).max(200).optional(),
  isActive: z.boolean().optional(),
});

/**
 * Запуск семантического сопоставления.
 *
 * `promptCode` позволяет временно подставить другую версию шаблона промпта —
 * нужно для сравнения качества формулировок без правки кода.
 */
export const semanticMatchSchema = z.object({
  promptCode: z.string().min(2).max(80).optional(),
  /** true — не сохранять выводы (только посмотреть результат). */
  dryRun: z.boolean().optional(),
});

/**
 * Ручное решение HR по требованию.
 * `state: null` — снять решение (требование снова оценивается системой).
 */
export const reviewRequirementSchema = z.object({
  state: z.enum(['confirmed', 'needs_check', 'mismatch']).nullable(),
  comment: z.string().max(1000).nullable().optional(),
});

/**
 * Поиск и пагинация кандидатов.
 * `full=true` — отдать весь список (нужно интерфейсу для рейтинга).
 */
export const candidatesQuerySchema = z.object({
  search: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  sourceChannel: z.enum(['hh', 'referral', 'walkin', 'other']).optional(),
  full: z
    .preprocess((value) => (value === 'true' ? true : value === 'false' ? false : value), z.boolean())
    .optional(),
});

/** Параметры списка фоновых задач. */
export const jobsQuerySchema = z.object({
  status: z.enum(['queued', 'running', 'done', 'failed']).optional(),
  kind: z.enum(['resume_parse', 'text_check', 'match_recompute']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const decisionsQuerySchema = z.object({
  vacancyId: uuid.optional(),
  search: z.string().max(200).optional(),
  verdict: z.enum(['approved', 'hold', 'rejected']).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

/** Фильтры журнала аудита: по сущности, действию, автору и периоду. */
export const auditLogQuerySchema = z.object({
  entity: z.string().max(60).optional(),
  entityId: z.string().max(64).optional(),
  action: z.string().max(80).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

export const listQuerySchema = z.object({
  entity: z.string().max(60).optional(),
  entityId: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  includeArchived: z
    .preprocess((value) => (value === 'true' ? true : value === 'false' ? false : value), z.boolean())
    .optional(),
});
