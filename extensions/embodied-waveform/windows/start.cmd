@echo off
powershell.exe -NoProfile -File "%~dp0manage.ps1" Launch
if errorlevel 1 pause
