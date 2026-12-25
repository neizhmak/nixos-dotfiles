[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Distribution,
    [Parameter(Mandatory = $true)][string]$LinuxUser
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    # S4U has a non-interactive desktop. This process MUST wait for wsl.exe.
    $wsl = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'WSL\wsl.exe'
    if (-not (Test-Path -LiteralPath $wsl -PathType Leaf)) {
        throw 'Native WSL executable is missing. Repair WSL, then reapply the task.'
    }
    & $wsl -d $Distribution -u $LinuxUser --exec /run/current-system/sw/bin/sleep infinity
    # Even a normal WSL exit means that the keepalive has stopped. Request retry.
    exit 1
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
