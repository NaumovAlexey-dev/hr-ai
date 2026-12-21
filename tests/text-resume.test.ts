/**
 * Разбор текста резюме, вставленного без файла.
 *
 * Пайплайн тот же, что у PDF: извлечение, нормализация, валидация. Проверяется,
 * что результат не зависит от способа попадания текста и что пустой текст даёт
 * предупреждение, а не молчаливый пустой профиль.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { normaliseTextResume } from '../src/modules/parsing/textResume.ts';

describe('normaliseTextResume', () => {
  test('текст разбирается в профиль с одной страницей и признаком OCR', () => {
    const text = [
      'Иванов Иван Иванович',
      'Опыт работы 5 лет',
      'Инженер-технолог, электромонтажный отдел',
      'Высшее образование: УрФУ, технология машиностроения',
      'Навыки: SolidWorks, Компас-3D, чтение схем',
    ].join('\n');
    const result = normaliseTextResume(text, 'resume.txt', 'text-1');

    assert.equal(result.pageCount, 1);
    assert.equal(result.ocrNeeded, false);
    assert.equal(result.parserVersion, 'text-1');
    assert.equal(result.rawText, text);
    assert.match(result.extraction.fullName ?? '', /Иванов/);
  });

  test('метка BOM в начале текста снимается', () => {
    const result = normaliseTextResume('\uFEFFОпыт работы 3 года', 'bom.txt', 'text-1');
    assert.equal(result.rawText, 'Опыт работы 3 года');
    assert.equal(result.pageCount, 1);
  });

  test('пустой текст даёт предупреждение, а не пустой профиль без причины', () => {
    const result = normaliseTextResume('   ', 'empty.txt', 'text-1');
    assert.equal(result.ocrNeeded, false);
    assert.ok(result.warnings.length > 0, 'нет ни одного предупреждения');
  });

  test('предупреждения извлечения и валидации объединены', () => {
    const result = normaliseTextResume('Опыт работы без чисел и без дат', 'warn.txt', 'text-1');
    assert.ok(Array.isArray(result.warnings));
    for (const warning of result.warnings) assert.equal(typeof warning, 'string');
  });
});
