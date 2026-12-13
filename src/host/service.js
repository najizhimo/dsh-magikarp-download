// The queue: scheduling, the job state machine, reservations and history.
//
// States: queued -> running -> done | failed | canceled. A retryable failure
// (slow / incomplete parts / transport) goes back to `queued` while attempts
// remain; a single-shot job (one-time archive link) never retries, because the
// link is bound to one IP and one request.
//
// Reservations exist for exactly one reason: one-time links cannot wait in a
// queue. A caller asks for an immediate slot first, then extracts the link and
// submits with that token, so the transfer starts the moment it has a URL.

import path from 'node:path'
import { EXIT } from './engine.js'
import { matchStrategy } from './strategies.js'
import {
  ensureDir,
  fileSize,
  isHttpUrl,
  localIso,
  newJobId,
  num,
  sanitizeName,
  writeJsonAtomic,
  readJson,
  hostnameOf,
} from './util.js'

const RESERVATION_TTL_MS = 120_000
const MAX_CONCURRENT = 16
const ACTIVE = new Set(['queued', 'running'])

/** Clamp the configured gate here too: the Host config layer is not the only writer. */
function capacityOf(cfg) {
  return Math.min(MAX_CONCURRENT, Math.max(1, Math.round(num(cfg.maxConcurrent, 8))))
}

function nowIso() {
  return localIso()
}

