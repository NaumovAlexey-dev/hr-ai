#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
estaff_xdb_inspect.py — просмотр бинарного каталога E-Staff (.xdb) в режиме чтения.

.xdb — закрытый формат каталога платформы SP-XML. Это не текст и не стандартная БД:
открыть его «как есть» обычным редактором нельзя. Зато можно:

  · показать заголовок (BlockSize, BlocksNum, дату);
  · показать размер, число и размер блоков;
  · вытащить читаемые строки (ФИО, e-mail, телефоны) — блоки содержат сериализованные
    записи с текстом в UTF-8;
  · дамп конкретного блока (hex + текст).

Важно: это только просмотр. Чинить .xdb правкой нельзя — он производный, и лечится
пересборкой из объектов. Скрипт полезен, чтобы убедиться, что каталог повреждён
(оборванный хвост, мусор вместо записей), а не чтобы его править.

Примеры:
    python3 estaff_xdb_inspect.py "D:\\EStaff_Server\\data_rcr\\secondary\\candidates.xdb"
    python3 estaff_xdb_inspect.py candidates.xdb --strings 5
    python3 estaff_xdb_inspect.py candidates.xdb --block 0 --block-size 4096
    python3 estaff_xdb_inspect.py candidates.xdb --search Иванов
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

READABLE = re.compile(r"[A-Za-zА-Яа-яЁё0-9@._+\-/]{4,}")
HEADER_BS = re.compile(r"BlockSize:\s*(\d+)")
HEADER_BN = re.compile(r"BlocksNum:\s*(\d+)")


def detect_header(data: bytes):
    head = data[:4096].decode("latin1", errors="replace")
    block_size = HEADER_BS.search(head)
    blocks_num = HEADER_BN.search(head)
    return (int(block_size.group(1)) if block_size else None,
            int(blocks_num.group(1)) if blocks_num else None)


def strings_with_offsets(data: bytes, min_len: int):
    text = data.decode("utf-8", errors="ignore")
    seen = set()
    for match in READABLE.finditer(text):
        value = match.group(0)
        if len(value) < min_len:
            continue
        # позиция в байтах: пересчитываем через кодирование префикса
        prefix = text[:match.start()]
        byte_offset = len(prefix.encode("utf-8", errors="ignore"))
        if value in seen:
            continue
        seen.add(value)
        yield byte_offset, value


