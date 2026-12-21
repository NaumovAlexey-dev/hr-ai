/**
 * Проверка системы на настоящей модели (не моке).
 *
 * Запускается вручную: поднимает локальный сервер модели по протоколу,
 * совместимому с OpenAI, и прогоняет два реальных обращения — разбор ответа
 * модели в JSON и генерацию вопросов к интервью через сервис.
 *
 *   LLM_BASE_URL=http://127.0.0.1:11434/v1 LLM_MODEL=qwen2.5:7b-tech \
 *     node scripts/live-llm-check.ts
 */
import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import { seedDatabase } from '../src/db/seed.ts';
import { resetConfigCache } from '../src/config/env.ts';
import { createLlmClient } from '../src/modules/llm/client.ts';
import { InterviewQuestionService } from '../src/services/interviewQuestionService.ts';

process.env.LOG_LEVEL = 'error';
process.env.LLM_PROVIDER = process.env.LLM_PROVIDER ?? 'local';
process.env.LLM_BASE_URL = process.env.LLM_BASE_URL ?? 'http://127.0.0.1:11434/v1';
process.env.LLM_MODEL = process.env.LLM_MODEL ?? 'qwen2.5:7b-tech';
process.env.LLM_API_KEY = process.env.LLM_API_KEY ?? 'local-model';
process.env.LLM_TIMEOUT_MS = process.env.LLM_TIMEOUT_MS ?? '240000';
process.env.LLM_MAX_RETRIES = '0';
process.env.LLM_TEMPERATURE = '0';
resetConfigCache();

const db = createDb('sqlite::memory:');
const migrated = await migrateToLatest(db);
if (migrated.error) throw migrated.error;
await seedDatabase(db);

const llm = createLlmClient({ db });

const startedAt = Date.now();
const direct = await llm.completeJson<{ ok: boolean; number: number }>(
  'live_check',
  {
    messages: [
      {
        role: 'user',
        content: 'Верни строго JSON без пояснений: {"ok": true, "number": 3}. Ответ только JSON.',
      },
    ],
    json: true,
  },
);
const directMs = Date.now() - startedAt;

const vacancy = await db
  .selectFrom('vacancies')
  .select(['id', 'title'])
  .orderBy('created_at')
  .limit(1)
  .executeTakeFirstOrThrow();
const candidate = await db
  .selectFrom('candidates')
  .select(['id', 'full_name'])
  .orderBy('created_at')
  .limit(1)
  .executeTakeFirstOrThrow();

const service = new InterviewQuestionService(db, llm);
const startedService = Date.now();
let questions: Awaited<ReturnType<InterviewQuestionService['generate']>> | null = null;
let serviceError: string | null = null;
try {
  questions = await service.generate({
    candidateId: candidate.id,
    vacancyId: vacancy.id,
    regenerate: true,
  });
} catch (error) {
  serviceError = error instanceof Error ? error.message : String(error);
}
const serviceMs = Date.now() - startedService;

console.log(
  JSON.stringify(
    {
      provider: llm.provider.name,
      model: process.env.LLM_MODEL,
      baseUrl: process.env.LLM_BASE_URL,
      direct: {
        ok: direct.data?.ok === true,
        number: direct.data?.number,
        latencyMs: directMs,
        attempts: direct.response.attempts ?? null,
      },
      interview: {
        vacancy: vacancy.title,
        candidate: candidate.full_name,
        items: questions?.items?.length ?? 0,
        provider: questions?.provider ?? null,
        model: questions?.model ?? null,
        latencyMs: serviceMs,
        error: serviceError,
      },
    },
    null,
    2,
  ),
);

await db.destroy();
