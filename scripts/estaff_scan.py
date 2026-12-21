#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
estaff-scan — сканер структуры файловой базы E-Staff (встроенная СУБД платформы SP-XML).

Задача: снять «слепок» структуры каталога data_rcr и сохранить его в компактный JSON,
который можно передать разработчику, НЕ передавая саму базу и персональные данные.

Что делает:
  · инвентаризация: объектная модель (obj/ или objects/), типы объектов, объёмы, индексы;
  · схема: по выборке объектов каждого типа собирает пути полей, атрибуты, типы значений,
    число уникальных значений и максимальную длину (без самих значений);
  · связи: находит поля со значениями-идентификаторами (16 hex) и по путям объектов
    определяет, на какой тип объекта они ссылаются;
  · вложения: ищет бинарные файлы (pdf/docx/jpg…), считает объём, имена хеширует;
  · диагностика: пустые файлы, ошибки разбора, base64/HTML в полях, соседние базы.

Безопасность:
  · работает ТОЛЬКО на чтение, ничего не пишет в сканируемый каталог;
  · по умолчанию не выводит значения полей (только имена и типы) — ПДн не утекают;
  · отчёт пишется в текущий каталог, путь внутрь базы запрещён.

Совместимость: Python 3.8+, только стандартная библиотека, один файл.

Примеры:
  python3 estaff_scan.py /path/to/copy/data_rcr
  python3 estaff_scan.py "D:\\estaff-copy\\data_rcr" --out=estaff-scan.json
  python3 estaff_scan.py /path/data_rcr --max-objects=500 --with-values
  python3 estaff_scan.py /path/data_rcr --no-read          # только инвентаризация
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from typing import Callable, Dict, Iterable, List, Optional, Set

TOOL = "estaff-scan"
TOOL_VERSION = "1.0.0"

BINARY_EXT = {
    ".pdf", ".doc", ".docx", ".rtf", ".odt", ".xls", ".xlsx", ".ppt", ".pptx",
    ".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tif", ".tiff", ".webp",
    ".zip", ".rar", ".7z", ".gz", ".tar", ".eml", ".msg", ".db", ".sqlite", ".bak",
}

HEX16 = re.compile(r"^(?:0x)?[0-9a-fA-F]{16}$")
OBJ_PATH = re.compile(r"^(?:obj|objects)[\\/]([^\\/]+)[\\/]([0-9a-fA-F]{14})[\\/]([0-9a-fA-F]{2})\.xml$", re.IGNORECASE)
OBJ_PATH_18 = re.compile(r"^(?:obj|objects)[\\/]([^\\/]+)[\\/]([0-9a-fA-F]{16})[\\/]([0-9a-fA-F]{2})\.xml$", re.IGNORECASE)
TAG_RE = re.compile(r'<(\/?)([\w.:-]+)((?:\s+[\w.:-]+\s*=\s*"[^"]*")*)\s*(\/?)>|([^<]+)')
ATTR_RE = re.compile(r'\s+([\w.:-]+)\s*=\s*"([^"]*)"')
SAFE_SEGMENT = re.compile(r"^[\w .@()-]+$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?")
GUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-")
INT_RE = re.compile(r"^-?\d+$")
DECIMAL_RE = re.compile(r"^-?\d+[.,]\d+$")
TRUE_RE = re.compile(r"^(true|false|да|нет)$", re.IGNORECASE)
B64_RE = re.compile(r"^[A-Za-z0-9+/=\r\n]{200,}$")
HTML_RE = re.compile(r"^<[a-z!][\s\S]*>", re.IGNORECASE)
ENC_RE = re.compile(r"""encoding\s*=\s*["']([\w-]+)["']""", re.IGNORECASE)


