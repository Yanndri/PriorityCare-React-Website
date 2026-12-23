@echo off
rem PriorityCare on the hall laptop: double-click to start everything.
rem   1. the WiFi hub (its own window, with the hall screen at localhost:8787)
rem   2. the admin website (its own window, at localhost:5173/admin)
rem What is already running is not started twice. To stop: close the two windows.
title PriorityCare start
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install Node 22.13 or newer from nodejs.org, then try again.
  pause
  exit /b 1
)
if not exist node_modules (
  echo First time on this laptop: installing the website. This needs internet and takes a few minutes.
  call npm install
)

netstat -ano | findstr "LISTENING" | findstr ":8787 " >nul
if errorlevel 1 (
  start "PriorityCare WiFi hub" "%~dp0wifi-hub\start-hub.bat"
) else (
  echo The WiFi hub is already running.
)

netstat -ano | findstr "LISTENING" | findstr ":5173 " >nul
if errorlevel 1 (
  start "PriorityCare website" cmd /k "npm run dev"
) else (
  echo The website is already running.
)

timeout /t 6 /nobreak >nul
start "" http://localhost:5173/admin
