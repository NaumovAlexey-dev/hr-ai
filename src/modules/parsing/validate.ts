/**
 * Нормализация, валидация и слияние результатов извлечения резюме.
 *
 * Почему отдельный слой: эвристический парсер намеренно «жадный» — он лучше
 * вернёт лишнее, чем потеряет, потому что потерянные данные восстановить
 * нельзя, а мусор можно отфильтровать. Здесь мы приводим результат к
 * каноническому виду (нормализация), сообщаем о проблемах (валидация) и умеем
 * наложить поверх ответ LLM (слияние), не теряя эвристику.
 */

import type { ResumeExtraction } from '../../domain/types.ts';
import { STOPWORDS, canonicalize, normalizeText, stem } from '../matching/text.ts';

/** Максимум сохраняемых твёрдых навыков: защита от «словарей» на сотни строк. */
const MAX_SKILLS = 60;
/** Максимум для вспомогательных списков (soft/tools/languages). */
const MAX_AUX_LISTS = 30;
/** Максимум городов и компаний в карточке. */
const MAX_PLACES = 20;
const MAX_COMPANIES = 40;

/** Диапазон возраста, который вообще имеет смысл для кандидата. */
const MIN_AGE = 14;
const MAX_AGE = 80;

/** Диапазон стажа: больше 50 лет — почти всегда ошибка разбора. */
const MIN_EXPERIENCE_YEARS = 0;
const MAX_EXPERIENCE_YEARS = 50;

/** Сжимает пробелы и обрезает строку; пустое превращает в null. */
function cleanString(value: string | null): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

