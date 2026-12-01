<#
.SYNOPSIS
  Start the OmniVoice server whenever Windows starts, and keep it running.

.DESCRIPTION
  Registers the "FluentFlow OmniVoice" scheduled task. It runs as you, at
  startup (before anyone logs in) and again at logon in case startup was
  missed, with no time limit, and is restarted by Task Scheduler if it fails.
  It runs in the background with no window ("S4U": no password is stored).

  Run once from an administrator PowerShell in tools\omnivoice:
    powershell -ExecutionPolicy Bypass -File windows\install-task.ps1 -HostAddress 100.x.y.z

  Remove it with:  Unregister-ScheduledTask -TaskName 'FluentFlow OmniVoice'
#>
param(
  [Parameter(Mandatory = $true)][string]$HostAddress,
  [int]$Port = 8765,
  [string]$ExtraArgs = ''
)

$ErrorActionPreference = 'Stop'
$name = 'FluentFlow OmniVoice'
$launcher = Join-Path $PSScriptRoot 'run-server.ps1'
# The signed-in identity as Windows knows it (MACHINE\user). $env:USERDOMAIN
# reads WORKGROUP in some sessions, e.g. over SSH, which no account maps to.
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name

$arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`" -HostAddress $HostAddress -Port $Port"
if ($ExtraArgs) { $arguments += " -ExtraArgs `"$ExtraArgs`"" }

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
$triggers = @(
  (New-ScheduledTaskTrigger -AtStartup),
  (New-ScheduledTaskTrigger -AtLogOn -User $user)
)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $name -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Force | Out-Null
if (-not (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue)) { throw "The task '$name' was not registered." }
Write-Output "Registered '$name' for $user`: starts at boot and logon, listening on ${HostAddress}:$Port."
