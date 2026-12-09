<#
.SYNOPSIS
  Windows port of install.sh: one-shot installer for the Booking Automation
  (dashboard + Python booking engine + monitor).

.DESCRIPTION
  1. Checks for git, Node.js 20+ and Python 3.14 (offers winget installs).
  2. Dashboard: npm install for server + client, then builds the React client.
  3. Engine: creates engine\.venv with Python 3.14, installs
     engine\requirements.txt and Playwright Chromium.
  4. Monitor: npm install in monitor\.
  5. Optional -Deploy: registers a Scheduled Task that runs .\run.ps1 start at
     logon (the Windows stand-in for the Linux systemd service).

  Safe to re-run. Works in Windows PowerShell 5.1 and PowerShell 7+.
  If scripts are blocked:
    Get-ChildItem -Recurse -Filter *.ps1 | Unblock-File

.EXAMPLE
  .\install.ps1
.EXAMPLE
  .\install.ps1 -Deploy            # also start the dashboard at logon
.EXAMPLE
  .\install.ps1 -SkipPlaywright    # skip the Chromium download
#>
[CmdletBinding()]
param(
  [switch]$Deploy,
  [switch]$SkipPlaywright
)

$ErrorActionPreference = 'Stop'
$RootDir    = $PSScriptRoot
$DashDir    = Join-Path $RootDir 'dashboard'
$EngineDir  = Join-Path $RootDir 'engine'
$MonitorDir = Join-Path $RootDir 'monitor'
$VenvPython = Join-Path $EngineDir '.venv\Scripts\python.exe'
$MinNodeMajor = 20
$TaskName = 'SrivaniBooking'
Set-Location $RootDir

function Write-Log  ([string]$m) { Write-Host "[install] $m" -ForegroundColor Green }
function Write-Warn ([string]$m) { Write-Host "[install] $m" -ForegroundColor Yellow }
function Write-Err  ([string]$m) { Write-Host "[install] $m" -ForegroundColor Red }

function Update-SessionPath {
  # Pick up PATH changes made by winget without opening a new terminal.
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$machine;$user"
}

function Install-WithWinget ([string]$id, [string]$label) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Err "$label is missing and winget is not available. Install $label manually and re-run."
    return $false
  }
  Write-Log "Installing $label with winget ($id) ..."
  & winget install --id $id -e --accept-source-agreements --accept-package-agreements | Out-Host
  Update-SessionPath
  return ($LASTEXITCODE -eq 0)
}

function Invoke-Step ([string]$what, [scriptblock]$block) {
  & $block
  if ($LASTEXITCODE -ne 0) {
    Write-Err "$what failed (exit $LASTEXITCODE)."
    exit 1
  }
}

function Get-NodeMajor {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return 0 }
  try { return [int](& node -p "process.versions.node.split('.')[0]") } catch { return 0 }
}

# Returns an array: the command plus any leading arguments (e.g. 'py','-3.14').
function Find-Python314 {
  $ErrorActionPreference = 'Continue'
  $check = 'import sys; sys.exit(0 if sys.version_info[:2] >= (3, 14) else 1)'
  if ($env:PYTHON_EXE -and (Test-Path -LiteralPath $env:PYTHON_EXE)) {
    & $env:PYTHON_EXE -c $check 2>$null
    if ($LASTEXITCODE -eq 0) { return , @($env:PYTHON_EXE) }
  }
  if (Get-Command py -ErrorAction SilentlyContinue) {
    & py -3.14 -c $check 2>$null
    if ($LASTEXITCODE -eq 0) { return , @('py', '-3.14') }
  }
  foreach ($name in @('python3.14', 'python', 'python3')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    # Skip the Microsoft Store stub (WindowsApps), which only opens the Store.
    if ($cmd -and $cmd.Source -notmatch '\\WindowsApps\\') {
      & $cmd.Source -c $check 2>$null
      if ($LASTEXITCODE -eq 0) { return , @($cmd.Source) }
    }
  }
  return $null
}

# ---------------------------------------------------------------------------
# 1. Prerequisites
# ---------------------------------------------------------------------------
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  [void](Install-WithWinget 'Git.Git' 'git')
}
if ((Get-NodeMajor) -lt $MinNodeMajor) {
  [void](Install-WithWinget 'OpenJS.NodeJS.LTS' "Node.js $MinNodeMajor+")
}
if ((Get-NodeMajor) -lt $MinNodeMajor) {
  Write-Err "Node.js $MinNodeMajor+ is required. Install it from https://nodejs.org/ (LTS), open a new terminal and re-run."
  exit 1
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Write-Err 'npm not found. Reinstall Node.js (it bundles npm) and re-run.'
  exit 1
}
Write-Log "Using Node $(& node --version) and npm $(& npm --version)."

