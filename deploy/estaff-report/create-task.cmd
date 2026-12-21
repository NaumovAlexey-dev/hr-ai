@echo off
rem Создаёт задачу в Планировщике Windows: ежедневно в 09:30.
rem Запускать от имени администратора, если нужны права на папку базы.
setlocal
set "TASK=E-Staff daily report"
set "BAT=%~dp0daily-report.bat"

schtasks /Create /TN "%TASK%" /TR "\"%BAT%\"" /SC DAILY /ST 09:30 /F
if errorlevel 1 (
    echo Не удалось создать задачу. Попробуйте запустить этот файл от администратора
    echo или создайте задачу через графический Планировщик заданий.
    exit /b 1
)

echo Задача "%TASK%" создана. Проверить: schtasks /Query /TN "%TASK%" /V /FO LIST
echo Запустить сейчас:            schtasks /Run   /TN "%TASK%"
echo Удалить:                     schtasks /Delete /TN "%TASK%" /F
