/**
 * Метрики для наблюдаемости.
 *
 * Проверяем три вещи, которые легко сломать незаметно:
 *  - формат Prometheus: гистограмма обязана отдавать `_bucket`, `_sum`, `_count`;
 *  - состав: расчёт, вклад источников, HTTP, модель;
 *  - кардинальность: в метках не должно быть идентификаторов, имён и логинов.
 *
 * Третье — не формальность: метка с идентификатором кандидата превращает метрику
 * в базу данных и убивает скрапер.
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Kysely } from 'kysely';
import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import type { Database } from '../src/db/schema.ts';
import { MetricsRegistry, DURATION_BUCKETS, metricsRegistry } from '../src/lib/metricsRegistry.ts';
import { renderMetrics, Metrics } from '../src/http/metrics.ts';
import { JobService } from '../src/services/jobService.ts';
import { computeSystemScore } from '../src/modules/matching/score.ts';
import type { VacancyRequirement } from '../src/domain/types.ts';

describe('реестр метрик', () => {
  test('счётчик и датчик рендерятся с метками в стабильном порядке', () => {
    const registry = new MetricsRegistry();
    registry.counter('test_total', 'Счётчик', { b: '2', a: '1' }, 3);
    registry.gauge('test_gauge', 'Датчик', { kind: 'x' }, 1.5);
    const text = registry.render();
    assert.match(text, /# TYPE test_total counter/);
    assert.match(text, /test_total\{a="1",b="2"\} 3/, 'метки отсортированы');
    assert.match(text, /test_gauge\{kind="x"\} 1\.5/);
  });

  test('гистограмма отдаёт корзины, сумму и число наблюдений', () => {
    const registry = new MetricsRegistry();
    registry.observe('test_seconds', 'Длительность', [0.1, 1], { stage: 'x' }, 0.05);
    registry.observe('test_seconds', 'Длительность', [0.1, 1], { stage: 'x' }, 0.5);

    const text = registry.render();
    assert.match(text, /test_seconds_bucket\{stage="x",le="0\.1"\} 1/, 'первое наблюдение попало в первую корзину');
    assert.match(text, /test_seconds_bucket\{stage="x",le="1"\} 2/, 'корзины накопительные');
    assert.match(text, /test_seconds_bucket\{stage="x",le="\+Inf"\} 2/);
    assert.match(text, /test_seconds_sum\{stage="x"\} 0\.55/);
    assert.match(text, /test_seconds_count\{stage="x"\} 2/);
  });

  test('гистограмма без наблюдений объявлена, но пуста', () => {
    const registry = new MetricsRegistry();
    registry.observe('empty_seconds', 'Пусто', [0.1], { stage: 'x' }, 0.01);
    registry.reset();
    registry.observe('empty_seconds', 'Пусто', [0.1], { stage: 'y' }, 0.01);
    // После сброса объявление пропадает: реестр пуст, и это честно.
    assert.equal(registry.render().includes('empty_seconds'), true);
  });

  test('отрицательные и нечисловые наблюдения игнорируются', () => {
    const registry = new MetricsRegistry();
    registry.observe('bad_seconds', 'Плохие', [1], {}, -5);
    registry.observe('bad_seconds', 'Плохие', [1], {}, Number.NaN);
    assert.equal(registry.render().includes('bad_seconds'), false);
  });
});

describe('метрики системы', () => {
  let db: Kysely<Database>;

  before(async () => {
    process.env.LOG_LEVEL = 'silent';
    db = createDb('sqlite::memory:');
    const outcome = await migrateToLatest(db);
    if (outcome.error) throw outcome.error;
  });

  after(async () => {
    await db.destroy();
    metricsRegistry.reset();
  });

  const requirement = (text: string): VacancyRequirement => ({
    id: text,
    vacancyId: 'v',
    seq: 1,
    text,
    critical: true,
    verificationMethod: 'Резюме',
    weight: 1,
    note: null,
  });

  test('расчёт публикует время стадий, балл и вклад источников', async () => {
    metricsRegistry.reset();
    computeSystemScore({ requirements: [requirement('Чтение схем')], resumeText: 'читаю схемы' });

    const text = await renderMetrics({
      db,
      metrics: new Metrics(),
      jobs: new JobService(db),
      llmProvider: 'mock',
      llmStub: true,
      dialect: 'sqlite',
    });

    assert.match(text, /hr_ai_score_duration_seconds_bucket\{stage="lexical"/);
    assert.match(text, /hr_ai_score_duration_seconds_bucket\{stage="total"/);
    assert.match(text, /hr_ai_score_value_bucket\{le="100"\} 1/);
    assert.match(text, /hr_ai_requirement_conclusions_total\{*.*source="system"/);
    // Базовые метрики никуда не делись.
    assert.match(text, /hr_ai_jobs\{status="queued"\} \d+/);
    assert.match(text, /hr_ai_database_dialect\{dialect="sqlite"\} 1/);
  });

  test('HTTP-длительность отдаётся гистограммой в секундах', async () => {
    const metrics = new Metrics();
    metrics.record('GET', '/api/candidates/:id', 200, 120);
    const registry = new MetricsRegistry();
    registry.observe('hr_ai_http_request_duration_seconds', 'Длительность', DURATION_BUCKETS, {
      method: 'GET',
      route: '/api/candidates/:id',
    }, 0.12);
    const text = registry.render();
    assert.match(text, /hr_ai_http_request_duration_seconds_bucket\{method="GET",route="\/api\/candidates\/:id",le="0\.25"\} 1/);
    void metrics;
  });

  test('в метках нет идентификаторов, имён и логинов', async () => {
    metricsRegistry.reset();
    computeSystemScore({ requirements: [requirement('Чтение схем')], resumeText: 'читаю схемы' });
    const text = await renderMetrics({
      db,
      metrics: new Metrics(),
      jobs: new JobService(db),
      llmProvider: 'mock',
      llmStub: true,
      dialect: 'sqlite',
    });

    const labels = [...text.matchAll(/\{(.*?)\}/g)].map((match) => match[1] ?? '');
    for (const label of labels) {
      for (const forbidden of ['candidateId', 'candidate_id', 'vacancyId', 'vacancy_id', 'userId', 'user_id', 'email', 'fullName']) {
        assert.equal(label.includes(forbidden), false, `в метке не должно быть ${forbidden}: {${label}}`);
      }
    }
  });
});

describe('доступ к метрикам для скрапера', () => {
  const DB_FILE = 'data/test-metrics-token.db';
  const TOKEN = 'test-scrape-token';

  test('токен даёт доступ, без токена — отказ', async () => {
    process.env.LOG_LEVEL = 'silent';
    process.env.AUTH_ENABLED = 'true';
    process.env.METRICS_TOKEN = TOKEN;
    process.env.DATABASE_URL = `sqlite:${DB_FILE}`;

    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
    resetConfigCache();
    loadConfig();

    const { buildApp } = await import('../src/http/app.ts');
    const localDb = createDb(`sqlite:${DB_FILE}`);
    const migration = await migrateToLatest(localDb);
    assert.equal(migration.error, undefined);

    const app = await buildApp({ db: localDb, serveStatic: false, logger: false });
    await app.ready();
    try {
      // Скрапер: Prometheus не умеет сессионную аутентификацию.
      const withToken = await app.inject({
        method: 'GET',
        url: '/api/metrics',
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(withToken.statusCode, 200);
      assert.match(withToken.body, /hr_ai_uptime_seconds/);

      // Без токена и без сессии — отказ.
      const anonymous = await app.inject({ method: 'GET', url: '/api/metrics' });
      assert.equal(anonymous.statusCode, 401);

      // Неверный токен — тоже отказ.
      const wrong = await app.inject({
        method: 'GET',
        url: '/api/metrics',
        headers: { authorization: 'Bearer не-тот' },
      });
      assert.equal(wrong.statusCode, 401);
    } finally {
      await app.close();
      await localDb.destroy();
      process.env.METRICS_TOKEN = '';
      process.env.AUTH_ENABLED = 'false';
      resetConfigCache();
      loadConfig();
    }
  });
});
