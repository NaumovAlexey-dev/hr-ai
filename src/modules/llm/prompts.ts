/**
 * Реестр промптов поверх БД.
 *
 * Обоснование решений:
 *  - промпты живут в таблице prompt_templates, а не в коде: их можно править без
 *    деплоя, а версия шаблона пишется в llm_calls — решение воспроизводимо;
 *  - get() возвращает активную версию с максимальным номером: новая версия
 *    становится рабочей сразу, старая остаётся в истории для аудита;
 *  - createVersion() только добавляет версию и никогда не перезаписывает
 *    существующую — иначе сломалась бы воспроизводимость старых решений;
 *  - render() разделяет «строгий» и «мягкий» режимы: сервисы, для которых
 *    отсутствие переменной — ошибка, падают сразу, а диагностические вызовы
 *    получают список незаполненных переменных и решают сами.
 */

import { z } from 'zod';
import { sql, type Kysely, type Selectable } from 'kysely';
import type { Database } from '../../db/schema.ts';
import { NotFoundError, ValidationError } from '../../domain/types.ts';
import { newId, nowIso } from '../../lib/ids.ts';
import { missingVariables, renderTemplate } from '../prompts/templates.ts';

/**
 * Булевы значения пишем SQL-литералами TRUE/FALSE, а не JS-boolean.
 *
 * Причина: драйвер better-sqlite3 не принимает boolean в качестве параметра
 * («SQLite3 can only bind numbers, strings, bigints, buffers, and null»), а
 * PostgreSQL не принимает `1`/`0` для boolean-колонки. Литералы TRUE/FALSE
 * понимают оба диалекта, поэтому реестр работает и на SQLite, и на PostgreSQL
 * без диалект-зависимых веток и без правки общего слоя подключения.
 */
const SQL_TRUE = sql<boolean>`TRUE`;
const SQL_FALSE = sql<boolean>`FALSE`;

/** Представление шаблона наружу (camelCase, variables всегда массив). */
export interface PromptTemplateView {
  id: string;
  code: string;
  title: string;
  version: number;
  body: string;
  variables: string[];
  providerHint: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePromptVersionInput {
  code: string;
  title: string;
  body: string;
  variables: string[];
  providerHint?: string | null;
}

export interface PromptListFilter {
  code?: string;
  /** true — только активные версии (по умолчанию возвращаются все). */
  activeOnly?: boolean;
}

const createPromptVersionSchema = z.object({
  code: z.string().trim().min(1, 'код шаблона обязателен').max(120),
  title: z.string().trim().min(1, 'название шаблона обязательно').max(300),
  body: z.string().min(1, 'тело шаблона обязательно'),
  variables: z.array(z.string().trim().min(1)).max(64),
  providerHint: z.string().trim().max(200).nullish(),
});

function parseVariables(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

function asBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

/** Сборка представления из уже нормализованных полей — используется и чтением, и записью. */
function toView(input: {
  id: string;
  code: string;
  title: string;
  version: number;
  body: string;
  variables: string[];
  providerHint: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}): PromptTemplateView {
  return { ...input };
}

function mapPrompt(row: Selectable<Database['prompt_templates']>): PromptTemplateView {
  return toView({
    id: row.id,
    code: row.code,
    title: row.title,
    version: row.version,
    body: row.body,
    variables: parseVariables(row.variables),
    providerHint: row.provider_hint,
    isActive: asBool(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export class PromptRegistry {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  /**
   * Активная версия шаблона с максимальным номером.
   *
   * Если шаблона нет вообще — NotFoundError: код операции захардкожен в сервисах,
   * и его отсутствие означает ошибку миграции/настройки, а не «пустой ответ».
   */
  async get(code: string): Promise<PromptTemplateView> {
    const normalized = (code ?? '').trim();
    if (!normalized) throw new ValidationError('Код шаблона промпта обязателен');
    // Фильтр по is_active делаем в JS: сравнение boolean в WHERE потребовало бы
    // JS-boolean либо литерала, а диалект-нейтральность здесь важнее экономии
    // (шаблонов единицы). Зато max(version) среди активных выбирается точно.
    const rows = await this.db
      .selectFrom('prompt_templates')
      .selectAll()
      .where('code', '=', normalized)
      .orderBy('version', 'desc')
      .execute();
    const row = rows.find((candidate) => asBool(candidate.is_active));
    if (!row) throw new NotFoundError('prompt_template', normalized);
    return mapPrompt(row);
  }

  /**
   * Рендер шаблона.
   *
   * strict=true и непустой список незаполненных переменных — ValidationError:
   * лучше упасть до вызова LLM, чем заплатить за ответ по неполному промпту.
   */
  async render(
    code: string,
    vars: Record<string, unknown>,
    opts: { strict?: boolean } = {},
  ): Promise<{ text: string; templateId: string; version: number; missing: string[] }> {
    const template = await this.get(code);
    const text = renderTemplate(template.body, vars);
    const missing = missingVariables(template.body, vars);
    if (opts.strict === true && missing.length > 0) {
      throw new ValidationError(`Шаблон ${template.code} v${template.version}: не заданы переменные: ${missing.join(', ')}`, {
        code: template.code,
        version: template.version,
        missing,
      });
    }
    return { text, templateId: template.id, version: template.version, missing };
  }

  /**
   * Новая версия шаблона.
   *
   * Предыдущие версии этого кода деактивируются в той же транзакции: активной
   * всегда остаётся ровно одна версия, и `get` не зависит от порядка вставки.
   * Переменные, использованные в теле, но не объявленные, добавляются
   * автоматически — реестр остаётся самосогласованным.
   */
  async createVersion(input: CreatePromptVersionInput): Promise<PromptTemplateView> {
    const parsed = createPromptVersionSchema.safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
      throw new ValidationError(`Некорректный шаблон промпта: ${issues.join('; ')}`, { issues: parsed.error.issues });
    }
    const { code, title, body } = parsed.data;
    const providerHint = parsed.data.providerHint ?? null;
    const declared = dedupe(parsed.data.variables);
    const used = missingVariables(body, {});
    const variables = dedupe([...declared, ...used]);

    return this.db.transaction().execute(async (trx) => {
      const last = await trx
        .selectFrom('prompt_templates')
        .select('version')
        .where('code', '=', code)
        .orderBy('version', 'desc')
        .limit(1)
        .executeTakeFirst();
      const version = (last?.version ?? 0) + 1;
      const now = nowIso();
      const id = newId();
      await trx.updateTable('prompt_templates').set({ is_active: SQL_FALSE, updated_at: now }).where('code', '=', code).execute();
      await trx
        .insertInto('prompt_templates')
        .values({
          id,
          code,
          title,
          version,
          body,
          // В БД JSON хранится строкой: так одинаково работает в SQLite и PostgreSQL.
          variables: JSON.stringify(variables),
          provider_hint: providerHint,
          is_active: SQL_TRUE,
          created_at: now,
          updated_at: now,
        })
        .execute();
      return toView({ id, code, title, version, body, variables, providerHint, isActive: true, createdAt: now, updatedAt: now });
    });
  }

  /** Список шаблонов: по коду (опционально), версии — от новых к старым. */
  async list(filter: PromptListFilter = {}): Promise<PromptTemplateView[]> {
    let query = this.db.selectFrom('prompt_templates').selectAll().orderBy('code', 'asc').orderBy('version', 'desc');
    if (filter.code) query = query.where('code', '=', filter.code.trim());
    const rows = await query.execute();
    const filtered = filter.activeOnly ? rows.filter((row) => asBool(row.is_active)) : rows;
    return filtered.map((row) => mapPrompt(row));
  }
}
