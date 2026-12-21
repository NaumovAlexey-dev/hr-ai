#!/usr/bin/env node
/**
 * Проверка совместимости скилла OpenClaw с нашей системой.
 *
 * Запуск:
 *   node scripts/openclaw-smoke.mjs http://openclaw.company.local:8080/v1 [ключ]
 *
 * Что делает: отправляет четыре типовых запроса (разбор комментария рекрутера,
 * вопросы к интервью, сопоставление требований, извлечение профиля) в формате,
 * который реально шлёт наша система, и проверяет, что ответ разбирается и
 * содержит нужные поля.
 *
 * Зачем отдельный скрипт: интеграция ломается не на «неверном API», а на мелочах —
 * ответ объектом вместо строки, идентификатор требования не тот, что передали,
 * пустой `content`. Такие ошибки дешевле поймать до передачи в эксплуатацию.
 */

const baseUrl = (process.argv[2] ?? '').replace(/\/+$/, '');
const apiKey = process.argv[3] ?? '';

if (!baseUrl) {
  console.error('Укажите адрес скилла: node scripts/openclaw-smoke.mjs http://host:port/v1 [ключ]');
  process.exit(2);
}

const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
const REQUIREMENT_ID = 'a1b2c3d4-1111-2222-3333-444455556666';

/** Запрос в том же виде, в каком его отправляет система. */
async function ask(prompt, label) {
  const started = Date.now();
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: 'openclaw-hr-skill',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0,
        max_tokens: 2000,
        response_format: { type: 'json_object' },
      }),
    });
  } catch (error) {
    // Причина недоступности важнее технического текста: чаще всего это неверный
    // адрес, закрытый порт или отсутствующий сертификат.
    const cause = error?.cause?.code ?? error?.cause?.message ?? error?.message ?? 'неизвестно';
    throw new Error(`${label}: скилл недоступен по адресу ${endpoint} (${cause})`);
  }

  const text = await response.text();
  const latency = Date.now() - started;

  if (!response.ok) {
    throw new Error(`${label}: HTTP ${response.status} — ${text.slice(0, 200)}`);
  }

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`${label}: ответ не является JSON — ${text.slice(0, 200)}`);
  }

  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new Error(
      `${label}: choices[0].message.content пуст или не строка. Ответ задачи обязан быть СТРОКОЙ с JSON внутри.`,
    );
  }

  let data;
  try {
    data = JSON.parse(content);
  } catch {
    throw new Error(`${label}: content не разбирается как JSON — ${content.slice(0, 200)}`);
  }

  return { data, latency, model: payload.model ?? '—', usage: payload.usage ?? null };
}

/** Задача 1: извлечение профиля. */
async function checkExtraction() {
  const prompt = [
    'Ты — модуль нормализации данных HR-системы. На вход подан текст резюме, извлечённый из PDF.',
    'Задача: вернуть строго валидный JSON без пояснений и без markdown-обёртки.',
    '',
    'Схема ответа:',
    '{',
    '  "fullName": string|null,',
    '  "position": string|null,',
    '  "experienceYears": number|null,',
    '  "experienceText": string|null,',
    '  "education": string|null,',
    '  "educationLevel": "высшее"|"среднее профессиональное"|"неоконченное высшее"|"среднее"|null,',
    '  "hardSkills": string[],',
    '  "softSkills": string[],',
    '  "tools": string[],',
    '  "languages": string[],',
    '  "companies": string[],',
    '  "cities": string[],',
    '  "emails": string[],',
    '  "phones": string[],',
    '  "warnings": string[]',
    '}',
    '',
    'Имя файла: volkov.pdf',
    'Текст резюме:',
    '---',
    'Волков Артём Игоревич, 28 лет. Инженер-технолог, 6 лет опыта.',
    'ООО «ТехноПроект», 2020–2026: проектирование оснастки, чтение схем.',
    'МГТУ им. Баумана, технология машиностроения, высшее.',
    'Навыки: SolidWorks, AutoCAD, чтение схем. a.volkov@example.com, +7 912 345-67-89',
    '---',
  ].join('\n');

  const { data, latency, model, usage } = await ask(prompt, 'Извлечение профиля');

  const problems = [];
  if (!('fullName' in data)) problems.push('нет поля fullName');
  if (!Array.isArray(data.hardSkills)) problems.push('hardSkills не массив');
  if (data.fullName !== null && typeof data.fullName !== 'string') problems.push('fullName не строка и не null');
  if (data.experienceYears !== null && typeof data.experienceYears !== 'number') {
    problems.push('experienceYears не число и не null');
  }

  return { name: 'Извлечение профиля', ok: problems.length === 0, problems, latency, model, usage, data };
}

