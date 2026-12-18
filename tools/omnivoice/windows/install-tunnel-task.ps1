<#
.SYNOPSIS
  Keep a public tunnel to the OmniVoice server running, so the FluentFlow
  web app can use OmniVoice voices.

.DESCRIPTION
  Registers the "FluentFlow OmniVoice tunnel" scheduled task, which runs
  run-tunnel.ps1 as you at startup and logon, in the background, with no time
  limit. Needs cloudflared (winget install Cloudflare.cloudflared) and
  token.txt next to server.py holding the FluentFlow server's OMNIVOICE_TOKEN.

  Run once from an administrator PowerShell in tools\omnivoice:
    powershell -ExecutionPolicy Bypass -File windows\install-tunnel-task.ps1 -HostAddress 100.x.y.z

  Remove it with:  Unregister-ScheduledTask -TaskName 'FluentFlow OmniVoice tunnel'
#>
param(
  [Parameter(Mandatory = $true)][string]$HostAddress,
  [int]$Port = 8765,
  [string]$ServerUrl = 'https://fluentflowserver-production.up.railway.app'
)

$ErrorActionPreference = 'Stop'
$name = 'FluentFlow OmniVoice tunnel'
$launcher = Join-Path $PSScriptRoot 'run-tunnel.ps1'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name

$arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`" -HostAddress $HostAddress -Port $Port -ServerUrl $ServerUrl"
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
Write-Output "Registered '$name' for $user`: tunnels to ${HostAddress}:$Port and reports to $ServerUrl."
