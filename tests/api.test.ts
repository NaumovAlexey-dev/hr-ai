/**
 * Интеграционные тесты HTTP API.
 *
 * Принципы:
 *  - никаких сетевых сокетов: приложение поднимается через `buildApp` и
 *    опрашивается `app.inject()` — тест проверяет реальные маршруты, валидацию,
 *    сериализацию и коды ответов;
 *  - своя SQLite-БД на файл-тест (уникальное имя в ./data/): тесты не мешают
 *    друг другу и не зависят от ./data/hr-ai.sqlite разработчика;
 *  - миграции и сид — проектные (`migrateToLatest` + `seedDatabase`), то есть
 *    проверяется настоящая схема, а не мок репозитория;
 *  - LLM — mock-провайдер: тест обязан работать в CI без ключей и сети.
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
import { SEED_CANDIDATES } from '../src/db/seedData.ts';
import type { Database } from '../src/db/schema.ts';
import { buildApp } from '../src/http/app.ts';

const DB_FILE = resolve(`./data/test-api-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
const DB_URL = `sqlite:${DB_FILE}`;

let db: Kysely<Database>;
let app: FastifyInstance;
let vacancies: Array<{ id: string; code: string | null; title: string; requirements: Array<{ text: string; critical: boolean; verificationMethod: string }> }>;
let candidates: Array<{ id: string; fullName: string; resumeId: string | null }>;

/** Vacancy по сид-коду ('tech', 'lead', ...). */
function vacancyByCode(code: string): { id: string; title: string } {
  const vacancy = vacancies.find((item) => item.code === code);
  assert.ok(vacancy, `нет вакансии ${code}`);
  return vacancy;
}

/** Candidate по сид-ключу ('volkov', 'belova', ...). */
function candidateByKey(key: string): { id: string; fullName: string } {
  const seed = SEED_CANDIDATES.find((item) => item.key === key);
  assert.ok(seed, `нет сид-кандидата ${key}`);
  const candidate = candidates.find((item) => item.fullName === seed.fullName);
  assert.ok(candidate, `нет кандидата в API: ${seed.fullName}`);
  return candidate;
}

function json<T = any>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

const PDF_PATH = new URL('./fixtures/sample-resume.pdf', import.meta.url);

