/**
 * Снимок решения: версия модели и разложение балла по стадиям.
 *
 * Зачем тесты. Решение — неизменяемый снимок того, как считался балл. Если
 * версия модели или разложение не сохранятся, то после переобучения нельзя будет
 * ответить «чем считали это решение» — а это прямое требование воспроизводимости.
 *
 * Проверяем два поведения:
 *  - решение, принятое до включения модели, хранит NULL в версии и не выдумывает
 *    стадии;
 *  - после решения специалиста разложение отражает изменение и сходится:
 *    оценка правила равна сумме стадий.
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Kysely } from 'kysely';
import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import { seedDatabase } from '../src/db/seed.ts';
import type { Database } from '../src/db/schema.ts';
import { MatchingService } from '../src/services/matchingService.ts';
import { CandidateRepository, VacancyRepository } from '../src/db/repositories.ts';

let db: Kysely<Database>;
let matching: MatchingService;
let vacancyId: string;

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.AUTH_ENABLED = 'false';
  const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
  resetConfigCache();
  loadConfig();

  db = createDb('sqlite::memory:');
  const outcome = await migrateToLatest(db);
  if (outcome.error) throw outcome.error;
  await seedDatabase(db, { force: true });
  matching = new MatchingService(db);
  vacancyId = (await new VacancyRepository(db).listWithRequirements())[0]!.id;
});

after(async () => {
  await db.destroy();
});

async function candidateAt(index: number): Promise<string> {
  const candidates = new CandidateRepository(db);
  return (await candidates.search({ limit: 200 })).items[index]!.id;
}

describe('снимок решения', () => {
  test('без модели версия пустая, а стадии посчитаны и сходятся', async () => {
    const candidateId = await candidateAt(0);
    const result = await matching.decide({
      candidateId,
      vacancyId,
      hrScore: 70,
      hrWeight: 0.5,
      hrVerdict: 'approved',
      stage: 'screening',
      decidedBy: 'Тест',
    });

    const saved = result.decision;
    assert.equal(saved.modelVersion, null, 'модель выключена — версии нет');
    assert.equal(saved.modelHash, null);

    const { lexical, semantic, review, model } = saved.stageScores;
    assert.ok(typeof lexical === 'number', 'ядро посчитано');
    assert.ok(typeof semantic === 'number');
    assert.ok(typeof review === 'number');
    assert.equal(model, null, 'модели нет — поле пустое');

    // Без модели и без решений все стадии совпадают: накладывать нечего.
    assert.equal(lexical, semantic);
    assert.equal(semantic, review);
    assert.equal(saved.systemScore, review, 'правило перенормировки');
  });

  test('решение специалиста меняет разложение и оно сходится', async () => {
    const candidateId = await candidateAt(1);
    const view = await matching.view(candidateId, vacancyId);
    const uncovered = view.score.evaluations.find((e) => !e.covered);
    assert.ok(uncovered, 'нужно неподтверждённое требование, чтобы решение что-то изменило');

    await matching.reviewRequirement({
      candidateId,
      vacancyId,
      requirementId: uncovered.requirement.id,
      state: 'confirmed',
      comment: 'проверено вручную',
      actor: { id: 'actor-1', name: 'Рекрутер' },
    });

    const result = await matching.decide({
      candidateId,
      vacancyId,
      hrScore: 70,
      hrWeight: 0.5,
      hrVerdict: 'approved',
      stage: 'screening',
      decidedBy: 'Тест',
    });

    const { lexical, semantic, review } = result.decision.stageScores;
    assert.ok(review! > lexical!, 'подтверждение требований поднимает оценку правила');
    assert.equal(semantic, lexical, 'семантики не было — стадия не изменилась');
    assert.equal(result.decision.systemScore, review);
  });

  test('снимок сохраняется в базе, а не только возвращается из расчёта', async () => {
    const candidateId = await candidateAt(2);
    await matching.decide({
      candidateId,
      vacancyId,
      hrScore: 60,
      hrWeight: 0.5,
      hrVerdict: 'hold',
      stage: 'screening',
      decidedBy: 'Тест',
    });

    const rows = await matching.decisionHistory(candidateId);
    const saved = rows.find((item) => item.vacancyId === vacancyId);
    assert.ok(saved, 'решение сохранено');
    // История читает из базы, то есть проверяет именно запись снимка.
    assert.equal(saved.modelVersion, null);
  });
});
