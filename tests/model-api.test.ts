/**
 * Маршруты реестра версий модели: регистрация, список, активация, откат.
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

const DB_FILE = resolve(`./data/test-modelapi-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
let db: Kysely<Database>;
let app: FastifyInstance;

function artifact(version: string): Record<string, unknown> {
  return {
    version,
    algorithm: 'logistic_regression',
    intercept: -1,
    features: ['requirement_coverage', 'position_match'],
    coefficients: [2, 1],
    metrics: { 'hit@1': 0.5 },
  };
}

function manifest(version: string): Record<string, unknown> {
  return {
    model: 'ranking',
    version,
    features: ['requirement_coverage', 'position_match'],
    metrics: { 'hit@1': 0.5, 'hit@5': 0.6 },
    dataset: 'work-russia-2015-2021',
  };
}

async function register(version: string) {
  return app.inject({
    method: 'POST',
    url: '/api/models',
    payload: { manifest: manifest(version), artifact: artifact(version) },
  });
}

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.LLM_PROVIDER = 'mock';
  process.env.AUTH_ENABLED = 'false';
  process.env.DATABASE_URL = `sqlite:${DB_FILE}`;
  resetConfigCache();

  db = createDb(`sqlite:${DB_FILE}`);
  const migration = await migrateToLatest(db);
  assert.equal(migration.error, undefined);
  app = await buildApp({ db, serveStatic: false, logger: false });
  await app.ready();
});

after(async () => {
  await app.close();
  await db.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
});

describe('маршруты реестра моделей', () => {
  test('версия регистрируется и попадает в список', async () => {
    const created = await register('v1');
    assert.equal(created.statusCode, 201);

    const list = await app.inject({ method: 'GET', url: '/api/models?model=ranking' });
    assert.equal(list.statusCode, 200);
    const body = list.json() as { items: Array<{ version: string }> };
    assert.ok(body.items.some((item) => item.version === 'v1'));
  });

  test('регистрация без манифеста отклоняется', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/models', payload: { artifact: artifact('v-bad') } });
    assert.ok(response.statusCode === 400 || response.statusCode === 422);
  });

  test('версия активируется, затем откатывается на предыдущую', async () => {
    assert.equal((await app.inject({ method: 'POST', url: '/api/models/v1/activate' })).statusCode, 200);
    assert.equal((await register('v2')).statusCode, 201);
    assert.equal((await app.inject({ method: 'POST', url: '/api/models/v2/activate' })).statusCode, 200);

    const rolledBack = await app.inject({ method: 'POST', url: '/api/models/v2/rollback' });
    assert.equal(rolledBack.statusCode, 200);
    const body = rolledBack.json() as { model?: { version?: string } };
    if (body.model?.version) assert.equal(body.model.version, 'v1');
  });

  test('откат от неактивной версии отклоняется', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/models/нет-такой/rollback' });
    assert.ok(response.statusCode >= 400 && response.statusCode < 500);
  });
});
