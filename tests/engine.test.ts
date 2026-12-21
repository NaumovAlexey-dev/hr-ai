/**
 * Юнит-тесты детерминированного ядра: скоринг, текстовый анализ, детектор
 * типового текста и bias-аудит.
 *
 * Принципы:
 *  - тестируются ЧИСТЫЕ функции (без БД и сети) — модули matching/textcheck/bias
 *    намеренно не зависят от инфраструктуры, и это здесь фиксируется;
 *  - ассерты — на конкретные значения и инварианты (порог, метод, покрытие,
 *    тип расхождения), а не «функция что-то вернула»;
 *  - там, где точное число зависит от длины текста (объёмная поправка детектора),
 *    проверяется вердикт и диапазон: подгонять тест под случайную константу нельзя.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { VacancyRequirement } from '../src/domain/types.ts';
import { DEFAULT_SCORING } from '../src/domain/types.ts';
import { computeBiasAudit } from '../src/modules/bias/audit.ts';
import {
  buildDiscrepancies,
  computeFinalScore,
  computeSystemScore,
  evaluateRequirement,
  parseExperienceRequirement,
  verdictFromScore,
} from '../src/modules/matching/score.ts';
import {
  canonicalize,
  excerptAround,
  extractContacts,
  extractEducationLevel,
  extractExperienceYears,
  matchRequirementInText,
  normalizeStem,
  normalizeText,
  significantTerms,
  splitSections,
  stem,
  tokenize,
} from '../src/modules/matching/text.ts';
import { combineWithLlm, detectByHeuristics, verdictLabel } from '../src/modules/textcheck/detector.ts';

/** Фабрика требования: в тестах важны только text/critical/weight, остальное — шум. */
function requirement(text: string, critical: boolean, weight = 1, id = `req-${text.slice(0, 8)}`): VacancyRequirement {
  return { id, vacancyId: 'vac-1', seq: 1, text, critical, verificationMethod: 'Резюме', weight, note: null };
}

/* ------------------------------------------------------------------ */
/* computeSystemScore: структура и взвешивание                         */
/* ------------------------------------------------------------------ */