# ─────────────────────────── аргументы ───────────────────────────

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog=f"{TOOL}.py",
        description=f"{TOOL} {TOOL_VERSION} — сканер структуры базы E-Staff (data_rcr). "
                    "Только чтение, значения полей по умолчанию не выгружаются.",
        epilog="Пример: python3 estaff_scan.py D:\\estaff-copy\\data_rcr --out=estaff-scan.json",
        add_help=True,
    )
    p.add_argument("input", help="путь к data_rcr или к каталогу EStaff_Server")
    p.add_argument("--out", default="estaff-scan.json",
                   help="куда сохранить JSON (по умолчанию estaff-scan.json в текущем каталоге)")
    p.add_argument("--max-objects", type=int, default=200,
                   help="сколько объектов каждого типа разбирать для схемы (по умолчанию 200)")
    p.add_argument("--max-files", type=int, default=500_000,
                   help="предохранитель на общее число файлов (по умолчанию 500000)")
    p.add_argument("--max-fields", type=int, default=300,
                   help="предел числа полей в отчёте на тип объекта (по умолчанию 300)")
    p.add_argument("--with-values", action="store_true",
                   help="добавить примеры значений в отчёт (ПЕРСОНАЛЬНЫЕ ДАННЫЕ! по умолчанию выкл.)")
    p.add_argument("--no-read", action="store_true",
                   help="только инвентаризация, без чтения XML-содержимого")
    return p


# ─────────────────────────── утилиты ───────────────────────────

def mb(value: int) -> str:
    return f"{value / 1024 / 1024:.1f} МБ"


def digest(value: str, size: int = 10) -> str:
    return hashlib.sha256(str(value).encode("utf-8")).hexdigest()[:size]


def is_dir(path: str) -> bool:
    try:
        return os.path.isdir(path)
    except OSError:
        return False


def is_xml(name: str) -> bool:
    return name.lower().endswith(".xml")


def resolve_db_dir(raw: str) -> str:
    """Принимает data_rcr, каталог сервера или сам каталог с obj/."""
    absolute = os.path.abspath(raw)
    probes = [absolute, os.path.join(absolute, "data_rcr"),
              os.path.join(absolute, "EStaff_Server", "data_rcr")]
    for probe in probes:
        if not is_dir(probe):
            continue
        if is_dir(os.path.join(probe, "obj")) or is_dir(os.path.join(probe, "objects")):
            return probe
        if os.path.basename(probe) == "data_rcr":
            return probe
    raise RuntimeError(
        f"Не похоже на базу E-Staff: {absolute}\n"
        "Нет ни obj/, ни objects/, ни data_rcr внутри."
    )


def decode_xml(buf: bytes) -> str:
    """XML в E-Staff может быть в UTF-8 / UTF-16 / windows-1251 — определяем по BOM и объявлению."""
    if buf[:3] == b"\xef\xbb\xbf":
        return buf[3:].decode("utf-8", errors="replace")
    if buf[:2] == b"\xff\xfe":
        return buf[2:].decode("utf-16-le", errors="replace")
    if buf[:2] == b"\xfe\xff":
        return buf[2:].decode("utf-16-be", errors="replace")
    head = buf[:200].decode("latin-1", errors="replace")
    match = ENC_RE.search(head)
    label = (match.group(1) if match else "utf-8").lower()
    aliases = {
        "windows-1251": "cp1251", "cp-1251": "cp1251", "win-1251": "cp1251",
        "utf-8": "utf-8", "utf8": "utf-8", "us-ascii": "ascii", "ascii": "ascii",
    }
    codec = aliases.get(label, label)
    try:
        return buf.decode(codec, errors="replace")
    except LookupError:
        return buf.decode("utf-8", errors="replace")


def kind_of(raw: str) -> str:
    value = raw.strip()
    if not value:
        return "empty"
    if INT_RE.match(value):
        return "int"
    if DECIMAL_RE.match(value):
        return "decimal"
    if DATE_RE.match(value):
        return "date"
    if GUID_RE.match(value):
        return "guid"
    if value.startswith("0x") and re.fullmatch(r"0x[0-9a-fA-F]{8,}", value):
        return "hexid"
    if re.fullmatch(r"[0-9a-fA-F]{16}", value):
        return "hexid"
    if TRUE_RE.match(value):
        return "bool"
    if B64_RE.match(value):
        return "base64?"
    if HTML_RE.search(value):
        return "html?"
    return "str" if len(value) <= 60 else f"str[{len(value)}]"


def id_from_object_path(rel: str) -> Optional[tuple]:
    """Идентификаторы объектов в путях: obj/<тип>/<14 hex>/<2 hex>.xml → 16 hex."""
    match = OBJ_PATH.match(rel)
    if match:
        return match.group(1), (match.group(2) + match.group(3)).upper()
    match = OBJ_PATH_18.match(rel)
    if match:
        return match.group(1), (match.group(2) + match.group(3)).upper()
    return None


