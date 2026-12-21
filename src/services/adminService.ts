import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { getConfig } from '../config/env.ts';
import { DomainError, NotFoundError, ValidationError } from '../domain/types.ts';
import { newId, nowIso } from '../lib/ids.ts';
import { childLogger } from '../lib/logger.ts';
import { seedDatabase, type SeedReport } from '../db/seed.ts';
import { findOrphans, uploadDir } from './resumeStorage.ts';

/**
 * Административный модуль: удаление данных и обслуживание базы через интерфейс.
 *
 * Принципы, которые здесь важны:
 *  - **Опасные операции выключены по умолчанию.** Флаг `ADMIN_ENABLED`
 *    (env) управляет доступом: пока он не включён, все админ-маршруты отвечают
 *    403. Прод-контур должен включать его осознанно.
 *  - **Каждое удаление пишется в журнал.** Перед удалением снимается «паспорт»
 *    объекта (имя, связанные записи, число решений), потому что после удаления
 *    восстановить эту информацию уже негде.
 *  - **Каскады не прячем.** Удаление вакансии/кандидата тянет за собой
 *    требования, расчёты соответствия, проверки текста и решения — об этом
 *    сообщается в ответе, чтобы администратор понимал объём потери.
 *  - **Сброс к демо-состоянию** выполняет тот же код, что и `npm run reset`
 *    (`seedDatabase`), а не отдельную «админскую» ветку: поведение одинаково.
 */

const log = childLogger({ module: 'admin' });

/** Объект, доступный для удаления. */
export type AdminEntity = 'vacancies' | 'candidates' | 'decisions' | 'resumes' | 'text_checks' | 'llm_calls' | 'audit_log';

export const ADMIN_ENTITIES: AdminEntity[] = ['vacancies', 'candidates', 'decisions', 'resumes', 'text_checks', 'llm_calls', 'audit_log'];

export interface AdminCounts {
  vacancies: number;
  candidates: number;
  resumes: number;
  decisions: number;
  requirementMatches: number;
  candidateVacancies: number;
  textChecks: number;
  llmCalls: number;
  auditRecords: number;
  prompts: number;
}

export interface AdminOverview {
  enabled: boolean;
  dialect: 'sqlite' | 'postgres';
  counts: AdminCounts;
  entities: Array<{ entity: AdminEntity; title: string; description: string; cascade: string[] }>;
}

/** Русские названия и пояснения каскадов — интерфейс показывает их в предупреждении. */
const ENTITY_META: Record<AdminEntity, { title: string; description: string; cascade: string[] }> = {
  vacancies: {
    title: 'Вакансии',
    description: 'Удаление вакансии убирает её требования и все расчёты соответствия по ней.',
    cascade: ['требования вакансии', 'расчёты кандидат×вакансия', 'решения по этой вакансии'],
  },
  candidates: {
    title: 'Кандидаты',
    description: 'Удаление кандидата убирает его резюме, навыки, расчёты и решения.',
    cascade: ['резюме и снимок разбора', 'навыки', 'расчёты соответствия', 'решения', 'проверки текста'],
  },
  decisions: {
    title: 'Решения',
    description: 'История принятых решений. Удаление обнуляет bias-аудит.',
    cascade: ['записи решений', 'данные bias-аудита (пересчитывается по решениям)'],
  },
  resumes: {
    title: 'Резюме',
    description: 'Тексты резюме и снимки разбора. Карточки кандидатов останутся без текста.',
    cascade: ['текст резюме', 'снимок разбора профиля'],
  },
  text_checks: {
    title: 'Проверки текста',
    description: 'Результаты детектора типового/ИИ-подобного текста.',
    cascade: ['записи проверок'],
  },
  llm_calls: {
    title: 'Журнал вызовов ИИ',
    description: 'История обращений к провайдеру модели: промпты, токены, ошибки.',
    cascade: ['записи вызовов'],
  },
  audit_log: {
    title: 'Журнал действий',
    description: 'Аудит изменений сущностей. Удаление необратимо и снижает прослеживаемость.',
    cascade: ['записи аудита'],
  },
};

