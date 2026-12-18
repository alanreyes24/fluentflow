<#
.SYNOPSIS
  Report keyboard and mouse idle time to the OmniVoice server, so it only
  uses the GPU while you are away from the machine.

.DESCRIPTION
  Registers "FluentFlow OmniVoice idle", which runs report-idle.ps1 in your
  signed-in session at logon, with no window. Start the server with
  --idle-file idle.json (and --away-minutes) to use it.

  Run once from PowerShell in tools\omnivoice:
    powershell -ExecutionPolicy Bypass -File windows\install-idle-task.ps1

  Remove it with:  Unregister-ScheduledTask -TaskName 'FluentFlow OmniVoice idle'
#>
$ErrorActionPreference = 'Stop'
$name = 'FluentFlow OmniVoice idle'
$script = Join-Path $PSScriptRoot 'report-idle.ps1'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name

# conhost --headless gives PowerShell no window at all, not even a flash.
$action = New-ScheduledTaskAction -Execute 'conhost.exe' `
  -Argument "--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$script`"" `
  -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
# Interactive: it must run inside the session whose input it reports.
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Output "Registered '$name' for $user`: reports idle time at logon."
