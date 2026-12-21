import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { DecisionRepository } from '../db/repositories.ts';
import { computeBiasAudit, type AuditInputRow } from '../modules/bias/audit.ts';
import { SOURCE_LABELS, type BiasAuditResult, type SourceChannel } from '../domain/types.ts';
import { newId, nowIso } from '../lib/ids.ts';
import { childLogger } from '../lib/logger.ts';
import { toJson } from '../db/repositories.ts';

/**
 * Bias-аудит как сценарий: посчитать → сохранить снимок → отдать результат
 * (таблица + текстовая расшифровка арифметики).
 *
 * Снимок сохраняется намеренно: аудит — это управленческий отчёт, и важно
 * уметь доказать, какие данные были на момент его построения (решения могли
 * быть добавлены позже).
 */

const log = childLogger({ module: 'bias-service' });

export interface BiasAuditRequest {
  vacancyId?: string | null;
  threshold?: number;
  minSample?: number;
  /** Сохранять ли снимок в БД (для GET-просмотра не нужно). */
  persist?: boolean;
}

export interface BiasAuditResponse extends BiasAuditResult {
  auditId: string | null;
  createdAt: string | null;
}

export class BiasService {
  private readonly decisions: DecisionRepository;

  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
    this.decisions = new DecisionRepository(db);
  }

  async audit(request: BiasAuditRequest = {}): Promise<BiasAuditResponse> {
    const vacancyId = request.vacancyId ?? null;
    const rows = await this.decisions.auditRows({ vacancyId });
    const input: AuditInputRow[] = rows.map((row) => ({ sourceChannel: row.sourceChannel, verdict: row.verdict }));

    const result = computeBiasAudit(input, {
      threshold: request.threshold,
      minSample: request.minSample,
      vacancyId,
    });

    let auditId: string | null = null;
    let createdAt: string | null = null;
    if (request.persist) {
      auditId = newId();
      createdAt = nowIso();
      await this.db
        .insertInto('bias_audits')
        .values({
          id: auditId,
          vacancy_id: vacancyId,
          threshold: result.threshold,
          total_decisions: result.totalDecisions,
          rows: toJson(result.rows),
          narrative: toJson(result.narrative),
          created_at: createdAt,
        })
        .execute();
      log.info({ auditId, vacancyId, total: result.totalDecisions, lowSample: result.lowSample }, 'bias-аудит сохранён');
    }

    return { ...result, auditId, createdAt };
  }

  /** CSV-выгрузка аудита — для отчётности вне системы. */
  async auditCsv(request: BiasAuditRequest = {}): Promise<string> {
    const result = await this.audit({ ...request, persist: false });
    const header = ['channel', 'label', 'decisions', 'recommended', 'selection_rate', 'parity_ratio', 'status'];
    const lines = [header.join(';')];
    for (const row of result.rows) {
      lines.push(
        [
          row.group,
          row.label,
          String(row.decisions),
          String(row.recommended),
          row.selectionRate.toFixed(4),
          row.parityRatio === null ? '' : row.parityRatio.toFixed(2),
          row.status,
        ].join(';'),
      );
    }
    lines.push('');
    lines.push('# Расшифровка арифметики');
    for (const line of result.narrative) lines.push(`# ${line.replace(/;/g, ',')}`);
    return lines.join('\r\n');
  }

  /** Справочник каналов для UI. */
  channels(): Array<{ value: SourceChannel; label: string }> {
    return (Object.keys(SOURCE_LABELS) as SourceChannel[]).map((value) => ({ value, label: SOURCE_LABELS[value] }));
  }
}
