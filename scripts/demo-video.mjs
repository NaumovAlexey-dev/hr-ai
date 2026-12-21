#!/usr/bin/env node
/**
 * Демонстрационное видео работы системы (переработанный интерфейс оценки).
 *
 * Сценарий идёт главами: выбор вакансии, ввод резюме, результат оценки,
 * проверка требований, уточнение результата, заключение специалиста,
 * журнал и аудит. Подписи и рамки выдержаны в палитре интерфейса.
 *
 *   node scripts/demo-video.mjs
 */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from '@playwright/test';

const ROOT = process.cwd();
const PORT = Number(process.env.DEMO_PORT ?? 3311);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT_DIR = `${ROOT}/.out/demo-video`;
const DB_FILE = `${ROOT}/.out/demo-video.sqlite`;

rmSync(OUT_DIR, { recursive: true, force: true });
rmSync(DB_FILE, { force: true });
rmSync(`${DB_FILE}-wal`, { force: true });
rmSync(`${DB_FILE}-shm`, { force: true });
mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(`${ROOT}/.out/demo-shots`, { recursive: true });

const server = spawn('node', ['src/server.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    AUTH_ENABLED: 'false',
    SEED_ON_START: 'true',
    WORKER_ENABLED: 'false',
    LLM_PROVIDER: 'mock',
    RESUME_LLM_ENRICH: 'false',
    DATABASE_URL: `sqlite:${DB_FILE}`,
    UPLOAD_DIR: `${ROOT}/.out/demo-video-uploads`,
    LOG_LEVEL: 'error',
    ADMIN_ENABLED: 'true',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', () => {});
server.stderr.on('data', () => {});

async function waitServer() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) return;
    } catch {
      /* сервер поднимается */
    }
    await sleep(500);
  }
  throw new Error('сервер не поднялся');
}

