<#
.SYNOPSIS
  Write how long it has been since this machine was last touched, every few
  seconds, for the OmniVoice server to read.

.DESCRIPTION
  The OmniVoice server runs as a background task outside the signed-in
  session, where Windows cannot tell it about keyboard and mouse input. This
  runs inside the session (see install-idle-task.ps1) and writes
  {"idleSeconds": n, "at": "<ISO time>"} to idle.json next to server.py.
  Input from a remote session (Parsec) counts as input in this session too.
#>
param([int]$IntervalSeconds = 3)

$ErrorActionPreference = 'Continue'
$dir = Split-Path -Parent $PSScriptRoot
$file = Join-Path $dir 'idle.json'
$temp = "$file.tmp"

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class FluentFlowIdle {
  [StructLayout(LayoutKind.Sequential)]
  struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  public static double Seconds() {
    var info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(info);
    if (!GetLastInputInfo(ref info)) return -1;
    return unchecked((uint)Environment.TickCount - info.dwTime) / 1000.0;
  }
}
'@

while ($true) {
  $body = @{ idleSeconds = [math]::Round([FluentFlowIdle]::Seconds(), 1); at = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress
  try {
    [System.IO.File]::WriteAllText($temp, $body)
    Move-Item -LiteralPath $temp -Destination $file -Force
  } catch {
    # The server may be reading it at this instant; the next write will do.
  }
  Start-Sleep -Seconds $IntervalSeconds
}
