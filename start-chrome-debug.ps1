<#
.SYNOPSIS
  Windows port of start-chrome-debug.sh: launch Chrome (or Edge) with remote
  debugging so the booking payment checkout can open as a NEW TAB in it.

.DESCRIPTION
  The booking engine attaches to a browser listening on --remote-debugging-port
  and opens the TTD checkout as a tab there. This helper starts such a browser
  with a DEDICATED profile directory, so it does not collide with your everyday
  Chrome profile and you do not have to close your normal browser.

  Works in Windows PowerShell 5.1 and PowerShell 7+.

.EXAMPLE
  .\start-chrome-debug.ps1                          # port 9333, dedicated debug profile
.EXAMPLE
  $env:PORT = 9444; .\start-chrome-debug.ps1        # custom port (match payment_remote_debugging_port)
.EXAMPLE
  $env:CHROME = 'C:\Path\To\chrome.exe'; .\start-chrome-debug.ps1

  If scripts are blocked, run once per session:
    Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
#>
[CmdletBinding()]
param(
  [int]$Port = $(if ($env:PORT) { [int]$env:PORT } else { 9333 }),
  [string]$ProfileDir = $(if ($env:PROFILE_DIR) { $env:PROFILE_DIR } else { Join-Path $env:USERPROFILE '.chrome-debug-booking' }),
  [string]$Chrome = $env:CHROME
)

$ErrorActionPreference = 'Stop'
$Endpoint = "http://127.0.0.1:$Port/json/version"

function Write-Log  ([string]$m) { Write-Host "[chrome-debug] $m" -ForegroundColor Green }
function Write-Warn ([string]$m) { Write-Host "[chrome-debug] $m" -ForegroundColor Yellow }
function Write-Err  ([string]$m) { [Console]::Error.WriteLine("[chrome-debug] $m") }

function Test-DebugPort {
  try {
    $r = Invoke-WebRequest -Uri $Endpoint -UseBasicParsing -TimeoutSec 2
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Find-Chrome {
  if ($Chrome) {
    if (Test-Path -LiteralPath $Chrome -PathType Leaf) { return $Chrome }
    return $null
  }
  $candidates = @(
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Chromium\Application\chrome.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe')
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return $c }
  }
  foreach ($name in @('chrome.exe', 'msedge.exe')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
  }
  return $null
}

# Already up? Reuse it.
if (Test-DebugPort) {
  Write-Log "A debuggable browser is already listening on port $Port. Reusing it."
  Write-Log 'Open http://127.0.0.1:5005 in that window and run your booking.'
  exit 0
}

$browser = Find-Chrome
if (-not $browser) {
  Write-Err 'No Chrome/Chromium/Edge browser found automatically.'
  Write-Err 'Install Google Chrome, or set $env:CHROME to the browser path and re-run.'
  exit 1
}
Write-Log "Using browser: $browser"

New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null
Write-Log "Launching the browser with remote debugging on port $Port"
Write-Log "  profile dir: $ProfileDir"

# Start detached so this script can return; the browser keeps running.
Start-Process -FilePath $browser -ArgumentList @(
  "--remote-debugging-port=$Port",
  "--user-data-dir=`"$ProfileDir`"",
  '--no-first-run',
  '--no-default-browser-check'
) | Out-Null

# Wait up to ~15 s for the DevTools endpoint to answer.
$deadline = (Get-Date).AddSeconds(15)
while (-not (Test-DebugPort)) {
  if ((Get-Date) -gt $deadline) {
    Write-Err 'The browser did not expose the debugging port within 15s.'
    Write-Err 'If the same profile dir is already open without debugging, close that window and re-run.'
    exit 1
  }
  Start-Sleep -Milliseconds 250
}

Write-Log "Browser is live and debuggable on port $Port."
Write-Log 'Now open http://127.0.0.1:5005 IN THIS BROWSER WINDOW and run your booking;'
Write-Log 'the payment checkout will open as a new tab in it.'
exit 0
