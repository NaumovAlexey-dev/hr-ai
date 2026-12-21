/**
 * Контракты модуля генерации (единый интерфейс к LLM).
 *
 * Обоснование решений:
 *  - модуль не знает о бизнес-логике (резюме, вакансии, скоринг) — только
 *    «сообщения → текст». Это позволяет подменять провайдера (openai /
 *    anthropic / local / mock) без правок вызывающего кода;
 *  - никаких SDK: только глобальный fetch. Меньше зависимостей, одинаковое
 *    поведение в Node 22+, проще мокать в тестах;
 *  - все ошибки приводятся к одному типу LlmError с машинным `code` и флагом
 *    `retryable`: оркестратор ретраев не разбирает тексты сообщений.
 */

import { DomainError } from '../../domain/types.ts';

/** Роль сообщения в диалоге. Совпадает с ролями OpenAI/Anthropic. */
export type LlmRole = 'system' | 'user' | 'assistant';

export interface LlmMessage {
  role: LlmRole;
  content: string;
}

/**
 * Запрос на генерацию.
 *
 * `json` — просьба вернуть JSON (провайдеры, поддерживающие structured output,
 * включают соответствующий режим). `jsonSchema` — необязательное описание
 * ожидаемой схемы: провайдеры без нативной поддержки схем добавляют её в
 * системную инструкцию, mock использует её как подсказку о форме ответа.
 */
export interface LlmCompletionRequest {
  messages: LlmMessage[];
  temperature?: number;
  maxTokens?: number;
  jsonSchema?: Record<string, unknown>;
  json?: boolean;
  model?: string;
  signal?: AbortSignal;
}

/** Токены в терминах API провайдера; null — провайдер их не вернул. */
export interface LlmUsage {
  promptTokens: number | null;
  completionTokens: number | null;
}

export interface LlmCompletionResponse {
  text: string;
  model: string;
  provider: string;
  usage: LlmUsage;
  latencyMs: number;
  /** Сырой ответ провайдера — нужен для диагностики и разбора нештатных ситуаций. */
  raw: unknown;
  /** Номер попытки, на которой получен успех (заполняет LlmClient). */
  attempts: number;
}

/** Единый интерфейс провайдера: одна операция — «сходить в модель и вернуть текст». */
export interface LlmProvider {
  readonly name: string;
  readonly defaultModel: string;
  complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

/** Машинные коды ошибок LLM: по ним принимаются решения о ретраях и об API-ответе. */
export type LlmErrorCode =
  | 'llm_timeout'
  | 'llm_rate_limited'
  | 'llm_auth'
  | 'llm_bad_request'
  | 'llm_unavailable'
  | 'llm_bad_response';

export interface LlmErrorOptions {
  /** Провайдер, на котором произошла ошибка (для диагностики). */
  provider?: string;
  /** Имеет ли смысл повторять вызов: сеть/лимиты — да, неверный запрос — нет. */
  retryable?: boolean;
  /** HTTP-статус, который вернул провайдер (если ответ вообще был). */
  statusCode?: number;
  /** Значение заголовка Retry-After в миллисекундах — приоритетная задержка ретрая. */
  retryAfterMs?: number | null;
  details?: unknown;
  cause?: unknown;
}

/**
 * Статусы по умолчанию для случаев, когда HTTP-ответа не было (таймаут,
 * сетевой сбой, неразбираемое тело). Явный статус провайдера всегда приоритетнее.
 */
const DEFAULT_STATUS_BY_CODE: Record<LlmErrorCode, number> = {
  llm_timeout: 504,
  llm_rate_limited: 429,
  llm_auth: 502,
  llm_bad_request: 502,
  llm_unavailable: 503,
  llm_bad_response: 502,
};

/**
 * Ошибка генерации.
 *
 * Наследует DomainError, поэтому вписывается в общий обработчик ошибок API.
 * `statusCode` — статус, полученный от провайдера (или разумный дефолт);
 * API-слой должен маппить ответ клиенту по `code`, а не слепо транслировать
 * `statusCode`: 401 от OpenAI не означает, что пользователь не авторизован
 * в нашей системе.
 */
export class LlmError extends DomainError {
  readonly provider: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;

