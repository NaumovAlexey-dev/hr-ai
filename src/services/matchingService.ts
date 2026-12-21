import { blendScores } from '../modules/matching/blend.ts';
import { DEFAULT_SCORING as scoringDefaults } from '../domain/types.ts';
import type { Kysely } from 'kysely';
import { metricsRegistry } from '../lib/metricsRegistry.ts';
import type { Database } from '../db/schema.ts';
import { SemanticMatchService } from './semanticMatchService.ts';
import {
  PendingCommentAnalysisRepository,
  CandidateRepository,
  DecisionRepository,
  MatchRepository,
  RequirementReviewRepository,
  SemanticMatchRepository,
  TextCheckRepository,
  VacancyRepository,
} from '../db/repositories.ts';
import {
  NotFoundError,
  ValidationError,
  VERDICT_LABELS,
  type AlternativeVacancy,
  type Candidate,
  type CandidateSkill,
  type CommentAnalysis,
  type Decision,
  type DecisionStage,
  type ScoreBreakdown,
  type SourceChannel,
  type TextCheck,
  type RequirementReview,
  type ReviewState,
  type SemanticReport,
  type Vacancy,
  type VacancyRequirement,
  type Verdict,
} from '../domain/types.ts';
import {
  computeScoreBreakdown,
  computeSystemScore,
  parseExperienceRequirement,
  type ModelContribution,
  type SystemScoreResult,
} from '../modules/matching/score.ts';
import { extractRankingFeatures } from '../modules/matching/features.ts';
import { getRankingModel } from '../modules/matching/modelRegistry.ts';
import { extractExperienceYears, extractSkills } from '../modules/matching/text.ts';
import { HeuristicTextCheckEngine } from '../modules/textcheck/detector.ts';
import { BATCH_SCORE_BY_VERDICT } from '../domain/schemas.ts';
import { childLogger } from '../lib/logger.ts';

/**
 * Сервисный слой: сценарии использования.
 *
 * Здесь живут транзакционные сценарии («загрузить резюме → извлечь профиль →
 * сопоставить с вакансией → принять решение»), а не правила расчёта (они в
 * modules/matching) и не доступ к данным (он в db/repositories).
 */

const log = childLogger({ module: 'matching-service' });

export interface CreateDecisionInput {
  candidateId: string;
  vacancyId: string;
  hrScore: number;
  hrWeight?: number;
  recruiterComment?: string | null;
  /**
   * Этап процесса. Если не указан, определяется по наличию комментария:
   * комментарий по итогам собеседования означает итоговое решение.
   */
  stage?: DecisionStage;
  /** Разбор комментария моделью. Готовится отдельным шагом до фиксации решения. */
  commentAnalysis?: CommentAnalysis | null;
  /** Кто провёл собеседование и внёс комментарий. */
  interviewedBy?: string | null;
  /** Вердикт, выбранный HR («рекомендую / на паузе / отказать»). */
  hrVerdict?: Verdict | null;
  /** Ручное переопределение итогового балла (требует обоснования). */
  manualOverride?: boolean;
  overrideReason?: string | null;
  decidedBy?: string | null;
  /** Пересчитать соответствие перед решением (по умолчанию — да). */
  recompute?: boolean;
}

export interface CandidateVacancyView {
  candidate: Candidate;
  vacancy: Vacancy;
  score: SystemScoreResult;
  textCheck: TextCheck | null;
  /** Текст резюме — нужен экрану решения, чтобы показывать цитаты-подтверждения. */
  resumeText: string;
  /** Ручные решения HR по требованиям этой пары кандидат×вакансия. */
  reviews: RequirementReview[];
}

/**
 * Строка рейтинга кандидатов по вакансии.
 *
 * `score` — итоговый системный балл. Остальные оценки показывают, из чего он
 * сложился: ядро правила, семантика, решения специалиста и модель. Пустые
 * значения означают, что стадия не участвовала (например, моделей пока нет).
 */
export interface RankingRow {
  candidate: Candidate;
  score: number;
  criticalCoverage: number | null;
  niceCoverage: number | null;
  missingCritical: string[];
  lastDecision: Decision | null;
  lexicalScore: number;
  semanticScore: number;
  reviewScore: number;
  modelScore: number | null;
  modelVersion: string | null;
  /** Откуда сложился балл: `rule`, `model` или `mixed`. */
  ruleWeight: number;
  modelWeight: number;
  scoreSource: 'rule' | 'model' | 'mixed';
}

