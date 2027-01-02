# PiNiance SkyDive — Persistent Warm Windows UI Automation (UIA) Reader
# Reverse-engineered from Freefall's semantic accessibility grounding + password blacklist.
#
# Usage:
#   One-shot:   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\win-uia.ps1 -Once
#   Warm loop:  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\win-uia.ps1
#               (write any line to stdin -> outputs 1 JSON line to stdout; write "exit" to stop)

param(
    [switch]$Once,
    [int]$MaxElements = 60,
    [int]$MaxDepth = 16
)

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class PiNianceUiaNative {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr dpiContext);

    public static void EnablePerMonitorDpi() {
        try {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (IntPtr)(-4)
            SetProcessDpiAwarenessContext(new IntPtr(-4));
        } catch {
            try { SetProcessDPIAware(); } catch { }
        }
    }
}
"@ -ErrorAction SilentlyContinue

[PiNianceUiaNative]::EnablePerMonitorDpi()

$InteractiveRoles = @{
    'ControlType.Button'     = 'Button'
    'ControlType.Edit'       = 'Edit'
    'ControlType.MenuItem'   = 'MenuItem'
    'ControlType.TabItem'    = 'TabItem'
    'ControlType.ListItem'   = 'ListItem'
    'ControlType.Hyperlink'  = 'Hyperlink'
    'ControlType.CheckBox'   = 'CheckBox'
    'ControlType.RadioButton'= 'RadioButton'
    'ControlType.ComboBox'   = 'ComboBox'
    'ControlType.TreeItem'   = 'TreeItem'
    'ControlType.Slider'     = 'Slider'
    'ControlType.SplitButton'= 'SplitButton'
}

$SensitiveWindowPatterns = @(
    'bitwarden', '1password', 'keepass', 'lastpass', 'dashlane',
    'windows security', 'credential manager', 'user account control',
    'password manager', 'vault'
)

function Test-SensitiveWindow([string]$Title) {
    if ([string]::IsNullOrWhiteSpace($Title)) { return $false }
    $lower = $Title.ToLowerInvariant()
    foreach ($pat in $SensitiveWindowPatterns) {
        if ($lower.Contains($pat)) { return $true }
    }
    return $false
}

function Get-UiaSnapshot {
    $screenW = [Math]::Max(1, [PiNianceUiaNative]::GetSystemMetrics(0))
    $screenH = [Math]::Max(1, [PiNianceUiaNative]::GetSystemMetrics(1))
    $hwnd = [PiNianceUiaNative]::GetForegroundWindow()

    if ($hwnd -eq [IntPtr]::Zero) {
        return [ordered]@{
            ok          = $true
            window      = ''
            sensitive   = $false
            screen_w    = $screenW
            screen_h    = $screenH
            elements    = @()
        }
    }

    try {
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    } catch {
        return [ordered]@{
            ok       = $false
            error    = $_.Exception.Message
            screen_w = $screenW
            screen_h = $screenH
            elements = @()
        }
    }

    if ($null -eq $root) {
        return [ordered]@{
            ok       = $true
            window   = ''
            sensitive= $false
            screen_w = $screenW
            screen_h = $screenH
            elements = @()
        }
    }

    $winTitle = ''
    try { $winTitle = [string]$root.Current.Name } catch { $winTitle = '' }

    # Freefall privacy guardrail: never scrape password managers or Windows Security prompts
    if (Test-SensitiveWindow $winTitle) {
        return [ordered]@{
            ok        = $true
            window    = $winTitle
            sensitive = $true
            screen_w  = $screenW
            screen_h  = $screenH
            elements  = @()
        }
    }

    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $results = New-Object System.Collections.Generic.List[object]
    $seenKeys = New-Object System.Collections.Generic.HashSet[string]
    $queue = New-Object System.Collections.Generic.Queue[object]
    $queue.Enqueue(@($root, 0))
    $visited = 0
    $maxVisited = 900

    while ($queue.Count -gt 0 -and $results.Count -lt $MaxElements -and $visited -lt $maxVisited) {
        $pair = $queue.Dequeue()
        $node = $pair[0]
        $depth = [int]$pair[1]
        $visited++

        if ($depth -gt 0) {
            try {
                $cur = $node.Current
                # Freefall password blacklist: strictly skip password inputs
                if ($cur.IsPassword -or $cur.IsOffscreen -or -not $cur.IsEnabled) {
                    continue
                }

                $ctrlKey = $cur.ControlType.ProgrammaticName
                if ($InteractiveRoles.ContainsKey($ctrlKey)) {
                    $rect = $cur.BoundingRectangle
                    if (-not $rect.IsEmpty -and $rect.Width -ge 6 -and $rect.Height -ge 6) {
                        $cx = $rect.Left + ($rect.Width / 2.0)
                        $cy = $rect.Top + ($rect.Height / 2.0)
                        if ($cx -ge 0 -and $cx -le $screenW -and $cy -ge 0 -and $cy -le $screenH) {
                            $nx = [int][Math]::Round(($cx / $screenW) * 1000.0)
                            $ny = [int][Math]::Round(($cy / $screenH) * 1000.0)
                            $name = ([string]$cur.Name).Trim()
                            if ($name.Length -gt 64) { $name = $name.Substring(0, 64) }
                            $role = $InteractiveRoles[$ctrlKey]

                            # Keep named controls or Edit/ComboBox fields even when blank
                            if ($name -ne '' -or $role -eq 'Edit' -or $role -eq 'ComboBox') {
                                $dedupeKey = "$role|$name|$([int]($nx/8))|$([int]($ny/8))"
                                if ($seenKeys.Add($dedupeKey)) {
                                    $results.Add([ordered]@{
                                        id   = $results.Count + 1
                                        role = $role
                                        name = $name
                                        nx   = [Math]::Max(0, [Math]::Min(1000, $nx))
                                        ny   = [Math]::Max(0, [Math]::Min(1000, $ny))
                                    })
                                }
                            }
                        }
                    }
                }
            } catch {
                # Ignore transient COM exceptions on dynamically updated UI trees
            }
        }

        if ($depth -lt $MaxDepth) {
            try {
                $child = $walker.GetFirstChild($node)
                $childCount = 0
                while ($null -ne $child -and $childCount -lt 64 -and $visited -lt $maxVisited) {
                    $queue.Enqueue(@($child, $depth + 1))
                    $child = $walker.GetNextSibling($child)
                    $childCount++
                }
            } catch {
                # Ignore child traversal errors
            }
        }
    }

    return [ordered]@{
        ok        = $true
        window    = $winTitle
        sensitive = $false
        screen_w  = $screenW
        screen_h  = $screenH
        elements  = $results.ToArray()
    }
}

if ($Once) {
    $snap = Get-UiaSnapshot
    [Console]::Out.WriteLine(($snap | ConvertTo-Json -Depth 4 -Compress))
    exit 0
}

# Warm JSON-line loop: keeps .NET UIAutomationClient loaded in memory (~40-80ms per query)
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line -or $line.Trim().ToLowerInvariant() -eq 'exit') {
        break
    }
    $snap = Get-UiaSnapshot
    [Console]::Out.WriteLine(($snap | ConvertTo-Json -Depth 4 -Compress))
    [Console]::Out.Flush()
}
