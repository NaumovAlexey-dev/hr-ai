/**
 * Тесты поиска, пагинации и пакетной загрузки резюме.
 *
 * Проверяем поведение, важное для интерфейса: поиск находит и по фамилии, и по
 * навыку; пагинация отдаёт `total` и не дублирует записи; пакетная загрузка
 * принимает пачку, а один битый файл не ломает остальные.
 */

import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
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

const STAMP = `${process.pid}-${randomUUID().slice(0, 8)}`;
const DB_FILE = resolve(`./data/test-search-${STAMP}.sqlite`);
const DB_URL = `sqlite:${DB_FILE}`;
const UPLOAD_DIR = resolve(`./data/test-search-uploads-${STAMP}`);
const PDF_PATH = new URL('./fixtures/sample-resume.pdf', import.meta.url);

let db: Kysely<Database>;
let app: FastifyInstance;

function json<T = any>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function batchPayload(files: Array<{ name: string; content: Uint8Array }>, fields: Record<string, string> = {}): Promise<{ boundary: string; payload: Buffer }> {
  const boundary = `----batch${randomUUID()}`;
  const parts: Buffer[] = [];
  for (const file of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${file.name}"\r\nContent-Type: application/pdf\r\n\r\n`,
      ),
      Buffer.from(file.content),
    );
  }
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`));
  }
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { boundary, payload: Buffer.concat(parts) };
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
});

after(async () => {
  await app?.close();
  await db?.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
  await rm(UPLOAD_DIR, { recursive: true, force: true });
});

describe('поиск кандидатов', () => {
  test('поиск по фамилии находит кандидата, регистр не важен', async () => {
    const lower = json(await app.inject({ method: 'GET', url: '/api/candidates?search=волков' }));
    const upper = json(await app.inject({ method: 'GET', url: '/api/candidates?search=ВОЛКОВ' }));

    assert.ok(lower.items.length >= 1);
    assert.equal(lower.items[0].fullName.includes('Волков'), true);
    assert.equal(upper.items.length, lower.items.length);
  });

  test('поиск по навыку находит кандидатов с этим навыком', async () => {
    const response = json(await app.inject({ method: 'GET', url: '/api/candidates?search=SolidWorks' }));
    assert.ok(response.items.length >= 2, `ожидались кандидаты с SolidWorks, найдено ${response.items.length}`);
    // Скиллы подгружаются для страницы результатов: интерфейс показывает их в списке.
    assert.ok(
      response.items.some((candidate: any) => (candidate.skills ?? []).some((skill: any) => /solidworks/i.test(skill.name))),
      'навыки должны приходить вместе со страницей',
    );
  });

  test('пагинация: limit/offset и общее число записей', async () => {
    const all = json(await app.inject({ method: 'GET', url: '/api/candidates?limit=200' }));
    assert.ok(all.total >= 14, 'total должен отражать всю базу, а не размер порции');

    const firstPage = json(await app.inject({ method: 'GET', url: '/api/candidates?limit=5&offset=0' }));
    const secondPage = json(await app.inject({ method: 'GET', url: '/api/candidates?limit=5&offset=5' }));

    assert.equal(firstPage.items.length, 5);
    assert.equal(firstPage.total, all.total);
    assert.equal(secondPage.items.length, 5);
    // Страницы не должны пересекаться.
    const firstIds = new Set(firstPage.items.map((item: any) => item.id));
    assert.ok(secondPage.items.every((item: any) => !firstIds.has(item.id)), 'страницы пересекаются');
  });

  test('поиск без совпадений возвращает пустой список, а не ошибку', async () => {
    const response = json(await app.inject({ method: 'GET', url: '/api/candidates?search=нетакогонавыка12345' }));
    assert.deepEqual(response.items, []);
    assert.equal(response.total, 0);
  });

  test('full=true отдаёт весь список (для рейтинга)', async () => {
    const response = json(await app.inject({ method: 'GET', url: '/api/candidates?full=true' }));
    assert.ok(response.items.length >= 14);
  });
});

describe('поиск решений', () => {
  test('фильтр по вердикту и поиск по имени кандидата', async () => {
    const all = json(await app.inject({ method: 'GET', url: '/api/decisions?limit=200' }));
    assert.ok(all.total >= 14);

    const approved = json(await app.inject({ method: 'GET', url: '/api/decisions?verdict=approved&limit=200' }));
    assert.ok(approved.items.length >= 1);
    assert.ok(approved.items.every((item: any) => item.verdict === 'approved'));

    const rejected = json(await app.inject({ method: 'GET', url: '/api/decisions?verdict=rejected&limit=200' }));
    assert.ok(rejected.items.every((item: any) => item.verdict === 'rejected'));
    assert.ok(approved.total + rejected.total <= all.total);

    const byName = json(await app.inject({ method: 'GET', url: '/api/decisions?search=волков&limit=50' }));
    assert.ok(byName.items.length >= 1, 'поиск по фамилии должен находить решения');
  });

  test('пагинация решений не дублирует записи', async () => {
    const first = json(await app.inject({ method: 'GET', url: '/api/decisions?limit=3&offset=0' }));
    const second = json(await app.inject({ method: 'GET', url: '/api/decisions?limit=3&offset=3' }));
    const ids = new Set(first.items.map((item: any) => item.id));
    assert.ok(second.items.every((item: any) => !ids.has(item.id)));
  });
});

describe('пакетная загрузка резюме', () => {
  /**
   * Пакетную загрузку проверяем через НАСТОЯЩИЙ HTTP, а не `app.inject`.
   *
   * Причина: встроенный в inject парсер multipart отдаёт только первую часть с
   * файлом, поэтому многофайловый запрос через inject выглядит «оборванным».
   * На реальном сокете (и в браузере) все файлы приходят корректно — это
   * подтверждено отдельной проверкой, поэтому тест поднимает сервер на
   * свободном порту и отправляет FormData так же, как это делает интерфейс.
   */
  test('пачка файлов ставится в очередь, испорченный файл отклоняется с причиной', async () => {
    const server = await buildApp({ db, serveStatic: false, logger: false });
    await server.listen({ host: '127.0.0.1', port: 0 });
    const address = server.server.address();
    assert.ok(address && typeof address === 'object', 'сервер должен слушать порт');
    const base = `http://127.0.0.1:${address.port}`;

    try {
      const pdf = await readFile(PDF_PATH);
      const form = new FormData();
      form.append('files', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), 'Иванов Иван.pdf');
      form.append('files', new Blob([new TextEncoder().encode('это не PDF, а текст')], { type: 'application/pdf' }), 'Петров Пётр.pdf');
      form.append('files', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), 'Сидоров Сидор.pdf');
      form.append('sourceChannel', 'hh');
      form.append('enrich', 'false');

      const response = await fetch(`${base}/api/resumes/upload-batch`, { method: 'POST', body: form });
      const body = (await response.json()) as any;

      assert.equal(response.status, 202);
      assert.equal(body.total, 3);
      assert.equal(body.accepted.length, 2, `принято: ${JSON.stringify(body.accepted)}`);
      assert.equal(body.rejected.length, 1);
      assert.equal(body.rejected[0].fileName, 'Петров Пётр.pdf');
      assert.match(body.rejected[0].reason, /PDF-сигнатур|поврежд/i);

      // ФИО выведено из имени файла, задача поставлена в очередь.
      for (const item of body.accepted) {
        const job = json(await app.inject({ method: 'GET', url: `/api/jobs/${item.jobId}` }));
        assert.equal(job.status, 'queued');
        assert.equal(job.kind, 'resume_parse');
      }
      const candidates = json(await app.inject({ method: 'GET', url: '/api/candidates?search=Иванов Иван' }));
      assert.ok(candidates.items.some((candidate: any) => candidate.fullName === 'Иванов Иван'));
    } finally {
      await server.close();
    }
  });

  test('пакетная загрузка без файлов → 422', async () => {
    const { boundary, payload } = await batchPayload([], { sourceChannel: 'hh' });
    const response = await app.inject({
      method: 'POST',
      url: '/api/resumes/upload-batch',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    assert.equal(response.statusCode, 422);
    assert.equal(json(response).error.code, 'validation_failed');
  });
});