export interface DeletionReport {
  entity: AdminEntity;
  requested: number;
  deleted: number;
  /** Что удалено каскадом (человекочитаемо). */
  cascade: string[];
  /** Паспорта удалённых объектов — сохраняются в audit_log. */
  removed: Array<{ id: string; title: string }>;
}

export interface BulkDeleteRequest {
  entity: AdminEntity;
  /** Явный список id. Если не задан — удаляется всё (dangerousAll). */
  ids?: string[];
  /** Осознанное подтверждение «удалить все записи сущности». */
  all?: boolean;
  confirm?: string;
}

export class AdminService {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  /** Проверка доступа: без включённого флага админка закрыта. */
  assertEnabled(): void {
    const config = getConfig();
    if (!config.ADMIN_ENABLED) {
      throw new DomainError(
        'admin_disabled',
        'Админка отключена. Включите ADMIN_ENABLED=true в окружении сервера и перезапустите его.',
        403,
      );
    }
  }

  async overview(): Promise<AdminOverview> {
    const counts = await this.counts();
    const config = getConfig();
    return {
      enabled: config.ADMIN_ENABLED,
      dialect: config.isSqlite ? 'sqlite' : 'postgres',
      counts,
      entities: ADMIN_ENTITIES.map((entity) => ({ entity, ...ENTITY_META[entity] })),
    };
  }

  async counts(): Promise<AdminCounts> {
    const count = async (table: keyof Database): Promise<number> => {
      const row = await this.db
        .selectFrom(table as never)
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .executeTakeFirst();
      return Number(row?.count ?? 0);
    };
    return {
      vacancies: await count('vacancies'),
      candidates: await count('candidates'),
      resumes: await count('resumes'),
      decisions: await count('decisions'),
      requirementMatches: await count('candidate_requirement_matches'),
      candidateVacancies: await count('candidate_vacancies'),
      textChecks: await count('text_checks'),
      llmCalls: await count('llm_calls'),
      auditRecords: await count('audit_log'),
      prompts: await count('prompt_templates'),
    };
  }

  /** Массовое удаление: по списку id или полностью, с обязательным подтверждением. */
  async bulkDelete(request: BulkDeleteRequest): Promise<DeletionReport> {
    this.assertEnabled();
    if (!ADMIN_ENTITIES.includes(request.entity)) {
      throw new ValidationError(`Неизвестная сущность: ${request.entity}`, { supported: ADMIN_ENTITIES });
    }

    const ids = request.ids ?? [];
    if (!request.all && ids.length === 0) {
      throw new ValidationError('Передайте список id или подтвердите удаление всех записей (all=true)');
    }
    if (request.all && request.confirm !== 'УДАЛИТЬ') {
      throw new ValidationError('Для удаления всех записей требуется подтверждение: confirm="УДАЛИТЬ"');
    }

    const passports = await this.passports(request.entity, ids, Boolean(request.all));
    if (request.all) {
      await this.deleteAll(request.entity);
    } else {
      await this.deleteByIds(request.entity, ids);
    }

    // Паспорта удалённых объектов пишем в журнал ПОСЛЕ удаления: запись аудита
    // ссылается на уже несуществующий id, но хранит имя — иначе восстановить
    // историю невозможно.
    await this.db
      .insertInto('audit_log')
      .values({
        id: newId(),
        entity: request.entity,
        entity_id: request.all ? '*' : ids.join(','),
        action: request.all ? 'admin_delete_all' : 'admin_delete',
        actor: 'admin-ui',
        payload: JSON.stringify({ removed: passports, count: passports.length, cascade: ENTITY_META[request.entity].cascade }),
        created_at: nowIso(),
      })
      .execute();

    log.warn(
      { entity: request.entity, all: Boolean(request.all), deleted: passports.length },
      'админка: данные удалены',
    );

    return {
      entity: request.entity,
      requested: request.all ? passports.length : ids.length,
      deleted: passports.length,
      cascade: ENTITY_META[request.entity].cascade,
      removed: passports,
    };
  }

