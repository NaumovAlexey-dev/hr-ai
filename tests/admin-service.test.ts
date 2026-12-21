/**
 * Админка: сводка, массовое удаление с паспортами и подтверждением, сброс к
 * демонстрационному набору, отчёт о хранилище.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Kysely } from 'kysely';

import { resetConfigCache } from '../src/config/env.ts';
import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import { seedDatabase } from '../src/db/seed.ts';
import type { Database } from '../src/db/schema.ts';
import { AdminService } from '../src/services/adminService.ts';

const DB_FILE = resolve(`./data/test-admin-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
let db: Kysely<Database>;
let admin: AdminService;

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.DATABASE_URL = `sqlite:${DB_FILE}`;
  process.env.ADMIN_ENABLED = 'true';
  resetConfigCache();

  db = createDb(`sqlite:${DB_FILE}`);
  const outcome = await migrateToLatest(db);
  assert.equal(outcome.error, undefined);
  await seedDatabase(db);
  admin = new AdminService(db);
});

after(async () => {
  await db.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
});

describe('админка', () => {
  test('сводка показывает счётчики сущностей', async () => {
    const counts = await admin.counts();
    assert.equal(counts.vacancies, 6);
    assert.equal(counts.candidates, 14);
    const overview = await admin.overview();
    assert.ok(overview.counts.candidates > 0);
  });

  test('удаление требует известной сущности, списка или подтверждения', async () => {
    await assert.rejects(() => admin.bulkDelete({ entity: 'нет-такой' as never }), /Неизвестная сущность/);
    await assert.rejects(() => admin.bulkDelete({ entity: 'decisions', ids: [] }), /Передайте список id/);
    await assert.rejects(() => admin.bulkDelete({ entity: 'decisions', all: true }), /требуется подтверждение/);
  });

  test('удаление по идентификаторам возвращает паспорт удалённого', async () => {
    const row = await db.selectFrom('vacancies').select(['id', 'title']).limit(1).executeTakeFirstOrThrow();
    const report = await admin.bulkDelete({ entity: 'vacancies', ids: [row.id] });

    assert.equal(report.entity, 'vacancies');
    assert.equal(report.deleted, 1);
    assert.equal(report.removed[0].title, row.title);
    const left = await db.selectFrom('vacancies').select('id').where('id', '=', row.id).execute();
    assert.equal(left.length, 0);
  });

  test('удаление всех записей сущности пишет запись журнала с признаком «все»', async () => {
    const report = await admin.bulkDelete({ entity: 'resumes', all: true, confirm: 'УДАЛИТЬ' });
    assert.ok(report.deleted >= 0);

    const entry = await db
      .selectFrom('audit_log')
      .select(['entity', 'entity_id', 'action'])
      .where('action', '=', 'admin_delete_all')
      .executeTakeFirst();
    assert.notEqual(entry, undefined);
    assert.equal(entry?.entity_id, '*');
  });

  test('сброс к демонстрационному набору требует подтверждения и возвращает данные', async () => {
    await assert.rejects(() => admin.resetToDemo('неверно'), /требуется подтверждение/);

    await admin.resetToDemo('СБРОСИТЬ');
    const counts = await admin.counts();
    assert.equal(counts.vacancies, 6);
    assert.equal(counts.candidates, 14);
  });

  test('отчёт о хранилище показывает файлы, записи и расхождения', async () => {
    const report = await admin.storageReport();
    assert.ok(Array.isArray(report.filesWithoutRecords));
    assert.ok(Array.isArray(report.recordsWithoutFiles));
    assert.ok(typeof report.filesOnDisk === 'number');
    assert.ok(typeof report.recordsWithFile === 'number');
    assert.ok(report.filesOnDisk >= 0 && report.recordsWithFile >= 0);
    const cleaned = await admin.cleanupOrphanFiles();
    assert.ok(Array.isArray(cleaned.removed));
  });

  test('при выключенном флаге админка закрыта', async () => {
    process.env.ADMIN_ENABLED = 'false';
    resetConfigCache();
    try {
      await assert.rejects(() => admin.bulkDelete({ entity: 'resumes', all: true, confirm: 'УДАЛИТЬ' }), /Админка отключена/);
    } finally {
      process.env.ADMIN_ENABLED = 'true';
      resetConfigCache();
    }
  });
});
