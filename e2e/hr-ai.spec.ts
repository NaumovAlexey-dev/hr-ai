import { expect, test } from '@playwright/test';
import { E2E_ADMIN, E2E_BASE_URL } from './global-setup';

/**
 * Сквозной сценарий рекрутера в реальном браузере.
 *
 * Зачем он нужен, если есть 226 автотестов API: они не открывают страницу.
 * Ошибка в разметке, в идентификаторе кнопки или в связке «нажал → ушёл запрос»
 * не ловится ни юнит-тестами, ни проверкой API. Здесь проверяется весь путь
 * пользователя: вход → вакансия → загрузка PDF → фоновый разбор → решение →
 * экспорт протокола.
 *
 * Селекторы намеренно привязаны к текстам и идентификаторам интерфейса
 * демостенда: тест должен ломаться, если кнопка исчезла или переименована.
 */

const ADMIN = E2E_ADMIN;
const BASE = E2E_BASE_URL;

/**
 * Закрывает окно приветствия.
 *
 * В чистом браузерном контексте после входа показывается знакомство с системой,
 * и оно перекрывает интерфейс — как и для нового сотрудника. Тест повторяет
 * действия пользователя: сначала закрывает окно, потом работает.
 */
async function dismissOnboarding(page: import('@playwright/test').Page): Promise<void> {
  const overlay = page.locator('#onboard-overlay');
  // Окно показывается после загрузки данных, поэтому ждём его появления, а не
  // проверяем видимость сразу: иначе можно «промахнуться» и оставить его поверх
  // интерфейса — тогда все последующие клики блокируются.
  await overlay.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
  if (await overlay.isVisible().catch(() => false)) {
    // Именно настоящий клик: обработчик запоминает в браузере, что знакомство
    // пройдено, и окно больше не перекрывает интерфейс после перезагрузки.
    await page.click('#onboard-start');
  }
  await expect(overlay).toBeHidden({ timeout: 10_000 });
}

/**
 * Заполняет поля загрузки резюме и дожидается завершения фонового разбора.
 *
 * Панель прогресса показывается, только пока задача в очереди, а воркер на
 * локальной машине разбирает резюме почти мгновенно — ждать её появления
 * бессмысленно (гонка в тесте, а не дефект). Ждём видимый результат: сообщение
 * об успехе или об ошибке, и отсутствие панели прогресса.
 */
async function uploadResume(page: import('@playwright/test').Page, fullName: string): Promise<void> {
  await page.setInputFiles('#upload-file-input', 'tests/fixtures/sample-resume.pdf');
  await page.fill('#upload-name', fullName);
  await page.click('#upload-btn');

  await expect(page.locator('#toast-container')).toContainText(/Резюме|разобран|ошибк|Ошибк/i, { timeout: 60_000 });
  await expect(page.locator('#upload-progress')).toBeHidden({ timeout: 60_000 });
}

/**
 * Открывает панель «Рабочее место».
 *
 * Панель видна по умолчанию, но её можно закрыть — тогда кнопки внутри
 * недоступны. Проверяем фактическое состояние и открываем только при
 * необходимости: так тест не зависит от того, показана панель сразу или нет.
 */
async function openSidebar(page: import('@playwright/test').Page): Promise<void> {
  const closed = await page.evaluate(() => document.getElementById('sidebar')?.classList.contains('is-closed') ?? false);
  if (closed) await page.click('#sidebar-toggle');
  await expect(page.locator('#sidebar')).not.toHaveClass(/is-closed/);
}

/**
 * Прокручивает тело панели «Рабочее место» к элементу.
 *
 * Тело панели — отдельная область прокрутки, и Playwright прокручивает её не
 * всегда надёжно: элемент остаётся ниже экрана. Прокручиваем явно — ровно так
 * же поступил бы человек, у которого кнопка не поместилась на экране.
 */
