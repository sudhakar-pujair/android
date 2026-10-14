<#
.SYNOPSIS
  One-shot setup for the SRIVANI booking client on Windows.

.DESCRIPTION
  Mirrors setup.sh for Windows. Ensures Python 3.10+ is present, creates a virtual
  environment, installs Playwright and Chromium for capture/checkout,
  compile-checks the app, and prepares the config file.

.EXAMPLE
  # From PowerShell, in the project folder:
  powershell -ExecutionPolicy Bypass -File .\setup.ps1

.NOTES
  Safe to re-run: a working venv is reused and existing config is preserved.
#>

#Requires -Version 5.1

# Stop on any uncaught error.
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Work from the script's own directory so paths are stable.
# ---------------------------------------------------------------------------
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

$App           = 'srivani_booking.py'
$VenvDir       = '.venv-capture'
$Requirements  = 'requirements-capture.txt'
$Config        = 'srivani-config.json'
$ConfigExample = 'srivani-config.example.json'
$MinMajor      = 3
$MinMinor      = 10

function Write-Log  ([string]$m) { Write-Host "[setup] $m"  -ForegroundColor Green }
function Write-Warn ([string]$m) { Write-Host "[setup] $m"  -ForegroundColor Yellow }
function Write-Err  ([string]$m) { Write-Host "[setup] $m"  -ForegroundColor Red }

# Invoke a Python "spec" (array of command + optional args) with extra args,
# capturing exit code. Avoids the PowerShell reverse-range gotcha for
# single-element arrays ($a[1..0] is NOT empty in PowerShell).
function Invoke-Py {
    param(
        [string[]]$Spec,
        [string[]]$ExtraArgs,
        [switch]$CheckExitCode,
        [string]$FailureMessage = 'Python command failed.'
    )
    $cmd = $Spec[0]
    $pre = @()
    if ($Spec.Count -gt 1) { $pre = $Spec[1..($Spec.Count - 1)] }
    $all = @($pre + $ExtraArgs)
    & $cmd @all
    # Windows PowerShell does not automatically stop on native nonzero exits.
    if ($CheckExitCode -and $LASTEXITCODE -ne 0) {
        throw "$FailureMessage (exit code $LASTEXITCODE)."
    }
}

# ---------------------------------------------------------------------------
# 1. Verify the application file is present.
# ---------------------------------------------------------------------------
if (-not (Test-Path -LiteralPath $App -PathType Leaf)) {
    Write-Err "Cannot find $App in $ScriptDir. Run this script from the project directory."
    exit 1
}
if (-not (Test-Path -LiteralPath $Requirements -PathType Leaf)) {
    Write-Err "Cannot find $Requirements in $ScriptDir."
    exit 1
}

# ---------------------------------------------------------------------------
# 2. Find a Python 3.10+ interpreter.
#    Prefer the Windows 'py' launcher, then explicit pythonX.Y, then python.
# ---------------------------------------------------------------------------
function Test-PythonVersion([string[]]$exe) {
    # $exe is the command plus any leading args (e.g. @('py','-3.12')).
    try {
        $code = "import sys; sys.exit(0 if sys.version_info[:2] >= ($MinMajor,$MinMinor) else 1)"
        Invoke-Py -Spec $exe -ExtraArgs @('-c', $code) -CheckExitCode *> $null
        return $true
    } catch {
        return $false
    }
}

function Find-Python {
    # Candidate invocations, each as an array (command + optional args).
    $candidates = @(
        @('py','-3.13'), @('py','-3.12'), @('py','-3.11'), @('py','-3.10'),
        @('py','-3'),
        @('python3.13'), @('python3.12'), @('python3.11'), @('python3.10'),
        @('python3'), @('python')
    )
    foreach ($c in $candidates) {
        if (Get-Command $c[0] -ErrorAction SilentlyContinue) {
            if (Test-PythonVersion $c) { return ,$c }
        }
    }
    return $null
}

$Python = Find-Python

