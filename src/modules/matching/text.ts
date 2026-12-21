/**
 * Текстовый анализ: нормализация, токенизация, стемминг, словари синонимов и
 * извлечение структурированных фактов (опыт, образование, контакты, навыки).
 *
 * Почему свой, а не библиотека NLP: предметная область узкая (русскоязычные
 * технические резюме), нужна объяснимость каждого совпадения — HR должен видеть
 * цитату-подтверждение и метод сопоставления. Плюс нулевые зависимости,
 * предсказуемость и отсутствие сетевых вызовов в базовом сценарии.
 */

export const STOPWORDS = new Set([
  'и','для','в','на','с','от','до','по','или','а','что','как','это','при','без','из','у','о','не','к','за','под','над','же','бы','то','так','но','его','её','их','типа','либо',
  'опыт','знание','умение','навык','навыки','высшее','среднее','работа','работы','уровень','владение','уверенный','пользователь',
]);

/** Шаблонные обороты, характерные для сгенерированных/«водянистых» резюме. */
export const CLICHES: Array<{ pattern: string; weight: number; reason: string }> = [
  { pattern: 'высокомотивированный', weight: 16, reason: 'Шаблонная фраза-клише' },
  { pattern: 'стремлюсь к постоянному развитию', weight: 16, reason: 'Типовой оборот' },
  { pattern: 'коммуникабельный, ответственный', weight: 14, reason: 'Перечисление общих качеств без фактов' },
  { pattern: 'нацелен на результат', weight: 12, reason: 'Типовой оборот' },
  { pattern: 'нацеленность на результат', weight: 12, reason: 'Типовой оборот' },
  { pattern: 'легко обучаюсь', weight: 12, reason: 'Типовой оборот' },
  { pattern: 'быстро обучаюсь', weight: 12, reason: 'Типовой оборот' },
  { pattern: 'в совершенстве владею', weight: 12, reason: 'Оценочное клише без подтверждения' },
  { pattern: 'многозадачность', weight: 10, reason: 'Общее качество без конкретики' },
  { pattern: 'проактивный подход', weight: 12, reason: 'Типовой оборот' },
  { pattern: 'гибкий подход к решению задач', weight: 12, reason: 'Типовой оборот' },
  { pattern: 'всегда готов помочь', weight: 10, reason: 'Типовой оборот' },
  { pattern: 'командный игрок', weight: 10, reason: 'Клише' },
  { pattern: 'аналитический склад ума', weight: 10, reason: 'Клише' },
  { pattern: 'высокий уровень самоорганизации', weight: 12, reason: 'Типовой оборот' },
  { pattern: 'способность работать в условиях многозадачности', weight: 14, reason: 'Типовой оборот' },
  { pattern: 'ответственный, пунктуальный', weight: 12, reason: 'Перечисление общих качеств' },
  { pattern: 'стрессоустойчивость', weight: 10, reason: 'Клише' },
  { pattern: 'легко нахожу общий язык', weight: 10, reason: 'Типовой оборот' },
  { pattern: 'готов к обучению и развитию', weight: 12, reason: 'Типовой оборот' },
  { pattern: 'высокая работоспособность', weight: 10, reason: 'Клише' },
  { pattern: 'быстро адаптируюсь', weight: 10, reason: 'Клише' },
  { pattern: 'ориентирован на результат', weight: 12, reason: 'Типовой оборот' },
  { pattern: 'широкий кругозор', weight: 8, reason: 'Клише' },
  { pattern: 'системное мышление', weight: 8, reason: 'Клише' },
];

/**
 * Синонимы/варианты написания. Ключ — каноническая форма, значения — варианты,
 * которые должны считаться тем же самым. Словарь закрывает реальные расхождения
 * из резюме: «Компас-3Д» ↔ «Компас-3D», «1С» ↔ «1C», «ГОСТ» ↔ «стандарт».
 */
export const SYNONYMS: Record<string, string[]> = {
  'компас-3d': ['компас 3d', 'компас-3д', 'компас 3д', 'kompas', 'компас3d'],
  solidworks: ['солидворкс', 'solid works', 'sw'],
  autocad: ['автокад', 'auto cad'],
  technologics: ['technologi cs', 'технологикс'],
  'спрут-тп': ['спрут тп', 'спрут', 'sp rut'],
  '1с': ['1c', '1с:предприятие', '1с предприятие', '1с erp', '1с:erp'],
  ескд: ['ескд/естд', 'естд', 'стандарты ескд'],
  гост: ['госты', 'стандарты гост', 'гост р'],
  'ms excel': ['excel', 'эксель', 'microsoft excel'],
  'ms word': ['word', 'ворд'],
  'ms project': ['project', 'microsoft project'],
  'управление проектами': ['проектное управление', 'pm', 'управлял проектами', 'ведение проектов'],
  'чтение схем': ['чтение электрических схем', 'читаю схемы', 'чтение электросхем', 'работа со схемами', 'чтение чертежей и схем'],
  электротехника: ['основы электротехники', 'электротехнические знания', 'тоэ'],
  'высшее техническое': ['высшее техническое образование', 'инженерное образование', 'техническое высшее'],
  'среднее профессиональное': ['среднее специальное', 'спо', 'колледж', 'техникум'],
  'измерительный инструмент': ['штангенциркуль', 'микрометр', 'измерительные приборы', 'контрольно-измерительные'],
  'допуск по электробезопасности': ['группа по электробезопасности', 'допуск iii группы', 'допуск iv группы', 'допуск v группы', 'электробезопасность'],
  электромонтаж: ['монтаж силовых линий', 'монтажные работы', 'электромонтажные работы'],
  'трудовое законодательство': ['тк рф', 'знание тк', 'кадровое делопроизводство'],
  ats: ['huntflow', 'ats-системы', 'hr-системы', 'система подбора'],
  рекрутинг: ['подбор персонала', 'recruiting', 'полный цикл подбора'],
  нормоконтроль: ['нормо-контроль', 'проверка документации'],
  'конструкторская документация': ['кд', 'разработка документации', 'выпуск кд', 'конструкторская документация'],
  /* Доменные группы: резюме и вакансия называют одно и то же по-разному.
     Эти пары встречаются в реальных данных и без словаря дают ложные «не подтверждено». */
  'разработка техпроцессов': ['техпроцесс', 'технологический процесс', 'разработка технологических процессов', 'технология машиностроения'],
  'блочная кабельная аппаратура': ['кабельная аппаратура', 'блочная аппаратура', 'клеммные блоки', 'кабельные сборки'],
  'руководство проектами': ['управление проектной деятельностью', 'планирование проектов', 'вел проекты'],
  'работа с чертежами': ['работа с чертежами', 'чтение чертежей', 'чертежи', 'чертежная документация'],
  'измерительный контроль': ['измерительный контроль', 'штангенциркуль', 'микрометр', 'измерительный инструмент', 'контрольно-измерительные приборы'],
  'монтажные работы': ['монтаж оборудования', 'выполнял монтаж', 'монтажные операции'],
  'электроинструмент': ['электроинструмент', 'ручной и электроинструмент', 'инструмент', 'электрический инструмент'],
  'групповые интервью': ['групповые интервью', 'групповое интервью', 'проведение интервью', 'интервью'],
  'подбор персонала': ['полный цикл подбора', 'подбор кандидатов', 'найм персонала'],
  'работа в 1с erp': ['1с', 'erp', 'erp-системы', '1с:erp', 'sap'],
};

