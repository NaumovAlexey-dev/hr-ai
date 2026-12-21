/**
 * Определение того, покидают ли данные контур предприятия.
 *
 * Тест важен содержательно: если система ошибётся в эту сторону, персональные
 * данные кандидатов уйдут третьей стороне без предупреждения. Проверяем не
 * только флаг, но и граничные случаи адресов: внутренний домен без точки,
 * приватные диапазоны, прокси для публичного провайдера.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

/** Проверяет оценку при заданной конфигурации модели. */
async function check(env: { provider: string; baseUrl?: string }): Promise<{ outside: boolean; reason: string }> {
  process.env.LOG_LEVEL = 'silent';
  process.env.LLM_PROVIDER = env.provider;
  process.env.LLM_BASE_URL = env.baseUrl ?? '';
  const { resetConfigCache, loadConfig } = await import('../src/config/env.ts');
  resetConfigCache();
  loadConfig();
  const { assessExposure } = await import('../src/modules/llm/exposure.ts');
  const result = assessExposure();
  return { outside: result.sendsDataOutside, reason: result.reason };
}

describe('данные наружу: определение по настройке модели', () => {
  test('заглушка ничего не отправляет', async () => {
    const result = await check({ provider: 'mock' });
    assert.equal(result.outside, false);
    assert.match(result.reason, /заглушка/i);
  });

  test('публичный адрес модели — данные уходят наружу', async () => {
    const result = await check({ provider: 'local', baseUrl: 'https://openrouter.ai/api/v1' });
    assert.equal(result.outside, true);
    assert.match(result.reason, /внешнему|третьей стороне/i);
  });

  test('локальная машина — данные остаются в контуре', async () => {
    for (const baseUrl of ['http://127.0.0.1:11434/v1', 'http://localhost:11434/v1']) {
      const result = await check({ provider: 'local', baseUrl });
      assert.equal(result.outside, false, `адрес ${baseUrl} должен считаться внутренним`);
    }
  });

  test('внутренние сети и имена без домена — в контуре', async () => {
    for (const baseUrl of [
      'http://10.1.2.3:8080/v1',
      'http://192.168.10.5:11434/v1',
      'http://172.20.0.7/v1',
      // Имя без точки — типичный внутренний DNS предприятия.
      'http://llm-server/v1',
    ]) {
      const result = await check({ provider: 'local', baseUrl });
      assert.equal(result.outside, false, `адрес ${baseUrl} должен считаться внутренним`);
    }
  });

  test('публичный провайдер через внутренний прокси — в контуре', async () => {
    // Иначе прокси предприятия считался бы утечкой, хотя данные не выходят.
    const result = await check({ provider: 'openai', baseUrl: 'https://llm-proxy.company.local/v1' });
    assert.equal(result.outside, false);
    assert.match(result.reason, /прокси/i);
  });

  test('публичный провайдер без прокси — данные уходят наружу', async () => {
    const result = await check({ provider: 'openai' });
    assert.equal(result.outside, true);
  });

  test('адрес не задан — обращений не будет, значит и утечки нет', async () => {
    const result = await check({ provider: 'local' });
    assert.equal(result.outside, false);
    assert.match(result.reason, /не задан/i);
  });
});
