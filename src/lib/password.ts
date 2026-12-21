import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options?: { N?: number; r?: number; p?: number; maxmem?: number },
) => Promise<Buffer>;

/**
 * Хеширование и проверка паролей на встроенном `node:crypto` (scrypt).
 *
 * Почему scrypt, а не bcrypt/argon2:
 *  - bcrypt и argon2 — нативные модули, их сборка в закрытом контуре
 *    предприятия превращается в отдельную задачу (а мы уже сталкивались с
 *    падением нативной сборки на этом Node);
 *  - scrypt встроен в Node, устойчив к перебору на GPU и рекомендован
 *    RFC 7914. Параметры N=16384, r=8, p=1 — практический стандарт
 *    (порядка 16 МБ памяти и десятков миллисекунд на проверку).
 *
 * Формат хранения версионирован: `scrypt$N$r$p$hashHex`. Соль лежит в
 * отдельной колонке, поэтому смена параметров не требует сброса паролей —
 * старые хеши остаются проверяемыми, а новые считаются с новыми параметрами.
 */

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;

/** Минимальные требования к паролю: длина важнее «сложности» символов. */
export const MIN_PASSWORD_LENGTH = 10;

export interface PasswordHash {
  hash: string;
  salt: string;
}

export function validatePasswordStrength(password: string): { ok: boolean; reason?: string } {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, reason: `Пароль должен быть не короче ${MIN_PASSWORD_LENGTH} символов` };
  }
  if (/^\s|\s$/.test(password)) {
    return { ok: false, reason: 'Пароль не должен начинаться или заканчиваться пробелом' };
  }
  // Проверяем только однозначно слабые последовательности. Слова вроде
  // «admin» намеренно НЕ блокируем: они встречаются в осмысленных паролях
  // («Admin!Ural2026»), а запрет мешает пользователям без пользы для стойкости.
  const weak = ['password', 'qwerty', '123456', 'qwertyui', 'letmein', 'welcome1', 'hr-ai', 'hr_ai'];
  const lowered = password.toLowerCase();
  if (weak.some((pattern) => lowered.includes(pattern))) {
    return { ok: false, reason: 'Пароль содержит очевидную последовательность или слово-подсказку' };
  }
  return { ok: true };
}

/** Генерирует соль и хеш пароля. */
export async function hashPassword(password: string): Promise<PasswordHash> {
  const salt = randomBytes(SALT_LENGTH).toString('hex');
  const derived = await scryptAsync(password, salt, KEY_LENGTH, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return { hash: `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${derived.toString('hex')}`, salt };
}

/**
 * Проверяет пароль. Сравнение — constant-time, чтобы по времени ответа нельзя
 * было подбирать пароль посимвольно.
 */
export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  const parsed = parseStoredHash(stored.hash);
  if (!parsed) return false;
  const derived = await scryptAsync(password, stored.salt, parsed.keyLength, {
    N: parsed.N,
    r: parsed.r,
    p: parsed.p,
  });
  const expected = Buffer.from(parsed.hashHex, 'hex');
  if (expected.length !== derived.length) return false;
  return timingSafeEqual(expected, derived);
}

/** Разбирает формат `scrypt$N$r$p$hashHex`; неизвестный формат → null. */
export function parseStoredHash(value: string): { N: number; r: number; p: number; keyLength: number; hashHex: string } | null {
  const parts = String(value ?? '').split('$');
  if (parts.length !== 5 || parts[0] !== 'scrypt') return null;
  const N = Number.parseInt(parts[1], 10);
  const r = Number.parseInt(parts[2], 10);
  const p = Number.parseInt(parts[3], 10);
  const hashHex = parts[4];
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || !/^[0-9a-f]+$/i.test(hashHex)) return null;
  return { N, r, p, keyLength: hashHex.length / 2, hashHex };
}

/**
 * Генерация пароля для bootstrap-администратора и сбросов.
 * Алфавит без похожих символов (0/O, 1/l/I), чтобы пароль можно было
 * продиктовать или переписать без ошибок.
 */
export function generatePassword(length = 16): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#%*+';
  const bytes = randomBytes(length);
  let result = '';
  for (let i = 0; i < length; i += 1) {
    result += alphabet[bytes[i] % alphabet.length];
  }
  return result;
}
