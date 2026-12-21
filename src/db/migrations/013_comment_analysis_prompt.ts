import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';
import { DEFAULT_PROMPTS } from '../../modules/prompts/templates.ts';
import { newId, nowIso } from '../../lib/ids.ts';

/**
 * Добавление шаблона промпта для разбора комментария рекрутера.
 *
 * Отдельная миграция, а не правка предыдущей: миграция 011 уже применена на
 * развёрнутых базах, и добавленный в неё шаблон до них не доедет. Существующие
 * шаблоны не трогаем — их могли отредактировать через API, и перезапись сломала
 * бы воспроизводимость ранее принятых решений.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  const existing = await db.selectFrom('prompt_templates').select(['code']).execute();
  const known = new Set(existing.map((row) => row.code));
  const now = nowIso();

  for (const prompt of DEFAULT_PROMPTS) {
    if (known.has(prompt.code)) continue;
    await db
      .insertInto('prompt_templates')
      .values({
        id: newId(),
        code: prompt.code,
        title: prompt.title,
        version: prompt.version,
        body: prompt.body,
        variables: JSON.stringify(prompt.variables),
        provider_hint: prompt.providerHint ?? null,
        is_active: true,
        created_at: now,
        updated_at: now,
      })
      .execute();
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.deleteFrom('prompt_templates').where('code', '=', 'comment_analysis').execute();
}
