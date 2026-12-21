import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { openIndexForWrite } from '../modules/estaff/indexSchema.ts';
import {
  allValues,
  collectFields,
  decodeXml,
  firstValue,
  parseEstaffDate,
  parseFloatOrNull,
  parseIntOrNull,
  parseObjectPath,
} from '../modules/estaff/xml.ts';

/**
 * ETL: файловая база E-Staff → индекс SQLite.
 *
 *   node src/cli/estaffIndex.ts --source /path/to/data_rcr [--out data/estaff/index.sqlite] [--limit N]
 *
 * Зачем: E-Staff хранит объекты как XML-файлы, и читать их на каждый запрос
 * невозможно (четверть миллиона файлов). Первый прогон строит индекс, дальше
 * система обращается к нему — это и есть «мгновенный доступ».
 *
 * Что переносим: только поля, нужные для отбора и оценки. Профили целиком,
 * вложения и служебные объекты (корзина, уведомления) не копируются.
 *
 * Чего не делаем: инкрементального обновления. Прогон перестраивает индекс
 * целиком; для базы в несколько гигабайт это минуты, и запускать его стоит по
 * расписанию, а не на каждый запрос. Инкремент — отдельная задача (см. реестр
 * долга).
 */

interface Options {
  source: string;
  out: string;
  limit: number | null;
  quiet: boolean;
}

function parseArgs(argv: string[]): Options {
  const get = (name: string): string | null => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? (argv[index + 1] ?? null) : null;
  };
  const source = get('source');
  if (!source) {
    console.error('Укажите каталог базы: --source /path/to/data_rcr');
    process.exit(2);
  }
  return {
    source: resolve(source),
    out: resolve(get('out') ?? 'data/estaff/index.sqlite'),
    limit: get('limit') ? Number.parseInt(get('limit')!, 10) : null,
    quiet: argv.includes('--quiet'),
  };
}

/** Корень базы: сам каталог или вложенный `data_rcr`. */
function resolveBase(source: string): string {
  if (existsSync(join(source, 'obj')) || existsSync(join(source, 'objects'))) return source;
  const nested = join(source, 'data_rcr');
  if (existsSync(join(nested, 'obj')) || existsSync(join(nested, 'objects'))) return nested;
  throw new Error(`Не похоже на базу E-Staff: ${source}. Ожидается каталог с obj/ или objects/.`);
}

/** Типы объектов, которые попадают в индекс. */
const TARGET_TYPES = new Set(['candidates', 'persons', 'vacancies', 'candidate_states', 'vacancy_states', 'candidate_sources', 'divisions']);

/** Декодирует внешний объект: текст резюме может лежать отдельным файлом. */
function readExternalObject(path: string): string | null {
  try {
    const buffer = readFileSync(path);
    // Текст резюме — обычно plain text; XML-декодер определит кодировку по BOM.
    const text = decodeXml(buffer);
    return text.trim().length > 0 ? text : null;
  } catch {
    return null;
  }
}

interface Counters {
  objects: number;
  candidates: number;
  persons: number;
  vacancies: number;
  dictionaries: number;
  resumesResolved: number;
  resumesMissing: number;
  links: number;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const base = resolveBase(options.source);
  const started = Date.now();