# ─────────────────── разбор XML в поля (без зависимостей) ───────────────────

def walk_xml(xml: str, on_field: Callable[[str, str], None]) -> None:
    """
    Вызывает on_field(путь, значение) для каждого текстового значения и атрибута.
    Путь строится как "person/skills/skill" (повторяющиеся элементы схлопываются).
    """
    src = re.sub(r"<!--[\s\S]*?-->", "", xml)
    src = re.sub(r"^<\?[\s\S]*?\?>", "", src)
    src = re.sub(r"<!\[CDATA\[([\s\S]*?)\]\]>", r"\1", src)

    stack: List[str] = []
    for match in TAG_RE.finditer(src):
        closing, tag, attrs, self_close, text = match.groups()
        if text is not None:
            stripped = text.strip()
            if stripped and stack:
                on_field("/".join(stack), stripped)
            continue
        if closing:
            if stack:
                stack.pop()
            continue
        path = stack + [tag]
        if attrs:
            for attr in ATTR_RE.finditer(attrs):
                on_field(f"{'/'.join(path)}/@{attr.group(1)}", attr.group(2))
        if not self_close and len(stack) < 24:
            stack.append(tag)


# ─────────────────────────── сбор статистики ───────────────────────────

# Обычные классы, без @dataclass: сканер часто загружают из ноутбука через importlib,
# а dataclasses в таком режиме падают (им нужен модуль, зарегистрированный в sys.modules).

class FieldInfo:
    __slots__ = ("count", "kinds", "distinct", "max_len", "values")

    def __init__(self) -> None:
        self.count = 0
        self.kinds: Dict[str, int] = {}
        self.distinct: Set[str] = set()
        self.max_len = 0
        self.values: List[str] = []


class RelInfo:
    __slots__ = ("ids", "matches")

    def __init__(self) -> None:
        self.ids: Set[str] = set()
        self.matches = 0


class TypeStats:
    __slots__ = ("type", "files", "bytes", "fields", "relations",
                 "parsed", "planned", "parse_errors", "empty")

    def __init__(self, type_name: str) -> None:
        self.type = type_name
        self.files = 0
        self.bytes = 0
        self.fields: Dict[str, FieldInfo] = {}
        self.relations: Dict[str, Dict[str, RelInfo]] = {}
        self.parsed = 0
        self.planned = 0
        self.parse_errors = 0
        self.empty = 0


def merge_object(stats: TypeStats, local_fields: Dict[str, FieldInfo],
                 local_rels: Dict[str, Dict[str, RelInfo]], opts) -> None:
    stats.parsed += 1
    for path, info in local_fields.items():
        target = stats.fields.get(path)
        if target is None:
            if len(stats.fields) >= opts.max_fields:
                continue
            target = FieldInfo()
            stats.fields[path] = target
        target.count += 1
        for kind in info.kinds:
            target.kinds[kind] = target.kinds.get(kind, 0) + info.kinds[kind]
        target.max_len = max(target.max_len, info.max_len)
        if len(target.distinct) < 1000:
            for value in info.distinct:
                target.distinct.add(value)
        if opts.with_values:
            for value in info.values:
                if len(target.values) < 3 and value not in target.values:
                    target.values.append(value[:80])

    for path, targets in local_rels.items():
        bucket = stats.relations.get(path)
        if bucket is None:
            if len(stats.relations) >= 40:
                continue
            bucket = {}
            stats.relations[path] = bucket
        for target_type, info in targets.items():
            agg = bucket.get(target_type)
            if agg is None:
                agg = RelInfo()
                bucket[target_type] = agg
            agg.matches += info.matches
            if len(agg.ids) < 500:
                agg.ids.update(info.ids)


