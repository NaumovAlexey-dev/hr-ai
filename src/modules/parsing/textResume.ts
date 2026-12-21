import { parseResumeText } from './resumeParser.ts';
import { normalizeExtraction, validateExtraction } from './validate.ts';
import type { ResumeExtraction } from '../../domain/types.ts';

/**
 * Разбор «готового» текста резюме (вставлен вручную или уже распознан).
 *
 * Используется, когда файла нет: например, демонстрационный интерфейс отправляет
 * текст резюме, введённый в поле. Пайплайн намеренно тот же, что и для PDF
 * (извлечение → нормализация → валидация), чтобы результат не зависел от способа
 * попадания текста в систему.
 */
export function normaliseTextResume(
  text: string,
  fileName: string,
  parserVersion: string,
): {
  rawText: string;
  pageCount: number;
  extraction: ResumeExtraction;
  parserVersion: string;
  ocrNeeded: boolean;
  warnings: string[];
} {
  const rawText = text.replace(/^\uFEFF/, '').trim();
  const extraction = normalizeExtraction(parseResumeText(rawText, { fileName }));
  const validation = validateExtraction(extraction);
  const warnings = [...extraction.warnings, ...validation.issues];
  return {
    rawText,
    pageCount: 1,
    extraction,
    parserVersion,
    ocrNeeded: false,
    warnings,
  };
}
