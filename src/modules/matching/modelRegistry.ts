import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getConfig } from '../../config/env.ts';
import { childLogger } from '../../lib/logger.ts';
import { metricsRegistry } from '../../lib/metricsRegistry.ts';
import { knownFeatureNames } from './features.ts';
import { ModelArtifactError, buildModel, hashArtifact, parseModelArtifact, type LoadedModel } from './rankingModel.ts';

const log = childLogger({ module: 'ranking-model' });

/**
 * Реестр обучаемой модели ранжирования.
 *
 * Модель читается один раз при первом обращении и дальше отдаётся из кеша: файл
 * не меняется на ходу, а чтение с диска в каждом расчёте было бы лишним.
 *
 * Отсутствие модели — штатное состояние, а не сбой. Поэтому загрузчик не бросает
 * исключение наружу: он возвращает `null` и пишет причину в лог. Система должна
 * работать без модели — это условие включения, а не пожелание.
 */

interface CacheEntry {
  model: LoadedModel | null;
  /** Почему модели нет: показывается в логе и в статусе. */
  reason: string;
}

let cache: CacheEntry | null = null;

/**
 * Артефакт активной версии из реестра (UC18).
 *
 * Загрузчик синхронный, а реестр живёт в базе, поэтому активная версия
 * «проставляется» снаружи: при старте приложения и после активации или отката.
 * Так расчёт остаётся без асинхронных вызовов, а реестр не теряет главенства:
 * проставленный артефакт имеет приоритет над файлом.
 */
let primed: { artifact: unknown; hash: string } | null = null;

/** Проставляет артефакт активной версии из реестра и сбрасывает кеш. */
export function primeRankingModel(artifact: unknown, hash: string): void {
  primed = { artifact, hash };
  cache = null;
}

/** Загружает модель по текущей конфигурации. Результат кешируется. */
export function getRankingModel(): CacheEntry {
  if (cache) return cache;

  const config = getConfig();

  if (!config.MODEL_RANKING_ENABLED) {
    metricsRegistry.gauge('hr_ai_model_info', 'Активная версия модели ранжирования.', { model: 'ranking', version: 'none' }, 0);
    cache = { model: null, reason: 'модель выключена флагом MODEL_RANKING_ENABLED' };
    return cache;
  }

  // Активная версия из реестра главнее файла: файл — способ развёртывания по
  // умолчанию, реестр — способ управлять версиями.
  if (primed) {
    try {
      const artifact = parseModelArtifact(primed.artifact);
      const model = buildModel(artifact, primed.hash, knownFeatureNames());
      log.info({ version: model.version, hash: model.hash }, 'модель ранжирования загружена из реестра');
      metricsRegistry.gauge('hr_ai_model_info', 'Активная версия модели ранжирования.', { model: 'ranking', version: model.version }, 1);
      cache = { model, reason: 'активная версия из реестра моделей' };
      return cache;
    } catch (error) {
      // Реестр содержит нерабочий артефакт: это сбой, но не повод падать —
      // расчёт продолжается правилом, а причина видна в логе.
      const message = error instanceof ModelArtifactError ? error.message : String(error);
      log.error({ message }, 'активная версия из реестра не загрузилась — расчёт пойдёт правилом');
      cache = { model: null, reason: `артефакт из реестра не принят: ${message}` };
      return cache;
    }
  }

  const path = resolve(config.MODEL_RANKING_PATH);
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch {
    // Файла нет — это не ошибка конфигурации, а незавершённое развёртывание.
    cache = { model: null, reason: `артефакт модели не найден: ${path}` };
    log.warn({ path }, 'модель включена флагом, но артефакт не найден — расчёт пойдёт правилом');
    return cache;
  }

  try {
    const artifact = parseModelArtifact(JSON.parse(content) as unknown);
    const model = buildModel(artifact, hashArtifact(content), knownFeatureNames());

    if (model.unavailableFeatures.length > 0) {
      // Не ошибка: модель может работать на неполном наборе. Но оператор должен
      // видеть, что часть её признаков не считается, а не выяснять это по
      // странным баллам.
      log.warn(
        { version: model.version, unavailable: model.unavailableFeatures },
        'у модели есть признаки, которых система не считает: они подставляются нулём',
      );
    }

    log.info(
      { version: model.version, hash: model.hash, features: model.features.length },
      'модель ранжирования загружена',
    );
    // Активная версия и её метрики видны в мониторинге: без этого нельзя понять,
    // какая модель даёт текущие баллы, а Grafana не построит панель по версиям.
    metricsRegistry.gauge('hr_ai_model_info', 'Активная версия модели ранжирования.', {
      model: 'ranking',
      version: model.version,
    }, 1);
    for (const [metric, value] of Object.entries(artifact.metrics ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        metricsRegistry.gauge('hr_ai_model_quality', 'Метрики активной модели (с отложенного периода).', {
          model: 'ranking',
          version: model.version,
          metric,
        }, value);
      }
    }
    cache = { model, reason: 'модель загружена' };
    return cache;
  } catch (error) {
    const message = error instanceof ModelArtifactError ? error.message : String(error);
    cache = { model: null, reason: `артефакт модели не разобран: ${message}` };
    log.error({ path, message }, 'модель включена флагом, но артефакт не разобран — расчёт пойдёт правилом');
    return cache;
  }
}

/** Сбрасывает кеш: нужно в тестах и при перечитывании файла на ходу. */
export function resetRankingModelCache(): void {
  cache = null;
}
