# Инструкция по развёртыванию

Проверено на текущей версии (`hr-ai-deep` 5.0.0): образ собирается, миграции
применяются сами, здоровье контейнера подтверждается. Ниже — порядок действий для
внутреннего контура предприятия.

## 1. Что разворачивается

Один процесс Node.js, который отдаёт API и интерфейс, и один файл базы данных.
Фоновый обработчик резюме работает внутри того же процесса — отдельных сервисов,
брокеров и планировщиков нет.

```
Браузер рекрутера
      │  HTTPS (reverse proxy предприятия)
      ▼
┌─────────────────────────────┐
│ hr-ai-api (Node.js)         │
│  • интерфейс (web/)         │
│  • API /api/*               │
│  • очередь разбора резюме   │
└──────────┬──────────────────┘
           │
     ┌─────┴─────┐
     ▼           ▼
  БД (файл    оригиналы
  SQLite)     резюме (файлы)
```

Два варианта хранилища:

| Вариант | Когда выбирать | Что задать |
|---|---|---|
| **SQLite в томе** (по умолчанию) | до нескольких тысяч резюме, один экземпляр | ничего, работает из коробки |
| **PostgreSQL 16** | несколько экземпляров, репликация, аналитика | `DATABASE_URL=postgres://…` и профиль `postgres` |

## 2. Требования к серверу

| Параметр | Минимум | Рекомендуется |
|---|---|---|
| CPU | 2 ядра | 4 ядра |
| Оперативная память | 2 ГБ | 4 ГБ |
| Диск | 20 ГБ | 50 ГБ (растёт вместе с архивом резюме) |
| ОС | Linux x86_64 с Docker 24+ и Compose v2 | тот же |
| Node.js (без Docker) | 24.0+ | 24 LTS |

Оценка роста данных: одно резюме — от 50 до 500 КБ, запись в БД — единицы
килобайт. Для 10 000 резюме планируйте около 5 ГБ на файлы и 200–400 МБ на БД.

Каталог оригиналов (`UPLOAD_DIR`) создаётся автоматически при первой загрузке
резюме — заранее готовить его не нужно. Файлы записываются с правами `0640`
(владелец — пользователь сервиса), каталог `0755`.

## 3. Вариант A: Docker (рекомендуется)

### 3.1. Подготовка

```bash
# Каталог для проекта и данных
sudo mkdir -p /opt/hr-ai && cd /opt/hr-ai
# Скопировать содержимое репозитория (или распаковать архив поставки)
```

### 3.2. Файл окружения

Создайте `.env` рядом с `docker-compose.yml`. Значения ниже — обязательный
минимум для боевого запуска:

```ini
# --- Безопасность: без этого система работает без входа ---
AUTH_ENABLED=true
SESSION_TTL_HOURS=12
ADMIN_EMAIL=hr-admin@company.local
ADMIN_PASSWORD=<пароль от 10 символов, не из словаря>
ADMIN_NAME=Администратор подбора

# --- Данные ---
DATABASE_URL=sqlite:/data/hr-ai.sqlite
UPLOAD_DIR=/data/uploads

# --- Модуль ИИ: на внутреннем контуре укажите свой адрес ---
LLM_PROVIDER=local
LLM_BASE_URL=http://llm.company.local:11434/v1
LLM_MODEL=<имя модели на вашем сервере>
LLM_API_KEY=<если ваш сервер требует ключ>

# --- Админка удаления данных: включайте осознанно ---
ADMIN_ENABLED=false

LOG_LEVEL=info
```

Пароль администратора создаётся один раз при первом запуске на пустой базе.
Если база уже есть, `ADMIN_PASSWORD` не применяется — пароль остаётся прежним.

### 3.3. Проверка пароля перед запуском

Пароль администратора применяется **только при первом запуске на пустой базе**.
Позже изменить `ADMIN_PASSWORD` недостаточно: bootstrap не сработает, пароль
останется прежним.

Задавая пароль, сразу положите его в хранилище секретов предприятия — в проекте
он не хранится. Подробности, поиск пароля и аварийный сброс: `docs/CREDENTIALS.md`.

```bash
# Сгенерировать пароль заранее
openssl rand -base64 24
```

### 3.4. Запуск

```bash
docker compose -f docker-compose.yml up -d --build
docker compose ps          # состояние и healthy
docker compose logs -f api # логи
```

Миграции применяются автоматически при старте контейнера
(`node src/cli/migrate.ts && node src/server.ts`). Демонстрационные данные **не**
загружаются, если не задан `SEED_ON_START=true`.

### 3.5. Проверка после запуска

```bash
curl -s http://127.0.0.1:3000/api/health
# {"status":"ok","version":"5.0.0","pid":…,"dialect":"sqlite","llmProvider":"local",…}
```

`llmProvider` в ответе показывает, какой модуль ИИ подключён: `mock` означает
заглушку, `local` — ваш сервер модели.

### 3.6. Важно: файл override для продакшена

В репозитории есть `docker-compose.override.yml`, который монтирует исходники
внутрь контейнера. Для разработки это удобно, для боевого контура — нет.
Запускайте **явно без него**:

