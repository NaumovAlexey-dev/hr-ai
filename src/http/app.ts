import { domainErrorResponse, toDomainError } from '../lib/errors.ts';

/**
 * Слой HTTP: построение Fastify-приложения.
 *
 * Решения:
 *  - сервер и его конфигурация собираются в фабрике `buildApp(db)` — это
 *    позволяет поднимать приложение в тестах на отдельной БД без запуска порта;
 *  - единый обработчик ошибок переводит доменные ошибки в предсказуемый JSON
 *    (код + сообщение + детали), а непредвиденные — в 500 без утечки стека;
 *  - `pino` как логгер: одна система логирования на HTTP и на бизнес-логику.
 */
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { getConfig } from '../config/env.ts';
import { assessExposure } from '../modules/llm/exposure.ts';
import { getLogger } from '../lib/logger.ts';
import { registerRoutes } from './routes.ts';
import { AuthService } from '../services/authService.ts';
import { registerAuth } from './auth.ts';
import { Worker } from '../services/worker.ts';
import { registerMetrics } from './metrics.ts';

/**
 * Заготовка ответа для SPA-маршрутов, которые не совпали с файлами.
 * Возвращаем мягкий редирект на корень: состояние экранов хранится на сервере,
 * а разметка собирается клиентским кодом после загрузки корневой страницы.
 */
/**
 * Пути, доступные без входа даже при включённой аутентификации:
 * проверка живости, метрики для мониторинга и сам вход.
 */
export const PUBLIC_PATHS = ['/api/health', '/api/metrics', '/metrics', '/api/auth/login'];

declare module 'fastify' {
  interface FastifyInstance {
    /** Фоновый воркер очереди (может отсутствовать при WORKER_ENABLED=false). */
    worker?: Worker;
  }
}

export interface BuildAppOptions {
  db: Kysely<Database>;
  /** false — не раздавать статику (используется в API-тестах). */
  serveStatic?: boolean;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const config = getConfig();
  const app = Fastify({
    // pino и FastifyBaseLogger совместимы по API; приведение требуется
    // только из-за разных объявлений одного и того же интерфейса.
    loggerInstance: options.logger === false ? undefined : (getLogger() as unknown as FastifyBaseLogger),
    bodyLimit: 5 * 1024 * 1024,
    trustProxy: true,
  });

  await app.register(multipart, {
    limits: {
      fileSize: config.MAX_UPLOAD_MB * 1024 * 1024,
      // Пакетная загрузка принимает несколько резюме за один запрос, поэтому
      // лимит файлов настраивается (по умолчанию 20).
      files: config.MAX_UPLOAD_FILES,
      fields: 30,
      // Частей (файлы + поля) должно хватать на всю пачку.
      parts: config.MAX_UPLOAD_FILES * 2 + 10,
    },
    attachFieldsToBody: false,
  });

  app.setErrorHandler((error, request, reply) => {
    const domain = toDomainError(error);
    if (domain.statusCode >= 500) {
      request.log.error({ err: error }, 'необработанная ошибка запроса');
    } else {
      request.log.warn({ code: domain.code, message: domain.message }, 'запрос отклонён');
    }
    return reply.status(domain.statusCode).send(domainErrorResponse(domain, request.id));
  });

  // Флаг вычисляется до регистрации обработчиков: setNotFoundHandler можно
  // вызвать только один раз, а поведение зависит от наличия каталога web/.
  const here = dirname(fileURLToPath(import.meta.url));
  const webRoot = resolve(join(here, '..', '..', 'web'));
  // Демостенд — основная страница приложения (см. web/hr-ai-demo.html).
  const entryFile = existsSync(join(webRoot, 'hr-ai-demo.html')) ? 'hr-ai-demo.html' : 'index.html';
  const hasStatic = options.serveStatic !== false && existsSync(webRoot) && existsSync(join(webRoot, entryFile));

  app.setNotFoundHandler((request, reply) => {
    // SPA-fallback: GET-запросы без /api/ отдают index.html, чтобы прямые ссылки
    // на экраны работали при обновлении страницы. Для API — структурированный 404.
    if (hasStatic && request.method === 'GET' && !request.url.startsWith('/api/')) {
      // Отдаём тот же index.html, что и статика: клиентский роутер сам выберет
      // экран по hash, поэтому глубокие ссылки продолжают работать.
      return reply.type('text/html; charset=utf-8').send(readFileSync(join(webRoot, entryFile), 'utf8'));
    }
    return reply.status(404).send({
      error: { code: 'not_found', message: `Маршрут ${request.method} ${request.url} не найден` },
      requestId: request.id,
    });
  });

