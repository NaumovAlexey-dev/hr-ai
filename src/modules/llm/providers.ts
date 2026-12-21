/**
 * Провайдеры LLM: OpenAI-совместимый, Anthropic и детерминированный mock.
 *
 * Обоснование решений:
 *  - внешние вызовы идут через глобальный fetch (никаких SDK): единое поведение
 *    с таймаутами/ретраями, минимум зависимостей, тривиальное моканье в тестах;
 *  - OpenAI-провайдер один и тот же для облака и для локальных серверов
 *    (Ollama, vLLM, llama.cpp) — у них совместимый протокол `/v1/chat/completions`,
 *    меняется только baseUrl. Это даёт «локальный контур» без отдельного кода;
 *  - mock-провайдер обязателен: система должна запускаться и проходить CI без
 *    внешних ключей. Он не имитирует интеллект, а честно считает эвристику по
 *    тексту и возвращает валидный JSON той же формы, что и реальные модели.
 */

import { ValidationError } from '../../domain/types.ts';
import { getLogger } from '../../lib/logger.ts';
import { CLICHES, canonicalize, excerptAround, extractExperienceYears, normalizeText, significantTerms, stem, tokenize } from '../matching/text.ts';
import {
  LlmError,
  tryExtractJson,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmErrorCode,
  type LlmProvider,
  type LlmUsage,
} from './types.ts';

/* ------------------------------------------------------------------ */
/* Конфигурация и справочная информация                                */
/* ------------------------------------------------------------------ */

/** Настройки, которые клиент передаёт провайдеру из конфига окружения. */
export interface ProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
}

/** Описание провайдера для эндпоинта диагностики (`GET /api/llm/providers`). */
export interface ProviderInfo {
  name: string;
  defaultModel: string;
  requiresKey: boolean;
  requiresBaseUrl: boolean;
  /**
   * true — текст резюме покидает контур предприятия.
   *
   * Для `local` зависит от адреса: сервер модели на своей машине или во
   * внутренней сети данные не выпускает, а публичный адрес — выпускает.
   * Нужен, чтобы система сама говорила об этом оператору, а не требовала
   * помнить наизусть.
   */
  sendsDataOutside?: boolean;
}

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
export const DEFAULT_ANTHROPIC_MODEL = 'claude-3-5-haiku-20241022';
export const DEFAULT_LOCAL_MODEL = 'llama3.1';
export const DEFAULT_MOCK_MODEL = 'mock-heuristic-v1';
export const DEFAULT_TIMEOUT_MS = 60_000;
/** Anthropic требует max_tokens явно — это безопасный дефолт для наших промптов. */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;
const ANTHROPIC_VERSION = '2023-06-01';

/**
 * Справочник провайдеров для диагностики: какой ключ/URL нужен, чтобы
 * оператор понимал причину отказа до первого вызова.
 */
export function listProviders(): ProviderInfo[] {
  return [
    { name: 'mock', defaultModel: DEFAULT_MOCK_MODEL, requiresKey: false, requiresBaseUrl: false, sendsDataOutside: false },
    { name: 'openai', defaultModel: DEFAULT_OPENAI_MODEL, requiresKey: true, requiresBaseUrl: false, sendsDataOutside: true },
    { name: 'anthropic', defaultModel: DEFAULT_ANTHROPIC_MODEL, requiresKey: true, requiresBaseUrl: false, sendsDataOutside: true },
    // Для local зависит от адреса — уточняется в assessExposure().
    { name: 'local', defaultModel: DEFAULT_LOCAL_MODEL, requiresKey: false, requiresBaseUrl: true },
  ];
}

/* ------------------------------------------------------------------ */
/* Общие помощники                                                     */
/* ------------------------------------------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function toNullableInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

async function readTextSafely(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

async function readJsonBody(provider: string, response: Response): Promise<unknown> {
  const text = await readTextSafely(response);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new LlmError('llm_bad_response', `Провайдер ${provider} вернул тело, которое не является JSON`, {
      provider,
      retryable: false,
      details: { body: text.replace(/\s+/g, ' ').slice(0, 300) },
    });
  }
}

/**
 * Разбор Retry-After: поддерживаются и секунды (в том числе дробные), и HTTP-дата.
 * Возвращаем миллисекунды — в таком виде значение удобно отдавать в LlmError.
 */
export function parseRetryAfterHeader(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+(?:[.,]\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed.replace(',', '.'));
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : null;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) return null;
  return Math.max(0, timestamp - Date.now());
}

/**
 * Маппинг HTTP-статуса провайдера в доменную ошибку.
 *
 * Ключевое решение — флаг retryable: 429 и 5xx повторяем (временные проблемы),
 * 400/401/403/404 — нет (повтор даст тот же результат и потратит деньги).
 */
