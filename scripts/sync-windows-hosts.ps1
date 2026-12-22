[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string[]]$Domains,
    [switch]$Check,
    [switch]$Elevate
)
$ErrorActionPreference = 'Stop'
$Domains = @($Domains | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })
$hostsPath = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
$beginMarker = '# BEGIN NixOS AI SmartRelay'
$endMarker = '# END NixOS AI SmartRelay'

$desiredLines = @($beginMarker)
foreach ($d in $Domains) {
    $trimmed = $d.Trim().ToLowerInvariant()
    if ($trimmed) {
        $desiredLines += "127.0.0.1`t$trimmed"
    }
}
$desiredLines += $endMarker
$desiredBlock = ($desiredLines -join "`r`n")

$raw = if (Test-Path -LiteralPath $hostsPath) { [IO.File]::ReadAllText($hostsPath, [Text.Encoding]::UTF8) } else { "" }
$lines = $raw -split "\r?\n"

$filtered = New-Object System.Collections.Generic.List[string]
$inManaged = $false
$inLegacyCodex = $false
$legacySet = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($d in $Domains) { [void]$legacySet.Add($d.Trim()) }

foreach ($line in $lines) {
    $t = $line.Trim()
    if ($t -eq $beginMarker) { $inManaged = $true; continue }
    if ($t -eq $endMarker) { $inManaged = $false; continue }
    if ($inManaged) { continue }
    if ($t -like '# BEGIN Codex Gemini SmartRelay*') { $inLegacyCodex = $true; continue }
    if ($t -like '# END Codex Gemini SmartRelay*') { $inLegacyCodex = $false; continue }
    if ($inLegacyCodex) { continue }
    if ($t -match '^127\.0\.0\.1\s+([A-Za-z0-9._-]+)\s*$' -and $legacySet.Contains($Matches[1])) {
        continue
    }
    [void]$filtered.Add($line)
}

while ($filtered.Count -gt 0 -and [string]::IsNullOrWhiteSpace($filtered[$filtered.Count - 1])) {
    $filtered.RemoveAt($filtered.Count - 1)
}

$nextContent = if ($filtered.Count -gt 0) {
    ($filtered -join "`r`n") + "`r`n`r`n" + $desiredBlock + "`r`n"
} else {
    $desiredBlock + "`r`n"
}

$currentNormalized = ($raw -replace "\r?\n", "`r`n")
$matches = ($currentNormalized -ceq $nextContent)

if ($Check) {
    if ($matches) {
        Write-Output "OK: Windows hosts already contains all $($Domains.Count) NixOS AI SmartRelay entries."
        exit 0
    } else {
        Write-Output "OUT_OF_SYNC: Windows hosts differs from NixOS AI SmartRelay domain list ($($Domains.Count) domains)."
        exit 1
    }
}

if ($matches) {
    Write-Output "OK: Windows hosts already up to date."
    exit 0
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    if ($Elevate) {
        $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'), '-Domains', (($Domains | ForEach-Object { '"' + $_ + '"' }) -join ','))
        $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -Verb RunAs -Wait -PassThru
        exit $proc.ExitCode
    }
    throw "Administrator privileges required to update $hostsPath. Run with -Elevate or from an elevated shell."
}

$tmp = "$hostsPath.nixos-tmp"
[IO.File]::WriteAllText($tmp, $nextContent, (New-Object Text.UTF8Encoding($false)))
Move-Item -LiteralPath $tmp -Destination $hostsPath -Force
ipconfig /flushdns | Out-Null
Write-Output "UPDATED: Synced $($Domains.Count) AI domains in $hostsPath and flushed DNS cache."