  /**
   * Полный сброс к демонстрационному состоянию.
   *
   * Реализован через тот же `seedDatabase({ force: true })`, что и CLI: одна
   * реализация наполнения — один набор данных в UI и в `npm run reset`.
   * Предварительно удаляются все данные, чтобы не осталось «хвостов» вроде
   * решений на удалённые вакансии.
   */
  async resetToDemo(confirm: string | undefined): Promise<{ seed: SeedReport; removed: AdminCounts }> {
    this.assertEnabled();
    if (confirm !== 'СБРОСИТЬ') {
      throw new ValidationError('Для сброса требуется подтверждение: confirm="СБРОСИТЬ"');
    }
    const before = await this.counts();

    // Порядок удаления учитывает внешние ключи: сначала зависимые таблицы.
    await this.db.deleteFrom('decisions').execute();
    await this.db.deleteFrom('candidate_requirement_matches').execute();
    await this.db.deleteFrom('candidate_vacancies').execute();
    await this.db.deleteFrom('text_checks').execute();
    await this.db.deleteFrom('candidate_skills').execute();
    await this.db.deleteFrom('resumes').execute();
    await this.db.deleteFrom('candidates').execute();
    await this.db.deleteFrom('vacancy_requirements').execute();
    await this.db.deleteFrom('vacancies').execute();

    const seed = await seedDatabase(this.db, { force: true });

    await this.db
      .insertInto('audit_log')
      .values({
        id: newId(),
        entity: 'system',
        entity_id: 'demo-reset',
        action: 'admin_reset_demo',
        actor: 'admin-ui',
        payload: JSON.stringify({ before, seeded: { vacancies: seed.vacancies, candidates: seed.candidates, decisions: seed.decisions } }),
        created_at: nowIso(),
      })
      .execute();

    log.warn({ before, seed: seed.vacancies }, 'админка: база сброшена к демонстрационному состоянию');
    return { seed, removed: before };
  }

  /**
   * Расхождения между хранилищем файлов и БД.
   *
   * Две категории: файлы без записей (остались после сбоя или ручного удаления
   * кандидата) и записи без файлов (файл удалён с диска, восстановление из
   * бэкапа, переезд на другой сервер). Обе видны администратору, чтобы данные
   * не терялись молча.
   */
  async storageReport(): Promise<{
    uploadDir: string;
    filesOnDisk: number;
    recordsWithFile: number;
    filesWithoutRecords: string[];
    recordsWithoutFiles: Array<{ resumeId: string; fileName: string; storagePath: string }>;
    totalSizeBytes: number;
  }> {
    this.assertEnabled();
    const rows = await this.db
      .selectFrom('resumes')
      .select(['id', 'file_name', 'storage_path', 'size_bytes'])
      .where('storage_path', 'is not', null)
      .execute();
    const paths = rows.map((row) => row.storage_path as string);
    const orphans = await findOrphans(paths);
    const missing = new Set(orphans.recordsWithoutFiles.map((path) => path));

    return {
      uploadDir: uploadDir(),
      filesOnDisk: paths.length + orphans.filesWithoutRecords.length - orphans.recordsWithoutFiles.length,
      recordsWithFile: paths.length,
      filesWithoutRecords: orphans.filesWithoutRecords,
      recordsWithoutFiles: rows
        .filter((row) => missing.has(row.storage_path as string))
        .map((row) => ({ resumeId: row.id, fileName: row.file_name, storagePath: row.storage_path as string })),
      totalSizeBytes: rows.reduce((sum, row) => sum + Number(row.size_bytes ?? 0), 0),
    };
  }

  /** Удаление файлов-сирот (без записей в БД). */
  async cleanupOrphanFiles(): Promise<{ removed: string[] }> {
    this.assertEnabled();
    const report = await this.storageReport();
    const removed: string[] = [];
    for (const file of report.filesWithoutRecords) {
      const { deleteResumeFile } = await import('./resumeStorage.ts');
      if (await deleteResumeFile(file)) removed.push(file);
    }
    await this.db
      .insertInto('audit_log')
      .values({
        id: newId(),
        entity: 'storage',
        entity_id: 'orphan-files',
        action: 'admin_cleanup_orphans',
        actor: 'admin-ui',
        payload: JSON.stringify({ removed }),
        created_at: nowIso(),
      })
      .execute();
    log.warn({ removed: removed.length }, 'админка: удалены файлы-сироты');
    return { removed };
  }

  /* --------------------------- внутренние шаги --------------------------- */

