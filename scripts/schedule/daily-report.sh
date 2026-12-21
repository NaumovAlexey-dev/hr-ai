#!/bin/sh
# Ежедневный отчёт E-Staff для cron/systemd.
# Настройки — в estaff-daily.json рядом с этим файлом.
set -eu

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
CONFIG="$DIR/estaff-daily.json"

if [ ! -f "$CONFIG" ]; then
    echo "Не найден конфиг: $CONFIG" >&2
    exit 2
fi

exec python3 "$DIR/../run_daily.py" --config "$CONFIG"
