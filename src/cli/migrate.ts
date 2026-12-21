import 'dotenv/config';
import { loadConfig } from '../config/env.ts';
import { closeDb, createDb } from '../db/connection.ts';
import { migrateToLatest, resetDatabase } from '../db/migrator.ts';
import { getLogger } from '../lib/logger.ts';

/**
 * CLI миграций.
 *
 *   npm run migrate          — применить неприменённые миграции
 *   npm run migrate -- --reset — откатить всё и применить заново (данные теряются)
 *
 * Разделение migrate/reset важно для эксплуатации: применить миграции должно
 * быть безопасно и идемпотентно, а полный сброс — явное разрушающее действие.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const log = getLogger();
  const db = createDb(config.DATABASE_URL);
  const reset = process.argv.includes('--reset');

  try {
    if (reset) {
      log.warn({ dialect: config.isSqlite ? 'sqlite' : 'postgres' }, 'ПОЛНЫЙ СБРОС СХЕМЫ: данные будут удалены');
      await resetDatabase(db);
      log.info('схема пересоздана');
    } else {
      const result = await migrateToLatest(db);
      if (result.error) {
        log.error({ err: result.error }, 'миграции не применены');
        process.exitCode = 1;
        return;
      }
      if (result.applied.length === 0) {
        log.info('новых миграций нет');
      } else {
        log.info({ applied: result.applied }, 'миграции применены');
      }
    }
  } finally {
    await closeDb();
  }
}

void main();
