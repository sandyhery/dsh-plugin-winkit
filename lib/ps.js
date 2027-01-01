/**
 * winkit core: drive a Windows host over OpenSSH.
 *
 * Every remote script is shipped as PowerShell `-EncodedCommand` (UTF-16LE base64)
 * with the payload itself passed on stdin as base64 — no shell quoting, no
 * command-line length limit surprises (cmd.exe caps at 8191 chars).
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'

const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15']

/** PowerShell -EncodedCommand expects base64 of UTF-16LE text. */
export function encodePwsh(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64')
}

/**
 * Run `runnerScript` (small, constant-size) on `host` via ssh + powershell,
 * piping `stdinText` to the remote powershell's stdin.
 */
export function sshRun(host, runnerScript, stdinText, { timeoutMs = 60000, signal } = {}) {
  return new Promise((resolve) => {
    const args = [...SSH_OPTS, host, 'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePwsh(runnerScript)]
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 2000).unref()
    }, timeoutMs)
    const onAbort = () => child.kill('SIGTERM')
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    const finish = (code, extraErr) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve({
        host,
        exitCode: code,
        stdout,
        stderr: extraErr ? stderr + extraErr : stderr,
        timedOut,
        aborted: Boolean(signal && signal.aborted),
      })
    }
    child.on('error', (err) => finish(-1, String(err && err.message ? err.message : err)))
    child.on('close', (code) => finish(code == null ? -1 : code, null))
    // Length-prefixed framing: "<byteLength>\n<payload>".
    //
    // The reader must know how many bytes to take. `[Console]::In.ReadToEnd()`
    // does not: it reads until EOF, and on Windows OpenSSH the stdin channel's
    // EOF is not always delivered in step with the data — measured on
    // 2027-01-02 against a Chinese-locale Windows host, a ~3.7 KB payload
    // intermittently hung the remote PowerShell until the client timeout
    // killed it (exit 255, no output at all), while a 6 KB payload landed
    // fine a moment later. Same failure took down `winkit_kit` every time,
    // because its two embedded base64 blobs always exceed the flaky size.
    // Reading exactly N bytes from the raw standard-input stream removes the
    // dependency on EOF entirely: the reader is told how much to expect.
    const body = stdinText == null ? '' : String(stdinText)
    if (stdinText == null) child.stdin.end()
    else child.stdin.end(`${Buffer.byteLength(body)}\n${body}`)
  })
}

/** Wrap a PowerShell payload as base64 (UTF-8) for the stdin channel. */
export function payloadB64(script) {
  return Buffer.from(String(script), 'utf8').toString('base64')
}

/**
 * Read the length-prefixed payload from the raw standard-input stream.
 *
 * `$rawIn.ReadByte()` is unbuffered, so the header line can be parsed without
 * a StreamReader swallowing bytes that belong to the payload behind it.
 * Everything after the header is read as an exact byte count.
 */
const READ_PAYLOAD = `
$rawIn = [Console]::OpenStandardInput()
$header = New-Object System.Text.StringBuilder
while ($true) {
  $b = $rawIn.ReadByte()
  if ($b -lt 0) { break }
  if ($b -eq 10) { break }
  [void]$header.Append([char]$b)
}
$len = 0
if (-not [int]::TryParse($header.ToString().Trim(), [ref]$len)) { throw 'winkit: malformed payload length header' }
$buf = New-Object byte[] $len
$read = 0
while ($read -lt $len) {
  $n = $rawIn.Read($buf, $read, $len - $read)
  if ($n -le 0) { break }
  $read += $n
}
$b64 = [System.Text.Encoding]::ASCII.GetString($buf, 0, $read)
`.trim()

/** session-0 runner: write payload to a temp .ps1 and run it, echoing output. */
export const PLAIN_RUNNER = `
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
${READ_PAYLOAD}
$p = Join-Path $env:TEMP ("wk_" + [guid]::NewGuid().ToString('N').Substring(0,8) + ".ps1")
[IO.File]::WriteAllBytes($p, [Convert]::FromBase64String($b64))
try { & $p } finally { Remove-Item $p -Force -ErrorAction SilentlyContinue }
`.trim()

/**
 * Interactive-session runner: reads the payload (base64) from stdin, wraps it in
 * a scheduled task that runs as the logged-in desktop user (Interactive,
 * Highest), waits for the `__DONE__` sentinel, prints the captured output and
 * removes the task + temp files.
 */
export function interactiveRunner(tag, waitSec) {
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$tag = '${tag}'
$tmp = $env:TEMP
$wrap = Join-Path $tmp ('wk_' + $tag + '.ps1')
$out = Join-Path $tmp ('wk_' + $tag + '.out')
$payloadPath = Join-Path $tmp ('wk_' + $tag + '.payload.ps1')
${READ_PAYLOAD}
[IO.File]::WriteAllBytes($payloadPath, [Convert]::FromBase64String($b64))
$nl = [Environment]::NewLine
$wrapText = 'try {' + $nl + "  & '" + $payloadPath + "' *>&1 | Out-File -Encoding UTF8 -FilePath '" + $out + "'" + $nl + '} catch {' + $nl + "  \`$_ | Out-File -Append -Encoding UTF8 -FilePath '" + $out + "'" + $nl + '}' + $nl + "'__DONE__' | Out-File -Append -Encoding UTF8 -FilePath '" + $out + "'"
[IO.File]::WriteAllText($wrap, $wrapText, (New-Object System.Text.UTF8Encoding $true))
$user = (Get-CimInstance Win32_ComputerSystem).UserName
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $wrap + '"')
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName ('winkit_run_' + $tag) -Action $action -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName ('winkit_run_' + $tag)
$deadline = (Get-Date).AddSeconds(${waitSec})
$done = $false
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 500
  if ((Test-Path $out) -and (Select-String -Path $out -Pattern '__DONE__' -Quiet -ErrorAction SilentlyContinue)) { $done = $true; break }
}
if (Test-Path $out) { Get-Content $out -Encoding UTF8 | Where-Object { $_ -notmatch '__DONE__' } } else { Write-Output '[winkit] no output file' }
if (-not $done) { Write-Output '[winkit] timeout waiting for interactive script' }
try { Unregister-ScheduledTask -TaskName ('winkit_run_' + $tag) -Confirm:$false -ErrorAction SilentlyContinue } catch {}
Remove-Item $wrap, $payloadPath, $out -Force -ErrorAction SilentlyContinue
`.trim()
}

export function newTag() {
  return randomBytes(4).toString('hex')
}

/** Enumerate visible top-level windows on the interactive desktop (payload). */
export const WINDOWS_PAYLOAD = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public class WinkitWinEnum {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  public static List<string> List() {
    var r = new List<string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      var t = sb.ToString();
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (t.Length > 0) r.Add(pid + " | " + t);
      return true;
    }, IntPtr.Zero);
    return r;
  }
}
"@
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[WinkitWinEnum]::List() | ForEach-Object { Write-Output $_ }
`.trim()
