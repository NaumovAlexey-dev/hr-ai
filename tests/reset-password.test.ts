/**
 * Сброс пароля из командной строки.
 *
 * Проверяем аварийный путь: пароль единственного администратора утерян, войти
 * некому, и маршрут `/api/users/:id/reset-password` недоступен. Команда должна
 * вернуть доступ и при этом не оставить старый пароль действующим.
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Kysely } from 'kysely';
import { createDb } from '../src/db/connection.ts';
import { migrateToLatest } from '../src/db/migrator.ts';
import type { Database } from '../src/db/schema.ts';
import { AuthService } from '../src/services/authService.ts';

let db: Kysely<Database>;
let auth: AuthService;

before(async () => {
  // Аутентификация должна быть включена: при AUTH_ENABLED=false система
  // работает без входа, и проверять сброс пароля бессмысленно.
  process.env.AUTH_ENABLED = 'true';
  process.env.LOG_LEVEL = 'silent';
  const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
  resetConfigCache();
  loadConfig();

  db = createDb('sqlite::memory:');
  const outcome = await migrateToLatest(db);
  if (outcome.error) throw outcome.error;
  auth = new AuthService(db);
});

after(async () => {
  await db.destroy();
});

describe('сброс пароля администратором системы', () => {
  test('bootstrap создаёт администратора с заданным паролем', async () => {
    const result = await auth.createUser({
      email: 'admin@test.local',
      password: 'Slozhnyj!Parol2026',
      role: 'admin',
      fullName: 'Администратор',
      mustChangePassword: false,
    });
    assert.ok(result.id);

    const issue = await auth.login('admin@test.local', 'Slozhnyj!Parol2026');
    assert.ok(issue.token, 'пароль из bootstrap должен работать');
  });

  test('явно заданный пароль заменяет прежний и не требует смены', async () => {
    const user = await auth.findByEmail('admin@test.local');
    assert.ok(user);

    await auth.resetPassword(user.id, user.id, 'Novyj!Parol2026');

    // Прежний пароль больше не действует.
    await assert.rejects(() => auth.login('admin@test.local', 'Slozhnyj!Parol2026'));

    const issue = await auth.login('admin@test.local', 'Novyj!Parol2026');
    assert.ok(issue.token);

    // Пароль задан осознанно, поэтому смену не требуем: иначе администратор
    // сразу после сброса упирался бы в обязательную смену.
    const after = await auth.findById(user.id);
    assert.equal(after?.mustChangePassword, false);
  });

  test('сгенерированный пароль помечается как требующий смены', async () => {
    const user = await auth.findByEmail('admin@test.local');
    assert.ok(user);

    const { password } = await auth.resetPassword(user.id, user.id);
    assert.ok(password.length >= 16, 'сгенерированный пароль должен быть длинным');
    assert.ok((await auth.login('admin@test.local', password)).token);

    const after = await auth.findById(user.id);
    assert.equal(after?.mustChangePassword, true, 'одноразовый пароль требует смены при входе');
  });

  test('слабый явный пароль отклоняется с понятной причиной', async () => {
    const user = await auth.findByEmail('admin@test.local');
    assert.ok(user);
    await assert.rejects(
      () => auth.resetPassword(user.id, user.id, 'qwerty123456'),
      /политик|последовательность/i,
    );
    await assert.rejects(() => auth.resetPassword(user.id, user.id, 'short1'), /не короче/i);
  });

  test('сброс аннулирует прежние сессии', async () => {
    const user = await auth.findByEmail('admin@test.local');
    assert.ok(user);

    // Входим с текущим паролем и запоминаем выданный токен.
    const { password: current } = await auth.resetPassword(user.id, user.id, 'Tretij!Parol2026');
    const session = await auth.login('admin@test.local', current);
    assert.ok(await auth.authenticate(session.token), 'сессия действует сразу после входа');

    await auth.resetPassword(user.id, user.id, 'Chetvertyj!Parol26');

    // Смена пароля обязана обесценить выданные ранее токены: иначе уволенный
    // сотрудник остался бы с доступом.
    assert.equal(await auth.authenticate(session.token), null, 'прежний токен должен перестать действовать');
  });

  test('несуществующий пользователь — понятная ошибка', async () => {
    await assert.rejects(() => auth.resetPassword('нет-такого-id', 'actor', 'Parol!12345'), /не найден/i);
  });
});
