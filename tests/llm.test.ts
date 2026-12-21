/**
 * Тесты модуля генерации (LLM): полностью офлайн.
 *
 * Принципы:
 *  - никаких сетевых вызовов: либо mock-провайдер, либо подмена globalThis.fetch;
 *  - БД — реальная SQLite в памяти с настоящими миграциями и DEFAULT_PROMPTS,
 *    чтобы проверялся не мок репозитория, а фактическая схема llm_calls;
 *  - у каждого теста свой коннект к :memory: — тесты не влияют друг на друга.
 *
 * Переменные окружения выставляются до первого getConfig(): конфиг кэшируется,
 * а модули читают его лениво (при создании клиента/логгера), не на импорте.
 */

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, test } from 'node:test';
import type { Kysely } from 'kysely';
import { createDb } from '../src/db/connection.ts';
import type { Database } from '../src/db/schema.ts';
import { ValidationError } from '../src/domain/types.ts';
import { newId } from '../src/lib/ids.ts';
import { DEFAULT_PROMPTS } from '../src/modules/prompts/templates.ts';
import { computeRetryDelayMs, LlmClient } from '../src/modules/llm/client.ts';
import { createProvider, listProviders, parseRetryAfterHeader } from '../src/modules/llm/providers.ts';
import { PromptRegistry } from '../src/modules/llm/prompts.ts';
import { LlmError, extractJson, tryExtractJson } from '../src/modules/llm/types.ts';

process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'sqlite::memory:';
process.env.LLM_PROVIDER = 'mock';
process.env.LLM_TIMEOUT_MS = '300';
process.env.LLM_MAX_RETRIES = '2';
process.env.LLM_API_KEY = 'test-key';

/* ------------------------------------------------------------------ */
/* Помощники                                                           */
/* ------------------------------------------------------------------ */

type FetchHandler = (url: string, init: RequestInit, callIndex: number) => Promise<Response>;

/** Подмена глобального fetch с гарантированным восстановлением. */
function patchFetch(handler: FetchHandler): () => void {
  const original = globalThis.fetch;
  let callIndex = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init ?? {}, callIndex++);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function openAiChatResponse(content: string, model = 'gpt-4o-mini'): Response {
  return jsonResponse({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  });
}

function readRequestBody(init: RequestInit): Record<string, unknown> {
  assert.equal(typeof init.body, 'string');
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

/**
 * Подготовка БД для тестов.
 *
 * Основной путь — проектная фабрика migrateToLatest. В текущем дереве она
 * упирается в два существующих дефекта чужих модулей (в моей зоне
 * ответственности их правка запрещена, поэтому тест умеет их обходить):
 *  1. src/db/migrator.ts использует параметр-свойство конструктора — Node
 *     в strip-only режиме такой файл не загружает (ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX);
 *  2. миграция 002 вставляет is_active: true, а better-sqlite3 не принимает
 *     JS-boolean как параметр запроса.
 * Обход применяет те же файлы миграций напрямую и, если вставка булева значения
 * сорвалась, наполняет prompt_templates теми же DEFAULT_PROMPTS с is_active=1.
 * Схема, тексты промптов и таблица llm_calls при этом настоящие.
 */
async function prepareDatabase(): Promise<Kysely<Database>> {
  const primary = createDb('sqlite::memory:');
  try {
    const migrator = await import('../src/db/migrator.ts');
    const outcome = await migrator.migrateToLatest(primary);
    if (outcome.error) throw outcome.error;
    return primary;
  } catch (error) {
    if (!isNonErasableSyntaxDefect(error) && !isSqliteBooleanBindDefect(error)) {
      await primary.destroy();
      throw error;
    }
    await primary.destroy();
  }
  const fallback = createDb('sqlite::memory:');
  try {
    await applyMigrationsDirectly(fallback);
    return fallback;
  } catch (error) {
    await fallback.destroy();
    throw error;
  }
}

function isNonErasableSyntaxDefect(error: unknown): boolean {
  return error instanceof SyntaxError && (error as { code?: string }).code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX';
}

function isSqliteBooleanBindDefect(error: unknown): boolean {
  return error instanceof Error && /can only bind numbers, strings, bigints, buffers, and null/.test(error.message);
}

async function applyMigrationsDirectly(db: Kysely<Database>): Promise<void> {
  const folder = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'db', 'migrations');
  const files = readdirSync(folder)
    .filter((file) => /^\d+_.*\.ts$/.test(file))
    .sort();
  for (const file of files) {
    const mod = (await import(pathToFileURL(join(folder, file)).href)) as { up?: (database: Kysely<Database>) => Promise<void> };
    if (typeof mod.up !== 'function') continue;
    try {
      await mod.up(db);
    } catch (error) {
      if (!isSqliteBooleanBindDefect(error)) throw error;
      await seedDefaultPromptTemplates(db);
    }
  }
}

