import { z } from 'zod';

/**
 * Вся конфигурация читается из окружения и валидируется на старте.
 * Принцип: приложение не должно запускаться в полу-настроенном состоянии —
 * лучше упасть на старте с понятным сообщением, чем упасть в рантайме.
 */

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  ASSESSMENT_INDEX: z.string().trim().default(''),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  /** sqlite:<путь> — по умолчанию; postgres://user:pass@host:port/db — для docker-compose. */
  DATABASE_URL: z.string().default('sqlite:./data/hr-ai.sqlite'),

  /** Каталог с загруженными резюме (файлы на диске, метаданные — в БД). */
  UPLOAD_DIR: z.string().default('./data/uploads'),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(15),
  /** Сколько файлов можно принять в одной пакетной загрузке. */
  MAX_UPLOAD_FILES: z.coerce.number().int().min(1).max(200).default(20),

  /**
   * Провайдер LLM: mock | openai | anthropic | local.
   * mock — детерминированный офлайн-провайдер на эвристиках: система
   * полностью работоспособна без внешних ключей (важно для стенда и CI).
   */
  LLM_PROVIDER: z.enum(['mock', 'openai', 'anthropic', 'local']).default('mock'),
  LLM_MODEL: z.string().default(''),
  LLM_BASE_URL: z.string().default(''),
  LLM_API_KEY: z.string().default(''),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  LLM_MAX_RETRIES: z.coerce.number().int().min(0).max(8).default(2),
  LLM_TEMPERATURE: z.coerce.number().min(0).max(2).default(0),

  /** Промпты хранятся в БД; здесь — включать ли LLM-обогащение парсинга резюме. */
  RESUME_LLM_ENRICH: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  /**
   * Аутентификация и роли.
   *
   * false (по умолчанию) — «открытый» режим: система работает как стенд,
   * каждый запрос выполняется с правами администратора. Это нужно для
   * демонстрации и автотестов.
   * true — вход по логину и паролю, права ограничиваются ролью пользователя.
   */
  AUTH_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /** Время жизни сессии в часах. */
  SESSION_TTL_HOURS: z.coerce.number().positive().max(720).default(12),

  /** Bootstrap-администратор: создаётся при первом старте, если база пуста. */
  ADMIN_EMAIL: z.string().email().default('admin@hr-ai.local'),
  // Пусто — допустимо: тогда при первом старте будет сгенерирован пароль.
  // Если значение задано, оно обязано проходить минимальную политику.
  ADMIN_PASSWORD: z
    .string()
    .default('')
    .refine((value) => value === '' || value.trim().length >= 8, {
      message: 'ADMIN_PASSWORD должен быть пустым или содержать не менее 8 символов',
    }),
  ADMIN_NAME: z.string().default('Администратор системы'),

  /**
   * Фоновый воркер очереди задач. Включать в проде обязательно, если резюме
   * загружаются через интерфейс (иначе задачи копятся в статусе «в очереди»).
   * В тестах выключается, чтобы задачи выполнялись вручную.
   */
  WORKER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /** Интервал опроса очереди, мс. */
  WORKER_POLL_MS: z.coerce.number().int().positive().max(60000).default(1000),
  /** Через сколько считать задачу в работе «зависшей» и вернуть в очередь, мс. */
  WORKER_STALE_MS: z.coerce.number().int().positive().default(600000),
  /** Максимум попыток выполнения задачи. */
  WORKER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),

  /**
   * Наполнить базу демонстрационным набором при старте, если она пуста.
   * Нужно для E2E-прогонов и для «стенда с нуля» без ручного запуска сида.
   */
  SEED_ON_START: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /**
   * Админка (удаление данных через интерфейс). По умолчанию ВЫКЛЮЧЕНА:
   * разрушающие операции должны включаться осознанно для конкретного контура.
   */
  /**
   * Обучаемая модель ранжирования. Выключена по умолчанию: модель включается
   * после проверки качества на данных заказчика, а до этого расчёт идёт правилом.
   */
  MODEL_RANKING_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  /** Путь к артефакту модели (JSON). Читается только при включённом флаге. */
  MODEL_RANKING_PATH: z.string().default('./data/models/ranking.json'),
  ADMIN_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /**
   * Токен для сбора метрик внешней системой мониторинга.
   *
   * Prometheus не умеет сессионную аутентификацию, а `/api/metrics` по ТЗ закрыт
   * ролью администратора. Пустое значение — сбор только с сессией (как раньше).
   * Токен даёт ровно одно право: читать метрики.
   */
  METRICS_TOKEN: z.string().default(''),

  /** Порог предупреждения по коэффициенту паритета (правило четырёх пятых). */
  PARITY_THRESHOLD: z.coerce.number().min(0).max(1).default(0.8),
  /** Минимальный размер группы для статистически значимого вывода. */
  PARITY_MIN_SAMPLE: z.coerce.number().int().positive().default(5),
});

export type AppConfig = z.infer<typeof envSchema> & {
  isSqlite: boolean;
  isPostgres: boolean;
};

let cached: AppConfig | null = null;

export function loadConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  const parsed = envSchema.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
    throw new Error(`Некорректная конфигурация окружения:\n${issues}`);
  }
  const env = parsed.data;
  const url = env.DATABASE_URL;
  const config: AppConfig = {
    ...env,
    isSqlite: url.startsWith('sqlite:'),
    isPostgres: url.startsWith('postgres://') || url.startsWith('postgresql://'),
  };
  if (!config.isSqlite && !config.isPostgres) {
    throw new Error(`DATABASE_URL должен начинаться с sqlite: или postgres://, получено: ${url}`);
  }
  cached = config;
  return config;
}

export function getConfig(): AppConfig {
  return cached ?? loadConfig();
}

export function resetConfigCache(): void {
  cached = null;
}

/** Разбор `sqlite:<путь>` в путь к файлу (или ':memory:'). */
export function sqliteFileFromUrl(url: string): string {
  const raw = url.replace(/^sqlite:(\/\/)?/, '');
  if (raw === '' || raw === ':memory:') return ':memory:';
  return raw;
}
