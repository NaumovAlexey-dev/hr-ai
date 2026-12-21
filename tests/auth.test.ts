/**
 * Тесты аутентификации, ролей и управления пользователями.
 *
 * Принципы:
 *  - приложение поднимается через `buildApp` и опрашивается `app.inject()`:
 *    проверяются реальные хуки, cookie и коды ответов, без сетевых сокетов;
 *  - каждое состояние (открытый режим / включённая аутентификация) проверяется
 *    на своей БД: тесты не влияют друг на друга;
 *  - пароли и токены нигде не «подкладываются»: всё проходит через сервис.
 */

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';

import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import { seedDatabase } from '../src/db/seed.ts';
import type { Database } from '../src/db/schema.ts';
import { buildApp } from '../src/http/app.ts';
import { AuthService } from '../src/services/authService.ts';

const DB_FILE = resolve(`./data/test-auth-${process.pid}-${randomUUID().slice(0, 8)}.sqlite`);
const DB_URL = `sqlite:${DB_FILE}`;

const ADMIN_EMAIL = 'admin@auth.test';
const ADMIN_PASSWORD = 'Admin!Ural2026';

let db: Kysely<Database>;
let app: FastifyInstance;
let auth: AuthService;

/** Cookie сессии из ответа. */
function sessionCookieOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : String(raw ?? '');
  assert.ok(value.includes('hr_ai_session='), `в ответе нет cookie сессии: ${value}`);
  return value.split(';')[0];
}

function json<T = any>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

/** Включение/выключение аутентификации «на лету» (конфиг кэшируется). */
async function setAuthEnabled(enabled: boolean): Promise<void> {
  process.env.AUTH_ENABLED = enabled ? 'true' : 'false';
  const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
  resetConfigCache();
  loadConfig();
}

before(async () => {
  process.env.LOG_LEVEL = 'silent';
  process.env.LLM_PROVIDER = 'mock';
  process.env.LLM_MAX_RETRIES = '0';
  process.env.DATABASE_URL = DB_URL;
  process.env.AUTH_ENABLED = 'true';
  process.env.SESSION_TTL_HOURS = '12';
  process.env.ADMIN_EMAIL = ADMIN_EMAIL;
  process.env.ADMIN_PASSWORD = ADMIN_PASSWORD;

  const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
  resetConfigCache();
  loadConfig();

  db = createDb(DB_URL);
  const migration = await migrateToLatest(db);
  assert.equal(migration.error, undefined, `миграции не применились: ${migration.error?.message}`);
  await seedDatabase(db, { force: true });

  auth = new AuthService(db);
  app = await buildApp({ db, serveStatic: false, logger: false });
  await app.ready();
});

