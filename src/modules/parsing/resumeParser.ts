/**
 * Структурный парсер резюме: превращает «сырой» текст (из PDF или .txt) в
 * `ResumeExtraction`.
 *
 * Почему эвристики, а не LLM:
 *  - базовый сценарий обязан работать офлайн и быть воспроизводимым: HR видит
 *    одинаковый результат на одном и том же файле;
 *  - каждое поле объяснимо (в `rawSections` остаются исходные блоки), а
 *    LLM-обогащение подключается ОПЦИОНАЛЬНО и только поверх эвристики
 *    (см. `mergeExtractions` в `./validate.ts`);
 *  - модуль чистый (без I/O), поэтому легко тестируется и переиспользуется.
 *
 * Вся работа с текстом делегируется готовому движку `../matching/text.ts`:
 * дублировать нормализацию/словари нельзя — иначе матчинг требований и
 * парсинг резюме начнут «видеть» текст по-разному.
 */

import type { ResumeExtraction } from '../../domain/types.ts';
import {
  extractCities,
  extractContacts,
  extractEducationLevel,
  extractExperienceYears,
  extractFullName,
  extractSkills,
  splitSections,
} from '../matching/text.ts';

/**
 * Версия парсера. Хранится в БД вместе с резюме: при изменении эвристик
 * становится понятно, почему у старых записей другая структура, и можно
 * выполнить переразбор только устаревших документов.
 */
export const RESUME_PARSER_VERSION = '1.0.0';

/** Опции парсинга. */
export interface ParseResumeOptions {
  /** Словарь твёрдых навыков вакансии: расширяет распознавание помимо TOOL_DICTIONARY. */
  hardSkillDictionary?: string[];
  /** Имя файла — только для трассировки в предупреждениях (на логику не влияет). */
  fileName?: string;
}

/**
 * Ключевые слова должностей. Список закрытый и русскоязычный: он отражает
 * реальные названия из промышленного рекрутинга (инженерные и рабочие
 * специальности), а не «универсальный» список — иначе должностью станет
 * случайная строка вроде «О компании».
 */
const POSITION_KEYWORDS = [
  'инженер',
  'технолог',
  'монтажник',
  'конструктор',
  'специалист',
  'мастер',
  'менеджер',
  'стажёр',
  'стажер',
  'начальник',
  'директор',
  'руководитель',
  'слесарь',
  'электрик',
  'сварщик',
  'токарь',
  'механик',
  'оператор',
  'наладчик',
  'бухгалтер',
  'аналитик',
  'программист',
  'разработчик',
  'водитель',
  'диспетчер',
  'кладовщик',
  'лаборант',
];

/** Юридические формы, по которым узнаём строку компании. */
const LEGAL_FORMS = ['ООО', 'ОАО', 'ЗАО', 'ПАО', 'АО', 'ИП', 'ГУП', 'МУП', 'ФГУП', 'АНО', 'НКО'];

/** Максимальная длина сохраняемого текста секции опыта (защита от «простыней»). */
const MAX_SECTION_TEXT_LENGTH = 4000;

/** Веса полей для оценки уверенности парсинга (сумма = 1). */
const CONFIDENCE_WEIGHTS = {
  fullName: 0.25,
  position: 0.05,
  experienceYears: 0.15,
  experienceText: 0.1,
  educationText: 0.1,
  educationLevel: 0.05,
  skills: 0.2,
  contacts: 0.1,
} as const;

/** Пустой результат — используется, когда текста нет вовсе. */
function emptyExtraction(warnings: string[]): ResumeExtraction {
  return {
    fullName: null,
    position: null,
    experienceText: null,
    experienceYears: null,
    education: null,
    educationLevel: null,
    skills: [],
    softSkills: [],
    tools: [],
    languages: [],
    emails: [],
    phones: [],
    cities: [],
    companies: [],
    age: null,
    confidence: 0,
    warnings,
    rawSections: {},
  };
}

/** Непустые обрезанные строки текста. */
function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Секции в словарь `title → body`.
 *
 * Почему со склейкой дублей: в резюме из PDF заголовок «Опыт работы» может
 * повториться (например, в колонтитуле или при разрыве страницы), и «последний
 * победил» потерял бы часть данных.
 */
