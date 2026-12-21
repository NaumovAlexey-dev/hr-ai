import { DatabaseSync } from 'node:sqlite';

/**
 * Схема индекса базы E-Staff.
 *
 * E-Staff — файловая база (XML-объекты), API у неё нет. Читать 250 тысяч файлов
 * на каждый запрос невозможно, поэтому один раз строится **материализованный
 * индекс**: только те поля, которые нужны для отбора и оценки. Профили целиком и
 * вложения не копируются — это и есть «система не копирует базу», но в виде,
 * пригодном для мгновенного доступа.
 *
 * Индекс живёт в отдельном файле SQLite, а не в базе продукта: это снимок
 * внешней системы со своим жизненным циклом (перестраивается целиком), и смешать
 * его миграции с миграциями продукта значило бы связать несвязанное.
 */
export const ESTAFF_INDEX_SCHEMA_VERSION = 1;

export const ESTAFF_INDEX_DDL = `
create table if not exists meta (
  key text primary key,
  value text
);

-- Кандидат или человек: поля, нужные для отбора и оценки.
create table if not exists candidates (
  id text primary key,
  kind text not null,                 -- candidate | person
  fullname text,
  lastname text,
  firstname text,
  middlename text,
  email text,
  mobile_phone text,
  birth_date text,
  age integer,
  gender_id text,
  location_id text,
  profession_id text,
  salary real,
  source_id text,
  state_id text,
  state_date text,
  exp_years real,
  last_comment text,
  updated_at text
);

-- Текст резюме: в E-Staff он лежит отдельным внешним объектом.
create table if not exists candidate_resume (
  candidate_id text primary key,
  text text,
  text_size integer,
  file_name text,
  content_type text,
  has_original integer not null default 0,
  resolved integer not null default 0    -- 1 — текст найден и прочитан
);

-- Полнотекстовый поиск по резюме: нужен для предфильтра по критичным требованиям.
create virtual table if not exists resume_fts using fts5(
  candidate_id UNINDEXED,
  text,
  tokenize = 'unicode61 remove_diacritics 2'
);

create table if not exists candidate_skills (
  candidate_id text not null,
  name text not null
);
create index if not exists idx_estaff_skills_candidate on candidate_skills(candidate_id);

create table if not exists candidate_prev_jobs (
  candidate_id text not null,
  position text,
  company text,
  start_date text,
  end_date text
);
create index if not exists idx_estaff_jobs_candidate on candidate_prev_jobs(candidate_id);

create table if not exists candidate_prev_education (
  candidate_id text not null,
  institution text,
  specialty text,
  year text
);
create index if not exists idx_estaff_edu_candidate on candidate_prev_education(candidate_id);

create table if not exists vacancies (
  id text primary key,
  name text,
  code text,
  division_id text,
  user_id text,
  state_id text,
  start_date text,
  close_date text,
  min_exp_years real,
  educ_type_id text,
  description text,
  updated_at text
);

-- Привязка кандидата к вакансии: из spots/spot.
create table if not exists vacancy_links (
  candidate_id text not null,
  vacancy_id text not null,
  state_id text,
  start_date text,
  state_date text
);
create index if not exists idx_estaff_links_vacancy on vacancy_links(vacancy_id);
create index if not exists idx_estaff_links_candidate on vacancy_links(candidate_id);

-- Справочники: этапы воронки, статусы вакансии, источники, подразделения.
create table if not exists dictionaries (
  kind text not null,
  id text not null,
  name text,
  order_index integer,
  primary key (kind, id)
);
`;

/**
 * Открывает индекс для чтения. Файл не создаётся: если индекса нет, это состояние
 * «коннектор не настроен», а не ошибка.
 */
export function openIndexReadOnly(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec('pragma query_only = on');
  return db;
}

/** Открывает индекс для записи, создавая схему при необходимости. */
export function openIndexForWrite(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('pragma journal_mode = wal');
  db.exec('pragma synchronous = normal');
  db.exec(ESTAFF_INDEX_DDL);
  return db;
}
