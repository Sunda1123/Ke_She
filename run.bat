@echo off
REM Ke_She2 one-click launcher: just runs backend\run.bat
REM NOTE: keep this file ASCII only (cmd reads .bat as GBK).
cd /d "%~dp0backend"
call run.bat