def analyse_object(xml: str, id_map: Dict[str, str], opts):
    local_fields: Dict[str, FieldInfo] = {}
    local_rels: Dict[str, Dict[str, RelInfo]] = {}

    def on_field(path: str, value: str) -> None:
        kind = kind_of(value)
        info = local_fields.get(path)
        if info is None:
            info = FieldInfo()
            local_fields[path] = info
        # В пределах одного объекта тип значения учитывается один раз:
        # kinds в отчёте — «в скольких объектах поле имело такой тип».
        info.kinds[kind] = 1
        info.max_len = max(info.max_len, len(value.strip()))
        stripped = value.strip()
        if len(info.distinct) < 50:
            info.distinct.add(stripped)
        if opts.with_values and len(info.values) < 3:
            info.values.append(stripped)

        if id_map and HEX16.match(stripped) and not path.endswith("/@id"):
            hex_id = re.sub(r"^0x", "", stripped, flags=re.IGNORECASE).upper()
            target_type = id_map.get(hex_id)
            if target_type:
                targets = local_rels.get(path)
                if targets is None:
                    targets = {}
                    local_rels[path] = targets
                rel = targets.get(target_type)
                if rel is None:
                    rel = RelInfo()
                    targets[target_type] = rel
                rel.matches += 1
                if len(rel.ids) < 50:
                    rel.ids.add(hex_id)

    walk_xml(xml, on_field)
    return local_fields, local_rels


# ─────────────────────────── основной проход ───────────────────────────

