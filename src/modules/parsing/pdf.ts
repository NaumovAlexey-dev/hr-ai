/**
 * Низкоуровневое извлечение текста из PDF.
 *
 * Почему именно так:
 *  - используем `pdfjs-dist` (Mozilla PDF.js) в legacy-сборке для Node: это
 *    единственный стабильный парсер PDF с поддержкой ToUnicode-CMap, который
 *    корректно отдаёт кириллицу из «настоящих» резюме (hh.ru, Word-экспорт);
 *  - намеренно ОТКЛЮЧАЕМ всё, что может тянуть внешние ресурсы или исполнять
 *    код из документа (`useSystemFonts:false`, `isEvalSupported:false`,
 *    `disableFontFace:true`, `disableAutoFetch/disableStream`). Резюме — это
 *    недоверенный пользовательский файл, и парсер не должен ходить в сеть или
 *    запускать JS из PDF;
 *  - собираем не просто «плоский» текст, а сохраняем координаты каждого
 *    текстового фрагмента: без координат невозможно восстановить строки и
 *    колонки, а именно на них держится структура резюме (ФИО / должность /
 *    компании / табличные блоки).
 *
 * ГРАНИЦЫ МОДУЛЯ (явные):
 *  - OCR НЕ реализован. Если в PDF нет текстового слоя (скан/фотография),
 *    модуль возвращает `ocrNeeded: true` и пустой/почти пустой текст, но не
 *    пытается распознавать изображение. Распознавание — отдельный тяжёлый
 *    контур (tesseract и т.п.) и вне объёма задачи;
 *  - реконструкция таблиц ограничена эвристикой по зазорам
 *    (`itemsToTableLikeText`), сложные многостраничные таблицы с
 *    объединёнными ячейками не восстанавливаются.
 */

import { ValidationError } from '../../domain/types.ts';

/** Текстовый фрагмент страницы с координатами в системе PDF (начало — левый низ). */
export interface PdfTextItem {
  /** Текст фрагмента «как есть» (может быть пустым или пробельным). */
  str: string;
  /** X левого края фрагмента (transform[4]). */
  x: number;
  /** Y базовой линии фрагмента (transform[5]); больше — выше на странице. */
  y: number;
  /** Ширина фрагмента в единицах PDF. */
  width: number;
  /** Высота (кегль) фрагмента. */
  height: number;
  /** Имя шрифта из PDF (например, g_d0_f2) — используется только для диагностики. */
  fontName?: string;
}

/** Одна страница PDF: собранный текст + исходные фрагменты с координатами. */
export interface PdfPage {
  /** Номер страницы, начиная с 1 (как в PDF, а не индекс массива). */
  pageNumber: number;
  /** Текст страницы: строки по Y, внутри строки — по X. */
  text: string;
  /** Фрагменты страницы (уже отфильтрованные от пустых). */
  items: PdfTextItem[];
}

/** Результат извлечения PDF целиком. */
export interface PdfExtractionResult {
  /** Склеенный текст всех страниц; разрыв страницы — `\n\n`. */
  text: string;
  /** Постраничное представление (для отладки и повторного анализа). */
  pages: PdfPage[];
  /** Число страниц документа. */
  pageCount: number;
  /** Число значимых символов (без пробелов) — метрика «есть ли текстовый слой». */
  charCount: number;
  /** true — текстового слоя нет или он вырожденный: нужен OCR (не реализован). */
  ocrNeeded: boolean;
  /** Некритичные проблемы (пустые страницы, мало текста и т.п.). */
  warnings: string[];
}

/** Допуск по Y при склейке фрагментов в одну строку (единицы PDF, ~0.2 кегля). */
const LINE_Y_TOLERANCE = 3;

/** Порог «мало текста»: меньше 100 значимых символов на страницу — это скан. */
const MIN_CHARS_PER_PAGE = 100;

/** Порог зазора для разделителя колонок, в «средних ширинах пробела». */
const COLUMN_GAP_IN_SPACES = 2.5;

/* ------------------------------------------------------------------ */
/* Ленивая загрузка pdfjs                                              */
/* ------------------------------------------------------------------ */