/** Задача 2: семантическое сопоставление требований. */
async function checkMatching() {
  const prompt = [
    'Ты — эксперт по подбору персонала. Определи, подтверждает ли резюме каждое требование вакансии.',
    '',
    'Верни строго валидный JSON:',
    '{ "matches": [ { "requirementId": string, "covered": boolean, "method": "resume"|"interview"|"test"|"document"|"unknown", "evidence": string, "confidence": number } ] }',
    '',
    'Требования вакансии (JSON):',
    JSON.stringify(
      [
        {
          requirementId: REQUIREMENT_ID,
          text: 'Знание блочной кабельной аппаратуры',
          critical: true,
          verificationMethod: 'Резюме + техническое интервью',
        },
      ],
      null,
      1,
    ),
    '',
    'Профиль кандидата (JSON):',
    JSON.stringify({ fullName: 'Волков Артём Игоревич', experienceYears: 6, skills: ['Чтение схем'] }, null, 1),
    '',
    'Текст резюме:',
    '---',
    'Электромонтажник 5 разряда, 6 лет опыта. Допуск по электробезопасности IV группы. Читаю схемы.',
    '---',
  ].join('\n');

  const { data, latency, model, usage } = await ask(prompt, 'Сопоставление требований');

  const problems = [];
  if (!Array.isArray(data.matches)) {
    problems.push('нет массива matches');
  } else {
    if (data.matches.length === 0) problems.push('matches пуст — должно быть по одной записи на требование');
    const first = data.matches[0] ?? {};
    if (first.requirementId !== REQUIREMENT_ID) {
      problems.push(`requirementId не совпадает с переданным: получено «${first.requirementId}»`);
    }
    if (typeof first.covered !== 'boolean') problems.push('covered не boolean');
    if (first.confidence !== undefined && (typeof first.confidence !== 'number' || first.confidence < 0 || first.confidence > 1)) {
      problems.push('confidence вне диапазона 0..1');
    }
  }

  return { name: 'Сопоставление требований', ok: problems.length === 0, problems, latency, model, usage, data };
}

/** Задача 3: вопросы к интервью. */
async function checkInterviewQuestions() {
  const prompt = [
    'Ты — опытный HR-эксперт промышленного предприятия. Резюме НЕ подтвердило некоторые требования вакансии.',
    'Составь по каждому требованию проверочный вопрос для интервью.',
    '',
    'Верни строго валидный JSON без пояснений и markdown:',
    '{ "questions": [ { "requirementId": string, "question": string, "lookFor": string, "proof": string } ] }',
    '',
    'Требования без подтверждения (JSON):',
    JSON.stringify(
      [
        {
          requirementId: REQUIREMENT_ID,
          text: 'Знание блочной кабельной аппаратуры',
          critical: true,
          verificationMethod: 'Резюме + техническое интервью',
        },
      ],
      null,
      1,
    ),
    '',
    'Профиль кандидата (JSON):',
    JSON.stringify({ fullName: 'Волков Артём Игоревич', experienceYears: 6 }, null, 1),
    '',
    'Текст резюме:',
    '---',
    'Электромонтажник 5 разряда, 6 лет опыта. Допуск по электробезопасности IV группы.',
    '---',
  ].join('\n');

  const { data, latency, model, usage } = await ask(prompt, 'Вопросы к интервью');

  const problems = [];
  if (!Array.isArray(data.questions)) {
    problems.push('нет массива questions');
  } else {
    if (data.questions.length === 0) problems.push('questions пуст — должен быть вопрос на каждое требование');
    const first = data.questions[0] ?? {};
    if (first.requirementId !== REQUIREMENT_ID) {
      problems.push(`requirementId не совпадает с переданным: получено «${first.requirementId}»`);
    }
    if (typeof first.question !== 'string' || first.question.trim().length < 10) {
      problems.push('question пуст или слишком короткий');
    }
    if (first.lookFor !== undefined && typeof first.lookFor !== 'string') problems.push('lookFor не строка');
  }

  return { name: 'Вопросы к интервью', ok: problems.length === 0, problems, latency, model, usage, data };
}