/** Обратный индекс: вариант → каноническая форма. */
const SYNONYM_LOOKUP: Map<string, string> = (() => {
  const map = new Map<string, string>();
  // Ключи и варианты проходят ту же нормализацию, что и текст (регистр, «ё»,
  // пунктуация): иначе вариант «ЕСКД/ЕСТД» из словаря не совпадёт с «ескд естд»
  // в нормализованном требовании, и требование потеряет синоним.
  const norm = (value: string): string =>
    value
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/[^a-zа-я0-9+\-#.\s]/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  // Порядок важен: сначала регистрируем все канонические формы, затем варианты.
  // Иначе вариант одного понятия («1с» в группе «работа в 1с erp») перезаписывал
  // каноническую форму другого («1с») и 1С перестанала сводиться с 1c.
  for (const canonical of Object.keys(SYNONYMS)) map.set(norm(canonical), norm(canonical));
  for (const [canonical, variants] of Object.entries(SYNONYMS)) {
    const canonicalNormalized = norm(canonical);
    for (const variant of variants) {
      const variantNormalized = norm(variant);
      if (map.has(variantNormalized)) continue;
      map.set(variantNormalized, canonicalNormalized);
    }
  }
  return map;
})();

/**
 * Канонизация одного токена для пословного сравнения.
 *
 * Синоним может разворачиваться в словосочетание («sap» → «работа в 1с erp»).
 * Для сравнения слов это непригодно: такой «терм» не совпадёт ни с одним словом
 * резюме, а на стороне резюме — наоборот, вытеснит само слово. Фразовые синонимы
 * обрабатываются отдельно, сравнением требования целиком, поэтому здесь
 * многословный результат отбрасывается и остаётся исходный токен.
 *
 * Функция обязана применяться с обеих сторон — к требованию и к резюме: иначе
 * получается асимметрия, из-за которой «SAP» в резюме перестаёт находиться.
 */
export function canonicalTerm(token: string): string {
  const canonical = canonicalize(token);
  return canonical.includes(' ') ? normalizeText(token) : canonical;
}

export function canonicalize(token: string): string {
  const normalized = normalizeText(token);
  return SYNONYM_LOOKUP.get(normalized) ?? normalized;
}

/** Приводит текст к сравнимому виду: нижний регистр, ё→е, единая пунктуация. */
export function normalizeText(input: string): string {
  return (input ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    // Точка НЕ входит в разрешённые символы: иначе «ЕСКД.» в конце предложения
    // превращается в другую «лексему», чем «ескд», и точное совпадение теряется.
    // Десятичные числа (3.5 года) в требованиях практически не встречаются, а
    // числовой стаж извлекается из исходного текста отдельной функцией.
    .replace(/[^a-zа-я0-9+\-#\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Стеммер русского языка — обрезка словоизменительных окончаний.
 *
 * Почему не полноценный Snowball: нужен предсказуемый и объяснимый результат
 * без словаря исключений, а задача узкая — свести «схемами» и «схем» к одной
 * основе при сопоставлении требований.
 *
 * Почему нужно выравнивание основ: значимые термины требования хранятся как
 * основы, и сравнение идёт «основа к основе». Поэтому после обрезки выполняется
 * нормализация конечного согласного (техническ → техничес) и снятие немых
 * окончаний прилагательных (высшее → высш) — иначе тождественные по смыслу
 * формы («техническое» в требовании и «техническое» в резюме) давали бы разные
 * основы, и сопоставление ломалось бы на ровном месте.
 */
const SOFT_SUFFIXES = ['иями', 'ями', 'ами', 'ией', 'иях', 'иям', 'ыми', 'ими', 'его', 'ому', 'ему', 'ых', 'их', 'ый', 'ий', 'ой', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ым', 'им', 'ем', 'ом', 'ах', 'ях', 'ов', 'ев', 'ей', 'ию', 'ия', 'ье', 'ья', 'ю', 'я', 'е', 'ы', 'и', 'а', 'о', 'у', 'ь'];
const FEMININE_HINTS = ['ая', 'яя', 'ия', 'ья', 'иями', 'ями', 'ами'];
const HARD_STEMS = new Set(['высшее', 'высшая', 'высший', 'среднее', 'средняя', 'средний', 'низшее']);

export function stem(word: string): string {
  let w = word;
  if (w.length <= 4) return w;
  if (HARD_STEMS.has(w)) {
    const base = w.replace(/(шее|шая|ший|нее|няя|ний|зшее)$/, '');
    if (base.length >= 3) return base.startsWith('средн') ? 'средн' : 'высш';
  }

  // Женский/средний род: «техническая» → «техническ» → дальше мужская форма.
  const feminine = FEMININE_HINTS.find((suffix) => w.endsWith(suffix) && w.length - suffix.length >= 3);
  if (feminine) w = w.slice(0, -feminine.length);

  const ordered = [...SOFT_SUFFIXES].sort((a, b) => b.length - a.length);
  for (const suffix of ordered) {
    if (w.endsWith(suffix) && w.length - suffix.length >= 3) {
      w = w.slice(0, -suffix.length);
      break;
    }
  }
  // Выравнивание конечного согласного: «техническ» и «техничес» — одна основа.
  if (w.endsWith('ск') && w.length > 4) w = w.slice(0, -1);
  return w;
}

/**
 * Приводит основу к «нормализованному» виду, снимая конечный согласный.
 *
 * Зачем: русская морфология даёт варианты основ одного слова
 * (электротехник/электротехника, навык/навыки, проект/проекты). Сравнение
 * «как есть» ломается на согласном на конце, поэтому и словарь доменных групп,
 * и тексты приводятся к одной форме. Для слов на гласную функция — тождество.
 */
export function normalizeStem(value: string): string {
  return value.replace(/[йцкнгшщзхфвпрлдбтмн]+$/, '');
}

export function tokenize(input: string): string[] {
  return normalizeText(input)
    .split(' ')
    .filter((t) => t.length >= 2);
}

/**
 * Признак «техническое обозначение»: латиница, цифра или символы `+ #`.
 *
 * Такие обозначения — названия технологий и продуктов (`SQL`, `1С`, `C++`,
 * `C#`, `SAP`, `Git`, `JS`) — короткие по природе. Отбраковка по длине выбивала
 * их из значимых слов требования, и предмет требования терялся целиком: «Опыт
 * работы с 1С» не мог подтвердиться, сколько бы раз «1С» ни встречалось в
 * резюме. Длина здесь не признак незначимости, а свойство записи.
 */
function isTechnicalToken(token: string): boolean {
  // Римская цифра — это значение, а не название технологии: «группа III и выше»
  // не должна требовать дословного «III» в резюме, если там «IV группа».
  if (/^[ivx]+$/i.test(token)) return false;
  return /[a-z]/i.test(token) || /\d/.test(token) || /[+#]/.test(token);
}

/**
 * Значимые слова требования: не стоп-слова, в стеммированном виде.
 *
 * Два правила, которые легко нарушить и трудно заметить:
 *
 * 1. **Длина не отбраковывает технические обозначения.** `SQL`, `1С`, `C#`
 *    короче четырёх символов, но именно они и есть предмет требования.
 * 2. **Стоп-слова не возвращаются.** Раньше при пустом результате брались все
 *    слова требования, включая «опыт», «знание», «владение». Они ничего не
 *    подтверждают, но попадают в знаменатель формулы покрытия — требование
 *    закрывалось наполовину при полном соответствии, а иногда и ложно
 *    подтверждалось по слову «опыт» из резюме.
 */
export function significantTerms(input: string): string[] {
  const raw = tokenize(input).filter(
    (token) => !STOPWORDS.has(token) && (token.length >= 4 || isTechnicalToken(token)),
  );
  if (raw.length === 0) return [];

  const terms = raw.map((token) => stem(canonicalTerm(token)));
  return [...new Set(terms)].filter((term) => term.length >= 2 && !STOPWORDS.has(term));
}

/**
 * Доменные группы: требование вакансии ↔ конкретные признаки в резюме.
 *
 * Зачем отдельная структура, а не словарь синонимов: требование вида
 * «Уверенный пользователь ПК» подтверждается упоминанием Excel/1С/AutoCAD, а
 * «Программы разработки техпроцессов» — названием конкретной САПР. Простое
 * сравнение слов здесь бессильно: общих лексем у требования и подтверждения нет
 * вовсе. Группа описывает, ЧТО именно в резюме закрывает требование, и два
 * способа проверки: точная подстрока (aliases) и регулярное выражение (patterns)
 * для конструкций вроде «от 5 лет» или «допуск … группы».
 *
 * Компоненты требования — стеммированные основы слов требования; если все они
 * присутствуют в тексте требования, группа считается применимой, а её «вес» —
 * это её доля в значимости требования.
 */
export interface DomainGroup {
  /** Устойчивый идентификатор для отладки и тестов. */
  id: string;
  /** Стеммированные основы слов требования, однозначно определяющие группу. */
  components: string[];
  /** Дословные (нормализованные) варианты в тексте резюме. */
  aliases: string[];
  /** Регулярные выражения для числовых и структурных конструкций. */
  patterns?: RegExp[];
  /** Вес группы при расчёте покрытия (по умолчанию 1). */
  weight?: number;
  /**
   * true — требование сформулировано как «A или B». Тогда подтверждение любого
   * из перечисленных средств закрывает требование целиком, и покрытие не должно
   * занижаться из-за того, что в резюме назван только один вариант.
   */
  alternatives?: boolean;
}

export const DOMAIN_GROUPS: DomainGroup[] = [
  {
    id: 'higher-education',
    components: ['высш', 'образован'],
    aliases: ['университет', 'урфу', 'уггу', 'мгту', 'юургу', 'ургэу', 'вуз', 'институт', 'высшее образование'],
    patterns: [/высшее\s+\S*\s*образование/],
  },
  {
    id: 'electrical-schemes',
    components: ['чтени', 'схем'],
    aliases: ['читаю схемы', 'чтение схем', 'чтение электрических схем', 'электрические схемы', 'электросхемы', 'схемы любой сложности', 'работа со схемами'],
    patterns: [/схем/],
  },
  {
    id: 'electrical-basics',
    components: ['электротехник'],
    aliases: ['электротехника', 'основы электротехники', 'тоэ', 'электротехнические знания'],
  },
  {
    id: 'process-development',
    components: ['техпроцесс'],
    aliases: ['спрут-тп', 'спрут', 'technologics', 'разработка техпроцессов', 'технологические процессы', 'разработка технологических процессов'],
  },
  {
    id: 'pc-skills',
    components: ['пользовател', 'пк'],
    aliases: ['ms excel', 'excel', 'ms word', 'word', '1с', '1c', 'autocad', 'solidworks', 'компас-3d', 'компас-3д', 'ms project', 'sap', 'erp', 'уверенный пользователь'],
    patterns: [/\bпк\b/, /персональн\w+\s+компьютер/],
  },
  {
    id: 'cable-equipment',
    components: ['кабельн', 'аппаратур'],
    aliases: ['кабельная аппаратура', 'блочная аппаратура', 'клеммные блоки', 'кабельные сборки', 'блочная кабельная аппаратура', 'шкафы управления'],
  },
  {
    id: 'cad-software',
    components: ['cad', 'или'],
    aliases: ['компас-3d', 'компас-3д', 'solidworks', 'солидворкс', 'autocad', 'автокад'],
    alternatives: true,
  },
  {
    id: 'electrical-safety-permit',
    components: ['допуск', 'электробезопасн'],
    aliases: ['группа по электробезопасности', 'допуск по электробезопасности'],
    patterns: [/допуск\w*\s+(?:по\s+электробезопасности\s*)?(?:[ivх]+|[1-5])\s*(?:групп|гр\.)?/i],
  },
  {
    id: 'education-level',
    components: ['магистратур'],
    aliases: ['магистратура', 'специалитет', 'бакалавриат', 'высшее образование', 'диплом', 'инженерное образование'],
  },
  {
    id: 'secondary-vocational-education',
    components: ['образован', 'средн'],
    aliases: ['среднее профессиональное', 'среднее специальное', 'колледж', 'техникум', 'спо', 'политехнический колледж'],
  },
  {
    id: 'experience-years',
    components: ['опыт'],
    aliases: [],
    patterns: [/(\d{1,2})\s*(?:год|года|лет)/i],
  },
  {
    id: 'norms-standards',
    components: ['ескд'],
    aliases: ['ескд', 'естд', 'ескд/естд'],
  },
  {
    id: 'gost-standards',
    components: ['стандарт', 'гост'],
    aliases: ['гост', 'госты', 'гост р', 'стандарты'],
  },
  {
    id: 'measuring-tools',
    components: ['измерительн', 'контрол'],
    aliases: ['штангенциркуль', 'микрометр', 'измерительный инструмент', 'измерительные приборы', 'контрольно-измерительные приборы'],
  },
  {
    id: 'drawings',
    components: ['чертеж'],
    aliases: ['чертежи', 'работа с чертежами', 'чертежная документация', 'чтение чертежей'],
  },
  {
    id: 'erp-systems',
    components: ['erp'],
    aliases: ['1с', '1c', 'erp', 'sap', '1с:erp', 'erp-системы'],
  },
  {
    id: 'experience-1yr',
    components: ['опыт', 'монтажн'],
    aliases: ['монтажные работы', 'электромонтажные работы', 'монтаж'],
    patterns: [/\d{1,2}\s*(?:год|года|лет)/i],
  },
  {
    id: 'hand-tools',
    components: ['инструмент'],
    aliases: ['электроинструмент', 'ручной инструмент', 'инструмент', 'набор инструмента'],
    // Не /инструмент/ без границ: подстрока находится внутри «машиностроении»,
    // что давало ложное подтверждение требования о владении инструментом.
    patterns: [/(?<![а-яё])(?:электро|пневмо|бензо|ручн\w*|слесарн\w*)?\s?инструмент/],
  },
  {
    id: 'recruiting',
    components: ['подбор', 'персонал'],
    aliases: ['подбор персонала', 'рекрутинг', 'полный цикл рекрутинга', 'полный цикл подбора', 'подбор кандидатов'],
  },
  {
    id: 'labor-law',
    components: ['трудов', 'законодательств'],
    aliases: ['трудовое законодательство', 'тк рф', 'знание тк'],
  },
  {
    id: 'ats',
    components: ['ats'],
    aliases: ['huntflow', 'ats', 'ats-системы', 'hr-системы'],
  },
  {
    id: 'group-interviews',
    components: ['группов', 'интервью'],
    aliases: ['групповые интервью', 'групповое интервью', 'провожу групповые интервью'],
  },
  {
    id: 'normcontrol',
    components: ['нормоконтрол'],
    aliases: ['нормоконтроль', 'нормо-контроль', 'нормализационный контроль'],
  },
  {
    id: 'project-management',
    components: ['управлени', 'проект'],
    aliases: ['управление проектами', 'управляю проектами', 'ведение проектов', 'руководство проектами', 'ms project'],
    patterns: [/управлен\w*\s+проект/],
  },
  {
    id: 'construction-docs',
    components: ['конструкторск', 'документац'],
    aliases: ['конструкторская документация', 'разработка документации', 'выпуск кд', 'разрабатываю конструкторскую документацию'],
  },
  {
    id: 'design-experience',
    components: ['разработки', 'документац'],
    aliases: ['конструкторская документация', 'разработка документации'],
  },
];

/**
 * Маркеры отрицания/частичного владения.
 *
 * Зачем: резюме часто прямо отрицает навык — «с управлением проектами не
 * занимался», «с TechnologiCS знаком поверхностно». Лексическое совпадение в
 * таком предложении даёт ложное подтверждение, и HR получает закрытое требование
 * там, где кандидат сам его не подтверждает. Поэтому найденное подтверждение
 * проверяется на попадание в окно отрицания вокруг цитаты.
 */
export const NEGATION_MARKERS: RegExp[] = [
  // В русском тексте \b в JavaScript НЕ работает (кириллица не считается
  // «словесным» символом), поэтому границы слов заданы явно через (^|[^а-яё])
  // и (?![а-яё]). Классическая ловушка: без этого «не указан» находилось
  // внутри «…занимался», и подтверждение по «ЕСКД» глушилось отрицанием из
  // другого предложения.
  /(?:^|[^а-яё])не\s+занимал(?:ся|ась)(?![а-яё])/i,
  /(?:^|[^а-яё])не\s+работал(?:а)?\s+(?:с|в|на)(?![а-яё])/i,
  /(?:^|[^а-яё])не\s+имею\s+опыт(?![а-яё])/i,
  /(?:^|[^а-яё])нет\s+опыта(?![а-яё])/i,
  /(?:^|[^а-яё])не\s+указан(?![а-яё])/i,
  /(?:^|[^а-яё])не\s+подтвержд(?![а-яё])/i,
  /(?:^|[^а-яё])не\s+упомянут(?![а-яё])/i,
  /знаком\w*\s+поверхностн/i,
  /поверхностн\w*\s+знани/i,
  /базов\w*\s+знани/i,
  /(?:^|[^а-яё])не\s+владею(?![а-яё])/i,
  /(?:^|[^а-яё])не\s+умею(?![а-яё])/i,
  /отсутству\w+/i,
  /(?:^|[^а-яё])без\s+опыта(?![а-яё])/i,
  // Неоконченное образование не закрывает требование о высшем образовании.
  /неоконченн/i,
  /незаконченн/i,
  /(?:^|[^а-яё])не\s+завершенн/i,
  /(?:^|[^а-яё])не\s+закончил/i,
  // Прямое отрицание владения документом/допуском.
  /документов?\s+[^.]{0,40}(?:нет|отсутству\w+)/i,
];


/**
 * Проверяет, задан ли компонент доменной группы в требовании.
 *
 * Простое равенство основ слишком хрупко: «Владение ручным и
 * электроинструментом» даёт основу «электроинструмент», а компонент группы —
 * «инструмент». Поэтому допускается совпадение по началу слова (в обе стороны)
 * при длине совпадающей части не менее 5 символов: этого достаточно, чтобы
 * свести «электроинструмент» и «инструмент», но не ловить короткие общие
 * окончания вроде «и»/«а».
 */
function componentPresent(component: string, requirementNormalized: string, tokens: string[]): boolean {
  // 1. Дословное вхождение — самый надёжный признак. Проверяется ПЕРВЫМ: для
  // коротких компонентов («пк», «1с») нормализация основы даёт пустую строку,
  // и проверка длины отсекала бы их до этой проверки.
  if (requirementNormalized.includes(component)) return true;

  const target = normalizeStem(component);
  if (target.length < 3) return false;

  return tokens.some((token) => {
    const normalized = normalizeStem(token);
    if (!normalized) return false;
    if (normalized === target) return true;

    // 2. Совпадение по ОБЩЕМУ НАЧАЛУ слова. Требования к длине и доле:
    //    - общее начало не короче 5 символов (отсекает случайные короткие основы);
    //    - общее начало составляет не менее 60% длины более длинного слова, то
    //      есть слова действительно однокоренные («инструмент» ⊂
    //      «электроинструмент», «пользовател» ⊂ «пользователь»), а не просто
    //      начинаются похоже («блочн» → 4 символа, отсекается по длине).
    let shared = '';
    const limit = Math.min(normalized.length, target.length);
    for (let i = 0; i < limit; i += 1) {
      if (normalized[i] !== target[i]) break;
      shared += normalized[i];
    }
    if (shared.length < 5) return false;
    const longerLength = Math.max(normalized.length, target.length);
    return shared.length / longerLength >= 0.6;
  });
}

/**
 * Проверяет, не отрицает ли текст резюме найденное подтверждение.
 *
 * Логика: в предложении/окне вокруг найденного фрагмента ищем маркеры
 * отрицания ИЛИ «слабого» владения. При обнаружении требование считается не
 * подтверждённым — консервативная позиция: лучше показать HR «требует
 * проверки», чем закрыть требование на основании отрицания.
 */
export function isNegated(evidence: string | null, fallbackNeedle: string, rawText: string): boolean {
  if (!rawText) return false;
  const normalized = normalizeText(rawText);
  const anchor = normalizeText(evidence ?? fallbackNeedle);
  let index = anchor ? normalized.indexOf(anchor) : -1;
  if (index === -1) {
    const probe = normalizeText(fallbackNeedle);
    index = probe ? normalized.indexOf(probe) : -1;
  }
  if (index === -1) return false;

  // Окно: маркер отрицания должен стоять рядом с самим подтверждением.
  // Исключение — образовательные понятия: «неоконченное высшее» может стоять
  // далеко от названия вуза («УГГУ — Технологические машины (неоконченное
  // высшее)»), поэтому для них окно шире. При этом окно всегда обрезается
  // границей предложения: отрицание из соседнего предложения не влияет.
  const educationContext = /образован|высш|диплом|специалитет|магистратур|бакалавр|колледж|техникум|вуз/.test(
    `${normalizeText(anchor)} ${normalizeText(fallbackNeedle)}`,
  );
  // Размер окна зависит от типа подтверждения:
  //  - образование: маркер «неоконченное высшее» может стоять далеко от
  //    названия вуза, поэтому окно широкое;
  //  - остальные понятия: окно узкое. Широкое окно давало ложные срабатывания —
  //    отрицание из соседнего пункта («…(неоконченное высшее). MS Excel, 1С,
  //    основы ПК») глушило подтверждение по «ПК», хотя относится к образованию.
  const lookback = educationContext ? 120 : 40;
  const lookahead = educationContext ? 90 : 35;
  const boundaries = ['.', '!', '?', ';'];
  let start = Math.max(0, index - lookback);
  for (let i = index - 1; i >= Math.max(0, index - lookback); i -= 1) {
    if (boundaries.includes(normalized[i])) {
      start = i + 1;
      break;
    }
  }
  let end = Math.min(normalized.length, index + anchor.length + lookahead);
  for (let i = index + anchor.length; i < Math.min(normalized.length, index + anchor.length + lookahead); i += 1) {
    if (boundaries.includes(normalized[i])) {
      end = i;
      break;
    }
  }
  const window = normalized.slice(start, end);
  return NEGATION_MARKERS.some((marker) => marker.test(window));
}

/**
 * Порог, при котором покрытие значимых слов требования считается «полным».
 *
 * Значение 0.6 выбрано по результатам прогона на демо-наборе: при 0.8 движок
 * терял подтверждения из коротких резюме («Компас-3Д» против «Компас-3D»,
 * «читаю схемы» против «чтение электрических схем»), при 0.5 начинались
 * ложные срабатывания на общих словах вроде «работа».
 */
export const PARTIAL_COVERAGE_THRESHOLD = 0.6;

/** Явные маркеры альтернативы в формулировке требования («A или B», «A либо B»). */
export const EXPLICIT_ALTERNATIVE_MARKERS: RegExp[] = [/(?:^|\s)или(?:\s|$)/i, /(?:^|\s)либо(?:\s|$)/i, /\//];

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export interface TextMatchEvidence {
  matched: boolean;
  method: 'phrase' | 'keyword' | 'stem' | 'synonym' | 'none';
  evidence: string | null;
  confidence: number;
  /** Доля значимых слов требования, найденных в тексте (0..1). */
  coverage: number;
}

/**
 * Основной алгоритм сопоставления требования с текстом резюме.
 *
 * Каскад от самого надёжного признака к самому слабому:
 *  1. phrase   — точная подстрока нормализованного требования (confidence 1.0);
 *  2. synonym  — канонические формы требования найдены целиком (0.9);
 *  3. stem     — все значимые основы требования присутствуют (0.8);
 *  4. keyword  — покрыто ≥60% значимых основ (0.6..0.75);
 *  5. none     — текст не подтверждает требование.
 *
 * Возвращается цитата-подтверждение (фрагмент исходного текста), чтобы решение
 * было объяснимым: HR видит, на основании чего система закрыла требование.
 */
export function matchRequirementInText(requirementText: string, rawText: string): TextMatchEvidence {
  const text = normalizeText(rawText);
  const normRequirement = normalizeText(requirementText);
  if (!text || !normRequirement) {
    return { matched: false, method: 'none', evidence: null, confidence: 0, coverage: 0 };
  }

  if (text.includes(normRequirement)) {
    return {
      matched: true,
      method: 'phrase',
      evidence: excerptAround(rawText, requirementText),
      confidence: 1,
      coverage: 1,
    };
  }

  const canonicalRequirement = canonicalize(normRequirement);
  if (canonicalRequirement !== normRequirement && text.includes(canonicalRequirement)) {
    return {
      matched: true,
      method: 'synonym',
      evidence: excerptAround(rawText, canonicalRequirement),
      confidence: 0.9,
      coverage: 1,
    };
  }

  const requirementTokens = tokenize(normRequirement);
  const canonicalTokens = requirementTokens.map(canonicalize);
  const textTokens = tokenize(text);
  const textCanonical = new Set(textTokens.map(canonicalTerm));
  const textStems = new Set(textTokens.map((t) => stem(canonicalTerm(t))));
  const textNormalized = new Set([...textStems].map(normalizeStem));

  const terms = significantTerms(requirementText);
  // Доменные группы определяются по ВСЕМ словам требования (без отбрасывания
  // стоп-слов): «Высшее техническое образование» содержит основу «высш», которая
  // для расчёта покрытия считается стоп-словом, но именно она задаёт группу.
  const requirementTokenList = tokenize(normRequirement).flatMap((token) => {
    const canonical = canonicalize(token);
    const base = stem(canonical);
    return [base, normalizeStem(base), canonical];
  });
  const requirementStems = new Set(requirementTokenList);
  const matchedStems = new Set<string>();
  let domainHits = 0;
  let domainEvidence: string | null = null;
  let alternativesHit = false;

  // Шаг 1: применимые доменные группы требования — самый информативный признак.
  // Группа применима, если в требовании присутствуют все её понятийные компоненты
  // (служебное «или» из определения группы исключаем: оно может случайно
  // появиться в тексте требования и ложно активировать группу).
  for (const group of DOMAIN_GROUPS) {
    const components = group.components.filter((component) => component !== 'или');
    const applicable = components.length > 0 && components.every((component) => componentPresent(component, normRequirement, requirementTokenList));
    if (!applicable) continue;
    // Группа «A или B» применяется, только если требование действительно
    // сформулировано как альтернатива. Иначе перечисление «Компас-3D, SolidWorks
    // и AutoCAD» ошибочно считалось бы закрытым одним инструментом.
    if (group.alternatives && !EXPLICIT_ALTERNATIVE_MARKERS.some((pattern) => pattern.test(normRequirement))) continue;
    const hit = findDomainEvidence(group, text, rawText);
    if (!hit) continue;
    domainHits += 1;
    if (group.alternatives) alternativesHit = true;
    domainEvidence = domainEvidence ?? hit.needle;
    for (const component of group.components) matchedStems.add(component);
    for (const token of tokenize(group.id)) matchedStems.add(stem(canonicalize(token)));
  }

  // Шаг 2: обычное лексическое совпадение по основам слов требования
  // (учитываются оба варианта основы — с конечным согласным и без него).
  for (const term of terms) {
    if (textStems.has(term) || textNormalized.has(normalizeStem(term))) matchedStems.add(term);
  }

  // Отсечение ложных подтверждений: если найденный фрагмент находится в
  // отрицающей конструкции или рядом отрицается само владение («знаком
  // поверхностно», «неоконченное высшее»), требование не считается закрытым.
  if (domainEvidence && isNegated(domainEvidence, domainEvidence, rawText)) {
    // Второй шанс: у требования может быть ещё несколько подтверждений
    // (например, «Компас-3D или SolidWorks»), и одно отрицаемое не должно
    // закрывать всё требование — проверяем остальные доменные группы ниже.
    domainEvidence = null;
    domainHits = 0;
    alternativesHit = false;
    for (const group of DOMAIN_GROUPS) {
      const components = group.components.filter((component) => component !== 'или');
      const applicable = components.length > 0 && components.every((component) => componentPresent(component, normRequirement, requirementTokenList));
      if (!applicable) continue;
      const hit = findDomainEvidence(group, text, rawText);
      if (!hit || isNegated(hit.needle, hit.needle, rawText)) continue;
      domainHits += 1;
      if (group.alternatives) alternativesHit = true;
      domainEvidence = domainEvidence ?? hit.needle;
    }
    if (!domainEvidence && matchedStems.size === 0) {
      return { matched: false, method: 'none', evidence: null, confidence: 0, coverage: 0 };
    }
  }

  // Покрытие: доля значимых основ требования, закрытых лексикой или доменной
  // группой. Числитель составной, поэтому в знаменателе учитываем и «слот»
  // доменной группы: иначе одно косвенное подтверждение (например, «УрФУ» для
  // требования о высшем образовании) давало бы 100% покрытия при трёх словах
  // в требовании. Сопоставленные основы при этом исключаются из знаменателя,
  // чтобы двойной учёт не завышал результат.
  const lexicalMatched = [...matchedStems].filter((stemValue) => terms.includes(stemValue)).length;
  const denominator = Math.max(1, terms.length - lexicalMatched + Math.max(1, domainHits));
  const baseCoverage = Math.min(1, (matchedStems.size + domainHits) / denominator);
  const coverage = alternativesHit ? 1 : baseCoverage;

  const canonicalHit = domainHits > 0 || canonicalTokens.some((t) => t.length >= 4 && textCanonical.has(t));

  // Порог «полного» покрытия. Частичное покрытие тоже учитывается, но с
  // пропорционально меньшим весом: движок не бинаризует решение, чтобы
  // короткие резюме не получали нулевой балл из-за формулировок.
  const saturated = coverage >= PARTIAL_COVERAGE_THRESHOLD;
  if (coverage > 0) {
    const anchor =
      domainEvidence ??
      terms.find((t) => textStems.has(t)) ??
      requirementTokens.find((t) => textCanonical.has(canonicalize(t))) ??
      requirementTokens[0];
    // Проверяем отрицание именно по якорю (слову-подтверждению), а не по
    // расширенной цитате с многоточиями: иначе окно захватывало соседние
    // предложения и отрицание из них закрывало валидное подтверждение.
    if (isNegated(anchor, anchor, rawText)) {
      return { matched: false, method: 'none', evidence: null, confidence: 0, coverage: 0 };
    }
    const method = saturated ? (canonicalHit ? 'synonym' : 'stem') : 'keyword';
    const confidence = clamp01(0.45 + (coverage / PARTIAL_COVERAGE_THRESHOLD) * 0.45);
    return {
      matched: true,
      method,
      evidence: excerptAround(rawText, anchor),
      confidence: Math.min(0.9, confidence),
      coverage,
    };
  }
  return { matched: false, method: 'none', evidence: null, confidence: 0, coverage };
}

/**
 * Ищет в тексте резюме подтверждение доменной группы: сначала числовые/структурные
 * конструкции (patterns), затем дословные варианты (aliases). Возвращает найденный
 * фрагмент — он используется как якорь цитаты в объяснении решения.
 */
export function findDomainEvidence(
  group: DomainGroup,
  normalizedText: string,
  rawText: string,
): { needle: string; matchedText: string } | null {
  for (const pattern of group.patterns ?? []) {
    const match = pattern.exec(normalizedText);
    if (match) return { needle: match[0], matchedText: match[0] };
  }
  for (const alias of group.aliases) {
    // Важно: алиас проходит ту же нормализацию, что и текст (регистр, «ё»,
    // пунктуация), иначе «Спрут-ТП» в словаре не найдётся в «спрут-тп».
    const needle = normalizeText(alias);
    if (!needle) continue;
    // Ищем алиас как отдельное слово/фразу. Поиск подстрокой давал ложные
    // срабатывания: «cad» находился внутри «компас-3d», «пк» — внутри «пкт».
    const padded = ` ${normalizedText} `;
    const needlePadded = ` ${needle} `;
    let position = padded.indexOf(needlePadded);
    if (position === -1 && needle.endsWith('-') === false) {
      // Разрешаем совпадение с границей слова и для фраз с дефисом/точкой.
      position = padded.indexOf(` ${needle}`);
      if (position !== -1) {
        const after = padded.charAt(position + needlePadded.length - 1);
        if (after && !/[\s.,;:()/]/.test(after)) position = -1;
      }
    }
    if (position !== -1) {
      return { needle, matchedText: excerptAround(rawText, alias) ?? alias };
    }
  }
  return null;
}

/** Текстовый фрагмент вокруг найденного якоря — цитата для объяснения решения. */
export function excerptAround(rawText: string, needle: string, radius = 90): string | null {
  const flat = rawText.replace(/\s+/g, ' ').trim();
  const normalizedFlat = normalizeText(flat);
  const normalizedNeedle = normalizeText(needle);
  if (!normalizedNeedle) return null;
  // Ищем по стеммированным основам, если прямое вхождение не найдено.
  let index = normalizedFlat.indexOf(normalizedNeedle);
  if (index === -1) {
    const stemNeedle = stem(normalizedNeedle);
    const words = normalizedFlat.split(' ');
    const wordIndex = words.findIndex((w) => stem(w) === stemNeedle);
    if (wordIndex === -1) return null;
    index = words.slice(0, wordIndex).join(' ').length;
  }
  const start = Math.max(0, index - radius / 2);
  const end = Math.min(normalizedFlat.length, index + normalizedNeedle.length + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < normalizedFlat.length ? '…' : '';
  return `${prefix}${normalizedFlat.slice(start, end).trim()}${suffix}`;
}

/* ------------------------------------------------------------------ */
/* Извлечение структурированных фактов                                 */
/* ------------------------------------------------------------------ */

const MONTHS_RU: Record<string, number> = {
  январ: 1, феврал: 2, март: 3, апрел: 4, ма: 5, июн: 6, июл: 7, август: 8, сентябр: 9, октябр: 10, ноябр: 11, декабр: 12,
};

const EDUCATION_LEVELS: Array<{ level: string; patterns: RegExp[] }> = [
  { level: 'высшее', patterns: [/высшее/i, /специалитет/i, /магистратур/i, /бакалавр/i, /вуз/i, /университет/i, /институт/i] },
  { level: 'неоконченное высшее', patterns: [/неоконченн/i, /незаконченн/i, /студент\s*\d/i, /обучение продолжается/i] },
  { level: 'среднее профессиональное', patterns: [/среднее\s+(профессиональное|специальное)/i, /колледж/i, /техникум/i, /спо\b/i] },
  { level: 'среднее', patterns: [/среднее\s+общее/i, /школа/i] },
];

/** Опыт: «3 года 11 мес», «8 лет», «опыт работы 5+ лет». */
export function extractExperienceYears(text: string): { years: number | null; text: string | null } {
  // Требуем явный контекст стажа: «опыт…», «стаж…» или падежная форма
  // «N лет/года/год» с месяцами. Без этого «5 разряда» или дата «2021 год»
  // превращались в «опыт 5 лет» и 2021 год соответственно.
  const patterns: RegExp[] = [
    /(?:опыт\w*|стаж\w*)[^0-9]{0,25}(\d{1,2})\s*(?:лет|года|год)\s*(\d{1,2})?\s*(?:мес\w*|месяц\w*)?/i,
    /(\d{1,2})\s*(?:лет|года|год)\s*(\d{1,2})\s*(?:мес\w*|месяц\w*)/i,
    /(\d{1,2})\s*(?:лет|года|год)\s+(?:опыт|стаж)/i,
    // Опыт часто указан просто как «8 лет» (в шапке резюме или в тексте вакансии).
    // Требуем, чтобы рядом не было единиц, не имеющих отношения к стажу:
    // «5 разряда», «III группы», «2 класса».
    // Отдельно исключаем ВОЗРАСТ: «Артём, 28 лет» — это не стаж. Признаки
    // возраста — возрастные слова рядом или стоящая вплотную дата рождения.
    /(?<![\d.,])(\d{1,2})\s*(?:лет|года|год)(?![а-яёa-z])(?![^.;\n]{0,18}(?:разряд|групп|класс|курс|категори))(?![^.;\n]{0,25}(?:возраст|родил|дата рожд|лет\s*$))/i,
  ];

  /**
   * Отбрасываем совпадения, где «N лет» на самом деле возраст.
   *
   * Позицию совпадения передаём явно: поиск через `indexOf` нашёл бы ПЕРВОЕ
   * вхождение фрагмента в тексте, а при повторе («28 лет… 12 лет») это разные
   * места — из-за этого настоящий стаж ошибочно помечался как возраст.
   */
  const looksLikeAge = (source: string, at: number, fragment: string): boolean => {
    const lower = source.toLowerCase();
    const around = lower.slice(Math.max(0, at - 40), Math.min(source.length, at + fragment.length + 40));
    // Дата рождения рядом: 12.05.1997 или 1997 г.р.
    if (/\d{1,2}[./-]\d{1,2}[./-](?:19|20)\d{2}/.test(around)) return true;
    if (/(?:19|20)\d{2}\s*г?\.?\s*р\.?/.test(around)) return true;
    // «28 лет» в самом начале строки анкеты, где обычно указывают возраст.
    const lineStart = source.lastIndexOf('\n', at) + 1;
    const before = source.slice(lineStart, at).trim();
    if (/^(?:возраст\s*:?|мне)?$/i.test(before)) return true;
    // Шапка резюме «ФИО, 28 лет»: перед числом стоит имя с заглавных букв и
    // запятая. Это возраст — стаж так не пишут.
    if (/^[А-ЯЁA-Z][а-яёa-z-]+(?:\s+[А-ЯЁA-Z][а-яёa-z-]+){1,3}\s*,\s*$/.test(before)) return true;
    // «Возраст: 41» — слово стоит непосредственно перед числом.
    if (/возраст\s*:?\s*$/i.test(before)) return true;
    return false;
  };
  for (const pattern of patterns) {
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    for (const match of text.matchAll(global)) {
      if (looksLikeAge(text, match.index ?? 0, match[0])) continue;
      const years = Number.parseInt(match[1], 10);
      const months = match[2] ? Number.parseInt(match[2], 10) : 0;
      if (!Number.isFinite(years) || years > 50) continue;
      return {
        years: Math.round((years + months / 12) * 10) / 10,
        text: match[0].trim(),
      };
    }
  }

  // Периоды работы: «2018–2023», «2019 — н.в.». Каждый период обрабатывается
  // независимо (раньше начало бралось от первого периода для всех), пересечения
  // не вычитаются — оценка намеренно консервативная и явно помечена как таковая.
  const periodPattern = /((?:19|20)\d{2})\s*[-–—]\s*((?:19|20)\d{2}|н\.?\s?в\.?|наст\w*|по\s+наст\w*)/gi;
  const currentYear = new Date().getFullYear();
  const periods = [...text.matchAll(periodPattern)];
  if (periods.length) {
    let total = 0;
    const labels: string[] = [];
    for (const period of periods) {
      const start = Number.parseInt(period[1], 10);
      const endRaw = period[2];
      const end = /н|наст|по/i.test(endRaw) ? currentYear : Number.parseInt(endRaw, 10);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        total += end - start;
        labels.push(`${start}–${end}`);
      }
    }
    if (total > 0) {
      return { years: Math.min(total, 45), text: labels.join('; ') };
    }
  }
  return { years: null, text: null };
}

export function extractEducationLevel(text: string): string | null {
  for (const { level, patterns } of EDUCATION_LEVELS) {
    if (patterns.some((p) => p.test(text))) return level;
  }
  return null;
}

export function extractContacts(text: string): { emails: string[]; phones: string[] } {
  const emails = [...new Set((text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? []).map((e) => e.toLowerCase()))];
  const phones = [
    ...new Set(
      (text.match(/(?:\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/g) ?? []).map((p) => p.replace(/\s+/g, ' ').trim()),
    ),
  ];
  return { emails, phones };
}

const CITY_HINTS = [
  'москва','санкт-петербург','екатеринбург','новосибирск','казань','челябинск','нижний новгород','самара','ростов-на-дону','уфа','красноярск','пермь','воронеж','волгоград','краснодар','саратов','тюмень','ижевск','барнаул','иркутск','хабаровск','ярославль','владимир','томск','оренбург','кемерово','рязань','набережные челны','астрахань','пенза','липецк','киров','тула','калининград','курск','севастополь','сочи','ставрополь','улан-удэ','тверь','магнитогорск','брянск','иваново','белгород','сургут','владивосток','архангельск','смоленск','курган','орёл','череповец','вологда','мурманск','тамбов','стерлитамак','грозный','якутск','кострома','петрозаводск','нижний тагил','йошкар-ола','новороссийск','химки','подольск','каменск-уральский','нижневартовск','сыктывкар','норильск','абакан','бийск','уссурийск','миасс','златоуст','первоуральск',
];

export function extractCities(text: string): string[] {
  const normalized = normalizeText(text);
  return CITY_HINTS.filter((city) => normalized.includes(city)).map((c) => c.replace(/(^|\s)\S/g, (s) => s.toUpperCase()));
}

/** Словарь инструментов/технологий для распознавания в свободном тексте. */
export const TOOL_DICTIONARY: string[] = [
  'SolidWorks','Компас-3D','Компас-3Д','AutoCAD','TechnologiCS','Спрут-ТП','1С','MS Excel','MS Word','MS Project','Huntflow','SAP','ERP','MathCAD','ANSYS','LabVIEW','MATLAB','Python','C++','Java','SQL','Git','Jira','Docker','Linux','Photoshop','Illustrator','Eplan','Altium Designer','Multisim','КОМПАС-Электрик',
];

export interface SkillExtraction {
  hardSkills: string[];
  softSkills: string[];
  tools: string[];
  languages: string[];
}

export function extractSkills(text: string, hardSkillDictionary: string[] = []): SkillExtraction {
  const normalized = normalizeText(text);
  const found = new Set<string>();

  const probe = (candidate: string): boolean => {
    const needle = normalizeText(candidate);
    if (!needle || needle.length < 2) return false;
    if (normalized.includes(needle)) return true;
    const canonical = canonicalize(needle);
    if (canonical !== needle && normalized.includes(canonical)) return true;
    // Сравнение по основам для многословных названий.
    const terms = significantTerms(candidate);
    if (terms.length === 0) return false;
    const textStems = new Set(tokenize(normalized).map((t) => stem(canonicalize(t))));
    return terms.every((t) => textStems.has(t));
  };

  for (const tool of TOOL_DICTIONARY) {
    if (probe(tool)) found.add(tool);
  }
  for (const skill of hardSkillDictionary) {
    if (probe(skill)) found.add(skill);
  }

  const softDictionary = [
    'Ответственность','Коммуникабельность','Обучаемость','Исполнительность','Аккуратность','Дисциплина','Внимательность','Наставничество','Лидерство','Управление проектами','Работа в команде','Стрессоустойчивость','Инициативность','Самостоятельность','Аналитическое мышление','Клиентоориентированность','Многозадачность','Пунктуальность',
  ];
  const softSkills = softDictionary.filter((s) => probe(s));

  const languages = [
    ['Английский', /английск|english/i],
    ['Немецкий', /немецк|deutsch|german/i],
    ['Китайский', /китайск|chinese/i],
    ['Французский', /французск|french/i],
  ]
    .filter(([, pattern]) => (pattern as RegExp).test(text))
    .map(([name]) => name as string);

  const tools = [...found].filter((f) => TOOL_DICTIONARY.includes(f));
  const hardSkills = [...found].filter((f) => !tools.includes(f));

  return { hardSkills, softSkills, tools, languages };
}

/** Извлечение ФИО: строка из 2–3 слов с заглавных букв, часто первая непустая строка. */
export function extractFullName(text: string): string | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 12);
  for (const line of lines) {
    if (/\d|@|телефон|резюме|curriculum/i.test(line)) continue;
    const words = line.split(/\s+/);
    if (words.length < 2 || words.length > 4) continue;
    const looksLikeName = words.every((w) => /^[А-ЯЁA-Z][а-яёa-z-]+$/.test(w.replace(/\./g, '')));
    if (looksLikeName && line.length <= 60) return line.replace(/\s+/g, ' ');
  }
  return null;
}

export interface ResumeSection {
  title: string;
  body: string;
}

const SECTION_PATTERNS: Array<{ key: string; pattern: RegExp }> = [
  { key: 'experience', pattern: /^(опыт работы|опыт|трудовая деятельность|места работы|work experience)/im },
  { key: 'education', pattern: /^(образование|education|обучение)/im },
  { key: 'skills', pattern: /^(навыки|ключевые навыки|профессиональные навыки|компетенции|skills)/im },
  { key: 'about', pattern: /^(о себе|дополнительно|summary|about)/im },
  { key: 'projects', pattern: /^(проекты|projects)/im },
  { key: 'languages', pattern: /^(языки|languages)/im },
];

/**
 * Разбиение текста резюме на секции. Нужно для двух задач:
 *  - парсеру: извлекать образование только из секции «Образование», а не из «О себе»;
 *  - объяснимости: показывать HR, из какой части резюме взято подтверждение.
 */
export function splitSections(text: string): ResumeSection[] {
  const lines = text.split(/\r?\n/);
  const marks: Array<{ index: number; key: string; title: string }> = [];
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.length > 60) return;
    for (const { key, pattern } of SECTION_PATTERNS) {
      if (pattern.test(trimmed)) {
        marks.push({ index, key, title: key });
        break;
      }
    }
  });
  if (marks.length === 0) return [{ title: 'full', body: text.trim() }];
  const sections: ResumeSection[] = [];
  if (marks[0].index > 0) {
    sections.push({ title: 'header', body: lines.slice(0, marks[0].index).join('\n').trim() });
  }
  marks.forEach((mark, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : lines.length;
    sections.push({ title: mark.title, body: lines.slice(mark.index, end).join('\n').trim() });
  });
  return sections.filter((s) => s.body);
}
