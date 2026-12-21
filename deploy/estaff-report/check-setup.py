#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
check-setup.py — самопроверка комплекта перед постановкой на расписание.

Проверяет: Python, наличие файлов рядом, конфиг, доступ к базе, права на запись,
пути вне базы, сборку письма. По желанию отправляет тестовое письмо.

Запуск:
    python3 check-setup.py                       # только проверки
    python3 check-setup.py --send-test           # плюс тестовое письмо
    python3 check-setup.py --config my.json
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REQUIRED_FILES = ("estaff_daily_report.py", "mail_report.py", "run_daily.py")
problems: list[str] = []
notes: list[str] = []


def check(name: str, ok: bool, detail: str = "", critical: bool = True) -> None:
    print(f"{'✓' if ok else '✗'} {name}" + (f" — {detail}" if detail else ""))
    if not ok:
        (problems if critical else notes).append(f"{name}: {detail}" if detail else name)


def main() -> int:
    parser = argparse.ArgumentParser(description="Самопроверка комплекта ежедневного отчёта")
    parser.add_argument("--config", default="estaff-daily.json", help="файл конфигурации")
    parser.add_argument("--send-test", action="store_true", help="отправить тестовое письмо")
    options = parser.parse_args()

    print(f"Проверка комплекта в {HERE}\n")

    # 1. Python
    check("Python", sys.version_info >= (3, 8), sys.version.split()[0])

    # 2. файлы рядом
    for name in REQUIRED_FILES:
        check(f"файл {name}", (HERE / name).is_file())

    # 3. конфиг
    config_path = Path(options.config)
    if not config_path.is_absolute():
        config_path = HERE / config_path
    config = None
    if not config_path.is_file():
        check("конфиг", False, f"не найден: {config_path}")
    else:
        try:
            config = json.loads(config_path.read_text(encoding="utf-8"))
            check("конфиг", True, str(config_path))
        except ValueError as error:
            check("конфиг", False, f"невалидный JSON: {error}")

    if not config:
        print("\nБез конфига дальше проверять нечего.")
        return 1

    # 4. база
    db_dir = Path(str(config.get("db") or "")).expanduser()
    check("путь к базе задан", bool(str(config.get("db") or "")), str(db_dir))
    check("база существует", db_dir.is_dir(), str(db_dir))
    check("это data_rcr (есть obj/)", (db_dir / "obj").is_dir(), str(db_dir / "obj"))

    # 5. пути вне базы
    base = db_dir.resolve() if db_dir.exists() else db_dir
    for key, label in (("out_dir", "папка отчётов"), ("logs_dir", "папка логов"), ("cache", "кэш")):
        raw = config.get(key)
        if not raw:
            check(f"{label} задан", False, f"ключ {key}")
            continue
        target = Path(str(raw)).expanduser().resolve()
        inside = str(target) == str(base) or str(target).startswith(str(base) + os.sep)
        check(f"{label} вне базы", not inside, str(target))

    # 6. права на запись
    for key, label in (("out_dir", "папку отчётов"), ("logs_dir", "папку логов")):
        raw = config.get(key)
        if not raw:
            continue
        directory = Path(str(raw)).expanduser()
        try:
            directory.mkdir(parents=True, exist_ok=True)
            probe = directory / ".check-write"
            probe.write_text("ok", encoding="utf-8")
            probe.unlink()
            check(f"запись в {label}", True, str(directory))
        except OSError as error:
            check(f"запись в {label}", False, str(error))

    # 7. кэш
    cache = Path(str(config.get("cache") or "")).expanduser()
    if cache.parent and not cache.parent.exists():
        check("папка кэша существует", False, str(cache.parent), critical=False)
    else:
        check("папка кэша существует", True, str(cache.parent))

    # 8. почта
    mail = config.get("mail") or {}
    if not mail:
        check("секция mail", False, "письма отправляться не будут", critical=False)
    else:
        backend = str(mail.get("backend") or "smtp")
        check("секция mail", True, f"backend={backend}")
        check("отправитель задан", bool(mail.get("from")), str(mail.get("from") or ""))
        to = mail.get("to") or []
        if isinstance(to, str):
            to = [item.strip() for item in to.split(",") if item.strip()]
        check("получатели заданы", bool(to), ", ".join(to))

        if backend == "smtp":
            check("SMTP host задан", bool(mail.get("host")), str(mail.get("host") or ""))
            env_name = mail.get("password_env")
            if env_name:
                check(f"переменная {env_name}", bool(os.environ.get(str(env_name))),
                      "не задана" if not os.environ.get(str(env_name)) else "задана",
                      critical=False)
        elif backend == "graph":
            for key in ("tenant_id", "client_id"):
                check(f"graph {key}", bool(mail.get(key)), str(mail.get(key) or ""))
            env_name = mail.get("client_secret_env")
            if env_name:
                check(f"переменная {env_name}", bool(os.environ.get(str(env_name))),
                      critical=False)

        # сборка письма без отправки
        try:
            sys.path.insert(0, str(HERE))
            import mail_report  # noqa: PLC0415

            preview = Path(str(config.get("out_dir") or HERE)) / "mail-preview.eml"
            mail_report.save_eml(
                {"date": None, "blocks": [], "stats": {}}, mail, None, preview
            )
            check("письмо собирается", True, str(preview))
        except Exception as error:  # noqa: BLE001
            check("письмо собирается", False, f"{type(error).__name__}: {error}")

        if options.send_test and backend:
            try:
                sys.path.insert(0, str(HERE))
                import mail_report  # noqa: PLC0415

                test_config = dict(mail)
                test_config["subject"] = "Проверка отправки отчёта"
                ok, info = mail_report.send(
                    {"date": None, "blocks": [], "stats": {}}, test_config, None
                )
                check("тестовое письмо", ok, info)
            except Exception as error:  # noqa: BLE001
                check("тестовое письмо", False, f"{type(error).__name__}: {error}")

    print("\n" + "-" * 60)
    if problems:
        print(f"Проблем: {len(problems)}")
        for item in problems:
            print(f"  • {item}")
        print("\nИсправьте и запустите проверку снова.")
        return 1
    if notes:
        print("Предупреждения:")
        for item in notes:
            print(f"  • {item}")
    print("Всё готово. Следующие шаги:")
    print("  1. python3 run_daily.py --config estaff-daily.json --dry-run")
    print("  2. python3 run_daily.py --config estaff-daily.json")
    print("  3. поставить в планировщик: create-task.cmd (Windows) или cron/systemd (Linux)")
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    sys.exit(main())
