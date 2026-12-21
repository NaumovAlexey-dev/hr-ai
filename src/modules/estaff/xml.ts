/**
 * Чтение файловой базы E-Staff.
 *
 * E-Staff 4.x хранит объекты как XML-файлы в каталоге `obj/<тип>/<id>.xml`. API у
 * базы нет, поэтому читаем файлы напрямую — так же, как это делают скрипты
 * исследования (`scripts/estaff_scan.py`), но на Node, чтобы в контейнере не
 * появлялся второй рантайм.
 *
 * Разбор без библиотек: формат простой (элементы и атрибуты, без смешанного
 * содержимого и пространств имён), поэтому регулярки здесь не компромисс, а
 * достаточный инструмент. Проверено на рабочих данных скриптами-предшественниками.
 */

/** Путь объекта: `obj/<тип>/<14 hex>/<2 hex>.xml` → тип и 16-символьный идентификатор. */
const OBJECT_PATH_RE = /^(?:obj|objects)[\\/]([^\\/]+)[\\/]([0-9a-fA-F]{14})[\\/]([0-9a-fA-F]{2})\.xml$/i;

const TAG_RE = /<(\/?)([\w.:-]+)((?:\s+[\w.:-]+\s*=\s*"[^"]*")*)\s*(\/?)>|([^<]+)/g;
const ATTR_RE = /\s+([\w.:-]+)\s*=\s*"([^"]*)"/g;
const ENCODING_RE = /encoding\s*=\s*["']([\w-]+)["']/i;

/** Тип объекта и идентификатор из относительного пути. */
export function parseObjectPath(relativePath: string): { type: string; id: string } | null {
  const match = OBJECT_PATH_RE.exec(relativePath.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (!match) return null;
  return { type: match[1]!, id: (match[2]! + match[3]!).toUpperCase() };
}

/**
 * Декодирует XML: E-Staff пишет в UTF-8, UTF-16 или windows-1251.
 * Определяем по BOM, затем по объявлению в заголовке.
 */
export function decodeXml(buffer: Buffer): string {
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8');
  }
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le');
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    // Node не умеет utf-16be напрямую: меняем порядок байт и читаем как le.
    const swapped = Buffer.from(buffer.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }

  const head = buffer.subarray(0, 200).toString('latin1');
  const declared = (ENCODING_RE.exec(head)?.[1] ?? 'utf-8').toLowerCase();
  if (declared === 'windows-1251' || declared === 'cp-1251' || declared === 'win-1251') {
    return decodeWindows1251(buffer);
  }
  if (declared === 'utf-16' || declared === 'utf-16le') return buffer.toString('utf16le');
  return buffer.toString('utf8');
}

/** Таблица cp1251 для символов 0x80–0xFF (в Node нет встроенного декодера). */
const CP1251_HIGH =
  'ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—™љ›њќћџ' +
  ' ЎўЈ¤Ґ¦§Ё©Є«¬­®Ї°±Ііґµ¶·ё№є»јЅѕї' +
  'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ' +
  'абвгдежзийклмнопрстуфхцчшщъыьэюя';

function decodeWindows1251(buffer: Buffer): string {
  let out = '';
  for (const byte of buffer) {
    out += byte < 0x80 ? String.fromCharCode(byte) : (CP1251_HIGH[byte - 0x80] ?? '?');
  }
  return out;
}

/**
 * Обходит XML и отдаёт пары «путь → значение».
 *
 * Путь повторяющихся элементов схлопывается: `person/skills/skill`. Атрибуты
 * получают суффикс `@имя`. Так же устроен обход в скриптах исследования, и на
 * нём проверена вся карта полей E-Staff.
 */
export function walkXml(xml: string, onField: (path: string, value: string) => void): void {
  const source = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^<\?[\s\S]*?\?>/, '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');

  const stack: string[] = [];
  for (const match of source.matchAll(TAG_RE)) {
    const [, closing, tag, attrs, selfClosing, text] = match;
    if (text !== undefined) {
      const trimmed = text.trim();
      if (trimmed && stack.length > 0) onField(stack.join('/'), trimmed);
      continue;
    }
    if (closing) {
      stack.pop();
      continue;
    }
    const path = [...stack, tag!];
    if (attrs) {
      for (const attr of attrs.matchAll(ATTR_RE)) {
        onField(`${path.join('/')}/@${attr[1]}`, attr[2]!);
      }
    }
    // Глубина ограничена: защита от повреждённого файла с незакрытыми тегами.
    if (!selfClosing && stack.length < 24) stack.push(tag!);
  }
}

/** Собирает плоскую карту «путь → значения» — удобно для извлечения полей. */
export function collectFields(xml: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  walkXml(xml, (path, value) => {
    const list = map.get(path);
    if (list) list.push(value);
    else map.set(path, [value]);
  });
  return map;
}

/** Первое значение по пути (или по списку путей-кандидатов). */
export function firstValue(fields: Map<string, string[]>, ...paths: string[]): string | null {
  for (const path of paths) {
    const value = fields.get(path)?.[0];
    if (value && value.trim().length > 0) return value.trim();
  }
  return null;
}

/** Все значения по пути. */
export function allValues(fields: Map<string, string[]>, ...paths: string[]): string[] {
  const out: string[] = [];
  for (const path of paths) {
    for (const value of fields.get(path) ?? []) {
      const trimmed = value.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

/** Разбирает дату E-Staff вида `2026-11-10`, `2026-11-10 12:30:00` или `2026-11-10T12:30`. */
export function parseEstaffDate(value: string | null): string | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  if (!hour) return `${year}-${month}-${day}`;
  return `${year}-${month}-${day}T${hour}:${minute}:${second ?? '00'}`;
}

/** Целое из значения или null. */
export function parseIntOrNull(value: string | null): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value.replace(/[^\d-]/g, ''), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Дробное из значения (запятая как десятичный разделитель тоже допустима). */
export function parseFloatOrNull(value: string | null): number | null {
  if (!value) return null;
  const normalized = value.replace(',', '.').replace(/[^\d.-]/g, '');
  const parsed = Number.parseFloat(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}