  /** Снимает «паспорт» объектов до удаления: id + читаемое имя. */
  private async passports(entity: AdminEntity, ids: string[], all: boolean): Promise<Array<{ id: string; title: string }>> {
    switch (entity) {
      case 'vacancies': {
        let query = this.db.selectFrom('vacancies').select(['id', 'title']);
        if (!all) query = query.where('id', 'in', ids);
        return (await query.execute()).map((row) => ({ id: row.id, title: row.title }));
      }
      case 'candidates': {
        let query = this.db.selectFrom('candidates').select(['id', 'full_name']);
        if (!all) query = query.where('id', 'in', ids);
        return (await query.execute()).map((row) => ({ id: row.id, title: row.full_name }));
      }
      case 'decisions': {
        let query = this.db
          .selectFrom('decisions')
          .innerJoin('candidates', 'candidates.id', 'decisions.candidate_id')
          .innerJoin('vacancies', 'vacancies.id', 'decisions.vacancy_id')
          .select(['decisions.id as id', 'candidates.full_name as name', 'vacancies.title as title', 'decisions.final_score as score']);
        if (!all) query = query.where('decisions.id', 'in', ids);
        return (await query.execute()).map((row) => ({ id: row.id, title: `${row.name} → ${row.title} (${Math.round(row.score)})` }));
      }
      case 'resumes': {
        let query = this.db.selectFrom('resumes').select(['id', 'file_name']);
        if (!all) query = query.where('id', 'in', ids);
        return (await query.execute()).map((row) => ({ id: row.id, title: row.file_name }));
      }
      case 'text_checks': {
        let query = this.db.selectFrom('text_checks').select(['id', 'percent', 'verdict']);
        if (!all) query = query.where('id', 'in', ids);
        return (await query.execute()).map((row) => ({ id: row.id, title: `проверка ${row.percent}% (${row.verdict})` }));
      }
      case 'llm_calls': {
        let query = this.db.selectFrom('llm_calls').select(['id', 'operation', 'model']);
        if (!all) query = query.where('id', 'in', ids);
        return (await query.execute()).map((row) => ({ id: row.id, title: `${row.operation} · ${row.model}` }));
      }
      case 'audit_log': {
        let query = this.db.selectFrom('audit_log').select(['id', 'entity', 'action']);
        if (!all) query = query.where('id', 'in', ids);
        return (await query.execute()).map((row) => ({ id: row.id, title: `${row.entity}/${row.action}` }));
      }
      default:
        throw new NotFoundError('admin_entity', entity);
    }
  }

  private async deleteByIds(entity: AdminEntity, ids: string[]): Promise<void> {
    switch (entity) {
      case 'vacancies':
        await this.db.deleteFrom('vacancies').where('id', 'in', ids).execute();
        return;
      case 'candidates':
        await this.db.deleteFrom('candidates').where('id', 'in', ids).execute();
        return;
      case 'decisions':
        await this.db.deleteFrom('decisions').where('id', 'in', ids).execute();
        return;
      case 'resumes':
        await this.db.deleteFrom('resumes').where('id', 'in', ids).execute();
        return;
      case 'text_checks':
        await this.db.deleteFrom('text_checks').where('id', 'in', ids).execute();
        return;
      case 'llm_calls':
        await this.db.deleteFrom('llm_calls').where('id', 'in', ids).execute();
        return;
      case 'audit_log':
        await this.db.deleteFrom('audit_log').where('id', 'in', ids).execute();
        return;
      default:
        throw new NotFoundError('admin_entity', entity);
    }
  }

  private async deleteAll(entity: AdminEntity): Promise<void> {
    switch (entity) {
      case 'vacancies':
        await this.db.deleteFrom('vacancies').execute();
        return;
      case 'candidates':
        await this.db.deleteFrom('candidates').execute();
        return;
      case 'decisions':
        await this.db.deleteFrom('decisions').execute();
        return;
      case 'resumes':
        await this.db.deleteFrom('resumes').execute();
        return;
      case 'text_checks':
        await this.db.deleteFrom('text_checks').execute();
        return;
      case 'llm_calls':
        await this.db.deleteFrom('llm_calls').execute();
        return;
      case 'audit_log':
        await this.db.deleteFrom('audit_log').execute();
        return;
      default:
        throw new NotFoundError('admin_entity', entity);
    }
  }
}
