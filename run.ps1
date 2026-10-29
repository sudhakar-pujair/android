<#
.SYNOPSIS
    run.ps1 — start / stop / status / restart the Booking Automation dashboard
    (Express + React) as a DETACHED background process on Windows.

.DESCRIPTION
    Native-Windows (PowerShell) equivalent of run.sh. Running the server this
    way survives closing the PowerShell window, because the process is launched
    detached (Start-Process -WindowStyle Hidden) and its PID is tracked in a
    pidfile. Lives in the project root and drives the dashboard/ Express server.

    Environment overrides (passed through to the server; see README):
      PORT (default 5005), HOST (default 127.0.0.1),
      APP_USERNAME, APP_PASSWORD, APP_SECRET_KEY, NODE_BIN

.EXAMPLE
    .\run.ps1 start      # start in the background (no-op if already up)
    .\run.ps1 stop       # stop the running server
    .\run.ps1 status     # report running/stopped + PID + port
    .\run.ps1 restart    # stop (if running) then start
    .\run.ps1 logs       # tail the server logs (Ctrl+C to stop tailing)
#>

[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$Command
)

$ErrorActionPreference = 'Stop'

# ----------------------------------------------------------------------------
# Resolve the project root (this script's dir) and the dashboard dir under it,
# so it works regardless of the caller's cwd. The Express server runs from
# dashboard/.
# ----------------------------------------------------------------------------
$RootDir   = $PSScriptRoot
$ScriptDir = Join-Path $RootDir 'dashboard'

$AppName   = "booking-dashboard"
$Entry     = Join-Path $ScriptDir 'server\src\index.js'
$PidFile   = Join-Path $ScriptDir '.dashboard.pid'

