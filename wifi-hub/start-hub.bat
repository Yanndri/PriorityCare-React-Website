@echo off
rem PriorityCare WiFi hub: double-click to start it.
rem It opens the hall screen, and starts the hub again by itself if it ever stops.
rem To start it whenever the laptop turns on: press Win+R, type shell:startup, press Enter,
rem and put a shortcut to this file in the folder that opens.
title PriorityCare WiFi hub
cd /d "%~dp0.."

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install Node 22.13 or newer from nodejs.org, then try again.
  pause
  exit /b 1
)

start "" /b cmd /c "timeout /t 3 /nobreak >nul & start http://localhost:8787"

:run
node wifi-hub\server.mjs
echo.
echo The hub stopped. Starting it again in 5 seconds. Close this window to stop it for good.
timeout /t 5 /nobreak >nul
goto run
