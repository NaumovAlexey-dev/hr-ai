/**
 * Фасад модуля парсинга резюме.
 *
 * Единая точка входа для API/воркеров: снаружи не нужно знать, PDF это или
 * текстовый файл, и в каком порядке вызывать извлечение, разбор, нормализацию и
 * валидацию. Модуль сам выбирает конвейер по MIME-типу/расширению, собирает
 * предупреждения и логирует метрики.
 *
 * ГРАНИЦЫ: OCR не реализован. Скан без текстового слоя не падает, но
 * возвращается с `ocrNeeded: true`, warning'ом и понижённым `confidence` —
 * решение «что делать со сканом» принимает вызывающий код (например, ставит
 * задачу ручной обработки).
 */

import type { ResumeExtraction } from '../../domain/types.ts';
import { ValidationError } from '../../domain/types.ts';
import { getLogger } from '../../lib/logger.ts';
import { extractPdf } from './pdf.ts';
import { RESUME_PARSER_VERSION, parseResumeText } from './resumeParser.ts';
import { normalizeExtraction, validateExtraction } from './validate.ts';

export { extractPdf, itemsToTableLikeText } from './pdf.ts';
export type { PdfExtractionResult, PdfPage, PdfTextItem } from './pdf.ts';
export { RESUME_PARSER_VERSION, parseResumeText } from './resumeParser.ts';
export type { ParseResumeOptions } from './resumeParser.ts';
export { mergeExtractions, normalizeExtraction, validateExtraction } from './validate.ts';
export type { ValidationResult } from './validate.ts';

/** Вход фасада: файл резюме и словарь навыков вакансии (если есть). */
export interface ParseResumeInput {
  /** Имя файла (используется для определения формата и для логов, не более). */
  fileName: string;
  /** MIME-тип от клиента; может содержать `; charset=...`. */
  mimeType: string;
  /** Содержимое файла. */
  buffer: Uint8Array;
  /** Словарь твёрдых навыков вакансии — расширяет распознавание навыков. */
  hardSkillDictionary?: string[];
}

/** Выход фасада: текст, страницы, структурированное извлечение и предупреждения. */
export interface ParseResumeOutput {
  /** «Сырой» извлечённый текст (хранится в БД для повторного анализа и цитат). */
  rawText: string;
  /** Число страниц PDF (для текстовых файлов — 1). */
  pageCount: number;
  /** Нормализованное структурированное извлечение. */
  extraction: ResumeExtraction;
  /** true — текстового слоя нет, данные неполные, нужен OCR (не реализован). */
  ocrNeeded: boolean;
  /** Все предупреждения: извлечение + разбор + валидация + OCR. */
  warnings: string[];
  /** Версия парсера — для трассировки и выборочного переразбора. */
  parserVersion: string;
}

/** Формат, определённый по MIME-типу и расширению. */
type ResumeFormat = 'pdf' | 'text';

/** Во сколько раз понижаем уверенность, если текстового слоя нет. */
const OCR_CONFIDENCE_FACTOR = 0.3;

/**
 * Определяет формат файла.
 *
 * Почему смотрим и MIME, и расширение: браузеры регулярно присылают
 * `application/octet-stream` для PDF, а MIME бывает с параметрами
 * (`text/plain; charset=utf-8`), поэтому одного признака недостаточно.
 * Расширение имеет приоритет только как «повышение» до известного формата.
 */
function detectFormat(fileName: string, mimeType: string): ResumeFormat | null {
  const mime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  const name = fileName.toLowerCase();
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (mime === 'text/plain' || mime === 'text/markdown' || name.endsWith('.txt') || name.endsWith('.md')) {
    return 'text';
  }
  return null;
}

/** Декодирует текстовый файл в UTF-8 и убирает BOM (иначе первое поле «склеивается» с \uFEFF). */
function decodeTextFile(buffer: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(buffer).replace(/^\uFEFF/, '');
}

/** Число значимых символов — та же метрика, что в `extractPdf`. */
function significantCharCount(text: string): number {
  return text.replace(/\s+/g, '').length;
}

/**
 * Разбирает файл резюме целиком: определение формата → извлечение текста →
 * структурный разбор → нормализация → валидация.
 *
 * @param input Имя файла, MIME-тип, буфер и (опционально) словарь навыков.
 * @returns Текст, страницы, извлечение, предупреждения и версия парсера.
 * @throws {ValidationError} неподдерживаемый формат, пустой/битый/защищённый PDF.
 */
