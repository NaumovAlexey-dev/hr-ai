import { blendScores } from './blend.ts';
import { performance } from 'node:perf_hooks';
import { metricsRegistry, DURATION_BUCKETS, SCORE_BUCKETS } from '../../lib/metricsRegistry.ts';
import {
  DEFAULT_SCORING,
  REVIEW_LABELS,
  VERDICT_LABELS,
  type Discrepancy,
  type ScoringConfig,
  type ReviewState,
  type ScoreBreakdown,
  type VacancyRequirement,
  type Verdict,
} from '../../domain/types.ts';
import { PARTIAL_COVERAGE_THRESHOLD, matchRequirementInText, type TextMatchEvidence } from './text.ts';
export { REVIEW_LABELS };

/**
 * Движок скоринга — детерминированное ядро системы.
 *
 * Все арифметические решения, влияющие на судьбу кандидата, живут здесь и только
 * здесь: это позволяет (а) покрыть их тестами, (б) объяснить HR каждый шаг расчёта,
 * (в) воспроизвести историческое решение спустя месяцы.
 *
 * Бизнес-правила (перенесены из демо-прототипа и зафиксированы как конфиг вакансии):
 *  1. соответствие = покрытие критичных × 0.7 + покрытие желательных × 0.3;
 *     если одна из групп пуста, вес полностью переходит на другую;
 *  2. итог = вес_HR × оценка_HR + (1 − вес_HR) × соответствие;
 *  3. пороги: ≥70 — рекомендован, 40..69 — на паузе, <40 — отказ;
 *  4. ручное решение HR перекрывает расчёт и требует письменного обоснования;
 *  5. непокрытые критичные требования НЕ штрафуют балл автоматически — они
 *     выносятся отдельным предупреждением. Это осознанное решение: отсутствие
 *     упоминания в резюме не равно отсутствию навыка.
 */

export interface RequirementEvaluation {
  requirement: VacancyRequirement;
  covered: boolean;
  method: TextMatchEvidence['method'] | 'years' | 'manual' | 'semantic';
  evidence: string | null;
  confidence: number;
  /**
   * Источник итогового решения по требованию:
   *  - `system` — движок сопоставления по тексту резюме (правила);
   *  - `semantic` — языковая модель проверила то, что правила не подтвердили;
   *  - `hr` — ручное решение HR. Приоритет: HR → модель → правила.
   */
  source: 'system' | 'semantic' | 'hr';
  /** Вывод движка до вмешательства HR и модели. */
  systemCovered: boolean;
  /** Оценка модели, если она привлекалась к этому требованию. */
  semantic: {
    covered: boolean;
    evidence: string | null;
    confidence: number;
    reason: string | null;
  } | null;
  /** Решение HR, если оно есть. */
  review: {
    state: ReviewState;
    comment: string | null;
    reviewedByName: string | null;
    reviewedAt: string;
  } | null;
  /**
   * Доля значимых слов требования, найденных в резюме (0..1).
   * Используется для частичного зачёта: резюме может подтверждать требование
   * не полностью, и это должно влиять на балл мягче, чем полное отсутствие.
   */
  evidenceCoverage: number | null;
  /** Пояснение для HR: почему требование не закрыто или закрыто частично. */
  comment: string | null;
}

export interface SystemScoreInput {
  requirements: VacancyRequirement[];
  resumeText: string;
  /** Опыт кандидата в годах — участвует в проверке требований вида «опыт от N лет». */
  experienceYears?: number | null;
  config?: Partial<ScoringConfig>;
  /**
   * Ручные решения HR по требованиям (ключ — идентификатор требования).
   * Если решение есть, оно определяет итог для этого требования.
   */
  reviews?: Map<string, { state: ReviewState; comment: string | null; reviewedByName: string | null; reviewedAt: string }>;
  /**
   * Семантические выводы модели по требованиям (ключ — идентификатор требования).
   *
   * Роль: второй проход по тому, что правила не подтвердили. Приоритет ниже
   * решения HR и выше правил — модель уточняет трактовку, человек принимает
   * итоговое решение, и это видно в протоколе по полю `source`.
   */
  semantic?: Map<string, SemanticConclusion>;
  /**
   * Оценка обучаемой модели ранжирования.
   *
   * Передаётся колбэком, а не значением: модели нужен балл правила как один из
   * признаков, а он становится известен только внутри расчёта. Колбэк вызывается
   * один раз, после того как балл правила посчитан.
   *
   * Возвращает `null`, если модель выключена или недоступна — тогда смешения не
   * происходит и системный балл равен оценке правила.
   */
  modelScorer?: (context: { reviewScore: number; requirementsCount: number }) => ModelContribution | null;
}

