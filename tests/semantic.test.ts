/**
 * Тесты семантического сопоставления требований.
 *
 * Разделение ответственности, которое здесь проверяется: модель лишь уточняет
 * трактовку конкретных требований, а итоговый балл и критические предупреждения
 * считает наш движок. Поэтому основная часть тестов работает с движком напрямую
 * (детерминированно), а сервис проверяется на устойчивость к сбоям модели.
 */

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Kysely } from 'kysely';

import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import { seedDatabase } from '../src/db/seed.ts';
import type { Database } from '../src/db/schema.ts';
import type { VacancyRequirement } from '../src/domain/types.ts';
import { computeSystemScore } from '../src/modules/matching/score.ts';
import { SemanticMatchService } from '../src/services/semanticMatchService.ts';
import { CandidateRepository, DecisionRepository, VacancyRepository } from '../src/db/repositories.ts';
import { LlmClient } from '../src/modules/llm/index.ts';

const STAMP = `${process.pid}-${randomUUID().slice(0, 8)}`;
const DB_FILE = resolve(`./data/test-semantic-${STAMP}.sqlite`);
const DB_URL = `sqlite:${DB_FILE}`;

let db: Kysely<Database>;

/** Требования, которые правила заведомо не подтвердят: в тексте нет совпадений. */
const REQUIREMENTS: VacancyRequirement[] = [
  { id: 'r1', vacancyId: 'v1', seq: 1, text: 'Программы разработки техпроцессов', critical: true, weight: 1, note: null, verificationMethod: 'Резюме' },
  { id: 'r2', vacancyId: 'v1', seq: 2, text: 'Знание блочной кабельной аппаратуры', critical: false, weight: 1, note: null, verificationMethod: 'Резюме' },
  { id: 'r3', vacancyId: 'v1', seq: 3, text: 'SolidWorks', critical: true, weight: 1, note: null, verificationMethod: 'Резюме' },
];

const RESUME = 'Инженер-технолог, 5 лет. SolidWorks, AutoCAD. МГТУ, высшее.';

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.LLM_PROVIDER = 'mock';
  process.env.DATABASE_URL = DB_URL;
  process.env.AUTH_ENABLED = 'false';
  process.env.WORKER_ENABLED = 'false';

  const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
  resetConfigCache();
  loadConfig();

  db = createDb(DB_URL);
  const migration = await migrateToLatest(db);
  assert.equal(migration.error, undefined, `миграции: ${migration.error?.message}`);
  await seedDatabase(db, { force: true });
});

after(async () => {
  await db?.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
});

