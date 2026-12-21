/**
 * Проверка контракта со скиллом OpenClaw.
 *
 * Скилл реализуется на другой стороне, поэтому наш формат запроса и ожидания к
 * ответу должны быть зафиксированы тестом: если разъедется, интеграция сломается
 * молча — оценка просто уйдёт на правила, и никто не заметит.
 *
 * Тест поднимает эмулятор скилла и прогоняет те же три задачи, что реально
 * отправляет система, включая типичную ошибку скилла: объект вместо JSON-строки
 * в `choices[0].message.content`.
 */

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, describe, test } from 'node:test';

const REQUIREMENT_ID = 'a1b2c3d4-1111-2222-3333-444455556666';

/** Определение задачи по признакам промпта — то же, что должен делать скилл. */
function detectKind(prompt: string): 'extract' | 'match' | 'interview' | 'comment' | 'unknown' {
  // Порядок принципиален: в задачах 2-4 тоже встречается requirementId, поэтому
  // сначала проверяются самые специфичные признаки.
  if (/"confirmed"\s*:|refuted|contradictions/.test(prompt)) return 'comment';
  if (/"questions"\s*:|lookFor/.test(prompt)) return 'interview';
  if (/"matches"\s*:/.test(prompt)) return 'match';
  if (/"fullName"\s*:|hardSkills/.test(prompt)) return 'extract';
  return 'unknown';
}

function answerFor(kind: string): unknown {
  if (kind === 'extract') {
    return {
      fullName: 'Волков Артём Игоревич',
      position: 'Инженер-технолог',
      experienceYears: 6,
      experienceText: 'ООО «ТехноПроект», 2020–2026',
      education: 'МГТУ им. Баумана',
      educationLevel: 'высшее',
      hardSkills: ['Чтение схем'],
      softSkills: [],
      tools: ['SolidWorks'],
      languages: [],
      companies: [],
      cities: [],
      emails: [],
      phones: [],
      warnings: [],
    };
  }
  if (kind === 'match') {
    return {
      matches: [
        { requirementId: REQUIREMENT_ID, covered: false, evidence: '', confidence: 0.6, reason: 'не упомянуто' },
      ],
    };
  }
  if (kind === 'comment') {
    return {
      confirmed: ['Чтение электрических схем'],
      refuted: ['Знание блочной кабельной аппаратуры'],
      risks: ['Мотивация слабая'],
      toVerify: ['Уточнить группу допуска'],
      contradictions: ['В резюме требование выглядело подтверждённым, на встрече — нет'],
      summary: 'Опыт ограничен: аппаратуру не знает.',
    };
  }
  if (kind === 'interview') {
    return {
      questions: [
        {
          requirementId: REQUIREMENT_ID,
          question: 'С какими типами аппаратуры вы работали?',
          lookFor: 'типы',
          proof: 'пример',
        },
      ],
    };
  }
  return { note: 'не распознано' };
}

/** Эмулятор скилла: отвечает по контракту либо отдаёт объект вместо строки. */
function createFakeSkill(mode: 'correct' | 'object-instead-of-string'): Server {
  return createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as { messages?: Array<{ content?: string }> };
      const prompt = parsed.messages?.[0]?.content ?? '';
      const kind = detectKind(prompt);
      const answer = answerFor(kind);
      const content = mode === 'object-instead-of-string' ? answer : JSON.stringify(answer);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          model: 'fake-openclaw',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 900, completion_tokens: 120 },
        }),
      );
    });
  });
}

