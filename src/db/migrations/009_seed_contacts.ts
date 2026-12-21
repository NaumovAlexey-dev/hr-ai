import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';
import { SEED_CANDIDATES } from '../seedData.ts';

/**
 * Дозаполнение контактов у демонстрационных кандидатов.
 *
 * Зачем миграция, а не сид: база уже развёрнута и наполнена, а сид на непустой
 * базе пропускается. Без контактов карточка кандидата бесполезна в ежедневной
 * работе — рекрутеру приходится открывать PDF, чтобы позвонить.
 *
 * Сопоставляем по ФИО: демонстрационный набор содержит вымышленные имена, и
 * совпадение полного ФИО однозначно указывает на того же человека. Записи,
 * добавленные пользователем, не затрагиваем, а уже заполненные контакты не
 * перезаписываем.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  const byName = new Map(
    SEED_CANDIDATES.filter((candidate) => candidate.contacts).map((candidate) => [candidate.fullName, candidate.contacts!]),
  );
  if (byName.size === 0) return;

  const rows = await db.selectFrom('candidates').select(['id', 'full_name', 'contacts']).execute();
  for (const row of rows) {
    const seeded = byName.get(row.full_name);
    if (!seeded) continue;

    let current: { emails?: string[]; phones?: string[] } = {};
    try {
      const raw: unknown = row.contacts;
      current = typeof raw === 'string' && raw.length > 0 ? (JSON.parse(raw) as typeof current) : {};
    } catch {
      current = {};
    }
    const hasContacts = Boolean(current.emails?.length || current.phones?.length);
    if (hasContacts) continue;

    await db
      .updateTable('candidates')
      .set({ contacts: JSON.stringify({ emails: seeded.emails, phones: seeded.phones }) })
      .where('id', '=', row.id)
      .execute();
  }
}

export async function down(): Promise<void> {
  // Обратная операция не имеет смысла: контакты — часть демонстрационного
  // набора, и «очистить» их значило бы сломать карточку кандидата.
}
