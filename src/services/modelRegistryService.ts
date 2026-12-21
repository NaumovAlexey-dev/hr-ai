import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import type { ModelRegistryTable } from '../db/schema.ts';
import { audit } from '../db/repositories.ts';
import { nowIso } from '../lib/ids.ts';
import { DomainError } from '../domain/types.ts';
import { knownFeatureNames } from '../modules/matching/features.ts';
import { hashArtifact, parseModelArtifact, buildModel } from '../modules/matching/rankingModel.ts';
import { primeRankingModel, resetRankingModelCache } from '../modules/matching/modelRegistry.ts';
import { metricsRegistry } from '../lib/metricsRegistry.ts';

/**
 * Реестр версий моделей (UC18).
 *
 * Что здесь решается и почему именно так:
 *
 *  - **версия без метрик не регистрируется.** Иначе появляется «улучшенная
 *    модель», качество которой никто не измерял, и сравнить её с предыдущей
 *    нечем;
 *  - **схема признаков проверяется при установке.** Расхождение — отказ с
 *    перечислением различий: модель, молча получившая не те данные, даёт
 *    правдоподобный и неверный результат;
 *  - **ухудшение метрик — предупреждение, а не запрет.** Решение принимает
 *    человек; отказ системы означал бы, что она знает лучше, чем исследователь;
 *  - **активация и откат пишутся в журнал.** Изменение того, чем считаются
 *    оценки, — событие, а не настройка.
 */

export type ModelStatus = 'registered' | 'active' | 'archived';

export interface ModelManifest {
  model: string;
  version: string;
  trainedAt?: string;
  features: string[];
  metrics: Record<string, number>;
  dataset?: string;
  hash?: string;
  notes?: string;
}

export interface ModelRecord {
  model: string;
  version: string;
  status: ModelStatus;
  hash: string;
  features: string[];
  metrics: Record<string, number>;
  dataset: string | null;
  previousVersion: string | null;
  registeredAt: string;
  registeredBy: string | null;
  activatedAt: string | null;
  activatedBy: string | null;
}

export interface RegisterResult {
  model: string;
  version: string;
  status: ModelStatus;
  hash: string;
  /** Признаки, которые модель ожидает, а система не считает. */
  unavailableFeatures: string[];
  /** Предупреждения: не запрещают регистрацию, но должны быть видны. */
  warnings: string[];
}

const MODEL_NAME = 'ranking';

function toRecord(row: ModelRegistryTable): ModelRecord {
  return {
    model: row.model,
    version: row.version,
    status: row.status as ModelStatus,
    hash: row.hash,
    features: JSON.parse(row.features) as string[],
    metrics: JSON.parse(row.metrics) as Record<string, number>,
    dataset: row.dataset,
    previousVersion: row.previous_version,
    registeredAt: row.registered_at,
    registeredBy: row.registered_by,
    activatedAt: row.activated_at,
    activatedBy: row.activated_by,
  };
}

