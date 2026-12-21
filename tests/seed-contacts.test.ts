/**
 * Миграция дозаполнения контактов демонстрационных кандидатов.
 *
 * Проверяются три ветви: контакты проставляются по совпадению ФИО, уже
 * заполненные контакты не перезаписываются, испорченный JSON не роняет миграцию.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Kysely } from 'kysely';

import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import { seedDatabase } from '../src/db/seed.ts';
import { SEED_CANDIDATES } from '../src/db/seedData.ts';
import type { Database } from '../src/db/schema.ts';
import { up as fillContacts } from '../src/db/migrations/009_seed_contacts.ts';

const DB_FILE = resolve(`./data/test-contacts-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
let db: Kysely<Database>;

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.DATABASE_URL = `sqlite:${DB_FILE}`;
  db = createDb(`sqlite:${DB_FILE}`);
  const outcome = await migrateToLatest(db);
  assert.equal(outcome.error, undefined);
  await seedDatabase(db);
  // контакты могли прийти из сида — для проверки миграции очищаем их
  await db.updateTable('candidates').set({ contacts: '{}' }).execute();
});

after(async () => {
  await db.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
});

describe('миграция 009: контакты демонстрационных кандидатов', () => {
  test('контакты проставляются по совпадению ФИО', async () => {
    await fillContacts(db);

    const withContacts = SEED_CANDIDATES.filter((candidate) => candidate.contacts);
    assert.ok(withContacts.length > 0, 'в наборе нет кандидатов с контактами');

    const row = await db
      .selectFrom('candidates')
      .select(['contacts'])
      .where('full_name', '=', withContacts[0].fullName)
      .executeTakeFirstOrThrow();
    const parsed = JSON.parse(String(row.contacts)) as { emails: string[]; phones: string[] };
    assert.deepEqual(parsed.emails, withContacts[0].contacts?.emails);
    assert.deepEqual(parsed.phones, withContacts[0].contacts?.phones);
  });

  test('уже заполненные контакты не перезаписываются', async () => {
    const first = SEED_CANDIDATES.find((candidate) => candidate.contacts)!;
    const own = JSON.stringify({ emails: ['свой@адрес.рф'], phones: [] });
    await db.updateTable('candidates').set({ contacts: own }).where('full_name', '=', first.fullName).execute();

    await fillContacts(db);

    const row = await db
      .selectFrom('candidates')
      .select(['contacts'])
      .where('full_name', '=', first.fullName)
      .executeTakeFirstOrThrow();
    assert.equal(String(row.contacts), own);
  });

  test('испорченный JSON в контактах не роняет миграцию', async () => {
    const first = SEED_CANDIDATES.find((candidate) => candidate.contacts)!;
    await db.updateTable('candidates').set({ contacts: '{не json' }).where('full_name', '=', first.fullName).execute();

    await fillContacts(db);

    const row = await db
      .selectFrom('candidates')
      .select(['contacts'])
      .where('full_name', '=', first.fullName)
      .executeTakeFirstOrThrow();
    assert.notEqual(String(row.contacts), '{не json');
  });
});
