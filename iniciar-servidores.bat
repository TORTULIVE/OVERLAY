@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0iniciar-servidores.ps1"
if errorlevel 1 (
  echo No se pudieron iniciar los servidores.
  pause
  exit /b 1
)
echo Servidores detenidos.
pause
