import type { TextFragment, TextVerdict } from '../../domain/types.ts';
import { CLICHES, normalizeText } from '../matching/text.ts';

/** Результат эвристического детектора: доля, вердикт и найденные цитаты. */
export interface TextDetectionResult {
  percent: number;
  verdict: TextVerdict;
  frags: TextFragment[];
}

/**
 * Проверка естественности текста резюме — «детектор ИИ-генерации».
 *
 * Позиция системы (важно для этики и для объяснимости):
 *  - это СПРАВОЧНЫЙ сигнал для HR, он НЕ влияет на итоговый балл автоматически:
 *    шаблонный текст — не доказательство недобросовестности, а повод задать
 *    уточняющие вопросы на интервью;
 *  - алгоритм прозрачен: он ищет конкретные обороты и показывает их цитатами,
 *    а не выдаёт «магическую» вероятность;
 *  - базовая (эвристическая) реализация работает офлайн; при наличии LLM
 *    доступна семантическая оценка, но её результат сводится тем же способом
 *    (см. `combineWithLlm`), чтобы не менять интерпретацию решения.
 */

export interface TextCheckEngine {
  readonly name: string;
  detect(text: string): Promise<TextDetectionResult>;
}

/**
 * Взвешенная эвристика по словарю клише.
 *
 * Арифметика: сумма весов найденных оборотов даёт «сырой» балл, который
 * масштабируется в 0..96 (никогда не 100 — ручаться за машинное
 * происхождение текста нельзя) и снижается поправкой на объём текста:
 * одно клише в коротком тексте весит больше, чем в длинном.
 *
 * Порог вердикта: >70 — «ai_generated», >40 — «mixed», иначе «human».
 */
export function detectByHeuristics(text: string): TextDetectionResult {
  const normalized = normalizeText(text);
  const fragments: TextDetectionResult['frags'] = [];
  let rawWeight = 0;

  for (const cliche of CLICHES) {
    const needle = normalizeText(cliche.pattern);
    if (needle && normalized.includes(needle)) {
      rawWeight += cliche.weight;
      fragments.push({ text: cliche.pattern, reason: cliche.reason, weight: cliche.weight });
    }
  }

  const wordCount = normalized ? normalized.split(' ').length : 0;
  // Поправка на объём: длинный текст «разбавляет» клише, короткий — усиливает.
  const volumeFactor = wordCount === 0 ? 0 : Math.min(1.25, Math.max(0.6, 120 / Math.max(60, wordCount)));
  const percent = rawWeight === 0 ? 4 : Math.min(96, Math.round(6 + rawWeight * volumeFactor));

  const verdict: TextDetectionResult['verdict'] = percent > 70 ? 'ai_generated' : percent > 40 ? 'mixed' : 'human';

  return {
    percent,
    verdict,
    frags: fragments.sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0)).slice(0, 6),
  };
}

export class HeuristicTextCheckEngine implements TextCheckEngine {
  readonly name = 'heuristic-ru-cliches-v1';

  async detect(text: string): Promise<TextDetectionResult> {
    return detectByHeuristics(text);
  }
}

/**
 * Сведение эвристики и оценки LLM.
 *
 * Правило: берём максимум по проценту (осторожная позиция — если хотя бы один
 * независимый метод видит типовость, сигнал стоит показать HR), но фрагменты
 * объединяем, чтобы у HR были конкретные цитаты.
 */
export function combineWithLlm(
  heuristic: TextDetectionResult,
  llm: { percent: number; verdict: string; fragments?: Array<{ text: string; reason: string }> },
): TextDetectionResult {
  const llmPercent = Number.isFinite(llm.percent) ? Math.max(0, Math.min(100, llm.percent)) : 0;
  const percent = Math.max(heuristic.percent, Math.round(llmPercent));
  const verdict: TextDetectionResult['verdict'] =
    percent > 70 ? 'ai_generated' : percent > 40 ? 'mixed' : 'human';
  const merged = [
    ...heuristic.frags,
    ...(llm.fragments ?? []).map((f) => ({ text: f.text, reason: f.reason })),
  ];
  const seen = new Set<string>();
  const frags = merged
    .filter((f) => {
      const key = f.text.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 6);
  return { percent, verdict, frags };
}

export function verdictLabel(verdict: string): string {
  if (verdict === 'ai_generated') return 'Высокая типовость текста';
  if (verdict === 'mixed') return 'Частично типовой текст';
  return 'Естественный текст';
}
