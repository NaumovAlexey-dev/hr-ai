/**
 * Тесты модуля парсинга резюме.
 *
 * Запуск: `node --test tests/parsing.test.ts` (или `npm test`).
 *
 * Принципы:
 *  - никаких моков парсера PDF: интеграционные тесты идут по НАСТОЯЩЕМУ
 *    PDF-файлу из `tests/fixtures` — иначе тест проверяет моки, а не парсер;
 *  - ассерты — на конкретные значения (ФИО, стаж, навыки), а не «что-то
 *    нашлось»: именно так ловятся регрессии эвристик.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { ValidationError, type ResumeExtraction } from '../src/domain/types.ts';
import { parseResumeFile } from '../src/modules/parsing/index.ts';
import { extractPdf, itemsToTableLikeText } from '../src/modules/parsing/pdf.ts';
import { RESUME_PARSER_VERSION, parseResumeText } from '../src/modules/parsing/resumeParser.ts';
import { mergeExtractions, normalizeExtraction, validateExtraction } from '../src/modules/parsing/validate.ts';

// Логи pino в тестах не нужны: уровень читается при первом вызове getLogger(),
// то есть уже после загрузки модулей, поэтому установки здесь достаточно.
process.env['LOG_LEVEL'] = 'silent';

const FIXTURE_DIR = new URL('./fixtures/', import.meta.url);
const RESUME_PDF = new URL('sample-resume.pdf', FIXTURE_DIR);
const SCAN_PDF = new URL('sample-scan.pdf', FIXTURE_DIR);

/** Реалистичное русское резюме инженера — вход для unit-тестов парсера. */
const RESUME_TEXT = `Иванов Иван Иванович
Инженер-конструктор
Москва, +7 999 123-45-67, i.ivanov@example.com
Возраст: 27 лет

Опыт работы
Общий стаж: 5 лет
ООО «ТехноПроект», Москва — инженер-конструктор
2019 — настоящее время
Проектирование технологической оснастки в SolidWorks и Компас-3D, выпуск конструкторской документации.
АО «Уралмаш», Екатеринбург — технолог
2016 — 2019
Разработка техпроцессов, ведение документации, работа в 1С:ERP.

Образование
Уральский федеральный университет, технология машиностроения, бакалавр, 2016

Навыки
SolidWorks, Компас-3D, AutoCAD, 1С, MS Excel, чтение схем
Английский язык — уровень B1
`;

/** Читает fixture-файл в Uint8Array. */
async function readFixture(url: URL): Promise<Uint8Array> {
  return new Uint8Array(await readFile(url));
}

test('parseResumeText: извлекает ФИО, должность, стаж, образование и контакты', () => {
  const e = parseResumeText(RESUME_TEXT);

  assert.equal(e.fullName, 'Иванов Иван Иванович');
  assert.equal(e.position, 'Инженер-конструктор');
  assert.equal(e.experienceYears, 5);
  assert.match(e.experienceText ?? '', /ООО «ТехноПроект»/);
  assert.equal(e.educationLevel, 'высшее');
  assert.match(e.education ?? '', /Уральский федеральный университет/);
  assert.deepEqual(e.emails, ['i.ivanov@example.com']);
  assert.deepEqual(e.phones, ['+7 999 123-45-67']);
  assert.deepEqual(e.cities, ['Москва', 'Екатеринбург']);
  assert.equal(e.age, 27);
  assert.equal(RESUME_PARSER_VERSION, '1.0.0');
});

test('parseResumeText: находит навыки и инструменты (SolidWorks, Компас-3D, 1С)', () => {
  const e = parseResumeText(RESUME_TEXT);

  assert.ok(e.skills.includes('SolidWorks'), `skills: ${e.skills.join(', ')}`);
  assert.ok(e.skills.includes('Компас-3D'), `skills: ${e.skills.join(', ')}`);
  assert.ok(e.skills.includes('1С'), `skills: ${e.skills.join(', ')}`);
  assert.ok(e.tools.includes('AutoCAD'), `tools: ${e.tools.join(', ')}`);
  assert.deepEqual(e.languages, ['Английский']);
});

