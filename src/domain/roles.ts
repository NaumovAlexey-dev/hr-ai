/**
 * Роли и матрица прав.
 *
 * Матрица — единственный источник истины для авторизации: и HTTP-маршруты, и
 * интерфейс спрашивают её (через `GET /api/auth/me` возвращается список
 * доступных действий). Так нельзя «забыть» проверку на новом маршруте: он
 * объявляет требуемое действие, а не роль.
 */

export const ROLES = ['admin', 'manager', 'recruiter', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  admin: 'Администратор',
  manager: 'Руководитель',
  recruiter: 'Рекрутер',
  viewer: 'Наблюдатель',
};

/** Действия системы. Формулируются как «что делает пользователь». */
export const ACTIONS = [
  'view', // просмотр вакансий, кандидатов, рейтингов, аудита
  'manage_candidates', // загрузка резюме, правка профиля, пересчёт соответствия
  'decide', // фиксация решения по кандидату, проверка текста
  'review_requirements', // ручное подтверждение требований
  'manage_vacancies', // создание и правка вакансий и требований
  'manage_prompts', // промпты и журнал вызовов ИИ
  'export', // выгрузка протоколов и CSV
  'admin', // админка данных: удаление, сброс
  'manage_users', // управление пользователями
] as const;
export type Action = (typeof ACTIONS)[number];

const MATRIX: Record<Role, Action[]> = {
  // Наблюдатель: только чтение и выгрузка — для руководителей смежных служб,
  // которые смотрят воронку, но не принимают решений.
  viewer: ['view', 'export'],
  recruiter: ['view', 'export', 'manage_candidates', 'decide', 'review_requirements'],
  manager: [
    'view',
    'export',
    'manage_candidates',
    'decide',
    'review_requirements',
    'manage_vacancies',
    'manage_prompts',
  ],
  // Администратор умеет всё, включая управление пользователями и админку данных.
  admin: [...ACTIONS],
};

export function can(role: Role | null | undefined, action: Action): boolean {
  if (!role) return false;
  return (MATRIX[role] ?? []).includes(action);
}

export function actionsFor(role: Role | null | undefined): Action[] {
  if (!role) return [];
  return [...(MATRIX[role] ?? [])];
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** Роли, доступные для назначения (для интерфейса админки). */
export function roleOptions(): Array<{ value: Role; label: string }> {
  return ROLES.map((role) => ({ value: role, label: ROLE_LABELS[role] }));
}
