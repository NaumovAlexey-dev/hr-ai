import {openIndexForWrite} from '../src/modules/estaff/indexSchema';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Поднимает изолированный сервер для E2E-прогона.
 *
 * Почему дочерний процесс, а не `buildApp` в этом же процессе: сквозной тест
 * должен проверять РЕАЛЬНЫЙ путь запуска — чтение конфигурации, применение
 * миграций и создание bootstrap-администратора. Если запускать приложение
 * в процессе Playwright, эти шаги остались бы непроверенными.
 *
 * База, каталог загрузок и порт — свои для прогона: рабочие данные не
 * затрагиваются, а повторный запуск не зависит от предыдущего.
 */

/**
 * Каталог данных прогона.
 *
 * Имя включает PID: если предыдущий запуск оставил свой сервер живым, он
 * работал бы с той же базой и портом, и новый прогон конфликтовал бы с ним.
 * Свой каталог на запуск делает тесты независимыми друг от друга.
 */
const E2E_DIR = resolve(process.env.E2E_DATA_DIR ?? `./data/e2e-${process.pid}`);
const E2E_DB = resolve(E2E_DIR, 'hr-ai.sqlite');
const E2E_UPLOADS = resolve(E2E_DIR, 'uploads');
/** Файл с PID сервера: setup и teardown работают в разных процессах Playwright. */
const E2E_PID_FILE = resolve(E2E_DIR, 'server.pid');

export const E2E_PORT = Number(process.env.E2E_PORT ?? 3411);
export const E2E_BASE_URL = `http://127.0.0.1:${E2E_PORT}`;
export const E2E_ADMIN = { email: 'admin@e2e.local', password: 'E2eAdmin!Ural2026' };

/**
 * Ждёт, пока ответит ИМЕННО наш сервер.
 *
 * Проверка только по `/api/health` недостаточна: если порт занят чужим
 * экземпляром (например, рабочим dev-сервером), health ответит, и тесты уйдут
 * на чужой сервер — данные и режим аутентификации будут не те. Поэтому
 * сверяем `pid` из ответа с идентификатором запущенного процесса.
 */
async function waitForHealth(url: string, expectedPid: number, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let foreignPid: number | null = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) {
        const body = (await response.json()) as { pid?: number };
        if (body.pid === expectedPid) return;
        if (typeof body.pid === 'number') foreignPid = body.pid;
      }
    } catch {
      /* сервер ещё не поднялся */
    }
    await delay(300);
  }
  throw new Error(
    foreignPid
      ? `Порт занят другим процессом (pid ${foreignPid}): остановите его или задайте другой E2E_PORT`
      : `Сервер (pid ${expectedPid}) не ответил на /api/health за ${timeoutMs} мс`,
  );
}

export default async function globalSetup(): Promise<void> {
  // Если указан внешний сервер — используем его, свой не поднимаем.
  if (process.env.E2E_BASE_URL) {
    // Внешний сервер: pid заранее неизвестен, доверяем ответу health.
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${process.env.E2E_BASE_URL}/api/health`);
        if (response.ok) return;
      } catch {
        /* ждём */
      }
      await delay(300);
    }
    throw new Error(`Внешний сервер ${process.env.E2E_BASE_URL} не ответил на /api/health`);
  }

  await rm(E2E_DIR, { recursive: true, force: true });
  await mkdir(E2E_UPLOADS, { recursive: true });

  const indexFile=resolve(E2E_DIR,'synthetic.sqlite');
  const index=openIndexForWrite(indexFile);
  index.exec(`
    insert into meta values ('schemaVersion','1'),('builtAt','2026-01-15T00:00:00Z');
    insert into candidates(id,kind,fullname) values ('c1','candidate','Тестовый Профиль');
    insert into candidate_resume(candidate_id,text,resolved) values ('c1','Опыт наладки ПЛК 3 года',1);
    insert into vacancies(id,name,description) values ('v1','Инженер АСУ','Опыт программирования');
  `);
  index.close();
  const server = spawn('node', ['src/server.ts'], {
    cwd: resolve('.'),
    env: {
      ...process.env,
      ASSESSMENT_INDEX:indexFile,
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: String(E2E_PORT),
      LOG_LEVEL: 'warn',
      DATABASE_URL: `sqlite:${E2E_DB}`,
      UPLOAD_DIR: E2E_UPLOADS,
      AUTH_ENABLED: 'true',
      ADMIN_ENABLED: 'true',
      ADMIN_EMAIL: E2E_ADMIN.email,
      ADMIN_PASSWORD: E2E_ADMIN.password,
      LLM_PROVIDER: 'mock',
      WORKER_ENABLED: 'true',
      WORKER_POLL_MS: '200',
      SEED_ON_START: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    // Отсоединяем процесс: globalSetup выполняется в отдельном процессе
    // Playwright, и обычный дочерний процесс завершился бы вместе с ним —
    // тесты получили бы «connection refused».
    detached: true,
  });
  server.unref();

  const logs: string[] = [];
  server.stdout?.on('data', (chunk) => logs.push(String(chunk)));
  server.stderr?.on('data', (chunk) => logs.push(String(chunk)));
  server.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      console.error(`[e2e] сервер завершился с кодом ${code}:\n${logs.join('')}`);
    }
  });

  try {
    await waitForHealth(E2E_BASE_URL, server.pid ?? -1);
  } catch (error) {
    console.error(`[e2e] логи сервера:\n${logs.join('')}`);
    throw error;
  }

  // PID сохраняем в файл: teardown запускается в другом процессе и объект
  // ChildProcess ему недоступен.
  await writeFile(E2E_PID_FILE, String(server.pid ?? ''), 'utf8');
}
