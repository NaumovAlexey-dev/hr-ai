/**
 * Оркестратор вызовов LLM: ретраи, наблюдаемость, журнал в БД.
 *
 * Обоснование решений:
 *  - вызывающий код не думает о провайдере и повторах: LlmClient скрывает и то,
 *    и другое, поэтому бизнес-логика читается как «получи JSON по операции»;
 *  - ретраи только для retryable-ошибок (сеть, 429, 5xx). Повторять 400/401
 *    бессмысленно — это трата денег и времени пользователя;
 *  - журнал в llm_calls нужен для воспроизводимости решений (пункт требований
 *    системы: «почему система так решила»), но его сбой НИКОГДА не должен
 *    ломать основной поток — ошибки записи только логируются;
 *  - в логи и в БД уходят усечённые данные: резюме может быть большим и
 *    содержать персональные данные, хранить его копию в llm_calls не нужно.
 */

import type { Kysely } from 'kysely';
import { metricsRegistry, LLM_DURATION_BUCKETS } from '../../lib/metricsRegistry.ts';
import type { Logger } from 'pino';
import { getConfig } from '../../config/env.ts';
import type { Database } from '../../db/schema.ts';
import { newId, nowIso } from '../../lib/ids.ts';
import { childLogger } from '../../lib/logger.ts';
import { createProvider } from './providers.ts';
import {
  LlmError,
  extractJson,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmMessage,
  type LlmProvider,
} from './types.ts';

/** Экспоненциальная база задержки между попытками. */
export const RETRY_BASE_DELAY_MS = 500;
/** Верхняя граница экспоненциальной задержки. */
export const RETRY_MAX_DELAY_MS = 8_000;
/** Верхняя граница задержки из Retry-After: защита от «подождите 10 минут». */
export const RETRY_AFTER_MAX_MS = 30_000;
/** Сколько символов каждого сообщения запроса хранить в llm_calls. */
export const MAX_STORED_MESSAGE_CHARS = 8_000;
/** Сколько символов ответа хранить в llm_calls. */
export const MAX_STORED_RESPONSE_CHARS = 8_000;

/** Контекст вызова: привязка записи журнала к сущностям и шаблону промпта. */
export interface LlmCallContext {
  candidateId?: string | null;
  vacancyId?: string | null;
  promptTemplateId?: string | null;
  promptTemplateVersion?: number | null;
}

export interface LlmClientOptions {
  /** Имя провайдера: mock | openai | anthropic | local. По умолчанию — из конфига. */
  provider?: string;
  /** БД для журнала llm_calls; без неё вызовы работают, но не журналируются. */
  db?: Kysely<Database>;
  /** Число повторов сверх первой попытки (итого попыток = maxRetries + 1). */
  maxRetries?: number;
  /** Внешний логгер (например, с request-id) — иначе дочерний логгер модуля. */
  logger?: Logger;
}

/** Задержка перед повтором: jitter + экспонента или явный Retry-After. */
export function computeRetryDelayMs(retryIndex: number, retryAfterMs: number | null): number {
  if (retryAfterMs !== null) {
    return Math.min(Math.max(0, retryAfterMs), RETRY_AFTER_MAX_MS);
  }
  const exponential = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** Math.max(0, retryIndex));
  const jitter = Math.floor(Math.random() * Math.max(1, Math.round(exponential * 0.25)));
  return Math.min(RETRY_MAX_DELAY_MS, exponential + jitter);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Приводит любое исключение к LlmError: у вызывающего кода один тип ошибки. */
