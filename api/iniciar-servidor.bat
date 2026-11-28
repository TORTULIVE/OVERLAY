@echo off
setlocal
cd /d "%~dp0"
npm start
echo.
echo Servidor API detenido. Codigo de salida: %ERRORLEVEL%
pause
