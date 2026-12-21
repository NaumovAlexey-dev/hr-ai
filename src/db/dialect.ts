import { sql, type RawBuilder } from 'kysely';

/**
 * Диалект-зависимые фрагменты SQL.
 *
 * Задача слоя: чтобы в миграциях и запросах не расползались «if sqlite … else
 * postgres» по всему коду. Здесь собраны в одном месте те немногие места, где
 * диалекты действительно расходятся (булев тип столбца, upsert, агрегаты).
 */
export type DialectName = 'sqlite' | 'postgres';

export function dialectNameFromUrl(url: string): DialectName {
  return url.startsWith('sqlite:') ? 'sqlite' : 'postgres';
}

/** Булев тип столбца: INTEGER 0/1 в SQLite, BOOLEAN в PostgreSQL. */
export function booleanColumnType(dialect: DialectName): 'integer' | 'boolean' {
  return dialect === 'sqlite' ? 'integer' : 'boolean';
}

/**
 * `INSERT ... ON CONFLICT ... DO UPDATE` — синтаксис совпадает у SQLite и
 * PostgreSQL (кроме необязательного `WHERE`), поэтому вынесено как хелпер,
 * чтобы не дублировать цепочку вызовов Kysely.
 */
export function upsertConflictColumns(columns: string[]): RawBuilder<unknown> {
  return sql.raw(columns.map((column) => `"${column}"`).join(', '));
}

/** Приведение к нижнему регистру, одинаково работающее в обоих диалектах. */
export function lower(value: RawBuilder<unknown> | string): RawBuilder<unknown> {
  return sql`lower(${value})`;
}
