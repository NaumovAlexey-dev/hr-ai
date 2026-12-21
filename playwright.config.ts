import { defineConfig } from '@playwright/test';

/**
 * Конфигурация локальной E2E-проверки интерфейса.
 *
 * Зачем она нужна: автотесты API (node:test) не открывают браузер, поэтому
 * ошибка в разметке или в связке «кнопка → запрос» остаётся незамеченной.
 * Здесь проверяется один сквозной сценарий рекрутера в реальном Chromium.
 *
 * Запуск:
 *   npm run e2e:install   # один раз: скачать браузер
 *   npm run e2e           # поднять изолированный сервер и прогнать сценарий
 *
 * Тесты поднимают собственный сервер на свободном порту со своей БД и своими
 * каталогами данных, поэтому не мешают рабочему экземпляру и не зависят от
 * предыдущих прогонов.
 */
export default defineConfig({
  testDir: './e2e',
  // Сервер поднимается один раз на весь прогон и глушится после него.
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
  // Отчёты и артефакты складываем в data/, чтобы не засорять корень проекта.
  outputDir: './data/e2e-results',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? `http://127.0.0.1:${process.env.E2E_PORT ?? 3411}`,
    headless: true,
    locale: 'ru-RU',
    timezoneId: 'Asia/Yekaterinburg',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'off',
  },
});