/** Эквивалент миграции 002 для SQLite: те же DEFAULT_PROMPTS, но is_active числом. */
async function seedDefaultPromptTemplates(db: Kysely<Database>): Promise<void> {
  const existing = await db.selectFrom('prompt_templates').select('code').execute();
  if (existing.length > 0) return;
  const now = new Date().toISOString();
  for (const prompt of DEFAULT_PROMPTS) {
    await db
      .insertInto('prompt_templates')
      .values({
        id: newId(),
        code: prompt.code,
        title: prompt.title,
        version: prompt.version,
        body: prompt.body,
        variables: JSON.stringify(prompt.variables),
        provider_hint: prompt.providerHint ?? null,
        is_active: 1,
        created_at: now,
        updated_at: now,
      })
      .execute();
  }
}

function topLevelKeys(value: unknown): string[] {
  return Object.keys(value as Record<string, unknown>).sort();
}

/* ------------------------------------------------------------------ */
/* extractJson                                                         */
/* ------------------------------------------------------------------ */

describe('extractJson', () => {
  test('разбирает чистый JSON-объект', () => {
    assert.deepEqual(extractJson<Record<string, number>>('{"a":1,"b":2}'), { a: 1, b: 2 });
  });

  test('снимает markdown-обёртку ```json', () => {
    const text = '```json\n{"matches":[{"covered":true}]}\n```';
    assert.deepEqual(extractJson<{ matches: Array<{ covered: boolean }> }>(text), { matches: [{ covered: true }] });
  });

  test('находит JSON между пояснениями до и после', () => {
    const text = 'Конечно! Вот результат анализа:\n{"percent":42,"verdict":"mixed"}\nНадеюсь, это поможет.';
    assert.deepEqual(extractJson<{ percent: number; verdict: string }>(text), { percent: 42, verdict: 'mixed' });
  });

  test('корректно разбирает вложенность и скобки внутри строк', () => {
    const payload = { outer: { inner: [1, 2, { deep: '} not the end' }] }, note: 'a ] b' };
    const text = `Пояснение: ${JSON.stringify(payload)} — конец.`;
    assert.deepEqual(extractJson<typeof payload>(text), payload);
  });

  test('выбирает первый валидный JSON, если модель вернула несколько', () => {
    const text = '{"first":true}\n{"second":true}';
    assert.deepEqual(extractJson<{ first: boolean }>(text), { first: true });
  });

  test('невалидный вход → LlmError llm_bad_response с фрагментом ответа', () => {
    assert.throws(
      () => extractJson('совсем не json'),
      (error: unknown) => {
        assert.ok(error instanceof LlmError);
        assert.equal(error.code, 'llm_bad_response');
        assert.equal(error.retryable, false);
        assert.match(error.message, /фрагмент ответа/i);
        return true;
      },
    );
  });

  test('пустой вход → LlmError', () => {
    assert.throws(() => extractJson('   '), (error: unknown) => error instanceof LlmError && error.code === 'llm_bad_response');
  });

  test('tryExtractJson возвращает null вместо исключения', () => {
    assert.equal(tryExtractJson('не json'), null);
    assert.deepEqual(tryExtractJson<{ ok: boolean }>('{"ok":true}'), { ok: true });
  });
});

