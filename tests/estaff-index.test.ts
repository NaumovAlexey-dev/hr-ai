/**
 * ETL индекса E-Staff: разбор XML-объектов и сборка индекса.
 *
 * Тесты идут на синтетической копии базы, повторяющей структуру настоящей:
 * `obj/<тип>/<14 hex>/<2 hex>.xml` и внешние объекты — файлы без расширения,
 * на которые карточка ссылается через `@EXT-OBJECT-ID`.
 *
 * Почему синтетика: настоящая база весит почти 3 ГБ и содержит персональные
 * данные. Структура же проверяема на нескольких файлах, а формат E-Staff
 * зафиксирован в `docs/ESTAFF_SCHEMA_ANALYSIS.md`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

let workspace: string;
let sourceDir: string;
let indexPath: string;

/** Путь объекта в стиле E-Staff: obj/<тип>/<14 hex>/<2 hex>.xml. */
function objectPath(base: string, type: string, id: string): string {
  const dir = join(base, 'obj', type, id.slice(0, 14).toLowerCase());
  mkdirSync(dir, { recursive: true });
  return join(dir, `${id.slice(14).toLowerCase()}.xml`);
}

function writeObject(base: string, type: string, id: string, xml: string): void {
  writeFileSync(objectPath(base, type, id), xml, 'utf8');
}

const CANDIDATE_ID = 'A1B2C3D4E5F60701';
const SECOND_ID = 'A1B2C3D4E5F60702';
const VACANCY_ID = 'B1B2C3D4E5F60703';

before(() => {
  workspace = mkdtempSync(join(tmpdir(), 'estaff-index-'));
  sourceDir = join(workspace, 'data_rcr');
  indexPath = join(workspace, 'index.sqlite');
  mkdirSync(join(sourceDir, 'obj'), { recursive: true });

  // Внешний объект — текст резюме, файл без расширения, имя = идентификатор.
  const resumeTextId = 'C0FFEE0000000001';
  writeFileSync(
    join(sourceDir, resumeTextId.toLowerCase()),
    'Электромонтажник 5 разряда, 6 лет опыта. Читаю схемы любой сложности. Допуск по электробезопасности IV группы.',
    'utf8',
  );

  writeObject(
    sourceDir,
    'candidates',
    CANDIDATE_ID,
    `<?xml version="1.0" encoding="utf-8"?>
<candidate>
  <id>${CANDIDATE_ID}</id>
  <fullname>Волков Артём Игоревич</fullname>
  <lastname>Волков</lastname>
  <firstname>Артём</firstname>
  <mobile_phone>+7 912 345-67-89</mobile_phone>
  <email>a.volkov@example.com</email>
  <birth_date>1997-04-12</birth_date>
  <age>28</age>
  <location_id>LOC-1</location_id>
  <profession_id>PROF-1</profession_id>
  <salary>120000</salary>
  <source_id>SRC-1</source_id>
  <state_id>ST-3</state_id>
  <state_date>2026-10-01 12:30:00</state_date>
  <exp_years>6</exp_years>
  <last_comment>Сильный кандидат</last_comment>
  <skills><skill>Чтение схем</skill><skill>SolidWorks</skill></skills>
  <prev_jobs>
    <prev_job><position_name>Электромонтажник</position_name><org_name>ООО «ТехноПроект»</org_name><start_date>2020-01-01</start_date><end_date>2026-01-01</end_date></prev_job>
  </prev_jobs>
  <prev_educations>
    <prev_education><org_name>Уральский политехнический колледж</org_name><speciality_name>Электромонтаж</speciality_name><end_year>2018</end_year></prev_education>
  </prev_educations>
  <attachments>
    <attachment><text EXT-OBJECT-ID="${resumeTextId}" SIZE="120"/><type_id>1</type_id></attachment>
  </attachments>
  <spots><spot><vacancy_id>${VACANCY_ID}</vacancy_id><state_id>ST-3</state_id><start_date>2026-09-01</start_date><state_date>2026-10-01</state_date></spot></spots>
</candidate>`,
  );

  // Кандидат без текста резюме: внешнего объекта нет.
  writeObject(
    sourceDir,
    'candidates',
    SECOND_ID,
    `<?xml version="1.0" encoding="windows-1251"?>
<candidate><id>${SECOND_ID}</id><fullname>Петрова Мария</fullname><exp_years>2</exp_years>
<attachments><attachment><text EXT-OBJECT-ID="DEADBEEF00000001" SIZE="10"/></attachment></attachments></candidate>`,
  );

  writeObject(
    sourceDir,
    'vacancies',
    VACANCY_ID,
    `<?xml version="1.0" encoding="utf-8"?>
<vacancy>
  <id>${VACANCY_ID}</id>
  <name>Инженер-технолог</name>
  <code>VAC-42</code>
  <division_id>DIV-1</division_id>
  <state_id>VST-1</state_id>
  <start_date>2026-09-01</start_date>
  <req_info><min_exp_years>3</min_exp_years><educ_type_id>2</educ_type_id></req_info>
  <inet_data><html_comment>Высшее техническое образование</html_comment></inet_data>
</vacancy>`,
  );

  // Справочник этапов: один объект со списком записей.
  writeObject(
    sourceDir,
    'candidate_states',
    'D1D2C3D4E5F60704',
    `<?xml version="1.0" encoding="utf-8"?>
<candidate_states>
  <candidate_state><id>ST-1</id><name>Новый</name><order_index>1</order_index></candidate_state>
  <candidate_state><id>ST-3</id><name>Собеседование</name><order_index>3</order_index></candidate_state>
</candidate_states>`,
  );

  // Запускаем ETL как отдельный процесс: так проверяется и CLI, а не только модули.
  execFileSync(
    process.execPath,
    ['src/cli/estaffIndex.ts', '--source', sourceDir, '--out', indexPath, '--quiet'],
    { cwd: process.cwd(), stdio: 'pipe' },
  );
});