def dump_block(data: bytes, block_size: int, index: int):
    start = index * block_size
    end = min(len(data), start + block_size)
    chunk = data[start:end]
    print(f"Блок {index} (байты {start}..{end-1}, {len(chunk)} байт)\n")
    for offset in range(0, len(chunk), 16):
        row = chunk[offset:offset + 16]
        hex_part = " ".join(f"{b:02x}" for b in row)
        text_part = "".join(chr(b) if 32 <= b < 127 else "·" for b in row)
        print(f"  {start + offset:08x}  {hex_part:<47}  {text_part}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Просмотр .xdb каталога E-Staff (только чтение)")
    parser.add_argument("input", help="путь к файлу .xdb")
    parser.add_argument("--block", type=int, default=None, help="дамп конкретного блока")
    parser.add_argument("--block-size", type=int, default=None, help="размер блока (по умолчанию из заголовка или 4096)")
    parser.add_argument("--strings", type=int, default=None, help="показать читаемые строки длиной >= N")
    parser.add_argument("--search", default=None, help="показать смещения, где встречается строка")
    parser.add_argument("--verify", action="store_true", help="проверить целостность: обрез, хвост, пустые блоки")
    parser.add_argument("--limit", type=int, default=50, help="сколько строк показывать")
    options = parser.parse_args()

    path = Path(options.input).expanduser()
    if not path.is_file():
        print(f"Файл не найден: {path}", file=sys.stderr)
        return 2
    data = path.read_bytes()
    block_size, blocks_num = detect_header(data)
    block_size = options.block_size or block_size or 4096
    print(f"Файл:     {path}")
    print(f"Размер:   {len(data):,} байт ({len(data) / 1024 / 1024:.1f} МБ)")
    print(f"Блок:     {block_size} байт")
    if blocks_num:
        print(f"Блоков:   {blocks_num} (по заголовку)")
    print(f"Блоков в файле: ~{len(data) // block_size}")
    if blocks_num and block_size:
        expected = block_size * blocks_num
        print(f"Ожидаемый размер данных: {expected:,} байт"
              + ("" if len(data) >= expected else "  ← файл меньше — возможно, обрезан"))

    if options.verify:
        print("\nПроверка целостности:")
        problems = []
        if blocks_num and block_size:
            expected = block_size * blocks_num
            if len(data) < expected:
                problems.append(
                    f"файл {len(data):,} байт < ожидаемых {expected:,} — не хватает "
                    f"{expected - len(data):,} байт (обрез данных)")
            elif len(data) > expected + block_size * 16:
                problems.append(
                    f"файл {len(data):,} байт заметно больше данных {expected:,} — "
                    "есть служебная область/индекс (нормально для .xdb)")
        leftover = len(data) % block_size
        if leftover:
            problems.append(
                f"хвост {leftover} байт не кратен блоку {block_size} — "
                f"обрыв на смещении {len(data) - leftover:,}")
        # длинные прогоны нулей/0xFF — признак обрыва или пустой области (независимо от выравнивания)
        runs = []
        current = None
        run_start = 0
        for index, byte in enumerate(data):
            kind = None if byte not in (0, 0xFF) else byte
            if kind != current:
                if current is not None and index - run_start >= 1_000_000:
                    runs.append((current, run_start, index - run_start))
                current, run_start = kind, index
        if current is not None and len(data) - run_start >= 1_000_000:
            runs.append((current, run_start, len(data) - run_start))
        if runs:
            problems.append("крупные пустые области (>1 МБ) — признак обрыва:")
            for value, offset, length in runs[:20]:
                kind = "нули" if value == 0 else "0xFF"
                problems.append(f"смещение {offset:,} — {length:,} байт {kind}")
        else:
            problems.append("крупных пустых областей нет — короткие прогоны нулей это заполнение блоков")
        if not problems:
            print("  Явных признаков повреждения нет: размер и хвост сходятся, пустых блоков не видно.")
        for problem in problems:
            print(f"  ! {problem}")
        print("\n  Примечание: проверка эвристическая. Точный оборванный хвост журналов")
        print("  каталога показывает estaff_check_logs.py (формат tlog/tlog2 разобран точно).")
        return 0

    if options.block is not None:
        print()
        dump_block(data, block_size, options.block)
        return 0

    if options.strings:
        print(f"\nЧитаемые строки (>= {options.strings} симв.):")
        for count, (offset, value) in enumerate(strings_with_offsets(data, options.strings)):
            if count >= options.limit:
                print("  …")
                break
            print(f"  {offset:>10,}  {value}")
        return 0

    if options.search:
        needle = options.search
        print(f"\nВхождения «{needle}»:")
        found = 0
        start = 0
        while True:
            index = data.find(needle.encode("utf-8"), start)
            if index == -1:
                break
            context = data[max(0, index - 30):index + len(needle) + 30]
            print(f"  {index:>10,}  …{context.decode('utf-8', errors='replace')}…")
            start = index + 1
            found += 1
            if found >= options.limit:
                break
        if not found:
            print("  не найдено")
        return 0

    # по умолчанию: заголовок + пример строк
    print("\nЗаголовок (первые 200 байт):")
    print("  " + repr(data[:200]))
    print("\nПример читаемых строк:")
    for count, (offset, value) in enumerate(strings_with_offsets(data, 4)):
        if count >= options.limit:
            break
        print(f"  {offset:>10,}  {value}")
    print("\nИспользуйте --block N, --strings N или --search ФИО для деталей.")
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    sys.exit(main())