/** Минимальная структурная типизация того, что нам реально нужно от pdfjs. */
interface PdfJsTextItemLike {
  str: string;
  transform: number[];
  width: number;
  height: number;
  fontName?: string;
}

type PdfJsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

let pdfJsCache: PdfJsModule | null = null;

/**
 * Загружает pdfjs лениво и один раз.
 *
 * Обоснование ленивости: pdfjs — тяжёлый модуль (несколько МБ) и нужен только
 * для PDF; для .txt/.md он не должен грузиться вовсе. Плюс ошибка загрузки
 * (битая установка) превращается в понятный доменный отказ, а не в падение
 * процесса на этапе импорта.
 */
async function loadPdfJs(): Promise<PdfJsModule> {
  if (pdfJsCache) return pdfJsCache;
  try {
    pdfJsCache = await import('pdfjs-dist/legacy/build/pdf.mjs');
    return pdfJsCache;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ValidationError(`Не удалось загрузить парсер PDF (pdfjs-dist): ${reason}`, {
      code: 'pdf_engine_unavailable',
    });
  }
}

/**
 * Проверяет, что элемент контента — текстовый и содержит координаты.
 * PDF.js отдаёт union-тип `TextItem | TextMarkedContent`, а marked-content
 * полезной информации не несёт, поэтому отбрасываем его здесь.
 */
function isTextItemLike(value: unknown): value is PdfJsTextItemLike {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { str?: unknown; transform?: unknown; width?: unknown; height?: unknown };
  return (
    typeof candidate.str === 'string' &&
    Array.isArray(candidate.transform) &&
    candidate.transform.length >= 6 &&
    typeof candidate.width === 'number' &&
    typeof candidate.height === 'number'
  );
}

/* ------------------------------------------------------------------ */
/* Геометрия строк                                                     */
/* ------------------------------------------------------------------ */

/** Кластеризует фрагменты в строки: сначала по Y (допуск), затем сортировка по X. */
function clusterLines(items: PdfTextItem[]): PdfTextItem[][] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const buckets: Array<{ y: number; items: PdfTextItem[] }> = [];

  for (const item of sorted) {
    const bucket = buckets.find((b) => Math.abs(b.y - item.y) <= LINE_Y_TOLERANCE);
    if (bucket) {
      // Среднее по Y устойчивее к «дрожанию» базовой линии внутри строки.
      bucket.y = (bucket.y * bucket.items.length + item.y) / (bucket.items.length + 1);
      bucket.items.push(item);
    } else {
      buckets.push({ y: item.y, items: [item] });
    }
  }

  buckets.sort((a, b) => b.y - a.y);
  for (const bucket of buckets) bucket.items.sort((a, b) => a.x - b.x);
  return buckets.map((b) => b.items);
}

/**
 * Склеивает фрагменты одной строки.
 *
 * Почему не просто `join(' ')`: PDF.js может отдать слово по частям (кегнинг,
 * смена шрифта внутри слова). Если между фрагментами геометрического разрыва
 * нет — это одно слово, и вставлять пробел нельзя. Порог берём как долю высоты
 * шрифта (пробел всегда заметно уже кегля), поэтому эвристика не зависит от
 * конкретного размера шрифта в документе.
 */
