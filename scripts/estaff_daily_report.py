#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
estaff_daily_report.py — ежедневный отчёт по рекрутерам из файловой базы E-Staff.

Что показывает:
  · по каждому рекрутёру — «назначено интервью на завтра» и «проведено интервью сегодня»;
  · откуда взят рекрутёр (логин создания / логин изменения / user_id / ответственный вакансии);
  · процент заполнения карточки кандидата и **что именно не заполнено** — прямо в комментарии;
  · служебные учётные записи (admin и подобные) вынесены отдельным блоком.

Источник данных — КОПИЯ каталога data_rcr (скрипт только читает, ничего не пишет в базу).
Интервью берутся из calendar_entries (по умолчанию) либо из events (--source events|both).

Примеры:
  python3 estaff_daily_report.py /path/to/data_rcr
  python3 estaff_daily_report.py "D:\\estaff-copy\\data_rcr" --date 2026-10-28
  python3 estaff_daily_report.py /path/data_rcr --service-logins admin,system

Зависимости: только стандартная библиотека (Python 3.8+), Excel пишется вручную.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
import zipfile
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple
from xml.sax.saxutils import escape

# ─────────────────────────── разбор XML ───────────────────────────

TAG_RE = re.compile(r'<(\/?)([\w.:-]+)((?:\s+[\w.:-]+\s*=\s*"[^"]*")*)\s*(\/?)>|([^<]+)')
ATTR_RE = re.compile(r'\s+([\w.:-]+)\s*=\s*"([^"]*)"')
ENC_RE = re.compile(r"""encoding\s*=\s*["']([\w-]+)["']""", re.IGNORECASE)
DATE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})")

DEFAULT_SERVICE_LOGINS = "administrator,root,system,robot,import,integration,sync"

# ФИО для логинов, под которыми фактически работает конкретный человек.
# Ключ — логин в E-Staff, значение — как показывать в отчёте.
# Пустое значение = брать имя из справочника users.
LOGIN_NAME_OVERRIDES: Dict[str, str] = {
    "admin": "Галямов Степан Станиславович",  # ← сюда ФИО человека, который работает под учёткой admin
}

SOURCE_LABELS = {
    "creation_login": "по логину создания",
    "modification_login": "по логину изменения",
    "user_id": "по user_id",
    "vacancy_owner": "по ответственному вакансии",
    "none": "не определён",
}


def decode_xml(buf: bytes) -> str:
    """UTF-8 / UTF-16 / windows-1251 — по BOM и объявлению в заголовке."""
    if buf[:3] == b"\xef\xbb\xbf":
        return buf[3:].decode("utf-8", errors="replace")
    if buf[:2] == b"\xff\xfe":
        return buf[2:].decode("utf-16-le", errors="replace")
    if buf[:2] == b"\xfe\xff":
        return buf[2:].decode("utf-16-be", errors="replace")
    match = ENC_RE.search(buf[:200].decode("latin-1", errors="replace"))
    label = (match.group(1) if match else "utf-8").lower()
    codec = {"windows-1251": "cp1251", "cp-1251": "cp1251", "win-1251": "cp1251"}.get(label, label)
    try:
        return buf.decode(codec, errors="replace")
    except LookupError:
        return buf.decode("utf-8", errors="replace")


def iter_fields(xml: str):
    """Генерирует (путь, значение) для каждого текстового значения и атрибута."""
    src = re.sub(r"<!--[\s\S]*?-->", "", xml)
    src = re.sub(r"^<\?[\s\S]*?\?>", "", src)
    src = re.sub(r"<!\[CDATA\[([\s\S]*?)\]\]>", r"\1", src)
    stack: List[str] = []
    for match in TAG_RE.finditer(src):
        closing, tag, attrs, self_close, text = match.groups()
        if text is not None:
            stripped = text.strip()
            if stripped and stack:
                yield "/".join(stack), stripped
            continue
        if closing:
            if stack:
                stack.pop()
            continue
        path = stack + [tag]
        if attrs:
            for attr in ATTR_RE.finditer(attrs):
                yield f"{'/'.join(path)}/@{attr.group(1)}", attr.group(2)
        if not self_close and len(stack) < 24:
            stack.append(tag)


def read_object(path: Path) -> Dict[str, List[str]]:
    """Читает XML-объект в словарь путь → список значений."""
    fields: Dict[str, List[str]] = {}
    try:
        xml = decode_xml(path.read_bytes())
    except OSError:
        return fields
    for key, value in iter_fields(xml):
        fields.setdefault(key, []).append(value)
    return fields


def first(fields: Dict[str, List[str]], *keys: str) -> Optional[str]:
    for key in keys:
        values = fields.get(key)
        if values and values[0]:
            return values[0]
    return None


def find_login(fields: Dict[str, List[str]], stage: str) -> Optional[str]:
    """Логин автора из creation/user_login или modification/user_login.

    Путь в разных версиях E-Staff может отличаться (creation/… или doc_info/creation/…),
    поэтому ищем по окончанию ключа, а не по точному пути.
    """
    suffix = f"{stage}/user_login"
    for key, values in fields.items():
        if key.endswith(suffix) and values:
            value = values[0].strip()
            if value:
                return value
    return None


def iter_elements(xml: str, tag: str) -> Iterable[Dict[str, List[str]]]:
    """Разбирает повторяющиеся элементы (например <event_type>) в отдельные словари."""
    for chunk in re.findall(rf"<{tag}\b[^>]*>([\s\S]*?)</{tag}>", xml):
        element: Dict[str, List[str]] = {}
        for key, value in iter_fields(chunk):
            element.setdefault(key, []).append(value)
        yield element


# ─────────────────────────── доступ к базе ───────────────────────────

def resolve_db_dir(raw: str) -> Path:
    candidates = [Path(raw), Path(raw) / "data_rcr", Path(raw) / "EStaff_Server" / "data_rcr"]
    for candidate in candidates:
        if candidate.is_dir() and (candidate / "obj").is_dir():
            return candidate.resolve()
    for candidate in candidates:
        if candidate.is_dir() and (candidate / "objects").is_dir():
            raise SystemExit(
                f"Это старая объектная модель (objects/, E-Staff < 4.0): {candidate.resolve()}\n"
                "Отчёт рассчитан на новую модель (obj/) — нужен E-Staff 4.x или новее."
            )
    raise SystemExit(
        f"Не похоже на базу E-Staff: {Path(raw).resolve()}\n"
        "Нужен каталог data_rcr (или каталог сервера, внутри которого он лежит)."
    )


