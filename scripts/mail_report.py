#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mail_report.py — отправка ежедневного отчёта ответственным специалистам.

Поддерживаются два транспорта:

  smtp   — Exchange on-prem или релей: smtplib, STARTTLS/SSL, обычная аутентификация.
           Годится, когда в компании есть SMTP-релей, принимающий письма от сервисной учётки.
  graph  — Exchange Online / Microsoft 365: Microsoft Graph sendMail,
           авторизация приложением (client credentials). Без сторонних библиотек.

Проверка без отправки:

    python3 scripts/mail_report.py --config mail.json --report out.xlsx --dry-run

создаст .eml-файл — его можно открыть в Outlook/Thunderbird и посмотреть письмо целиком.

Конфиг (секция "mail" в estaff-daily.json):

    {
      "backend": "smtp",
      "host": "mail.company.ru",
      "port": 587,
      "use_tls": true,
      "from": "hr-report@company.ru",
      "username": "hr-report@company.ru",
      "password_env": "ESTAFF_SMTP_PASSWORD",
      "to": ["hr@company.ru"],
      "cc": []
    }

    {
      "backend": "graph",
      "tenant_id": "...", "client_id": "...",
      "client_secret_env": "ESTAFF_GRAPH_SECRET",
      "from": "hr-report@company.ru",
      "to": ["hr@company.ru"]
    }

Пароли в файл не пишем: только имя переменной окружения.
"""

from __future__ import annotations

import argparse
import base64
import json
import mimetypes
import os
import smtplib
import ssl
import sys
import urllib.error
import urllib.request
from datetime import date, datetime
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

GRAPH_TOKEN_URL = "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token"
GRAPH_SEND_URL = "https://graph.microsoft.com/v1.0/users/{sender}/sendMail"


# ─────────────────────────── текст письма ───────────────────────────

def _ru_plural(number: int, one: str, few: str, many: str) -> str:
    number = abs(int(number)) % 100
    if 11 <= number <= 19:
        return many
    last = number % 10
    return one if last == 1 else (few if 2 <= last <= 4 else many)


def build_subject(report: Dict[str, Any], config: Dict[str, Any]) -> str:
    template = config.get("subject") or "Отчёт по интервью за {date}"
    return template.format(date=_pretty_date(report.get("date")))


def _pretty_date(value: Optional[str]) -> str:
    if not value:
        return date.today().strftime("%d.%m.%Y")
    try:
        return datetime.strptime(str(value), "%Y-%m-%d").strftime("%d.%m.%Y")
    except ValueError:
        return str(value)


def summary_rows(report: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Строка на рекрутёра: сколько назначено, проведено и с пробелами в карточке."""
    result = []
    for block in report.get("blocks", []):
        gaps = sum(1 for row in block["assigned"] + block["conducted"]
                   if int(row["percent"]) < 100)
        result.append({
            "recruiter": block["recruiter"],
            "assigned": len(block["assigned"]),
            "conducted": len(block["conducted"]),
            "gaps": gaps,
        })
    return result


def build_text(report: Dict[str, Any]) -> str:
    stats = report.get("stats", {})
    rows = summary_rows(report)
    lines = [
        f"Отчёт по интервью за {_pretty_date(report.get('date'))}.",
        "",
        f"Назначено на завтра: {stats.get('assigned', 0)}",
        f"Проведено сегодня:   {stats.get('conducted', 0)}",
        f"Рекрутёров:          {stats.get('recruiters', 0)}",
        f"Карточек с пробелами: {stats.get('cards_with_gaps', 0)} из {stats.get('rows', 0)}",
        "",
    ]
    if rows:
        lines.append("По рекрутёрам:")
        for row in rows:
            lines.append(
                f"  {row['recruiter']}: назначено {row['assigned']}, "
                f"проведено {row['conducted']}, с пробелами {row['gaps']}"
            )
        lines.append("")
    lines.append("Подробности — во вложении (xlsx).")
    return "\n".join(lines)


