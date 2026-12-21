import { createHash, randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { getConfig } from '../config/env.ts';
import { DomainError, ValidationError } from '../domain/types.ts';
import { actionsFor, isRole, type Action, type Role } from '../domain/roles.ts';
import { generatePassword, hashPassword, validatePasswordStrength, verifyPassword } from '../lib/password.ts';
import { newId, nowIso } from '../lib/ids.ts';
import { childLogger } from '../lib/logger.ts';

/**
 * Сервис аутентификации.
 *
 * Модель безопасности:
 *  - пароль хранится как scrypt-хеш + соль (см. lib/password.ts);
 *  - сессия — случайный 32-байтный токен; в БД лежит только его SHA-256,
 *    поэтому дамп базы не позволяет войти под пользователем;
 *  - срок жизни сессии проверяется на каждом запросе, просроченные удаляются;
 *  - при `AUTH_ENABLED=false` система работает в открытом режиме: сервис
 *    возвращает виртуального администратора, а пароли/сессии не участвуют.
 *    Это осознанный компромисс для демонстрационного контура — в проде флаг
 *    обязательно включён.
 */

const log = childLogger({ module: 'auth' });

export const SESSION_COOKIE = 'hr_ai_session';

/** Максимальное число неудачных попыток входа подряд (защита от перебора). */
const MAX_LOGIN_ATTEMPTS = 8;
/** Окно, в котором считаются попытки. */
const LOGIN_WINDOW_MS = 10 * 60 * 1000;

export interface AuthenticatedUser {
  id: string;
  email: string;
  fullName: string;
  role: Role;
  mustChangePassword: boolean;
  /** Доступные действия — интерфейс использует их вместо проверок роли. */
  actions: Action[];
}

export interface SessionIssue {
  token: string;
  expiresAt: string;
  user: AuthenticatedUser;
}

/** Виртуальный пользователь открытого режима. */
function openModeUser(): AuthenticatedUser {
  return {
    id: 'open-mode',
    email: 'open-mode@local',
    fullName: 'Открытый режим (без аутентификации)',
    role: 'admin',
    mustChangePassword: false,
    actions: actionsFor('admin'),
  };
}

/** Приводит пользователя к виду, безопасному для передачи в API и интерфейс. */
export function toAuthenticatedUser(row: {
  id: string;
  email: string;
  fullName: string;
  role: string;
  mustChangePassword: boolean;
}): AuthenticatedUser {
  const role: Role = isRole(row.role) ? row.role : 'viewer';
  return {
    id: row.id,
    email: row.email,
    fullName: row.fullName,
    role,
    mustChangePassword: row.mustChangePassword,
    actions: actionsFor(role),
  };
}

/**
 * Строка таблицы users (snake_case) и её доменное представление (camelCase).
 * Разделение принципиально: наружу (в API и бизнес-логику) пароли не выходят,
 * а внутри сервиса нужны именно поля БД.
 */
export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  password_salt: string;
  role: string;
  full_name: string;
  is_active: boolean | number;
  must_change_password: boolean | number;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  passwordSalt: string;
  role: Role;
  fullName: string;
  isActive: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export class AuthService {
  private readonly db: Kysely<Database>;
  /** Счётчик неудачных входов в памяти: пароль не должен блокироваться в БД. */
  private readonly attempts = new Map<string, { count: number; firstAt: number }>();

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  get enabled(): boolean {
    return getConfig().AUTH_ENABLED;
  }

  /**
   * Bootstrap: при включённой аутентификации и пустой таблице пользователей
   * создаётся администратор. Пароль берётся из `ADMIN_PASSWORD`, иначе
   * генерируется и один раз печатается в лог — иначе войти было бы нечем.
   */
  async ensureBootstrapAdmin(): Promise<{ created: boolean; email?: string; generatedPassword?: string }> {
    if (!this.enabled) return { created: false };

    const existing = await this.db.selectFrom('users').select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirst();
    if (Number(existing?.count ?? 0) > 0) {
      await this.cleanupExpiredSessions();
      return { created: false };
    }

    const config = getConfig();
    const configured = config.ADMIN_PASSWORD.trim();
    const password = configured.length >= 8 ? configured : generatePassword(18);
    const check = validatePasswordStrength(password);
    if (!check.ok) {
      throw new ValidationError(`Пароль bootstrap-администратора не проходит политику: ${check.reason}`);
    }

    await this.createUser({
      email: config.ADMIN_EMAIL,
      password,
      role: 'admin',
      fullName: config.ADMIN_NAME,
      mustChangePassword: configured.length === 0,
    });

    if (configured.length === 0) {
      log.warn(
        { email: config.ADMIN_EMAIL, password },
        'создан bootstrap-администратор со сгенерированным паролем — сохраните его и смените после входа',
      );
      return { created: true, email: config.ADMIN_EMAIL, generatedPassword: password };
    }
    log.info({ email: config.ADMIN_EMAIL }, 'создан bootstrap-администратор из ADMIN_PASSWORD');
    return { created: true, email: config.ADMIN_EMAIL };
  }

  async createUser(input: {
    email: string;
    password: string;
    role: Role;
    fullName: string;
    mustChangePassword?: boolean;
  }): Promise<UserRecord> {
    const email = normalizeEmail(input.email);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new ValidationError('Некорректный e-mail пользователя', { email });
    }
    if (!isRole(input.role)) {
      throw new ValidationError('Неизвестная роль', { role: input.role });
    }
    const strength = validatePasswordStrength(input.password);
    if (!strength.ok) {
      throw new ValidationError(strength.reason ?? 'Слабый пароль', { field: 'password' });
    }

    const duplicate = await this.findByEmail(email);
    if (duplicate) {
      throw new ValidationError('Пользователь с таким e-mail уже существует', { email });
    }

    const { hash, salt } = await hashPassword(input.password);
    const now = nowIso();
    const id = newId();
    await this.db
      .insertInto('users')
      .values({
        id,
        email,
        password_hash: hash,
        password_salt: salt,
        role: input.role,
        full_name: input.fullName.trim() || email,
        is_active: true,
        must_change_password: input.mustChangePassword ?? false,
        last_login_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();

    await this.audit('user', id, 'created', { email, role: input.role });
    log.info({ userId: id, email, role: input.role }, 'пользователь создан');

    const created = await this.findById(id);
    if (!created) throw new DomainError('user_not_created', 'Не удалось создать пользователя', 500);
    return created;
  }

  /** Вход по e-mail и паролю. Возвращает токен сессии или бросает ошибку. */
  async login(email: string, password: string, context: { userAgent?: string | null; ip?: string | null } = {}): Promise<SessionIssue> {
    const normalized = normalizeEmail(email);
    this.assertNotThrottled(normalized);

    const row = await this.findByEmail(normalized);
    // Одинаковый текст ошибки для «нет пользователя» и «неверный пароль»:
    // иначе по ответу можно перебором выяснять, какие e-mail зарегистрированы.
    const invalid = new DomainError('invalid_credentials', 'Неверный e-mail или пароль', 401);

    if (!row) {
      await this.registerFailure(normalized);
      throw invalid;
    }
    if (!row.isActive) {
      await this.registerFailure(normalized);
      throw new DomainError('user_disabled', 'Учётная запись отключена администратором', 403);
    }

    const ok = await verifyPassword(password, { hash: row.passwordHash, salt: row.passwordSalt });
    if (!ok) {
      await this.registerFailure(normalized);
      throw invalid;
    }

    this.attempts.delete(normalized);

    const token = randomBytes(32).toString('hex');
    const tokenHash = sha256(token);
    const config = getConfig();
    const expiresAt = new Date(Date.now() + config.SESSION_TTL_HOURS * 3600 * 1000).toISOString();
    const now = nowIso();

    await this.db
      .insertInto('sessions')
      .values({
        id: newId(),
        token_hash: tokenHash,
        user_id: row.id,
        expires_at: expiresAt,
        user_agent: context.userAgent ?? null,
        ip: context.ip ?? null,
        created_at: now,
      })
      .execute();

    await this.db.updateTable('users').set({ last_login_at: now, updated_at: now }).where('id', '=', row.id).execute();
    await this.audit('user', row.id, 'login', { email: normalized, ip: context.ip ?? null });

    log.info({ userId: row.id, email: normalized, role: row.role }, 'вход выполнен');
    return { token, expiresAt, user: toAuthenticatedUser(row) };
  }

  /** Проверка сессии по токену из cookie. */
  async authenticate(token: string | null | undefined): Promise<AuthenticatedUser | null> {
    if (!this.enabled) return openModeUser();
    if (!token) return null;

    const tokenHash = sha256(token);
    const row = await this.db
      .selectFrom('sessions')
      .innerJoin('users', 'users.id', 'sessions.user_id')
      .select([
        'users.id as id',
        'users.email as email',
        'users.full_name as full_name',
        'users.role as role',
        'users.must_change_password as must_change_password',
        'users.is_active as is_active',
        'sessions.expires_at as expires_at',
      ])
      .where('sessions.token_hash', '=', tokenHash)
      .executeTakeFirst();

    if (!row) return null;
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await this.db.deleteFrom('sessions').where('token_hash', '=', tokenHash).execute();
      return null;
    }
    if (!row.is_active) return null;

    return toAuthenticatedUser({
      id: row.id,
      email: row.email,
      fullName: row.full_name,
      role: row.role,
      mustChangePassword: Boolean(row.must_change_password),
    });
  }

  /** Выход: удаляется только текущая сессия (остальные устройства не трогаем). */
  async logout(token: string | null | undefined): Promise<void> {
    if (!token) return;
    const tokenHash = sha256(token);
    const deleted = await this.db.deleteFrom('sessions').where('token_hash', '=', tokenHash).executeTakeFirst();
    if (Number(deleted?.numDeletedRows ?? 0) > 0) {
      await this.audit('session', tokenHash.slice(0, 12), 'logout', {});
    }
  }

  /** Смена своего пароля: требует знания текущего. */
  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    const row = await this.findById(userId);
    if (!row) throw new DomainError('user_not_found', 'Пользователь не найден', 404);

    const ok = await verifyPassword(currentPassword, { hash: row.passwordHash, salt: row.passwordSalt });
    if (!ok) throw new DomainError('invalid_credentials', 'Текущий пароль указан неверно', 401);

    const strength = validatePasswordStrength(newPassword);
    if (!strength.ok) throw new ValidationError(strength.reason ?? 'Слабый пароль', { field: 'newPassword' });

    const { hash, salt } = await hashPassword(newPassword);
    const now = nowIso();
    await this.db
      .updateTable('users')
      .set({ password_hash: hash, password_salt: salt, must_change_password: false, updated_at: now })
      .where('id', '=', userId)
      .execute();
    await this.audit('user', userId, 'password_changed', {});
    log.info({ userId }, 'пароль изменён');
  }

  /** Сброс пароля администратором: возвращает новый временный пароль. */
  /**
   * Сброс пароля пользователя.
   *
   * `explicitPassword` передаётся, когда пароль берут из хранилища секретов при
   * развёртывании или из CLI администратора. Если не передан — генерируется
   * случайный: он показывается один раз и требует смены при входе.
   */
  async resetPassword(userId: string, actorId: string, explicitPassword?: string): Promise<{ password: string }> {
    const row = await this.findById(userId);
    if (!row) throw new DomainError('user_not_found', 'Пользователь не найден', 404);
    const explicit = Boolean(explicitPassword && explicitPassword.length > 0);
    const password = explicit ? explicitPassword! : generatePassword(16);
    const check = validatePasswordStrength(password);
    if (!check.ok) throw new ValidationError(`Пароль не проходит политику: ${check.reason}`);
    // Явно заданный пароль считаем осознанным: его берут из хранилища секретов
    // или задаёт администратор, и требовать смены при первом входе не нужно.
    // Сгенерированный — одноразовый, его сотрудник обязан сменить.
    const mustChange = !explicit;
    const { hash, salt } = await hashPassword(password);
    const now = nowIso();
    await this.db
      .updateTable('users')
      .set({ password_hash: hash, password_salt: salt, must_change_password: mustChange, updated_at: now })
      .where('id', '=', userId)
      .execute();
    // Все сессии пользователя аннулируются: старый пароль больше не действует.
    await this.db.deleteFrom('sessions').where('user_id', '=', userId).execute();
    await this.audit('user', userId, 'password_reset', { by: actorId });
    return { password };
  }

  async listUsers(): Promise<UserRecord[]> {
    const rows = await this.db.selectFrom('users').selectAll().orderBy('created_at', 'asc').execute();
    return rows.map((row) => this.mapUser(row));
  }

  async findById(id: string): Promise<UserRecord | null> {
    const row = await this.db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst();
    return row ? this.mapUser(row) : null;
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    // Сравнение без учёта регистра: индекс создан по lower(email).
    const row = await this.db
      .selectFrom('users')
      .selectAll()
      .where((eb) => eb.fn('lower', [eb.ref('email')]), '=', normalizeEmail(email))
      .executeTakeFirst();
    return row ? this.mapUser(row) : null;
  }

  async updateUser(
    id: string,
    patch: Partial<{ role: Role; fullName: string; isActive: boolean }>,
    actorId: string,
  ): Promise<UserRecord> {
    const current = await this.findById(id);
    if (!current) throw new DomainError('user_not_found', 'Пользователь не найден', 404);
    if (patch.role !== undefined && !isRole(patch.role)) {
      throw new ValidationError('Неизвестная роль', { role: patch.role });
    }
    // Нельзя оставить систему без администратора: проверяем и понижение роли,
    // и отключение последнего активного админа.
    const losesAdmin =
      (patch.role !== undefined && patch.role !== 'admin' && current.role === 'admin') ||
      (patch.isActive === false && current.role === 'admin');
    if (losesAdmin) {
      const admins = await this.activeAdminCount();
      if (admins <= 1) {
        throw new ValidationError('Нельзя лишить прав или отключить последнего активного администратора', { userId: id });
      }
    }

    const now = nowIso();
    const update: Record<string, unknown> = { updated_at: now };
    if (patch.role !== undefined) update.role = patch.role;
    if (patch.fullName !== undefined) update.full_name = patch.fullName.trim() || current.email;
    if (patch.isActive !== undefined) update.is_active = patch.isActive;
    await this.db.updateTable('users').set(update).where('id', '=', id).execute();
    if (patch.isActive === false) {
      await this.db.deleteFrom('sessions').where('user_id', '=', id).execute();
    }
    await this.audit('user', id, 'updated', { ...patch, by: actorId });
    const updated = await this.findById(id);
    if (!updated) throw new DomainError('user_not_found', 'Пользователь не найден', 404);
    return updated;
  }

  /** Удаление пользователя с защитой от «выстрела себе в ногу». */
  async deleteUser(id: string, actorId: string): Promise<void> {
    if (id === actorId) {
      throw new ValidationError('Нельзя удалить собственную учётную запись', { userId: id });
    }
    const current = await this.findById(id);
    if (!current) throw new DomainError('user_not_found', 'Пользователь не найден', 404);
    if (current.role === 'admin' && (await this.activeAdminCount()) <= 1) {
      throw new ValidationError('Нельзя удалить последнего активного администратора', { userId: id });
    }
    await this.db.deleteFrom('users').where('id', '=', id).execute();
    await this.audit('user', id, 'deleted', { email: current.email, by: actorId });
    log.warn({ userId: id, actorId }, 'пользователь удалён');
  }

  async activeAdminCount(): Promise<number> {
    const row = await this.db
      .selectFrom('users')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('role', '=', 'admin')
      .where('is_active', '=', true)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  /** Удаление просроченных сессий: вызывается на старте и периодически. */
  async cleanupExpiredSessions(): Promise<number> {
    const result = await this.db.deleteFrom('sessions').where('expires_at', '<=', nowIso()).executeTakeFirst();
    const removed = Number(result?.numDeletedRows ?? 0);
    if (removed > 0) log.debug({ removed }, 'удалены просроченные сессии');
    return removed;
  }

  /* ------------------------- защита от перебора ------------------------- */

  private assertNotThrottled(email: string): void {
    const entry = this.attempts.get(email);
    if (!entry) return;
    if (Date.now() - entry.firstAt > LOGIN_WINDOW_MS) {
      this.attempts.delete(email);
      return;
    }
    if (entry.count >= MAX_LOGIN_ATTEMPTS) {
      const minutes = Math.ceil((LOGIN_WINDOW_MS - (Date.now() - entry.firstAt)) / 60000);
      throw new DomainError(
        'too_many_attempts',
        `Слишком много неудачных попыток входа. Повторите через ${minutes} мин.`,
        429,
      );
    }
  }

  private async registerFailure(email: string): Promise<void> {
    const entry = this.attempts.get(email);
    if (!entry || Date.now() - entry.firstAt > LOGIN_WINDOW_MS) {
      this.attempts.set(email, { count: 1, firstAt: Date.now() });
      return;
    }
    entry.count += 1;
    if (entry.count >= MAX_LOGIN_ATTEMPTS) {
      log.warn({ email, attempts: entry.count }, 'превышено число неудачных попыток входа');
      await this.audit('user', email, 'login_blocked', { attempts: entry.count });
    }
  }

  private mapUser(row: UserRow): UserRecord {
    return {
      id: row.id,
      email: row.email,
      passwordHash: row.password_hash,
      passwordSalt: row.password_salt,
      role: isRole(row.role) ? row.role : 'viewer',
      fullName: row.full_name,
      isActive: Boolean(row.is_active),
      mustChangePassword: Boolean(row.must_change_password),
      lastLoginAt: row.last_login_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private async audit(entity: string, entityId: string, action: string, payload: Record<string, unknown>): Promise<void> {
    await this.db
      .insertInto('audit_log')
      .values({
        id: newId(),
        entity,
        entity_id: entityId,
        action,
        actor: 'system',
        payload: JSON.stringify(payload),
        created_at: nowIso(),
      })
      .execute();
  }
}

export function normalizeEmail(value: string): string {
  return String(value ?? '').trim().toLowerCase();
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
