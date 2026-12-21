#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
estaff_activity.py — кто и что менял в базе E-Staff за указанный период.

Зачем: когда в базе что-то произошло (массовая пересборка каталогов, импорт, странные
ошибки), нужно понять, кто инициировал изменения. В каждом объекте E-Staff есть
doc_info/creation/user_login и doc_info/modification/user_login — по ним видно автора.

Как работает:
  1. обходит каталог obj/ и смотрит время изменения каждого файла;
  2. файлы вне окна даже не открывает — только stat;
  3. у файлов внутри окна читает doc_info и достаёт логин автора;
  4. считает, сколько объектов изменил каждый логин и по каким типам.

Примеры:
    python3 scripts/estaff_activity.py "D:\\EStaff_Server\\data_rcr" \\
        --from "2026-11-18 16:00" --to "2026-11-18 18:00"

    python3 scripts/estaff_activity.py /path/data_rcr --from 2026-11-18 --to 2026-11-19 \\
        --type vacancies,candidates --out activity.json

Только чтение: единственная запись — отчёт по --out, и только вне базы.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional

CREATION_RE = re.compile(r"<creation>(.*?)</creation>", re.DOTALL)
MODIFICATION_RE = re.compile(r"<modification>(.*?)</modification>", re.DOTALL)
USER_LOGIN_RE = re.compile(r"<user_login>(.*?)</user_login>", re.DOTALL)
INET_RE = re.compile(r"<inet_uid>\s*([^<]+)</inet_uid>", re.IGNORECASE)
TYPE_RE = re.compile(r"^obj[/\\]([^/\\]+)[/\\]")


def parse_moment(raw: str) -> float:
    text = raw.strip()
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S",
                "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.strptime(text, fmt).timestamp()
        except ValueError:
            continue
    raise SystemExit(f"Не понял дату: {raw}. Пример: 2026-11-18 16:00")


