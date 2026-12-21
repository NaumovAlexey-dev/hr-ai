/**
 * Отчёт по соответствию демо-кандидатов: печатает расчёт по каждому требованию.
 *
 * Назначение — ручная проверка движка скоринга после правок словарей/стеммера:
 *
 *   node scripts/score-report.ts polunin lead
 *   node scripts/score-report.ts            # по умолчанию stepanova / tech
 *
 * Это инструмент разработчика, а не часть рантайма: он читает демо-набор из
 * src/db/seedData.ts и ничего не пишет в БД.
 */
import { computeSystemScore } from '../src/modules/matching/score.ts';
import { SEED_CANDIDATES, SEED_VACANCIES } from '../src/db/seedData.ts';
import { extractExperienceYears } from '../src/modules/matching/text.ts';

const candidate = SEED_CANDIDATES.find((c) => c.key === (process.argv[2] ?? 'stepanova'))!;
const vacancy = SEED_VACANCIES.find((v) => v.code === ((process.argv[3] ?? 'tech')))!;
const requirements = vacancy.requirements.map((r, i) => ({
  id: String(i),
  vacancyId: vacancy.code,
  seq: i + 1,
  text: r.text,
  critical: r.critical,
  verificationMethod: r.verificationMethod,
  weight: 1,
  note: null,
}));

const result = computeSystemScore({
  requirements,
  resumeText: candidate.resume,
  experienceYears: extractExperienceYears(candidate.experienceText).years,
});
console.log('RESUME:', candidate.resume);
console.log('SCORE:', result.systemScore, 'critical', result.criticalCoverage, 'nice', result.niceCoverage);
if (process.env.DEBUG_MATCH) {
  const { significantTerms, tokenize, canonicalize, stem, normalizeStem, normalizeText } = await import('../src/modules/matching/text.ts');
  for (const r of vacancy.requirements) {
    const norm = normalizeText(r.text);
    const terms = significantTerms(r.text);
    const tokens = tokenize(norm).map((t) => `${t}[${normalizeStem(stem(canonicalize(t)))}]`);
    console.log('   debug:', r.text, '| terms', terms, '| tokens', tokens.join(' '));
  }
}
for (const e of result.evaluations) {
  console.log(
    `${e.covered ? '✅' : '❌'} [${e.method}] cov=${e.evidenceCoverage === null ? '-' : e.evidenceCoverage.toFixed(2)} conf=${e.confidence.toFixed(2)} :: ${e.requirement.text}`,
  );
  if (e.evidence) console.log('     ↳', e.evidence.slice(0, 160));
}