  constructor(code: LlmErrorCode, message: string, options: LlmErrorOptions = {}) {
    const provider = options.provider ?? 'unknown';
    const retryable = options.retryable ?? false;
    const retryAfterMs = options.retryAfterMs ?? null;
    super(code, message, options.statusCode ?? DEFAULT_STATUS_BY_CODE[code], {
      provider,
      retryable,
      retryAfterMs,
      ...(options.details !== undefined ? { details: options.details } : {}),
    });
    this.name = 'LlmError';
    this.provider = provider;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
    if (options.cause !== undefined) {
      // Error.cause доступен с Node 16 / ES2022 — сохраняем первопричину для логов.
      this.cause = options.cause;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Устойчивый разбор JSON из ответа модели                             */
/* ------------------------------------------------------------------ */

interface ParseOutcome<T> {
  ok: boolean;
  value?: T;
}

function attemptParse<T>(candidate: string): ParseOutcome<T> {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) as T };
  } catch {
    return { ok: false };
  }
}

/** Снимает первую markdown-обёртку ```json ... ``` и возвращает её содержимое. */
function stripCodeFence(text: string): string | null {
  const match = /```[ \t]*(?:json|javascript|js)?[ \t]*\r?\n?([\s\S]*?)```/i.exec(text);
  if (!match || typeof match[1] !== 'string') return null;
  return match[1].trim();
}

/**
 * Находит конец JSON-значения, начинающегося в позиции `start`.
 * Учитывает строки и экранирование — поэтому `{"a": "}"}` разбирается верно,
 * а не обрывается на первой закрывающей скобке.
 */
function findBalancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Все сбалансированные JSON-кандидаты в порядке появления.
 *
 * Почему не «regex от первой скобки до последней»: модели часто добавляют
 * пояснения до и после JSON, а также возвращают несколько объектов. Наивный
 * жадный regex захватил бы лишний текст. Здесь мы идём по символам, корректно
 * отслеживаем строки и берём каждый сбалансированный фрагмент.
 */
function jsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') {
      const end = findBalancedEnd(text, i);
      if (end !== -1) candidates.push(text.slice(i, end + 1));
    }
  }
  return candidates;
}

function badResponseError(source: string, reason: string): LlmError {
  const snippet = source.replace(/\s+/g, ' ').trim().slice(0, 300);
  return new LlmError('llm_bad_response', `${reason}. Фрагмент ответа: «${snippet}»`, {
    provider: 'unknown',
    retryable: false,
    details: { reason, length: source.length, snippet },
  });
}

/**
 * Мягкий вариант разбора: возвращает null вместо исключения.
 * Нужен mock-провайдеру, который разбирает переданный в промпт JSON
 * (список требований, профиль) и не должен падать на нестандартной вёрстке.
 */
export function tryExtractJson<T>(text: string): T | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const direct = attemptParse<T>(trimmed);
  if (direct.ok) return direct.value as T;
  const fenced = stripCodeFence(trimmed);
  if (fenced !== null) {
    const parsed = attemptParse<T>(fenced);
    if (parsed.ok) return parsed.value as T;
  }
  for (const candidate of jsonCandidates(trimmed)) {
    const parsed = attemptParse<T>(candidate);
    if (parsed.ok) return parsed.value as T;
  }
  return null;
}

/**
 * Устойчивый разбор JSON из ответа модели.
 *
 * Порядок попыток:
 *  1. ответ целиком — валидный JSON (самый частый и дешёвый случай);
 *  2. JSON в markdown-обёртке ```json ... ```;
 *  3. первый сбалансированный объект/массив внутри текста с пояснениями.
 *
 * При неудаче бросает LlmError('llm_bad_response') с фрагментом ответа:
 * без него инцидент «модель вернула мусор» невозможно разобрать постфактум.
 */
export function extractJson<T>(text: string): T {
  const source = typeof text === 'string' ? text : '';
  const trimmed = source.trim();
  if (!trimmed) throw badResponseError(source, 'Ответ модели пуст — JSON отсутствует');

  const direct = attemptParse<T>(trimmed);
  if (direct.ok) return direct.value as T;

  const fenced = stripCodeFence(trimmed);
  if (fenced !== null) {
    const parsed = attemptParse<T>(fenced);
    if (parsed.ok) return parsed.value as T;
    // Внутри обёртки тоже может быть текст вокруг JSON — переходим к кандидатам ниже.
  }

  for (const candidate of jsonCandidates(trimmed)) {
    const parsed = attemptParse<T>(candidate);
    if (parsed.ok) return parsed.value as T;
  }

  throw badResponseError(source, 'В ответе модели не найден корректный JSON');
}