export class ModelRegistryService {
  // Явное поле, а не параметр-свойство: Node запускает TypeScript в режиме
  // strip-only, где параметр-свойства не поддерживаются.
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  /**
   * Регистрирует версию. Артефакт и манифест проверяются до записи: битый
   * артефакт не должен попадать в реестр даже как «зарегистрированный».
   */
  async register(input: {
    manifest: unknown;
    artifact: unknown;
    actor: string | null;
  }): Promise<RegisterResult> {
    const manifest = this.validateManifest(input.manifest);
    const artifact = this.parseArtifact(input.artifact);

    // Хэш считается по артефакту, а не берётся из манифеста: манифест можно
    // отредактировать, артефакт — то, что реально будет считать.
    const hash = hashArtifact(JSON.stringify(artifact));
    if (manifest.hash && manifest.hash !== hash && manifest.hash !== `sha256:${hash}`) {
      throw new DomainError('validation_error', 'Хэш артефакта не совпадает с указанным в манифесте', 400, {
        declared: manifest.hash,
        computed: hash,
      });
    }

    // Схема признаков: проверяется до записи, потому что после активации модель
    // получит данные, которых не ждёт, и никто этого не заметит.
    //
    // Отказ, а не предупреждение: модель, объявившая признак, которого система
    // не считает, работает на нулях — и даёт правдоподобный неверный результат.
    // Подмножество допустимо: модель вправе пользоваться меньшим набором.
    const expected = new Set(knownFeatureNames());
    const unknownFeatures = manifest.features.filter((feature) => !expected.has(feature));
    if (unknownFeatures.length > 0) {
      throw new DomainError(
        'validation_error',
        `Модель объявляет признаки, которых система не считает: ${unknownFeatures.join(', ')}`,
        400,
        { unknownFeatures, supportedFeatures: [...expected] },
      );
    }

    // Манифест и артефакт должны описывать одно и то же: расхождение означает,
    // что загружают не то, что проверяли.
    const artifactFeatures = new Set(artifact.features);
    const manifestOnly = manifest.features.filter((feature) => !artifactFeatures.has(feature));
    const artifactOnly = artifact.features.filter((feature) => !manifest.features.includes(feature));
    if (manifestOnly.length > 0 || artifactOnly.length > 0) {
      throw new DomainError('validation_error', 'Список признаков манифеста не совпадает с артефактом', 400, {
        manifestOnly,
        artifactOnly,
      });
    }

    const existing = await this.db
      .selectFrom('model_registry')
      .selectAll()
      .where('model', '=', manifest.model)
      .where('version', '=', manifest.version)
      .executeTakeFirst();
    if (existing) {
      throw new DomainError('conflict', `Версия ${manifest.version} уже зарегистрирована`, 409, {
        version: manifest.version,
        status: existing.status,
      });
    }

    const warnings: string[] = [];
    const active = await this.active(manifest.model);
    if (active) {
      const regressions = Object.entries(manifest.metrics).filter(([metric, value]) => {
        const previous = active.metrics[metric];
        return typeof previous === 'number' && value < previous;
      });
      for (const [metric, value] of regressions) {
        warnings.push(
          `метрика ${metric} ниже активной версии ${active.version}: ${value} < ${active.metrics[metric]}`,
        );
      }
    }

    const now = nowIso();
    await this.db
      .insertInto('model_registry')
      .values({
        model: manifest.model,
        version: manifest.version,
        status: 'registered',
        artifact: JSON.stringify(artifact),
        manifest: JSON.stringify(manifest),
        hash,
        features: JSON.stringify(manifest.features),
        metrics: JSON.stringify(manifest.metrics),
        dataset: manifest.dataset ?? null,
        previous_version: null,
        registered_at: now,
        registered_by: input.actor,
        activated_at: null,
        activated_by: null,
      })
      .execute();

    await audit(this.db, 'model', `${manifest.model}:${manifest.version}`, 'registered', {
      hash,
      metrics: manifest.metrics,
      features: manifest.features,
      warnings,
    }, input.actor);

    return {
      model: manifest.model,
      version: manifest.version,
      status: 'registered',
      hash,
      unavailableFeatures: [],
      warnings,
    };
  }

  /** Список версий с метриками; активная помечена статусом. */
  async list(model = MODEL_NAME): Promise<ModelRecord[]> {
    const rows = await this.db
      .selectFrom('model_registry')
      .selectAll()
      .where('model', '=', model)
      .orderBy('registered_at', 'desc')
      .execute();
    return rows.map(toRecord);
  }

  /** Активная версия или null. */
  async active(model = MODEL_NAME): Promise<ModelRecord | null> {
    const row = await this.db
      .selectFrom('model_registry')
      .selectAll()
      .where('model', '=', model)
      .where('status', '=', 'active')
      .executeTakeFirst();
    return row ? toRecord(row) : null;
  }

  /**
   * Активирует версию. Предыдущая активная переходит в архив и запоминается для
   * отката: откат — это возврат указателя, а не повторная загрузка.
   */
  async activate(version: string, actor: string | null, model = MODEL_NAME): Promise<ModelRecord> {
    const target = await this.db
      .selectFrom('model_registry')
      .selectAll()
      .where('model', '=', model)
      .where('version', '=', version)
      .executeTakeFirst();
    if (!target) throw new DomainError('not_found', `Версия ${version} не найдена`, 404);

    // Проверяем, что артефакт вообще собирается: активировать то, что не
    // загрузится, — значит сломать расчёт при первом же запросе.
    const artifact = JSON.parse(target.artifact) as unknown;
    parseModelArtifact(artifact);
    // Собираем модель, чтобы активация не прошла с артефактом, который не
    // загрузится. Нехватка признаков — не запрет: это известное ограничение,
    // и оно видно в списке версий.
    buildModel(parseModelArtifact(artifact), target.hash, knownFeatureNames());

    const previous = await this.active(model);
    const now = nowIso();

    if (previous && previous.version === version) return previous;

    await this.db.transaction().execute(async (trx) => {
      if (previous) {
        await trx
          .updateTable('model_registry')
          .set({ status: 'archived' })
          .where('model', '=', model)
          .where('version', '=', previous.version)
          .execute();
      }
      await trx
        .updateTable('model_registry')
        .set({
          status: 'active',
          activated_at: now,
          activated_by: actor,
          previous_version: previous?.version ?? null,
        })
        .where('model', '=', model)
        .where('version', '=', version)
        .execute();
    });

    // Кеш сбрасывается и проставляется активная версия: следующий расчёт
    // возьмёт именно её, а не файл из каталога моделей.
    resetRankingModelCache();
    primeRankingModel(JSON.parse(target.artifact) as unknown, target.hash);
    metricsRegistry.gauge('hr_ai_model_info', 'Активная версия модели ранжирования.', {
      model,
      version,
    }, 1);

    await audit(this.db, 'model', `${model}:${version}`, 'activated', {
      from: previous?.version ?? null,
      to: version,
      hash: target.hash,
    }, actor);

    const activated = await this.active(model);
    return activated!;
  }