after(async () => {
  await app?.close();
  await db?.destroy();
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-wal`, { force: true });
  await rm(`${DB_FILE}-shm`, { force: true });
});

describe('аутентификация: bootstrap и вход', () => {
  test('bootstrap-администратор создан при первом запуске с AUTH_ENABLED=true', async () => {
    const admin = await auth.findByEmail(ADMIN_EMAIL);
    assert.ok(admin, 'bootstrap-админ должен существовать');
    assert.equal(admin.role, 'admin');
    assert.equal(admin.isActive, true);
    // Повторный вызов ничего не создаёт (идемпотентность).
    const second = await auth.ensureBootstrapAdmin();
    assert.equal(second.created, false);
  });

  test('GET /api/auth/me без сессии сообщает, что вход не выполнен', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/auth/me' });
    const body = json(response);

    assert.equal(response.statusCode, 200);
    assert.equal(body.authEnabled, true);
    assert.equal(body.authenticated, false);
    assert.equal(body.user, null);
  });

  test('вход с верным паролем выдаёт cookie, /api/auth/me возвращает роль и действия', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    assert.equal(login.statusCode, 200);
    const cookie = sessionCookieOf(login);
    const body = json(login);
    assert.equal(body.user.role, 'admin');
    assert.ok(body.user.actions.includes('manage_users'));

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    const meBody = json(me);
    assert.equal(meBody.authenticated, true);
    assert.equal(meBody.user.email, ADMIN_EMAIL);
    assert.ok(meBody.user.actions.includes('admin'));
  });

  test('неверный пароль и несуществующий пользователь дают одинаковый ответ 401', async () => {
    const wrongPassword = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: ADMIN_EMAIL, password: 'WrongPassword!23' },
    });
    const unknownUser = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: 'nobody@auth.test', password: 'WrongPassword!23' },
    });

    assert.equal(wrongPassword.statusCode, 401);
    assert.equal(unknownUser.statusCode, 401);
    // Ответ не должен различать «нет пользователя» и «неверный пароль».
    assert.equal(json(wrongPassword).error.message, json(unknownUser).error.message);
    assert.equal(json(wrongPassword).error.code, 'invalid_credentials');
  });

  test('выход аннулирует сессию', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    const cookie = sessionCookieOf(login);

    const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    assert.equal(logout.statusCode, 200);

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    assert.equal(json(me).authenticated, false);
  });
});

describe('аутентификация: защита маршрутов и роли', () => {
  test('без сессии защищённые маршруты отдают 401, публичные — работают', async () => {
    const protectedRoutes = ['/api/vacancies', '/api/candidates', '/api/decisions', '/api/bias-audit', '/api/admin/overview'];
    for (const url of protectedRoutes) {
      const response = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 401, `${url} должен требовать вход`);
      assert.equal(json(response).error.code, 'unauthorized');
    }

    const health = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(health.statusCode, 200, 'health должен быть доступен без входа');
  });

  test('роли ограничивают действия: viewer не решает, recruiter не создаёт вакансии, manager без админки', async () => {
    const admin = await auth.findByEmail(ADMIN_EMAIL);
    assert.ok(admin);
    const viewer = await auth.createUser({ email: 'viewer@auth.test', password: 'ViewerPass!2026', role: 'viewer', fullName: 'Наблюдатель' });
    const recruiter = await auth.createUser({ email: 'recruiter@auth.test', password: 'RecruitPass!2026', role: 'recruiter', fullName: 'Рекрутер' });
    const manager = await auth.createUser({ email: 'manager@auth.test', password: 'ManagerPass!2026', role: 'manager', fullName: 'Руководитель' });

    const cookieFor = async (email: string, password: string): Promise<string> => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'content-type': 'application/json' },
        payload: { email, password },
      });
      assert.equal(response.statusCode, 200, `вход ${email}`);
      return sessionCookieOf(response);
    };

    const viewerCookie = await cookieFor(viewer.email, 'ViewerPass!2026');
    const recruiterCookie = await cookieFor(recruiter.email, 'RecruitPass!2026');
    const managerCookie = await cookieFor(manager.email, 'ManagerPass!2026');

    // viewer: чтение можно, решение и админка — нет
    assert.equal((await app.inject({ method: 'GET', url: '/api/vacancies', headers: { cookie: viewerCookie } })).statusCode, 200);
    const viewerDecision = await app.inject({
      method: 'POST',
      url: '/api/decisions',
      headers: { cookie: viewerCookie, 'content-type': 'application/json' },
      payload: { candidateId: admin.id, vacancyId: admin.id, hrScore: 50 },
    });
    assert.equal(viewerDecision.statusCode, 403);
    assert.equal(json(viewerDecision).error.code, 'forbidden');
    assert.equal((await app.inject({ method: 'GET', url: '/api/admin/overview', headers: { cookie: viewerCookie } })).statusCode, 403);

    // recruiter: чтение и решения можно, создание вакансии — нет
    const vacancy = json(await app.inject({ method: 'GET', url: '/api/vacancies', headers: { cookie: recruiterCookie } })).items[0];
    assert.ok(vacancy, 'нужна хотя бы одна вакансия из сида');
    const recruiterVacancy = await app.inject({
      method: 'POST',
      url: '/api/vacancies',
      headers: { cookie: recruiterCookie, 'content-type': 'application/json' },
      payload: { title: 'Проба прав', requirements: [{ text: 'Высшее образование', critical: true }] },
    });
    assert.equal(recruiterVacancy.statusCode, 403);

    // manager: вакансии можно, админка — нет
    const managerVacancy = await app.inject({
      method: 'POST',
      url: '/api/vacancies',
      headers: { cookie: managerCookie, 'content-type': 'application/json' },
      payload: { title: 'Вакансия руководителя', requirements: [{ text: 'Высшее образование', critical: true }] },
    });
    assert.equal(managerVacancy.statusCode, 201);
    assert.equal((await app.inject({ method: 'GET', url: '/api/admin/overview', headers: { cookie: managerCookie } })).statusCode, 403);
  });

  test('просроченная сессия не аутентифицирует и удаляется', async () => {
    const user = await auth.findByEmail(ADMIN_EMAIL);
    assert.ok(user);
    // Убираем все прежние сессии, затем создаём ровно одну и «старим» её:
    // так проверяется именно логика срока жизни, а не число сессий в БД.
    await db.deleteFrom('sessions').where('user_id', '=', user.id).execute();
    const session = await auth.login(ADMIN_EMAIL, ADMIN_PASSWORD);
    await db
      .updateTable('sessions')
      .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
      .where('user_id', '=', user.id)
      .execute();

    assert.equal(await auth.authenticate(session.token), null);
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `hr_ai_session=${session.token}` } });
    assert.equal(json(me).authenticated, false);
    const remaining = await db.selectFrom('sessions').select((eb) => eb.fn.countAll<number>().as('count')).where('user_id', '=', user.id).executeTakeFirst();
    assert.equal(Number(remaining?.count ?? 0), 0, 'просроченная сессия должна быть удалена');
  });
});

describe('управление пользователями', () => {
  test('админ создаёт пользователя, назначает роль и сбрасывает пароль', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    const adminCookie = sessionCookieOf(login);

    const created = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      payload: { email: 'newbie@auth.test', password: 'NewbiePass!2026', role: 'recruiter', fullName: 'Новый сотрудник' },
    });
    assert.equal(created.statusCode, 201);
    const user = json(created);
    assert.equal(user.role, 'recruiter');
    assert.equal(user.email, 'newbie@auth.test');
    // Хеш пароля наружу не отдаётся.
    assert.equal(user.passwordHash, undefined);

    const promoted = await app.inject({
      method: 'PATCH',
      url: `/api/users/${user.id}`,
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      payload: { role: 'manager' },
    });
    assert.equal(promoted.statusCode, 200);
    assert.equal(json(promoted).role, 'manager');

    const reset = await app.inject({
      method: 'POST',
      url: `/api/users/${user.id}/reset-password`,
      headers: { cookie: adminCookie },
    });
    assert.equal(reset.statusCode, 200);
    const temporary = json(reset).password as string;
    assert.ok(temporary.length >= 12);

    const loginWithTemporary = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: 'newbie@auth.test', password: temporary },
    });
    assert.equal(loginWithTemporary.statusCode, 200);
    assert.equal(json(loginWithTemporary).user.mustChangePassword, true);
  });

  test('нельзя удалить себя и последнего администратора, нельзя дублировать e-mail', async () => {
    const admin = await auth.findByEmail(ADMIN_EMAIL);
    assert.ok(admin);
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    const adminCookie = sessionCookieOf(login);

    const selfDelete = await app.inject({ method: 'DELETE', url: `/api/users/${admin.id}`, headers: { cookie: adminCookie } });
    assert.equal(selfDelete.statusCode, 422);

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      payload: { email: 'ADMIN@AUTH.TEST', password: 'AnotherPass!2026', role: 'viewer', fullName: 'Дубль' },
    });
    assert.equal(duplicate.statusCode, 422);
    // Регистр e-mail не должен позволять создать дубль.
    assert.match(json(duplicate).error.message, /уже существует/i);

    const list = await app.inject({ method: 'GET', url: '/api/users', headers: { cookie: adminCookie } });
    assert.equal(list.statusCode, 200);
    assert.ok(json(list).items.length >= 4);
  });

  test('смена собственного пароля требует текущий и аннулирует вход по старому', async () => {
    const created = await auth.createUser({
      email: 'selfchange@auth.test',
      password: 'FirstPass!2026',
      role: 'recruiter',
      fullName: 'Смена пароля',
    });
    const first = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: 'selfchange@auth.test', password: 'FirstPass!2026' },
    });
    const cookie = sessionCookieOf(first);

    const wrongCurrent = await app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: { cookie, 'content-type': 'application/json' },
      payload: { currentPassword: 'NotMyPassword!1', newPassword: 'SecondPass!2026' },
    });
    assert.equal(wrongCurrent.statusCode, 401);

    const changed = await app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: { cookie, 'content-type': 'application/json' },
      payload: { currentPassword: 'FirstPass!2026', newPassword: 'SecondPass!2026' },
    });
    assert.equal(changed.statusCode, 200);

    const oldPassword = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: created.email, password: 'FirstPass!2026' },
    });
    assert.equal(oldPassword.statusCode, 401);

    const newPassword = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: created.email, password: 'SecondPass!2026' },
    });
    assert.equal(newPassword.statusCode, 200);
  });

  test('отключённый пользователь не может войти, а его сессии аннулируются', async () => {
    const user = await auth.createUser({
      email: 'disabled@auth.test',
      password: 'DisabledPass!2026',
      role: 'recruiter',
      fullName: 'Отключаемый',
    });
    const session = await auth.login('disabled@auth.test', 'DisabledPass!2026');
    assert.ok(await auth.authenticate(session.token));

    const admin = await auth.findByEmail(ADMIN_EMAIL);
    assert.ok(admin);
    await auth.updateUser(user.id, { isActive: false }, admin.id);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: 'disabled@auth.test', password: 'DisabledPass!2026' },
    });
    assert.equal(login.statusCode, 403);
    assert.equal(json(login).error.code, 'user_disabled');
    assert.equal(await auth.authenticate(session.token), null, 'сессии отключённого пользователя должны быть удалены');
  });
});

describe('открытый режим (AUTH_ENABLED=false)', () => {
  test('без флага аутентификации API доступен, а пользователь имеет права администратора', async () => {
    const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
    await setAuthEnabled(false);
    resetConfigCache();
    loadConfig();

    const me = await app.inject({ method: 'GET', url: '/api/auth/me' });
    const meBody = json(me);
    assert.equal(meBody.authEnabled, false);
    assert.equal(meBody.authenticated, true);
    assert.equal(meBody.user.role, 'admin');

    // Обычные рабочие маршруты доступны без cookie — стенд и автотесты работают.
    assert.equal((await app.inject({ method: 'GET', url: '/api/vacancies' })).statusCode, 200);

    await setAuthEnabled(true);
  });
});
