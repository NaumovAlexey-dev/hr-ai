@echo off
rem Ежедневный отчёт E-Staff. Этот файл вызывает планировщик задач Windows.
rem Настройки — в estaff-daily.json рядом с этим файлом.
setlocal
set "CONFIG=%~dp0estaff-daily.json"

if not exist "%CONFIG%" (
    echo Не найден конфиг: %CONFIG%
    exit /b 2
)

rem py -3 — лаунчер Python для Windows; если его нет, замените на python
py -3 "%~dp0..\run_daily.py" --config "%CONFIG%"
exit /b %ERRORLEVEL%
