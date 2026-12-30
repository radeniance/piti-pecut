<#
.SYNOPSIS
  One-click daily launcher for PiNiance (Backend Go Brain + Native Tauri Desktop Overlay).
  Serves the compiled PWA Dashboard directly on http://localhost:8090 (no npm run dev needed!).

.EXAMPLE
  .\scripts\start-piniance.ps1
  .\scripts\start-piniance.ps1 -Stop
#>
param(
    [switch]$Stop
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$BackendDir = Join-Path $RepoRoot "backend"
$BrainExe = Join-Path $BackendDir "bin\piniance-brain.exe"
$OverlayExe = Join-Path $RepoRoot "desktop\src-tauri\target\release\piniance-desktop.exe"

function Stop-PiNiance {
    foreach ($proc in @("piniance-desktop", "piniance-brain")) {
        $running = Get-Process -Name $proc -ErrorAction SilentlyContinue
        if ($running) {
            Stop-Process -Name $proc -Force -ErrorAction SilentlyContinue
            Write-Host "[PiNiance] Stopped $proc" -ForegroundColor Yellow
        }
    }
}

if ($Stop) {
    Stop-PiNiance
    Write-Host "[PiNiance] All PiNiance background processes stopped." -ForegroundColor Green
    exit 0
}

if (-not (Test-Path $BrainExe)) {
    Write-Error "Compiled backend binary not found at $BrainExe. Run 'go build -o bin/piniance-brain.exe ./cmd/brain' inside backend/ first."
}
if (-not (Test-Path $OverlayExe)) {
    Write-Error "Compiled desktop overlay binary not found at $OverlayExe. Run 'cargo build --release --features custom-protocol' inside desktop/src-tauri/ first."
}

Stop-PiNiance
Start-Sleep -Milliseconds 400

Start-Process -FilePath $BrainExe -WorkingDirectory $BackendDir -WindowStyle Minimized
Start-Sleep -Milliseconds 800
Start-Process -FilePath $OverlayExe -WorkingDirectory (Split-Path -Parent $OverlayExe)

Write-Host ""
Write-Host "PiNiance Jarvis is LIVE!" -ForegroundColor Cyan
Write-Host "  Dashboard PWA : http://localhost:8090  (served directly by Go Brain, 0 npm run dev)" -ForegroundColor White
Write-Host "  Voice Hotkey  : Hold Ctrl+Shift+Space anywhere on Windows" -ForegroundColor White
Write-Host "  Stop All      : .\scripts\start-piniance.ps1 -Stop" -ForegroundColor DarkGray
Write-Host ""