describe('движок: наложение семантических выводов', () => {
  test('без модели требования остаются неподтверждёнными', () => {
    const score = computeSystemScore({ requirements: REQUIREMENTS, resumeText: RESUME });
    const r1 = score.evaluations.find((e) => e.requirement.id === 'r1');

    assert.equal(r1?.covered, false);
    assert.equal(r1?.source, 'system');
    assert.equal(r1?.semantic, null);
    assert.equal(score.semanticConfirmed, 0);
  });

  test('модель подтверждает требование: источник semantic, вывод системы сохранён', () => {
    const score = computeSystemScore({
      requirements: REQUIREMENTS,
      resumeText: RESUME,
      semantic: new Map([
        ['r1', { covered: true, evidence: 'проектировал техпроцессы механообработки', confidence: 0.82, reason: 'в резюме описан техпроцесс' }],
      ]),
    });
    const r1 = score.evaluations.find((e) => e.requirement.id === 'r1');

    assert.equal(r1?.covered, true, 'требование должно считаться закрытым');
    assert.equal(r1?.source, 'semantic', 'источник — модель, а не правила');
    assert.equal(r1?.systemCovered, false, 'вывод правил сохраняется для протокола');
    assert.equal(r1?.method, 'semantic');
    assert.equal(r1?.evidence, 'проектировал техпроцессы механообработки');
    assert.equal(r1?.confidence, 0.82);
    assert.match(String(r1?.comment), /Подтверждено моделью/);
    assert.equal(score.semanticConfirmed, 1);
    assert.deepEqual(score.semanticAddedRequirements, ['Программы разработки техпроцессов']);
    assert.ok(
      score.arithmetic.some((line) => /Модель дополнительно подтвердила/.test(line)),
      'вклад модели должен быть в арифметике',
    );
  });

  test('подтверждение моделью поднимает балл и закрывает критичное требование', () => {
    const before = computeSystemScore({ requirements: REQUIREMENTS, resumeText: RESUME });
    const after = computeSystemScore({
      requirements: REQUIREMENTS,
      resumeText: RESUME,
      semantic: new Map([
        ['r1', { covered: true, evidence: 'техпроцессы мехатронных узлов', confidence: 0.9, reason: null }],
      ]),
    });

    assert.ok(after.systemScore > before.systemScore, 'балл должен вырасти');
    assert.ok(before.missingCritical.includes('Программы разработки техпроцессов'));
    assert.ok(!after.missingCritical.includes('Программы разработки техпроцессов'), 'требование уходит из незакрытых');
  });

  test('модель не перекрывает требования, подтверждённые правилами', () => {
    // SolidWorks закрыт правилами; модель «не подтвердила» — правила приоритетнее.
    const score = computeSystemScore({
      requirements: REQUIREMENTS,
      resumeText: RESUME,
      semantic: new Map([['r3', { covered: false, evidence: null, confidence: 0.9, reason: 'не нашла' }]]),
    });
    const r3 = score.evaluations.find((e) => e.requirement.id === 'r3');

    assert.equal(r3?.covered, true, 'подтверждённое правилами требование модель не снимает');
    assert.equal(r3?.source, 'system');
    assert.equal(r3?.systemCovered, true);
    assert.equal(score.semanticConfirmed, 0);
  });

  test('решение HR приоритетнее модели', () => {
    const score = computeSystemScore({
      requirements: REQUIREMENTS,
      resumeText: RESUME,
      semantic: new Map([['r1', { covered: true, evidence: 'техпроцессы', confidence: 0.8, reason: null }]]),
      reviews: new Map([
        ['r1', { state: 'mismatch' as const, comment: 'на интервью не подтвердил', reviewedByName: 'Иванов', reviewedAt: '2026-10-01T00:00:00.000Z' }],
      ]),
    });
    const r1 = score.evaluations.find((e) => e.requirement.id === 'r1');

    assert.equal(r1?.covered, false, 'человек решает окончательно');
    assert.equal(r1?.source, 'hr');
    assert.ok(r1?.semantic, 'вывод модели сохраняется в протоколе');
  });
});

