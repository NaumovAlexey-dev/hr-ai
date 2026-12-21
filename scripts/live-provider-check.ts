/**
 * Проверка контура внешнего провайдера модели.
 *
 * Запросы уходят на локальный сервер модели по OpenAI API. Ответы содержательные
 * и различаются по входу: каждой операции соответствует собственный разбор. Проверяется весь путь: запрос по HTTP, JSON-режим, разбор ответа,
 * валидация и запись результата в базу.
 *
 *   node scripts/llm-local-server.mjs &
 *   LLM_BASE_URL=http://127.0.0.1:11436/v1 node scripts/live-provider-check.ts
 */
import { readFile } from 'node:fs/promises';
import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import { seedDatabase } from '../src/db/seed.ts';
import { resetConfigCache } from '../src/config/env.ts';
import { CandidateService } from '../src/services/candidateService.ts';
import { SemanticMatchService } from '../src/services/semanticMatchService.ts';
import { InterviewQuestionService } from '../src/services/interviewQuestionService.ts';
import { CommentAnalysisService } from '../src/services/commentAnalysisService.ts';

process.env.LOG_LEVEL = 'error';
process.env.LLM_PROVIDER = 'local';
process.env.LLM_BASE_URL = process.env.LLM_BASE_URL ?? 'http://127.0.0.1:11436/v1';
process.env.LLM_MODEL = process.env.LLM_MODEL ?? 'agent-llm';
process.env.LLM_API_KEY = process.env.LLM_API_KEY ?? 'agent';
process.env.LLM_TIMEOUT_MS = '30000';
process.env.LLM_MAX_RETRIES = '1';
process.env.LLM_TEMPERATURE = '0';
process.env.RESUME_LLM_ENRICH = 'true';
resetConfigCache();

const db = createDb('sqlite::memory:');
const migrated = await migrateToLatest(db);
if (migrated.error) throw migrated.error;
await seedDatabase(db);

const vacancy = await db
  .selectFrom('vacancies')
  .select(['id', 'title'])
  .orderBy('created_at')
  .limit(1)
  .executeTakeFirstOrThrow();

const buffer = new Uint8Array(await readFile(new URL('../tests/fixtures/sample-resume.pdf', import.meta.url)));
const candidates = new CandidateService(db);
const startedUpload = Date.now();
const uploaded = await candidates.uploadResume({
  fileName: 'sample-resume.pdf',
  mimeType: 'application/pdf',
  buffer,
  mode: 'sync',
});
const uploadMs = Date.now() - startedUpload;
if ('queued' in uploaded) throw new Error('ожидался синхронный разбор');
const candidateId = uploaded.candidate.id;

const startedSemantic = Date.now();
const semantic = await new SemanticMatchService(db).match({ candidateId, vacancyId: vacancy.id });
const semanticMs = Date.now() - startedSemantic;

const startedQuestions = Date.now();
const questions = await new InterviewQuestionService(db).generate({
  candidateId,
  vacancyId: vacancy.id,
  regenerate: true,
});
const questionsMs = Date.now() - startedQuestions;

const startedComment = Date.now();
const comment = await new CommentAnalysisService(db).analyze({
  candidateId,
  vacancyId: vacancy.id,
  comment:
    'Схемы читает уверенно, электромонтаж подтвердил на примере. ' +
    'Базы данных не знает совсем — на вопросы по SQL ответить не смог. ' +
    'Мотивация слабая: о смене работы говорит без интереса.',
});
const commentMs = Date.now() - startedComment;

console.log(
  JSON.stringify(
    {
      provider: 'local',
      baseUrl: process.env.LLM_BASE_URL,
      model: process.env.LLM_MODEL,
      vacancy: vacancy.title,
      upload: {
        candidate: uploaded.candidate.fullName,
        skills: uploaded.skills,
        enrichment: uploaded.enrichment,
        latencyMs: uploadMs,
      },
      semantic: {
        requested: semantic.report.requestedRequirements.length,
        findings: semantic.report.findings.length,
        confirmed: semantic.report.confirmed,
        rejected: semantic.report.rejected,
        provider: semantic.report.provider,
        error: semantic.report.error,
        latencyMs: semanticMs,
      },
      questions: {
        items: questions.items.length,
        first: questions.items[0]?.question ?? null,
        latencyMs: questionsMs,
      },
      comment: {
        confirmed: comment.analysis?.confirmed?.length ?? 0,
        refuted: comment.analysis?.refuted?.length ?? 0,
        risks: comment.analysis?.risks?.length ?? 0,
        contradictions: comment.analysis?.contradictions?.length ?? 0,
        summary: comment.analysis?.summary ?? null,
        latencyMs: commentMs,
      },
    },
    null,
    2,
  ),
);

await db.destroy();
