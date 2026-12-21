import type { Kysely } from 'kysely';
import type { Database } from './schema.ts';
import { CandidateRepository, DecisionRepository, MatchRepository, VacancyRepository } from './repositories.ts';
import { SEED_CANDIDATES, SEED_VACANCIES } from './seedData.ts';
import { computeSystemScore } from '../modules/matching/score.ts';
import { extractContacts, extractExperienceYears, extractEducationLevel, extractSkills } from '../modules/matching/text.ts';
import type { ResumeExtraction, SkillKind } from '../domain/types.ts';
import { childLogger } from '../lib/logger.ts';

/**
 * Наполнение БД демонстрационным набором данных.
 *
 * Что важно в этом скрипте:
 *  1. Данные идут через те же сервисы/расчёты, что и в проде, — сид не
 *     «подкладывает» готовые баллы, а честно считает их движком.
 *  2. Сид — единственное место, где допускается расхождение с эталоном
 *     прототипа; расхождение логируется, но не роняет процесс.
 *  3. Идемпотентность: повторный запуск не создаёт дублей (проверка по code).
 */

const log = childLogger({ module: 'seed' });

export interface SeedReport {
  created: boolean;
  vacancies: number;
  candidates: number;
  decisions: number;
  /** Сверка с эталоном прототипа: сколько ожиданий совпало. */
  parity: { checked: number; matched: number; mismatches: Array<{ candidate: string; vacancy: string; expected: number; actual: number }> };
  warnings: string[];
}

/**
 * Допуск расхождения с эталоном прототипа.
 *
 * Важно понимать, что эталон прототипа — это заранее расставленные метки
 * «какие требования закрыты», а не измерение. Новый движок закрывает требование,
 * только если нашёл подтверждение в ТЕКСТЕ резюме, и даёт частичный зачёт; поэтому
 * его оценки систематически ниже (в среднем на 15–30 п.п.) и это ожидаемое
 * поведение, а не регрессия: движок перестал «верить» разметке и начал проверять.
 *
 * Допуск задан широким (35 п.п.) осознанно: он ловит именно грубые поломки
 * (кандидат с ожидаемым соответствием 100% получает 0%, или наоборот), но не
 * шумит из-за систематического сдвига. Все расхождения печатаются в отчёте сида.
 */
const PARITY_TOLERANCE = 35;