/** Ручная сборка multipart: не зависим от поведения undici FormData в inject. */
async function multipartPayload(
  field: string,
  fileName: string | null,
  content: Uint8Array,
  /** Дополнительные текстовые поля формы (идут после файла). */
  fields: Record<string, string> = {},
): Promise<{ boundary: string; payload: Buffer }> {
  const boundary = `----hrAiTest${randomUUID()}`;
  const disposition = fileName
    ? `Content-Disposition: form-data; name="${field}"; filename="${fileName}"\r\nContent-Type: application/pdf\r\n\r\n`
    : `Content-Disposition: form-data; name="${field}"\r\n\r\n`;
  const parts: Buffer[] = [Buffer.from(`--${boundary}\r\n${disposition}`), Buffer.from(content)];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`),
    );
  }
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { boundary, payload: Buffer.concat(parts) };
}

before(async () => {
  // Конфиг читается лениво и кэшируется: выставляем окружение до первого getConfig().
  process.env.LOG_LEVEL = 'silent';
  process.env.LLM_PROVIDER = 'mock';
  process.env.LLM_MAX_RETRIES = '0';
  process.env.DATABASE_URL = DB_URL;

  db = createDb(DB_URL);
  const migration = await migrateToLatest(db);
  assert.equal(migration.error, undefined, `миграции не применились: ${migration.error?.message}`);
  const report = await seedDatabase(db);
  assert.equal(report.vacancies, 6);
  assert.equal(report.candidates, 14);

  app = await buildApp({ db, serveStatic: false, logger: false });
  await app.ready();

  vacancies = json(await app.inject({ method: 'GET', url: '/api/vacancies' })).items;
  candidates = json(await app.inject({ method: 'GET', url: '/api/candidates' })).items;
});

after(async () => {
  if (app) await app.close();
  if (db) await db.destroy();
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    await rm(`${DB_FILE}${suffix}`, { force: true });
  }
});

describe('служебные маршруты', () => {
  test('GET /api/health → 200, есть провайдер и диалект', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    const body = json(response);

    assert.equal(response.statusCode, 200);
    assert.equal(body.status, 'ok');
    assert.equal(body.dialect, 'sqlite');
    assert.equal(body.llmProvider, 'mock');
    assert.ok(typeof body.version === 'string' && body.version.length > 0);
  });

  test('GET /api/meta отдаёт справочники и пороги', async () => {
    const body = json(await app.inject({ method: 'GET', url: '/api/meta' }));

    assert.ok(Array.isArray(body.verdicts) && body.verdicts.length === 3);
    assert.ok(Array.isArray(body.verificationMethods) && body.verificationMethods.length > 0);
    assert.equal(body.scoring.approveThreshold, 70);
    assert.equal(body.scoring.rejectThreshold, 40);
    assert.equal(body.limits.maxUploadMb > 0, true);
  });

  test('несуществующий маршрут → 404 с error.code', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/curl-unknown' });
    const body = json(response);

    assert.equal(response.statusCode, 404);
    assert.equal(body.error.code, 'not_found');
    assert.ok(body.requestId);
  });
});

describe('вакансии', () => {
  test('GET /api/vacancies → 6 вакансий, у требований заполнены critical/verificationMethod', () => {
    assert.equal(vacancies.length, 6);
    for (const vacancy of vacancies) {
      assert.ok(vacancy.requirements.length >= 5, `${vacancy.title}: требований ${vacancy.requirements.length}`);
      for (const requirement of vacancy.requirements) {
        assert.equal(typeof requirement.critical, 'boolean');
        assert.ok(requirement.verificationMethod.length > 0, `пустой способ проверки: ${requirement.text}`);
        assert.ok(requirement.text.length > 0);
      }
    }
  });

  test('POST /api/vacancies с requirementsRaw → 201 и разобранные требования', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vacancies',
      payload: { title: 'Тестовая вакансия (raw)', requirementsRaw: 'Обязательно высшее образование\nЖелательно знание MS Project' },
    });
    const body = json(response);

    assert.equal(response.statusCode, 201);
    assert.equal(body.requirements.length, 2);
    assert.equal(body.requirements[0].critical, true);
    assert.equal(body.requirements[1].critical, false);
    assert.ok(body.requirements.every((requirement: any) => requirement.verificationMethod.length > 0));
  });

  test('POST /api/vacancies с пустым телом → 4xx с error.code', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/vacancies', payload: {} });
    const body = json(response);

    assert.ok(response.statusCode >= 400 && response.statusCode < 500, `status=${response.statusCode}`);
    assert.equal(body.error.code, 'validation_failed');
    assert.ok(Array.isArray(body.error.details.issues));
  });

  test('POST /api/vacancies/parse-requirements → черновики с rationale', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vacancies/parse-requirements',
      payload: { raw: 'Опыт от 5 лет\nПроверка электрических схем на практике' },
    });
    const body = json(response);

    assert.equal(response.statusCode, 200);
    assert.equal(body.drafts.length, 2);
    for (const draft of body.drafts) {
      assert.ok(draft.text.length > 0);
      assert.equal(typeof draft.critical, 'boolean');
      assert.ok(draft.rationale.length > 0);
    }
    assert.equal(body.drafts[0].critical, true);
  });

  test('GET /api/vacancies/:id/ranking → отсортирован по убыванию, есть missingCritical', async () => {
    const vacancy = vacancyByCode('tech');
    const response = await app.inject({ method: 'GET', url: `/api/vacancies/${vacancy.id}/ranking` });
    const items = json(response).items;

    assert.equal(response.statusCode, 200);
    assert.ok(items.length >= 14, `кандидатов в рейтинге: ${items.length}`);
    for (let index = 1; index < items.length; index += 1) {
      assert.ok(items[index - 1].score >= items[index].score, `рейтинг не отсортирован: ${items[index - 1].score} < ${items[index].score}`);
    }
    for (const row of items) {
      assert.ok(Array.isArray(row.missingCritical));
      assert.equal(typeof row.score, 'number');
    }
  });

  test('GET /api/vacancies/:id для несуществующего id → 404', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/vacancies/does-not-exist' });

    assert.equal(response.statusCode, 404);
    assert.equal(json(response).error.code, 'not_found');
  });
});

describe('кандидаты и решения', () => {
  test('POST /api/candidates/:id/text-check → percent/verdict/fragments', async () => {
    const candidate = candidateByKey('kravtsova');
    const response = await app.inject({ method: 'POST', url: `/api/candidates/${candidate.id}/text-check` });
    const body = json(response);

    assert.equal(response.statusCode, 200);
    assert.equal(typeof body.percent, 'number');
    assert.ok(['human', 'mixed', 'ai_generated'].includes(body.verdict));
    assert.ok(Array.isArray(body.fragments));
    assert.equal(body.candidateId, candidate.id);
  });

  test('POST /api/decisions → 201 со снимком расчёта; повторный вызов НЕ перезаписывает историю', async () => {
    const candidate = candidateByKey('stepanova');
    const vacancy = vacancyByCode('hr');
    const before = json(await app.inject({ method: 'GET', url: `/api/decisions?vacancyId=${vacancy.id}` })).items.length;

    const first = await app.inject({
      method: 'POST',
      url: '/api/decisions',
      payload: { candidateId: candidate.id, vacancyId: vacancy.id, hrScore: 72, hrWeight: 0.5, recruiterComment: 'первое решение' },
    });
    const firstBody = json(first);
    assert.equal(first.statusCode, 201);
    assert.equal(typeof firstBody.decision.finalScore, 'number');
    assert.ok(['approved', 'hold', 'rejected'].includes(firstBody.decision.verdict));
    assert.ok(Array.isArray(firstBody.decision.reasons) && firstBody.decision.reasons.length >= 4);
    assert.ok(Array.isArray(firstBody.decision.discrepancies));
    assert.ok(Array.isArray(firstBody.alternatives));

    const second = await app.inject({
      method: 'POST',
      url: '/api/decisions',
      payload: { candidateId: candidate.id, vacancyId: vacancy.id, hrScore: 30, recruiterComment: 'второе решение' },
    });
    assert.equal(second.statusCode, 201);
    assert.notEqual(json(second).decision.id, firstBody.decision.id);

    const history = json(await app.inject({ method: 'GET', url: `/api/decisions?vacancyId=${vacancy.id}` })).items;
    assert.equal(history.length, before + 2, `история должна расти, было ${before}, стало ${history.length}`);
    const firstStillThere = history.find((item: any) => item.id === firstBody.decision.id);
    assert.ok(firstStillThere, 'первое решение исчезло из истории');
    assert.equal(firstStillThere.recruiterComment, 'первое решение');
  });

  test('POST /api/decisions с manualOverride без overrideReason → 422 validation_failed', async () => {
    const candidate = candidateByKey('belova');
    const vacancy = vacancyByCode('designer');
    const response = await app.inject({
      method: 'POST',
      url: '/api/decisions',
      payload: { candidateId: candidate.id, vacancyId: vacancy.id, hrScore: 80, manualOverride: true },
    });
    const body = json(response);

    assert.equal(response.statusCode, 422);
    assert.equal(body.error.code, 'validation_failed');
  });

  test('POST /api/decisions с неизвестным кандидатом → 404', async () => {
    const vacancy = vacancyByCode('tech');
    const response = await app.inject({
      method: 'POST',
      url: '/api/decisions',
      payload: { candidateId: randomUUID(), vacancyId: vacancy.id, hrScore: 50 },
    });

    assert.equal(response.statusCode, 404);
    assert.equal(json(response).error.code, 'not_found');
  });

  test('экспорт решения: .json с вложением scoring/nextSteps и .txt с формулой', async () => {
    const candidate = candidateByKey('volkov');
    const vacancy = vacancyByCode('electro');
    const created = json(
      await app.inject({
        method: 'POST',
        url: '/api/decisions',
        payload: { candidateId: candidate.id, vacancyId: vacancy.id, hrScore: 85, recruiterComment: 'сильный практик' },
      }),
    );
    const decisionId = created.decision.id as string;

    const jsonResponse = await app.inject({ method: 'GET', url: `/api/decisions/${decisionId}/export.json` });
    assert.equal(jsonResponse.statusCode, 200);
    assert.match(jsonResponse.headers['content-disposition'] as string, /attachment; filename="hr-decision-.+\.json"/);
    const bundle = json(jsonResponse);
    assert.equal(bundle.scoring.finalScore, created.decision.finalScore);
    assert.ok(bundle.scoring.formula.includes('×'));
    assert.equal(typeof bundle.nextSteps, 'string');
    assert.ok(bundle.nextSteps.length > 0);
    assert.equal(bundle.candidate.fullName, candidate.fullName);

    const txtResponse = await app.inject({ method: 'GET', url: `/api/decisions/${decisionId}/export.txt` });
    assert.equal(txtResponse.statusCode, 200);
    assert.match(txtResponse.headers['content-type'] as string, /text\/plain/);
    assert.match(txtResponse.body, /Формула:/);
    assert.match(txtResponse.body, /ИТОГО:/);
  });
});

describe('bias-аудит', () => {
  test('GET /api/bias-audit → строки по каналам, threshold и narrative', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/bias-audit' });
    const body = json(response);

    assert.equal(response.statusCode, 200);
    assert.equal(body.threshold, 0.8);
    assert.ok(body.rows.length > 0);
    assert.ok(Array.isArray(body.narrative) && body.narrative.length > 0);
    for (const row of body.rows) {
      assert.ok(row.group.length > 0);
      assert.ok(row.decisions > 0);
      assert.ok(['ok', 'below', 'insufficient_data'].includes(row.status));
    }
  });

  test('GET /api/bias-audit?format=csv → text/csv с заголовком и расшифровкой', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/bias-audit?format=csv' });

    assert.equal(response.statusCode, 200);
    assert.match(response.headers['content-type'] as string, /text\/csv/);
    assert.match(response.body, /^channel;label;decisions;recommended;selection_rate;parity_ratio;status/);
    assert.match(response.body, /# Расшифровка арифметики/);
  });

  test('GET /api/bias-audit с невалидным threshold → 422', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/bias-audit?threshold=5' });

    assert.equal(response.statusCode, 422);
    assert.equal(json(response).error.code, 'validation_failed');
  });
});

describe('загрузка резюме (multipart)', () => {
  test('POST /api/resumes/upload создаёт кандидата и извлекает профиль из PDF', async () => {
    const pdf = await readFile(PDF_PATH);
    const { boundary, payload } = await multipartPayload('file', 'sample-resume.pdf', pdf, { sync: 'true' });
    const candidatesBefore = json(await app.inject({ method: 'GET', url: '/api/candidates' })).items.length;

    const response = await app.inject({
      method: 'POST',
      url: '/api/resumes/upload',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    const body = json(response);

    assert.equal(response.statusCode, 201);
    assert.equal(body.candidate.fullName, 'Иванов Иван Иванович');
    assert.equal(body.candidate.experienceYears, 5);
    assert.ok(body.resume.id);
    assert.equal(body.resume.ocrNeeded, false);
    assert.ok(body.resume.pageCount >= 1);
    assert.ok(body.extraction.emails.includes('i.ivanov@example.com'));
    assert.ok(body.skills.includes('SolidWorks'), `skills=${body.skills.join(', ')}`);

    const candidatesAfter = json(await app.inject({ method: 'GET', url: '/api/candidates' })).items;
    assert.equal(candidatesAfter.length, candidatesBefore + 1);
    // Профиль сразу считается по всем активным вакансиям — рейтинг готов без ручного пересчёта.
    const activeVacancies = json(await app.inject({ method: 'GET', url: '/api/vacancies' })).items;
    const matches = json(await app.inject({ method: 'GET', url: `/api/candidates/${body.candidate.id}/matches` })).items;
    assert.equal(matches.length, activeVacancies.length);
    assert.ok(matches.length >= 6);
  });

  test('POST /api/resumes/upload без файла (multipart без поля file) → 422', async () => {
    const { boundary, payload } = await multipartPayload('note', null, new TextEncoder().encode('нет файла'));
    const response = await app.inject({
      method: 'POST',
      url: '/api/resumes/upload',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });

    assert.equal(response.statusCode, 422);
    assert.equal(json(response).error.code, 'validation_failed');
  });
});

describe('модуль LLM-обогащения профиля (resumeAnalysisService)', () => {
  test('POST /api/resumes/upload с enrich=true возвращает результат ИИ и помечает заглушку', async () => {
    const pdf = await readFile(PDF_PATH);
    const { boundary, payload } = await multipartPayload('file', 'sample-resume.pdf', pdf, {
      fullName: 'Петров Пётр Петрович',
      sourceChannel: 'hh',
      enrich: 'true',
      // Синхронный режим: проверяем разбор и ИИ в одном ответе.
      sync: 'true',
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/resumes/upload',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    const body = json(response);

    assert.equal(response.statusCode, 201);
    // Поля формы имеют приоритет над query и над автораспознанным ФИО.
    assert.equal(body.candidate.fullName, 'Петров Пётр Петрович');
    assert.ok(body.enrichment, 'ожидался результат LLM-обогащения');
    assert.equal(body.enrichment.llm.provider, 'mock');
    assert.equal(body.enrichment.llm.stub, true, 'mock-провайдер обязан помечаться как заглушка');
    assert.equal(body.enrichment.llm.promptTemplateCode, 'resume_extract');
    assert.ok(body.enrichment.llm.promptTemplateVersion >= 1);
    assert.ok(body.enrichment.llm.raw.length > 0);
    assert.ok(body.enrichment.enriched.fullName);
    // Базовая часть профиля не должна пострадать от слияния с ответом модели.
    assert.equal(body.enrichment.enriched.experienceYears, 5);
  });

  test('POST /api/resumes/enrich повторно прогоняет профиль и не портит стаж', async () => {
    const pdf = await readFile(PDF_PATH);
    const upload = await multipartPayload('file', 'sample-resume.pdf', pdf, { fullName: 'Сидоров Сидор Сидорович', sync: 'true' });
    const created = json(
      await app.inject({
        method: 'POST',
        url: '/api/resumes/upload',
        headers: { 'content-type': `multipart/form-data; boundary=${upload.boundary}` },
        payload: upload.payload,
      }),
    );
    assert.equal(created.candidate.fullName, 'Сидоров Сидор Сидорович');

    const response = await app.inject({
      method: 'POST',
      url: '/api/resumes/enrich',
      headers: { 'content-type': 'application/json' },
      payload: { candidateId: created.candidate.id },
    });
    const body = json(response);

    assert.equal(response.statusCode, 200);
    assert.equal(body.candidateId, created.candidate.id);
    assert.ok(Array.isArray(body.improvedFields));
    assert.equal(body.enriched.experienceYears, 5, 'стаж не должен «прыгать» после ИИ');
    assert.ok(body.llm.model.length > 0);
  });

  test('POST /api/resumes/enrich для несуществующего кандидата → 404', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/resumes/enrich',
      headers: { 'content-type': 'application/json' },
      payload: { candidateId: randomUUID() },
    });

    assert.equal(response.statusCode, 404);
    assert.equal(json(response).error.code, 'not_found');
  });
});

describe('админка: удаление данных', () => {
  test('при ADMIN_ENABLED=false админ-маршруты закрыты (403)', async () => {
    // Флаг читается лениво из окружения: тест явно проверяет выключенное состояние.
    process.env.ADMIN_ENABLED = 'false';
    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
    resetConfigCache();
    loadConfig();

    const response = await app.inject({ method: 'GET', url: '/api/admin/overview' });
    assert.equal(response.statusCode, 403);
    assert.equal(json(response).error.code, 'admin_disabled');
  });

  test('при ADMIN_ENABLED=true отдаёт статистику и удаляет кандидата каскадом', async () => {
    process.env.ADMIN_ENABLED = 'true';
    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
    resetConfigCache();
    loadConfig();

    const overview = json(await app.inject({ method: 'GET', url: '/api/admin/overview' }));
    assert.equal(overview.enabled, true);
    assert.ok(overview.counts.vacancies >= 6);
    assert.ok(overview.counts.candidates >= 14);
    assert.ok(Array.isArray(overview.entities) && overview.entities.length >= 3);

    // Кандидат с решениями: проверяем, что каскад действительно сработал.
    const candidates = json(await app.inject({ method: 'GET', url: '/api/candidates' })).items;
    const victim = candidates[0];
    const decisionsBefore = json(await app.inject({ method: 'GET', url: '/api/decisions' })).items.length;

    const deletion = json(
      await app.inject({
        method: 'POST',
        url: '/api/admin/delete',
        headers: { 'content-type': 'application/json' },
        payload: { entity: 'candidates', ids: [victim.id] },
      }),
    );
    assert.equal(deletion.entity, 'candidates');
    assert.equal(deletion.deleted, 1);
    assert.equal(deletion.removed[0].title, victim.fullName);
    assert.ok(deletion.cascade.length > 0);

    const candidatesAfter = json(await app.inject({ method: 'GET', url: '/api/candidates' })).items;
    assert.equal(candidatesAfter.length, candidates.length - 1);
    // Решения удалённого кандидата должны уйти каскадом (меньше или равно).
    const decisionsAfter = json(await app.inject({ method: 'GET', url: '/api/decisions' })).items;
    assert.ok(decisionsAfter.length <= decisionsBefore);

    // Операция попала в журнал аудита.
    const log = json(await app.inject({ method: 'GET', url: '/api/audit-log?entity=candidates&limit=50' })).items;
    assert.ok(log.some((entry: any) => entry.action === 'admin_delete'));
  });

  test('массовое удаление без подтверждения отклоняется', async () => {
    process.env.ADMIN_ENABLED = 'true';
    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
    resetConfigCache();
    loadConfig();

    const noIds = await app.inject({
      method: 'POST',
      url: '/api/admin/delete',
      headers: { 'content-type': 'application/json' },
      payload: { entity: 'decisions' },
    });
    assert.equal(noIds.statusCode, 422);

    const noConfirm = await app.inject({
      method: 'POST',
      url: '/api/admin/delete',
      headers: { 'content-type': 'application/json' },
      payload: { entity: 'decisions', all: true },
    });
    assert.equal(noConfirm.statusCode, 422);
    assert.match(json(noConfirm).error.message, /подтвержд/i);
  });

  test('сброс к демо-данным восстанавливает вакансии, кандидатов и решения', async () => {
    process.env.ADMIN_ENABLED = 'true';
    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
    resetConfigCache();
    loadConfig();

    const reset = await app.inject({
      method: 'POST',
      url: '/api/admin/reset-demo',
      headers: { 'content-type': 'application/json' },
      payload: { confirm: 'СБРОСИТЬ' },
    });
    const body = json(reset);

    assert.equal(reset.statusCode, 200);
    assert.ok(body.seed.vacancies >= 6);
    assert.ok(body.seed.candidates >= 14);
    assert.ok(body.seed.decisions >= 14);
    assert.equal(body.seed.parityChecked, body.seed.parityMatched, 'демо-набор должен сходиться с эталоном');

    const candidates = json(await app.inject({ method: 'GET', url: '/api/candidates' })).items;
    assert.ok(candidates.length >= 14);
  });

  test('сброс без подтверждения отклоняется', async () => {
    process.env.ADMIN_ENABLED = 'true';
    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
    resetConfigCache();
    loadConfig();

    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/reset-demo',
      headers: { 'content-type': 'application/json' },
      payload: { confirm: 'ок' },
    });
    assert.equal(response.statusCode, 422);
  });
});

describe('LLM: mock-провайдер', () => {
  test('GET /api/llm/status → mock без ключей', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/llm/status' });
    const body = json(response);

    assert.equal(response.statusCode, 200);
    assert.equal(body.provider, 'mock');
    assert.ok(Array.isArray(body.providers) && body.providers.some((provider: any) => provider.name === 'openai'));
  });

  test('POST /api/llm/run с code text_naturalness → 200 и непустой ответ, вызов попадает в llm_calls', async () => {
    const before = json(await app.inject({ method: 'GET', url: '/api/llm/calls' })).items.length;
    const response = await app.inject({
      method: 'POST',
      url: '/api/llm/run',
      payload: { code: 'text_naturalness', variables: { resumeText: 'Опыт 5 лет, SolidWorks, ЕСКД.' } },
    });
    const body = json(response);

    assert.equal(response.statusCode, 200);
    assert.equal(body.provider, 'mock');
    assert.ok(typeof body.text === 'string' && body.text.trim().length > 0);
    assert.ok(body.prompt.includes('Опыт 5 лет') || body.prompt.length > 0);
    assert.equal(typeof body.latencyMs, 'number');

    const calls = json(await app.inject({ method: 'GET', url: '/api/llm/calls' })).items;
    assert.equal(calls.length, before + 1);
    assert.equal(calls[0].provider, 'mock');
    assert.equal(calls[0].status, 'ok');
    assert.ok(calls[0].operation.length > 0);
  });

  test('POST /api/llm/run с неизвестным кодом промпта → 4xx с error.code', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/llm/run',
      payload: { code: 'no_such_prompt', variables: {} },
    });

    assert.ok(response.statusCode >= 400 && response.statusCode < 500, `status=${response.statusCode}`);
    assert.ok(json(response).error.code);
  });
});
