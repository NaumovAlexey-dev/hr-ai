/**
 * Загрузчик обучаемой модели ранжирования из файла и из реестра версий.
 *
 * Проверяются ветви, которые не видны на чистых функциях: выключенный флаг,
 * отсутствующий файл, неразобранный артефакт, активная версия из реестра и её
 * отказ, а также кеширование результата.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { resetConfigCache } from '../src/config/env.ts';
import {
  getRankingModel,
  primeRankingModel,
  resetRankingModelCache,
} from '../src/modules/matching/modelRegistry.ts';

const dir = mkdtempSync(join(tmpdir(), 'hr-ai-model-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function withEnv(vars: Record<string, string>, body: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  resetConfigCache();
  resetRankingModelCache();
  try {
    body();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetConfigCache();
    resetRankingModelCache();
  }
}

const VALID = {
  version: 'test-1',
  algorithm: 'logistic_regression',
  intercept: 0,
  features: ['requirement_coverage', 'net_unknown_feature'],
  coefficients: [1, 0.5],
  metrics: { auc: 0.81, note: 'строка не метрика' },
};

describe('загрузчик модели ранжирования', () => {
  test('выключенный флаг даёт причину «выключена флагом»', () => {
    withEnv({ MODEL_RANKING_ENABLED: 'false' }, () => {
      const loaded = getRankingModel();
      assert.equal(loaded.model, null);
      assert.match(loaded.reason, /выключена флагом/);
    });
  });

  test('отсутствующий файл не считается ошибкой запуска', () => {
    withEnv(
      { MODEL_RANKING_ENABLED: 'true', MODEL_RANKING_PATH: join(dir, 'нет-файла.json') },
      () => {
        const loaded = getRankingModel();
        assert.equal(loaded.model, null);
        assert.match(loaded.reason, /не найден/);
      },
    );
  });

  test('битый JSON даёт причину «не разобран»', () => {
    const path = join(dir, 'broken.json');
    writeFileSync(path, '{ это не json', 'utf8');
    withEnv({ MODEL_RANKING_ENABLED: 'true', MODEL_RANKING_PATH: path }, () => {
      const loaded = getRankingModel();
      assert.equal(loaded.model, null);
      assert.match(loaded.reason, /не разобран/);
    });
  });

  test('корректный файл загружается, метрики и неизвестный признак не мешают', () => {
    const path = join(dir, 'valid.json');
    writeFileSync(path, JSON.stringify(VALID), 'utf8');
    withEnv({ MODEL_RANKING_ENABLED: 'true', MODEL_RANKING_PATH: path }, () => {
      const loaded = getRankingModel();
      assert.notEqual(loaded.model, null);
      assert.equal(loaded.model?.version, 'test-1');
      assert.deepEqual(loaded.model?.unavailableFeatures, ['net_unknown_feature']);
      assert.match(loaded.reason, /модель загружена/);
      // повторное обращение берёт модель из кеша
      assert.equal(getRankingModel(), loaded);
    });
  });

  test('активная версия из реестра важнее файла', () => {
    withEnv(
      { MODEL_RANKING_ENABLED: 'true', MODEL_RANKING_PATH: join(dir, 'нет-файла.json') },
      () => {
        primeRankingModel(
          { version: 'reg-1', algorithm: 'logistic_regression', intercept: 0, features: ['requirement_coverage'], coefficients: [1] },
          'hash-reg',
        );
        const loaded = getRankingModel();
        assert.notEqual(loaded.model, null);
        assert.equal(loaded.model?.version, 'reg-1');
        assert.equal(loaded.model?.hash, 'hash-reg');
        assert.match(loaded.reason, /из реестра моделей/);
      },
    );
  });

  test('нерабочий артефакт из реестра отклоняется, расчёт идёт правилом', () => {
    withEnv({ MODEL_RANKING_ENABLED: 'true', MODEL_RANKING_PATH: join(dir, 'нет-файла.json') }, () => {
      primeRankingModel({ version: 'reg-2', algorithm: 'neural_net' }, 'hash-bad');
      const loaded = getRankingModel();
      assert.equal(loaded.model, null);
      assert.match(loaded.reason, /из реестра не принят/);
    });
  });
});