export function httpStatusError(provider: string, status: number, body: string, retryAfterMs: number | null): LlmError {
  const snippet = body.replace(/\s+/g, ' ').trim().slice(0, 300);
  const suffix = snippet ? `: ${snippet}` : '';
  const base = { provider, statusCode: status, retryAfterMs, details: { status, body: snippet } };
  if (status === 401 || status === 403) {
    return new LlmError('llm_auth', `Провайдер ${provider} отклонил ключ доступа (HTTP ${status})${suffix}`, { ...base, retryable: false });
  }
  if (status === 429) {
    return new LlmError('llm_rate_limited', `Провайдер ${provider} ограничил частоту запросов (HTTP 429)${suffix}`, { ...base, retryable: true });
  }
  if (status === 400 || status === 422) {
    return new LlmError('llm_bad_request', `Провайдер ${provider} отклонил запрос (HTTP ${status})${suffix}`, { ...base, retryable: false });
  }
  if (status === 404 || status === 405) {
    return new LlmError('llm_bad_request', `Эндпоинт провайдера ${provider} не найден (HTTP ${status}) — проверьте LLM_BASE_URL${suffix}`, {
      ...base,
      retryable: false,
    });
  }
  if (status === 408) {
    return new LlmError('llm_timeout', `Провайдер ${provider} не успел принять запрос (HTTP 408)${suffix}`, { ...base, retryable: true });
  }
  if (status >= 500) {
    return new LlmError('llm_unavailable', `Провайдер ${provider} недоступен (HTTP ${status})${suffix}`, { ...base, retryable: true });
  }
  return new LlmError('llm_bad_request', `Неожиданный ответ провайдера ${provider} (HTTP ${status})${suffix}`, { ...base, retryable: false });
}

/** Таймаут/отмена/сетевой сбой — различаем их по состоянию сигналов. */
function transportError(provider: string, error: unknown, timeoutSignal: AbortSignal, timeoutMs: number, external?: AbortSignal): LlmError {
  if (external?.aborted) {
    return new LlmError('llm_unavailable', `Вызов ${provider} отменён внешним AbortSignal`, { provider, retryable: false, cause: error });
  }
  const isAbort = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
  if (timeoutSignal.aborted || isAbort) {
    return new LlmError('llm_timeout', `Превышен таймаут вызова ${provider} (${timeoutMs} мс)`, { provider, retryable: true, cause: error });
  }
  return new LlmError('llm_unavailable', `Сетевой сбой при вызове ${provider}: ${errorMessage(error)}`, {
    provider,
    retryable: true,
    cause: error,
  });
}

/** Единая точка создания сигнала: таймаут + (опционально) внешняя отмена. */
function requestSignal(req: LlmCompletionRequest, timeoutMs: number): { signal: AbortSignal; timeoutSignal: AbortSignal } {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!req.signal) return { signal: timeoutSignal, timeoutSignal };
  return { signal: AbortSignal.any([req.signal, timeoutSignal]), timeoutSignal };
}

function resolveBaseUrl(raw: string, fallback: string, provider: string): string {
  const value = raw.trim();
  if (!value) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ValidationError(`Некорректный LLM_BASE_URL для провайдера ${provider}: ${value}`, { provider, baseUrl: value });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ValidationError(`LLM_BASE_URL должен использовать http/https, получено: ${parsed.protocol}`, { provider, baseUrl: value });
  }
  return value.replace(/\/+$/, '');
}

/** Человекочитаемое описание кодов ошибок для диагностического эндпоинта. */
export const LLM_ERROR_CODES: readonly LlmErrorCode[] = [
  'llm_timeout',
  'llm_rate_limited',
  'llm_auth',
  'llm_bad_request',
  'llm_unavailable',
  'llm_bad_response',
];

/* ------------------------------------------------------------------ */
/* OpenAI-совместимый провайдер (openai + local)                       */
/* ------------------------------------------------------------------ */

export interface OpenAiProviderOptions extends ProviderConfig {
  /** Имя провайдера в логах и llm_calls: 'openai' или 'local'. */
  name?: string;
  /** true — baseUrl обязателен (локальный OpenAI-совместимый сервер). */
  requireBaseUrl?: boolean;
  /** Модель по умолчанию, если ни модель запроса, ни config.model не заданы. */
  defaultModel?: string;
}

/**
 * Провайдер OpenAI Chat Completions.
 *
 * Используется и для `local` (Ollama/vLLM/llama.cpp): у них тот же путь
 * `/chat/completions`, тот же формат choices[0].message.content. Разница только
 * в том, что локальный сервер обычно не проверяет ключ, зато требует baseUrl —
 * поэтому для него фабрика включает requireBaseUrl и падает на старте, если
 * LLM_BASE_URL не задан (лучше упасть при инициализации, чем в проде).
 */
export class OpenAiProvider implements LlmProvider {
  readonly name: string;
  readonly defaultModel: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly maxTokens: number | undefined;

  constructor(options: OpenAiProviderOptions = {}) {
    this.name = options.name ?? 'openai';
    const rawBaseUrl = (options.baseUrl ?? '').trim();
    if (!rawBaseUrl && options.requireBaseUrl) {
      throw new ValidationError(
        `Провайдер ${this.name} требует LLM_BASE_URL: укажите OpenAI-совместимый эндпоинт, например http://localhost:11434/v1`,
        { provider: this.name },
      );
    }
    this.baseUrl = resolveBaseUrl(rawBaseUrl, DEFAULT_OPENAI_BASE_URL, this.name);
    this.apiKey = (options.apiKey ?? '').trim();
    this.defaultModel = (options.model ?? '').trim() || (options.defaultModel ?? '').trim() || DEFAULT_OPENAI_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.temperature = options.temperature ?? 0;
    this.maxTokens = options.maxTokens;
    if (!this.apiKey && this.name !== 'local') {
      getLogger().warn({ provider: this.name }, 'LLM_API_KEY не задан — запрос уйдёт без заголовка Authorization');
    }
  }

