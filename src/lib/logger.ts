import { pino, type Logger } from 'pino';
import { getConfig } from '../config/env.ts';

/**
 * Структурное логирование (pino).
 *
 * Обоснование: JSON-логи читаются и человеком, и сборщиками (Loki/ELK), а
 * redact гарантирует, что персональные данные кандидата и ключи провайдеров
 * не утекут в лог-хранилище.
 */
let root: Logger | null = null;

export function getLogger(): Logger {
  if (root) return root;
  const config = getConfig();
  root = pino({
    level: config.LOG_LEVEL,
    base: { service: 'hr-ai-deep', env: config.NODE_ENV },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'apiKey',
        '*.apiKey',
        'candidate.contacts',
        '*.recruiter_note',
      ],
      censor: '[redacted]',
    },
  });
  return root;
}

export function childLogger(bindings: Record<string, unknown>): Logger {
  return getLogger().child(bindings);
}

export function resetLogger(): void {
  root = null;
}
