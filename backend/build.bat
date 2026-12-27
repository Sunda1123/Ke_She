@echo off
REM Build Ke_She2 backend: g++ + SQLite amalgamation + cpp-httplib
REM NOTE: keep comments in this file ASCII/English (cmd reads .bat as GBK).
cd /d "%~dp0"

if not exist sqlite3.o (
    echo === Compiling SQLite (first time takes ~1 minute) ===
    gcc -O2 -c sqlite3.c -o sqlite3.o
    if errorlevel 1 goto :fail
)

echo === Building server.exe ===
g++ -std=c++17 -O2 -D_WIN32_WINNT=0x0A00 main.cpp gen.cpp db.cpp sqlite3.o -I. -lws2_32 -o server.exe
if errorlevel 1 goto :fail

echo.
echo [OK] Build success.
echo   Run:  run.bat        (or server.exe)
echo   Then open: http://localhost:8080
echo.
if /i "%1"=="nopause" exit /b 0
pause
exit /b 0

:fail
echo.
echo [X] Build failed. Check errors above.
pause
exit /b 1
