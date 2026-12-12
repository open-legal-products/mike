# Exercise the NSIS installer and use the installed app for every packaged test.
param([switch]$CheckWindow)

$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")
$setup = Get-Item dist/*.exe
$installationDir = Join-Path $env:RUNNER_TEMP "Mike Desktop"
$process = Start-Process $setup.FullName -ArgumentList "/S /D=$installationDir" -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "Installer exited with $($process.ExitCode)" }
# The installed executable is named after the productName that built it.
$productName = (Get-Content electron-builder.json -Raw | ConvertFrom-Json).productName
$binary = Get-Item (Join-Path $installationDir "$productName.exe")
$locale = Get-Item (Join-Path $installationDir "locales/en-US.pak")
if (!$locale.Length) { throw "Missing or empty English locale" }
$archive = Get-Item (Join-Path $installationDir "resources/app.asar")
if (!$archive.Length -or $archive.Length -gt (2 * 1024 * 1024)) {
    throw "Invalid installed app.asar size $($archive.Length) bytes (maximum 2 MiB)"
}

function Test-ShellWindow($userData) {
    $settings = Join-Path $userData "settings.json"
    $app = Start-Process $binary.FullName -PassThru -Environment @{
        MIKE_USER_DATA_DIR = $userData
        MIKE_SERVER_URL = $null
    }
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($app.WaitForExit(200)) { throw "Mike exited before opening a window ($($app.ExitCode))" }
            if ($timer.Elapsed.TotalSeconds -gt 60) { throw "Timed out waiting for the Mike window" }
            $app.Refresh()
        } until ($app.MainWindowHandle -ne [IntPtr]::Zero -and $app.MainWindowTitle -eq "Mike")

        # Require a fresh write on close, even when restarting with saved bounds.
        if (Test-Path $settings) { Move-Item $settings "$settings.before-close" -Force }
        if (!$app.CloseMainWindow()) { throw "Could not close the Mike window" }
        if (!$app.WaitForExit(30000)) { throw "Mike did not quit after closing its window" }
        if ($app.ExitCode -ne 0) { throw "Mike exited with $($app.ExitCode)" }
        $bounds = (Get-Content $settings -Raw | ConvertFrom-Json).bounds
        if ($null -eq $bounds.x -or $null -eq $bounds.y -or $bounds.width -lt 800 -or $bounds.height -lt 600) {
            throw "Invalid saved window bounds in $settings"
        }
        return $bounds
    } finally {
        if (!$app.HasExited) { $app.Kill($true) }
        $app.Dispose()
    }
}

if ($CheckWindow) {
    if (Test-Path (Join-Path $installationDir "resources/local-stack")) {
        throw "The server-only installer included the local stack"
    }
    $userData = Join-Path $env:RUNNER_TEMP "Mike shell $([guid]::NewGuid())"
    try {
        $bounds = Test-ShellWindow $userData
        # Shrink within the first window's footprint so a default-sized restart
        # cannot pass. Electron reports device-independent pixels.
        $bounds.width = [Math]::Max(800, [int]$bounds.width - 80)
        $bounds.height = [Math]::Max(600, [int]$bounds.height - 60)
        @{ bounds = $bounds } | ConvertTo-Json | Set-Content (Join-Path $userData "settings.json")
        $restored = Test-ShellWindow $userData
        if ([Math]::Abs($restored.width - $bounds.width) -gt 1 -or
            [Math]::Abs($restored.height - $bounds.height) -gt 1) {
            throw "Expected window size $($bounds.width)x$($bounds.height), got $($restored.width)x$($restored.height)"
        }
    } finally {
        if (Test-Path $userData) { Remove-Item -LiteralPath $userData -Recurse -Force }
    }
}
"MIKE_E2E_BINARY=$($binary.FullName)" >> $env:GITHUB_ENV
