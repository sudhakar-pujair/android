<#
.SYNOPSIS
    install.ps1 — native-Windows installer for the whole Booking Automation project.

.DESCRIPTION
    Native-Windows (PowerShell) equivalent of install.sh. This project is
    Node.js only. It has two parts:
      - dashboard/  the web UI: an Express server that serves a React SPA.
      - js/         the booking engine: a Node.js CLI that uses Playwright +
                    Chromium for the payment-checkout browser.

    Installs everything needed to run both the web UI and the booking engine:
      1. System prerequisites (Node.js 20+, npm, git, Google Chrome) via winget.
      2. The dashboard/ web stack (Express + React) via npm.
      3. The js/ booking engine + its Playwright Chromium browser via npm.

    Safe to re-run: existing installs are reused and configs are left untouched.

    After it finishes, start the web UI with:
      cd dashboard; npm start        # http://127.0.0.1:5005

    NOTE: the payment checkout step opens a VISIBLE browser and needs a
    graphical display session.
#>

$ErrorActionPreference = 'Stop'

# ----------------------------------------------------------------------------
# Resolve the repo root so the script works regardless of the caller's cwd.
# ----------------------------------------------------------------------------
$RootDir      = $PSScriptRoot
$DashboardDir = Join-Path $RootDir 'dashboard'
$EngineDir    = Join-Path $RootDir 'js'
$MinNodeMajor = 20

# ----------------------------------------------------------------------------
# Colored status helpers mirroring install.sh's [install] log/warn/err.
# ----------------------------------------------------------------------------
function Write-Log  { param([string]$Message) Write-Host "[install] $Message" -ForegroundColor Green }
function Write-Warn { param([string]$Message) Write-Host "[install] $Message" -ForegroundColor Yellow }
function Write-Err  { param([string]$Message) Write-Host "[install] $Message" -ForegroundColor Red }

