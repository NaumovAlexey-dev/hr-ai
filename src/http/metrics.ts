import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { JobService } from '../services/jobService.ts';
import { metricsRegistry, DURATION_BUCKETS } from '../lib/metricsRegistry.ts';

/**
 * Метрики для мониторинга.
 *
 * Формат — Prometheus text exposition: он читается «глазами» (`curl /metrics`) и
 * одновременно принимается любым скрапером без дополнительных зависимостей
 * (мы сознательно не тянем prom-client: нужны счётчики, а не гистограммы).
 *
 * Что собираем и почему именно это:
 *  - `http_requests_total{method,route,status}` — динамика и доля ошибок по
 *    маршрутам: без разбивки по маршруту метрика бесполезна для диагностики;
 *  - `http_request_duration_ms_sum/count` — средняя длительность (усреднение
 *    делается на стороне системы мониторинга);
 *  - `jobs_queued` — размер очереди: главный сигнал «воркер не успевает»;
 *  - `database_records{table}` — объём данных;
 *  - `llm_provider_up` — доступность провайдера ИИ (заглушка это или реальная
 *    модель видно сразу).
 *
 * Кардинальность ограничена: route берётся из шаблона Fastify
 * (`/api/candidates/:id`), а не из фактического URL, иначе каждый кандидат
 * создал бы новую серию.
 */

interface RouteStats {
  count: number;
  durationMs: number;
  errors: number;
}

export class Metrics {
  private readonly routes = new Map<string, RouteStats>();
  private readonly startedAt = Date.now();

  record(method: string, route: string, statusCode: number, durationMs: number): void {
    const key = `${method} ${route} ${Math.floor(statusCode / 100)}xx`;
    const stats = this.routes.get(key) ?? { count: 0, durationMs: 0, errors: 0 };
    stats.count += 1;
    stats.durationMs += durationMs;
    if (statusCode >= 500) stats.errors += 1;
    this.routes.set(key, stats);
  }

  snapshot(): { key: string; stats: RouteStats }[] {
    return [...this.routes.entries()]
      .map(([key, stats]) => ({ key, stats }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  uptimeSeconds(): number {
    return Math.round((Date.now() - this.startedAt) / 1000);
  }
}

/** Регистрирует сбор метрик HTTP. Хук вызывается на каждый ответ. */
export function registerMetrics(app: FastifyInstance): Metrics {
  const metrics = new Metrics();
  app.decorate('metrics', metrics);

  app.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    // routeOptions.url — шаблон маршрута (`/api/candidates/:id`), а не URL с id.
    const route = request.routeOptions?.url ?? request.url.split('?')[0];
    metrics.record(request.method, route, reply.statusCode, reply.elapsedTime);

    // Гистограмма в секундах рядом со старой суммой в миллисекундах. Средняя
    // длительность не отвечает на вопрос «как было хуже всего», а именно он
    // важен при разборе жалоб на медленную карточку.
    metricsRegistry.observe(
      'hr_ai_http_request_duration_seconds',
      'Длительность HTTP-запросов по маршрутам.',
      DURATION_BUCKETS,
      { method: request.method, route },
      reply.elapsedTime / 1000,
    );
  });

  return metrics;
}

declare module 'fastify' {
  interface FastifyInstance {
    metrics: Metrics;
  }
}

export interface MetricsReportOptions {
  db: Kysely<Database>;
  metrics: Metrics;
  jobs: JobService;
  llmProvider: string;
  llmStub: boolean;
  dialect: 'sqlite' | 'postgres';
}

/**
 * Формирует текст в формате Prometheus.
 * Отдельной функцией — чтобы метрики можно было проверить в тесте целиком.
 */
export async function renderMetrics(options: MetricsReportOptions): Promise<string> {
  const lines: string[] = [];
  const { metrics } = options;

  lines.push('# HELP hr_ai_uptime_seconds Время работы процесса.');
  lines.push('# TYPE hr_ai_uptime_seconds gauge');
  lines.push(`hr_ai_uptime_seconds ${metrics.uptimeSeconds()}`);

  lines.push('# HELP hr_ai_http_requests_total Запросы по маршрутам и классам ответов.');
  lines.push('# TYPE hr_ai_http_requests_total counter');
  for (const { key, stats } of metrics.snapshot()) {
    const [method, route, status] = key.split(' ');
    lines.push(
      `hr_ai_http_requests_total{method="${method}",route="${route}",status="${status}"} ${stats.count}`,
    );
  }

  // Сохранено для совместимости с уже настроенными панелями. Процентили по этим
  // двум числам не считаются корректно — используйте hr_ai_http_request_duration_seconds.
  lines.push('# HELP hr_ai_http_request_duration_ms Суммарная длительность запросов (устарело).');
  lines.push('# TYPE hr_ai_http_request_duration_ms summary');
  for (const { key, stats } of metrics.snapshot()) {
    const [method, route] = key.split(' ');
    lines.push(`hr_ai_http_request_duration_ms_sum{method="${method}",route="${route}"} ${Math.round(stats.durationMs)}`);
    lines.push(`hr_ai_http_request_duration_ms_count{method="${method}",route="${route}"} ${stats.count}`);
  }

  const jobStats = await options.jobs.stats();
  lines.push('# HELP hr_ai_jobs Количество задач очереди по статусам.');
  lines.push('# TYPE hr_ai_jobs gauge');
  for (const status of ['queued', 'running', 'done', 'failed'] as const) {
    lines.push(`hr_ai_jobs{status="${status}"} ${jobStats[status] ?? 0}`);
  }

  // Объём данных: нужен, чтобы замечать аномалии (например, лавину кандидатов).
  const tables: Array<[string, keyof Database]> = [
    ['vacancies', 'vacancies'],
    ['candidates', 'candidates'],
    ['resumes', 'resumes'],
    ['decisions', 'decisions'],
    ['users', 'users'],
    ['requirement_reviews', 'requirement_reviews'],
  ];
  lines.push('# HELP hr_ai_database_records Количество записей по таблицам.');
  lines.push('# TYPE hr_ai_database_records gauge');
  for (const [name, table] of tables) {
    const row = await options.db
      .selectFrom(table as never)
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirst();
    lines.push(`hr_ai_database_records{table="${name}"} ${Number(row?.count ?? 0)}`);
  }

  lines.push('# HELP hr_ai_llm_provider_up Активный провайдер ИИ (1 — заглушка, 0 — внешняя модель).');
  lines.push('# TYPE hr_ai_llm_provider_up gauge');
  lines.push(`hr_ai_llm_provider_up{provider="${options.llmProvider}",stub="${options.llmStub ? 'true' : 'false'}"} 1`);

  lines.push('# HELP hr_ai_database_dialect Активная СУБД (1 — текущая).');
  lines.push('# TYPE hr_ai_database_dialect gauge');
  for (const dialect of ['sqlite', 'postgres'] as const) {
    lines.push(`hr_ai_database_dialect{dialect="${dialect}"} ${options.dialect === dialect ? 1 : 0}`);
  }

  // Остальные метрики (расчёт, модель, языковая модель) собираются реестром:
  // доменные модули пишут туда, здесь только отдаём текст.
  return `${lines.join('\n')}\n${metricsRegistry.render()}`;
}
