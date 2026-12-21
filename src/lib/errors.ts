import { DomainError } from '../domain/types.ts';

/**
 * Перевод любых исключений в доменную ошибку с HTTP-статусом.
 *
 * Зачем: сервисы бросают `DomainError` (NotFoundError/ValidationError), но
 * случаются и «чужие» ошибки — падение парсера тела запроса, лимит размера
 * файла от multipart, таймауты. Все они должны выглядеть для клиента
 * одинаково предсказуемо, а для разработчика — оставаться диагностируемыми.
 */
export function toDomainError(error: unknown): DomainError {
  if (error instanceof DomainError) return error;

  const anyError = error as { statusCode?: number; code?: string; message?: string; name?: string };
  const status = anyError?.statusCode ?? 500;

  if (anyError?.code === 'FST_REQ_FILE_TOO_LARGE') {
    return new DomainError('file_too_large', 'Файл превышает допустимый размер', 413);
  }
  if (anyError?.code === 'FST_INVALID_MULTIPART_CONTENT_TYPE') {
    return new DomainError('invalid_multipart', 'Ожидается multipart/form-data с файлом резюме', 400);
  }
  if (status === 400 && /validation|schema/i.test(anyError?.message ?? '')) {
    return new DomainError('validation_failed', anyError.message ?? 'Некорректные данные запроса', 400);
  }
  if (status >= 400 && status < 500) {
    return new DomainError(anyError?.code ?? 'bad_request', anyError?.message ?? 'Некорректный запрос', status);
  }
  return new DomainError('internal_error', 'Внутренняя ошибка сервера', 500, {
    cause: anyError?.message ?? String(error),
  });
}

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
  requestId: string;
}

export function domainErrorResponse(error: DomainError, requestId: string): ErrorEnvelope {
  return {
    error: {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    },
    requestId,
  };
}
