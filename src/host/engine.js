// Engine: one attempt per run, two interchangeable back ends.
//
//   chunk (default) — dynamic chunk queue on top of curl (chunk-engine.js):
//                     no single slow peer can hold a long tail.
//   fastdl          — the bundled vendor/fastdl.ps1 script, kept as the fallback path.
//
// Both resolve the same `{ code, bytes, killed, timedOut, canceled, slow }` shape
// and publish live progress through `progressOf()`, so the queue does not care
// which one ran. Exit-code map: 0 ok · 2 chunks/parts incomplete · 3 size
// mismatch · 4 sha256 mismatch · 5 watchdog.

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDir, fileSize, num, pctOf } from './util.js'
import { probe, runChunked } from './chunk-engine.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** The packaged fallback engine; shipped inside this plugin. */
export const BUNDLED_FASTDL = path.resolve(HERE, '..', '..', 'vendor', 'fastdl.ps1')
const LEGACY_FASTDL = path.join(os.homedir(), '.dsh', 'scripts', 'fastdl.ps1')

/** Package copy first, then the old per-user script for development setups. */
export function resolveFastdl() {
  return [BUNDLED_FASTDL, LEGACY_FASTDL].find((candidate) => fs.existsSync(candidate)) ?? BUNDLED_FASTDL
}

export const EXIT = {
  ok: 0,
  incomplete: 2,
  sizeMismatch: 3,
  shaMismatch: 4,
  slow: 5,
}

function resolvePwsh() {
  const candidates = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps', 'pwsh.exe'),
  ]
  for (const candidate of candidates) {
    if (candidate !== '' && fs.existsSync(candidate)) return candidate
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir === '') continue
    const candidate = path.join(dir, 'pwsh.exe')
    if (fs.existsSync(candidate)) return candidate
  }
  // Stock Windows still has PowerShell 5.1; fastdl.ps1 is ASCII-only and parses there.
  const windowsPowerShell = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  if (fs.existsSync(windowsPowerShell)) return windowsPowerShell
  return 'pwsh'
}

/** One fastdl invocation as an argv list; pure, so it is easy to test. */
export function buildArgs(job, effective, stateFile) {
  const spec = job.spec ?? {}
  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    resolveFastdl(),
    '-Url',
    job.url,
    '-OutFile',
    job.outFile,
    '-Connections',
    String(effective.connections),
    '-MinConnections',
    String(effective.minConnections),
    '-StateFile',
    stateFile,
  ]
  if (effective.proxyMode === 'direct') {
    args.push('-NoProxy')
  } else {
    args.push('-Proxy', effective.proxyUrl)
  }
  if (typeof spec.cookie === 'string' && spec.cookie !== '') args.push('-Cookie', spec.cookie)
  const ua = typeof spec.userAgent === 'string' && spec.userAgent !== ''
    ? spec.userAgent
    : (typeof effective.userAgent === 'string' ? effective.userAgent : '')
  if (ua !== '') args.push('-UserAgent', ua)
  const referer = typeof spec.referer === 'string' && spec.referer !== ''
    ? spec.referer
    : (typeof effective.referer === 'string' ? effective.referer : '')
  if (referer !== '') args.push('-Referer', referer)
  if (typeof spec.sha256 === 'string' && spec.sha256 !== '') args.push('-Sha256', spec.sha256)
  if (effective.slowThresholdKbps > 0) {
    args.push('-SlowThresholdKbps', String(effective.slowThresholdKbps))
    args.push('-SlowGraceSec', String(effective.slowGraceSec))
  }
  if (spec.autoConnections === true) args.push('-AutoConnections')
  return args
}

