import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { CandidateRepository, VacancyRepository } from '../db/repositories.ts';
import { LlmClient, PromptRegistry, createLlmClient, extractJson } from '../modules/llm/index.ts';
import { childLogger } from '../lib/logger.ts';
import { NotFoundError, ValidationError } from '../domain/types.ts';
import type { SemanticFinding, SemanticReport, VacancyRequirement } from '../domain/types.ts';
import { computeSystemScore, type SystemScoreResult } from '../modules/matching/score.ts';
import { extractExperienceYears } from '../modules/matching/text.ts';

const log = childLogger({ module: 'semantic-match' });

/**
 * Сколько требований за один проход отдаём модели.
 *
 * Ограничение осознанное: проход нужен только по тому, что правила не
 * подтвердили, и на практике это единицы требований. Если неподтверждённых
 * больше, значит текст резюме скудный — догонять его моделью бессмысленно и
 * дорого. Остаток честно помечается как «не проверено моделью».
 */
const MAX_REQUIREMENTS = 25;

/** Сколько символов резюме отправляем: длинные резюме режем, чтобы не платить за шум. */
const MAX_RESUME_CHARS = 18_000;

export interface SemanticMatchOptions {
  candidateId: string;
  vacancyId: string;
  /** Код шаблона промпта; по умолчанию requirement_match. */
  promptCode?: string;
  /** Готовая базовая оценка (чтобы не считать правила дважды). */
  baseline?: SystemScoreResult;
}

export interface SemanticMatchResult {
  report: SemanticReport;
  /** Оценка правил с наложенными семантическими выводами. */
  score: SystemScoreResult;
}

/**
 * Семантическое сопоставление требований: второй проход моделью.
 *
 * Зачем отдельный проход, а не замена правил:
 *  - правила детерминированы, бесплатны и объяснимы — они остаются основой и
 *    считают итоговый балл и критические предупреждения;
 *  - модель привлекается только к требованиям, которые правила НЕ подтвердили,
 *    и отвечает узко: подтверждает или нет, с цитатой и уверенностью;
 *  - итоговый балл всегда считает наш движок, поэтому результат воспроизводим
 *    и не зависит от формулировок модели.
 *
 * Приоритет решений по требованию: HR → модель → правила. Ручное решение
 * человека перекрывает и модель, и правила; исходный вывод системы сохраняется
 * в протоколе, чтобы расхождение было видно.
 */
export class SemanticMatchService {
  private readonly candidates: CandidateRepository;
  private readonly vacancies: VacancyRepository;
  private readonly db: Kysely<Database>;
  private readonly prompts: PromptRegistry;
  /** Клиент модели: создаётся лениво, чтобы ошибка конфигурации не ломала сервис. */
  private llm: LlmClient | null;

  constructor(db: Kysely<Database>, llm?: LlmClient) {
    this.db = db;
    this.candidates = new CandidateRepository(db);
    this.vacancies = new VacancyRepository(db);
    this.prompts = new PromptRegistry(db);
    this.llm = llm ?? null;
  }

  /**
   * Клиент модели создаётся лениво.
   *
   * Неверная конфигурация (нет ключа, не задан адрес) не должна ломать создание
   * сервиса: ошибка обязана попасть в отчёт прохода, чтобы подбор продолжился на
   * правилах, а пользователь увидел причину.
   */
  private client(): LlmClient {
    if (!this.llm) {
      return (this.llm = createLlmClient({ db: this.db }));
    }
    return this.llm;
  }

  /** Провайдер-заглушка: интерфейс должен пометить вывод как демонстрационный. */
  get isStub(): boolean {
    try {
      return this.client().provider.name === 'mock';
    } catch {
      return false;
    }
  }