function sectionsToRecord(sections: Array<{ title: string; body: string }>): Record<string, string> {
  const record: Record<string, string> = {};
  for (const section of sections) {
    record[section.title] = record[section.title] ? `${record[section.title]}\n${section.body}` : section.body;
  }
  return record;
}

/** Убирает из текста строки, где речь о возрасте, — чтобы не спутать их с опытом. */
function stripAgeLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/возраст|г\.?\s*р\.|год\w*\s+рождения/i.test(line))
    .join('\n');
}

/** Должность: строка рядом с ФИО (заголовок), содержащая ключевое слово профессии. */
function extractPosition(candidateLines: string[], fullName: string | null): string | null {
  const normalizedName = fullName ? fullName.toLowerCase().replace(/ё/g, 'е') : '';
  for (const line of candidateLines) {
    if (line.length > 80) continue;
    // Контактные строки и «Возраст: 32 года» должностью не являются.
    if (/\d|@|телефон|http/i.test(line)) continue;
    if (normalizedName && line.toLowerCase().replace(/ё/g, 'е') === normalizedName) continue;
    const lower = line.toLowerCase();
    if (POSITION_KEYWORDS.some((keyword) => lower.includes(keyword))) {
      const cleaned = line
        .replace(/^(должность|позиция|желаемая должность|специальность)\s*[:\-–—]?\s*/i, '')
        .trim();
      return cleaned.length > 0 ? cleaned.slice(0, 120) : null;
    }
  }
  return null;
}

/**
 * Возраст: сначала явное «N лет» (обычно в шапке), затем расчёт по «1985 г.р.».
 *
 * Почему такой порядок: явная формулировка точнее (год рождения без месяца
 * даёт погрешность в год), а расчёт нужен как запасной вариант для резюме
 * старого формата.
 */
function extractAge(searchText: string): { age: number | null; invalidMention: string | null } {
  let invalidMention: string | null = null;

  // ВАЖНО: граница слова задана явным lookahead, а не `\b`: в JavaScript `\b`
  // опирается на ASCII-класс \w, поэтому после кириллической «лет»/\b/ не
  // срабатывает и возраст молча теряется.
  for (const match of searchText.matchAll(/(\d{1,2})\s*(?:год|года|лет)(?![а-яёa-z])/gi)) {
    const index = match.index ?? 0;
    const before = searchText.slice(Math.max(0, index - 15), index).toLowerCase();
    // «Общий стаж: 5 лет» — это опыт, а не возраст.
    if (/стаж|опыт|работ/.test(before)) continue;
    const value = Number.parseInt(match[1] ?? '', 10);
    if (Number.isFinite(value) && value >= 14 && value <= 80) return { age: value, invalidMention: null };
    if (Number.isFinite(value)) invalidMention = match[0].trim();
  }

  const birth = searchText.match(/(19\d{2}|20\d{2})\s*(?:г\.?\s*р\.?|года?\s+рождения|год\s+рождения)/i);
  if (birth) {
    const year = Number.parseInt(birth[1] ?? '', 10);
    if (Number.isFinite(year)) {
      const age = new Date().getFullYear() - year;
      if (age >= 14 && age <= 80) return { age, invalidMention: null };
      invalidMention = birth[0].trim();
    }
  }
  return { age: null, invalidMention };
}

/** Отрезает от строки «роль» после тире и город после запятой — остаётся название. */
function cleanCompanyName(line: string): string | null {
  const withoutRole = line.split(/\s+[—–]\s+|\s+-\s+/)[0] ?? line;
  const withoutCity = withoutRole.split(',')[0] ?? withoutRole;
  const name = withoutCity.replace(/[.;]+$/, '').trim();
  if (name.length < 2 || name.length > 80) return null;
  return name;
}

/**
 * Компании из секции опыта.
 *
 * Два независимых признака: юридическая форма (ООО/АО/…) — самый надёжный, и
 * строка «Название, Город» — типичная вёрстка hh.ru. Второй признак
 * ограничен условиями (короткая строка без точки и цифр), чтобы не вытащить
 * обычное предложение из описания обязанностей.
 */