/** Ключ для регистронезависимой дедупликации (ё→е, без лишних пробелов). */
function dedupeKey(value: string): string {
  return value.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

/**
 * Дедупликация массива без учёта регистра с сохранением порядка и написания.
 *
 * @param values Исходный список (может содержать дубли и пустые строки).
 * @param keyFn Как считать «одинаковость»; по умолчанию — регистр/пробелы.
 */
function dedupe(values: string[], keyFn: (value: string) => string = dedupeKey): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = keyFn(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/**
 * Ключ «одинаковости» навыка: каноническая форма из словаря синонимов.
 *
 * Почему не хватает регистронезависимого сравнения: в TOOL_DICTIONARY есть и
 * «Компас-3D», и «Компас-3Д», а резюме пишут то «1С», то «1C». Без
 * канонизации кандидат получает два навыка-дубля, и отчёт выглядит недостоверно.
 * Оставляем первое встреченное написание — оно ближе к исходному тексту.
 */
function skillKey(value: string): string {
  return canonicalize(dedupeKey(value));
}

/**
 * Отбрасывает «мусорные» навыки.
 *
 * Причины отбраковки: длина < 2 символов и строки без букв (артефакты вёрстки
 * вида «3.», «1»), стоп-слова («опыт», «знание», «навыки») — это не навык, а
 * служебная лексика, она ломает сопоставление требований. Проверяем и
 * стеммированную форму, потому что в резюме слова стоят в падежах
 * («навыков», «знания»).
 */
function isGarbageSkill(value: string): boolean {
  const normalized = normalizeText(value);
  if (normalized.replace(/[^a-zа-яё0-9]/gi, '').length < 2) return true;
  if (!/[a-zа-яё]/i.test(normalized)) return true;
  if (STOPWORDS.has(normalized)) return true;
  const stemmed = stem(normalized);
  if (stemmed.length >= 3 && STOPWORDS.has(stemmed)) return true;
  return false;
}

/** Отбраковка и ограничение списка навыков (дубликаты-синонимы схлопываются). */
function cleanSkills(values: string[], limit: number): string[] {
  const cleaned: string[] = [];
  for (const value of values) {
    const trimmed = cleanString(value);
    if (!trimmed || isGarbageSkill(trimmed)) continue;
    cleaned.push(trimmed);
  }
  return dedupe(cleaned, skillKey).slice(0, limit);
}

/**
 * Приводит ФИО к «Иванов Иван Иванович»: каждое слово (в т.ч. часть через
 * дефис) с заглавной буквы.
 *
 * Почему: PDF часто отдаёт ФИО капсом («ИВАНОВ ИВАН»), а в интерфейсе и
 * отчётах нужен обычный регистр — иначе сравнение кандидатов «на глаз»
 * затруднено.
 */
function normalizeFullName(value: string | null): string | null {
  const cleaned = cleanString(value);
  if (!cleaned) return null;
  return cleaned
    .split(' ')
    .map((word) =>
      word
        .split('-')
        .map((part) => (part.length > 0 ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase() : part))
        .join('-'),
    )
    .join(' ');
}

/**
 * Нормализует извлечённые данные перед записью в БД/скорингом.
 *
 * Правила: тримминг и схлопывание пробелов, регистронезависимая дедупликация,
 * нормализация регистра ФИО, отбрасывание мусорных навыков, ограничение
 * размеров списков, приведение `experienceYears` к 0..50 и `confidence` к 0..1.
 * Возраст НЕ обнуляется: за диапазон отвечает `validateExtraction`, чтобы
 * проблема была видна человеку, а не молча удалена.
 *
 * @param e Результат парсинга (эвристики или LLM).
 * @returns Новый объект — вход не мутируется.
 */
export function normalizeExtraction(e: ResumeExtraction): ResumeExtraction {
  const rawSections: Record<string, string> = {};
  for (const [title, body] of Object.entries(e.rawSections ?? {})) {
    const cleaned = cleanString(body);
    if (cleaned) rawSections[title] = cleaned;
  }

  let experienceYears: number | null = null;
  if (typeof e.experienceYears === 'number' && Number.isFinite(e.experienceYears)) {
    const rounded = Math.round(e.experienceYears * 10) / 10;
    experienceYears = Math.min(MAX_EXPERIENCE_YEARS, Math.max(MIN_EXPERIENCE_YEARS, rounded));
  }

  const age =
    typeof e.age === 'number' && Number.isFinite(e.age) ? Math.round(e.age) : null;

  const confidence = Number.isFinite(e.confidence)
    ? Math.round(Math.min(1, Math.max(0, e.confidence)) * 100) / 100
    : 0;

  const emails = dedupe(
    (e.emails ?? []).map((value) => cleanString(value)?.toLowerCase() ?? '').filter((v) => v.length > 0),
  ).slice(0, MAX_AUX_LISTS);

  // Телефоны дедуплицируем по цифрам: «+7 999 123-45-67» и «+79991234567» —
  // один и тот же контакт, а форматов в резюме встречается много.
  const phoneKeys = new Set<string>();
  const phones: string[] = [];
  for (const value of e.phones ?? []) {
    const cleaned = cleanString(value);
    if (!cleaned) continue;
    const key = cleaned.replace(/\D/g, '');
    if (key.length === 0 || phoneKeys.has(key)) continue;
    phoneKeys.add(key);
    phones.push(cleaned);
  }

  return {
    fullName: normalizeFullName(e.fullName),
    position: cleanString(e.position),
    experienceText: cleanString(e.experienceText),
    experienceYears,
    education: cleanString(e.education),
    educationLevel: cleanString(e.educationLevel),
    skills: cleanSkills(e.skills ?? [], MAX_SKILLS),
    softSkills: cleanSkills(e.softSkills ?? [], MAX_AUX_LISTS),
    tools: cleanSkills(e.tools ?? [], MAX_AUX_LISTS),
    languages: cleanSkills(e.languages ?? [], MAX_AUX_LISTS),
    emails,
    phones: phones.slice(0, MAX_AUX_LISTS),
    cities: cleanSkills(e.cities ?? [], MAX_PLACES),
    companies: cleanSkills(e.companies ?? [], MAX_COMPANIES),
    age,
    confidence,
    warnings: dedupe((e.warnings ?? []).map((w) => cleanString(w) ?? '').filter((w) => w.length > 0)),
    rawSections,
  };
}

/** Результат валидации: можно ли работать с данными и что именно не так. */
export interface ValidationResult {
  /** true — обязательные поля на месте и данные не противоречат себе. */
  valid: boolean;
  /** Человекочитаемые проблемы (пусто — проблем нет). */
  issues: string[];
}

/** Достаёт все упоминания «N лет/года/год» из текста опыта. */
function mentionedYears(text: string): number[] {
  const values = new Set<number>();
  // Завершение слова задаём lookahead'ом, а не `\b`: в JS `\b` работает только
  // с ASCII, поэтому после кириллицы граница слова не находится.
  for (const match of text.matchAll(/(\d{1,2})\s*(?:год|года|лет)(?![а-яёa-z])/gi)) {
    const value = Number.parseInt(match[1] ?? '', 10);
    if (Number.isFinite(value)) values.add(value);
  }
  return [...values];
}

/**
 * Проверяет извлечение на пригодность к работе.
 *
 * Разделяем два класса проверок:
 *  - обязательные поля: без ФИО или без единого из «опыт/навыки/образование»
 *    карточка кандидата бессмысленна — это блокирующая проблема;
 *  - согласованность: возраст, стаж, форматы контактов — проблема данных,
 *    которая тоже делает `valid = false`, потому что автоматический скоринг по
 *    противоречивым данным опаснее отказа от обработки.
 *
 * @param e Нормализованное извлечение.
 * @returns Флаг валидности и список human-readable проблем.
 */
export function validateExtraction(e: ResumeExtraction): ValidationResult {
  const issues: string[] = [];

  if (!e.fullName) issues.push('Не указано ФИО кандидата');

  const hasExperience = e.experienceYears !== null || (e.experienceText !== null && e.experienceText.length > 0);
  const hasSkills = e.skills.length > 0;
  const hasEducation = e.education !== null && e.education.length > 0;
  if (!hasExperience && !hasSkills && !hasEducation) {
    issues.push('Нет ни опыта, ни навыков, ни образования — сопоставление с вакансией невозможно');
  }

  if (e.age !== null && (e.age < MIN_AGE || e.age > MAX_AGE)) {
    issues.push(`Возраст ${e.age} вне допустимого диапазона ${MIN_AGE}–${MAX_AGE}`);
  }

  if (e.experienceYears !== null && (e.experienceYears < MIN_EXPERIENCE_YEARS || e.experienceYears > MAX_EXPERIENCE_YEARS)) {
    issues.push(`Стаж ${e.experienceYears} лет вне диапазона ${MIN_EXPERIENCE_YEARS}–${MAX_EXPERIENCE_YEARS}`);
  }

  if (e.experienceText) {
    const mentioned = mentionedYears(e.experienceText);
    if (e.experienceYears === null && mentioned.length > 0) {
      issues.push(`В тексте опыта указан стаж (${mentioned.join(', ')} лет), но числовое значение не распознано`);
    }
    if (e.experienceYears !== null) {
      const conflicting = mentioned.filter((value) => Math.abs(value - (e.experienceYears ?? 0)) > 1);
      if (conflicting.length > 0) {
        issues.push(
          `Стаж ${e.experienceYears} лет расходится с текстом опыта (упомянуто: ${conflicting.join(', ')} лет)`,
        );
      }
    }
  }

  for (const email of e.emails) {
    if (!/^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(email)) issues.push(`Некорректный e-mail: ${email}`);
  }

  for (const phone of e.phones) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) issues.push(`Некорректный телефон: ${phone}`);
  }

  if (e.confidence <= 0) issues.push('Уверенность разбора 0 — требуется ручная проверка резюме');

  return { valid: issues.length === 0, issues };
}

