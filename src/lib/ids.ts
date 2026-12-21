import { randomUUID } from 'node:crypto';

/** Идентификаторы сущностей: uuid v4 — генерируются до вставки, диалект-нейтральны. */
export function newId(): string {
  return randomUUID();
}

/** Единый формат времени в БД и API: ISO-8601 UTC с миллисекундами. */
export function nowIso(): string {
  return new Date().toISOString();
}

/** Гарантирует ISO-формат при чтении (SQLite может вернуть как есть, PG — как есть). */
export function asIso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
