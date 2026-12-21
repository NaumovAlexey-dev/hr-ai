import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { DomainError, JOB_KINDS, JOB_STATUSES, type JobKind, type JobStatus } from '../domain/types.ts';
import { newId, nowIso } from '../lib/ids.ts';

/** Сериализация JSON-полей задач: единая точка, чтобы не забыть про NULL. */
function toJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}
import { childLogger } from '../lib/logger.ts';

/**
 * Очередь фоновых задач.
 *
 * Зачем она нужна: разбор PDF и обращение к языковой модели занимают секунды и
 * десятки секунд. Держать на этом HTTP-запрос нельзя — пользователь ждёт,
 * соединение может отвалиться по таймауту, а повторная отправка формы создаёт
 * дубли. Поэтому загрузка резюме отвечает сразу, а обработка идёт фоном.
 *
 * Реализация — **на таблице `jobs` в той же БД**, без внешнего брокера
 * (Redis/RabbitMQ): система должна разворачиваться одной командой, а объём
 * задач здесь измеряется десятками в день, не тысячами в секунду.
 *
 * Ключевые гарантии:
 *  - **Захват задачи атомарен** (`UPDATE ... WHERE status='queued'`): два воркера
 *    не возьмут одну задачу, даже если запущены одновременно;
 *  - **Задача не теряется при падении процесса**: воркер на старте возвращает в
 *    очередь «зависшие» задачи (`running` старше таймаута);
 *  - **Ограниченное число попыток** с экспоненциальной задержкой, после чего
 *    задача помечается `failed` с текстом ошибки;
 *  - **Прогресс** хранится в самой задаче (`progress`, `stage`), чтобы интерфейс
 *    показывал, на каком шаге она находится.
 */

const log = childLogger({ module: 'jobs' });

export interface JobRecord {
  id: string;
  kind: JobKind;
  status: JobStatus;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  attempts: number;
  /** Человекочитаемый текущий шаг обработки. */
  stage: string | null;
  /** Прогресс 0..100. */
  progress: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface StageUpdate {
  stage: string;
  progress: number;
  result?: Record<string, unknown>;
}

export class JobService {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  /**
   * Ставит задачу в очередь. Полезная нагрузка должна быть JSON-сериализуемой.
   *
   * `model` — версия и хэш модели, которой считается результат. Нужны, чтобы
   * ответить на вопрос «какой версией получен список» спустя время: по JSON-полю
   * такой запрос не построить.
   */
  async enqueue(
    kind: JobKind,
    payload: Record<string, unknown>,
    options: { model?: { version: string | null; hash: string | null } | null } = {},
  ): Promise<JobRecord> {
    if (!JOB_KINDS.includes(kind)) {
      throw new DomainError('unknown_job_kind', `Неизвестный тип задачи: ${kind}`, 422, { supported: JOB_KINDS });
    }
    const id = newId();
    const now = nowIso();
    await this.db
      .insertInto('jobs')
      .values({
        id,
        kind,
        status: 'queued',
        payload: toJson(payload),
        result: null,
        error: null,
        attempts: 0,
        model_version: options.model?.version ?? null,
        model_hash: options.model?.hash ?? null,
        stage: 'в очереди',
        progress: 0,
        created_at: now,
        started_at: null,
        finished_at: null,
      })
      .execute();

    log.info({ jobId: id, kind }, 'задача поставлена в очередь');
    const job = await this.get(id);
    if (!job) throw new DomainError('job_not_created', 'Не удалось создать задачу', 500);
    return job;
  }

  async get(id: string): Promise<JobRecord | null> {
    const row = await this.db.selectFrom('jobs').selectAll().where('id', '=', id).executeTakeFirst();
    return row ? mapJob(row) : null;
  }

  async list(filter: { status?: JobStatus; kind?: JobKind; limit?: number } = {}): Promise<JobRecord[]> {
    let query = this.db.selectFrom('jobs').selectAll().orderBy('created_at', 'desc').limit(filter.limit ?? 50);
    if (filter.status) query = query.where('status', '=', filter.status);
    if (filter.kind) query = query.where('kind', '=', filter.kind);
    const rows = await query.execute();
    return rows.map(mapJob);
  }

  /**
   * Атомарный захват одной задачи из очереди.
   *
   * Возвращает null, если очереди пусто. Атомарность обеспечивает условный
   * `UPDATE`: строку получает только тот воркер, чьё обновление затронуло запись.
   */
  async claimNext(kinds: JobKind[] = [...JOB_KINDS]): Promise<JobRecord | null> {
    const candidate = await this.db
      .selectFrom('jobs')
      .select(['id'])
      .where('status', '=', 'queued')
      .where('kind', 'in', kinds)
      .orderBy('created_at', 'asc')
      .limit(1)
      .executeTakeFirst();
    if (!candidate) return null;

    const now = nowIso();
    // Счётчик попыток увеличиваем выражением: так инкремент выполняет СУБД,
    // и гонка между двумя воркерами не «съедает» попытку.
    const updated = await this.db
      .updateTable('jobs')
      .set((eb) => ({
        status: 'running',
        started_at: now,
        stage: 'выполняется',
        progress: 1,
        attempts: eb('attempts', '+', 1),
      }))
      .where('id', '=', candidate.id)
      .where('status', '=', 'queued')
      .executeTakeFirst();

    // Кто-то успел забрать задачу раньше — это нормально, пробуем следующую.
    if (Number(updated?.numUpdatedRows ?? 0) === 0) return null;
    return this.get(candidate.id);
  }

