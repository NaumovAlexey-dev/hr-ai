import { DatabaseSync } from 'node:sqlite';
import {
  CompiledQuery,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  type DatabaseConnection,
  type DatabaseIntrospector,
  type Dialect,
  type DialectAdapter,
  type Driver,
  type Kysely,
  type QueryCompiler,
  type QueryResult,
} from 'kysely';

/**
 * Диалект Kysely поверх встроенного в Node модуля `node:sqlite`.
 *
 * Зачем он нужен вместо better-sqlite3:
 *  - `node:sqlite` не является нативным аддоном, поэтому не зависит от ABI
 *    Node (у better-sqlite3 встречаются падения при финализации statement на
 *    новых версиях Node) и не требует сборки/прекомпиляции при установке;
 *  - нулевая установка важна для демонстрационного и CI-контура: `npm install`
 *    не должен компилировать C++.
 *
 * Ограничения (сознательные):
 *  - реализованы методы, которые действительно используются приложением:
 *    executeQuery, beginTransaction/commit/rollback, интроспекция (нужна
 *    мигратору Kysely для проверки собственных таблиц);
 *  - streamQuery не реализован: потоковая обработка больших выборок в этой
 *    системе не применяется (данные небольшие, ответы формируются целиком);
 *  - параметры передаются позиционно; булевы значения нормализуются плагином
 *    BooleanNormalizerPlugin до 1/0.
 */
export class NodeSqliteDialect implements Dialect {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  createDriver(): Driver {
    return new NodeSqliteDriver(this.file);
  }

  createQueryCompiler(): QueryCompiler {
    return new SqliteQueryCompiler();
  }

  createAdapter(): DialectAdapter {
    return new SqliteAdapter();
  }

  createIntrospector(db: Kysely<unknown>): DatabaseIntrospector {
    // Штатный интроспектор SQLite: он читает sqlite_master и pragma-таблицы
    // обычными SELECT-запросами, поэтому работает поверх нашего соединения.
    // Нужен, в частности, мигратору Kysely для проверки наличия своих таблиц.
    return new SqliteIntrospector(db);
  }
}

class NodeSqliteDriver implements Driver {
  private readonly file: string;
  private connection: NodeSqliteConnection | null = null;

  constructor(file: string) {
    this.file = file;
  }

  async init(): Promise<void> {
    if (!this.connection) this.connection = new NodeSqliteConnection(this.file);
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    if (!this.connection) await this.init();
    return this.connection as NodeSqliteConnection;
  }

  async beginTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('begin'));
  }

  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('commit'));
  }

  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('rollback'));
  }

  async releaseConnection(): Promise<void> {
    // Единственное соединение живёт до destroy(); освобождать нечего.
  }

  async destroy(): Promise<void> {
    this.connection?.close();
    this.connection = null;
  }
}

class NodeSqliteConnection implements DatabaseConnection {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    // WAL и busy_timeout воспроизводят настройки, привычные для SQLite-контура.
    if (file !== ':memory:') this.db.exec('pragma journal_mode = WAL');
    this.db.exec('pragma foreign_keys = ON');
    this.db.exec('pragma busy_timeout = 5000');
  }

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const { sql, parameters } = compiledQuery;
    const statement = this.db.prepare(sql);
    const isReadOnly = statement.columns().length > 0;

    if (isReadOnly) {
      const rows = statement.all(...(parameters as Array<string | number | null>)) as R[];
      return { rows };
    }
    const result = statement.run(...(parameters as Array<string | number | null>));
    return {
      rows: [],
      numAffectedRows: BigInt(result.changes ?? 0),
    };
  }

  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error('Потоковые запросы (streamQuery) не используются приложением и не реализованы.');
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Соединение могло быть уже закрыто — при повторном вызове это не ошибка.
    }
  }
}
