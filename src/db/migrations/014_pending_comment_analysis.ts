import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';

/**
 * Разбор комментария, подготовленный до фиксации решения.
 *
 * Зачем: рекрутер разбирает комментарий, смотрит результат и только потом
 * принимает решение. Если хранить разбор сразу в решении, до его создания
 * хранить негде, и разбор теряется — итог остаётся без обоснования.
 *
 * Отдельная таблица с ключом (кандидат, вакансия): разбор прикладывается к
 * решению в момент его создания и удаляется. Незавершённый разбор хранится до
 * этого момента.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('pending_comment_analysis')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('candidate_id', 'text', (c) => c.notNull().references('candidates.id').onDelete('cascade'))
    .addColumn('vacancy_id', 'text', (c) => c.notNull().references('vacancies.id').onDelete('cascade'))
    /** Разбор целиком (JSON) — та же структура, что попадает в решение. */
    .addColumn('analysis', 'text', (c) => c.notNull())
    /** Комментарий, по которому сделан разбор: он тоже войдёт в решение. */
    .addColumn('comment', 'text', (c) => c.notNull())
    .addColumn('analyzed_by', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_pending_comment_analysis_unique')
    .on('pending_comment_analysis')
    .columns(['candidate_id', 'vacancy_id'])
    .unique()
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('pending_comment_analysis').execute();
}
