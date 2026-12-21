import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';
import { booleanColumnType, type DialectName } from '../dialect.ts';

/**
 * Миграция 001: базовая схема.
 *
 * Ключевые решения:
 *  - суррогатные ключи TEXT (uuid) вместо автоинкремента — позволяет
 *    генерировать id до вставки и переживать слияние баз (актуально, когда
 *    резюме импортируются пачками и связи строятся в памяти);
 *  - уникальные индексы защищают от дублей там, где это доменно важно
 *    (одно требование на вакансию в позиции seq, один match на пару
 *    кандидат+вакансия+требование, один активный промпт на код+версию);
 *  - внешние ключи с ON DELETE CASCADE: удаление вакансии/кандидата не
 *    оставляет «висячих» матчей;
 *  - денормализованные JSON-поля (reasons, discrepancies, extraction)
 *    хранят снимок вычислений на момент решения: отчёт должен быть
 *    воспроизводим даже после изменения требований вакансии.
 */
/**
 * Фабрика миграции для конкретного диалекта: провайдер миграций вызывает её и
 * получает обычный объект Migration. Так диалект-зависимый DDL (булев тип)
 * остаётся типизированным.
 */
export function forDialect(dialect: DialectName): { up: (db: Kysely<Database>) => Promise<void>; down: (db: Kysely<Database>) => Promise<void> } {
  return {
    up: (db) => up(db, dialect),
    down: (db) => down(db),
  };
}