def object_path(db_dir: Path, obj_type: str, obj_id: str) -> Optional[Path]:
    """obj/<тип>/<первые 14 hex>/<последние 2 hex>.xml — путь вычисляется из ID."""
    clean = obj_id.strip().replace("0x", "").replace("0X", "")
    if len(clean) < 16:
        return None
    for candidate_id in (clean.upper(), clean.lower()):
        folder = db_dir / "obj" / obj_type / candidate_id[:14] / f"{candidate_id[14:16]}.xml"
        if folder.is_file():
            return folder
    return None


def iter_object_files(db_dir: Path, obj_type: str) -> Iterable[Path]:
    root = db_dir / "obj" / obj_type
    if not root.is_dir():
        return
    for path in root.rglob("*.xml"):
        if path.is_file():
            yield path


def iter_object_entries(db_dir: Path, obj_type: str):
    """Обход через scandir: stat берётся из записи каталога, без отдельного вызова.

    На Windows это принципиально: DirEntry.stat() не делает дополнительного syscall,
    поэтому обход сотен тысяч файлов остаётся быстрым.
    """
    root = db_dir / "obj" / obj_type
    if not root.is_dir():
        return
    stack = [root]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                            continue
                        if not entry.name.lower().endswith(".xml"):
                            continue
                        if not entry.is_file(follow_symlinks=False):
                            continue
                        stat = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    yield Path(entry.path), stat
        except OSError:
            continue


def load_catalog(db_dir: Path, type_name: str, element: str) -> Dict[str, str]:
    """Справочники лежат одним файлом (obj/xml/<тип>.xml) или отдельными объектами."""
    result: Dict[str, str] = {}
    single = db_dir / "obj" / "xml" / f"{type_name}.xml"
    if single.is_file():
        xml = decode_xml(single.read_bytes())
        for element_fields in iter_elements(xml, element):
            item_id = first(element_fields, "id")
            name = first(element_fields, "name")
            if item_id and name:
                result[item_id.strip()] = name.strip()
        return result
    for path in iter_object_files(db_dir, type_name):
        fields = read_object(path)
        item_id = first(fields, f"{element}/id", "id")
        name = first(fields, f"{element}/name", "name")
        if item_id and name:
            result[item_id.strip()] = name.strip()
    return result


# ─────────────────────────── данные отчёта ───────────────────────────

TIME_RE = re.compile(r"[T ](\d{2}:\d{2})")

WEEKDAY_SHORT = ("пн", "вт", "ср", "чт", "пт", "сб", "вс")


def parse_holidays(raw: Optional[str]) -> set:
    """Праздники из строки «2026-11-04,2026-12-31» — их пропускаем при поиске рабочего дня."""
    result = set()
    for item in (raw or "").split(","):
        item = item.strip()
        if not item:
            continue
        try:
            result.add(datetime.strptime(item, "%Y-%m-%d").date())
        except ValueError:
            raise SystemExit(f"Неверная дата в --holidays: {item} (нужно YYYY-MM-DD)")
    return result


def next_working_day(start: date, holidays: set, include_weekends: bool = False) -> date:
    """Ближайший рабочий день после start: пятница → понедельник, а не суббота."""
    current = start + timedelta(days=1)
    for _ in range(30):
        weekend = current.weekday() >= 5
        if (include_weekends or not weekend) and current not in holidays:
            return current
        current += timedelta(days=1)
    return current


