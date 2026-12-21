# -*- coding: utf-8 -*-
"""Генерация тестового PDF-резюме (fixture) без внешних зависимостей Node.

Почему Python/reportlab: в проекте нет библиотек генерации PDF, а reportlab
доступен в системе. Fixture коммитится в репозиторий, поэтому для запуска
тестов Python НЕ требуется — скрипт нужен только для воспроизводимости.
"""
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas
import os

FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
pdfmetrics.registerFont(TTFont("DejaVu", FONT))

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sample-resume.pdf")

PAGE1 = [
    ("Иванов Иван Иванович", 16),
    ("Инженер-конструктор", 12),
    ("Москва, +7 999 123-45-67, i.ivanov@example.com", 10),
    ("Возраст: 32 года", 10),
    ("", 10),
    ("Опыт работы", 13),
    ("Общий стаж: 5 лет", 10),
    ("ООО «ТехноПроект», Москва — инженер-конструктор", 10),
    ("2019 — настоящее время", 10),
    ("Проектирование технологической оснастки в SolidWorks и Компас-3D,", 10),
    ("выпуск конструкторской документации, нормоконтроль по ЕСКД.", 10),
    ("АО «Уралмаш», Екатеринбург — технолог", 10),
    ("2016 — 2019", 10),
    ("Разработка техпроцессов, ведение документации, работа в 1С:ERP.", 10),
]

PAGE2 = [
    ("Образование", 13),
    ("Уральский федеральный университет, технология машиностроения,", 10),
    ("бакалавр, 2016", 10),
    ("", 10),
    ("Навыки", 13),
    ("SolidWorks, Компас-3D, AutoCAD, 1С, MS Excel,", 10),
    ("чтение схем, технологическая документация", 10),
    ("Английский язык — уровень B1", 10),
]

# Второй fixture: «скан» — только графика, текстового слоя нет.
# Нужен, чтобы тест проверял ветку ocrNeeded=true (OCR в модуле не реализован).
OUT_SCAN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sample-scan.pdf")
c_scan = canvas.Canvas(OUT_SCAN, pagesize=A4)
c_scan.setFillColorRGB(0.85, 0.85, 0.85)
c_scan.rect(50, 500, 500, 260, stroke=1, fill=1)
c_scan.setFillColorRGB(0.6, 0.6, 0.6)
c_scan.rect(70, 560, 420, 160, stroke=0, fill=1)
c_scan.save()
print("written", OUT_SCAN)

c = canvas.Canvas(OUT, pagesize=A4)
for page_index, page in enumerate((PAGE1, PAGE2)):
    y = 780
    for text, size in page:
        c.setFont("DejaVu", size)
        c.drawString(60, y, text)
        y -= size + 6
    if page_index == 0:
        c.showPage()
c.save()
print("written", OUT)