def walk_files(root: Path):
    stack = [root]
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


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Кто менял объекты E-Staff за период (только чтение).")
    parser.add_argument("input", help="каталог data_rcr")
    parser.add_argument("--from", dest="start", required=True, help="начало окна, 2026-11-18 16:00")
    parser.add_argument("--to", dest="end", required=True, help="конец окна, 2026-11-18 18:00")
    parser.add_argument("--type", default=None, help="типы объектов через запятую")
    parser.add_argument("--limit", type=int, default=20, help="сколько строк в топах")
    parser.add_argument("--out", default=None, help="сохранить отчёт в JSON")
    parser.add_argument("--quiet", action="store_true", help="без прогресса")
    parser.add_argument("--progress-every", type=float, default=None,
                        help="как часто обновлять прогресс, секунды")
    options = parser.parse_args()

    raw = Path(options.input).expanduser()
    db_dir = next((candidate.resolve() for candidate in
                   (raw, raw / "data_rcr", raw / "EStaff_Server" / "data_rcr")
                   if (candidate / "obj").is_dir()), raw.resolve())

    if options.out:
        out_path = Path(options.out).resolve()
        if str(out_path) == str(db_dir) or str(out_path).startswith(str(db_dir) + os.sep):
            print("Отчёт нельзя сохранять внутрь базы E-Staff — выберите путь вне её каталога.",
                  file=sys.stderr)
            return 2

    start_ts, end_ts = parse_moment(options.start), parse_moment(options.end)
    if end_ts <= start_ts:
        raise SystemExit("--to должен быть позже --from")
    selected_types = ({item.strip() for item in (options.type or "").split(",") if item.strip()}
                      or None)

    obj_dir = db_dir / "obj"
    if selected_types:
        roots = [obj_dir / name for name in sorted(selected_types) if (obj_dir / name).is_dir()]
        missing = sorted(selected_types - {path.name for path in roots})
        if missing:
            print(f"Не найдены каталоги типов: {', '.join(missing)}", file=sys.stderr)
        if not roots:
            print("Нечего проверять: ни одного из указанных типов нет в базе.", file=sys.stderr)
            return 2
    else:
        roots = [obj_dir]

    window_text = (f"{datetime.fromtimestamp(start_ts):%d.%m.%Y %H:%M} — "
                   f"{datetime.fromtimestamp(end_ts):%d.%m.%Y %H:%M}")

    print(f"\nЧто делает: ищет объекты, изменённые в окне {window_text},")
    print("и собирает логины авторов из doc_info (creation/modification user_login).")
    print(f"База:  {db_dir}")
    print(f"Смотрю: {', '.join(str(path.relative_to(db_dir)) for path in roots)}")
    print("Режим: только чтение; файлы вне окна не открываются.\n", flush=True)

    console = sys.stderr.isatty()
    interval = options.progress_every if options.progress_every is not None else (0.3 if console else 2.0)
    started = time.time()
    last_report = 0.0
    current_file = ""

    def human(value: float) -> str:
        return f"{int(value):,}".replace(",", " ")

    def plural(number: int, one: str, few: str, many: str) -> str:
        number = abs(int(number)) % 100
        if 11 <= number <= 19:
            return many
        last = number % 10
        return one if last == 1 else (few if 2 <= last <= 4 else many)

    def progress(scanned: int, in_window: int, done: bool = False) -> None:
        nonlocal last_report
        if options.quiet:
            return
        now = time.time()
        if not done and now - last_report < interval:
            return
        last_report = now
        elapsed = max(now - started, 0.001)
        rate = scanned / elapsed
        tail = ""
        if current_file and not done:
            short = current_file if len(current_file) <= 58 else "…" + current_file[-57:]
            tail = f" · сейчас: {short}"
        line = (f"{human(scanned)} {plural(scanned, 'файл', 'файла', 'файлов')} просмотрено · "
                f"в окне {in_window} · {human(rate)} файлов/с · {elapsed:.0f} с{tail}")
        if console and not done:
            print(f"\r  {line}   ", end="", file=sys.stderr, flush=True)
        else:
            print(f"  {line}", file=sys.stderr, flush=True)

    by_type: Dict[str, Counter] = defaultdict(Counter)
    logins: Counter = Counter()
    type_logins: Dict[str, Counter] = defaultdict(Counter)
    with_inet = 0
    samples: List[Dict[str, object]] = []
    total_scanned = 0
    total_in_window = 0
    interrupted = False

    try:
        for root in roots:
            for path in walk_files(root):
                try:
                    stat = path.stat()
                except OSError:
                    continue
                total_scanned += 1
                if not (start_ts <= stat.st_mtime <= end_ts):
                    progress(total_scanned, total_in_window)
                    continue

                rel = path.relative_to(db_dir)
                match = TYPE_RE.match(str(rel))
                if not match or not str(rel).lower().endswith(".xml"):
                    progress(total_scanned, total_in_window)
                    continue
                type_name = match.group(1)
                if selected_types and type_name not in selected_types:
                    progress(total_scanned, total_in_window)
                    continue

                total_in_window += 1
                current_file = str(rel)
                by_type[type_name]["files"] += 1
                progress(total_scanned, total_in_window)

                try:
                    text = path.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    continue

                def login_in(pattern) -> Optional[str]:
                    block = pattern.search(text)
                    if not block:
                        return None
                    login = USER_LOGIN_RE.search(block.group(1))
                    return login.group(1).strip() if login else None

                author = login_in(MODIFICATION_RE) or login_in(CREATION_RE) or "—"
                logins[author] += 1
                type_logins[type_name][author] += 1
                if INET_RE.search(text):
                    with_inet += 1
                if len(samples) < options.limit:
                    samples.append({
                        "type": type_name,
                        "path": str(rel),
                        "author": author,
                        "mtime": datetime.fromtimestamp(stat.st_mtime).strftime("%d.%m.%Y %H:%M"),
                    })
    except KeyboardInterrupt:
        interrupted = True
        print("\nПрервано пользователем — показываю то, что успел собрать.", file=sys.stderr)

    progress(total_scanned, total_in_window, done=True)

    print(f"\nОкно:      {window_text}", flush=True)
    print(f"Просмотрено: {total_scanned} {plural(total_scanned, 'файл', 'файла', 'файлов')}")
    print(f"В окне:      {total_in_window} {plural(total_in_window, 'объект', 'объекта', 'объектов')}")
    if interrupted:
        print("ВНИМАНИЕ: обход прерван, данные неполные.")
    if selected_types:
        print(f"Каталоги:  {', '.join(str(path.relative_to(db_dir)) for path in roots)}")

    if not total_in_window:
        print("\nВ этом окне изменений нет. Проверьте время (часовой пояс сервера) "
              "или расширьте окно.")
        return 0

    print("\nПо типам объектов:")
    for type_name, counter in sorted(by_type.items(), key=lambda item: -item[1]["files"]):
        top = ", ".join(f"{login} ({count})" for login, count in
                        type_logins[type_name].most_common(3))
        print(f"  {type_name:<26} файлов {counter['files']:>6}   авторы: {top}")

    print(f"\nТоп авторов изменений ({min(options.limit, len(logins))}):")
    for login, count in logins.most_common(options.limit):
        share = count / total_in_window * 100
        print(f"  {login:<28} {count:>6}  ({share:.0f}%)")

    if with_inet:
        print(f"\nОбъектов с inet_uid (импорт с hh.ru): {with_inet} "
              f"({with_inet / total_in_window * 100:.0f}% изменённых)")

    print("\nКак читать результат:")
    print("  · один логин и сотни объектов → массовый импорт или скрипт под этой учёткой;")
    print("  · много объектов с inet_uid → импорт резюме с hh.ru;")
    print("  · автор «—» → изменения системные (пересборка, миграция), а не человек;")
    print("  · изменения по всем типам сразу → скорее всего перезапуск сервера или")
    print("    обновление E-Staff, а не ручная правка.")

    if options.out:
        payload = {
            "db": str(db_dir),
            "window": {"from": options.start, "to": options.end},
            "interrupted": interrupted,
            "scanned": total_scanned,
            "total": total_in_window,
            "by_type": {name: dict(counter) for name, counter in by_type.items()},
            "logins": logins.most_common(),
            "with_inet_uid": with_inet,
            "samples": samples,
        }
        Path(options.out).write_text(json.dumps(payload, ensure_ascii=False, indent=2),
                                     encoding="utf-8")
        print(f"\nПолный отчёт: {Path(options.out).resolve()}")

    return 130 if interrupted else 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    sys.exit(main())