/** Скалярная строка: значение LLM считается заполненным, только если непустое. */
function pickString(base: string | null, ai: string | null | undefined): string | null {
  if (typeof ai === 'string' && ai.trim().length > 0) return ai;
  return base;
}

/** Скалярное число: 0 — валидное значение (например, «нет опыта»), поэтому проверяем на конечность. */
function pickNumber(base: number | null, ai: number | null | undefined): number | null {
  if (typeof ai === 'number' && Number.isFinite(ai)) return ai;
  return base;
}

/**
 * Объединение массивов с дедупликацией (приоритет — база, затем LLM).
 *
 * Для навыков используется канонический ключ: LLM может написать «Компас-3Д»,
 * а эвристика — «Компас-3D»; это один навык, и дублировать его нельзя.
 */
function unionArrays(base: string[], ai: string[] | undefined, keyFn?: (value: string) => string): string[] {
  const merged = [...(base ?? []), ...(ai ?? [])];
  return keyFn ? dedupe(merged, keyFn) : dedupe(merged);
}

/**
 * Сливает эвристический разбор с результатом LLM.
 *
 * Почему именно так:
 *  - скаляры: приоритет у LLM, если она реально вернула значение (LLM лучше
 *    понимает свободный текст, но пустой ответ не должен затирать эвристику);
 *  - массивы: объединение, а не замена — у LLM бывают пропуски, а у эвристики
 *    ложные срабатывания; нормализация/дедупликация решает пересечения;
 *  - `confidence`: максимум, потому что слияние только добавляет данных;
 *  - `warnings`: объединение — предупреждения эвристики (скан, нет контактов)
 *    остаются актуальными и после LLM.
 *
 * Функция не мутирует аргументы; финальную нормализацию стоит вызвать отдельно
 * (`normalizeExtraction`), чтобы правила чистки были в одном месте.
 *
 * @param base Результат эвристического парсера.
 * @param ai Частичный ответ LLM (может содержать только часть полей).
 * @returns Новое объединённое извлечение.
 */