/* ------------------------------------------------------------------ */
/* MockProvider                                                        */
/* ------------------------------------------------------------------ */

const MATCH_PROMPT = [
  'Верни строго валидный JSON: { "matches": [ { "requirementId": string, "covered": boolean, "method": string, "evidence": string, "confidence": number } ] }',
  'Требования вакансии (JSON):',
  JSON.stringify([
    { id: 'r1', text: 'Опыт работы с SolidWorks' },
    { id: 'r2', text: 'Знание Python' },
    { id: 'r3', text: 'Английский язык' },
  ]),
  'Текст резюме:',
  '---',
  'Иван Иванов, инженер-конструктор. 6 лет опыта, SolidWorks, AutoCAD, Компас-3D. Английский — Intermediate.',
  '---',
].join('\n');

const NATURALNESS_PROMPT = [
  'Верни строго валидный JSON: { "percent": number, "verdict": "human"|"mixed"|"ai_generated", "fragments": [{ "text": string, "reason": string }] }',
  'Текст резюме:',
  '---',
  'Высокомотивированный специалист, стремлюсь к постоянному развитию. Нацелен на результат, легко обучаюсь, стрессоустойчивость.',
  '---',
].join('\n');

describe('MockProvider', () => {
  test('сопоставление требований: matches по числу требований и валидная схема', async () => {
    const provider = createProvider('mock', { model: '' });
    const response = await provider.complete({ messages: [{ role: 'user', content: MATCH_PROMPT }] });
    const parsed = extractJson<{ matches: Array<Record<string, unknown>> }>(response.text);
    assert.equal(parsed.matches.length, 3);
    for (const match of parsed.matches) {
      assert.equal(typeof match.requirementId, 'string');
      assert.equal(typeof match.covered, 'boolean');
      assert.equal(typeof match.method, 'string');
      assert.equal(typeof match.evidence, 'string');
      assert.equal(typeof match.confidence, 'number');
      assert.ok((match.confidence as number) >= 0 && (match.confidence as number) <= 1);
    }
    assert.equal(parsed.matches[0]?.requirementId, 'r1');
    assert.equal(parsed.matches[0]?.covered, true);
    assert.equal(parsed.matches[1]?.covered, false);
    assert.equal(response.provider, 'mock');
    assert.ok((response.usage.promptTokens ?? 0) > 0);
  });

  test('сопоставление требований: понимает маркированный список «- »', async () => {
    const prompt = [
      'Формат ответа: {"matches": []}',
      'Требования вакансии:',
      '- Опыт работы с SolidWorks',
      '- Знание Python',
      'Текст резюме:',
      '---',
      'Работал с SolidWorks 4 года.',
      '---',
    ].join('\n');
    const provider = createProvider('mock', { model: '' });
    const response = await provider.complete({ messages: [{ role: 'user', content: prompt }] });
    const parsed = extractJson<{ matches: Array<{ covered: boolean }> }>(response.text);
    assert.equal(parsed.matches.length, 2);
    assert.equal(parsed.matches[0]?.covered, true);
    assert.equal(parsed.matches[1]?.covered, false);
  });

  test('естественность текста: percent/verdict/fragments', async () => {
    const provider = createProvider('mock', { model: '' });
    const response = await provider.complete({ messages: [{ role: 'user', content: NATURALNESS_PROMPT }] });
    const parsed = extractJson<{ percent: number; verdict: string; fragments: Array<{ text: string; reason: string }> }>(response.text);
    assert.equal(typeof parsed.percent, 'number');
    assert.ok(parsed.percent > 0);
    assert.ok(['human', 'mixed', 'ai_generated'].includes(parsed.verdict));
    assert.ok(parsed.fragments.length > 0);
    assert.equal(typeof parsed.fragments[0]?.text, 'string');
    assert.equal(typeof parsed.fragments[0]?.reason, 'string');
  });

  test('извлечение профиля резюме: fullName и hardSkills', async () => {
    const prompt = [
      'Верни JSON по схеме: { "fullName": string|null, "position": string|null, "hardSkills": string[], "softSkills": string[], "experienceYears": number|null, "warnings": string[] }',
      'Текст резюме:',
      '---',
      'Пётр Петров',
      'Навыки: SolidWorks, AutoCAD, ответственность, коммуникабельность',
      'Опыт работы 5 лет',
      '---',
    ].join('\n');
    const provider = createProvider('mock', { model: '' });
    const response = await provider.complete({ messages: [{ role: 'user', content: prompt }] });
    const parsed = extractJson<{ fullName: string | null; hardSkills: string[]; softSkills: string[]; experienceYears: number | null }>(response.text);
    assert.equal(parsed.fullName, 'Пётр Петров');
    assert.ok(parsed.hardSkills.includes('SolidWorks'));
    assert.ok(parsed.softSkills.includes('ответственность'));
    assert.equal(parsed.experienceYears, 5);
  });

  test('неизвестная схема → валидный JSON общего вида', async () => {
    const provider = createProvider('mock', { model: '' });
    const response = await provider.complete({ messages: [{ role: 'user', content: 'Просто ответь что-нибудь' }] });
    const parsed = extractJson<{ ok: boolean }>(response.text);
    assert.equal(parsed.ok, true);
  });
});