function extractCompanies(experienceText: string | null, fullText: string): string[] {
  const source = experienceText ?? fullText;
  const legalPattern = new RegExp(`(?:^|[^А-Яа-яA-Za-z])(${LEGAL_FORMS.join('|')})(?![А-Яа-яA-Za-z])`);
  const found = new Set<string>();
  const seenLower = new Set<string>();

  const add = (candidate: string | null): void => {
    if (!candidate) return;
    const key = candidate.toLowerCase().replace(/ё/g, 'е');
    if (seenLower.has(key)) return;
    seenLower.add(key);
    found.add(candidate);
  };

  for (const line of nonEmptyLines(source)) {
    if (legalPattern.test(line)) {
      add(cleanCompanyName(line));
      continue;
    }
    const looksLikePlainCompany =
      line.length <= 80 &&
      !/[.;!?]$/.test(line) &&
      !/\d/.test(line) &&
      line.includes(',') &&
      line.split(/\s+/).length <= 8;
    if (looksLikePlainCompany) {
      const head = cleanCompanyName(line);
      // «Название» без юридической формы должно начинаться с заглавной буквы и
      // состоять минимум из двух слов — иначе это просто перечисление.
      if (head && /^[«"]?[A-ZА-ЯЁ]/.test(head) && head.split(/\s+/).length >= 2) add(head);
    }
  }
  return [...found].slice(0, 40);
}

/** Тип результата «общего стажа» из движка матчинга. */
type ExperienceYearsResult = { years: number | null; text: string | null };

/** Убирает заголовок секции из её тела (он нужен только для распознавания годов опыта). */
function bodyWithoutHeading(body: string): string {
  const lines = nonEmptyLines(body);
  if (lines.length > 0 && /^(опыт|образование|навыки|о себе|проекты|языки|education|skills|about)/i.test(lines[0] ?? '')) {
    lines.shift();
  }
  return lines.join('\n').trim();
}

/**
 * Парсит текст резюме в структурированное представление.
 *
 * Чистая функция: никакого I/O, обращений к сети и времени (кроме вычисления
 * возраста по году рождения), поэтому результат детерминирован и пригоден
 * для сравнения в тестах.
 *
 * @param rawText «Сырой» текст резюме (уже извлечённый из PDF/TXT).
 * @param options Словарь навыков вакансии и имя файла для диагностики.
 * @returns Все поля `ResumeExtraction`, включая `rawSections`, `confidence`, `warnings`.
 */
export function parseResumeText(rawText: string, options: ParseResumeOptions = {}): ResumeExtraction {
  const text = (rawText ?? '').replace(/\r\n/g, '\n');
  if (text.trim().length === 0) {
    return emptyExtraction(['Текст резюме пуст: разбор невозможен (возможно, скан без текстового слоя).']);
  }

  const sections = splitSections(text);
  const rawSections = sectionsToRecord(sections);
  const headerText = rawSections['header'] ?? '';
  const headerLines = nonEmptyLines(headerText.length > 0 ? headerText : text).slice(0, 15);

  // --- ФИО: сначала шапка (там имя почти всегда первое), затем весь текст.
  const fullName = extractFullName(headerText.length > 0 ? headerText : text) ?? extractFullName(text);

  const position = extractPosition(headerLines, fullName);

  const { emails, phones } = extractContacts(text);
  const cities = extractCities(text);

  // --- Навыки: `skills` — все твёрдые навыки (включая инструменты), `tools` —
  // подмножество «программы/инструменты». Дублирование осознанное: скоринг
  // вакансий ищет навык в общем списке, а HR-отчёту нужна отдельная группа.
  const skillExtraction = extractSkills(text, options.hardSkillDictionary ?? []);
  const tools = skillExtraction.tools;
  const skills = [...new Set([...skillExtraction.hardSkills, ...tools])];

  // --- Опыт: годы ищем в секции опыта (включая заголовок — бывает «Опыт работы 5 лет»),
  // при её отсутствии — по всему тексту, но без строк про возраст.
  const experienceSectionBody = rawSections['experience'] ?? null;
  const experienceSearchText = experienceSectionBody ?? stripAgeLines(text);
  const experience: ExperienceYearsResult = extractExperienceYears(experienceSearchText);
  const experienceText = experienceSectionBody
    ? bodyWithoutHeading(experienceSectionBody).slice(0, MAX_SECTION_TEXT_LENGTH) || null
    : // Резюме часто короткое и без заголовка «Опыт работы»: тогда стаж описан
      // прямо в шапке. Чтобы карточка кандидата не оставалась пустой, при
      // распознанном стаже всегда формируем текстовую формулировку.
      experience.years !== null
      ? `Опыт работы: ${experience.text ?? `${experience.years} лет`}`
      : null;

  // --- Образование: текст берём из профильной секции (в «О себе» образование
  // упоминают вскользь — это давало ложные уровни). Если секции нет, но уровень
  // распознан по ключевым словам, показываем хотя бы уровень: HR нужен сигнал,
  // что образование в резюме есть.
  const educationSectionBody = rawSections['education'] ?? null;
  const educationLevel = extractEducationLevel(educationSectionBody ?? text);
  const educationFromSection = educationSectionBody
    ? bodyWithoutHeading(educationSectionBody).slice(0, MAX_SECTION_TEXT_LENGTH) || null
    : null;
  const education = educationFromSection ?? (educationLevel ? `Уровень образования: ${educationLevel}` : null);

  const companies = extractCompanies(experienceText, text);

  const ageSearchText = headerText.length > 0 ? headerText : stripAgeLines(text);
  const { age, invalidMention } = extractAge(ageSearchText);

  /* --- Предупреждения: не отказ, а сигналы HR «проверь руками». */
  const warnings: string[] = [];
  if (!fullName) warnings.push('Не удалось определить ФИО кандидата');
  if (!experienceText && experience.years === null) warnings.push('Не найден опыт работы (раздел «Опыт работы» отсутствует)');
  if (experience.years === null && experienceText) warnings.push('Опыт работы описан текстом, но стаж в годах не распознан');
  if (!education) warnings.push('Не найден раздел «Образование»');
  if (age !== null) {
    // Осознанно предупреждаем: возраст — чувствительный признак, и решение по
    // кандидату не должно на него опираться (bias-аудит системы).
    warnings.push(`В резюме указан возраст (${age}) — не используйте его как критерий отбора`);
  }
  if (invalidMention) warnings.push(`Указан некорректный возраст «${invalidMention}» — значение проигнорировано`);
  if (skills.length === 0) warnings.push('Навыки не распознаны — проверьте резюме вручную');
  if (emails.length === 0 && phones.length === 0) warnings.push('Контакты (e-mail/телефон) не найдены');

  /* --- Уверенность: доля заполненных ключевых полей с весами.
   * Веса отражают, насколько поле важно для дальнейшего скоринга: ФИО и навыки
   * без альтернативы, а, например, уровень образования уточняется на интервью. */
  let confidence = 0;
  if (fullName) confidence += CONFIDENCE_WEIGHTS.fullName;
  if (position) confidence += CONFIDENCE_WEIGHTS.position;
  if (experience.years !== null) confidence += CONFIDENCE_WEIGHTS.experienceYears;
  if (experienceText) confidence += CONFIDENCE_WEIGHTS.experienceText;
  if (education) confidence += CONFIDENCE_WEIGHTS.educationText;
  if (educationLevel) confidence += CONFIDENCE_WEIGHTS.educationLevel;
  if (skills.length > 0) confidence += CONFIDENCE_WEIGHTS.skills;
  if (emails.length > 0 || phones.length > 0) confidence += CONFIDENCE_WEIGHTS.contacts;
  confidence = Math.round(Math.min(1, Math.max(0, confidence)) * 100) / 100;

  return {
    fullName,
    position,
    experienceText,
    experienceYears: experience.years,
    education,
    educationLevel,
    skills,
    softSkills: skillExtraction.softSkills,
    tools,
    languages: skillExtraction.languages,
    emails,
    phones,
    cities,
    companies,
    age,
    confidence,
    warnings,
    rawSections,
  };
}