def build_html(report: Dict[str, Any]) -> str:
    stats = report.get("stats", {})
    rows = summary_rows(report)
    table = "".join(
        f"<tr><td style='padding:6px 10px;border-bottom:1px solid #e5e7eb'>{row['recruiter']}</td>"
        f"<td style='padding:6px 10px;border-bottom:1px solid #e5e7eb;text-align:right'>{row['assigned']}</td>"
        f"<td style='padding:6px 10px;border-bottom:1px solid #e5e7eb;text-align:right'>{row['conducted']}</td>"
        f"<td style='padding:6px 10px;border-bottom:1px solid #e5e7eb;text-align:right'>{row['gaps']}</td></tr>"
        for row in rows
    )
    return f"""<html><body style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1b2430">
<p>Отчёт по интервью за <b>{_pretty_date(report.get('date'))}</b>.</p>
<table style="border-collapse:collapse;font-size:14px;margin:8px 0 14px">
<tr><td style="padding:6px 10px">Назначено на завтра</td><td style="padding:6px 10px"><b>{stats.get('assigned', 0)}</b></td></tr>
<tr><td style="padding:6px 10px">Проведено сегодня</td><td style="padding:6px 10px"><b>{stats.get('conducted', 0)}</b></td></tr>
<tr><td style="padding:6px 10px">Рекрутёров</td><td style="padding:6px 10px"><b>{stats.get('recruiters', 0)}</b></td></tr>
<tr><td style="padding:6px 10px">Карточек с пробелами</td><td style="padding:6px 10px"><b>{stats.get('cards_with_gaps', 0)}</b>
 из {stats.get('rows', 0)}</td></tr>
</table>
<h3 style="font-size:15px;margin:16px 0 6px">По рекрутёрам</h3>
<table style="border-collapse:collapse;font-size:13px">
<thead><tr>
<th style="text-align:left;padding:6px 10px;border-bottom:2px solid #1f4e79">Рекрутёр</th>
<th style="text-align:right;padding:6px 10px;border-bottom:2px solid #1f4e79">Назначено</th>
<th style="text-align:right;padding:6px 10px;border-bottom:2px solid #1f4e79">Проведено</th>
<th style="text-align:right;padding:6px 10px;border-bottom:2px solid #1f4e79">С пробелами</th>
</tr></thead>
<tbody>{table or '<tr><td colspan="4" style="padding:8px 10px">Данных нет</td></tr>'}</tbody>
</table>
<p style="color:#6b7280;font-size:12px;margin-top:16px">Подробности — во вложении (xlsx).</p>
</body></html>"""


# ─────────────────────────── сборка письма ───────────────────────────

def recipients(config: Dict[str, Any], key: str) -> List[str]:
    value = config.get(key) or []
    if isinstance(value, str):
        value = [item.strip() for item in value.split(",") if item.strip()]
    return [str(item) for item in value]


def build_message(report: Dict[str, Any], config: Dict[str, Any],
                  attachment: Optional[Path]) -> EmailMessage:
    sender = config.get("from") or config.get("sender")
    to = recipients(config, "to")
    cc = recipients(config, "cc")
    if not sender:
        raise ValueError("не задан отправитель: \"from\" в секции mail")
    if not to:
        raise ValueError("не задан получатель: \"to\" в секции mail")

    message = EmailMessage()
    message["From"] = sender
    message["To"] = ", ".join(to)
    if cc:
        message["Cc"] = ", ".join(cc)
    message["Subject"] = build_subject(report, config)
    message["Date"] = formatdate(localtime=True)
    message["Message-ID"] = make_msgid(domain=sender.split("@")[-1] or "localhost")

    message.set_content(build_text(report))
    message.add_alternative(build_html(report), subtype="html")

    if attachment and Path(attachment).is_file():
        path = Path(attachment)
        mime, _ = mimetypes.guess_type(path.name)
        maintype, _, subtype = (mime or "application/octet-stream").partition("/")
        message.add_attachment(
            path.read_bytes(), maintype=maintype, subtype=subtype, filename=path.name
        )
    return message


# ─────────────────────────── транспорт SMTP ───────────────────────────

def secret(config: Dict[str, Any], key: str) -> Optional[str]:
    """Пароль берём из переменной окружения, а не из файла."""
    env_name = config.get(f"{key}_env")
    if env_name:
        value = os.environ.get(str(env_name))
        if not value:
            raise ValueError(f"переменная окружения {env_name} не задана")
        return value
    return config.get(key)


def send_smtp(message: EmailMessage, config: Dict[str, Any]) -> str:
    host = config.get("host")
    if not host:
        raise ValueError("не задан \"host\" для SMTP")
    port = int(config.get("port") or (465 if config.get("use_ssl") else 587))
    username = config.get("username") or config.get("from")
    password = secret(config, "password")

    context = ssl.create_default_context()
    if config.get("use_ssl"):
        client: smtplib.SMTP = smtplib.SMTP_SSL(host, port, timeout=30, context=context)
    else:
        client = smtplib.SMTP(host, port, timeout=30)
        if config.get("use_tls", True):
            client.starttls(context=context)

    try:
        if username and password:
            client.login(str(username), str(password))
        client.send_message(message)
    finally:
        try:
            client.quit()
        except Exception:  # noqa: BLE001 — соединение могло уже закрыться
            pass
    return f"smtp {host}:{port} → {message['To']}"


# ─────────────────────────── транспорт Graph ───────────────────────────