  // Аутентификация регистрируется до маршрутов: хук onRequest должен быть
  // навешан раньше, чем обработчики начнут читать request.user.
  const authService = new AuthService(options.db);
  // Наполнение демо-данными при старте: только если база пуста (сид идемпотентен).
  // Миграции применяем здесь же: сервер должен подниматься «на чистой базе»
  // без отдельной команды (E2E, стенд, первая установка).
  if (getConfig().SEED_ON_START) {
    const { migrateToLatest } = await import('../db/migrator.ts');
    const migration = await migrateToLatest(options.db);
    if (migration.error) throw migration.error;
    const { seedDatabase } = await import('../db/seed.ts');
    const report = await seedDatabase(options.db, {});
    if (report.created) {
      app.log.info(
        { vacancies: report.vacancies, candidates: report.candidates, decisions: report.decisions },
        'демонстрационные данные загружены при старте',
      );
    }
  }

  // Активная версия модели из реестра проставляется в загрузчик до первого
  // расчёта: иначе после перезапуска система считала бы файлом, игнорируя
  // выбранную версию. Ошибка чтения реестра не мешает старту — расчёт пойдёт
  // правилом, а причина попадёт в лог.
  try {
    const { ModelRegistryService } = await import('../services/modelRegistryService.ts');
    const { primeRankingModel } = await import('../modules/matching/modelRegistry.ts');
    const activeArtifact = await new ModelRegistryService(options.db).activeArtifact();
    if (activeArtifact) {
      primeRankingModel(activeArtifact.artifact, activeArtifact.hash);
      app.log.info({ version: activeArtifact.version }, 'активная версия модели взята из реестра');
    }
  } catch (error) {
    app.log.warn(
      { message: error instanceof Error ? error.message : String(error) },
      'реестр моделей недоступен при старте: расчёт пойдёт правилом',
    );
  }

  // Предупреждаем оператора, если текст резюме уходит за пределы контура.
  // Это не запрет: на этапе разработки внешняя модель — норма. Но узнать об
  // этом нужно при запуске, а не при разборе инцидента с персональными данными.
  const exposure = assessExposure();
  if (exposure.sendsDataOutside) {
    app.log.warn(
      { provider: getConfig().LLM_PROVIDER, endpoint: exposure.endpoint },
      `ВНИМАНИЕ: ${exposure.reason}. Для данных реальных кандидатов требуется обезличивание или модель внутри контура (docs/EXTERNAL_LLM.md)`,
    );
  } else {
    app.log.info({ provider: getConfig().LLM_PROVIDER }, exposure.reason);
  }

  const bootstrap = await authService.ensureBootstrapAdmin();
  if (bootstrap.created) {
    app.log.warn(
      { email: bootstrap.email, generated: Boolean(bootstrap.generatedPassword) },
      'создан bootstrap-администратор',
    );
  }
  registerAuth(app, authService, PUBLIC_PATHS);

  // Метрики регистрируем до маршрутов: хук onResponse должен видеть все запросы.
  registerMetrics(app);

  await registerRoutes(app, options.db);

  // Фоновый воркер стартует вместе с приложением: задачи должны обрабатываться
  // без отдельного процесса и внешнего брокера очереди.
  if (getConfig().WORKER_ENABLED) {
    const worker = new Worker(options.db, {
      pollIntervalMs: getConfig().WORKER_POLL_MS,
      staleAfterMs: getConfig().WORKER_STALE_MS,
      maxAttempts: getConfig().WORKER_MAX_ATTEMPTS,
    });
    await worker.start();
    app.addHook('onClose', async () => {
      await worker.stop();
    });
    app.decorate('worker', worker);
  }

  if (hasStatic) {
    await app.register(fastifyStatic, {
      root: webRoot,
      prefix: '/',
      // Статические модули рабочего места загружаются с этого же сервера.
      index: ['hr-ai-demo.html', 'index.html'],
      wildcard: false,
    });
  }

  return app;
}