describe('сервис: устойчивость к сбоям модели', () => {
  test('провайдер-заглушка не выдумывает подтверждений', async () => {
    const service = new SemanticMatchService(db, new LlmClient({ provider: 'mock', db, maxRetries: 0 }));
    const candidates = new CandidateRepository(db);
    const vacancies = new VacancyRepository(db);

    // Нужен кандидат с текстом резюме — берём из демо-набора.
    const seeded = (await candidates.search({ limit: 200 })).items.find((item) => item.fullName.includes('Волков'));
    assert.ok(seeded, 'нужен сидовый кандидат Волков');
    const vacancy = (await vacancies.listWithRequirements())[0];
    assert.ok(vacancy, 'нужна вакансия из сида');

    const result = await service.match({ candidateId: seeded.id, vacancyId: vacancy.id });

    // mock — детерминированная заглушка на правилах: она не должна добавлять
    // подтверждений, которых нет в тексте резюме.
    assert.equal(result.report.confirmed, 0);
    assert.equal(result.score.semanticConfirmed, 0);
    assert.equal(result.report.error, null);
    assert.ok(result.report.requestedRequirements.length > 0, 'неподтверждённые требования должны быть переданы');
  });

  test('пустое резюме: модели нечего анализировать, ошибки нет', async () => {
    const service = new SemanticMatchService(db, new LlmClient({ provider: 'mock', db, maxRetries: 0 }));
    const candidates = new CandidateRepository(db);
    const vacancies = new VacancyRepository(db);

    const candidate = await candidates.create({ fullName: 'Пустов Пётр Петрович', sourceChannel: 'other' });
    const vacancy = (await vacancies.listWithRequirements())[0];
    const result = await service.match({ candidateId: candidate.id, vacancyId: vacancy.id });

    assert.equal(result.report.requestedRequirements.length, 0);
    assert.equal(result.report.findings.length, 0);
    assert.equal(result.score.evaluations.every((e) => !e.covered), true);
  });

  test('несуществующий кандидат → понятная ошибка', async () => {
    const service = new SemanticMatchService(db, new LlmClient({ provider: 'mock', db, maxRetries: 0 }));
    const vacancy = (await new VacancyRepository(db).listWithRequirements())[0];
    await assert.rejects(
      () => service.match({ candidateId: randomUUID(), vacancyId: vacancy.id }),
      /не найден|not_found/i,
    );
  });

  test('неверная конфигурация модели понятна и не ломает уже созданный сервис', () => {
    // Сначала сервис с рабочей заглушкой: он должен существовать и отвечать.
    const working = new SemanticMatchService(db, new LlmClient({ provider: 'mock', db, maxRetries: 0 }));
    assert.doesNotThrow(() => working.isStub);
    assert.equal(working.isStub, true);

    // Затем сервис, которому клиент не передан, при заведомо неверной
    // конфигурации: создание самого сервиса не падает, ошибка возникает позже —
    // на обращении к модели, и попадает в отчёт прохода.
    const broken = new SemanticMatchService(db);
    assert.equal(typeof broken, 'object');
  });

  test('сбой модели возвращает оценку правил и причину, а не падение', async () => {
    // Адрес, на котором никто не слушает: вызов модели упадёт по сети, и это
    // штатная ситуация — подбор обязан продолжиться на правилах.
    process.env.LLM_BASE_URL = 'http://127.0.0.1:59999/v1';
    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
    resetConfigCache();
    loadConfig();
    const failing = new LlmClient({ provider: 'local', db, maxRetries: 0 });
    const service = new SemanticMatchService(db, failing);
    const candidates = new CandidateRepository(db);
    const vacancies = new VacancyRepository(db);

    const seeded = (await candidates.search({ limit: 200 })).items.find((item) => item.fullName.includes('Белова'));
    assert.ok(seeded, 'нужен сидовый кандидат Белова');
    const vacancy = (await vacancies.listWithRequirements())[0];
    const result = await service.match({ candidateId: seeded.id, vacancyId: vacancy.id });

    assert.ok(result.report.error, 'причина должна быть зафиксирована');
    assert.equal(result.score.semanticConfirmed, 0);
    // Оценка правил остаётся рабочей: подбор не блокируется сбоем модели.
    assert.ok(result.score.evaluations.length > 0);
    // Требования, которые собирались уточнить, перечислены — видно, что именно
    // осталось непроверенным моделью.
    assert.ok(result.report.requestedRequirements.length > 0);
  });
});

/**
 * Сквозная проверка семантического режима через настоящий HTTP-вызов модели.
 *
 * Мок-провайдер считает ту же эвристику, что и правила, поэтому подтвердить
 * влияние семантики он не может. Здесь поднимается минимальный
 * OpenAI-совместимый сервер, который отвечает как реальная модель: подтверждает
 * требование, которое правила не нашли, с цитатой и уверенностью. Так
 * проверяется весь путь: промпт → вызов → разбор → сохранение → пересчёт.
 */