/** Что модель добавляет к расчёту. */
export interface ModelContribution {
  /** Вероятность 0..1: модель отвечает «насколько кандидат подходит». */
  probability: number;
  version: string;
  hash: string;
}

/** Заключение семантической проверки по одному требованию. */
export interface SemanticConclusion {
  covered: boolean;
  evidence: string | null;
  confidence: number;
  reason: string | null;
}

export interface SystemScoreResult {
  systemScore: number;
  /**
   * Оценки по стадиям наложения, 0..100.
   *
   * `lexicalScore` — только лексическое ядро (словари, синонимы, числовые
   * пороги); `semanticScore` — после семантической проверки там, где ядро не
   * справилось; `reviewScore` — после решений специалиста по требованиям.
   *
   * Разделение нужно, чтобы в протоколе было видно, из чего сложился балл и
   * какая стадия его изменила. Тождество `lexicalScore + Δsem + Δreview =
   * reviewScore` проверяется тестом.
   */
  lexicalScore: number;
  semanticScore: number;
  reviewScore: number;
  /**
   * Оценка обучаемой модели ранжирования. `null` — модель выключена или
   * недоступна. Пока моделей нет, всегда `null`, и `systemScore` равен
   * `reviewScore` (правило перенормировки: при отсутствии модели её слагаемое
   * исключается, а не обнуляет балл).
   */
  modelScore: number | null;
  /** Версия и хэш модели, если она участвовала в расчёте. */
  modelVersion: string | null;
  modelHash: string | null;
  criticalCoverage: number | null;
  niceCoverage: number | null;
  missingCritical: string[];
  coveredCritical: number;
  totalCritical: number;
  evaluations: RequirementEvaluation[];
  arithmetic: string[];
  /** Сколько требований решил человек (для интерфейса и протокола). */
  reviewedCount: number;
  /** Требования, где HR не согласился с системой. */
  overriddenRequirements: string[];
  /** Сколько требований дополнительно подтвердила модель. */
  semanticConfirmed: number;
  /** Требования, которые модель подтвердила, а правила — нет. */
  semanticAddedRequirements: string[];
}

/** Требования с измеримым порогом: «опыт от 5 лет», «опыт более 3 лет». */
export function parseExperienceRequirement(text: string): { minYears: number } | null {
  const match = text.match(/(?:опыт\w*[^0-9]{0,20})?(\d{1,2})\s*(?:\+|и более|более)?\s*(?:год|года|лет)/i);
  if (!match) return null;
  if (!/опыт|лет|год/i.test(text)) return null;
  if (!/опыт/i.test(text)) return null;
  const years = Number.parseInt(match[1], 10);
  if (!Number.isFinite(years) || years < 0 || years > 50) return null;
  return { minYears: years };
}

/**
 * Оценка одного требования с учётом структурированных фактов.
 * Каскад: числовые пороги (самый точный признак) → текстовое сопоставление.
 */
