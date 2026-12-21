import { Kysely, PostgresDialect, type Dialect } from 'kysely';
import pg from 'pg';
import { mkdirSync } from 'node:fs';
import { createRequire as nodeCreateRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { getConfig, sqliteFileFromUrl } from '../config/env.ts';
import type { Database } from './schema.ts';
import { BooleanNormalizerPlugin } from './plugins.ts';
import { NodeSqliteDialect } from './nodeSqliteDialect.ts';

/**
 * Подключение к БД.
 *
 * Диалект выбирается по DATABASE_URL:
 *   sqlite:./data/hr-ai.sqlite  — локальная разработка, демо, CI (файл или :memory:)
 *   postgres://...              — прод-контур (docker-compose)
 *
 * Драйвер SQLite выбирается переменной SQLITE_DRIVER:
 *   node    (по умолчанию) — встроенный `node:sqlite`, без нативной сборки;
 *   better3                — better-sqlite3, объявлен в optionalDependencies:
 *                            нужен редко, поэтому не тянет нативную сборку при
 *                            обычной установке (`npm run install:better3`).
 *
 * Обоснование: PostgreSQL — целевая продакшн-СУБД (конкурентная запись, аналитика,
 * репликация), а SQLite нужен, чтобы систему можно было поднять одной командой без
 * внешних сервисов. Схема и код репозиториев диалект-нейтральны, поэтому смена
 * диалекта не затрагивает бизнес-логику.
 */

let instance: Kysely<Database> | null = null;

export function createDb(url?: string): Kysely<Database> {
  const config = getConfig();
  const target = url ?? config.DATABASE_URL;
  const dialect = target.startsWith('sqlite:') ? createSqliteDialect(target) : createPostgresDialect(target);
  return new Kysely<Database>({
    dialect,
    // SQLite не умеет связывать boolean-параметры — нормализуем их в 1/0.
    plugins: target.startsWith('sqlite:') ? [new BooleanNormalizerPlugin()] : [],
    log: config.LOG_LEVEL === 'debug' ? ['query', 'error'] : ['error'],
  });
}

function createSqliteDialect(url: string): Dialect {
  const file = sqliteFileFromUrl(url);
  if (file !== ':memory:') mkdirSync(dirname(resolve(file)), { recursive: true });
  const driver = (process.env.SQLITE_DRIVER ?? 'node').toLowerCase();
  if (driver === 'better3' || driver === 'better-sqlite3') {
    // better-sqlite3 подгружается только при явном выборе драйвера: так мы не
    // тянем нативный модуль в базовый сценарий запуска.
    const requireLocal = nodeCreateRequire(import.meta.url);
    const { SqliteDialect } = requireLocal('kysely') as { SqliteDialect: new (config: { database: unknown }) => Dialect };
    const BetterSqlite3 = requireLocal('better-sqlite3') as typeof import('better-sqlite3');
    const sqlite = new BetterSqlite3(file);
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');
    sqlite.pragma('busy_timeout = 5000');
    return new SqliteDialect({ database: sqlite });
  }
  return new NodeSqliteDialect(file);
}

function createPostgresDialect(url: string): Dialect {
  if (!(url.startsWith('postgres://') || url.startsWith('postgresql://'))) {
    throw new Error(`Неподдерживаемый диалект БД: ${url}`);
  }
  return new PostgresDialect({
    pool: new pg.Pool({ connectionString: url, max: 10 }),
  });
}

export function getDb(): Kysely<Database> {
  if (!instance) instance = createDb();
  return instance;
}

export async function closeDb(): Promise<void> {
  if (instance) {
    await instance.destroy();
    instance = null;
  }
}

/** Признак диалекта для миграций и SQL-фрагментов, специфичных для СУБД. */
export type DialectName = 'sqlite' | 'postgres';

export function dialectNameOf(url: string): DialectName {
  return url.startsWith('sqlite:') ? 'sqlite' : 'postgres';
}
