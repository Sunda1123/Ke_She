@echo off
REM One-click run for Ke_She2 backend:
REM   1) stop any old server on port 8080
REM   2) rebuild only if server.exe is missing or older than the sources
REM   3) open the browser and start the server in this window (Ctrl+C to stop)
REM NOTE: keep this file ASCII only (cmd reads .bat as GBK).
cd /d "%~dp0"

REM ---------- 1) stop old server on port 8080 ----------
powershell -NoProfile -Command "$p = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique; foreach ($id in $p) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }"
if errorlevel 1 echo (skip: could not check port 8080)

REM ---------- 2) rebuild if needed ----------
set NEED_BUILD=0
if not exist server.exe set NEED_BUILD=1
if not exist sqlite3.o set NEED_BUILD=1
if "%NEED_BUILD%"=="0" (
    for /f %%i in ('powershell -NoProfile -Command "$s = Get-ChildItem -Path .\*.cpp,.\*.h | Sort-Object LastWriteTime | Select-Object -Last 1; if ($s.LastWriteTime -gt (Get-Item server.exe).LastWriteTime) { 1 } else { 0 }"') do set NEED_BUILD=%%i
)
if "%NEED_BUILD%"=="1" (
    echo === Building server.exe ... ===
    call build.bat nopause
    if errorlevel 1 goto :fail
)

REM ---------- 3) open browser (waits 3s for the server to come up) ----------
start "" /min cmd /c "timeout /t 3 /nobreak >nul & start http://localhost:8080"

echo.
echo ============================================================
echo  Ke_She2 backend starting ...  http://localhost:8080
echo  Login: admin / admin123 (write)   viewer / viewer123 (read)
echo  Press Ctrl+C to stop.
echo ============================================================
echo.
server.exe
goto :eof

:fail
echo.
echo [X] Build failed - see errors above.
pause
exit /b 1
