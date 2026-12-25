[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$PacketBase64,
    [switch]$Elevated
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$taskName = 'NixOS-WSL-Autostart'
$taskPath = '\'
$marker = 'NixOS portable Windows autostart v1'
$utf8 = New-Object Text.UTF8Encoding($false)

function Get-HashBytes([byte[]]$Bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return (-join ($sha.ComputeHash($Bytes) | ForEach-Object { $_.ToString('x2') })) }
    finally { $sha.Dispose() }
}
function Get-TextHash([string]$Text) { return Get-HashBytes ([Text.Encoding]::UTF8.GetBytes($Text)) }
function Assert-NoReparsePath([string]$Path) {
    $current = [IO.Path]::GetFullPath($Path)
    while ($current) {
        $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
        if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw ('Refusing a junction/symlink in managed source path: ' + $current)
        }
        $parent = [IO.Path]::GetDirectoryName($current)
        if ($parent -eq $current) { break }
        $current = $parent
    }
}
function Get-FileMatches([string]$Path, [string]$Hash) {
    Assert-NoReparsePath $Path
    return ((Test-Path -LiteralPath $Path -PathType Leaf) -and
        ((Get-HashBytes ([IO.File]::ReadAllBytes($Path))) -ceq $Hash))
}
function Get-Sid([string]$Account) {
    if ($Account -match '^S-1-') { return $Account }
    return (New-Object Security.Principal.NTAccount($Account)).Translate([Security.Principal.SecurityIdentifier]).Value
}
function Get-Task { return Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction SilentlyContinue }
function Test-ManagedTask($Task, $Owner) {
    if (-not $Task) { return $true }
    if ((Get-Sid ([string]$Task.Principal.UserId)) -ne $Owner.Sid) {
        throw 'An unrelated task has this name under another owner. Refusing to replace it.'
    }
    if ([string]$Task.Principal.LogonType -ne 'S4U' -or [string]$Task.Principal.RunLevel -ne 'Limited') {
        throw 'Existing task does not use S4U/Limited. Refusing to change its authorization.'
    }
    if (@($Task.Actions).Count -ne 1 -or [string]$Task.Actions[0].Execute -ine $ps) {
        throw 'Existing task has an unexpected action. Refusing to replace it.'
    }
    if ([string]$Task.Description -eq $marker) {
        $prefix = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + (Join-Path $Owner.LocalAppData 'NixOS-WSL\managed\')
        if (-not ([string]$Task.Actions[0].Arguments).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Managed task action is outside its expected directory.'
        }
        return $true
    }
    # Explicit migration of the previously installed same-owner task.
    $legacy = Join-Path $Owner.LocalAppData 'NixOS-WSL\Run-NixOS.ps1'
    $legacyArgs = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $legacy + '"'
    if ([string]$Task.Description -ne 'Keep only NixOS-WSL alive for Tailscale SSH. S4U account, no stored password, no interactive window. Arch and .wslconfig are untouched.' -or
        [string]$Task.Actions[0].Arguments -cne $legacyArgs) {
        throw 'An unrelated task uses this name. Refusing to replace it.'
    }
    return $true
}
function Get-Differences($Task) {
    $diff = New-Object 'Collections.Generic.List[string]'
    if (-not $Task) { $diff.Add('task missing'); return $diff.ToArray() }
    if (@($Task.Actions).Count -ne 1 -or [string]$Task.Actions[0].Execute -ine $ps -or
        [string]$Task.Actions[0].Arguments -cne $actionArgs -or
        [string]$Task.Actions[0].WorkingDirectory -ine $generationDir) { $diff.Add('action') }
    if (-not (Get-FileMatches $runner ([string]$packet.Hashes.Runner))) { $diff.Add('runner source') }
    $triggers = @($Task.Triggers)
    if ($triggers.Count -ne 1 -or $triggers[0].CimClass.CimClassName -ne 'MSFT_TaskBootTrigger' -or
        [string]$triggers[0].Delay -ne 'PT15S' -or [string]$triggers[0].ExecutionTimeLimit -ne 'PT0S' -or
        -not $triggers[0].Enabled) { $diff.Add('boot trigger') }
    $s = $Task.Settings
    if ([string]$s.ExecutionTimeLimit -ne 'PT0S' -or [int]$s.MultipleInstances -ne 2 -or
        [int]$s.RestartCount -ne 20 -or [string]$s.RestartInterval -ne 'PT1M' -or
        $s.DisallowStartIfOnBatteries -or $s.StopIfGoingOnBatteries -or $s.RunOnlyIfIdle -or
        $s.RunOnlyIfNetworkAvailable -or -not $s.AllowDemandStart -or -not $s.Enabled -or
        -not $s.StartWhenAvailable -or -not $s.UseUnifiedSchedulingEngine -or
        $s.IdleSettings.StopOnIdleEnd -or $s.IdleSettings.RestartOnIdle) { $diff.Add('settings') }
    return $diff.ToArray()
}
function Write-Status($Task, [string[]]$Differences, [string]$Reason, [int]$Code) {
    $state = if ($Task) { [string]$Task.State } else { 'Missing' }
    $lastResult = $null
    if ($Task) { $lastResult = (Get-ScheduledTaskInfo -TaskName $taskName -TaskPath $taskPath).LastTaskResult }
    $status = [ordered]@{
        Task = $taskName; OwnerSid = $owner.Sid; Distribution = $packet.Config.Distribution
        LinuxUser = $packet.Config.LinuxUser; State = $state; LastTaskResult = $lastResult
        Matches = ($Differences.Count -eq 0); Differences = @($Differences)
        NeedsManualApply = ($Code -eq 2); Reason = $Reason; ColdBootTested = $false
    }
    $status | ConvertTo-Json -Depth 6 -Compress
    exit $Code
}
function Write-Source([string]$Path, [string]$Text, [string]$Hash) {
    if (Test-Path -LiteralPath $Path) {
        if (-not (Get-FileMatches $Path $Hash)) { throw ('Managed source was modified: ' + $Path) }
        return
    }
    [IO.File]::WriteAllText($Path, $Text, $utf8)
    if (-not (Get-FileMatches $Path $Hash)) { throw 'Writing a generated source failed verification.' }
}
function Stage-Sources {
    Assert-NoReparsePath $generationDir
    Assert-NoReparsePath $bootstrapDir
    New-Item -ItemType Directory -Path $generationDir -Force | Out-Null
    New-Item -ItemType Directory -Path $bootstrapDir -Force | Out-Null
    if (-not (Get-FileMatches $runner ([string]$packet.Hashes.Runner))) {
        $temporary = Join-Path $generationDir ('runner-' + [Guid]::NewGuid().ToString('N') + '.tmp')
        [IO.File]::WriteAllText($temporary, [string]$packet.Sources.Runner, $utf8)
        if (-not (Get-FileMatches $temporary ([string]$packet.Hashes.Runner))) { throw 'Runner write failed verification.' }
        if (Test-Path -LiteralPath $runner -PathType Leaf) {
            $backupDir = Join-Path $owner.LocalAppData 'NixOS-WSL\backups'
            Assert-NoReparsePath $backupDir
            New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
            $backup = Join-Path $backupDir ('runner-' + [Guid]::NewGuid().ToString('N') + '.ps1')
            [IO.File]::Replace($temporary, $runner, $backup, $false)
        } else { [IO.File]::Move($temporary, $runner) }
    }
    Write-Source $installer ([string]$packet.Sources.Installer) ([string]$packet.Hashes.Installer)
    Write-Source $elevator ([string]$packet.Sources.Elevator) ([string]$packet.Hashes.Elevator)
}
function New-DesiredSettings {
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew -RestartCount 20 -RestartInterval (New-TimeSpan -Minutes 1)
    $settings.RunOnlyIfIdle = $false
    $settings.IdleSettings.StopOnIdleEnd = $false
    $settings.IdleSettings.RestartOnIdle = $false
    $settings.RunOnlyIfNetworkAvailable = $false
    $settings.AllowDemandStart = $true
    $settings.Enabled = $true
    $settings.UseUnifiedSchedulingEngine = $true
    return $settings
}
function New-DesiredTrigger {
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $trigger.Delay = 'PT15S'
    $trigger.ExecutionTimeLimit = 'PT0S'
    $trigger.Enabled = $true
    return $trigger
}
function Backup-Task($Task) {
    if (-not $Task) { return }
    $backupDir = Join-Path $owner.LocalAppData 'NixOS-WSL\backups'
    Assert-NoReparsePath $backupDir
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ')
    Export-ScheduledTask -TaskName $taskName -TaskPath $taskPath | Set-Content -LiteralPath (Join-Path $backupDir ($taskName + '-' + $stamp + '.xml')) -Encoding Unicode
}
function Apply-Definition($Task) {
    $action = New-ScheduledTaskAction -Execute $ps -Argument $actionArgs -WorkingDirectory $generationDir
    $settings = New-DesiredSettings
    $trigger = New-DesiredTrigger
    Backup-Task $Task
    if ($Task) {
        # Preserve the original CIM Principal object. Never pass -User/-Password
        # or replace its registered S4U authorization while updating all policy.
        $Task.Actions = @($action)
        $Task.Settings = $settings
        $Task.Triggers = @($trigger)
        $Task.Description = $marker
        Set-ScheduledTask -InputObject $Task | Out-Null
    } else {
        # Same-account elevation is password-free. Other-admin elevation can be denied
        # by Windows policy. Never retry with or request a plaintext owner password.
        $principal = New-ScheduledTaskPrincipal -UserId $owner.Sid -LogonType S4U -RunLevel Limited
        $definition = New-ScheduledTask -Action $action -Settings $settings -Trigger @($trigger) -Principal $principal -Description $marker
        Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -InputObject $definition | Out-Null
    }
}
function Start-IfReady($Task) {
    # Re-read immediately before starting; never restart a Running keepalive.
    $latest = Get-Task
    if ($latest -and [string]$latest.State -eq 'Ready') {
        Start-ScheduledTask -TaskName $taskName -TaskPath $taskPath | Out-Null
    }
}
function Get-SingleQuoted([string]$Value) { return "'" + $Value.Replace("'", "''") + "'" }

try {
    $packet = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PacketBase64)) | ConvertFrom-Json
    if ([int]$packet.Version -ne 1 -or [string]$packet.Hashes.Bundle -notmatch '^[0-9a-f]{64}$' -or [string]$packet.Hashes.Bootstrap -notmatch '^[0-9a-f]{64}$') { throw 'Invalid bootstrap packet.' }
    foreach ($key in @('Installer', 'Runner', 'Elevator')) {
        if ((Get-TextHash ([string]$packet.Sources.$key)) -cne [string]$packet.Hashes.$key) { throw ('Source hash mismatch: ' + $key) }
    }
    if ([string]$packet.Config.LinuxUser -notmatch '^[a-z_][a-z0-9_-]*$' -or
        [string]::IsNullOrWhiteSpace([string]$packet.Config.Distribution) -or
        [string]$packet.Config.Distribution -match '["`\\\x00-\x1f]') { throw 'Unsafe distribution or Linux user name.' }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $admin = (New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $ps = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if ($Elevated) {
        if (-not $admin -or -not $packet.Owner) { throw 'Elevated phase requires an administrator and the captured owner.' }
        $owner = $packet.Owner
        $profile = (Get-ItemProperty -LiteralPath ('HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\' + $owner.Sid)).ProfileImagePath
        $profile = [Environment]::ExpandEnvironmentVariables([string]$profile)
        if ($owner.Profile -ine $profile -or $owner.LocalAppData -ine (Join-Path $profile 'AppData\Local')) {
            throw 'Captured owner profile does not match Windows profile metadata.'
        }
    } else {
        # This phase always captures the invoking Windows identity BEFORE UAC.
        $owner = [pscustomobject]@{
            Sid = $identity.User.Value; Name = $identity.Name
            Profile = [Environment]::GetFolderPath('UserProfile')
            LocalAppData = [Environment]::GetFolderPath('LocalApplicationData')
        }
        if (-not $owner.Profile -or -not $owner.LocalAppData -or
            $owner.LocalAppData -ine (Join-Path $owner.Profile 'AppData\Local')) { throw 'Unsupported redirected Windows profile layout.' }
        $distros = @(Get-ChildItem -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' -ErrorAction SilentlyContinue | ForEach-Object { Get-ItemProperty -LiteralPath $_.PSPath } | Where-Object { $_.DistributionName -ceq $packet.Config.Distribution })
        if ($distros.Count -ne 1) { throw 'Configured WSL distribution is not registered to the invoking Windows owner.' }
        $packet | Add-Member -NotePropertyName Owner -NotePropertyValue $owner -Force
    }
        $validatedSid = New-Object Security.Principal.SecurityIdentifier([string]$owner.Sid)
    if ([string]$owner.Sid -in @('S-1-5-18', 'S-1-5-19', 'S-1-5-20')) { throw 'SYSTEM/service accounts are not supported; use the distribution owner.' }
    $nativeWsl = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'WSL\wsl.exe'
    if (-not (Test-Path -LiteralPath $nativeWsl -PathType Leaf)) { throw 'Native Program Files WSL executable is missing.' }
    # The action path is stable. Runner-only Nix changes require no Task
    # Scheduler update/UAC and do not restart a currently Running WSL process.
    $generationDir = Join-Path $owner.LocalAppData 'NixOS-WSL\managed'
    $runner = Join-Path $generationDir 'Run-NixOS.ps1'
    $bootstrapDir = Join-Path (Join-Path $owner.LocalAppData 'NixOS-WSL\bootstrap') ([string]$packet.Hashes.Bootstrap)
    $installer = Join-Path $bootstrapDir 'Install-NixOS-Autostart.ps1'
    $elevator = Join-Path $bootstrapDir 'Elevate-NixOS-Autostart.ps1'
    $actionArgs = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $runner + '" -Distribution "' + $packet.Config.Distribution + '" -LinuxUser "' + $packet.Config.LinuxUser + '"'
    $task = Get-Task
    Test-ManagedTask $task $owner | Out-Null
    $differences = @(Get-Differences $task)
    if ([string]$packet.Mode -eq 'check') { Write-Status $task $differences 'Read-only check; no changes made.' $(if ($differences.Count) { 2 } else { 0 }) }
    if ([string]$packet.Mode -ne 'apply') { throw 'Unknown bootstrap mode.' }
    if ($differences.Count -eq 0) {
        Start-IfReady $task
        Write-Status (Get-Task) @() 'Desired task already installed; no UAC or policy changes needed.' 0
    }
    if (-not $task -and $packet.ExistingOnly) { Write-Status $task $differences 'Task missing. Run nixos-windows-autostart --apply from the owner WSL session to request UAC.' 2 }
    Stage-Sources
    $task = Get-Task
    $remaining = @(Get-Differences $task)
    if ($remaining.Count -eq 0) {
        Start-IfReady $task
        Write-Status (Get-Task) @() 'Nix runner source updated at the stable action path; Running task was not restarted.' 0
    }
    if ($Elevated) {
        Apply-Definition $task
    } else {
        if (-not $task) {
            try {
                # Own-account S4U registration without BootTrigger is password-free.
                $action = New-ScheduledTaskAction -Execute $ps -Argument $actionArgs -WorkingDirectory $generationDir
                $principal = New-ScheduledTaskPrincipal -UserId $owner.Sid -LogonType S4U -RunLevel Limited
                $definition = New-ScheduledTask -Action $action -Principal $principal -Settings (New-DesiredSettings) -Description $marker
                Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -InputObject $definition | Out-Null
            } catch {
                # Some policies deny even own-account staging. UAC may create the
                # full task, but no password is ever supplied or stored here.
                $packet | Add-Member -NotePropertyName StageError -NotePropertyValue $_.Exception.Message -Force
            }
            $task = Get-Task
            Test-ManagedTask $task $owner | Out-Null
        }
        $applied = $false
        if ($task) {
            try { Apply-Definition $task; $applied = $true }
            catch { $applyError = $_.Exception.Message }
        }
        if (-not $applied) {
            if ($packet.NoElevate) { Write-Status (Get-Task) @(Get-Differences (Get-Task)) ('Windows approval is required. Run nixos-windows-autostart --apply in an owner desktop session. ' + $applyError) 2 }
            if (-not [Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { Write-Status (Get-Task) @(Get-Differences (Get-Task)) 'No interactive Windows desktop is available for UAC. Use the manual owner-session command.' 2 }
            $requestPath = Join-Path $bootstrapDir ('request-' + [Guid]::NewGuid().ToString('N') + '.json')
            $requestText = $packet | ConvertTo-Json -Depth 12 -Compress
            [IO.File]::WriteAllText($requestPath, $requestText, $utf8)
            $requestHash = Get-TextHash $requestText
            # The elevated bootstrap verifies and reads its script ONCE. It does not
            # run a mutable source path after approval without hash verification.
            $bootstrap = '$b=[IO.File]::ReadAllBytes(' + (Get-SingleQuoted $elevator) + ');$s=[Security.Cryptography.SHA256]::Create();try{$h=-join($s.ComputeHash($b)|%{$_.ToString(''x2'')})}finally{$s.Dispose()};if($h -cne ' + (Get-SingleQuoted ([string]$packet.Hashes.Elevator)) + '){throw ''Elevator source changed''};&([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString($b))) -RequestPath ' + (Get-SingleQuoted $requestPath) + ' -ExpectedHash ' + (Get-SingleQuoted $requestHash)
            $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($bootstrap))
            try {
                $process = Start-Process -FilePath $ps -ArgumentList ('-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + $encoded) -Verb RunAs -Wait -PassThru
                if ($process.ExitCode -ne 0) { throw 'Elevated installer failed. Windows policy may prohibit password-free cross-account registration. No password fallback was attempted.' }
            } catch { Write-Status (Get-Task) @(Get-Differences (Get-Task)) ('UAC was cancelled or installation failed: ' + $_.Exception.Message) 2 }
            finally { Remove-Item -LiteralPath $requestPath -Force -ErrorAction SilentlyContinue }
        }
    }
    $task = Get-Task
    Test-ManagedTask $task $owner | Out-Null
    $differences = @(Get-Differences $task)
    if ($differences.Count) { throw ('Task did not match desired policy after apply: ' + ($differences -join ', ')) }
    Start-IfReady $task
    Write-Status (Get-Task) @() 'Task reconciled. Running keepalive was not stopped or restarted. Cold boot remains untested.' 0
} catch {
    [ordered]@{ Task = $taskName; Matches = $false; Error = $_.Exception.Message; ColdBootTested = $false } | ConvertTo-Json -Compress
    exit 1
}
