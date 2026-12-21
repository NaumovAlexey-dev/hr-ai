/**
 * Короткие названия технологий в требованиях.
 *
 * Дефект: требования вида «Знание SQL», «Владение C#», «Опыт работы с 1С»
 * теряли предмет — слово короче четырёх символов отбраковывалось, и требование
 * не могло подтвердиться лексикой вообще, сколько бы раз технология ни
 * встречалась в резюме.
 *
 * Тесты фиксируют три правила, которые легко нарушить обратно:
 *  - техническое обозначение значимо независимо от длины;
 *  - стоп-слова не возвращаются в значимые, когда «ничего не осталось»;
 *  - римская цифра — значение, а не технология: «группа III и выше» не должна
 *    требовать дословного «III», если в резюме «IV группа».
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { significantTerms, matchRequirementInText } from '../src/modules/matching/text.ts';
import { computeSystemScore } from '../src/modules/matching/score.ts';
import type { VacancyRequirement } from '../src/domain/types.ts';

function requirement(text: string): VacancyRequirement {
  return { id: 'r1', vacancyId: 'v', seq: 1, text, critical: true, verificationMethod: 'Резюме', weight: 1, note: null };
}

describe('короткие названия технологий', () => {
  test('технические обозначения попадают в значимые слова независимо от длины', () => {
    const cases: Array<[string, string]> = [
      ['Знание SQL', 'sql'],
      ['Владение C++', 'c++'],
      ['Владение C#', 'c#'],
      ['Опыт работы с 1С', '1с'],
      ['Знание Git', 'git'],
      ['Знание SAP', 'sap'],
    ];
    for (const [text, expected] of cases) {
      assert.ok(significantTerms(text).includes(expected), `«${text}» должно содержать ${expected}`);
    }
  });

  test('требование подтверждается, когда технология есть в резюме', () => {
    const cases: Array<[string, string]> = [
      ['Знание SQL', 'Опыт: SQL, PostgreSQL'],
      ['Владение C#', 'Пишу на C# пять лет'],
      ['Опыт работы с 1С', 'Ведение учёта в 1С'],
      ['Знание Git', 'Работа в Git, ветвление'],
      ['Опыт работы с SAP', 'SAP ERP, модуль MM'],
    ];
    for (const [text, resume] of cases) {
      const match = matchRequirementInText(text, resume);
      assert.equal(match.coverage, 1, `«${text}» должно подтверждаться полностью`);
    }
  });

  test('требование не подтверждается, если технологии в резюме нет', () => {
    const match = matchRequirementInText('Знание SQL', 'Бухгалтерия, 1С, отчётность');
    assert.equal(match.coverage, 0);
    assert.equal(match.matched, false);
  });

  test('стоп-слова не возвращаются, если значимых слов не осталось', () => {
    // «Знание» и «владение» — стоп-слова; без технического обозначения значимых
    // слов нет вовсе, и подставлять их обратно нельзя: они не подтверждают ничего.
    assert.deepEqual(significantTerms('Знание'), []);
    assert.deepEqual(significantTerms('Владение и опыт работы'), []);
  });

  test('римская цифра не считается техническим обозначением', () => {
    // Иначе «группа III и выше» требует дословного «III» и ложно снижает оценку
    // кандидату с «IV группой».
    assert.equal(significantTerms('Допуск по электробезопасности (группа III и выше)').includes('iii'), false);
    const withHigherGroup = matchRequirementInText('Допуск по электробезопасности (группа III и выше)', 'Допуск по электробезопасности IV группы');
    assert.ok(withHigherGroup.coverage > 0, 'упоминание допуска должно учитываться');
  });

  test('балл требования с технологией не занижается', () => {
    const result = computeSystemScore({ requirements: [requirement('Знание SQL')], resumeText: 'Опыт: SQL' });
    // До исправления было 83.33: половина требования не подтверждалась, потому
    // что предмет «SQL» выпадал из значимых слов.
    assert.equal(result.systemScore, 100);
  });
});
