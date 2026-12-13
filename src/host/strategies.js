// Per-domain download strategies.
//
// "How many connections" is a property of the site, not of the tool: EX/H@H
// refuses more than ~4–6 parallel ranges, ordinary mirrors saturate at 16, and
// one-shot archive links must never change route mid-download. The table lives
// in `strategies.json` beside the queue so it can be edited from the settings
// page (or by hand) without touching the plugin.

import path from 'node:path'
import { clamp, hostnameOf, num, readJson, writeJsonAtomic } from './util.js'

const LIMITS = {
  connections: [1, 32],
  minConnections: [1, 16],
  slowThresholdKbps: [0, 10_000],
  slowGraceSec: [0, 600],
  maxAttempts: [1, 5],
  maxMinutes: [0, 600],
}

/** The shipped table: a conservative default plus the verified EX special case. */
export const DEFAULT_STRATEGIES = {
  version: 1,
  default: {
    label: '默认',
    connections: 16,
    minConnections: 2,
    proxy: 'auto',
    slowThresholdKbps: 50,
    slowGraceSec: 30,
    maxAttempts: 3,
    maxMinutes: 60,
  },
  hosts: [
    {
      match: 'hath.network',
      label: 'EX / H@H',
      requiresReservation: true,
      connections: 10,
      minConnections: 2,
      proxy: 'fixed',
      slowThresholdKbps: 200,
      slowGraceSec: 90,
      maxAttempts: 1,
      maxMinutes: 0,
      referer: 'https://exhentai.org/',
      note: '实测 10 连接最优（5→10 约 +25%，16 无收益）；一次性链接，失败不重下、不换节点',
    },
    {
      match: 'exhentai.org',
      label: 'EX 画廊',
      requiresReservation: true,
      connections: 10,
      minConnections: 2,
      proxy: 'fixed',
      slowThresholdKbps: 200,
      slowGraceSec: 90,
      maxAttempts: 1,
      maxMinutes: 0,
      referer: 'https://exhentai.org/',
      note: '同上；归档链接按 IP 计费',
    },
    {
      match: 'downloadmirror.intel.com',
      label: 'Intel 镜像',
      connections: 16,
      minConnections: 2,
      proxy: 'auto',
      note: '支持 Range，多连接可跑满',
    },
  ],
}

const PROXY_MODES = new Set(['auto', 'direct', 'fixed'])

function clampNumber(value, [min, max], fallback) {
  const parsed = num(value, fallback)
  return Math.round(clamp(parsed, min, max))
}

/** Fill a partial entry with the default strategy and clamp every number. */
function normalizeEntry(entry, fallback) {
  const source = entry !== null && typeof entry === 'object' ? entry : {}
  const base = { ...DEFAULT_STRATEGIES.default, ...fallback }
  const out = {
    label: typeof source.label === 'string' && source.label !== '' ? source.label : base.label,
    connections: clampNumber(source.connections ?? base.connections, LIMITS.connections, 16),
    minConnections: clampNumber(source.minConnections ?? base.minConnections, LIMITS.minConnections, 2),
    proxy: PROXY_MODES.has(source.proxy) ? source.proxy : base.proxy,
    slowThresholdKbps: clampNumber(
      source.slowThresholdKbps ?? base.slowThresholdKbps,
      LIMITS.slowThresholdKbps,
      50,
    ),
    slowGraceSec: clampNumber(source.slowGraceSec ?? base.slowGraceSec, LIMITS.slowGraceSec, 30),
    maxAttempts: clampNumber(source.maxAttempts ?? base.maxAttempts, LIMITS.maxAttempts, 3),
    maxMinutes: clampNumber(source.maxMinutes ?? base.maxMinutes, LIMITS.maxMinutes, 60),
    referer: typeof source.referer === 'string' ? source.referer : (base.referer ?? ''),
    note: typeof source.note === 'string' ? source.note : '',
    requiresReservation: source.requiresReservation === true,
  }
  // A site strategy is stricter than the default by construction: never let a
  // partial edit silently raise connections above what the default allows.
  out.minConnections = Math.min(out.minConnections, out.connections)
  return out
}

/**
 * Read `strategies.json`, filling anything missing with the shipped table so a
 * half-written or hand-edited file still yields a usable strategy.
 */
export function loadStrategies(dir) {
  const file = path.join(dir, 'strategies.json')
  const raw = readJson(file, null)
  const table = raw !== null && typeof raw === 'object' ? raw : {}
  const hostsRaw = Array.isArray(table.hosts) ? table.hosts : DEFAULT_STRATEGIES.hosts
  const shipped = new Map(DEFAULT_STRATEGIES.hosts.map((entry) => [entry.match, entry]))
  const hosts = []
  for (const entry of hostsRaw) {
    if (entry === null || typeof entry !== 'object') continue
    const match = typeof entry.match === 'string' ? entry.match.trim().toLowerCase() : ''
    if (match === '') continue
    const normalized = normalizeEntry(entry, DEFAULT_STRATEGIES.default)
    // A table written before this field existed inherits the shipped value for
    // the same host, so an upgrade cannot silently drop the one-time-link rule.
    if (!('requiresReservation' in entry) && shipped.get(match)?.requiresReservation === true) {
      normalized.requiresReservation = true
    }
    hosts.push({ match, ...normalized })
  }
  return {
    version: 1,
    default: normalizeEntry(table.default ?? {}, DEFAULT_STRATEGIES.default),
    hosts: hosts.length > 0 ? hosts : DEFAULT_STRATEGIES.hosts.map((entry) => ({ ...entry })),
    file,
  }
}

/** Persist a validated table; throws a readable error for a bad host entry. */
export function saveStrategies(dir, incoming) {
  if (incoming === null || typeof incoming !== 'object') {
    throw new Error('strategies 必须是对象')
  }
  const hostsRaw = Array.isArray(incoming.hosts) ? incoming.hosts : []
  const hosts = []
  const seen = new Set()
  for (const entry of hostsRaw) {
    const match = typeof entry?.match === 'string' ? entry.match.trim().toLowerCase() : ''
    if (match === '' || !/^[a-z0-9.-]+$/.test(match)) {
      throw new Error(`域名不合法：${JSON.stringify(entry?.match ?? null)}`)
    }
    if (seen.has(match)) throw new Error(`域名重复：${match}`)
    seen.add(match)
    hosts.push({ match, ...normalizeEntry(entry, DEFAULT_STRATEGIES.default) })
  }
  const table = {
    version: 1,
    default: normalizeEntry(incoming.default ?? {}, DEFAULT_STRATEGIES.default),
    hosts,
  }
  writeJsonAtomic(path.join(dir, 'strategies.json'), table)
  return table
}

/**
 * Longest suffix wins (`a.b.hath.network` matches `hath.network`), then the
 * default. Returns the merged, ready-to-run parameters plus which rule matched.
 */
export function matchStrategy(table, url) {
  const host = hostnameOf(url)
  let best = null
  for (const entry of table.hosts) {
    if (host === entry.match || host.endsWith(`.${entry.match}`)) {
      if (best === null || entry.match.length > best.match.length) best = entry
    }
  }
  const base = table.default
  if (best === null) {
    return { name: 'default', host, ...base }
  }
  return { name: best.match, host, ...base, ...best }
}
