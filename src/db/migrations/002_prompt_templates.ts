import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';
import { DEFAULT_PROMPTS } from '../../modules/prompts/templates.ts';
import { newId, nowIso } from '../../lib/ids.ts';

/**
 * Миграция 002: эталонные шаблоны промптов.
 *
 * Промпты лежат в БД, поэтому их «заводская» версия должна приезжать вместе
 * со схемой, а не оставаться на совести оператора. Дальнейшие правки промптов
 * делаются через API (POST /api/prompts) и создают новую версию — эталон не
 * перезаписывается, что сохраняет воспроизводимость старых решений.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  const now = nowIso();
  for (const prompt of DEFAULT_PROMPTS) {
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
  await db.deleteFrom('prompt_templates').execute();
}
