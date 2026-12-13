@echo off
setlocal
set "PATH=%~dp0..\service\runtime;%PATH%"
"%~dp0..\service\runtime\node.exe" "%~dp0..\service\mcp.mjs"
exit /b %errorlevel%