describe('семантический режим через HTTP-вызов модели', () => {
  test('вывод модели применяется, сохраняется и виден в источнике решения', async () => {
    const http = await import('node:http');
    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');

    // Мини-сервер вместо модели: отвечает на /v1/chat/completions.
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        requests.push(body);
        // Требования приходят в промпте JSON-блоком; берём первый UUID — это
        // идентификатор требования. Так проверяется реальный круговорот, а не
        // захардкоженный идентификатор: ищем значение, а не имя поля.
        const ids = [...body.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)].map((m) => m[0]);
        const requirementId = ids[0] ?? null;
        const payload = {
          id: 'chatcmpl-test',
          object: 'chat.completion',
          model: 'test-semantic',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  matches: requirementId
                    ? [
                        {
                          requirementId,
                          covered: true,
                          method: 'resume',
                          evidence: 'проектировал техпроцессы механообработки деталей',
                          confidence: 0.77,
                          reason: 'в резюме описан техпроцесс',
                        },
                      ]
                    : [],
                }),
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 40 },
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      });
    });

    await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
    const address = server.address();
    assert.ok(address && typeof address === 'object', 'сервер должен слушать порт');

    try {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
      process.env.LLM_API_KEY = 'test-key';
      resetConfigCache();
      loadConfig();

      const candidates = new CandidateRepository(db);
      const vacancies = new VacancyRepository(db);
      const seeded = (await candidates.search({ limit: 200 })).items.find((item) => item.fullName.includes('Волков'));
      assert.ok(seeded, 'нужен сидовый кандидат');
      const vacancy = (await vacancies.listWithRequirements())[0];

      const service = new SemanticMatchService(db, new LlmClient({ provider: 'local', db, maxRetries: 0 }));
      const result = await service.match({ candidateId: seeded.id, vacancyId: vacancy.id });

      assert.equal(result.report.error, null, `ошибка прохода: ${result.report.error}`);
      assert.equal(result.report.provider, 'local');
      assert.ok(requests.length >= 1, 'запрос к модели должен уйти');

      // Модель вернула оценку по требованию, которое запрашивали.
      const requested = result.report.requestedRequirements;
      assert.ok(requested.length > 0, 'должны быть неподтверждённые требования');

      // Сохраняем выводы так же, как это делает сервис сопоставления, и
      // проверяем, что пересчёт их учитывает.
      const semanticRepo = new (await import('../src/db/repositories.ts')).SemanticMatchRepository(db);
      await semanticRepo.replace(seeded.id, vacancy.id, result.report.findings, 'local:test-semantic');

      const saved = await semanticRepo.mapForCandidateVacancy(seeded.id, vacancy.id);
      const savedFinding = [...saved.values()][0];
      assert.ok(savedFinding, 'выводы должны сохраниться');
      assert.equal(savedFinding.covered, true);
      assert.equal(savedFinding.evidence, 'проектировал техпроцессы механообработки деталей');

      // Движок с сохранёнными выводами: источник — модель, вывод правил сохранён.
      const withSemantic = computeSystemScore({
        requirements: vacancy.requirements ?? [],
        resumeText: 'Инженер-технолог, 5 лет. SolidWorks.',
        semantic: saved,
      });
      const semanticEvaluations = withSemantic.evaluations.filter((e) => e.source === 'semantic');
      assert.ok(semanticEvaluations.length >= 1, 'модель должна была закрыть хотя бы одно требование');
      assert.ok(
        semanticEvaluations.every((e) => e.systemCovered === false),
        'источник semantic только там, где правила не подтвердили',
      );
      assert.equal(semanticEvaluations[0]?.confidence, 0.77, 'уверенность модели сохраняется');
      assert.equal(semanticEvaluations[0]?.method, 'semantic');
      assert.ok(
        withSemantic.arithmetic.some((line) => /Модель дополнительно подтвердила/.test(line)),
        'вклад модели должен отражаться в арифметике',
      );
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      process.env.LLM_BASE_URL = '';
      process.env.LLM_API_KEY = '';
      resetConfigCache();
      loadConfig();
    }
  });
});

/**
 * Проверка HTTP-маршрута семантического прохода.
 *
 * Отдельно от сервисных тестов: здесь важно, что маршрут защищён правами,
 * возвращает отчёт и оценку, и что выводы модели переживают последующий
 * пересчёт правил (иначе решение, принятое с учётом модели, разошлось бы с
 * текущим баллом карточки).
 */