# All logs live under one directory at the project root: <repo>/logs. The
# server writes its own access.log/error.log under logs/server/; there is no
# separate dashboard.log.
$LogDir    = Join-Path $RootDir 'logs\server'
$AccessLog = Join-Path $LogDir 'access.log'
$LogFile   = Join-Path $LogDir 'error.log'
# The detached process's own stdout/stderr (the "listening on..." line and any
# startup crash before the app logger is up) is captured too — run.sh appends
# both to error.log. On Windows, Start-Process redirection truncates its target
# and cannot share one path for both streams, and it must not clobber the
# server's own error.log, so the bootstrap stdout/stderr go to dedicated sibling
# files instead. The logs subcommand tails them alongside the server logs.
$BootOut   = Join-Path $LogDir 'bootstrap.out.log'
$BootErr   = Join-Path $LogDir 'bootstrap.err.log'
if (-not (Test-Path $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

$Port    = if ($env:PORT)     { $env:PORT }     else { '5005' }
$HostVal = if ($env:HOST)     { $env:HOST }     else { '127.0.0.1' }
$NodeBin = if ($env:NODE_BIN) { $env:NODE_BIN } else { 'node' }

# ----------------------------------------------------------------------------
# Colored status helpers mirroring run.sh's [dashboard] log/warn/err.
# ----------------------------------------------------------------------------
function Write-Log  { param([string]$Message) Write-Host "[dashboard] $Message" -ForegroundColor Green }
function Write-Warn { param([string]$Message) Write-Host "[dashboard] $Message" -ForegroundColor Yellow }
function Write-Err  { param([string]$Message) Write-Host "[dashboard] $Message" -ForegroundColor Red }

# Return $true if $Pid is a live process.
function Test-Alive {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return $false }
    try {
        $null = Get-Process -Id $ProcessId -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

# Return the tracked PID if the pidfile points at a live process, else 0.
# Robust against a missing pidfile or stale/non-numeric content.
function Get-RunningPid {
    if (-not (Test-Path $PidFile)) { return 0 }
    $raw = $null
    try {
        $raw = (Get-Content -Path $PidFile -Raw -ErrorAction Stop).Trim()
    } catch {
        return 0
    }
    $parsed = 0
    if (-not [int]::TryParse($raw, [ref]$parsed)) { return 0 }
    if (Test-Alive -ProcessId $parsed) { return $parsed }
    return 0
}

function Start-Dashboard {
    $running = Get-RunningPid
    if ($running -ne 0) {
        Write-Warn "Already running (PID $running) on http://${HostVal}:${Port}"
        return
    }
    # Clean up a stale pidfile (process died without stop).
    if (Test-Path $PidFile) { Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue }

    if (-not (Test-Path $Entry)) {
        Write-Err "Server entry not found at $Entry. Run the installer (.\install.ps1) or: cd dashboard; npm run install:all"
        exit 1
    }
    $nodeCmd = Get-Command $NodeBin -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        Write-Err "Node not found (NODE_BIN=$NodeBin). Install Node.js 18+ or set `$env:NODE_BIN."
        exit 1
    }

    Write-Log "Starting $AppName on http://${HostVal}:${Port} ..."

    # Detach fully: Start-Process with a hidden window launches an independent
    # process that survives closing this PowerShell window, and -PassThru gives
    # us node's real PID to track. The bootstrap stdout/stderr are redirected to
    # dedicated files (Start-Process cannot share one path for both streams).
    # HOST/PORT are pushed into this session's environment first so the child
    # inherits them (Start-Process has no per-process env override).
    $env:HOST = $HostVal
    $env:PORT = $Port
    # Quote the entry path so a project path containing spaces (e.g.
    # "D:\...\New folder\...") is passed to node as a single argument rather
    # than being split on the space.
    $proc = Start-Process -FilePath $nodeCmd.Source `
        -ArgumentList @("`"$Entry`"") `
        -WorkingDirectory $ScriptDir `
        -WindowStyle Hidden `
        -RedirectStandardOutput $BootOut `
        -RedirectStandardError  $BootErr `
        -PassThru
    $newPid = $proc.Id
    Set-Content -Path $PidFile -Value $newPid

    # Give it a moment and confirm it stayed up.
    Start-Sleep -Seconds 1
    if (Test-Alive -ProcessId $newPid) {
        Write-Log "Started (PID $newPid) on http://${HostVal}:${Port}"
        Write-Log "Logs: $LogFile"
    } else {
        Write-Err "Failed to start; last log lines:"
        $tailFiles = @()
        if (Test-Path $BootErr) { $tailFiles += $BootErr }
        if (Test-Path $LogFile) { $tailFiles += $LogFile }
        if ($tailFiles.Count -gt 0) {
            Get-Content -Path $tailFiles -Tail 15 -ErrorAction SilentlyContinue
        }
        Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
        exit 1
    }
}

function Stop-Dashboard {
    $procId = Get-RunningPid
    if ($procId -eq 0) {
        Write-Warn "Not running."
        if (Test-Path $PidFile) { Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue }
        return
    }
    Write-Log "Stopping (PID $procId) ..."
    # Graceful first, then force if it does not exit in time.
    Stop-Process -Id $procId -ErrorAction SilentlyContinue
    $waited = 0
    while ((Test-Alive -ProcessId $procId) -and ($waited -lt 10)) {
        Start-Sleep -Milliseconds 500
        $waited++
    }
    if (Test-Alive -ProcessId $procId) {
        Write-Warn "Did not stop gracefully; forcing kill."
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
    }
    if (Test-Path $PidFile) { Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue }
    Write-Log "Stopped."
}

function Get-DashboardStatus {
    $procId = Get-RunningPid
    if ($procId -ne 0) {
        Write-Log "RUNNING - PID $procId on http://${HostVal}:${Port}"
        Write-Host "  pidfile: $PidFile"
        Write-Host "  logfile: $LogFile"
        return 0
    }
    if (Test-Path $PidFile) {
        Write-Warn "STOPPED - stale pidfile present ($PidFile); the process is gone."
    } else {
        Write-Warn "STOPPED - not running."
    }
    return 1
}

function Restart-Dashboard {
    Stop-Dashboard
    Start-Dashboard
}

function Show-Logs {
    # Tail the server's access + error logs together (plus bootstrap output).
    $targets = @()
    if (Test-Path $AccessLog) { $targets += $AccessLog }
    if (Test-Path $LogFile)   { $targets += $LogFile }
    if (Test-Path $BootErr)   { $targets += $BootErr }
    if (Test-Path $BootOut)   { $targets += $BootOut }
    if ($targets.Count -eq 0) {
        Write-Warn "No server logs yet under $LogDir."
        return
    }
    Get-Content -Path $targets -Tail 50 -Wait
}

switch ($Command) {
    'start'   { Start-Dashboard }
    'stop'    { Stop-Dashboard }
    'status'  { exit (Get-DashboardStatus) }
    'restart' { Restart-Dashboard }
    'logs'    { Show-Logs }
    default {
        [Console]::Error.WriteLine("Usage: .\run.ps1 {start|stop|status|restart|logs}")
        exit 2
    }
}