/** Read the per-attempt progress file fastdl rewrites every 800 ms. */
export function readEngineState(stateFile) {
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  } catch {
    return null
  }
  if (raw === null || typeof raw !== 'object') return null
  const total = Math.max(0, Math.trunc(num(raw.total, 0)))
  const done = Math.max(0, Math.trunc(num(raw.done, 0)))
  const updatedMs = Date.parse(String(raw.updated ?? ''))
  return {
    phase: typeof raw.state === 'string' ? raw.state : '',
    done,
    total,
    pct: total > 0 ? pctOf(done, total) : num(raw.pct, 0),
    speed: Math.max(0, Math.trunc(num(raw.speed, 0))),
    etaSec: Math.trunc(num(raw.etaSec, -1)),
    enginePid: Math.trunc(num(raw.pid, 0)),
    usesProxy: raw.usesProxy === true,
    updatedAt: Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : null,
    ageSec: Number.isFinite(updatedMs) ? Math.max(0, (Date.now() - updatedMs) / 1000) : null,
  }
}

export class Engine {
  constructor({ logsDir, jobsDir, tempDir, log }) {
    this.logsDir = logsDir
    this.jobsDir = jobsDir
    this.tempDir = tempDir ?? path.join(os.tmpdir(), 'dsh-magikarp-download')
    this.log = log ?? (() => {})
    this.children = new Map()
    /** jobId -> { canceled, slow } shared with the chunk engine. */
    this.controls = new Map()
    /** jobId -> live progress object published by the chunk engine. */
    this.live = new Map()
  }

  stateFileOf(job) {
    return path.join(this.jobsDir, `${job.id}.attempt${job.attempt}.state.json`)
  }

  logFileOf(job) {
    return path.join(this.logsDir, `${job.id}.log`)
  }

  /** Live progress for a running job, in the same shape the fastdl state gave. */
  progressOf(job) {
    const live = this.live.get(job.id)
    if (live !== undefined) {
      return {
        phase: live.phase,
        done: live.done,
        total: live.total,
        pct: live.pct,
        speed: live.speed,
        etaSec: live.etaSec,
        usesProxy: live.usesProxy,
        ageSec: Math.round(Math.max(0, (Date.now() - live.updatedAt) / 1000) * 10) / 10,
      }
    }
    const fromFile = readEngineState(this.stateFileOf(job))
    if (fromFile === null) return null
    return {
      phase: fromFile.phase,
      done: fromFile.done,
      total: fromFile.total,
      pct: fromFile.pct,
      speed: fromFile.speed,
      etaSec: fromFile.etaSec,
      usesProxy: fromFile.usesProxy,
      ageSec: fromFile.ageSec,
    }
  }

  /**
   * Run one attempt. Resolves with `{code, bytes, killed, timedOut, canceled,
   * slow}`; it never throws for a normal engine failure — the caller decides
   * what the state is.
   */
  run(job, effective) {
    ensureDir(this.logsDir)
    ensureDir(this.tempDir)
    if (effective.engine === 'fastdl') return this.runFastdl(job, effective)
    return this.runChunked(job, effective)
  }