function toLlmError(error: unknown, provider: string): LlmError {
  if (error instanceof LlmError) return error;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new LlmError('llm_timeout', `Вызов ${provider} прерван (таймаут или отмена)`, { provider, retryable: false, cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new LlmError('llm_unavailable', `Непредвиденная ошибка провайдера ${provider}: ${message}`, { provider, retryable: false, cause: error });
}

function truncate(text: string, limit: number): { text: string; truncated: boolean } {
  return { text: text.slice(0, limit), truncated: text.length > limit };
}

function truncateMessages(messages: LlmMessage[]): Array<{ role: string; content: string; truncated: boolean }> {
  return messages.map((message) => {
    const content = truncate(message.content, MAX_STORED_MESSAGE_CHARS);
    return { role: message.role, content: content.text, truncated: content.truncated };
  });
}

/**
 * Клиент LLM: единая точка входа для бизнес-логики.
 *
 * Типовой сценарий:
 *   const llm = createLlmClient({ db });
 *   const { data } = await llm.completeJson<Extraction>('resume_extract', { messages, jsonSchema });
 */
export class LlmClient {
  readonly provider: LlmProvider;
  private readonly db: Kysely<Database> | null;
  private readonly maxRetries: number;
  private readonly log: Logger;

  constructor(options: LlmClientOptions = {}) {
    const config = getConfig();
    const providerName = (options.provider ?? config.LLM_PROVIDER).trim();
    this.provider = createProvider(providerName, {
      apiKey: config.LLM_API_KEY,
      baseUrl: config.LLM_BASE_URL,
      model: config.LLM_MODEL,
      timeoutMs: config.LLM_TIMEOUT_MS,
      temperature: config.LLM_TEMPERATURE,
    });
    this.db = options.db ?? null;
    // Ограничение сверху — не дать конфигурации превратить один вызов в минуты ожидания.
    this.maxRetries = Math.max(0, Math.min(8, options.maxRetries ?? config.LLM_MAX_RETRIES));
    this.log = options.logger ?? childLogger({ module: 'llm', provider: this.provider.name });
  }

  /**
   * Выполняет вызов с повторами и журналированием.
   *
   * Повторяются только ошибки с retryable=true. Задержка — экспоненциальная с
   * джиттером (500мс × 2, максимум 8с), либо Retry-After провайдера, если он
   * был (это приоритетный сигнал: сервер сам сказал, когда приходить).
   */
  async completeWithRetry(
    operation: string,
    req: LlmCompletionRequest,
    ctx: LlmCallContext = {},
  ): Promise<LlmCompletionResponse> {
    const maxAttempts = this.maxRetries + 1;
    const startedAt = Date.now();
    let attempts = 0;

    for (let retryIndex = 0; retryIndex < maxAttempts; retryIndex += 1) {
      if (retryIndex > 0 && req.signal?.aborted) {
        const cancelled = new LlmError('llm_unavailable', `Вызов ${this.provider.name} отменён вызывающей стороной`, {
          provider: this.provider.name,
          retryable: false,
        });
        await this.persistCall({ operation, req, response: null, error: cancelled, attempts, latencyMs: Date.now() - startedAt, ctx });
        throw cancelled;
      }
      attempts = retryIndex + 1;
      try {
        const response = await this.provider.complete(req);
        const result: LlmCompletionResponse = { ...response, attempts };
        metricsRegistry.counter('hr_ai_llm_requests_total', 'Вызовы языковой модели по исходам.', {
          provider: result.provider,
          outcome: 'ok',
        });
        metricsRegistry.observe(
          'hr_ai_llm_request_duration_seconds',
          'Длительность вызова языковой модели.',
          LLM_DURATION_BUCKETS,
          { provider: result.provider },
          (Date.now() - startedAt) / 1000,
        );
        await this.persistCall({ operation, req, response: result, error: null, attempts, latencyMs: Date.now() - startedAt, ctx });
        this.log.info(
          {
            operation,
            provider: result.provider,
            model: result.model,
            latencyMs: result.latencyMs,
            attempts,
            promptTokens: result.usage.promptTokens,
            completionTokens: result.usage.completionTokens,
            candidateId: ctx.candidateId ?? null,
            vacancyId: ctx.vacancyId ?? null,
          },
          'llm-вызов выполнен',
        );
        return result;
      } catch (error) {
        const llmError = toLlmError(error, this.provider.name);
        const canRetry = llmError.retryable && retryIndex + 1 < maxAttempts;
        if (!canRetry) {
          const latencyMs = Date.now() - startedAt;
          // Отказ по схеме — не сбой провайдера, а нарушение контракта: лечится
          // иначе, поэтому учитываем отдельно.
          const outcome =
            llmError.code === 'llm_timeout'
              ? 'timeout'
              : llmError.code === 'llm_bad_response'
                ? 'refused'
                : 'error';
          metricsRegistry.counter('hr_ai_llm_requests_total', 'Вызовы языковой модели по исходам.', {
            provider: this.provider.name,
            outcome,
          });
          metricsRegistry.observe(
            'hr_ai_llm_request_duration_seconds',
            'Длительность вызова языковой модели.',
            LLM_DURATION_BUCKETS,
            { provider: this.provider.name },
            latencyMs / 1000,
          );
          await this.persistCall({ operation, req, response: null, error: llmError, attempts, latencyMs, ctx });
          this.log.error(
            {
              operation,
              provider: this.provider.name,
              code: llmError.code,
              retryable: llmError.retryable,
              statusCode: llmError.statusCode,
              attempts,
              latencyMs,
              message: llmError.message.slice(0, 500),
            },
            'llm-вызов завершился ошибкой',
          );
          throw llmError;
        }
        const delayMs = computeRetryDelayMs(retryIndex, llmError.retryAfterMs);
        this.log.warn(
          { operation, provider: this.provider.name, code: llmError.code, attempt: attempts, delayMs },
          'llm-вызов не удался, будет повтор',
        );
        await sleep(delayMs);
      }
    }

    // Логически недостижимо: цикл всегда либо возвращает результат, либо бросает.
    const exhausted = new LlmError('llm_unavailable', `Вызов ${this.provider.name} исчерпал попытки`, {
      provider: this.provider.name,
      retryable: false,
    });
    await this.persistCall({ operation, req, response: null, error: exhausted, attempts, latencyMs: Date.now() - startedAt, ctx });
    throw exhausted;
  }

  /**
   * Вызов с разбором JSON.
   *
   * json=true выставляется по умолчанию: операция, которая просит структуру,
   * должна получить структуру, а не пересказ. Разбор идёт через extractJson,
   * который терпит markdown-обёртки и пояснения вокруг JSON.
   */
  async completeJson<T>(
    operation: string,
    req: LlmCompletionRequest,
    ctx: LlmCallContext = {},
  ): Promise<{ data: T; response: LlmCompletionResponse }> {
    const response = await this.completeWithRetry(operation, { ...req, json: req.json ?? true }, ctx);
    try {
      return { data: extractJson<T>(response.text), response };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.error({ operation, provider: this.provider.name, message: message.slice(0, 500) }, 'ответ модели не удалось разобрать как JSON');
      throw error;
    }
  }

  /**
   * Запись вызова в llm_calls.
   *
   * Ошибка записи не пробрасывается: журналирование — вспомогательная функция,
   * и недоступная БД не должна останавливать подбор персонала. Факт сбоя виден
   * в логах уровня error.
   */
  private async persistCall(input: {
    operation: string;
    req: LlmCompletionRequest;
    response: LlmCompletionResponse | null;
    error: LlmError | null;
    attempts: number;
    latencyMs: number;
    ctx: LlmCallContext;
  }): Promise<void> {
    if (!this.db) return;
    const { operation, req, response, error, attempts, latencyMs, ctx } = input;
    const model = response?.model ?? ((req.model ?? '').trim() || this.provider.defaultModel);
    const responseText = response ? truncate(response.text, MAX_STORED_RESPONSE_CHARS) : null;
    const requestPayload = {
      messages: truncateMessages(req.messages),
      temperature: req.temperature ?? null,
      maxTokens: req.maxTokens ?? null,
      json: req.json === true,
      jsonSchema: req.jsonSchema ?? null,
    };
    const responsePayload = response
      ? {
          text: responseText?.text ?? '',
          truncated: responseText?.truncated ?? false,
          model: response.model,
          provider: response.provider,
          usage: response.usage,
          latencyMs: response.latencyMs,
        }
      : null;
    try {
      await this.db
        .insertInto('llm_calls')
        .values({
          id: newId(),
          provider: this.provider.name,
          model,
          operation,
          prompt_template_id: ctx.promptTemplateId ?? null,
          prompt_template_version: ctx.promptTemplateVersion ?? null,
          request: JSON.stringify(requestPayload),
          response: responsePayload ? JSON.stringify(responsePayload) : null,
          status: error ? 'error' : 'ok',
          attempts,
          latency_ms: latencyMs,
          prompt_tokens: response?.usage.promptTokens ?? null,
          completion_tokens: response?.usage.completionTokens ?? null,
          error: error ? `${error.code}: ${error.message}`.slice(0, 2000) : null,
          candidate_id: ctx.candidateId ?? null,
          vacancy_id: ctx.vacancyId ?? null,
          created_at: nowIso(),
        })
        .execute();
    } catch (persistError) {
      const message = persistError instanceof Error ? persistError.message : String(persistError);
      this.log.error({ operation, message: message.slice(0, 500) }, 'не удалось записать вызов в llm_calls');
    }
  }
}

/** Создание клиента из конфигурации окружения — стандартная точка входа для сервисов. */
export function createLlmClient(options: LlmClientOptions = {}): LlmClient {
  return new LlmClient(options);
}
