/**
 * Тесты сервисного слоя (сценарии использования) на реальной SQLite.
 *
 * Проверяется поведение, которое нельзя проверить чистыми функциями:
 *  - решение фиксирует СНИМОК расчёта и не перезаписывает прошлые решения;
 *  - альтернативные вакансии действительно предлагают лучшее соответствие;
 *  - ручные правки HR (`overrides`) имеют приоритет над автопарсингом;
 *  - CSV bias-аудита пригоден для отчётности (заголовок + расшифровка).
 */

import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Kysely } from 'kysely';

import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import { seedDatabase } from '../src/db/seed.ts';
import { SEED_CANDIDATES } from '../src/db/seedData.ts';
import type { Database } from '../src/db/schema.ts';
import { CandidateRepository, DecisionRepository, MatchRepository, VacancyRepository } from '../src/db/repositories.ts';
import { BiasService } from '../src/services/biasService.ts';
import { CandidateService } from '../src/services/candidateService.ts';
import { MatchingService } from '../src/services/matchingService.ts';

const DB_FILE = resolve(`./data/test-services-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
const DB_URL = `sqlite:${DB_FILE}`;
const PDF_PATH = new URL('./fixtures/sample-resume.pdf', import.meta.url);

let db: Kysely<Database>;
let matching: MatchingService;
let candidatesService: CandidateService;
let bias: BiasService;
let decisions: DecisionRepository;
let matches: MatchRepository;
let vacanciesRepo: VacancyRepository;
let candidatesRepo: CandidateRepository;
let vacancyByCode: Map<string, string>;
let candidateByKey: Map<string, string>;

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.LLM_PROVIDER = 'mock';
  process.env.DATABASE_URL = DB_URL;

  db = createDb(DB_URL);
  const migration = await migrateToLatest(db);
  assert.equal(migration.error, undefined, `миграции не применились: ${migration.error?.message}`);
  const report = await seedDatabase(db);
  assert.equal(report.vacancies, 6);
  assert.equal(report.candidates, 14);

  matching = new MatchingService(db);
  candidatesService = new CandidateService(db);
  bias = new BiasService(db);
  decisions = new DecisionRepository(db);
  matches = new MatchRepository(db);
  vacanciesRepo = new VacancyRepository(db);
  candidatesRepo = new CandidateRepository(db);

  vacancyByCode = new Map((await vacanciesRepo.list()).map((vacancy) => [vacancy.code ?? '', vacancy.id]));
  candidateByKey = new Map((await candidatesRepo.list()).map((candidate) => [candidate.fullName, candidate.id]));
});

after(async () => {
  if (db) await db.destroy();
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    await rm(`${DB_FILE}${suffix}`, { force: true });
  }
});

function idByCode(code: string): string {
  const id = vacancyByCode.get(code);
  assert.ok(id, `нет вакансии ${code}`);
  return id;
}

function idByKey(key: string): string {
  const seed = SEED_CANDIDATES.find((candidate) => candidate.key === key);
  assert.ok(seed);
  const id = candidateByKey.get(seed.fullName);
  assert.ok(id, `нет кандидата ${seed.fullName}`);
  return id;
}

describe('MatchingService.decide: неизменяемая история и снимок расчёта', () => {
  test('решение сохраняет снимок (reasons/discrepancies) и повторный вызов создаёт ВТОРУЮ запись', async () => {
    const candidateId = idByKey('kuznetsov');
    const vacancyId = idByCode('tech');
    const before = (await decisions.list({ vacancyId })).length;

    const first = await matching.decide({ candidateId, vacancyId, hrScore: 78, recruiterComment: 'первый прогон', decidedBy: 'test' });

    assert.ok(first.decision.reasons.length >= 4, `reasons=${first.decision.reasons.length}`);
    assert.ok(first.decision.reasons.some((reason) => reason.includes('Соответствие')), first.decision.reasons.join('\n'));
    assert.ok(Array.isArray(first.decision.discrepancies));
    assert.equal(first.decision.recruiterComment, 'первый прогон');
    assert.equal(first.breakdown.finalScore, first.decision.finalScore);
    assert.equal(first.breakdown.verdict, first.decision.verdict);

    const second = await matching.decide({ candidateId, vacancyId, hrScore: 20, recruiterComment: 'второй прогон' });
    assert.notEqual(second.decision.id, first.decision.id);

    const history = await decisions.list({ vacancyId });
    assert.equal(history.length, before + 2);

    // Снимок первого решения не должен «поплыть» после второго расчёта.
    const stored = await decisions.findById(first.decision.id);
    assert.ok(stored);
    assert.equal(stored.finalScore, first.decision.finalScore);
    assert.equal(stored.recruiterComment, 'первый прогон');
    assert.deepEqual(stored.reasons, first.decision.reasons);
    assert.deepEqual(stored.discrepancies, first.decision.discrepancies);
  });

  test('ручное перекрытие без обоснования отклоняется сервисом (ValidationError)', async () => {
    await assert.rejects(
      () => matching.decide({ candidateId: idByKey('belova'), vacancyId: idByCode('tech'), hrScore: 90, manualOverride: true }),
      (error: unknown) => (error as { code?: string }).code === 'validation_failed',
    );
  });

  test('альтернативные вакансии предлагают более высокое соответствие', async () => {
    const candidateId = idByKey('kuznetsov');
    const result = await matching.decide({ candidateId, vacancyId: idByCode('tech'), hrScore: 40 });

    assert.ok(result.alternatives.length > 0, 'нет альтернатив');
    for (let index = 1; index < result.alternatives.length; index += 1) {
      assert.ok(result.alternatives[index - 1].match >= result.alternatives[index].match, 'альтернативы не отсортированы');
    }
    const best = result.alternatives[0];
    assert.ok(
      best.match > result.decision.systemScore,
      `лучшая альтернатива ${best.title}=${best.match}% не выше текущей ${result.decision.systemScore}%`,
    );
    assert.ok(best.reason.length > 0);
    assert.ok(!result.alternatives.some((alternative) => alternative.vacancyId === idByCode('tech')), 'текущая вакансия попала в альтернативы');
  });
});

describe('MatchingService: пересчёт и текстовый контроль', () => {
  test('recomputeMatch сохраняет снимок соответствия и пояснения по требованиям', async () => {
    const candidateId = idByKey('volkov');
    const vacancyId = idByCode('electro');

    const result = await matching.recomputeMatch(candidateId, vacancyId);
    const stored = await matches.findCandidateVacancy(candidateId, vacancyId);
    const explanations = await matches.requirementMatches(candidateId, vacancyId);

    assert.ok(stored);
    assert.equal(stored.score, result.systemScore);
    assert.deepEqual(stored.missingCritical, result.missingCritical);
    assert.equal(explanations.length, result.evaluations.length);
    assert.ok(explanations.some((match) => match.covered), 'ни одно требование не подтверждено');
  });

  test('Сбой записи объяснений откатывает изменения пары', async t => {
    const c = idByKey('volkov'), v = idByCode('electro');
    await matching.recomputeMatch(c,v);
    await db.updateTable('candidate_vacancies').set({score: 12.34})
      .where('candidate_id','=',c).where('vacancy_id','=',v).execute();
    const before = await matches.requirementMatches(c,v);
    const replace = MatchRepository.prototype.replaceRequirementMatches;
    t.mock.method(MatchRepository.prototype,'replaceRequirementMatches',
      async function(this:MatchRepository) {
        await replace.call(this,c,v,[]);
        throw new Error('сбой записи');
      });
    await assert.rejects(matching.recomputeMatch(c,v), /сбой записи/);
    assert.equal((await matches.findCandidateVacancy(c,v))?.score,12.34);
    assert.deepEqual(await matches.requirementMatches(c,v),before);
    t.mock.restoreAll();
    await matching.recomputeMatch(c,v);
  });

  test('runTextCheck сохраняет результат детектора', async () => {
    const candidateId = idByKey('kravtsova');
    const check = await matching.runTextCheck(candidateId);

    assert.equal(check.candidateId, candidateId);
    assert.ok(check.percent >= 0 && check.percent <= 100);
    assert.ok(['human', 'mixed', 'ai_generated'].includes(check.verdict));
    assert.ok(Array.isArray(check.fragments));
  });

  test('view отдаёт кандидата, вакансию, расчёт и текст резюме', async () => {
    const candidateId = idByKey('smirnova');
    const vacancyId = idByCode('hr');
    const view = await matching.view(candidateId, vacancyId, false);

    assert.equal(view.candidate.id, candidateId);
    assert.equal(view.vacancy.id, vacancyId);
    assert.ok(view.score.evaluations.length > 0);
    assert.match(view.resumeText, /подбор/i);
  });
});

/**
 * Загрузка в синхронном режиме.
 *
 * По умолчанию сервис ставит разбор в очередь (для HTTP-запросов это правильно:
 * ответ не ждёт парсинг PDF и LLM). Тесты сервисного слоя проверяют именно
 * синхронный результат, поэтому режим указывается явно.
 */
async function uploadSync(
  input: Parameters<typeof candidatesService.uploadResume>[0],
): Promise<import('../src/services/candidateService.ts').UploadResumeResult> {
  const result = await candidatesService.uploadResume({ ...input, mode: 'sync' });
  assert.ok(!('queued' in result), 'ожидался синхронный разбор');
  return result as import('../src/services/candidateService.ts').UploadResumeResult;
}

describe('CandidateService.uploadResume', () => {
  test('overrides HR имеют приоритет над автопарсингом PDF', async () => {
    const buffer = new Uint8Array(await readFile(PDF_PATH));
    const result = await uploadSync({
      fileName: 'sample-resume.pdf',
      mimeType: 'application/pdf',
      buffer,
      fullName: 'Игнорируемое имя',
      sourceChannel: 'referral',
      overrides: {
        fullName: 'Петров Пётр Петрович',
        experienceYears: 7,
        experienceText: '7 лет',
        education: 'МГТУ — Автоматизация',
        educationLevel: 'высшее',
      },
    });

    assert.equal(result.candidate.fullName, 'Петров Пётр Петрович');
    assert.equal(result.candidate.experienceYears, 7);
    assert.equal(result.candidate.experienceText, '7 лет');
    assert.equal(result.candidate.education, 'МГТУ — Автоматизация');
    assert.equal(result.candidate.educationLevel, 'высшее');
    assert.equal(result.candidate.sourceChannel, 'referral');
    // Данные парсера при этом сохранены в резюме — расхождение объяснимо.
    assert.equal(result.resume.extraction.fullName, 'Иванов Иван Иванович');
    assert.equal(result.resume.parserVersion, '1.0.0');
  });

  test('без overrides ФИО и стаж берутся из PDF, создаются навыки', async () => {
    const buffer = new Uint8Array(await readFile(PDF_PATH));
    const result = await uploadSync({ fileName: 'sample-resume.pdf', mimeType: 'application/pdf', buffer });

    assert.equal(result.candidate.fullName, 'Иванов Иван Иванович');
    assert.equal(result.candidate.experienceYears, 5);
    assert.ok(result.skills.includes('SolidWorks'), `skills=${result.skills.join(', ')}`);
    assert.ok(result.resume.fromOcrNeeded === false);
  });

  test('обновление профиля существующего кандидата инвалидирует старые расчёты', async () => {
    const candidateId = idByKey('ganieva');
    const vacancyId = idByCode('qc');
    await matching.recomputeMatch(candidateId, vacancyId);
    assert.ok((await matches.listByCandidate(candidateId)).length > 0);

    await candidatesService.update(candidateId, { experienceYears: 9 });

    assert.equal((await matches.listByCandidate(candidateId)).length, 0, 'старые матчи должны быть удалены');
  });
});

describe('BiasService.auditCsv', () => {
  test('CSV содержит заголовок, строки каналов и расшифровку арифметики', async () => {
    const csv = await bias.auditCsv();
    const lines = csv.split('\r\n');

    assert.equal(lines[0], 'channel;label;decisions;recommended;selection_rate;parity_ratio;status');
    assert.ok(lines.length > 1);
    assert.ok(csv.includes('# Расшифровка арифметики'));
    assert.ok(csv.includes('Порог нормы'));

    const dataLines = lines.slice(1).filter((line) => line && !line.startsWith('#'));
    assert.ok(dataLines.length >= 3, `каналов в CSV: ${dataLines.length}`);
    for (const line of dataLines) {
      const fields = line.split(';');
      assert.equal(fields.length, 7, `битая строка CSV: ${line}`);
      assert.ok(['ok', 'below', 'insufficient_data'].includes(fields[6]));
    }
  });

  test('persist=true сохраняет снимок аудита, persist=false — не создаёт', async () => {
    const transient = await bias.audit({ persist: false });
    assert.equal(transient.auditId, null);
    assert.equal(transient.createdAt, null);

    const persisted = await bias.audit({ persist: true });
    assert.ok(persisted.auditId, 'аудит не сохранён');
    assert.ok(persisted.createdAt);

    const row = await db.selectFrom('bias_audits').selectAll().where('id', '=', persisted.auditId!).executeTakeFirst();
    assert.ok(row, 'запись bias_audits не найдена');
    assert.equal(row.total_decisions, persisted.totalDecisions);
    assert.equal(row.threshold, persisted.threshold);
  });

  test('channels() возвращает все каналы с русскими подписями', () => {
    const channels = bias.channels();

    assert.equal(channels.length, 4);
    assert.deepEqual(channels.map((channel) => channel.value).sort(), ['hh', 'other', 'referral', 'walkin']);
    assert.ok(channels.every((channel) => channel.label.length > 0));
  });
});