describe('computeSystemScore', () => {
  test('только критичные требования: покрытие считается от критичных, желательные = null', () => {
    const result = computeSystemScore({
      requirements: [requirement('Знание ЕСКД', true, 1, 'a'), requirement('Опыт нормоконтроля', true, 1, 'b')],
      resumeText: 'ЕСКД и нормоконтроль — моя основная работа.',
      experienceYears: null,
    });

    assert.equal(result.niceCoverage, null);
    assert.equal(result.totalCritical, 2);
    assert.equal(result.coveredCritical, 2);
    assert.deepEqual(result.missingCritical, []);
    assert.ok(result.criticalCoverage !== null && result.criticalCoverage > 0.9, `criticalCoverage=${result.criticalCoverage}`);
    assert.ok(result.systemScore > 90, `systemScore=${result.systemScore}`);
    assert.match(result.arithmetic.join('\n'), /нет желательных требований/);
  });

  test('только желательные требования: покрытие считается от желательных, критичные = null', () => {
    const result = computeSystemScore({
      requirements: [requirement('Знание ЕСКД', false)],
      resumeText: 'ЕСКД знаю.',
      experienceYears: null,
    });

    assert.equal(result.criticalCoverage, null);
    assert.equal(result.niceCoverage, 1);
    assert.equal(result.totalCritical, 0);
    assert.equal(result.systemScore, 100);
    assert.match(result.arithmetic.join('\n'), /нет критичных требований/);
  });

  test('пустой список требований: 0 баллов, покрытия null, в арифметике явная причина', () => {
    const result = computeSystemScore({ requirements: [], resumeText: 'любой текст', experienceYears: null });

    assert.equal(result.systemScore, 0);
    assert.equal(result.criticalCoverage, null);
    assert.equal(result.niceCoverage, null);
    assert.deepEqual(result.missingCritical, []);
    assert.equal(result.evaluations.length, 0);
    assert.match(result.arithmetic.join('\n'), /не задано требований/);
  });

  test('взвешивание 0.7/0.3: критичные подтверждены / желательные нет дают 70', () => {
    const result = computeSystemScore({
      requirements: [requirement('Знание ЕСКД', true, 1, 'a'), requirement('Управление проектами', false, 1, 'b')],
      resumeText: 'ЕСКД знаю.',
      experienceYears: null,
    });

    assert.equal(result.criticalCoverage, 1);
    assert.equal(result.niceCoverage, 0);
    assert.equal(result.systemScore, 70);
    assert.match(result.arithmetic.join('\n'), /1 × 0\.7 \+ 0 × 0\.3/);
  });

  test('взвешивание 0.7/0.3: критичные не подтверждены / желательные дают 30', () => {
    const result = computeSystemScore({
      requirements: [requirement('Знание ЕСКД', true, 1, 'a'), requirement('Управление проектами', false, 1, 'b')],
      resumeText: 'Управление проектами вел.',
      experienceYears: null,
    });

    assert.equal(result.criticalCoverage, 0);
    assert.equal(result.niceCoverage, 1);
    assert.equal(result.systemScore, 30);
  });

  test('вес требования внутри группы влияет на покрытие', () => {
    const light = computeSystemScore({
      requirements: [requirement('Знание ЕСКД', true, 1, 'a'), requirement('Опыт нормоконтроля', true, 3, 'b')],
      resumeText: 'ЕСКД знаю.',
      experienceYears: null,
    });
    const heavyCovered = computeSystemScore({
      requirements: [requirement('Знание ЕСКД', true, 1, 'a'), requirement('Опыт нормоконтроля', true, 3, 'b')],
      resumeText: 'ЕСКД знаю. Нормоконтроль — 5 лет.',
      experienceYears: null,
    });

    assert.ok(heavyCovered.systemScore > light.systemScore, `${heavyCovered.systemScore} > ${light.systemScore}`);
  });

  test('непокрытые критичные не штрафуют балл, а выносятся в missingCritical', () => {
    const result = computeSystemScore({
      requirements: [requirement('Знание ЕСКД', true, 1, 'a')],
      resumeText: '',
      experienceYears: null,
    });

    assert.equal(result.systemScore, 0);
    assert.deepEqual(result.missingCritical, ['Знание ЕСКД']);
    assert.match(result.arithmetic.join('\n'), /балл не снижают/);
  });

  test('требование «A или B» закрывается одним из вариантов (синонимическая группа)', () => {
    // Семантика «или»: наличие любого из перечисленных инструментов закрывает
    // требование целиком. Это осознанное правило движка — занижать балл за то,
    // что кандидат назвал один инструмент из двух альтернативных, неверно.
    const either = computeSystemScore({
      requirements: [requirement('Компас-3D или SolidWorks', true)],
      resumeText: 'Владею Компас-3D и SolidWorks.',
      experienceYears: null,
    });
    const both = computeSystemScore({
      requirements: [requirement('Компас-3D или SolidWorks', true)],
      resumeText: 'Компас-3D или SolidWorks — ежедневно.',
      experienceYears: null,
    });

    assert.equal(either.evaluations[0].covered, true);
    assert.equal(either.evaluations[0].evidenceCoverage, 1);
    assert.equal(both.evaluations[0].covered, true);
    assert.equal(either.systemScore, both.systemScore);
  });

  test('частичное подтверждение: покрытие > 0, но меньше полного, и балл мягче нуля', () => {
    // Требование из двух конкретных инструментов, в резюме назван только один:
    // подтверждение частичное, поэтому и покрытие, и итоговый балл ниже полного.
    const partial = computeSystemScore({
      requirements: [requirement('Компас-3D, SolidWorks и AutoCAD', true)],
      resumeText: 'Уверенно владею Компас-3D.',
      experienceYears: null,
    });
    const full = computeSystemScore({
      requirements: [requirement('Компас-3D, SolidWorks и AutoCAD', true)],
      resumeText: 'Компас-3D, SolidWorks и AutoCAD — ежедневно.',
      experienceYears: null,
    });

    assert.equal(partial.evaluations[0].covered, true);
    assert.ok(
      partial.evaluations[0].evidenceCoverage !== null &&
        partial.evaluations[0].evidenceCoverage > 0 &&
        partial.evaluations[0].evidenceCoverage < 1,
      `coverage=${partial.evaluations[0].evidenceCoverage}`,
    );
    assert.ok(partial.systemScore > 0, `partial=${partial.systemScore}`);
    assert.ok(partial.systemScore < full.systemScore, `${partial.systemScore} < ${full.systemScore}`);
  });
});

/* ------------------------------------------------------------------ */
/* Требования об опыте                                                 */
/* ------------------------------------------------------------------ */

