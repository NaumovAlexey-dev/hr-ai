import 'dotenv/config';
import { loadConfig } from './config/env.ts';
import { closeDb, createDb } from './db/connection.ts';
import { getLogger } from './lib/logger.ts';
import { buildApp } from './http/app.ts';

/**
 * Точка входа.
 *
 * Порядок важен: сначала читаем и валидируем конфигурацию (падаем с понятным
 * сообщением, если она некорректна), затем поднимаем соединение с БД и
 * HTTP-сервер, и только после этого начинаем принимать трафик.
 *
 * Корректное завершение (SIGINT/SIGTERM): закрываем HTTP-сервер, дожидаясь
 * завершения активных запросов, затем пул БД — чтобы не оставить «висящих»
 * соединений и не потерять данные на границе транзакции.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const log = getLogger();

  const db = createDb();
  const app = await buildApp({ db });

  const shutdown = async (signal: string): Promise<void> => {
    log.info({ signal }, 'останавливаем сервер');
    try {
      await app.close();
      await closeDb();
      log.info('остановлено корректно');
      process.exit(0);
    } catch (error) {
      log.error({ err: error }, 'ошибка при остановке');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => log.error({ err: reason }, 'необработанный reject'));
  process.on('uncaughtException', (error) => {
    log.fatal({ err: error }, 'необработанное исключение — процесс завершается');
    void shutdown('uncaughtException');
  });

  await app.listen({ host: config.HOST, port: config.PORT });
  log.info(
    {
      url: `http://${config.HOST}:${config.PORT}`,
      dialect: config.isSqlite ? 'sqlite' : 'postgres',
      llm: config.LLM_PROVIDER,
    },
    'HR-AI Аналитика запущена',
  );
}

main().catch((error: unknown) => {
  console.error('Не удалось запустить сервер:', error instanceof Error ? error.message : error);
  process.exit(1);
});
