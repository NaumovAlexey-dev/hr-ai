#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
estaff_check_xml.py — проверка и починка битых тегов в XML-объектах E-Staff.

Проблема: при импорте (hh.ru) у части объектов тег записывается с ошибкой —
например «photo>» вместо «<photo>», «<data» вместо «<data>», «</content_type»
вместо «</content_type>». Такой XML не парсится, платформа падает на нём:
«Unknown object property», а затем «FlushRow(): invalid size».

Скрипт проверяет ВСЕ теги, а не один конкретный:

  --find (по умолчанию)  строго парсит каждый файл и для каждого битого показывает:
                         путь, точную позицию ошибки и фрагмент текста вокруг неё.
  --fix                  чинит типовые поломки (нет < / нет > / сырой &),
                         перед каждой правкой делает .bak и проверяет, что XML стал валидным.

Проверяются каталоги obj/<тип>; по умолчанию candidates, через --type можно задать
несколько или «all» для всех типов.

Важно: --fix пишет в объекты — сервер E-Staff должен быть ОСТАНОВЛЕН, сделайте копию базы,
а после починки пересоберите каталог и переиндексируйте полнотекстовый поиск.

Примеры:
    python3 estaff_check_xml.py "D:\\EStaff_Server\\data_rcr"
    python3 estaff_check_xml.py "D:\\EStaff_Server\\data_rcr" --type candidates,vacancies
    python3 estaff_check_xml.py "D:\\EStaff_Server\\data_rcr" --type all --out broken.json
    python3 estaff_check_xml.py "D:\\EStaff_Server\\data_rcr" --fix --out fixed.json
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Dict, List, Optional

import xml.etree.ElementTree as ET

# строка-тег: «tag>» (нет <), «<tag» (нет >), «</tag» (нет >)
TAG_MISSING_LT = re.compile(r"^[A-Za-z_][\w.:-]*>$")
TAG_MISSING_GT = re.compile(r"^</?[A-Za-z_][\w.:-]*(?:\s+[^<>]*)?$")
# сырой & не из известной сущности
UNESCAPED_AMP = re.compile(r"&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)")


def xml_error(text: str) -> Optional[str]:
    try:
        ET.fromstring(text)
        return None
    except ET.ParseError as error:
        return f"{error}"


def error_context(text: str) -> str:
    try:
        ET.fromstring(text)
        return ""
    except ET.ParseError as error:
        position = getattr(error, "position", None)
        if not isinstance(position, int) or position < 0:
            return ""
        start = max(0, position - 50)
        end = min(len(text), position + 50)
        return text[start:end].replace("\n", "¶")


def find_broken_tag_lines(text: str) -> List[str]:
    result = []
    for line in text.splitlines():
        stripped = line.strip()
        if TAG_MISSING_LT.match(stripped) or TAG_MISSING_GT.match(stripped):
            result.append(stripped)
    return result


def repair_text(text: str) -> str:
    lines = text.splitlines(keepends=True)
    for index, line in enumerate(lines):
        stripped = line.strip()
        if TAG_MISSING_LT.match(stripped):
            lines[index] = line.replace(stripped, f"<{stripped}")
    repaired = "".join(lines)
    return UNESCAPED_AMP.sub("&amp;", repaired)


def object_files(db_dir: Path, types: List[str]):
    obj_dir = db_dir / "obj"
    if not obj_dir.is_dir():
        return
    roots = ([obj_dir] if "all" in types
             else [obj_dir / name for name in types if (obj_dir / name).is_dir()])
    for root in roots:
        for path in root.rglob("*.xml"):
            if path.is_file():
                yield path


