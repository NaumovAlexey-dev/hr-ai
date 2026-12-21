import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';
import { looksLikePersonName } from '../../modules/parsing/validate.ts';

/**
 * Признак «ФИО подтверждено разбором резюме».
 *
 * Зачем: при загрузке без распознаваемого ФИО рекрутер вводит имя вручную (или
 * оно берётся из имени файла). Такое значение нельзя показывать наравне с
 * извлечённым из документа: в списке кандидатов оно выглядит как достоверное
 * ФИО, хотя парсер его не подтвердил. Флаг позволяет интерфейсу явно помечать
 * такие карточки и предлагать исправить имя.
 *
 * Существующие записи переоцениваем по тем же правилам, что и новые: миграция
 * должна не только добавить столбец, но и привести исторические данные к
 * корректному состоянию — иначе пометка появится только у будущих кандидатов,
 * а уже сохранённый мусор останется выглядеть как ФИО.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .alterTable('candidates')
    .addColumn('name_verified', 'integer', (col) => col.notNull().defaultTo(1))
    .execute();

  const rows = await db.selectFrom('candidates').select(['id', 'full_name']).execute();
  const unverified = rows.filter((row) => !looksLikePersonName(row.full_name)).map((row) => row.id);
  if (unverified.length > 0) {
    await db.updateTable('candidates').set({ name_verified: 0 }).where('id', 'in', unverified).execute();
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.alterTable('candidates').dropColumn('name_verified').execute();
}