export async function parseResumeFile(input: ParseResumeInput): Promise<ParseResumeOutput> {
  const logger = getLogger();
  const startedAt = Date.now();
  const format = detectFormat(input.fileName, input.mimeType);

  if (format === null) {
    logger.error(
      { fileName: input.fileName, mimeType: input.mimeType, durationMs: Date.now() - startedAt },
      'Неподдерживаемый формат резюме',
    );
    // Доменный код ValidationError фиксирован ('validation_failed'), поэтому
    // машиночитаемая причина передаётся в details — API отдаёт её клиенту.
    throw new ValidationError(
      `Неподдерживаемый формат файла «${input.fileName}» (${input.mimeType}). Поддерживаются PDF, TXT и MD.`,
      { code: 'unsupported_format', fileName: input.fileName, mimeType: input.mimeType },
    );
  }

  try {
    let rawText: string;
    let pageCount: number;
    let ocrNeeded: boolean;
    let charCount: number;
    const warnings: string[] = [];

    if (format === 'pdf') {
      if (!input.buffer || input.buffer.length === 0) {
        throw new ValidationError('Пустой файл: нечего разбирать', {
          code: 'empty_file',
          fileName: input.fileName,
        });
      }
      const pdf = await extractPdf(input.buffer);
      rawText = pdf.text;
      pageCount = pdf.pageCount;
      ocrNeeded = pdf.ocrNeeded;
      charCount = pdf.charCount;
      warnings.push(...pdf.warnings);
    } else {
      if (!input.buffer || input.buffer.length === 0) {
        throw new ValidationError('Пустой файл: нечего разбирать', {
          code: 'empty_file',
          fileName: input.fileName,
        });
      }
      rawText = decodeTextFile(input.buffer);
      // У плоского текста нет страниц; сообщаем 1, чтобы downstream-поля
      // (например, «страниц в документе») оставались осмысленными.
      pageCount = 1;
      ocrNeeded = false;
      charCount = significantCharCount(rawText);
    }

    const parsed = parseResumeText(rawText, {
      ...(input.hardSkillDictionary ? { hardSkillDictionary: input.hardSkillDictionary } : {}),
      fileName: input.fileName,
    });
    let extraction = normalizeExtraction(parsed);

    const validation = validateExtraction(extraction);

    if (ocrNeeded) {
      warnings.push(
        `PDF «${input.fileName}» не содержит текстового слоя (скан): OCR не выполняется, поля извлечены частично, уверенность понижена.`,
      );
      if (extraction.confidence > 0) {
        extraction = {
          ...extraction,
          confidence: Math.round(extraction.confidence * OCR_CONFIDENCE_FACTOR * 100) / 100,
        };
      }
      logger.warn(
        { fileName: input.fileName, pageCount, charCount },
        'Резюме без текстового слоя: требуется OCR (не реализован, данные неполные)',
      );
    }

    // Проблемы валидации не прерывают разбор: неполное резюме — норма, а не
    // ошибка загрузки; HR должен увидеть данные и предупреждения.
    warnings.push(...validation.issues);

    const uniqueWarnings = [...new Set([...warnings, ...extraction.warnings])];
    const durationMs = Date.now() - startedAt;

    logger.info(
      {
        fileName: input.fileName,
        mimeType: input.mimeType,
        format,
        pageCount,
        charCount,
        ocrNeeded,
        warnings: uniqueWarnings.length,
        confidence: extraction.confidence,
        parserVersion: RESUME_PARSER_VERSION,
        durationMs,
      },
      'Резюме разобрано',
    );

    return {
      rawText,
      pageCount,
      extraction: { ...extraction, warnings: uniqueWarnings },
      ocrNeeded,
      warnings: uniqueWarnings,
      parserVersion: RESUME_PARSER_VERSION,
    };
  } catch (error) {
    const code = error instanceof ValidationError ? (error.details as { code?: string } | undefined)?.code : undefined;
    logger.error(
      {
        fileName: input.fileName,
        mimeType: input.mimeType,
        format,
        code: code ?? (error instanceof Error ? error.name : 'unknown'),
        durationMs: Date.now() - startedAt,
      },
      'Не удалось разобрать резюме',
    );
    throw error;
  }
}

export { normaliseTextResume } from './textResume.ts';
