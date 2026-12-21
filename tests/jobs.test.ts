/**
 * Тесты очереди фоновых задач и воркера.
 *
 * Проверяем то, ради чего очередь и делалась: HTTP-ответ не ждёт разбора,
 * задача выполняется фоном, прогресс виден, сбой не теряет задачу, а ручной
 * повтор возвращает её в работу.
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
import { JobService } from '../src/services/jobService.ts';
import { Worker } from '../src/services/worker.ts';
import { AuthService } from '../src/services/authService.ts';

const STAMP = `${process.pid}-${randomUUID().slice(0, 8)}`;
const DB_FILE = resolve(`./data/test-jobs-${STAMP}.sqlite`);
const DB_URL = `sqlite:${DB_FILE}`;
const UPLOAD_DIR = resolve(`./data/test-jobs-uploads-${STAMP}`);
const PDF_PATH = new URL('./fixtures/sample-resume.pdf', import.meta.url);

let db: Kysely<Database>;
let app: FastifyInstance;
let jobs: JobService;
let worker: Worker;
let api: FastifyInstance;
let apiJobs: JobService;
let apiWorker: Worker;

function json<T = any>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function multipart(fileName: string, content: Uint8Array, fields: Record<string, string> = {}): Promise<{ boundary: string; payload: Buffer }> {
  const boundary = `----jobs${randomUUID()}`;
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
  process.env.AUTH_ENABLED = 'false';
  // Воркер запускаем вручную: тесты должны управлять моментом выполнения.
  process.env.WORKER_ENABLED = 'false';

  const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
  resetConfigCache();
  loadConfig();

  db = createDb(DB_URL);
  const migration = await migrateToLatest(db);
  assert.equal(migration.error, undefined, `миграции: ${migration.error?.message}`);
  await seedDatabase(db, { force: true });

  jobs = new JobService(db);
  worker = new Worker(db, { pollIntervalMs: 10, staleAfterMs: 60_000, maxAttempts: 2 });

  app = await buildApp({ db, serveStatic: false, logger: false });
  await app.ready();
  api = app;
  apiJobs = jobs;
  apiWorker = worker;
});

after(async () => {
  await api?.close();
  await db?.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
  await rm(UPLOAD_DIR, { recursive: true, force: true });
});

describe('очередь задач: постановка и выполнение', () => {
  test('загрузка резюме отвечает 202 и не ждёт разбора', async () => {
    const pdf = await readFile(PDF_PATH);
    const { boundary, payload } = await multipart('queued-resume.pdf', pdf, {
      fullName: 'Очередной Кандидат',
      sourceChannel: 'hh',
      enrich: 'false',
    });

    const started = Date.now();
    const response = await api.inject({
      method: 'POST',
      url: '/api/resumes/upload',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    const elapsed = Date.now() - started;
    const body = json(response);

    assert.equal(response.statusCode, 202, 'загрузка в очереди должна отвечать 202');
    assert.equal(body.queued, true);
    assert.ok(body.jobId, 'в ответе должен быть идентификатор задачи');
    assert.equal(body.candidate.fullName, 'Очередной Кандидат');
    assert.equal(body.resume.parserVersion, 'pending', 'парсер ещё не отработал');
    // Ответ не должен ждать разбор PDF: это и есть смысл очереди.
    assert.ok(elapsed < 2000, `ответ должен быть быстрым, получено ${elapsed} мс`);

    const job = await jobs.get(body.jobId);
    assert.ok(job);
    assert.equal(job.status, 'queued');
    assert.equal(job.progress, 0);
    assert.ok(job.stage);

    // Соответствия ещё не посчитаны: обработка не выполнялась.
    const matches = await api.inject({ method: 'GET', url: `/api/candidates/${body.candidate.id}/matches` });
    assert.equal(json(matches).items.length, 0);
  });

  test('воркер забирает задачу, проходит шаги и наполняет профиль', async () => {
    const queued = (await jobs.list({ status: 'queued' }))[0];
    assert.ok(queued, 'нужна задача из предыдущего теста');

    const handled = await worker.runOnce();
    assert.equal(handled, true, 'воркер должен обработать задачу');

    const finished = await jobs.get(queued.id);
    assert.ok(finished);
    assert.equal(finished.status, 'done');
    assert.equal(finished.progress, 100);
    assert.equal(finished.error, null);
    assert.ok(finished.startedAt && finished.finishedAt, 'должны быть отметки времени');
    assert.ok(finished.result, 'результат должен быть сохранён');
    assert.equal(finished.result?.ocrNeeded, false);
    assert.ok(Number(finished.result?.pageCount ?? 0) >= 1);
    assert.ok(Number(finished.result?.vacanciesScored ?? 0) >= 6, 'соответствие считается по всем вакансиям');

    // Профиль наполнен: имя, навыки, текст резюме.
    const candidateId = String(finished.payload.candidateId);
    const candidate = json(await api.inject({ method: 'GET', url: `/api/candidates/${candidateId}` }));
    assert.equal(candidate.experienceYears, 5);
    assert.ok((candidate.skills ?? []).some((skill: any) => skill.name.includes('SolidWorks')), 'навыки должны быть извлечены');

    const matches = json(await api.inject({ method: 'GET', url: `/api/candidates/${candidateId}/matches` }));
    assert.ok(matches.items.length >= 6, 'после обработки соответствие посчитано по всем вакансиям');

    // Регрессия: в асинхронном пути текст резюме обязан попадать в БД. Раньше
    // он оставался пустым, из-за чего LLM-обогащение работало с пустым
    // документом, а проверка текста давала бессмысленный результат.
    const resumeText = json(await api.inject({ method: 'GET', url: `/api/candidates/${candidateId}/resume` }));
    assert.ok(resumeText.text.length > 200, `текст резюме должен быть сохранён, длина=${resumeText.text.length}`);
    assert.match(resumeText.text, /Иванов|инженер/i);
  });

  test('статус задачи доступен через API и показывает прогресс', async () => {
    const done = (await jobs.list({ status: 'done' }))[0];
    assert.ok(done);

    const response = await api.inject({ method: 'GET', url: `/api/jobs/${done.id}` });
    const body = json(response);
    assert.equal(response.statusCode, 200);
    assert.equal(body.status, 'done');
    assert.equal(body.progress, 100);
    assert.ok(body.stage);

    const list = json(await api.inject({ method: 'GET', url: '/api/jobs?limit=10' }));
    assert.ok(Array.isArray(list.items));
    assert.ok(list.stats.done >= 1, 'сводка должна содержать число выполненных задач');
  });

  test('несуществующая задача → 404', async () => {
    const response = await api.inject({ method: 'GET', url: `/api/jobs/${randomUUID()}` });
    assert.equal(response.statusCode, 404);
    assert.equal(json(response).error.code, 'not_found');
  });

  test('ошибка обработчика: задача повторится и после исчерпания попыток станет failed', async () => {
    // Задача с повреждённой полезной нагрузкой: обработчик обязан упасть.
    const broken = await jobs.enqueue('resume_parse', { candidateId: 'нет-такого', resumeId: 'нет-такого' });

    await worker.runOnce();
    const afterFirst = await jobs.get(broken.id);
    assert.ok(afterFirst);
    assert.equal(afterFirst.status, 'queued', 'первая ошибка возвращает задачу в очередь');
    assert.equal(afterFirst.attempts, 1);
    assert.match(String(afterFirst.error), /повреждена|не найден/i);

    await worker.runOnce();
    const afterSecond = await jobs.get(broken.id);
    assert.ok(afterSecond);
    assert.equal(afterSecond.status, 'failed', 'после исчерпания попыток задача помечается failed');
    assert.ok(afterSecond.error);

    // Ручной повтор возвращает задачу в очередь и сбрасывает попытки.
    const retry = await api.inject({ method: 'POST', url: `/api/jobs/${broken.id}/retry` });
    assert.equal(retry.statusCode, 200);
    const retried = json(await api.inject({ method: 'GET', url: `/api/jobs/${broken.id}` }));
    assert.equal(retried.status, 'queued');
    assert.equal(retried.attempts, 0);
    assert.equal(retried.error, null);
  });

  test('повтор уже выполненной задачи отклоняется', async () => {
    const done = (await jobs.list({ status: 'done' }))[0];
    assert.ok(done);
    const response = await api.inject({ method: 'POST', url: `/api/jobs/${done.id}/retry` });
    assert.equal(response.statusCode, 422);
  });

  test('задача, зависшая после сбоя процесса, возвращается в очередь', async () => {
    const job = await jobs.enqueue('match_recompute', { candidateId: 'x' });
    // Имитируем падение процесса: задача осталась в running с прошедшим временем.
    await db
      .updateTable('jobs')
      .set({ status: 'running', started_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(), attempts: 1 })
      .where('id', '=', job.id)
      .execute();

    const requeued = await jobs.requeueStale(5 * 60 * 1000);
    assert.ok(requeued >= 1);
    const recovered = await jobs.get(job.id);
    assert.equal(recovered?.status, 'queued');
    assert.match(String(recovered?.stage), /очередь/i);
  });

  test('синхронный режим по-прежнему возвращает готовый профиль', async () => {
    const pdf = await readFile(PDF_PATH);
    const { boundary, payload } = await multipart('sync-resume.pdf', pdf, {
      fullName: 'Синхронный Кандидат',
      sync: 'true',
    });

    const response = await api.inject({
      method: 'POST',
      url: '/api/resumes/upload',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    const body = json(response);
    assert.equal(response.statusCode, 201);
    assert.equal(body.candidate.experienceYears, 5);
    assert.ok(body.skills.includes('SolidWorks'));
    assert.ok(body.extraction);
  });

  test('воркер запускается и обрабатывает очередь в фоне', async () => {
    const pdf = await readFile(PDF_PATH);
    const { boundary, payload } = await multipart('background-resume.pdf', pdf, {
      fullName: 'Фоновый Кандидат',
    });
    const upload = json(
      await api.inject({
        method: 'POST',
        url: '/api/resumes/upload',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload,
      }),
    );

    const background = new Worker(db, { pollIntervalMs: 20, maxAttempts: 2 });
    await background.start();
    // Ждём завершения: воркер опрашивает очередь каждые 20 мс.
    const deadline = Date.now() + 15_000;
    let finished = await jobs.get(upload.jobId);
    while (finished && finished.status !== 'done' && finished.status !== 'failed' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      finished = await jobs.get(upload.jobId);
    }
    await background.stop();

    assert.ok(finished);
    assert.equal(finished.status, 'done', `фоновая обработка не завершилась: ${finished.error ?? 'без ошибки'}`);
    assert.equal(finished.progress, 100);
  });
});

describe('очередь: изоляция и старые записи', () => {
  test('задача не забирается дважды (атомарный захват)', async () => {
    const job = await jobs.enqueue('match_recompute', { candidateId: 'any' });
    // Два параллельных захвата: второй должен получить другую задачу или ничего.
    const [first, second] = await Promise.all([jobs.claimNext(['match_recompute']), jobs.claimNext(['match_recompute'])]);
    const claimed = [first, second].filter(Boolean).map((item) => item!.id);
    assert.ok(claimed.length >= 1);
    assert.equal(new Set(claimed).size, claimed.length, 'одна задача не может быть захвачена дважды');
    assert.ok(claimed.includes(job.id));
    void apiJobs;
    void apiWorker;
  });
});
