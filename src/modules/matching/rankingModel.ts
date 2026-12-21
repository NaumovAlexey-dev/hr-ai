import { createHash } from 'node:crypto';

/**
 * Обучаемая модель ранжирования как артефакт.
 *
 * Формат: обычный JSON, который можно получить где угодно — из Python-скрипта
 * исследования, из ноутбука, руками. Система не обучает модель, она её
 * загружает и применяет, поэтому артефакт — граница ответственности между
 * исследованием и продуктом.
 *
 * Два решения, которые определяют устройство:
 *
 * 1. **Модель объявляет свои признаки сама.** В артефакте перечислено, что ей
 *    нужно; система даёт то, что умеет вычислить. Признак, которого нет,
 *    подставляется нулём. Благодаря этому модель с открытых данных подключается
 *    для проверки механики, а затем переобучается на данных заказчика без правок
 *    кода — меняется только файл.
 *
 * 2. **Хэш считается по содержимому файла.** Версия модели и её хэш попадают в
 *    снимок решения, поэтому по ним можно понять, чем считался балл, даже если
 *    рядом лежит уже другая модель.
 */

export interface ModelArtifact {
  /** Человекочитаемая версия: попадает в снимок решения и в отчёты. */
  version: string;
  /** Пока поддерживается только логистическая регрессия: она объяснима. */
  algorithm: 'logistic_regression';
  /** Свободный член. */
  intercept: number;
  /** Имена признаков в том же порядке, что и коэффициенты. */
  features: string[];
  /** Коэффициенты при признаках. */
  coefficients: number[];
  /** Когда и на чём обучена — для протокола, на расчёт не влияет. */
  trainedAt?: string;
  dataset?: string;
  /** Метрики на отложенном периоде — для отчётов, на расчёт не влияют. */
  metrics?: Record<string, number>;
  notes?: string;
}

export interface LoadedModel {
  version: string;
  hash: string;
  features: string[];
  /** Имена признаков, которых система не умеет считать: они всегда будут нулём. */
  unavailableFeatures: string[];
  /** Считает вероятность 0..1 по вектору признаков. */
  predict(features: Record<string, number>): number;
}

/** Ошибка разбора артефакта: текст показываем оператору при загрузке. */
export class ModelArtifactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelArtifactError';
  }
}

/** Проверяет и разбирает артефакт. Бросает ModelArtifactError с понятной причиной. */
export function parseModelArtifact(raw: unknown): ModelArtifact {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ModelArtifactError('артефакт модели должен быть JSON-объектом');
  }
  const record = raw as Record<string, unknown>;

  if (record.algorithm !== 'logistic_regression') {
    throw new ModelArtifactError(
      `поддерживается только логистическая регрессия, получено: ${String(record.algorithm ?? 'не указано')}`,
    );
  }
  const version = typeof record.version === 'string' ? record.version.trim() : '';
  if (!version) throw new ModelArtifactError('не указана версия модели (поле version)');

  const intercept = record.intercept;
  if (typeof intercept !== 'number' || !Number.isFinite(intercept)) throw new ModelArtifactError('свободный член (intercept) должен быть числом');

  if (!Array.isArray(record.features) || record.features.length === 0) {
    throw new ModelArtifactError('не указан список признаков (features)');
  }
  if (!Array.isArray(record.coefficients) || record.coefficients.length !== record.features.length) {
    throw new ModelArtifactError('число коэффициентов должно совпадать с числом признаков');
  }

  const features: string[] = [];
  for (const item of record.features) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new ModelArtifactError('имена признаков должны быть непустыми строками');
    }
    if (features.includes(item.trim())) throw new ModelArtifactError('повтор признака: ' + item.trim());
    features.push(item.trim());
  }

  const coefficients: number[] = [];
  for (const item of record.coefficients) {
    const value = item;
    if (!Number.isFinite(value)) throw new ModelArtifactError('коэффициенты должны быть числами');
    coefficients.push(value);
  }

  return {
    version,
    algorithm: 'logistic_regression',
    intercept,
    features,
    coefficients,
    trainedAt: typeof record.trainedAt === 'string' ? record.trainedAt : undefined,
    dataset: typeof record.dataset === 'string' ? record.dataset : undefined,
    metrics:
      record.metrics && typeof record.metrics === 'object' && !Array.isArray(record.metrics)
        ? (record.metrics as Record<string, number>)
        : undefined,
    notes: typeof record.notes === 'string' ? record.notes : undefined,
  };
}

/** Хэш содержимого артефакта: по нему снимок решения привязывается к модели. */
export function hashArtifact(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}

function sigmoid(z: number): number {
  // Защита от переполнения: при |z| больше 35 экспонента уходит в бесконечность
  // или в ноль, а значение сигмоиды и так уже 0 или 1 с точностью до 1e-15.
  if (z >= 35) return 1;
  if (z <= -35) return 0;
  return 1 / (1 + Math.exp(-z));
}

/**
 * Собирает модель из разобранного артефакта.
 *
 * `knownFeatures` — признаки, которые система умеет вычислять. Всё, чего нет в
 * этом списке, при расчёте считается нулём; такие имена сохраняются в
 * `unavailableFeatures`, чтобы оператор видел, что модель работает не на полном
 * наборе, а не догадывался об этом по странным баллам.
 */
export function buildModel(artifact: ModelArtifact, hash: string, knownFeatures: Iterable<string>): LoadedModel {
  const known = new Set(knownFeatures);
  const unavailableFeatures = artifact.features.filter((name) => !known.has(name));

  return {
    version: artifact.version,
    hash,
    features: [...artifact.features],
    unavailableFeatures,
    predict(features: Record<string, number>): number {
      let z = artifact.intercept;
      artifact.features.forEach((name, index) => {
        // Отсутствующий признак — ноль: линейная модель к этому устойчива,
        // а подставлять среднее без данных было бы выдумкой.
        const value = features[name];
        const safe = Number.isFinite(value) ? value : 0;
        z += (artifact.coefficients[index] ?? 0) * safe;
      });
      return sigmoid(z);
    },
  };
}