export function evaluateRequirement(
  requirement: VacancyRequirement,
  resumeText: string,
  experienceYears?: number | null,
): RequirementEvaluation {
  const experienceRule = parseExperienceRequirement(requirement.text);
  if (experienceRule) {
    if (typeof experienceYears === 'number' && Number.isFinite(experienceYears)) {
      const covered = experienceYears >= experienceRule.minYears;
      return {
        requirement,
        covered,
        method: 'years',
        confidence: 0.95,
        source: 'system',
        systemCovered: covered,
        semantic: null,
        review: null,
        evidenceCoverage: covered ? 1 : clamp01(experienceYears / Math.max(1, experienceRule.minYears)),
        evidence: `Опыт кандидата: ${experienceYears} лет (требуется от ${experienceRule.minYears})`,
        comment: covered
          ? `Опыт подтверждён: ${experienceYears} лет ≥ ${experienceRule.minYears}`
          : `Опыт ${experienceYears} лет меньше требуемых ${experienceRule.minYears}`,
      };
    }
    // Опыт не распознан — падаем на текстовое сопоставление и помечаем это.
    const fallback = matchRequirementInText(requirement.text, resumeText);
    return {
      requirement,
      covered: fallback.matched,
      method: fallback.method,
      evidence: fallback.evidence,
      confidence: fallback.confidence * 0.8,
      source: 'system',
      systemCovered: fallback.matched,
      semantic: null,
      review: null,
      evidenceCoverage: fallback.coverage,
      comment: 'Стаж не распознан в резюме — требуется подтверждение на интервью',
    };
  }

  const evidence = matchRequirementInText(requirement.text, resumeText);
  return {
    requirement,
    covered: evidence.matched,
    method: evidence.method,
    evidence: evidence.evidence,
    confidence: evidence.confidence,
    source: 'system',
    systemCovered: evidence.matched,
    semantic: null,
    review: null,
    evidenceCoverage: evidence.coverage,
    comment: evidence.matched
      ? `Подтверждено в тексте (метод: ${evidence.method}, уверенность ${Math.round(evidence.confidence * 100)}%)`
      : 'В тексте резюме подтверждения не найдено',
  };
}

/**
 * Накладывает семантическое заключение на результат лексического ядра.
 *
 * Применяется только к требованиям, которые ядро не подтвердило: понизить или
 * переписать уже подтверждённое семантика не может. Источник помечается
 * `semantic`, вывод ядра сохраняется в `systemCovered`, чтобы в протоколе было
 * видно расхождение.
 */
function applySemantic(
  ruleEvaluation: RequirementEvaluation,
  semantic: SemanticConclusion | undefined,
): RequirementEvaluation {
  if (!semantic) return ruleEvaluation;
  if (ruleEvaluation.covered) return { ...ruleEvaluation, semantic };
  return {
    ...ruleEvaluation,
    covered: semantic.covered,
    source: 'semantic' as const,
    systemCovered: ruleEvaluation.covered,
    semantic,
    method: 'semantic' as const,
    evidence: semantic.evidence ?? ruleEvaluation.evidence,
    confidence: semantic.confidence,
    evidenceCoverage: semantic.covered ? 1 : 0,
    comment: semantic.covered
      ? `Подтверждено моделью${semantic.reason ? `: ${semantic.reason}` : ''}`
      : `Модель не подтвердила${semantic.reason ? `: ${semantic.reason}` : ''}`,
  };
}

