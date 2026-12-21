import type { Kysely } from 'kysely';
import type { Database } from '../schema.ts';
import { DEFAULT_PROMPTS } from '../../modules/prompts/templates.ts';
import { newId, nowIso } from '../../lib/ids.ts';

/**
 * Добавление новых эталонных шаблонов промптов.
 *
 * Миграция 002 вставляет набор шаблонов целиком и уже применена на развёрнутых
 * базах, поэтому шаблон, добавленный позже, до них не доезжает. Здесь
 * досыпаем только те коды, которых в базе ещё нет: существующие версии не
 * трогаем — их могли отредактировать через API, и перезапись сломала бы
 * воспроизводимость ранее принятых решений.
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
  // Удаляем только добавленные этой миграцией шаблоны: остальные могли
  // использоваться в решениях.
  await db
    .deleteFrom('prompt_templates')
    .where('code', 'in', ['interview_questions', 'comment_analysis'])
    .execute();
}
