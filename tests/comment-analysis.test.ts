/**
 * Разбор комментария рекрутера и два этапа процесса подбора.
 *
 * Проверяем главное требование заказчика: комментарий специалиста по итогам
 * собеседования используется для итоговой рекомендации, но **не меняет балл**
 * автоматически. Разбор даёт картину, решение принимает человек.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import type { Kysely } from 'kysely';
import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import { seedDatabase } from '../src/db/seed.ts';
import type { Database } from '../src/db/schema.ts';
import { CommentAnalysisService } from '../src/services/commentAnalysisService.ts';
import { MatchingService } from '../src/services/matchingService.ts';
import { LlmClient } from '../src/modules/llm/index.ts';
import { CandidateRepository, VacancyRepository } from '../src/db/repositories.ts';

let db: Kysely<Database>;
let candidateId: string;
let vacancyId: string;

/** Комментарий с явными подтверждением, отказом и риском. */
const COMMENT =
  'Чтение схем подтвердил уверенно, разбирается в обозначениях. Блочную кабельную аппаратуру не знает, с такой не работал. Мотивация слабая, нужно уточнить допуск.';

before(async () => {
  // Своя база в памяти: тесты не должны зависеть от файла и от порядка запуска.
  db = createDb('sqlite::memory:');
  const outcome = await migrateToLatest(db);
  if (outcome.error) throw outcome.error;
  await seedDatabase(db, { force: true });
  const candidates = new CandidateRepository(db);
  const vacancies = new VacancyRepository(db);
  candidateId = (await candidates.search({ limit: 200 })).items.find((item) => item.fullName.includes('Волков'))!.id;
  vacancyId = (await vacancies.listWithRequirements())[0]!.id;
});

after(async () => {
  await db.destroy();
});

function service(): CommentAnalysisService {
  return new CommentAnalysisService(db, new LlmClient({ provider: 'mock', db, maxRetries: 0 }));
}

describe('разбор комментария рекрутера', () => {
  test('выделяет подтверждённое, опровергнутое и риски', async () => {
    const result = await service().analyze({ candidateId, vacancyId, comment: COMMENT });
    assert.equal(result.error, null, `ошибка разбора: ${result.error}`);
    const analysis = result.analysis;
    assert.ok(analysis, 'разбор должен быть получен');

    assert.ok(analysis.confirmed.length > 0, 'комментарий подтверждает требование');
    assert.ok(analysis.refuted.length > 0, 'комментарий опровергает требование');
    assert.ok(analysis.risks.length > 0, 'в комментарии есть тревожный сигнал');
    assert.ok(analysis.summary, 'должно быть краткое резюме');
  });

  test('находит расхождение комментария с данными резюме', async () => {
    const result = await service().analyze({ candidateId, vacancyId, comment: COMMENT });
    const analysis = result.analysis!;
    // «Кабельную аппаратуру не знает» против подтверждённого в резюме — именно
    // это расхождение и есть главная ценность разбора.
    assert.ok(
      analysis.contradictions.length > 0,
      'ожидается расхождение: в резюме требование выглядело подтверждённым',
    );
    assert.match(analysis.contradictions.join(' '), /резюме/i);
  });

  test('пустой комментарий не вызывает модель и говорит об этом прямо', async () => {
    const result = await service().analyze({ candidateId, vacancyId, comment: 'ок' });
    assert.equal(result.error, null);
    assert.equal(result.analysis?.confirmed.length, 0);
    assert.match(result.analysis?.summary ?? '', /пуст|коротк/i);
  });

  test('разбор не влияет на балл решения', async () => {
    const matching = new MatchingService(db);
    const before = await matching.view(candidateId, vacancyId);
    const baseline = before.score.systemScore;

    await service().analyze({ candidateId, vacancyId, comment: COMMENT });

    const afterAnalysis = await matching.view(candidateId, vacancyId);
    assert.equal(afterAnalysis.score.systemScore, baseline, 'разбор комментария не меняет системный балл');
  });

  test('несуществующий кандидат — понятная ошибка', async () => {
    await assert.rejects(
      () => service().analyze({ candidateId: randomUUID(), vacancyId, comment: COMMENT }),
      /не найден|not_found/i,
    );
  });
});