# Return $true if the named command is available on PATH.
function Test-Command {
    param([string]$Name)
    return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

# Current major version of the installed Node, or 0 if Node is absent/unreadable.
# Robust against ErrorActionPreference='Stop': native stderr is swallowed with
# a redirect that cannot be promoted to a terminating error, the result is
# trimmed and joined (node may emit more than one line), and the leading integer
# is extracted with a regex so a present, working Node is never misread as 0.
function Get-NodeMajor {
    if (-not (Test-Command 'node')) { return 0 }
    $raw = $null
    try {
        # Parse `node --version` (e.g. "v26.13.0") rather than `node -p ...`:
        # fewer moving parts and no dependency on script execution inside node.
        $raw = (& cmd /c 'node --version 2>nul')
    } catch {
        return 0
    }
    if ($null -eq $raw) { return 0 }
    $text = ($raw -join "`n").Trim()
    # Match the first run of digits after an optional leading "v".
    $m = [regex]::Match($text, 'v?(\d+)')
    if (-not $m.Success) { return 0 }
    return [int]$m.Groups[1].Value
}

# Return $true if Google Chrome is installed. Chrome is usually NOT on PATH as a
# command even when installed, so Test-Command 'chrome' gives false negatives;
# check the real install locations instead (same paths start-chrome-debug.ps1
# uses).
function Test-ChromeInstalled {
    $paths = @(
        (Join-Path $env:ProgramFiles        'Google\Chrome\Application\chrome.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
        (Join-Path $env:LOCALAPPDATA        'Google\Chrome\Application\chrome.exe')
    )
    foreach ($p in $paths) {
        if ($p -and (Test-Path $p)) { return $true }
    }
    return $false
}

# Install a package via winget if the given command is not already present.
function Install-WithWinget {
    param(
        [string]$CommandName,
        [string]$WingetId,
        [string]$FriendlyName
    )
    if (Test-Command $CommandName) {
        Write-Log "$FriendlyName already present; skipping."
        return
    }
    Write-Log "Installing $FriendlyName via winget ($WingetId)..."
    & winget install --id $WingetId --exact --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) {
        Write-Warn "winget install $WingetId exited with code $LASTEXITCODE; continuing (it may already be installed)."
    }
}

# ----------------------------------------------------------------------------
# 1. System prerequisites via winget (Node LTS, git, Google Chrome).
# ----------------------------------------------------------------------------
$nodeMajor = Get-NodeMajor
if ($nodeMajor -ge $MinNodeMajor) {
    Write-Log "Node.js $(& node --version) already satisfies the >= $MinNodeMajor requirement."
}

$needsNode = $nodeMajor -lt $MinNodeMajor

if ($needsNode -or -not (Test-Command 'git') -or -not (Test-ChromeInstalled)) {
    if (-not (Test-Command 'winget')) {
        if ($needsNode) {
            Write-Err "winget is not available and Node.js $MinNodeMajor+ was not found."
            Write-Err "Install Node.js $MinNodeMajor+ manually from https://nodejs.org/ then re-run this script."
            Write-Err "(winget ships with Windows 10/11 'App Installer'; install it from the Microsoft Store if missing.)"
            exit 1
        }
        Write-Warn "winget is not available; skipping automatic git/Chrome install."
        Write-Warn "Install git (https://git-scm.com/) and Google Chrome (https://www.google.com/chrome/) manually if you need them."
    } else {
        if ($needsNode) {
            if ($nodeMajor -eq 0) {
                Write-Warn "Node.js not found; installing Node LTS via winget..."
            } else {
                Write-Warn "Node.js major $nodeMajor is older than $MinNodeMajor; installing Node LTS via winget..."
            }
            Write-Log "Installing Node.js LTS via winget (OpenJS.NodeJS.LTS)..."
            & winget install --id OpenJS.NodeJS.LTS --exact --accept-source-agreements --accept-package-agreements
            if ($LASTEXITCODE -ne 0) {
                Write-Warn "winget install OpenJS.NodeJS.LTS exited with code $LASTEXITCODE; the version check below will guide you."
            }
        }
        # git and Chrome are needed for cloning and the payment checkout step.
        Install-WithWinget -CommandName 'git' -WingetId 'Git.Git' -FriendlyName 'git'
        if (Test-ChromeInstalled) {
            Write-Log "Google Chrome already present; skipping."
        } else {
            Write-Log "Installing Google Chrome via winget (Google.Chrome)..."
            & winget install --id Google.Chrome --exact --accept-source-agreements --accept-package-agreements
            if ($LASTEXITCODE -ne 0) {
                Write-Warn "winget install Google.Chrome exited with code $LASTEXITCODE; continuing (Chrome may already be installed)."
            }
        }
    }
}

# After a winget Node install, the current session's PATH is usually not
# refreshed, so `node`/`npm` still look absent. Detect this and tell the user to
# reopen PowerShell and re-run, rather than failing confusingly below.
if ($needsNode -and (Get-NodeMajor) -lt $MinNodeMajor) {
    Write-Warn "Node.js was just installed but is not yet on this session's PATH."
    Write-Warn "Close and reopen PowerShell, then re-run this script so the new Node is picked up."
    exit 1
}

# ----------------------------------------------------------------------------
# 2. Node.js toolchain check (shared by the dashboard and the engine).
# ----------------------------------------------------------------------------
if (-not (Test-Command 'node')) {
    Write-Err "Could not find Node.js. Install Node.js $MinNodeMajor+ and re-run."
    Write-Err "  winget install OpenJS.NodeJS.LTS   (then reopen PowerShell)"
    Write-Err "  or download it from https://nodejs.org/"
    exit 1
}
if (-not (Test-Command 'npm')) {
    Write-Err "Could not find npm. Install Node.js $MinNodeMajor+ (which bundles npm) and re-run."
    exit 1
}

$NodeMajor = Get-NodeMajor
if ($NodeMajor -lt $MinNodeMajor) {
    Write-Err "Node.js $MinNodeMajor+ is required, but found $(& node --version)."
    Write-Err "Upgrade Node.js and re-run:"
    Write-Err "  winget install OpenJS.NodeJS.LTS   (then reopen PowerShell)"
    Write-Err "  or download it from https://nodejs.org/"
    exit 1
}
Write-Log "Using Node $(& node --version) and npm $(& npm --version)."

# ----------------------------------------------------------------------------
# 3. Dashboard web stack (Express + React) via npm.
# ----------------------------------------------------------------------------
Write-Log "Setting up the dashboard web stack in dashboard/ ..."
if (-not (Test-Path (Join-Path $DashboardDir 'package.json'))) {
    Write-Err "Missing $DashboardDir\package.json — is this the project root?"
    exit 1
}

# Install the server + client dependencies, then build the React client so the
# single Express process can serve the production bundle.
Push-Location $DashboardDir
try {
    & npm run install:all
    if ($LASTEXITCODE -ne 0) { throw "npm run install:all failed (exit $LASTEXITCODE)." }
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed (exit $LASTEXITCODE)." }
} finally {
    Pop-Location
}
Write-Log "Dashboard dependencies installed and client built (Express + React)."

# ----------------------------------------------------------------------------
# 4. Booking engine (Node CLI + Playwright Chromium) via npm.
# ----------------------------------------------------------------------------
Write-Log "Setting up the booking engine in js/ (Node deps + Playwright Chromium) ..."
if (-not (Test-Path (Join-Path $EngineDir 'package.json'))) {
    Write-Err "Missing $EngineDir\package.json — the booking engine (js/) is not present."
    exit 1
}
Push-Location $EngineDir
try {
    & npm install
    if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit $LASTEXITCODE)." }
    & npx playwright install chromium
    if ($LASTEXITCODE -ne 0) { throw "npx playwright install chromium failed (exit $LASTEXITCODE)." }
} finally {
    Pop-Location
}
Write-Log "Booking engine ready (js/)."