async function main() {
  await waitServer();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
    recordVideo: { dir: OUT_DIR, size: { width: 1920, height: 1080 } },
  });
  const recordStartedAt = Date.now();
  const page = await context.newPage();
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });

  await page.addStyleTag({
    content: `
      #demo-caption{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);
        max-width:1520px;z-index:99998;background:#2B2A2E;color:#fff;
        border-radius:4px;padding:13px 26px 15px;box-shadow:0 6px 20px rgba(43,42,46,.28);
        font:500 24px/1.4 "Golos Text","Segoe UI",system-ui,sans-serif;text-align:center}
      #demo-caption b{color:#fff;font-weight:700}
      #demo-caption em{font-style:normal;color:#FF6B85;font-weight:600}
      #demo-caption .cap-chapter{font-size:15px;letter-spacing:.13em;text-transform:uppercase;
        color:#FF6B85;font-weight:600;margin-bottom:4px}
      #demo-card{position:fixed;inset:0;z-index:99999;background:#F5F6F7;color:#2B2A2E;
        display:flex;flex-direction:column;justify-content:center;gap:26px;padding:0 12vw;
        font-family:"Golos Text","Segoe UI",system-ui,sans-serif}
      #demo-card .eyebrow{font-size:20px;letter-spacing:.14em;text-transform:uppercase;color:#DC0531;font-weight:600}
      #demo-card .k{font-family:"Oswald","Arial Narrow","PT Sans Narrow",sans-serif;
        font-size:74px;line-height:1.05;font-weight:500;color:#2B2A2E}
      #demo-card .s{font-size:30px;color:#454348;max-width:1400px;line-height:1.35}
      #demo-card .rule{width:120px;height:5px;background:#DC0531;border-radius:2px}
      .demo-hl{outline:3px solid #DC0531 !important;outline-offset:4px;border-radius:5px;
        box-shadow:0 0 0 9999px rgba(43,42,46,.16) !important;position:relative;z-index:50}
      .demo-pulse{position:fixed;width:26px;height:26px;border-radius:50%;
        border:3px solid #DC0531;background:rgba(220,5,49,.24);z-index:99997;
        transform:translate(-50%,-50%);animation:demo-pulse .65s ease-out forwards;pointer-events:none}
      @keyframes demo-pulse{from{opacity:1;transform:translate(-50%,-50%) scale(.55)}
        to{opacity:0;transform:translate(-50%,-50%) scale(1.8)}}
    `,
  });

  const timeline = [];
  const sinceStart = () => Math.round((Date.now() - recordStartedAt) / 100) / 10;

  let chapterText = '';
  let captionText = '';

  const renderCaption = async () => {
    await page.evaluate(
      ({ chapter, text }) => {
        let el = document.getElementById('demo-caption');
        if (!el) {
          el = document.createElement('div');
          el.id = 'demo-caption';
          document.body.appendChild(el);
        }
        const plain = text.replace(/<[^>]+>/g, '');
        if (!chapter && !plain) {
          el.remove();
          return;
        }
        el.innerHTML = chapter
          ? `<div class="cap-chapter">${chapter}</div><div>${text}</div>`
          : `<div>${text}</div>`;
      },
      { chapter: chapterText, text: captionText },
    );
  };

  const setChapter = async (text) => {
    chapterText = text.replace(/<[^>]+>/g, '');
    await renderCaption();
  };

  const clearChapter = async () => {
    chapterText = '';
    await renderCaption();
  };

  const setCaption = async (html) => {
    captionText = html;
    await renderCaption();
  };

  const clearCaption = async () => {
    captionText = '';
    await renderCaption();
  };

  async function card(eyebrow, title, subtitle, holdMs) {
    await page.evaluate(
      ({ eyebrow, title, subtitle }) => {
        const old = document.getElementById('demo-card');
        if (old) old.remove();
        const el = document.createElement('div');
        el.id = 'demo-card';
        el.innerHTML = `<div class="eyebrow">${eyebrow}</div><div class="k">${title}</div><div class="rule"></div><div class="s">${subtitle}</div>`;
        document.body.appendChild(el);
      },
      { eyebrow, title, subtitle },
    );
    const from = sinceStart();
    await sleep(holdMs);
    await page.evaluate(() => document.getElementById('demo-card')?.remove());
    await sleep(250);
    timeline.push({ from, to: sinceStart(), text: `${title}. ${subtitle}`.replace(/<[^>]+>/g, '') });
  }

  async function clearHighlight() {
    await page.evaluate(() => {
      document.querySelectorAll('.demo-hl').forEach((el) => el.classList.remove('demo-hl'));
    });
  }

  async function pulse(rect) {
    if (!rect) return;
    await page.evaluate(({ x, y }) => {
      const dot = document.createElement('div');
      dot.className = 'demo-pulse';
      dot.style.left = `${x}px`;
      dot.style.top = `${y}px`;
      document.body.appendChild(dot);
      setTimeout(() => dot.remove(), 700);
    }, { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
  }

  async function rectOf(selector) {
    return page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    }, selector);
  }

  async function highlight(selector, holdMs, captionHtml, keep = false) {
    const rect = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.classList.add('demo-hl');
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    }, selector);
    if (!rect) {
      console.log('подсветка: не найден', selector);
      return;
    }
    await sleep(350);
    if (captionHtml) await setCaption(captionHtml);
    const from = sinceStart();
    await sleep(holdMs);
    timeline.push({ from, to: sinceStart(), text: (captionHtml ?? selector).replace(/<[^>]+>/g, '') });
    if (!keep) await clearHighlight();
  }

  async function clickSelector(selector, captionHtml, holdAfter = 1200) {
    const rect = await rectOf(selector);
    if (!rect) {
      console.log('клик: не найден', selector);
      return false;
    }
    await pulse(rect);
    await sleep(220);
    await page.evaluate((sel) => document.querySelector(sel)?.click(), selector);
    if (captionHtml) await setCaption(captionHtml);
    const from = sinceStart();
    await sleep(holdAfter);
    if (captionHtml) timeline.push({ from, to: sinceStart(), text: captionHtml.replace(/<[^>]+>/g, '') });
    return true;
  }

  async function waitText(text, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const has = await page.evaluate((needle) => document.body.innerText.includes(needle), text);
      if (has) return true;
      await sleep(250);
    }
    console.log('не дождались текста:', text);
    return false;
  }

  const shot = async (name) => page.screenshot({ path: `${ROOT}/.out/demo-shots/${name}.png` });

  try {
    // Приветственное окно
    await page.evaluate(() => document.getElementById('onboard-start')?.click());
    await sleep(900);

    await card(
      'Программная реализация модуля',
      'Оценка резюме по требованиям вакансии',
      'Положение П1: пофакторное объяснение считается тем же проходом, что и заключение; снимок решения воспроизводит расчёт',
      4800,
    );

    // Глава 1. Выбор вакансии
    await setChapter('Глава 1 · Выбор вакансии');
    await setCaption('Вакансия открывается карточкой из списка активных: <em>6 вакансий</em>, поиск по должности или отделу');
    await sleep(2600);
    await highlight('.vac-pick-grid', 3200, '');
    await shot('01-pick');
    await clickSelector('.vac-card', '', 1400);
    await waitText('Резюме для оценки');
    await sleep(900);
    await shot('02-intake');

    // Глава 2. Что заполняет сотрудник
    await setChapter('Глава 2 · Резюме для оценки');
    await setCaption('Специалист заполняет <b>ФИО</b>, файл или текст резюме и канал отклика; справа — профиль вакансии');
    await sleep(2600);
    await highlight('.intake', 3600, '');
    await shot('03-intake-full');
    await clickSelector('#cand-tab-pool', 'Или готовый профиль — из локальной базы: список кандидатов', 1600);
    await highlight('#candidate-select', 2400, '');
    await clickSelector('#load-btn', '', 2400);
    await waitText('РЕЗУЛЬТАТ ОЦЕНКИ РЕЗЮМЕ');
    await sleep(1200);
    await shot('04-result');

    // Глава 3. Результат оценки
    await setChapter('Глава 3 · Результат оценки');
    await highlight(
      '.assessment-head',
      4200,
      'Сводка: <b>соответствие вакансии</b>, подтверждённые критичные и желательные требования, испытательный срок — прогноз недоступен',
    );
    await shot('05-snapshot');

    // Глава 4. Проверка требований
    await setChapter('Глава 4 · Проверка требований');
    await highlight(
      '#main-parse-card',
      4200,
      'По каждому требованию: статус, метод сопоставления, основание (<em>цитата из резюме</em>) и решение специалиста',
    );
    await shot('06-requirements');
    await page.evaluate(() => document.querySelector('[data-filter="open"]')?.click());
    await sleep(900);
    await setCaption('Фильтр «Уточнить» оставляет требования без подтверждения — что проверить на встрече');
    await sleep(3200);
    await page.evaluate(() => document.querySelector('[data-filter="all"]')?.click());
    await sleep(700);
    await shot('07-filter-open');

    // Глава 5. Уточнение результата
    await setChapter('Глава 5 · Уточнить результат');
    await clickSelector('#semantic-btn', 'Модель смотрит требования, которые правила не подтвердили: источник заключения — <em>модель</em>', 2600);
    await highlight('#b3', 3600, '');
    await shot('08-semantic');
    await clickSelector('#interview-btn', 'Вопросы к интервью строятся по неподтверждённым требованиям', 2400);
    await shot('09-interview');

    // Глава 6. Заключение специалиста
    await setChapter('Глава 6 · Заключение специалиста');
    await highlight(
      '#b5',
      4400,
      'Системная оценка — <em>только чтение</em>: посчитана по требованиям, изменить нельзя. Решение принимает специалист',
    );
    await shot('10-conclusion');

    await page.evaluate(() => document.querySelector('[data-stage="final"]')?.click());
    await sleep(1200);
    await setCaption('Этап «После собеседования» открывает поля специалиста: оценка HR, вес HR и комментарий');
    await sleep(2800);
    await page.evaluate(() => {
      const slider = document.getElementById('interview-slider');
      if (slider) {
        slider.value = '85';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const confirm = document.getElementById('hr-score-confirm');
      if (confirm && !confirm.checked) confirm.click();
    });
    await sleep(700);
    await page.fill(
      '#recruiter-comment',
      'Схемы читает уверенно, электромонтаж подтвердил на примере. Базы данных не знает: на вопросы по SQL ответить не смог.',
    );
    await sleep(500);
    await clickSelector('#comment-analyze-btn', '', 2600);
    await page.evaluate(() => {
      const slider = document.getElementById('wi-slider');
      if (slider) {
        slider.value = '0.8';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await sleep(800);
    const formula = await page.evaluate(() => (document.getElementById('formula-explain')?.textContent || '').trim());
    await setCaption(`Вес HR задаёт специалист; итог пересчитывается: <em>${formula}</em>`);
    await sleep(3000);
    await shot('11-decision');
    await clickSelector('#hr-verdict-group button[data-v="approved"]', '', 1600);
    await clickSelector('#decide-btn', 'Решение зафиксировано: снимок расчёта, веса и версия модели сохраняются вместе с ним', 2400);
    await shot('12-saved');

    // Глава 7. Журнал, аудит, управление
    await setChapter('Глава 7 · Журнал, аудит и управление');
    await clickSelector('#audit-log-btn', 'Журнал действий: кто, что и когда сделал — основа прослеживаемости', 2600);
    await shot('13-journal');
    await clickSelector('#audit-log-close', '', 500);
    await clickSelector('#bias-audit-btn', 'Аудит смещений: распределение решений по каналам отклика', 2400);
    await shot('14-audit');
    await clickSelector('#audit-close', '', 500);
    await clickSelector('#sidebar-toggle', 'Параметры оценки — рабочее место целиком: вакансия, резюме, уточнение, проверка текста, заключение', 3200);
    await shot('15-sidebar');
    await clickSelector('#sidebar-close', '', 400);

    await clearChapter();
    await clearCaption();
    await card(
      'Положение П1',
      'Объяснение считается тем же проходом, что и заключение',
      'Снимок решения хранит версию модели, стадии и веса<br>Источник каждого заключения указан: правила, модель или человек',
      5200,
    );
  } finally {
    writeFileSync(`${ROOT}/.out/demo-timeline.json`, JSON.stringify(timeline, null, 2));
    const video = page.video();
    await context.close();
    await browser.close();
    const videoPath = await video?.path();
    console.log('видео:', videoPath);
    console.log('шагов:', timeline.length, '| длительность, с:', timeline.length ? timeline[timeline.length - 1].to : 0);
  }
}

try {
  await main();
} finally {
  server.kill('SIGTERM');
}
