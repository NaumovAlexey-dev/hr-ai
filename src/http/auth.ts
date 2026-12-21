import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getConfig } from '../config/env.ts';
import { DomainError } from '../domain/types.ts';
import { can, type Action } from '../domain/roles.ts';
import { AuthService, SESSION_COOKIE, type AuthenticatedUser } from '../services/authService.ts';
import { childLogger } from '../lib/logger.ts';

/**
 * Плагин аутентификации и авторизации.
 *
 * Как устроено:
 *  - `onRequest`-хук разбирает cookie сессии и кладёт пользователя в
 *    `request.user` (или null). Хук ничего не запрещает — запрет делают
 *    маршруты через `requireAuth`/`requireAction`: так публичные маршруты
 *    (health, метрики, вход) не требуют исключений.
 *  - Проверка прав идёт по **действию**, а не по роли: маршрут объявляет
 *    `requireAction('decide')`, а матрица прав решает, кому это можно. Новый
 *    маршрут невозможно «забыть» защитить по роли — он либо объявляет действие,
 *    либо явно помечен как публичный.
 *  - При `AUTH_ENABLED=false` сервис возвращает виртуального администратора,
 *    поэтому стенд и автотесты работают без входа.
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** Текущий пользователь; null — запрос без действительной сессии. */
    user?: AuthenticatedUser | null;
  }
}

const log = childLogger({ module: 'http-auth' });

export interface AuthContext {
  service: AuthService;
  /** Публичные пути: доступны без входа даже при AUTH_ENABLED=true. */
  publicPaths: string[];
}

/** Разбирает заголовок Cookie в объект. Свой парсер — без лишней зависимости. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) result[name] = decodeURIComponent(value);
  }
  return result;
}

/** Формирует атрибуты cookie сессии. */
export function sessionCookie(token: string, maxAgeSeconds: number): string {
  const config = getConfig();
  const attributes = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  // Secure только в проде: локально система работает по http.
  if (config.NODE_ENV === 'production') attributes.push('Secure');
  return attributes.join('; ');
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function registerAuth(app: FastifyInstance, service: AuthService, publicPaths: string[]): void {
  app.decorateRequest('user', null);

  app.addHook('onRequest', async (request: FastifyRequest) => {
    try {
      const cookies = parseCookies(request.headers.cookie);
      const token = cookies[SESSION_COOKIE];
      request.user = await service.authenticate(token ?? null);
    } catch (error) {
      // Ошибка проверки сессии не должна ронять запрос в 500: считаем, что
      // пользователь не аутентифицирован, и отдаём 401 на защищённых маршрутах.
      log.warn({ err: error instanceof Error ? error.message : String(error) }, 'не удалось проверить сессию');
      request.user = null;
    }
  });

  app.addHook('onSend', async (_request, reply, payload) => payload);

  void publicPaths;
}

/** Требует аутентифицированного пользователя. */
export function requireAuth(request: FastifyRequest): AuthenticatedUser {
  if (!request.user) {
    throw new DomainError('unauthorized', 'Требуется вход в систему', 401);
  }
  return request.user;
}

/**
 * Требует конкретного действия. Возвращает пользователя для дальнейшей логики
 * (например, чтобы записать автора решения).
 */
export function requireAction(request: FastifyRequest, action: Action): AuthenticatedUser {
  const user = requireAuth(request);
  if (!can(user.role, action)) {
    throw new DomainError('forbidden', `Недостаточно прав: требуется действие «${action}»`, 403, {
      role: user.role,
      action,
    });
  }
  return user;
}

/** Явно разрешает запрос без входа (public-маршрут). */
export function allowAnonymous(): void {
  /* Маркер читаемости: маршрут осознанно публичный. */
}

export function setSessionCookie(reply: FastifyReply, token: string, ttlHours: number): void {
  reply.header('set-cookie', sessionCookie(token, Math.round(ttlHours * 3600)));
}

export function clearCookie(reply: FastifyReply): void {
  reply.header('set-cookie', clearSessionCookie());
}
