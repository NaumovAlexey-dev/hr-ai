#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
run_daily.py — запуск ежедневного отчёта по расписанию.

Зачем обёртка, если есть сам отчёт: планировщику нужны понятные вещи —
лог, код возврата, защита от наложения запусков и уборка старых файлов.
Скрипт отчёта про это ничего не знает и знать не должен.

Что делает:
  1. читает настройки из JSON-конфига (пути, время хранения, доп. аргументы);
  2. берёт блокировку — если предыдущий запуск ещё идёт, второй не стартует;
  3. запускает отчёт, весь вывод пишет в лог с датой;
  4. удаляет отчёты и логи старше N дней;
  5. возвращает код: 0 — успех, 1 — ошибка (планировщик покажет сбой).

Пример:
    python3 scripts/run_daily.py --config /opt/hr/estaff-daily.json
    python3 scripts/run_daily.py --db /srv/estaff/data_rcr --out-dir /opt/hr/reports
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from contextlib import redirect_stderr, redirect_stdout
from datetime import date, datetime
from pathlib import Path
from typing import Any, Dict, List

SCRIPT_DIR = Path(__file__).resolve().parent
LOCK_STALE_SECONDS = 6 * 60 * 60  # зависшую блокировку снимаем через 6 часов

DEFAULTS: Dict[str, Any] = {
    "db": "",
    "out_dir": "reports",
    "cache": "estaff-cache.sqlite",
    "logs_dir": "logs",
    "keep_days": 90,
    "extra_args": [],
}


def load_config(path: Path) -> Dict[str, Any]:
    config = dict(DEFAULTS)
    if path:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise SystemExit("Конфиг должен быть JSON-объектом")
        config.update({key: value for key, value in data.items() if value is not None})
    return config


def ensure_outside(path: Path, db_dir: Path, what: str) -> None:
    target, base = path.resolve(), db_dir.resolve()
    if target == base or str(target).startswith(str(base) + os.sep):
        raise SystemExit(f"{what} нельзя хранить внутри базы E-Staff ({base})")


def acquire_lock(lock_path: Path) -> bool:
    """True — блокировка взята, False — уже идёт другой запуск."""
    try:
        if lock_path.exists() and time.time() - lock_path.stat().st_mtime > LOCK_STALE_SECONDS:
            print(f"снимаю зависшую блокировку: {lock_path}")
            lock_path.unlink(missing_ok=True)
        descriptor = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        return False
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        handle.write(f"pid={os.getpid()} started={datetime.now().isoformat(timespec='seconds')}\n")
    return True


def release_lock(lock_path: Path) -> None:
    lock_path.unlink(missing_ok=True)


def cleanup(directory: Path, patterns: List[str], keep_days: int) -> int:
    if keep_days <= 0 or not directory.is_dir():
        return 0
    deadline = time.time() - keep_days * 86400
    removed = 0
    for pattern in patterns:
        for path in directory.glob(pattern):
            try:
                if path.is_file() and path.stat().st_mtime < deadline:
                    path.unlink()
                    removed += 1
            except OSError:
                continue
    return removed


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="run_daily.py",
        description="Запуск ежедневного отчёта E-Staff по расписанию (лог, блокировка, ротация).",
    )
    parser.add_argument("--config", default=None, help="JSON-конфиг с путями и параметрами")
    parser.add_argument("--db", default=None, help="путь к живой папке data_rcr")
    parser.add_argument("--out-dir", dest="out_dir", default=None, help="куда складывать отчёты")
    parser.add_argument("--cache", default=None, help="файл кэша (вне базы)")
    parser.add_argument("--logs-dir", dest="logs_dir", default=None, help="куда писать логи")
    parser.add_argument("--keep-days", dest="keep_days", type=int, default=None,
                        help="сколько дней хранить отчёты и логи")
    parser.add_argument("--no-mail", action="store_true",
                        help="не отправлять письмо, даже если секция mail есть в конфиге")
    parser.add_argument("--dry-run", action="store_true", help="показать, что будет запущено")
    return parser