export function computeSystemScore(input: SystemScoreInput): SystemScoreResult {
  const config: ScoringConfig = { ...DEFAULT_SCORING, ...(input.config ?? {}) };

  // Три стадии наложения заключений, чтобы посчитать балл на каждой:
  //   ruleEvaluations     — только лексическое ядро;
  //   semanticEvaluations — ядро + семантическая проверка;
  //   evaluations         — плюс решения специалиста (то, что видит человек).
  const ruleEvaluations: RequirementEvaluation[] = [];
  const semanticEvaluations: RequirementEvaluation[] = [];

  // Время по стадиям: это не длительность HTTP-запроса, а время расчёта.
  // Сумма по требованиям, потому что каждая стадия вызывается на требование.
  let lexicalMs = 0;
  let semanticMs = 0;
  let reviewMs = 0;

  const evaluations = input.requirements.map((req) => {
    const t0 = performance.now();
    const ruleEvaluation = evaluateRequirement(req, input.resumeText, input.experienceYears);
    lexicalMs += performance.now() - t0;
    ruleEvaluations.push(ruleEvaluation);
    const semantic = input.semantic?.get(req.id);
    const review = input.reviews?.get(req.id);

    // Стадия «ядро + семантика» считается независимо от решения HR: это
    // промежуточный балл, он нужен для разложения и не должен зависеть от того,
    // вмешался ли человек.
    const t1 = performance.now();
    const withSemantic = applySemantic(ruleEvaluation, semantic);
    semanticMs += performance.now() - t1;
    semanticEvaluations.push(withSemantic);

    // Решение HR перекрывает и ядро, и модель, поэтому стадия «решения» считается
    // отдельно: видно, сколько времени уходит на наложение ручных заключений.
    // Стадию решений измеряем только когда решение есть: иначе метрика
    // показывала бы время на проверку условия, а не работу стадии.
    const t2 = performance.now();
    if (!review) return withSemantic;

    // Ручное решение HR перекрывает вывод системы. Это осознанный приоритет:
    // человек видел документы и кандидата, у движка — только текст резюме.
    // Но вывод системы сохраняется в `systemCovered`, чтобы протокол показывал
    // расхождение, а не «переписывал» историю.
    const covered = review.state === 'confirmed';
    const humanComment =
      review.state === 'confirmed'
        ? 'Подтверждено HR вручную'
        : review.state === 'mismatch'
          ? 'HR отметил: не соответствует'
          : 'HR отметил: требует проверки (вынести на интервью)';

    reviewMs += performance.now() - t2;
    return {
      ...withSemantic,
      covered,
      source: 'hr' as const,
      systemCovered: withSemantic.covered,
      semantic: withSemantic.semantic,
      method: 'manual' as const,
      confidence: covered ? 1 : 0.2,
      evidenceCoverage: covered ? 1 : 0,
      review,
      comment: `${humanComment}${review.reviewedByName ? ` · ${review.reviewedByName}` : ''}${
        review.comment ? ` · ${review.comment}` : ''
      }`,
    };
  });

  const critical = evaluations.filter((e) => e.requirement.critical);
  const nice = evaluations.filter((e) => !e.requirement.critical);

  /**
   * Покрытие группы требований.
   *
   * Каждое требование даёт вклад, пропорциональный тому, насколько полно оно
   * подтверждено (saturating-модель): при покрытии значимых слов требования
   * выше порога требование считается закрытым полностью, ниже — частично.
   * Это осознанный компромисс: бинарная модель («слово найдено / не найдено»)
   * обнуляла короткие, но релевантные резюме, а полное игнорирование порога
   * давало ложные подтверждения на одном общем слове.
   */
  const coverage = (list: RequirementEvaluation[]): number | null => {
    if (list.length === 0) return null;
    const totalWeight = list.reduce((sum, e) => sum + (e.requirement.weight || 1), 0);
    const coveredWeight = list.reduce((sum, e) => {
      if (!e.covered) return sum;
      const evidence = e.evidenceCoverage;
      const ratio = typeof evidence === 'number' ? clamp01(evidence / PARTIAL_COVERAGE_THRESHOLD) : 1;
      const credit = Math.max(ratio, 0.35);
      return sum + (e.requirement.weight || 1) * credit;
    }, 0);
    return totalWeight > 0 ? coveredWeight / totalWeight : null;
  };

  /**
   * Балл по набору заключений: одна и та же арифметика для каждой стадии.
   *
   * Вынесено в функцию, потому что стадий три (ядро → семантика → решение
   * специалиста), и все они должны считаться одинаково — иначе разложение
   * балла в протоколе не сойдётся.
   */
  const matchOf = (list: RequirementEvaluation[]): { match: number; formula: string; criticalCoverage: number | null; niceCoverage: number | null } => {
    const criticalList = list.filter((e) => e.requirement.critical);
    const niceList = list.filter((e) => !e.requirement.critical);
    const cc = coverage(criticalList);
    const nc = coverage(niceList);

    if (cc !== null && nc !== null) {
      return {
        match: cc * config.criticalWeight + nc * (1 - config.criticalWeight),
        formula: `${round2(cc)} × ${config.criticalWeight} + ${round2(nc)} × ${round2(1 - config.criticalWeight)}`,
        criticalCoverage: cc,
        niceCoverage: nc,
      };
    }
    if (cc !== null) {
      return { match: cc, formula: `${round2(cc)} × 1 (у вакансии нет желательных требований)`, criticalCoverage: cc, niceCoverage: null };
    }
    if (nc !== null) {
      return { match: nc, formula: `${round2(nc)} × 1 (у вакансии нет критичных требований)`, criticalCoverage: null, niceCoverage: nc };
    }
    return { match: 0, formula: 'у вакансии не задано требований', criticalCoverage: null, niceCoverage: null };
  };

  const toScore = (value: number): number => Math.round(clamp(value * 100, 0, 100) * 100) / 100;

  const lexicalStage = matchOf(ruleEvaluations);
  const semanticStageScore = matchOf(semanticEvaluations);
  const reviewStage = matchOf(evaluations);

  const lexicalScore = toScore(lexicalStage.match);
  const semanticScore = toScore(semanticStageScore.match);
  const reviewScore = toScore(reviewStage.match);

  const criticalCoverage = reviewStage.criticalCoverage;
  const niceCoverage = reviewStage.niceCoverage;
  const match = reviewStage.match;
  const formula = reviewStage.formula;

  // Оценка модели запрашивается после балла правила: покрытие требований —
  // один из её признаков. Если модель выключена или недоступна, колбэк вернёт
  // null, и смешения не будет.
  // Время модели измеряется только при наличии скорера: у выключенной модели
  // вклад нулевой, и показывать ей время — значит врать в разложении.
  const modelStartedAt = performance.now();
  const contribution = input.modelScorer?.({ reviewScore, requirementsCount: input.requirements.length }) ?? null;
  const modelMs = input.modelScorer ? performance.now() - modelStartedAt : 0;
  const modelScore = contribution
    ? Math.round(clamp(contribution.probability * 100, 0, 100) * 100) / 100
    : null;
  const modelVersion = contribution?.version ?? null;
  const modelHash = contribution?.hash ?? null;

  // Правило перенормировки: при отсутствии модели её слагаемое исключается, а не
  // обнуляет балл. Буквальное λ = 0,5 без модели уронило бы все оценки вдвое и
  // сдвинуло вердикты по порогу 70.
  const blend = blendScores(reviewScore, modelScore, config.rankingModelWeight);
  const systemScore = blend.score;
  const missingCritical = critical.filter((e) => !e.covered).map((e) => e.requirement.text);
  const reviewedCount = evaluations.filter((e) => e.review !== null).length;
  const semanticAddedRequirements = evaluations
    .filter((e) => e.semantic !== null && e.semantic.covered && !e.systemCovered)
    .map((e) => e.requirement.text);
  const semanticConfirmed = semanticAddedRequirements.length;
  const overriddenRequirements = evaluations
    .filter((e) => e.review !== null && e.source === 'hr' && e.systemCovered !== e.covered)
    .map((e) => e.requirement.text);

  const arithmetic: string[] = [
    `Требований: ${evaluations.length} (критичных ${critical.length}, желательных ${nice.length})`,
    `Покрытие критичных: ${
      criticalCoverage === null ? '—' : `${critical.length - missingCritical.length}/${critical.length} = ${Math.round(criticalCoverage * 100)}%`
    }`,
    `Покрытие желательных: ${
      niceCoverage === null ? '—' : `${nice.filter((e) => e.covered).length}/${nice.length} = ${Math.round(niceCoverage * 100)}%`
    }`,
    `Соответствие = ${formula} → ${systemScore}%`,
  ];
  if (reviewedCount > 0) {
    arithmetic.push(
      `Ручных решений HR по требованиям: ${reviewedCount}` +
        (overriddenRequirements.length
          ? `; расхождение с системой в ${overriddenRequirements.length}: ${overriddenRequirements.join('; ')}`
          : '; расхождений с системой нет'),
    );
  }
  if (semanticConfirmed > 0) {
    arithmetic.push(
      `Модель дополнительно подтвердила требований: ${semanticConfirmed} — ${semanticAddedRequirements.join('; ')}`,
    );
  }
  if (missingCritical.length) {
    arithmetic.push(`Не подтверждены критичные требования: ${missingCritical.join(', ')} — отдельное предупреждение, балл не снижают`);
  }

  // Разложение по стадиям добавляем в арифметику только когда стадии
  // действительно разошлись: иначе это шум для читателя протокола.
  if (blend.description) {
    arithmetic.push(blend.description);
  }

  if (lexicalScore !== reviewScore) {
    arithmetic.push(
      `Разложение по стадиям: ядро ${lexicalScore}%` +
        (semanticScore !== lexicalScore ? ` → семантика ${semanticScore}%` : '') +
        (reviewScore !== semanticScore ? ` → решения специалиста ${reviewScore}%` : ''),
    );
  }

  // Метрики расчёта. Метки — только категории: ни кандидата, ни вакансии, ни
  // пользователя здесь быть не может, иначе кардинальность взорвётся.
  const toSeconds = (ms: number): number => Math.round((ms / 1000) * 1e6) / 1e6;
  metricsRegistry.observe('hr_ai_score_duration_seconds', 'Время расчёта оценки по стадиям.', DURATION_BUCKETS, { stage: 'lexical' }, toSeconds(lexicalMs));
  metricsRegistry.observe('hr_ai_score_duration_seconds', 'Время расчёта оценки по стадиям.', DURATION_BUCKETS, { stage: 'semantic' }, toSeconds(semanticMs));
  metricsRegistry.observe('hr_ai_score_duration_seconds', 'Время расчёта оценки по стадиям.', DURATION_BUCKETS, { stage: 'review' }, toSeconds(reviewMs));
  metricsRegistry.observe('hr_ai_score_duration_seconds', 'Время расчёта оценки по стадиям.', DURATION_BUCKETS, { stage: 'model' }, toSeconds(modelMs));
  metricsRegistry.observe(
    'hr_ai_score_duration_seconds',
    'Время расчёта оценки по стадиям.',
    DURATION_BUCKETS,
    { stage: 'total' },
    toSeconds(lexicalMs + semanticMs + reviewMs + modelMs),
  );
  metricsRegistry.observe('hr_ai_score_value', 'Распределение итоговых баллов соответствия.', SCORE_BUCKETS, {}, systemScore);

  // Вклад источников заключений: сколько требований закрыто правилом, моделью,
  // человеком — и закрыто ли. Это прямая проверка «семантика не декоративна».
  for (const evaluation of evaluations) {
    metricsRegistry.counter(
      'hr_ai_requirement_conclusions_total',
      'Заключения по требованиям: источник и результат.',
      { source: evaluation.source, covered: evaluation.covered ? 'true' : 'false' },
    );
  }

  return {
    systemScore,
    lexicalScore,
    semanticScore,
    reviewScore,
    modelScore,
    modelVersion,
    modelHash,
    criticalCoverage: criticalCoverage === null ? null : round4(criticalCoverage),
    niceCoverage: niceCoverage === null ? null : round4(niceCoverage),
    missingCritical,
    coveredCritical: critical.length - missingCritical.length,
    totalCritical: critical.length,
    evaluations,
    arithmetic,
    reviewedCount,
    overriddenRequirements,
    semanticConfirmed,
    semanticAddedRequirements,
  };
}

