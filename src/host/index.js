// dsh-magikarp-download — Host half.
//
// Owns the download queue: each attempt runs the in-process chunk engine by
// default (fastdl.ps1 with one private state file is the fallback), keeps the
// lifecycle in `jobs.json`, applies a per-domain strategy, serves the snapshot
// to the browser, and exposes tools so an agent can queue a download instead of
// shelling out.
//
// It never reads or writes the retired `downloads\current.json`: the queue is
// the only source of truth, and one snapshot file per job replaces it.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'

import { Engine } from './engine.js'
import { JobStore } from './store.js'
import { Downloads } from './service.js'
import { createHandler, ROUTE } from './routes.js'
import { registerTools } from './tools.js'
import { DEFAULT_STRATEGIES, loadStrategies, saveStrategies } from './strategies.js'
import { clamp, ensureDir, localIso, num, writeJsonAtomic } from './util.js'

const VERSION = '3.0.3'

function localRoot() {
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local')
  return path.join(local, 'dsh')
}

function defaultSaveDir() {
  return path.join(os.homedir(), 'Downloads')
}

const ARTIFACTS_DIR = path.join(localRoot(), 'artifacts')

export const Config = z.object({
  saveDir: z.string()
    .default(defaultSaveDir())
    .description('默认保存目录（绝对路径）')
    .volatile(),
  connections: z.number()
    .min(1)
    .max(32)
    .step(1)
    .default(16)
    .description('默认每任务连接数（域名策略优先）')
    .volatile(),
  maxConcurrent: z.number()
    .min(1)
    .max(16)
    .step(1)
    .default(8)
    .description('同时下载的任务数（1–16，默认 8）')
    .volatile(),
  proxyMode: z.string()
    .default('auto')
    .description('代理模式：auto / direct / fixed')
    .volatile(),
  proxyUrl: z.string()
    .default('http://127.0.0.1:7890')
    .description('fixed/auto 使用的代理地址')
    .volatile(),
  slowThresholdKbps: z.number()
    .min(0)
    .max(10_000)
    .step(1)
    .default(50)
    .description('慢速看门阈值 KB/s，0 = 关闭')
    .volatile(),
  slowGraceSec: z.number()
    .min(0)
    .max(600)
    .step(1)
    .default(30)
    .description('慢速持续多少秒后中止')
    .volatile(),
  historyDays: z.number()
    .min(0)
    .max(365)
    .step(1)
    .default(3)
    .description('已结束任务保留天数')
    .volatile(),
  engine: z.string()
    .default('chunk')
    .description('下载引擎：chunk（动态分块，默认）/ fastdl（回退）')
    .volatile(),
  chunkMb: z.number()
    .min(1)
    .max(64)
    .step(1)
    .default(8)
    .description('分块大小 MB（chunk 引擎）')
    .volatile(),
  chime: z.boolean()
    .default(false)
    .description('下载完成时播放提示音（复用 dsh-turn-chime）')
    .volatile(),
})

export const inject = ['webServer', 'tools']

function readValue(config, name, fallback) {
  const reference = config?.[name]
  const value = reference !== null && typeof reference === 'object' && typeof reference.get === 'function'
    ? reference.get()
    : reference
  return value === undefined || value === null ? fallback : value
}

const PROXY_MODES = new Set(['auto', 'direct', 'fixed'])

