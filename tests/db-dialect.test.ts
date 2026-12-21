/**
 * Диалект-зависимые фрагменты SQL и выбор драйвера подключения.
 *
 * Проверяется, что тип булева столбца и хелперы собираются для обоих диалектов,
 * а подключение к PostgreSQL создаётся без немедленного сетевого обращения.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { resetConfigCache } from '../src/config/env.ts';
import { closeDb, createDb, dialectNameOf, getDb } from '../src/db/connection.ts';
import {
  booleanColumnType,
  dialectNameFromUrl,
  lower,
  upsertConflictColumns,
} from '../src/db/dialect.ts';

describe('диалект по строке подключения', () => {
  test('sqlite и postgres различаются по префиксу', () => {
    assert.equal(dialectNameFromUrl('sqlite:./data/x.sqlite'), 'sqlite');
    assert.equal(dialectNameFromUrl('postgres://user@host/db'), 'postgres');
    assert.equal(dialectNameFromUrl('postgresql://user@host/db'), 'postgres');
    assert.equal(dialectNameOf('sqlite::memory:'), 'sqlite');
    assert.equal(dialectNameOf('postgres://host/db'), 'postgres');
  });

  test('тип булева столбца зависит от диалекта', () => {
    assert.equal(booleanColumnType('sqlite'), 'integer');
    assert.equal(booleanColumnType('postgres'), 'boolean');
  });

  test('хелперы собирают SQL с нужными фрагментами', () => {
    const db = createDb('sqlite::memory:');
    try {
      const conflict = upsertConflictColumns(['candidate_id', 'requirement_id']).compile(db).sql;
      assert.match(conflict, /"candidate_id", "requirement_id"/);
      const lowered = lower('Кандидат').compile(db).sql;
      assert.match(lowered, /lower\(/);
    } finally {
      void db.destroy();
    }
  });

  test('неизвестный диалект отклоняется с понятной причиной', () => {
    assert.throws(() => createDb('mysql://user@host/db'), /Неподдерживаемый диалект БД/);
  });

  test('getDb отдаёт один экземпляр, closeDb его закрывает', async () => {
    process.env.DATABASE_URL = 'sqlite::memory:';
    resetConfigCache();

    const first = getDb();
    assert.equal(getDb(), first);

    await closeDb();
    const again = getDb();
    assert.notEqual(again, first);
    await closeDb();
  });

  test('подключение к PostgreSQL создаётся без обращения к серверу', async () => {
    const db = createDb('postgres://user:pass@127.0.0.1:1/none');
    assert.notEqual(db, null);
    await db.destroy();
  });
});
