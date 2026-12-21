import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { CandidateRepository, InterviewQuestionRepository, VacancyRepository } from '../db/repositories.ts';
import { LlmClient, PromptRegistry, createLlmClient, extractJson } from '../modules/llm/index.ts';
import { childLogger } from '../lib/logger.ts';
import { NotFoundError, ValidationError } from '../domain/types.ts';
import type { VacancyRequirement } from '../domain/types.ts';
import { computeSystemScore } from '../modules/matching/score.ts';
import { extractExperienceYears } from '../modules/matching/text.ts';

const log = childLogger({ module: 'interview-questions' });

/** Сколько требований за один проход отдаём модели. */
const MAX_REQUIREMENTS = 15;
/** Ограничение текста резюме: вопросы не должны оплачиваться за счёт шума. */
const MAX_RESUME_CHARS = 12_000;

export interface InterviewQuestion {
  requirementId: string;
  requirementText: string;
  critical: boolean;
  verificationMethod: string;
  question: string;
  /** На что смотреть в ответе. */
  lookFor: string | null;
  /** Какое доказательство принять. */
  proof: string | null;
}

export interface InterviewQuestionsResult {
  /** Требования, по которым вопрос нужен (резюме их не подтвердило). */
  items: InterviewQuestion[];
  provider: string;
  model: string;
  /** true — вопросы взяты из сохранённых, модель не вызывалась. */
  cached: boolean;
  /** Причина, если вопросы сгенерировать не удалось. */
  error: string | null;
  cachedAt: string | null;
}

export interface InterviewQuestionsOptions {
  candidateId: string;
  vacancyId: string;
  /** Код шаблона промпта; по умолчанию interview_questions. */
  promptCode?: string;
  /** true — перегенерировать, даже если вопросы уже сохранены. */
  regenerate?: boolean;
}

/**
 * Проверочные вопросы по требованиям, которые резюме не подтвердило.
 *
 * Зачем отдельный проход: система честно говорит «резюме не подтверждает
 * требование», но не говорит, что с этим делать. Рекрутер идёт на интервью без
 * списка — и либо пропускает важное, либо спрашивает общее «расскажите о себе».
 *
 * Вопросы формулируются под способ проверки требования: для технического
 * интервью — вопрос на практику, для тестового задания — короткое задание, для
 * диплома — уточнение о документе. Итог сохраняется, чтобы список не менялся
 * между генерацией и встречей.
 */
export class InterviewQuestionService {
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

  /** Клиент создаётся лениво: ошибка конфигурации не должна ломать сервис. */
  private client(): LlmClient {
    if (!this.llm) this.llm = createLlmClient({ db: this.db });
    return this.llm;
  }