export interface FinalScoreInput {
  systemScore: number;
  hrScore: number;
  hrWeight: number;
  config?: Partial<ScoringConfig>;
  /** Ручное решение HR: перекрывает расчёт (при manualOverride === true). */
  manualVerdict?: Verdict | null;
  manualOverride?: boolean;
  overrideReason?: string | null;
}

export interface FinalScoreResult {
  rawScore: number;
  finalScore: number;
  verdict: Verdict;
  systemWeight: number;
  formula: string;
  reasons: string[];
}

export const MANUAL_VERDICT_SCORES: Record<Verdict, number> = {
  approved: 85,
  hold: 55,
  rejected: 25,
};

export function verdictFromScore(score: number, config: ScoringConfig = DEFAULT_SCORING): Verdict {
  if (score >= config.approveThreshold) return 'approved';
  if (score >= config.rejectThreshold) return 'hold';
  return 'rejected';
}

export function computeFinalScore(input: FinalScoreInput): FinalScoreResult {
  const config: ScoringConfig = { ...DEFAULT_SCORING, ...(input.config ?? {}) };
  const hrScore = clamp(input.hrScore, 0, 100);
  const systemScore = clamp(input.systemScore, 0, 100);
  const hrWeight = clamp01(input.hrWeight);
  const systemWeight = round4(1 - hrWeight);

  const rawScore = round2(hrWeight * hrScore + systemWeight * systemScore);
  let finalScore = Math.round(clamp(rawScore, 0, 100));
  let verdict = verdictFromScore(finalScore, config);
  const reasons: string[] = [
    `Веса: HR ${(hrWeight * 100).toFixed(0)}% + система ${(systemWeight * 100).toFixed(0)}%`,
    `Вклад HR: ${hrWeight.toFixed(2)} × ${hrScore} = ${round2(hrWeight * hrScore)}`,
    `Вклад системы: ${systemWeight.toFixed(2)} × ${systemScore} = ${round2(systemWeight * systemScore)}`,
  ];
  let formula = `${hrWeight.toFixed(2)} × ${hrScore} + ${systemWeight.toFixed(2)} × ${systemScore} = ${rawScore}`;

  if (input.manualOverride && input.manualVerdict) {
    if (!input.overrideReason || !input.overrideReason.trim()) {
      throw new Error('Ручное решение HR требует обоснования (overrideReason)');
    }
    finalScore = MANUAL_VERDICT_SCORES[input.manualVerdict];
    verdict = input.manualVerdict;
    formula += ` → ручное решение HR: ${VERDICT_LABELS[input.manualVerdict]} = ${finalScore}`;
    reasons.push(`Ручное перекрытие: HR установил «${VERDICT_LABELS[input.manualVerdict]}» (${finalScore}), обоснование: ${input.overrideReason.trim()}`);
  } else {
    reasons.push(`Итог: ${finalScore} → ${VERDICT_LABELS[verdict]}`);
  }

  return { rawScore, finalScore, verdict, systemWeight, formula, reasons };
}