export async function up(db: Kysely<Database>, dialect: DialectName = 'sqlite'): Promise<void> {
  // Булевы столбцы описываются диалект-зависимо: INTEGER 0/1 в SQLite (у него нет
  // булева типа) и BOOLEAN в PostgreSQL. Значения верхних слоёв — всегда boolean,
  // приведение делает BooleanNormalizerPlugin (SQLite) и pg (PostgreSQL).
  const bool = booleanColumnType(dialect);

  await db.schema
    .createTable('vacancies')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('code', 'text')
    .addColumn('title', 'text', (c) => c.notNull())
    .addColumn('department', 'text')
    .addColumn('description', 'text')
    .addColumn('company', 'text', (c) => c.notNull())
    .addColumn('scoring', 'text', (c) => c.notNull())
    .addColumn('is_archived', bool, (c) => c.notNull().defaultTo(false))
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema.createIndex('idx_vacancies_archived').on('vacancies').columns(['is_archived']).execute();
  await db.schema.createIndex('idx_vacancies_code').on('vacancies').columns(['code']).unique().execute();

  await db.schema
    .createTable('vacancy_requirements')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('vacancy_id', 'text', (c) => c.notNull().references('vacancies.id').onDelete('cascade'))
    .addColumn('seq', 'integer', (c) => c.notNull())
    .addColumn('text', 'text', (c) => c.notNull())
    .addColumn('critical', bool, (c) => c.notNull().defaultTo(false))
    .addColumn('verification_method', 'text', (c) => c.notNull())
    .addColumn('weight', 'real', (c) => c.notNull().defaultTo(1))
    .addColumn('note', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_req_vacancy')
    .on('vacancy_requirements')
    .columns(['vacancy_id', 'seq'])
    .execute();

  await db.schema
    .createTable('resumes')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('candidate_id', 'text')
    .addColumn('file_name', 'text', (c) => c.notNull())
    .addColumn('mime_type', 'text', (c) => c.notNull())
    .addColumn('size_bytes', 'integer', (c) => c.notNull().defaultTo(0))
    .addColumn('raw_text', 'text', (c) => c.notNull())
    .addColumn('page_count', 'integer', (c) => c.notNull().defaultTo(0))
    .addColumn('parser_version', 'text', (c) => c.notNull())
    .addColumn('extraction', 'text', (c) => c.notNull())
    .addColumn('ocr_needed', bool, (c) => c.notNull().defaultTo(false))
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema.createIndex('idx_resumes_candidate').on('resumes').columns(['candidate_id']).execute();

  await db.schema
    .createTable('candidates')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('full_name', 'text', (c) => c.notNull())
    .addColumn('age', 'integer')
    .addColumn('source_channel', 'text', (c) => c.notNull().defaultTo('other'))
    .addColumn('experience_text', 'text')
    .addColumn('experience_years', 'real')
    .addColumn('education', 'text')
    .addColumn('education_level', 'text')
    .addColumn('resume_id', 'text')
    .addColumn('recruiter_note', 'text')
    .addColumn('contacts', 'text', (c) => c.notNull())
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema.createIndex('idx_candidates_name').on('candidates').columns(['full_name']).execute();
  await db.schema.createIndex('idx_candidates_source').on('candidates').columns(['source_channel']).execute();

  await db.schema
    .createTable('candidate_skills')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('candidate_id', 'text', (c) => c.notNull().references('candidates.id').onDelete('cascade'))
    .addColumn('name', 'text', (c) => c.notNull())
    .addColumn('kind', 'text', (c) => c.notNull())
    .addColumn('source', 'text', (c) => c.notNull().defaultTo('resume_text'))
    .addColumn('confidence', 'real', (c) => c.notNull().defaultTo(1))
    .addColumn('years', 'real')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_skills_candidate')
    .on('candidate_skills')
    .columns(['candidate_id', 'kind'])
    .execute();

  await db.schema
    .createTable('candidate_vacancies')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('candidate_id', 'text', (c) => c.notNull().references('candidates.id').onDelete('cascade'))
    .addColumn('vacancy_id', 'text', (c) => c.notNull().references('vacancies.id').onDelete('cascade'))
    .addColumn('score', 'real', (c) => c.notNull().defaultTo(0))
    .addColumn('critical_coverage', 'real')
    .addColumn('nice_coverage', 'real')
    .addColumn('missing_critical', 'text', (c) => c.notNull().defaultTo('[]'))
    .addColumn('computed_at', 'text', (c) => c.notNull())
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_cv_unique')
    .on('candidate_vacancies')
    .columns(['candidate_id', 'vacancy_id'])
    .unique()
    .execute();

  await db.schema
    .createTable('candidate_requirement_matches')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('candidate_id', 'text', (c) => c.notNull().references('candidates.id').onDelete('cascade'))
    .addColumn('vacancy_id', 'text', (c) => c.notNull().references('vacancies.id').onDelete('cascade'))
    .addColumn('requirement_id', 'text', (c) => c.notNull().references('vacancy_requirements.id').onDelete('cascade'))
    .addColumn('covered', bool, (c) => c.notNull().defaultTo(false))
    .addColumn('method', 'text', (c) => c.notNull())
    .addColumn('evidence', 'text')
    .addColumn('confidence', 'real', (c) => c.notNull().defaultTo(0))
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_crm_unique')
    .on('candidate_requirement_matches')
    .columns(['candidate_id', 'vacancy_id', 'requirement_id'])
    .unique()
    .execute();

  await db.schema
    .createTable('decisions')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('candidate_id', 'text', (c) => c.notNull().references('candidates.id').onDelete('cascade'))
    .addColumn('vacancy_id', 'text', (c) => c.notNull().references('vacancies.id').onDelete('cascade'))
    .addColumn('candidate_vacancy_id', 'text', (c) => c.notNull())
    .addColumn('system_score', 'real', (c) => c.notNull())
    .addColumn('critical_coverage', 'real')
    .addColumn('nice_coverage', 'real')
    .addColumn('hr_score', 'real', (c) => c.notNull())
    .addColumn('hr_weight', 'real', (c) => c.notNull())
    .addColumn('system_weight', 'real', (c) => c.notNull())
    .addColumn('raw_score', 'real', (c) => c.notNull())
    .addColumn('final_score', 'real', (c) => c.notNull())
    .addColumn('verdict', 'text', (c) => c.notNull())
    .addColumn('manual_override', bool, (c) => c.notNull().defaultTo(false))
    .addColumn('override_reason', 'text')
    .addColumn('hr_verdict', 'text')
    .addColumn('recruiter_comment', 'text')
    .addColumn('missing_critical', 'text', (c) => c.notNull().defaultTo('[]'))
    .addColumn('reasons', 'text', (c) => c.notNull().defaultTo('[]'))
    .addColumn('discrepancies', 'text', (c) => c.notNull().defaultTo('[]'))
    .addColumn('ai_check', 'text')
    .addColumn('decided_by', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_decisions_vacancy')
    .on('decisions')
    .columns(['vacancy_id', 'created_at'])
    .execute();
  await db.schema
    .createIndex('idx_decisions_candidate')
    .on('decisions')
    .columns(['candidate_id', 'created_at'])
    .execute();

  await db.schema
    .createTable('text_checks')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('candidate_id', 'text', (c) => c.notNull().references('candidates.id').onDelete('cascade'))
    .addColumn('resume_id', 'text')
    .addColumn('percent', 'real', (c) => c.notNull())
    .addColumn('verdict', 'text', (c) => c.notNull())
    .addColumn('fragments', 'text', (c) => c.notNull().defaultTo('[]'))
    .addColumn('engine', 'text', (c) => c.notNull())
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_text_checks_candidate')
    .on('text_checks')
    .columns(['candidate_id', 'created_at'])
    .execute();

  await db.schema
    .createTable('llm_calls')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('provider', 'text', (c) => c.notNull())
    .addColumn('model', 'text', (c) => c.notNull())
    .addColumn('operation', 'text', (c) => c.notNull())
    .addColumn('prompt_template_id', 'text')
    .addColumn('prompt_template_version', 'integer')
    .addColumn('request', 'text', (c) => c.notNull())
    .addColumn('response', 'text')
    .addColumn('status', 'text', (c) => c.notNull())
    .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(1))
    .addColumn('latency_ms', 'integer', (c) => c.notNull().defaultTo(0))
    .addColumn('prompt_tokens', 'integer')
    .addColumn('completion_tokens', 'integer')
    .addColumn('error', 'text')
    .addColumn('candidate_id', 'text')
    .addColumn('vacancy_id', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_llm_calls_created')
    .on('llm_calls')
    .columns(['created_at'])
    .execute();

  await db.schema
    .createTable('prompt_templates')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('code', 'text', (c) => c.notNull())
    .addColumn('title', 'text', (c) => c.notNull())
    .addColumn('version', 'integer', (c) => c.notNull().defaultTo(1))
    .addColumn('body', 'text', (c) => c.notNull())
    .addColumn('variables', 'text', (c) => c.notNull().defaultTo('[]'))
    .addColumn('provider_hint', 'text')
    .addColumn('is_active', bool, (c) => c.notNull().defaultTo(true))
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_prompt_code_version')
    .on('prompt_templates')
    .columns(['code', 'version'])
    .unique()
    .execute();

  await db.schema
    .createTable('bias_audits')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('vacancy_id', 'text')
    .addColumn('threshold', 'real', (c) => c.notNull())
    .addColumn('total_decisions', 'integer', (c) => c.notNull())
    .addColumn('rows', 'text', (c) => c.notNull())
    .addColumn('narrative', 'text', (c) => c.notNull())
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createTable('jobs')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('kind', 'text', (c) => c.notNull())
    .addColumn('status', 'text', (c) => c.notNull().defaultTo('queued'))
    .addColumn('payload', 'text', (c) => c.notNull())
    .addColumn('result', 'text')
    .addColumn('error', 'text')
    .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(0))
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addColumn('started_at', 'text')
    .addColumn('finished_at', 'text')
    .execute();

  await db.schema.createIndex('idx_jobs_status').on('jobs').columns(['status', 'created_at']).execute();

  await db.schema
    .createTable('audit_log')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('entity', 'text', (c) => c.notNull())
    .addColumn('entity_id', 'text', (c) => c.notNull())
    .addColumn('action', 'text', (c) => c.notNull())
    .addColumn('actor', 'text')
    .addColumn('payload', 'text', (c) => c.notNull().defaultTo('{}'))
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_audit_entity')
    .on('audit_log')
    .columns(['entity', 'entity_id', 'created_at'])
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  for (const table of [
    'audit_log',
    'jobs',
    'bias_audits',
    'prompt_templates',
    'llm_calls',
    'text_checks',
    'decisions',
    'candidate_requirement_matches',
    'candidate_vacancies',
    'candidate_skills',
    'candidates',
    'resumes',
    'vacancy_requirements',
    'vacancies',
  ] as const) {
    await db.schema.dropTable(table).ifExists().execute();
  }
  // Kysely создаёт и обслуживает собственную таблицу миграций; пользовательские
  // таблицы удалены выше, отдельного шага не требуется.
}