  async generate(options: InterviewQuestionsOptions): Promise<InterviewQuestionsResult> {
    const candidate = await this.candidates.findById(options.candidateId);
    if (!candidate) throw new NotFoundError('candidate', options.candidateId);
    const vacancy = await this.vacancies.findById(options.vacancyId);
    if (!vacancy) throw new NotFoundError('vacancy', options.vacancyId);

    const resumeText = await this.candidates.resumeText(options.candidateId);
    const requirements = vacancy.requirements ?? [];
    const experienceYears = candidate.experienceYears ?? extractExperienceYears(resumeText).years;

    // Какие требования не подтверждены — определяет тот же движок, что и балл:
    // список вопросов обязан совпадать с тем, что видит HR в карточке.
    const score = computeSystemScore({
      requirements,
      resumeText,
      experienceYears,
      config: vacancy.scoring,
    });
    const uncovered = score.evaluations
      .filter((evaluation) => !evaluation.covered)
      .map((evaluation) => evaluation.requirement)
      .slice(0, MAX_REQUIREMENTS);

    const base = {
      provider: this.safeProviderName(),
      model: this.safeProviderModel(),
      error: null as string | null,
      cachedAt: null as string | null,
    };

    if (uncovered.length === 0) {
      return { ...base, items: [], cached: false };
    }

    // Сначала смотрим сохранённые вопросы: они могли быть сгенерированы раньше,
    // и повторный вызов модели означал бы другой список на ту же встречу.
    const stored = await this.loadStored(options.candidateId, options.vacancyId, uncovered);
    if (stored && !options.regenerate) {
      return { ...base, items: stored.items, cached: true, cachedAt: stored.createdAt };
    }

    if (resumeText.trim().length === 0 && requirements.length === 0) {
      return { ...base, items: [], cached: false };
    }

    try {
      const rendered = await this.prompts.render(
        options.promptCode ?? 'interview_questions',
        {
          requirements: JSON.stringify(
            uncovered.map((requirement) => ({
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

      const client = this.client();
      const { data, response } = await client.completeJson<{ questions?: unknown }>(
        'interview_questions',
        { messages: [{ role: 'user', content: rendered.text }], json: true },
        {
          candidateId: options.candidateId,
          promptTemplateId: rendered.templateId,
          promptTemplateVersion: rendered.version,
        },
      );

      const parsed = this.parseQuestions(data, uncovered);
      if (parsed.length === 0) {
        throw new ValidationError('Модель вернула вопросы, но ни один не удалось сопоставить с требованиями вакансии', {
          received: Array.isArray(data.questions) ? data.questions.length : 0,
        });
      }

      // Сохраняем и отдаём: список должен совпасть при следующем открытии.
      const repository = new InterviewQuestionRepository(this.db);
      await repository.replace(
        options.candidateId,
        options.vacancyId,
        parsed.map((item) => ({
          requirementId: item.requirementId,
          question: item.question,
          lookFor: item.lookFor,
          proof: item.proof,
          verificationMethod: item.verificationMethod,
        })),
        `${response.provider}:${response.model}`,
      );

      log.info(
        { candidateId: options.candidateId, vacancyId: options.vacancyId, count: parsed.length, provider: response.provider },
        'проверочные вопросы сгенерированы',
      );
      return { ...base, provider: response.provider, model: response.model, items: parsed, cached: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(
        { candidateId: options.candidateId, message: message.slice(0, 300) },
        'не удалось сгенерировать проверочные вопросы',
      );
      // Сбой модели не должен мешать работать: остаются сохранённые вопросы.
      const fallback = await this.loadStored(options.candidateId, options.vacancyId, uncovered);
      return {
        ...base,
        items: fallback?.items ?? [],
        cached: Boolean(fallback),
        cachedAt: fallback?.createdAt ?? null,
        error: message,
      };
    }
  }

  /** Сохранённые вопросы по неподтверждённым требованиям. */
  private async loadStored(
    candidateId: string,
    vacancyId: string,
    uncovered: VacancyRequirement[],
  ): Promise<{ items: InterviewQuestion[]; createdAt: string | null } | null> {
    const rows = await this.db
      .selectFrom('interview_questions')
      .selectAll()
      .where('candidate_id', '=', candidateId)
      .where('vacancy_id', '=', vacancyId)
      .execute();
    if (rows.length === 0) return null;

    const byRequirement = new Map(rows.map((row) => [row.requirement_id, row]));
    // Считаем сохранённые вопросы пригодными, только если они покрывают все
    // неподтверждённые требования: иначе список устарел (требования изменились).
    const items: InterviewQuestion[] = [];
    for (const requirement of uncovered) {
      const row = byRequirement.get(requirement.id);
      if (!row) return null;
      items.push({
        requirementId: requirement.id,
        requirementText: requirement.text,
        critical: requirement.critical,
        verificationMethod: requirement.verificationMethod,
        question: row.question,
        lookFor: row.look_for,
        proof: row.proof,
      });
    }
    const latest = rows.reduce((max, row) => (row.created_at > max ? row.created_at : max), rows[0]!.created_at);
    return { items, createdAt: latest };
  }

  /**
   * Приводит ответ модели к требованиям вакансии.
   *
   * Модель может перепутать идентификаторы, поэтому сопоставляем по id, затем по
   * тексту требования. Нераспознанные ответы отбрасываем: подставить их «по
   * порядку» опаснее, чем потерять — вопрос относился бы к другому требованию.
   */
  private parseQuestions(data: { questions?: unknown }, requirements: VacancyRequirement[]): InterviewQuestion[] {
    const raw = Array.isArray(data.questions) ? data.questions : [];
    const byId = new Map(requirements.map((requirement) => [requirement.id, requirement]));
    const byIdLower = new Map(requirements.map((requirement) => [requirement.id.toLowerCase(), requirement]));
    const byText = new Map(requirements.map((requirement) => [requirement.text.trim().toLowerCase(), requirement]));

    const items: InterviewQuestion[] = [];
    const seen = new Set<string>();

    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      const rawId = typeof record.requirementId === 'string' ? record.requirementId.trim() : '';
      const rawText = typeof record.text === 'string' ? record.text.trim().toLowerCase() : '';
      const question = typeof record.question === 'string' ? record.question.trim() : '';
      if (question.length < 10) continue;

      const requirement =
        byId.get(rawId) ?? byIdLower.get(rawId.toLowerCase()) ?? (rawText ? byText.get(rawText) : undefined);
      if (!requirement || seen.has(requirement.id)) continue;
      seen.add(requirement.id);

      const lookFor = typeof record.lookFor === 'string' ? record.lookFor.trim().slice(0, 500) : null;
      const proof = typeof record.proof === 'string' ? record.proof.trim().slice(0, 500) : null;

      items.push({
        requirementId: requirement.id,
        requirementText: requirement.text,
        critical: requirement.critical,
        verificationMethod: requirement.verificationMethod,
        question: question.slice(0, 1000),
        lookFor,
        proof,
      });
    }

    return items;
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
