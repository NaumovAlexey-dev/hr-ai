/**
 * Артефакт обучаемой модели и его смешение с правилом.
 *
 * Проверяем три свойства, без которых интеграция модели опасна:
 *  - артефакт разбирается строго: битый файл не должен молча давать «модель есть»;
 *  - недостающий признак подставляется нулём и виден оператору;
 *  - без модели системный балл равен оценке правила, а с моделью — смешивается
 *    по весу λ, и оба вклада видны в протоколе.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  ModelArtifactError,
  buildModel,
  hashArtifact,
  parseModelArtifact,
  type ModelArtifact,
} from '../src/modules/matching/rankingModel.ts';
import { extractRankingFeatures, knownFeatureNames } from '../src/modules/matching/features.ts';
import { computeSystemScore } from '../src/modules/matching/score.ts';
import type { Candidate, Vacancy, VacancyRequirement } from '../src/domain/types.ts';

function artifact(overrides: Partial<ModelArtifact> = {}): ModelArtifact {
  return {
    version: 'test-1',
    algorithm: 'logistic_regression',
    intercept: 0,
    features: ['a', 'b'],
    coefficients: [1, -1],
    ...overrides,
  };
}

describe('артефакт модели', () => {
  test('разбирается корректный артефакт', () => {
    const parsed = parseModelArtifact({ version: 'v1', algorithm: 'logistic_regression', intercept: -1, features: ['x'], coefficients: [2] });
    assert.equal(parsed.version, 'v1');
    assert.deepEqual(parsed.features, ['x']);
  });

  test('битый артефакт отклоняется с понятной причиной', () => {
    assert.throws(() => parseModelArtifact(null), ModelArtifactError);
    assert.throws(() => parseModelArtifact({}), /логистическая регрессия/);
    assert.throws(() => parseModelArtifact({ algorithm: 'neural_net' }), /логистическая регрессия/);
    assert.throws(
      () => parseModelArtifact({ algorithm: 'logistic_regression', intercept: 0, features: ['a'], coefficients: [1] }),
      /версия/,
    );
    assert.throws(
      () => parseModelArtifact({ algorithm: 'logistic_regression', version: 'v', intercept: 0, features: ['a', 'b'], coefficients: [1] }),
      /коэффициентов/,
    );
  });

  test('хэш зависит от содержимого файла', () => {
    assert.notEqual(hashArtifact('{"a":1}'), hashArtifact('{"a":2}'));
    assert.equal(hashArtifact('{"a":1}'), hashArtifact('{"a":1}'));
  });

  test('модель считает вероятность по линейной комбинации', () => {
    const model = buildModel(artifact(), 'hash', ['a', 'b']);
    // z = 0 + 1*10 - 1*10 = 0 → 0.5
    assert.ok(Math.abs(model.predict({ a: 10, b: 10 }) - 0.5) < 1e-9);
    // z = 10 → сигмоида близка к 1
    assert.ok(model.predict({ a: 10, b: 0 }) > 0.99);
    // z = -10 → близка к нулю
    assert.ok(model.predict({ a: 0, b: 10 }) < 0.01);
  });

  test('отсутствующий признак подставляется нулём', () => {
    const model = buildModel(artifact(), 'hash', ['a', 'b']);
    // Модель не падает и не выдумывает значение.
    assert.ok(Math.abs(model.predict({}) - 0.5) < 1e-9);
    assert.ok(Math.abs(model.predict({ a: 0, b: 0 }) - 0.5) < 1e-9);
  });

  test('признаки, которых система не считает, названы явно', () => {
    const model = buildModel(artifact({ features: ['a', 'region'], coefficients: [1, 1] }), 'hash', ['a']);
    assert.deepEqual(model.unavailableFeatures, ['region']);
  });

  test('сигмоида не переполняется на крайних значениях', () => {
    const model = buildModel(artifact({ intercept: 0, features: ['a'], coefficients: [1000] }), 'hash', ['a']);
    assert.equal(model.predict({ a: 1 }), 1);
    assert.equal(model.predict({ a: -1 }), 0);
    assert.ok(Number.isFinite(model.predict({ a: 0 })));
  });
});

describe('признаки ранжирования', () => {
  const candidate = {
    id: 'c1',
    fullName: 'Иванов Иван',
    nameVerified: true,
    age: 30,
    sourceChannel: 'hh',
    experienceText: 'Инженер-технолог, 6 лет, проектирование оснастки',
    experienceYears: 6,
    education: 'МГТУ, технология машиностроения',
    educationLevel: 'высшее',
    resumeId: null,
    recruiterNote: null,
    contacts: { emails: [], phones: [] },
    createdAt: '',
    updatedAt: '',
    skills: [{ id: 's1', candidateId: 'c1', name: 'SolidWorks', kind: 'hard', source: 'resume', confidence: 1, years: null }],
  } as unknown as Candidate;

  const vacancy = {
    id: 'v1',
    code: null,
    title: 'Инженер-технолог',
    department: null,
    description: null,
    company: 'Компания',
    scoring: { criticalWeight: 0.7, hrWeightDefault: 0.5, approveThreshold: 70, rejectThreshold: 40, rankingModelWeight: 0.5 },
    isArchived: false,
    createdAt: '',
  } as unknown as Vacancy;

  test('все объявленные признаки вычисляются', () => {
    const features = extractRankingFeatures({ candidate, vacancy, reviewScore: 80, requirementsCount: 6 });
    for (const name of knownFeatureNames()) {
      assert.ok(name in features, `признак ${name} должен присутствовать`);
      assert.ok(Number.isFinite(features[name]), `признак ${name} должен быть числом`);
    }
  });

  test('покрытие приводится к 0..1 и ограничивается', () => {
    const normal = extractRankingFeatures({ candidate, vacancy, reviewScore: 50, requirementsCount: 3 });
    assert.equal(normal.requirement_coverage, 0.5);

    const over = extractRankingFeatures({ candidate, vacancy, reviewScore: 500, requirementsCount: 3 });
    assert.equal(over.requirement_coverage, 1, 'значение не выходит за границы');
  });

  test('возраст и контакты не попадают в признаки', () => {
    const features = extractRankingFeatures({ candidate, vacancy, reviewScore: 50, requirementsCount: 3 });
    const names = Object.keys(features);
    for (const forbidden of ['age', 'emails', 'phones', 'full_name', 'city', 'gender']) {
      assert.equal(names.includes(forbidden), false, `признак ${forbidden} не должен использоваться`);
    }
  });
});

describe('смешение модели с правилом', () => {
  const requirement = (text: string): VacancyRequirement => ({
    id: text,
    vacancyId: 'v',
    seq: 1,
    text,
    critical: true,
    verificationMethod: 'Резюме',
    weight: 1,
    note: null,
  });

  test('без модели системный балл равен оценке правила', () => {
    const result = computeSystemScore({ requirements: [requirement('Чтение схем')], resumeText: 'читаю схемы' });
    assert.equal(result.modelScore, null);
    assert.equal(result.systemScore, result.reviewScore);
  });

  test('модель отдаёт null — расчёт не меняется', () => {
    const result = computeSystemScore({
      requirements: [requirement('Чтение схем')],
      resumeText: 'читаю схемы',
      modelScorer: () => null,
    });
    assert.equal(result.modelScore, null);
    assert.equal(result.systemScore, result.reviewScore, 'выключенная модель не должна делить балл');
  });

  test('с моделью балл смешивается по весу и оба вклада видны', () => {
    const result = computeSystemScore({
      requirements: [requirement('Чтение схем')],
      resumeText: 'читаю схемы',
      config: { rankingModelWeight: 0.5 },
      modelScorer: () => ({ probability: 0.2, version: 'v-test', hash: 'abc' }),
    });

    assert.equal(result.reviewScore, 100, 'правило подтвердило требование');
    assert.equal(result.modelScore, 20, 'вероятность модели в процентах');
    assert.equal(result.systemScore, 60, '0,5 · 100 + 0,5 · 20');
    assert.equal(result.modelVersion, 'v-test');
    assert.equal(result.modelHash, 'abc');
    assert.ok(
      result.arithmetic.some((line) => line.includes('Модель ранжирования')),
      'вклад модели отражён в протоколе',
    );
  });

  test('вес модели берётся из конфигурации вакансии', () => {
    const result = computeSystemScore({
      requirements: [requirement('Чтение схем')],
      resumeText: 'читаю схемы',
      config: { rankingModelWeight: 1 },
      modelScorer: () => ({ probability: 0, version: 'v', hash: 'h' }),
    });
    assert.equal(result.systemScore, 100, 'при λ = 1 модель не влияет');
  });
});

describe('источник балла в ответе ранжирования', () => {
  test('без модели источник — правило', async () => {
    // Проверяем через сервис: важно, что клиент не вычисляет источник сам.
    const { MatchingService } = await import('../src/services/matchingService.ts');
    const { createDb } = await import('../src/db/connection.ts');
    const { migrateToLatest } = await import('../src/db/migrator.ts');
    const { seedDatabase } = await import('../src/db/seed.ts');
    const { VacancyRepository } = await import('../src/db/repositories.ts');

    process.env.LOG_LEVEL = 'silent';
    process.env.AUTH_ENABLED = 'false';
    process.env.MODEL_RANKING_ENABLED = 'false';
    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
    resetConfigCache();
    loadConfig();

    const db = createDb('sqlite::memory:');
    const outcome = await migrateToLatest(db);
    if (outcome.error) throw outcome.error;
    await seedDatabase(db, { force: true });

    try {
      const matching = new MatchingService(db);
      const vacancyId = (await new VacancyRepository(db).listWithRequirements())[0]!.id;
      const rows = await matching.ranking(vacancyId);
      assert.ok(rows.length > 0, 'рейтинг не пуст');
      for (const row of rows) {
        assert.equal(row.modelScore, null);
        assert.equal(row.scoreSource, 'rule', 'модели нет — источник «правило»');
        assert.equal(row.score, row.reviewScore, 'балл равен оценке правила');
      }
    } finally {
      await db.destroy();
    }
  });
});