/** Задача 4: разбор комментария рекрутера по итогам собеседования. */
async function checkCommentAnalysis() {
  const prompt = [
    'Ты — эксперт по подбору персонала. Рекрутер провёл собеседование и записал',
    'впечатления свободным текстом. Разбери этот комментарий и покажи, что он меняет.',
    '',
    'Верни строго валидный JSON без пояснений и markdown:',
    '{',
    '  "confirmed": string[],',
    '  "refuted": string[],',
    '  "risks": string[],',
    '  "toVerify": string[],',
    '  "contradictions": string[],',
    '  "summary": string',
    '}',
    '',
    'Требования вакансии (JSON):',
    JSON.stringify(
      [{ text: 'Знание блочной кабельной аппаратуры', critical: true, verificationMethod: 'Резюме + техническое интервью' }],
      null,
      1,
    ),
    '',
    'Профиль кандидата по резюме (JSON):',
    JSON.stringify(
      { fullName: 'Волков Артём Игоревич', experienceYears: 6, требованияПоРезюме: [{ requirement: 'Знание блочной кабельной аппаратуры', confirmedByResume: true }] },
      null,
      1,
    ),
    '',
    'Комментарий рекрутера по итогам собеседования:',
    '---',
    'Чтение схем подтвердил уверенно. Блочную кабельную аппаратуру не знает, с такой не работал. Мотивация слабая.',
    '---',
  ].join('\n');

  const { data, latency, model, usage } = await ask(prompt, 'Разбор комментария');

  const problems = [];
  for (const field of ['confirmed', 'refuted', 'risks', 'toVerify', 'contradictions']) {
    if (!Array.isArray(data[field])) problems.push(`поле ${field} должно быть массивом`);
  }
  if (typeof data.summary !== 'string') problems.push('summary должен быть строкой');
  if (Array.isArray(data.refuted) && data.refuted.length === 0) {
    problems.push('refuted пуст, хотя в комментарии сказано «не знает, не работал»');
  }

  return { name: 'Разбор комментария', ok: problems.length === 0, problems, latency, model, usage, data };
}

async function main() {
  console.log(`Проверка скилла OpenClaw: ${endpoint}`);
  console.log(apiKey ? 'Авторизация: Bearer-ключ задан' : 'Авторизация: без ключа');
  console.log('');

  // Порядок совпадает с порядком распознавания задач в скилле: разбор
  // комментария проверяем первым, потому что его признаки самые специфичные.
  const checks = [
    { label: 'Разбор комментария', run: checkCommentAnalysis },
    { label: 'Вопросы к интервью', run: checkInterviewQuestions },
    { label: 'Сопоставление требований', run: checkMatching },
    { label: 'Извлечение профиля', run: checkExtraction },
  ];
  const results = [];

  for (const check of checks) {
    try {
      results.push(await check.run());
    } catch (error) {
      results.push({ name: check.label, ok: false, problems: [String(error.message ?? error)], latency: null });
    }
  }

  let failed = 0;
  for (const result of results) {
    const mark = result.ok ? '✓' : '✗';
    if (!result.ok) failed += 1;
    const timing = result.latency === null ? '' : ` · ${result.latency} мс`;
    console.log(`${mark} ${result.name}${timing}${result.model ? ` · модель ${result.model}` : ''}`);
    for (const problem of result.problems) console.log(`    — ${problem}`);
    if (result.ok && result.data) {
      const preview = JSON.stringify(result.data).slice(0, 160);
      console.log(`    ответ: ${preview}${preview.length >= 160 ? '…' : ''}`);
    }
  }

  console.log('');
  if (failed === 0) {
    console.log('Итог: скилл совместим с системой. Все четыре задачи отвечают корректно.');
    return 0;
  }

  console.log(`Итог: не пройдено проверок — ${failed} из ${results.length}. Смотрите замечания выше.`);
  return 1;
}

main()
  .then((code) => {
    // Явный код возврата: провал проверки не должен выглядеть успехом в CI.
    process.exit(typeof code === 'number' ? code : 0);
  })
  .catch((error) => {
    console.error(`Непредвиденная ошибка: ${error?.stack ?? error}`);
    process.exit(1);
  });
