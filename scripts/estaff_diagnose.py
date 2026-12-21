#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
estaff_diagnose.py — поиск повреждённых объектов в файловой базе E-Staff.

Зачем: ошибки вида «flushROW(): invalid size» / «Eval...CatalogLoopFinish()» при поиске
в UI означают, что платформа наткнулась на объект с некорректным размером — чаще всего
это пустой или обрезанный файл. Такой файл ломает обход каталога, и пользователи получают
HTTP 500.

Скрипт только читает базу и показывает, что именно сломано:
  · пустые файлы (0 байт) — главный подозреваемый;
  · XML, который не парсится (обрезанная запись);
  · объекты, у которых <id> не совпадает с путём (рассинхрон каталога);
  · подозрительно маленькие файлы в служебных каталогах coding/ и csd/;
  · состояние каталогов secondary/.

Запуск:
    python3 scripts/estaff_diagnose.py /path/to/data_rcr
    python3 scripts/estaff_diagnose.py /path/to/data_rcr --out diag.json --limit 100

Ничего не исправляет и не удаляет — только отчёт.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime
from collections import Counter, defaultdict
from pathlib import Path
from typing import Dict, List, Tuple

OBJ_PATH = re.compile(r"^(?:obj)[/\\]([^/\\]+)[/\\]([0-9a-fA-F]{14})[/\\]([0-9a-fA-F]{2})\.xml$")
ID_IN_XML = re.compile(r"<id>\s*(?:0x)?([0-9a-fA-F]+)\s*</id>", re.IGNORECASE)


def walk_files(db_dir: Path):
    stack = [db_dir]
    while stack:
        current = stack.pop()
        try:
            entries = list(current.iterdir())
        except OSError:
            continue
        for entry in entries:
            try:
                if entry.is_dir():
                    stack.append(entry)
                elif entry.is_file():
                    yield entry
            except OSError:
                continue