  const outDir = dirname(options.out);
  if (outDir && !existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  // Пересборка целиком: индекс — производная величина, частичное обновление
  // рискует оставить запись, которой в E-Staff уже нет.
  if (existsSync(options.out)) rmSync(options.out);
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(options.out + suffix)) rmSync(options.out + suffix);
  }

  const db = openIndexForWrite(options.out);
  const counters: Counters = {
    objects: 0,
    candidates: 0,
    persons: 0,
    vacancies: 0,
    dictionaries: 0,
    resumesResolved: 0,
    resumesMissing: 0,
    links: 0,
  };

  const log = (message: string): void => {
    if (!options.quiet) console.log(message);
  };

  // Первый проход: инвентаризация. Нужен, чтобы найти внешние объекты (файлы без
  // расширения, на которые ссылаются карточки) и не открывать их дважды.
  log(`Инвентаризация: ${base}`);
  const allFiles = readdirSync(base, { recursive: true, withFileTypes: true }) as unknown as Array<{
    name: string;
    parentPath?: string;
    path?: string;
    isFile: () => boolean;
  }>;

  const externalObjects = new Map<string, string>();
  const objectFiles: string[] = [];
  for (const entry of allFiles) {
    if (!entry.isFile()) continue;
    const dir = entry.parentPath ?? entry.path ?? '';
    const full = join(dir, entry.name);
    const relative = full.slice(base.length).replace(/^\//, '');
    const parsed = parseObjectPath(relative);
    if (parsed && TARGET_TYPES.has(parsed.type)) {
      objectFiles.push(full);
      continue;
    }
    // Файл без расширения — кандидат на внешний объект (текст резюме, файл).
    if (!entry.name.includes('.')) externalObjects.set(entry.name.toUpperCase(), full);
  }
  log(`  объектных файлов к разбору: ${objectFiles.length}, внешних объектов: ${externalObjects.size}`);

  db.exec('begin');
  try {
    const insertCandidate = db.prepare(
      `insert or replace into candidates
       (id, kind, fullname, lastname, firstname, middlename, email, mobile_phone, birth_date, age, gender_id,
        location_id, profession_id, salary, source_id, state_id, state_date, exp_years, last_comment, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertResume = db.prepare(
      `insert or replace into candidate_resume (candidate_id, text, text_size, file_name, content_type, has_original, resolved)
       values (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertFts = db.prepare('insert into resume_fts (candidate_id, text) values (?, ?)');
    const insertSkill = db.prepare('insert into candidate_skills (candidate_id, name) values (?, ?)');
    const insertJob = db.prepare('insert into candidate_prev_jobs (candidate_id, position, company, start_date, end_date) values (?, ?, ?, ?, ?)');
    const insertEdu = db.prepare('insert into candidate_prev_education (candidate_id, institution, specialty, year) values (?, ?, ?, ?)');
    const insertLink = db.prepare('insert into vacancy_links (candidate_id, vacancy_id, state_id, start_date, state_date) values (?, ?, ?, ?, ?)');
    const insertVacancy = db.prepare(
      `insert or replace into vacancies (id, name, code, division_id, user_id, state_id, start_date, close_date, min_exp_years, educ_type_id, description, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertDictionary = db.prepare('insert or replace into dictionaries (kind, id, name, order_index) values (?, ?, ?, ?)');

    let processed = 0;
    for (const file of objectFiles) {
      if (options.limit && processed >= options.limit) break;
      processed += 1;

      const relative = file.slice(base.length).replace(/^\//, '');
      const parsed = parseObjectPath(relative);
      if (!parsed) continue;

      let fields: Map<string, string[]>;
      try {
        fields = collectFields(decodeXml(readFileSync(file)));
      } catch {
        continue; // повреждённый файл не должен ронять весь прогон
      }
      counters.objects += 1;

      if (parsed.type === 'candidates' || parsed.type === 'persons') {
        const prefix = parsed.type === 'candidates' ? 'candidate' : 'person';
        const kind = parsed.type === 'candidates' ? 'candidate' : 'person';
        const id = firstValue(fields, `${prefix}/id`) ?? parsed.id;
        const updatedAt = parseEstaffDate(
          firstValue(fields, `${prefix}/doc_info/modification/date`, `${prefix}/last_mod_date`, `${prefix}/mod_date`),
        );

        insertCandidate.run(
          id,
          kind,
          firstValue(fields, `${prefix}/fullname`),
          firstValue(fields, `${prefix}/lastname`),
          firstValue(fields, `${prefix}/firstname`),
          firstValue(fields, `${prefix}/middlename`),
          firstValue(fields, `${prefix}/email`, `${prefix}/email2`),
          firstValue(fields, `${prefix}/mobile_phone`, `${prefix}/home_phone`),
          parseEstaffDate(firstValue(fields, `${prefix}/birth_date`)),
          parseIntOrNull(firstValue(fields, `${prefix}/age`)),
          firstValue(fields, `${prefix}/gender_id`),
          firstValue(fields, `${prefix}/location_id`),
          firstValue(fields, `${prefix}/profession_id`),
          parseFloatOrNull(firstValue(fields, `${prefix}/salary`)),
          firstValue(fields, `${prefix}/source_id`, `${prefix}/idata_source_id`),
          firstValue(fields, `${prefix}/state_id`),
          parseEstaffDate(firstValue(fields, `${prefix}/state_date`)),
          parseFloatOrNull(firstValue(fields, `${prefix}/exp_years`)),
          firstValue(fields, `${prefix}/last_comment`),
          updatedAt,
        );
        if (kind === 'candidate') counters.candidates += 1;
        else counters.persons += 1;

        // Текст резюме: либо внешний объект, либо (редко) прямо в карточке.
        const extId = firstValue(fields, `${prefix}/attachments/attachment/text/@EXT-OBJECT-ID`);
        const inlineText = firstValue(fields, `${prefix}/attachments/attachment/text`);
        const fileName = firstValue(fields, `${prefix}/attachments/attachment/file_name`);
        const contentType = firstValue(fields, `${prefix}/attachments/attachment/content_type`);
        const hasOriginal = firstValue(fields, `${prefix}/attachments/attachment/data/@EXT-OBJECT-ID`) ? 1 : 0;

        let text: string | null = inlineText;
        let resolved = text ? 1 : 0;
        if (!text && extId) {
          const path = externalObjects.get(extId.toUpperCase());
          text = path ? readExternalObject(path) : null;
          resolved = text ? 1 : 0;
        }
        if (text) {
          counters.resumesResolved += 1;
          insertResume.run(id, text, text.length, fileName, contentType, hasOriginal, resolved);
          insertFts.run(id, text);
        } else if (extId || inlineText) {
          counters.resumesMissing += 1;
          insertResume.run(id, null, null, fileName, contentType, hasOriginal, 0);
        }

        for (const skill of allValues(fields, `${prefix}/skills/skill`, `${prefix}/skills/skill/name`)) {
          insertSkill.run(id, skill);
        }
        // Прошлые работы: поля лежат отдельными списками одной длины, поэтому
        // сопоставляем по порядку. Более длинный список задаёт границу.
        const positions = allValues(fields, `${prefix}/prev_jobs/prev_job/position_name`);
        const jobCompanies = allValues(fields, `${prefix}/prev_jobs/prev_job/org_name`);
        const jobStarts = allValues(fields, `${prefix}/prev_jobs/prev_job/start_date`);
        const jobEnds = allValues(fields, `${prefix}/prev_jobs/prev_job/end_date`);
        const jobCount = Math.max(positions.length, jobCompanies.length);
        for (let index = 0; index < jobCount; index += 1) {
          insertJob.run(
            id,
            positions[index] ?? null,
            jobCompanies[index] ?? null,
            parseEstaffDate(jobStarts[index] ?? null),
            parseEstaffDate(jobEnds[index] ?? null),
          );
        }

        // Образование: вуз, специальность и год окончания — тоже списками.
        const institutions = allValues(fields, `${prefix}/prev_educations/prev_education/org_name`);
        const specialties = allValues(fields, `${prefix}/prev_educations/prev_education/speciality_name`);
        const eduYears = allValues(fields, `${prefix}/prev_educations/prev_education/end_year`);
        const eduCount = Math.max(institutions.length, specialties.length);
        for (let index = 0; index < eduCount; index += 1) {
          insertEdu.run(id, institutions[index] ?? null, specialties[index] ?? null, eduYears[index] ?? null);
        }

        // Привязки к вакансиям: spots/spot — повторяющийся блок.
        const vacancyIds = allValues(fields, `${prefix}/spots/spot/vacancy_id`);
        const spotStates = allValues(fields, `${prefix}/spots/spot/state_id`);
        const spotStarts = allValues(fields, `${prefix}/spots/spot/start_date`);
        const spotStateDates = allValues(fields, `${prefix}/spots/spot/state_date`);
        vacancyIds.forEach((vacancyId, index) => {
          insertLink.run(
            id,
            vacancyId,
            spotStates[index] ?? null,
            parseEstaffDate(spotStarts[index] ?? null),
            parseEstaffDate(spotStateDates[index] ?? null),
          );
          counters.links += 1;
        });
        continue;
      }

      if (parsed.type === 'vacancies') {
        const id = firstValue(fields, 'vacancy/id') ?? parsed.id;
        insertVacancy.run(
          id,
          firstValue(fields, 'vacancy/name'),
          firstValue(fields, 'vacancy/code'),
          firstValue(fields, 'vacancy/division_id'),
          firstValue(fields, 'vacancy/user_id'),
          firstValue(fields, 'vacancy/state_id'),
          parseEstaffDate(firstValue(fields, 'vacancy/start_date')),
          parseEstaffDate(firstValue(fields, 'vacancy/close_date')),
          parseFloatOrNull(firstValue(fields, 'vacancy/req_info/min_exp_years')),
          firstValue(fields, 'vacancy/req_info/educ_type_id'),
          firstValue(fields, 'vacancy/inet_data/html_comment', 'vacancy/comment'),
          parseEstaffDate(firstValue(fields, 'vacancy/last_mod_date', 'vacancy/doc_info/modification/date')),
        );
        counters.vacancies += 1;
        continue;
      }

      // Справочники: один объект содержит список записей. Значения идут в порядке
      // документа, поэтому id, name и order_index сопоставляются по индексу.
      const recordTag =
        parsed.type === 'candidate_states'
          ? 'candidate_state'
          : parsed.type === 'vacancy_states'
            ? 'vacancy_state'
            : parsed.type === 'candidate_sources'
              ? 'candidate_source'
              : 'division';
      // Путь включает корневой элемент объекта: candidate_states/candidate_state/id.
      const root = `${parsed.type}/${recordTag}`;
      const ids = allValues(fields, `${root}/id`);
      const names = allValues(fields, `${root}/name`);
      const orders = allValues(fields, `${root}/order_index`);
      if (ids.length > 0 && ids.length === names.length) {
        ids.forEach((recordId, index) => {
          insertDictionary.run(parsed.type, recordId, names[index] ?? null, parseIntOrNull(orders[index] ?? null));
        });
        counters.dictionaries += ids.length;
      }
    }

    const finishedAt = new Date().toISOString();
    const setMeta = db.prepare('insert or replace into meta (key, value) values (?, ?)');
    setMeta.run('schemaVersion', '1');
    setMeta.run('source', base);
    setMeta.run('builtAt', finishedAt);
    setMeta.run('buildMs', String(Date.now() - started));
    setMeta.run('objects', String(counters.objects));
    setMeta.run('candidates', String(counters.candidates));
    setMeta.run('persons', String(counters.persons));
    setMeta.run('vacancies', String(counters.vacancies));
    setMeta.run('dictionaries', String(counters.dictionaries));
    setMeta.run('resumesResolved', String(counters.resumesResolved));
    setMeta.run('resumesMissing', String(counters.resumesMissing));

    db.exec('commit');
  } catch (error) {
    db.exec('rollback');
    throw error;
  } finally {
    db.close();
  }

  const sizeMb = (statSync(options.out).size / (1024 * 1024)).toFixed(1);
  log('');
  log(`Готово за ${((Date.now() - started) / 1000).toFixed(1)} с, индекс ${sizeMb} МБ: ${options.out}`);
  log(`  объектов разобрано:   ${counters.objects}`);
  log(`  кандидатов:           ${counters.candidates}`);
  log(`  людей (persons):      ${counters.persons}`);
  log(`  вакансий:             ${counters.vacancies}`);
  log(`  записей справочников: ${counters.dictionaries}`);
  log(`  привязок к вакансиям: ${counters.links}`);
  log(`  текстов резюме:       ${counters.resumesResolved} найдено, ${counters.resumesMissing} без текста`);
}

try {
  main();
} catch (error) {
  console.error(`Не удалось построить индекс: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