def main(argv: Optional[List[str]] = None) -> int:
    opts = build_parser().parse_args(argv)

    db_dir = resolve_db_dir(opts.input)
    out_path = os.path.abspath(opts.out)
    if out_path == os.path.abspath(db_dir) or out_path.startswith(os.path.abspath(db_dir) + os.sep):
        print("\nОшибка: отчёт нельзя писать внутрь сканируемой базы — выберите другой --out.\n",
              file=sys.stderr)
        return 1

    warnings: List[str] = []

    top = sorted(os.scandir(db_dir), key=lambda e: e.name)
    top_dirs = [e.name for e in top if e.is_dir()]
    top_files = [e.name for e in top if e.is_file()]
    top_dirs.sort()
    top_files.sort()

    new_model = "obj" in top_dirs
    old_model = "objects" in top_dirs
    if new_model and old_model:
        warnings.append("В каталоге одновременно obj/ и objects/ — вероятно, следы миграции; "
                        "стоит разобраться, что актуально.")
    if not new_model and not old_model:
        warnings.append("Не найдены ни obj/, ни objects/ — структура не похожа на базу SP-XML.")
    if old_model and not new_model:
        warnings.append("Старая объектная модель (E-Staff < 4.0): типы объектов в путях не "
                        "различаются, схему придётся выводить из содержимого.")

    # соседние базы (data_local, trash) — вне data_rcr
    siblings: List[str] = []
    parent = os.path.dirname(db_dir.rstrip(os.sep)) or db_dir
    try:
        siblings = sorted(e.name for e in os.scandir(parent) if e.is_dir() and e.name != os.path.basename(db_dir))
    except OSError:
        pass

    types: Dict[str, TypeStats] = {}
    id_map: Dict[str, str] = {}
    extensions: Dict[str, int] = {}
    attachments = {"count": 0, "bytes": 0, "byExt": {}, "samples": []}
    static_docs: List[dict] = []
    static_total = 0
    derived = {
        "catalogsDir": "secondary" if new_model else ("catalogs" if old_model else None),
        "catalogFiles": 0, "catalogBytes": 0, "fulltextFiles": 0, "fulltextBytes": 0,
    }

    total_files = 0
    total_bytes = 0
    xml_read = 0
    truncated = False
    empty_files = 0
    pending: List[dict] = []  # объекты, отложенные до полной карты ID

    def handle_file(abs_path: str, rel: str) -> None:
        nonlocal total_files, total_bytes, empty_files, static_total, xml_read

        try:
            size = os.path.getsize(abs_path)
        except OSError:
            return
        total_files += 1
        total_bytes += size
        if size == 0:
            empty_files += 1

        name = os.path.basename(rel)
        ext = os.path.splitext(name)[1].lower() or "(без расширения)"
        extensions[ext] = extensions.get(ext, 0) + 1

        segments = rel.split(os.sep)
        head = segments[0]

        if head == derived["catalogsDir"]:
            derived["catalogFiles"] += 1
            derived["catalogBytes"] += size
            return
        if head in ("ft", "ft2"):
            derived["fulltextFiles"] += 1
            derived["fulltextBytes"] += size
            return

        if ext in BINARY_EXT:
            attachments["count"] += 1
            attachments["bytes"] += size
            attachments["byExt"][ext] = attachments["byExt"].get(ext, 0) + 1
            if len(attachments["samples"]) < 25:
                dir_part = "/".join(
                    seg if SAFE_SEGMENT.match(seg) else f"<{digest(seg, 8)}>"
                    for seg in segments[:-1]
                )
                attachments["samples"].append({
                    "dir": dir_part,
                    "nameHash": digest(name, 12),
                    "ext": ext,
                    "bytes": size,
                })
            return

        if head == "static" or (not new_model and not old_model):
            static_total += 1
            if len(static_docs) < 500:
                safe_segments = []
                for index, seg in enumerate(segments):
                    last = index == len(segments) - 1
                    if last:
                        safe_segments.append(digest(seg, 10) + os.path.splitext(seg)[1])
                    elif not SAFE_SEGMENT.match(seg):
                        safe_segments.append(f"<{digest(seg, 8)}>")
                    else:
                        safe_segments.append(seg)
                static_docs.append({
                    "path": "/".join(safe_segments),
                    "bytes": size,
                    "xml": is_xml(name),
                })
            return

        if head in ("obj", "objects"):
            id_info = id_from_object_path(rel)
            if head == "obj":
                type_name = (name[:-4] if is_xml(name) else name) if segments[1:2] == ["xml"] else \
                    (segments[1] if len(segments) > 1 else "unknown")
            else:
                type_name = "objects"

            if id_info and id_info[1] not in id_map:
                id_map[id_info[1]] = type_name

            stats = types.get(type_name)
            if stats is None:
                stats = TypeStats(type_name)
                types[type_name] = stats
            stats.files += 1
            stats.bytes += size

            if not is_xml(name) or opts.no_read:
                return
            # Разбор откладываем: карта идентификаторов должна собраться по всем типам,
            # иначе ссылки на объекты, лежащие «позже» по алфавиту, не распознаются.
            if stats.planned >= opts.max_objects:
                return
            stats.planned += 1
            pending.append({"abs": abs_path, "stats": stats})

    def walk(directory: str, rel_base: str) -> None:
        nonlocal truncated
        if total_files >= opts.max_files:
            truncated = True
            return
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            return
        for entry in entries:
            if total_files >= opts.max_files:
                truncated = True
                return
            rel = f"{rel_base}{os.sep}{entry.name}" if rel_base else entry.name
            try:
                if entry.is_dir():
                    walk(entry.path, rel)
                elif entry.is_file():
                    handle_file(entry.path, rel)
            except OSError:
                continue

    started = datetime.now(timezone.utc)
    walk(db_dir, "")

    # Второй проход: разбор XML уже с полной картой идентификаторов.
    for item in pending:
        try:
            with open(item["abs"], "rb") as handle:
                buf = handle.read()
        except OSError:
            item["stats"].parse_errors += 1
            continue
        xml = decode_xml(buf)
        if not xml.strip():
            item["stats"].empty += 1
            continue
        local_fields, local_rels = analyse_object(xml, id_map, opts)
        merge_object(item["stats"], local_fields, local_rels, opts)
        xml_read += 1

    if truncated:
        warnings.append(f"Обход прерван предохранителем --max-files={opts.max_files}: "
                        "в отчёте не всё.")
    if empty_files:
        warnings.append(f"Пустых файлов: {empty_files} — стоит проверить, не оборвалась ли запись.")
    if not attachments["count"]:
        warnings.append("Файлов-вложений не найдено: резюме/фото, вероятно, лежат внутри XML "
                        "(base64) или в отдельном хранилище.")

    object_types = []
    for stats in types.values():
        fields = []
        for path, info in stats.fields.items():
            kinds = dict(sorted(info.kinds.items(), key=lambda kv: -kv[1]))
            entry = {
                "path": path,
                "count": info.count,
                "kinds": kinds,
                "distinct": ">=1000" if len(info.distinct) >= 1000 else len(info.distinct),
                "maxLen": info.max_len,
            }
            if opts.with_values and info.values:
                entry["values"] = info.values
            fields.append(entry)
        fields.sort(key=lambda f: (-f["count"], f["path"]))

        relations = []
        for path in sorted(stats.relations):
            targets = []
            for target_type, info in sorted(stats.relations[path].items(),
                                             key=lambda kv: -kv[1].matches):
                target = {
                    "type": target_type,
                    "matches": info.matches,
                    "distinctTargets": len(info.ids),
                }
                if opts.with_values:
                    target["sampleIds"] = list(info.ids)[:3]
                targets.append(target)
            relations.append({"path": path, "targets": targets})

        layout = ("сгруппировано в obj/xml" if stats.type == "xml"
                  else "старая модель (objects/)" if stats.type == "objects"
                  else "объект = отдельный файл")
        entry = {
            "type": stats.type,
            "files": stats.files,
            "bytes": stats.bytes,
            "layout": layout,
            "parsed": stats.parsed,
        }
        if stats.files > stats.parsed:
            entry["sampled"] = f"{stats.parsed} из {stats.files}"
        if stats.parse_errors:
            entry["parseErrors"] = stats.parse_errors
        entry["fields"] = fields
        entry["relations"] = relations
        object_types.append(entry)

    object_types.sort(key=lambda t: -t["files"])

    embedded = [
        f"{t['type']}: {f['path']}"
        for t in object_types
        for f in t["fields"]
        if "base64?" in f["kinds"] or "html?" in f["kinds"]
    ]
    if embedded:
        warnings.append(f"Похоже на встроенные бинарные/HTML данные: {len(embedded)} полей "
                        '(см. kinds "base64?"/"html?").')

    report = {
        "tool": TOOL,
        "toolVersion": TOOL_VERSION,
        "generatedAt": started.isoformat(timespec="seconds").replace("+00:00", "Z"),
        "env": {
            "python": sys.version.split()[0],
            "platform": sys.platform,
            "elapsedMs": int((datetime.now(timezone.utc) - started).total_seconds() * 1000),
        },
        "source": {
            "rootName": os.path.basename(db_dir.rstrip(os.sep)),
            "pathHash": digest(db_dir, 12),
            "objectModel": ("смешанная (obj + objects)" if new_model and old_model
                            else "новая (obj/)" if new_model
                            else "старая (objects/)" if old_model
                            else "не распознана"),
        },
        "topLevel": {"dirs": top_dirs, "files": top_files, "siblings": siblings},
        "totals": {"files": total_files, "bytes": total_bytes,
                   "xmlParsed": xml_read, "truncated": truncated},
        "derived": derived,
        "extensions": dict(sorted(extensions.items(), key=lambda kv: -kv[1])),
        "attachments": attachments,
        "staticDocs": {"count": static_total, "samples": static_docs},
        "objectTypes": object_types,
        "warnings": warnings,
        "notes": [
            "secondary/*.xdb и ft/ — производные индексы; для выгрузки данных их можно "
            "игнорировать: источник истины лежит в объектных XML.",
            "Имена файлов и пути в этом отчёте хешированы или обезличены; значения полей "
            "по умолчанию не выгружаются.",
            "Формат базы — внутренний формат платформы Datex SP-XML; структура может "
            "отличаться между версиями E-Staff.",
        ],
    }

    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
        handle.write("\n")

    top_types = object_types[:15]
    print(f"\n{TOOL} {TOOL_VERSION}")
    print(f"База:             {db_dir}")
    print(f"Объектная модель: {report['source']['objectModel']}")
    print(f"Файлов:           {total_files} ({mb(total_bytes)})" + (" — обход обрезан" if truncated else ""))
    print(f"Типов объектов:   {len(object_types)}, разобрано объектов: {xml_read}")
    print(f"Вложений-файлов:  {attachments['count']} ({mb(attachments['bytes'])})")
    print(f"Соседние папки:   {', '.join(siblings) or '—'}")
    print("\nКрупнейшие типы объектов:")
    for entry in top_types:
        print(f"  {entry['type']:<26} файлов {entry['files']:>7}  {mb(entry['bytes']):>10}  "
              f"полей {len(entry['fields']):>4}  связей {len(entry['relations']):>3}")
    if len(object_types) > len(top_types):
        print(f"  … ещё {len(object_types) - len(top_types)}")
    if warnings:
        print("\nПредупреждения:")
        for warning in warnings:
            print(f"  ! {warning}")
    print(f"\nОтчёт: {out_path}")
    print("Передайте этот JSON разработчику — база и персональные данные не нужны.\n")
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    except Exception:
        pass
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\nПрервано пользователем.\n", file=sys.stderr)
        sys.exit(130)
    except Exception as exc:  # noqa: BLE001 — верхнеуровневый обработчик для CLI
        print(f"\nОшибка: {exc}\n", file=sys.stderr)
        sys.exit(1)
