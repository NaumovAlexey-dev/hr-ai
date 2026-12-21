/**
 * Маршруты вакансий: создание, правка, замена требований, разбор текста
 * требований, альтернативные вакансии и удаление.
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
import { seedDatabase } from '../src/db/seed.ts';
import type { Database } from '../src/db/schema.ts';
import { buildApp } from '../src/http/app.ts';

const DB_FILE = resolve(`./data/test-vacancy-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
let db: Kysely<Database>;
let app: FastifyInstance;
let candidateId: string;

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.LLM_PROVIDER = 'mock';
  process.env.AUTH_ENABLED = 'false';
  process.env.DATABASE_URL = `sqlite:${DB_FILE}`;
  resetConfigCache();

  db = createDb(`sqlite:${DB_FILE}`);
  const migration = await migrateToLatest(db);
  assert.equal(migration.error, undefined);
  await seedDatabase(db);
  app = await buildApp({ db, serveStatic: false, logger: false });
  await app.ready();

  const candidates = responseJson<{ items: Array<{ id: string }> }>(
    await app.inject({ method: 'GET', url: '/api/candidates' }),
  );
  candidateId = candidates.items[0].id;
});

after(async () => {
  await app.close();
  await db.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
});

function responseJson<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

describe('маршруты вакансий', () => {
  test('вакансия создаётся с требованиями и читается по идентификатору', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/vacancies',
      payload: {
        title: 'Инженер-испытатель',
        department: 'Испытательный отдел',
        requirements: [{ text: 'Опыт работы от 3 лет', critical: true, weight: 1 }],
      },
    });
    assert.equal(created.statusCode, 201);
    const vacancy = responseJson<{ id: string; title: string }>(created);
    assert.equal(vacancy.title, 'Инженер-испытатель');

    const fetched = await app.inject({ method: 'GET', url: `/api/vacancies/${vacancy.id}` });
    assert.equal(fetched.statusCode, 200);
    assert.equal(responseJson<{ id: string }>(fetched).id, vacancy.id);
  });

  test('правка и замена требований меняют вакансию', async () => {
    const created = responseJson<{ id: string }>(
      await app.inject({
        method: 'POST',
        url: '/api/vacancies',
        payload: { title: 'Инженер-конструктор', requirements: [{ text: 'Знание ГОСТ', critical: false }] },
      }),
    );

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/vacancies/${created.id}`,
      payload: { title: 'Ведущий инженер-конструктор', isArchived: false },
    });
    assert.equal(patched.statusCode, 200);
    assert.equal(responseJson<{ title: string }>(patched).title, 'Ведущий инженер-конструктор');

    const replaced = await app.inject({
      method: 'PUT',
      url: `/api/vacancies/${created.id}/requirements`,
      payload: {
        requirements: [
          { text: 'Опыт работы от 5 лет', critical: true, verificationMethod: 'резюме' },
          { text: 'Владение SolidWorks', critical: false, verificationMethod: 'резюме' },
        ],
      },
    });
    assert.equal(replaced.statusCode, 200);
  });

  test('сырой текст требований разбирается в черновики', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vacancies/parse-requirements',
      payload: { raw: 'Опыт работы от 3 лет\nЗнание SQL — критично\nВладение BPMN' },
    });
    assert.equal(response.statusCode, 200);
    const body = responseJson<{ drafts: Array<{ text: string; critical: boolean }> }>(response);
    assert.equal(body.drafts.length, 3);
    assert.ok(body.drafts.some((draft) => draft.critical));
  });

  test('альтернативные вакансии кандидата отдаются списком', async () => {
    const vacancies = responseJson<{ items: Array<{ id: string }> }>(
      await app.inject({ method: 'GET', url: '/api/vacancies' }),
    );
    const response = await app.inject({
      method: 'GET',
      url: `/api/vacancies/${vacancies.items[0].id}/alternatives/${candidateId}`,
    });
    assert.equal(response.statusCode, 200);
    const body = responseJson<{ items: unknown[] }>(response);
    assert.ok(Array.isArray(body.items));
  });

  test('удалённая вакансия больше не читается', async () => {
    const created = responseJson<{ id: string }>(
      await app.inject({
        method: 'POST',
        url: '/api/vacancies',
        payload: { title: 'Временная вакансия', requirements: [{ text: 'Опыт работы от 1 года' }] },
      }),
    );
    const removed = await app.inject({ method: 'DELETE', url: `/api/vacancies/${created.id}` });
    assert.equal(removed.statusCode, 204);

    const fetched = await app.inject({ method: 'GET', url: `/api/vacancies/${created.id}` });
    assert.equal(fetched.statusCode, 404);
  });
});