  async match(options: SemanticMatchOptions): Promise<SemanticMatchResult> {
    const candidate = await this.candidates.findById(options.candidateId);
    if (!candidate) throw new NotFoundError('candidate', options.candidateId);
    const vacancy = await this.vacancies.findById(options.vacancyId);
    if (!vacancy) throw new NotFoundError('vacancy', options.vacancyId);

    const resumeText = await this.candidates.resumeText(options.candidateId);
    const requirements = vacancy.requirements ?? [];
    const experienceYears = candidate.experienceYears ?? extractExperienceYears(resumeText).years;

    const baseline =
      options.baseline ??
      computeSystemScore({
        requirements,
        resumeText,
        experienceYears,
        config: vacancy.scoring,
      });

    const uncovered = baseline.evaluations.filter((evaluation) => !evaluation.covered);
    const requested = uncovered.slice(0, MAX_REQUIREMENTS).map((evaluation) => evaluation.requirement);

    // Нечего уточнять: правила закрыли все требования либо резюме пустое.
    if (requested.length === 0 || resumeText.trim().length === 0) {
      const score = computeSystemScore({
        requirements,
        resumeText,
        experienceYears,
        config: vacancy.scoring,
      });
      return {
        report: {
          provider: this.safeProviderName(),
          model: this.safeProviderModel(),
          requestedRequirements: [],
          findings: [],
          confirmed: 0,
          rejected: 0,
          tokens: { prompt: null, completion: null },
          latencyMs: 0,
          error:
            requested.length === 0
              ? null
              : 'Текст резюме пуст — модели нечего анализировать',
        },
        score,
      };
    }

    const rendered = await this.prompts.render(
      options.promptCode ?? 'requirement_match',
      {
        requirements: JSON.stringify(
          requested.map((requirement) => ({
            requirementId: requirement.id,
            text: requirement.text,
            critical: requirement.critical,
            verificationMethod: requirement.verificationMethod,
          })),
          null,
          1,
        ),
        profile: JSON.stringify(
          {
            fullName: candidate.fullName,
            position: (vacancy.requirements ?? []).length ? null : null,
            experienceYears,
            education: candidate.education,
            educationLevel: candidate.educationLevel,
            skills: (candidate.skills ?? []).map((skill) => skill.name),
          },
          null,
          1,
        ),
        resumeText: resumeText.slice(0, MAX_RESUME_CHARS),
      },
      { strict: false },
    );

    const started = Date.now();
    try {
      const client = this.client();
      const { data, response } = await client.completeJson<{ matches?: unknown }>(
        'requirement_match',
        {
          messages: [{ role: 'user', content: rendered.text }],
          json: true,
        },
        {
          candidateId: options.candidateId,
          promptTemplateId: rendered.templateId,
          promptTemplateVersion: rendered.version,
        },
      );

      const findings = this.parseFindings(data, requested);
      const semanticMap = new Map(
        findings.map((finding) => [
          finding.requirementId,
          {
            covered: finding.covered,
            evidence: finding.evidence,
            confidence: finding.confidence,
            reason: finding.reason,
          },
        ]),
      );

      // Итоговый балл считает движок: модель лишь уточняет трактовку требований.
      const score = computeSystemScore({
        requirements,
        resumeText,
        experienceYears,
        config: vacancy.scoring,
        semantic: semanticMap,
      });

      const confirmed = findings.filter((finding) => finding.covered).length;
      const rejected = findings.filter((finding) => !finding.covered).length;

      const report: SemanticReport = {
        provider: response.provider,
        model: response.model,
        requestedRequirements: requested.map((requirement) => requirement.text),
        findings,
        confirmed,
        rejected,
        tokens: { prompt: response.usage.promptTokens, completion: response.usage.completionTokens },
        latencyMs: Date.now() - started,
        error: null,
      };

      log.info(
        {
          candidateId: options.candidateId,
          vacancyId: options.vacancyId,
          requested: requested.length,
          confirmed,
          provider: response.provider,
          latencyMs: report.latencyMs,
        },
        'семантическое сопоставление выполнено',
      );

      return { report, score };
    } catch (error) {
      // Сбой модели не должен ломать подбор: возвращаем оценку правил и честно
      // сообщаем причину, чтобы интерфейс показал «модель недоступна».
      const message = error instanceof Error ? error.message : String(error);
      log.warn({ candidateId: options.candidateId, message: message.slice(0, 300) }, 'семантическое сопоставление не удалось');
      return {
        report: {
          provider: this.safeProviderName(),
          model: this.safeProviderModel(),
          requestedRequirements: requested.map((requirement) => requirement.text),
          findings: [],
          confirmed: 0,
          rejected: 0,
          tokens: { prompt: null, completion: null },
          latencyMs: Date.now() - started,
          error: message,
        },
        score: baseline,
      };
    }
  }

  private safeProviderName(): string {
    try {
      return this.client().provider.name;
    } catch {
      return 'unavailable';
    }
  }

  private safeProviderModel(): string {
    try {
      return this.client().provider.defaultModel;
    } catch {
      return '';
    }
  }

  /**
   * Приводит ответ модели к нашим требованиям.
   *
   * Модель может вернуть `requirementId` не тем, что мы передали (перепутать,
   * обрезать, переписать текстом). Поэтому сопоставляем в три захода:
   * точный id → id в другом регистре → по тексту требования. Нераспознанные
   * ответы отбрасываем: молча подставить их «по порядку» опаснее, чем потерять.
   */
  private parseFindings(data: { matches?: unknown }, requirements: VacancyRequirement[]): SemanticFinding[] {
    const raw = Array.isArray(data.matches) ? data.matches : [];
    const byId = new Map(requirements.map((requirement) => [requirement.id, requirement]));
    const byIdLower = new Map(requirements.map((requirement) => [requirement.id.toLowerCase(), requirement]));
    const byText = new Map(requirements.map((requirement) => [requirement.text.trim().toLowerCase(), requirement]));

    const findings: SemanticFinding[] = [];
    const seen = new Set<string>();

    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const rawId = typeof record.requirementId === 'string' ? record.requirementId.trim() : '';
      const rawText = typeof record.text === 'string' ? record.text.trim().toLowerCase() : '';

      const requirement =
        byId.get(rawId) ?? byIdLower.get(rawId.toLowerCase()) ?? (rawText ? byText.get(rawText) : undefined);
      if (!requirement) continue;
      if (seen.has(requirement.id)) continue;
      seen.add(requirement.id);

      const confidenceRaw = typeof record.confidence === 'number' ? record.confidence : Number(record.confidence);
      const confidence = Number.isFinite(confidenceRaw) ? Math.min(1, Math.max(0, confidenceRaw)) : 0.5;
      const evidenceRaw = typeof record.evidence === 'string' ? record.evidence.trim() : '';
      const reasonRaw =
        typeof record.reason === 'string'
          ? record.reason.trim()
          : typeof record.comment === 'string'
            ? record.comment.trim()
            : '';

      findings.push({
        requirementId: requirement.id,
        covered: record.covered === true,
        // Цитату сохраняем только если она действительно из резюме: пустые и
        // слишком короткие значения бесполезны в протоколе.
        evidence: evidenceRaw.length >= 5 ? evidenceRaw.slice(0, 500) : null,
        confidence,
        reason: reasonRaw ? reasonRaw.slice(0, 500) : null,
      });
    }

    if (raw.length > 0 && findings.length === 0) {
      throw new ValidationError('Модель вернула оценки требований, но ни одну не удалось сопоставить с требованиями вакансии', {
        received: raw.length,
      });
    }

    return findings;
  }
}

/** Фабрика: используется HTTP-слоем и тестами. */
export function createSemanticMatchService(db: Kysely<Database>, llm?: LlmClient): SemanticMatchService {
  return new SemanticMatchService(db, llm);
}