def norm_date(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    match = DATE_RE.match(value.strip().replace("T", " "))
    return match.group(1) if match else None


def norm_time(value: Optional[str]) -> Optional[str]:
    """Из «2026-10-28 10:00:00» достаёт «10:00» — время интервью для отчёта."""
    if not value:
        return None
    match = TIME_RE.search(value.strip())
    return match.group(1) if match else None


def load_users(db_dir: Path) -> Tuple[Dict[str, str], Dict[str, str]]:
    """Возвращает два словаря: по ID пользователя и по логину."""
    by_id: Dict[str, str] = {}
    by_login: Dict[str, str] = {}
    for path in iter_object_files(db_dir, "users"):
        fields = read_object(path)
        user_id = first(fields, "user/id")
        login = first(fields, "user/login")
        name = first(fields, "user/fullname", "user/disp_name")
        if not name:
            parts = [first(fields, "user/lastname"), first(fields, "user/firstname"),
                     first(fields, "user/middlename")]
            name = " ".join(part for part in parts if part)
        if not name:
            continue
        if user_id:
            by_id[user_id.upper()] = name
        if login:
            by_login[login.casefold()] = name
    return by_id, by_login


def interview_type_filter(db_dir: Path) -> Tuple[set, Dict[str, str]]:
    """Типы событий, которые считаем интервью (по названию)."""
    types = load_catalog(db_dir, "event_types", "event_type")
    selected = {type_id for type_id, name in types.items()
                if re.search(r"интервью|собеседован", name, re.IGNORECASE)}
    return selected, types


def candidate_card(db_dir: Path, candidate_id: str) -> Dict[str, object]:
    """Данные карточки кандидата + признак, где именно она нашлась."""
    path = object_path(db_dir, "candidates", candidate_id)
    source = "candidates"
    if path is None:
        path = object_path(db_dir, "persons", candidate_id)
        source = "persons"
    if path is None:
        return {"id": candidate_id, "name": None, "source": "missing", "fields": {}}

    fields = read_object(path)
    name = first(fields, "candidate/fullname", "person/fullname")
    if not name:
        parts = [first(fields, "candidate/lastname", "person/lastname"),
                 first(fields, "candidate/firstname", "person/firstname")]
        name = " ".join(part for part in parts if part)
    return {
        "id": candidate_id,
        "name": name,
        "source": source,
        "state_id": first(fields, "candidate/state_id", "person/state_id"),
        "main_vacancy_id": first(fields, "candidate/main_vacancy_id", "person/main_vacancy_id"),
        "profession_id": first(fields, "candidate/profession_id", "person/profession_id",
                               "candidate/idata_profession_id"),
        "vacancy_ids": fields.get("candidate/spots/spot/vacancy_id", [])
                     + fields.get("person/spots/spot/vacancy_id", []),
        "has_attachment": any(key.endswith("@EXT-OBJECT-ID") for key in fields),
        # данные, которые приходят при импорте резюме с hh.ru
        "has_resume_data": any(
            key.startswith(("candidate/prev_educations/", "candidate/prev_jobs/",
                            "person/prev_educations/", "person/prev_jobs/"))
            or key in ("candidate/last_job_org_name", "candidate/last_job_position_name",
                       "candidate/inet_uid", "person/last_job_org_name",
                       "person/last_job_position_name", "person/inet_uid")
            for key in fields
        ),
        "fields": fields,
    }


def vacancy_info(db_dir: Path, vacancy_id: Optional[str],
                 cache: Dict[str, Dict[str, str]]) -> Dict[str, str]:
    """Название вакансии и её ответственный — второй источник рекрутера для отчёта."""
    if not vacancy_id:
        return {}
    key = vacancy_id.upper()
    if key in cache:
        return cache[key]
    info: Dict[str, str] = {}
    path = object_path(db_dir, "vacancies", vacancy_id)
    if path is not None:
        fields = read_object(path)
        info["name"] = first(fields, "vacancy/name") or ""
        info["user_id"] = (first(fields, "vacancy/user_id")
                           or first(fields, "vacancy/multi_users/multi_user/user_id") or "")
    cache[key] = info
    return info


def completeness(card: Dict[str, object]) -> Tuple[int, List[str]]:
    """% заполнения карточки: резюме/анкета, прикрепление к вакансии, специальность."""
    checks = (
        ("резюме/анкета", bool(card.get("has_attachment")) or bool(card.get("has_resume_data"))),
        ("привязка к вакансии", bool(card.get("main_vacancy_id")) or bool(card.get("vacancy_ids"))),
        ("специальность", bool(card.get("profession_id"))),
    )
    filled = sum(1 for _, value in checks if value)
    percent = round(100 * filled / len(checks))
    missing = [name for name, value in checks if not value]
    return percent, missing


CACHE_SCHEMA = """
CREATE TABLE IF NOT EXISTS files (
    path TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime_ns INTEGER NOT NULL,
    id TEXT,
    candidate_id TEXT,
    vacancy_id TEXT,
    user_id TEXT,
    login_created TEXT,
    login_modified TEXT,
    type_id TEXT,
    date TEXT,
    time TEXT,
    end_date TEXT,
    created TEXT,
    comment TEXT
);
CREATE INDEX IF NOT EXISTS files_kind_date ON files(kind, date);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
"""

CACHE_COLUMNS = ("path", "kind", "size", "mtime_ns", "id", "candidate_id", "vacancy_id",
                 "user_id", "login_created", "login_modified", "type_id", "date", "time",
                 "end_date", "created", "comment")


def ensure_outside(path: Path, db_dir: Path, what: str) -> None:
    """Запрещает любую запись внутрь базы: работаем по живой папке только на чтение."""
    target = path.resolve()
    base = db_dir.resolve()
    if target == base or str(target).startswith(str(base) + os.sep):
        raise SystemExit(
            f"{what} нельзя записывать внутрь базы E-Staff ({base}).\n"
            "База читается только на чтение — выберите путь вне её каталога."
        )


def open_cache(path: Path, db_dir: Path) -> "sqlite3.Connection":
    """Кэш разобранных объектов: файл → mtime/size + нужные поля.

    Нужен, чтобы ежедневный прогон не перечитывал весь каталог календаря (в проде это
    сотни тысяч файлов). Кэш лежит рядом с отчётом, не внутри базы.
    """
    ensure_outside(path, db_dir, "Кэш")
    resolved = path.resolve()

    connection = sqlite3.connect(str(resolved))
    connection.executescript(CACHE_SCHEMA)

    # миграция: в старом кэше не было колонки time — просто пересобираем таблицу
    columns = {row[1] for row in connection.execute("PRAGMA table_info(files)")}
    if "time" not in columns:
        connection.execute("DROP TABLE files")
        connection.executescript(CACHE_SCHEMA)

    root = str(db_dir.resolve())
    stored = connection.execute("SELECT value FROM meta WHERE key = 'root'").fetchone()
    if stored and stored[0] != root:
        connection.execute("DELETE FROM files")
    connection.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('root', ?)", (root,))
    connection.commit()
    return connection


def cache_entries(conn: "sqlite3.Connection", db_dir: Path, obj_type: str, kind: str,
                  prefix: str, allowed_types: set, wanted_dates: set,
                  stats: Dict[str, int]) -> List[Dict[str, object]]:
    """Читает объекты через кэш: разбирает только новые и изменённые файлы."""
    known: Dict[str, Tuple[int, int]] = {
        row[0]: (row[1], row[2])
        for row in conn.execute("SELECT path, size, mtime_ns FROM files WHERE kind = ?", (kind,))
    }
    inserted = updated = 0
    batch: List[Tuple] = []

    for path, stat in iter_object_entries(db_dir, obj_type):
        rel = str(path.relative_to(db_dir))
        previous = known.pop(rel, None)
        if previous and previous[0] == stat.st_size and previous[1] == stat.st_mtime_ns:
            continue

        fields = read_object(path)
        if not fields:
            # живая база: файл мог быть занят или удалён в момент чтения.
            # Такой файл не кэшируем — на следующем прогоне прочитаем заново.
            stats["read_errors"] = stats.get("read_errors", 0) + 1
            continue
        type_id = first(fields, f"{prefix}/type_id")
        entry = (
            rel, kind, stat.st_size, stat.st_mtime_ns,
            first(fields, f"{prefix}/id") or path.stem,
            first(fields, f"{prefix}/candidate_id"),
            first(fields, f"{prefix}/vacancy_id"),
            first(fields, f"{prefix}/user_id"),
            find_login(fields, "creation"),
            find_login(fields, "modification"),
            type_id,
            norm_date(first(fields, f"{prefix}/date")),
            norm_time(first(fields, f"{prefix}/date")),
            norm_date(first(fields, f"{prefix}/end_date")),
            norm_date(first(fields, f"{prefix}/creation_date")),
            first(fields, f"{prefix}/comment"),
        )
        batch.append(entry)
        if previous is None:
            inserted += 1
        else:
            updated += 1

    if batch:
        placeholders = ", ".join("?" for _ in CACHE_COLUMNS)
        conn.executemany(
            f"INSERT OR REPLACE INTO files ({', '.join(CACHE_COLUMNS)}) VALUES ({placeholders})",
            batch,
        )
    # файлы, которых больше нет в базе, убираем из кэша
    for stale in known:
        conn.execute("DELETE FROM files WHERE path = ?", (stale,))
    conn.commit()

    stats[f"{kind}_inserted"] = inserted
    stats[f"{kind}_updated"] = updated
    stats[f"{kind}_removed"] = len(known)
    stats[f"{kind}_total"] = conn.execute(
        "SELECT COUNT(*) FROM files WHERE kind = ?", (kind,)).fetchone()[0]

    query = ("SELECT " + ", ".join(CACHE_COLUMNS[4:]) +
             " FROM files WHERE kind = ? AND date IN (%s)" % ", ".join("?" for _ in wanted_dates))
    params: List[object] = [kind, *sorted(wanted_dates)]
    rows = conn.execute(query, params).fetchall()
    names = CACHE_COLUMNS[4:]

    entries: List[Dict[str, object]] = []
    for row in rows:
        item = dict(zip(names, row))
        if allowed_types and item["type_id"] not in allowed_types:
            continue
        item["kind"] = kind
        entries.append(item)
    return entries


def load_interviews(db_dir: Path, source: str, allowed_types: set,
                    wanted_dates: Optional[set] = None,
                    conn: Optional["sqlite3.Connection"] = None,
                    stats: Optional[Dict[str, int]] = None) -> List[Dict[str, object]]:
    """Интервью: записи календаря и/или события E-Staff (при наличии — через кэш)."""
    entries: List[Dict[str, object]] = []
    stats = stats if stats is not None else {}

    def scan(obj_type: str, kind: str, prefix: str) -> List[Dict[str, object]]:
        if conn is not None and wanted_dates:
            return cache_entries(conn, db_dir, obj_type, kind, prefix, allowed_types,
                                 wanted_dates, stats)
        result: List[Dict[str, object]] = []
        for path in iter_object_files(db_dir, obj_type):
            fields = read_object(path)
            type_id = first(fields, f"{prefix}/type_id")
            if allowed_types and type_id not in allowed_types:
                continue
            date_value = norm_date(first(fields, f"{prefix}/date"))
            if wanted_dates and date_value not in wanted_dates:
                continue
            result.append({
                "kind": kind,
                "id": first(fields, f"{prefix}/id") or path.stem,
                "candidate_id": first(fields, f"{prefix}/candidate_id"),
                "vacancy_id": first(fields, f"{prefix}/vacancy_id"),
                "user_id": first(fields, f"{prefix}/user_id"),
                "login_created": find_login(fields, "creation"),
                "login_modified": find_login(fields, "modification"),
                "type_id": type_id,
                "date": date_value,
                "time": norm_time(first(fields, f"{prefix}/date")),
                "end_date": norm_date(first(fields, f"{prefix}/end_date")),
                "created": norm_date(first(fields, f"{prefix}/creation_date")),
                "comment": first(fields, f"{prefix}/comment"),
            })
        return result

    if source in ("calendar", "both"):
        entries += scan("calendar_entries", "calendar", "calendar_entry")
    if source in ("events", "both"):
        entries += scan("events", "event", "event")

    if source == "both":
        # события-зеркала календаря не должны удваивать интервью
        unique: Dict[Tuple, Dict[str, object]] = {}
        for entry in entries:
            key = (entry["candidate_id"], entry["vacancy_id"], entry["date"], entry["type_id"])
            unique.setdefault(key, entry)
        entries = list(unique.values())

    return entries


OUTCOME_LABELS = {
    "succeeded": "успешно", "success": "успешно", "passed": "пройдено", "done": "проведено",
    "failed": "не состоялось", "fail": "не состоялось", "rejected": "отказ",
    "cancelled": "отменено", "canceled": "отменено",
    "withdrawn": "отказ кандидата", "refused": "отказ кандидата",
    "peer_undecided": "решение не принято", "undecided": "решение не принято",
    "reserve": "резерв", "scheduled": "запланировано", "planned": "запланировано",
    "no_show": "неявка", "noshow": "неявка", "moved": "перенесено",
    "rescheduled": "перенесено", "offer": "оффер", "hired": "принят",
}

PREFIX_LABELS = {
    "phone_interview": "Телефонное интервью",
    "interview": "Интервью",
    "interview_with_customer": "Интервью с заказчиком",
    "customer_interview": "Интервью с заказчиком",
    "testing": "Тестирование",
    "test": "Тестирование",
    "probation": "Испытательный срок",
}


def humanize_status(raw: str) -> Optional[str]:
    """`phone_interview:failed` → «Телефонное интервью: не состоялось»."""
    prefix, separator, outcome = raw.partition(":")
    if not separator:
        return None
    prefix_label = PREFIX_LABELS.get(prefix.strip().lower())
    if prefix_label is None:
        prefix_label = prefix.strip().replace("_", " ").capitalize()
    outcome_label = OUTCOME_LABELS.get(outcome.strip().lower())
    if outcome_label is None:
        return None
    return f"{prefix_label}: {outcome_label}"


def load_state_names(db_dir: Path, extra_map: Optional[str] = None) -> Dict[str, str]:
    """Названия статусов из всех справочников базы, а не только candidate_states.

    Часть статусов в E-Staff — системные коды вида `phone_interview:failed`
    (привязка к событию + исход), и в candidate_states их может не быть.
    Поэтому дополнительно просматриваем obj/xml/*.xml: любые элементы с <id> и <name>.
    """
    names = load_catalog(db_dir, "candidate_states", "candidate_state")

    xml_dir = db_dir / "obj" / "xml"
    if xml_dir.is_dir():
        for path in sorted(xml_dir.glob("*.xml")):
            try:
                if path.stat().st_size > 5 * 1024 * 1024:
                    continue
                xml = decode_xml(path.read_bytes())
            except OSError:
                continue
            for match in re.finditer(r"<([A-Za-z_][\w.:-]*)\b[^>]*>([\s\S]*?)</\1>", xml):
                body = match.group(2)
                id_match = re.search(r"<id>([^<]+)</id>", body)
                name_match = re.search(r"<name>([^<]+)</name>", body)
                if id_match and name_match:
                    names.setdefault(id_match.group(1).strip(), name_match.group(1).strip())

    if extra_map:
        try:
            custom = json.loads(Path(extra_map).read_text(encoding="utf-8"))
            if isinstance(custom, dict):
                names.update({str(key): str(value) for key, value in custom.items()})
        except (OSError, ValueError) as error:
            print(f"  ! Не удалось прочитать --state-map: {error}", file=sys.stderr)
    return names


def build_report(db_dir: Path, report_date: date, opts) -> Dict[str, object]:
    users, users_by_login = load_users(db_dir)
    allowed_types, _ = interview_type_filter(db_dir)
    if not allowed_types:
        print("  ! Типы интервью не найдены по названию — учитываем все типы событий календаря",
              file=sys.stderr)
    states = load_state_names(db_dir, getattr(opts, "state_map", None))

    holidays = parse_holidays(getattr(opts, "holidays", None))
    tomorrow = next_working_day(report_date, holidays, getattr(opts, "include_weekends", False))
    today_str, tomorrow_str = report_date.isoformat(), tomorrow.isoformat()
    wanted_dates = {today_str, tomorrow_str}

    cache_stats: Dict[str, int] = {}
    status_stats: Dict[str, int] = {}
    connection = None
    if not getattr(opts, "no_cache", False):
        cache_path = Path(getattr(opts, "cache", None) or "estaff-cache.sqlite")
        connection = open_cache(cache_path, db_dir)
        if getattr(opts, "rebuild_cache", False):
            connection.execute("DELETE FROM files")
            connection.commit()

    try:
        entries = load_interviews(db_dir, opts.source, allowed_types or set(),
                                  wanted_dates, connection, cache_stats)
    finally:
        if connection is not None:
            connection.close()

    conducted: List[Dict[str, object]] = []
    assigned: List[Dict[str, object]] = []
    for entry in entries:
        if not entry.get("candidate_id"):
            continue
        if entry["date"] == today_str:
            conducted.append(entry)
        elif entry["date"] == tomorrow_str:
            if opts.tomorrow_mode == "assigned" and entry.get("created") != today_str:
                continue
            assigned.append(entry)

    service_logins = {login.strip().casefold()
                      for login in opts.service_logins.split(",") if login.strip()}

    card_cache: Dict[str, Dict[str, object]] = {}

    def card(candidate_id: str) -> Dict[str, object]:
        key = candidate_id.upper()
        if key not in card_cache:
            card_cache[key] = candidate_card(db_dir, candidate_id)
        return card_cache[key]

    vacancy_cache: Dict[str, Dict[str, str]] = {}

    def login_to_name(login: Optional[str]) -> Optional[str]:
        if not login:
            return None
        override = LOGIN_NAME_OVERRIDES.get(login.casefold(), "").strip()
        if override:
            return override
        return users_by_login.get(login.casefold()) or login

    def resolve_recruiter(entry: Dict[str, object],
                          vacancy: Dict[str, str]) -> Tuple[Optional[str], str, Optional[str]]:
        """(ФИО, источник, логин) — логин создания → изменения → user_id → ответственный."""
        for stage, source_name in (("login_created", "creation_login"),
                                   ("login_modified", "modification_login")):
            login = entry.get(stage)
            if login:
                return login_to_name(login), source_name, login
        owner = users.get((entry.get("user_id") or "").upper())
        if owner:
            return owner, "user_id", None
        vacancy_owner = (vacancy or {}).get("user_id")
        if vacancy_owner:
            name = users.get(vacancy_owner.upper())
            if name:
                return name, "vacancy_owner", None
        return None, "none", None

    def make_row(entry: Dict[str, object], with_status: bool) -> Dict[str, object]:
        candidate = card(entry["candidate_id"])
        percent, missing = completeness(candidate)
        vacancy_id = entry.get("vacancy_id") or candidate.get("main_vacancy_id")
        if not vacancy_id and candidate.get("vacancy_ids"):
            vacancy_id = candidate["vacancy_ids"][0]
        vacancy = vacancy_info(db_dir, vacancy_id, vacancy_cache)
        recruiter, source, login = resolve_recruiter(entry, vacancy)

        notes: List[str] = []
        if candidate.get("source") == "missing":
            notes.append("карточка кандидата не найдена")
        elif candidate.get("source") == "persons":
            notes.append("нет карточки кандидата (только person)")
        if missing:
            notes.append("не заполнено: " + ", ".join(missing))

        row: Dict[str, object] = {
            "candidate_id": str(entry["candidate_id"]).upper(),
            "vacancy_key": (vacancy_id or "").upper(),
            "recruiter": recruiter,
            "source": source,
            "login": login,
            "is_service": bool(login and login.casefold() in service_logins),
            "name": candidate.get("name") or f"кандидат не найден ({entry['candidate_id']})",
            "vacancy": vacancy.get("name") or "—",
            "percent": percent,
            "missing": missing,
            "notes": notes,
            "time": entry.get("time") or "",
        }
        if with_status:
            state_id = candidate.get("state_id")
            status = states.get(state_id.strip()) if state_id else None
            if state_id and status is None:
                readable = humanize_status(state_id.strip())
                if readable:
                    row["status"] = readable
                    status_stats["humanized"] = status_stats.get("humanized", 0) + 1
                else:
                    row["status"] = state_id
                    row["notes"].append("статус не из справочника")
                    status_stats["unknown"] = status_stats.get("unknown", 0) + 1
            elif status:
                row["status"] = status
            else:
                row["status"] = "—"
                if candidate.get("source") != "missing":
                    row["notes"].append("статус не заполнен")
        return row

    def collect(entries_list: List[Dict[str, object]], with_status: bool) -> List[Dict[str, object]]:
        """Одна запись = одна строка: число в шапке блока всегда равно числу строк.

        Полные повторы (тот же кандидат, вакансия, время) помечаем комментарием,
        но не склеиваем — иначе цифры не сходятся с тем, что видно на листе.
        """
        rows = [make_row(entry, with_status) for entry in entries_list]
        seen: Dict[Tuple, int] = {}
        for row in rows:
            key = (row["candidate_id"], row["vacancy_key"], row["time"], row.get("status"))
            seen[key] = seen.get(key, 0) + 1
        for row in rows:
            key = (row["candidate_id"], row["vacancy_key"], row["time"], row.get("status"))
            if seen[key] > 1 and "похоже на дубль записи" not in row["notes"]:
                row["notes"].append("похоже на дубль записи")
        return sorted(rows, key=lambda item: (str(item["time"]), str(item["name"]).casefold()))

    assigned_rows = collect(assigned, False)
    conducted_rows = collect(conducted, True)

    by_block: Dict[Tuple[str, str], Dict[str, object]] = {}
    for rows_list, section in ((assigned_rows, "assigned"), (conducted_rows, "conducted")):
        for row in rows_list:
            recruiter = row["recruiter"] or ""
            kind = "unknown" if not recruiter else ("service" if row["is_service"] else "human")
            key = (kind, recruiter)
            block = by_block.setdefault(key, {
                "kind": kind,
                "recruiter": recruiter,
                "logins": set(),
                "sources": set(),
                "assigned": [],
                "conducted": [],
            })
            if row["login"]:
                block["logins"].add(str(row["login"]))
            block["sources"].add(str(row["source"]))
            block[section].append(row)

    blocks: List[Dict[str, object]] = []
    for block in by_block.values():
        sources = block.pop("sources")
        logins = sorted(block.pop("logins"))
        block["login"] = logins[0] if logins else None
        block["logins"] = logins
        block["source"] = sorted(sources)[0] if sources else "none"
        blocks.append(block)

    order = {"human": 0, "service": 1, "unknown": 2}
    blocks.sort(key=lambda block: (order.get(str(block["kind"]), 9),
                                   str(block["recruiter"]).casefold()))

    if opts.all_recruiters:
        existing = {str(block["recruiter"]).casefold() for block in blocks}
        for name in sorted(set(users.values()), key=str.casefold):
            if name.casefold() not in existing:
                blocks.append({"kind": "human", "recruiter": name, "login": None, "logins": [],
                               "source": "none", "assigned": [], "conducted": []})

    all_rows = assigned_rows + conducted_rows
    by_source: Dict[str, int] = {}
    for row in all_rows:
        by_source[str(row["source"])] = by_source.get(str(row["source"]), 0) + 1

    return {
        "date": report_date.isoformat(),
        "tomorrow": tomorrow.isoformat(),
        "tomorrow_weekday": WEEKDAY_SHORT[tomorrow.weekday()],
        "tomorrow_is_next_day": (tomorrow - report_date).days == 1,
        "source": opts.source,
        "blocks": blocks,
        "stats": {
            "interviews_loaded": len(entries),
            "conducted": len(conducted),
            "assigned": len(assigned),
            "recruiters": sum(1 for block in blocks if block["kind"] == "human"),
            "service": sum(1 for block in blocks if block["kind"] == "service"),
            "unresolved_recruiter": sum(1 for row in all_rows if not row["recruiter"]),
            "by_source": by_source,
            "cards_with_gaps": sum(1 for row in all_rows if int(row["percent"]) < 100),
            "rows": len(all_rows),
            "cache": cache_stats,
            "statuses": status_stats,
        },
    }


# ─────────────────────────── стили и запись xlsx ───────────────────────────

def col_name(index: int) -> str:
    name = ""
    index += 1
    while index:
        index, remainder = divmod(index - 1, 26)
        name = chr(65 + remainder) + name
    return name


def plural(number: int, one: str, few: str, many: str) -> str:
    """Русские формы множественного числа: 1 строка, 2 строки, 5 строк."""
    number = abs(int(number)) % 100
    if 11 <= number <= 19:
        return many
    last = number % 10
    if last == 1:
        return one
    if 2 <= last <= 4:
        return few
    return many


STYLES_XML = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    '<fonts count="5">'
    '<font><sz val="11"/><name val="Calibri"/></font>'
    '<font><b/><sz val="11"/><name val="Calibri"/></font>'
    '<font><b/><sz val="14"/><color rgb="FF1F3864"/><name val="Calibri"/></font>'
    '<font><i/><sz val="10"/><color rgb="FF808080"/><name val="Calibri"/></font>'
    '<font><sz val="11"/><color rgb="FF9C0006"/><name val="Calibri"/></font>'
    "</fonts>"
    '<fills count="7">'
    '<fill><patternFill patternType="none"/></fill>'
    '<fill><patternFill patternType="gray125"/></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FFC6EFCE"/></patternFill></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FFFFEB9C"/></patternFill></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FFFCE4D6"/></patternFill></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FFFFC7CE"/></patternFill></fill>'
    '<fill><patternFill patternType="solid"><fgColor rgb="FFDDEBF7"/></patternFill></fill>'
    "</fills>"
    '<borders count="2">'
    "<border><left/><right/><top/><bottom/><diagonal/></border>"
    '<border><left style="thin"><color rgb="FFBFBFBF"/></left>'
    '<right style="thin"><color rgb="FFBFBFBF"/></right>'
    '<top style="thin"><color rgb="FFBFBFBF"/></top>'
    '<bottom style="thin"><color rgb="FFBFBFBF"/></bottom>'
    '<diagonal/></border>'
    "</borders>"
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    '<cellXfs count="15">'
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'                                                # 0 обычная
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'                                 # 1 жирная
    '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>'                                 # 2 заголовок
    '<xf numFmtId="0" fontId="1" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" '
    'applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'                      # 3 шапка таблицы
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" '
    'applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>'                                             # 4 ячейка
    '<xf numFmtId="0" fontId="0" fillId="2" borderId="1" xfId="0" applyFill="1" applyBorder="1" '
    'applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'                                   # 5 100%
    '<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1" '
    'applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'                                   # 6 67%
    '<xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFill="1" applyBorder="1" '
    'applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'                                   # 7 33%
    '<xf numFmtId="0" fontId="0" fillId="5" borderId="1" xfId="0" applyFill="1" applyBorder="1" '
    'applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'                                   # 8 0%
    '<xf numFmtId="0" fontId="4" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" '
    'applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>'                                             # 9 комментарий с проблемой
    '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>'                                 # 10 приглушённый
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" '
    'applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>'                                          # 11 подпись блока
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" '
    'applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'                                   # 12 по центру
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1">'
    '<alignment vertical="top" wrapText="1"/></xf>'                                                                # 13 обычная без рамки
    '<xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" '
    'applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>'                                             # 14 приглушённая в рамке
    "</cellXfs>"
    "</styleSheet>"
)

