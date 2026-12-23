@echo off
rem Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
rem Windows looks for "node" in the project's folder first: a downloaded project could put its own there.
setlocal
set NoDefaultCurrentDirectoryInExePath=1
node "%~dp0hook.js"
exit /b %errorlevel%
