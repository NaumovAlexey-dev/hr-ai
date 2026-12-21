import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { VacancyRepository } from '../db/repositories.ts';
import { DEFAULT_SCORING, NotFoundError, VERIFICATION_METHODS, type ScoringConfig, type Vacancy } from '../domain/types.ts';

/**
 * Разбор «сырых» требований вакансии, введённых HR списком.
 *
 * Зачем это нужно (и почему не отдаём в LLM): HR вводит требование строкой
 * «Опыт от 3 лет», и системе нужно два машинных признака — критичность и способ
 * проверки. Детерминированные правила здесь лучше модели: они мгновенны,
 * бесплатны, воспроизводимы и их результат HR тут же правит руками в UI.
 * LLM подключается только там, где правила не справляются (см. модуль llm).
 */

export interface RequirementDraft {
  text: string;
  critical: boolean;
  verificationMethod: string;
  /** На чём основано решение — показывается HR в UI. */
  rationale: string;
}

/** Слова-маркеры обязательности. */
const CRITICAL_MARKERS = [
  /обязательн/i,
  /критичн/i,
  /must[\s-]?have/i,
  /не менее/i,
  /от\s+\d+\s*(?:год|года|лет)/i,
  /высшее|среднее\s+профессиональное|специалитет|магистратур/i,
  /допуск/i,
  /требуется/i,
];

/** Слова-маркеры желательности. */
const OPTIONAL_MARKERS = [/желательн/i, /будет\s+плюсом/i, /nice[\s-]?to[\s-]?have/i, /приветствуется/i, /опционально/i, /плюсом/i];

export function guessVerificationMethod(text: string): { method: string; rationale: string } {
  const t = text.toLowerCase();
  if (/образован|диплом|специалитет|магистратур|бакалавр|аттестат|допуск|сертификат|удостоверен/.test(t)) {
    return { method: 'Диплом/документ об образовании', rationale: 'требование подтверждается документом' };
  }
  if (/тест|задани|практик|портфолио|кейс/.test(t)) {
    return { method: 'Резюме + тестовое задание', rationale: 'навык проверяется практикой' };
  }
  if (/схем|чертеж|техническ|техпроцесс|ескд|гост|оборудован|станци|программ|cad|solidworks|компас|technologics|спрут/.test(t)) {
    return { method: 'Резюме + техническое интервью', rationale: 'технический навык требует проверки экспертом' };
  }
  if (/опыт|стаж|лет|год/.test(t)) {
    return { method: 'Резюме + подтверждение на интервью', rationale: 'опыт проверяется по резюме и уточняется на интервью' };
  }
  if (/управлен|проект|команд|руковод|коммуникац|клиент/.test(t)) {
    return { method: 'Резюме + интервью', rationale: 'поведенческий/управленческий навык' };
  }
  return { method: 'Резюме', rationale: 'проверяется по тексту резюме' };
}

export function guessCritical(text: string): { critical: boolean; rationale: string } {
  if (OPTIONAL_MARKERS.some((re) => re.test(text))) {
    return { critical: false, rationale: 'найдено указание на необязательность' };
  }
  if (CRITICAL_MARKERS.some((re) => re.test(text))) {
    return { critical: true, rationale: 'найден маркер обязательности' };
  }
  return { critical: false, rationale: 'по умолчанию — желательное, требует подтверждения HR' };
}

/**
 * Разбор многострочного ввода в черновики требований.
 * Поддерживаются разделители: перевод строки, точка с запятой, нумерованные списки.
 */
export function parseRequirementsRaw(raw: string): RequirementDraft[] {
  const lines = raw
    .split(/[\n;]+/)
    .map((line) => line.replace(/^\s*(?:[-•*–]|\d+[.)])\s*/, '').trim())
    .filter((line) => line.length >= 3);

  return lines.map((line) => {
    const critical = guessCritical(line);
    const method = guessVerificationMethod(line);
    return {
      text: line,
      critical: critical.critical,
      verificationMethod: method.method,
      rationale: `${critical.rationale}; ${method.rationale}`,
    };
  });
}

export const ALLOWED_METHODS = VERIFICATION_METHODS;

export interface CreateVacancyInput {
  title: string;
  department?: string | null;
  description?: string | null;
  company?: string;
  code?: string | null;
  scoring?: Partial<ScoringConfig>;
  requirements?: Array<{ text: string; critical?: boolean; verificationMethod?: string; weight?: number; note?: string | null }>;
  /** Альтернатива: сырой текст требований — сервис разберёт его сам. */
  requirementsRaw?: string;
}

export class VacancyService {
  private readonly repo: VacancyRepository;

  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
    this.repo = new VacancyRepository(db);
  }

  async list(includeArchived = false): Promise<Vacancy[]> {
    return this.repo.listWithRequirements({ includeArchived });
  }

  async get(id: string): Promise<Vacancy> {
    const vacancy = await this.repo.findById(id);
    if (!vacancy) throw new NotFoundError('vacancy', id);
    return vacancy;
  }

  /** Создание вакансии: либо готовые требования, либо разбор сырого текста. */
  async create(input: CreateVacancyInput): Promise<Vacancy> {
    const requirements = input.requirements ?? (input.requirementsRaw ? parseRequirementsRaw(input.requirementsRaw) : []);
    return this.repo.create({
      title: input.title,
      department: input.department ?? null,
      description: input.description ?? null,
      company: input.company,
      code: input.code ?? null,
      scoring: { ...DEFAULT_SCORING, ...(input.scoring ?? {}) },
      requirements,
    });
  }

  async update(id: string, patch: Parameters<VacancyRepository['update']>[1]): Promise<Vacancy> {
    return this.repo.update(id, patch);
  }

  async replaceRequirements(
    id: string,
    requirements: Array<{ text: string; critical?: boolean; verificationMethod?: string; weight?: number; note?: string | null }>,
  ): Promise<Vacancy> {
    await this.repo.replaceRequirements(id, requirements);
    const vacancy = await this.repo.findById(id);
    if (!vacancy) throw new Error('Вакансия не найдена после обновления требований');
    return vacancy;
  }

  async remove(id: string): Promise<void> {
    await this.repo.remove(id);
  }
}
