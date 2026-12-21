import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';

/**
 * Миграция 005: прогресс выполнения задач.
 *
 * Интерфейсу нужно показывать, на каком шаге задача («распознаём текст»,
 * «уточняем профиль через ИИ»), а не только «в очереди / готово». Храним
 * человекочитаемый шаг и процент, чтобы панель загрузки не гадала.
 *
 * Значения по умолчанию заполняют уже существующие записи корректно:
 * выполненные — 100%, остальные — 0%.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  // Колонки добавляются к существующей таблице, поэтому NOT NULL задаём через
  // DEFAULT: иначе на непустой таблице изменение не применится.
  await db.schema.alterTable('jobs').addColumn('stage', 'text').execute();
  await db.schema.alterTable('jobs').addColumn('progress', 'integer', (c) => c.notNull().defaultTo(0)).execute();
  await db.updateTable('jobs').set({ progress: 100, stage: 'готово' }).where('status', '=', 'done').execute();
  await db.updateTable('jobs').set({ stage: 'в очереди' }).where('status', '=', 'queued').execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.alterTable('jobs').dropColumn('stage').execute();
  await db.schema.alterTable('jobs').dropColumn('progress').execute();
}
