<#
.SYNOPSIS
    start-chrome-debug.ps1 — launch Chrome with remote debugging for the
    payment-checkout step.

.DESCRIPTION
    Booking opens the bank payment page in a Chrome the engine attaches to over
    the DevTools port (default 9333). This script locates chrome.exe and starts
    it with remote debugging enabled on a dedicated user-data directory so it
    does not collide with your normal Chrome profile.

    Start it in a separate PowerShell window and leave it open.

.PARAMETER Port
    DevTools remote-debugging port. Defaults to 9333 (the engine's default).

.EXAMPLE
    .\start-chrome-debug.ps1
    .\start-chrome-debug.ps1 -Port 9333
#>

[CmdletBinding()]
param(
    [int]$Port = 9333
)

$ErrorActionPreference = 'Stop'

# Locate chrome.exe, trying the common install locations in order.
$candidates = @(
    (Join-Path $env:ProgramFiles        'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA        'Google\Chrome\Application\chrome.exe')
)

$chrome = $null
foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path $candidate)) {
        $chrome = $candidate
        break
    }
}

if (-not $chrome) {
    Write-Host "Could not find chrome.exe in any of the usual locations:" -ForegroundColor Red
    foreach ($candidate in $candidates) {
        if ($candidate) { Write-Host "  $candidate" -ForegroundColor Red }
    }
    Write-Host "Install Google Chrome from https://www.google.com/chrome/ (or 'winget install Google.Chrome')," -ForegroundColor Red
    Write-Host "or edit this script with the correct path to chrome.exe." -ForegroundColor Red
    exit 1
}

# A dedicated profile dir keeps the debug session isolated from normal Chrome.
$userDataDir = Join-Path $env:USERPROFILE 'chrome-debug-profile'

Write-Host "Starting Chrome with remote debugging on port $Port" -ForegroundColor Green
Write-Host "  chrome:        $chrome"
Write-Host "  user-data-dir: $userDataDir"

& $chrome "--remote-debugging-port=$Port" "--user-data-dir=$userDataDir"
