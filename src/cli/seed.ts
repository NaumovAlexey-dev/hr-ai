import 'dotenv/config';
import { loadConfig } from '../config/env.ts';
import { closeDb, createDb } from '../db/connection.ts';
import { migrateToLatest, resetDatabase } from '../db/migrator.ts';
import { seedDatabase } from '../db/seed.ts';
import { getLogger } from '../lib/logger.ts';

/**
 * CLI наполнения демонстрационными данными.
 *
 *   npm run seed                 — применить миграции и загрузить данные
 *   npm run seed -- --reset      — пересоздать схему и загрузить данные заново
 *
 * Скрипт печатает отчёт сверки с эталоном прототипа: это быстрый способ
 * убедиться после изменений в алгоритме, что скоринг не «поехал».
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const log = getLogger();
  const db = createDb(config.DATABASE_URL);
  const reset = process.argv.includes('--reset');

  try {
    if (reset) {
      await resetDatabase(db);
    } else {
      const migration = await migrateToLatest(db);
      if (migration.error) throw migration.error;
    }

    const report = await seedDatabase(db, { force: reset });
    log.info(
      {
        created: report.created,
        vacancies: report.vacancies,
        candidates: report.candidates,
        decisions: report.decisions,
        parity: `${report.parity.matched}/${report.parity.checked}`,
      },
      'сид завершён',
    );

    const lines: string[] = [
      '',
      '=== Отчёт наполнения ===',
      `Вакансий: ${report.vacancies}`,
      `Кандидатов: ${report.candidates}`,
      `Решений (демо-история): ${report.decisions}`,
      `Сверка с эталоном прототипа: ${report.parity.matched} из ${report.parity.checked} совпало`,
    ];
    lines.push('Примечание: оценки движка ниже эталона прототипа систематически.');
    lines.push('Прототип «верил» заранее расставленным меткам соответствия; здесь требование');
    lines.push('закрывается только при подтверждении в тексте резюме, поэтому баллы строже.');
    if (report.parity.mismatches.length) {
      lines.push('Расхождения сверх допуска (потенциальная регрессия):');
      for (const mismatch of report.parity.mismatches) {
        lines.push(`  • ${mismatch.candidate} / ${mismatch.vacancy}: эталон ${mismatch.expected}% → система ${mismatch.actual}%`);
      }
    }
    for (const warning of report.warnings) lines.push(`⚠️ ${warning}`);
    lines.push('', `Данные в: ${config.DATABASE_URL}`, `Запуск UI: npm run dev → http://${config.HOST}:${config.PORT}`, '');
    console.log(lines.join('\n'));
  } catch (error) {
    log.error({ err: error }, 'сид не выполнен');
    process.exitCode = 1;
  } finally {
    await closeDb();
  }
}

void main();