def graph_token(config: Dict[str, Any]) -> str:
    tenant = config.get("tenant_id")
    client_id = config.get("client_id")
    client_secret = secret(config, "client_secret")
    if not (tenant and client_id and client_secret):
        raise ValueError("для graph нужны tenant_id, client_id и client_secret_env")

    body = urllib.parse.urlencode({
        "grant_type": "client_credentials",
        "client_id": client_id,
        "client_secret": client_secret,
        "scope": "https://graph.microsoft.com/.default",
    }).encode()
    request = urllib.request.Request(
        GRAPH_TOKEN_URL.format(tenant=tenant), data=body,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        payload = json.loads(response.read().decode())
    token = payload.get("access_token")
    if not token:
        raise RuntimeError(f"Graph не вернул токен: {payload}")
    return token


def graph_payload(message: EmailMessage) -> Dict[str, Any]:
    text_part = message.get_body(preferencelist=("plain",))
    html_part = message.get_body(preferencelist=("html",))
    attachments = []
    for part in message.iter_attachments():
        attachments.append({
            "@odata.type": "#microsoft.graph.fileAttachment",
            "name": part.get_filename() or "report.xlsx",
            "contentType": part.get_content_type(),
            "contentBytes": base64.b64encode(part.get_payload(decode=True) or b"").decode(),
        })
    payload: Dict[str, Any] = {
        "message": {
            "subject": message["Subject"],
            "body": {
                "contentType": "HTML" if html_part else "Text",
                "content": html_part.get_content() if html_part else text_part.get_content(),
            },
            "toRecipients": [{"emailAddress": {"address": item}}
                             for item in recipients_from_header(message["To"])],
            "attachments": attachments,
        }
    }
    if message["Cc"]:
        payload["message"]["ccRecipients"] = [
            {"emailAddress": {"address": item}} for item in recipients_from_header(message["Cc"])
        ]
    return payload


def recipients_from_header(value: Any) -> List[str]:
    return [item.strip() for item in str(value or "").split(",") if item.strip()]


def send_graph(message: EmailMessage, config: Dict[str, Any]) -> str:
    token = graph_token(config)
    sender = config.get("from")
    payload = graph_payload(message)
    request = urllib.request.Request(
        GRAPH_SEND_URL.format(sender=sender), data=json.dumps(payload).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            status = response.status
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"Graph sendMail: HTTP {error.code} {error.read()[:300]!r}") from error
    return f"graph → {message['To']} (HTTP {status})"


# ─────────────────────────── публичный интерфейс ───────────────────────────

def send(report: Dict[str, Any], config: Dict[str, Any],
         attachment: Optional[Path]) -> Tuple[bool, str]:
    """Отправляет письмо. Возвращает (успех, описание) — без исключений."""
    backend = str(config.get("backend") or "smtp").lower()
    try:
        message = build_message(report, config, attachment)
        if backend == "smtp":
            return True, send_smtp(message, config)
        if backend == "graph":
            return True, send_graph(message, config)
        return False, f"неизвестный backend: {backend}"
    except Exception as error:  # noqa: BLE001 — планировщику нужен результат, не трассировка
        return False, f"{type(error).__name__}: {error}"


def save_eml(report: Dict[str, Any], config: Dict[str, Any],
             attachment: Optional[Path], path: Path) -> Path:
    message = build_message(report, config, attachment)
    path.write_bytes(bytes(message))
    return path


# ─────────────────────────── CLI ───────────────────────────

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mail_report.py",
        description="Отправка ежедневного отчёта по почте (SMTP или Microsoft Graph).",
    )
    parser.add_argument("--config", required=True, help="JSON-конфиг с секцией mail")
    parser.add_argument("--report", default=None, help="файл xlsx для вложения")
    parser.add_argument("--date", default=None, help="дата отчёта, YYYY-MM-DD")
    parser.add_argument("--dry-run", action="store_true", help="не отправлять, сохранить .eml")
    parser.add_argument("--out", default=None, help="куда сохранить .eml при --dry-run")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    options = build_parser().parse_args(argv)
    config = json.loads(Path(options.config).read_text(encoding="utf-8"))
    mail_config = config.get("mail", config)

    report = {"date": options.date or date.today().isoformat(), "blocks": [],
              "stats": {"assigned": 0, "conducted": 0, "recruiters": 0,
                        "cards_with_gaps": 0, "rows": 0}}
    attachment = Path(options.report) if options.report else None

    if options.dry_run:
        path = Path(options.out or f"estaff-mail-{report['date']}.eml")
        db = config.get("db")
        if db:
            base = Path(str(db)).resolve()
            target = path.resolve()
            if target == base or str(target).startswith(str(base) + os.sep):
                raise SystemExit(
                    f"Письмо нельзя сохранять внутрь базы E-Staff ({base}) — она только для чтения."
                )
        save_eml(report, mail_config, attachment, path)
        print(f"письмо сохранено: {path.resolve()}")
        return 0

    ok, info = send(report, mail_config, attachment)
    print(("отправлено: " if ok else "ошибка: ") + info, file=sys.stdout if ok else sys.stderr)
    return 0 if ok else 1


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    sys.exit(main())