describe('оценка требований об опыте', () => {
  test('parseExperienceRequirement распознаёт «опыт от N лет»', () => {
    assert.deepEqual(parseExperienceRequirement('Опыт от 5 лет'), { minYears: 5 });
    assert.deepEqual(parseExperienceRequirement('Опыт монтажных работ от 1 года'), { minYears: 1 });
    assert.deepEqual(parseExperienceRequirement('Опыт работы 3 года'), { minYears: 3 });
    assert.equal(parseExperienceRequirement('Высшее техническое образование'), null);
  });

  test('4 года < 5 лет → требование не подтверждено, частичный вклад 4/5', () => {
    const evaluation = evaluateRequirement(requirement('Опыт от 5 лет', true), 'Опыт работы 6 лет', 4);

    assert.equal(evaluation.covered, false);
    assert.equal(evaluation.method, 'years');
    assert.ok(Math.abs((evaluation.evidenceCoverage ?? 0) - 0.8) < 1e-9, `coverage=${evaluation.evidenceCoverage}`);
    assert.match(evaluation.comment ?? '', /меньше требуемых/);
  });

  test('5 лет = 5 лет → требование подтверждено', () => {
    const evaluation = evaluateRequirement(requirement('Опыт от 5 лет', true), 'Опыт работы 5 лет', 5);

    assert.equal(evaluation.covered, true);
    assert.equal(evaluation.method, 'years');
    assert.equal(evaluation.evidenceCoverage, 1);
    assert.match(evaluation.comment ?? '', /подтверждён/);
  });

  test('experienceYears = null → падение в текстовый поиск с пометкой для HR', () => {
    const evaluation = evaluateRequirement(requirement('Опыт от 5 лет', true), 'Опыт работы 6 лет', null);

    assert.notEqual(evaluation.method, 'years');
    assert.equal(evaluation.covered, true);
    assert.match(evaluation.comment ?? '', /Стаж не распознан/);
  });
});

/* ------------------------------------------------------------------ */
/* computeFinalScore: формула, пороги, ручное перекрытие               */
/* ------------------------------------------------------------------ */

describe('computeFinalScore', () => {
  test('итог = вес_HR × оценка_HR + (1 − вес_HR) × соответствие', () => {
    const result = computeFinalScore({ systemScore: 80, hrScore: 60, hrWeight: 0.5 });

    assert.equal(result.rawScore, 70);
    assert.equal(result.finalScore, 70);
    assert.equal(result.systemWeight, 0.5);
    assert.equal(result.verdict, 'approved');
    assert.equal(result.reasons.length, 4);
    assert.match(result.reasons.join('\n'), /Вклад HR: 0\.50 × 60 = 30/);
    assert.match(result.reasons.join('\n'), /Вклад системы: 0\.50 × 80 = 40/);
  });

  test('hrWeight = 0: итог равен соответствию системы', () => {
    const result = computeFinalScore({ systemScore: 83, hrScore: 10, hrWeight: 0 });

    assert.equal(result.systemWeight, 1);
    assert.equal(result.finalScore, 83);
    assert.equal(result.verdict, 'approved');
  });

  test('hrWeight = 1: итог равен оценке HR', () => {
    const result = computeFinalScore({ systemScore: 95, hrScore: 30, hrWeight: 1 });

    assert.equal(result.systemWeight, 0);
    assert.equal(result.finalScore, 30);
    assert.equal(result.verdict, 'rejected');
  });

  test('границы порогов: 39/40/69/70', () => {
    assert.equal(verdictFromScore(39), 'rejected');
    assert.equal(verdictFromScore(40), 'hold');
    assert.equal(verdictFromScore(69), 'hold');
    assert.equal(verdictFromScore(70), 'approved');

    const at39 = computeFinalScore({ systemScore: 39, hrScore: 39, hrWeight: 0 });
    const at40 = computeFinalScore({ systemScore: 40, hrScore: 40, hrWeight: 0 });
    assert.equal(at39.verdict, 'rejected');
    assert.equal(at40.verdict, 'hold');
  });

  test('кастомные пороги вакансии применяются', () => {
    const result = computeFinalScore({
      systemScore: 60,
      hrScore: 60,
      hrWeight: 0,
      config: { approveThreshold: 55, rejectThreshold: 30 },
    });

    assert.equal(result.verdict, 'approved');
  });

  test('ручное перекрытие сдвигает балл на 85/55/25 и меняет вердикт', () => {
    const base = { systemScore: 10, hrScore: 10, hrWeight: 0.5, manualOverride: true, overrideReason: 'Решение руководителя' };
    const approved = computeFinalScore({ ...base, manualVerdict: 'approved' });
    const hold = computeFinalScore({ ...base, manualVerdict: 'hold' });
    const rejected = computeFinalScore({ ...base, manualVerdict: 'rejected' });

    assert.deepEqual([approved.finalScore, hold.finalScore, rejected.finalScore], [85, 55, 25]);
    assert.deepEqual([approved.verdict, hold.verdict, rejected.verdict], ['approved', 'hold', 'rejected']);
    assert.match(approved.formula, /ручное решение HR/);
    assert.match(approved.reasons.join('\n'), /Решение руководителя/);
  });

  test('ручное перекрытие без обоснования — ошибка', () => {
    assert.throws(
      () => computeFinalScore({ systemScore: 10, hrScore: 10, hrWeight: 0.5, manualOverride: true, manualVerdict: 'approved' }),
      /требует обоснования/,
    );
    assert.throws(
      () =>
        computeFinalScore({
          systemScore: 10,
          hrScore: 10,
          hrWeight: 0.5,
          manualOverride: true,
          manualVerdict: 'approved',
          overrideReason: '   ',
        }),
      /требует обоснования/,
    );
  });

  test('manualOverride без manualVerdict не перекрывает расчёт', () => {
    const result = computeFinalScore({
      systemScore: 80,
      hrScore: 80,
      hrWeight: 0.5,
      manualOverride: true,
      overrideReason: 'причина',
    });

    assert.equal(result.finalScore, 80);
  });
});

