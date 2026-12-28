[CmdletBinding()]
param([switch]$TestsOnly)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this script on Windows.' }
Push-Location $PSScriptRoot
$previousShots = $env:INTEGRA_UI_SCREENSHOTS
try {
    Get-Command node, cargo -ErrorAction Stop | Select-Object Name, Source
    $env:INTEGRA_UI_SCREENSHOTS = Join-Path $PSScriptRoot 'target\screenshots'
    node --test tests/ui/offline.mjs tests/extension/bridge.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Offline tests failed' }
    node tests/ui/run.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Browser tests failed' }
    cargo test --locked --workspace
    if ($LASTEXITCODE -ne 0) { throw 'Rust tests failed' }
    if (!$TestsOnly) {
        cargo build --locked --release -p integra-app --features custom-protocol
        if ($LASTEXITCODE -ne 0) { throw 'Release build failed' }
        Get-FileHash -Algorithm SHA256 -LiteralPath 'target\release\integra-app.exe'
    }
} finally {
    $env:INTEGRA_UI_SCREENSHOTS = $previousShots
    Pop-Location
}
