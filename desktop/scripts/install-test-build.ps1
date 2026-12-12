# Exercise the NSIS installer and use the installed app for every packaged test.
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")
$setup = Get-Item dist/*.exe
$installationDir = Join-Path $env:RUNNER_TEMP "Mike Desktop"
$process = Start-Process $setup.FullName -ArgumentList "/S /D=$installationDir" -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "Installer exited with $($process.ExitCode)" }
# The installed executable is named after the productName that built it.
$productName = (Get-Content electron-builder.json -Raw | ConvertFrom-Json).productName
$binary = Get-Item (Join-Path $installationDir "$productName.exe")
"MIKE_E2E_BINARY=$($binary.FullName)" >> $env:GITHUB_ENV