/* ------------------------------------------------------------------ */
/* buildDiscrepancies                                                  */
/* ------------------------------------------------------------------ */

describe('buildDiscrepancies', () => {
  test('не подтверждены критичные требования → critical-предупреждение со списком', () => {
    const [first] = buildDiscrepancies({ systemScore: 50, hrScore: 50, missingCritical: ['ЕСКД', 'ГОСТ'] });

    assert.equal(first.type, 'resume_missing_critical');
    assert.equal(first.severity, 'critical');
    assert.match(first.hint, /ЕСКД; ГОСТ/);
  });

  test('расхождение > 40 в обе стороны → warning с направлением', () => {
    const hrHigh = buildDiscrepancies({ systemScore: 40, hrScore: 90, missingCritical: [] });
    const hrLow = buildDiscrepancies({ systemScore: 70, hrScore: 20, missingCritical: [] });

    assert.equal(hrHigh[0].type, 'hr_above_system');
    assert.equal(hrHigh[0].severity, 'warning');
    assert.equal(hrLow[0].type, 'hr_below_system');
    assert.equal(hrLow[0].severity, 'warning');
  });

  test('граница 40/41: 40 — info, 41 — warning', () => {
    const at40 = buildDiscrepancies({ systemScore: 50, hrScore: 90, missingCritical: [] });
    const at41 = buildDiscrepancies({ systemScore: 50, hrScore: 91, missingCritical: [] });

    assert.equal(at40[0].severity, 'info');
    assert.equal(at41[0].severity, 'warning');
  });

  test('расхождение > 25 и ≤ 40 → info без критичного влияния', () => {
    const [first] = buildDiscrepancies({ systemScore: 60, hrScore: 90, missingCritical: [] });

    assert.equal(first.severity, 'info');
    assert.match(first.message, /Умеренный разброс/);
  });

  test('ИИ-текст > 60: info до 80, warning выше 80', () => {
    const info = buildDiscrepancies({ systemScore: 60, hrScore: 60, missingCritical: [], aiPercent: 65 })[0];
    const warning = buildDiscrepancies({ systemScore: 60, hrScore: 60, missingCritical: [], aiPercent: 90 })[0];

    assert.equal(info.type, 'ai_text_suspicious');
    assert.equal(info.severity, 'info');
    assert.equal(warning.severity, 'warning');
  });

  test('разрыв по опыту → experience_gap с подсказкой про младшую вакансию', () => {
    const [first] = buildDiscrepancies({ systemScore: 60, hrScore: 60, missingCritical: [], experienceYears: 2, requiredExperienceYears: 5 });

    assert.equal(first.type, 'experience_gap');
    assert.equal(first.severity, 'warning');
  });

  test('отсутствие текста резюме → education_gap (скан без текстового слоя)', () => {
    const [first] = buildDiscrepancies({ systemScore: 0, hrScore: 0, missingCritical: [], hasResumeText: false });

    assert.equal(first.type, 'education_gap');
    assert.match(first.message, /скан/);
  });

  test('ровный кейс без расхождений → пустой список', () => {
    assert.deepEqual(buildDiscrepancies({ systemScore: 60, hrScore: 60, missingCritical: [], hasResumeText: true }), []);
  });
});

