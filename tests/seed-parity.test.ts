/**
 * Регрессионный тест демонстрационного набора (эталон прототипа).
 *
 * Смысл: SEED_CANDIDATES × SEED_VACANCIES прогоняются через ЧИСТЫЙ движок
 * (`computeSystemScore`) без БД, а результат сверяется с эталонными наборами
 * закрытых требований `legacyMatchIdx`. Тест ловит деградацию словарей,
 * стеммера, доменных групп и правил покрытия — то есть всего, что «двигает»
 * баллы, не меняя бизнес-смысл.
 *
 * Почему проверяются ОТНОШЕНИЯ, а не точные баллы: движок намеренно не
 * бинаризует покрытие (частичный зачёт) и периодически калибруется. Точный
 * балл — хрупкая величина; а вот «сильный кандидат заметно выше слабого» и
 * «все кандидаты хоть что-то подтверждают по своей вакансии» — устойчивые
 * свойства, которые обязаны сохраняться. Числа при провале печатаются в
 * сообщении, чтобы отчёт был воспроизводим.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { SEED_CANDIDATES, SEED_VACANCIES, type SeedCandidate, type SeedVacancy } from '../src/db/seedData.ts';
import { legacyMatchPercent } from '../src/db/seed.ts';
import { computeSystemScore } from '../src/modules/matching/score.ts';
import { extractExperienceYears } from '../src/modules/matching/text.ts';
import type { VacancyRequirement } from '../src/domain/types.ts';

/** Порог «сильного» и «слабого» соответствия по эталону прототипа. */
const LEGACY_STRONG = 80;
const LEGACY_WEAK = 35;
/** Границы, которые обязан выдержать движок на демо-наборе. */
const STRONG_SCORE_FLOOR = 55;
const WEAK_SCORE_CEILING = 55;

const VACANCIES_BY_CODE = new Map<string, SeedVacancy>(SEED_VACANCIES.map((vacancy) => [vacancy.code, vacancy]));

/** Требования сид-вакансии в доменном виде (без БД — id условные, но стабильные). */
function requirementsOf(code: string): VacancyRequirement[] {
  const vacancy = VACANCIES_BY_CODE.get(code);
  assert.ok(vacancy, `нет сид-вакансии ${code}`);
  return vacancy.requirements.map((requirement, index) => ({
    id: `${code}-${index}`,
    vacancyId: code,
    seq: index + 1,
    text: requirement.text,
    critical: requirement.critical,
    verificationMethod: requirement.verificationMethod,
    weight: 1,
    note: null,
  }));
}

/** Соответствие кандидата вакансии ровно так, как это делает сид. */
function scoreOf(candidate: SeedCandidate, vacancyCode: string): number {
  const experienceYears = extractExperienceYears(candidate.experienceText).years;
  return computeSystemScore({
    requirements: requirementsOf(vacancyCode),
    resumeText: candidate.resume,
    experienceYears,
  }).systemScore;
}

function candidateByKey(key: string): SeedCandidate {
  const candidate = SEED_CANDIDATES.find((item) => item.key === key);
  assert.ok(candidate, `нет сид-кандидата ${key}`);
  return candidate;
}

/** Все пары (кандидат × вакансия из его legacyMatchIdx) с эталоном и фактом. */
function legacyPairs(): Array<{ candidate: SeedCandidate; vacancyCode: string; expected: number; actual: number }> {
  const pairs: Array<{ candidate: SeedCandidate; vacancyCode: string; expected: number; actual: number }> = [];
  for (const candidate of SEED_CANDIDATES) {
    for (const [vacancyCode, coveredIndexes] of Object.entries(candidate.legacyMatchIdx)) {
      const requirements = requirementsOf(vacancyCode);
      pairs.push({
        candidate,
        vacancyCode,
        expected: legacyMatchPercent(coveredIndexes, requirements),
        actual: scoreOf(candidate, vacancyCode),
      });
    }
  }
  return pairs;
}

