param(
    [switch]$SelfCheck
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)

if ($SelfCheck) {
    [Console]::Out.WriteLine('SELFCHECK_OK')
    exit 0
}

function Quote-WinArg {
    param([Parameter(Mandatory = $true)][string]$Arg)
    if ($Arg.Length -eq 0) { return '""' }
    if ($Arg -notmatch '[\s"]') { return $Arg }
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    $bs = 0
    for ($i = 0; $i -lt $Arg.Length; $i++) {
        $ch = $Arg[$i]
        if ($ch -eq '\') {
            $bs++
        } elseif ($ch -eq '"') {
            [void]$sb.Append('\', ($bs * 2 + 1))
            [void]$sb.Append('"')
            $bs = 0
        } else {
            if ($bs -gt 0) {
                [void]$sb.Append('\', $bs)
                $bs = 0
            }
            [void]$sb.Append($ch)
        }
    }
    if ($bs -gt 0) {
        [void]$sb.Append('\', ($bs * 2))
    }
    [void]$sb.Append('"')
    return $sb.ToString()
}

function Resolve-ChromePath {
    param([string]$Requested)
    if (-not [string]::IsNullOrWhiteSpace($Requested)) {
        if (Test-Path -LiteralPath $Requested -PathType Leaf) {
            return $Requested
        }
        throw "Configured Windows Chrome path not found: $Requested"
    }
    $candidates = @()
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe')
    }
    $pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if ($pf86) {
        $candidates += (Join-Path $pf86 'Google\Chrome\Application\chrome.exe')
    }
    $localApp = [Environment]::GetFolderPath('LocalApplicationData')
    if ($localApp) {
        $candidates += (Join-Path $localApp 'Google\Chrome\Application\chrome.exe')
    }
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c -PathType Leaf) {
            return $c
        }
    }
    throw 'Windows Google Chrome (chrome.exe) was not found in standard install locations.'
}

function Test-ProfileLocked {
    param([string]$Dir)
    $lockPath = Join-Path $Dir 'lockfile'
    if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) {
        return $false
    }
    try {
        $fs = [System.IO.File]::Open(
            $lockPath,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::ReadWrite,
            [System.IO.FileShare]::None
        )
        $fs.Dispose()
        return $false
    } catch [System.IO.IOException] {
        return $true
    } catch {
        return $false
    }
}

function Read-DtapContent {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return $null
    }
    try {
        $fs = [System.IO.File]::Open(
            $Path,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read,
            [System.IO.FileShare]::ReadWrite
        )
        try {
            $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
            $text = $sr.ReadToEnd()
        } finally {
            $fs.Dispose()
        }
        $lines = @($text -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
        if ($lines.Count -ge 2 -and $lines[0] -match '^\d+$' -and $lines[1].StartsWith('/devtools/')) {
            return ($lines[0] + "`n" + $lines[1])
        }
    } catch {
        return $null
    }
    return $null
}

function Stop-ChromeTree {
    param([System.Diagnostics.Process]$Process)
    if ($null -eq $Process) { return }
    try {
        if ($Process.HasExited) { return }
    } catch { return }
    try {
        $tkPsi = New-Object System.Diagnostics.ProcessStartInfo
        $tkPsi.FileName = 'taskkill.exe'
        $tkPsi.Arguments = "/PID $($Process.Id) /T /F"
        $tkPsi.UseShellExecute = $false
        $tkPsi.CreateNoWindow = $true
        $tkPsi.RedirectStandardOutput = $true
        $tkPsi.RedirectStandardError = $true
        $tk = [System.Diagnostics.Process]::Start($tkPsi)
        if ($null -ne $tk) {
            [void]$tk.WaitForExit(5000)
            $tk.Dispose()
        }
    } catch {
        try { $Process.Kill() } catch {}
    }
}

function Remove-DirWithRetry {
    param([string]$Dir)
    if ([string]::IsNullOrWhiteSpace($Dir)) { return }
    for ($attempt = 0; $attempt -lt 6; $attempt++) {
        if (-not (Test-Path -LiteralPath $Dir)) { return }
        try {
            Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue
        } catch {}
        if (-not (Test-Path -LiteralPath $Dir)) { return }
        Start-Sleep -Milliseconds 250
    }
}

$raw = [Console]::In.ReadLine()
if ([string]::IsNullOrWhiteSpace($raw)) {
    [Console]::Error.WriteLine('agent-browser-win-chrome: missing configuration payload on stdin')
    exit 2
}

$cfg = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw.Trim())) | ConvertFrom-Json
$chromePath = Resolve-ChromePath ([string]$cfg.chromePath)
$localAppData = [Environment]::GetFolderPath('LocalApplicationData')
if ([string]::IsNullOrWhiteSpace($localAppData)) {
    $localAppData = $env:LOCALAPPDATA
}
if ([string]::IsNullOrWhiteSpace($localAppData)) {
    throw 'Could not resolve Windows LocalApplicationData directory.'
}

