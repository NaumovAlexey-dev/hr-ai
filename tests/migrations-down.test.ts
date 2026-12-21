/**
 * Откат миграций и полный сброс базы.
 *
 * Проверяется обратная сторона миграций: каждая должна уметь откатиться, а
 * resetDatabase — откатить всё, применить заново и не оставить следов.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Kysely } from 'kysely';

import { createDb } from '../src/db/connection.ts';
import { migrateDown, migrateToLatest, resetDatabase } from '../src/db/migrator.ts';
import type { Database } from '../src/db/schema.ts';

const DB_FILE = resolve(`./data/test-migrations-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
let db: Kysely<Database>;

before(() => {
  process.env.LOG_LEVEL = 'silent';
  process.env.DATABASE_URL = `sqlite:${DB_FILE}`;
  db = createDb(`sqlite:${DB_FILE}`);
});

after(async () => {
  await db.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
});

describe('миграции: применение, откат, сброс', () => {
  test('миграции применяются и фиксируются в списке', async () => {
    const outcome = await migrateToLatest(db);
    assert.equal(outcome.error, undefined);
    assert.ok(outcome.applied.length > 0, 'ни одна миграция не применилась');
  });

  test('последняя миграция откатывается и применяется снова', async () => {
    const down = await migrateDown(db);
    assert.equal(down.error, undefined);
    assert.equal(down.rolledBack.length, 1);

    const up = await migrateToLatest(db);
    assert.equal(up.error, undefined);
    assert.equal(up.applied.length, 1);
  });

  test('полный сброс проходит без ошибки и возвращает рабочую схему', async () => {
    await resetDatabase(db);
    const tables = await db.selectFrom('vacancies').select('id').limit(1).execute();
    assert.ok(Array.isArray(tables));
  });
});
