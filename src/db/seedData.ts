import type { SkillKind, SourceChannel, Verdict } from '../domain/types.ts';

/**
 * Демонстрационные данные для первичного наполнения системы.
 *
 * Источник — исходный HTML-прототип: те же вакансии, требования, резюме и
 * «прошлые решения» персонажей. Смысл сохранения этого набора:
 *  - система сразу показывает осмысленные данные (рейтинг не пустой);
 *  - bias-аудит и пороги можно проверить на примерах из ТЗ;
 *  - тесты двигателя скоринга сверяются с ожидаемым соответствием
 *    (`legacyMatchIdx`) — это регрессионная защита от «дрейфа» алгоритма.
 */

export interface SeedRequirement {
  text: string;
  critical: boolean;
  verificationMethod: string;
}

export interface SeedVacancy {
  code: string;
  title: string;
  department: string;
  requirements: SeedRequirement[];
}

export interface SeedCandidate {
  key: string;
  fullName: string;
  age: number;
  sourceChannel: SourceChannel;
  resume: string;
  experienceText: string;
  education: string;
  skills: Array<{ name: string; kind: SkillKind }>;
  /**
   * Контакты: в карточке кандидата рекрутеру нужно сразу позвонить или
   * написать, не открывая PDF. Для промышленного предприятия — рабочий телефон
   * и корпоративная почта.
   */
  contacts?: { emails: string[]; phones: string[] };
  recruiterNote?: string;
  /**
   * Ожидаемое соответствие по каждой вакансии (индексы требований из прототипа).
   * Используется как эталон: результат движка обязан с ним совпасть.
   */
  legacyMatchIdx: Record<string, number[]>;
  seedDecision?: { vacancyCode: string; verdict: Verdict; hrScore: number };
}

export const SEED_VACANCIES: SeedVacancy[] = [
  {
    code: 'tech',
    title: 'Инженер-технолог',
    department: 'Электромонтажный отдел',
    requirements: [
      { text: 'Высшее техническое образование', critical: true, verificationMethod: 'Диплом/документ об образовании' },
      { text: 'Чтение электрических схем', critical: true, verificationMethod: 'Резюме + техническое интервью' },
      { text: 'Основы электротехники', critical: true, verificationMethod: 'Резюме + техническое интервью' },
      { text: 'Знание блочной кабельной аппаратуры', critical: false, verificationMethod: 'Резюме + техническое интервью' },
      { text: 'Уверенный пользователь ПК', critical: false, verificationMethod: 'Резюме' },
      { text: 'Программы разработки техпроцессов', critical: false, verificationMethod: 'Резюме + тестовое задание' },
    ],
  },
  {
    code: 'lead',
    title: 'Ведущий инженер-технолог',
    department: 'Электромонтажный отдел',
    requirements: [
      { text: 'Высшее техническое (магистратура/специалитет)', critical: true, verificationMethod: 'Диплом/документ об образовании' },
      { text: 'Опыт от 5 лет', critical: true, verificationMethod: 'Резюме + подтверждение на интервью' },
      { text: 'Чтение схем любой сложности', critical: true, verificationMethod: 'Резюме + техническое интервью' },
      { text: 'Разработка техпроцессов (Спрут-ТП, TechnologiCS)', critical: true, verificationMethod: 'Резюме + тестовое задание' },
      { text: 'Знание ЕСКД/ЕСТД', critical: false, verificationMethod: 'Резюме + техническое интервью' },
      { text: 'Управление проектами', critical: false, verificationMethod: 'Резюме + интервью' },
    ],
  },
  {
    code: 'electro',
    title: 'Электромонтажник',
    department: 'Электромонтажный отдел',
    requirements: [
      { text: 'Допуск по электробезопасности (группа III и выше)', critical: true, verificationMethod: 'Диплом/документ об образовании' },
      { text: 'Чтение простых электрических схем', critical: true, verificationMethod: 'Резюме + техническое интервью' },
      { text: 'Опыт монтажных работ от 1 года', critical: false, verificationMethod: 'Резюме + подтверждение на интервью' },
      { text: 'Владение ручным и электроинструментом', critical: false, verificationMethod: 'Резюме' },
      { text: 'Среднее профессиональное образование (электротехническое)', critical: true, verificationMethod: 'Диплом/документ об образовании' },
    ],
  },
  {
    code: 'designer',
    title: 'Инженер-конструктор',
    department: 'Конструкторский отдел',
    requirements: [
      { text: 'Высшее техническое образование', critical: true, verificationMethod: 'Диплом/документ об образовании' },
      { text: 'Компас-3D или SolidWorks', critical: true, verificationMethod: 'Резюме + тестовое задание' },
      { text: 'Знание ЕСКД', critical: true, verificationMethod: 'Резюме + техническое интервью' },
      { text: 'Опыт разработки конструкторской документации от 2 лет', critical: false, verificationMethod: 'Резюме + подтверждение на интервью' },
      { text: 'Опыт нормоконтроля', critical: false, verificationMethod: 'Резюме + техническое интервью' },
    ],
  },
  {
    code: 'qc',
    title: 'Инженер по качеству (ОТК)',
    department: 'Отдел технического контроля',
    requirements: [
      { text: 'Высшее техническое образование', critical: true, verificationMethod: 'Диплом/документ об образовании' },
      { text: 'Знание стандартов ГОСТ/ЕСКД', critical: true, verificationMethod: 'Резюме + техническое интервью' },
      { text: 'Опыт измерительного контроля (штангенциркуль, микрометр)', critical: true, verificationMethod: 'Резюме + тестовое задание' },
      { text: 'Опыт работы с чертежами', critical: false, verificationMethod: 'Резюме + техническое интервью' },
      { text: 'Работа в 1С/ERP-системах', critical: false, verificationMethod: 'Резюме' },
    ],
  },
  {
    code: 'hr',
    title: 'Специалист по подбору персонала',
    department: 'Отдел управления персоналом',
    requirements: [
      { text: 'Опыт подбора персонала от 1 года', critical: true, verificationMethod: 'Резюме + подтверждение на интервью' },
      { text: 'Знание основ трудового законодательства', critical: true, verificationMethod: 'Резюме + техническое интервью' },
      { text: 'Высшее образование', critical: false, verificationMethod: 'Диплом/документ об образовании' },
      { text: 'Опыт работы с ATS/HR-системами', critical: false, verificationMethod: 'Резюме' },
      { text: 'Опыт проведения групповых интервью', critical: false, verificationMethod: 'Резюме + интервью' },
    ],
  },
];

