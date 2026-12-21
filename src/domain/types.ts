/**
 * Доменные типы системы «HR-AI Аналитика».
 *
 * Слой типов намеренно не зависит от БД и от транспорта: его используют
 * и хранилище (маппинг строк), и бизнес-логика (расчёты), и API (DTO).
 */
import type { Role } from './roles.ts';

/* ------------------------------------------------------------------ */
/* Перечисления как union-типы: работают и в рантайме (массивы), и в TS */
/* ------------------------------------------------------------------ */

export const VERDICTS = ['approved', 'hold', 'rejected'] as const;

/**
 * Этапы процесса подбора.
 *
 * Разделение введено по требованию заказчика: первичный отбор идёт по резюме,
 * когда человека ещё не видели, а итоговое решение принимается после
 * собеседования с учётом комментария специалиста. Это разные события с разными
 * входными данными, поэтому и хранятся раздельно.
 */
export const DECISION_STAGES = ['screening', 'final'] as const;
export type DecisionStage = (typeof DECISION_STAGES)[number];

export const STAGE_LABELS: Record<DecisionStage, string> = {
  screening: 'Первичный отбор по резюме',
  final: 'Итоговое решение после собеседования',
};

/**
 * Разбор комментария рекрутера моделью.
 *
 * Важно: этот разбор **не меняет балл**. Он показывает, что подтвердилось, что
 * опровергнуто и какие появились риски, — решение остаётся за человеком.
 * Причина: если балл начнёт зависеть от формулировки свободного текста, итог
 * станет невоспроизводимым, а протокол — необъяснимым.
 */
export interface CommentAnalysis {
  /** Что специалист подтвердил по итогам встречи. */
  confirmed: string[];
  /** Что опровергнуто: в резюме было, на встрече не подтвердилось. */
  refuted: string[];
  /** Риски и сомнения, которые заметила модель в комментарии. */
  risks: string[];
  /** Что осталось проверить или уточнить. */
  toVerify: string[];
  /** Расхождения комментария с данными резюме. */
  contradictions: string[];
  /** Краткое резюме комментария. */
  summary: string | null;
  /** Модель, выполнившая разбор. */
  model: string | null;
  /** Автор комментария. */
  analyzedBy: string | null;
  createdAt: string;
}
export type Verdict = (typeof VERDICTS)[number];

export const VERDICT_LABELS: Record<Verdict, string> = {
  approved: 'РЕКОМЕНДОВАН',
  hold: 'НА ПАУЗЕ',
  rejected: 'ОТКАЗ',
};

export const SOURCE_CHANNELS = ['hh', 'referral', 'walkin', 'other'] as const;
export type SourceChannel = (typeof SOURCE_CHANNELS)[number];

export const SOURCE_LABELS: Record<SourceChannel, string> = {
  hh: 'hh.ru',
  referral: 'Рефералы',
  walkin: 'Прямое обращение',
  other: 'Не указан',
};

export const SKILL_KINDS = ['hard', 'soft', 'education', 'tool', 'language'] as const;
export type SkillKind = (typeof SKILL_KINDS)[number];

export const VERIFICATION_METHODS = [
  'Резюме',
  'Резюме + интервью',
  'Резюме + техническое интервью',
  'Резюме + тестовое задание',
  'Диплом/документ об образовании',
  'Резюме + подтверждение на интервью',
] as const;
export type VerificationMethod = (typeof VERIFICATION_METHODS)[number];

export const TEXT_VERDICTS = ['human', 'mixed', 'ai_generated'] as const;
export type TextVerdict = (typeof TEXT_VERDICTS)[number];

export const COVERAGE_METHODS = ['phrase', 'keyword', 'stem', 'synonym', 'years', 'manual', 'llm'] as const;
export type CoverageMethod = (typeof COVERAGE_METHODS)[number];

export const DISCREPANCY_TYPES = [
  'resume_missing_critical',
  'hr_above_system',
  'hr_below_system',
  'ai_text_suspicious',
  'experience_gap',
  'education_gap',
] as const;
export type DiscrepancyType = (typeof DISCREPANCY_TYPES)[number];

/**
 * Решение HR по конкретному требованию.
 *
 * needs_check — не «не подтверждено системой», а осознанный статус «вынести на
 * интервью»: HR увидел требование и решил, что проверить его по резюме нельзя.
 */
export const REVIEW_STATES = ['confirmed', 'needs_check', 'mismatch'] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export const REVIEW_LABELS: Record<ReviewState, string> = {
  confirmed: 'Подтверждено',
  needs_check: 'Требует проверки',
  mismatch: 'Не соответствует',
};

/**
 * Семантическая оценка требования моделью.
 *
 * Отдельный тип, а не расширение решения HR: это разные источники с разной
 * ответственностью. Модель предлагает трактовку, человек принимает решение.
 */
export interface SemanticFinding {
  requirementId: string;
  /** Модель считает требование подтверждённым. */
  covered: boolean;
  /** Дословная цитата из резюме, на которую опирается вывод. */
  evidence: string | null;
  /** Уверенность модели 0..1. */
  confidence: number;
  /** Краткое обоснование: почему так решила. */
  reason: string | null;
}

