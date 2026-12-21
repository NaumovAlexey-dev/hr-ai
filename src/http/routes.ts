import { assessmentDraft } from '../modules/estaff/assessmentDraft.ts';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.ts';
import { NotFoundError, ValidationError } from '../domain/types.ts';
import {
  auditQuerySchema,
  createCandidateSchema,
  createVacancySchema,
  decisionSchema,
  adminBulkDeleteSchema,
  adminResetSchema,
  auditLogQuerySchema,
  candidatesQuerySchema,
  changePasswordSchema,
  jobsQuerySchema,
  batchDecisionSchema,
  commentAnalysisSchema,
  interviewQuestionsSchema,
  reviewRequirementSchema,
  semanticMatchSchema,
  createUserSchema,
  loginSchema,
  updateUserSchema,
  decisionsQuerySchema,
  enrichResumeSchema,
  listQuerySchema,
  llmRunSchema,
  parseRequirementsSchema,
  promptCreateSchema,
  replaceRequirementsSchema,
  updateCandidateSchema,
  updateVacancySchema,
  uploadResumeQuerySchema,
} from '../domain/schemas.ts';
import { AuditRepository, CandidateRepository, DecisionRepository, MatchRepository } from '../db/repositories.ts';
import { CandidateService } from '../services/candidateService.ts';
import { VacancyService } from '../services/vacancyService.ts';
import { MatchingService } from '../services/matchingService.ts';
import { ModelRegistryService } from '../services/modelRegistryService.ts';
import { BiasService } from '../services/biasService.ts';
import { ReportService } from '../services/reportService.ts';
import { ResumeAnalysisService } from '../services/resumeAnalysisService.ts';
import { AdminService } from '../services/adminService.ts';
import { JobService } from '../services/jobService.ts';
import { renderMetrics } from './metrics.ts';
import { InterviewQuestionService } from '../services/interviewQuestionService.ts';
import { CommentAnalysisService } from '../services/commentAnalysisService.ts';
import { AuthService } from '../services/authService.ts';
import { actionsFor } from '../domain/roles.ts';
import { clearCookie, requireAction, requireAuth, setSessionCookie } from './auth.ts';
import { parseRequirementsRaw } from '../services/vacancyService.ts';
import { SOURCE_LABELS, VERIFICATION_METHODS, VERDICT_LABELS, type Verdict } from '../domain/types.ts';
import { getConfig } from '../config/env.ts';
import { LlmClient, createLlmClient, PromptRegistry, listProviders } from '../modules/llm/index.ts';
import { assessExposure } from '../modules/llm/exposure.ts';

/**
 * Регистрация всех HTTP-маршрутов.
 *
 * Стиль: функции-«контроллеры» тонкие — валидируют вход, вызывают сервис,
 * возвращают DTO. Бизнес-логики здесь нет.
 *
 * Валидация: zod применяется вручную (парсинг в начале обработчика), потому что
 * схемы уже описаны один раз для всех потребителей, а автогенерация JSON Schema
 * добавила бы второй источник правды.
 */


/**
 * Разбор multipart-запроса на файл и текстовые поля.
 *
 * Зачем не `request.file()`: форма может содержать и файл, и поля метаданных
 * (ФИО, канал отклика, флаг обогащения). `request.file()` останавливается на
 * первом файле и оставляет остальные части потока необработанными, поэтому
 * читаем части последовательно сами.
 *
 * Ограничения безопасности: ожидается ровно один файл; несколько файлов —
 * ошибка валидации (интерфейс всегда отправляет одно резюме).
 */
async function readMultipart(request: FastifyRequest): Promise<{
  file: { fileName: string; mimeType: string; buffer: Uint8Array } | null;
  fields: Record<string, string>;
}> {
  const fields: Record<string, string> = {};
  let file: { fileName: string; mimeType: string; buffer: Uint8Array } | null = null;

  for await (const part of request.parts()) {
    if (part.type === 'file') {
      if (file) {
        await part.toBuffer(); // дочитываем поток, иначе соединение «зависнет»
        throw new ValidationError('Ожидается одно резюме: в форме больше одного файла');
      }
      const buffer = await part.toBuffer();
      file = { fileName: part.filename || 'resume.pdf', mimeType: part.mimetype || 'application/octet-stream', buffer: new Uint8Array(buffer) };
    } else {
      fields[part.fieldname] = typeof part.value === 'string' ? part.value : String(part.value ?? '');
    }
  }
  return { file, fields };
}

/**
 * Читает из multipart все файлы и текстовые поля.
 *
 * Отличие от `readMultipart`: пачка может содержать несколько файлов, поэтому
 * ни один из них не считается «лишним» — все складываются в массив.
 */
async function readMultipartFiles(request: FastifyRequest): Promise<{
  files: Array<{ fileName: string; mimeType: string; buffer: Uint8Array }>;
  fields: Record<string, string>;
}> {
  const files: Array<{ fileName: string; mimeType: string; buffer: Uint8Array }> = [];
  const fields: Record<string, string> = {};
  for await (const part of request.parts()) {
    if (part.type === 'file') {
      const buffer = await part.toBuffer();
      files.push({
        fileName: part.filename || 'resume.pdf',
        mimeType: part.mimetype || 'application/octet-stream',
        buffer: new Uint8Array(buffer),
      });
    } else {
      fields[part.fieldname] = typeof part.value === 'string' ? part.value : String(part.value ?? '');
    }
  }
  return { files, fields };
}

/** Проверка значения канала отклика из формы. */
function isSourceChannel(value: string | undefined): value is 'hh' | 'referral' | 'walkin' | 'other' {
  return value === 'hh' || value === 'referral' || value === 'walkin' || value === 'other';
}

