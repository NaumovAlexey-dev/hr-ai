import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema.ts';
import { booleanColumnType, type DialectName } from '../dialect.ts';

/**
 * Миграция 003: аутентификация и роли.
 *
 * Решения:
 *  - **Пароли никогда не хранятся в открытом виде**: только scrypt-хеш и соль
 *    (см. src/lib/password.ts). Формат хранения версионирован, поэтому
 *    параметры хеширования можно ужесточать без сброса паролей.
 *  - **В БД лежит хеш токена сессии, а не токен.** Утечка дампа не даёт
 *    возможности войти под пользователем; сравнение — по SHA-256.
 *  - **Уникальный индекс по email без учёта регистра**: `Иван@` и `иван@` —
 *    один человек. Индекс создаётся по `lower(email)` (expression index),
 *    это работает и в SQLite, и в PostgreSQL.
 *  - Удаление пользователя каскадно убирает его сессии.
 */
export function forDialect(dialect: DialectName): {
  up: (db: Kysely<Database>) => Promise<void>;
  down: (db: Kysely<Database>) => Promise<void>;
} {
  return {
    up: (db) => up(db, dialect),
    down: (db) => down(db),
  };
}

export async function up(db: Kysely<Database>, dialect: DialectName = 'sqlite'): Promise<void> {
  const bool = booleanColumnType(dialect);

  await db.schema
    .createTable('users')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('email', 'text', (c) => c.notNull())
    .addColumn('password_hash', 'text', (c) => c.notNull())
    .addColumn('password_salt', 'text', (c) => c.notNull())
    // admin | manager | recruiter | viewer
    .addColumn('role', 'text', (c) => c.notNull())
    .addColumn('full_name', 'text', (c) => c.notNull())
    .addColumn('is_active', bool, (c) => c.notNull().defaultTo(true))
    .addColumn('must_change_password', bool, (c) => c.notNull().defaultTo(false))
    .addColumn('last_login_at', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .execute();

  // Уникальность e-mail без учёта регистра: выражение в индексе поддерживают
  // обе целевые СУБД, в отличие от коллаций.
  await sql`create unique index idx_users_email_lower on users (lower(email))`.execute(db);
  await db.schema.createIndex('idx_users_role').on('users').columns(['role']).execute();

  await db.schema
    .createTable('sessions')
    .addColumn('id', 'text', (c) => c.primaryKey())
    // sha256 от токена: сам токен живёт только в cookie клиента.
    .addColumn('token_hash', 'text', (c) => c.notNull())
    .addColumn('user_id', 'text', (c) => c.notNull().references('users.id').onDelete('cascade'))
    .addColumn('expires_at', 'text', (c) => c.notNull())
    .addColumn('user_agent', 'text')
    .addColumn('ip', 'text')
    .addColumn('created_at', 'text', (c) => c.notNull())
    .execute();

  await db.schema.createIndex('idx_sessions_token').on('sessions').columns(['token_hash']).unique().execute();
  await db.schema.createIndex('idx_sessions_user').on('sessions').columns(['user_id']).execute();
  // Индекс по сроку жизни нужен регулярной чистке просроченных сессий.
  await db.schema.createIndex('idx_sessions_expires').on('sessions').columns(['expires_at']).execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('sessions').ifExists().execute();
  await db.schema.dropTable('users').ifExists().execute();
}