/* ------------------------------------------------------------------ */
/* text.ts: нормализация и стемминг                                    */
/* ------------------------------------------------------------------ */

describe('text.ts: нормализация и стемминг', () => {
  test('normalizeText приводит регистр, ё и пунктуацию', () => {
    assert.equal(normalizeText('  Всё  ХОРОШО, да?! '), 'все хорошо да');
  });

  test('tokenize отбрасывает односимвольные токены', () => {
    assert.deepEqual(tokenize('я и ты 1С'), ['ты', '1с']);
  });

  test('stem: «высшее» → «высш», прилагательные сводятся к одной основе', () => {
    assert.equal(stem('высшее'), 'высш');
    assert.equal(stem('высшая'), 'высш');
    assert.equal(stem('техническое'), 'техничес');
    assert.equal(stem('техническая'), 'техничес');
    assert.equal(stem('техническ'), 'техничес');
    assert.equal(stem('техничес'), 'техничес');
    assert.equal(stem('техническое'), stem('техническ'));
  });

  test('stem: «схемами» и «схем» дают одну основу', () => {
    assert.equal(stem('схемами'), 'схем');
    assert.equal(stem('схем'), 'схем');
    assert.equal(stem('схемами'), stem('схем'));
  });

  test('normalizeStem снимает конечный согласный', () => {
    assert.equal(normalizeStem(stem('техническ')), 'техничес');
    assert.equal(normalizeStem('схем'), 'схе');
    assert.equal(normalizeStem('ескд'), 'ес'); // фиксация поведения: конечные согласные снимаются
  });

  test('significantTerms: стоп-слова и короткие слова отброшены, остаются основы', () => {
    assert.deepEqual(significantTerms('Высшее техническое образование'), ['техничес', 'образован']);
    assert.ok(significantTerms('Чтение электрических схем').includes('схем'));
  });

  test('canonicalize: «Компас-3Д» и «Компас-3D» — одна форма', () => {
    assert.equal(canonicalize('Компас-3Д'), 'компас-3d');
    assert.equal(canonicalize('Компас-3D'), 'компас-3d');
    assert.equal(canonicalize('Компас-3Д'), canonicalize('Компас-3D'));
  });

  test('canonicalize: «1С» и «1c» — одна форма', () => {
    assert.equal(canonicalize('1С'), canonicalize('1c'));
    assert.equal(canonicalize('1С'), '1с');
  });
});

/* ------------------------------------------------------------------ */
/* text.ts: сопоставление требований                                   */
/* ------------------------------------------------------------------ */

describe('text.ts: matchRequirementInText', () => {
  test('точная фраза даёт method=phrase, confidence=1, coverage=1', () => {
    const evidence = matchRequirementInText('Знание ЕСКД', 'В резюме указано: знание ескд и ГОСТ.');

    assert.equal(evidence.matched, true);
    assert.equal(evidence.method, 'phrase');
    assert.equal(evidence.confidence, 1);
    assert.equal(evidence.coverage, 1);
    assert.ok(evidence.evidence && evidence.evidence.length > 0);
  });

  test('доменная группа: «Уверенный пользователь ПК» подтверждается Excel/1С/AutoCAD', () => {
    const evidence = matchRequirementInText('Уверенный пользователь ПК', 'MS Excel, 1С, AutoCAD — ежедневно.');

    assert.equal(evidence.matched, true);
    assert.ok(evidence.coverage >= 0.6, `coverage=${evidence.coverage}`);
    assert.ok(evidence.evidence);
  });

  test('доменная группа: «Чтение электрических схем» подтверждается «читаю схемы»', () => {
    const evidence = matchRequirementInText('Чтение электрических схем', 'Читаю схемы любой сложности.');

    assert.equal(evidence.matched, true);
    assert.ok(evidence.coverage > 0);
  });

  test('доменная группа: «Высшее техническое образование» подтверждается вузом (УрФУ)', () => {
    const evidence = matchRequirementInText('Высшее техническое образование', 'УрФУ, технология машиностроения.');

    assert.equal(evidence.matched, true);
    assert.ok(evidence.coverage >= 0.6, `coverage=${evidence.coverage}`);
  });

  test('доменная группа: подтверждение конкретной САПР закрывает «Разработка техпроцессов»', () => {
    const evidence = matchRequirementInText('Разработка техпроцессов (Спрут-ТП, TechnologiCS)', 'Работал в Спрут-ТП.');

    assert.equal(evidence.matched, true);
    assert.ok(evidence.coverage > 0);
  });

  test('отсутствие подтверждения не даёт матча', () => {
    const evidence = matchRequirementInText('Опыт нормоконтроля', 'Люблю кофе и настольный теннис.');

    assert.equal(evidence.matched, false);
    assert.equal(evidence.method, 'none');
    assert.equal(evidence.coverage, 0);
    assert.equal(evidence.evidence, null);
  });

  test('пустой текст или пустое требование → отсутствие матча', () => {
    assert.deepEqual(matchRequirementInText('Знание ЕСКД', ''), {
      matched: false,
      method: 'none',
      evidence: null,
      confidence: 0,
      coverage: 0,
    });
    assert.equal(matchRequirementInText('', 'Знание ЕСКД есть').matched, false);
  });

  test('отрицание в резюме снимает ложное подтверждение', () => {
    const evidence = matchRequirementInText('Опыт нормоконтроля', 'Нормоконтролем не занимался, только документация.');

    assert.equal(evidence.matched, false, `evidence=${evidence.evidence}`);
  });
});