def main() -> int:
    parser = argparse.ArgumentParser(description="Проверка и починка битых тегов XML E-Staff")
    parser.add_argument("input", help="каталог data_rcr")
    parser.add_argument("--type", default="candidates",
                        help="типы через запятую или «all» (по умолчанию candidates)")
    parser.add_argument("--fix", action="store_true", help="починить (с бэкапом .bak)")
    parser.add_argument("--out", default=None, help="сохранить список в JSON (вне базы)")
    parser.add_argument("--limit", type=int, default=0, help="остановиться после N найденных (0 — все)")
    parser.add_argument("--quiet", action="store_true", help="без прогресса")
    options = parser.parse_args()

    raw = Path(options.input).expanduser()
    db_dir = next((candidate.resolve() for candidate in
                   (raw, raw / "data_rcr", raw / "EStaff_Server" / "data_rcr")
                   if (candidate / "obj").is_dir()), raw.resolve())

    if options.out:
        out_path = Path(options.out).resolve()
        if str(out_path) == str(db_dir) or str(out_path).startswith(str(db_dir) + os.sep):
            print("Отчёт нельзя сохранять внутрь базы E-Staff.", file=sys.stderr)
            return 2

    types = [item.strip() for item in options.type.split(",") if item.strip()] or ["candidates"]

    started = time.time()
    last_report = 0.0
    scanned = 0
    found: List[dict] = []

    def human(value: float) -> str:
        return f"{int(value):,}".replace(",", " ")

    def progress(force: bool = False) -> None:
        nonlocal last_report
        if options.quiet:
            return
        now = time.time()
        if not force and now - last_report < 1.0:
            return
        last_report = now
        rate = scanned / max(now - started, 0.001)
        print(f"\r  {human(scanned)} файлов · {human(rate)}/с · найдено {len(found)}   ",
              end="", file=sys.stderr, flush=True)

    if not options.quiet:
        print(f"Проверяю теги в obj/{', '.join(types)} — {db_dir}", file=sys.stderr)

    for path in object_files(db_dir, types):
        scanned += 1
        progress()
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue

        error = xml_error(text)
        bad_lines = find_broken_tag_lines(text)
        raw_amps = len(UNESCAPED_AMP.findall(text))
        if error is None and not bad_lines and not raw_amps:
            continue

        entry: dict = {
            "path": str(path.relative_to(db_dir)),
            "bad_tags": bad_lines,
            "raw_amp": raw_amps,
            "parse_error": error,
            "context": error_context(text) if error else "",
        }

        if options.fix:
            repaired = repair_text(text)
            if repaired == text:
                entry["fixed"] = False
                entry["reason"] = "нет типовой поломки — нужна ручная правка"
            elif xml_error(repaired) is None:
                backup = path.with_suffix(path.suffix + ".bak")
                try:
                    backup.write_text(text, encoding="utf-8")
                    path.write_text(repaired, encoding="utf-8")
                    entry["fixed"] = True
                    entry["backup"] = backup.name
                except OSError as exc:
                    entry["fixed"] = False
                    entry["fix_error"] = str(exc)
            else:
                entry["fixed"] = False
                entry["reason"] = "после автоправки XML всё ещё не валиден — нужна ручная правка"

        found.append(entry)
        if options.limit and len(found) >= options.limit:
            break

    progress(force=True)
    if not options.quiet:
        print(file=sys.stderr)

    print(f"\nПроверено файлов: {scanned}")
    print(f"Найдено битых:    {len(found)}")
    if options.fix:
        print(f"Исправлено:       {sum(1 for item in found if item.get('fixed'))}")

    for item in found:
        status = "ИСПРАВЛЕН" if item.get("fixed") else "битый"
        parts = []
        if item.get("bad_tags"):
            parts.append("битые теги: " + ", ".join(repr(tag) for tag in item["bad_tags"]))
        if item.get("raw_amp"):
            parts.append(f"сырых &: {item['raw_amp']}")
        if item.get("parse_error"):
            parts.append(f"парсер: {item['parse_error']}")
        if item.get("context"):
            parts.append(f"рядом: …{item['context']}…")
        if item.get("backup"):
            parts.append(f"бэкап {item['backup']}")
        if item.get("reason") or item.get("fix_error"):
            parts.append(str(item.get("reason") or item.get("fix_error")))
        print(f"  {status:<10} {item['path']}")
        for part in parts:
            print(f"            {part}")

    if options.out:
        Path(options.out).write_text(json.dumps({"scanned": scanned, "found": found},
                                                ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\nОтчёт: {Path(options.out).resolve()}")

    if options.fix and any(item.get("fixed") for item in found):
        print("\nДальше: пересобрать каталог и переиндексировать полнотекстовый поиск.")
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    sys.exit(main())