/**
 * Итог семантического прохода по неподтверждённым требованиям.
 * Хранится в снимке решения, чтобы протокол был воспроизводим.
 */
export interface SemanticReport {
  provider: string;
  model: string;
  /** Требования, которые отдавали модели (правила их не подтвердили). */
  requestedRequirements: string[];
  findings: SemanticFinding[];
  /** Сколько требований модель дополнительно подтвердила. */
  confirmed: number;
  /** Сколько требований модель сняла, хотя правила их подтверждали (редко). */
  rejected: number;
  tokens: { prompt: number | null; completion: number | null };
  latencyMs: number;
  /** Что помешало: пусто, если проход выполнен. */
  error: string | null;
}

export interface RequirementReview {
  id: string;
  candidateId: string;
  vacancyId: string;
  requirementId: string;
  state: ReviewState;
  comment: string | null;
  reviewedBy: string | null;
  reviewedByName: string | null;
  reviewedAt: string;
  updatedAt: string;
}

export const JOB_STATUSES = ['queued', 'running', 'done', 'failed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_KINDS = ['resume_parse', 'text_check', 'match_recompute'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/* ------------------------------------------------------------------ */
/* Сущности                                                            */
/* ------------------------------------------------------------------ */

export interface VacancyRequirement {
  id: string;
  vacancyId: string;
  seq: number;
  /** Текст требования так, как его видит HR. */
  text: string;
  /** true — must-have (критично), false — nice-to-have. */
  critical: boolean;
  /** Способ проверки требования на интервью/в документах. */
  verificationMethod: string;
  /** Вес внутри своей группы (по умолчанию 1). */
  weight: number;
  /** Уточнение/комментарий HR. */
  note: string | null;
}

export interface Vacancy {
  id: string;
  code: string | null;
  title: string;
  department: string | null;
  description: string | null;
  company: string;
  scoring: ScoringConfig;
  isArchived: boolean;
  createdAt: string;
  updatedAt: string;
  requirements?: VacancyRequirement[];
}

export interface ScoringConfig {
  /** Доля веса критичных требований (остальное — желательным). */
  criticalWeight: number;
  /** Вес оценки HR в итоговом балле (0..1). */
  hrWeightDefault: number;
  /** Порог «Рекомендован». */
  approveThreshold: number;
  /** Порог «Отказ» (ниже — отказ, между — на паузе). */
  rejectThreshold: number;
  /**
   * Вес оценки правила при смешении с моделью ранжирования (λ в формуле
   * `systemScore = λ · reviewScore + (1 − λ) · modelScore`).
   *
   * Применяется только когда модель действительно участвует в расчёте. Если
   * модель выключена или недоступна, слагаемое исключается целиком: иначе
   * балл упал бы пропорционально λ.
   */
  rankingModelWeight: number;
}

export const DEFAULT_SCORING: ScoringConfig = {
  criticalWeight: 0.7,
  hrWeightDefault: 0.5,
  approveThreshold: 70,
  rejectThreshold: 40,
  rankingModelWeight: 0.5,
};

export interface CandidateSkill {
  id: string;
  candidateId: string;
  name: string;
  kind: SkillKind;
  /** Откуда навык: resume_text | llm | manual. */
  source: string;
  confidence: number;
  years: number | null;
}

export interface ResumeExtraction {
  fullName: string | null;
  position: string | null;
  experienceText: string | null;
  experienceYears: number | null;
  education: string | null;
  educationLevel: string | null;
  skills: string[];
  softSkills: string[];
  tools: string[];
  languages: string[];
  emails: string[];
  phones: string[];
  cities: string[];
  companies: string[];
  age: number | null;
  confidence: number;
  warnings: string[];
  rawSections: Record<string, string>;
}

export interface Resume {
  id: string;
  candidateId: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  /** Извлечённый из PDF «сырой» текст (постранично склеенный). */
  rawText: string;
  pageCount: number;
  parserVersion: string;
  extraction: ResumeExtraction;
  fromOcrNeeded: boolean;
  /** Путь к оригиналу файла в хранилище (null — файл не сохранён). */
  storagePath: string | null;
  /** SHA-256 оригинала: проверка целостности при скачивании. */
  checksumSha256: string | null;
  createdAt: string;
}

export interface Candidate {
  id: string;
  fullName: string;
  /**
   * Подтверждено ли ФИО разбором резюме.
   * `false` — имя введено вручную (или взято из имени файла) и не найдено в
   * тексте резюме; интерфейс помечает такие карточки.
   */
  nameVerified: boolean;
  age: number | null;
  sourceChannel: SourceChannel;
  experienceText: string | null;
  experienceYears: number | null;
  education: string | null;
  educationLevel: string | null;
  resumeId: string | null;
  recruiterNote: string | null;
  contacts: { emails: string[]; phones: string[] };
  createdAt: string;
  updatedAt: string;
  skills?: CandidateSkill[];
}

export interface RequirementMatch {
  id: string;
  candidateId: string;
  vacancyId: string;
  requirementId: string;
  covered: boolean;
  method: CoverageMethod;
  evidence: string | null;
  confidence: number;
}

export interface CandidateVacancyMatch {
  id: string;
  candidateId: string;
  vacancyId: string;
  score: number;
  criticalCoverage: number | null;
  niceCoverage: number | null;
  missingCritical: string[];
  computedAt: string;
}

export interface TextCheck {
  id: string;
  candidateId: string;
  resumeId: string | null;
  percent: number;
  verdict: TextVerdict;
  fragments: TextFragment[];
  engine: string;
  createdAt: string;
}

export interface TextFragment {
  text: string;
  reason: string;
  weight?: number;
}

export interface CandidateVacancyHistoryRow {
  candidateVacancyId: string;
  candidateId: string;
  candidateName: string;
  vacancyId: string;
  vacancyTitle: string;
  sourceChannel: SourceChannel;
  systemScore: number | null;
  hrScore: number | null;
  hrWeight: number;
  finalScore: number;
  verdict: Verdict;
  manualOverride: boolean;
  decidedAt: string;
  decidedBy: string | null;
}

export interface Decision {
  id: string;
  candidateId: string;
  vacancyId: string;
  candidateVacancyId: string;
  systemScore: number;
  criticalCoverage: number | null;
  niceCoverage: number | null;
  hrScore: number;
  hrWeight: number;
  systemWeight: number;
  rawScore: number;
  finalScore: number;
  verdict: Verdict;
  manualOverride: boolean;
  overrideReason: string | null;
  hrVerdict: Verdict | null;
  recruiterComment: string | null;
  /** Этап процесса: первичный отбор или итоговое решение после собеседования. */
  stage: DecisionStage;
  /** Разбор комментария рекрутера моделью. Не влияет на балл — даёт картину. */
  commentAnalysis: CommentAnalysis | null;
  /** Кто провёл собеседование и внёс комментарий. */
  interviewedBy: string | null;
  /** Предыдущее решение по паре: связывает первичный отбор с итоговым. */
  previousDecisionId: string | null;
  /**
   * Версия и хэш модели ранжирования на момент расчёта.
   * `null` — модель была выключена, и решение посчитано правилом.
   */
  modelVersion: string | null;
  modelHash: string | null;
  /**
   * Разложение балла по стадиям на момент решения. `null` у решений, принятых до
   * появления разложения: восстанавливать его задним числом нельзя.
   */
  stageScores: {
    lexical: number | null;
    semantic: number | null;
    review: number | null;
    model: number | null;
  };
  missingCritical: string[];
  reasons: string[];
  discrepancies: Discrepancy[];
  aiText: { percent: number; verdict: TextVerdict } | null;
  decidedBy: string | null;
  createdAt: string;
}

export interface Discrepancy {
  type: DiscrepancyType;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  hint: string;
}

export interface BiasAuditRow {
  group: SourceChannel;
  label: string;
  decisions: number;
  recommended: number;
  selectionRate: number;
  parityRatio: number | null;
  status: 'ok' | 'below' | 'insufficient_data';
}

export interface BiasAuditResult {
  vacancyId: string | null;
  totalDecisions: number;
  threshold: number;
  rows: BiasAuditRow[];
  benchmark: SourceChannel | null;
  lowSample: boolean;
  narrative: string[];
}

export interface AlternativeVacancy {
  vacancyId: string;
  title: string;
  department: string | null;
  match: number;
  missingCritical: string[];
  reason: string;
}

export interface ScoreBreakdown {
  systemScore: number;
  /** Разложение балла по стадиям — для протокола и отчётов. */
  lexicalScore: number;
  semanticScore: number;
  reviewScore: number;
  modelScore: number | null;
  modelVersion: string | null;
  modelHash: string | null;
  criticalCoverage: number | null;
  niceCoverage: number | null;
  missingCritical: string[];
  hrScore: number;
  hrWeight: number;
  systemWeight: number;
  rawScore: number;
  finalScore: number;
  verdict: Verdict;
  manualOverride: boolean;
  formula: string;
  reasons: string[];
  discrepancies: Discrepancy[];
}

export interface User {
  id: string;
  email: string;
  /** scrypt-хеш; наружу через API никогда не отдаётся. */
  passwordHash: string;
  passwordSalt: string;
  role: Role;
  fullName: string;
  isActive: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/* ------------------------------------------------------------------ */
/* Ошибки предметной области                                           */
/* ------------------------------------------------------------------ */

export class DomainError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(code: string, message: string, statusCode = 400, details?: unknown) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class NotFoundError extends DomainError {
  constructor(entity: string, id: string) {
    super('not_found', `${entity} ${id} не найден`, 404, { entity, id });
    this.name = 'NotFoundError';
  }
}

export class ValidationError extends DomainError {
  constructor(message: string, details?: unknown) {
    super('validation_failed', message, 422, details);
    this.name = 'ValidationError';
  }
}