after(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe('ETL индекса E-Staff', () => {
  test('индекс создан и содержит метаданные сборки', () => {
    const db = new DatabaseSync(indexPath, { readOnly: true });
    try {
      const meta = new Map<string, string>();
      for (const row of db.prepare('select key, value from meta').all() as Array<{ key: string; value: string }>) {
        meta.set(row.key, row.value);
      }
      assert.equal(meta.get('schemaVersion'), '1');
      assert.ok(meta.get('builtAt'), 'записана дата сборки');
      assert.equal(meta.get('candidates'), '2');
      assert.equal(meta.get('vacancies'), '1');
    } finally {
      db.close();
    }
  });

  test('карточка кандидата разобрана: поля и справочные идентификаторы', () => {
    const db = new DatabaseSync(indexPath, { readOnly: true });
    try {
      const row = db.prepare('select * from candidates where id = ?').get(CANDIDATE_ID) as Record<string, unknown>;
      assert.equal(row.fullname, 'Волков Артём Игоревич');
      assert.equal(row.exp_years, 6);
      assert.equal(row.age, 28);
      assert.equal(row.salary, 120000);
      assert.equal(row.state_id, 'ST-3');
      assert.equal(row.state_date, '2026-10-01T12:30:00');
      assert.equal(row.source_id, 'SRC-1');
      assert.equal(row.kind, 'candidate');
    } finally {
      db.close();
    }
  });

  test('текст резюме найден по внешнему объекту и попал в полнотекстовый индекс', () => {
    const db = new DatabaseSync(indexPath, { readOnly: true });
    try {
      const resume = db.prepare('select * from candidate_resume where candidate_id = ?').get(CANDIDATE_ID) as Record<string, unknown>;
      assert.equal(resume.resolved, 1, 'внешний объект найден и прочитан');
      assert.match(String(resume.text), /Электромонтажник/);

      // Поиск по термину из требования — то, ради чего индекс и строится.
      const found = db
        .prepare("select candidate_id from resume_fts where resume_fts match ?")
        .all('схемы') as Array<{ candidate_id: string }>;
      assert.deepEqual(found.map((item) => item.candidate_id), [CANDIDATE_ID]);
    } finally {
      db.close();
    }
  });

  test('отсутствие внешнего объекта не роняет сборку и видно в счётчиках', () => {
    const db = new DatabaseSync(indexPath, { readOnly: true });
    try {
      const resume = db.prepare('select * from candidate_resume where candidate_id = ?').get(SECOND_ID) as Record<string, unknown>;
      assert.equal(resume.resolved, 0, 'текста нет — запись честно помечена');
      assert.equal(resume.text, null);
      const meta = db.prepare("select value from meta where key = 'resumesMissing'").get() as { value: string };
      assert.equal(meta.value, '1');
    } finally {
      db.close();
    }
  });

  test('навыки, прошлые работы, образование и привязки к вакансиям перенесены', () => {
    const db = new DatabaseSync(indexPath, { readOnly: true });
    try {
      const skills = db.prepare('select name from candidate_skills where candidate_id = ? order by name').all(CANDIDATE_ID) as Array<{ name: string }>;
      assert.deepEqual(skills.map((row) => row.name), ['SolidWorks', 'Чтение схем']);

      const job = db.prepare('select * from candidate_prev_jobs where candidate_id = ?').get(CANDIDATE_ID) as Record<string, unknown>;
      assert.equal(job.position, 'Электромонтажник');
      assert.equal(job.company, 'ООО «ТехноПроект»');
      assert.equal(job.start_date, '2020-01-01');

      const edu = db.prepare('select * from candidate_prev_education where candidate_id = ?').get(CANDIDATE_ID) as Record<string, unknown>;
      assert.equal(edu.specialty, 'Электромонтаж');
      assert.equal(edu.year, '2018');

      const link = db.prepare('select * from vacancy_links where candidate_id = ?').get(CANDIDATE_ID) as Record<string, unknown>;
      assert.equal(link.vacancy_id, VACANCY_ID);
      assert.equal(link.state_id, 'ST-3');
      assert.equal(link.start_date, '2026-09-01');
    } finally {
      db.close();
    }
  });

  test('вакансия и справочник этапов перенесены', () => {
    const db = new DatabaseSync(indexPath, { readOnly: true });
    try {
      const vacancy = db.prepare('select * from vacancies where id = ?').get(VACANCY_ID) as Record<string, unknown>;
      assert.equal(vacancy.name, 'Инженер-технолог');
      assert.equal(vacancy.min_exp_years, 3);
      assert.equal(vacancy.code, 'VAC-42');
      assert.match(String(vacancy.description), /Высшее техническое образование/);

      const states = db
        .prepare("select id, name, order_index from dictionaries where kind = 'candidate_states' order by id")
        .all() as Array<{ id: string; name: string; order_index: number }>;
      assert.deepEqual(states.map((row) => `${row.id}:${row.name}:${row.order_index}`), ['ST-1:Новый:1', 'ST-3:Собеседование:3']);
    } finally {
      db.close();
    }
  });

  test('повторный прогон перестраивает индекс без дублей', () => {
    execFileSync(
      process.execPath,
      ['src/cli/estaffIndex.ts', '--source', sourceDir, '--out', indexPath, '--quiet'],
      { cwd: process.cwd(), stdio: 'pipe' },
    );
    const db = new DatabaseSync(indexPath, { readOnly: true });
    try {
      const candidates = db.prepare('select count(*) as n from candidates').get() as { n: number };
      assert.equal(candidates.n, 2, 'индекс пересобран, а не дополнен');
      const fts = db.prepare('select count(*) as n from resume_fts').get() as { n: number };
      assert.equal(fts.n, 1);
    } finally {
      db.close();
    }
  });
});
