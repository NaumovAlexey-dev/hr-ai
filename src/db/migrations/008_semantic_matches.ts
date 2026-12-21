import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';

/**
 * Результат семантического сопоставления по требованию.
 *
 * Отдельная таблица, а не столбцы в `candidate_requirement_matches`: строки
 * матчей полностью перезаписываются при каждом пересчёте правил, поэтому
 * выводы модели, сохранённые там, стирались бы при любом обновлении профиля.
 * Ключ (кандидат, вакансия, требование) уникален — у требования один
 * актуальный вывод модели, как и одно решение HR.
 *
 * `model` фиксирует источник: при смене модели старые оценки остаются
 * помеченными той моделью, которая их дала.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('semantic_matches')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('candidate_id', 'text', (c) => c.notNull().references('candidates.id').onDelete('cascade'))
    .addColumn('vacancy_id', 'text', (c) => c.notNull().references('vacancies.id').onDelete('cascade'))
    .addColumn('requirement_id', 'text', (c) => c.notNull().references('vacancy_requirements.id').onDelete('cascade'))
    .addColumn('covered', 'integer', (c) => c.notNull())
    .addColumn('evidence', 'text')
    .addColumn('confidence', 'real', (c) => c.notNull().defaultTo(0))
    .addColumn('reason', 'text')
    .addColumn('model', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_semantic_unique')
    .on('semantic_matches')
    .columns(['candidate_id', 'vacancy_id', 'requirement_id'])
    .unique()
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('semantic_matches').execute();
}
