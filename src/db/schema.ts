import type { ColumnType, Generated, Insertable, Selectable, Updateable } from 'kysely';

/**
 * Схема БД в терминах Kysely.
 *
 * Диалект-нейтральность:
 *  - все идентификаторы — TEXT (uuid v4), чтобы одинаково работать в SQLite и PostgreSQL;
 *  - временные метки — TEXT (ISO-8601 UTC), проставляются приложением: это даёт
 *    побайтово одинаковое поведение на обоих диалектах и читаемые дампы;
 *  - булевы значения — INTEGER 0/1 (SQLite) и BOOLEAN (PostgreSQL) через ColumnType,
 *    наружу всегда отдаётся boolean;
 *  - JSON — TEXT с сериализацией в репозитории.
 */

type Timestamp = ColumnType<string, string | undefined, string | undefined>;
type Bool = ColumnType<boolean, boolean | number | undefined, boolean | number | undefined>;
type Json<T> = ColumnType<T, string | T | undefined, string | T | undefined>;

export interface VacanciesTable {
  id: string;
  code: string | null;
  title: string;
  department: string | null;
  description: string | null;
  company: string;
  scoring: Json<Record<string, unknown>>;
  is_archived: Bool;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface VacancyRequirementsTable {
  id: string;
  vacancy_id: string;
  seq: number;
  text: string;
  critical: Bool;
  verification_method: string;
  weight: ColumnType<number, number | undefined, number | undefined>;
  note: string | null;
  created_at: Timestamp;
}

export interface ResumesTable {
  id: string;
  candidate_id: string | null;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  raw_text: string;
  page_count: number;
  parser_version: string;
  extraction: Json<Record<string, unknown>>;
  ocr_needed: Bool;
  /** Путь к оригиналу файла относительно каталога хранилища (UPLOAD_DIR). */
  storage_path: string | null;
  /** SHA-256 загруженного файла: контроль целостности при скачивании. */
  checksum_sha256: string | null;
  created_at: Timestamp;
}

export interface CandidatesTable {
  id: string;
  full_name: string;
  /**
   * 1 — ФИО извлечено из резюме или введено осознанно; 0 — введено вручную и
   * разбором не подтверждено (показываем пометку в интерфейсе).
   */
  name_verified: number;
  age: number | null;
  source_channel: string;
  experience_text: string | null;
  experience_years: number | null;
  education: string | null;
  education_level: string | null;
  resume_id: string | null;
  recruiter_note: string | null;
  contacts: Json<Record<string, unknown>>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface CandidateSkillsTable {
  id: string;
  candidate_id: string;
  name: string;
  kind: string;
  source: string;
  confidence: ColumnType<number, number | undefined, number | undefined>;
  years: number | null;
  created_at: Timestamp;
}

export interface CandidateVacanciesTable {
  id: string;
  candidate_id: string;
  vacancy_id: string;
  score: ColumnType<number, number | undefined, number | undefined>;
  critical_coverage: number | null;
  nice_coverage: number | null;
  missing_critical: Json<string[]>;
  computed_at: Timestamp;
  created_at: Timestamp;
}

export interface CandidateRequirementMatchesTable {
  id: string;
  candidate_id: string;
  vacancy_id: string;
  requirement_id: string;
  covered: Bool;
  method: string;
  evidence: string | null;
  confidence: ColumnType<number, number | undefined, number | undefined>;
  created_at: Timestamp;
}

/**
 * Выводы модели по требованиям. Отдельная таблица: строки матчей
 * перезаписываются при каждом пересчёте правил, а выводы модели должны жить
 * до следующего семантического прохода.
 */
export interface SemanticMatchesTable {
  id: string;
  candidate_id: string;
  vacancy_id: string;
  requirement_id: string;
  /** 1 — модель подтвердила требование, 0 — нет. */
  covered: number;
  evidence: string | null;
  confidence: number;
  reason: string | null;
  model: string | null;
  created_at: Timestamp;
}

/**
 * Проверочные вопросы по требованиям, которые резюме не подтвердило.
 * Хранятся, чтобы вопрос не менялся между генерацией и интервью.
 */
export interface InterviewQuestionsTable {
  id: string;
  candidate_id: string;
  vacancy_id: string;
  requirement_id: string;
  question: string;
  look_for: string | null;
  proof: string | null;
  verification_method: string | null;
  model: string | null;
  created_at: Timestamp;
}

/**
 * Разбор комментария, подготовленный до фиксации решения. Прикладывается к
 * решению в момент его создания — иначе разбор потерялся бы.
 */
export interface PendingCommentAnalysisTable {
  id: string;
  candidate_id: string;
  vacancy_id: string;
  analysis: string;
  comment: string;
  analyzed_by: string | null;
  created_at: Timestamp;
}

export interface DecisionsTable {
  id: string;
  candidate_id: string;
  vacancy_id: string;
  candidate_vacancy_id: string;
  system_score: number;
  critical_coverage: number | null;
  nice_coverage: number | null;
  hr_score: number;
  hr_weight: number;
  system_weight: number;
  raw_score: number;
  final_score: number;
  verdict: string;
  manual_override: Bool;
  override_reason: string | null;
  hr_verdict: string | null;
  recruiter_comment: string | null;
  /** Этап процесса: `screening` — первичный отбор, `final` — итоговое решение. */
  stage: string;
  /** Разбор комментария рекрутера моделью (JSON) — не влияет на балл. */
  comment_analysis: string | null;
  /** Кто провёл собеседование и внёс комментарий. */
  interviewed_by: string | null;
  /** Предыдущее решение по этой паре: связь первичного отбора с итоговым. */
  previous_decision_id: string | null;
  /** Версия и хэш модели ранжирования на момент расчёта (NULL — модель выключена). */
  model_version: string | null;
  model_hash: string | null;
  /** Разложение балла по стадиям: ядро, семантика, решения специалиста, модель. */
  lexical_score: number | null;
  semantic_score: number | null;
  review_score: number | null;
  model_score: number | null;
  missing_critical: Json<string[]>;
  reasons: Json<string[]>;
  discrepancies: Json<unknown[]>;
  ai_check: Json<Record<string, unknown> | null>;
  decided_by: string | null;
  created_at: Timestamp;
}

export interface TextChecksTable {
  id: string;
  candidate_id: string;
  resume_id: string | null;
  percent: number;
  verdict: string;
  fragments: Json<unknown[]>;
  engine: string;
  created_at: Timestamp;
}

export interface LlmCallsTable {
  id: string;
  provider: string;
  model: string;
  operation: string;
  prompt_template_id: string | null;
  prompt_template_version: number | null;
  request: Json<Record<string, unknown>>;
  response: Json<Record<string, unknown> | null>;
  status: string;
  attempts: number;
  latency_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  error: string | null;
  candidate_id: string | null;
  vacancy_id: string | null;
  created_at: Timestamp;
}

export interface PromptTemplatesTable {
  id: string;
  code: string;
  title: string;
  version: number;
  body: string;
  variables: Json<string[]>;
  provider_hint: string | null;
  is_active: Bool;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface BiasAuditsTable {
  id: string;
  vacancy_id: string | null;
  threshold: number;
  total_decisions: number;
  rows: Json<unknown[]>;
  narrative: Json<string[]>;
  created_at: Timestamp;
}

export interface JobsTable {
  id: string;
  kind: string;
  status: string;
  payload: Json<Record<string, unknown>>;
  result: Json<Record<string, unknown> | null>;
  error: string | null;
  attempts: ColumnType<number, number | undefined, number | undefined>;
  /** Какой версией модели считался результат задачи (NULL — модель не участвовала). */
  model_version: string | null;
  model_hash: string | null;
  /** Человекочитаемый текущий шаг обработки для интерфейса. */
  stage: string | null;
  /** Прогресс 0..100. */
  progress: ColumnType<number, number | undefined, number | undefined>;
  created_at: Timestamp;
  started_at: string | null;
  finished_at: string | null;
}

export interface AuditLogTable {
  id: string;
  entity: string;
  entity_id: string;
  action: string;
  actor: string | null;
  payload: Json<Record<string, unknown>>;
  created_at: Timestamp;
}

export interface UsersTable {
  id: string;
  email: string;
  /** scrypt-хеш пароля в версионированном формате (см. lib/password.ts). */
  password_hash: string;
  password_salt: string;
  /** admin | manager | recruiter | viewer */
  role: string;
  full_name: string;
  is_active: Bool;
  /** true — пользователь обязан сменить пароль при следующем входе. */
  must_change_password: Bool;
  last_login_at: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface SessionsTable {
  id: string;
  /** sha256 от токена: сам токен хранится только в cookie клиента. */
  token_hash: string;
  user_id: string;
  expires_at: string;
  user_agent: string | null;
  ip: string | null;
  created_at: Timestamp;
}

export interface RequirementReviewsTable {
  id: string;
  candidate_id: string;
  vacancy_id: string;
  requirement_id: string;
  /** confirmed | needs_check | mismatch */
  state: string;
  comment: string | null;
  /** Кто принял решение: идентификатор и имя на момент решения. */
  reviewed_by: string | null;
  reviewed_by_name: string | null;
  reviewed_at: string;
  created_at: Timestamp;
  updated_at: Timestamp;
}


/** Реестр версий моделей (UC18). */
export interface ModelRegistryTable {
  model: string;
  version: string;
  status: string;
  artifact: string;
  manifest: string;
  hash: string;
  features: string;
  metrics: string;
  dataset: string | null;
  previous_version: string | null;
  registered_at: string;
  registered_by: string | null;
  activated_at: string | null;
  activated_by: string | null;
}

export interface Database {
  requirement_reviews: RequirementReviewsTable;
  users: UsersTable;
  sessions: SessionsTable;
  vacancies: VacanciesTable;
  vacancy_requirements: VacancyRequirementsTable;
  resumes: ResumesTable;
  candidates: CandidatesTable;
  candidate_skills: CandidateSkillsTable;
  candidate_vacancies: CandidateVacanciesTable;
  candidate_requirement_matches: CandidateRequirementMatchesTable;
  semantic_matches: SemanticMatchesTable;
  interview_questions: InterviewQuestionsTable;
  pending_comment_analysis: PendingCommentAnalysisTable;
  decisions: DecisionsTable;
  text_checks: TextChecksTable;
  llm_calls: LlmCallsTable;
  prompt_templates: PromptTemplatesTable;
  bias_audits: BiasAuditsTable;
  jobs: JobsTable;
  model_registry: ModelRegistryTable;
  audit_log: AuditLogTable;
}

export type VacancyRow = Selectable<VacanciesTable>;
export type NewVacancyRow = Insertable<VacanciesTable>;
export type VacancyUpdate = Updateable<VacanciesTable>;
export type CandidateRow = Selectable<CandidatesTable>;
export type NewCandidateRow = Insertable<CandidatesTable>;
export type CandidateUpdate = Updateable<CandidatesTable>;
export type RequirementRow = Selectable<VacancyRequirementsTable>;
export type { Generated };
