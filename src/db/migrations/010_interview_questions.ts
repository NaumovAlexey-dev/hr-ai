import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';

/**
 * Проверочные вопросы по требованиям, которые резюме не подтвердило.
 *
 * Зачем хранить: вопрос формулирует модель, а спрашивает его человек на встрече
 * — иногда через несколько дней. Без хранения список пришлось бы генерировать
 * заново на каждое открытие карточки, тратя вызов модели; при этом важно, чтобы
 * вопрос оставался тем же, что видел рекрутер перед интервью.
 *
 * Отдельная таблица, а не столбцы в матчах: строки матчей полностью
 * перезаписываются при каждом пересчёте правил, и вопросы бы стирались.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('interview_questions')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('candidate_id', 'text', (c) => c.notNull().references('candidates.id').onDelete('cascade'))
    .addColumn('vacancy_id', 'text', (c) => c.notNull().references('vacancies.id').onDelete('cascade'))
    .addColumn('requirement_id', 'text', (c) => c.notNull().references('vacancy_requirements.id').onDelete('cascade'))
    .addColumn('question', 'text', (c) => c.notNull())
    /** На что смотреть в ответе: признак достаточного подтверждения. */
    .addColumn('look_for', 'text')
    /** Какое доказательство принять: документ, цифры, пример из практики. */
    .addColumn('proof', 'text')
    /** Способ проверки требования на момент генерации. */
    .addColumn('verification_method', 'text')
    .addColumn('model', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_interview_questions_unique')
    .on('interview_questions')
    .columns(['candidate_id', 'vacancy_id', 'requirement_id'])
    .unique()
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('interview_questions').execute();
}