/**
 * Сравнение источников данных (Этап 3, модуль 4).
 *
 * Система не «верит» одному источнику: она сводит воедино три независимых
 * сигнала — структурированный профиль (резюме), оценку человека (HR) и
 * справочный сигнал ИИ — и явно фиксирует расхождения.
 */
export interface ComparisonInput {
  systemScore: number;
  hrScore: number;
  missingCritical: string[];
  /** Опыт из требований вакансии (для проверки разрыва). */
  experienceYears?: number | null;
  requiredExperienceYears?: number | null;
  aiPercent?: number;
  hasResumeText?: boolean;
}

export function buildDiscrepancies(input: ComparisonInput): Discrepancy[] {
  const result: Discrepancy[] = [];
  const diff = Math.abs(input.hrScore - input.systemScore);

  if (input.missingCritical.length > 0) {
    result.push({
      type: 'resume_missing_critical',
      severity: 'critical',
      message: `Не подтверждено критичных требований: ${input.missingCritical.length}`,
      hint: `Проверить на интервью/документами: ${input.missingCritical.join('; ')}`,
    });
  }

  if (diff > 40) {
    const hrHigher = input.hrScore > input.systemScore;
    result.push({
      type: hrHigher ? 'hr_above_system' : 'hr_below_system',
      severity: 'warning',
      message: `Расхождение оценок ${Math.round(diff)} пунктов (HR ${input.hrScore} vs система ${input.systemScore})`,
      hint: hrHigher
        ? 'Кандидат на интервью сильнее, чем в резюме: подтвердить навыки тестовым заданием, обновить профиль.'
        : 'Резюме сильнее интервью: уточнить причины расхождения, проверить ссылки на проекты и рекомендации.',
    });
  } else if (diff > 25) {
    result.push({
      type: input.hrScore > input.systemScore ? 'hr_above_system' : 'hr_below_system',
      severity: 'info',
      message: `Умеренный разброс оценок ${Math.round(diff)} пунктов`,
      hint: 'Обратить внимание при финальном решении, критичного влияния нет.',
    });
  }

  if (typeof input.aiPercent === 'number' && input.aiPercent > 60) {
    result.push({
      type: 'ai_text_suspicious',
      severity: input.aiPercent > 80 ? 'warning' : 'info',
      message: `Проверка естественности текста: ${input.aiPercent}% типовых оборотов`,
      hint: 'Справочный сигнал, не влияет на балл. Рекомендуется уточнить у кандидата детали проектов.',
    });
  }

  if (
    typeof input.experienceYears === 'number' &&
    typeof input.requiredExperienceYears === 'number' &&
    input.experienceYears < input.requiredExperienceYears
  ) {
    result.push({
      type: 'experience_gap',
      severity: 'warning',
      message: `Опыт ${input.experienceYears} лет меньше требуемых ${input.requiredExperienceYears}`,
      hint: 'Рассмотреть альтернативную (младшую) вакансию или стажировку с наставником.',
    });
  }

  if (input.hasResumeText === false) {
    result.push({
      type: 'education_gap',
      severity: 'info',
      message: 'Текст резюме отсутствует (возможно, скан без текстового слоя)',
      hint: 'Загрузить текстовую версию резюме или заполнить профиль вручную — иначе соответствие считается 0.',
    });
  }

  return result;
}