WORKBOOK_XML = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    '<sheets><sheet name="Отчёт" sheetId="1" r:id="rId1"/></sheets>'
    "</workbook>"
)

CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    "</Types>"
)

ROOT_RELS = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    "</Relationships>"
)

WORKBOOK_RELS = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    "</Relationships>"
)

COL_WIDTHS = [(1, 34), (2, 38), (3, 10), (4, 9), (5, 42)]


def sheet_xml(rows: List[List[Tuple[str, int]]]) -> str:
    parts = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
        f'<dimension ref="A1:E{max(len(rows), 1)}"/>',
        '<sheetViews><sheetView workbookViewId="0"/></sheetViews>',
        "<cols>",
        *(f'<col min="{index}" max="{index}" width="{width}" customWidth="1"/>'
          for index, width in COL_WIDTHS),
        "</cols>",
        "<sheetData>",
    ]
    for row_index, row in enumerate(rows, start=1):
        parts.append(f'<row r="{row_index}">')
        for cell_index, (value, style) in enumerate(row):
            if value is None or value == "":
                continue
            ref = f"{col_name(cell_index)}{row_index}"
            parts.append(
                f'<c r="{ref}" s="{style}" t="inlineStr"><is><t xml:space="preserve">'
                f"{escape(str(value))}</t></is></c>"
            )
        parts.append("</row>")
    parts.append("</sheetData></worksheet>")
    return "".join(parts)