if (-not $Python) {
    Write-Warn "No Python $MinMajor.$MinMinor+ was found on PATH."
    # Try winget if available (non-interactive install of a recent Python).
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        Write-Log "Attempting to install Python via winget..."
        try {
            winget install --id Python.Python.3.12 -e --source winget `
                --accept-package-agreements --accept-source-agreements
            if ($LASTEXITCODE -ne 0) {
                throw "winget returned exit code $LASTEXITCODE."
            }
            # winget updates PATH for new shells; refresh this session's PATH.
            $env:Path = (@(
                [System.Environment]::GetEnvironmentVariable('Path','Machine'),
                [System.Environment]::GetEnvironmentVariable('Path','User'),
                $env:Path
            ) | Where-Object { $_ }) -join [System.IO.Path]::PathSeparator
            $Python = Find-Python
        } catch {
            Write-Warn "winget install did not complete: $($_.Exception.Message)"
        }
    }
}

if (-not $Python) {
    Write-Err "Could not find or install Python $MinMajor.$MinMinor+."
    Write-Err "  Install it from https://www.python.org/downloads/ (check 'Add python.exe to PATH'),"
    Write-Err "  or run: winget install Python.Python.3.12"
    Write-Err "Then re-run this script."
    exit 1
}

$PyVersion = (Invoke-Py -Spec $Python -ExtraArgs @('-c', 'import sys; print(*sys.version_info[:3], sep=chr(46))') -CheckExitCode).Trim()
Write-Log "Using Python $PyVersion ($($Python -join ' '))."

# ---------------------------------------------------------------------------
# 3. Create or repair the virtual environment.
# ---------------------------------------------------------------------------
$VenvPath = Join-Path $ScriptDir $VenvDir
$VenvPy = Join-Path $VenvPath 'Scripts\python.exe'

function Test-VirtualEnvironment {
    if (-not (Test-Path -LiteralPath $VenvPy -PathType Leaf)) {
        return $false
    }
    try {
        $code = "import sys; from pathlib import Path; sys.exit(0 if sys.prefix != sys.base_prefix and Path(sys.prefix).resolve() == Path(sys.argv[1]).resolve() and sys.version_info[:2] >= ($MinMajor,$MinMinor) else 1)"
        Invoke-Py -Spec @($VenvPy) -ExtraArgs @('-c', $code, $VenvPath) -CheckExitCode *> $null
        Invoke-Py -Spec @($VenvPy) -ExtraArgs @('-m', 'pip', '--version') -CheckExitCode *> $null
        return $true
    } catch {
        return $false
    }
}

if (-not (Test-VirtualEnvironment)) {
    Write-Log "Creating or repairing virtual environment in $VenvDir ..."
    Invoke-Py -Spec $Python -ExtraArgs @('-m', 'venv', $VenvDir) -CheckExitCode `
        -FailureMessage 'Failed to create the virtual environment. Verify that your Python installation includes venv and pip.'
    if (-not (Test-VirtualEnvironment)) {
        Write-Err "Virtual environment validation failed. Check the Python installation and re-run setup."
        exit 1
    }
} else {
    Write-Log "Virtual environment already exists; reusing it."
}

# ---------------------------------------------------------------------------
# 4. Install Python requirements and Chromium inside the virtual environment.
# ---------------------------------------------------------------------------
Write-Log "Installing capture and checkout requirements in $VenvDir ..."
Invoke-Py -Spec @($VenvPy) -ExtraArgs @('-m', 'pip', 'install', '-r', $Requirements) -CheckExitCode `
    -FailureMessage 'Capture and checkout dependency installation failed.'

Write-Log 'Installing Chromium...'
Invoke-Py -Spec @($VenvPy) -ExtraArgs @('-m', 'playwright', 'install', 'chromium') -CheckExitCode `
    -FailureMessage 'Chromium installation failed.'

# ---------------------------------------------------------------------------
# 5. Compile-check the app under the venv interpreter.
# ---------------------------------------------------------------------------
Write-Log "Verifying the application compiles..."
Invoke-Py -Spec @($VenvPy) -ExtraArgs @('-m', 'py_compile', $App) -CheckExitCode `
    -FailureMessage "The application failed to compile. Check $App for syntax errors."
Write-Log "Compile check passed."

# ---------------------------------------------------------------------------
# 6. Prepare the config from the example (never overwrite an existing one).
# ---------------------------------------------------------------------------
function Restrict-FileToCurrentUser([string]$path) {
    # Replace inherited ACLs with a single Full-Control entry for the current
    # user, so the secrets file is not readable by other accounts.
    try {
        $acl = New-Object System.Security.AccessControl.FileSecurity
        $acl.SetAccessRuleProtection($true, $false)  # disable inheritance, drop inherited
        $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            $me, 'FullControl', 'Allow')
        $acl.AddAccessRule($rule)
        Set-Acl -LiteralPath $path -AclObject $acl
    } catch {
        Write-Warn "Could not tighten permissions on $path ($($_.Exception.Message)). Keep it private manually."
    }
}

if (Test-Path -LiteralPath $Config) {
    Write-Log "Config $Config already exists; leaving it untouched."
} elseif (Test-Path -LiteralPath $ConfigExample) {
    Copy-Item -LiteralPath $ConfigExample -Destination $Config
    Restrict-FileToCurrentUser $Config
    Write-Warn "Created $Config from the example. EDIT IT before running:"
    Write-Warn "  - set your TTD username (and password, or use the TTD_PASSWORD env var)"
    Write-Warn "  - fill in real pilgrim details (name, age, gender, Aadhaar)"
    Write-Warn "  - review payment_gateway (UNION or ICICI)"
} else {
    Write-Warn "No $Config or $ConfigExample found; create $Config manually before running."
}

if (Test-Path -LiteralPath $Config) { Restrict-FileToCurrentUser $Config }

# ---------------------------------------------------------------------------
# 7. Done — print how to run.
# ---------------------------------------------------------------------------
Write-Log "Setup complete."
Write-Host ""
Write-Host 'Check installed packages and the Chromium runtime:'
Write-Host '  .\status.ps1'
Write-Host '  powershell -ExecutionPolicy Bypass -File .\status.ps1'
Write-Host ""
Write-Host 'Check Python dependencies and open Chromium for a browser test:'
Write-Host "  & `"$VenvPy`" -m pip check"
Write-Host "  & `"$VenvPy`" -m playwright open --browser chromium about:blank"
Write-Host ""
Write-Host "Run the application with the venv interpreter:"
Write-Host ""
$ActivateScript = Join-Path $VenvPath 'Scripts\Activate.ps1'
Write-Host '  # activate in each new PowerShell session (optional with paths below):'
Write-Host "  & `"$ActivateScript`""
Write-Host ""
Write-Host "  # offline preview (no network, no booking):"
Write-Host "  & `"$VenvPy`" $App --config $Config"
Write-Host ""
Write-Host "  # when does today's quota open?"
Write-Host "  & `"$VenvPy`" $App --config $Config --when"
Write-Host ""
Write-Host "  # live prerequisite check (no booking):"
Write-Host "  & `"$VenvPy`" $App --config $Config --check"
Write-Host ""
Write-Host "  # the real booking (times the release and submits once):"
Write-Host "  & `"$VenvPy`" $App --config $Config --submit"
Write-Host '  # PowerShell shortcut for a NEW booking attempt; forwards extra flags:'
Write-Host '  .\book.ps1'
Write-Host '  .\book.ps1 --no-ntp'
Write-Host '  # if the current session blocks scripts, use a temporary policy bypass:'
Write-Host '  powershell -ExecutionPolicy Bypass -File .\book.ps1'
Write-Host ""
Write-Host '  # standalone browser capture:'
Write-Host "  & `"$VenvPy`" collect_payment_api.py"
Write-Host ""
Write-Host 'Capture and payment checkout open a visible browser and require an'
Write-Host 'interactive graphical desktop session.'
Write-Host ""
Write-Host "Tip: to avoid storing the password in the file, set it for the session first:"
Write-Host '  $env:TTD_PASSWORD = "your-password"'
Write-Host ""
Write-Warn "$Config holds your password and Aadhaar numbers. It is git-ignored and"
Write-Warn "restricted to your user. Do not commit or share it."
