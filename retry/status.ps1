<#
.SYNOPSIS
  Check the Windows packages installed by setup.ps1.
.DESCRIPTION
  Reports Python, virtual environment, pip, required package versions, and
  Chromium startup status without installing packages or visiting any website.
.EXAMPLE
  .\status.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\status.ps1
.NOTES
  Exit code 0 means required checks passed; 1 means a required check failed.
  Chromium briefly runs headlessly on a blank page. Config contents are not read.
#>

#Requires -Version 5.1

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$StatusFailed = $false
$LauncherEnvironment = @{}
foreach ($name in @('PYTHON_MANAGER_AUTOMATIC_INSTALL', 'PYLAUNCHER_ALLOW_INSTALL', 'PYLAUNCHER_ALWAYS_INSTALL')) {
    $LauncherEnvironment[$name] = @{
        Exists = Test-Path -LiteralPath "Env:$name"
        Value = [System.Environment]::GetEnvironmentVariable($name, 'Process')
    }
}

function Write-Status {
    param([string]$Status, [string]$Message)
    Write-Host "[$Status] $Message"
    if ($Status -eq 'FAIL') { $script:StatusFailed = $true }
}

function Find-StatusPython {
    $candidates = @(
        @('py', '-3.13'), @('py', '-3.12'), @('py', '-3.11'), @('py', '-3.10'), @('py', '-3'),
        @('python3.13'), @('python3.12'), @('python3.11'), @('python3.10'), @('python3'), @('python')
    )
    foreach ($spec in $candidates) {
        $command = Get-Command $spec[0] -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if (-not $command) { continue }
        $prefix = @()
        if ($spec.Count -gt 1) { $prefix = @($spec[1..($spec.Count - 1)]) }
        try {
            & $command.Source @prefix -c 'import sys; sys.exit(0 if sys.version_info[:2] >= (3, 10) else 1)' *> $null
            $probeExitCode = $LASTEXITCODE
            if ($probeExitCode -eq 0) { return ,(@($command.Source) + $prefix) }
        } catch {
            continue
        }
    }
    return $null
}

Push-Location -LiteralPath $PSScriptRoot
try {
    # Discovery must not trigger runtime installation through either Windows launcher.
    [System.Environment]::SetEnvironmentVariable('PYTHON_MANAGER_AUTOMATIC_INSTALL', 'false', 'Process')
    Remove-Item -LiteralPath 'Env:PYLAUNCHER_ALLOW_INSTALL' -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath 'Env:PYLAUNCHER_ALWAYS_INSTALL' -ErrorAction SilentlyContinue
    $VenvPath = Join-Path $PSScriptRoot '.venv-capture'
    $VenvPy = Join-Path $VenvPath 'Scripts\python.exe'
    $Requirements = Join-Path $PSScriptRoot 'requirements-capture.txt'
    $CheckScript = Join-Path $PSScriptRoot 'setup_status.py'

    Write-Host "Checking setup in $PSScriptRoot"
    Write-Host ''

    $Python = Find-StatusPython
    if ($Python) {
        Write-Status 'PASS' "Python 3.10+ is available: $($Python -join ' ')"
    } else {
        Write-Status 'FAIL' 'Python 3.10+ was not found on PATH. Run setup.ps1 first.'
    }

    if (-not (Test-Path -LiteralPath $VenvPy -PathType Leaf)) {
        Write-Status 'FAIL' "Virtual environment interpreter missing: $VenvPy"
        Write-Status 'SKIP' 'Venv pip, requirements, and Chromium checks require that interpreter.'
    } elseif (-not (Test-Path -LiteralPath $CheckScript -PathType Leaf)) {
        Write-Status 'FAIL' "Shared status checker missing: $CheckScript"
    } else {
        try {
            & $VenvPy -B -u $CheckScript $Requirements $VenvPath
            $checkExitCode = $LASTEXITCODE
            if ($checkExitCode -ne 0) { $StatusFailed = $true }
        } catch {
            Write-Status 'FAIL' "Could not run the Python/browser checks: $($_.Exception.Message)"
        }
    }

    if (Test-Path -LiteralPath 'srivani-config.json' -PathType Leaf) {
        Write-Status 'PASS' 'Config file exists: srivani-config.json (contents not checked).'
    } else {
        Write-Status 'WARN' 'Config file missing: srivani-config.json. Run setup.ps1 and fill it in before booking.'
    }
    if (-not [System.Environment]::UserInteractive) {
        Write-Status 'WARN' 'No interactive desktop session; visible capture and checkout need a graphical desktop.'
    }

    Write-Host ''
    if ($StatusFailed) {
        Write-Host 'Setup checks failed. Review the failures above; install missing dependencies with setup.ps1, then retry status.ps1.'
    } else {
        Write-Host 'All setup package checks passed. Warnings above may still need attention.'
    }
} finally {
    foreach ($name in $LauncherEnvironment.Keys) {
        $previous = $LauncherEnvironment[$name]
        if ($previous.Exists) {
            [System.Environment]::SetEnvironmentVariable($name, $previous.Value, 'Process')
        } else {
            Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
        }
    }
    Pop-Location
}

if ($StatusFailed) { exit 1 }
exit 0