  /**
   * Откат на предыдущую активную версию. Откатывать некуда — ошибка, а не
   * «ничего не произошло»: молчаливый откат в никуда опаснее отказа.
   */
  async rollback(actor: string | null, model = MODEL_NAME): Promise<ModelRecord> {
    const current = await this.active(model);
    if (!current) throw new DomainError('conflict', 'Нет активной версии: откатывать некуда', 409);
    if (!current.previousVersion) {
      throw new DomainError('conflict', `У версии ${current.version} нет предыдущей активной версии`, 409);
    }

    const previous = await this.db
      .selectFrom('model_registry')
      .selectAll()
      .where('model', '=', model)
      .where('version', '=', current.previousVersion)
      .executeTakeFirst();
    if (!previous) throw new DomainError('not_found', `Версия ${current.previousVersion} не найдена`, 404);

    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('model_registry')
        .set({ status: 'archived' })
        .where('model', '=', model)
        .where('version', '=', current.version)
        .execute();
      await trx
        .updateTable('model_registry')
        .set({
          status: 'active',
          activated_at: now,
          activated_by: actor,
          previous_version: null,
        })
        .where('model', '=', model)
        .where('version', '=', previous.version)
        .execute();
    });

    resetRankingModelCache();
    primeRankingModel(JSON.parse(previous.artifact) as unknown, previous.hash);
    metricsRegistry.gauge('hr_ai_model_info', 'Активная версия модели ранжирования.', {
      model,
      version: previous.version,
    }, 1);

    await audit(this.db, 'model', `${model}:${previous.version}`, 'rolled_back', {
      from: current.version,
      to: previous.version,
    }, actor);

    const restored = await this.active(model);
    return restored!;
  }

  /** Артефакт активной версии — для загрузчика модели. */
  async activeArtifact(model = MODEL_NAME): Promise<{ artifact: unknown; hash: string; version: string } | null> {
    const row = await this.db
      .selectFrom('model_registry')
      .selectAll()
      .where('model', '=', model)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (!row) return null;
    return { artifact: JSON.parse(row.artifact) as unknown, hash: row.hash, version: row.version };
  }

  private validateManifest(input: unknown): ModelManifest {
    if (!input || typeof input !== 'object') {
      throw new DomainError('validation_error', 'Манифест обязателен');
    }
    const source = input as Record<string, unknown>;
    const model = typeof source.model === 'string' ? source.model.trim() : '';
    const version = typeof source.version === 'string' ? source.version.trim() : '';
    if (!model) throw new DomainError('validation_error', 'В манифесте не указана модель');
    if (model !== MODEL_NAME) {
      throw new DomainError('validation_error', `Неизвестная модель: ${model}. Ожидается ${MODEL_NAME}`);
    }
    if (!version) throw new DomainError('validation_error', 'В манифесте не указана версия');

    const features = Array.isArray(source.features)
      ? source.features.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
    if (features.length === 0) {
      throw new DomainError('validation_error', 'В манифесте не перечислены признаки модели');
    }

    const metricsSource = source.metrics;
    if (!metricsSource || typeof metricsSource !== 'object') {
      // Без метрик версию нельзя сравнить ни с предыдущей, ни с требованием.
      throw new DomainError('validation_error', 'В манифесте нет метрик: версия без измеренного качества не регистрируется');
    }
    const metrics: Record<string, number> = {};
    for (const [name, value] of Object.entries(metricsSource as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) metrics[name] = value;
    }
    if (Object.keys(metrics).length === 0) {
      throw new DomainError('validation_error', 'Метрики манифеста пусты: нужна хотя бы одна числовая');
    }

    return {
      model,
      version,
      trainedAt: typeof source.trainedAt === 'string' ? source.trainedAt : undefined,
      features,
      metrics,
      dataset: typeof source.dataset === 'string' ? source.dataset : undefined,
      hash: typeof source.hash === 'string' ? source.hash : undefined,
      notes: typeof source.notes === 'string' ? source.notes : undefined,
    };
  }

  private parseArtifact(input: unknown): ReturnType<typeof parseModelArtifact> {
    try {
      return parseModelArtifact(input);
    } catch (error) {
      throw new DomainError('validation_error', `Артефакт модели не принят: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