test('parseResumeText: извлекает компании из секции опыта', () => {
  const e = parseResumeText(RESUME_TEXT);

  assert.ok(e.companies.includes('ООО «ТехноПроект»'), `companies: ${e.companies.join(', ')}`);
  assert.ok(e.companies.includes('АО «Уралмаш»'), `companies: ${e.companies.join(', ')}`);
});

test('parseResumeText: отдаёт rawSections, confidence и предупреждение о возрасте', () => {
  const e = parseResumeText(RESUME_TEXT);

  assert.equal(e.rawSections['experience']?.includes('ООО «ТехноПроект»'), true);
  assert.equal(e.rawSections['education']?.includes('бакалавр'), true);
  // Заполнены все ключевые поля — уверенность максимальная.
  assert.equal(e.confidence, 1);
  assert.ok(e.warnings.some((w) => w.includes('возраст')), `warnings: ${e.warnings.join(' | ')}`);
});

test('parseResumeText: пустой текст не падает, а возвращает нулевую уверенность', () => {
  const e = parseResumeText('   \n  ');

  assert.equal(e.fullName, null);
  assert.equal(e.confidence, 0);
  assert.equal(e.skills.length, 0);
  assert.ok(e.warnings.length > 0);
});

test('parseResumeText: возраст считается по году рождения, если явный возраст не указан', () => {
  const text = `Петров Пётр Петрович
Слесарь-ремонтник
1985 г.р., Казань
Навыки
Слесарные работы, чтение схем
`;
  const e = parseResumeText(text);
  const expected = new Date().getFullYear() - 1985;

  assert.equal(e.age, expected);
  assert.equal(e.position, 'Слесарь-ремонтник');
});

test('normalizeExtraction: чистит мусор, дубликаты, клампит стаж и confidence', () => {
  const dirty: ResumeExtraction = {
    fullName: '  иванов   ИВАН ',
    position: '   ',
    experienceText: '  опыт   работы  ',
    experienceYears: 99,
    education: null,
    educationLevel: null,
    skills: ['SolidWorks', ' solidworks ', '1', '123', 'опыт', 'навыки', '  ', 'Компас-3D', 'Компас-3Д'],
    softSkills: [],
    tools: [],
    languages: [],
    emails: ['A@B.ru', 'a@b.ru'],
    phones: ['+7 999 123-45-67', '+79991234567'],
    cities: ['Москва', 'москва'],
    companies: [],
    age: 5,
    confidence: 1.7,
    warnings: [' скан ', 'скан'],
    rawSections: { experience: '  Опыт  работы  ', empty: '   ' },
  };

  const n = normalizeExtraction(dirty);

  assert.equal(n.fullName, 'Иванов Иван');
  assert.equal(n.position, null);
  assert.equal(n.experienceText, 'опыт работы');
  assert.equal(n.experienceYears, 50, 'стаж клампится в диапазон 0..50');
  assert.deepEqual(n.skills, ['SolidWorks', 'Компас-3D'], `skills: ${n.skills.join(', ')} — синонимы «Компас-3D»/«Компас-3Д» схлопываются`);
  assert.deepEqual(n.emails, ['a@b.ru']);
  assert.deepEqual(n.phones, ['+7 999 123-45-67']);
  assert.deepEqual(n.cities, ['Москва']);
  assert.equal(n.confidence, 1, 'confidence клампится в 0..1');
  assert.deepEqual(n.warnings, ['скан']);
  assert.deepEqual(n.rawSections, { experience: 'Опыт работы' });
});

test('normalizeExtraction: не мутирует вход', () => {
  const source = parseResumeText(RESUME_TEXT);
  const snapshot = JSON.stringify(source);
  normalizeExtraction(source);
  assert.equal(JSON.stringify(source), snapshot);
});

test('validateExtraction: невалидный возраст и отсутствие обязательных полей дают issues', () => {
  const base = normalizeExtraction(parseResumeText(RESUME_TEXT));
  const valid = validateExtraction(base);
  assert.equal(valid.valid, true, `issues: ${valid.issues.join(' | ')}`);
  assert.deepEqual(valid.issues, []);

  const withBadAge = validateExtraction({ ...base, age: 5 });
  assert.equal(withBadAge.valid, false);
  assert.ok(withBadAge.issues.some((i) => i.includes('Возраст 5')), `issues: ${withBadAge.issues.join(' | ')}`);

  const empty = validateExtraction(
    normalizeExtraction({
      ...base,
      fullName: null,
      experienceText: null,
      experienceYears: null,
      education: null,
      skills: [],
      confidence: 0,
    }),
  );
  assert.equal(empty.valid, false);
  assert.ok(empty.issues.some((i) => i.includes('ФИО')));
  assert.ok(empty.issues.some((i) => i.includes('Нет ни опыта')));
});

