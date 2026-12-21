/**
 * Приведение исключений к доменной ошибке и служебные идентификаторы.
 *
 * Проверяются ветви перевода: своя доменная ошибка проходит как есть, ошибки
 * Fastify получают понятный код и статус, остальное превращается во внутреннюю.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { DomainError } from '../src/domain/types.ts';
import { domainErrorResponse, toDomainError } from '../src/lib/errors.ts';
import { asIso, newId, nowIso } from '../src/lib/ids.ts';

describe('toDomainError', () => {
  test('доменная ошибка возвращается без изменений', () => {
    const original = new DomainError('not_found', 'Кандидат не найден', 404);
    assert.equal(toDomainError(original), original);
  });

  test('файл больше лимита даёт код file_too_large и статус 413', () => {
    const error = toDomainError({ code: 'FST_REQ_FILE_TOO_LARGE' });
    assert.equal(error.code, 'file_too_large');
    assert.equal(error.statusCode, 413);
  });

  test('неверный тип multipart даёт код invalid_multipart и статус 400', () => {
    const error = toDomainError({ code: 'FST_INVALID_MULTIPART_CONTENT_TYPE' });
    assert.equal(error.code, 'invalid_multipart');
    assert.equal(error.statusCode, 400);
  });

  test('ошибка схемы запроса становится validation_failed с текстом причины', () => {
    const error = toDomainError({ statusCode: 400, message: 'validation: тело не соответствует схеме' });
    assert.equal(error.code, 'validation_failed');
    assert.equal(error.statusCode, 400);
    assert.match(error.message, /схеме/);
  });

  test('прочие ошибки клиента сохраняют свой код и статус', () => {
    const error = toDomainError({ statusCode: 403, code: 'forbidden', message: 'Нет прав' });
    assert.equal(error.code, 'forbidden');
    assert.equal(error.statusCode, 403);
    assert.equal(error.message, 'Нет прав');
  });

  test('неизвестная ошибка становится внутренней без подробностей наружу', () => {
    const error = toDomainError(new Error('внутренний сбой разбора'));
    assert.equal(error.code, 'internal_error');
    assert.equal(error.statusCode, 500);
    assert.equal(error.message, 'Внутренняя ошибка сервера');
    assert.match(String((error.details as { cause?: string })?.cause), /внутренний сбой/);
  });
});

describe('domainErrorResponse', () => {
  test('конверт содержит код, сообщение и идентификатор запроса', () => {
    const envelope = domainErrorResponse(new DomainError('not_found', 'Нет записи', 404), 'req-1');
    assert.equal(envelope.error.code, 'not_found');
    assert.equal(envelope.error.message, 'Нет записи');
    assert.equal(envelope.requestId, 'req-1');
    assert.equal(envelope.error.details, undefined);
  });

  test('подробности попадают в конверт, если они заданы', () => {
    const envelope = domainErrorResponse(
      new DomainError('validation_failed', 'Ошибка', 400, { field: 'email' }),
      'req-2',
    );
    assert.deepEqual(envelope.error.details, { field: 'email' });
  });
});

describe('идентификаторы и время', () => {
  test('newId возвращает уникальный uuid v4', () => {
    const ids = new Set(Array.from({ length: 100 }, () => newId()));
    assert.equal(ids.size, 100);
    for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test('nowIso отдаёт ISO-8601 UTC с миллисекундами', () => {
    assert.match(nowIso(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  test('asIso приводит Date и строку к одному виду, пустые значения — к null', () => {
    assert.equal(asIso(null), null);
    assert.equal(asIso(undefined), null);
    assert.equal(asIso(new Date('2026-02-02T10:00:00.000Z')), '2026-02-02T10:00:00.000Z');
    assert.equal(asIso('2026-02-02T10:00:00Z'), '2026-02-02T10:00:00.000Z');
  });
});
