/**
 * Тесты подтверждённости ФИО.
 *
 * Поводом стал реальный случай: при загрузке резюме без распознаваемого имени
 * рекрутер ввёл в поле ФИО произвольный текст, и он сохранился как настоящее
 * ФИО — в списке кандидатов такое значение выглядит достоверным. Тесты
 * фиксируют правило: подтверждённым считается только имя, похожее на ФИО.
 */

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';

import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import { seedDatabase } from '../src/db/seed.ts';
import type { Database } from '../src/db/schema.ts';
import { buildApp } from '../src/http/app.ts';
import { looksLikePersonName } from '../src/modules/parsing/validate.ts';

const STAMP = `${process.pid}-${randomUUID().slice(0, 8)}`;
const DB_FILE = resolve(`./data/test-names-${STAMP}.sqlite`);
const DB_URL = `sqlite:${DB_FILE}`;
const UPLOAD_DIR = resolve(`./data/test-names-uploads-${STAMP}`);

let db: Kysely<Database>;
let app: FastifyInstance;
/** Идентификаторы кандидатов из демонстрационного набора. */
let seededIds: string[] = [];

function json<T = any>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.LLM_PROVIDER = 'mock';
  process.env.DATABASE_URL = DB_URL;
  process.env.UPLOAD_DIR = UPLOAD_DIR;
  process.env.AUTH_ENABLED = 'false';
  process.env.WORKER_ENABLED = 'false';

  const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
  resetConfigCache();
  loadConfig();

  db = createDb(DB_URL);
  const migration = await migrateToLatest(db);
  assert.equal(migration.error, undefined, `миграции: ${migration.error?.message}`);
  await seedDatabase(db, { force: true });

  app = await buildApp({ db, serveStatic: false, logger: false });
  await app.ready();

  // Запоминаем сидовых кандидатов: тесты добавляют своих, и проверка «в сиде
  // все ФИО подтверждены» должна смотреть только на исходный набор.
  seededIds = json(await app.inject({ method: 'GET', url: '/api/candidates?limit=200' })).items.map((c: any) => c.id);
});

after(async () => {
  await app?.close();
  await db?.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
  await rm(UPLOAD_DIR, { recursive: true, force: true });
});

describe('эвристика «похоже на ФИО»', () => {
  test('принимает обычные ФИО в разных форматах', () => {
    for (const name of [
      'Белова Анна Сергеевна',
      'Волков Артём',
      'Иванов Иван Иванович',
      'Петрова-Водкина Мария',
      'Smith John',
      'Джон Смит Уокер',
    ]) {
      assert.equal(looksLikePersonName(name), true, `должно приниматься: ${name}`);
    }
  });

  test('отклоняет служебный текст и мусор', () => {
    for (const value of [
      'вот кандидат кандидатов',
      'Очередь Тест',
      'Кандидат',
      'иванов',
      'Резюме Иванов',
      'не указано',
      'Иванов И.И.',
      'ivanov@example.com',
      'Иванов 2',
      '',
      null,
      undefined,
      'Иванов',
    ]) {
      assert.equal(looksLikePersonName(value as string), false, `должно отклоняться: ${String(value)}`);
    }
  });
});

describe('подтверждённость ФИО при загрузке резюме', () => {
  test('осмысленное ФИО помечается подтверждённым', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/candidates',
      headers: { 'content-type': 'application/json' },
      payload: { fullName: 'Смирнова Ольга Петровна', sourceChannel: 'hh' },
    });
    const created = json(response);
    assert.equal(response.statusCode, 201);
    assert.equal(created.nameVerified, true);

    const list = json(await app.inject({ method: 'GET', url: '/api/candidates?search=Смирнова' }));
    assert.equal(list.items[0].nameVerified, true);
  });

  test('произвольный текст вместо ФИО помечается неподтверждённым', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/candidates',
      headers: { 'content-type': 'application/json' },
      payload: { fullName: 'вот кандидат кандидатов', sourceChannel: 'hh' },
    });
    const created = json(response);
    assert.equal(response.statusCode, 201);
    assert.equal(created.nameVerified, false, 'мусорное имя не должно считаться подтверждённым');

    // Флаг виден в списке: интерфейс по нему ставит пометку.
    const list = json(await app.inject({ method: 'GET', url: '/api/candidates?search=вот кандидат' }));
    assert.equal(list.items[0].nameVerified, false);
  });

  test('переименование подтверждает ФИО и снимает пометку', async () => {
    const created = json(
      await app.inject({
        method: 'POST',
        url: '/api/candidates',
        headers: { 'content-type': 'application/json' },
        payload: { fullName: 'не указано', sourceChannel: 'other' },
      }),
    );
    assert.equal(created.nameVerified, false);

    const renamed = json(
      await app.inject({
        method: 'PATCH',
        url: `/api/candidates/${created.id}`,
        headers: { 'content-type': 'application/json' },
        payload: { fullName: 'Кузнецов Пётр Ильич' },
      }),
    );
    assert.equal(renamed.nameVerified, true);
    assert.equal(renamed.fullName, 'Кузнецов Пётр Ильич');
  });

  test('демо-набор содержит только подтверждённые ФИО', async () => {
    const list = json(await app.inject({ method: 'GET', url: '/api/candidates?limit=200' }));
    const seeded = list.items.filter((c: any) => seededIds.includes(c.id));
    assert.ok(seeded.length >= 14, `в сиде должно быть не меньше 14 кандидатов, найдено ${seeded.length}`);
    assert.ok(
      seeded.every((c: any) => c.nameVerified === true),
      `все сидовые ФИО должны быть подтверждены, проблемные: ${seeded.filter((c: any) => !c.nameVerified).map((c: any) => c.fullName).join(', ')}`,
    );
  });
});