test('validateExtraction: расхождение стажа в числе и тексте — проблема', () => {
  const base = normalizeExtraction(parseResumeText(RESUME_TEXT));
  const conflicting = validateExtraction({ ...base, experienceYears: 12 });

  assert.equal(conflicting.valid, false);
  assert.ok(conflicting.issues.some((i) => i.includes('расходится')), `issues: ${conflicting.issues.join(' | ')}`);
});

test('mergeExtractions: скаляры от LLM, массивы объединяются, confidence — максимум', () => {
  const base = normalizeExtraction(parseResumeText(RESUME_TEXT));
  const merged = mergeExtractions(base, {
    fullName: 'Иванов Иван',
    position: '',
    skills: ['SolidWorks', 'TecDoc', 'Компас-3Д'],
    warnings: ['LLM: проверить диплом'],
    confidence: 0.4,
  });

  assert.equal(merged.fullName, 'Иванов Иван', 'непустое значение LLM перекрывает эвристику');
  assert.equal(merged.position, base.position, 'пустая строка LLM не затирает эвристику');
  assert.equal(merged.skills.filter((s) => s === 'SolidWorks').length, 1, 'дубликаты не появляются');
  assert.ok(merged.skills.includes('TecDoc'));
  assert.equal(
    merged.skills.filter((s) => s.startsWith('Компас-3')).length,
    1,
    'синонимы «Компас-3D» (эвристика) и «Компас-3Д» (LLM) не дублируются',
  );
  assert.equal(merged.confidence, Math.max(base.confidence, 0.4));
  assert.ok(merged.warnings.includes('LLM: проверить диплом'));
  assert.ok(base.warnings.every((w) => merged.warnings.includes(w)), 'предупреждения эвристики сохраняются');
  assert.equal(merged.experienceYears, base.experienceYears);
});

test('itemsToTableLikeText: зазоры превращаются в разделители колонок', () => {
  const items = [
    { str: 'Период', x: 0, y: 100, width: 40, height: 10 },
    { str: 'Организация', x: 120, y: 100, width: 60, height: 10 },
    { str: 'Должность', x: 260, y: 100, width: 50, height: 10 },
    { str: '2019-2023', x: 0, y: 80, width: 50, height: 10 },
    { str: 'ООО Ромашка', x: 120, y: 80, width: 70, height: 10 },
  ];

  const table = itemsToTableLikeText(items);

  assert.match(table, /Период \| Организация \| Должность/);
  assert.match(table, /2019-2023 \| ООО Ромашка/);
});

test('extractPdf: реальный PDF разбирается, текст на месте, OCR не нужен', async () => {
  const result = await extractPdf(await readFixture(RESUME_PDF));

  assert.equal(result.pageCount, 2);
  assert.equal(result.pages.length, 2);
  assert.equal(result.ocrNeeded, false, 'в fixture есть текстовый слой');
  assert.ok(result.charCount > 200, `charCount: ${result.charCount}`);
  assert.match(result.text, /Иванов Иван Иванович/);
  assert.match(result.text, /Инженер-конструктор/);
  assert.match(result.text, /SolidWorks/);
  assert.match(result.text, /Компас-3D/);
  // Страницы склеиваются пустой строкой.
  assert.match(result.text, /\n\nОбразование/);
  // Координаты сохранены — на них строится структура.
  assert.ok(result.pages[0]!.items.length > 5);
  assert.equal(typeof result.pages[0]!.items[0]!.x, 'number');
});

test('extractPdf: скан без текстового слоя помечается как ocrNeeded', async () => {
  const result = await extractPdf(await readFixture(SCAN_PDF));

  assert.equal(result.ocrNeeded, true);
  assert.equal(result.charCount, 0);
  assert.ok(result.warnings.some((w) => w.includes('OCR')), `warnings: ${result.warnings.join(' | ')}`);
});

