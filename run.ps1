<#
.SYNOPSIS
  Windows port of run.sh: start / stop / status / restart / build / logs for the
  Booking Automation dashboard (Express + React), which runs the Python engine.

.DESCRIPTION
  Starts the dashboard as a hidden background process and tracks its PID in
  dashboard\.dashboard.pid, so it keeps running after you close the window.
  Dashboard: http://127.0.0.1:5005 (override with $env:PORT / $env:HOST).

  The dashboard runs the booking engine with engine\.venv\Scripts\python.exe
  (created by .\install.ps1); set $env:PYTHON_BIN to use another interpreter.
  APP_USERNAME / APP_PASSWORD / APP_SECRET_KEY and the other variables in the
  README are passed through from the environment.

  Works in Windows PowerShell 5.1 and PowerShell 7+. If scripts are blocked:
    Get-ChildItem -Recurse -Filter *.ps1 | Unblock-File
  or, for this window only:
    Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass

.EXAMPLE
  .\run.ps1 start      # build the client, then start in the background
.EXAMPLE
  .\run.ps1 status
.EXAMPLE
  $env:APP_PASSWORD = 'secret'; .\run.ps1 restart
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'stop', 'status', 'restart', 'build', 'logs')]
  [string]$Command
)

$ErrorActionPreference = 'Stop'

$RootDir   = $PSScriptRoot
$DashDir   = Join-Path $RootDir 'dashboard'
$Entry     = Join-Path $DashDir 'server\src\index.js'
$PidFile   = Join-Path $DashDir '.dashboard.pid'
$LogRoot   = $(if ($env:LOG_ROOT) { $env:LOG_ROOT } else { Join-Path $RootDir 'logs' })
$LogDir    = Join-Path $LogRoot 'server'
# The server writes its own access.log / error.log here. The hidden process's
# console output (e.g. a crash before the logger starts) goes to console-*.log.
$ConsoleOut = Join-Path $LogDir 'console-out.log'
$ConsoleErr = Join-Path $LogDir 'console-err.log'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

$Port     = $(if ($env:PORT) { $env:PORT } else { '5005' })
$BindHost = $(if ($env:HOST) { $env:HOST } else { '127.0.0.1' })
$NodeBin  = $(if ($env:NODE_BIN) { $env:NODE_BIN } else { 'node' })

function Write-Log  ([string]$m) { Write-Host "[dashboard] $m" -ForegroundColor Green }
function Write-Warn ([string]$m) { Write-Host "[dashboard] $m" -ForegroundColor Yellow }
function Write-Err  ([string]$m) { Write-Host "[dashboard] $m" -ForegroundColor Red }

function Get-RunningPid {
  if (-not (Test-Path -LiteralPath $PidFile)) { return $null }
  $raw = Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1
  $procId = 0
  if (-not [int]::TryParse("$raw".Trim(), [ref]$procId)) { return $null }
  if (Get-Process -Id $procId -ErrorAction SilentlyContinue) { return $procId }
  return $null
}

function Invoke-Build {
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Err 'npm not found. Install Node.js (it includes npm), or run .\install.ps1'
    return $false
  }
  if (-not (Test-Path (Join-Path $DashDir 'client\node_modules'))) {
    Write-Err 'Client dependencies are missing. Run .\install.ps1 (or: cd dashboard; npm run install:all)'
    return $false
  }
  Write-Log 'Building the client (npm run build) ...'
  Push-Location $DashDir
  try {
    & npm run build --silent | Out-Host
    $ok = ($LASTEXITCODE -eq 0)
  } finally {
    Pop-Location
  }
  if (-not $ok) { Write-Err 'Client build failed; see the errors above.'; return $false }
  Write-Log 'Client built.'
  return $true
}

function Invoke-BuildOrExit {
  if (-not (Invoke-Build)) {
    Write-Err 'Not starting: the client build failed. The running server (if any) is unchanged.'
    exit 1
  }
}