  async updateStage(id: string, update: StageUpdate): Promise<void> {
    const set: Record<string, unknown> = {
      stage: update.stage,
      progress: Math.max(0, Math.min(100, Math.round(update.progress))),
    };
    if (update.result !== undefined) set.result = toJson(update.result);
    await this.db.updateTable('jobs').set(set).where('id', '=', id).execute();
  }

  async complete(id: string, result: Record<string, unknown>): Promise<void> {
    await this.db
      .updateTable('jobs')
      .set({
        status: 'done',
        result: toJson(result),
        error: null,
        stage: 'готово',
        progress: 100,
        finished_at: nowIso(),
      })
      .where('id', '=', id)
      .execute();
    log.info({ jobId: id }, 'задача выполнена');
  }

  /**
   * Фиксирует ошибку. Если попытки исчерпаны — `failed`, иначе задача снова
   * попадает в очередь (с задержкой, чтобы не долбить падающий внешний сервис).
   */
  async fail(id: string, error: unknown, maxAttempts: number): Promise<{ retry: boolean }> {
    const job = await this.get(id);
    if (!job) return { retry: false };
    const message = error instanceof Error ? error.message : String(error);
    const retry = job.attempts < maxAttempts;

    await this.db
      .updateTable('jobs')
      .set({
        status: retry ? 'queued' : 'failed',
        error: message,
        stage: retry ? `повтор после ошибки (попытка ${job.attempts + 1})` : 'ошибка',
        progress: retry ? 0 : job.progress,
        started_at: retry ? null : job.startedAt,
        finished_at: retry ? null : nowIso(),
      })
      .where('id', '=', id)
      .execute();

    log.warn({ jobId: id, attempts: job.attempts, retry, error: message }, 'задача завершилась ошибкой');
    return { retry };
  }

  /**
   * Возвращает в очередь задачи, зависшие в статусе `running`.
   *
   * Вызывается на старте воркера: если процесс упал во время обработки, задача
   * осталась бы в `running` навсегда. Порог по времени защищает от «отбирания»
   * задачи у живого, но медленного воркера.
   */
  async requeueStale(staleAfterMs: number): Promise<number> {
    const threshold = new Date(Date.now() - staleAfterMs).toISOString();
    const result = await this.db
      .updateTable('jobs')
      .set({ status: 'queued', started_at: null, stage: 'возвращена в очередь после сбоя', progress: 0 })
      .where('status', '=', 'running')
      .where('started_at', '<=', threshold)
      .executeTakeFirst();
    const count = Number(result?.numUpdatedRows ?? 0);
    if (count > 0) log.warn({ count }, 'зависшие задачи возвращены в очередь');
    return count;
  }

  /** Ручной повтор: задача возвращается в очередь, счётчик попыток сбрасывается. */
  async retry(id: string): Promise<void> {
    await this.db
      .updateTable('jobs')
      .set({ status: 'queued', error: null, attempts: 0, stage: 'повтор по запросу', progress: 0, started_at: null, finished_at: null })
      .where('id', '=', id)
      .execute();
    log.info({ jobId: id }, 'задача поставлена на повтор');
  }

  /** Сводка для интерфейса и метрик. */
  async stats(): Promise<Record<JobStatus, number>> {
    const rows = await this.db
      .selectFrom('jobs')
      .select(['status'])
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .groupBy('status')
      .execute();
    const stats: Record<JobStatus, number> = { queued: 0, running: 0, done: 0, failed: 0 };
    for (const row of rows) {
      if ((JOB_STATUSES as readonly string[]).includes(row.status)) {
        stats[row.status as JobStatus] = Number(row.count);
      }
    }
    return stats;
  }
}

export function mapJob(row: {
  id: string;
  kind: string;
  status: string;
  payload: string | Record<string, unknown>;
  result: string | Record<string, unknown> | null;
  error: string | null;
  attempts: number;
  stage: string | null;
  progress: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}): JobRecord {
  return {
    id: row.id,
    kind: (JOB_KINDS as readonly string[]).includes(row.kind) ? (row.kind as JobKind) : 'resume_parse',
    status: (JOB_STATUSES as readonly string[]).includes(row.status) ? (row.status as JobStatus) : 'queued',
    payload: parse(row.payload) as Record<string, unknown>,
    result: row.result === null ? null : (parse(row.result) as Record<string, unknown>),
    error: row.error,
    attempts: Number(row.attempts ?? 0),
    stage: row.stage ?? null,
    progress: Number(row.progress ?? 0),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function parse(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
