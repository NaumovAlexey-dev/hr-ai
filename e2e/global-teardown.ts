import { readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * Останавливает сервер E2E и убирает его данные.
 *
 * Каталог данных сохраняется, если задан `E2E_KEEP_DATA=1`: при разборе падения
 * полезно посмотреть БД и логи сервера.
 */
export default async function globalTeardown(): Promise<void> {
  const dir = resolve(process.env.E2E_DATA_DIR ?? `./data/e2e-${process.ppid}`);
  const pidFile = resolve(dir, 'server.pid');
  try {
    const pid = Number((await readFile(pidFile, 'utf8')).trim());
    if (Number.isFinite(pid) && pid > 0) {
      // Сервер отсоединён (detached), поэтому останавливаем его по PID.
      try {
        process.kill(pid, 'SIGTERM');
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 1500));
      } catch {
        /* процесс уже завершился */
      }
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* уже остановлен */
      }
    }
  } catch {
    /* файла с PID нет — сервер не поднимался (использовался внешний) */
  }
  if (process.env.E2E_KEEP_DATA !== '1') {
    await rm(dir, { recursive: true, force: true });
  }
}
