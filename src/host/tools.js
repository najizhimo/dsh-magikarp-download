// Model-facing tools. Registered on `ctx.tools` so an agent can queue a
// download without shelling out to fastdl.ps1, and so skills can hand a
// one-time link to the plugin right after reserving a slot.
//
// Definitions are canonical JSON Schema (name/description/parameters/output/
// execute) so the package needs no dependency on the internal tool SDK. A
// registration failure is written to `logs/plugin.log` — a tool that silently
// never appears is indistinguishable from a tool that was never written.

import fs from 'node:fs'
import path from 'node:path'
import { num } from './util.js'

const TEXT = (text) => [{ type: 'text', text }]

function describeJob(job) {
  if (job === null || job === undefined) return '任务不存在'
  const progress = job.progress ?? {}
  const parts = [`${job.label}`, `[${job.state}${job.phase === '' ? '' : `/${job.phase}`}]`]
  if (Number.isFinite(progress.pct) && progress.pct > 0) parts.push(`${progress.pct.toFixed(1)}%`)
  if (Number.isFinite(progress.done) && progress.done > 0) parts.push(`${progress.done} B`)
  if (Number.isFinite(progress.speed) && progress.speed > 0) {
    parts.push(`${(progress.speed / 1024 / 1024).toFixed(1)} MB/s`)
  }
  if (Number.isFinite(progress.etaSec) && progress.etaSec >= 0) parts.push(`剩 ${progress.etaSec}s`)
  if (job.reason) parts.push(`原因 ${job.reason}`)
  if (job.outFile) parts.push(`→ ${job.outFile}`)
  return parts.join('  ')
}

const JOB_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'label', 'state', 'text'],
  properties: {
    id: { type: 'string' },
    label: { type: 'string' },
    state: { type: 'string' },
    phase: { type: 'string' },
    pct: { type: 'number' },
    speedBps: { type: 'number' },
    etaSec: { type: 'number' },
    outFile: { type: 'string' },
    reason: { type: 'string' },
    text: { type: 'string' },
  },
}

function jobValue(job) {
  return {
    id: job.id,
    label: job.label,
    state: job.state,
    phase: job.phase ?? '',
    pct: num(job.progress?.pct, 0),
    speedBps: num(job.progress?.speed, 0),
    etaSec: num(job.progress?.etaSec, -1),
    outFile: job.outFile ?? '',
    reason: job.reason ?? '',
    text: describeJob(job),
  }
}

const STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['active', 'jobs', 'text'],
  properties: {
    active: { type: 'boolean' },
    jobs: { type: 'array', items: JOB_SCHEMA },
    text: { type: 'string' },
  },
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function registerTools(ctx, service, logsDir) {
  const diagnostics = (message) => {
    try {
      if (typeof logsDir === 'string' && logsDir !== '') {
        fs.mkdirSync(logsDir, { recursive: true })
        fs.appendFileSync(path.join(logsDir, 'plugin.log'), `${new Date().toISOString()} ${message}\n`, 'utf8')
      }
    } catch {
      /* diagnostics are best effort */
    }
    ctx.logger?.warn?.(`dsh-magikarp-download: ${message}`)
  }

  const tools = ctx.get('tools')
  if (tools === undefined || tools === null || typeof tools.register !== 'function') {
    diagnostics('tools 服务不可用，未注册 download_* 工具')
    return () => {}
  }

  const disposers = []
  const define = (definition) => {
    try {
      const dispose = tools.register(definition)
      disposers.push(typeof dispose === 'function' ? dispose : () => {})
    } catch (error) {
      diagnostics(`注册工具 ${definition.name} 失败：${error?.message ?? String(error)}`)
    }
  }

  define({
    name: 'download_submit',
    description: 'Queue an HTTP(S) download. The plugin runs it with the per-domain strategy (connections, proxy, watchdog), tracks progress in the sidebar, and can be cancelled. Returns the job once queued; pass wait:true to block until it finishes.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'http(s) URL to download.' },
        outFile: { type: 'string', description: 'Absolute destination file. Defaults to the configured save directory plus the URL file name.' },
        label: { type: 'string', description: 'Short display name in the queue.' },
        connections: { type: 'number', description: 'Parallel ranges for this job only; defaults to the domain strategy.' },
        proxy: { type: 'string', enum: ['auto', 'direct', 'fixed'], description: 'How to reach the host; defaults to the domain strategy.' },
        cookie: { type: 'string', description: 'Cookie header value, if the host requires one.' },
        userAgent: { type: 'string', description: 'User-Agent header value.' },
        referer: { type: 'string', description: 'Referer header value.' },
        sha256: { type: 'string', description: 'Expected SHA-256; a mismatch fails the job.' },
        expectBytes: { type: 'number', description: 'Expected size in bytes; a mismatch fails the job.' },
        singleShot: { type: 'boolean', description: 'One-time link: never retry, never change route.' },
        maxMinutes: { type: 'number', description: 'Abort this attempt after N minutes; 0 = no overall limit (each chunk still has a 30-minute cap).' },
        reservation: { type: 'string', description: 'Token from download_acquire; guarantees an immediate start.' },
        wait: { type: 'boolean', description: 'Block until the job reaches a terminal state.' },
        timeoutSec: { type: 'number', description: 'With wait:true, give up waiting after N seconds (the download keeps running).' },
      },
    },
    output: { schema: JOB_SCHEMA, render: (_args, value) => TEXT(value.text) },
    async execute(args) {
      const job = service.submit(args, { source: 'tool' })
      let view = service.view(job)
      if (args.wait !== true) return jobValue(view)

      const deadline = Date.now() + Math.max(1, num(args.timeoutSec, 900)) * 1000
      while (Date.now() < deadline) {
        await sleep(1000)
        const current = service.store.get(job.id)
        if (current === null) break
        view = service.view(current)
        if (!['queued', 'running'].includes(view.state)) break
      }
      return jobValue(view)
    },
  })

  define({
    name: 'download_status',
    description: 'Report queued, running and recently finished downloads. Pass jobId for one job, omit it for the whole queue.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        jobId: { type: 'string', description: 'Exact job id.' },
        includeFinished: { type: 'boolean', description: 'Include finished jobs (default true).' },
      },
    },
    output: { schema: STATUS_SCHEMA, render: (_args, value) => TEXT(value.text) },
    async execute(args) {
      const snapshot = service.snapshot()
      let jobs = snapshot.jobs
      if (typeof args.jobId === 'string' && args.jobId !== '') {
        jobs = jobs.filter((job) => job.id === args.jobId)
        if (jobs.length === 0) return { active: false, jobs: [], text: `没有任务 ${args.jobId}` }
      } else if (args.includeFinished === false) {
        jobs = jobs.filter((job) => job.state === 'queued' || job.state === 'running')
      }
      const text = jobs.length === 0
        ? '当前没有下载任务'
        : jobs.map((job) => describeJob(job)).join('\n')
      return { active: snapshot.active, jobs: jobs.map(jobValue), text }
    },
  })

  define({
    name: 'download_cancel',
    description: 'Cancel a queued or running download. The process tree is killed and the partial file is left on disk.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'Job id from download_submit or download_status.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'text'],
        properties: {
          ok: { type: 'boolean' },
          state: { type: 'string' },
          text: { type: 'string' },
        },
      },
      render: (_args, value) => TEXT(value.text),
    },
    async execute(args) {
      const result = service.cancel(args.jobId)
      return {
        ok: result.ok === true,
        state: result.state ?? '',
        text: result.ok === true ? `已取消 ${args.jobId}` : `取消失败：${result.error ?? '未知原因'}`,
      }
    },
  })

  define({
    name: 'download_acquire',
    description: 'Reserve an immediate-execution slot before extracting a one-time download link. Returns granted:false when the queue is full; retry shortly. The token must be used within ttlSec or it expires.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        strategy: { type: 'string', description: 'Strategy name this slot is for (e.g. a host suffix).' },
        note: { type: 'string', description: 'What the slot is for; shown in logs.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['granted', 'text'],
        properties: {
          granted: { type: 'boolean' },
          token: { type: 'string' },
          ttlSec: { type: 'number' },
          running: { type: 'number' },
          capacity: { type: 'number' },
          text: { type: 'string' },
        },
      },
      render: (_args, value) => TEXT(value.text),
    },
    async execute(args) {
      const result = service.acquire(args)
      return {
        granted: result.granted === true,
        token: result.token ?? '',
        ttlSec: result.ttlSec ?? 0,
        running: num(result.running, service.store.running().length),
        capacity: num(result.capacity, 0),
        text: result.granted === true
          ? `已占位 ${result.token}（${result.ttlSec}s 内有效）`
          : `队列已满（${result.running}/${result.capacity} 运行中），稍后再试`,
      }
    },
  })

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* the registry may already be unwinding */
      }
    }
  }
}
