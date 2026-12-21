/**
 * Миграции добавления эталонных шаблонов промптов.
 *
 * На уже развёрнутой базе шаблоны присутствуют, поэтому досыпающие миграции
 * пропускают вставку. Проверяется обратный случай: пустой список шаблонов —
 * шаблоны досыпаются, существующие коды не дублируются, удаление убирает
 * только свой код.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Kysely } from 'kysely';

import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import type { Database } from '../src/db/schema.ts';
import { DEFAULT_PROMPTS } from '../src/modules/prompts/templates.ts';
import { up as upInterview, down as downInterview } from '../src/db/migrations/011_interview_prompt.ts';
import { up as upComment, down as downComment } from '../src/db/migrations/013_comment_analysis_prompt.ts';

const DB_FILE = resolve(`./data/test-prompts-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
let db: Kysely<Database>;

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.DATABASE_URL = `sqlite:${DB_FILE}`;
  db = createDb(`sqlite:${DB_FILE}`);
  const outcome = await migrateToLatest(db);
  assert.equal(outcome.error, undefined);
});

after(async () => {
  await db.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
});

describe('досыпающие миграции шаблонов промптов', () => {
  test('пустой список шаблонов заполняется эталонным набором', async () => {
    await db.deleteFrom('prompt_templates').execute();

    await upInterview(db);
    await upComment(db);

    const rows = await db.selectFrom('prompt_templates').select(['code']).execute();
    assert.equal(rows.length, DEFAULT_PROMPTS.length);
    const codes = new Set(rows.map((row) => row.code));
    assert.equal(codes.size, rows.length, 'коды шаблонов продублированы');
  });

  test('повторный запуск не добавляет дублей', async () => {
    await upInterview(db);
    await upComment(db);
    const rows = await db.selectFrom('prompt_templates').select(['code']).execute();
    assert.equal(rows.length, DEFAULT_PROMPTS.length);
  });

  test('отдельный шаблон досыпается, если его код удалён', async () => {
    await db.deleteFrom('prompt_templates').where('code', '=', 'comment_analysis').execute();
    await upComment(db);
    const restored = await db
      .selectFrom('prompt_templates')
      .select(['code'])
      .where('code', '=', 'comment_analysis')
      .execute();
    assert.equal(restored.length, 1);
  });

  test('удаление убирает только собственный шаблон', async () => {
    await downComment(db);
    const afterComment = await db
      .selectFrom('prompt_templates')
      .select(['code'])
      .where('code', '=', 'comment_analysis')
      .execute();
    assert.equal(afterComment.length, 0);

    await downInterview(db);
    const left = await db.selectFrom('prompt_templates').select(['code']).execute();
    assert.ok(left.every((row) => !['interview_questions', 'comment_analysis'].includes(row.code)));
  });
});
