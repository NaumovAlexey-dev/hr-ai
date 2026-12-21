import { getConfig } from '../../config/env.ts';

/**
 * Определяет, покидают ли данные контур предприятия при вызове модели.
 *
 * Зачем отдельная функция, а не флаг в конфигурации: оператор не должен
 * помнить, считается ли его адрес «внешним». Проверяем по адресу сервера
 * модели: локальная машина и внутренние сети данные не выпускают, всё
 * остальное — выпускает.
 *
 * Это не запрет, а диагностика: система обязана предупредить, что текст резюме
 * уходит третьей стороне, а не выясняться это при разборе инцидента.
 */
export interface ExposureAssessment {
  /** true — текст резюме покидает контур. */
  sendsDataOutside: boolean;
  /** Человеческое объяснение причины: его показываем оператору. */
  reason: string;
  /** Адрес, к которому идёт обращение (для диагностики). */
  endpoint: string;
}

/** Локальные адреса и внутренние сети: к ним данные не выходят. */
const INTERNAL_HOST_RE =
  /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+)$/i;

/**
 * Служебные домены предприятия: по RFC 6762 это зона локальной сети, и адреса
 * вида `llm-proxy.company.local` не выходят в интернет. Без этого правила
 * внутренний прокси считался бы утечкой — ложная тревога хуже отсутствия
 * проверки: оператор привыкает игнорировать предупреждение.
 */
const INTERNAL_SUFFIXES = ['.local', '.internal', '.intranet', '.lan', '.corp', '.localdomain'];

/** Домены без точки (как `llm-server`) тоже считаем внутренними. */
function hostLooksInternal(hostname: string): boolean {
  if (!hostname) return false;
  if (INTERNAL_HOST_RE.test(hostname)) return true;
  const lower = hostname.toLowerCase();
  if (INTERNAL_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  // Имя без точки — короткое имя хоста в локальной сети.
  return !hostname.includes('.');
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * Оценивает, уходят ли данные наружу при текущей настройке модели.
 *
 * `mock` — детерминированная заглушка, никуда не обращается.
 * `openai`/`anthropic` — публичные сервисы по умолчанию; свой адрес может
 * оказаться внутренним прокси, тогда данные не выходят.
 * `local` — зависит от `LLM_BASE_URL`.
 */
export function assessExposure(): ExposureAssessment {
  const config = getConfig();
  const provider = config.LLM_PROVIDER;

  if (provider === 'mock') {
    return { sendsDataOutside: false, reason: 'Провайдер-заглушка: внешних обращений нет', endpoint: '' };
  }

  if (provider === 'local') {
    const baseUrl = (config.LLM_BASE_URL || '').trim();
    if (!baseUrl) {
      return { sendsDataOutside: false, reason: 'Адрес сервера модели не задан: обращения не выполняются', endpoint: '' };
    }
    const host = hostOf(baseUrl);
    const internal = hostLooksInternal(host);
    return {
      sendsDataOutside: !internal,
      reason: internal
        ? `Сервер модели во внутренней сети (${host}): данные не покидают контур`
        : `Сервер модели по внешнему адресу (${host}): текст резюме уходит третьей стороне`,
      endpoint: baseUrl,
    };
  }

  // openai/anthropic: свой baseUrl может указывать на внутренний прокси.
  const baseUrl = (config.LLM_BASE_URL || '').trim();
  const host = hostOf(baseUrl);
  if (baseUrl && host && hostLooksInternal(host)) {
    return {
      sendsDataOutside: false,
      reason: `Провайдер ${provider} через внутренний прокси (${host}): данные не покидают контур`,
      endpoint: baseUrl,
    };
  }
  return {
    sendsDataOutside: true,
    reason: `Провайдер ${provider}: данные уходят внешнему сервису`,
    endpoint: baseUrl,
  };
}
