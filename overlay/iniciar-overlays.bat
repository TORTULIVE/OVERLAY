@echo off
setlocal
cd /d "%~dp0"
npm start
echo.
echo Servidor de overlays detenido. Codigo de salida: %ERRORLEVEL%
pause
