@echo off
rem ASCII-only launcher: safe under any console codepage.
rem All real work (and Chinese messages) live in update-hakimi.ps1.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update-hakimi.ps1" %*
if errorlevel 1 if "%~1"=="" pause
