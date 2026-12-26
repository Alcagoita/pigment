@echo off
rem The same as "run", for Windows: a Node of the ChatGPT app's own, else the computer's (22.18 or later).
setlocal
set "node="
if defined CODEX_MCP_NODE_PATH if exist "%CODEX_MCP_NODE_PATH%" set "node=%CODEX_MCP_NODE_PATH%"
if not defined node if defined CODEX_CLI_PATH for %%I in ("%CODEX_CLI_PATH%") do if exist "%%~dpIcua_node\bin\node.exe" set "node=%%~dpIcua_node\bin\node.exe"
if not defined node for %%I in (codex.exe) do if not "%%~$PATH:I"=="" if exist "%%~dp$PATH:Icua_node\bin\node.exe" set "node=%%~dp$PATH:Icua_node\bin\node.exe"
if not defined node if defined LOCALAPPDATA for /d %%D in ("%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node\*") do if exist "%%~fD\bin\node.exe" set "node=%%~fD\bin\node.exe"
if not defined node if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" set "node=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if not defined node for %%I in (node.exe) do set "node=%%~$PATH:I"
if not defined node if exist "%ProgramFiles%\nodejs\node.exe" set "node=%ProgramFiles%\nodejs\node.exe"
if defined node "%node%" -e "process.exit(process.features.typescript ? 0 : 1)" <nul >nul 2>&1 || set "node="
if not defined node (
  echo Pigment needs Node.js 22.18 or later, from nodejs.org. Nothing is being counted until it's there. 1>&2
  exit /b 1
)
"%node%" --disable-warning=ExperimentalWarning "%~dp0%~1.mjs" %2
exit /b %errorlevel%