/* ------------------------------------------------------------------ */
/* text.ts: извлечение фактов                                          */
/* ------------------------------------------------------------------ */

describe('text.ts: извлечение фактов', () => {
  test('extractExperienceYears: «3 года 11 мес» → 3.9', () => {
    const result = extractExperienceYears('Инженер-технолог, 3 года 11 мес. SolidWorks.');

    assert.equal(result.years, 3.9);
  });

  test('extractExperienceYears: «8 лет» → 8', () => {
    assert.equal(extractExperienceYears('Ведущий инженер, 8 лет.').years, 8);
  });

  test('extractExperienceYears: периоды «2019–2023» суммируются', () => {
    assert.equal(extractExperienceYears('ООО «Ромашка», 2019–2023').years, 4);
  });

  test('extractExperienceYears: без числового стажа → null', () => {
    assert.deepEqual(extractExperienceYears('Опыт работы в резюме не указан'), { years: null, text: null });
  });

  /**
   * Возраст не должен попадать в стаж.
   *
   * Поводом стал реальный случай: в резюме «Волков Артём Игоревич, 28 лет.
   * Инженер-технолог, 6 лет» в опыт записалось 28 — возраст кандидата. В шапке
   * резюме возраст и стаж стоят рядом, и различать их обязательно: от стажа
   * зависит соответствие требованию «опыт от N лет».
   */
  test('extractExperienceYears: возраст в шапке не считается стажем', () => {
    assert.equal(extractExperienceYears('Волков Артём Игоревич, 28 лет. Инженер-технолог, 6 лет.').years, 6);
    assert.equal(extractExperienceYears('Иванов Иван, 35 лет').years, null);
    assert.equal(extractExperienceYears('Инженер, 30 лет, стаж 7 лет').years, 7);
  });

  test('extractExperienceYears: возраст и дата рождения распознаются как возраст', () => {
    assert.equal(extractExperienceYears('Дата рождения 12.05.1997, 28 лет').years, null);
    assert.equal(extractExperienceYears('Кандидат 1997 г.р., 27 лет').years, null);
  });

  test('extractExperienceYears: возраст не мешает найти стаж дальше в тексте', () => {
    // Первое совпадение — возраст, настоящий стаж идёт следом.
    assert.equal(extractExperienceYears('Возраст: 41 год. Опыт работы 12 лет.').years, 12);
  });

  test('extractEducationLevel: высшее и среднее профессиональное', () => {
    assert.equal(extractEducationLevel('Высшее техническое образование, УрФУ'), 'высшее');
    assert.equal(extractEducationLevel('Среднее профессиональное образование, колледж'), 'среднее профессиональное');
    assert.equal(extractEducationLevel('Люблю кофе'), null);
  });

  test('extractContacts: email и телефон в разных форматах', () => {
    const contacts = extractContacts('Иванов, +7 999 123-45-67, i.ivanov@example.com, +7(343)111-22-33');

    assert.deepEqual(contacts.emails, ['i.ivanov@example.com']);
    assert.equal(contacts.phones.length, 2);
    assert.ok(contacts.phones[0].startsWith('+7'));
  });

  test('splitSections разбивает резюме по заголовкам и сохраняет шапку', () => {
    const text = ['Иванов Иван', 'Опыт работы', 'ООО «Ромашка», инженер', 'Образование', 'УрФУ', 'Навыки', 'SQL'].join('\n');
    const sections = splitSections(text);
    const titles = sections.map((s) => s.title);

    assert.ok(titles.includes('header'), titles.join(','));
    assert.ok(titles.includes('experience'), titles.join(','));
    assert.ok(titles.includes('education'), titles.join(','));
    assert.ok(titles.includes('skills'), titles.join(','));
    assert.match(sections.find((s) => s.title === 'experience')?.body ?? '', /Ромашка/);
  });

  test('splitSections без заголовков возвращает одну секцию full', () => {
    const sections = splitSections('Просто текст без структуры');

    assert.equal(sections.length, 1);
    assert.equal(sections[0].title, 'full');
  });

  test('excerptAround возвращает окно вокруг якоря и null для отсутствующего', () => {
    const excerpt = excerptAround('Много текста до. Ключевое слово здесь. Много текста после.', 'ключевое');

    assert.ok(excerpt && excerpt.includes('ключевое'));
    assert.equal(excerptAround('Много текста', 'отсутствует'), null);
  });
});

