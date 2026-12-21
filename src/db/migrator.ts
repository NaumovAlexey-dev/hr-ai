import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { Kysely, Migrator, type Migration, type MigrationProvider } from 'kysely';
import type { Database } from './schema.ts';
import { getLogger } from '../lib/logger.ts';
import { getConfig } from '../config/env.ts';
import { dialectNameFromUrl, type DialectName } from './dialect.ts';

/**
 * Провайдер миграций: читает каталог migrations, подхватывая файлы вида NNN_name.ts.
 * Имена файлов сортируются лексикографически — поэтому префикс с ведущими нулями.
 */
class FolderMigrationProvider implements MigrationProvider {
  private readonly folder: string;
  private readonly dialect: DialectName;

  constructor(folder: string, dialect: DialectName) {
    this.folder = folder;
    this.dialect = dialect;
  }

  async getMigrations(): Promise<Record<string, Migration>> {
    const dir = dirname(fileURLToPath(import.meta.url));
    const folder = join(dir, this.folder);
    const files = readdirSync(folder)
      .filter((f) => /^\d+_.*\.ts$/.test(f))
      .sort();
    const migrations: Record<string, Migration> = {};
    for (const file of files) {
      const mod = (await import(pathToFileURL(join(folder, file)).href)) as Migration;
      // Диалект передаётся в миграцию третьим аргументом Kysely (после up/down),
      // поэтому прокидываем его явно: часть DDL отличается между SQLite и
      // PostgreSQL (например, булев тип столбца).
      // Миграция описывает функцию-фабрику с диалектом: это позволяет держать
      // строгую типизацию Kysely (Migration.up принимает только db) и при этом
      // передавать в DDL знание о СУБД.
      const factory = mod as unknown as { forDialect?: (dialect: DialectName) => Migration };
      migrations[file.replace(/\.ts$/, '')] = factory.forDialect
        ? factory.forDialect(this.dialect)
        : (mod as Migration);
    }
    return migrations;
  }
}

export function createMigrator(db: Kysely<Database>): Migrator {
  const config = getConfig();
  return new Migrator({
    db,
    provider: new FolderMigrationProvider('migrations', dialectNameFromUrl(config.DATABASE_URL)),
  });
}

export interface MigrationOutcome {
  applied: string[];
  rolledBack: string[];
  error?: Error;
}

/** migrateToLatest с человекочитаемым результатом вместо разбора Kysely-результата на местах. */
export async function migrateToLatest(db: Kysely<Database>): Promise<MigrationOutcome> {
  const log = getLogger();
  const { error, results } = await createMigrator(db).migrateToLatest();
  const applied: string[] = [];
  const rolledBack: string[] = [];
  for (const result of results ?? []) {
    if (result.status === 'Success') {
      applied.push(result.migrationName);
      log.info({ migration: result.migrationName, direction: result.direction }, 'миграция применена');
    } else if (result.status === 'Error') {
      log.error({ migration: result.migrationName }, 'ошибка миграции');
    }
  }
  if (error) {
    return { applied, rolledBack, error: toError(error) };
  }
  return { applied, rolledBack };
}

export async function migrateDown(db: Kysely<Database>): Promise<MigrationOutcome> {
  const { error, results } = await createMigrator(db).migrateDown();
  const applied: string[] = [];
  const rolledBack: string[] = [];
  for (const result of results ?? []) {
    if (result.status === 'Success') rolledBack.push(result.migrationName);
  }
  return error ? { applied, rolledBack, error: toError(error) } : { applied, rolledBack };
}

/**
 * Kysely возвращает ошибку миграции как `unknown`: приводим к Error, чтобы
 * дальше по коду не приходилось делать проверки типов на каждом уровне.
 */
function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/** Полный сброс: откатывает все миграции (используется в `npm run reset` и в тестах). */
export async function resetDatabase(db: Kysely<Database>): Promise<void> {
  const migrator = createMigrator(db);
  // migrateDown откатывает по одной; повторяем, пока есть что откатывать.
  for (let i = 0; i < 50; i += 1) {
    const { error, results } = await migrator.migrateDown();
    if (error) throw error;
    if (!results || results.length === 0) break;
  }
  const { error, results } = await migrator.migrateToLatest();
  if (error) throw error;
  getLogger().info({ applied: results?.length ?? 0 }, 'база сброшена и пересоздана');
}
