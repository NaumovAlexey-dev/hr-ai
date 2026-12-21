import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { CandidateRepository, VacancyRepository } from '../db/repositories.ts';
import { LlmClient, PromptRegistry, createLlmClient } from '../modules/llm/index.ts';
import { childLogger } from '../lib/logger.ts';
import { NotFoundError } from '../domain/types.ts';
import type { CommentAnalysis } from '../domain/types.ts';
import { computeSystemScore } from '../modules/matching/score.ts';
import { extractExperienceYears } from '../modules/matching/text.ts';

const log = childLogger({ module: 'comment-analysis' });

/** Ограничения контекста: комментарий короткий, резюме режем. */
const MAX_COMMENT_CHARS = 4000;
const MAX_RESUME_CHARS = 12_000;
const MAX_ITEMS = 5;

export interface AnalyzeCommentOptions {
  candidateId: string;
  vacancyId: string;
  /** Комментарий рекрутера по итогам собеседования. */
  comment: string;
  /** Кто внёс комментарий — попадает в разбор для прослеживаемости. */
  actor?: { id: string; name: string } | null;
  /** Код шаблона промпта; по умолчанию comment_analysis. */
  promptCode?: string;
}

export interface AnalyzeCommentResult {
  analysis: CommentAnalysis | null;
  provider: string;
  model: string;
  /** Причина, если разобрать не удалось. Балл и решение от этого не зависят. */
  error: string | null;
}

/**
 * Разбор комментария рекрутера по итогам собеседования.
 *
 * Зачем: комментарий — главный вход для итогового решения, но свободный текст
 * нельзя использовать в расчёте напрямую. Модель приводит его к структуре:
 * что подтвердилось, что опровергнуто, какие риски и что осталось проверить.
 *
 * **Что этот разбор НЕ делает: он не меняет балл.** Осознанное решение: если
 * итог начнёт зависеть от формулировки свободного текста, рекомендация станет
 * невоспроизводимой, а протокол — необъяснимым. Разбор даёт рекрутеру полную
 * картину, решение остаётся за человеком.
 */
export class CommentAnalysisService {
  private readonly db: Kysely<Database>;
  private readonly candidates: CandidateRepository;
  private readonly vacancies: VacancyRepository;
  private readonly prompts: PromptRegistry;
  private llm: LlmClient | null;

  constructor(db: Kysely<Database>, llm?: LlmClient) {
    this.db = db;
    this.candidates = new CandidateRepository(db);
    this.vacancies = new VacancyRepository(db);
    this.prompts = new PromptRegistry(db);
    this.llm = llm ?? null;
  }

  /** Клиент создаётся лениво: ошибка конфигурации не должна ломать создание сервиса. */
  private client(): LlmClient {
    if (!this.llm) this.llm = createLlmClient({ db: this.db });
    return this.llm;
  }

  async analyze(options: AnalyzeCommentOptions): Promise<AnalyzeCommentResult> {
    const comment = (options.comment ?? '').trim();
    const candidate = await this.candidates.findById(options.candidateId);
    if (!candidate) throw new NotFoundError('candidate', options.candidateId);
    const vacancy = await this.vacancies.findById(options.vacancyId);
    if (!vacancy) throw new NotFoundError('vacancy', options.vacancyId);

    // Пустой комментарий разбирать нечего: возвращаем пустую структуру, а не
    // вызываем модель впустую.
    if (comment.length < 10) {
      return {
        analysis: this.emptyAnalysis(options.actor?.name ?? null, 'Комментарий пуст или слишком короткий для разбора'),
        provider: this.safeProviderName(),
        model: this.safeProviderModel(),
        error: null,
      };
    }

    const resumeText = await this.candidates.resumeText(options.candidateId);
    const requirements = vacancy.requirements ?? [];
    const experienceYears = candidate.experienceYears ?? extractExperienceYears(resumeText).years;

    // Передаём картину по резюме: без неё модель не увидит расхождений
    // «в резюме было — на встрече не подтвердилось», а это главная ценность.
    const score = computeSystemScore({ requirements, resumeText, experienceYears, config: vacancy.scoring });
    const resumePicture = score.evaluations.map((evaluation) => ({
      requirement: evaluation.requirement.text,
      critical: evaluation.requirement.critical,
      confirmedByResume: evaluation.covered,
      evidence: evaluation.evidence,
    }));

    try {
      const rendered = await this.prompts.render(
        options.promptCode ?? 'comment_analysis',
        {
          comment: comment.slice(0, MAX_COMMENT_CHARS),
          requirements: JSON.stringify(
            requirements.map((requirement) => ({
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
              experienceYears,
              education: candidate.education,
              skills: (candidate.skills ?? []).map((skill) => skill.name),
              требованияПоРезюме: resumePicture,
            },
            null,
            1,
          ),
          resumeText: resumeText.slice(0, MAX_RESUME_CHARS),
        },
        { strict: false },
      );

      const client = this.client();
      const { data, response } = await client.completeJson<Record<string, unknown>>(
        'comment_analysis',
        { messages: [{ role: 'user', content: rendered.text }], json: true },
        {
          candidateId: options.candidateId,
          vacancyId: options.vacancyId,
          promptTemplateId: rendered.templateId,
          promptTemplateVersion: rendered.version,
        },
      );

      const analysis: CommentAnalysis = {
        confirmed: this.stringList(data.confirmed),
        refuted: this.stringList(data.refuted),
        risks: this.stringList(data.risks),
        toVerify: this.stringList(data.toVerify),
        contradictions: this.stringList(data.contradictions),
        summary: typeof data.summary === 'string' ? data.summary.trim().slice(0, 1000) : null,
        model: `${response.provider}:${response.model}`,
        analyzedBy: options.actor?.name ?? null,
        createdAt: new Date().toISOString(),
      };

      log.info(
        {
          candidateId: options.candidateId,
          vacancyId: options.vacancyId,
          confirmed: analysis.confirmed.length,
          refuted: analysis.refuted.length,
          risks: analysis.risks.length,
          provider: response.provider,
        },
        'комментарий рекрутера разобран',
      );

      return { analysis, provider: response.provider, model: response.model, error: null };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(
        { candidateId: options.candidateId, message: message.slice(0, 300) },
        'не удалось разобрать комментарий рекрутера',
      );
      // Сбой модели не должен мешать вносить комментарий и принимать решение:
      // комментарий остаётся как есть, причина видна в интерфейсе.
      return {
        analysis: this.emptyAnalysis(options.actor?.name ?? null, `Разбор недоступен: ${message}`),
        provider: this.safeProviderName(),
        model: this.safeProviderModel(),
        error: message,
      };
    }
  }

  /** Пустой разбор с пояснением: интерфейс показывает причину, а не пустоту. */
  private emptyAnalysis(analyzedBy: string | null, note: string): CommentAnalysis {
    return {
      confirmed: [],
      refuted: [],
      risks: [],
      toVerify: [],
      contradictions: [],
      summary: note,
      model: null,
      analyzedBy,
      createdAt: new Date().toISOString(),
    };
  }

  /** Приводит поле ответа модели к списку строк с ограничением длины. */
  private stringList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item.length <= 500)
      .slice(0, MAX_ITEMS);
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
}