export const SEED_CANDIDATES: SeedCandidate[] = [
  {
    key: 'stepanova',
    fullName: 'Степанова Ирина Александровна',
    contacts: { emails: ['stepanova@ural-locomotives.ru'], phones: ['+7 (343) 301-11-21'] },
    age: 27,
    sourceChannel: 'hh',
    resume: 'Инженер-технолог, 3 года 11 мес. SolidWorks, Компас-3D, 1С. УрФУ.',
    experienceText: '3 года 11 мес',
    education: 'УрФУ — Автоматизация',
    skills: [
      { name: 'SolidWorks', kind: 'tool' },
      { name: 'Компас-3D', kind: 'tool' },
      { name: '1С', kind: 'tool' },
      { name: 'MS Excel', kind: 'tool' },
    ],
    legacyMatchIdx: { tech: [0, 4], lead: [0] },
    seedDecision: { vacancyCode: 'tech', verdict: 'rejected', hrScore: 45 },
  },
  {
    key: 'ivanova',
    fullName: 'Иванова Юлия',
    contacts: { emails: ['ivanova@ural-locomotives.ru'], phones: ['+7 (343) 302-12-22'] },
    age: 24,
    sourceChannel: 'hh',
    resume:
      'Инженер-технолог, 2 года 2 мес. Компас-3Д, Спрут-ТП, SolidWorks. УГГУ. Я высокомотивированный специалист, стремлюсь к росту.',
    experienceText: '2 года 2 мес',
    education: 'УГГУ — Технологические машины',
    skills: [
      { name: 'Компас-3Д', kind: 'tool' },
      { name: 'Спрут-ТП', kind: 'tool' },
      { name: 'SolidWorks', kind: 'tool' },
      { name: '1С', kind: 'tool' },
      { name: 'MS Excel', kind: 'tool' },
    ],
    legacyMatchIdx: { tech: [0, 4], lead: [0, 1, 3] },
    seedDecision: { vacancyCode: 'tech', verdict: 'hold', hrScore: 62 },
  },
  {
    key: 'kuznetsov',
    fullName: 'Кузнецов Дмитрий Алексеевич',
    contacts: { emails: ['kuznetsov@ural-locomotives.ru'], phones: ['+7 (343) 303-13-23'] },
    age: 35,
    sourceChannel: 'hh',
    resume: 'Ведущий инженер-технолог, 8 лет. Спрут-ТП, TechnologiCS, Компас-3D, ЕСКД. Управление проектами.',
    experienceText: '8 лет',
    education: 'УрФУ — Технология машиностроения',
    skills: [
      { name: 'Спрут-ТП', kind: 'tool' },
      { name: 'TechnologiCS', kind: 'tool' },
      { name: 'Компас-3D', kind: 'tool' },
      { name: 'ЕСКД', kind: 'hard' },
      { name: 'Управление проектами', kind: 'soft' },
    ],
    legacyMatchIdx: { tech: [0, 3, 5], lead: [0, 1, 2, 3, 4, 5] },
    seedDecision: { vacancyCode: 'lead', verdict: 'approved', hrScore: 88 },
  },
  {
    key: 'belova',
    fullName: 'Белова Анна Сергеевна',
    contacts: { emails: ['belova@ural-locomotives.ru'], phones: ['+7 (343) 304-14-24'] },
    age: 29,
    sourceChannel: 'hh',
    resume: 'Инженер-технолог, 5 лет. SolidWorks, чтение схем, AutoCAD, электротехника. МГТУ — Электротехника.',
    experienceText: '5 лет',
    education: 'МГТУ — Электротехника',
    skills: [
      { name: 'SolidWorks', kind: 'tool' },
      { name: 'AutoCAD', kind: 'tool' },
      { name: 'MS Project', kind: 'tool' },
      { name: 'Чтение схем', kind: 'hard' },
      { name: 'Электротехника', kind: 'hard' },
    ],
    legacyMatchIdx: { tech: [0, 1, 2, 4], lead: [0, 1, 2] },
    seedDecision: { vacancyCode: 'tech', verdict: 'approved', hrScore: 84 },
  },
  {
    key: 'sokolov',
    fullName: 'Соколов Павел Андреевич',
    contacts: { emails: ['sokolov@ural-locomotives.ru'], phones: ['+7 (343) 305-15-25'] },
    age: 22,
    sourceChannel: 'hh',
    resume: 'Стажёр-технолог, 1 год. MS Excel, 1С, основы ПК. УГГУ — Технологические машины (неоконченное высшее).',
    experienceText: '1 год',
    education: 'УГГУ — Технологические машины (неоконченное высшее)',
    skills: [
      { name: 'MS Excel', kind: 'tool' },
      { name: '1С', kind: 'tool' },
      { name: 'MS Word', kind: 'tool' },
    ],
    legacyMatchIdx: { tech: [4], lead: [] },
    seedDecision: { vacancyCode: 'tech', verdict: 'rejected', hrScore: 30 },
  },
  {
    key: 'volkov',
    fullName: 'Волков Артём Игоревич',
    contacts: { emails: ['volkov@ural-locomotives.ru'], phones: ['+7 (343) 306-16-26'] },
    age: 28,
    sourceChannel: 'hh',
    resume:
      'Электромонтажник 5 разряда, 6 лет опыта. Допуск по электробезопасности IV группы. Читаю схемы любой сложности, работаю с полным набором электроинструмента. Среднее профессиональное образование — Уральский политехнический колледж, электромонтажник.',
    experienceText: '6 лет',
    education: 'Уральский политехнический колледж — Электромонтажник',
    skills: [
      { name: 'Допуск IV группы', kind: 'hard' },
      { name: 'Монтаж силовых линий', kind: 'hard' },
      { name: 'Электроинструмент', kind: 'hard' },
      { name: 'Чтение схем', kind: 'hard' },
    ],
    legacyMatchIdx: { electro: [0, 1, 2, 3, 4] },
    seedDecision: { vacancyCode: 'electro', verdict: 'approved', hrScore: 85 },
  },
  {
    key: 'titova',
    fullName: 'Титова Мария Сергеевна',
    contacts: { emails: ['titova@ural-locomotives.ru'], phones: ['+7 (343) 307-17-27'] },
    age: 26,
    sourceChannel: 'referral',
    resume:
      'Инженер-конструктор, 3 года опыта. Компас-3D, SolidWorks. Разрабатываю конструкторскую документацию, знаю ЕСКД. УрФУ, специальность «Конструирование машин».',
    experienceText: '3 года',
    education: 'УрФУ — Конструирование машин',
    skills: [
      { name: 'Компас-3D', kind: 'tool' },
      { name: 'SolidWorks', kind: 'tool' },
      { name: 'ЕСКД', kind: 'hard' },
      { name: 'Конструкторская документация', kind: 'hard' },
    ],
    legacyMatchIdx: { designer: [0, 1, 2, 3] },
    seedDecision: { vacancyCode: 'designer', verdict: 'approved', hrScore: 80 },
  },
  {
    key: 'morozov',
    fullName: 'Морозов Игорь Валентинович',
    contacts: { emails: ['morozov@ural-locomotives.ru'], phones: ['+7 (343) 308-18-28'] },
    age: 31,
    sourceChannel: 'referral',
    resume:
      'Инженер по качеству, 4 года. Знаю ГОСТ и ЕСКД, работаю с чертежами и в 1С. Опыта работы с измерительным инструментом в резюме не указано — специализировался на документальном контроле.',
    experienceText: '4 года',
    education: 'МГТУ — Стандартизация и метрология',
    skills: [
      { name: 'ГОСТ', kind: 'hard' },
      { name: 'ЕСКД', kind: 'hard' },
      { name: '1С', kind: 'tool' },
      { name: 'Работа с чертежами', kind: 'hard' },
    ],
    legacyMatchIdx: { qc: [0, 1, 3, 4] },
    seedDecision: { vacancyCode: 'qc', verdict: 'hold', hrScore: 66 },
  },
  {
    key: 'smirnova',
    fullName: 'Смирнова Ольга Дмитриевна',
    contacts: { emails: ['smirnova@ural-locomotives.ru'], phones: ['+7 (343) 309-19-29'] },
    age: 30,
    sourceChannel: 'referral',
    resume:
      'Специалист по подбору персонала, 3 года. Веду полный цикл рекрутинга, знаю трудовое законодательство, работаю в ATS (Huntflow), провожу групповые интервью. Высшее образование — УрГЭУ, управление персоналом.',
    experienceText: '3 года',
    education: 'УрГЭУ — Управление персоналом',
    skills: [
      { name: 'Рекрутинг', kind: 'hard' },
      { name: 'Huntflow', kind: 'tool' },
      { name: 'Трудовое законодательство', kind: 'hard' },
      { name: 'Групповые интервью', kind: 'hard' },
    ],
    legacyMatchIdx: { hr: [0, 1, 2, 3, 4] },
    seedDecision: { vacancyCode: 'hr', verdict: 'approved', hrScore: 82 },
  },
  {
    key: 'egorov',
    fullName: 'Егоров Станислав Вячеславович',
    contacts: { emails: ['egorov@ural-locomotives.ru'], phones: ['+7 (343) 310-20-30'] },
    age: 39,
    sourceChannel: 'referral',
    resume:
      'Ведущий электромонтажник / мастер участка, 12 лет опыта. Допуск V группы, руковожу бригадой из 6 человек, читаю схемы любой сложности, обучаю новых сотрудников. Среднее профессиональное + курсы повышения квалификации.',
    experienceText: '12 лет',
    education: 'Среднее профессиональное + курсы повышения квалификации',
    skills: [
      { name: 'Допуск V группы', kind: 'hard' },
      { name: 'Руководство бригадой', kind: 'soft' },
      { name: 'Обучение персонала', kind: 'soft' },
      { name: 'Чтение сложных схем', kind: 'hard' },
    ],
    legacyMatchIdx: { electro: [0, 1, 2, 3, 4], lead: [1, 2] },
    seedDecision: { vacancyCode: 'electro', verdict: 'approved', hrScore: 92 },
  },
  {
    key: 'kravtsova',
    fullName: 'Кравцова Виктория Андреевна',
    contacts: { emails: ['kravtsova@ural-locomotives.ru'], phones: ['+7 (343) 311-21-31'] },
    age: 27,
    sourceChannel: 'referral',
    resume:
      'Инженер-конструктор, 5 лет опыта. Уверенно владею Компас-3D и SolidWorks, полный цикл разработки конструкторской документации, ЕСКД, нормоконтроль. Высокомотивированный специалист, нацеленный на результат. УрФУ, специальность «Конструирование».',
    experienceText: '5 лет',
    education: 'УрФУ — Конструирование',
    skills: [
      { name: 'Компас-3D', kind: 'tool' },
      { name: 'SolidWorks', kind: 'tool' },
      { name: 'ЕСКД', kind: 'hard' },
      { name: 'Нормоконтроль', kind: 'hard' },
    ],
    recruiterNote: 'На собеседовании путалась в деталях по своим проектам, не смогла объяснить решения из резюме',
    legacyMatchIdx: { designer: [0, 1, 2, 3, 4] },
    seedDecision: { vacancyCode: 'designer', verdict: 'hold', hrScore: 40 },
  },
  {
    key: 'bykov',
    fullName: 'Быков Роман Николаевич',
    contacts: { emails: ['bykov@ural-locomotives.ru'], phones: ['+7 (343) 312-22-32'] },
    age: 25,
    sourceChannel: 'walkin',
    resume:
      'Работал электромонтажником на нескольких объектах, преимущественно неофициально. Хорошо разбираюсь в инструменте, помогал с монтажными работами. Документов о прохождении обучения по электробезопасности в резюме нет.',
    experienceText: 'не указано формально (около 2 лет по факту)',
    education: 'не указано',
    skills: [
      { name: 'Электроинструмент', kind: 'hard' },
      { name: 'Практический монтаж', kind: 'hard' },
    ],
    recruiterNote: 'На практическом задании уверенно и быстро выполнил монтаж, показал реальные навыки выше ожиданий',
    legacyMatchIdx: { electro: [2, 3] },
    seedDecision: { vacancyCode: 'electro', verdict: 'rejected', hrScore: 55 },
  },
  {
    key: 'ganieva',
    fullName: 'Ганиева Зарина Тимуровна',
    contacts: { emails: ['ganieva@ural-locomotives.ru'], phones: ['+7 (343) 313-23-33'] },
    age: 29,
    sourceChannel: 'walkin',
    resume:
      'Инженер по качеству, 3 года. Знаю ГОСТ, ЕСКД, работаю с измерительным инструментом (штангенциркуль, микрометр) и с чертежами. Высшее техническое образование — ЮУрГУ, метрология и стандартизация.',
    experienceText: '3 года',
    education: 'ЮУрГУ — Метрология и стандартизация',
    skills: [
      { name: 'ГОСТ', kind: 'hard' },
      { name: 'Измерительный инструмент', kind: 'hard' },
      { name: 'Чтение чертежей', kind: 'hard' },
    ],
    legacyMatchIdx: { qc: [0, 1, 2, 3] },
    seedDecision: { vacancyCode: 'qc', verdict: 'approved', hrScore: 78 },
  },
  {
    key: 'polunin',
    fullName: 'Полунин Дмитрий Сергеевич',
    contacts: { emails: ['polunin@ural-locomotives.ru'], phones: ['+7 (343) 314-24-34'] },
    age: 33,
    sourceChannel: 'walkin',
    resume:
      'Инженер-технолог, 4 года опыта. Высшее техническое образование (специалитет). Читаю схемы средней сложности, знаю ЕСКД. С TechnologiCS и Спрут-ТП знаком поверхностно, управлением проектами не занимался. Легко нахожу общий язык.',
    experienceText: '4 года',
    education: 'Высшее техническое (специалитет)',
    skills: [
      { name: 'Чтение схем', kind: 'hard' },
      { name: 'ЕСКД', kind: 'hard' },
      { name: 'Базовые знания TechnologiCS', kind: 'tool' },
    ],
    recruiterNote: 'Средне ответил на вопросы по управлению проектами, база технических знаний в порядке',
    legacyMatchIdx: { lead: [0, 2, 4], tech: [0, 1] },
    seedDecision: { vacancyCode: 'lead', verdict: 'hold', hrScore: 52 },
  },
];
