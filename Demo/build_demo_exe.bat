@echo off
setlocal
echo ====================================================
echo  Building TatCsvAnalyser.exe into Demo\ folder...
echo ====================================================

cd /d "%~dp0\.."

echo [1/3] Installing npm dependencies...
call npm install
if errorlevel 1 goto :fail

echo [2/3] Building Tauri Windows release executable...
call npm run tauri build
if errorlevel 1 goto :fail

echo [3/3] Copying TatCsvAnalyser.exe next to Demo\config\...
copy /Y "src-tauri\target\release\TatCsvAnalyser.exe" "%~dp0TatCsvAnalyser.exe"
if errorlevel 1 goto :fail

echo.
echo SUCCESS! You can now double-click:
echo   %~dp0TatCsvAnalyser.exe
echo.
pause
exit /b 0

:fail
echo.
echo Build failed. Make sure Node.js, Rust (MSVC toolchain), and WebView2 are installed.
pause
exit /b 1