```bash
docker compose -f docker-compose.yml up -d --build
```

## 4. Вариант B: PostgreSQL

```bash
docker compose --profile postgres up -d --build
```

и в `.env`:

```ini
DATABASE_URL=postgres://hr:<пароль>@db:5432/hr_ai
```

Пароль по умолчанию `hr` из `docker-compose.yml` замените до ввода в эксплуатацию.
Схема создаётся миграциями так же, как для SQLite.

## 5. Вариант C: без Docker

```bash
cd /opt/hr-ai
npm ci --omit=dev
export $(grep -v '^#' .env | xargs)
npm run migrate      # применить миграции
npm run start        # запустить сервер
```

Для работы под systemd создайте unit с `ExecStart=/usr/bin/node src/server.ts`,
`WorkingDirectory=/opt/hr-ai`, `EnvironmentFile=/opt/hr-ai/.env` и
`Restart=unless-stopped`. Пользователь сервиса — отдельный, не root.

## 6. Reverse proxy и HTTPS

Приложение слушает `127.0.0.1:3000` и **не терминирует TLS**. Перед ним
обязателен reverse proxy предприятия (nginx, IIS ARR, Apache) с сертификатом.

Требования к прокси:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 20m;   # не меньше MAX_UPLOAD_MB
}
```

Важно: сервер доверяет заголовку `X-Forwarded-For` (`trustProxy: true`).
Прокси обязан **перезаписывать** этот заголовок, а не добавлять к нему значение
от клиента — иначе ограничение попыток входа можно обойти.

## 7. Резервное копирование

Что копировать:

1. базу (для SQLite — файл `/data/hr-ai.sqlite`),
2. каталог оригиналов резюме (`/data/uploads`).

Для SQLite снимайте **консистентный снимок**, а не копию файла «на живую»:

```bash
# Снимок базы без остановки сервиса
docker compose exec -T api node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.env.DATABASE_URL.replace('sqlite:', ''));
  db.exec(\"VACUUM INTO '/data/backup.sqlite'\");
  db.close();
"
docker cp hr-ai-api:/data/backup.sqlite ./backup-$(date +%F).sqlite
docker compose exec -T api rm -f /data/backup.sqlite

# Оригиналы резюме
docker run --rm -v hr-ai-deep_hr-ai-data:/data -v "$PWD":/out alpine \
  tar -czf /out/uploads-$(date +%F).tar.gz -C /data uploads
```

Проверка снимка перед тем, как на него полагаться:

```bash
node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('./backup.sqlite');
  console.log('integrity:', db.prepare('pragma integrity_check').get());
  console.log('кандидатов:', db.prepare('select count(*) c from candidates').get());
"
```

Порядок восстановления обратен: остановить сервис, положить файл базы и каталог
оригиналов на место, запустить сервис. Для PostgreSQL — `pg_restore` из дампа,
снятого `pg_dump`.

## 8. Обновление версии

```bash
docker compose -f docker-compose.yml down
git pull            # или распаковать новый архив
docker compose -f docker-compose.yml up -d --build
docker compose logs -f api | grep миграция   # убедиться, что миграции применились
```

Перед обновлением **всегда** снимайте резервную копию: миграции меняют структуру
таблиц и обратной совместимости с прежней версией не гарантируют.

## 9. Наблюдение

| Что | Где |
|---|---|
| Пароль администратора | Переменные окружения контейнера; сброс — `npm run reset:password` (см. `docs/CREDENTIALS.md`) |
| Состояние процесса | `GET /api/health` — `status`, версия, активный модуль ИИ |
| Метрики | `GET /api/metrics` (формат Prometheus, доступен администратору) |
| Логи | stdout контейнера, структурный JSON (pino) |
| Очередь разбора | `hr_ai_jobs{status="queued"}` в метриках |
| Объём данных | `hr_ai_database_records{table="…"}` в метриках |

На что смотреть: рост `hr_ai_jobs{status="queued"}` означает, что обработчик не
успевает; `hr_ai_jobs{status="failed"}` — что резюме не разбираются, причина
видна в журнале задач в интерфейсе.

## 10. Типовые проблемы

| Симптом | Причина | Решение |
|---|---|---|
| `unauthorized` на всех запросах | `AUTH_ENABLED=true`, но пользователь не вошёл | Войти; при потере пароля — сброс через администратора |
| Не входит администратор | База не пуста, bootstrap не срабатывает | Сбросить пароль через API под другой учётной записью администратора |
| Загруженный PDF не разбирается | Нет текстового слоя (скан) | OCR не реализован: попросить текстовую версию |
| `llm_unavailable` в журнале ИИ | Сервер модели недоступен | Проверить `LLM_BASE_URL` из контейнера; пока модель недоступна, оценка считается по правилам |
| Интерфейс не обновился после правки | Статика закеширована браузером | Обновить страницу с очисткой кеша |
| Контейнер `unhealthy` | Не отвечает `/api/health` | `docker compose logs api` — искать ошибку миграции или порта |
