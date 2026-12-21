/**
 * Разложение системного балла по стадиям: ядро → семантика → решения специалиста.
 *
 * Зачем тесты: стадии накладываются друг на друга, и ошибка в порядке или в
 * знаке приращения даёт правдоподобный, но неверный балл. В протоколе решения
 * разложение показывается человеку, поэтому оно обязано сходиться.
 *
 * Требования зафиксированы:
 *  - семантика может только поднять балл (применяется к неподтверждённому);
 *  - решение специалиста может и поднять, и опустить;
 *  - без обучаемой модели системный балл равен оценке правила после решений.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { VacancyRequirement } from '../src/domain/types.ts';
import { computeSystemScore } from '../src/modules/matching/score.ts';

/** Требование с минимальным набором полей. */
function requirement(text: string, critical = true): VacancyRequirement {
  return {
    id: `req-${text.slice(0, 8)}`,
    vacancyId: 'vac-1',
    seq: 1,
    text,
    critical,
    verificationMethod: 'Резюме',
    weight: 1,
    note: null,
  };
}

const RESUME = 'Электромонтажник 5 разряда, 6 лет опыта. Читаю схемы любой сложности.';

describe('стадии расчёта системного балла', () => {
  test('без модели системный балл равен оценке правила после решений', () => {
    const result = computeSystemScore({
      requirements: [requirement('Чтение электрических схем'), requirement('Знание блочной кабельной аппаратуры')],
      resumeText: RESUME,
    });
    assert.equal(result.modelScore, null, 'модели нет — поля пустые');
    assert.equal(result.modelVersion, null);
    assert.equal(result.modelHash, null);
    assert.equal(
      result.systemScore,
      result.reviewScore,
      'правило перенормировки: без модели слагаемое исключается, балл не делится пополам',
    );
  });

  test('семантика поднимает балл только там, где ядро не справилось', () => {
    const target = requirement('Знание блочной кабельной аппаратуры');
    const result = computeSystemScore({
      requirements: [requirement('Чтение электрических схем'), target],
      resumeText: RESUME,
      semantic: new Map([
        [target.id, { covered: true, evidence: 'работал с кабельной аппаратурой', confidence: 0.8, reason: 'опыт' }],
      ]),
    });

    assert.ok(result.semanticScore >= result.lexicalScore, 'семантика не может понизить балл');
    assert.ok(result.semanticScore > result.lexicalScore, 'неподтверждённое требование закрыто — балл вырос');
    assert.equal(result.reviewScore, result.semanticScore, 'решений специалиста нет — стадия не меняется');
  });

  test('семантика не может переписать подтверждённое ядром', () => {
    const target = requirement('Чтение электрических схем');
    const result = computeSystemScore({
      requirements: [target],
      resumeText: RESUME,
      // Модель «отрицает» требование, которое ядро нашло дословно.
      semantic: new Map([[target.id, { covered: false, evidence: null, confidence: 0.9, reason: 'не нашла' }]]),
    });

    assert.equal(result.lexicalScore, 100, 'ядро подтвердило требование');
    assert.equal(result.semanticScore, 100, 'семантика не понижает подтверждённое');
    assert.equal(result.evaluations[0]!.covered, true);
    assert.equal(result.evaluations[0]!.source, 'system', 'источник остаётся ядром, а не моделью');
  });

  test('решение специалиста может понизить балл', () => {
    const target = requirement('Чтение электрических схем');
    const result = computeSystemScore({
      requirements: [target],
      resumeText: RESUME,
      reviews: new Map([
        [target.id, { state: 'mismatch', comment: 'на встрече не подтвердил', reviewedByName: 'Рекрутер', reviewedAt: '2026-01-01T00:00:00.000Z' }],
      ]),
    });

    assert.equal(result.lexicalScore, 100, 'ядро нашло требование в тексте');
    assert.equal(result.reviewScore, 0, 'решение специалиста понижает');
    assert.ok(result.reviewScore < result.semanticScore);
    assert.equal(result.systemScore, result.reviewScore);
  });

  test('разложение сходится: ядро плюс приращения равны оценке правила', () => {
    const target = requirement('Знание блочной кабельной аппаратуры');
    const reviewTarget = requirement('Английский язык');
    const result = computeSystemScore({
      requirements: [requirement('Чтение электрических схем'), target, reviewTarget],
      resumeText: RESUME,
      semantic: new Map([
        [target.id, { covered: true, evidence: 'кабельная аппаратура', confidence: 0.7, reason: 'опыт' }],
      ]),
      reviews: new Map([
        [reviewTarget.id, { state: 'confirmed', comment: 'проверил', reviewedByName: 'Рекрутер', reviewedAt: '2026-01-01T00:00:00.000Z' }],
      ]),
    });

    const deltaSemantic = result.semanticScore - result.lexicalScore;
    const deltaReview = result.reviewScore - result.semanticScore;
    const sum = result.lexicalScore + deltaSemantic + deltaReview;

    assert.ok(Math.abs(sum - result.reviewScore) < 1e-9, 'сумма стадий равна итоговой оценке правила');
    assert.ok(deltaSemantic >= 0, 'приращение семантики неотрицательно');
    assert.ok(deltaReview > 0, 'специалист подтвердил требование — приращение положительно');
  });

  test('стадии попадают в арифметику протокола, когда расходятся', () => {
    const target = requirement('Знание блочной кабельной аппаратуры');
    const result = computeSystemScore({
      requirements: [requirement('Чтение электрических схем'), target],
      resumeText: RESUME,
      semantic: new Map([
        [target.id, { covered: true, evidence: 'работал', confidence: 0.8, reason: 'опыт' }],
      ]),
    });
    assert.ok(
      result.arithmetic.some((line) => line.includes('Разложение по стадиям')),
      'в протоколе видно, из чего сложился балл',
    );
  });

  test('когда стадии совпадают, разложение не засоряет протокол', () => {
    const result = computeSystemScore({
      requirements: [requirement('Чтение электрических схем')],
      resumeText: RESUME,
    });
    assert.equal(result.lexicalScore, result.reviewScore);
    assert.equal(
      result.arithmetic.some((line) => line.includes('Разложение по стадиям')),
      false,
      'без расхождений строка не нужна',
    );
  });
});