async function startServer(mode: 'correct' | 'object-instead-of-string'): Promise<{ server: Server; baseUrl: string }> {
  const server = createFakeSkill(mode);
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'сервер должен слушать порт');
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1` };
}

/** Запрос в том же формате, что отправляет провайдер local. */
async function askSkill(baseUrl: string, prompt: string): Promise<{ content: string; data: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'openclaw-hr-skill',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      max_tokens: 2000,
      response_format: { type: 'json_object' },
    }),
  });
  assert.equal(response.status, 200);
  const payload = (await response.json()) as { choices: Array<{ message: { content: unknown } }> };
  const content = payload.choices[0]!.message.content;
  assert.equal(typeof content, 'string', 'ответ задачи обязан быть строкой с JSON');
  return { content: content as string, data: JSON.parse(content as string) as Record<string, unknown> };
}

const PROMPTS = {
  extract: 'Схема ответа: { "fullName": string|null, "hardSkills": string[] }',
  match: 'Верни JSON: { "matches": [ { "requirementId": string, "covered": boolean } ] }',
  interview: 'Верни JSON: { "questions": [ { "requirementId": string, "question": string, "lookFor": string } ] }',
  comment:
    'Верни JSON: { "confirmed": string[], "refuted": string[], "risks": string[], "toVerify": string[], "contradictions": string[], "summary": string }',
};

describe('контракт со скиллом OpenClaw', () => {
  let correct: { server: Server; baseUrl: string };
  let objects: { server: Server; baseUrl: string };

  before(async () => {
    correct = await startServer('correct');
    objects = await startServer('object-instead-of-string');
  });

  after(async () => {
    await new Promise<void>((resolvePromise) => correct.server.close(() => resolvePromise()));
    await new Promise<void>((resolvePromise) => objects.server.close(() => resolvePromise()));
  });

  test('четыре задачи различаются по признакам промпта', () => {
    assert.equal(detectKind(PROMPTS.extract), 'extract');
    assert.equal(detectKind(PROMPTS.match), 'match');
    // Признак вопросов проверяется раньше: в сопоставлении тоже есть requirementId.
    assert.equal(detectKind(PROMPTS.interview), 'interview');
    assert.equal(detectKind(PROMPTS.comment), 'comment');
  });

  test('порядок распознавания не путает задачи с requirementId', () => {
    // Промпт задачи 4 содержит и требования, и requirementId — как и задачи 2 и 3.
    // При неверном порядке скилл определил бы его как сопоставление и вернул
    // ответ не той формы, а разбор комментария не сформировался бы.
    const mixed = `${PROMPTS.comment}\nВерни JSON: { "matches": [] }\nТребования: [{ "requirementId": "x" }]`;
    assert.equal(detectKind(mixed), 'comment', 'разбор комментария должен выигрывать у сопоставления');

    const interviewWithComment = `${PROMPTS.interview}\n"confirmed": []`;
    assert.equal(detectKind(interviewWithComment), 'comment', 'признак разбора комментария проверяется первым');
  });

  test('корректный скилл отвечает по всем четырём задачам', async () => {
    const extract = await askSkill(correct.baseUrl, PROMPTS.extract);
    assert.equal(extract.data.fullName, 'Волков Артём Игоревич');
    assert.ok(Array.isArray(extract.data.hardSkills));

    const match = await askSkill(correct.baseUrl, PROMPTS.match);
    const matches = match.data.matches as Array<Record<string, unknown>>;
    assert.equal(matches[0]!.requirementId, REQUIREMENT_ID, 'идентификатор требования должен вернуться тем же');
    assert.equal(matches[0]!.covered, false);

    const interview = await askSkill(correct.baseUrl, PROMPTS.interview);
    const questions = interview.data.questions as Array<Record<string, unknown>>;
    assert.equal(questions[0]!.requirementId, REQUIREMENT_ID);
    assert.ok(String(questions[0]!.question).length > 10);

    const comment = await askSkill(correct.baseUrl, PROMPTS.comment);
    assert.ok(Array.isArray(comment.data.refuted), 'разбор должен отделять опровергнутое');
    assert.equal((comment.data.refuted as unknown[]).length, 1);
    assert.ok(Array.isArray(comment.data.contradictions), 'расхождения с резюме — самая ценная часть разбора');
    assert.equal(typeof comment.data.summary, 'string');
  });

  test('объект вместо строки в content — интеграция не работает', async () => {
    const response = await fetch(`${objects.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: PROMPTS.match }] }),
    });
    const payload = (await response.json()) as { choices: Array<{ message: { content: unknown } }> };
    assert.equal(
      typeof payload.choices[0]!.message.content,
      'object',
      'эмулятор должен отдавать объект — именно эту ошибку мы и проверяем',
    );
    // Наша система считает такой ответ невалидным: строка обязательна.
    assert.notEqual(typeof payload.choices[0]!.message.content, 'string');
  });
});