describe('два этапа процесса подбора', () => {
  test('без комментария решение относится к первичному отбору', async () => {
    const matching = new MatchingService(db);
    const candidates = new CandidateRepository(db);
    const other = (await candidates.search({ limit: 200 })).items[1]!;

    const result = await matching.decide({
      candidateId: other.id,
      vacancyId,
      hrScore: 0,
      hrWeight: 0,
      hrVerdict: 'hold',
      decidedBy: 'Тест',
    });
    assert.equal(result.decision.stage, 'screening');
    assert.equal(result.decision.recruiterComment, null);
    assert.equal(result.decision.previousDecisionId, null, 'первое решение не ссылается на предыдущее');
  });

  test('итоговое решение связывается с отбором и получает разбор комментария', async () => {
    const matching = new MatchingService(db);
    const candidates = new CandidateRepository(db);
    // Отдельный кандидат: тест не должен зависеть от данных других тестов.
    const person = (await candidates.search({ limit: 200 })).items[3]!;

    // Сначала первичный отбор по резюме — именно он предшествует встрече.
    const screening = await matching.decide({
      candidateId: person.id,
      vacancyId,
      hrScore: 0,
      hrWeight: 0,
      hrVerdict: 'hold',
      decidedBy: 'Тест',
    });
    assert.equal(screening.decision.stage, 'screening');

    const analysis = (await service().analyze({ candidateId: person.id, vacancyId, comment: COMMENT })).analysis!;

    // Разбор подготовлен до решения: он должен попасть в само решение.
    await matching.attachCommentAnalysis({
      candidateId: person.id,
      vacancyId,
      comment: COMMENT,
      analysis,
      interviewedBy: 'Рекрутер Тестовый',
    });

    const result = await matching.decide({
      candidateId: person.id,
      vacancyId,
      hrScore: 75,
      hrWeight: 0.5,
      hrVerdict: 'approved',
      recruiterComment: COMMENT,
      decidedBy: 'Рекрутер Тестовый',
    });

    assert.equal(result.decision.stage, 'final');
    assert.ok(result.decision.commentAnalysis, 'разбор должен быть приложен к итоговому решению');
    assert.equal(result.decision.interviewedBy, 'Рекрутер Тестовый');
    assert.equal(
      result.decision.previousDecisionId,
      screening.decision.id,
      'итоговое решение ссылается на первичный отбор',
    );

    // Приложенный разбор — тот же, что подготовили.
    assert.deepEqual(result.decision.commentAnalysis?.refuted, analysis.refuted);
  });

  test('итоговое решение возможно без предварительного отбора', async () => {
    const matching = new MatchingService(db);
    const candidates = new CandidateRepository(db);
    // По требованию заказчика собеседование может быть первым шагом: тогда
    // первичного отбора нет, и решение не должно на него ссылаться.
    const person = (await candidates.search({ limit: 200 })).items[4]!;

    const result = await matching.decide({
      candidateId: person.id,
      vacancyId,
      hrScore: 80,
      hrWeight: 0.5,
      hrVerdict: 'approved',
      recruiterComment: COMMENT,
      decidedBy: 'Рекрутер Тестовый',
    });

    assert.equal(result.decision.stage, 'final');
    assert.equal(result.decision.previousDecisionId, null, 'ссылаться не на что — отбора не было');
  });

  test('разбор не прикладывается к первичному отбору', async () => {
    const matching = new MatchingService(db);
    const candidates = new CandidateRepository(db);
    const third = (await candidates.search({ limit: 200 })).items[2]!;

    // Отбор без комментария, затем попытка приложить разбор: он не должен
    // попасть в запись отбора — собеседования на этом этапе ещё не было.
    await matching.decide({
      candidateId: third.id,
      vacancyId,
      hrScore: 0,
      hrWeight: 0,
      hrVerdict: 'hold',
      decidedBy: 'Тест',
    });

    const analysis = (await service().analyze({ candidateId: third.id, vacancyId, comment: COMMENT })).analysis!;
    const attached = await matching.attachCommentAnalysis({
      candidateId: third.id,
      vacancyId,
      comment: COMMENT,
      analysis,
      interviewedBy: 'Рекрутер Тестовый',
    });

    // Итогового решения ещё нет, поэтому разбор сохранён как подготовленный.
    assert.equal(attached.updated, false);

    const history = await matching.decisionHistory(third.id);
    const screening = history.find((item) => item.stage === 'screening');
    assert.ok(screening, 'запись отбора должна остаться');
    assert.equal(screening.commentAnalysis, null, 'разбор не должен попадать в запись отбора');
    assert.equal(screening.interviewedBy, null);
  });
});
