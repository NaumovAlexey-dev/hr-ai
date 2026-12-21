/**
 * Поведение HTTP-обвязки: статика и SPA-fallback, ответы на непойманные
 * маршруты, разбор битого тела запроса, загрузка демонстрационного набора
 * при старте.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';

import { resetConfigCache } from '../src/config/env.ts';
import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import type { Database } from '../src/db/schema.ts';
import { buildApp } from '../src/http/app.ts';

const DB_FILE = resolve(`./data/test-http-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
const DB_URL = `sqlite:${DB_FILE}`;
let db: Kysely<Database>;
let app: FastifyInstance;

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.LLM_PROVIDER = 'mock';
  process.env.AUTH_ENABLED = 'false';
  process.env.DATABASE_URL = DB_URL;
  resetConfigCache();

  db = createDb(DB_URL);
  const migration = await migrateToLatest(db);
  assert.equal(migration.error, undefined);

  app = await buildApp({ db, serveStatic: true, logger: false });
  await app.ready();
});

after(async () => {
  await app.close();
  await db.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
});

describe('статика и SPA-fallback', () => {
  test('корневая страница отдаётся как HTML', async () => {
    const response = await app.inject({ method: 'GET', url: '/' });
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers['content-type']), /text\/html/);
  });

  test('прямая ссылка на экран отдаёт ту же страницу, а не 404', async () => {
    const response = await app.inject({ method: 'GET', url: '/candidate/42' });
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers['content-type']), /text\/html/);
  });
});

describe('ответы на непойманные маршруты', () => {
  test('неизвестный маршрут API отвечает 404 в общем конверте', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/no-such-route', payload: {} });
    assert.equal(response.statusCode, 404);
    const body = response.json() as { error: { code: string; message: string }; requestId: string };
    assert.equal(body.error.code, 'not_found');
    assert.match(body.error.message, /POST/);
    assert.ok(body.requestId.length > 0);
  });

  test('битый JSON в теле даёт 400 с кодом ошибки и без стека', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vacancies',
      headers: { 'content-type': 'application/json' },
      payload: '{ это не json',
    });
    assert.equal(response.statusCode, 400);
    const body = response.json() as { error: { code: string; message: string } };
    assert.ok(body.error.code.length > 0);
    assert.equal(JSON.stringify(body).includes('stack'), false);
  });
});

describe('загрузка демонстрационного набора при старте', () => {
  test('SEED_ON_START наполняет пустую базу при сборке приложения', async () => {
    const file = resolve(`./data/test-seedonstart-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
    process.env.DATABASE_URL = `sqlite:${file}`;
    process.env.SEED_ON_START = 'true';
    resetConfigCache();

    const seedDb = createDb(`sqlite:${file}`);
    try {
      const migration = await migrateToLatest(seedDb);
      assert.equal(migration.error, undefined);

      const started = await buildApp({ db: seedDb, serveStatic: false, logger: false });
      try {
        await started.ready();
        const rows = await seedDb.selectFrom('vacancies').select('id').execute();
        assert.equal(rows.length, 6);
      } finally {
        await started.close();
      }
    } finally {
      await seedDb.destroy();
      delete process.env.SEED_ON_START;
      process.env.DATABASE_URL = DB_URL;
      resetConfigCache();
      await rm(file, { force: true });
      await rm(`${file}-wal`, { force: true });
      await rm(`${file}-shm`, { force: true });
    }
  });
});
