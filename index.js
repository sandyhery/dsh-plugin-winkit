/**
 * dsh-plugin-winkit — a general-purpose "control a Windows box over SSH" toolkit
 * for DSH (Documents/Skills/Harness) agents.
 *
 * Tools:
 *   winkit_run          run a PowerShell script over SSH (session 0, non-GUI work)
 *   winkit_interactive  run a PowerShell script in the logged-in desktop session
 *                       (session 1) through a one-shot scheduled task
 *   winkit_windows      enumerate visible top-level windows on that desktop
 *   winkit_kit          drop the plain `.ps1` helpers on the host for direct ssh use
 */
import { readFileSync } from 'node:fs'
import {
  sshRun, PLAIN_RUNNER, payloadB64, interactiveRunner, newTag, WINDOWS_PAYLOAD,
} from './lib/ps.js'

export const name = 'winkit'
export const inject = ['tools']

const HOST_ARG = {
  type: 'string',
  description: 'SSH target: an alias from ~/.ssh/config (e.g. "dianli") or user@host. The local machine must reach the '
    + 'Windows OpenSSH Server key-only (BatchMode).',
}

const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    host: { type: 'string' },
    exitCode: { type: 'number' },
    stdout: { type: 'string' },
    stderr: { type: 'string' },
    timedOut: { type: 'boolean' },
    aborted: { type: 'boolean' },
  },
  required: ['host', 'exitCode', 'stdout', 'stderr', 'timedOut', 'aborted'],
  additionalProperties: false,
}

const renderResult = (_args, v) => {
  const head = `host=${v.host} exit=${v.exitCode}${v.timedOut ? ' (timed out)' : ''}${v.aborted ? ' (aborted)' : ''}`
  const body = [v.stdout.trimEnd(), v.stderr.trim() ? `\n[stderr]\n${v.stderr.trim()}` : ''].join('')
  return [{ type: 'text', text: `${head}\n${body}`.trimEnd() }]
}

