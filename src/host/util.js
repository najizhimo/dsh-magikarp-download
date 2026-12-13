// Small helpers shared by the Host halves: atomic JSON writes, timestamps,
// byte/ETA formatting and path sanitising. No I/O beyond the quoted file.

import fs from 'node:fs'
import path from 'node:path'

/** Local ISO 8601 with offset, matching the registry's +08:00 records. */
export function localIso(date = new Date()) {
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const pad = (value) => String(Math.floor(Math.abs(value))).padStart(2, '0')
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return `${local.toISOString().slice(0, 19)}${sign}${pad(offset / 60)}:${pad(offset % 60)}`
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Write JSON through a temp file and rename, so a reader never observes half a
 * document and a crash cannot truncate the previous one.
 */
export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

export function readJson(file, fallback) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(text)
    return parsed === null ? fallback : parsed
  } catch {
    return fallback
  }
}

export function fileSize(file) {
  try {
    return fs.statSync(file).size
  } catch {
    return null
  }
}

export function num(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/** `45.2` for a progress value; never NaN, never above 100. */
export function pctOf(done, total) {
  if (!(total > 0)) return 0
  return Math.round(clamp((done * 100) / total, 0, 100) * 10) / 10
}

/** Server-side file name -> a name Windows accepts, capped at 180 chars. */
export function sanitizeName(name, fallback) {
  let value = String(name ?? '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  if (value === '') value = fallback
  return value.slice(0, 180)
}

/** `j_20261128_1305_a1b2c3` — readable in logs, unique enough for a queue. */
export function newJobId(now = new Date()) {
  const stamp = localIso(now).replace(/[-:T+]/g, '').slice(0, 14)
  const random = Math.random().toString(16).slice(2, 8)
  return `j_${stamp}_${random}`
}

/** Only http(s) is a download; anything else is a mistake worth rejecting. */
export function isHttpUrl(value) {
  try {
    const url = new URL(String(value))
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

export function hostnameOf(value) {
  try {
    return new URL(String(value)).hostname.toLowerCase()
  } catch {
    return ''
  }
}
