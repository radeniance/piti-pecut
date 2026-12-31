<#
.SYNOPSIS
  One-click daily launcher for PiNiance (Backend Go Brain + Native Tauri Desktop Overlay).
  Serves the compiled PWA Dashboard directly on http://localhost:8090 (no npm run dev needed!).
  Pass -Tunnel to expose an instant Rp0 HTTPS Cloudflare Tunnel for Mobile PWA access anywhere.

.EXAMPLE
  .\scripts\start-piniance.ps1
  .\scripts\start-piniance.ps1 -Tunnel
  .\scripts\start-piniance.ps1 -Stop
#>
param(
    [switch]$Stop,
    [switch]$Tunnel
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$BackendDir = Join-Path $RepoRoot "backend"
$BrainExe = Join-Path $BackendDir "bin\piniance-brain.exe"
$OverlayExe = Join-Path $RepoRoot "desktop\src-tauri\target\release\piniance-desktop.exe"
$TunnelLog = Join-Path $env:TEMP "piniance-cloudflared.log"

function Find-Cloudflared {
    $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\cloudflared.exe"),
        "C:\Program Files (x86)\cloudflared\cloudflared.exe",
        "C:\Program Files\cloudflared\cloudflared.exe"
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { return $c }
    }
    return $null
}

function Get-DotEnvValue($filePath, $key, $defaultVal) {
    if (-not (Test-Path $filePath)) { return $defaultVal }
    foreach ($line in (Get-Content $filePath)) {
        $trimmed = $line.Trim()
        if ($trimmed -eq "" -or $trimmed.StartsWith("#")) { continue }
        $idx = $trimmed.IndexOf("=")
        if ($idx -le 0) { continue }
        $k = $trimmed.Substring(0, $idx).Trim()
        if ($k -eq $key) {
            $v = $trimmed.Substring($idx + 1).Trim().Trim('"').Trim("'")
            if ($v -ne "") { return $v }
        }
    }
    return $defaultVal
}