function joinLine(items: PdfTextItem[]): string {
  let out = '';
  let previous: PdfTextItem | null = null;
  for (const item of items) {
    if (!item.str) continue;
    if (previous) {
      const gap = item.x - (previous.x + previous.width);
      const spaceThreshold = Math.max(previous.height, item.height, 1) * 0.2;
      if (gap > spaceThreshold) out += ' ';
    }
    out += item.str;
    previous = item;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Склеивает слова, разорванные дефисным переносом в конце строки.
 *
 * Почему это нужно: в PDF перенос — часть текста («техноло-\nгия»), и без
 * склейки ни стемминг, ни словари навыков не увидят слово. Перенос
 * распознаём только по надёжному признаку: строка кончается на «буква-»,
 * а следующая начинается со строчной буквы.
 */
function mergeHyphenatedBreaks(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const previous = out.length > 0 ? out[out.length - 1] : undefined;
    if (previous !== undefined && /[А-Яа-яЁёA-Za-z]-$/.test(previous) && /^[а-яёa-z]/.test(line)) {
      out[out.length - 1] = previous.slice(0, -1) + line;
      continue;
    }
    out.push(line);
  }
  return out;
}

/** Собирает текст страницы из фрагментов: строки по Y, слова по X, переносы склеены. */
function buildPageText(items: PdfTextItem[]): string {
  const lines = clusterLines(items)
    .map((line) => joinLine(line))
    .filter((line) => line.length > 0);
  return mergeHyphenatedBreaks(lines).join('\n');
}

/* ------------------------------------------------------------------ */
/* Таблично-подобный текст                                             */
/* ------------------------------------------------------------------ */

/**
 * Оценка ширины одного пробела в строке.
 *
 * Почему по фрагментам, а не константой: размер шрифта в резюме гуляет
 * (заголовки/основной текст), поэтому абсолютный порог зазора давал бы то
 * ложные колонки, то пропущенные. Сначала ищем настоящие пробельные
 * фрагменты, иначе оцениваем среднюю ширину символа и берём половину.
 */
function estimateSpaceWidth(items: PdfTextItem[]): number {
  const spaceItems = items.filter((i) => i.str.length > 0 && /^\s+$/.test(i.str) && i.width > 0);
  if (spaceItems.length > 0) {
    const widths = spaceItems.map((i) => i.width / i.str.length);
    return Math.max(0.5, Math.min(...widths));
  }
  const chars = items.reduce((sum, i) => sum + i.str.replace(/\s+/g, '').length, 0);
  const width = items.reduce((sum, i) => sum + i.width, 0);
  if (chars > 0 && width > 0) return Math.max(0.5, (width / chars) * 0.5);
  return 2;
}

/**
 * Превращает фрагменты страницы в «таблично-подобный» текст: колонки,
 * разделённые ` | `.
 *
 * Зачем: в резюме из hh.ru/Word опыт часто свёрстан таблицей
 * («Период | Организация | Должность»). Без разделителей строки склеиваются в
 * кашу и парсер не может отделить компанию от должности.
 *
 * ОГРАНИЧЕНИЯ (сознательные):
 *  - колонки определяются только по зазорам ВНУТРИ одной строки; колонки,
 *    выровненные по вертикали между строками, не отслеживаются;
 *  - многострочные ячейки, объединённые ячейки и вложенные таблицы
 *    восстанавливаются неверно — это не полноценный table-extraction;
 *  - OCR не выполняется: если текстового слоя нет, функция вернёт мусор/пусто.
 */
export function itemsToTableLikeText(items: PdfTextItem[]): string {
  const lines: string[] = [];
  for (const lineItems of clusterLines(items)) {
    const usable = lineItems.filter((i) => i.str.length > 0);
    if (usable.length === 0) continue;
    const spaceWidth = estimateSpaceWidth(usable);
    const columnGap = spaceWidth * COLUMN_GAP_IN_SPACES;
    const parts: string[] = [];
    let previous: PdfTextItem | null = null;
    let separatorBeforeNext = false;

    for (const item of usable) {
      const text = item.str.replace(/\s+/g, ' ').trim();
      if (previous && text.length > 0) {
        const gap = item.x - (previous.x + previous.width);
        if (gap > columnGap) {
          separatorBeforeNext = true;
        } else if (gap > spaceWidth) {
          parts.push(' ');
        }
      }
      if (separatorBeforeNext) {
        parts.push(' | ');
        separatorBeforeNext = false;
      }
      if (text.length > 0) parts.push(text);
      previous = item;
    }
    const line = parts.join('').replace(/ {2,}/g, ' ').replace(/ \| /g, ' | ').trim();
    if (line.length > 0) lines.push(line);
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Основная функция                                                    */
/* ------------------------------------------------------------------ */

/** Приводит ошибку PDF.js к доменному ValidationError с понятным текстом. */
function wrapPdfError(error: unknown, fileNameHint?: string): ValidationError {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  const where = fileNameHint ? ` («${fileNameHint}»)` : '';
  if (name === 'PasswordException') {
    return new ValidationError(`PDF${where} защищён паролем: снимите защиту и загрузите файл снова`, {
      code: 'pdf_password_protected',
      reason: message,
    });
  }
  if (name === 'InvalidPDFException') {
    return new ValidationError(`Файл${where} повреждён или не является корректным PDF`, {
      code: 'invalid_pdf',
      reason: message,
    });
  }
  return new ValidationError(`Не удалось прочитать PDF${where}: ${message}`, {
    code: 'pdf_parse_failed',
    reason: message,
  });
}

/**
 * Извлекает текст из PDF-буфера.
 *
 * Алгоритм: по страницам собираем текстовые фрагменты с координатами,
 * кластеризуем в строки по Y (допуск 3 единицы), сортируем по X, склеиваем;
 * страницы разделяем `\n\n`; склеиваем дефисные переносы.
 *
 * @param buffer Содержимое PDF-файла.
 * @returns Текст, страницы, счётчики и флаг необходимости OCR.
 * @throws {ValidationError} пустой файл, битый PDF, PDF под паролем, сбой движка.
 */
export async function extractPdf(buffer: Uint8Array): Promise<PdfExtractionResult> {
  if (!buffer || buffer.length === 0) {
    throw new ValidationError('Пустой файл: PDF не содержит данных', { code: 'empty_file' });
  }

  const pdfjs = await loadPdfJs();
  const warnings: string[] = [];

  const loadingTask = pdfjs.getDocument({
    // Копия нужна потому, что pdfjs «забирает» буфер (transfer) в воркер и
    // повторное использование исходного массива вызывающим кодом стало бы
    // источником трудноуловимых багов.
    data: new Uint8Array(buffer),
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
    disableAutoFetch: true,
    disableStream: true,
    disableRange: true,
    useWorkerFetch: false,
    // 0 = VerbosityLevel.ERRORS: не засоряем лог предупреждениями о шрифтах,
    // сами предупреждения собираем в PdfExtractionResult.warnings.
    verbosity: 0,
  });

  // Имя pdfDocument, а не document: не перекрываем DOM-глобаль document.
  let pdfDocument: Awaited<typeof loadingTask.promise>;
  try {
    pdfDocument = await loadingTask.promise;
  } catch (error) {
    await loadingTask.destroy().catch(() => undefined);
    throw wrapPdfError(error);
  }

  const pages: PdfPage[] = [];
  try {
    for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
      const page = await pdfDocument.getPage(pageNumber);
      const content = await page.getTextContent();
      const items: PdfTextItem[] = [];
      for (const raw of content.items) {
        if (!isTextItemLike(raw)) continue;
        const text = raw.str;
        if (text.trim().length === 0) continue;
        const item: PdfTextItem = {
          str: text,
          x: raw.transform[4],
          y: raw.transform[5],
          width: raw.width,
          height: raw.height,
        };
        if (typeof raw.fontName === 'string') item.fontName = raw.fontName;
        items.push(item);
      }
      const text = buildPageText(items);
      if (text.length === 0) {
        warnings.push(`Страница ${pageNumber}: текстовый слой не найден (возможно, изображение-скан)`);
      }
      pages.push({ pageNumber, text, items });
    }
  } catch (error) {
    await loadingTask.destroy().catch(() => undefined);
    throw wrapPdfError(error);
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }

  const text = pages.map((p) => p.text).join('\n\n');
  // Считаем именно значимые символы: пробельный «текстовый слой» сканера не
  // должен создавать иллюзию, что резюме разобрано.
  const charCount = text.replace(/\s+/g, '').length;
  const pageCount = pages.length;
  const ocrNeeded = charCount < MIN_CHARS_PER_PAGE * Math.max(pageCount, 1);

  if (charCount === 0) {
    warnings.push('В PDF не найден текстовый слой: документ похож на скан. Требуется OCR (вне объёма модуля).');
  } else if (ocrNeeded) {
    warnings.push(
      `Объём извлечённого текста подозрительно мал (${charCount} символов на ${pageCount} стр.) — вероятно, документ отсканирован. Требуется OCR.`,
    );
  }

  return { text, pages, pageCount, charCount, ocrNeeded, warnings };
}
