import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { CandidateRepository, VacancyRepository } from '../db/repositories.ts';
import { NotFoundError, SOURCE_LABELS, VERDICT_LABELS, type Decision } from '../domain/types.ts';

/**
 * Экспорт решений (аналог кнопок «JSON» и «Отчёт» в демо-прототипе).
 *
 * Требование, которое здесь реализовано: отчёт должен быть воспроизводимым.
 * Поэтому JSON собирается из СНИМКА решения (reasons, discrepancies, веса,
 * пороги), а не пересчитывается в момент экспорта: если требования вакансии
 * изменятся, ранее выданное решение не «поплывёт».
 */

export interface DecisionExportBundle {
  version: string;
  company: string;
  generatedAt: string;
  vacancy: { id: string; title: string; department: string | null };
  candidate: {
    id: string;
    fullName: string;
    sourceChannel: string;
    experienceText: string | null;
    experienceYears: number | null;
    education: string | null;
  };
  scoring: {
    systemScore: number;
    criticalCoverage: number | null;
    niceCoverage: number | null;
    hrScore: number;
    hrWeight: number;
    systemWeight: number;
    rawScore: number;
    formula: string;
    finalScore: number;
    verdict: string;
    verdictLabel: string;
    manualOverride: boolean;
    overrideReason: string | null;
  };
  missingCriticalRequirements: string[];
  aiTextCheck: { percent: number; verdict: string; note: string } | null;
  discrepancies: Decision['discrepancies'];
  reasoning: string[];
  recruiterComment: string | null;
  nextSteps: string;
}

export class ReportService {
  private readonly candidates: CandidateRepository;
  private readonly vacancies: VacancyRepository;

  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
    this.candidates = new CandidateRepository(db);
    this.vacancies = new VacancyRepository(db);
  }

  async decisionBundle(decision: Decision): Promise<DecisionExportBundle> {
    const candidate = await this.candidates.findById(decision.candidateId);
    if (!candidate) throw new NotFoundError('candidate', decision.candidateId);
    const vacancy = await this.vacancies.findById(decision.vacancyId);
    if (!vacancy) throw new NotFoundError('vacancy', decision.vacancyId);

    return {
      version: '5.0',
      company: vacancy.company,
      generatedAt: new Date().toISOString(),
      vacancy: { id: vacancy.id, title: vacancy.title, department: vacancy.department },
      candidate: {
        id: candidate.id,
        fullName: candidate.fullName,
        sourceChannel: SOURCE_LABELS[candidate.sourceChannel] ?? String(candidate.sourceChannel),
        experienceText: candidate.experienceText,
        experienceYears: candidate.experienceYears,
        education: candidate.education,
      },
      scoring: {
        systemScore: decision.systemScore,
        criticalCoverage: decision.criticalCoverage,
        niceCoverage: decision.niceCoverage,
        hrScore: decision.hrScore,
        hrWeight: decision.hrWeight,
        systemWeight: decision.systemWeight,
        rawScore: decision.rawScore,
        formula: `${decision.hrWeight.toFixed(2)} × ${decision.hrScore} + ${decision.systemWeight.toFixed(2)} × ${decision.systemScore} = ${decision.rawScore}`,
        finalScore: decision.finalScore,
        verdict: decision.verdict,
        verdictLabel: VERDICT_LABELS[decision.verdict],
        manualOverride: decision.manualOverride,
        overrideReason: decision.overrideReason,
      },
      missingCriticalRequirements: decision.missingCritical,
      aiTextCheck: decision.aiText
        ? {
            percent: decision.aiText.percent,
            verdict: decision.aiText.verdict,
            note: 'справочно, не влияет на итоговый балл',
          }
        : null,
      discrepancies: decision.discrepancies,
      reasoning: decision.reasons,
      recruiterComment: decision.recruiterComment,
      nextSteps: nextStepsFor(decision),
    };
  }

  /** Человекочитаемый текстовый отчёт (для вложения в письмо/протокол). */
  async decisionReport(decision: Decision): Promise<string> {
    const bundle = await this.decisionBundle(decision);
    const lines: string[] = [
      '=== HR-AI Аналитика — протокол решения ===',
      `Компания: ${bundle.company}`,
      `Вакансия: ${bundle.vacancy.title}${bundle.vacancy.department ? ` · ${bundle.vacancy.department}` : ''}`,
      `Кандидат: ${bundle.candidate.fullName}`,
      `Канал отклика: ${bundle.candidate.sourceChannel}`,
      `Опыт: ${bundle.candidate.experienceText ?? '—'}${bundle.candidate.experienceYears ? ` (${bundle.candidate.experienceYears} лет)` : ''}`,
      `Образование: ${bundle.candidate.education ?? '—'}`,
      `Дата решения: ${new Date(decision.createdAt).toLocaleString('ru-RU')}`,
      '',
      '--- Расчёт ---',
      `Соответствие требованиям (система): ${bundle.scoring.systemScore}%`,
      `  критичные: ${bundle.scoring.criticalCoverage === null ? '—' : `${Math.round(bundle.scoring.criticalCoverage * 100)}%`}`,
      `  желательные: ${bundle.scoring.niceCoverage === null ? '—' : `${Math.round(bundle.scoring.niceCoverage * 100)}%`}`,
      `Оценка HR: ${bundle.scoring.hrScore}/100 (вес ${(bundle.scoring.hrWeight * 100).toFixed(0)}%)`,
      `Формула: ${bundle.scoring.formula}`,
      `ИТОГО: ${bundle.scoring.finalScore} → ${bundle.scoring.verdictLabel}`,
    ];
    if (bundle.scoring.manualOverride) {
      lines.push(`Ручное решение HR: ${bundle.scoring.overrideReason ?? '—'}`);
    }
    if (bundle.missingCriticalRequirements.length) {
      lines.push('', `⚠️ Не подтверждены критичные требования: ${bundle.missingCriticalRequirements.join('; ')}`);
    }
    if (bundle.aiTextCheck) {
      lines.push(`🤖 Проверка естественности текста: ${bundle.aiTextCheck.percent}% (${bundle.aiTextCheck.verdict}) — справочно`);
    }
    if (bundle.discrepancies.length) {
      lines.push('', '--- Расхождения ---');
      for (const d of bundle.discrepancies) lines.push(`[${d.severity}] ${d.message} — ${d.hint}`);
    }
    lines.push('', '--- Как получен результат ---');
    for (const reason of bundle.reasoning) lines.push(`• ${reason}`);
    if (bundle.recruiterComment) lines.push('', `Комментарий HR: ${bundle.recruiterComment}`);
    lines.push('', `Следующий шаг: ${bundle.nextSteps}`);
    return lines.join('\r\n');
  }
}

export function nextStepsFor(decision: Decision): string {
  if (decision.verdict === 'approved') return 'Пригласить на встречу с руководителем и подготовить оффер';
  if (decision.verdict === 'hold') return 'Запросить рекомендации и/или дать тестовое задание, вернуться к решению';
  return 'Отказать, предложить альтернативные вакансии из рекомендаций системы';
}
