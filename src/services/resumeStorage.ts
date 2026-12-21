import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile, readdir } from 'node:fs/promises';
import { extname, join, resolve, basename } from 'node:path';
import { getConfig } from '../config/env.ts';
import { DomainError, ValidationError } from '../domain/types.ts';
import { childLogger } from '../lib/logger.ts';

/**
 * Хранилище оригиналов резюме.
 *
 * Зачем хранить файл, если текст уже извлечён:
 *  - HR должен иметь возможность открыть исходный документ (спорные случаи,
 *    проверка «а что там реально написано»);
 *  - при улучшении парсера старые резюме можно переразобрать без повторной
 *    загрузки;
 *  - аудит: файл — первоисточник, а извлечённый профиль — производная.
 *
 * Принципы:
 *  - **Имя файла формируется системой** (`<resumeId>.<ext>`), а не берётся от
 *    клиента: это исключает обход каталогов (`../`), конфликты имён и подмену
 *    расширения. Исходное имя сохраняется в БД отдельно.
 *  - **Проверка целостности по sha256**: при скачивании видно, что отдаётся
 *    именно тот файл, который был загружен.
 *  - Файлы лежат вне web-корня: доступ только через API с проверкой прав.
 */

const log = childLogger({ module: 'resume-storage' });

/** Разрешённые расширения (в нижнем регистре) — белый список, а не чёрный. */
const ALLOWED_EXTENSIONS = new Set(['.pdf', '.txt', '.md', '.rtf', '.doc', '.docx']);

export interface StoredFile {
  /** Путь относительно UPLOAD_DIR. */
  storagePath: string;
  sizeBytes: number;
  checksumSha256: string;
}

/** Каталог хранения (создаётся при необходимости). */
export function uploadDir(): string {
  return resolve(getConfig().UPLOAD_DIR);
}

/**
 * Безопасное расширение файла: только из белого списка, иначе `.bin`.
 * Значение из имени пользователя, поэтому проверяем строго.
 */
export function safeExtension(fileName: string): string {
  const extension = extname(basename(fileName ?? '')).toLowerCase();
  if (/^\.[a-z0-9]{1,5}$/.test(extension) && ALLOWED_EXTENSIONS.has(extension)) return extension;
  return '.bin';
}

/**
 * Быстрая проверка «это вообще тот формат, которым его называют?».
 *
 * Зачем при фоновой обработке: разбор идёт в очереди, и если файл заведомо не
 * PDF (или PDF без сигнатуры), лучше отклонить его сразу с понятной причиной,
 * чем создать задачу, которая гарантированно упадёт. Полная валидация всё равно
 * выполняется парсером — здесь только сигнатура.
 *
 * Возвращает null, если файл выглядит корректно, иначе текст причины.
 */
export function verifyFileSignature(fileName: string, buffer: Uint8Array): string | null {
  if (buffer.byteLength === 0) return 'Файл пустой';

  const extension = safeExtension(fileName);
  const head = Buffer.from(buffer.subarray(0, 8)).toString('latin1');
  const isPdf = head.startsWith('%PDF');

  if (extension === '.pdf' && !isPdf) {
    return 'Файл с расширением .pdf не содержит PDF-сигнатуры («%PDF») — возможно, это другой формат или файл повреждён';
  }
  if (extension === '.txt' || extension === '.md') {
    // Текстовый файл не должен содержать нулевых байтов: это признак бинарника.
    const sample = buffer.subarray(0, 2048);
    if (sample.includes(0)) return 'Текстовый файл содержит бинарные данные — загрузите PDF или текстовое резюме';
    return null;
  }
  if (extension === '.bin') {
    return 'Неподдерживаемый формат файла: принимаются PDF, TXT, MD, RTF, DOC, DOCX';
  }
  return null;
}

export function checksumOf(buffer: Uint8Array): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Сохраняет файл в хранилище.
 * Возвращает путь относительно корня хранилища и контрольную сумму.
 */