/**
 * ФИО из имени файла — черновое значение для массовой загрузки.
 *
 * При пакетной загрузке HR не заполняет карточку каждого файла: имя обычно и
 * есть ФИО («Иванов Иван.pdf»). Убираем расширение, служебные слова и разделители;
 * окончательное ФИО всё равно уточняется парсером при разборе.
 */
function guessNameFromFileName(fileName: string): string {
  const base = fileName.replace(/\.[a-z0-9]{1,5}$/i, '');
  const cleaned = base
    .replace(/[_.]+/g, ' ')
    .replace(/\b(резюме|resume|cv|итог|final)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length >= 2) return words.slice(0, 3).join(' ');
  return cleaned || 'Кандидат без имени';
}

/** Приводит строковое значение поля формы к boolean. */
function asBoolField(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return undefined;
}

export async function registerRoutes(app: FastifyInstance, db: Kysely<Database>): Promise<void> {
  const config = getConfig();
  const candidates = new CandidateService(db);
  const resumeAnalysis = new ResumeAnalysisService(db);
  const admin = new AdminService(db);
  const jobs = new JobService(db);
  const auth = new AuthService(db);
  const vacancies = new VacancyService(db);
  const matching = new MatchingService(db);
  const models = new ModelRegistryService(db);
  const bias = new BiasService(db);
  const reports = new ReportService(db);
  const decisionRepo = new DecisionRepository(db);
  const auditRepo = new AuditRepository(db);
  const candidateRepo = new CandidateRepository(db);
  const matchRepo = new MatchRepository(db);
  let llmClient: LlmClient | null = null;
  const getLlm = (): LlmClient => (llmClient ??= createLlmClient({ db }));
  const promptRegistry = new PromptRegistry(db);

  const parseWith = <T>(schema: z.ZodType<T>, payload: unknown): T => {
    const result = schema.safeParse(payload);
    if (!result.success) {
      throw new ValidationError('Некорректные данные запроса', {
        issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      });
    }
    return result.data;
  };

  /* ------------------------------ метрики ------------------------------- */

  /**
   * Метрики в формате Prometheus. Доступ: в открытом режиме — публично (для
   * скрапера), при включённой аутентификации — администратору: метрики
   * раскрывают структуру системы и объём данных.
   */
  app.get('/api/metrics', async (request, reply) => {
    // Скрапер ходит по токену, человек — по сессии с ролью администратора.
    // Сравнение постоянного времени: иначе токен можно подобрать по времени ответа.
    const bearer = request.headers.authorization ?? '';
    const tokenOk =
      config.METRICS_TOKEN.length > 0 &&
      bearer.length === `Bearer ${config.METRICS_TOKEN}`.length &&
      timingSafeEqual(Buffer.from(bearer), Buffer.from(`Bearer ${config.METRICS_TOKEN}`));
    if (config.AUTH_ENABLED && !tokenOk) requireAction(request, 'admin');
    const text = await renderMetrics({
      db,
      metrics: app.metrics,
      jobs,
      llmProvider: getLlm().provider.name,
      llmStub: getLlm().provider.name === 'mock',
      dialect: config.isSqlite ? 'sqlite' : 'postgres',
    });
    return reply.header('content-type', 'text/plain; version=0.0.4; charset=utf-8').send(text);
  });

  /* ----------------------------- служебные ----------------------------- */

  app.get('/api/health', async () => ({
    status: 'ok',
    version: '5.0.0',
    // Идентификатор процесса нужен инфраструктуре (E2E, оркестратор), чтобы
    // убедиться, что отвечает именно запущенный экземпляр, а не чужой сервер
    // на том же порту.
    pid: process.pid,
    dialect: config.isSqlite ? 'sqlite' : 'postgres',
    llmProvider: config.LLM_PROVIDER,
    llmModel: config.LLM_MODEL || getLlm().provider.defaultModel,
    time: new Date().toISOString(),
  }));

  /** Справочники: фронтенд не хардкодит перечисления — берёт их отсюда. */
  app.get('/api/meta', async () => ({
    verdicts: Object.entries(VERDICT_LABELS).map(([value, label]) => ({ value, label })),
    verificationMethods: VERIFICATION_METHODS,
    sourceChannels: Object.entries(SOURCE_LABELS).map(([value, label]) => ({ value, label })),
    scoring: {
      criticalWeight: 0.7,
      hrWeightDefault: 0.5,
      approveThreshold: 70,
      rejectThreshold: 40,
    },
    llm: { provider: config.LLM_PROVIDER, providers: listProviders(), exposure: assessExposure() },
    limits: { maxUploadMb: config.MAX_UPLOAD_MB },
  }));

  /**
   * Журнал действий. Чтение — всем ролям (прослеживаемость не должна быть
   * привилегией), экспорт — отдельным маршрутом ниже.
   */
  app.get('/api/audit-log', async (request) => {
    requireAction(request, 'view');
    const query = parseWith(auditLogQuerySchema, request.query);
    const [items, facets] = await Promise.all([
      auditRepo.list({
        entity: query.entity,
        entityId: query.entityId,
        action: query.action,
        from: query.from,
        to: query.to,
        limit: query.limit,
      }),
      auditRepo.facets(),
    ]);
    return { items, facets };
  });

  /** Выгрузка журнала в CSV — для отчётности вне системы. */
  app.get('/api/audit-log/export.csv', async (request, reply) => {
    requireAction(request, 'view');
    const query = parseWith(auditLogQuerySchema, request.query);
    const items = await auditRepo.list({
      entity: query.entity,
      entityId: query.entityId,
      action: query.action,
      from: query.from,
      to: query.to,
      limit: query.limit ?? 1000,
    });
    const header = ['время', 'сущность', 'идентификатор', 'действие', 'автор', 'данные'];
    const escape = (value: unknown): string => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const rows = items.map((entry) =>
      [entry.createdAt, entry.entity, entry.entityId, entry.action, entry.actor ?? '', JSON.stringify(entry.payload)].map(escape).join(';'),
    );
    const csv = [header.map(escape).join(';'), ...rows].join('\r\n');
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', 'attachment; filename="audit-log.csv"')
      .send(csv);
  });

  /* ---------------------------- аутентификация -------------------------- */

  /**
   * Текущее состояние аутентификации: интерфейс решает по этому ответу,
   * показывать форму входа и какие кнопки делать доступными.
   */
  app.get('/api/auth/me', async (request) => {
    const config = getConfig();
    const user = request.user ?? null;
    return {
      authEnabled: config.AUTH_ENABLED,
      authenticated: Boolean(user),
      assessmentIndex: Boolean(user && config.AUTH_ENABLED && config.ASSESSMENT_INDEX),
      user: user
        ? { id: user.id, email: user.email, fullName: user.fullName, role: user.role, actions: user.actions, mustChangePassword: user.mustChangePassword }
        : null,
      roles: actionsFor(user?.role ?? null),
    };
  });

  app.post('/api/estaff/draft', async (request,reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!config.AUTH_ENABLED || !config.ASSESSMENT_INDEX)
      throw new NotFoundError('index','estaff');
    const { type,id } = (request.body ?? {}) as {type?:unknown;id?:unknown};
    if ((type !== 'resume' && type !== 'vacancy') || typeof id !== 'string' || !id.trim() || id.length>128)
      throw new ValidationError('Укажите тип записи и идентификатор E-Staff');
    requireAction(request,type === 'resume' ? 'manage_candidates' : 'manage_vacancies');
    let draft;
    try {
      draft=assessmentDraft(config.ASSESSMENT_INDEX,type,id.trim());
    } catch {
      return reply.status(503).send({error:{code:'index_unavailable',message:'Индекс E-Staff недоступен. Проверьте конфигурацию.'}});
    }
    if (!draft) throw new NotFoundError('estaff',id);
    return draft;
  });

  app.post('/api/auth/login', async (request, reply) => {
    const body = parseWith(loginSchema, request.body);
    const session = await auth.login(body.email, body.password, {
      userAgent: request.headers['user-agent'] ?? null,
      ip: request.ip,
    });
    setSessionCookie(reply, session.token, getConfig().SESSION_TTL_HOURS);
    return reply.send({ user: session.user, expiresAt: session.expiresAt });
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const { SESSION_COOKIE } = await import('../services/authService.ts');
    const { parseCookies } = await import('./auth.ts');
    const token = parseCookies(request.headers.cookie)[SESSION_COOKIE] ?? null;
    await auth.logout(token);
    clearCookie(reply);
    return reply.send({ ok: true });
  });

  app.post('/api/auth/password', async (request) => {
    const user = requireAuth(request);
    const body = parseWith(changePasswordSchema, request.body);
    await auth.changePassword(user.id, body.currentPassword, body.newPassword);
    return { ok: true };
  });

  /* ---------------------- управление пользователями --------------------- */

  /**
   * Управление пользователями — только для администратора.
   *
   * Хеши и соли паролей наружу не отдаются никогда: `listUsers` возвращает
   * доменные объекты, а из них API берёт только безопасные поля.
   */
  app.get('/api/users', async (request) => {
    requireAction(request, 'manage_users');
    const users = await auth.listUsers();
    return { items: users.map(publicUser) };
  });

  app.post('/api/users', async (request, reply) => {
    requireAction(request, 'manage_users');
    const body = parseWith(createUserSchema, request.body);
    const created = await auth.createUser({
      email: body.email,
      password: body.password,
      role: body.role,
      fullName: body.fullName,
      mustChangePassword: body.mustChangePassword ?? false,
    });
    return reply.status(201).send(publicUser(created));
  });

  app.patch('/api/users/:id', async (request) => {
    const actor = requireAction(request, 'manage_users');
    const { id } = request.params as { id: string };
    const body = parseWith(updateUserSchema, request.body);
    const updated = await auth.updateUser(id, body, actor.id);
    return publicUser(updated);
  });

  /** Сброс пароля администратором: возвращает временный пароль один раз. */
  app.post('/api/users/:id/reset-password', async (request) => {
    const actor = requireAction(request, 'manage_users');
    const { id } = request.params as { id: string };
    const result = await auth.resetPassword(id, actor.id);
    return { password: result.password, mustChangePassword: true };
  });

  app.delete('/api/users/:id', async (request, reply) => {
    const actor = requireAction(request, 'manage_users');
    const { id } = request.params as { id: string };
    await auth.deleteUser(id, actor.id);
    return reply.status(204).send();
  });

  /* ------------------------------- админка ------------------------------ */

  /**
   * Разрушающие операции. Доступ закрыт флагом ADMIN_ENABLED (по умолчанию
   * выключен): проверка выполняется на сервере, отключённая кнопка в интерфейсе
   * защитой не считается.
   */
  app.get('/api/admin/overview', async (request) => {
    requireAction(request, 'admin');
    admin.assertEnabled();
    return admin.overview();
  });

  app.post('/api/admin/delete', async (request) => {
    requireAction(request, 'admin');
    admin.assertEnabled();
    const body = parseWith(adminBulkDeleteSchema, request.body);
    return admin.bulkDelete(body);
  });

  /** Состояние хранилища: файлы на диске, записи в БД, расхождения. */
  app.get('/api/admin/storage', async (request) => {
    requireAction(request, 'admin');
    return admin.storageReport();
  });

  /** Удаление файлов, на которые нет записей в БД. */
  app.post('/api/admin/storage/cleanup', async (request) => {
    requireAction(request, 'admin');
    return admin.cleanupOrphanFiles();
  });

  app.post('/api/admin/reset-demo', async (request) => {
    requireAction(request, 'admin');
    admin.assertEnabled();
    const body = parseWith(adminResetSchema, request.body);
    const result = await admin.resetToDemo(body.confirm);
    return {
      seed: {
        vacancies: result.seed.vacancies,
        candidates: result.seed.candidates,
        decisions: result.seed.decisions,
        parityMatched: result.seed.parity.matched,
        parityChecked: result.seed.parity.checked,
      },
      removed: result.removed,
    };
  });

  /* ------------------------------ вакансии ----------------------------- */

  app.get('/api/vacancies', async (request) => {
    requireAction(request, 'view');
    const query = parseWith(listQuerySchema, request.query);
    return { items: await vacancies.list(Boolean(query.includeArchived)) };
  });

  app.get('/api/vacancies/:id', async (request) => {
    requireAction(request, 'view');
    const { id } = request.params as { id: string };
    return vacancies.get(id);
  });

  app.post('/api/vacancies', async (request, reply) => {
    requireAction(request, 'manage_vacancies');
    const body = parseWith(createVacancySchema, request.body);
    const vacancy = await vacancies.create(body);
    return reply.status(201).send(vacancy);
  });

  app.patch('/api/vacancies/:id', async (request) => {
    requireAction(request, 'manage_vacancies');
    const { id } = request.params as { id: string };
    const body = parseWith(updateVacancySchema, request.body);
    return vacancies.update(id, body);
  });

  app.put('/api/vacancies/:id/requirements', async (request) => {
    requireAction(request, 'manage_vacancies');
    const { id } = request.params as { id: string };
    const body = parseWith(replaceRequirementsSchema, request.body);
    return vacancies.replaceRequirements(id, body.requirements);
  });

  /** Разбор сырых требований в черновики (критичность + способ проверки). */
  app.post('/api/vacancies/parse-requirements', async (request) => {
    requireAction(request, 'manage_vacancies');
    const body = parseWith(parseRequirementsSchema, request.body);
    return { drafts: parseRequirementsRaw(body.raw) };
  });

  app.delete('/api/vacancies/:id', async (request, reply) => {
    requireAction(request, 'manage_vacancies');
    const { id } = request.params as { id: string };
    await vacancies.remove(id);
    return reply.status(204).send();
  });

  /* -------------------- вакансии: рейтинг и соответствие --------------- */

  app.get('/api/vacancies/:id/ranking', async (request) => {
    requireAction(request, 'view');
    const { id } = request.params as { id: string };
    const rows = await matching.ranking(id);
    return { items: rows };
  });

  app.get('/api/vacancies/:id/alternatives/:candidateId', async (request) => {
    requireAction(request, 'view');
    const { id, candidateId } = request.params as { id: string; candidateId: string };
    return { items: await matching.alternatives(candidateId, id, 5) };
  });


  /* ------------------------- реестр версий моделей (UC18) ----------------- */

  /**
   * Загрузка версии модели: артефакт и манифест.
   *
   * Отдельный маршрут, а не замена файла на диске: версия должна попадать в
   * реестр с метриками и хэшем, иначе её нельзя ни сравнить, ни откатить.
   */
  app.post('/api/models', async (request, reply) => {
    requireAction(request, 'admin');
    const body = request.body as { manifest?: unknown; artifact?: unknown } | undefined;
    if (!body || typeof body !== 'object') {
      throw new ValidationError('Ожидается объект { manifest, artifact }');
    }
    const result = await models.register({
      manifest: body.manifest,
      artifact: body.artifact,
      actor: request.user?.email ?? null,
    });
    return reply.status(201).send(result);
  });

  app.get('/api/models', async (request) => {
    requireAction(request, 'view');
    const model = typeof (request.query as { model?: string }).model === 'string'
      ? (request.query as { model: string }).model
      : undefined;
    return { items: await models.list(model) };
  });

  app.post('/api/models/:version/activate', async (request) => {
    requireAction(request, 'admin');
    const { version } = request.params as { version: string };
    return { model: await models.activate(version, request.user?.email ?? null) };
  });

  app.post('/api/models/:version/rollback', async (request) => {
    requireAction(request, 'admin');
    // Версия в пути — та, от которой откатываемся; сам откат идёт на
    // предыдущую активную. Путь с версией нужен, чтобы случайный вызов без
    // указания версии не переключил модель молча.
    const { version } = request.params as { version: string };
    const current = await models.active();
    if (!current || current.version !== version) {
      throw new ValidationError(`Активная версия — ${current?.version ?? 'нет'}, а откат запрошен от ${version}`);
    }
    return { model: await models.rollback(request.user?.email ?? null) };
  });

  /* ------------------------------ кандидаты ---------------------------- */

  /**
   * Список кандидатов с поиском и пагинацией.
   *
   * `total` возвращается вместе с порцией: интерфейсу нужно знать, есть ли ещё
   * данные, иначе «показать ещё» пришлось бы угадывать.
   */
  app.get('/api/candidates', async (request) => {
    requireAction(request, 'view');
    const query = parseWith(candidatesQuerySchema, request.query);
    if (!query.search && query.limit === undefined && query.offset === undefined && query.full) {
      // Совместимость: полный список по-прежнему доступен (используется интерфейсом
      // для построения рейтинга), но по умолчанию отдаём порцию с поиском.
      const items = await candidates.list();
      return { items, total: items.length };
    }
    const { items, total } = await candidateRepo.search({
      search: query.search,
      limit: query.limit,
      offset: query.offset,
      sourceChannel: query.sourceChannel,
      // Интерфейс показывает навыки в списке — подгружаем их для страницы.
      withSkills: true,
    });
    return { items, total, limit: query.limit ?? 50, offset: query.offset ?? 0 };
  });

  app.get('/api/candidates/:id', async (request) => {
    requireAction(request, 'view');
    const { id } = request.params as { id: string };
    return candidates.get(id);
  });

  app.post('/api/candidates', async (request, reply) => {
    requireAction(request, 'manage_candidates');
    const body = parseWith(createCandidateSchema, request.body);
    const created = await candidateRepo.create({
      fullName: body.fullName,
      age: body.age ?? null,
      sourceChannel: body.sourceChannel,
      experienceText: body.experienceText ?? null,
      experienceYears: body.experienceYears ?? null,
      education: body.education ?? null,
      educationLevel: body.educationLevel ?? null,
      recruiterNote: body.recruiterNote ?? null,
      contacts: body.contacts ?? { emails: [], phones: [] },
      skills: body.skills,
    });
    return reply.status(201).send(created);
  });

  app.patch('/api/candidates/:id', async (request) => {
    requireAction(request, 'manage_candidates');
    const { id } = request.params as { id: string };
    const body = parseWith(updateCandidateSchema, request.body);
    return candidates.update(id, body);
  });

  app.delete('/api/candidates/:id', async (request, reply) => {
    requireAction(request, 'manage_candidates');
    const { id } = request.params as { id: string };
    await candidates.remove(id);
    return reply.status(204).send();
  });

  app.get('/api/candidates/:id/resume', async (request) => {
    requireAction(request, 'view');
    const { id } = request.params as { id: string };
    const candidate = await candidates.get(id);
    const text = await candidates.resumeText(id);
    return { candidateId: id, resumeId: candidate.resumeId, text };
  });

  /**
   * Загрузка резюме (multipart/form-data, поле `file`).
   * Помимо файла можно передать ФИО/канал/возраст и `candidateId` —
   * тогда резюме заменит предыдущее у того же кандидата.
   */
  app.post('/api/resumes/upload', async (request: FastifyRequest, reply: FastifyReply) => {
    requireAction(request, 'manage_candidates');
    const { file, fields } = await readMultipart(request);
    const query = parseWith(uploadResumeQuerySchema, {
      ...(request.query as Record<string, unknown>),
      ...fields,
      enrich: fields.enrich ?? (request.query as Record<string, unknown>).enrich,
      age: fields.age ?? (request.query as Record<string, unknown>).age,
    });

    // Файл не обязателен, если передан готовый текст резюме. Это нужно внешним
    // системам (например, скиллу OpenClaw): они уже распознали документ и
    // присылают текст, а не PDF. Раньше маршрут требовал файл всегда, хотя
    // сервис умеет работать с одним текстом.
    const resumeText = (query.resumeText ?? '').trim();
    if (!file && !resumeText) {
      throw new ValidationError(
        'В запросе нет данных: нужен файл (поле `file`) или готовый текст резюме (поле `resumeText`)',
      );
    }
    if (file && file.buffer.byteLength === 0) {
      throw new ValidationError('Загруженный файл пуст');
    }

    const result = await candidates.uploadResume({
      // Готовый текст (вставлен вручную или передан интерфейсом) имеет приоритет
      // над разбором файла: он уже распознан, повторно парсить PDF не нужно.
      resumeText: resumeText || null,
      fileName: file?.fileName ?? `resume-${Date.now()}.txt`,
      mimeType: file?.mimeType ?? 'text/plain',
      buffer: file?.buffer ?? new Uint8Array(0),
      candidateId: query.candidateId ?? null,
      fullName: query.fullName ?? null,
      sourceChannel: query.sourceChannel,
      age: query.age ?? null,
      recruiterNote: query.recruiterNote ?? null,
      enrich: query.enrich === true ? true : undefined,
      // По умолчанию разбор идёт фоном: запрос отвечает сразу, а прогресс
      // виден в очереди. `sync=true` оставлен для тестов и мелких файлов.
      mode: query.sync === true ? 'sync' : 'queue',
    });

    if ('queued' in result) {
      // Кандидат создан по данным формы, разбор идёт в фоне: интерфейс
      // показывает прогресс по jobId.
      return reply.status(202).send({
        queued: true,
        jobId: result.jobId,
        candidate: result.candidate,
        resume: { id: result.resumeId, fileName: result.fileName, pageCount: 0, parserVersion: 'pending', ocrNeeded: false },
      });
    }

    // Синхронный режим: профиль готов — сразу считаем соответствие по всем
    // вакансиям, чтобы рейтинг был готов к моменту открытия экрана.
    await matching.recomputeAllVacancies(result.candidate.id);
    return reply.status(201).send({
      candidate: result.candidate,
      resume: {
        id: result.resume.id,
        fileName: result.resume.fileName,
        pageCount: result.resume.pageCount,
        parserVersion: result.resume.parserVersion,
        ocrNeeded: result.resume.fromOcrNeeded,
      },
      extraction: result.parse.extraction,
      skills: result.skills,
      warnings: result.parse.warnings,
      // Результат LLM-обогащения (или null, если шаг не выполнялся) —
      // интерфейс показывает его отдельным блоком «Результат ИИ».
      enrichment: result.enrichment,
    });
  });

  /**
   * Пакетная загрузка резюме.
   *
   * Каждый файл ставится в очередь отдельной задачей, ответ возвращается сразу
   * со списком принятых и отклонённых файлов. Один битый файл не должен ломать
   * всю пачку: по нему возвращается причина, остальные обрабатываются.
   *
   * Ограничение: `sourceChannel` и `enrich` общие для всей пачки — при массовой
   * загрузке уточнять канал по каждому файлу неудобно, а после разбора его можно
   * поправить в карточке кандидата.
   */
  app.post('/api/resumes/upload-batch', async (request, reply) => {
    const actor = requireAction(request, 'manage_candidates');
    const parts = await readMultipartFiles(request);
    if (parts.files.length === 0) {
      throw new ValidationError('В запросе нет файлов: ожидается multipart/form-data с полями `files`');
    }
    const sourceChannel = isSourceChannel(parts.fields.sourceChannel) ? parts.fields.sourceChannel : 'other';
    const enrich = parts.fields.enrich === 'true';

    const accepted: Array<{ fileName: string; candidateId: string; jobId: string }> = [];
    const rejected: Array<{ fileName: string; reason: string }> = [];

    for (const file of parts.files) {
      try {
        const fullName = guessNameFromFileName(file.fileName);
        const result = await candidates.uploadResume({
          fileName: file.fileName,
          mimeType: file.mimeType,
          buffer: file.buffer,
          fullName,
          sourceChannel,
          enrich,
          mode: 'queue',
        });
        if ('queued' in result) {
          accepted.push({ fileName: file.fileName, candidateId: result.candidate.id, jobId: result.jobId });
        }
      } catch (error) {
        rejected.push({
          fileName: file.fileName,
          reason: error instanceof Error ? error.message : 'Не удалось принять файл',
        });
      }
    }

    request.log.info(
      { accepted: accepted.length, rejected: rejected.length, actor: actor.email },
      'пакетная загрузка резюме',
    );
    return reply.status(202).send({ accepted, rejected, total: parts.files.length });
  });

  /** Предпросмотр разбора без сохранения — HR проверяет качество парсинга. */
  app.post('/api/resumes/preview', async (request) => {
    requireAction(request, 'manage_candidates');
    const { file } = await readMultipart(request);
    if (!file) throw new ValidationError('В запросе нет файла: ожидается multipart/form-data с полем `file`');
    const parse = await candidates.previewResume({
      fileName: file.fileName,
      mimeType: file.mimeType,
      buffer: file.buffer,
    });
    return {
      pageCount: parse.pageCount,
      ocrNeeded: parse.ocrNeeded,
      parserVersion: parse.parserVersion,
      extraction: parse.extraction,
      warnings: parse.warnings,
      rawTextPreview: parse.rawText.slice(0, 4000),
    };
  });

  /* ------------------------------- очередь ------------------------------ */

  /**
   * Статус фоновой задачи: интерфейс опрашивает его, чтобы показать прогресс.
   * Права — как на просмотр: статус не содержит персональных данных.
   */
  app.get('/api/jobs/:id', async (request) => {
    requireAction(request, 'view');
    const { id } = request.params as { id: string };
    const job = await jobs.get(id);
    if (!job) throw new NotFoundError('job', id);
    return job;
  });

  app.get('/api/jobs', async (request) => {
    requireAction(request, 'view');
    const query = parseWith(jobsQuerySchema, request.query);
    const [items, stats] = await Promise.all([
      jobs.list({ status: query.status, kind: query.kind, limit: query.limit }),
      jobs.stats(),
    ]);
    return { items, stats };
  });

  /** Ручной повтор неудачной задачи. */
  app.post('/api/jobs/:id/retry', async (request) => {
    requireAction(request, 'manage_candidates');
    const { id } = request.params as { id: string };
    const job = await jobs.get(id);
    if (!job) throw new NotFoundError('job', id);
    if (job.status === 'done') {
      throw new ValidationError('Задача уже выполнена — повтор не требуется', { jobId: id });
    }
    await jobs.retry(id);
    return jobs.get(id);
  });

  /**
   * Скачивание оригинала резюме.
   *
   * Права: чтение доступно всем аутентифицированным ролям (viewer тоже должен
   * иметь возможность открыть документ), но не анонимным пользователям.
   * Файлы лежат вне web-корня, поэтому единственный путь к ним — этот маршрут.
   */
  app.get('/api/resumes/:id/file', async (request, reply) => {
    requireAction(request, 'view');
    const { id } = request.params as { id: string };
    const original = await candidates.readResumeOriginal(id);
    // Имя файла в заголовке: кириллица требует кодирования по RFC 5987.
    const asciiName = original.fileName.replace(/[^\w.\-]+/g, '_') || 'resume.bin';
    const encoded = encodeURIComponent(original.fileName);
    return reply
      .header('content-type', original.mimeType)
      .header('content-disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encoded}`)
      .header('x-checksum-sha256', original.checksumSha256 ?? '')
      .send(original.content);
  });

  /**
   * Повторный прогон разбора через LLM для уже загруженного кандидата.
   * Полезно, когда модель подключили позже или сменили шаблон промпта.
   */
  app.post('/api/resumes/enrich', async (request) => {
    requireAction(request, 'manage_candidates');
    const body = parseWith(enrichResumeSchema, request.body);
    return resumeAnalysis.enrichCandidate(body.candidateId, {
      promptCode: body.promptCode,
      force: body.force,
    });
  });

  app.post('/api/candidates/:id/text-check', async (request) => {
    requireAction(request, 'decide');
    const { id } = request.params as { id: string };
    return matching.runTextCheck(id);
  });

  /**
   * Разбор комментария рекрутера по итогам собеседования.
   *
   * Главный вход для итогового решения: комментарий приводится к структуре —
   * что подтвердилось, что опровергнуто, какие риски и что осталось проверить.
   * Разбор **не меняет балл**: он даёт рекрутеру полную картину, решение
   * остаётся за человеком.
   */
  app.post('/api/candidates/:id/vacancies/:vacancyId/comment-analysis', async (request) => {
    const actor = requireAction(request, 'review_requirements');
    const { id, vacancyId } = request.params as { id: string; vacancyId: string };
    const body = parseWith(commentAnalysisSchema, request.body);
    const service = new CommentAnalysisService(db);
    const result = await service.analyze({
      candidateId: id,
      vacancyId,
      comment: body.comment,
      actor: { id: actor.id, name: actor.fullName },
      promptCode: body.promptCode,
    });

    // По просьбе интерфейса прикладываем разбор к последнему решению по паре:
    // тогда он попадает в протокол вместе с решением.
    if (body.save === true && result.analysis) {
      await matching.attachCommentAnalysis({
        candidateId: id,
        vacancyId,
        comment: body.comment,
        analysis: result.analysis,
        interviewedBy: actor.fullName,
      });
    }

    return result;
  });

  /**
   * Проверочные вопросы по требованиям, которые резюме не подтвердило.
   *
   * Список для интервью: что спросить и что считать достаточным подтверждением.
   * `regenerate=true` — перегенерировать, если требования вакансии изменились.
   */
  app.post('/api/candidates/:id/vacancies/:vacancyId/interview-questions', async (request) => {
    requireAction(request, 'view');
    const { id, vacancyId } = request.params as { id: string; vacancyId: string };
    const body = parseWith(interviewQuestionsSchema, request.body ?? {});
    const service = new InterviewQuestionService(db);
    return service.generate({
      candidateId: id,
      vacancyId,
      promptCode: body.promptCode,
      regenerate: body.regenerate,
    });
  });

  /**
   * Семантический проход по требованиям: модель уточняет то, что правила не
   * подтвердили. Итоговый балл всё равно считает движок — модель даёт только
   * трактовку по конкретным требованиям, с цитатой и уверенностью.
   */
  app.post('/api/candidates/:id/vacancies/:vacancyId/semantic-match', async (request) => {
    requireAction(request, 'manage_candidates');
    const { id, vacancyId } = request.params as { id: string; vacancyId: string };
    const body = parseWith(semanticMatchSchema, request.body ?? {});
    return matching.runSemanticMatch({
      candidateId: id,
      vacancyId,
      promptCode: body.promptCode,
    });
  });

  /**
   * Ручное решение HR по требованию: подтверждено / требует проверки / не
   * соответствует; `state: null` — снять решение и вернуться к автооценке.
   * Автор решения берётся из сессии — подставлять его из тела запроса нельзя.
   */
  app.put('/api/candidates/:id/vacancies/:vacancyId/requirements/:requirementId', async (request) => {
    const actor = requireAction(request, 'review_requirements');
    const { id, vacancyId, requirementId } = request.params as { id: string; vacancyId: string; requirementId: string };
    const body = parseWith(reviewRequirementSchema, request.body);
    return matching.reviewRequirement({
      candidateId: id,
      vacancyId,
      requirementId,
      state: body.state,
      comment: body.comment ?? null,
      actor: { id: actor.id, name: actor.fullName },
    });
  });

  app.get('/api/candidates/:id/matches', async (request) => {
    requireAction(request, 'view');
    const { id } = request.params as { id: string };
    return { items: await matchRepo.listByCandidate(id) };
  });

  app.post('/api/candidates/:id/recompute', async (request) => {
    requireAction(request, 'manage_candidates');
    const { id } = request.params as { id: string };
    const scores = await matching.recomputeAllVacancies(id);
    return { candidateId: id, scores: Object.fromEntries(scores) };
  });

  app.post('/api/candidates/:id/skills/enrich', async (request) => {
    requireAction(request, 'manage_candidates');
    const { id } = request.params as { id: string };
    return { skills: await matching.enrichSkillsFromResume(id) };
  });

  /* --------------------- решение по паре кандидат×вакансия ------------- */

  app.get('/api/candidates/:id/vacancies/:vacancyId', async (request) => {
    requireAction(request, 'view');
    const { id, vacancyId } = request.params as { id: string; vacancyId: string };
    return matching.view(id, vacancyId, true);
  });

  app.post('/api/decisions', async (request, reply) => {
    const actor = requireAction(request, 'decide');
    const body = parseWith(decisionSchema, request.body);
    // Автора берём из сессии, а не из тела запроса: иначе в журнале можно
    // записать решение на другое имя, и требование «кто принял решение» не
    // выполняется. Поле из тела игнорируем намеренно.
    const result = await matching.decide({ ...body, decidedBy: actor.fullName });
    return reply.status(201).send(result);
  });

  /**
   * Массовое решение по выбранным кандидатам.
   *
   * Автор берётся из сессии: групповое решение — такое же решение, и в журнале
   * должно быть видно, кто его принял.
   */
  /** История решений по кандидату — для карточки и разбора спорных случаев. */
  app.get('/api/candidates/:id/decisions', async (request) => {
    requireAction(request, 'view');
    const { id } = request.params as { id: string };
    return { items: await matching.decisionHistory(id) };
  });

  app.post('/api/decisions/batch', async (request, reply) => {
    const actor = requireAction(request, 'decide');
    const body = parseWith(batchDecisionSchema, request.body);
    const result = await matching.batchDecide({
      vacancyId: body.vacancyId,
      candidateIds: body.candidateIds,
      verdict: body.verdict,
      comment: body.comment ?? null,
      dryRun: body.dryRun,
      actor: { id: actor.id, name: actor.fullName },
    });
    return reply.status(200).send(result);
  });

  app.get('/api/decisions', async (request) => {
    requireAction(request, 'view');
    const query = parseWith(decisionsQuerySchema, request.query);
    const { items, total } = await decisionRepo.search({
      search: query.search,
      vacancyId: query.vacancyId,
      verdict: query.verdict,
      from: query.from,
      to: query.to,
      limit: query.limit,
      offset: query.offset,
    });
    return { items, total };
  });

  app.get('/api/decisions/:id', async (request) => {
    requireAction(request, 'view');
    const { id } = request.params as { id: string };
    const decision = await decisionRepo.findById(id);
    if (!decision) throw new NotFoundError('decision', id);
    return decision;
  });

  app.get('/api/decisions/:id/export.json', async (request, reply) => {
    requireAction(request, 'export');
    const { id } = request.params as { id: string };
    const decision = await decisionRepo.findById(id);
    if (!decision) throw new NotFoundError('decision', id);
    const bundle = await reports.decisionBundle(decision);
    return reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="hr-decision-${decision.id.slice(0, 8)}.json"`)
      .send(JSON.stringify(bundle, null, 2));
  });

  app.get('/api/decisions/:id/export.txt', async (request, reply) => {
    requireAction(request, 'export');
    const { id } = request.params as { id: string };
    const decision = await decisionRepo.findById(id);
    if (!decision) throw new NotFoundError('decision', id);
    const text = await reports.decisionReport(decision);
    return reply
      .header('content-type', 'text/plain; charset=utf-8')
      .header('content-disposition', `attachment; filename="hr-report-${decision.id.slice(0, 8)}.txt"`)
      .send(text);
  });

  /* -------------------------- bias-аудит ------------------------------- */

  app.get('/api/bias-audit', async (request, reply) => {
    requireAction(request, 'view');
    const query = parseWith(auditQuerySchema, request.query);
    const { format, ...request0 } = query;
    const auditRequest = {
      vacancyId: request0.vacancyId ?? null,
      threshold: request0.threshold,
      minSample: request0.minSample,
      persist: request0.persist === true,
    };
    if (format === 'csv') {
      const csv = await bias.auditCsv(auditRequest);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', 'attachment; filename="bias-audit.csv"')
        .send(csv);
    }
    return bias.audit(auditRequest);
  });

  app.post('/api/bias-audit', async (request, reply) => {
    requireAction(request, 'view');
    const body = parseWith(auditQuerySchema, request.body ?? {});
    const result = await bias.audit({ vacancyId: body.vacancyId ?? null, threshold: body.threshold, minSample: body.minSample, persist: true });
    return reply.status(201).send(result);
  });

  /* ------------------------- промпты и LLM ----------------------------- */

  app.get('/api/prompts', async (request) => {
    requireAction(request, 'manage_prompts');
    return { items: await promptRegistry.list() };
  });

  app.post('/api/prompts', async (request, reply) => {
    requireAction(request, 'manage_prompts');
    const body = parseWith(promptCreateSchema, request.body);
    const created = await promptRegistry.createVersion({
      code: body.code,
      title: body.title,
      body: body.body,
      variables: body.variables ?? [],
      providerHint: body.providerHint ?? null,
    });
    return reply.status(201).send(created);
  });

  app.get('/api/llm/status', async (request) => {
    requireAction(request, 'manage_prompts');
    return {
      provider: getLlm().provider.name,
      model: config.LLM_MODEL || getLlm().provider.defaultModel,
      providers: listProviders(),
      exposure: assessExposure(),
      maxRetries: config.LLM_MAX_RETRIES,
    };
  });

  /**
   * Пробный прогон промпта — «песочница» для настройки шаблонов:
   * HR/аналитик видит итоговый текст и ответ модели, не влияя на решения.
   */
  app.post('/api/llm/run', async (request) => {
    requireAction(request, 'manage_prompts');
    const body = parseWith(llmRunSchema, request.body);
    const rendered = await promptRegistry.render(body.code, body.variables, { strict: false });
    const response = await getLlm().completeWithRetry(body.operation ?? `manual:${body.code}`, {
      messages: [{ role: 'user', content: rendered.text }],
      json: body.json ?? false,
    }, { candidateId: body.candidateId, vacancyId: body.vacancyId, promptTemplateId: rendered.templateId, promptTemplateVersion: rendered.version });
    return {
      prompt: rendered.text,
      missingVariables: rendered.missing,
      templateVersion: rendered.version,
      provider: response.provider,
      model: response.model,
      latencyMs: response.latencyMs,
      usage: response.usage,
      text: response.text,
    };
  });

  app.get('/api/llm/calls', async (request) => {
    requireAction(request, 'manage_prompts');
    const query = parseWith(listQuerySchema, request.query);
    const limit = query.limit ?? 50;
    const rows = await db
      .selectFrom('llm_calls')
      .select(['id', 'provider', 'model', 'operation', 'status', 'attempts', 'latency_ms', 'prompt_tokens', 'completion_tokens', 'error', 'created_at'])
      .orderBy('created_at', 'desc')
      .limit(limit)
      .execute();
    return { items: rows };
  });

  /* ------------------- диагностика и восстановление -------------------- */

  app.get('/api/system/stats', async (request) => {
    requireAction(request, 'view');
    const [vacancyCount, candidateCount, decisionCount, resumeCount] = await Promise.all([
      db.selectFrom('vacancies').select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirst(),
      db.selectFrom('candidates').select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirst(),
      db.selectFrom('decisions').select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirst(),
      db.selectFrom('resumes').select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirst(),
    ]);
    return {
      vacancies: Number(vacancyCount?.count ?? 0),
      candidates: Number(candidateCount?.count ?? 0),
      decisions: Number(decisionCount?.count ?? 0),
      resumes: Number(resumeCount?.count ?? 0),
    };
  });
}

export type { Verdict };

/** Публичное представление пользователя: без хеша и соли пароля. */
function publicUser(user: {
  id: string;
  email: string;
  role: string;
  fullName: string;
  isActive: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}): Record<string, unknown> {
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    fullName: user.fullName,
    isActive: user.isActive,
    mustChangePassword: user.mustChangePassword,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  };
}
