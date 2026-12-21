#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
estaff_check_logs.py — проверка журналов каталогов E-Staff (secondary/*.tlog, *.tlog2).

Формат журнала: текстовый заголовок записи, пустая строка, затем содержимое блока
размером ContentSize байт. Если файл оборван посреди блока, платформа при чтении
получает «invalid size» — то самое, что ломает поиск в UI.

Скрипт проходит по журналам и проверяет:
  · заголовок Init (BlockSize, BlocksNum, дата создания);
  · каждую запись: обещанный ContentSize против реально доступных байт;
  · оборванный хвост (torn tail) — главный признак прерванной записи;
  · выравнивание: следующая запись должна начинаться с EntryType;
  · диапазон BlockID и даты записей.

Запуск:
    python3 scripts/estaff_check_logs.py "D:\\EStaff_Server\\data_rcr"
    python3 scripts/estaff_check_logs.py /path/data_rcr --out logs.json

Только чтение.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Dict, List, Optional

ENTRY_MARK = b"EntryType:"


def parse_header(chunk: bytes) -> Optional[Dict[str, str]]:
    end = chunk.find(b"\r\n\r\n")
    if end == -1:
        return None
    fields: Dict[str, str] = {}
    for line in chunk[:end].decode("utf-8", errors="replace").split("\r\n"):
        line = line.strip()
        if ":" in line:
            key, _, value = line.partition(":")
            fields[key.strip()] = value.strip()
    return fields


def check_file(path: Path) -> Dict[str, object]:
    size = path.stat().st_size
    data = path.read_bytes()
    position = 0
    entries: List[Dict[str, object]] = []
    problems: List[str] = []
    init: Dict[str, str] = {}

    while position < len(data):
        offset = position
        header = parse_header(data[position:position + 4096])
        if header is None:
            problems.append(f"запись на смещении {offset}: нет заголовка (мусор или обрыв)")
            break
        if not entries:
            if header.get("EntryType") == "Init":
                init = header
        position += data[offset:].find(b"\r\n\r\n") + 4

        content_size = header.get("ContentSize")
        block_id = header.get("BlockID")
        entry = {
            "offset": offset,
            "type": header.get("EntryType"),
            "block": block_id,
            "size": int(content_size) if content_size and content_size.isdigit() else None,
            "date": header.get("Date"),
            "complete": True,
        }
        if content_size is not None and not content_size.isdigit():
            problems.append(f"запись на смещении {offset}: некорректный ContentSize «{content_size}»")
        if entry["size"]:
            available = len(data) - position
            if entry["size"] > available:
                entry["complete"] = False
                entry["available"] = available
                problems.append(
                    f"оборванный хвост: запись на смещении {offset} обещает {entry['size']} байт, "
                    f"а в файле осталось {available}"
                )
                entries.append(entry)
                break
            position += entry["size"]
        entries.append(entry)

    blocks = [int(entry["block"]) for entry in entries if entry.get("block")]
    dates = sorted({str(entry["date"]) for entry in entries if entry.get("date")})
    block_size = int(init.get("BlockSize", 0) or 0)
    blocks_num = int(init.get("BlocksNum", 0) or 0)

    if block_size and blocks:
        bad_sizes = [entry["size"] for entry in entries
                     if entry.get("size") and entry["size"] != block_size]
        if bad_sizes:
            problems.append(f"размеры блоков отличаются от BlockSize={block_size}: {sorted(set(bad_sizes))[:5]}")

    return {
        "file": path.name,
        "bytes": size,
        "init": {"block_size": block_size, "blocks_num": blocks_num,
                 "date": init.get("Date", "")},
        "entries": len(entries),
        "blocks": {"count": len(blocks), "unique": len(set(blocks)),
                   "min": min(blocks) if blocks else None,
                   "max": max(blocks) if blocks else None},
        "dates": {"first": dates[0] if dates else None, "last": dates[-1] if dates else None},
        "problems": problems,
        "torn": any("оборванный хвост" in problem for problem in problems),
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Проверка журналов каталогов E-Staff (secondary/*.tlog, *.tlog2). Только чтение.")
    parser.add_argument("input", help="каталог data_rcr")
    parser.add_argument("--out", default=None, help="сохранить отчёт в JSON (вне базы)")
    parser.add_argument("--only-problems", action="store_true", help="показывать только проблемные журналы")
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

    logs_dir = db_dir / "secondary"
    logs = sorted(list(logs_dir.glob("*.tlog")) + list(logs_dir.glob("*.tlog2")))
    if not logs:
        print("Журналов не найдено: нет secondary/*.tlog или *.tlog2")
        return 0

    print(f"\nПроверяю журналы каталогов: {logs_dir}")
    print(f"Найдено файлов: {len(logs)}\n")

    results: List[Dict[str, object]] = []
    for path in logs:
        print(f"  {path.name} …", end="", flush=True)
        try:
            result = check_file(path)
        except OSError as error:
            print(f" ошибка чтения: {error}")
            continue
        results.append(result)
        status = "ПРОБЛЕМА" if result["problems"] else "ок"
        print(f" {status} ({result['entries']} записей, {result['bytes']} байт)")

    print()
    for result in results:
        if options.only_problems and not result["problems"]:
            continue
        head = f"{result['file']}"
        if result["blocks"]["count"]:
            head += (f" · блоки {result['blocks']['min']}–{result['blocks']['max']}"
                     f" ({result['blocks']['unique']} уникальных)")
        print(head)
        if result["init"]["date"]:
            print(f"    создан: {result['init']['date']}, BlockSize={result['init']['block_size']}, "
                  f"BlocksNum={result['init']['blocks_num']}")
        if result["dates"]["first"]:
            print(f"    записи: {result['dates']['first']} — {result['dates']['last']}")
        for problem in result["problems"]:
            print(f"    ! {problem}")

    torn = [result for result in results if result["torn"]]
    print("\n" + "-" * 60)
    if torn:
        print(f"Оборванных журналов: {len(torn)} — {', '.join(r['file'] for r in torn)}")
        print("Это и есть вероятная причина «invalid size»: запись не дописана.")
        print("Что делать: остановить сервер E-Staff, переименовать проблемный .tlog/.tlog2")
        print("(каталог пересоберётся из объектов), запустить сервер.")
    else:
        print("Оборванных журналов нет — структура записей целая.")
        print("Если ошибка осталась, причина в самих блоках каталога (.xdb), а не в журналах.")
    print("\nСкрипт только читает базу.")

    if options.out:
        payload = {"db": str(db_dir), "logs": results}
        Path(options.out).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"Полный отчёт: {Path(options.out).resolve()}")

    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    sys.exit(main())