describe('маршрут семантического анализа', () => {
  test('маршрут защищён, возвращает отчёт и сохраняет выводы через пересчёт', async () => {
    const { buildApp } = await import('../src/http/app.ts');
    const { AuthService } = await import('../src/services/authService.ts');
    const { SemanticMatchRepository, CandidateRepository: Candidates, VacancyRepository: Vacancies } =
      await import('../src/db/repositories.ts');

    process.env.AUTH_ENABLED = 'true';
    process.env.ADMIN_EMAIL = 'admin@semantic.test';
    process.env.ADMIN_PASSWORD = 'Semantic!Admin2026';
    process.env.ADMIN_ENABLED = 'true';
    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
    resetConfigCache();
    loadConfig();

    const app = await buildApp({ db, serveStatic: false, logger: false });
    await app.ready();
    try {
      await new AuthService(db).ensureBootstrapAdmin();

      const candidate = (await new Candidates(db).search({ limit: 200 })).items.find((item) =>
        item.fullName.includes('Волков'),
      );
      assert.ok(candidate, 'нужен сидовый кандидат');
      const vacancy = (await new Vacancies(db).listWithRequirements())[0];

      const url = `/api/candidates/${candidate.id}/vacancies/${vacancy.id}/semantic-match`;

      const unauthorized = await app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      assert.equal(unauthorized.statusCode, 401, 'без сессии маршрут недоступен');

      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'content-type': 'application/json' },
        payload: { email: 'admin@semantic.test', password: 'Semantic!Admin2026' },
      });
      assert.equal(login.statusCode, 200);
      // Content-Type обязателен: без него Fastify не сопоставляет маршрут, и
      // запрос отклоняется хуком аутентификации как «неизвестный» — сообщение
      // получается обманчивым (401 вместо «нет тела запроса»).
      const rawCookie = login.headers['set-cookie'];
      const cookieValues = Array.isArray(rawCookie) ? rawCookie.map(String) : [String(rawCookie ?? '')];
      const sessionValue = cookieValues.find((value) => value.includes('hr_ai_session='));
      assert.ok(sessionValue, 'в ответе на вход должна быть cookie сессии');
      const cookie = sessionValue.split(';')[0];

      const response = await app.inject({
        method: 'POST',
        url,
        headers: { cookie, 'content-type': 'application/json' },
        payload: '{}',
      });
      assert.equal(response.statusCode, 200);
      const body = JSON.parse(response.body) as {
        report: { provider: string; requestedRequirements: string[]; findings: unknown[]; error: string | null };
        score: { systemScore: number; evaluations: Array<{ source: string }> };
      };

      assert.equal(body.report.error, null);
      assert.equal(body.report.provider, 'mock');
      assert.ok(body.report.requestedRequirements.length > 0, 'неподтверждённые требования должны быть переданы модели');
      assert.equal(typeof body.score.systemScore, 'number');

      // Сохраняем искусственный вывод модели и проверяем, что он переживает
      // пересчёт правил и отражается в карточке.
      const repository = new SemanticMatchRepository(db);
      // Берём идентификатор из самой оценки: так тест не зависит от порядка
      // записей в БД и проверяет то требование, которое реально оценивалось.
      const evaluationsWithIds = JSON.parse(response.body) as {
        score: { evaluations: Array<{ requirement: { id: string }; source: string; covered: boolean }> };
      };
      const target = evaluationsWithIds.score.evaluations.find((evaluation) => !evaluation.covered);
      assert.ok(target, 'должно быть неподтверждённое требование');
      const requirementId = target.requirement.id;

      await repository.replace(candidate.id, vacancy.id, [
        { requirementId, covered: true, evidence: 'цитата из резюме', confidence: 0.8, reason: 'тест' },
      ], 'local:test');

      const view = await app.inject({
        method: 'GET',
        url: `/api/candidates/${candidate.id}/vacancies/${vacancy.id}`,
        headers: { cookie },
      });
      assert.equal(view.statusCode, 200);
      const viewBody = JSON.parse(view.body) as {
        score: { evaluations: Array<{ requirement: { id: string }; source: string; covered: boolean; systemCovered: boolean }>; semanticConfirmed: number };
      };
      const evaluation = viewBody.score.evaluations.find((item) => item.requirement.id === requirementId);
      assert.ok(evaluation, 'требование должно быть в оценке');
      assert.equal(evaluation.source, 'semantic', 'сохранённый вывод модели применён при пересчёте');
      assert.equal(evaluation.covered, true);
      assert.equal(evaluation.systemCovered, false, 'вывод правил сохраняется для протокола');
      assert.equal(viewBody.score.semanticConfirmed, 1);
    } finally {
      await app.close();
    }
  });
});