/** Полный расчёт решения: система + HR + сравнение + вердикт. */
export function computeScoreBreakdown(params: {
  system: SystemScoreResult;
  hrScore: number;
  hrWeight: number;
  config?: Partial<ScoringConfig>;
  manualVerdict?: Verdict | null;
  manualOverride?: boolean;
  overrideReason?: string | null;
  requiredExperienceYears?: number | null;
  experienceYears?: number | null;
  aiPercent?: number;
  hasResumeText?: boolean;
  /** Сколько требований закрыто человеком и где он не согласился с системой. */
  reviews?: { reviewedCount: number; overriddenRequirements: string[] };
}): ScoreBreakdown {
  const final = computeFinalScore({
    systemScore: params.system.systemScore,
    hrScore: params.hrScore,
    hrWeight: params.hrWeight,
    config: params.config,
    manualVerdict: params.manualVerdict,
    manualOverride: params.manualOverride,
    overrideReason: params.overrideReason,
  });

  const discrepancies = buildDiscrepancies({
    systemScore: params.system.systemScore,
    hrScore: params.hrScore,
    missingCritical: params.system.missingCritical,
    experienceYears: params.experienceYears,
    requiredExperienceYears: params.requiredExperienceYears,
    aiPercent: params.aiPercent,
    hasResumeText: params.hasResumeText,
  });

  const reasons = [...params.system.arithmetic, ...final.reasons];
  if (params.reviews && params.reviews.reviewedCount > 0) {
    // Решения HR фиксируем в протоколе отдельной строкой: важно видеть, что
    // часть требований закрыта человеком, а не алгоритмом.
    reasons.push(
      `Требований с решением HR: ${params.reviews.reviewedCount}` +
        (params.reviews.overriddenRequirements.length
          ? `; расхождение с системой: ${params.reviews.overriddenRequirements.join('; ')}`
          : '; расхождений с системой нет'),
    );
  }
  if (params.aiPercent !== undefined && params.aiPercent > 60) {
    reasons.push(`Проверка естественности текста: ${params.aiPercent}% — справочно, на балл не влияет`);
  }

  return {
    systemScore: params.system.systemScore,
    lexicalScore: params.system.lexicalScore,
    semanticScore: params.system.semanticScore,
    reviewScore: params.system.reviewScore,
    modelScore: params.system.modelScore,
    modelVersion: params.system.modelVersion,
    modelHash: params.system.modelHash,
    criticalCoverage: params.system.criticalCoverage,
    niceCoverage: params.system.niceCoverage,
    missingCritical: params.system.missingCritical,
    hrScore: clamp(params.hrScore, 0, 100),
    hrWeight: clamp01(params.hrWeight),
    systemWeight: final.systemWeight,
    rawScore: final.rawScore,
    finalScore: final.finalScore,
    verdict: final.verdict,
    manualOverride: Boolean(params.manualOverride),
    formula: final.formula,
    reasons,
    discrepancies,
  };
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}
