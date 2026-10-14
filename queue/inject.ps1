<#
.SYNOPSIS
  PowerShell shortcut for a SRIVANI current-day booking with queue injection.
.DESCRIPTION
  Bypasses normal /dms/continue flow and injects directly into the queue.
.EXAMPLE
  .\inject.ps1
  .\inject.ps1 --inject-position 2
  .\inject.ps1 --no-ntp
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\inject.ps1 --inject-position 2
.NOTES
  Matches ./inject: uses the project config, adds --submit --inject, and forwards all flags.
#>

#Requires -Version 5.1

$ErrorActionPreference = 'Stop'
# Preserve the Python exit code even when newer PowerShell sessions opt into
# treating native nonzero exits as PowerShell errors.
$PSNativeCommandUseErrorActionPreference = $false

$BookingArguments = @($args)
$BookingExitCode = 1

Push-Location -LiteralPath $PSScriptRoot
try {
    $BookingPython = $null
    $PythonPrefix = @()

    foreach ($relativePath in @('.venv-capture\Scripts\python.exe', '.venv\Scripts\python.exe')) {
        $candidatePath = Join-Path $PSScriptRoot $relativePath
        if (Test-Path -LiteralPath $candidatePath -PathType Leaf) {
            $BookingPython = $candidatePath
            break
        }
    }

    if (-not $BookingPython) {
        foreach ($spec in @(@('py', '-3'), @('python3'), @('python'))) {
            $command = Get-Command $spec[0] -CommandType Application -ErrorAction SilentlyContinue |
                Select-Object -First 1
            if (-not $command) { continue }
            $prefix = @()
            if ($spec.Count -gt 1) { $prefix = @($spec[1..($spec.Count - 1)]) }
            try {
                & $command.Source @prefix -c 'import sys; sys.exit(0 if sys.version_info[:2] >= (3, 10) else 1)' *> $null
                if ($LASTEXITCODE -eq 0) {
                    $BookingPython = $command.Source
                    $PythonPrefix = $prefix
                    break
                }
            } catch {
                continue
            }
        }
    }

    if (-not $BookingPython) {
        Write-Host 'Python 3.10+ was not found. Run setup.ps1 from this project first.' -ForegroundColor Red
        $BookingExitCode = 127
    } else {
        $PythonArguments = @($PythonPrefix + @(
            'srivani_booking.py', '--config', 'srivani-config.json', '--submit', '--inject'
        ) + $BookingArguments)
        & $BookingPython @PythonArguments
        $BookingExitCode = $LASTEXITCODE
    }
} finally {
    Pop-Location
}

exit $BookingExitCode