def parse_since(raw: str) -> float:
    """«2026-11-18», «2026-11-18T10:00», «2d», «36h», «yesterday» → timestamp."""
    text = raw.strip().lower()
    now = time.time()
    if text in ("yesterday", "вчера"):
        return now - 86400
    match = re.fullmatch(r"(\d+)\s*([dh])", text)
    if match:
        value = int(match.group(1))
        return now - value * (86400 if match.group(2) == "d" else 3600)
    for fmt in ("%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.strptime(raw.strip(), fmt).timestamp()
        except ValueError:
            continue
    raise SystemExit(f"Не понял --since: {raw}. Примеры: 2026-11-18, 2026-11-18T10:00, 2d, 36h, yesterday")


def parse_types(raw: str):
    """«vacancies,candidates» → {'vacancies', 'candidates'}."""
    values = {item.strip() for item in raw.split(",") if item.strip()}
    return values or None


def main() -> int:
    parser = argparse.ArgumentParser(description="Поиск повреждённых объектов в базе E-Staff")
    parser.add_argument("input", help="каталог data_rcr (живой или копия)")
    parser.add_argument("--out", default=None, help="сохранить полный отчёт в JSON")
    parser.add_argument("--limit", type=int, default=40, help="сколько примеров показывать")
    parser.add_argument("--since", default=None,
                        help="только файлы новее даты: 2026-11-18, 2026-11-18T10:00, 2d, 36h, yesterday")
    parser.add_argument("--type", default=None,
                        help="ограничить типы объектов через запятую: vacancies,candidates")
    parser.add_argument("--quiet", action="store_true", help="не показывать прогресс")
    parser.add_argument("--progress-every", type=float, default=None,
                        help="как часто обновлять прогресс, секунды (по умолчанию 0.3 в консоли, 2 в файле)")
    options = parser.parse_args()

    raw = Path(options.input).expanduser()
    db_dir = next((candidate.resolve() for candidate in
                   (raw, raw / "data_rcr", raw / "EStaff_Server" / "data_rcr")
                   if (candidate / "obj").is_dir()), raw.resolve())

    if options.out:
        out_path = Path(options.out).resolve()
        if out_path == db_dir or str(out_path).startswith(str(db_dir) + os.sep):
            print("Отчёт нельзя сохранять внутрь базы E-Staff — выберите путь вне её каталога.",
                  file=sys.stderr)
            return 2

    since_ts = parse_since(options.since) if options.since else 0.0
    selected_types = parse_types(options.type) if options.type else None

    roots = [db_dir]
    if selected_types:
        roots = [db_dir / "obj" / name for name in sorted(selected_types)
                 if (db_dir / "obj" / name).is_dir()]
        if not roots:
            print(f"Не найдено ни одного из типов: {', '.join(sorted(selected_types))}",
                  file=sys.stderr)
            return 2

    console = sys.stderr.isatty()
    interval = options.progress_every if options.progress_every is not None else (0.3 if console else 2.0)
    started = time.time()
    last_report = 0.0

    def human(value: float) -> str:
        """1234567 → «1 234 567»."""
        return f"{int(value):,}".replace(",", " ")

    def plural(number: int, one: str, few: str, many: str) -> str:
        number = abs(int(number)) % 100
        if 11 <= number <= 19:
            return many
        last = number % 10
        return one if last == 1 else (few if 2 <= last <= 4 else many)

    def size_text(volume: int) -> str:
        if volume < 1024 * 1024:
            return f"{volume / 1024:.0f} КБ"
        return f"{volume / 1024 / 1024:.0f} МБ"

    def progress(processed: int, volume: int, done: bool = False) -> None:
        nonlocal last_report
        if options.quiet:
            return
        now = time.time()
        if not done and now - last_report < interval:
            return
        last_report = now
        elapsed = max(now - started, 0.001)
        rate = processed / elapsed
        line = (f"{human(processed)} {plural(processed, 'файл', 'файла', 'файлов')} · "
                f"{size_text(volume)} · {human(rate)} файлов/с · "
                f"пусто {len(empty_files)} · битых {len(broken_xml)} · "
                f"ID≠путь {len(id_mismatch)} · {elapsed:.0f} с")
        if console and not done:
            print(f"\r  {line}   ", end="", file=sys.stderr, flush=True)
        else:
            print(f"  {line}", file=sys.stderr, flush=True)

    if not options.quiet:
        print("Обход базы и проверка объектов…", file=sys.stderr, flush=True)

    empty_files: List[Dict[str, object]] = []
    tiny_files: List[Dict[str, object]] = []
    broken_xml: List[Dict[str, object]] = []
    id_mismatch: List[Dict[str, object]] = []
    per_type: Dict[str, Counter] = defaultdict(Counter)
    catalogs: List[Dict[str, object]] = []
    service_files: List[Dict[str, object]] = []
    total_files = 0
    total_bytes = 0
    skipped_old = 0
    skipped_type = 0

    interrupted = False
    try:
        for root in roots:
            for path in walk_files(root):
                try:
                    stat = path.stat()
                except OSError:
                    continue
                size = stat.st_size
                total_files += 1
                total_bytes += size
                progress(total_files, total_bytes)
                rel = path.relative_to(db_dir)
                parts = rel.parts
                obj_match = OBJ_PATH.match(str(rel))

                if since_ts and stat.st_mtime < since_ts:
                    skipped_old += 1
                    continue
                if selected_types and obj_match and obj_match.group(1) not in selected_types:
                    skipped_type += 1
                    continue

                if size == 0:
                    empty_files.append({"path": str(rel), "type": parts[1] if len(parts) > 2 else "?"})
                    if obj_match:
                        per_type[obj_match.group(1)]["empty"] += 1
                    continue

                if size < 100 and str(rel).startswith(("coding", "csd", "static")):
                    tiny_files.append({"path": str(rel), "size": size})

                if obj_match:
                    per_type[obj_match.group(1)]["files"] += 1
                    expected = (obj_match.group(2) + obj_match.group(3)).upper()
                    try:
                        text = path.read_bytes().decode("utf-8", errors="replace")
                    except OSError:
                        continue
                    try:
                        ET.fromstring(text)
                    except ET.ParseError as error:
                        broken_xml.append({"path": str(rel), "size": size, "error": str(error)})
                        per_type[obj_match.group(1)]["broken"] += 1
                        continue
                    found = ID_IN_XML.search(text)
                    if found and found.group(1).upper() != expected:
                        id_mismatch.append({
                            "path": str(rel),
                            "expected_id": expected,
                            "id_in_xml": found.group(1).upper(),
                        })

    except KeyboardInterrupt:
        interrupted = True
        print("\nПрервано пользователем — сохраняю то, что успел собрать…",
              file=sys.stderr, flush=True)
    progress(total_files, total_bytes, done=True)

    if not options.quiet:
        print("Проверка каталогов secondary/…", file=sys.stderr, flush=True)

    secondary = db_dir / "secondary"
    if secondary.is_dir():
        for path in sorted(secondary.glob("*")):
            try:
                stat = path.stat()
                catalogs.append({
                    "name": path.name,
                    "size": stat.st_size,
                    "mtime": datetime.fromtimestamp(stat.st_mtime).strftime("%d.%m.%Y %H:%M"),
                    "recent": bool(since_ts and stat.st_mtime >= since_ts),
                })
            except OSError:
                continue

    if not options.quiet and any((db_dir / name).is_dir() for name in ("coding", "csd")):
        print("Проверка служебных каталогов coding/ и csd/…", file=sys.stderr, flush=True)

    seen_tiny = {str(item["path"]) for item in tiny_files}
    for name in ("coding", "csd"):
        folder = db_dir / name
        if not folder.is_dir():
            continue
        for path in folder.rglob("*"):
            if not path.is_file():
                continue
            try:
                size = path.stat().st_size
            except OSError:
                continue
            service_files.append({"dir": name, "file": path.name, "size": size})
            relative = str(path.relative_to(db_dir))
            if size < 100 and relative not in seen_tiny:
                tiny_files.append({"path": relative, "size": size})
                seen_tiny.add(relative)

    suspicious = empty_files + broken_xml + id_mismatch
    print(f"\nБаза:      {db_dir}")
    if interrupted:
        print("ВНИМАНИЕ: обход прерван, отчёт неполный — ниже только то, что успели проверить.")
    if options.since:
        since_label = datetime.fromtimestamp(since_ts).strftime("%d.%m.%Y %H:%M")
        print(f"Фильтр:    файлы новее {since_label} (пропущено старых: {skipped_old})")
    if selected_types:
        print(f"Типы:      {', '.join(sorted(selected_types))} (пропущено других: {skipped_type})")
    print(f"Файлов:    {total_files} ({size_text(total_bytes)})")
    print(f"Пустых:    {len(empty_files)}")
    print(f"Битых XML: {len(broken_xml)}")
    print(f"ID ≠ путь: {len(id_mismatch)}")
    print(f"Очень маленьких файлов: {len(tiny_files)}")

    if per_type:
        print("\nПо типам объектов (пусто / битых / всего):")
        for type_name, counter in sorted(per_type.items(), key=lambda item: -item[1]["files"]):
            print(f"  {type_name:<28} пусто {counter['empty']:>4}  битых {counter['broken']:>3}  "
                  f"всего {counter['files']:>6}")

    def show(title: str, items: List[Dict[str, object]]) -> None:
        if not items:
            return
        print(f"\n{title} (первые {min(len(items), options.limit)}):")
        for item in items[: options.limit]:
            details = ", ".join(f"{key}={value}" for key, value in item.items() if key != "path")
            print(f"  {item['path']}" + (f"  [{details}]" if details else ""))

    show("Пустые файлы", empty_files)
    show("XML не парсится", broken_xml)
    show("ID не совпадает с путём", id_mismatch)
    show("Подозрительно маленькие", tiny_files)

    if catalogs:
        print("\nКаталоги secondary/:")
        for item in catalogs[: options.limit]:
            flag = "  ← изменён после фильтра" if item.get("recent") else ""
            print(f"  {item['name']:<34} {item['size']:>12} байт  {item['mtime']}{flag}")

    if service_files:
        print(f"\nСлужебные каталоги coding/ и csd/: {len(service_files)} файлов")
        for item in service_files[: min(len(service_files), 10)]:
            print(f"  {item['dir']}/{item['file']} — {item['size']} байт")

    print("\nЧто делать:")
    if empty_files:
        print("  1. Пустые файлы — главная причина «invalid size». Восстановите их из бэкапа")
        print("     или удалите объект через UI E-Staff (он не откроется — значит, битый).")
    if broken_xml:
        print("  2. Обрезанные XML — тоже из бэкапа: файл записался не полностью.")
    if id_mismatch:
        print("  3. Рассинхрон ID и пути — пересобрать каталоги (это делает E-Staff при старте")
        print("     после удаления secondary/*.xdb; операция пишет в базу — только админ/вендор).")
    if not suspicious:
        if options.since and skipped_old == total_files:
            print("  Фильтр по дате отсёк все файлы — ослабьте --since (например, 3d вместо yesterday).")
        elif options.since:
            print("  Среди свежих файлов повреждений нет. Попробуйте расширить окно: --since 7d,")
            print("  либо проверьте каталоги secondary/ и индекс ft/ — они могли перестроиться.")
        else:
            print("  Явных повреждений не найдено. Тогда причина не в данных: смотрите место на диске,")
            print("  права на папку и логи сервера E-Staff, а также целостность индекса ft/.")
    print("\nОтчёт только читает базу и ничего не меняет.")

    if options.out:
        payload = {
            "db": str(db_dir),
            "interrupted": interrupted,
            "partial": interrupted,
            "filters": {
                "since": options.since,
                "types": sorted(selected_types) if selected_types else None,
                "skipped_old": skipped_old,
                "skipped_type": skipped_type,
            },
            "totals": {"files": total_files, "bytes": total_bytes},
            "empty": empty_files,
            "broken_xml": broken_xml,
            "id_mismatch": id_mismatch,
            "tiny": tiny_files,
            "catalogs": catalogs,
            "service": service_files,
            "per_type": {name: dict(counter) for name, counter in per_type.items()},
        }
        Path(options.out).write_text(json.dumps(payload, ensure_ascii=False, indent=2),
                                     encoding="utf-8")
        print(f"Полный отчёт: {Path(options.out).resolve()}")

    return 130 if interrupted else 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    sys.exit(main())
