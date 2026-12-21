/**
 * Тесты ручного подтверждения требований HR.
 *
 * Проверяем главное: решение человека перекрывает вывод системы, расхождение
 * видно в протоколе, каждая правка попадает в аудит, а снятие решения
 * возвращает автоматическую оценку.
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
import { SEED_CANDIDATES } from '../src/db/seedData.ts';
import type { Database } from '../src/db/schema.ts';
import { buildApp } from '../src/http/app.ts';
import { AuthService } from '../src/services/authService.ts';

const STAMP = `${process.pid}-${randomUUID().slice(0, 8)}`;
const DB_FILE = resolve(`./data/test-reviews-${STAMP}.sqlite`);
const DB_URL = `sqlite:${DB_FILE}`;
const ADMIN_EMAIL = 'admin@reviews.test';
const ADMIN_PASSWORD = 'Reviews!Admin2026';

let db: Kysely<Database>;
let app: FastifyInstance;
let cookie: string;

function json<T = any>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

/**
 * Извлекает cookie сессии из ответа на вход.
 *
 * `set-cookie` может прийти и строкой, и массивом (зависит от числа cookie),
 * поэтому берём первое значение, содержащее имя сессии, а не «нулевой элемент»:
 * иначе тест получал обрезанное значение и падал с невнятной ошибкой.
 */
function sessionCookie(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie'];
  const values = Array.isArray(raw) ? raw.map(String) : [String(raw ?? '')];
  const match = values.find((value) => value.includes('hr_ai_session='));
  assert.ok(match, `в ответе нет cookie сессии: ${values.join(' | ')}`);
  return match.split(';')[0];
}

/** Кандидат «Соколов»: у него заведомо не закрыто критичное требование. */
async function weakCandidate(): Promise<{ candidateId: string; vacancyId: string; requirementId: string; requirementText: string }> {
  const vacancies = json(await app.inject({ method: 'GET', url: '/api/vacancies', headers: { cookie } })).items;
  const tech = vacancies.find((v: any) => v.code === 'tech');
  assert.ok(tech, 'нужна вакансия tech из сида');
  const candidates = json(await app.inject({ method: 'GET', url: '/api/candidates', headers: { cookie } })).items;
  const sokolov = candidates.find((c: any) => c.fullName.includes('Соколов'));
  assert.ok(sokolov, 'нужен кандидат Соколов из сида');

  await resetReviews(sokolov.id, tech.id);
  const view = json(
    await app.inject({ method: 'GET', url: `/api/candidates/${sokolov.id}/vacancies/${tech.id}`, headers: { cookie } }),
  );
  const missing = view.score.evaluations.find((e: any) => !e.covered && e.requirement.critical);
  assert.ok(missing, 'ожидалось неподтверждённое критичное требование');
  return {
    candidateId: sokolov.id,
    vacancyId: tech.id,
    requirementId: missing.requirement.id,
    requirementText: missing.requirement.text,
  };
}

/**
 * Убирает ручные решения по паре кандидат×вакансия.
 *
 * Тесты идут последовательно и меняют одно и то же требование: без сброса
 * каждый следующий тест наследовал бы решения предыдущего.
 */
async function resetReviews(candidateId: string, vacancyId: string): Promise<void> {
  await db.deleteFrom('requirement_reviews').where('candidate_id', '=', candidateId).where('vacancy_id', '=', vacancyId).execute();
  await app.inject({
    method: 'GET',
    url: `/api/candidates/${candidateId}/vacancies/${vacancyId}`,
    headers: { cookie },
  });
}

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.LLM_PROVIDER = 'mock';
  process.env.DATABASE_URL = DB_URL;
  process.env.UPLOAD_DIR = resolve(`./data/test-reviews-uploads-${STAMP}`);
  process.env.AUTH_ENABLED = 'true';
  process.env.WORKER_ENABLED = 'false';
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

  app = await buildApp({ db, serveStatic: false, logger: false });
  await app.ready();
  await new AuthService(db).ensureBootstrapAdmin();

  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'content-type': 'application/json' },
    payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  cookie = sessionCookie(login);
});

after(async () => {
  await app?.close();
  await db?.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
});