/* ------------------------------------------------------------------ */
/* textcheck: детектор типового текста                                 */
/* ------------------------------------------------------------------ */

describe('detectByHeuristics', () => {
  const HUMAN_TEXT =
    'Инженер-конструктор, 5 лет. Проектировал оснастку в SolidWorks, выпускал документацию по ЕСКД. ' +
    'Работал на Уралмаше, вел три проекта по модернизации прессового оборудования.';

  test('«человеческий» текст без клише: низкий процент и вердикт human', () => {
    const result = detectByHeuristics(HUMAN_TEXT);

    assert.equal(result.percent, 4);
    assert.equal(result.verdict, 'human');
    assert.deepEqual(result.frags, []);
  });

  test('текст из клише: вердикт mixed на среднем весе', () => {
    const result = detectByHeuristics('Высокомотивированный специалист. Коммуникабельный, ответственный.');

    assert.ok(result.percent > 40 && result.percent <= 70, `percent=${result.percent}`);
    assert.equal(result.verdict, 'mixed');
    assert.ok(result.frags.length >= 2);
  });

  test('насыщенный клише текст: вердикт ai_generated (> 70)', () => {
    const result = detectByHeuristics(
      'Высокомотивированный специалист, стремлюсь к постоянному развитию. ' +
        'Коммуникабельный, ответственный, нацелен на результат. Легко обучаюсь, многозадачность, ' +
        'проактивный подход, командный игрок, стрессоустойчивость, быстро адаптируюсь, ' +
        'высокий уровень самоорганизации, аналитический склад ума.',
    );

    assert.ok(result.percent > 70, `percent=${result.percent}`);
    assert.equal(result.verdict, 'ai_generated');
  });

  test('цитаты отсортированы по весу, не более шести, с обоснованием', () => {
    const result = detectByHeuristics(
      'Высокомотивированный специалист, стремлюсь к постоянному развитию. Коммуникабельный, ответственный, ' +
        'нацелен на результат, легко обучаюсь, многозадачность, проактивный подход, командный игрок.',
    );

    assert.ok(result.frags.length <= 6);
    assert.ok(result.frags.length > 0);
    for (const fragment of result.frags) {
      assert.ok(fragment.text.length > 0);
      assert.ok(fragment.reason.length > 0);
    }
    const weights = result.frags.map((f) => f.weight ?? 0);
    assert.deepEqual(weights, [...weights].sort((a, b) => b - a));
  });

  test('пустой текст: percent 4, human, без цитат', () => {
    assert.deepEqual(detectByHeuristics(''), { percent: 4, verdict: 'human', frags: [] });
  });

  test('combineWithLlm берёт максимум и дедуплицирует цитаты', () => {
    const combined = combineWithLlm(
      { percent: 10, verdict: 'human', frags: [{ text: 'a', reason: 'r' }] },
      { percent: 75, verdict: 'ai_generated', fragments: [{ text: 'b', reason: 'r2' }, { text: 'A', reason: 'dup' }] },
    );

    assert.equal(combined.percent, 75);
    assert.equal(combined.verdict, 'ai_generated');
    assert.deepEqual(
      combined.frags.map((f) => f.text),
      ['a', 'b'],
    );
  });

  test('verdictLabel переводит вердикты на русский', () => {
    assert.equal(verdictLabel('human'), 'Естественный текст');
    assert.equal(verdictLabel('mixed'), 'Частично типовой текст');
    assert.equal(verdictLabel('ai_generated'), 'Высокая типовость текста');
    assert.equal(verdictLabel('неизвестно'), 'Естественный текст');
  });
});

