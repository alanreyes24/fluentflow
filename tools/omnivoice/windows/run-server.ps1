<#
.SYNOPSIS
  Keep the OmniVoice server running: wait for the network address it listens
  on, start it, and start it again if it ever stops.

.DESCRIPTION
  Run by the "FluentFlow OmniVoice" scheduled task (see install-task.ps1), so
  the server is up after every restart without anyone logging in.

  A VPN mesh address (NordVPN Meshnet, Tailscale) appears some time after
  Windows boots, and the server cannot listen on an address the machine does
  not have yet, so this waits for it. Output goes to server.log next to
  server.py; the log is started afresh when it passes 5 MB.

  If token.txt sits next to server.py, the server requires that token on
  every clip (as OMNIVOICE_TOKEN). run-tunnel.ps1 reads the same file.

.PARAMETER HostAddress
  The address to listen on: the machine's Meshnet or Tailscale address, or
  0.0.0.0 for every network.
#>
param(
  [Parameter(Mandatory = $true)][string]$HostAddress,
  [int]$Port = 8765,
  [string]$ExtraArgs = ''
)

$ErrorActionPreference = 'Continue'
$dir = Split-Path -Parent $PSScriptRoot
$python = Join-Path $dir '.venv\Scripts\python.exe'
$log = Join-Path $dir 'server.log'
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONWARNINGS = 'ignore'
$tokenFile = Join-Path $dir 'token.txt'
if (Test-Path $tokenFile) { $env:OMNIVOICE_TOKEN = (Get-Content $tokenFile -Raw).Trim() }

function Write-Log($message) {
  Add-Content -Path $log -Value ("{0} [launcher] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message)
}

while ($true) {
  if ($HostAddress -ne '0.0.0.0') {
    $waited = 0
    while (-not (Get-NetIPAddress -IPAddress $HostAddress -ErrorAction SilentlyContinue)) {
      if ($waited % 60 -eq 0) { Write-Log "waiting for $HostAddress to come up" }
      Start-Sleep -Seconds 5
      $waited += 5
    }
  }

  if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) { Move-Item $log "$log.old" -Force }
  Write-Log "starting server on ${HostAddress}:$Port"
  $arguments = @('server.py', '--host', $HostAddress, '--port', "$Port") + ($ExtraArgs -split ' ' | Where-Object { $_ })
  Push-Location $dir
  & $python @arguments *>> $log
  $code = $LASTEXITCODE
  Pop-Location
  Write-Log "server exited with code $code; restarting in 10 s"
  Start-Sleep -Seconds 10
}