function requireString(args, key) {
  const v = args && args[key]
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`winkit: "${key}" must be a non-empty string`)
  return v
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register({
    name: 'winkit_run',
    description:
      'Run a PowerShell script on a Windows host over SSH (OpenSSH Server, key auth). This runs in the ssh session '
      + '(session 0): good for files, processes, services, registries, HTTP checks, builds — NOT for GUI work, which '
      + 'needs winkit_interactive. Script text is shipped via -EncodedCommand + stdin base64, so quoting is safe. '
      + 'Prefer text verification (HTTP API / logs / process info) over screenshots.',
    parameters: {
      type: 'object',
      properties: {
        host: HOST_ARG,
        script: { type: 'string', description: 'PowerShell script body (UTF-8).' },
        timeoutSec: { type: 'number', description: 'Local timeout in seconds (default 60).' },
      },
      required: ['host', 'script'],
      additionalProperties: false,
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const host = requireString(args, 'host')
      const script = requireString(args, 'script')
      const timeoutSec = typeof args.timeoutSec === 'number' && args.timeoutSec > 0 ? args.timeoutSec : 60
      return sshRun(host, PLAIN_RUNNER, payloadB64(script), { timeoutMs: timeoutSec * 1000, signal: exec.signal })
    },
    timeoutMs: 120000,
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'winkit_interactive',
    description:
      'Run a PowerShell script in the logged-in interactive desktop session (session 1) of a Windows host over SSH. '
      + 'The ssh session is session 0, so GUI/Steam/window actions must go through this: it writes the payload to '
      + '%TEMP%, registers a one-shot scheduled task as the interactive user (Interactive, Highest), waits for the '
      + '__DONE__ sentinel, prints the captured output and removes the task + temp files. '
      + 'Use it for window enumeration, launching desktop apps, clicking, screenshots, Steam/GUI automation.',
    parameters: {
      type: 'object',
      properties: {
        host: HOST_ARG,
        script: { type: 'string', description: 'PowerShell script body (UTF-8) to run in the interactive session.' },
        waitSec: { type: 'number', description: 'How long to wait for the script to finish (default 40).' },
        timeoutSec: { type: 'number', description: 'Local ssh timeout in seconds (default waitSec + 30).' },
      },
      required: ['host', 'script'],
      additionalProperties: false,
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const host = requireString(args, 'host')
      const script = requireString(args, 'script')
      const waitSec = typeof args.waitSec === 'number' && args.waitSec > 0 ? args.waitSec : 40
      const timeoutSec = typeof args.timeoutSec === 'number' && args.timeoutSec > 0 ? args.timeoutSec : waitSec + 30
      return sshRun(host, interactiveRunner(newTag(), waitSec), payloadB64(script), { timeoutMs: timeoutSec * 1000, signal: exec.signal })
    },
    timeoutMs: 300000,
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'winkit_windows',
    description:
      'List visible top-level windows (pid + title) on the interactive desktop of a Windows host (runs '
      + 'winkit_interactive with an EnumWindows payload). Cheap text verification that avoids screenshots.',
    parameters: {
      type: 'object',
      properties: {
        host: HOST_ARG,
        waitSec: { type: 'number', description: 'How long to wait for the enumeration (default 25).' },
      },
      required: ['host'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          host: { type: 'string' },
          windows: {
            type: 'array',
            items: {
              type: 'object',
              properties: { pid: { type: 'number' }, title: { type: 'string' } },
              required: ['pid', 'title'],
              additionalProperties: false,
            },
          },
          raw: { type: 'string' },
          exitCode: { type: 'number' },
        },
        required: ['host', 'windows', 'raw', 'exitCode'],
        additionalProperties: false,
      },
      render: (_args, v) => [{
        type: 'text',
        text: v.windows.length
          ? v.windows.map((w) => `${w.pid} | ${w.title}`).join('\n')
          : `(no visible titled windows) exit=${v.exitCode}\n${v.raw}`,
      }],
    },
    async execute(args, exec) {
      const host = requireString(args, 'host')
      const waitSec = typeof args.waitSec === 'number' && args.waitSec > 0 ? args.waitSec : 25
      const r = await sshRun(host, interactiveRunner(newTag(), waitSec), payloadB64(WINDOWS_PAYLOAD), {
        timeoutMs: (waitSec + 30) * 1000,
        signal: exec.signal,
      })
      const windows = []
      for (const line of r.stdout.split(/\r?\n/)) {
        const m = /^(\d+)\s\|\s(.*)$/.exec(line)
        if (m) windows.push({ pid: Number(m[1]), title: m[2] })
      }
      return { host, windows, raw: r.stdout, exitCode: r.exitCode }
    },
    timeoutMs: 180000,
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'winkit_kit',
    description:
      'Install the plain-PowerShell winkit helpers (run.ps1 = interactive-session runner, win.ps1 = window '
      + 'enumerator) into %USERPROFILE%\\winkit on the Windows host, so later ssh one-liners can call them without '
      + 'the plugin: powershell -File C:/Users/<user>/winkit/run.ps1 -Script <path>. Returns the deployed paths.',
    parameters: {
      type: 'object',
      properties: { host: HOST_ARG },
      required: ['host'],
      additionalProperties: false,
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const host = requireString(args, 'host')
      const files = [
        ['run.ps1', readFileSync(new URL('./kit/run.ps1', import.meta.url), 'utf8')],
        ['win.ps1', readFileSync(new URL('./kit/win.ps1', import.meta.url), 'utf8')],
      ]
      const lines = [
        "$ErrorActionPreference = 'Stop'",
        "$dir = Join-Path $env:USERPROFILE 'winkit'",
        'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
      ]
      for (const [fname, content] of files) {
        lines.push(`[IO.File]::WriteAllBytes((Join-Path $dir '${fname}'), [Convert]::FromBase64String('${Buffer.from(content, 'utf8').toString('base64')}'))`)
      }
      lines.push("Get-ChildItem $dir | ForEach-Object { Write-Output $_.FullName }")
      return sshRun(host, PLAIN_RUNNER, payloadB64(lines.join('\n')), { timeoutMs: 60000, signal: exec.signal })
    },
    timeoutMs: 90000,
  }))
}