def write_xlsx(path: Path, rows: List[List[Tuple[str, int]]]) -> None:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", CONTENT_TYPES)
        archive.writestr("_rels/.rels", ROOT_RELS)
        archive.writestr("xl/workbook.xml", WORKBOOK_XML)
        archive.writestr("xl/_rels/workbook.xml.rels", WORKBOOK_RELS)
        archive.writestr("xl/styles.xml", STYLES_XML)
        archive.writestr("xl/worksheets/sheet1.xml", sheet_xml(rows))


# ─────────────────────────── сборка листа ───────────────────────────

def percent_style(percent: int) -> int:
    return {100: 5, 67: 6, 33: 7, 0: 8}.get(percent, 6)


def block_title(block: Dict[str, object]) -> str:
    """Строка «кто рекрутер и откуда он взят» — чтобы не было вопросов, кто попал в блок."""
    login = block.get("login")
    name = str(block["recruiter"] or "—")
    with_login = f"{name} ({login})" if login and login.casefold() != name.casefold() else name

    if block["kind"] == "service":
        return f"{with_login} — служебная запись, не рекрутёр"
    if block["kind"] == "unknown":
        return "не определён — нет логина создания/изменения, user_id и ответственного у вакансии"
    if not block["assigned"] and not block["conducted"]:
        return f"{with_login} — интервью за день нет"
    source = SOURCE_LABELS.get(str(block["source"]), "")
    return f"{with_login} — {source}" if source else with_login