describe('seed-parity: эталон прототипа против движка', () => {
  test('набор данных не вырожден: 6 вакансий, 14 кандидатов, у каждого есть эталон', () => {
    assert.equal(SEED_VACANCIES.length, 6);
    assert.equal(SEED_CANDIDATES.length, 14);
    for (const candidate of SEED_CANDIDATES) {
      assert.ok(Object.keys(candidate.legacyMatchIdx).length > 0, `${candidate.key}: нет legacyMatchIdx`);
    }
  });

  test('legacyMatchPercent воспроизводит формулу прототипа (0.7/0.3 и крайние случаи)', () => {
    const requirements = requirementsOf('tech');
    const allIndexes = requirements.map((_, index) => index);

    assert.equal(legacyMatchPercent(allIndexes, requirements), 100);
    assert.equal(legacyMatchPercent([], requirements), 0);
    // Только критичные (индексы 0,1,2) при пустых желательных: 1×0.7 + 0×0.3 = 70.
    assert.equal(legacyMatchPercent([0, 1, 2], requirements), 70);
    // Только желательные (индексы 3,4,5): 0×0.7 + 1×0.3 = 30.
    assert.equal(legacyMatchPercent([3, 4, 5], requirements), 30);
  });

  test('(а) кандидат с эталоном ≥ 80% получает итог не ниже 55', () => {
    const strong = legacyPairs().filter((pair) => pair.expected >= LEGACY_STRONG);

    assert.ok(strong.length >= 6, `сильных пар слишком мало: ${strong.length}`);
    for (const pair of strong) {
      assert.ok(
        pair.actual >= STRONG_SCORE_FLOOR,
        `${pair.candidate.key}/${pair.vacancyCode}: эталон ${pair.expected}% → движок ${pair.actual}% (< ${STRONG_SCORE_FLOOR})`,
      );
    }
  });

  test('(б) кандидат с эталоном ≤ 35% не поднимается выше 55', () => {
    const weak = legacyPairs().filter((pair) => pair.expected <= LEGACY_WEAK);

    assert.ok(weak.length >= 4, `слабых пар слишком мало: ${weak.length}`);
    for (const pair of weak) {
      assert.ok(
        pair.actual <= WEAK_SCORE_CEILING,
        `${pair.candidate.key}/${pair.vacancyCode}: эталон ${pair.expected}% → движок ${pair.actual}% (> ${WEAK_SCORE_CEILING})`,
      );
    }
  });

  test('движок не смешивает сильных и слабых: минимум по сильным выше максимума по слабым', () => {
    const pairs = legacyPairs();
    const strong = pairs.filter((pair) => pair.expected >= LEGACY_STRONG);
    const weak = pairs.filter((pair) => pair.expected <= LEGACY_WEAK);
    const minStrong = Math.min(...strong.map((pair) => pair.actual));
    const maxWeak = Math.max(...weak.map((pair) => pair.actual));

    assert.ok(
      minStrong > maxWeak,
      `сильные и слабые пересеклись: min(сильные)=${minStrong}, max(слабые)=${maxWeak}; ` +
        `сильные=${strong.map((p) => `${p.candidate.key}/${p.vacancyCode}:${p.actual}`).join(', ')}; ` +
        `слабые=${weak.map((p) => `${p.candidate.key}/${p.vacancyCode}:${p.actual}`).join(', ')}`,
    );
  });

  test('(в) volkov (электромонтажник, требования закрыты) получает ≥ 65 по своей вакансии', () => {
    const volkov = candidateByKey('volkov');
    const score = scoreOf(volkov, 'electro');

    assert.ok(score >= 65, `volkov/electro=${score} (< 65)`);
  });

  test('(г) каждый кандидат подтверждает хотя бы одно требование по «своей» вакансии', () => {
    for (const candidate of SEED_CANDIDATES) {
      const ownVacancy = candidate.seedDecision?.vacancyCode;
      assert.ok(ownVacancy, `${candidate.key}: не задана «своя» вакансия`);
      const experienceYears = extractExperienceYears(candidate.experienceText).years;
      const result = computeSystemScore({
        requirements: requirementsOf(ownVacancy),
        resumeText: candidate.resume,
        experienceYears,
      });
      const covered = result.evaluations.filter((evaluation) => evaluation.covered);
      assert.ok(
        covered.length >= 1,
        `${candidate.key}/${ownVacancy}: ни одно требование не подтверждено (балл ${result.systemScore})`,
      );
    }
  });

  test('рейтинг различает кандидатов: по каждой вакансии лучший заметно выше худшего', () => {
    for (const vacancy of SEED_VACANCIES) {
      const scores = SEED_CANDIDATES.map((candidate) => ({ key: candidate.key, score: scoreOf(candidate, vacancy.code) })).sort(
        (a, b) => b.score - a.score,
      );
      const best = scores[0];
      const worst = scores[scores.length - 1];
      assert.ok(
        best.score - worst.score >= 20,
        `${vacancy.code}: разброс слишком мал — лучший ${best.key}=${best.score}, худший ${worst.key}=${worst.score}`,
      );
      assert.ok(best.score > 0, `${vacancy.code}: лучший кандидат ${best.key} имеет нулевой балл`);
    }
  });

  test('известные пары «сильный > слабый» держатся (защита от инверсии рейтинга)', () => {
    const checks: Array<[string, string, string]> = [
      ['belova', 'sokolov', 'tech'],
      ['volkov', 'bykov', 'electro'],
      ['kravtsova', 'bykov', 'designer'],
      ['smirnova', 'bykov', 'hr'],
      ['ganieva', 'morozov', 'qc'],
    ];
    for (const [strongKey, weakKey, vacancyCode] of checks) {
      const strong = scoreOf(candidateByKey(strongKey), vacancyCode);
      const weak = scoreOf(candidateByKey(weakKey), vacancyCode);
      assert.ok(strong > weak, `${vacancyCode}: ${strongKey}=${strong} должен быть выше ${weakKey}=${weak}`);
    }
  });
});
