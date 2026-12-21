# --- Этап 1: зависимости ---
# node:22-bookworm-slim (glibc, не Alpine): нужен для возможной сборки нативных
# модулей при SQLITE_DRIVER=better3. По умолчанию используется встроенный в Node
# SQLite, поэтому сборка C++ не требуется.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
# Кеш npm и рабочий каталог node-gyp держим внутри проекта (см. .npmrc):
# в изолированных средах сборки $HOME может быть недоступен для записи.
RUN npm ci --no-audit --no-fund

# --- Этап 2: проверка типов ---
# Сборка не должна доехать до рантайма с ошибками типов: это дешёвая страховка,
# которая ловит рассинхронизацию API и типов между модулями.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
COPY tests ./tests
COPY scripts ./scripts
RUN ./node_modules/.bin/tsc --noEmit

# --- Этап 3: рантайм ---
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATABASE_URL=sqlite:/data/hr-ai.sqlite \
    UPLOAD_DIR=/data/uploads \
    SQLITE_DRIVER=node \
    LLM_PROVIDER=mock \
    LOG_LEVEL=info
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json .npmrc ./
COPY src ./src
# Статика: демонстрационный интерфейс + мост к API.
COPY web ./web

# Каталог для SQLite-файла и загруженных резюме монтируется томом.
# Права явно выставляем для непривилегированного пользователя: COPY переносит
# режим файлов из контекста сборки (он может быть 600), а процесс работает не
# под root — иначе Node не сможет прочитать исходники .ts.
RUN mkdir -p /data \
 && chown -R node:node /data /app \
 && chmod -R a+rX /app

USER node
EXPOSE 3000

# Healthcheck бьёт в собственный эндпоинт: проверяет, что приложение реально
# отвечает, а не только что процесс запущен.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Миграции применяются на старте: контейнер самодостаточен, отдельный
# init-контейнер не нужен (миграции идемпотентны).
# Демо-данные загружаются отдельной командой:
#   docker compose exec api node src/cli/seed.ts
CMD ["sh", "-c", "node src/cli/migrate.ts && node src/server.ts"]
