/**
 * Заглушка OpenAI-совместимого скилла для проверки скрипта openclaw-smoke.mjs.
 *
 * Отвечает как корректный скилл: определяет задачу по признакам промпта и
 * возвращает готовый JSON строкой в choices[0].message.content.
 *
 * Запуск: node scripts/openclaw-fake-skill.mjs [порт] [--broken]
 *   --broken — имитирует типовую ошибку: возвращает объект вместо строки.
 *
 * Эмулятор различает все четыре задачи, как это должен делать настоящий скилл.
 */
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 8099);
const broken = process.argv.includes('--broken');
const REQUIREMENT_ID = 'a1b2c3d4-1111-2222-3333-444455556666';

function detectKind(prompt) {
  // Порядок обязателен: в задачах 2-4 тоже встречается requirementId, поэтому
  // сначала самые специфичные признаки — разбор комментария, затем вопросы.
  if (/"confirmed"\s*:|refuted|contradictions/.test(prompt)) return 'comment';
  if (/"questions"\s*:|lookFor/.test(prompt)) return 'interview';
  if (/"matches"\s*:/.test(prompt)) return 'match';
  if (/"fullName"\s*:|hardSkills/.test(prompt)) return 'extract';
  return 'unknown';
}

function answerFor(kind) {
  if (kind === 'extract') {
    return {
      fullName: 'Волков Артём Игоревич',
      position: 'Инженер-технолог',
      experienceYears: 6,
      experienceText: 'ООО «ТехноПроект», инженер-технолог, 2020–2026',
      education: 'МГТУ им. Баумана, технология машиностроения',
      educationLevel: 'высшее',
      age: 28,
      hardSkills: ['Чтение схем', 'Проектирование оснастки'],
      softSkills: [],
      tools: ['SolidWorks', 'AutoCAD'],
      languages: [],
      companies: ['ООО «ТехноПроект»'],
      cities: ['Екатеринбург'],
      emails: ['a.volkov@example.com'],
      phones: ['+7 912 345-67-89'],
      warnings: [],
    };
  }
  if (kind === 'match') {
    return {
      matches: [
        {
          requirementId: REQUIREMENT_ID,
          covered: false,
          method: 'resume',
          evidence: '',
          confidence: 0.6,
          reason: 'блочная кабельная аппаратура в резюме не упомянута',
        },
      ],
    };
  }
  if (kind === 'comment') {
    return {
      confirmed: ['Чтение электрических схем'],
      refuted: ['Знание блочной кабельной аппаратуры'],
      risks: ['Мотивация слабая'],
      toVerify: ['Уточнить группу допуска по электробезопасности'],
      contradictions: [
        'В резюме требование «Знание блочной кабельной аппаратуры» выглядело подтверждённым, на встрече — нет',
      ],
      summary: 'Технически подготовлен, но опыт ограничен: аппаратуру не знает.',
    };
  }
  if (kind === 'interview') {
    return {
      questions: [
        {
          requirementId: REQUIREMENT_ID,
          question: 'С какими типами блочной кабельной аппаратуры вы работали и на каком объекте?',
          lookFor: 'называет конкретные типы и место применения',
          proof: 'пример из практики с объектом',
        },
      ],
    };
  }
  return { note: 'задача не распознана' };
}

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    if (req.method !== 'POST' || !req.url.includes('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }

    let prompt = '';
    try {
      const parsed = JSON.parse(body);
      prompt = parsed?.messages?.[0]?.content ?? '';
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad request' } }));
      return;
    }

    const kind = detectKind(prompt);
    const answer = answerFor(kind);
    // Ошибка, которую скрипт должен поймать: объект вместо JSON-строки.
    const content = broken ? answer : JSON.stringify(answer);

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-fake',
        object: 'chat.completion',
        model: 'fake-openclaw-skill',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 900, completion_tokens: 120 },
      }),
    );
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Заглушка скилла слушает http://127.0.0.1:${port}/v1${broken ? ' (режим ошибки)' : ''}`);
});