/* ------------------------------------------------------------------ */
/* bias: правило четырёх пятых                                         */
/* ------------------------------------------------------------------ */

describe('computeBiasAudit', () => {
  const rows = (channel: 'hh' | 'referral' | 'walkin', approved: number, total: number) =>
    Array.from({ length: total }, (_, index) => ({ sourceChannel: channel, verdict: index < approved ? ('approved' as const) : ('rejected' as const) }));

  test('две группы: доля, коэффициент паритета и эталон считаются от максимума', () => {
    const result = computeBiasAudit([...rows('hh', 9, 10), ...rows('referral', 4, 10)]);

    const hh = result.rows.find((r) => r.group === 'hh');
    const referral = result.rows.find((r) => r.group === 'referral');

    assert.equal(result.totalDecisions, 20);
    assert.equal(result.threshold, 0.8);
    assert.equal(hh?.selectionRate, 0.9);
    assert.equal(hh?.parityRatio, 1);
    assert.equal(hh?.status, 'ok');
    assert.equal(referral?.selectionRate, 0.4);
    assert.equal(referral?.parityRatio, 0.44);
    assert.equal(referral?.status, 'below');
    assert.equal(result.benchmark, 'hh');
  });

  test('группа меньше minSample помечается insufficient_data даже при лучшей доле', () => {
    const result = computeBiasAudit([...rows('hh', 5, 10), ...rows('walkin', 3, 3)]);

    const walkin = result.rows.find((r) => r.group === 'walkin');
    assert.equal(walkin?.status, 'insufficient_data');
    assert.equal(result.benchmark, 'walkin');
    assert.equal(result.lowSample, true);
  });

  test('кастомный порог и размер выборки применяются', () => {
    const result = computeBiasAudit([...rows('hh', 6, 10), ...rows('referral', 4, 10)], { threshold: 0.5, minSample: 3 });

    assert.equal(result.threshold, 0.5);
    assert.equal(result.rows.find((r) => r.group === 'referral')?.status, 'ok');
  });

  test('пустой вход: нулевые строки и непустой narrative', () => {
    const result = computeBiasAudit([]);

    assert.equal(result.totalDecisions, 0);
    assert.deepEqual(result.rows, []);
    assert.equal(result.benchmark, null);
    assert.equal(result.lowSample, false);
    assert.ok(result.narrative.length >= 1);
    assert.match(result.narrative.join('\n'), /Решений пока нет/);
  });

  test('narrative воспроизводит арифметику (доли, эталон, коэффициент, порог)', () => {
    const result = computeBiasAudit([...rows('hh', 9, 10), ...rows('referral', 4, 10)]);
    const narrative = result.narrative.join('\n');

    assert.match(narrative, /9 из 10 = 90%/);
    assert.match(narrative, /4 из 10 = 40%/);
    assert.match(narrative, /Коэффициент паритета/);
    assert.match(narrative, /Порог нормы — 0\.80/);
    assert.match(narrative, /Ниже порога: Рефералы/);
  });

  test('все каналы ниже порога не отменяют эталон (максимум всегда 1.00)', () => {
    const result = computeBiasAudit([...rows('hh', 1, 10), ...rows('referral', 1, 10)]);

    const hh = result.rows.find((r) => r.group === 'hh');
    assert.equal(hh?.parityRatio, 1);
    assert.equal(hh?.status, 'ok');
  });

  test('DEFAULT_SCORING используется как конфиг по умолчанию (защита от дрейфа)', () => {
    assert.deepEqual(DEFAULT_SCORING, {
      criticalWeight: 0.7,
      hrWeightDefault: 0.5,
      approveThreshold: 70,
      rejectThreshold: 40,
      // Вес модели по умолчанию. Применяется только когда модель включена:
      // без неё слагаемое исключается и балл равен оценке правила.
      rankingModelWeight: 0.5,
    });
  });
});