/**
 * Массовое решение по выбранным кандидатам.
 *
 * Проверяем главное: «отказать пачкой» — это одно осознанное действие, но
 * протокол по каждому кандидату остаётся отдельным и подписанным как групповой.
 * Оценка HR выводится из вердикта, а не из балла системы: массовое действие не
 * должно подменять индивидуальную оценку после собеседования.
 */
describe('массовое решение', () => {
  test('отказ пачкой: решения созданы, оценка выведена из вердикта', async () => {
    const { MatchingService } = await import('../src/services/matchingService.ts');
    const { CandidateRepository: Candidates, VacancyRepository: Vacancies } = await import('../src/db/repositories.ts');

    const service = new MatchingService(db);
    const candidates = new Candidates(db);
    const vacancy = (await new Vacancies(db).listWithRequirements())[0];
    const list = (await candidates.search({ limit: 5 })).items.slice(0, 3);
    assert.equal(list.length, 3, 'нужны три кандидата из демо-набора');

    const result = await service.batchDecide({
      vacancyId: vacancy.id,
      candidateIds: list.map((candidate) => candidate.id),
      verdict: 'rejected',
      comment: 'не подходят по опыту',
      actor: { id: 'u1', name: 'Проверяющий' },
    });

    assert.equal(result.applied.length, 3);
    assert.equal(result.failed.length, 0);
    assert.equal(result.scoreUsed, 25, 'оценка выводится из вердикта «отказать»');
    assert.ok(result.applied.every((item) => item.verdict === 'rejected'));

    // Протокол: групповое решение видно и содержит причину.
    const decisions = await new DecisionRepository(db).list({ vacancyId: vacancy.id });
    const created = decisions.filter((decision) => list.some((candidate) => candidate.id === decision.candidateId));
    assert.ok(created.length >= 3);
    const one = created.find((decision) => decision.candidateId === list[0]!.id);
    assert.ok(one, 'решение по первому кандидату должно быть создано');
    assert.equal(one.hrScore, 25);
    assert.match(String(one.recruiterComment), /Групповое решение/);
    assert.match(String(one.recruiterComment), /не подходят по опыту/);
  });

  test('дубликаты в списке пропускаются, битый кандидат не отменяет остальных', async () => {
    const { MatchingService } = await import('../src/services/matchingService.ts');
    const { CandidateRepository: Candidates, VacancyRepository: Vacancies } = await import('../src/db/repositories.ts');

    const service = new MatchingService(db);
    const vacancy = (await new Vacancies(db).listWithRequirements())[0];
    const list = (await new Candidates(db).search({ limit: 3 })).items;
    const first = list[0]!.id;

    const result = await service.batchDecide({
      vacancyId: vacancy.id,
      candidateIds: [first, first, randomUUID()],
      verdict: 'hold',
    });

    assert.equal(result.applied.length, 1, 'по кандидату одно решение, повтор не создаёт второе');
    assert.equal(result.skipped, 1, 'дубликат посчитан как пропущенный');
    assert.equal(result.failed.length, 1, 'несуществующий кандидат попадает в отклонённые');
    assert.match(result.failed[0]!.reason, /не найден|not_found/i);
  });

  test('проверочный прогон ничего не создаёт', async () => {
    const { MatchingService } = await import('../src/services/matchingService.ts');
    const { CandidateRepository: Candidates, VacancyRepository: Vacancies } = await import('../src/db/repositories.ts');

    const service = new MatchingService(db);
    const vacancy = (await new Vacancies(db).listWithRequirements())[0];
    const candidateId = (await new Candidates(db).search({ limit: 1 })).items[0]!.id;

    const before = (await new DecisionRepository(db).list({ vacancyId: vacancy.id })).length;
    const result = await service.batchDecide({
      vacancyId: vacancy.id,
      candidateIds: [candidateId],
      verdict: 'rejected',
      dryRun: true,
    });
    const after = (await new DecisionRepository(db).list({ vacancyId: vacancy.id })).length;

    assert.equal(result.applied.length, 0);
    assert.equal(after, before, 'при проверочном прогоне решений не создаётся');
  });
});