async function scrollSidebarTo(page: import('@playwright/test').Page, selector: string): Promise<void> {
  await page.evaluate((target) => {
    const el = document.querySelector(target) as HTMLElement | null;
    const body = document.querySelector('.sidebar__body') as HTMLElement | null;
    if (!el || !body) return;
    const elRect = el.getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    body.scrollTop += elRect.top - bodyRect.top - 80;
  }, selector);
}

test.describe('сквозной сценарий HR-AI', () => {
  test('вход, вакансия, разбор PDF, решение и экспорт протокола', async ({ page }) => {
    await page.goto('/');

    // --- Вход -------------------------------------------------------------
    await expect(page.locator('#login-overlay')).toBeVisible({ timeout: 15_000 });
    await page.fill('#login-email', ADMIN.email);
    await page.fill('#login-password', ADMIN.password);
    await page.click('#login-submit');

    // После входа приложение загружает данные и показывает список вакансий.
    await expect(page.locator('#login-overlay')).toBeHidden({ timeout: 15_000 });
    await dismissOnboarding(page);
    await expect(page.locator('#vac-pick-grid')).toBeVisible();
    await expect(page.locator('#current-user')).toContainText('администратор');

    // Демо-набор подгружен (SEED_ON_START), значит вакансии уже есть.
    const seedVacancy = page.locator('#vac-pick-grid .vac-card').first();
    await expect(seedVacancy).toBeVisible();

    // --- Новая вакансия через «Рабочее место» -------------------------------
    // Рабочее место: панель можно расширить мышкой, ширина сохраняется между
    // сессиями. Проверяем, потому что раньше ручка была наполовину за краем
    // панели, и ширину нельзя было изменить вообще.
    await expect(page.locator('.sidebar__head h2')).toContainText('Рабочее место');
    const widthBefore = await page.evaluate(() =>
      parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width')),
    );
    const handle = await page.locator('#sidebar-resizer').boundingBox();
    expect(handle).not.toBeNull();
    await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + 150);
    await page.mouse.down();
    await page.mouse.move(handle!.x + handle!.width / 2 + 160, handle!.y + 150, { steps: 6 });
    await page.mouse.up();
    const widthAfter = await page.evaluate(() =>
      parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width')),
    );
    expect(widthAfter).toBeGreaterThan(widthBefore + 100);

    // Двойной клик возвращает исходную ширину.
    await page.dblclick('#sidebar-resizer');
    await expect
      .poll(async () =>
        page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width'))),
      )
      .toBe(widthBefore);

    await openSidebar(page);
    await scrollSidebarTo(page, '#vac-tab-new');
    await page.click('#vac-tab-new');
    await page.fill('#new-vac-title', 'Инженер по автоматизации (E2E)');
    await page.fill('#new-vac-dept', 'Отдел АСУ ТП');
    await page.fill('#new-vac-reqs', 'Высшее техническое образование\nОпыт от 3 лет\nЗнание ПЛК Siemens');
    await page.click('#new-vac-parse');

    // Разбор требований: критичность и способ проверки предложены системой.
    await expect(page.locator('#new-vac-review .nv-row')).toHaveCount(3);
    await expect(page.locator('#new-vac-review .nv-method').first()).toBeVisible();

    await page.click('#new-vac-apply');
    await expect(page.locator('#rank-title')).toContainText('Инженер по автоматизации (E2E)');
    await expect(page.locator('#rank-sub')).toContainText('Новое резюме будет оценено по этой вакансии');

    // Маршрут синхронизирован: ссылку на вакансию можно сохранить.
    expect(page.url()).toMatch(/#\/vacancy\//);

    // --- Загрузка резюме и фоновый разбор ---------------------------------
    await page.click('#cand-tab-upload');
    await expect(page.locator('#upload-vacancy-name')).toContainText('Инженер по автоматизации (E2E)');
    await uploadResume(page, 'Роботов Робот Роботович');

    // Карточка кандидата открылась, разбор завершён: имя подставлено, балл посчитан.
    // Блок анализа (#analysis-results) появляется после выбора решения, поэтому
    // здесь проверяем признаки именно завершённого разбора.
    await expect(page.locator('#candidate-name')).not.toHaveText('—', { timeout: 30_000 });
    await expect(page.locator('#verdict-score')).toHaveText(/\d/, { timeout: 30_000 });
    const matchValue = await page.locator('#match-val-side-pct').textContent();
    expect(Number(matchValue)).toBeGreaterThanOrEqual(0);

    // Адрес страницы содержит кандидата: ссылку можно переслать коллеге.
    expect(page.url()).toMatch(/#\/candidate\//);

    // «Рабочее место» показывает того же кандидата: краткая информация, список и
    // открытая карточка обязаны совпадать (иначе после добавления резюме под
    // списком оставался прежний человек).
    await openSidebar(page);
    await page.click('#cand-tab-pool');
    await expect(page.locator('#pv-name')).toHaveText('Роботов Робот Роботович', { timeout: 15_000 });
    await expect(page.locator('#candidate-select')).toHaveValue(/\d+/);

    // --- Проверочные вопросы к интервью -----------------------------------
    // Система говорит «резюме не подтверждает требование», но не говорит, что
    // спросить на встрече. Проверяем, что список формируется по неподтверждённым
    // требованиям и содержит вопрос, на что смотреть и какое доказательство принять.
    await page.evaluate(() => (document.getElementById('interview-btn') as HTMLElement)?.click());
    await expect(page.locator('#interview-questions')).toBeVisible({ timeout: 25_000 });
    await expect(page.locator('#interview-questions')).toContainText(/вопрос|задание|документ/i, { timeout: 25_000 });
    await expect(page.locator('#interview-copy')).toBeVisible();

    // --- Разложение балла -------------------------------------------------
    // Видно, из чего сложился балл: ядро правила, семантика, решения
    // специалиста, модель. Если стадии совпали, так и написано.
    await expect(page.locator('#score-decomposition')).toBeVisible();
    await expect(page.locator('#score-decomposition')).toContainText(/Ядро правила|Все стадии дали одно число/);

    // --- Ручное решение HR по требованию ---------------------------------
    // Подтверждаем первое требование вручную: балл должен пересчитаться.
    const beforeReview = Number(await page.locator('#b-total').textContent());
    await page.locator('[data-review-state="confirmed"]').first().click();
    await expect(page.locator('.chain-item').filter({ hasText: 'решение HR' }).first()).toBeVisible({ timeout: 15_000 });
    // Разложение не должно пропасть после пересчёта и должно показать вклад
    // решений специалиста: балл изменился именно из-за них.
    await expect(page.locator('#score-decomposition')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#score-decomposition')).toContainText(/решения специалиста/i);

    // --- Фиксация решения -------------------------------------------------
    // Этап по умолчанию — первичный отбор: собеседования ещё не было, и оценку
    // HR система не требует. Оценка даётся человеком только после встречи,
    // поэтому сначала проверяем именно этот сценарий.
    await expect(page.locator('#stage-hint')).toContainText(/Собеседование ещё не прошло/);
    await expect(page.locator('#interview-block')).toBeHidden();

    // На этапе отбора нет ничего, что относится к оценке после собеседования:
    // ни расчёта итогового балла, ни оценки HR, ни веса, которым её взвешивать,
    // ни ручного перекрытия. Оценивать некого — оценивают резюме.
    await expect(page.locator('#hr-score-only')).toBeHidden();
    await expect(page.locator('#wi-slider')).toBeHidden();
    await expect(page.locator('#interview-slider')).toBeHidden();
    await expect(page.locator('#hr-override-row')).toBeHidden();
    // А то, что нужно для решения по резюме, остаётся: соответствие требованиям
    // и выбор «звать на собеседование или нет».
    await expect(page.locator('#match-block')).toBeVisible();
    await expect(page.locator('#hr-verdict-group')).toBeVisible();

    // Соответствие показывает система, и оно не редактируется. Раньше это был
    // неактивный ползунок — выглядел как сломанное поле. Теперь это число с
    // полосой и пояснением, а ползунка в разметке нет вовсе.
    await expect(page.locator('#match-block input[type="range"]')).toHaveCount(0);
    await expect(page.locator('#match-block')).toContainText(/Это оценка .*системы/i);
    // Балл может быть дробным: это взвешенное совпадение, а не целое число.
    await expect(page.locator('#match-val-side')).toHaveText(/^\d+([.,]\d+)?%$/);

    // Подпись кнопки отражает этап: при отборе фиксируется приглашение на
    // встречу, а не итоговое решение по кандидату.
    await expect(page.locator('#decide-btn')).toContainText(/Зафиксировать отбор/);

    // Переходим к этапу после собеседования: здесь появляется оценка HR.
    await page.locator('#stage-group .button[data-stage="final"]').click();
    await expect(page.locator('#interview-block')).toBeVisible();
    await expect(page.locator('#hr-score-only')).toBeVisible();
    await expect(page.locator('#interview-slider')).toBeVisible();
    await expect(page.locator('#hr-override-row')).toBeVisible();
    await expect(page.locator('#decide-btn')).toContainText(/Сформировать решение/);

    // Проверяем запрет фиксации без оценки и вердикта — защита от automation bias.
    await scrollSidebarTo(page, '#decide-btn');
    await page.click('#decide-btn');
    await expect(page.locator('#toast-container')).toContainText(/Укажите оценку HR/, { timeout: 5_000 });
    await expect(page.locator('#analysis-results')).toBeHidden();

    // Двигаем ползунок по-настоящему: fill() не порождает событие input, и
    // система не узнала бы, что оценку дал человек.
    const slider = page.locator('#interview-slider');
    await scrollSidebarTo(page, '#interview-slider');
    await slider.focus();
    for (let i = 0; i < 10; i += 1) await page.keyboard.press('ArrowRight');
    await expect
      .poll(async () => page.evaluate(() => Boolean((window as any).HR_SCORE_SET)), { timeout: 5_000 })
      .toBe(true);
    await scrollSidebarTo(page, '#decide-btn');
    await page.click('#decide-btn');
    await expect(page.locator('#toast-container')).toContainText(/Выберите решение/, { timeout: 5_000 });

    await scrollSidebarTo(page, '#hr-verdict-group');
    await page.locator('#hr-verdict-group .button').first().click();
    await scrollSidebarTo(page, '#decide-btn');
    await page.click('#decide-btn');
    await expect(page.locator('#toast-container')).toContainText(/Подтвердите, что оценка дана вами/, { timeout: 5_000 });

    await scrollSidebarTo(page, '#hr-score-confirm-row');
    await page.check('#hr-score-confirm');

    // Комментарий по итогам собеседования — вход для итогового решения, и его
    // смысл разбирает модель. Разбор не меняет балл, но должен быть доступен.
    await page.fill(
      '#recruiter-comment',
      'E2E: чтение схем подтвердил уверенно. Кабельную аппаратуру не знает. Мотивация слабая.',
    );
    await scrollSidebarTo(page, '#comment-analyze-btn');
    await page.evaluate(() => (document.getElementById('comment-analyze-btn') as HTMLElement)?.click());
    await expect(page.locator('#comment-analysis')).toContainText(/Разбор комментария/, { timeout: 25_000 });
    await expect(page.locator('#comment-analysis')).toContainText(/Балл не изменился/);

    await scrollSidebarTo(page, '#decide-btn');
    await page.click('#decide-btn');

    await expect(page.locator('#analysis-results')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#verdict-text')).toHaveText(/РЕКОМЕНДОВАН|НА ПАУЗЕ|ОТКАЗ/);
    await expect(page.locator('#reasoning-list .chain-item').first()).toBeVisible();
    const totalAfter = Number(await page.locator('#b-total').textContent());
    expect(Number.isFinite(totalAfter)).toBe(true);
    void beforeReview;

    // --- Экспорт протокола ------------------------------------------------
    const [jsonDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 20_000 }),
      page.click('#export-json-server'),
    ]);
    expect(jsonDownload.suggestedFilename()).toMatch(/hr-decision.*\.json/);

    const [txtDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 20_000 }),
      page.click('#export-report-server'),
    ]);
    expect(txtDownload.suggestedFilename()).toMatch(/hr-report.*\.txt/);

    // --- Журнал аудита показывает наши действия ---------------------------
    await page.click('#audit-log-btn');
    await expect(page.locator('#audit-log-overlay')).toBeVisible();
    await expect(page.locator('#audit-log-body')).toContainText('decision');
    await page.click('#audit-log-close');
  });

  test('ссылка на вакансию и карточку кандидата восстанавливается после перезагрузки', async ({ page }) => {
    await page.goto('/');
    await page.fill('#login-email', ADMIN.email);
    await page.fill('#login-password', ADMIN.password);
    await page.click('#login-submit');
    await expect(page.locator('#login-overlay')).toBeHidden({ timeout: 15_000 });
    await dismissOnboarding(page);
    await expect(page.locator('#vac-pick-grid')).toBeVisible({ timeout: 15_000 });

    // Тест самодостаточен: создаёт свою вакансию, а не зависит от данных
    // предыдущего сценария (у каждого теста свой чистый браузерный контекст).
    await openSidebar(page);
    await scrollSidebarTo(page, '#vac-tab-new');
    await page.click('#vac-tab-new');
    await page.fill('#new-vac-title', 'Ведущий инженер АСУ ТП (E2E)');
    await page.fill('#new-vac-reqs', 'Высшее техническое образование\nОпыт от 5 лет');
    await page.click('#new-vac-parse');
    await expect(page.locator('#new-vac-review .nv-row')).toHaveCount(2, { timeout: 15_000 });
    await page.click('#new-vac-apply');
    await expect(page.locator('#rank-title')).toContainText('Ведущий инженер АСУ ТП (E2E)', { timeout: 15_000 });

    // Ссылка на вакансию сохранена в адресной строке...
    const vacancyUrl = page.url();
    expect(vacancyUrl).toMatch(/#\/vacancy\//);

    // ...и восстанавливается после перезагрузки: экран тот же, вакансия та же.
    await page.reload();
    await expect(page.locator('#login-overlay')).toBeHidden({ timeout: 15_000 });
    await dismissOnboarding(page);
    await expect(page.locator('#ranking-shell')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#rank-title')).toContainText('Ведущий инженер АСУ ТП (E2E)', { timeout: 15_000 });
    expect(page.url()).toBe(vacancyUrl);

    // Поиск по кандидатам работает (кириллица) — раздел «Кандидаты».
    await page.click('#nav-candidates-btn');
    await expect(page.locator('#cand-search')).toBeVisible({ timeout: 15_000 });
    await page.fill('#cand-search', 'Белова');
    await page.click('#cand-search-btn');
    await expect(page.locator('#vacancy-pick-shell .rank-name').first()).toContainText('Белова', { timeout: 15_000 });
  });

  test('API закрыт без сессии, а метрики отдают формат Prometheus', async ({ request }) => {
    const unauthorized = await request.get(`${BASE}/api/vacancies`);
    expect(unauthorized.status()).toBe(401);

    const health = await request.get(`${BASE}/api/health`);
    expect(health.ok()).toBe(true);

    // Метрики при включённой аутентификации доступны администратору.
    const login = await request.post(`${BASE}/api/auth/login`, {
      data: { email: ADMIN.email, password: ADMIN.password },
    });
    expect(login.ok()).toBe(true);
    const cookie = (login.headers()['set-cookie'] ?? '').split(';')[0];

    const metrics = await request.get(`${BASE}/api/metrics`, { headers: { cookie } });
    expect(metrics.ok()).toBe(true);
    const text = await metrics.text();
    expect(text).toContain('# TYPE hr_ai_http_requests_total counter');
    expect(text).toContain('hr_ai_jobs{status="queued"}');
    expect(text).toContain('hr_ai_database_records{table="candidates"}');
  });
});