function Stop-PiNiance {
    foreach ($proc in @("piniance-desktop", "piniance-brain", "cloudflared")) {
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

$EnvFile = Join-Path $BackendDir ".env"
$Port = Get-DotEnvValue $EnvFile "PORT" "8090"
$ApiSecret = Get-DotEnvValue $EnvFile "API_SECRET" "dev-local-secret"
$NamedTunnelName = Get-DotEnvValue $EnvFile "CLOUDFLARE_TUNNEL_NAME" ""
$NamedTunnelUrl = Get-DotEnvValue $EnvFile "CLOUDFLARE_TUNNEL_URL" ""
$MobilePwaUrl = (Get-DotEnvValue $EnvFile "MOBILE_PWA_URL" "https://piniance-pwa.pages.dev").TrimEnd("/")
$LocalBase = "http://localhost:$Port"
$TunnelUrl = $null

if ($Tunnel) {
    $cfBin = Find-Cloudflared
    if (-not $cfBin) {
        Write-Error "cloudflared not found! Install it first: winget install --id Cloudflare.cloudflared -e"
    }
    if (Test-Path $TunnelLog) { Remove-Item $TunnelLog -Force -ErrorAction SilentlyContinue }

    if ($NamedTunnelName -ne "" -and $NamedTunnelUrl -ne "") {
        Write-Host "[PiNiance] Starting Permanent Cloudflare Named Tunnel '$NamedTunnelName' -> $NamedTunnelUrl ..." -ForegroundColor Cyan
        Start-Process -FilePath $cfBin `
            -ArgumentList @("tunnel", "run", $NamedTunnelName) `
            -RedirectStandardError $TunnelLog `
            -WindowStyle Hidden
        $TunnelUrl = $NamedTunnelUrl.TrimEnd("/")
        Start-Sleep -Milliseconds 1500
    } else {
        Write-Host "[PiNiance] Starting Rp0 Cloudflare Quick Tunnel -> $LocalBase ..." -ForegroundColor Cyan
        Start-Process -FilePath $cfBin `
            -ArgumentList @("tunnel", "--url", $LocalBase, "--no-autoupdate") `
            -RedirectStandardError $TunnelLog `
            -WindowStyle Hidden

        for ($i = 0; $i -lt 40; $i++) {
            Start-Sleep -Milliseconds 500
            if (Test-Path $TunnelLog) {
                $raw = Get-Content $TunnelLog -Raw -ErrorAction SilentlyContinue
                if ($raw -match "https://[a-z0-9-]+\.trycloudflare\.com") {
                    $TunnelUrl = $Matches[0]
                    break
                }
            }
        }
    }
    if (-not $TunnelUrl) {
        Write-Warning "Cloudflare Tunnel URL not detected within 20s (check $TunnelLog). Continuing locally."
    } else {
        # Point FRONTEND_ORIGIN to the permanent Cloudflare Pages PWA so phone localStorage (API_SECRET) never resets,
        # while PUBLIC_BASE_URL carries the live backend tunnel and Google OAuth stays pinned to localhost!
        $env:PUBLIC_BASE_URL = $TunnelUrl
        if ($MobilePwaUrl -ne "" -and $MobilePwaUrl.StartsWith("https://")) {
            $env:FRONTEND_ORIGIN = $MobilePwaUrl
        } else {
            $env:FRONTEND_ORIGIN = $TunnelUrl
        }
        $env:GOOGLE_REDIRECT_URL = "$LocalBase/auth/google/callback"
    }
} else {
    Remove-Item Env:PUBLIC_BASE_URL -ErrorAction SilentlyContinue
    Remove-Item Env:FRONTEND_ORIGIN -ErrorAction SilentlyContinue
    Remove-Item Env:GOOGLE_REDIRECT_URL -ErrorAction SilentlyContinue
}

Start-Process -FilePath $BrainExe -WorkingDirectory $BackendDir -WindowStyle Minimized
Start-Sleep -Milliseconds 900

# Inject only client-facing URL, API secret, and workspace root into the desktop overlay process.
$env:PINIANCE_BRAIN_URL = $LocalBase
$env:PINIANCE_API_SECRET = $ApiSecret
$env:PINIANCE_WORKSPACE_DIR = $RepoRoot
Start-Process -FilePath $OverlayExe -WorkingDirectory (Split-Path -Parent $OverlayExe)
Remove-Item Env:PINIANCE_BRAIN_URL -ErrorAction SilentlyContinue
Remove-Item Env:PINIANCE_API_SECRET -ErrorAction SilentlyContinue
Remove-Item Env:PINIANCE_WORKSPACE_DIR -ErrorAction SilentlyContinue

if ($TunnelUrl) {
    for ($j = 0; $j -lt 15; $j++) {
        try {
            $null = Invoke-RestMethod -Uri "$LocalBase/health" -TimeoutSec 2
            break
        } catch {
            Start-Sleep -Milliseconds 400
        }
    }
    try {
        $body = @{ url = $TunnelUrl } | ConvertTo-Json
        $null = Invoke-RestMethod -Uri "$LocalBase/api/mobile/announce" `
            -Method Post `
            -Headers @{ "X-PiNiance-Secret" = $ApiSecret } `
            -ContentType "application/json" `
            -Body $body `
            -TimeoutSec 5
    } catch {
        Write-Warning "Could not push mobile link to Telegram: $($_.Exception.Message)"
    }
}

Write-Host ""
Write-Host "PiNiance Jarvis is LIVE!" -ForegroundColor Cyan
Write-Host "  Desktop Local : $LocalBase  (served directly by Go Brain, 0 npm run dev)" -ForegroundColor White
if ($TunnelUrl) {
    $displayMobile = if ($MobilePwaUrl -ne "" -and $MobilePwaUrl.StartsWith("https://") -and $MobilePwaUrl -ne $TunnelUrl) {
        "$MobilePwaUrl/?tab=voice&api=$TunnelUrl"
    } else {
        "$TunnelUrl/?tab=voice"
    }
    Write-Host "  Mobile PWA    : $displayMobile  (also sent to your Telegram!)" -ForegroundColor Green
} else {
    Write-Host "  Mobile Tunnel : Run '.\scripts\start-piniance.ps1 -Tunnel' when heading out!" -ForegroundColor DarkGray
}
Write-Host "  Voice Hotkey  : Hold Right Alt (or Ctrl+Shift+Space) anywhere on Windows" -ForegroundColor White
Write-Host "  Stop All      : .\scripts\start-piniance.ps1 -Stop" -ForegroundColor DarkGray
Write-Host ""
