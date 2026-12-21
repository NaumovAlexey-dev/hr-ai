/**
 * Тесты хранения оригиналов резюме.
 *
 * Проверяем именно то, что нельзя увидеть в других тестах: файл действительно
 * лёг на диск, контрольная сумма совпадает, скачивание отдаёт тот же байт-в-байт
 * документ, а расхождения между хранилищем и БД обнаруживаются.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rm, stat } from 'node:fs/promises';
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
import { AuthService } from '../src/services/authService.ts';
import { checksumOf, safeExtension, resolveStoragePath } from '../src/services/resumeStorage.ts';

const STAMP = `${process.pid}-${randomUUID().slice(0, 8)}`;
const DB_FILE = resolve(`./data/test-storage-${STAMP}.sqlite`);
const DB_URL = `sqlite:${DB_FILE}`;
const UPLOAD_DIR = resolve(`./data/test-uploads-${STAMP}`);
const ADMIN_EMAIL = 'admin@storage.test';
const ADMIN_PASSWORD = 'Storage!Admin2026';

const PDF_PATH = new URL('./fixtures/sample-resume.pdf', import.meta.url);

let db: Kysely<Database>;
let app: FastifyInstance;
let adminCookie: string;
let auth: AuthService;

function json<T = any>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function multipart(fileName: string, content: Uint8Array, fields: Record<string, string> = {}): Promise<{ boundary: string; payload: Buffer }> {
  const boundary = `----storage${randomUUID()}`;
  const parts: Buffer[] = [
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/pdf\r\n\r\n`,
    ),
    Buffer.from(content),
  ];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`));
  }
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { boundary, payload: Buffer.concat(parts) };
}

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.LLM_PROVIDER = 'mock';
  process.env.LLM_MAX_RETRIES = '0';
  process.env.DATABASE_URL = DB_URL;
  process.env.UPLOAD_DIR = UPLOAD_DIR;
  process.env.AUTH_ENABLED = 'true';
  process.env.ADMIN_EMAIL = ADMIN_EMAIL;
  process.env.ADMIN_PASSWORD = ADMIN_PASSWORD;
  process.env.ADMIN_ENABLED = 'true';

  const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
  resetConfigCache();
  loadConfig();

  db = createDb(DB_URL);
  const migration = await migrateToLatest(db);
  assert.equal(migration.error, undefined, `миграции: ${migration.error?.message}`);
  await seedDatabase(db, { force: true });

  auth = new AuthService(db);
  app = await buildApp({ db, serveStatic: false, logger: false });
  await app.ready();
  await auth.ensureBootstrapAdmin();

  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'content-type': 'application/json' },
    payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  assert.equal(login.statusCode, 200, 'bootstrap-админ должен входить');
  const raw = login.headers['set-cookie'];
  adminCookie = String(Array.isArray(raw) ? raw[0] : raw).split(';')[0];
});

after(async () => {
  await app?.close();
  await db?.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
  await rm(UPLOAD_DIR, { recursive: true, force: true });
});

describe('хранение оригиналов резюме', () => {
  test('загруженный PDF сохраняется на диск, sha256 совпадает с исходным', async () => {
    const pdf = await readFile(PDF_PATH);
    const { boundary, payload } = await multipart('sample-resume.pdf', pdf, {
      fullName: 'Хранимый Оригинал',
      sourceChannel: 'hh',
      // Синхронный разбор: тест проверяет файловое хранилище, а не очередь.
      sync: 'true',
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/resumes/upload',
      headers: { cookie: adminCookie, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    assert.equal(response.statusCode, 201);
    const body = json(response);
    const resumeId = body.resume.id as string;

    // Файл лежит в хранилище, имя детерминировано (id + расширение).
    const path = resolveStoragePath(`${resumeId}.pdf`);
    const info = await stat(path);
    assert.equal(info.size, pdf.byteLength, 'размер файла на диске должен совпадать');
    assert.equal(info.mode & 0o777, 0o640, 'права на файл — 0640');

    // Контрольная сумма в БД совпадает с суммой загруженного файла.
    const row = await db.selectFrom('resumes').selectAll().where('id', '=', resumeId).executeTakeFirstOrThrow();
    assert.equal(row.storage_path, `${resumeId}.pdf`);
    assert.equal(row.checksum_sha256, checksumOf(pdf));
    assert.equal(row.checksum_sha256, createHash('sha256').update(pdf).digest('hex'));
  });

  test('скачивание отдаёт тот же документ и корректные заголовки', async () => {
    const resumes = await db
      .selectFrom('resumes')
      .selectAll()
      .where('storage_path', 'is not', null)
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow();
    const pdf = await readFile(PDF_PATH);

    const response = await app.inject({
      method: 'GET',
      url: `/api/resumes/${resumes.id}/file`,
      headers: { cookie: adminCookie },
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['content-type'], 'application/pdf');
    assert.match(String(response.headers['content-disposition']), /attachment/);
    assert.equal(response.headers['x-checksum-sha256'], checksumOf(pdf));
    // Байт-в-байт: именно оригинал, а не перекодированный текст.
    assert.equal(Buffer.from(response.rawPayload).byteLength, pdf.byteLength);
    assert.ok(Buffer.from(response.rawPayload).equals(pdf), 'содержимое должно совпадать с исходным файлом');
  });

  test('скачивание требует аутентификации', async () => {
    const resumes = await db.selectFrom('resumes').selectAll().where('storage_path', 'is not', null).executeTakeFirstOrThrow();
    const response = await app.inject({ method: 'GET', url: `/api/resumes/${resumes.id}/file` });
    assert.equal(response.statusCode, 401);
  });

  test('отсутствующий на диске файл даёт 404 с понятным сообщением, а не 500', async () => {
    const resumeId = randomUUID();
    await db
      .insertInto('resumes')
      .values({
        id: resumeId,
        candidate_id: null,
        file_name: 'lost.pdf',
        mime_type: 'application/pdf',
        size_bytes: 1234,
        raw_text: 'текст',
        page_count: 1,
        parser_version: 'test',
        extraction: '{}',
        ocr_needed: false,
        storage_path: `${resumeId}.pdf`,
        checksum_sha256: null,
        created_at: new Date().toISOString(),
      })
      .execute();

    const response = await app.inject({ method: 'GET', url: `/api/resumes/${resumeId}/file`, headers: { cookie: adminCookie } });
    assert.equal(response.statusCode, 404);
    assert.equal(json(response).error.code, 'file_missing');
    assert.match(json(response).error.message, /не найден/i);
  });

  test('резюме без сохранённого оригинала отвечает 422 с пояснением', async () => {
    const resumeId = randomUUID();
    await db
      .insertInto('resumes')
      .values({
        id: resumeId,
        candidate_id: null,
        file_name: 'legacy.txt',
        mime_type: 'text/plain',
        size_bytes: 10,
        raw_text: 'текст',
        page_count: 1,
        parser_version: 'test',
        extraction: '{}',
        ocr_needed: false,
        storage_path: null,
        checksum_sha256: null,
        created_at: new Date().toISOString(),
      })
      .execute();

    const response = await app.inject({ method: 'GET', url: `/api/resumes/${resumeId}/file`, headers: { cookie: adminCookie } });
    assert.equal(response.statusCode, 422);
    assert.match(json(response).error.message, /нет сохранённого оригинала/i);
  });

  test('админка показывает расхождения хранилища и БД и умеет удалять сирот', async () => {
    const { writeFile } = await import('node:fs/promises');
    const orphanName = `${randomUUID()}.pdf`;
    await writeFile(resolve(UPLOAD_DIR, orphanName), Buffer.from('%PDF-1.4 orphan'));

    const report = json(await app.inject({ method: 'GET', url: '/api/admin/storage', headers: { cookie: adminCookie } }));
    assert.ok(report.recordsWithFile >= 1);
    assert.ok(report.filesWithoutRecords.includes(orphanName), `сирота ${orphanName} должна быть в отчёте`);
    // Запись с отсутствующим файлом (создана в предыдущем тесте).
    assert.ok(report.recordsWithoutFiles.length >= 1);

    const cleanup = json(await app.inject({ method: 'POST', url: '/api/admin/storage/cleanup', headers: { cookie: adminCookie } }));
    assert.ok(cleanup.removed.includes(orphanName));
    await assert.rejects(stat(resolve(UPLOAD_DIR, orphanName)), 'файл-сирота должен быть удалён');
  });

  test('safeExtension не пропускает обход каталогов и незнакомые форматы', () => {
    assert.equal(safeExtension('resume.pdf'), '.pdf');
    assert.equal(safeExtension('резюме.PDF'), '.pdf');
    assert.equal(safeExtension('../../etc/passwd'), '.bin');
    assert.equal(safeExtension('virus.exe'), '.bin');
    assert.equal(safeExtension(''), '.bin');
  });

  test('resolveStoragePath защищает от path traversal', () => {
    assert.throws(() => resolveStoragePath('../../etc/passwd'), /Некорректный путь/);
    assert.ok(resolveStoragePath('abc.pdf').startsWith(UPLOAD_DIR));
  });
});