$winDir = $null
if (-not [string]::IsNullOrWhiteSpace([string]$cfg.explicitWinProfileDir)) {
    $winDir = [string]$cfg.explicitWinProfileDir
} else {
    $subdir = [string]$cfg.profileSubdir
    if ([string]::IsNullOrWhiteSpace($subdir)) {
        throw 'Missing profileSubdir in supervisor payload.'
    }
    $winDir = Join-Path (Join-Path $localAppData 'agent-browser') $subdir
}

New-Item -ItemType Directory -Force -Path $winDir | Out-Null
$dtapPath = Join-Path $winDir 'DevToolsActivePort'
$locked = Test-ProfileLocked $winDir
if (-not $locked -and (Test-Path -LiteralPath $dtapPath -PathType Leaf)) {
    Remove-Item -LiteralPath $dtapPath -Force -ErrorAction SilentlyContinue
}

$sid = (Get-Process -Id $PID).SessionId
$finalArgs = New-Object System.Collections.Generic.List[string]
[void]$finalArgs.Add("--user-data-dir=$winDir")
if ($cfg.args) {
    foreach ($a in $cfg.args) {
        if ($null -ne $a) {
            [void]$finalArgs.Add([string]$a)
        }
    }
}

if ($sid -gt 0) {
    $hasMinimized = $false
    $hasPos = $false
    foreach ($a in $finalArgs) {
        if ($a -eq '--start-minimized') { $hasMinimized = $true }
        if ($a.StartsWith('--window-position=')) { $hasPos = $true }
    }
    if (-not $hasMinimized) { [void]$finalArgs.Add('--start-minimized') }
    if (-not $hasPos) { [void]$finalArgs.Add('--window-position=-32000,-32000') }
}

$argLine = ($finalArgs | ForEach-Object { Quote-WinArg $_ }) -join ' '

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $chromePath
$psi.Arguments = $argLine
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $false
$psi.RedirectStandardInput = $false

$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
$started = $proc.Start()
if (-not $started) {
    throw "Failed to launch Windows Chrome: $chromePath"
}
# Drain Chrome stdout asynchronously so it never blocks or corrupts READY/DTAP/EXIT.
$stdoutDrain = $proc.StandardOutput.BaseStream.CopyToAsync([System.IO.Stream]::Null)

$readyObj = @{
    sid = $sid
    pid = $proc.Id
    winDir = $winDir
    chromePath = $chromePath
    locked = $locked
} | ConvertTo-Json -Compress
[Console]::Out.WriteLine("READY $readyObj")
[Console]::Out.Flush()

# Background runspace detects stdin EOF (wrapper SIGTERM/exit) or STOP command
# without blocking the main loop.
$stopFlag = [hashtable]::Synchronized(@{ stop = $false; cmd = '' })
$rs = [runspacefactory]::CreateRunspace()
$rs.Open()
$rs.SessionStateProxy.SetVariable('stopFlag', $stopFlag)
$psWatcher = [powershell]::Create()
$psWatcher.Runspace = $rs
[void]$psWatcher.AddScript({
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) {
            $stopFlag.cmd = 'EOF'
            $stopFlag.stop = $true
            break
        }
        $trimmed = $line.Trim().ToUpperInvariant()
        if ($trimmed -eq 'STOP' -or $trimmed -eq 'QUIT') {
            $stopFlag.cmd = $trimmed
            $stopFlag.stop = $true
            break
        }
    }
})
$asyncHandle = $psWatcher.BeginInvoke()

$dtapSent = $false
$exitCode = 0
$requestedStop = $false
$dtapWarned = $false
$deadline = (Get-Date).AddSeconds(25)

try {
    while ($true) {
        if (-not $dtapSent) {
            $dtap = Read-DtapContent $dtapPath
            if ($null -ne $dtap) {
                $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($dtap))
                [Console]::Out.WriteLine("DTAP $b64")
                [Console]::Out.Flush()
                $dtapSent = $true
            } elseif (-not $dtapWarned -and (Get-Date) -gt $deadline) {
                [Console]::Error.WriteLine("agent-browser-win-chrome: timed out waiting for DevToolsActivePort in $winDir")
                $dtapWarned = $true
            }
        }

        if ($proc.HasExited) {
            try { $exitCode = [int]$proc.ExitCode } catch { $exitCode = 0 }
            break
        }

        if ($stopFlag.stop) {
            $requestedStop = $true
            break
        }

        Start-Sleep -Milliseconds 100
    }
} finally {
    if ($requestedStop -and -not $proc.HasExited) {
        # Give Chrome a brief window to finish if CDP Browser.close was just sent.
        if (-not $proc.WaitForExit(450)) {
            Stop-ChromeTree -Process $proc
            [void]$proc.WaitForExit(5000)
        }
        $exitCode = 0
    }

    try { $proc.Dispose() } catch {}

    if ([bool]$cfg.cleanupTemp) {
        Start-Sleep -Milliseconds 200
        Remove-DirWithRetry $winDir
    }

    try { $psWatcher.Stop() } catch {}
    try { $psWatcher.Dispose() } catch {}
    try { $rs.Close(); $rs.Dispose() } catch {}
}

[Console]::Out.WriteLine("EXIT $exitCode")
[Console]::Out.Flush()
exit $exitCode