test('extractPdf: пустой буфер — ValidationError', async () => {
  await assert.rejects(
    () => extractPdf(new Uint8Array(0)),
    (error: unknown) => {
      assert.ok(error instanceof ValidationError);
      assert.match((error as ValidationError).message, /Пустой файл/);
      return true;
    },
  );
});

test('extractPdf: битый PDF — ValidationError, а не падение', async () => {
  const broken = new Uint8Array(Buffer.from('%PDF-1.7\nэто не pdf', 'utf8'));
  await assert.rejects(
    () => extractPdf(broken),
    (error: unknown) => {
      assert.ok(error instanceof ValidationError);
      assert.match((error as ValidationError).message, /повреждён|не удалось|PDF/i);
      return true;
    },
  );
});

test('parseResumeFile: текстовый файл с BOM разбирается тем же парсером', async () => {
  const buffer = new Uint8Array(Buffer.from(`\uFEFF${RESUME_TEXT}`, 'utf8'));
  const out = await parseResumeFile({ fileName: 'resume.txt', mimeType: 'text/plain; charset=utf-8', buffer });

  assert.equal(out.ocrNeeded, false);
  assert.equal(out.pageCount, 1);
  assert.equal(out.parserVersion, RESUME_PARSER_VERSION);
  assert.equal(out.extraction.fullName, 'Иванов Иван Иванович');
  assert.equal(out.extraction.experienceYears, 5);
  assert.equal(out.rawText.startsWith('Иванов'), true, 'BOM удалён');
  assert.deepEqual(out.warnings, out.extraction.warnings);
});

test('parseResumeFile: .md определяется по расширению, даже если MIME неизвестен', async () => {
  const buffer = new Uint8Array(Buffer.from(RESUME_TEXT, 'utf8'));
  const out = await parseResumeFile({ fileName: 'resume.md', mimeType: 'application/octet-stream', buffer });

  assert.equal(out.extraction.fullName, 'Иванов Иван Иванович');
});

test('parseResumeFile: PDF проходит полный конвейер от буфера до извлечения', async () => {
  const out = await parseResumeFile({
    fileName: 'sample-resume.pdf',
    mimeType: 'application/pdf',
    buffer: await readFixture(RESUME_PDF),
  });

  assert.equal(out.pageCount, 2);
  assert.equal(out.ocrNeeded, false);
  assert.equal(out.extraction.fullName, 'Иванов Иван Иванович');
  assert.equal(out.extraction.position, 'Инженер-конструктор');
  assert.equal(out.extraction.experienceYears, 5);
  assert.ok(out.extraction.companies.includes('ООО «ТехноПроект»'), `companies: ${out.extraction.companies.join(', ')}`);
  assert.ok(out.extraction.skills.includes('Компас-3D'));
  assert.equal(out.parserVersion, RESUME_PARSER_VERSION);
});

test('parseResumeFile: скан не роняет разбор, но даёт warning и низкий confidence', async () => {
  const out = await parseResumeFile({
    fileName: 'sample-scan.pdf',
    mimeType: 'application/pdf',
    buffer: await readFixture(SCAN_PDF),
  });

  assert.equal(out.ocrNeeded, true);
  assert.ok(out.warnings.some((w) => w.includes('OCR')), `warnings: ${out.warnings.join(' | ')}`);
  assert.ok(out.warnings.some((w) => w.includes('скана') || w.includes('скан')));
  assert.ok(out.extraction.confidence <= 0.3, `confidence: ${out.extraction.confidence}`);
});

test('parseResumeFile: неподдерживаемый формат — ValidationError c кодом unsupported_format', async () => {
  await assert.rejects(
    () =>
      parseResumeFile({
        fileName: 'resume.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: new Uint8Array([1, 2, 3]),
      }),
    (error: unknown) => {
      assert.ok(error instanceof ValidationError);
      const details = (error as ValidationError).details as { code?: string } | undefined;
      assert.equal(details?.code, 'unsupported_format');
      assert.match((error as ValidationError).message, /Неподдерживаемый формат/);
      return true;
    },
  );
});