/* ------------------------------------------------------------------ */
/* Фабрика провайдеров                                                 */
/* ------------------------------------------------------------------ */

describe('фабрика провайдеров', () => {
  test('listProviders перечисляет поддерживаемые провайдеры', () => {
    const names = listProviders().map((provider) => provider.name);
    assert.deepEqual(names, ['mock', 'openai', 'anthropic', 'local']);
    const local = listProviders().find((provider) => provider.name === 'local');
    assert.equal(local?.requiresBaseUrl, true);
    assert.equal(local?.requiresKey, false);
  });

  test('local без LLM_BASE_URL → ValidationError', () => {
    assert.throws(
      () => createProvider('local', { baseUrl: '' }),
      (error: unknown) => error instanceof ValidationError,
    );
  });

  test('неизвестный провайдер → ValidationError', () => {
    assert.throws(
      () => createProvider('gigachat', {}),
      (error: unknown) => error instanceof ValidationError && /Неизвестный LLM-провайдер/.test(error.message),
    );
  });
});

/* ------------------------------------------------------------------ */
/* OpenAI-совместимый провайдер                                        */
/* ------------------------------------------------------------------ */

describe('OpenAiProvider', () => {
  test('маппинг запроса и ответа', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit = {};
    const restore = patchFetch(async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return openAiChatResponse('{"ok":true}');
    });
    try {
      const provider = createProvider('openai', { apiKey: 'secret', baseUrl: 'https://api.example.test/v1', model: 'gpt-4o-mini' });
      const response = await provider.complete({
        messages: [
          { role: 'system', content: 'Ты — анализатор.' },
          { role: 'user', content: 'Верни JSON' },
        ],
        json: true,
        temperature: 0.2,
        maxTokens: 128,
      });
      assert.equal(capturedUrl, 'https://api.example.test/v1/chat/completions');
      const body = readRequestBody(capturedInit);
      assert.equal(body.model, 'gpt-4o-mini');
      assert.equal(body.temperature, 0.2);
      assert.equal(body.max_tokens, 128);
      assert.deepEqual(body.response_format, { type: 'json_object' });
      assert.equal((capturedInit.headers as Record<string, string>).authorization, 'Bearer secret');
      assert.equal(response.text, '{"ok":true}');
      assert.equal(response.usage.promptTokens, 11);
      assert.equal(response.usage.completionTokens, 7);
      assert.equal(response.model, 'gpt-4o-mini');
      assert.equal(response.attempts, 1);
    } finally {
      restore();
    }
  });

  test('ответ без текста → llm_bad_response', async () => {
    const restore = patchFetch(async () => jsonResponse({ choices: [{ message: { role: 'assistant', content: '' } }] }));
    try {
      const provider = createProvider('openai', { apiKey: 'k', baseUrl: 'https://api.example.test/v1' });
      await assert.rejects(
        provider.complete({ messages: [{ role: 'user', content: 'x' }] }),
        (error: unknown) => error instanceof LlmError && error.code === 'llm_bad_response',
      );
    } finally {
      restore();
    }
  });
});

