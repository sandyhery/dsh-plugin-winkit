<#
.SYNOPSIS
  Run a PowerShell script file inside the interactive desktop session (session 1)
  of this Windows machine — from an ssh session (session 0).

.DESCRIPTION
  ssh lands in session 0; GUI work (windows, Steam, clicks, screenshots) must run
  in the logged-in interactive session. This registers a one-shot scheduled task
  (winkit_run, Interactive + Highest) that runs the target .ps1, captures its
  output to %TEMP%\wk_<tag>.out, polls for the __DONE__ sentinel, prints the
  UTF-8 output, then removes the task and temp files.

.EXAMPLE
  ssh host "powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/me/winkit/run.ps1 -Script C:/Users/me/winkit/win.ps1"
#>
param([Parameter(Mandatory=$true)][string]$Script, [string]$Args = '', [int]$WaitSec = 40)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$tag = [guid]::NewGuid().ToString('N').Substring(0,8)
$out = Join-Path $env:TEMP ("wk_" + $tag + ".out")
$wrap = Join-Path $env:TEMP ("wk_" + $tag + ".ps1")
$call = "& '$Script'"
if ($Args) { $call = $call + " " + $Args }
$body = "try {`r`n  $call *>&1 | Out-File -Encoding UTF8 -FilePath '$out'`r`n} catch {`r`n  `$_ | Out-File -Append -Encoding UTF8 -FilePath '$out'`r`n}`r`n'__DONE__' | Out-File -Append -Encoding UTF8 -FilePath '$out'`r`n"
Set-Content -Path $wrap -Value $body -Encoding UTF8
$user = (Get-CimInstance Win32_ComputerSystem).UserName
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ("-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"" + $wrap + "`"")
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName 'winkit_run' -Action $action -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName 'winkit_run'
$deadline = (Get-Date).AddSeconds($WaitSec)
$done = $false
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 500
  if ((Test-Path $out) -and (Select-String -Path $out -Pattern '__DONE__' -Quiet -ErrorAction SilentlyContinue)) { $done = $true; break }
}
if (Test-Path $out) { Get-Content $out -Encoding UTF8 | Where-Object { $_ -notmatch '__DONE__' } }
if (-not $done) { Write-Output ("[winkit] timeout waiting for interactive script (" + $WaitSec + "s)") }
try { Unregister-ScheduledTask -TaskName 'winkit_run' -Confirm:$false -ErrorAction SilentlyContinue } catch {}
Remove-Item $wrap -Force -ErrorAction SilentlyContinue
Remove-Item $out -Force -ErrorAction SilentlyContinue
