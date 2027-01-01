@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

docker info >nul 2>&1
if errorlevel 1 (
  echo Docker is not running yet.
  echo 1. Open Docker Desktop.
  echo 2. Wait until Docker says it is running.
  echo 3. Double-click "Start Kairos.bat" again.
  pause
  exit /b 1
)

set "ALREADY_CONFIGURED=0"
if exist ".env" set "ALREADY_CONFIGURED=1"

if "%ALREADY_CONFIGURED%"=="0" (
  docker image inspect kairos-kairos-agent:local >nul 2>&1
  if errorlevel 1 (
    echo Preparing Kairos ^(first time only - about 30 seconds^)...
    docker compose build kairos-agent
    if errorlevel 1 (
      echo Build failed. Please check the output above.
      pause
      exit /b 1
    )
  )

  for /f "delims=" %%i in ('docker run --rm --network=none kairos-kairos-agent:local node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"') do set "NONCE=%%i"
  set "SETUP_URL=http://127.0.0.1:8787/?token=!NONCE!"
  echo Opening Guided Setup in your browser: !SETUP_URL!
  start "" "!SETUP_URL!"

  docker run --rm -p 127.0.0.1:8787:8787 -e KAIROS_SETUP_NONCE=!NONCE! -e KAIROS_SETUP_IN_DOCKER=1 -v "%cd%:/workspace" kairos-kairos-agent:local node /usr/src/app/dist/setup.js --project-dir /workspace --web --web-port 8787
  if not exist ".env" (
    echo Setup was closed before finishing. Double-click "Start Kairos.bat" again anytime.
    pause
    exit /b 1
  )

  set "VAULT_DIR=%cd%\vault"
  for /f "usebackq tokens=1,* delims==" %%a in (".env") do (
    if /i "%%a"=="VAULT_HOST_PATH" (
      set "RAW_VAULT=%%b"
      set "RAW_VAULT=!RAW_VAULT:'=!"
      set "RAW_VAULT=!RAW_VAULT:"=!"
      if not "!RAW_VAULT!"=="" if /i not "!RAW_VAULT!"=="./vault" set "VAULT_DIR=!RAW_VAULT!"
    )
  )
  if not exist "!VAULT_DIR!\09-Goals" mkdir "!VAULT_DIR!\09-Goals"
  if not exist "!VAULT_DIR!\SOUL.md" copy /y "vault.example\SOUL.example.md" "!VAULT_DIR!\SOUL.md" >nul
  if not exist "!VAULT_DIR!\USER.md" copy /y "vault.example\USER.example.md" "!VAULT_DIR!\USER.md" >nul
  if not exist "!VAULT_DIR!\Inbox.md" copy /y "vault.example\Inbox.example.md" "!VAULT_DIR!\Inbox.md" >nul
  if exist ".kairos_seed_goals.md" (
    if not exist "!VAULT_DIR!\09-Goals\Goals.md" copy /y ".kairos_seed_goals.md" "!VAULT_DIR!\09-Goals\Goals.md" >nul
    del /q ".kairos_seed_goals.md"
  ) else (
    if not exist "!VAULT_DIR!\09-Goals\Goals.md" copy /y "vault.example\Goals.example.md" "!VAULT_DIR!\09-Goals\Goals.md" >nul
  )
)

echo Starting Kairos...
docker compose up -d kairos-agent
if errorlevel 1 (
  echo Failed to start Kairos. Please check the output above.
  pause
  exit /b 1
)

echo Kairos is running at http://127.0.0.1:8787
if "%ALREADY_CONFIGURED%"=="1" start "" "http://127.0.0.1:8787"
pause
