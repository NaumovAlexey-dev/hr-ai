import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';

/**
 * Снимок расчёта: версия модели и разложение балла по стадиям.
 *
 * Зачем версия и хэш. Решение — неизменяемый снимок того, как считался балл. Если
 * модель переобучат, коэффициенты изменятся, и без версии нельзя будет ответить
 * на вопрос «чем считали это решение». Версия и хэш делают снимок
 * самодостаточным: по ним можно поднять ту же модель и повторить расчёт.
 *
 * Зачем стадии. Балл складывается из трёх источников (ядро, семантика, решения
 * специалиста) и, когда будет включена модель, ещё из модели. Хранить их
 * раздельно дешевле, чем восстанавливать по тексту арифметики: по ним строятся
 * отчёты о вкладе компонентов и проверяется, что разложение сходится.
 *
 * Старые решения остаются с NULL: для них разложение не вычислялось, и выдумывать
 * его нельзя — лучше честная пустота.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  // Решение: версия модели и разложение по стадиям.
  await db.schema.alterTable('decisions').addColumn('model_version', 'text').execute();
  await db.schema.alterTable('decisions').addColumn('model_hash', 'text').execute();
  await db.schema.alterTable('decisions').addColumn('lexical_score', 'real').execute();
  await db.schema.alterTable('decisions').addColumn('semantic_score', 'real').execute();
  await db.schema.alterTable('decisions').addColumn('review_score', 'real').execute();
  await db.schema.alterTable('decisions').addColumn('model_score', 'real').execute();

  // Задача: какой версией модели считался список. Нужно для запроса «какие
  // задачи считались версией N» — JSON-поле такого запроса не даёт.
  await db.schema.alterTable('jobs').addColumn('model_version', 'text').execute();
  await db.schema.alterTable('jobs').addColumn('model_hash', 'text').execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  for (const column of ['model_version', 'model_hash'] as const) {
    await db.schema.alterTable('jobs').dropColumn(column).execute();
  }
  for (const column of [
    'model_version',
    'model_hash',
    'lexical_score',
    'semantic_score',
    'review_score',
    'model_score',
  ] as const) {
    await db.schema.alterTable('decisions').dropColumn(column).execute();
  }
}
