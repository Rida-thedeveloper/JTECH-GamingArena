@echo off
setlocal
cd /d "%~dp0.."
start "JTECH Preview Server" cmd /k python -m http.server 4174 --directory "%~dp0.."
timeout /t 2 /nobreak >nul
start "" "http://localhost:4174/outputs/#play/deep-signal"
endlocal