def report_rows(report: Dict[str, object]) -> List[List[Tuple[str, int]]]:
    rows: List[List[Tuple[str, int]]] = []

    def add(*cells: Tuple[str, int]) -> None:
        rows.append(list(cells))

    stats = report["stats"]
    report_date = datetime.strptime(str(report["date"]), "%Y-%m-%d").date()
    tomorrow = datetime.strptime(str(report["tomorrow"]), "%Y-%m-%d").date()

    add((f"Отчёт по интервью за {report_date.strftime('%d.%m.%Y')}", 2))
    add(("Интервью на завтра:", 1),
        (f"{tomorrow.strftime('%d.%m.%Y')} ({WEEKDAY_SHORT[tomorrow.weekday()]})", 0))
    add(("Всего:", 1),
        (f"назначено {stats['assigned']} · проведено {stats['conducted']} · "
         f"рекрутёров {stats['recruiters']}"
         + (f" · служебных {stats['service']}" if stats["service"] else "")
         + (f" · не определено {stats['unresolved_recruiter']}"
            if stats["unresolved_recruiter"] else ""), 0))
    add(("Карточки с пробелами:", 1),
        (f"{stats['cards_with_gaps']} из {stats['rows']} "
         f"{plural(stats['rows'], 'строки', 'строк', 'строк')}", 0))
    add(("Карточка считается заполненной по трём пунктам:", 10),
        ("резюме/анкета (файл или данные hh.ru) · привязка к вакансии · "
         "специальность — по 1/3 каждый", 10))
    add(("Цвет %:", 10), ("100 — зелёный · 67 — жёлтый · 33 — оранжевый · 0 — красный", 10))
    add(("", 0))

    for block in report["blocks"]:
        assigned = block["assigned"]
        conducted = block["conducted"]

        add(("Рекрутер", 11), (block_title(block), 11), ("", 4), ("", 4), ("", 4))

        if report.get("tomorrow_is_next_day", True):
            assigned_title = "Назначено интервью на завтра"
        else:
            assigned_date = datetime.strptime(str(report["tomorrow"]), "%Y-%m-%d")
            assigned_title = (f"Назначено интервью на следующий рабочий день "
                              f"({assigned_date.strftime('%d.%m')}, {report['tomorrow_weekday']})")
        add((assigned_title, 11), ("кол-во", 12),
            (str(len(assigned)), 12), ("", 4), ("", 4))
        if assigned:
            add(("ФИО кандидата", 3), ("вакансия", 3), ("время", 3),
                ("%", 3), ("чего не хватает в карточке", 3))
            for row in assigned:
                notes = "; ".join(row["notes"])
                add((str(row["name"]), 4), (str(row["vacancy"]), 4),
                    (str(row.get("time") or "—"), 12),
                    (f"{row['percent']}%", percent_style(int(row["percent"]))),
                    (notes, 9 if notes else 13))
        else:
            add(("Данных нет", 14))

        add(("Проведено интервью сегодня", 11), ("кол-во", 12),
            (str(len(conducted)), 12), ("", 4), ("", 4))
        if conducted:
            add(("ФИО кандидата", 3), ("статус", 3), ("время", 3),
                ("%", 3), ("чего не хватает в карточке", 3))
            for row in conducted:
                notes = "; ".join(row["notes"])
                add((str(row["name"]), 4), (str(row.get("status") or "—"), 4),
                    (str(row.get("time") or "—"), 12),
                    (f"{row['percent']}%", percent_style(int(row["percent"]))),
                    (notes, 9 if notes else 13))
        else:
            add(("Данных нет", 14))

        add(("", 0))

    if not report["blocks"]:
        add(("Данных нет", 14))
    return rows