export async function saveResumeFile(resumeId: string, fileName: string, buffer: Uint8Array): Promise<StoredFile> {
  if (buffer.byteLength === 0) {
    throw new ValidationError('Пустой файл нельзя сохранить в хранилище');
  }
  const config = getConfig();
  const limit = config.MAX_UPLOAD_MB * 1024 * 1024;
  if (buffer.byteLength > limit) {
    throw new ValidationError(`Файл больше допустимого размера (${config.MAX_UPLOAD_MB} МБ)`, {
      sizeBytes: buffer.byteLength,
      limitBytes: limit,
    });
  }

  const dir = uploadDir();
  await mkdir(dir, { recursive: true });
  const relative = `${resumeId}${safeExtension(fileName)}`;
  const absolute = join(dir, relative);

  // Имя детерминировано (id резюме уникален), поэтому перезапись невозможна.
  await writeFile(absolute, buffer, { mode: 0o640 });
  const checksumSha256 = checksumOf(buffer);

  log.info(
    { resumeId, fileName: basename(fileName ?? ''), sizeBytes: buffer.byteLength, checksum: checksumSha256.slice(0, 12) },
    'оригинал резюме сохранён',
  );

  return { storagePath: relative, sizeBytes: buffer.byteLength, checksumSha256 };
}

/** Читает сохранённый файл. Бросает понятную ошибку, если файла нет. */
export async function readResumeFile(storagePath: string): Promise<Buffer> {
  const absolute = resolveStoragePath(storagePath);
  try {
    return await readFile(absolute);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ENOENT') {
      throw new DomainError('file_missing', 'Оригинал резюме не найден в хранилище: возможно, он был удалён вручную', 404, {
        storagePath,
      });
    }
    throw error;
  }
}

/** Проверяет, что файл существует и его размер совпадает с записанным в БД. */
export async function verifyResumeFile(storagePath: string, expectedSize?: number): Promise<{ exists: boolean; sizeBytes: number | null; matches: boolean }> {
  try {
    const info = await stat(resolveStoragePath(storagePath));
    return {
      exists: true,
      sizeBytes: info.size,
      matches: expectedSize === undefined ? true : info.size === expectedSize,
    };
  } catch {
    return { exists: false, sizeBytes: null, matches: false };
  }
}

export async function deleteResumeFile(storagePath: string): Promise<boolean> {
  try {
    await unlink(resolveStoragePath(storagePath));
    return true;
  } catch {
    return false;
  }
}

/**
 * Приводит путь из БД к абсолютному и **гарантирует, что он внутри хранилища**.
 *
 * Защита от path traversal: значение приходит из БД, но БД могла быть
 * скомпрометирована или заполнена вручную, поэтому проверка обязательна.
 */
export function resolveStoragePath(storagePath: string): string {
  const dir = uploadDir();
  const absolute = resolve(dir, storagePath);
  if (absolute !== dir && !absolute.startsWith(dir + '/')) {
    throw new DomainError('invalid_storage_path', 'Некорректный путь к файлу резюме', 400, { storagePath });
  }
  return absolute;
}

/**
 * Поиск «сирот» — расхождений между хранилищем и БД.
 *
 * Зачем: файлы и записи живут в разных местах, и рассинхрон неизбежен (ручное
 * удаление, сбой при записи, восстановление из бэкапа). Админка должна уметь
 * показать расхождения, а не молча терять данные.
 */
export async function findOrphans(knownPaths: string[]): Promise<{ filesWithoutRecords: string[]; recordsWithoutFiles: string[] }> {
  const dir = uploadDir();
  let onDisk: string[] = [];
  try {
    onDisk = (await readdir(dir)).filter((name) => !name.startsWith('.'));
  } catch {
    onDisk = [];
  }
  const known = new Set(knownPaths.map((path) => basename(path)));
  const diskSet = new Set(onDisk);

  return {
    filesWithoutRecords: onDisk.filter((name) => !known.has(name)),
    recordsWithoutFiles: knownPaths.filter((path) => !diskSet.has(basename(path))),
  };
}
