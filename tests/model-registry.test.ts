/**
 * Реестр версий моделей (UC18).
 *
 * Проверяем правила, которые защищают от правдоподобно неверного результата:
 *  - версия без метрик не регистрируется: качество никто не измерял;
 *  - схема признаков проверяется при установке: модель не должна молча получить
 *    не те данные;
 *  - откат возвращает предыдущую активную версию и попадает в журнал;
 *  - ухудшение метрик — предупреждение, а не запрет: решает человек.
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Kysely } from 'kysely';
import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import type { Database } from '../src/db/schema.ts';
import { ModelRegistryService } from '../src/services/modelRegistryService.ts';
import { knownFeatureNames } from '../src/modules/matching/features.ts';
import { DomainError } from '../src/domain/types.ts';

let db: Kysely<Database>;
let registry: ModelRegistryService;

function artifact(version: string): Record<string, unknown> {
  return {
    version,
    algorithm: 'logistic_regression',
    intercept: -1,
    features: ['requirement_coverage', 'position_match'],
    coefficients: [2, 1],
    metrics: { 'hit@1': 0.5 },
  };
}

function manifest(version: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: 'ranking',
    version,
    features: ['requirement_coverage', 'position_match'],
    metrics: { 'hit@1': 0.5, 'hit@5': 0.6 },
    dataset: 'work-russia-2015-2021',
    ...overrides,
  };
}

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  db = createDb('sqlite::memory:');
  const migration = await migrateToLatest(db);
  assert.equal(migration.error, undefined);
  registry = new ModelRegistryService(db);
});

after(async () => {
  await db.destroy();
});

describe('реестр моделей: регистрация', () => {
  test('корректная версия регистрируется с хэшем', async () => {
    const result = await registry.register({ manifest: manifest('v1'), artifact: artifact('v1'), actor: 'admin@test' });
    assert.equal(result.status, 'registered');
    assert.equal(result.model, 'ranking');
    assert.ok(result.hash.length > 0);
    assert.deepEqual(result.unavailableFeatures, []);
  });

  test('версия без метрик отклоняется', async () => {
    await assert.rejects(
      () => registry.register({ manifest: manifest('v-no-metrics', { metrics: {} }), artifact: artifact('v-no-metrics'), actor: null }),
      (error: unknown) => error instanceof DomainError && /метрик/i.test(error.message),
    );
  });

  test('версия без перечисленных признаков отклоняется', async () => {
    await assert.rejects(
      () => registry.register({ manifest: manifest('v-no-features', { features: [] }), artifact: artifact('v-no-features'), actor: null }),
      (error: unknown) => error instanceof DomainError && /признак/i.test(error.message),
    );
  });

  test('повторная регистрация той же версии отклоняется', async () => {
    await assert.rejects(
      () => registry.register({ manifest: manifest('v1'), artifact: artifact('v1'), actor: null }),
      (error: unknown) => error instanceof DomainError && error.statusCode === 409,
    );
  });

  test('несовпадение хэша с манифестом отклоняется', async () => {
    await assert.rejects(
      () => registry.register({
        manifest: manifest('v-hash', { hash: 'sha256:deadbeef' }),
        artifact: artifact('v-hash'),
        actor: null,
      }),
      (error: unknown) => error instanceof DomainError && /хэш/i.test(error.message),
    );
  });

  test('признак, которого система не считает, отклоняет регистрацию', async () => {
    // Модель на нулях даёт правдоподобный неверный результат, поэтому это
    // отказ, а не предупреждение (критерий приёмки 6).
    const tricky = artifact('v-extra');
    tricky.features = ['requirement_coverage', 'region'];
    tricky.coefficients = [1, 1];
    await assert.rejects(
      () => registry.register({
        manifest: manifest('v-extra', { features: ['requirement_coverage', 'region'] }),
        artifact: tricky,
        actor: null,
      }),
      (error: unknown) =>
        error instanceof DomainError &&
        /не считает/i.test(error.message) &&
        Array.isArray((error.details as { unknownFeatures?: string[] })?.unknownFeatures) &&
        ((error.details as { unknownFeatures: string[] }).unknownFeatures).includes('region'),
    );
  });

  test('манифест и артефакт должны описывать одни признаки', async () => {
    await assert.rejects(
      () => registry.register({
        manifest: manifest('v-mismatch', { features: ['requirement_coverage'] }),
        artifact: artifact('v-mismatch'),
        actor: null,
      }),
      (error: unknown) => error instanceof DomainError && /не совпадает/i.test(error.message),
    );
  });

  test('схема признаков проверяется: лишние признаки видны', async () => {
    assert.ok(knownFeatureNames().includes('requirement_coverage'));
    assert.equal(knownFeatureNames().includes('region'), false);
  });
});

describe('реестр моделей: активация и откат', () => {
  test('активация делает версию активной', async () => {
    await registry.register({ manifest: manifest('v2'), artifact: artifact('v2'), actor: 'admin@test' });
    const active = await registry.activate('v2', 'admin@test');
    assert.equal(active.version, 'v2');
    assert.equal(active.status, 'active');
  });

  test('предыдущая версия уходит в архив, а не удаляется', async () => {
    await registry.register({ manifest: manifest('v3'), artifact: artifact('v3'), actor: null });
    await registry.activate('v3', 'admin@test');
    const versions = await registry.list();
    const v2 = versions.find((item) => item.version === 'v2');
    assert.equal(v2?.status, 'archived');
    assert.ok(versions.some((item) => item.version === 'v1'), 'старые версии остались в реестре');
  });

  test('откат возвращает предыдущую активную версию', async () => {
    const restored = await registry.rollback('admin@test');
    assert.equal(restored.version, 'v2');
    assert.equal(restored.status, 'active');
  });

  test('события активации и отката попадают в журнал', async () => {
    const entries = await db
      .selectFrom('audit_log')
      .selectAll()
      .where('entity', '=', 'model')
      .execute();
    const actions = entries.map((entry) => entry.action);
    assert.ok(actions.includes('registered'));
    assert.ok(actions.includes('activated'));
    assert.ok(actions.includes('rolled_back'));

    const activated = entries.find((entry) => entry.action === 'activated');
    // payload хранится как JSON-текст: в SQLite JSON-типа нет, разбираем сами.
    const raw = activated!.payload as unknown;
    const payload = (typeof raw === 'string' ? JSON.parse(raw) : (raw ?? {})) as { from?: string; to?: string };
    assert.ok(payload.to, 'в журнале видно, на какую версию переключились');
  });

  test('ухудшение метрик даёт предупреждение, но не запрет', async () => {
    const worse = await registry.register({
      manifest: manifest('v4', { metrics: { 'hit@1': 0.1, 'hit@5': 0.2 } }),
      artifact: artifact('v4'),
      actor: null,
    });
    assert.equal(worse.status, 'registered');
    assert.ok(worse.warnings.length > 0, 'ухудшение должно быть замечено');
    assert.ok(worse.warnings.some((warning) => warning.includes('hit@1')));
  });
});