def print_console(report: Dict[str, object]) -> None:
    stats = report["stats"]
    tomorrow_date = datetime.strptime(str(report["tomorrow"]), "%Y-%m-%d").date()
    print(f"\nОтчёт за {report['date']}  (интервью на {report['tomorrow']} "
          f"{WEEKDAY_SHORT[tomorrow_date.weekday()]}, источник: {report['source']})")
    print(f"Назначено: {stats['assigned']} | проведено: {stats['conducted']} | "
          f"рекрутёров: {stats['recruiters']} | служебных: {stats['service']} | "
          f"строк: {stats['rows']} | карточек с пробелами: {stats['cards_with_gaps']}")
    if stats.get("unresolved_recruiter"):
        print(f"Рекрутер не определён: {stats['unresolved_recruiter']} — отдельный блок в конце листа")
    statuses = stats.get("statuses") or {}
    if statuses.get("humanized"):
        print(f"Статусы распознаны по коду: {statuses['humanized']}")
    if statuses.get("unknown"):
        print(f"Статусы не распознаны: {statuses['unknown']} — показываются как есть, "
              f"можно задать названия через --state-map")
    cache = stats.get("cache") or {}
    if cache.get("read_errors"):
        print(f"Не прочитано файлов (заняты или удалены): {cache['read_errors']} — "
              f"будут повторены на следующем прогоне")
    if cache.get("calendar_total"):
        print(f"Кэш календаря: {cache['calendar_total']} записей · "
              f"новых {cache.get('calendar_inserted', 0)} · "
              f"изменённых {cache.get('calendar_updated', 0)} · "
              f"удалённых {cache.get('calendar_removed', 0)}")
    if stats.get("by_source"):
        parts = [f"{SOURCE_LABELS.get(key, key)}: {value}"
                 for key, value in stats["by_source"].items()]
        print("Источник рекрутёра — " + ", ".join(parts))

    for block in report["blocks"]:
        print(f"\n  {block_title(block)}")
        print(f"    назначено: {len(block['assigned'])}  проведено: {len(block['conducted'])}")
        for section, title in (("assigned", "на завтра"), ("conducted", "проведено")):
            for row in block[section]:
                notes = "; ".join(row["notes"]) or "—"
                who = row.get("status") if section == "conducted" else row.get("vacancy")
                print(f"      {row.get('time') or '--:--'} | {row['name']} | {who} | "
                      f"{row['percent']}% | {notes}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="estaff_daily_report.py",
        description="Ежедневный отчёт по рекрутерам из файловой базы E-Staff (только чтение).",
    )
    parser.add_argument("input", help="путь к data_rcr или к каталогу EStaff_Server")
    parser.add_argument("--date", default=None, help="дата отчёта, YYYY-MM-DD (по умолчанию сегодня)")
    parser.add_argument("--out", default=None, help="файл отчёта (по умолчанию estaff-daily-<дата>.xlsx)")
    parser.add_argument("--source", choices=("calendar", "events", "both"), default="calendar",
                        help="откуда брать интервью (по умолчанию calendar_entries)")
    parser.add_argument("--tomorrow-mode", choices=("scheduled", "assigned"), default="scheduled",
                        help="scheduled — всё, что стоит в календаре на завтра; "
                             "assigned — только назначенное сегодня")
    parser.add_argument("--service-logins", default=DEFAULT_SERVICE_LOGINS,
                        help="через запятую: логины служебных учёток (по умолчанию "
                             f"{DEFAULT_SERVICE_LOGINS})")
    parser.add_argument("--all-recruiters", action="store_true",
                        help="включать рекрутеров без интервью за день")
    parser.add_argument("--cache", default=None,
                        help="файл кэша разобранных объектов (по умолчанию estaff-cache.sqlite)")
    parser.add_argument("--no-cache", action="store_true",
                        help="не использовать кэш: перечитывать все объекты при каждом прогоне")
    parser.add_argument("--rebuild-cache", action="store_true",
                        help="сбросить кэш и разобрать всё заново (нужно один раз после обновления базы)")
    parser.add_argument("--holidays", default=None,
                        help="праздники через запятую (YYYY-MM-DD): 2026-11-04,2026-12-31")
    parser.add_argument("--include-weekends", action="store_true",
                        help="не пропускать субботу и воскресенье (если компания работает в выходные)")
    parser.add_argument("--state-map", default=None,
                        help='JSON-файл с ручными названиями статусов: {"код": "название"}')
    parser.add_argument("--quiet", action="store_true", help="не печатать отчёт в консоль")
    return parser


def main(argv: Optional[List[str]] = None,
         collected: Optional[Dict[str, object]] = None) -> int:
    """collected — необязательный словарь: в него кладётся report для письма и выгрузок."""
    opts = build_parser().parse_args(argv)
    db_dir = resolve_db_dir(opts.input)

    if opts.date:
        try:
            report_date = datetime.strptime(opts.date, "%Y-%m-%d").date()
        except ValueError:
            raise SystemExit(f"Неверная дата: {opts.date} (нужно YYYY-MM-DD)")
    else:
        report_date = date.today()

    report = build_report(db_dir, report_date, opts)
    if collected is not None:
        collected["report"] = report

    out = Path(opts.out) if opts.out else Path(f"estaff-daily-{report_date.isoformat()}.xlsx")
    ensure_outside(out, db_dir, "Отчёт")
    write_xlsx(out, report_rows(report))
    if not opts.quiet:
        print_console(report)
    print(f"\nОтчёт сохранён: {out.resolve()}")
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\nПрервано пользователем.\n", file=sys.stderr)
        sys.exit(130)
    except SystemExit:
        raise
    except Exception as error:  # noqa: BLE001
        print(f"\nОшибка: {error}\n", file=sys.stderr)
        sys.exit(1)
