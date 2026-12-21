# Архитектура HR-AI Аналитика

Документ объясняет, **почему** система устроена именно так: какие решения приняты,
какие альтернативы отклонены и чем это подтверждается в коде. Пересказ кода без
обоснований здесь намеренно отсутствует.

Оглавление:

1. [Что было в демо-прототипе и чего в нём не хватало](#1-что-было-в-демо-прототипе-и-чего-в-нём-не-хватало)
2. [Архитектурные решения и обоснования](#2-архитектурные-решения-и-обоснования)
3. [Схема БД](#3-схема-бд)
4. [Поток данных по сценариям](#4-поток-данных-по-сценариям)
5. [API-контракт](#5-api-контракт)
6. [Схема скоринга](#6-схема-скоринга)
7. [Безопасность и приватность (ПДн)](#7-безопасность-и-приватность-пдн)
8. [План развития](#8-план-развития)

---

## 1. Что было в демо-прототипе и чего в нём не хватало

Система выросла из одностраничного HTML-прототипа. Сам файл прототипа в репозиторий
не входит, но его данные и методика перенесены дословно:

- **вакансии и требования** — `SEED_VACANCIES` в `src/db/seedData.ts`: 6 вакансий
  промышленного предприятия (технолог, ведущий технолог, электромонтажник,
  конструктор, ОКГ, HR) с разметкой «критично/желательно» и способом проверки;
- **кандидаты** — `SEED_CANDIDATES`: 14 резюме с каналом отклика, стажем, навыками
  и заметками рекрутера;
- **«прошлые решения»** — поле `seedDecision` (вердикт + оценка HR);
- **методика скоринга** — воспроизведена функцией `legacyMatchPercent`
  (`src/db/seed.ts`): покрытие критичных × 0.7 + покрытие желательных × 0.3;
- **эталонные наборы закрытых требований** — `legacyMatchIdx`: какие индексы
  требований прототип считал закрытыми для каждой пары «кандидат × вакансия».

### Функции прототипа, которые сохранены

| Возможность прототипа | Как перенесена |
|---|---|
| Список вакансий с требованиями | `vacancies` + `vacancy_requirements`, API `/api/vacancies` |
| Рейтинг кандидатов по вакансии | `MatchingService.ranking` + `GET /api/vacancies/:id/ranking` |
| Расчёт соответствия по требованиям | `computeSystemScore` (`src/modules/matching/score.ts`) |
| Учёт мнения HR с весом | `computeFinalScore`, `hrWeight` у вакансии и в решении |
| Вердикты «рекомендован / на паузе / отказ» | `verdictFromScore`, пороги 70/40 |
| Экспорт протокола решения (JSON/текст) | `ReportService`, `/api/decisions/:id/export.{json,txt}` |
| Bias-аудит по каналам (правило четырёх пятых) | `src/modules/bias/audit.ts`, `/api/bias-audit` |

### Пробелы прототипа, которые система закрывает

| Пробел | Решение в системе |
|---|---|
| Данные жили в памяти браузера и терялись | БД (SQLite/PostgreSQL), миграции Kysely, сид |
| Соответствие было расставлено заранее, а не вычислялось | Детерминированный движок `computeSystemScore` считает всё из текста резюме |
| Не было хранения резюме и разбора | Таблицы `resumes` (снимок `extraction` + версия парсера) и `candidates` |
| Резюме вводились вручную | Собственный PDF-парсер `src/modules/parsing/*` |
| Не было истории: изменение данных «переписывало» прошлое | Неизменяемые решения со снимком расчёта; `audit_log` |
| Не было API и многопользовательского доступа | Fastify API + SPA `web/` |
| Bias-аудит считался «на глаз» по встроенным числам | Аудит строится по фактическим решениям из БД, с `narrative` |
| Не было ИИ-сигналов и журнала обращений к модели | Модуль LLM (mock/openai/anthropic/local) + `llm_calls` |

### Что у прототипа было осознанно НЕ перенесено

- **Автоматический отказ по непокрытым критичным требованиям.** В системе
  непокрытые критичные требования выносятся отдельным предупреждением
  (`buildDiscrepancies` → `resume_missing_critical`) и **не снижают балл**
  автоматически: отсутствие упоминания в резюме ≠ отсутствие навыка. Это прямо
  зафиксировано в комментарии к `computeSystemScore`.

---

## 2. Архитектурные решения и обоснования

### 2.1 Слои и направление зависимостей

```
http/ (Fastify, zod-валидация, DTO)
  └── services/ (сценарии: загрузка, матчинг, решение, аудит, отчёты)
        ├── modules/ (чистая логика: matching, parsing, llm, textcheck, bias, prompts)
        └── db/ (Kysely: schema, repositories, migrator, seed)
domain/ (типы, схемы запросов, доменные ошибки) — не зависит ни от чего, кроме zod
```

**Обоснование.** Логика, влияющая на судьбу кандидата, вынесена в `modules/matching`
и не знает ни о HTTP, ни о БД. Это даёт три эффекта: её можно покрыть юнит-тестами
без инфраструктуры; её результат воспроизводим; смена транспорта или СУБД не
трогает расчёт. Сервисы содержат только транзакционные сценарии, репозитории — только
маппинг строк и аудит. HTTP-контроллеры тонкие: `parseWith(schema)` → вызов сервиса →
ответ. Такое разделение проверяется тестами `tests/engine.test.ts` (чистые функции),
`tests/services.test.ts` (сценарии) и `tests/api.test.ts` (контракт).

### 2.2 Диалект-нейтральная схема и два драйвера SQLite

**Решение.** Все идентификаторы — `TEXT` (uuid v4, генерируется до вставки), время —
`TEXT` ISO-8601 UTC (проставляет приложение), JSON — `TEXT` с сериализацией в
репозитории, boolean — `ColumnType<boolean, ...>` с нормализацией через
`BooleanNormalizerPlugin` (`src/db/plugins.ts`).

**Почему.** Целевая прод-СУБД — PostgreSQL (конкурентная запись, аналитика,
репликация), но система обязана подниматься одной командой без внешних сервисов,
поэтому базовый контур — SQLite. Если бы схема использовала `SERIAL`, `TIMESTAMPTZ`
и нативные `JSONB`/`BOOLEAN`, каждый запрос пришлось бы писать дважды. Вместо этого
различия СУБД изолированы в трёх местах: `createDb` (выбор диалекта), плагин
нормализации boolean и хелпер `asBool` при чтении. Миграции (`src/db/migrations/*`)
написаны на Kysely schema builder и исполняются на обоих диалектах.

**Драйвер SQLite.** По умолчанию — встроенный `node:sqlite` через собственный
`NodeSqliteDialect` (`src/db/nodeSqliteDialect.ts`): он не является нативным аддоном,
поэтому `npm install` не компилирует C++ и не зависит от ABI Node. `better-sqlite3`
оставлен как опция (`SQLITE_DRIVER=better3`) и подключён через `optionalDependencies`,
чтобы не тянуть сборку в базовый сценарий. В обоих случаях включаются
`foreign_keys = ON`, `busy_timeout = 5000`, а для файловой БД — WAL.

### 2.3 Неизменяемые решения и снимок расчёта

**Решение.** `POST /api/decisions` всегда создаёт **новую** строку в `decisions`.
Повторный вызов по той же паре «кандидат × вакансия» не обновляет прошлую, а
добавляет ещё одну. Вместе с баллами сохраняется снимок: `reasons`,
`discrepancies`, `missing_critical`, `hr_weight`, `raw_score`, `formula` (в отчёте),
`ai_check`.

**Почему.** Это требование HR-аудита: нужно уметь объяснить, на основании каких
данных и правил принято решение месяцы назад. Если требования вакансии потом
изменят, старый протокол не должен «поплыть». Поэтому `ReportService` собирает
экспорт **из снимка решения**, а не пересчитывает его при выгрузке. Тест
`tests/services.test.ts` фиксирует, что после второго решения первое остаётся
побитово тем же (`reasons`, `discrepancies`, `finalScore`).

### 2.4 Детерминированное ядро + опциональный LLM

**Решение.** Базовый расчёт полностью детерминирован и офлайнов; LLM по умолчанию —
`mock`. Реальные провайдеры подключаются переменными окружения и используются в
«песочнице» промптов (`POST /api/llm/run`), обогащении разбора и семантических
операциях.

**Почему.**
- **Воспроизводимость.** Один и тот же текст и требования обязаны давать один балл —
  иначе решение невозможно защитить. LLM с `temperature > 0` этого не гарантирует.
- **Объяснимость.** В решении видно метод сопоставления (`phrase`/`domain`/`synonym`/
  `stem`/`keyword`/`years`), уверенность и **цитату** из резюме. Ответ модели такой
  цитаты не даёт.
- **Работа без ключей и сети.** Демонстрация и CI не должны зависеть от внешнего API.
- **Деньги и приватность.** Каждый вызов модели — это отправка текста резюме наружу;
  в базовом сценарии этого не происходит вовсе.

Там, где правила слабы (свободные формулировки, семантическое сходство), LLM можно
включить, но его результат не меняет интерпретацию вердикта: детектор типового
текста, например, всегда помечает ИИ-оценку как «справочно, на балл не влияет».

### 2.5 Почему свой стеммер и словари, а не NLP-библиотека

**Решение.** `src/modules/matching/text.ts` содержит собственные `normalizeText`,
`stem`, `normalizeStem`, `SYNONYMS`, `DOMAIN_GROUPS`, `CLICHES`.

**Почему.**
- **Узкая предметная область.** Резюме — русскоязычные технические тексты с
  устойчивыми терминами («ЕСКД», «Спрут-ТП», «Компас-3D»). Полноценный Snowball
  здесь не нужен: задача — свести «схемами» и «схем» к одной основе.
- **Нулевые зависимости и предсказуемость.** Нет словарей-исключений и версий
  моделей, поведение не меняется при обновлении библиотеки.
- **Объяснимость.** Совпадение всегда можно показать цитатой и назвать метод.
  Embeddings дали бы «похожесть 0.83» без объяснения, откуда она взялась.
- **Доменные группы вместо синонимов.** «Уверенный пользователь ПК» не имеет общих
  лексем с «MS Excel/1С/AutoCAD» — поэтому группа описывает, **что именно** в резюме
  закрывает требование. Группа с `alternatives: true` (например,
  «Компас-3D **или** SolidWorks») закрывается подтверждением любого варианта.

Порог частичного покрытия `PARTIAL_COVERAGE_THRESHOLD = 0.6` подобран на демо-наборе
и объяснён в коде: выше — терялись короткие резюме, ниже — начинались ложные
срабатывания на общих словах. Отрицания («с TechnologiCS знаком поверхностно»)
отсекаются `NEGATION_MARKERS`/`isNegated`, иначе цитата-отрицание закрывала бы
требование.

### 2.6 Резюме и кандидат — разные сущности

**Решение.** Текст резюме, постраничность, версия парсера и снимок `extraction`
хранятся в `resumes`; профиль, канал, заметки — в `candidates`; связь — через
`candidates.resume_id` и `resumes.candidate_id`.

**Почему.** Кандидат может прислать обновлённое резюме, а система должна уметь
переразобрать старые резюме новым парсером и сравнить результат. Версия парсера
(`parserVersion`) и снимок извлечения делают это сравнение возможным. При обновлении
профиля старые матчи инвалидируются (`MatchRepository.invalidateCandidate`), чтобы
решение не опиралось на устаревший снимок.

### 2.7 Журналирование как часть архитектуры

- `audit_log` — каждое изменение сущности репозиториями (`audit()` в
  `src/db/repositories.ts`): кто, что, когда. Читается через `GET /api/audit-log`.
- `llm_calls` — каждый вызов модели: операция, провайдер, модель, статус, попытки,
  латентность, токены, усечённые запрос/ответ. Ошибка записи журнала **не** роняет
  основной поток (см. `LlmClient.persistCall`).
- `text_checks` — история проверок естественности текста.
- `bias_audits` — снимок аудита (доказательство, на каких данных он построен).

---

## 3. Схема БД

14 таблиц. Ниже — связи и ключевые поля; полное описание — `src/db/schema.ts` и
`src/db/migrations/001_init.ts`.

```mermaid
erDiagram
  vacancies ||--o{ vacancy_requirements : "vacancy_id (cascade)"
  candidates ||--o{ candidate_skills : "candidate_id (cascade)"
  candidates ||--o{ candidate_vacancies : "candidate_id (cascade)"
  vacancies ||--o{ candidate_vacancies : "vacancy_id (cascade)"
  candidates ||--o{ candidate_requirement_matches : "candidate_id (cascade)"
  vacancy_requirements ||--o{ candidate_requirement_matches : "requirement_id (cascade)"
  candidates ||--o{ decisions : "candidate_id (cascade)"
  vacancies ||--o{ decisions : "vacancy_id (cascade)"
  candidates ||--o{ text_checks : "candidate_id (cascade)"
  resumes }o--|| candidates : "resume_id / candidate_id (без FK)"
  prompt_templates ||--o{ llm_calls : "id/version (логически, без FK)"
  vacancies ||--o{ bias_audits : "vacancy_id (логически, без FK)"
  audit_log }o--|| vacancies : "entity/entity_id (полиморфно)"
```

| Таблица | Назначение | Ключевые поля | Индексы |
|---|---|---|---|
| `vacancies` | вакансия и её конфиг скоринга | `code` (uniq), `title`, `company`, `scoring` JSON, `is_archived` | `idx_vacancies_code` (uniq), `idx_vacancies_archived` |
| `vacancy_requirements` | требования вакансии | `vacancy_id` FK, `seq`, `text`, `critical`, `verification_method`, `weight` | `idx_req_vacancy(vacancy_id, seq)` |
| `resumes` | файл-источник и снимок разбора | `candidate_id`, `raw_text`, `page_count`, `parser_version`, `extraction` JSON, `ocr_needed` | `idx_resumes_candidate` |
| `candidates` | профиль кандидата | `full_name`, `age`, `source_channel`, `experience_years`, `education_level`, `resume_id`, `contacts` JSON | `idx_candidates_name`, `idx_candidates_source` |
| `candidate_skills` | навыки профиля | `candidate_id` FK, `name`, `kind`, `source`, `confidence` | `idx_skills_candidate(candidate_id, kind)` |
| `candidate_vacancies` | снимок соответствия | `score`, `critical_coverage`, `nice_coverage`, `missing_critical` JSON | `idx_cv_unique` (uniq по паре) |
| `candidate_requirement_matches` | пояснение по каждому требованию | `requirement_id` FK, `covered`, `method`, `evidence`, `confidence` | `idx_crm_unique` (uniq по кандидат+вакансия+требование) |
| `decisions` | неизменяемое решение | баллы, `verdict`, `manual_override`, `override_reason`, `missing_critical`/`reasons`/`discrepancies` JSON, `ai_check` | `idx_decisions_vacancy`, `idx_decisions_candidate` |
| `text_checks` | проверка естественности текста | `percent`, `verdict`, `fragments` JSON, `engine` | `idx_text_checks_candidate` |
| `llm_calls` | журнал вызовов модели | `provider`, `model`, `operation`, `status`, `attempts`, `latency_ms`, `request`/`response` JSON, `error` | `idx_llm_calls_created` |
| `prompt_templates` | версии промптов | `code`, `version`, `body`, `variables` JSON, `is_active` | `idx_prompt_code_version` (uniq по code+version) |
| `bias_audits` | снимок bias-аудита | `threshold`, `total_decisions`, `rows`/`narrative` JSON | — |
| `jobs` | зарезервировано под фоновые задачи | `kind`, `status`, `payload`/`result` JSON, `attempts` | `idx_jobs_status` |
| `audit_log` | журнал изменений | `entity`, `entity_id`, `action`, `actor`, `payload` JSON | `idx_audit_entity(entity, entity_id, created_at)` |

**Замечания по решениям:**

- `decisions.candidate_vacancy_id` — обычный TEXT без FK (решение хранит ссылку на
  снимок соответствия, но не должен блокировать его инвалидацию).
- Пары `resumes.candidate_id ↔ candidates.resume_id` намеренно оставлены без FK:
  порядок записи «сначала резюме, потом кандидат» сделал бы внешний ключ
  циклическим; связь поддерживается кодом (`attachResume`).
- `jobs` создана миграцией, но бизнес-код её пока не использует: очередь фоновых
  задач запланирована, а не реализована. Это важно для эксплуатации (таблица есть,
  воркера нет).
- `TEXT` вместо `VARCHAR(n)` — чтобы не расходиться между SQLite и PostgreSQL;
  ограничения длин валидируются zod-схемами на границе API.

---

## 4. Поток данных по сценариям

### 4.1 Загрузка резюме → профиль → расчёты

```
POST /api/resumes/upload (multipart, поле file)
  → routes.ts: request.file().toBuffer()
  → CandidateService.uploadResume
      → parseResumeFile (modules/parsing): PDF/TXT → rawText + extraction
      → ValidationError, если текста нет (скан без OCR)
      → overrides HR поверх extraction
      → saveResume (resumes) → create/update (candidates) → replaceSkills
      → HeuristicTextCheckEngine.detect → text_checks
  → MatchingService.recomputeAllVacancies(candidateId)
      → computeSystemScore по каждой вакансии
      → upsert candidate_vacancies + replaceRequirementMatches
  → 201 { candidate, resume, extraction, skills, warnings }
```

### 4.2 Рейтинг по вакансии

`GET /api/vacancies/:id/ranking` → `MatchingService.ranking`: берутся все кандидаты,
для каждого **пересчитывается** матч (не читается устаревший), подтягивается
последнее решение по вакансии; сортировка по `score` убыванию, при равенстве — по
ФИО. Пересчёт на чтении — осознанный компромисс: рейтинг всегда консистентен с
текущим движком, но стоит O(кандидаты × требования).

### 4.3 Решение

```
POST /api/decisions
  → zod decisionSchema (manualOverride требует overrideReason ≥ 3 символов)
  → MatchingService.decide
      → recomputeMatch (или computeWithoutPersist при recompute=false)
      → computeScoreBreakdown = computeFinalScore + buildDiscrepancies
      → DecisionRepository.create (снимок) + audit_log
      → alternatives (топ-3 других вакансий)
  → 201 { decision, breakdown, alternatives }
```

### 4.4 Bias-аудит

```
GET /api/bias-audit[?format=csv&threshold&minSample&vacancyId]
  → BiasService.audit
      → DecisionRepository.auditRows (JOIN decisions × candidates: канал + вердикт)
      → computeBiasAudit (правило четырёх пятых, порог 0.8, minSample 5)
      → [persist] INSERT bias_audits
  → JSON { rows, benchmark, threshold, lowSample, narrative } | CSV (auditCsv)
```

### 4.5 LLM-вызов

```
POST /api/llm/run
  → PromptRegistry.render(code, variables, strict:false) — подстановка {{var}}
  → getLlm().completeWithRetry(operation, { messages, json })
      → provider.complete (openai/anthropic/local/mock)
      → retry только для retryable (сеть/429/5xx/таймаут), экспонента + Retry-After
      → persistCall → llm_calls (request/response усечены до 8000 символов)
  → 200 { prompt, text, provider, model, latencyMs, usage }
```

---

## 5. API-контракт

Соглашения:

- Все ответы — JSON (`content-type: application/json; charset=utf-8`), кроме
  `export.txt` и `format=csv`.
- Ошибка — единый конверт: `{ "error": { "code", "message", "details?" }, "requestId" }`.
  Коды: `validation_failed` (422, zod), `not_found` (404), `file_too_large` (413),
  `invalid_multipart` (400), `internal_error` (500, без утечки стека).
- Валидация — zod-схемы `src/domain/schemas.ts`, применяются в начале обработчика
  (`parseWith`), а не через автогенерацию JSON Schema: схемы уже описаны один раз.

Полная таблица маршрутов — в [README](../README.md#api). Дополнительно к README:

- `GET /api/system/stats` — счётчики сущностей (вакансии/кандидаты/решения/резюме);
- `POST /api/bias-audit` — тот же расчёт, но с сохранением снимка в `bias_audits`;
- `GET /api/audit-log?entity=&entityId=&limit=` — журнал изменений;
- `GET /api/prompts`, `POST /api/prompts` — реестр шаблонов и новая версия
  (`code` + `version`, старые версии не перезаписываются).

---

## 6. Схема скоринга

### 6.1 Соответствие требованиям (детерминированное ядро)

Для каждого требования `evaluateRequirement` возвращает `covered`, `method`,
`evidenceCoverage` (долю значимых слов требования, найденных в тексте).

1. **Требования об опыте** (`parseExperienceRequirement` находит «опыт от N лет»)
   проверяются численно, если стаж извлечён: `covered = experienceYears ≥ minYears`.
   Если стаж не распознан — падение в текстовый поиск с пометкой
   «Стаж не распознан» и понижающим коэффициентом `confidence × 0.8`.

2. **Остальные требования** — каскад `matchRequirementInText`:
   точная фраза (`phrase`, 1.0) → синоним целиком (`synonym`, 0.9) →
   доменная группа → все значимые основы (`stem`) → частичное покрытие
   (`keyword`, 0.45…0.9). Найденная цитата проверяется на отрицание (`isNegated`).

3. **Покрытие группы требований** (saturating-модель):

```
credit(e) = max( coverage(e) / 0.6 , 0.35 )        при covered(e) = true
coverage(group) = Σ (weight(e) × credit(e)) / Σ weight(e)
```

То есть частично подтверждённое требование даёт частичный вклад, но не меньше 0.35;
при покрытии ≥ 0.6 требование закрывается полностью. Это компромисс: бинарная модель
обнуляла короткие релевантные резюме, а игнорирование порога давало ложные
срабатывания на одном общем слове.

4. **Итоговое соответствие:**

```
соответствие = coverage(критичные) × criticalWeight
             + coverage(желательные) × (1 − criticalWeight)     [criticalWeight = 0.7]

если одна из групп пуста, вес целиком переходит на другую;
если требований нет вовсе — 0
systemScore = round(соответствие × 100, 2 знака)
```

Непокрытые критичные требования попадают в `missingCritical` и **не уменьшают**
`systemScore`.

### 6.2 Итоговый балл и вердикт

```
итог = hrWeight × hrScore + (1 − hrWeight) × systemScore
finalScore = round(clamp(итог, 0, 100))

≥ 70 — РЕКОМЕНДОВАН
40–69 — НА ПАУЗЕ
< 40 — ОТКАЗ
```

`hrWeight` по умолчанию — `hrWeightDefault` вакансии (0.5). Пороги настраиваются
в `scoring` вакансии (`approveThreshold`, `rejectThreshold`).

**Ручное перекрытие.** `manualOverride: true` + `manualVerdict` требует
`overrideReason` (иначе сервис бросает `ValidationError`, а zod-схема отклоняет
запрос раньше — 422). При перекрытии балл принудительно равен:
`approved → 85`, `hold → 55`, `rejected → 25`.

### 6.3 Расхождения (`buildDiscrepancies`)

| Правило | Тип | Важность |
|---|---|---|
| Есть непокрытые критичные требования | `resume_missing_critical` | critical |
| \|hrScore − systemScore\| > 40 | `hr_above_system` / `hr_below_system` | warning |
| 25 < \|hrScore − systemScore\| ≤ 40 | `hr_above_system` / `hr_below_system` | info |
| `aiPercent` > 60 (≥ 80 — warning) | `ai_text_suspicious` | info/warning |
| `experienceYears < requiredExperienceYears` | `experience_gap` | warning |
| Текста резюме нет (`hasResumeText=false`) | `education_gap` | info |

### 6.4 Bias-аудит (правило четырёх пятых)

```
selectionRate(channel) = recommended / decisions
parityRatio(channel)   = selectionRate(channel) / max(selectionRate)
status = insufficient_data, если decisions < minSample (5)
         ok, если parityRatio ≥ threshold (0.8)
         below — иначе
```

Эталон — канал с максимальной долей (при равенстве — первый по порядку
`SOURCE_CHANNELS`). Нарушение — **индикатор для проверки воронки**, а не вывод о
дискриминации; на малых группах вывод помечается как статистически незначимый.

---

## 7. Безопасность и приватность (ПДн)

### 7.1 Какие персональные данные хранятся

- `candidates`: ФИО, возраст, образование, канал отклика, заметка рекрутера, контакты.
- `resumes`: полный текст резюме, снимок извлечения, имя файла.
- `decisions`: комментарий рекрутера, обоснование ручного перекрытия.
- `audit_log`: payload изменений (в частности, редактируемые поля).

### 7.2 Что логируется, а что нет

- **Логи pino** (`src/lib/logger.ts`) содержат идентификаторы, счётчики, латентность,
  статусы — но не текст резюме. Настроен `redact`: заголовки
  `authorization`/`cookie`, `apiKey`/`*.apiKey`, `candidate.contacts`,
  `*.recruiter_note` заменяются на `[redacted]`.
- `LOG_LEVEL=debug` включает логирование SQL-запросов Kysely — на проде это может
  вывести значения параметров, поэтому debug не предназначен для боевого контура.
- **`llm_calls`**: запрос и ответ модели хранятся усечёнными до 8000 символов
  (`MAX_STORED_MESSAGE_CHARS`/`MAX_STORED_RESPONSE_CHARS`). Если включён реальный
  провайдер, в `llm_calls.request` попадает фрагмент промпта, а значит — **фрагмент
  текста резюме**. Это осознанный компромисс ради воспроизводимости; при работе с
  ПДн реального масштаба журнал нужно чистить по регламенту или шифровать.
- **Отправка наружу.** При `LLM_PROVIDER=openai|anthropic|local` текст резюме уходит
  во внешний сервис. Для ПДн это требует правового основания и договора с
  провайдером; по умолчанию (`mock`) никаких сетевых вызовов нет.
- **Возраст.** Парсер добавляет предупреждение «не используйте возраст как критерий
  отбора»; возраст хранится, но в скоринге не участвует — это защита от
  дискриминации по возрасту.

### 7.3 Известные границы безопасности

- **Аутентификации и авторизации нет.** API открыт; система рассчитана на запуск во
  внутренней сети. Точка расширения — hooks Fastify в `src/http/app.ts`.
- **`trustProxy: true`** включён — корректно только за доверенным reverse proxy.
- **CORS не настроен** — SPA и API раздаются одним origin, внешние клиенты не
  предполагаются.
- Загруженный файл **сохраняется** в каталог `UPLOAD_DIR` под именем
  `<resumeId>.<ext>` с правами 0640; в БД хранятся путь и контрольная сумма
  SHA-256. Оригинал доступен из карточки кандидата по `GET /api/resumes/:id/file`
  (см. `docs/DIAGNOSTICS.md` и раздел «Хранение оригиналов резюме» в README).
- **Распознавание сканов (OCR) не реализовано**: PDF без текстового слоя
  принимается, но данные из него извлечь нельзя — система помечает такой файл
  предупреждением. Это осознанная граница, а не дефект.

---

## 8. План развития

Приоритеты сформулированы по риску, а не по «красивости»:

Пункты 1–3 из первоначального плана **реализованы** (аутентификация и роли,
фоновая очередь с прогрессом, хранение оригиналов, ручное подтверждение
требований, hash-роутинг, поиск и пагинация, журнал аудита с экспортом, метрики
Prometheus и локальная E2E-проверка). Актуальные приоритеты:

1. **OCR для сканов.** Явная граница: `ocrNeeded: true` → просьба дать текстовую
   версию. Точка расширения — `src/modules/parsing/pdf.ts`.
2. **Версионирование движка скоринга.** В решении хранится снимок расчёта, но не
   версия словарей/стеммера; при их изменении старые решения не пересчитать.
3. **Подключение реальной модели.** Сейчас провайдер `mock` (заглушка); нужен ключ
   API и проверка качества на реальных данных — интерфейс `LlmProvider` готов.
4. **Экспорт и ретеншен ПДн.** Политика хранения, удаление по требованию субъекта,
   очистка `llm_calls` от фрагментов резюме.
5. **Нагрузочное профилирование.** `ranking`/`decide`/`alternatives` пересчитывают
   матчи в цикле (N+1 по кандидатам); при росте базы нужны батч-пересчёт или кэш.
6. **Миграция на PostgreSQL как основной контур** (репликация, конкурентная запись,
   аналитика) — код готов, нужны эксплуатационные процедуры и обучение.