export class MatchingService {
  private readonly candidates: CandidateRepository;
  private readonly vacancies: VacancyRepository;
  private readonly matches: MatchRepository;
  private readonly decisions: DecisionRepository;
  private readonly pendingComments: PendingCommentAnalysisRepository;
  private readonly textChecks: TextCheckRepository;
  private readonly reviews: RequirementReviewRepository;
  private readonly semantic: SemanticMatchRepository;
  private readonly detector = new HeuristicTextCheckEngine();

  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
    this.candidates = new CandidateRepository(db);
    this.vacancies = new VacancyRepository(db);
    this.matches = new MatchRepository(db);
    this.decisions = new DecisionRepository(db);
    this.pendingComments = new PendingCommentAnalysisRepository(db);
    this.textChecks = new TextCheckRepository(db);
    this.reviews = new RequirementReviewRepository(db);
    this.semantic = new SemanticMatchRepository(db);
  }

  /**
   * Пересчёт соответствия кандидата вакансии.
   *
   * Побочные эффекты (осознанные):
   *  - сохраняется снимок матча в candidate_vacancies (для рейтинга и истории);
   *  - сохраняются пояснения по каждому требованию в candidate_requirement_matches
   *    (для аудита: видно, какой именно фрагмент резюме закрыл требование).
   */
  async recomputeMatch(candidateId: string, vacancyId: string): Promise<SystemScoreResult> {
    const candidate = await this.candidates.findById(candidateId);
    if (!candidate) throw new NotFoundError('candidate', candidateId);
    const vacancy = await this.vacancies.findById(vacancyId);
    if (!vacancy) throw new NotFoundError('vacancy', vacancyId);

    return this.scorePair(candidate, vacancy);
  }

  private async scorePair(candidate: Candidate, vacancy: Vacancy): Promise<SystemScoreResult> {
    const candidateId = candidate.id;
    const vacancyId = vacancy.id;
    const resumeText = await this.candidates.resumeText(candidateId);
    const requirements = vacancy.requirements ?? [];
    const experienceYears = candidate.experienceYears ?? extractExperienceYears(resumeText).years;

    // Ручные решения HR по требованиям: они перекрывают вывод движка, поэтому
    // загружаются до расчёта, а не применяются к готовому результату.
    const reviews = await this.reviews.mapForCandidateVacancy(candidateId, vacancyId);
    // Сохранённые выводы модели применяем при каждом пересчёте: иначе решение,
    // принятое с учётом семантики, разошлось бы с текущим баллом карточки.
    const semantic = await this.semantic.mapForCandidateVacancy(candidateId, vacancyId);
    metricsRegistry.counter('hr_ai_semantic_pass_total', 'Оценки с семантическими заключениями и без.', {
      enabled: semantic.size > 0 ? 'true' : 'false',
    });

    const result = computeSystemScore({
      requirements,
      resumeText,
      experienceYears,
      config: vacancy.scoring,
      reviews,
      semantic,
      modelScorer: this.rankingModelScorer(candidate, vacancy),
    });

    // A reader must never see a fresh score with stale or deleted evidence.
    const save = async (db: Kysely<Database>) => {
      const matches = new MatchRepository(db);
      await matches.upsertCandidateVacancy({
        candidateId,
        vacancyId,
        score: result.systemScore,
        criticalCoverage: result.criticalCoverage,
        niceCoverage: result.niceCoverage,
        missingCritical: result.missingCritical,
      });
      await matches.replaceRequirementMatches(
        candidateId,
        vacancyId,
        result.evaluations.map((evaluation) => ({
          requirementId: evaluation.requirement.id,
          covered: evaluation.covered,
          method: evaluation.method,
          evidence: evaluation.evidence,
          confidence: evaluation.confidence,
        })),
      );
    };
    if (this.db.isTransaction) await save(this.db);
    else await this.db.transaction().execute(save);
    log.debug({ candidateId, vacancyId, score: result.systemScore }, 'соответствие пересчитано');
    return result;
  }

  /** Прогон кандидата по всем активным вакансиям — база для «альтернативных вакансий». */
  async recomputeAllVacancies(candidateId: string): Promise<Map<string, number>> {
    const vacancies = await this.vacancies.listWithRequirements();
    const scores = new Map<string, number>();
    for (const vacancy of vacancies) {
      const result = await this.recomputeMatch(candidateId, vacancy.id);
      scores.set(vacancy.id, result.systemScore);
    }
    return scores;
  }

  /** Ранжирование: кандидаты по выбранной вакансии, отсортированные по соответствию. */
  async ranking(vacancyId: string): Promise<RankingRow[]> {
    const vacancy = await this.vacancies.findById(vacancyId);
    if (!vacancy) throw new NotFoundError('vacancy', vacancyId);
    const candidates = await this.candidates.listWithSkills();
    const lastDecisions = await this.decisions.latestForVacancy(vacancyId);

    const rows: RankingRow[] = [];

    for (const candidate of candidates) {
      const result = await this.scorePair(candidate, vacancy);
      const blend = blendScores(result.reviewScore, result.modelScore,
        vacancy.scoring?.rankingModelWeight ?? scoringDefaults.rankingModelWeight);
      rows.push({
        candidate,
        score: result.systemScore,
        criticalCoverage: result.criticalCoverage,
        niceCoverage: result.niceCoverage,
        missingCritical: result.missingCritical,
        lastDecision: lastDecisions.get(candidate.id) ?? null,
        // Разложение по стадиям: из чего сложился балл. Нужно интерфейсу, чтобы
        // показать вклад компонентов, и отчётам, чтобы объяснить разницу.
        lexicalScore: result.lexicalScore,
        semanticScore: result.semanticScore,
        reviewScore: result.reviewScore,
        modelScore: result.modelScore,
        modelVersion: result.modelVersion,
        // Откуда балл: только правило, только модель или смесь. Имя `scoreSource`
        // выбрано, чтобы не путаться с `RequirementEvaluation.source`.
        scoreSource: blend.source,
        ruleWeight: blend.ruleWeight,
        modelWeight: blend.modelWeight,
      });
    }
    return rows.sort((a, b) => b.score - a.score || a.candidate.fullName.localeCompare(b.candidate.fullName, 'ru'));
  }

  /** Оценка естественности текста: эвристика + сохранение результата. */
  async runTextCheck(candidateId: string): Promise<TextCheck> {
    const candidate = await this.candidates.findById(candidateId);
    if (!candidate) throw new NotFoundError('candidate', candidateId);
    const resumeText = await this.candidates.resumeText(candidateId);
    if (!resumeText.trim()) {
      throw new NotFoundError('resume_text', candidateId);
    }
    const detection = await this.detector.detect(resumeText);
    const saved = await this.textChecks.save({
      candidateId,
      resumeId: candidate.resumeId,
      percent: detection.percent,
      verdict: detection.verdict,
      fragments: detection.frags,
      engine: this.detector.name,
    });
    log.info({ candidateId, percent: detection.percent, verdict: detection.verdict }, 'проверка текста выполнена');
    return saved;
  }

  /** Альтернативные вакансии: лучшие совпадения, кроме текущей. */
  async alternatives(candidateId: string, excludeVacancyId: string, limit = 3): Promise<AlternativeVacancy[]> {
    const candidate = await this.candidates.findById(candidateId);
    if (!candidate) throw new NotFoundError('candidate', candidateId);
    const vacancies = await this.vacancies.listWithRequirements();
    const result: AlternativeVacancy[] = [];
    for (const vacancy of vacancies) {
      if (vacancy.id === excludeVacancyId) continue;
      const score = await this.recomputeMatch(candidateId, vacancy.id);
      result.push({
        vacancyId: vacancy.id,
        title: vacancy.title,
        department: vacancy.department,
        match: score.systemScore,
        missingCritical: score.missingCritical,
        reason: this.explainAlternative(score),
      });
    }
    return result.sort((a, b) => b.match - a.match).slice(0, limit);
  }

  private explainAlternative(score: SystemScoreResult): string {
    if (score.missingCritical.length === 0 && score.systemScore >= 70) return 'Полное совпадение с требованиями';
    if (score.missingCritical.length === 0) return 'Критичные требования закрыты, желательные — частично';
    if (score.systemScore >= 60) return `Не закрыто критичных: ${score.missingCritical.length}`;
    return 'Профиль соответствует частично';
  }

  /** Полная картина по паре кандидат × вакансия для экрана «решение». */
  async view(candidateId: string, vacancyId: string, recompute = true): Promise<CandidateVacancyView> {
    const candidate = await this.candidates.findById(candidateId);
    if (!candidate) throw new NotFoundError('candidate', candidateId);
    const vacancy = await this.vacancies.findById(vacancyId);
    if (!vacancy) throw new NotFoundError('vacancy', vacancyId);
    const resumeText = await this.candidates.resumeText(candidateId);
    const experienceYears = candidate.experienceYears ?? extractExperienceYears(resumeText).years;
    const reviews = await this.reviews.mapForCandidateVacancy(candidateId, vacancyId);
    const semantic = await this.semantic.mapForCandidateVacancy(candidateId, vacancyId);
    metricsRegistry.counter('hr_ai_semantic_pass_total', 'Оценки с семантическими заключениями и без.', {
      enabled: semantic.size > 0 ? 'true' : 'false',
    });
    const score = computeSystemScore({
      requirements: vacancy.requirements ?? [],
      resumeText,
      experienceYears,
      config: vacancy.scoring,
      reviews,
      semantic,
      modelScorer: this.rankingModelScorer(candidate, vacancy),
    });
    if (recompute) {
      await this.matches.upsertCandidateVacancy({
        candidateId,
        vacancyId,
        score: score.systemScore,
        criticalCoverage: score.criticalCoverage,
        niceCoverage: score.niceCoverage,
        missingCritical: score.missingCritical,
      });
    }
    const textCheck = await this.textChecks.latest(candidateId);
    // Решения HR отдаём и картой (удобно интерфейсу), и списком (для протокола).
    const reviewList = await this.reviews.listForCandidateVacancy(candidateId, vacancyId);
    return { candidate, vacancy, score, textCheck, resumeText, reviews: reviewList };
  }

  /**
   * Принятие решения. Единственная точка, где фиксируется вердикт.
   *
   * Инварианты:
   *  - ручное переопределение невозможно без письменного обоснования;
   *  - снимок расчёта (reasons, discrepancies, missingCritical) сохраняется
   *    в решении, поэтому отчёт воспроизводим даже после правки требований;
   *  - решение неизменно: новая попытка создаёт новую запись, история решений
   *    остаётся полной (требование аудита HR-процессов).
   */
  async decide(input: CreateDecisionInput): Promise<{ decision: Decision; breakdown: ScoreBreakdown; alternatives: AlternativeVacancy[] }> {
    const candidate = await this.candidates.findById(input.candidateId);
    if (!candidate) throw new NotFoundError('candidate', input.candidateId);
    const vacancy = await this.vacancies.findById(input.vacancyId);
    if (!vacancy) throw new NotFoundError('vacancy', input.vacancyId);

    if (input.manualOverride && !(input.overrideReason ?? '').trim()) {
      throw new ValidationError('Ручное решение HR требует письменного обоснования', { field: 'overrideReason' });
    }

    const resumeText = await this.candidates.resumeText(input.candidateId);
    const experienceYears = candidate.experienceYears ?? extractExperienceYears(resumeText).years;
    const system = input.recompute === false
      ? await this.computeWithoutPersist(candidate, vacancy, resumeText, experienceYears)
      : await this.recomputeMatch(input.candidateId, input.vacancyId);

    const textCheck = await this.textChecks.latest(input.candidateId);
    const requiredExperience = (vacancy.requirements ?? [])
      .map((requirement: VacancyRequirement) => parseExperienceRequirement(requirement.text)?.minYears)
      .filter((years: number | undefined): years is number => typeof years === 'number')
      .sort((a: number, b: number) => b - a)[0];

    const breakdown = computeScoreBreakdown({
      system,
      hrScore: input.hrScore,
      hrWeight: input.hrWeight ?? vacancy.scoring.hrWeightDefault,
      config: vacancy.scoring,
      manualVerdict: input.hrVerdict ?? null,
      manualOverride: input.manualOverride ?? false,
      overrideReason: input.overrideReason ?? null,
      requiredExperienceYears: requiredExperience ?? null,
      experienceYears,
      aiPercent: textCheck?.percent,
      hasResumeText: resumeText.trim().length > 0,
      reviews: { reviewedCount: system.reviewedCount, overriddenRequirements: system.overriddenRequirements },
    });

    const candidateVacancy = await this.matches.findCandidateVacancy(input.candidateId, input.vacancyId);
    if (!candidateVacancy) throw new NotFoundError('candidate_vacancy', `${input.candidateId}/${input.vacancyId}`);

    // Этап определяем по входным данным: комментарий по итогам собеседования
    // означает итоговое решение, его отсутствие — первичный отбор по резюме.
    const hasInterviewComment = (input.recruiterComment ?? '').trim().length > 0;
    const stage: DecisionStage = input.stage ?? (hasInterviewComment ? 'final' : 'screening');

    // Связываем итоговое решение с предыдущим отбором: в протоколе видно, что
    // сначала был первичный скоринг, а затем решение после встречи.
    let previousDecisionId: string | null = null;
    if (stage === 'final') {
      const history = await this.decisions.listByCandidate(input.candidateId);
      const previous = history
        .filter((item) => item.vacancyId === input.vacancyId && item.stage === 'screening')
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
      previousDecisionId = previous?.id ?? null;
    }

    // Разбор комментария мог быть подготовлен до решения: рекрутер разбирает
    // комментарий, смотрит результат и только потом фиксирует решение. Без этого
    // шага разбор терялся бы, и протокол оставался без обоснования.
    const pending = stage === 'final' ? await this.pendingComments.take(input.candidateId, input.vacancyId) : null;
    const commentAnalysis = pending?.analysis ?? input.commentAnalysis ?? null;
    // Комментарий берём из запроса, если он передан: рекрутер мог поправить
    // текст после разбора. Разбор тогда относится к прежней формулировке — это
    // видно в интерфейсе, и на балл не влияет в любом случае.
    const recruiterComment = input.recruiterComment ?? pending?.comment ?? null;
    const interviewedBy = pending?.analyzedBy ?? input.interviewedBy ?? null;

    const decision = await this.persistDecisionOrCount({
      candidateId: input.candidateId,
      vacancyId: input.vacancyId,
      candidateVacancyId: candidateVacancy.id,
      systemScore: breakdown.systemScore,
      criticalCoverage: breakdown.criticalCoverage,
      niceCoverage: breakdown.niceCoverage,
      hrScore: breakdown.hrScore,
      hrWeight: breakdown.hrWeight,
      systemWeight: breakdown.systemWeight,
      rawScore: breakdown.rawScore,
      finalScore: breakdown.finalScore,
      verdict: breakdown.verdict,
      manualOverride: breakdown.manualOverride,
      overrideReason: input.overrideReason ?? null,
      hrVerdict: input.hrVerdict ?? null,
      recruiterComment,
      stage,
      commentAnalysis: commentAnalysis as CommentAnalysis | null,
      interviewedBy,
      previousDecisionId,
      // Снимок расчёта: версия модели и разложение по стадиям. Без них нельзя
      // ответить, чем считалось решение, если модель переобучат.
      modelVersion: breakdown.modelVersion,
      modelHash: breakdown.modelHash,
      stageScores: {
        lexical: breakdown.lexicalScore,
        semantic: breakdown.semanticScore,
        review: breakdown.reviewScore,
        model: breakdown.modelScore,
      },
      missingCritical: breakdown.missingCritical,
      reasons: breakdown.reasons,
      discrepancies: breakdown.discrepancies,
      aiText: textCheck ? { percent: textCheck.percent, verdict: textCheck.verdict } : null,
      decidedBy: input.decidedBy ?? null,
    });

    const alternatives = await this.alternatives(input.candidateId, input.vacancyId, 3);
    log.info(
      { candidateId: input.candidateId, vacancyId: input.vacancyId, finalScore: decision.finalScore, verdict: decision.verdict },
      'решение зафиксировано',
    );
    return { decision, breakdown, alternatives };
  }

  /**
   * Записывает решение, считая сбои записи снимка.
   *
   * Метрика нужна отдельно от ошибки запроса: снимок решения — то, на чём
   * держится воспроизводимость, и молчаливый сбой записи нельзя заметить по
   * коду ответа, если ошибка обработана выше по стеку.
   */
  private async persistDecisionOrCount(input: Parameters<DecisionRepository['create']>[0]): Promise<Decision> {
    try {
      const decision = await this.decisions.create(input);
      metricsRegistry.counter('hr_ai_score_total', 'Зафиксированные решения по вердиктам.', {
        verdict: decision.verdict,
      });
      return decision;
    } catch (error) {
      metricsRegistry.counter('hr_ai_snapshot_write_failures_total', 'Сбои записи снимка решения.');
      throw error;
    }
  }

  private async computeWithoutPersist(
    candidate: Candidate,
    vacancy: Vacancy,
    resumeText: string,
    experienceYears: number | null,
  ): Promise<SystemScoreResult> {
    return computeSystemScore({
      requirements: vacancy.requirements ?? [],
      resumeText,
      experienceYears: candidate.experienceYears ?? experienceYears,
      config: vacancy.scoring,
      // Модель подключается только если она загружена и включена флагом.
      // Выключена — колбэк не передаётся, и системный балл равен оценке правила.
      modelScorer: this.rankingModelScorer(candidate, vacancy),
    });
  }

  /**
   * Готовит оценку обучаемой модели для конкретной пары.
   *
   * Возвращает `undefined`, если модель выключена или недоступна: тогда расчёт
   * идёт правилом, и это штатное состояние, а не сбой.
   *
   * Признаки считаются здесь, а не в движке скоринга: движок не должен знать про
   * профиль кандидата и артефакт модели — его дело арифметика.
   */
  private rankingModelScorer(
    candidate: Candidate,
    vacancy: Vacancy,
  ): ((context: { reviewScore: number; requirementsCount: number }) => ModelContribution | null) | undefined {
    const { model } = getRankingModel();
    if (!model) return undefined;

    return (context) => {
      const features = extractRankingFeatures({
        candidate,
        vacancy,
        reviewScore: context.reviewScore,
        requirementsCount: context.requirementsCount,
      });
      return { probability: model.predict(features), version: model.version, hash: model.hash };
    };
  }

  /**
   * Семантический проход: модель уточняет требования, которые правила не закрыли.
   *
   * Итоговый балл считает наш движок — модель лишь даёт трактовку по конкретным
   * требованиям. Выводы сохраняются, поэтому последующие пересчёты и решение по
   * кандидату учитывают их без повторного обращения к модели.
   */
  /**
   * Прикладывает разбор комментария к последнему решению по паре.
   *
   * Разбор готовится до фиксации решения, но и после неё может понадобиться:
   * рекрутер дописал комментарий задним числом. Обновляем запись решения, а не
   * создаём новую: это уточнение уже принятого решения, а не новое решение.
   */
  async attachCommentAnalysis(input: {
    candidateId: string;
    vacancyId: string;
    comment: string;
    analysis: CommentAnalysis;
    interviewedBy: string | null;
  }): Promise<{ updated: boolean; decisionId: string | null }> {
    const history = await this.decisions.listByCandidate(input.candidateId);
    // Ищем только ИТОГОВОЕ решение: комментарий специалиста относится к встрече, и
    // приложить его к записи первичного отбора значило бы исказить протокол — в
    // отборе по резюме собеседования ещё не было.
    const target = history
      .filter((decision) => decision.vacancyId === input.vacancyId && decision.stage === 'final')
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];

    // Итогового решения ещё нет — сохраняем разбор как подготовленный: он
    // приложится к решению в момент создания, а не потеряется.
    if (!target) {
      await this.pendingComments.save({
        candidateId: input.candidateId,
        vacancyId: input.vacancyId,
        analysis: input.analysis,
        comment: input.comment,
        analyzedBy: input.interviewedBy,
      });
      return { updated: false, decisionId: null };
    }

    await this.decisions.attachCommentAnalysis(target.id, {
      comment: input.comment,
      analysis: input.analysis,
      interviewedBy: input.interviewedBy,
    });
    return { updated: true, decisionId: target.id };
  }

  /**
   * История решений по кандидату.
   *
   * Нужна в карточке: без неё не видно, кто, когда и почему менял решение, —
   * а в кадровом документообороте это первый вопрос при разборе спорной
   * ситуации. Название вакансии подставляем, чтобы человеку не читать
   * идентификаторы.
   */
  async decisionHistory(candidateId: string): Promise<
    Array<{
      id: string;
      vacancyId: string;
      vacancyTitle: string;
      verdict: Verdict;
      finalScore: number;
      systemScore: number;
      hrScore: number;
      hrWeight: number;
      manualOverride: boolean;
      overrideReason: string | null;
      recruiterComment: string | null;
      /** Этап процесса: первичный отбор или итоговое решение. */
      stage: DecisionStage;
      /** Разбор комментария моделью — не влияет на балл. */
      commentAnalysis: CommentAnalysis | null;
      interviewedBy: string | null;
      previousDecisionId: string | null;
      /** Версия модели на момент решения; null — модель была выключена. */
      modelVersion: string | null;
      /** Разложение балла по стадиям на момент решения. */
      stageScores: {
        lexical: number | null;
        semantic: number | null;
        review: number | null;
        model: number | null;
      };
      decidedBy: string | null;
      createdAt: string;
    }>
  > {
    const candidate = await this.candidates.findById(candidateId);
    if (!candidate) throw new NotFoundError('candidate', candidateId);

    const [decisions, vacancies] = await Promise.all([
      this.decisions.listByCandidate(candidateId),
      this.vacancies.list(),
    ]);
    const titleById = new Map(vacancies.map((vacancy) => [vacancy.id, vacancy.title]));

    return decisions.map((decision) => ({
      id: decision.id,
      vacancyId: decision.vacancyId,
      vacancyTitle: titleById.get(decision.vacancyId) ?? 'Вакансия удалена',
      verdict: decision.verdict,
      finalScore: decision.finalScore,
      systemScore: decision.systemScore,
      hrScore: decision.hrScore,
      hrWeight: decision.hrWeight,
      manualOverride: decision.manualOverride,
      overrideReason: decision.overrideReason,
      recruiterComment: decision.recruiterComment,
      stage: decision.stage,
      commentAnalysis: decision.commentAnalysis,
      interviewedBy: decision.interviewedBy,
      previousDecisionId: decision.previousDecisionId,
      modelVersion: decision.modelVersion,
      stageScores: decision.stageScores,
      decidedBy: decision.decidedBy,
      createdAt: decision.createdAt,
    }));
  }

  /**
   * Массовое решение по списку кандидатов.
   *
   * Зачем отдельный путь, а не цикл на клиенте: решение «отказать пачкой» —
   * это одно осознанное действие, и в протоколе оно должно быть подписано как
   * групповое. Оценка HR выводится из вердикта, а не берётся из балла системы,
   * чтобы не подменять индивидуальную оценку машинной.
   *
   * Один сбой не отменяет остальные: по каждому кандидату возвращается
   * результат, а список отклонённых с причинами уходит клиенту.
   */
  async batchDecide(input: {
    vacancyId: string;
    candidateIds: string[];
    verdict: Verdict;
    comment?: string | null;
    dryRun?: boolean;
    actor?: { id: string; name: string } | null;
  }): Promise<{
    applied: Array<{ candidateId: string; decisionId: string; finalScore: number; verdict: Verdict }>;
    failed: Array<{ candidateId: string; reason: string }>;
    skipped: number;
    scoreUsed: number;
  }> {
    const vacancy = await this.vacancies.findById(input.vacancyId);
    if (!vacancy) throw new NotFoundError('vacancy', input.vacancyId);

    const scoreUsed = BATCH_SCORE_BY_VERDICT[input.verdict];
    const applied: Array<{ candidateId: string; decisionId: string; finalScore: number; verdict: Verdict }> = [];
    const failed: Array<{ candidateId: string; reason: string }> = [];
    let skipped = 0;
    const seen = new Set<string>();

    for (const candidateId of input.candidateIds) {
      // Повторы в списке пропускаем: повторное решение создало бы вторую
      // неизменяемую запись по той же паре.
      if (seen.has(candidateId)) {
        skipped += 1;
        continue;
      }
      seen.add(candidateId);

      if (input.dryRun) {
        skipped += 1;
        continue;
      }

      try {
        const result = await this.decide({
          candidateId,
          vacancyId: input.vacancyId,
          hrScore: scoreUsed,
          hrWeight: vacancy.scoring?.hrWeightDefault,
          hrVerdict: input.verdict,
          recruiterComment: this.batchComment(input.comment, input.verdict),
          decidedBy: input.actor?.name ?? null,
          recompute: false,
        });
        applied.push({
          candidateId,
          decisionId: result.decision.id,
          finalScore: result.decision.finalScore,
          verdict: input.verdict,
        });
      } catch (error) {
        failed.push({
          candidateId,
          reason: error instanceof Error ? error.message : 'Не удалось зафиксировать решение',
        });
      }
    }

    log.info(
      { vacancyId: input.vacancyId, verdict: input.verdict, applied: applied.length, failed: failed.length, actor: input.actor?.name ?? null },
      'массовое решение выполнено',
    );
    return { applied, failed, skipped, scoreUsed };
  }

  /** Подпись группового решения: видно, что оценку не давали индивидуально. */
  private batchComment(comment: string | null | undefined, verdict: Verdict): string {
    const label = verdict === 'approved' ? 'рекомендованы' : verdict === 'hold' ? 'отложены' : 'отклонены';
    const prefix = `Групповое решение: кандидаты ${label} пачкой (оценка HR выведена из вердикта)`;
    const extra = (comment ?? '').trim();
    return extra ? `${prefix}. ${extra}` : prefix;
  }

  async runSemanticMatch(input: {
    candidateId: string;
    vacancyId: string;
    promptCode?: string;
  }): Promise<{ report: SemanticReport; score: SystemScoreResult; reviews: RequirementReview[] }> {
    const candidate = await this.candidates.findById(input.candidateId);
    if (!candidate) throw new NotFoundError('candidate', input.candidateId);
    const vacancy = await this.vacancies.findById(input.vacancyId);
    if (!vacancy) throw new NotFoundError('vacancy', input.vacancyId);

    const service = new SemanticMatchService(this.db);
    const result = await service.match({
      candidateId: input.candidateId,
      vacancyId: input.vacancyId,
      promptCode: input.promptCode,
    });

    // Сохраняем даже при сбое модели: пустой набор означает «выводов нет», и это
    // корректное состояние — повторный проход нужен только после исправления.
    if (!result.report.error) {
      await this.semantic.replace(
        input.candidateId,
        input.vacancyId,
        result.report.findings,
        `${result.report.provider}:${result.report.model}`,
      );
    }

    // Пересчитываем через общий путь: он применяет и решения HR, и выводы модели.
    const score = await this.recomputeMatch(input.candidateId, input.vacancyId);
    const reviews = await this.reviews.listForCandidateVacancy(input.candidateId, input.vacancyId);
    return { report: result.report, score, reviews };
  }

  /**
   * Ручное решение HR по требованию.
   *
   * `state = null` — снять решение и вернуться к автоматической оценке.
   * После изменения пересчитывается соответствие, поэтому балл кандидата всегда
   * согласован с решениями: «закрыл требование вручную» немедленно меняет итог.
   */
  async reviewRequirement(input: {
    candidateId: string;
    vacancyId: string;
    requirementId: string;
    state: ReviewState | null;
    comment?: string | null;
    actor?: { id: string; name: string } | null;
  }): Promise<{ score: SystemScoreResult; reviews: RequirementReview[] }> {
    const candidate = await this.candidates.findById(input.candidateId);
    if (!candidate) throw new NotFoundError('candidate', input.candidateId);
    const vacancy = await this.vacancies.findById(input.vacancyId);
    if (!vacancy) throw new NotFoundError('vacancy', input.vacancyId);
    const requirement = (vacancy.requirements ?? []).find((item) => item.id === input.requirementId);
    if (!requirement) throw new NotFoundError('requirement', input.requirementId);

    if (input.state === null) {
      await this.reviews.remove(input.candidateId, input.vacancyId, input.requirementId);
    } else {
      await this.reviews.upsert({
        candidateId: input.candidateId,
        vacancyId: input.vacancyId,
        requirementId: input.requirementId,
        state: input.state,
        comment: input.comment ?? null,
        reviewedBy: input.actor?.id ?? null,
        reviewedByName: input.actor?.name ?? null,
      });
    }

    const score = await this.recomputeMatch(input.candidateId, input.vacancyId);
    const reviews = await this.reviews.listForCandidateVacancy(input.candidateId, input.vacancyId);
    log.info(
      {
        candidateId: input.candidateId,
        requirementId: input.requirementId,
        state: input.state ?? 'auto',
        score: score.systemScore,
        reviewedBy: input.actor?.name ?? null,
      },
      'решение HR по требованию зафиксировано',
    );
    return { score, reviews };
  }

  /** Дополнение профиля кандидата навыками из текста резюме. */
  async enrichSkillsFromResume(candidateId: string): Promise<CandidateSkill[]> {
    const resumeText = await this.candidates.resumeText(candidateId);
    if (!resumeText.trim()) return [];
    const extraction = extractSkills(resumeText);
    const skills: Array<{ name: string; kind: CandidateSkill['kind']; source: string; confidence: number }> = [
      ...extraction.hardSkills.map((name) => ({ name, kind: 'hard' as const, source: 'resume_text', confidence: 0.8 })),
      ...extraction.tools.map((name) => ({ name, kind: 'tool' as const, source: 'resume_text', confidence: 0.85 })),
      ...extraction.softSkills.map((name) => ({ name, kind: 'soft' as const, source: 'resume_text', confidence: 0.6 })),
      ...extraction.languages.map((name) => ({ name, kind: 'language' as const, source: 'resume_text', confidence: 0.8 })),
    ];
    await this.candidates.replaceSkills(candidateId, skills);
    return this.candidates.skills(candidateId);
  }
}

export { VERDICT_LABELS };
