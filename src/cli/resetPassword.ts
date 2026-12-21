import 'dotenv/config';
import { loadConfig } from '../config/env.ts';
import { closeDb, createDb } from '../db/connection.ts';
import { AuthService } from '../services/authService.ts';
import { generatePassword, validatePasswordStrength } from '../lib/password.ts';
import { getLogger } from '../lib/logger.ts';

/**
 * Сброс пароля пользователя из командной строки.
 *
 *   npm run reset:password -- admin@company.local
 *   npm run reset:password -- admin@company.local --password '<пароль из хранилища секретов>'
 *
 * Зачем отдельная команда, если есть `POST /api/users/:id/reset-password`:
 * тот маршрут требует входа администратора. Если пароль единственного
 * администратора утерян, войти некому, и сбросить его через интерфейс
 * невозможно — остаётся только доступ к серверу.
 *
 * Команда требует доступа к файлу базы и потому предназначена для
 * администратора системы. Каждый сброс попадает в журнал: пароль не должен
 * меняться незаметно. Без `--password` пароль генерируется и печатается один раз;
 * с `--password` задаётся явно — так его берут из хранилища секретов при
 * развёртывании, вместо генерации и ручной передачи.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const passwordIndex = args.indexOf('--password');
  const explicitPassword = passwordIndex >= 0 ? (args[passwordIndex + 1] ?? '') : '';
  const email = (args[0] ?? '').trim();
  if (!email) {
    console.error('Укажите адрес пользователя: npm run reset:password -- user@company.local');
    console.error('Найти адреса можно командой: npm run reset:password -- --list');
    process.exit(2);
  }

  const config = loadConfig();
  const log = getLogger();
  const db = createDb(config.DATABASE_URL);

  try {
    const auth = new AuthService(db);

    if (email === '--list') {
      const users = await auth.listUsers();
      if (users.length === 0) {
        console.log('Пользователей нет. Администратор создаётся при первом запуске с AUTH_ENABLED=true.');
        return;
      }
      console.log('Пользователи в базе:');
      for (const user of users) {
        console.log(`  ${user.email} — ${user.role}, ${user.fullName}${user.mustChangePassword ? ' (пароль не сменён)' : ''}`);
      }
      return;
    }

    const user = await auth.findByEmail(email);
    if (!user) {
      console.error(`Пользователь ${email} не найден. Список: npm run reset:password -- --list`);
      process.exit(1);
    }

    // Пароль либо задан явно (его берут из хранилища секретов), либо
    // генерируется — тогда его нужно один раз показать администратору.
    const password = explicitPassword.length > 0 ? explicitPassword : generatePassword(16);
    const strength = validatePasswordStrength(password);
    if (!strength.ok) {
      console.error(`Пароль не проходит политику: ${strength.reason}`);
      process.exit(1);
    }

    // Сбрасываем от своего имени: сброс инициирован администратором системы,
    // который имеет доступ к серверу. Действие попадает в журнал как
    // password_reset с указанием, чьи это права.
    await auth.resetPassword(user.id, user.id, password);

    log.warn({ email, generated: explicitPassword.length === 0 }, 'пароль сброшен через CLI');
    console.log('');
    console.log(`Пароль для ${email} сброшен.`);
    if (explicitPassword.length === 0) {
      console.log(`  Новый пароль: ${password}`);
      console.log('');
      console.log('Передайте его сотруднику по защищённому каналу. При входе система');
      console.log('потребует сменить пароль на собственный.');
    } else {
      console.log('  Пароль задан явно и в вывод не печатается.');
    }
    console.log('Все прежние сессии этого пользователя аннулированы.');
  } finally {
    await closeDb();
  }
}

main().catch((error) => {
  console.error(`Не удалось сбросить пароль: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
