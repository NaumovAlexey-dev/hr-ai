import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';

/**
 * Миграция 004: хранение оригиналов резюме.
 *
 * Добавляем две колонки к `resumes`:
 *  - `storage_path` — путь к файлу относительно каталога хранилища
 *    (`UPLOAD_DIR`). Имя файла формирует система (`<resumeId>.<ext>`), поэтому
 *    исходное имя пользователя здесь не хранится — оно уже есть в `file_name`;
 *  - `checksum_sha256` — контрольная сумма загруженного файла: позволяет
 *    убедиться, что скачивается именно тот документ, который был загружен, и
 *    обнаружить повреждение/подмену.
 *
 * Колонки допускают NULL: резюме, загруженные до этой миграции, файлов не
 * имеют, и это нормальное состояние (текст и снимок разбора у них сохранены).
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema.alterTable('resumes').addColumn('storage_path', 'text').execute();
  await db.schema.alterTable('resumes').addColumn('checksum_sha256', 'text').execute();
  await db.schema.createIndex('idx_resumes_storage').on('resumes').columns(['storage_path']).execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropIndex('idx_resumes_storage').ifExists().execute();
  await db.schema.alterTable('resumes').dropColumn('storage_path').execute();
  await db.schema.alterTable('resumes').dropColumn('checksum_sha256').execute();
}
