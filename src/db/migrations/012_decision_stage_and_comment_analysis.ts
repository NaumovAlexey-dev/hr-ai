import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';

/**
 * Два сценария работы и разбор комментария рекрутера.
 *
 * Бизнес-процесс различает два события:
 *  - первичный отбор (screening) — собеседование ещё не прошло, решение
 *    принимается по резюме: правила, семантика, вопросы на встречу. Оценку HR
 *    здесь давать не за что, поэтому она не требуется;
 *  - итоговое решение (final) — собеседование прошло, рекрутер вносит
 *    комментарий, система разбирает его и показывает, что подтвердилось, что
 *    опровергнуто и какие появились риски.
 *
 * Комментарий разбирается моделью, но **не меняет балл автоматически**: он даёт
 * рекрутеру полную картину, решение остаётся за человеком. Храним разбор рядом с
 * решением, чтобы итог можно было объяснить и перепроверить.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  // Этап процесса. Существующие решения относим к итоговым: они уже приняты.
  await db.schema
    .alterTable('decisions')
    .addColumn('stage', 'text', (col) => col.notNull().defaultTo('final'))
    .execute();

  // Разбор комментария моделью: подтверждено, опровергнуто, риски, что проверить.
  await db.schema.alterTable('decisions').addColumn('comment_analysis', 'text').execute();

  // Кто провёл собеседование и внёс комментарий (при варианте А это рекрутер).
  await db.schema.alterTable('decisions').addColumn('interviewed_by', 'text').execute();

  // Первичный отбор мог не проводиться: тогда итоговое решение опирается только
  // на резюме и комментарий. Ссылка на предыдущее решение сохраняет связь.
  await db.schema.alterTable('decisions').addColumn('previous_decision_id', 'text').execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  for (const column of ['stage', 'comment_analysis', 'interviewed_by', 'previous_decision_id'] as const) {
    await db.schema.alterTable('decisions').dropColumn(column).execute();
  }
}
