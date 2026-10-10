[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RequestPath,
    [Parameter(Mandatory = $true)][string]$ExpectedHash
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    $bytes = [IO.File]::ReadAllBytes($RequestPath)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $actual = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) }
    finally { $sha.Dispose() }
    if ($actual -cne $ExpectedHash) { throw 'Bootstrap request changed after UAC was requested.' }
    $request = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
    $sourceBytes = [Text.Encoding]::UTF8.GetBytes([string]$request.Sources.Installer)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $actual = -join ($sha.ComputeHash($sourceBytes) | ForEach-Object { $_.ToString('x2') }) }
    finally { $sha.Dispose() }
    if ($actual -cne [string]$request.Hashes.Installer) { throw 'Installer source hash does not match.' }
    # Parse and execute the exact bytes just verified, not a mutable file path.
    & ([ScriptBlock]::Create([string]$request.Sources.Installer)) -PacketBase64 ([Convert]::ToBase64String($bytes)) -Elevated
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
