# Мониторинг: метрики, дашборды, алерты

Раздел эксплуатации: как смотреть состояние системы и что делать, когда алерт
сработал. Реализует UC17 из `18-tz-observability`.

## Запуск

```bash
docker compose --profile monitoring up -d
```

Поднимаются четыре контейнера: приложение, Prometheus, Alertmanager, Grafana.
Дашборды и источник данных создаются при старте — ручная настройка не нужна.

| Что | Адрес | Доступ |
|---|---|---|
| Grafana | http://127.0.0.1:3001 | admin / `${GRAFANA_PASSWORD}` (по умолчанию `admin`) |
| Prometheus | не публикуется | внутри сети compose |
| Alertmanager | не публикуется | внутри сети compose |
| Метрики приложения | `/api/metrics` | администратор или токен скрапера |

Prometheus и Alertmanager наружу не публикуются: метрики раскрывают структуру
системы и объём данных. Grafana доступна только с localhost.

## Токен скрапера

Prometheus не умеет сессионную аутентификацию, а `/api/metrics` закрыт ролью
администратора. Для сбора задаётся `METRICS_TOKEN`:

```bash
METRICS_TOKEN='длинная-случайная-строка' docker compose --profile monitoring up -d
```

Токен даёт ровно одно право — читать метрики. Значение по умолчанию
`dev-metrics-token` годится только для локального стенда.

## Метрики

Правило кардинальности: **в метках нет идентификаторов, имён и логинов.** Только
категории. Тест проверяет это отдельно: метка с идентификатором кандидата
превращает метрику в базу данных.

### Оценка соответствия

| Метрика | Тип | Метки |
|---|---|---|
| `hr_ai_score_duration_seconds` | histogram | `stage` = lexical / semantic / review / model / total |
| `hr_ai_score_value` | histogram | — |
| `hr_ai_score_total` | counter | `verdict` |
| `hr_ai_requirement_conclusions_total` | counter | `source`, `covered` |
| `hr_ai_snapshot_write_failures_total` | counter | — |

`hr_ai_score_duration_seconds` — время **расчёта**, а не HTTP-запроса. Это разные
величины: запрос может быть быстрым при медленном расчёте и наоборот.

### Языковая модель

| Метрика | Тип | Метки |
|---|---|---|
| `hr_ai_llm_requests_total` | counter | `provider`, `outcome` = ok / timeout / error / refused |
| `hr_ai_llm_request_duration_seconds` | histogram | `provider` |
| `hr_ai_semantic_pass_total` | counter | `enabled` |
| `hr_ai_llm_provider_up` | gauge | `provider`, `stub` |

`refused` отдельно от `error`: отказ вернуть корректную схему — нарушение
контракта, а не сбой провайдера, и лечится иначе.

### Модели и HTTP

| Метрика | Тип | Метки |
|---|---|---|
| `hr_ai_model_info` | gauge | `model`, `version` |
| `hr_ai_model_quality` | gauge | `model`, `version`, `metric` |
| `hr_ai_http_requests_total` | counter | `method`, `route`, `status` |
| `hr_ai_http_request_duration_seconds` | histogram | `method`, `route` |
| `hr_ai_jobs` | gauge | `status` |
| `hr_ai_database_records` | gauge | `table` |

`hr_ai_http_request_duration_ms` оставлена для совместимости и помечена как
устаревшая: процентили по сумме и числу наблюдений не восстанавливаются.

## Дашборды

Четыре дашборда лежат в `monitoring/grafana/dashboards/` как JSON:

1. **Обзор** — нагрузка, доля 5xx, p95 задержки, очередь, доступность провайдера.
2. **Оценка соответствия** — p95 по стадиям, распределение баллов, вклад
   источников, вердикты, сбои записи снимка.
3. **Языковая модель** — исходы вызовов, задержка, доля отказов по схеме, доля
   оценок без семантики.
4. **Модели** — активная версия, качество на эталонном наборе.

Дашборды — часть кода: правка это коммит. Правки в интерфейсе Grafana не
сохраняются (`allowUiUpdates: false`) — иначе они теряются при пересоздании
контура, а для диссертации это означает невоспроизводимость.

## Алерты

Правила — `monitoring/prometheus/alerts.yml`.

| Алерт | Условие | Уровень |
|---|---|---|
| `LlmProviderDown` | провайдер недоступен 5 мин | warning |
| `LlmErrorRateHigh` | доля неуспешных вызовов > 20% за 10 мин | warning |
| `Http5xxRateHigh` | доля 5xx > 1% за 5 мин | critical |
| `ApiNotScraped` | метрики не приходят 5 мин | critical |
| `SnapshotWriteFailures` | снимок решения не пишется | **critical** |
| `ScoringSlowWithoutModel` | p95 расчёта > 2 с | warning |
| `ScoringSlowWithModel` | p95 расчёта > 8 с | warning |
| `ModelNotLoaded` | модель выключена дольше 5 мин | warning |
| `EstaffConnectorErrors` | ошибки коннектора > 10 за 5 мин | warning |

**Самый важный — `SnapshotWriteFailures`.** Он не про удобство: если снимок не
пишется, система теряет свойство, ради которого написана работа, — возможность
восстановить расчёт.

Уведомления по умолчанию никуда не уходят: в `alertmanager.yml` получатель пуст.
Адрес корпоративной системы согласуется отдельно, и подставлять вымышленный
webhook хуже, чем не подставлять ничего.

## Чего пока нет

Эти метрики объявлены в ТЗ, но их нечему заполнять — соответствующие функции не
реализованы. Панели для них есть и будут пустыми до подключения:

| Метрика | Ждёт |
|---|---|
| `hr_ai_ranking_duration_seconds{mode}` | асинхронное ранжирование базы (UC07) |
| `hr_ai_ranking_batch_size` | то же |
| `hr_ai_estaff_connector_requests_total` | коннектор E-Staff (UC16) |
| `hr_ai_retention_predictions_total` | модель удержания (UC12) |

Это сознательный выбор: отдавать нули вместо отсутствия метрики — значит
показывать «всё хорошо» там, где ничего не измеряется.

## Проверка

```bash
# Метрики отдаются и содержат нужные семейства
curl -s -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:3000/api/metrics | grep -E '^hr_ai_(score|model|llm)'

# Prometheus видит приложение
docker exec hr-ai-prometheus wget -qO- 'http://localhost:9090/api/v1/targets' | grep -o '"health":"[a-z]*"'

# p95 по стадиям считается (нужны свежие расчёты в окне)
docker exec hr-ai-prometheus wget -qO- 'http://localhost:9090/api/v1/query?query=histogram_quantile(0.95,sum(rate(hr_ai_score_duration_seconds_bucket[5m]))by(le,stage))'
```

Пустой ответ p95 означает «в окне не было расчётов», а не поломку: процентиль
строится по приросту счётчиков.