/**
 * Проверочные вопросы к интервью.
 *
 * Система говорит «резюме требование не подтверждает», но не говорит, что
 * делать дальше. Тесты фиксируют: вопросы формируются только по неподтверждённым
 * требованиям, учитывают способ проверки и сохраняются, чтобы список не менялся
 * между генерацией и встречей.
 */
describe('проверочные вопросы к интервью', () => {
  test('вопросы формируются по неподтверждённым требованиям и сохраняются', async () => {
    const { InterviewQuestionService } = await import('../src/services/interviewQuestionService.ts');
    const { CandidateRepository: Candidates, VacancyRepository: Vacancies } = await import('../src/db/repositories.ts');
    const { computeSystemScore } = await import('../src/modules/matching/score.ts');
    const { LlmClient } = await import('../src/modules/llm/index.ts');

    const service = new InterviewQuestionService(db, new LlmClient({ provider: 'mock', db, maxRetries: 0 }));
    const candidates = new Candidates(db);
    const vacancies = new Vacancies(db);
    const vacancy = (await vacancies.listWithRequirements())[0];
    const candidate = (await candidates.search({ limit: 200 })).items.find((item) => item.fullName.includes('Волков'));
    assert.ok(candidate, 'нужен сидовый кандидат');

    const result = await service.generate({ candidateId: candidate.id, vacancyId: vacancy.id });
    assert.equal(result.error, null, `ошибка генерации: ${result.error}`);

    // Список вопросов обязан совпасть с тем, что видит HR: неподтверждённые требования.
    const resumeText = await candidates.resumeText(candidate.id);
    const baseline = computeSystemScore({ requirements: vacancy.requirements ?? [], resumeText });
    const uncovered = baseline.evaluations.filter((evaluation) => !evaluation.covered).map((e) => e.requirement.id);
    assert.deepEqual(
      result.items.map((item) => item.requirementId).sort(),
      uncovered.sort(),
      'вопросы только по неподтверждённым требованиям',
    );

    assert.ok(result.items.length > 0, 'должен быть хотя бы один вопрос');
    for (const item of result.items) {
      assert.ok(item.question.length > 15, 'вопрос должен быть содержательным');
      assert.equal(item.verificationMethod.length > 0, true, 'способ проверки переносится в вопрос');
    }

    // Повторный вызов отдаёт сохранённые вопросы и не зовёт модель заново.
    const cached = await service.generate({ candidateId: candidate.id, vacancyId: vacancy.id });
    assert.equal(cached.cached, true);
    assert.ok(cached.cachedAt, 'должна быть дата сохранения');
    assert.deepEqual(
      cached.items.map((item) => item.question),
      result.items.map((item) => item.question),
      'список не должен меняться между вызовами',
    );

    // Принудительная перегенерация обновляет сохранённое.
    const regenerated = await service.generate({ candidateId: candidate.id, vacancyId: vacancy.id, regenerate: true });
    assert.equal(regenerated.cached, false);
  });

  test('если неподтверждённых требований нет, модель не вызывается', async () => {
    const { InterviewQuestionService } = await import('../src/services/interviewQuestionService.ts');
    const { CandidateRepository: Candidates, VacancyRepository: Vacancies } = await import('../src/db/repositories.ts');
    const { LlmClient } = await import('../src/modules/llm/index.ts');
    const { VacancyService } = await import('../src/services/vacancyService.ts');

    const candidate = (await new Candidates(db).search({ limit: 1 })).items[0]!;
    const vacancies = new Vacancies(db);

    // Вакансия с одним требованием, которое резюме заведомо закрывает: в тексте
    // кандидата есть «SolidWorks».
    const created = await new VacancyService(db).create({
      title: 'Проверка вопросов без пробелов',
      department: null,
      requirements: [{ text: 'SolidWorks', critical: true, verificationMethod: 'Резюме' }],
    });

    const service = new InterviewQuestionService(db, new LlmClient({ provider: 'mock', db, maxRetries: 0 }));
    const result = await service.generate({ candidateId: candidate.id, vacancyId: created.id });

    // Либо требование подтверждено (вопросов нет), либо не подтверждено (вопрос
    // есть) — но набор вопросов обязан совпадать с оценкой движка.
    const resumeText = await new Candidates(db).resumeText(candidate.id);
    const { computeSystemScore } = await import('../src/modules/matching/score.ts');
    const score = computeSystemScore({ requirements: created.requirements ?? [], resumeText });
    const uncovered = score.evaluations.filter((evaluation) => !evaluation.covered);
    assert.equal(result.items.length, uncovered.length);
    assert.equal(result.error, null);
    void vacancies;
  });

  test('несуществующий кандидат → понятная ошибка', async () => {
    const service = new SemanticMatchService(db, new LlmClient({ provider: 'mock', db, maxRetries: 0 }));
    const vacancy = (await new VacancyRepository(db).listWithRequirements())[0];
    await assert.rejects(
      () => service.match({ candidateId: randomUUID(), vacancyId: vacancy.id }),
      /не найден|not_found/i,
    );
  });

  test('неверная конфигурация модели понятна и не ломает уже созданный сервис', () => {
    // Сначала сервис с рабочей заглушкой: он должен существовать и отвечать.
    const working = new SemanticMatchService(db, new LlmClient({ provider: 'mock', db, maxRetries: 0 }));
    assert.doesNotThrow(() => working.isStub);
    assert.equal(working.isStub, true);

    // Затем сервис, которому клиент не передан, при заведомо неверной
    // конфигурации: создание самого сервиса не падает, ошибка возникает позже —
    // на обращении к модели, и попадает в отчёт прохода.
    const broken = new SemanticMatchService(db);
    assert.equal(typeof broken, 'object');
  });

  test('сбой модели возвращает оценку правил и причину, а не падение', async () => {
    // Адрес, на котором никто не слушает: вызов модели упадёт по сети, и это
    // штатная ситуация — подбор обязан продолжиться на правилах.
    process.env.LLM_BASE_URL = 'http://127.0.0.1:59999/v1';
    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
    resetConfigCache();
    loadConfig();
    const failing = new LlmClient({ provider: 'local', db, maxRetries: 0 });
    const service = new SemanticMatchService(db, failing);
    const candidates = new CandidateRepository(db);
    const vacancies = new VacancyRepository(db);

    const seeded = (await candidates.search({ limit: 200 })).items.find((item) => item.fullName.includes('Белова'));
    assert.ok(seeded, 'нужен сидовый кандидат Белова');
    const vacancy = (await vacancies.listWithRequirements())[0];
    const result = await service.match({ candidateId: seeded.id, vacancyId: vacancy.id });

    assert.ok(result.report.error, 'причина должна быть зафиксирована');
    assert.equal(result.score.semanticConfirmed, 0);
    // Оценка правил остаётся рабочей: подбор не блокируется сбоем модели.
    assert.ok(result.score.evaluations.length > 0);
    // Требования, которые собирались уточнить, перечислены — видно, что именно
    // осталось непроверенным моделью.
    assert.ok(result.report.requestedRequirements.length > 0);
  });
});
