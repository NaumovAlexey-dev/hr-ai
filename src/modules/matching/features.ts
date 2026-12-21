import type { Candidate, Vacancy } from '../../domain/types.ts';

/**
 * Признаки для модели ранжирования.
 *
 * Здесь собрано всё, что система умеет посчитать о паре «кандидат × вакансия» в
 * числовом виде. Модель объявляет, какие из них ей нужны; отсутствующие
 * подставляются нулём.
 *
 * Чего сознательно нет:
 *  - **возраст** — не признак пригодности, его использование в отборе
 *    дискриминационно и юридически рискованно;
 *  - **пол, семейное положение, гражданство** — по той же причине;
 *  - **ФИО и контакты** — не относятся к требованиям вакансии.
 *
 * Эти признаки не «забыты»: их отсутствие зафиксировано в тесте, чтобы никто не
 * добавил их позже по неосторожности.
 */

/** Значения признаков по именам. Имя — стабильный ключ, на него ссылается артефакт модели. */
export type FeatureVector = Record<string, number>;

export interface FeatureInput {
  candidate: Candidate;
  vacancy: Vacancy;
  /** Оценка правила после решений специалиста, 0..100. */
  reviewScore: number;
  /** Сколько требований вакансии всего (0 — модель работает без них). */
  requirementsCount: number;
}

/** Уровни образования по возрастанию: чем выше, тем больше значение признака. */
const EDUCATION_LEVELS: Array<{ pattern: RegExp; value: number }> = [
  { pattern: /неоконченн/i, value: 0.33 },
  { pattern: /среднее\s+профессиональн|среднее\s+специальн|техникум|колледж/i, value: 0.5 },
  { pattern: /среднее/i, value: 0.5 },
  { pattern: /высшее/i, value: 1 },
];

/** Образование в числовом виде: 0 — не указано. */
function educationValue(candidate: Candidate): number {
  const raw = `${candidate.educationLevel ?? ''} ${candidate.education ?? ''}`.trim();
  if (!raw) return 0;
  // Порядок важен: «неоконченное высшее» должно сработать раньше «высшее».
  for (const level of EDUCATION_LEVELS) {
    if (level.pattern.test(raw)) return level.value;
  }
  return 0;
}

/**
 * Совпадение должности кандидата с названием вакансии.
 *
 * В профиле кандидата отдельного поля «должность» нет — она приходит из разбора
 * резюме и лежит в `experienceText` вместе с местами работы. Поэтому меряем по
 * этому тексту: доля значимых слов названия вакансии, найденных в описании
 * опыта. Это прокси, и он назван прокси в описании признака, а не выдаётся за
 * точное совпадение должности.
 *
 * Заменять проверку семантикой здесь нельзя: модель должна оставаться
 * объяснимой, а «модель сказала» — не объяснение.
 */
function positionMatch(candidate: Candidate, vacancy: Vacancy): number {
  const position = `${candidate.experienceText ?? ''}`.toLowerCase();
  const title = vacancy.title.toLowerCase();
  if (!position || !title) return 0;

  const words = title
    .split(/[^a-zа-яё0-9]+/i)
    .map((word) => word.trim())
    .filter((word) => word.length >= 4);
  if (words.length === 0) return 0;

  const hits = words.filter((word) => position.includes(word.slice(0, Math.max(4, word.length - 2)))).length;
  return Math.round((hits / words.length) * 1000) / 1000;
}

/**
 * Вектор признаков для пары.
 *
 * Имена намеренно совпадают с теми, что использовались в исследовании
 * (`requirement_coverage`, `position_match`, `skills_count`, `experience_years`,
 * `education_level`, `skills_filled`). Признаки исследования, которых в системе
 * нет — `profession_code`, `salary_match`, `region` — не вычисляются: модель,
 * которой они нужны, получит ноль и об этом будет сказано в
 * `unavailableFeatures`.
 */
export function extractRankingFeatures(input: FeatureInput): FeatureVector {
  const { candidate, vacancy, reviewScore, requirementsCount } = input;
  const skills = candidate.skills ?? [];

  return {
    /** Покрытие требований по правилу, 0..1. Основной признак и в исследовании. */
    requirement_coverage: Math.max(0, Math.min(100, reviewScore)) / 100,
    position_match: positionMatch(candidate, vacancy),
    skills_filled: skills.length > 0 ? 1 : 0,
    skills_count: skills.length,
    experience_years: Number.isFinite(candidate.experienceYears) ? Math.max(0, candidate.experienceYears ?? 0) : 0,
    education_level: educationValue(candidate),
    requirements_count: requirementsCount,
    has_education: candidate.education ? 1 : 0,
  };
}

/** Имена всех признаков, которые система умеет считать. */
export function knownFeatureNames(): string[] {
  return [
    'requirement_coverage',
    'position_match',
    'skills_filled',
    'skills_count',
    'experience_years',
    'education_level',
    'requirements_count',
    'has_education',
  ];
}