  /** Dynamic-chunk back end (default). */
  async runChunked(job, effective) {
    const control = { canceled: false, slow: false, timedOut: false }
    this.controls.set(job.id, control)
    const logFile = this.logFileOf(job)
    const startedAt = Date.now()

    const info = await probe(job, effective, (message) => {
      try {
        fs.appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`)
      } catch {
        /* logging is best effort */
      }
    })
    this.log(`dsh-magikarp-download: ${job.id} probe ${info.total} B via chunked engine`)

    const live = {
      phase: 'downloading',
      done: 0,
      total: info.total,
      pct: 0,
      speed: 0,
      etaSec: -1,
      usesProxy: effective.proxyMode !== 'direct',
      updatedAt: Date.now(),
    }
    this.live.set(job.id, live)

    // maxMinutes <= 0 表示不限时：靠分段/整包速度看门狗 + UI 进度监控，不设硬超时。
    const limitMinutes = num(effective.maxMinutes, 60)
    const timer = limitMinutes > 0
      ? setTimeout(() => {
        control.timedOut = true
        control.canceled = true
      }, limitMinutes * 60 * 1000)
      : null
    timer?.unref?.()

    try {
      const result = await runChunked(job, { ...effective, totalBytes: info.total }, {
        tempRoot: this.tempDir,
        logFile,
        control,
        live,
      })
      return {
        code: result.code,
        bytes: result.bytes ?? fileSize(job.outFile),
        slow: result.code === EXIT.slow,
        killed: false,
        timedOut: control.timedOut === true,
        canceled: control.canceled === true && control.timedOut !== true,
        elapsedSec: Math.round((Date.now() - startedAt) / 100) / 10,
      }
    } finally {
      clearTimeout(timer)
      this.controls.delete(job.id)
      this.live.delete(job.id)
    }
  }

  /** fastdl.ps1 back end (fallback). */
  runFastdl(job, effective) {
    const stateFile = this.stateFileOf(job)
    try {
      fs.rmSync(stateFile, { force: true })
    } catch {
      /* a leftover state file only matters as noise */
    }
    ensureDir(this.jobsDir)
    ensureDir(this.logsDir)

    const args = buildArgs(job, effective, stateFile)
    const pwsh = resolvePwsh()
    const out = fs.createWriteStream(this.logFileOf(job), { flags: 'a' })
    out.write(`\n=== attempt ${job.attempt} @ ${new Date().toISOString()} ===\n`)
    out.write(`$ ${pwsh} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}\n`)

    return new Promise((resolve) => {
      let child
      try {
        child = spawn(pwsh, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        out.write(`spawn failed: ${error?.message ?? String(error)}\n`)
        out.end()
        resolve({ code: -1, signal: null, killed: false, timedOut: false, spawnError: error?.message ?? String(error) })
        return
      }

      const record = { pid: child.pid ?? 0, timedOut: false, killed: false }
      this.children.set(job.id, { child, record })

      child.stdout?.on('data', (chunk) => out.write(chunk))
      child.stderr?.on('data', (chunk) => out.write(chunk))

      const limitMinutes = num(effective.maxMinutes, 60)
      const timer = limitMinutes > 0
        ? setTimeout(() => {
          record.timedOut = true
          this.kill(job.id)
        }, limitMinutes * 60 * 1000)
        : null

      const finish = (code, signal) => {
        if (timer !== null) clearTimeout(timer)
        this.children.delete(job.id)
        out.write(`\nexit code ${code}${signal === null ? '' : ` signal ${signal}`}${record.timedOut ? ' (timeout)' : ''}\n`)
        out.end()
        resolve({
          code: typeof code === 'number' ? code : -1,
          signal: signal ?? null,
          killed: record.killed,
          timedOut: record.timedOut,
          bytes: fileSize(job.outFile),
        })
      }

      child.on('error', (error) => {
        out.write(`child error: ${error?.message ?? String(error)}\n`)
        finish(-1, null)
      })
      child.on('exit', (code, signal) => finish(code, signal))
    })
  }

  /** Kill the attempt: chunked runs observe the flag, fastdl runs get a tree kill. */
  kill(jobId) {
    const control = this.controls.get(jobId)
    if (control !== undefined) {
      control.canceled = true
      return true
    }
    const entry = this.children.get(jobId)
    if (entry === undefined) return false
    const pid = entry.child.pid
    if (typeof pid === 'number' && pid > 0) {
      entry.record.killed = true
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } catch {
        /* fall through to a soft kill */
      }
      try {
        entry.child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      return true
    }
    return false
  }

  killAll() {
    for (const jobId of [...this.children.keys()]) this.kill(jobId)
  }

  cancel(jobId) {
    return this.kill(jobId)
  }

  /** Delete this job's attempt state files and (optionally) its log. */
  cleanup(job, { log = false } = {}) {
    for (let attempt = 1; attempt <= Math.max(1, job.attempt ?? 1); attempt += 1) {
      try {
        fs.rmSync(path.join(this.jobsDir, `${job.id}.attempt${attempt}.state.json`), { force: true })
      } catch {
        /* best effort */
      }
    }
    if (log) {
      try {
        fs.rmSync(this.logFileOf(job), { force: true })
      } catch {
        /* best effort */
      }
    }
  }
}