export function mergeExtractions(base: ResumeExtraction, ai: Partial<ResumeExtraction>): ResumeExtraction {
  const rawSections: Record<string, string> = { ...base.rawSections };
  for (const [title, body] of Object.entries(ai.rawSections ?? {})) {
    if (typeof body === 'string' && body.trim().length > 0) rawSections[title] = body;
  }

  return {
    fullName: pickString(base.fullName, ai.fullName),
    position: pickString(base.position, ai.position),
    experienceText: pickString(base.experienceText, ai.experienceText),
    experienceYears: pickNumber(base.experienceYears, ai.experienceYears),
    education: pickString(base.education, ai.education),
    educationLevel: pickString(base.educationLevel, ai.educationLevel),
    skills: unionArrays(base.skills, ai.skills, skillKey),
    softSkills: unionArrays(base.softSkills, ai.softSkills),
    tools: unionArrays(base.tools, ai.tools, skillKey),
    languages: unionArrays(base.languages, ai.languages),
    emails: unionArrays(base.emails, ai.emails),
    phones: unionArrays(base.phones, ai.phones),
    cities: unionArrays(base.cities, ai.cities),
    companies: unionArrays(base.companies, ai.companies),
    age: pickNumber(base.age, ai.age),
    confidence: Math.max(base.confidence, typeof ai.confidence === 'number' && Number.isFinite(ai.confidence) ? ai.confidence : 0),
    warnings: dedupe([...base.warnings, ...(ai.warnings ?? [])]),
    rawSections,
  };
}

/**
 * Слова, которые встречаются в шапке резюме и в служебных подписях, но ФИО не
 * являются. Нужны, чтобы отличить реальное имя от подписи вида «Кандидат» или
 * от введённого наугад текста.
 */
const NOT_NAME_WORDS = new Set([
  'резюме',
  'кандидат',
  'кандидаты',
  'cv',
  'curriculum',
  'vitae',
  'анкета',
  'портфолио',
  'не',
  'указано',
  'указан',
  'нет',
  'данных',
  'без',
  'имени',
  'фио',
  'тест',
  'test',
]);

/**
 * Похоже ли значение на настоящее ФИО.
 *
 * Правило намеренно строгое: служба не должна хранить «вот кандидат кандидатов»
 * как ФИО — в списке кандидатов такое значение выглядит достоверным и путает
 * рекрутера. Допускаем 2–4 слова, каждое — с заглавной буквы (кириллица или
 * латиница, допускается дефис), без цифр, точек, e-mail и служебных слов.
 */
export function looksLikePersonName(value: string | null | undefined): boolean {
  const cleaned = cleanString(value ?? null);
  if (!cleaned || cleaned.length > 80) return false;
  if (/\d|@|\.|_|\/|\\/.test(cleaned)) return false;

  const words = cleaned.split(/\s+/);
  if (words.length < 2 || words.length > 4) return false;

  return words.every((word) => {
    const parts = word.split('-').filter(Boolean);
    if (parts.length === 0) return false;
    return parts.every((part) => {
      if (NOT_NAME_WORDS.has(part.toLowerCase())) return false;
      return /^[А-ЯЁA-Z][а-яёa-z]{1,}$/.test(part);
    });
  });
}
