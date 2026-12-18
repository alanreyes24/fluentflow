<#
.SYNOPSIS
  Give the OmniVoice server a public address with a Cloudflare quick tunnel,
  and tell the FluentFlow server what that address is.

.DESCRIPTION
  Run by the "FluentFlow OmniVoice tunnel" scheduled task (see
  install-tunnel-task.ps1). A quick tunnel needs no Cloudflare account, but its
  https://<random>.trycloudflare.com address is new every time cloudflared
  starts. So this starts cloudflared, reads the address it was given, and
  POSTs it to <ServerUrl>/api/omnivoice/address signed with token.txt (the
  token the FluentFlow server has as OMNIVOICE_TOKEN). The server keeps the
  address in its database and sends OmniVoice clips there from then on.

  It also looks after the tunnel: the address is reported again every
  10 minutes, and if /health stops answering through the tunnel three checks
  in a row, cloudflared is restarted (and the new address reported).
  Output goes to tunnel.log next to server.py.

.PARAMETER HostAddress
  Where the OmniVoice server listens (the address run-server.ps1 was given).
#>
param(
  [Parameter(Mandatory = $true)][string]$HostAddress,
  [int]$Port = 8765,
  [string]$ServerUrl = 'https://fluentflowserver-production.up.railway.app',
  [string]$Cloudflared = 'C:\Program Files (x86)\cloudflared\cloudflared.exe'
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$dir = Split-Path -Parent $PSScriptRoot
$log = Join-Path $dir 'tunnel.log'
$cfLog = Join-Path $dir 'cloudflared.log'
$tokenFile = Join-Path $dir 'token.txt'
$origin = if ($HostAddress -eq '0.0.0.0') { "http://127.0.0.1:$Port" } else { "http://${HostAddress}:$Port" }

function Write-Log($message) {
  Add-Content -Path $log -Value ("{0} [tunnel] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message)
}

function Send-Address($address) {
  $token = (Get-Content $tokenFile -Raw).Trim()
  try {
    Invoke-RestMethod -Method Post -Uri "$ServerUrl/api/omnivoice/address" -TimeoutSec 20 `
      -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json' `
      -Body (@{ url = $address } | ConvertTo-Json) | Out-Null
    return $true
  } catch {
    Write-Log "could not report $address to ${ServerUrl}: $($_.Exception.Message)"
    return $false
  }
}

# Checked through Cloudflare's resolver over HTTPS, not this machine's: a new
# tunnel's name is looked up before Cloudflare publishes it, and Windows then
# caches "no such name" for up to 15 minutes. (Plain DNS to 1.1.1.1 does not
# work either: VPNs such as NordVPN block it.)
function Test-Tunnel($address) {
  $body = & curl.exe -s -m 15 --doh-url https://1.1.1.1/dns-query "$address/health"
  return ($LASTEXITCODE -eq 0) -and ("$body" -match '"ok"\s*:\s*true')
}

if (-not (Test-Path $tokenFile)) { Write-Log "no token.txt in $dir; stopping"; exit 1 }

while ($true) {
  if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) { Move-Item $log "$log.old" -Force }
  Remove-Item $cfLog -ErrorAction SilentlyContinue
  Write-Log "starting cloudflared for $origin"
  $proc = Start-Process -FilePath $Cloudflared -PassThru -WindowStyle Hidden `
    -ArgumentList @('tunnel', '--no-autoupdate', '--url', $origin, '--logfile', "`"$cfLog`"")

  # cloudflared logs the address it was given within a few seconds.
  $address = $null
  for ($i = 0; $i -lt 60 -and -not $proc.HasExited -and -not $address; $i++) {
    Start-Sleep -Seconds 2
    if (Test-Path $cfLog) {
      $match = Select-String -Path $cfLog -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -First 1
      if ($match) { $address = $match.Matches[0].Value }
    }
  }

  if ($address) {
    Write-Log "tunnel is up at $address"
    $reported = $false
    $lastReport = [datetime]::MinValue
    $failures = 0
    while (-not $proc.HasExited) {
      # A new quick tunnel takes a little while to answer; report once it does.
      if (Test-Tunnel $address) {
        $failures = 0
        if (-not $reported -or ((Get-Date) - $lastReport).TotalMinutes -ge 10) {
          if (Send-Address $address) {
            if (-not $reported) { Write-Log "reported $address to $ServerUrl" }
            $reported = $true
            $lastReport = Get-Date
          }
        }
      } elseif ($reported) {
        $failures++
        Write-Log "the tunnel did not answer ($failures in a row)"
        if ($failures -ge 3) { break }
      }
      Start-Sleep -Seconds $(if ($reported) { 60 } else { 5 })
    }
  } else {
    Write-Log 'cloudflared gave no address'
  }

  if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
  Write-Log 'restarting the tunnel in 15 s'
  Start-Sleep -Seconds 15
}
