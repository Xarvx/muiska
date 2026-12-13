@echo off
rem Inicia Muiska en modo desarrollo (Vite + Tauri). Cierra la ventana de la app y esta consola con Ctrl+C.
title Muiska (dev)
cd /d "%~dp0.."
call npx tauri dev
if errorlevel 1 (
  echo.
  echo La app terminó con error. Revisa el mensaje de arriba.
  pause
)