# Port takeover, mirroring run.sh: a leftover dashboard of THIS project holding
# the port is replaced (unless a booking is running); any other holder is refused.
function Resolve-PortHolder {
  $conns = Get-NetTCPConnection -LocalPort ([int]$Port) -State Listen -ErrorAction SilentlyContinue
  if (-not $conns) { return }
  $mine = [regex]::Escape((Join-Path $DashDir 'server\src\index.js'))
  foreach ($c in @($conns)) {
    $holderPid = $c.OwningProcess
    $info = Get-CimInstance Win32_Process -Filter "ProcessId = $holderPid" -ErrorAction SilentlyContinue
    $cmd = if ($info) { "$($info.CommandLine)" } else { '' }
    $isMine = ($info -and $info.Name -match '^node(\.exe)?$' -and $cmd -match $mine)
    if (-not $isMine) {
      Write-Err "Port $Port is in use by another process (PID $holderPid). Free it or start with a different port, e.g. `$env:PORT=5006; .\run.ps1 start"
      exit 1
    }
    $booking = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^python' -and "$($_.CommandLine)" -match 'srivani_booking' }
    if ($booking) {
      Write-Err 'A booking is in progress (srivani_booking is running); not replacing the dashboard on this port.'
      exit 1
    }
    Write-Warn "Port $Port is held by a previous dashboard of this project (PID $holderPid); stopping it ..."
    & taskkill.exe /PID $holderPid /T /F 2>$null | Out-Null
    Start-Sleep -Milliseconds 500
  }
}
function Start-Dashboard {
  $procId = Get-RunningPid
  if ($procId) { Write-Warn "Already running (PID $procId) on http://${BindHost}:$Port"; return }
  if (Test-Path -LiteralPath $PidFile) { Remove-Item -LiteralPath $PidFile -Force }
  if (-not (Test-Path -LiteralPath $Entry)) {
    Write-Err "Server entry not found at $Entry. Run .\install.ps1"
    exit 1
  }
  if (-not (Test-Path (Join-Path $DashDir 'server\node_modules'))) {
    Write-Err 'Server dependencies are missing. Run .\install.ps1 (or: cd dashboard; npm run install:all)'
    exit 1
  }
  if (-not (Get-Command $NodeBin -ErrorAction SilentlyContinue)) {
    Write-Err "Node not found (NODE_BIN=$NodeBin). Install Node.js 20+ or set `$env:NODE_BIN."
    exit 1
  }
  if (-not $env:PYTHON_BIN -and -not (Test-Path (Join-Path $RootDir 'engine\.venv\Scripts\python.exe'))) {
    Write-Warn 'engine\.venv is missing, so bookings will fail. Run .\install.ps1 first.'
  }
  Resolve-PortHolder
  Write-Log "Starting booking-dashboard on http://${BindHost}:$Port ..."
  # The hidden child inherits these plus every other variable in this session.
  $env:HOST = $BindHost
  $env:PORT = $Port
  $proc = Start-Process -FilePath $NodeBin -ArgumentList @('server/src/index.js') `
    -WorkingDirectory $DashDir -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput $ConsoleOut -RedirectStandardError $ConsoleErr
  Set-Content -LiteralPath $PidFile -Value $proc.Id -Encoding ascii
  Start-Sleep -Seconds 1
  if (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue) {
    Write-Log "Started (PID $($proc.Id)). Logs: $LogDir"
  } else {
    Write-Err 'Failed to start; last log lines:'
    foreach ($f in @($ConsoleErr, $ConsoleOut, (Join-Path $LogDir 'error.log'))) {
      if (Test-Path -LiteralPath $f) { Get-Content -LiteralPath $f -Tail 15 }
    }
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
    exit 1
  }
}

function Stop-Dashboard {
  $ErrorActionPreference = 'Continue'   # taskkill writes to stderr; not an exception here
  $procId = Get-RunningPid
  if (-not $procId) {
    Write-Warn 'Not running.'
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
    return
  }
  Write-Log "Stopping (PID $procId) ..."
  # Windows has no SIGTERM: ask first, then force the whole process tree (the
  # server may have started the Python engine).
  & taskkill.exe /PID $procId /T 2>$null | Out-Null
  $waited = 0
  while ((Get-Process -Id $procId -ErrorAction SilentlyContinue) -and $waited -lt 10) {
    Start-Sleep -Milliseconds 500
    $waited++
  }
  if (Get-Process -Id $procId -ErrorAction SilentlyContinue) {
    Write-Warn 'Did not stop gracefully; forcing.'
    & taskkill.exe /PID $procId /T /F 2>$null | Out-Null
    Start-Sleep -Milliseconds 500
  }
  Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
  Write-Log 'Stopped.'
}

function Get-DashboardStatus {
  $procId = Get-RunningPid
  if ($procId) {
    Write-Log "RUNNING - PID $procId on http://${BindHost}:$Port"
    Write-Host "  pidfile: $PidFile"
    Write-Host "  logs:    $LogDir"
    return 0
  }
  if (Test-Path -LiteralPath $PidFile) {
    Write-Warn "STOPPED - stale pidfile present ($PidFile); the process is gone."
  } else {
    Write-Warn 'STOPPED - not running.'
  }
  return 1
}

function Show-Logs {
  $targets = @('access.log', 'error.log', 'console-out.log', 'console-err.log') |
    ForEach-Object { Join-Path $LogDir $_ } |
    Where-Object { Test-Path -LiteralPath $_ }
  if (-not $targets) { Write-Warn "No server logs yet under $LogDir."; return }
  # Follow every log file at once (Ctrl+C to stop).
  $jobs = foreach ($t in $targets) {
    Start-Job -ScriptBlock { param($p) Get-Content -LiteralPath $p -Tail 50 -Wait } -ArgumentList $t
  }
  try {
    while ($true) { $jobs | Receive-Job; Start-Sleep -Milliseconds 300 }
  } finally {
    $jobs | Stop-Job -ErrorAction SilentlyContinue
    $jobs | Remove-Job -Force -ErrorAction SilentlyContinue
  }
}

if (-not $Command) {
  Write-Host 'Usage: .\run.ps1 {start|stop|status|restart|build|logs}'
  exit 2
}

switch ($Command) {
  'start'   { Invoke-BuildOrExit; Start-Dashboard }
  'stop'    { Stop-Dashboard }
  'status'  { $code = Get-DashboardStatus; exit $code }
  'restart' { Invoke-BuildOrExit; Stop-Dashboard; Start-Dashboard }
  'build'   { if (Invoke-Build) { exit 0 } else { exit 1 } }
  'logs'    { Show-Logs }
}