describe('ручное подтверждение требований', () => {
  test('HR подтверждает требование — балл растёт, источник решения «hr»', async () => {
    const target = await weakCandidate();
    const before = json(
      await app.inject({
        method: 'GET',
        url: `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}`,
        headers: { cookie },
      }),
    );

    const response = await app.inject({
      method: 'PUT',
      url: `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}/requirements/${target.requirementId}`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { state: 'confirmed', comment: 'Диплом проверен лично' },
    });
    const body = json(response);

    assert.equal(response.statusCode, 200);
    assert.ok(body.score.systemScore > before.score.systemScore, 'подтверждение критичного требования должно поднять балл');
    assert.equal(body.reviews.length, 1);
    assert.equal(body.reviews[0].state, 'confirmed');
    assert.equal(body.reviews[0].reviewedByName, 'Администратор системы');

    // В карточке видно, что решение принял человек, и сохранён вывод системы.
    const view = json(
      await app.inject({
        method: 'GET',
        url: `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}`,
        headers: { cookie },
      }),
    );
    const evaluation = view.score.evaluations.find((e: any) => e.requirement.id === target.requirementId);
    assert.equal(evaluation.source, 'hr');
    assert.equal(evaluation.covered, true);
    assert.equal(evaluation.systemCovered, false, 'вывод системы должен сохраняться для протокола');
    assert.match(String(evaluation.comment), /Подтверждено HR/);
  });

  test('HR отмечает «не соответствует» — требование исключается из закрытых', async () => {
    const vacancies = json(await app.inject({ method: 'GET', url: '/api/vacancies', headers: { cookie } })).items;
    const designer = vacancies.find((v: any) => v.code === 'designer');
    const candidates = json(await app.inject({ method: 'GET', url: '/api/candidates', headers: { cookie } })).items;
    const titova = candidates.find((c: any) => c.fullName.includes('Титова'));
    assert.ok(designer && titova);

    await resetReviews(titova.id, designer.id);
    const view = json(
      await app.inject({ method: 'GET', url: `/api/candidates/${titova.id}/vacancies/${designer.id}`, headers: { cookie } }),
    );
    const covered = view.score.evaluations.find((e: any) => e.covered && e.requirement.critical);
    assert.ok(covered, 'нужно подтверждённое критичное требование');

    const response = await app.inject({
      method: 'PUT',
      url: `/api/candidates/${titova.id}/vacancies/${designer.id}/requirements/${covered.requirement.id}`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { state: 'mismatch', comment: 'На проверке не подтвердил навык' },
    });
    const body = json(response);

    assert.equal(response.statusCode, 200);
    assert.ok(body.score.systemScore < view.score.systemScore, 'снятие требования должно снизить балл');
    assert.ok(body.score.missingCritical.includes(covered.requirement.text), 'требование должно вернуться в список незакрытых');
    assert.ok(
      body.score.arithmetic.some((line: string) => /расхождение с системой/i.test(line)),
      'в арифметике должно быть зафиксировано расхождение',
    );
  });

  test('«требует проверки» не закрывает требование, но фиксируется как решение HR', async () => {
    const target = await weakCandidate();
    const second = json(
      await app.inject({
        method: 'GET',
        url: `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}`,
        headers: { cookie },
      }),
    ).score.evaluations.find((e: any) => !e.covered && e.requirement.critical && e.requirement.id !== target.requirementId);

    const response = await app.inject({
      method: 'PUT',
      url: `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}/requirements/${second.requirement.id}`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { state: 'needs_check', comment: 'Спросить на техническом интервью' },
    });
    const body = json(response);
    const evaluation = body.score.evaluations.find((e: any) => e.requirement.id === second.requirement.id);

    assert.equal(response.statusCode, 200);
    assert.equal(evaluation.covered, false);
    assert.equal(evaluation.source, 'hr');
    assert.match(String(evaluation.comment), /требует проверки/i);
  });

  test('снятие решения возвращает автоматическую оценку', async () => {
    const target = await weakCandidate();
    await app.inject({
      method: 'PUT',
      url: `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}/requirements/${target.requirementId}`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { state: 'confirmed' },
    });

    const removed = json(
      await app.inject({
        method: 'PUT',
        url: `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}/requirements/${target.requirementId}`,
        headers: { cookie, 'content-type': 'application/json' },
        payload: { state: null },
      }),
    );

    assert.equal(removed.reviews.length, 0, 'решение должно быть удалено');
    const evaluation = removed.score.evaluations.find((e: any) => e.requirement.id === target.requirementId);
    assert.equal(evaluation.source, 'system');
  });

  test('правки требований попадают в журнал аудита с автором', async () => {
    const target = await weakCandidate();
    await app.inject({
      method: 'PUT',
      url: `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}/requirements/${target.requirementId}`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { state: 'mismatch', comment: 'Не подтверждено документами' },
    });

    const log = json(await app.inject({ method: 'GET', url: '/api/audit-log?entity=requirement_review&limit=20', headers: { cookie } }));
    const entries = log.items.filter((item: any) => item.entityId.startsWith(target.candidateId));
    assert.ok(entries.length >= 1, 'должна быть запись об изменении решения');
    const entry = entries[0];
    assert.ok(['created', 'updated'].includes(entry.action));
    assert.equal(entry.payload.state, 'mismatch');
    assert.match(String(entry.payload.by), /Администратор/);
  });

  test('фиксация решения включает ручные правки в протокол', async () => {
    const target = await weakCandidate();
    await app.inject({
      method: 'PUT',
      url: `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}/requirements/${target.requirementId}`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { state: 'confirmed', comment: 'Документ проверен' },
    });

    const decision = json(
      await app.inject({
        method: 'POST',
        url: '/api/decisions',
        headers: { cookie, 'content-type': 'application/json' },
        payload: { candidateId: target.candidateId, vacancyId: target.vacancyId, hrScore: 70, hrWeight: 0.5 },
      }),
    );

    assert.equal(decision.decision.reasons.some((reason: string) => /решением HR/i.test(reason)), true);
    assert.ok(decision.decision.systemScore > 0);
  });

  test('несуществующее требование → 404, роль viewer не может подтверждать', async () => {
    const target = await weakCandidate();
    const notFound = await app.inject({
      method: 'PUT',
      url: `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}/requirements/${randomUUID()}`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { state: 'confirmed' },
    });
    assert.equal(notFound.statusCode, 404);

    const viewer = await new AuthService(db).createUser({
      email: 'viewer@reviews.test',
      password: 'Viewer!Reviews2026',
      role: 'viewer',
      fullName: 'Наблюдатель',
    });
    assert.ok(viewer);
    // Cookie администратора из предыдущих тестов мог бы «победить» новую сессию,
    // поэтому вход наблюдателя выполняем без него.
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { cookie: '', 'content-type': 'application/json' },
      payload: { email: 'viewer@reviews.test', password: 'Viewer!Reviews2026' },
    });
    assert.equal(login.statusCode, 200, `наблюдатель должен войти: ${login.body}`);
    const viewerCookie = sessionCookie(login);

    const forbidden = await app.inject({
      method: 'PUT',
      url: `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}/requirements/${target.requirementId}`,
      headers: { cookie: viewerCookie, 'content-type': 'application/json' },
      payload: { state: 'confirmed' },
    });
    assert.equal(forbidden.statusCode, 403, `тело=${forbidden.body}`);
  });
});

describe('ручные решения: целостность', () => {
  test('уникальность: повторное решение по тому же требованию обновляет запись, а не создаёт вторую', async () => {
    const target = await weakCandidate();
    const url = `/api/candidates/${target.candidateId}/vacancies/${target.vacancyId}/requirements/${target.requirementId}`;

    await app.inject({ method: 'PUT', url, headers: { cookie, 'content-type': 'application/json' }, payload: { state: 'confirmed' } });
    await app.inject({ method: 'PUT', url, headers: { cookie, 'content-type': 'application/json' }, payload: { state: 'mismatch', comment: 'Передумал' } });

    const rows = await db
      .selectFrom('requirement_reviews')
      .selectAll()
      .where('candidate_id', '=', target.candidateId)
      .where('requirement_id', '=', target.requirementId)
      .execute();
    assert.equal(rows.length, 1, 'вторая правка должна обновить существующее решение');
    assert.equal(rows[0].state, 'mismatch');
    assert.equal(rows[0].comment, 'Передумал');

    await resetReviews(target.candidateId, target.vacancyId);
    void SEED_CANDIDATES;
  });
});
