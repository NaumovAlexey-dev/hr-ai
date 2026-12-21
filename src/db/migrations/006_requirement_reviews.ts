import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';

/**
 * Миграция 006: ручное подтверждение требований HR.
 *
 * Зачем это нужно: автоматическое сопоставление по тексту резюме — хороший
 * фильтр, но не истина в последней инстанции. Часть требований подтверждается
 * только на интервью («читает схемы»), часть документов HR видит глазами
 * (диплом, допуск), а иногда человек прямо не согласен с выводом системы.
 *
 * Поэтому у требования появляется решение HR с тремя состояниями:
 *   confirmed   — подтверждено (HR уверен: можно закрывать);
 *   needs_check — требует проверки (вынести на интервью/запросить документ);
 *   mismatch    — не соответствует (кандидат не подходит по этому пункту).
 *
 * Решение HR перекрывает вывод системы для конкретного требования, но не
 * стирает его: в записи о соответствии остаётся источник (`system`/`hr`),
 * поэтому в протоколе видно, кто именно закрыл требование.
 *
 * Ключ (candidate_id, vacancy_id, requirement_id) уникален: у требования одна
 * актуальная оценка человека, история изменений — в `audit_log`.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('requirement_reviews')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('candidate_id', 'text', (c) => c.notNull().references('candidates.id').onDelete('cascade'))
    .addColumn('vacancy_id', 'text', (c) => c.notNull().references('vacancies.id').onDelete('cascade'))
    .addColumn('requirement_id', 'text', (c) => c.notNull().references('vacancy_requirements.id').onDelete('cascade'))
    // confirmed | needs_check | mismatch
    .addColumn('state', 'text', (c) => c.notNull())
    .addColumn('comment', 'text')
    // Кто и когда принял решение: для HR-процессов это обязательный атрибут.
    .addColumn('reviewed_by', 'text')
    .addColumn('reviewed_by_name', 'text')
    .addColumn('reviewed_at', 'text', (c) => c.notNull())
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema
    .createIndex('idx_reviews_unique')
    .on('requirement_reviews')
    .columns(['candidate_id', 'vacancy_id', 'requirement_id'])
    .unique()
    .execute();
  await db.schema
    .createIndex('idx_reviews_candidate')
    .on('requirement_reviews')
    .columns(['candidate_id', 'vacancy_id'])
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('requirement_reviews').ifExists().execute();
}