$python = Find-Python314
if (-not $python) {
  [void](Install-WithWinget 'Python.Python.3.14' 'Python 3.14')
  $python = Find-Python314
}
if (-not $python) {
  Write-Err 'Python 3.14 is required for the booking engine.'
  Write-Err 'Install it from https://www.python.org/downloads/ (tick "Add python.exe to PATH") or: winget install Python.Python.3.14'
  Write-Err 'Then open a new terminal and re-run, or set $env:PYTHON_EXE to the python.exe path.'
  exit 1
}
$pyCmd = $python[0]
$pyArgs = @()
if ($python.Count -gt 1) { $pyArgs = $python[1..($python.Count - 1)] }
Write-Log "Using $(& $pyCmd @pyArgs --version) ($($python -join ' '))."

# ---------------------------------------------------------------------------
# 2. Dashboard (Express + React)
# ---------------------------------------------------------------------------
if (-not (Test-Path (Join-Path $DashDir 'package.json'))) {
  Write-Err "Missing $DashDir\package.json - is this the project root?"
  exit 1
}
Write-Log 'Installing dashboard dependencies (server + client) and building the client ...'
Push-Location $DashDir
try {
  Invoke-Step 'dashboard npm install' { & npm run install:all | Out-Host }
  Invoke-Step 'client build' { & npm run build | Out-Host }
} finally {
  Pop-Location
}

# ---------------------------------------------------------------------------
# 3. Booking engine (Python 3.14 venv + pip + Playwright Chromium)
# ---------------------------------------------------------------------------
if (-not (Test-Path (Join-Path $EngineDir 'requirements.txt'))) {
  Write-Err "Missing $EngineDir\requirements.txt - the booking engine (engine\) is not present."
  exit 1
}
Write-Log 'Setting up the booking engine in engine\ (Python venv) ...'
if (-not (Test-Path -LiteralPath $VenvPython)) {
  $venvArgs = $pyArgs + @('-m', 'venv', (Join-Path $EngineDir '.venv'))
  Invoke-Step 'create venv' { & $pyCmd @venvArgs | Out-Host }
}
Invoke-Step 'pip upgrade' { & $VenvPython -m pip install --upgrade pip | Out-Host }
Invoke-Step 'pip install' { & $VenvPython -m pip install -r (Join-Path $EngineDir 'requirements.txt') | Out-Host }
if (-not $SkipPlaywright) {
  Invoke-Step 'playwright install' { & $VenvPython -m playwright install chromium | Out-Host }
}
Write-Log 'Booking engine ready (engine\.venv).'

# ---------------------------------------------------------------------------
# 4. Monitor scripts (Node)
# ---------------------------------------------------------------------------
if (Test-Path (Join-Path $MonitorDir 'package.json')) {
  Write-Log 'Installing monitor\ dependencies ...'
  Push-Location $MonitorDir
  try { Invoke-Step 'monitor npm install' { & npm install | Out-Host } } finally { Pop-Location }
}

# ---------------------------------------------------------------------------
# 5. Optional: start at logon (Scheduled Task)
# ---------------------------------------------------------------------------
$deployed = $false
if ($Deploy) {
  $runScript = Join-Path $RootDir 'run.ps1'
  $taskArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runScript`" start"
  try {
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $taskArgs -WorkingDirectory $RootDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
      -Description 'Starts the Booking Automation dashboard at logon (run.ps1 start).' -Force | Out-Null
    $deployed = $true
    Write-Log "Registered Scheduled Task '$TaskName' (runs .\run.ps1 start at logon)."
  } catch {
    Write-Warn "Could not register the Scheduled Task: $($_.Exception.Message)"
    Write-Warn 'Re-run from an elevated (Administrator) PowerShell to use -Deploy.'
  }
}

# ---------------------------------------------------------------------------
# 6. Done
# ---------------------------------------------------------------------------
$secret = & node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
Write-Log 'Installation complete.'
Write-Host @"

Start the web UI (from the repo root):
  `$env:APP_USERNAME = 'admin'; `$env:APP_PASSWORD = 'yourpass'
  `$env:APP_SECRET_KEY = '$secret'
  .\run.ps1 start            # http://127.0.0.1:5005
  .\run.ps1 status | stop | restart | logs

Checkout browser for the payment page (visible Chrome on port 9333):
  .\start-chrome-debug.ps1
"@
if ($deployed) {
  Write-Host @"
Start at logon is enabled. Manage it with:
  Start-ScheduledTask   -TaskName $TaskName
  Disable-ScheduledTask -TaskName $TaskName
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:`$false
"@
}