/** Add `(2)`, `(3)`… before the extension so an existing file is never clobbered. */
function uniquePath(file) {
  if (fileSize(file) === null) return file
  const dir = path.dirname(file)
  const ext = path.extname(file)
  const base = path.basename(file, ext)
  for (let index = 2; index < 1000; index += 1) {
    const candidate = path.join(dir, `${base} (${index})${ext}`)
    if (fileSize(candidate) === null) return candidate
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`)
}

export class Downloads {
  constructor({ store, engine, dirs, readConfig, loadStrategies, log }) {
    this.store = store
    this.engine = engine
    this.dirs = dirs
    this.readConfig = readConfig
    this.loadStrategies = loadStrategies
    this.log = log ?? (() => {})
    this.reservations = new Map()
    this.statsFile = path.join(dirs.state, 'stats.json')
    this.stats = readJson(this.statsFile, null) ?? { version: 1, hosts: {} }
    this.recover()
  }

  /** A DSH restart kills every child: queued work survives, running work does not. */
  recover() {
    let changed = false
    for (const job of this.store.list()) {
      if (job.state === 'running') {
        job.state = 'failed'
        job.phase = ''
        job.reason = 'interrupted'
        job.error = 'DSH 重启时这次尝试中断'
        job.endedAt = nowIso()
        changed = true
      }
    }
    if (changed) this.store.save()
  }

  strategiesTable() {
    return this.loadStrategies()
  }

  /** Effective run parameters: config defaults < domain strategy < job spec. */
  effectiveFor(job) {
    const cfg = this.readConfig()
    const species = matchStrategy(this.strategiesTable(), job.url)
    const spec = job.spec ?? {}
    const singleShot = spec.singleShot === true
    const connections = Math.min(
      num(spec.connections, species.connections),
      num(spec.maxConnections, 32),
    )
    return {
      strategyName: species.name,
      connections: Math.max(1, Math.round(connections)),
      minConnections: Math.max(1, Math.round(num(species.minConnections, 2))),
      proxyMode: typeof spec.proxy === 'string' ? spec.proxy : species.proxy,
      proxyUrl: cfg.proxyUrl,
      slowThresholdKbps: Math.max(0, Math.round(num(spec.slowThresholdKbps, species.slowThresholdKbps))),
      slowGraceSec: Math.max(0, Math.round(num(species.slowGraceSec, 30))),
      maxAttempts: singleShot ? 1 : Math.max(1, Math.round(num(spec.maxAttempts, species.maxAttempts))),
      // 0 = 不限时（整包定时器不创建）；单块仍有 30 分钟兜底，看门狗照常。
      maxMinutes: Math.min(600, Math.max(0, Math.round(num(spec.maxMinutes, species.maxMinutes)))),
      engine: spec.engine === 'fastdl' || cfg.engine === 'fastdl' ? 'fastdl' : 'chunk',
      chunkMb: Math.min(64, Math.max(1, Math.round(num(spec.chunkMb, cfg.chunkMb)))),
      partRetries: 3,
      referer: species.referer,
      userAgent: species.userAgent,
    }
  }

  /** `auto` = learn by trying: direct first, proxy after a slow/failed attempt. */
  proxyModeFor(attempt, effective) {
    if (effective.proxyMode !== 'auto') return effective.proxyMode
    return attempt <= 1 ? 'direct' : 'fixed'
  }

  // ------------------------------------------------------------------ submit

  submit(input, { source = 'http' } = {}) {
    const cfg = this.readConfig()
    const url = String(input?.url ?? '').trim()
    if (!isHttpUrl(url)) throw new Error('url 必须是 http(s) 地址')

    let reservation = this.takeReservation(input?.reservation)
    // A host whose strategy marks one-time links is never allowed to wait in
    // the queue: the URL would expire before the slot frees. The plugin grants
    // the immediate slot itself, so a caller cannot get this wrong.
    const species = matchStrategy(this.strategiesTable(), url)
    const oneTime = species.requiresReservation === true
    if (oneTime && reservation === null) {
      const slot = this.acquire({ strategy: species.name, note: 'implicit-one-time' })
      if (slot.granted !== true) {
        throw new Error(
          `该域名是一次性链接，必须立即执行：当前队列已满（${slot.running}/${slot.capacity}），先取消一个任务或等它结束`,
        )
      }
      reservation = this.takeReservation(slot.token)
    }
    const id = newJobId()
    const fallbackName = `download-${id}.bin`
    let outFile
    if (typeof input?.outFile === 'string' && input.outFile.trim() !== '') {
      outFile = path.resolve(input.outFile.trim())
      if (path.dirname(outFile) === outFile) throw new Error('outFile 必须是文件路径')
    } else {
      const fromUrl = (() => {
        try {
          const name = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() ?? '')
          return name
        } catch {
          return ''
        }
      })()
      outFile = path.join(cfg.saveDir, sanitizeName(fromUrl, fallbackName))
    }
    ensureDir(path.dirname(outFile))
    outFile = uniquePath(outFile)

    const spec = {
      connections: input?.connections,
      minConnections: input?.minConnections,
      proxy: input?.proxy,
      cookie: input?.cookie,
      userAgent: input?.userAgent,
      referer: input?.referer,
      sha256: input?.sha256,
      expectBytes: Number.isFinite(Number(input?.expectBytes)) ? Number(input.expectBytes) : null,
      expectName: typeof input?.expectName === 'string' ? input.expectName : '',
      singleShot: input?.singleShot === true || reservation !== null || oneTime,
      maxAttempts: input?.maxAttempts,
      maxMinutes: input?.maxMinutes,
      autoConnections: input?.autoConnections === true,
      strategy: typeof input?.strategy === 'string' ? input.strategy : '',
    }

    const job = {
      id,
      label: typeof input?.label === 'string' && input.label.trim() !== ''
        ? input.label.trim().slice(0, 120)
        : path.basename(outFile),
      url,
      outFile,
      source,
      state: 'queued',
      phase: '',
      attempt: 0,
      priority: reservation !== null ? 1000 : Math.round(num(input?.priority, 0)),
      spec,
      progress: null,
      pid: null,
      exitCode: null,
      reason: null,
      error: null,
      attempts: [],
      createdAt: nowIso(),
      startedAt: null,
      endedAt: null,
    }
    this.store.add(job)
    this.log(`dsh-magikarp-download: queued ${job.id} ${url}`)
    this.pump()
    return job
  }

  // ------------------------------------------------------------ reservations

  pruneReservations(now = Date.now()) {
    for (const [token, entry] of [...this.reservations]) {
      if (entry.used || now - entry.createdAt > entry.ttlMs) this.reservations.delete(token)
    }
  }

  /**
   * Grant an immediate-execution slot, or refuse when the queue is saturated.
   * The caller must not extract a one-time link before it holds a token.
   */
  acquire(input = {}) {
    this.pruneReservations()
    const cfg = this.readConfig()
    const capacity = capacityOf(cfg)
    const free = capacity - this.store.running().length - this.reservations.size
    if (free <= 0) {
      return {
        ok: false,
        granted: false,
        running: this.store.running().length,
        capacity,
        queued: this.store.list().filter((job) => job.state === 'queued').length,
      }
    }
    const token = `r_${Math.random().toString(16).slice(2, 10)}`
    this.reservations.set(token, {
      createdAt: Date.now(),
      ttlMs: RESERVATION_TTL_MS,
      strategy: typeof input.strategy === 'string' ? input.strategy : '',
      note: typeof input.note === 'string' ? input.note : '',
      used: false,
    })
    return { ok: true, granted: true, token, ttlSec: Math.round(RESERVATION_TTL_MS / 1000) }
  }

  takeReservation(token) {
    if (typeof token !== 'string' || token === '') return null
    this.pruneReservations()
    const entry = this.reservations.get(token)
    if (entry === undefined || entry.used) return null
    entry.used = true
    this.reservations.delete(token)
    return entry
  }

  // -------------------------------------------------------------------- pump

  pump() {
    this.pruneReservations()
    const cfg = this.readConfig()
    const capacity = capacityOf(cfg)
    let running = this.store.running().length
    while (running + this.reservations.size < capacity) {
      const next = this.store
        .list()
        .filter((job) => job.state === 'queued')
        .sort((a, b) => (b.priority - a.priority) || (Date.parse(a.createdAt) - Date.parse(b.createdAt)))[0]
      if (next === undefined) return
      this.start(next)
      running += 1
    }
  }

  start(job) {
    const effective = this.effectiveFor(job)
    job.state = 'running'
    job.attempt = Math.max(0, job.attempt) + 1
    job.startedAt = job.startedAt ?? nowIso()
    job.endedAt = null
    job.exitCode = null
    job.reason = null
    job.error = null
    job.phase = 'probing'
    job.attempts = Array.isArray(job.attempts) ? job.attempts : []
    job.attempts.push({ n: job.attempt, startedAt: nowIso(), endedAt: null, exitCode: null, reason: null })
    this.store.save()

    const run = this.engine.run(job, {
      ...effective,
      proxyMode: this.proxyModeFor(job.attempt, effective),
    })
    job.pid = this.engine.children?.get?.(job.id)?.child?.pid ?? null
    void run.then((result) => this.finish(job.id, result, effective)).catch((error) => {
      this.log(`dsh-magikarp-download: engine crash ${job.id}: ${error?.message ?? String(error)}`)
      this.fail(job.id, 'engine-crash', String(error?.message ?? error))
    })
  }

  finish(jobId, result, effective) {
    const job = this.store.get(jobId)
    if (job === null) return

    // A cancel already moved the job; the late exit event must not resurrect it.
    if (job.state !== 'running') return

    const attemptRow = job.attempts?.[job.attempts.length - 1]
    if (attemptRow !== undefined) {
      attemptRow.endedAt = nowIso()
      attemptRow.exitCode = result.code
    }
    job.exitCode = result.code
    job.pid = null
    job.phase = ''

    const elapsedSec = job.attempts?.length > 0
      ? Math.max(0.001, (Date.now() - Date.parse(attemptRow?.startedAt ?? job.startedAt ?? nowIso())) / 1000)
      : 0
    const bytes = typeof result.bytes === 'number' ? result.bytes : fileSize(job.outFile)
    this.recordStat(job, effective, { code: result.code, bytes, elapsedSec })

    if (result.canceled === true) {
      this.settle(jobId, 'canceled', 'canceled', '用户取消')
      return
    }
    if (result.killed === true) {
      this.settle(jobId, 'canceled', 'killed', null)
      return
    }
    if (result.timedOut === true) {
      this.settle(jobId, 'failed', 'timeout', `超过 ${effective.maxMinutes} 分钟`)
      return
    }
    if (result.code === EXIT.ok) {
      const expect = job.spec?.expectBytes
      if (Number.isFinite(expect) && expect > 0 && bytes !== null && bytes !== expect) {
        this.settle(jobId, 'failed', 'size-mismatch', `字节数不符 ${bytes}/${expect}`)
        return
      }
      this.settle(jobId, 'done', null, null, { bytes })
      return
    }

    const reason = result.code === EXIT.slow
      ? 'slow'
      : result.code === EXIT.incomplete
        ? 'incomplete'
        : result.code === EXIT.sizeMismatch
          ? 'size-mismatch'
          : result.code === EXIT.shaMismatch
            ? 'sha-mismatch'
            : 'engine-error'
    const retryable = job.spec?.singleShot !== true && job.attempt < effective.maxAttempts
    if (retryable) {
      job.reason = `${reason} (retry ${job.attempt}/${effective.maxAttempts})`
      job.state = 'queued'
      job.phase = ''
      this.store.save()
      this.log(`dsh-magikarp-download: retry ${job.id} after ${reason}`)
      this.pump()
      return
    }
    this.settle(jobId, 'failed', reason, `fastdl 退出码 ${result.code}`, { bytes })
  }

  settle(jobId, state, reason, error, extra = {}) {
    const job = this.store.get(jobId)
    if (job === null) return
    job.state = state
    job.phase = ''
    job.reason = reason ?? null
    job.error = error ?? null
    job.endedAt = nowIso()
    if (extra.bytes !== undefined) job.bytes = extra.bytes
    const attemptRow = job.attempts?.[job.attempts.length - 1]
    if (attemptRow !== undefined) {
      attemptRow.endedAt = job.endedAt
      attemptRow.reason = reason ?? null
    }
    this.store.save()
    this.log(`dsh-magikarp-download: ${jobId} -> ${state}${reason === null ? '' : ` (${reason})`}`)
    // The attempt state file is engine scratch: the outcome is in jobs.json now.
    try {
      this.engine.cleanup(job)
    } catch {
      /* best effort */
    }
    this.pump()
  }

  fail(jobId, reason, error) {
    this.settle(jobId, 'failed', reason, error)
  }

  // ---------------------------------------------------------------- controls

  cancel(jobId) {
    const job = this.store.get(jobId)
    if (job === null) return { ok: false, error: 'no such job' }
    if (job.state === 'running') {
      this.engine.cancel(jobId)
      this.settle(jobId, 'canceled', 'canceled', '用户取消')
      return { ok: true, state: 'canceled' }
    }
    if (job.state === 'queued') {
      this.settle(jobId, 'canceled', 'canceled', '用户取消')
      return { ok: true, state: 'canceled' }
    }
    return { ok: false, error: `任务已结束（${job.state}）` }
  }

  retry(jobId) {
    const job = this.store.get(jobId)
    if (job === null) return { ok: false, error: 'no such job' }
    if (ACTIVE.has(job.state)) return { ok: false, error: '任务仍在进行' }
    job.state = 'queued'
    job.attempt = 0
    job.attempts = []
    job.exitCode = null
    job.reason = null
    job.error = null
    job.endedAt = null
    job.progress = null
    this.store.save()
    this.pump()
    return { ok: true, state: 'queued' }
  }

  remove(jobId) {
    const job = this.store.get(jobId)
    if (job === null) return { ok: false, error: 'no such job' }
    if (job.state === 'running') return { ok: false, error: '先取消再删除' }
    this.engine.cleanup(job, { log: true })
    this.store.remove(jobId)
    return { ok: true }
  }

  /** Drop every finished job (done / failed / canceled) and its log. */
  clearFinished() {
    const finished = this.store.list().filter((job) => !ACTIVE.has(job.state))
    for (const job of finished) {
      try {
        this.engine.cleanup(job, { log: true })
      } catch {
        /* a locked log/state file is retried by the retention sweep */
      }
      this.store.remove(job.id)
    }
    return { ok: true, removed: finished.length }
  }

  /** Drop finished jobs past the retention window, with their logs. */
  prune(days) {
    const removed = this.store.prune(days)
    for (const id of removed) {
      const stub = { id, attempt: 5 }
      this.engine.cleanup(stub, { log: true })
    }
    return removed
  }

  // ------------------------------------------------------------------- stats

  recordStat(job, effective, { code, bytes, elapsedSec }) {
    const host = hostnameOf(job.url)
    if (host === '') return
    const samples = Array.isArray(this.stats.hosts?.[host]?.samples)
      ? this.stats.hosts[host].samples
      : []
    samples.unshift({
      at: nowIso(),
      connections: effective.connections,
      strategy: effective.strategyName,
      code,
      bytes: typeof bytes === 'number' ? bytes : null,
      seconds: Math.round(elapsedSec * 10) / 10,
      mbps: bytes !== null && elapsedSec > 0
        ? Math.round(((bytes / 1024 / 1024) / elapsedSec) * 100) / 100
        : 0,
    })
    this.stats.hosts = this.stats.hosts ?? {}
    this.stats.hosts[host] = { samples: samples.slice(0, 20) }
    try {
      writeJsonAtomic(this.statsFile, this.stats)
    } catch {
      /* stats are advisory */
    }
  }

  statsFor(host) {
    const entry = this.stats.hosts?.[host]
    if (entry === undefined) return null
    const samples = entry.samples ?? []
    const ok = samples.filter((sample) => sample.code === 0 && sample.mbps > 0)
    const avg = ok.length === 0 ? 0 : ok.reduce((sum, sample) => sum + sample.mbps, 0) / ok.length
    return {
      samples: samples.length,
      avgMbps: Math.round(avg * 10) / 10,
      lastCode: samples[0]?.code ?? null,
      lastConnections: samples[0]?.connections ?? null,
    }
  }

  // -------------------------------------------------------------- snapshots

  /** One job as the browser/tools see it: stored facts plus live engine numbers. */
  view(job) {
    const effective = this.effectiveFor(job)
    let progress = null
    if (job.state === 'running') {
      const engineState = this.engine.progressOf(job)
      if (engineState !== null) {
        progress = {
          done: engineState.done,
          total: engineState.total,
          pct: engineState.pct,
          speed: engineState.speed,
          etaSec: engineState.etaSec,
          usesProxy: engineState.usesProxy,
          ageSec: engineState.ageSec,
        }
        job.phase = engineState.phase || job.phase
      }
    }
    return {
      id: job.id,
      label: job.label,
      url: job.url,
      outFile: job.outFile,
      source: job.source,
      state: job.state,
      phase: job.phase ?? '',
      attempt: job.attempt,
      maxAttempts: effective.maxAttempts,
      priority: job.priority,
      singleShot: job.spec?.singleShot === true,
      strategy: effective.strategyName,
      connections: effective.connections,
      proxyMode: effective.proxyMode,
      progress,
      pid: job.pid ?? null,
      exitCode: job.exitCode ?? null,
      reason: job.reason ?? null,
      error: job.error ?? null,
      bytes: Number.isFinite(job.bytes) ? job.bytes : null,
      createdAt: job.createdAt,
      startedAt: job.startedAt ?? null,
      endedAt: job.endedAt ?? null,
      localIso: localIso(),
    }
  }

  /** Everything the sidebar and the tools read in one call. */
  snapshot() {
    const cfg = this.readConfig()
    const jobs = this.store.list().map((job) => this.view(job))
    const running = jobs.filter((job) => job.state === 'running')
    const active = running.length > 0
      ? running.slice().sort((a, b) => num(a.progress?.pct, 0) - num(b.progress?.pct, 0))[0]
      : null
    const cfgOut = {
      saveDir: cfg.saveDir,
      maxConcurrent: cfg.maxConcurrent,
      proxyMode: cfg.proxyMode,
      proxyUrl: cfg.proxyUrl,
      slowThresholdKbps: cfg.slowThresholdKbps,
      slowGraceSec: cfg.slowGraceSec,
      historyDays: cfg.historyDays,
      chime: cfg.chime,
      connections: cfg.connections,
      engine: cfg.engine,
      chunkMb: cfg.chunkMb,
    }
    // The idle footer shows "下载管理 · <when the last job ended>", so the
    // newest terminal job travels with every snapshot.
    const finished = jobs
      .filter((job) => typeof job.endedAt === 'string' && job.endedAt !== ''
        && job.state !== 'queued' && job.state !== 'running')
      .sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt))
    const last = finished.length === 0
      ? null
      : {
          id: finished[0].id,
          label: finished[0].label,
          state: finished[0].state,
          endedAt: finished[0].endedAt,
          bytes: finished[0].bytes ?? null,
        }
    return {
      ok: true,
      version: 3,
      now: localIso(),
      active: active !== null,
      job: active,
      jobs,
      last,
      counts: {
        queued: jobs.filter((job) => job.state === 'queued').length,
        running: running.length,
        done: jobs.filter((job) => job.state === 'done').length,
        failed: jobs.filter((job) => job.state === 'failed').length,
        canceled: jobs.filter((job) => job.state === 'canceled').length,
      },
      reservations: this.reservations.size,
      config: cfgOut,
      strategies: (() => {
        const table = this.strategiesTable()
        return {
          default: table.default,
          hosts: table.hosts.map((entry) => ({
            ...entry,
            stats: this.statsFor(entry.match),
          })),
          file: table.file,
        }
      })(),
    }
  }

  dispose() {
    this.engine.killAll()
  }
}