  private endpoint(): string {
    return this.baseUrl.endsWith('/chat/completions') ? this.baseUrl : `${this.baseUrl}/chat/completions`;
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const startedAt = Date.now();
    const model = (req.model ?? '').trim() || this.defaultModel;
    // jsonSchema тоже означает «нужен JSON»: нативный json_schema поддерживают не
    // все OpenAI-совместимые серверы, поэтому везде запрашиваем json_object —
    // это совместимо и с OpenAI, и с Ollama/vLLM/llama.cpp.
    const wantsJson = req.json === true || req.jsonSchema !== undefined;
    const body: Record<string, unknown> = {
      model,
      messages: req.messages.map((message) => ({ role: message.role, content: message.content })),
      temperature: req.temperature ?? this.temperature,
    };
    const maxTokens = req.maxTokens ?? this.maxTokens;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    if (wantsJson) body.response_format = { type: 'json_object' };

    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const { signal, timeoutSignal } = requestSignal(req, this.timeoutMs);
    let response: Response;
    try {
      response = await fetch(this.endpoint(), { method: 'POST', headers, body: JSON.stringify(body), signal });
    } catch (error) {
      throw transportError(this.name, error, timeoutSignal, this.timeoutMs, req.signal);
    }

    if (!response.ok) {
      const errorBody = await readTextSafely(response);
      throw httpStatusError(this.name, response.status, errorBody, parseRetryAfterHeader(response.headers.get('retry-after')));
    }

    const data = await readJsonBody(this.name, response);
    const root = asRecord(data);
    const choices = Array.isArray(root?.choices) ? root.choices : [];
    const first = asRecord(choices[0]);
    const message = asRecord(first?.message);
    let text = '';
    if (typeof message?.content === 'string') {
      text = message.content;
    } else if (Array.isArray(message?.content)) {
      // Некоторые совместимые серверы отдают content массивом блоков.
      text = message.content
        .map((part) => {
          const block = asRecord(part);
          return typeof block?.text === 'string' ? block.text : '';
        })
        .join('');
    } else if (typeof first?.text === 'string') {
      text = first.text;
    }
    if (!text.trim()) {
      throw new LlmError('llm_bad_response', `Провайдер ${this.name} вернул ответ без текста (choices[0].message.content пуст)`, {
        provider: this.name,
        retryable: false,
        details: { keys: root ? Object.keys(root) : [] },
      });
    }

    const usageRecord = asRecord(root?.usage);
    const usage: LlmUsage = {
      promptTokens: toNullableInt(usageRecord?.prompt_tokens),
      completionTokens: toNullableInt(usageRecord?.completion_tokens),
    };
    const responseModel = typeof root?.model === 'string' && root.model ? root.model : model;

    return {
      text,
      model: responseModel,
      provider: this.name,
      usage,
      latencyMs: Date.now() - startedAt,
      raw: data,
      attempts: 1,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Anthropic                                                           */
/* ------------------------------------------------------------------ */

export interface AnthropicProviderOptions extends ProviderConfig {
  name?: string;
}

/**
 * Провайдер Anthropic Messages API.
 *
 * Особенности протокола, которые учтены:
 *  - system-сообщения выносятся в отдельное поле `system`;
 *  - max_tokens обязателен, поэтому подставляется дефолт;
 *  - JSON-режима нет: при json/jsonSchema добавляем инструкцию в system
 *    (вместе со схемой), чтобы модель не оборачивала ответ в markdown;
 *  - usage приходит как input_tokens/output_tokens.
 */
export class AnthropicProvider implements LlmProvider {
  readonly name: string;
  readonly defaultModel: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly maxTokens: number | undefined;

  constructor(options: AnthropicProviderOptions = {}) {
    this.name = options.name ?? 'anthropic';
    this.baseUrl = resolveBaseUrl((options.baseUrl ?? '').trim().replace(/\/v1$/, ''), DEFAULT_ANTHROPIC_BASE_URL, this.name);
    this.apiKey = (options.apiKey ?? '').trim();
    this.defaultModel = (options.model ?? '').trim() || DEFAULT_ANTHROPIC_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.temperature = options.temperature ?? 0;
    this.maxTokens = options.maxTokens;
    if (!this.apiKey) {
      getLogger().warn({ provider: this.name }, 'LLM_API_KEY не задан — Anthropic отклонит запрос (HTTP 401)');
    }
  }

  private endpoint(): string {
    return this.baseUrl.endsWith('/messages') ? this.baseUrl : `${this.baseUrl}/v1/messages`;
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const startedAt = Date.now();
    const model = (req.model ?? '').trim() || this.defaultModel;
    const systemParts = req.messages.filter((message) => message.role === 'system').map((message) => message.content);
    const dialogue = req.messages
      .filter((message) => message.role !== 'system')
      .map((message) => ({ role: message.role, content: message.content }));
    if (dialogue.length === 0) {
      throw new ValidationError('Запрос к Anthropic не содержит ни одного сообщения role=user/assistant', { provider: this.name });
    }
    const jsonInstruction = buildAnthropicJsonInstruction(req);
    if (jsonInstruction) systemParts.push(jsonInstruction);

    const body: Record<string, unknown> = {
      model,
      messages: dialogue,
      max_tokens: req.maxTokens ?? this.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
      temperature: req.temperature ?? this.temperature,
    };
    if (systemParts.length > 0) body.system = systemParts.join('\n\n');

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
    };
    if (this.apiKey) headers['x-api-key'] = this.apiKey;

    const { signal, timeoutSignal } = requestSignal(req, this.timeoutMs);
    let response: Response;
    try {
      response = await fetch(this.endpoint(), { method: 'POST', headers, body: JSON.stringify(body), signal });
    } catch (error) {
      throw transportError(this.name, error, timeoutSignal, this.timeoutMs, req.signal);
    }

    if (!response.ok) {
      const errorBody = await readTextSafely(response);
      throw httpStatusError(this.name, response.status, errorBody, parseRetryAfterHeader(response.headers.get('retry-after')));
    }

    const data = await readJsonBody(this.name, response);
    const root = asRecord(data);
    const blocks = Array.isArray(root?.content) ? root.content : [];
    const text = blocks
      .map((block) => {
        const record = asRecord(block);
        return record?.type === 'text' && typeof record.text === 'string' ? record.text : '';
      })
      .join('');
    if (!text.trim()) {
      throw new LlmError('llm_bad_response', `Провайдер ${this.name} вернул ответ без текстовых блоков content[]`, {
        provider: this.name,
        retryable: false,
        details: { stopReason: root?.stop_reason ?? null },
      });
    }

    const usageRecord = asRecord(root?.usage);
    const usage: LlmUsage = {
      promptTokens: toNullableInt(usageRecord?.input_tokens),
      completionTokens: toNullableInt(usageRecord?.output_tokens),
    };
    const responseModel = typeof root?.model === 'string' && root.model ? root.model : model;

    return {
      text,
      model: responseModel,
      provider: this.name,
      usage,
      latencyMs: Date.now() - startedAt,
      raw: data,
      attempts: 1,
    };
  }
}

function buildAnthropicJsonInstruction(req: LlmCompletionRequest): string | null {
  const wantsJson = req.json === true || req.jsonSchema !== undefined;
  if (!wantsJson) return null;
  const lines = [
    'Формат ответа: строго валидный JSON без markdown-обёртки, без пояснений до и после.',
    'Не добавляй текст вне JSON.',
  ];
  if (req.jsonSchema) lines.push(`Ожидаемая JSON-схема: ${JSON.stringify(req.jsonSchema)}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Mock-провайдер                                                      */
/* ------------------------------------------------------------------ */

type MockKind =
  | 'requirement_match'
  | 'interview_questions'
  | 'comment_analysis'
  | 'text_naturalness'
  | 'resume_extract'
  | 'decision_explain'
  | 'generic';

interface MockRequirement {
  id: string;
  text: string;
  /** Способ проверки требования: от него зависит формулировка вопроса. */
  verificationMethod?: string;
}

const BULLET_LINE_RE = /^[ \t]*(?:[-*•–—]|\d+[.)])[ \t]+(.+?)[ \t]*$/gm;
const RESUME_BLOCK_RE = /---[ \t]*\r?\n?([\s\S]*?)\r?\n?[ \t]*---/g;

const SKILLS_HEADER_RE = /^(?:навыки|ключевые навыки|профессиональные навыки|навыки и умения|компетенции|технологии|skills)\s*:?\s*$/i;
const SKILLS_INLINE_RE = /^(?:навыки|ключевые навыки|профессиональные навыки|компетенции|технологии|skills)\s*:/i;
const SECTION_STOP_RE =
  /^(?:образование|опыт работы|опыт|о себе|проекты|языки|дополнительно|контакты|education|experience|about|projects|languages|contacts)\s*:?\s*$/i;

const SOFT_SKILL_HINTS = [
  'ответственность',
  'коммуникабельность',
  'обучаемость',
  'исполнительность',
  'стрессоустойчивость',
  'многозадачность',
  'командная работа',
  'работа в команде',
  'инициативность',
  'пунктуальность',
  'внимательность',
  'наставничество',
  'лидерство',
  'самостоятельность',
  'клиентоориентированность',
  'аналитическое мышление',
];

/** Порядок важен: «неоконченное высшее» должно проверяться раньше «высшее». */
const EDUCATION_LEVEL_HINTS: Array<{ level: string; patterns: RegExp[] }> = [
  { level: 'неоконченное высшее', patterns: [/неоконченн/i, /незаконченн/i, /студент/i] },
  { level: 'среднее профессиональное', patterns: [/среднее\s+профессиональное/i, /среднее\s+специальное/i, /колледж/i, /техникум/i, /спо\b/i] },
  { level: 'среднее', patterns: [/среднее\s+общее/i, /школа/i] },
  { level: 'высшее', patterns: [/высшее/i, /бакалавр/i, /магистратур/i, /специалитет/i, /университет/i, /институт/i, /\bвуз\b/i] },
];

const LANGUAGE_HINTS: Array<{ name: string; pattern: RegExp }> = [
  { name: 'Английский', pattern: /английск|english/i },
  { name: 'Немецкий', pattern: /немецк|deutsch|german/i },
  { name: 'Французский', pattern: /французск|french/i },
  { name: 'Китайский', pattern: /китайск|chinese/i },
  { name: 'Испанский', pattern: /испанск|spanish/i },
];

function firstString(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function dedupeStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = value.trim();
    if (!normalized || seen.has(normalized.toLowerCase())) continue;
    seen.add(normalized.toLowerCase());
    result.push(normalized);
  }
  return result;
}

function slicePromptSection(prompt: string, startMarkers: string[], endMarkers: string[]): string {
  const lower = prompt.toLowerCase();
  let from = -1;
  for (const marker of startMarkers) {
    const index = lower.indexOf(marker.toLowerCase());
    if (index !== -1 && (from === -1 || index < from)) from = index;
  }
  if (from === -1) return '';
  let to = prompt.length;
  for (const marker of endMarkers) {
    const index = lower.indexOf(marker.toLowerCase(), from + 1);
    if (index !== -1 && index < to) to = index;
  }
  return prompt.slice(from, to);
}

/** Резюме в промптах обрамляется `---`; берём самый длинный блок. */
function extractMockResumeText(prompt: string): string {
  const blocks: string[] = [];
  for (const match of prompt.matchAll(RESUME_BLOCK_RE)) {
    const block = (match[1] ?? '').trim();
    if (block) blocks.push(block);
  }
  if (blocks.length > 0) return blocks.reduce((best, current) => (current.length > best.length ? current : best), '');
  const marker = /Текст резюме\s*:?/i.exec(prompt);
  if (marker && typeof marker.index === 'number') return prompt.slice(marker.index + marker[0].length).trim();
  return prompt;
}

function toMockRequirement(item: unknown, index: number): MockRequirement | null {
  if (typeof item === 'string') {
    const text = item.trim();
    return text ? { id: `req-${index + 1}`, text } : null;
  }
  const record = asRecord(item);
  if (!record) return null;
  const text = firstString(record, ['text', 'title', 'requirement', 'name', 'value', 'label']);
  if (!text) return null;
  const id = firstString(record, ['requirementId', 'requirement_id', 'id', 'code']) ?? `req-${index + 1}`;
  const verificationMethod = firstString(record, ['verificationMethod', 'verification_method', 'method']);
  return verificationMethod ? { id, text, verificationMethod } : { id, text };
}

/**
 * Извлечение списка требований из промпта.
 *
 * Два поддерживаемых формата:
 *  1. JSON-массив ({{requirements}} рендерится через JSON.stringify) — берём id/text;
 *  2. маркированный список строками «- требование» — по договорённости с mock-режимом.
 * Это не бизнес-логика сопоставления: mock должен уметь прочитать то, что ему передали.
 */
function parseMockRequirements(prompt: string): MockRequirement[] {
  const section = slicePromptSection(prompt, ['требования вакансии', 'requirements'], ['профиль кандидата', 'текст резюме']);
  const parsed = section ? tryExtractJson<unknown>(section) : null;
  const parsedRecord = asRecord(parsed);
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsedRecord?.requirements)
      ? (parsedRecord.requirements as unknown[])
      : null;
  if (list) {
    return list.map((item, index) => toMockRequirement(item, index)).filter((item): item is MockRequirement => item !== null);
  }
  const source = section || prompt;
  const bullets: MockRequirement[] = [];
  for (const match of source.matchAll(BULLET_LINE_RE)) {
    const text = (match[1] ?? '').trim();
    if (text) bullets.push({ id: `req-${bullets.length + 1}`, text });
  }
  return bullets;
}

/**
 * Заглушка сопоставления требований.
 *
 * Считает ту же эвристику, что и правила движка, поэтому НЕ добавляет
 * подтверждений, которых нет в тексте. Такой ответ честен: он показывает, что
 * семантический проход выполнен, но уточнять нечего, и не искажает балл
 * выдуманными совпадениями. Реальную семантику даёт только настоящая модель.
 */
function mockRequirementMatch(prompt: string): { matches: Array<Record<string, unknown>> } {
  const requirements = parseMockRequirements(prompt);
  const resumeText = extractMockResumeText(prompt);
  const haystackStems = new Set(tokenize(normalizeText(resumeText)).map((token) => stem(canonicalize(token))));
  const matches = requirements.map((requirement) => {
    const terms = significantTerms(requirement.text);
    if (terms.length === 0) {
      return {
        requirementId: requirement.id,
        covered: false,
        method: 'unknown',
        evidence: '',
        confidence: 0.2,
        reason: 'mock-провайдер: требование без значимых слов, оценить нельзя',
      };
    }
    const hits = terms.filter((term) => haystackStems.has(term));
    const coverage = hits.length / terms.length;
    const covered = coverage >= 0.6;
    if (!covered) {
      return {
        requirementId: requirement.id,
        covered: false,
        method: 'unknown',
        evidence: '',
        confidence: 0.5,
        reason: 'mock-провайдер: дословных совпадений нет, семантика недоступна',
      };
    }
    const anchor = hits[0] as string;
    const evidence = excerptAround(resumeText, anchor, 120) ?? '';
    return {
      requirementId: requirement.id,
      covered: true,
      method: 'resume',
      evidence: evidence.slice(0, 200),
      confidence: Math.round(Math.min(0.95, 0.6 + coverage * 0.35) * 100) / 100,
      reason: 'mock-провайдер: совпадение по словам, а не по смыслу',
    };
  });
  return { matches };
}

/**
 * Заглушка проверочных вопросов.
 *
 * Формулирует вопрос шаблонно, но по способу проверки требования: для
 * тестового задания — задание, для диплома — запрос документа, для интервью —
 * уточняющий вопрос. Это не имитация интеллекта, а честная заготовка: интерфейс
 * и контракт проверяются без внешней модели, а реальные формулировки даёт
 * подключённая модель.
 */
function mockInterviewQuestions(prompt: string): { questions: Array<Record<string, unknown>> } {
  const requirements = parseMockRequirements(prompt);
  const questions = requirements.map((requirement) => {
    const method = requirement.verificationMethod ?? 'Резюме';
    const text = requirement.text;
    let question = `Уточните, пожалуйста: ${text.toLowerCase()} — что именно и где вы с этим работали?`;
    let lookFor = 'Конкретный пример из практики с местом работы и результатом.';
    let proof = 'Достаточно назвать проект и свою роль.';

    if (/тестовое задание/i.test(method)) {
      question = `Практическое задание: покажите на примере, как вы решаете задачу «${text}». Достаточно 10–15 минут.`;
      lookFor = 'Ход решения и объяснение выбора подхода.';
      proof = 'Решённый пример или описание подхода своими словами.';
    } else if (/диплом|документ об образовании/i.test(method)) {
      question = `Какой документ подтверждает требование «${text}»? Уточните, что в нём указано.`;
      lookFor = 'Название документа, учебное заведение, специальность.';
      proof = 'Скан или фото документа.';
    } else if (/техническое интервью/i.test(method)) {
      question = `Технический вопрос по требованию «${text}»: опишите, как вы это применяли и с какими сложностями столкнулись.`;
      lookFor = 'Понимание сути, а не заученная формулировка; примеры ошибок и их разбора.';
      proof = 'Пример из практики с деталями.';
    } else if (/подтверждение на интервью/i.test(method)) {
      question = `Подтвердите факт: ${text.toLowerCase()}. Расскажите обстоятельства.`;
      lookFor = 'Согласованность с данными резюме.';
      proof = 'Ссылка на место работы или документ.';
    }

    return {
      requirementId: requirement.id,
      question,
      lookFor,
      proof,
      note: 'mock-провайдер: вопрос сформирован по шаблону, а не моделью',
    };
  });
  return { questions };
}

/**
 * Заглушка разбора комментария рекрутера.
 *
 * Работает по ключевым словам: находит требования, которые комментарий
 * подтверждает или опровергает, и вытаскивает тревожные формулировки. Это не
 * имитация понимания смысла, а честная заготовка для локального запуска и
 * тестов: содержательный разбор даёт только подключённая модель.
 */
function mockCommentAnalysis(prompt: string): Record<string, unknown> {
  const comment = extractMockCommentText(prompt);
  const requirements = parseMockRequirements(prompt);
  const lower = comment.toLowerCase();

  const confirmMarkers = ['подтвердил', 'подтверждает', 'знает', 'уверенно', 'разбирается', 'работал', 'владеет', 'справился'];
  const refuteMarkers = ['не подтвердил', 'не знает', 'не разбирается', 'не работал', 'не владеет', 'затруднился', 'не справился'];
  const riskMarkers = ['сомнен', 'настораж', 'проблем', 'слаб', 'риск', 'не уверен', 'поверхностн', 'противореч'];
  const verifyMarkers = ['уточнить', 'проверить', 'запросить', 'нужен документ', 'не выяснили', 'осталось'];

  const sentences = comment
    .split(/[.!?\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 3);

  const confirmed: string[] = [];
  const refuted: string[] = [];
  const contradictions: string[] = [];

  for (const requirement of requirements) {
    const terms = significantTerms(requirement.text);
    if (terms.length === 0) continue;
    const related = sentences.filter((sentence) => {
      const normalized = normalizeText(sentence);
      return terms.some((term) => normalized.includes(term));
    });
    if (related.length === 0) continue;
    const joined = related.join(' ').toLowerCase();
    const isRefuted = refuteMarkers.some((marker) => joined.includes(marker));
    const isConfirmed = !isRefuted && confirmMarkers.some((marker) => joined.includes(marker));
    if (isRefuted) {
      refuted.push(requirement.text);
      contradictions.push(`В резюме требование «${requirement.text}» выглядело подтверждённым, на встрече — нет`);
    } else if (isConfirmed) {
      confirmed.push(requirement.text);
    }
  }

  const pick = (markers: string[]): string[] =>
    sentences.filter((sentence) => markers.some((marker) => sentence.toLowerCase().includes(marker))).slice(0, 3);

  return {
    confirmed: confirmed.slice(0, 5),
    refuted: refuted.slice(0, 5),
    risks: pick(riskMarkers),
    toVerify: pick(verifyMarkers),
    contradictions: contradictions.slice(0, 5),
    summary:
      comment.trim().length === 0
        ? 'Комментарий пуст — содержательной оценки нет.'
        : `mock-провайдер: разбор по ключевым словам, без понимания смысла. Подтверждено пунктов: ${confirmed.length}, опровергнуто: ${refuted.length}.`,
    note: 'mock-провайдер: разбор шаблонный, содержательный даёт подключённая модель',
  };
}

/** Текст комментария между маркерами промпта. */
function extractMockCommentText(prompt: string): string {
  const marker = prompt.indexOf('Комментарий рекрутера');
  if (marker < 0) return '';
  const after = prompt.slice(marker);
  const block = /---[\s\S]*?---/.exec(after);
  if (block) return block[0].replace(/---/g, '').trim();
  return after.replace(/^[^:]*:/, '').trim();
}

function mockNaturalness(prompt: string): { percent: number; verdict: string; fragments: Array<{ text: string; reason: string }> } {
  const text = extractMockResumeText(prompt);
  const haystack = normalizeText(text);
  let score = 0;
  const fragments: Array<{ text: string; reason: string }> = [];
  const seen = new Set<string>();
  for (const cliche of CLICHES) {
    const needle = normalizeText(cliche.pattern);
    if (!needle || !haystack.includes(needle)) continue;
    score += cliche.weight;
    const fragment = (excerptAround(text, cliche.pattern, 120) ?? cliche.pattern).slice(0, 200);
    if (seen.has(fragment)) continue;
    seen.add(fragment);
    if (fragments.length < 5) fragments.push({ text: fragment, reason: cliche.reason });
  }
  const percent = Math.min(100, score);
  const verdict = percent >= 60 ? 'ai_generated' : percent >= 25 ? 'mixed' : 'human';
  return { percent, verdict, fragments };
}

function extractSkillsBlock(text: string): string[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const start = lines.findIndex((line) => SKILLS_HEADER_RE.test(line));
  if (start === -1) {
    const inline = lines.find((line) => SKILLS_INLINE_RE.test(line));
    return inline ? [inline.replace(/^[^:]*:/, '').trim()] : [];
  }
  const block: string[] = [];
  for (let i = start + 1; i < lines.length && block.length < 20; i += 1) {
    const line = lines[i] as string;
    if (!line) {
      if (block.length > 0) break;
      continue;
    }
    if (SECTION_STOP_RE.test(line)) break;
    block.push(line);
  }
  return block;
}

function mockResumeExtract(prompt: string): Record<string, unknown> {
  const text = extractMockResumeText(prompt);
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  let fullName: string | null = null;
  for (const line of lines.slice(0, 12)) {
    if (/\d|@|http|телефон|резюме|curriculum/i.test(line)) continue;
    const words = line.split(/\s+/);
    if (words.length < 2 || words.length > 4 || line.length > 60) continue;
    if (words.every((word) => /^[А-ЯЁA-Z][а-яёa-z-]+\.?$/.test(word))) {
      fullName = line.replace(/\s+/g, ' ');
      break;
    }
  }

  const positionMatch = /(?:должность|позиция|специальность|position)\s*[:\-–]\s*(.+)/i.exec(text);
  // Стаж считаем доменной функцией из модуля сопоставления: простой шаблон
  // «N лет» ловил даты и разряды («2016 — 2019» → 32 года). Заглушка должна
  // вести себя как парсер хотя бы в этом — иначе она портит профиль.
  const experience = extractExperienceYears(text);
  const experienceYears = experience.years;

  const skillsRaw = extractSkillsBlock(text)
    .flatMap((line) => line.split(/[,;•|]/))
    .map((skill) => skill.replace(/^[-–—\s]+/, '').replace(/\s+/g, ' ').trim())
    .filter((skill) => skill.length >= 2 && skill.length <= 40 && !SKILLS_INLINE_RE.test(skill));
  const allSkills = dedupeStrings(skillsRaw);
  const softSkills = allSkills.filter((skill) => SOFT_SKILL_HINTS.some((hint) => normalizeText(skill).includes(hint)));
  const softSet = new Set(softSkills);
  const hardSkills = allSkills.filter((skill) => !softSet.has(skill)).slice(0, 30);

  const educationLine = lines.find((line) => /^(?:образование|education)\b/i.test(line)) ?? null;
  const educationLevel = EDUCATION_LEVEL_HINTS.find((hint) => hint.patterns.some((pattern) => pattern.test(text)))?.level ?? null;

  const emails = [...new Set((text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? []).map((email) => email.toLowerCase()))];
  const phones = [...new Set(text.match(/(?:\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/g) ?? [])];
  const languages = LANGUAGE_HINTS.filter((hint) => hint.pattern.test(text)).map((hint) => hint.name);

  return {
    fullName,
    position: positionMatch ? (positionMatch[1] as string).trim().slice(0, 200) : null,
    experienceYears,
    experienceText: experience.text,
    education: educationLine ? educationLine.slice(0, 300) : null,
    educationLevel,
    hardSkills,
    softSkills,
    // Инструменты/города/компании mock намеренно не угадывает: это доменные
    // словари, они живут в бизнес-модуле, а не в заглушке провайдера.
    tools: [],
    languages,
    companies: [],
    cities: [],
    emails,
    phones,
    warnings: ['mock-провайдер: данные извлечены эвристикой и не проверены языковой моделью'],
  };
}

function mockDecisionExplain(prompt: string): Record<string, unknown> {
  const scoreMatch = /Расчёт\s*:\s*([\s\S]{0,300})/i.exec(prompt);
  const scoreText = scoreMatch ? (scoreMatch[1] as string).replace(/\s+/g, ' ').trim().slice(0, 200) : 'взвешенный скоринг';
  return {
    reasons: ['Решение рассчитано взвешенным скорингом (система + оценка HR)', `Расчёт: ${scoreText}`],
    risks: ['mock-провайдер: содержательная проверка текста резюме не выполнялась'],
    nextSteps: ['Подтвердить критичные требования на интервью', 'Проверить спорные пункты резюме у кандидата'],
  };
}

function detectMockKind(prompt: string): MockKind {
  // Проверяем раньше requirement_match: в вопросе к интервью тоже есть
  // requirementId, но ответ имеет другую форму (questions, а не matches).
  // Признак разбора комментария проверяем первым: в этом промпте тоже есть
  // требования и requirementId, но ответ имеет свою форму.
  if (/"confirmed"\s*:|refuted|contradictions|comment_analysis/i.test(prompt)) return 'comment_analysis';
  if (/"questions"\s*:|lookFor|interview_questions/i.test(prompt)) return 'interview_questions';
  if (/"matches"\s*:|requirementId/i.test(prompt)) return 'requirement_match';
  if (/"percent"\s*:|ai_generated/i.test(prompt)) return 'text_naturalness';
  if (/"fullName"\s*:|hardSkills/i.test(prompt)) return 'resume_extract';
  if (/"reasons"\s*:|nextSteps/i.test(prompt)) return 'decision_explain';
  return 'generic';
}

function estimateTokens(text: string): number {
  // Грубая, но устойчивая оценка: ~4 символа на токен. Нужна только для
  // наблюдаемости (llm_calls), точность здесь не критична.
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Детерминированный офлайн-провайдер.
 *
 * Зачем: демонстрация, CI и локальная разработка не должны зависеть от внешних
 * ключей и сети. Провайдер анализирует последнее user-сообщение (весь промпт) и
 * по маркерам схемы возвращает валидный JSON той же формы, что и реальная модель:
 * сопоставление требований считается по вхождению значимых слов требования в текст
 * резюме, «естественность» — по словарю CLICHES, профиль резюме — базовыми
 * регулярками. Это честная эвристика, а не случайные числа: результат
 * воспроизводим и объясним.
 */
export class MockProvider implements LlmProvider {
  readonly name: string;
  readonly defaultModel: string;

  constructor(options: ProviderConfig = {}, name = 'mock') {
    this.name = name;
    this.defaultModel = (options.model ?? '').trim() || DEFAULT_MOCK_MODEL;
    getLogger().warn({ provider: this.name }, 'используется mock-провайдер LLM: ответы детерминированные, без обращения к модели');
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const startedAt = Date.now();
    const prompt = req.messages.map((message) => message.content).join('\n\n');
    const kind = detectMockKind(prompt);
    let payload: unknown;
    switch (kind) {
      case 'requirement_match':
        payload = mockRequirementMatch(prompt);
        break;
      case 'interview_questions':
        payload = mockInterviewQuestions(prompt);
        break;
      case 'comment_analysis':
        payload = mockCommentAnalysis(prompt);
        break;
      case 'text_naturalness':
        payload = mockNaturalness(prompt);
        break;
      case 'resume_extract':
        payload = mockResumeExtract(prompt);
        break;
      case 'decision_explain':
        payload = mockDecisionExplain(prompt);
        break;
      default:
        payload = {
          ok: true,
          note: 'mock-провайдер: схема ответа не распознана по маркерам промпта',
          promptLength: prompt.length,
        };
        break;
    }
    const text = JSON.stringify(payload, null, 2);
    const usage: LlmUsage = { promptTokens: estimateTokens(prompt), completionTokens: estimateTokens(text) };
    return {
      text,
      model: (req.model ?? '').trim() || this.defaultModel,
      provider: this.name,
      usage,
      latencyMs: Date.now() - startedAt,
      raw: { mock: true, kind },
      attempts: 1,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Фабрика                                                             */
/* ------------------------------------------------------------------ */

/**
 * Фабрика провайдеров по имени.
 *
 * Явно падает ValidationError на неизвестном имени и на отсутствии LLM_BASE_URL
 * для `local` — конфигурационные ошибки должны выявляться на старте приложения,
 * а не первым запросом пользователя.
 */
export function createProvider(name: string, config: ProviderConfig = {}): LlmProvider {
  const normalized = (name || '').trim().toLowerCase();
  switch (normalized) {
    case 'mock':
      return new MockProvider(config);
    case 'openai':
      return new OpenAiProvider({ ...config, name: 'openai' });
    case 'local':
      return new OpenAiProvider({ ...config, name: 'local', requireBaseUrl: true, defaultModel: DEFAULT_LOCAL_MODEL });
    case 'anthropic':
      return new AnthropicProvider({ ...config, name: 'anthropic' });
    default:
      throw new ValidationError(`Неизвестный LLM-провайдер: ${name}`, { supported: listProviders().map((provider) => provider.name) });
  }
}
