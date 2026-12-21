import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { getConfig } from '../config/env.ts';
import { JobService, type JobRecord } from './jobService.ts';
import { CandidateService } from './candidateService.ts';
import { MatchingService } from './matchingService.ts';
import type { JobKind } from '../domain/types.ts';
import { childLogger } from '../lib/logger.ts';

/**
 * Фоновый воркер.
 *
 * Работает внутри процесса сервера (отдельный контейнер для очереди здесь не
 * нужен: объём задач — десятки в день). Опрашивает таблицу `jobs`, забирает
 * задачи по одной и выполняет обработчики.
 *
 * Поведение при сбоях:
 *  - ошибка обработчика → задача возвращается в очередь до исчерпания попыток,
 *    затем помечается `failed` с текстом ошибки;
 *  - падение процесса → на старте воркер возвращает в очередь «зависшие»
 *    задачи (`running` дольше `jobTimeoutMs`);
 *  - остановка сервера → цикл завершается, текущая задача доводится до конца
 *    (воркер не «бросает» её на середине, иначе результат будет частичным).
 */

const log = childLogger({ module: 'worker' });

export interface WorkerOptions {
  pollIntervalMs?: number;
  /** Через сколько считать задачу в `running` зависшей. */
  staleAfterMs?: number;
  maxAttempts?: number;
}

export class Worker {
  private readonly db: Kysely<Database>;
  private readonly jobs: JobService;
  private readonly candidates: CandidateService;
  private readonly matching: MatchingService;
  private readonly options: Required<WorkerOptions>;
  private readonly handlers: Record<JobKind, (job: JobRecord) => Promise<Record<string, unknown>>>;

  private running = false;
  private stopped = false;
  private currentJobId: string | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(db: Kysely<Database>, options: WorkerOptions = {}) {
    const config = getConfig();
    this.db = db;
    this.jobs = new JobService(db);
    this.candidates = new CandidateService(db);
    this.matching = new MatchingService(db);
    this.options = {
      pollIntervalMs: options.pollIntervalMs ?? 1000,
      staleAfterMs: options.staleAfterMs ?? 10 * 60 * 1000,
      maxAttempts: options.maxAttempts ?? 3,
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.staleAfterMs !== undefined ? { staleAfterMs: options.staleAfterMs } : {}),
      ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    };

    this.handlers = {
      resume_parse: (job) => this.handleResumeParse(job),
      text_check: (job) => this.handleTextCheck(job),
      match_recompute: (job) => this.handleMatchRecompute(job),
    };

    void config;
  }

  /** Запускает цикл: сначала возвращает зависшие задачи, затем опрашивает очередь. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopped = false;

    const requeued = await this.jobs.requeueStale(this.options.staleAfterMs);
    if (requeued > 0) log.warn({ requeued }, 'задачи, зависшие после сбоя, возвращены в очередь');

    log.info({ pollIntervalMs: this.options.pollIntervalMs, maxAttempts: this.options.maxAttempts }, 'воркер запущен');
    void this.loop();
  }

  /** Останавливает цикл, дожидаясь завершения текущей задачи. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // Ждём до 30 секунд, чтобы текущая задача не осталась «висящей».
    const deadline = Date.now() + 30_000;
    while (this.currentJobId && Date.now() < deadline) {
      await delay(200);
    }
    this.running = false;
    log.info({ pendingJob: this.currentJobId }, 'воркер остановлен');
  }

  /** Обрабатывает одну задачу прямо сейчас (используется в тестах). */
  async runOnce(kinds: JobKind[] = ['resume_parse', 'text_check', 'match_recompute']): Promise<boolean> {
    const job = await this.jobs.claimNext(kinds);
    if (!job) return false;
    await this.execute(job);
    return true;
  }

  /** Сколько задач сейчас в очереди (для метрик). */
  async pendingCount(): Promise<number> {
    const stats = await this.jobs.stats();
    return stats.queued + stats.running;
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      let processed = false;
      try {
        processed = await this.runOnce();
      } catch (error) {
        // Ошибка вне обработчика (например, проблема с БД) не должна убивать цикл.
        log.error({ err: error instanceof Error ? error.message : String(error) }, 'сбой цикла воркера');
      }
      // Если задачи были — сразу берём следующую, без задержки.
      if (!processed) await delay(this.options.pollIntervalMs);
    }
  }

  /** Выполняет задачу, фиксируя прогресс и результат. */
  private async execute(job: JobRecord): Promise<void> {
    this.currentJobId = job.id;
    const startedAt = Date.now();
    try {
      const result = await this.handlers[job.kind](job);
      await this.jobs.complete(job.id, result);
      log.info({ jobId: job.id, kind: job.kind, durationMs: Date.now() - startedAt }, 'задача выполнена');
    } catch (error) {
      await this.jobs.fail(job.id, error, this.options.maxAttempts);
    } finally {
      this.currentJobId = null;
    }
  }

  /**
   * Обработчик разбора резюме: текст → профиль → навыки → проверка текста →
   * (опционально) LLM → пересчёт соответствий по всем вакансиям.
   */
  private async handleResumeParse(job: JobRecord): Promise<Record<string, unknown>> {
    const resumeId = asString(job.payload.resumeId);
    const candidateId = asString(job.payload.candidateId);
    if (!resumeId || !candidateId) {
      throw new Error('В задаче нет resumeId или candidateId — задача повреждена');
    }
    const progress = (stage: string, value: number): Promise<void> => this.jobs.updateStage(job.id, { stage, progress: value });

    await progress('читаем документ', 10);
    const { candidate, parse, skills, enrichment } = await this.candidates.processStoredResume(resumeId, {
      enrich: job.payload.enrich === true,
      resumeText: asString(job.payload.resumeText),
      fullName: asString(job.payload.fullName),
      onStage: (stage, value) => progress(stage, value),
    });

    await progress('считаем соответствие по вакансиям', 90);
    const scores = await this.matching.recomputeAllVacancies(candidateId);

    return {
      candidateId,
      resumeId,
      fullName: candidate.fullName,
      pageCount: parse.pageCount,
      ocrNeeded: parse.ocrNeeded,
      skills: skills.length,
      improvedFields: enrichment?.improvedFields ?? [],
      // Результат ИИ сохраняем в задаче: интерфейс показывает его отдельным
      // блоком («что уточнила модель» + JSON ответа), не делая лишний запрос.
      enrichment,
      vacanciesScored: scores.size,
    };
  }

  private async handleTextCheck(job: JobRecord): Promise<Record<string, unknown>> {
    const candidateId = asString(job.payload.candidateId);
    if (!candidateId) throw new Error('В задаче нет candidateId');
    await this.jobs.updateStage(job.id, { stage: 'проверяем текст', progress: 30 });
    const check = await this.matching.runTextCheck(candidateId);
    await this.jobs.updateStage(job.id, { stage: 'готово', progress: 100 });
    return { candidateId, percent: check.percent, verdict: check.verdict, engine: check.engine };
  }

  private async handleMatchRecompute(job: JobRecord): Promise<Record<string, unknown>> {
    const candidateId = asString(job.payload.candidateId);
    if (!candidateId) throw new Error('В задаче нет candidateId');
    await this.jobs.updateStage(job.id, { stage: 'пересчитываем соответствие', progress: 30 });
    const scores = await this.matching.recomputeAllVacancies(candidateId);
    return { candidateId, vacanciesScored: scores.size };
  }
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