export function apply(ctx, config = {}) {
  const settings = () => {
    const rawProxyMode = String(readValue(config, 'proxyMode', 'auto')).trim()
    const proxyMode = PROXY_MODES.has(rawProxyMode) ? rawProxyMode : 'auto'
    const rawSaveDir = String(readValue(config, 'saveDir', defaultSaveDir())).trim()
    const saveDir = rawSaveDir !== '' && path.isAbsolute(rawSaveDir)
      ? path.normalize(rawSaveDir)
      : defaultSaveDir()
    return {
      saveDir,
      connections: Math.round(clamp(num(readValue(config, 'connections', 16), 16), 1, 32)),
      maxConcurrent: Math.round(clamp(num(readValue(config, 'maxConcurrent', 8), 8), 1, 16)),
      proxyMode,
      proxyUrl: String(readValue(config, 'proxyUrl', 'http://127.0.0.1:7890')),
      slowThresholdKbps: Math.round(clamp(num(readValue(config, 'slowThresholdKbps', 50), 50), 0, 10_000)),
      slowGraceSec: Math.round(clamp(num(readValue(config, 'slowGraceSec', 30), 30), 0, 600)),
      historyDays: Math.round(clamp(num(readValue(config, 'historyDays', 3), 3), 0, 365)),
      engine: String(readValue(config, 'engine', 'chunk')) === 'fastdl' ? 'fastdl' : 'chunk',
      chunkMb: Math.round(clamp(num(readValue(config, 'chunkMb', 8), 8), 1, 64)),
      chime: readValue(config, 'chime', false) === true,
    }
  }

  const stateDir = path.join(localRoot(), 'dsh-magikarp-download')
  const logsDir = path.join(stateDir, 'logs')
  const jobsDir = path.join(stateDir, 'jobs')
  ensureDir(stateDir)
  ensureDir(logsDir)
  ensureDir(jobsDir)

  // Artifact-cleanup contract: register the two long-lived directories once per
  // activation; a failed write must never stop the queue.
  const registerArtifacts = () => {
    const record = (target, kind, selfCleaning) => ({
      path: target,
      kind,
      skill: 'dsh-magikarp-download',
      createdAt: localIso(),
      expiry: 'manual',
      delete: 'review',
      selfCleaning,
    })
    try {
      ensureDir(ARTIFACTS_DIR)
      const lines = [
        record(stateDir, 'state', false),
        record(logsDir, 'log', true),
      ].map((entry) => JSON.stringify(entry)).join('\n')
      fs.appendFileSync(path.join(ARTIFACTS_DIR, 'dsh-magikarp-download.jsonl'), `${lines}\n`, 'utf8')
    } catch (error) {
      ctx.logger?.warn?.(`dsh-magikarp-download: 无法登记产物：${error?.message ?? String(error)}`)
    }
  }
  registerArtifacts()

  // Ship the default strategy table on first run so the file is discoverable
  // and editable; never overwrite an existing one.
  const strategiesFile = path.join(stateDir, 'strategies.json')
  if (!fs.existsSync(strategiesFile)) {
    try {
      saveStrategies(stateDir, DEFAULT_STRATEGIES)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-magikarp-download: 写默认域名策略失败：${error?.message ?? String(error)}`)
    }
  }

  // fastdl writes its parts into `%TEMP%\fastdl-<id>` and only removes that
  // directory on a normal finish; a cancelled or killed job leaves it behind.
  // Sweep scratch older than a day so cancellations cannot pile up forever.
  const cleanStaleParts = (maxAgeHours = 24) => {
    const tmp = os.tmpdir()
    const cutoff = Date.now() - maxAgeHours * 60 * 60 * 1000
    let removed = 0
    let freed = 0
    try {
      for (const entry of fs.readdirSync(tmp, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('fastdl-')) continue
        const target = path.join(tmp, entry.name)
        try {
          const stat = fs.statSync(target)
          if (stat.mtimeMs >= cutoff) continue
          freed += fs.readdirSync(target).reduce((sum, name) => {
            try {
              return sum + fs.statSync(path.join(target, name)).size
            } catch {
              return sum
            }
          }, 0)
          fs.rmSync(target, { recursive: true, force: true })
          removed += 1
        } catch {
          /* a locked directory is retried on the next start */
        }
      }
    } catch {
      /* no TEMP, nothing to sweep */
    }
    if (removed > 0) {
      ctx.logger?.info?.(`dsh-magikarp-download: 清理 ${removed} 个过期分片目录（${Math.round(freed / 1024 / 1024)} MB）`)
    }
  }
  cleanStaleParts()

  const log = (message) => ctx.logger?.info?.(message)
  const engine = new Engine({ logsDir, jobsDir, tempDir: path.join(os.tmpdir(), 'dsh-magikarp-download'), log })
  const store = new JobStore(stateDir)
  const service = new Downloads({
    store,
    engine,
    dirs: { state: stateDir, logs: logsDir, jobs: jobsDir },
    readConfig: settings,
    loadStrategies: () => loadStrategies(stateDir),
    log,
  })

  const saveConfig = async (patch) => {
    const editor = ctx.get('configEditor')
    if (editor === undefined || typeof editor.edit !== 'function') {
      throw new Error('配置服务不可用')
    }
    const entry = ctx.fiber?.entry
    if (entry === undefined || entry === null) throw new Error('找不到插件配置项')
    const allowed = {
      saveDir: (value) => {
        const text = String(value ?? '').trim()
        if (text === '' || !path.isAbsolute(text)) throw new Error('保存目录必须是绝对路径')
        ensureDir(text)
        return path.normalize(text)
      },
      connections: (value) => Math.round(clamp(num(value, 16), 1, 32)),
      maxConcurrent: (value) => Math.round(clamp(num(value, 8), 1, 16)),
      proxyMode: (value) => (PROXY_MODES.has(String(value)) ? String(value) : 'auto'),
      proxyUrl: (value) => String(value ?? '').trim() || 'http://127.0.0.1:7890',
      slowThresholdKbps: (value) => Math.round(clamp(num(value, 50), 0, 10_000)),
      slowGraceSec: (value) => Math.round(clamp(num(value, 30), 0, 600)),
      historyDays: (value) => Math.round(clamp(num(value, 3), 0, 365)),
      engine: (value) => (String(value) === 'fastdl' ? 'fastdl' : 'chunk'),
      chunkMb: (value) => Math.round(clamp(num(value, 8), 1, 64)),
      chime: (value) => value === true || value === 'true',
    }
    const next = {}
    for (const [key, normalize] of Object.entries(allowed)) {
      if (patch !== null && typeof patch === 'object' && key in patch) next[key] = normalize(patch[key])
    }
    if (Object.keys(next).length === 0) throw new Error('没有可写入的字段')
    await editor.edit(entry, (current) => ({ ...current, ...next }))
    return settings()
  }

  const handler = createHandler({
    service,
    saveConfig,
    saveStrategies: (table) => saveStrategies(stateDir, table),
    logsDir,
  })

  const webServer = ctx.get('webServer')
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    ctx.logger?.error?.('dsh-magikarp-download: ctx.webServer 不可用，路由未注册')
  }

  let disposeRoute = null
  if (webServer !== undefined && webServer !== null && typeof webServer.register === 'function') {
    try {
      // DSH 0.2.2-rc.2+ requires authentication on WebServer routes by default.
      // This API is loopback-only and already checks `remoteAddress` on writes,
      // so keep the pre-upgrade anonymous contract for local scripts.
      disposeRoute = webServer.register({
        kind: 'prefix',
        path: ROUTE,
        handler,
        auth: 'anonymous',
      })
      log(`dsh-magikarp-download: serving ${ROUTE} (${stateDir})`)
      // External scripts (skills, .bat launchers) cannot read the runtime
      // context, and the Web port changes on every restart: publish the current
      // origin once per activation so they can find the queue without guessing.
      const origin = typeof webServer.getOrigin === 'function' ? webServer.getOrigin() : null
      if (typeof origin === 'string' && origin !== '') {
        writeJsonAtomic(path.join(stateDir, 'endpoint.json'), {
          origin,
          route: ROUTE,
          pid: process.pid,
          updated: localIso(),
        })
      }
    } catch (error) {
      ctx.logger?.error?.(`dsh-magikarp-download: 注册 ${ROUTE} 失败：${error?.message ?? String(error)}`)
    }
  }

  const disposeTools = registerTools(ctx, service, logsDir)

  // History retention: prune on start and hourly, plus after every submit.
  const pruneAll = () => {
    try {
      service.prune(settings().historyDays)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-magikarp-download: 清理历史失败：${error?.message ?? String(error)}`)
    }
  }
  pruneAll()
  const pruneTimer = setInterval(pruneAll, 60 * 60 * 1000)
  if (typeof pruneTimer.unref === 'function') pruneTimer.unref()

  ctx.logger?.info?.(`dsh-magikarp-download v${VERSION}: queue ready (${store.list().length} job(s) on disk)`)

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      clearInterval(pruneTimer)
      try {
        disposeTools?.()
      } catch {
        /* registry unwinding */
      }
      try {
        service.dispose()
      } catch {
        /* engine already gone */
      }
      try {
        disposeRoute?.()
      } catch {
        /* web server unwinding */
      }
    })
  }
}
