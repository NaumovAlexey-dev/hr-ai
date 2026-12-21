import {
  SOURCE_CHANNELS,
  SOURCE_LABELS,
  type BiasAuditResult,
  type BiasAuditRow,
  type SourceChannel,
  type Verdict,
} from '../../domain/types.ts';

/**
 * Модуль bias-аудита (проверка перекоса между каналами найма).
 *
 * Методика: правило четырёх пятых (EEOC Uniform Guidelines) — если доля
 * рекомендованных в группе меньше 80% от доли самой успешной группы, это
 * сигнал возможного перекоса в процессе отбора (а не доказательство
 * дискриминации: причина может быть в качестве потока кандидатов).
 *
 * Что принципиально:
 *  - аудит не меняет решения и не влияет на скоринг — он читает уже принятые
 *    решения и агрегирует их;
 *  - при размере группы меньше порога вывод помечается как «мало данных»,
 *    иначе методика даёт ложные срабатывания на малых числах;
 *  - арифметика возвращается в виде текстовых шагов (`narrative`), чтобы
 *    отчёт можно было защитить перед HR-директором: каждый коэффициент
 *    восстановим из чисел в таблице.
 */

export interface AuditInputRow {
  sourceChannel: SourceChannel;
  verdict: Verdict;
}

export interface AuditOptions {
  threshold?: number;
  minSample?: number;
  vacancyId?: string | null;
}

export function computeBiasAudit(rows: AuditInputRow[], options: AuditOptions = {}): BiasAuditResult {
  const threshold = options.threshold ?? 0.8;
  const minSample = options.minSample ?? 5;

  const groups = new Map<SourceChannel, { decisions: number; recommended: number }>();
  for (const channel of SOURCE_CHANNELS) groups.set(channel, { decisions: 0, recommended: 0 });
  for (const row of rows) {
    const bucket = groups.get(row.sourceChannel) ?? { decisions: 0, recommended: 0 };
    bucket.decisions += 1;
    if (row.verdict === 'approved') bucket.recommended += 1;
    groups.set(row.sourceChannel, bucket);
  }

  const present = [...groups.entries()].filter(([, v]) => v.decisions > 0);
  const rates = present.map(([channel, v]) => ({
    channel,
    decisions: v.decisions,
    recommended: v.recommended,
    rate: v.decisions > 0 ? v.recommended / v.decisions : 0,
  }));
  const maxRate = rates.reduce((max, r) => Math.max(max, r.rate), 0);
  const benchmark = rates.find((r) => r.rate === maxRate && maxRate > 0)?.channel ?? null;

  const auditRows: BiasAuditRow[] = rates
    .map((r) => {
      const ratio = maxRate > 0 ? r.rate / maxRate : null;
      const status: BiasAuditRow['status'] =
        r.decisions < minSample ? 'insufficient_data' : ratio !== null && ratio >= threshold ? 'ok' : 'below';
      return {
        group: r.channel,
        label: SOURCE_LABELS[r.channel] ?? r.channel,
        decisions: r.decisions,
        recommended: r.recommended,
        selectionRate: Math.round(r.rate * 10000) / 10000,
        parityRatio: ratio === null ? null : Math.round(ratio * 100) / 100,
        status,
      };
    })
    .sort((a, b) => b.decisions - a.decisions);

  const totalDecisions = rows.length;
  const lowSample = auditRows.some((r) => r.status === 'insufficient_data');
  const benchRate = Math.round(maxRate * 100);
  const benchLabel = benchmark ? SOURCE_LABELS[benchmark] : '—';

  const narrative: string[] = [];
  if (totalDecisions === 0) {
    narrative.push('Решений пока нет: аудит можно построить только по уже принятым решениям.');
  } else {
    narrative.push(
      `Доля рекомендованных по каналам — ${auditRows
        .map((r) => `${r.label}: ${r.recommended} из ${r.decisions} = ${Math.round(r.selectionRate * 100)}%`)
        .join('; ')}.`,
    );
    narrative.push(`Эталон — канал с максимальной долей: «${benchLabel}» (${benchRate}%).`);
    narrative.push(
      `Коэффициент паритета = доля канала ÷ доля эталона — ${auditRows
        .map((r) =>
          r.parityRatio === null
            ? `${r.label} — недостаточно данных`
            : `${r.label}: ${Math.round(r.selectionRate * 100)}% ÷ ${benchRate}% = ${r.parityRatio.toFixed(2)}`,
        )
        .join('; ')}. Порог нормы — ${threshold.toFixed(2)}.`,
    );
    const below = auditRows.filter((r) => r.status === 'below');
    if (below.length) {
      narrative.push(
        `⚠️ Ниже порога: ${below.map((r) => r.label).join(', ')}. Это повод проверить воронку по каналу (качество потока, требования, единообразие оценки), а не автоматический вывод о дискриминации.`,
      );
    } else if (!lowSample) {
      narrative.push('Отклонений ниже порога не обнаружено.');
    }
  }
  if (lowSample) {
    narrative.push(
      `⚠️ В одном или нескольких каналах менее ${minSample} решений — статистически значимый вывод невозможен, это иллюстрация методики.`,
    );
  }

  return {
    vacancyId: options.vacancyId ?? null,
    totalDecisions,
    threshold,
    rows: auditRows,
    benchmark,
    lowSample,
    narrative,
  };
}