def main(argv: List[str] | None = None) -> int:
    options = build_parser().parse_args(argv)
    config = load_config(Path(options.config) if options.config else None)  # type: ignore[arg-type]

    for key in ("db", "out_dir", "cache", "logs_dir", "keep_days"):
        value = getattr(options, key, None)
        if value is not None:
            config[key] = value

    if not config["db"]:
        print("Не задан путь к базе: --db или \"db\" в конфиге", file=sys.stderr)
        return 2

    db_dir = Path(config["db"]).expanduser()
    if not (db_dir / "obj").is_dir():
        print(f"Не похоже на живой каталог data_rcr: {db_dir}", file=sys.stderr)
        return 2

    out_dir = Path(config["out_dir"]).expanduser()
    logs_dir = Path(config["logs_dir"]).expanduser()
    cache_path = Path(config["cache"]).expanduser()
    ensure_outside(out_dir, db_dir, "Папка отчётов")
    ensure_outside(logs_dir, db_dir, "Папка логов")
    ensure_outside(cache_path, db_dir, "Кэш")

    out_dir.mkdir(parents=True, exist_ok=True)
    logs_dir.mkdir(parents=True, exist_ok=True)

    today = date.today().isoformat()
    report_path = out_dir / f"estaff-daily-{today}.xlsx"
    log_path = logs_dir / f"estaff-daily-{today}.log"

    if options.dry_run:
        print(f"база:     {db_dir}")
        print(f"отчёт:    {report_path}")
        print(f"кэш:      {cache_path}")
        print(f"лог:      {log_path}")
        return 0

    lock_path = logs_dir / ".run.lock"
    if not acquire_lock(lock_path):
        message = (f"{datetime.now().isoformat(timespec='seconds')} пропуск: "
                   f"уже выполняется другой запуск (блокировка {lock_path})")
        with log_path.open("a", encoding="utf-8") as log:
            print(message, file=log)
        print(message, file=sys.stderr)
        return 0

    started = time.time()
    try:
        if str(SCRIPT_DIR) not in sys.path:
            sys.path.insert(0, str(SCRIPT_DIR))
        import estaff_daily_report  # noqa: PLC0415 — импорт нужен после настройки sys.path

        args = [str(db_dir), f"--out={report_path}", f"--cache={cache_path}"]
        args.extend(str(item) for item in config.get("extra_args", []))

        collected: Dict[str, Any] = {}
        with log_path.open("a", encoding="utf-8") as log:
            with redirect_stdout(log), redirect_stderr(log):
                print(f"\n=== {datetime.now().isoformat(timespec='seconds')} запуск отчёта ===")
                print("аргументы:", " ".join(args))
                code = estaff_daily_report.main(args, collected)
                print(f"=== завершено за {time.time() - started:.1f} с, код {code} ===")

        removed = cleanup(out_dir, ["estaff-daily-*.xlsx"], int(config["keep_days"]))
        removed += cleanup(logs_dir, ["estaff-daily-*.log"], int(config["keep_days"]))
    except Exception as error:  # noqa: BLE001 — планировщику нужен код, а не трассировка
        with log_path.open("a", encoding="utf-8") as log:
            import traceback  # noqa: PLC0415
            traceback.print_exc(file=log)
        print(f"ошибка: {error}", file=sys.stderr)
        return 1
    finally:
        release_lock(lock_path)

    mail_code = 0
    mail_config = config.get("mail") or {}
    if code == 0 and mail_config and not options.no_mail:
        report_data = collected.get("report")
        if not report_data:
            mail_code = 3
            message = "письмо: не удалось получить данные отчёта"
        else:
            import mail_report  # noqa: PLC0415 — модуль рядом с этим скриптом
            ok, info = mail_report.send(report_data, mail_config, report_path)
            mail_code = 0 if ok else 3
            message = ("письмо отправлено: " if ok else "письмо, ошибка: ") + info
        with log_path.open("a", encoding="utf-8") as log:
            print(message, file=log)
        print(message, file=sys.stdout if mail_code == 0 else sys.stderr)

    size = report_path.stat().st_size if report_path.exists() else 0
    print(f"готово за {time.time() - started:.1f} с: {report_path} ({size} байт)")
    if removed:
        print(f"удалено старых файлов: {removed}")
    print(f"лог: {log_path}")
    return code or mail_code


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    sys.exit(main())