describe('AnthropicProvider', () => {
  test('system выносится отдельно, content[] собирается', async () => {
    let capturedInit: RequestInit = {};
    let capturedUrl = '';
    const restore = patchFetch(async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return jsonResponse({
        id: 'msg_test',
        model: 'claude-3-5-haiku-20241022',
        content: [
          { type: 'text', text: '{"reasons":' },
          { type: 'text', text: '[]}' },
        ],
        usage: { input_tokens: 21, output_tokens: 5 },
      });
    });
    try {
      const provider = createProvider('anthropic', { apiKey: 'secret', model: 'claude-3-5-haiku-20241022' });
      const response = await provider.complete({
        messages: [
          { role: 'system', content: 'Ты — ассистент HR.' },
          { role: 'user', content: 'Верни JSON' },
        ],
        json: true,
      });
      assert.equal(capturedUrl, 'https://api.anthropic.com/v1/messages');
      const body = readRequestBody(capturedInit);
      assert.deepEqual(body.messages, [{ role: 'user', content: 'Верни JSON' }]);
      assert.match(String(body.system), /ассистент HR/);
      assert.match(String(body.system), /валидный JSON/);
      assert.equal(body.max_tokens, 4096);
      const headers = capturedInit.headers as Record<string, string>;
      assert.equal(headers['x-api-key'], 'secret');
      assert.equal(headers['anthropic-version'], '2023-06-01');
      assert.equal(response.text, '{"reasons":[]}');
      assert.equal(response.usage.promptTokens, 21);
      assert.equal(response.usage.completionTokens, 5);
    } finally {
      restore();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Ретраи                                                              */
/* ------------------------------------------------------------------ */

describe('LlmClient: ретраи', () => {
  test('429 с Retry-After: 0 повторяется и завершается успехом', async () => {
    let calls = 0;
    const restore = patchFetch(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('{"error":"rate limited"}', {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0' },
        });
      }
      return openAiChatResponse('{"ok":true}');
    });
    try {
      const client = new LlmClient({ provider: 'openai', maxRetries: 2 });
      const response = await client.completeWithRetry('match_requirements', { messages: [{ role: 'user', content: 'x' }] });
      assert.equal(calls, 2);
      assert.equal(response.attempts, 2);
      assert.equal(response.text, '{"ok":true}');
    } finally {
      restore();
    }
  });

  test('500 повторяется и завершается успехом', async () => {
    let calls = 0;
    const restore = patchFetch(async () => {
      calls += 1;
      if (calls === 1) return new Response('upstream error', { status: 500 });
      return openAiChatResponse('{"ok":true}');
    });
    try {
      const client = new LlmClient({ provider: 'openai', maxRetries: 2 });
      const response = await client.completeWithRetry('match_requirements', { messages: [{ role: 'user', content: 'x' }] });
      assert.equal(calls, 2);
      assert.equal(response.attempts, 2);
    } finally {
      restore();
    }
  });

  test('400 не ретраится: одна попытка и retryable=false', async () => {
    let calls = 0;
    const restore = patchFetch(async () => {
      calls += 1;
      return new Response('{"error":"bad request"}', { status: 400, headers: { 'content-type': 'application/json' } });
    });
    try {
      const client = new LlmClient({ provider: 'openai', maxRetries: 2 });
      await assert.rejects(
        client.completeWithRetry('bad_operation', { messages: [{ role: 'user', content: 'x' }] }),
        (error: unknown) => {
          assert.ok(error instanceof LlmError);
          assert.equal(error.code, 'llm_bad_request');
          assert.equal(error.retryable, false);
          assert.equal(error.statusCode, 400);
          return true;
        },
      );
      assert.equal(calls, 1);
    } finally {
      restore();
    }
  });

  test('исчерпание попыток: 500 всегда, maxRetries=1 → две попытки', async () => {
    let calls = 0;
    const restore = patchFetch(async () => {
      calls += 1;
      return new Response('down', { status: 503 });
    });
    try {
      const client = new LlmClient({ provider: 'openai', maxRetries: 1 });
      await assert.rejects(
        client.completeWithRetry('flaky', { messages: [{ role: 'user', content: 'x' }] }),
        (error: unknown) => {
          assert.ok(error instanceof LlmError);
          assert.equal(error.code, 'llm_unavailable');
          assert.equal(error.retryable, true);
          return true;
        },
      );
      assert.equal(calls, 2);
    } finally {
      restore();
    }
  });

  test('задержка ретрая: экспонента с джиттером и приоритет Retry-After', () => {
    const first = computeRetryDelayMs(0, null);
    assert.ok(first >= 500 && first <= 625, `ожидалось 500..625, получено ${first}`);
    assert.ok(computeRetryDelayMs(5, null) <= 8_000);
    assert.equal(computeRetryDelayMs(0, 0), 0);
    assert.equal(computeRetryDelayMs(0, 1_500), 1_500);
    assert.equal(computeRetryDelayMs(0, 999_999), 30_000);
  });

  test('parseRetryAfterHeader понимает секунды и дату', () => {
    assert.equal(parseRetryAfterHeader('0'), 0);
    assert.equal(parseRetryAfterHeader('2'), 2_000);
    assert.equal(parseRetryAfterHeader('1.5'), 1_500);
    assert.equal(parseRetryAfterHeader('мусор'), null);
    assert.equal(parseRetryAfterHeader(null), null);
    const date = new Date(Date.now() + 3_000).toUTCString();
    const parsed = parseRetryAfterHeader(date);
    assert.ok(parsed !== null && parsed > 0 && parsed <= 3_100);
  });
});

/* ------------------------------------------------------------------ */
/* Таймаут                                                             */
/* ------------------------------------------------------------------ */

describe('LlmClient: таймаут', () => {
  test('зависший fetch → llm_timeout', async () => {
    const restore = patchFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          if (!signal) return;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    try {
      // LLM_TIMEOUT_MS=300 задан в окружении теста.
      const client = new LlmClient({ provider: 'openai', maxRetries: 0 });
      await assert.rejects(
        client.completeWithRetry('slow_operation', { messages: [{ role: 'user', content: 'x' }] }),
        (error: unknown) => {
          assert.ok(error instanceof LlmError);
          assert.equal(error.code, 'llm_timeout');
          assert.equal(error.retryable, true);
          assert.equal(error.statusCode, 504);
          return true;
        },
      );
    } finally {
      restore();
    }
  });

  test('внешняя отмена → non-retryable ошибка', async () => {
    const controller = new AbortController();
    const restore = patchFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          if (!signal) return;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    try {
      const client = new LlmClient({ provider: 'openai', maxRetries: 2 });
      const promise = client.completeWithRetry('cancelled_operation', {
        messages: [{ role: 'user', content: 'x' }],
        signal: controller.signal,
      });
      controller.abort(new Error('пользователь отменил'));
      await assert.rejects(
        promise,
        (error: unknown) => error instanceof LlmError && error.retryable === false,
      );
    } finally {
      restore();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Журнал llm_calls                                                    */
/* ------------------------------------------------------------------ */

describe('LlmClient: журнал llm_calls', () => {
  test('успешный вызов записывается со статусом ok', async () => {
    const db = await prepareDatabase();
    try {
      const client = new LlmClient({ provider: 'mock', db, maxRetries: 0 });
      const response = await client.completeWithRetry(
        'resume_extract',
        { messages: [{ role: 'user', content: 'Верни JSON: {"ok": true}' }] },
        { candidateId: 'cand-1', vacancyId: 'vac-1', promptTemplateId: 'tpl-1', promptTemplateVersion: 1 },
      );
      assert.ok(response.text.length > 0);

      const rows = await db.selectFrom('llm_calls').selectAll().execute();
      assert.equal(rows.length, 1);
      const row = rows[0]!;
      assert.equal(row.status, 'ok');
      assert.equal(row.operation, 'resume_extract');
      assert.equal(row.provider, 'mock');
      assert.equal(row.attempts, 1);
      assert.equal(row.candidate_id, 'cand-1');
      assert.equal(row.vacancy_id, 'vac-1');
      assert.equal(row.prompt_template_id, 'tpl-1');
      assert.equal(row.prompt_template_version, 1);
      assert.equal(row.error, null);
      assert.ok(typeof row.prompt_tokens === 'number' && row.prompt_tokens > 0);
      assert.ok(typeof row.completion_tokens === 'number' && row.completion_tokens > 0);
      assert.match(String(row.request), /messages/);
      assert.match(String(row.response), /"provider":"mock"/);
      assert.ok(row.created_at.length > 0);
    } finally {
      await db.destroy();
    }
  });

  test('неуспешный вызов записывается со статусом error', async () => {
    const db = await prepareDatabase();
    const restore = patchFetch(async () => new Response('{"error":"bad"}', { status: 400, headers: { 'content-type': 'application/json' } }));
    try {
      const client = new LlmClient({ provider: 'openai', db, maxRetries: 2 });
      await assert.rejects(client.completeWithRetry('text_naturalness', { messages: [{ role: 'user', content: 'x' }] }));
      const rows = await db.selectFrom('llm_calls').selectAll().execute();
      assert.equal(rows.length, 1);
      const row = rows[0]!;
      assert.equal(row.status, 'error');
      assert.equal(row.attempts, 1);
      assert.match(String(row.error), /llm_bad_request/);
      assert.equal(row.response, null);
    } finally {
      restore();
      await db.destroy();
    }
  });

  test('длинные сообщения усечены до 8000 символов', async () => {
    const db = await prepareDatabase();
    try {
      const longText = 'р'.repeat(20_000);
      const client = new LlmClient({ provider: 'mock', db, maxRetries: 0 });
      await client.completeWithRetry('resume_extract', { messages: [{ role: 'user', content: longText }] });
      const rows = await db.selectFrom('llm_calls').selectAll().execute();
      const stored = JSON.parse(String(rows[0]!.request)) as { messages: Array<{ content: string; truncated: boolean }> };
      assert.equal(stored.messages[0]!.content.length, 8_000);
      assert.equal(stored.messages[0]!.truncated, true);
    } finally {
      await db.destroy();
    }
  });
});

/* ------------------------------------------------------------------ */
/* PromptRegistry                                                      */
/* ------------------------------------------------------------------ */

describe('PromptRegistry', () => {
  test('get возвращает активную версию DEFAULT_PROMPTS из миграции', async () => {
    const db = await prepareDatabase();
    try {
      const registry = new PromptRegistry(db);
      const template = await registry.get('resume_extract');
      assert.equal(template.code, 'resume_extract');
      assert.equal(template.version, 1);
      assert.equal(template.isActive, true);
      assert.ok(template.variables.includes('resumeText'));
      assert.ok(template.variables.includes('fileName'));
      assert.ok(template.body.length > 0);

      const all = await registry.list();
      const codes = [...new Set(all.map((item) => item.code))].sort();
      assert.deepEqual(codes, [
        'comment_analysis',
        'decision_explain',
        'interview_questions',
        'requirement_match',
        'resume_extract',
        'text_naturalness',
      ]);
    } finally {
      await db.destroy();
    }
  });

  test('render подставляет переменные и считает missing', async () => {
    const db = await prepareDatabase();
    try {
      const registry = new PromptRegistry(db);
      const full = await registry.render('resume_extract', { resumeText: 'Иван Иванов', fileName: 'cv.pdf' });
      assert.equal(full.missing.length, 0);
      assert.match(full.text, /cv\.pdf/);
      assert.match(full.text, /Иван Иванов/);
      assert.equal(full.version, 1);
      assert.ok(full.templateId.length > 0);

      const partial = await registry.render('resume_extract', { resumeText: 'только текст' });
      assert.deepEqual(partial.missing, ['fileName']);
    } finally {
      await db.destroy();
    }
  });

  test('strict=true с незаполненными переменными → ValidationError', async () => {
    const db = await prepareDatabase();
    try {
      const registry = new PromptRegistry(db);
      await assert.rejects(
        registry.render('resume_extract', {}, { strict: true }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.deepEqual((error.details as { missing: string[] }).missing.sort(), ['fileName', 'resumeText']);
          return true;
        },
      );
    } finally {
      await db.destroy();
    }
  });

  test('неизвестный код → NotFoundError', async () => {
    const db = await prepareDatabase();
    try {
      const registry = new PromptRegistry(db);
      await assert.rejects(
        registry.get('unknown_template'),
        (error: unknown) => (error as { code?: string }).code === 'not_found',
      );
    } finally {
      await db.destroy();
    }
  });

  test('createVersion создаёт новую активную версию и деактивирует старую', async () => {
    const db = await prepareDatabase();
    try {
      const registry = new PromptRegistry(db);
      const created = await registry.createVersion({
        code: 'resume_extract',
        title: 'Извлечение профиля (v2)',
        body: 'Профиль: {{resumeText}} {{extraVar}}',
        variables: ['resumeText'],
      });
      assert.equal(created.version, 2);
      assert.equal(created.isActive, true);
      // Переменная из тела, не объявленная явно, добавляется автоматически.
      assert.deepEqual(created.variables.sort(), ['extraVar', 'resumeText']);

      const active = await registry.get('resume_extract');
      assert.equal(active.version, 2);
      assert.equal(active.id, created.id);

      const versions = await registry.list({ code: 'resume_extract' });
      assert.equal(versions.length, 2);
      assert.equal(versions[0]!.version, 2);
      assert.equal(versions[1]!.version, 1);
      assert.equal(versions[1]!.isActive, false);

      const activeOnly = await registry.list({ code: 'resume_extract', activeOnly: true });
      assert.equal(activeOnly.length, 1);
      assert.equal(activeOnly[0]!.version, 2);
    } finally {
      await db.destroy();
    }
  });

  test('createVersion валидирует вход', async () => {
    const db = await prepareDatabase();
    try {
      const registry = new PromptRegistry(db);
      await assert.rejects(
        registry.createVersion({ code: '', title: 'x', body: 'y', variables: [] }),
        (error: unknown) => error instanceof ValidationError,
      );
    } finally {
      await db.destroy();
    }
  });
});

/* ------------------------------------------------------------------ */
/* completeJson                                                        */
/* ------------------------------------------------------------------ */

describe('LlmClient.completeJson', () => {
  test('возвращает разобранные данные и сам ответ', async () => {
    const restore = patchFetch(async () => openAiChatResponse('```json\n{"verdict":"hold"}\n```'));
    try {
      const client = new LlmClient({ provider: 'openai', maxRetries: 0 });
      const { data, response } = await client.completeJson<{ verdict: string }>('text_naturalness', {
        messages: [{ role: 'user', content: 'x' }],
      });
      assert.deepEqual(data, { verdict: 'hold' });
      assert.equal(response.provider, 'openai');
      assert.equal(topLevelKeys(data).length, 1);
    } finally {
      restore();
    }
  });

  test('не-JSON ответ → LlmError из extractJson', async () => {
    const restore = patchFetch(async () => openAiChatResponse('модель не справилась'));
    try {
      const client = new LlmClient({ provider: 'openai', maxRetries: 0 });
      await assert.rejects(
        client.completeJson('text_naturalness', { messages: [{ role: 'user', content: 'x' }] }),
        (error: unknown) => error instanceof LlmError && error.code === 'llm_bad_response',
      );
    } finally {
      restore();
    }
  });
});