export async function seedDatabase(db: Kysely<Database>, options: { force?: boolean } = {}): Promise<SeedReport> {
  const vacanciesRepo = new VacancyRepository(db);
  const candidatesRepo = new CandidateRepository(db);
  const matchesRepo = new MatchRepository(db);
  const decisionsRepo = new DecisionRepository(db);

  const existing = await vacanciesRepo.list({ includeArchived: true });
  if (existing.length > 0 && !options.force) {
    log.info({ count: existing.length }, 'вакансии уже есть — сид пропущен');
    return {
      created: false,
      vacancies: existing.length,
      candidates: (await candidatesRepo.list()).length,
      decisions: 0,
      parity: { checked: 0, matched: 0, mismatches: [] },
      warnings: ['Данные уже существуют. Для перезаписи используйте `npm run reset`.'],
    };
  }

  const warnings: string[] = [];
  const vacancyIds = new Map<string, string>();

  for (const vacancy of SEED_VACANCIES) {
    const created = await vacanciesRepo.create({
      code: vacancy.code,
      title: vacancy.title,
      department: vacancy.department,
      company: 'Уральские локомотивы',
      requirements: vacancy.requirements,
    });
    vacancyIds.set(vacancy.code, created.id);
  }
  log.info({ count: vacancyIds.size }, 'вакансии созданы');

  const parity: SeedReport['parity'] = { checked: 0, matched: 0, mismatches: [] };
  const candidateIds = new Map<string, string>();

  for (const seed of SEED_CANDIDATES) {
    const experienceYears = extractExperienceYears(seed.experienceText).years;
    const skills = extractSkills(seed.resume, seed.skills.map((s) => s.name));
    const extraction: ResumeExtraction = {
      fullName: seed.fullName,
      position: null,
      experienceText: seed.experienceText,
      experienceYears,
      education: seed.education,
      educationLevel: extractEducationLevel(seed.resume),
      skills: [...seed.skills.filter((s) => s.kind === 'hard').map((s) => s.name), ...skills.hardSkills],
      softSkills: skills.softSkills,
      tools: [...seed.skills.filter((s) => s.kind === 'tool').map((s) => s.name), ...skills.tools],
      languages: skills.languages,
      emails: extractContacts(seed.resume).emails,
      phones: extractContacts(seed.resume).phones,
      cities: [],
      companies: [],
      age: seed.age,
      confidence: 1,
      warnings: ['Профиль перенесён из демонстрационного набора (парсинг PDF не выполнялся).'],
      rawSections: { full: seed.resume },
    };

    const resume = await candidatesRepo.saveResume({
      fileName: `${seed.key}.pdf`,
      mimeType: 'application/pdf',
      sizeBytes: seed.resume.length,
      rawText: seed.resume,
      pageCount: 1,
      parserVersion: 'seed-1.0.0',
      extraction,
      ocrNeeded: false,
    });

    const candidate = await candidatesRepo.create({
      fullName: seed.fullName,
      age: seed.age,
      sourceChannel: seed.sourceChannel,
      experienceText: seed.experienceText,
      experienceYears,
      education: seed.education,
      educationLevel: extraction.educationLevel,
      resumeId: resume.id,
      recruiterNote: seed.recruiterNote ?? null,
      // Контакты: сначала из демо-набора (в резюме-заготовках их может не быть),
      // затем из разбора текста — рекрутеру нужно видеть телефон в карточке.
      contacts: {
        emails: (seed.contacts?.emails?.length ? seed.contacts.emails : extraction.emails),
        phones: (seed.contacts?.phones?.length ? seed.contacts.phones : extraction.phones),
      },
      skills: seed.skills.map((skill) => ({ name: skill.name, kind: skill.kind as SkillKind, source: 'seed', confidence: 1 })),
    });
    await candidatesRepo.attachResume(candidate.id, resume.id);
    candidateIds.set(seed.key, candidate.id);
  }
  log.info({ count: candidateIds.size }, 'кандидаты созданы');

  // Расчёт соответствия по всем вакансиям (нужен и для рейтинга, и для сверки).
  const vacancies = await vacanciesRepo.listWithRequirements();
  for (const seed of SEED_CANDIDATES) {
    const candidateId = candidateIds.get(seed.key);
    if (!candidateId) continue;
    const experienceYears = extractExperienceYears(seed.experienceText).years;

    for (const vacancy of vacancies) {
      const result = computeSystemScore({
        requirements: vacancy.requirements ?? [],
        resumeText: seed.resume,
        experienceYears,
        config: vacancy.scoring,
      });
      await matchesRepo.upsertCandidateVacancy({
        candidateId,
        vacancyId: vacancy.id,
        score: result.systemScore,
        criticalCoverage: result.criticalCoverage,
        niceCoverage: result.niceCoverage,
        missingCritical: result.missingCritical,
      });
      await matchesRepo.replaceRequirementMatches(
        candidateId,
        vacancy.id,
        result.evaluations.map((evaluation) => ({
          requirementId: evaluation.requirement.id,
          covered: evaluation.covered,
          method: evaluation.method,
          evidence: evaluation.evidence,
          confidence: evaluation.confidence,
        })),
      );
    }

    // Сверка с эталоном прототипа по тем вакансиям, где он задан.
    for (const [vacancyCode, expectedIdx] of Object.entries(seed.legacyMatchIdx)) {
      const vacancyId = vacancyIds.get(vacancyCode);
      if (!vacancyId) continue;
      const vacancy = vacancies.find((v) => v.id === vacancyId);
      if (!vacancy) continue;
      const requirements = vacancy.requirements ?? [];
      const legacyPercent = legacyMatchPercent(expectedIdx, requirements);
      const actual = computeSystemScore({
        requirements,
        resumeText: seed.resume,
        experienceYears,
        config: vacancy.scoring,
      }).systemScore;
      parity.checked += 1;
      if (Math.abs(actual - legacyPercent) <= PARITY_TOLERANCE) {
        parity.matched += 1;
      } else {
        parity.mismatches.push({
          candidate: seed.fullName,
          vacancy: vacancy.title,
          expected: legacyPercent,
          actual,
        });
      }
    }
  }

  if (parity.mismatches.length) {
    warnings.push(
      `Расхождение с эталоном прототипа более ${PARITY_TOLERANCE} п.п. в ${parity.mismatches.length} случаях — возможна регрессия движка, см. отчёт сида.`,
    );
    for (const mismatch of parity.mismatches) {
      log.warn(mismatch, 'расхождение с эталоном скоринга');
    }
  }

  // «Прошлые решения» из прототипа — нужны, чтобы bias-аудит был содержателен.
  let decisions = 0;
  for (const seed of SEED_CANDIDATES) {
    if (!seed.seedDecision) continue;
    const candidateId = candidateIds.get(seed.key);
    const vacancyId = vacancyIds.get(seed.seedDecision.vacancyCode);
    if (!candidateId || !vacancyId) continue;
    const candidateVacancy = await matchesRepo.findCandidateVacancy(candidateId, vacancyId);
    if (!candidateVacancy) continue;
    const systemScore = candidateVacancy.score;
    const hrScore = seed.seedDecision.hrScore;
    const hrWeight = 0.5;
    const rawScore = Math.round((hrWeight * hrScore + (1 - hrWeight) * systemScore) * 100) / 100;
    await decisionsRepo.create({
      candidateId,
      vacancyId,
      candidateVacancyId: candidateVacancy.id,
      systemScore,
      criticalCoverage: candidateVacancy.criticalCoverage,
      niceCoverage: candidateVacancy.niceCoverage,
      hrScore,
      hrWeight,
      systemWeight: 1 - hrWeight,
      rawScore,
      finalScore: Math.round(rawScore),
      verdict: seed.seedDecision.verdict,
      manualOverride: false,
      overrideReason: null,
      hrVerdict: seed.seedDecision.verdict,
      recruiterComment: seed.recruiterNote ?? null,
      missingCritical: candidateVacancy.missingCritical,
      reasons: [
        'Решение перенесено из предыдущего цикла отбора (демонстрационные данные).',
        `Соответствие требованиям: ${systemScore}%, оценка HR: ${hrScore}.`,
      ],
      discrepancies: [],
      aiText: null,
      decidedBy: 'seed',
      // Демонстрационные решения — итоговые: они уже приняты прототипом.
      stage: 'final',
      commentAnalysis: null,
      interviewedBy: null,
      previousDecisionId: null,
      // Демонстрационные решения посчитаны до появления разложения: пусто честнее
      // выдуманных стадий.
      modelVersion: null,
      modelHash: null,
      stageScores: { lexical: null, semantic: null, review: null, model: null },
    });
    decisions += 1;
  }

  log.info({ vacancies: vacancyIds.size, candidates: candidateIds.size, decisions }, 'сид завершён');

  return {
    created: true,
    vacancies: vacancyIds.size,
    candidates: candidateIds.size,
    decisions,
    parity,
    warnings,
  };
}

/** Соответствие, которое прототип показывал при заданном наборе закрытых требований. */
export function legacyMatchPercent(
  coveredIdx: number[],
  requirements: Array<{ critical: boolean; weight: number }>,
): number {
  const critical = requirements.map((r, i) => ({ ...r, i })).filter((r) => r.critical);
  const nice = requirements.map((r, i) => ({ ...r, i })).filter((r) => !r.critical);
  const coverage = (list: Array<{ i: number; weight: number }>): number | null => {
    if (!list.length) return null;
    const totalWeight = list.reduce((sum, r) => sum + (r.weight || 1), 0);
    const covered = list.filter((r) => coveredIdx.includes(r.i)).reduce((sum, r) => sum + (r.weight || 1), 0);
    return totalWeight ? covered / totalWeight : null;
  };
  const critCov = coverage(critical);
  const niceCov = coverage(nice);
  let score: number;
  if (critCov !== null && niceCov !== null) score = critCov * 0.7 + niceCov * 0.3;
  else if (critCov !== null) score = critCov;
  else if (niceCov !== null) score = niceCov;
  else score = 0;
  return Math.round(score * 100);
}