# ----------------------------------------------------------------------------
# 5. Done — print how to run.
# ----------------------------------------------------------------------------
Write-Log "Installation complete."

# Generate a ready-to-use session-signing key so the user can copy it straight
# into APP_SECRET_KEY without having to run the one-liner themselves.
$SecretKeyCmd = 'node -e "console.log(require(''crypto'').randomBytes(32).toString(''hex''))"'
try {
    $GeneratedSecretKey = & node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" 2>$null
} catch {
    $GeneratedSecretKey = ''
}

Write-Host ""
Write-Host "Start the web UI:"
Write-Host "  cd dashboard"
Write-Host "  # with login protection (recommended):"
Write-Host "  `$env:APP_USERNAME   = `"admin`""
Write-Host "  `$env:APP_PASSWORD   = `"yourpass`""
Write-Host "  `$env:APP_SECRET_KEY = (node -e `"console.log(require('crypto').randomBytes(32).toString('hex'))`")"
Write-Host "  npm start"
Write-Host "  # then open http://127.0.0.1:5005"
Write-Host ""
Write-Host "Generate an APP_SECRET_KEY (signs session cookies so logins survive restarts):"
Write-Host "  $SecretKeyCmd"
if (-not [string]::IsNullOrWhiteSpace($GeneratedSecretKey)) {
    Write-Host "  # ready to use now: $GeneratedSecretKey"
}
Write-Host ""
Write-Host "  # or plainly (uses the built-in default login admin/changeme):"
Write-Host "  npm start"
Write-Host ""
Write-Host "Reminder: the payment checkout opens a VISIBLE browser and needs a graphical"
Write-Host "display. Also start a debuggable Chrome first with .\start-chrome-debug.ps1"
Write-Host "(remote debugging on port 9333), or set `"open_payment_page`": false in"
Write-Host "js\srivani-config.json."
