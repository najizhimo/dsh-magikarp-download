// Chunked download engine: curl carries the bytes, this module owns the plan.
//
// Why not fastdl's fixed equal ranges: a 5-way split of a 600 MB archive gives
// each peer a 120 MB slice, so the slowest peer holds a 120 MB tail all by
// itself and the transfer ends at that peer's speed (2026-11-28: EX galleries
// fell from 5–13 MB/s to 0.1–0.3 MB/s in the last few percent).
//
// Here the file is cut into many small chunks (default 8 MB); every worker pulls
// the next unclaimed chunk, so a slow connection only costs one chunk. Same curl
// binary, same proxy/header flags, same one-shot-link semantics (a retry asks for
// that range again; it never re-downloads the whole file).

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, fileSize, num, pctOf } from './util.js'

const CURL = 'C:\\Windows\\System32\\curl.exe'
const WINDOW_MS = 5000
const TICK_MS = 500

export function quoteArgs(args) {
  return args.map((value) => (/\s/.test(value) ? `"${value}"` : value)).join(' ')
}

/** Shared proxy/auth flags; `extra` appends the per-request part. */
function curlArgs(job, effective, extra) {
  const spec = job.spec ?? {}
  const args = ['-s', '-L', '--connect-timeout', '30']
  if (effective.proxyMode !== 'direct') args.push('-x', effective.proxyUrl)
  if (typeof spec.cookie === 'string' && spec.cookie !== '') args.push('-H', `Cookie: ${spec.cookie}`)
  const ua = typeof spec.userAgent === 'string' && spec.userAgent !== ''
    ? spec.userAgent
    : (typeof effective.userAgent === 'string' ? effective.userAgent : '')
  if (ua !== '') args.push('-A', ua)
  const referer = typeof spec.referer === 'string' && spec.referer !== ''
    ? spec.referer
    : (typeof effective.referer === 'string' ? effective.referer : '')
  if (referer !== '') args.push('-e', referer)
  return [...args, ...extra]
}

/**
 * HEAD through curl: exact size and server-side name without touching the body.
 * A one-time link survives HEAD (fastdl relies on the same property).
 *
 * Async on purpose: spawnSync would block the Host event loop (and any server
 * running beside it in the same process) for up to the timeout.
 */
export function probe(job, effective, log) {
  const args = curlArgs(job, effective, [
    '-I',
    '--max-time', '40',
    '-o', process.platform === 'win32' ? 'NUL' : '/dev/null',
    '-w', '%{header_json}',
    job.url,
  ])
  return new Promise((resolve) => {
    let stdout = ''
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const child = spawn(CURL, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout?.on('data', (data) => {
      stdout += String(data)
      if (stdout.length > 64 * 1024) stdout = stdout.slice(-64 * 1024)
    })
    child.on('error', (error) => {
      log?.(`probe: spawn 失败 ${error?.message ?? String(error)}`)
      done({ total: 0, name: '' })
    })
    child.on('exit', () => {
      const raw = stdout.trim()
      let header = null
      try {
        header = JSON.parse(raw)
      } catch {
        log?.(`probe: 无法解析响应头（${raw.slice(0, 120)}）`)
        done({ total: 0, name: '' })
        return
      }
      const length = header['content-length']
      const disposition = header['content-disposition']
      const total = Number.parseInt(String(Array.isArray(length) ? length[0] : length ?? '0'), 10)
      const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(String(Array.isArray(disposition) ? disposition[0] : disposition ?? ''))
      done({
        total: Number.isFinite(total) && total > 0 ? total : 0,
        name: match === null ? '' : match[1].trim(),
      })
    })
  })
}

function sha256Of(file) {
  const hash = createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(1024 * 1024)
    let read = 0
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read))
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

/**
 * One attempt with dynamic chunks.
 *
 * `control` is the shared cancellation record owned by the Engine: it flips
 * `control.canceled` when the user cancels, and this module flips
 * `control.slow` when the watchdog fires.
 *
 * Resolves `{ code, bytes, reason }` with the same code map as fastdl:
 * 0 ok · 2 chunks incomplete · 3 size mismatch · 4 sha mismatch · 5 slow.
 */
export async function runChunked(job, effective, { tempRoot, logFile, control, live }) {
  const total = Math.max(0, Math.trunc(num(effective.totalBytes, 0)))
  const chunkBytes = Math.max(1, Math.trunc(num(effective.chunkMb, 8))) * 1024 * 1024
  const workers = Math.max(1, Math.min(16, Math.trunc(num(effective.connections, 5))))
  const retries = Math.max(0, Math.trunc(num(effective.partRetries, 3)))
  // maxMinutes <= 0 表示不限时；单块仍给 30 分钟兜底，防止某块彻底卡死。
  const perChunkTimeout = num(effective.maxMinutes, 60) > 0 ? Math.max(60, Math.round(num(effective.maxMinutes, 60) * 60)) : 1800
  const workDir = path.join(tempRoot, `${job.id}.attempt${job.attempt}`)
  ensureDir(workDir)

  const out = fs.createWriteStream(logFile, { flags: 'a' })
  const log = (message) => {
    try {
      out.write(`${new Date().toISOString()} ${message}\n`)
    } catch {
      /* logging must never break the transfer */
    }
  }

  if (total <= 0) {
    log('chunked: 服务器未给 content-length，改用单段下载')
    const code = await runSingle(job, effective, perChunkTimeout, log)
    out.end()
    return code === 0
      ? { code: 0, bytes: fileSize(job.outFile), reason: null }
      : { code: 2, bytes: null, reason: `single-stream exit ${code}` }
  }

  const plan = []
  for (let start = 0; start < total; start += chunkBytes) {
    plan.push({ index: plan.length, start, end: Math.min(start + chunkBytes, total) - 1, done: false })
  }
  const parts = new Map(plan.map((chunk) => [chunk.index, path.join(workDir, `part${String(chunk.index).padStart(5, '0')}.bin`)]))
  log(`chunked: total=${total} chunk=${chunkBytes} chunks=${plan.length} workers=${workers} retries=${retries}`)

  let completedBytes = 0
  let nextIndex = 0
  let failure = null
  let slow = false
  const children = new Set()
  const samples = []

  const killChildren = () => {
    for (const child of [...children]) {
      try {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } catch {
        /* best effort */
      }
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }
    children.clear()
  }

  const measure = () => {
    let bytes = completedBytes
    for (const chunk of plan) {
      if (chunk.done) continue
      const size = fileSize(parts.get(chunk.index))
      if (size !== null && size > 0) bytes += Math.min(size, chunk.end - chunk.start + 1)
    }
    return bytes
  }

  const publish = () => {
    const now = Date.now()
    const bytes = measure()
    samples.push({ at: now, bytes })
    while (samples.length > 2 && now - samples[0].at > WINDOW_MS) samples.shift()
    const first = samples[0]
    const seconds = (now - first.at) / 1000
    const speed = seconds > 0.5 ? Math.max(0, (bytes - first.bytes) / seconds) : 0
    live.done = bytes
    live.pct = pctOf(bytes, total)
    live.speed = speed
    live.etaSec = speed > 0 && total > bytes ? Math.round((total - bytes) / speed) : -1
    live.updatedAt = now
    return speed
  }

  const ticker = setInterval(() => {
    if (control.canceled || slow) {
      killChildren()
      return
    }
    publish()
  }, TICK_MS)
  ticker.unref?.()

  const thresholdBps = Math.max(0, num(effective.slowThresholdKbps, 0)) * 1024
  const graceMs = Math.max(1, num(effective.slowGraceSec, 30)) * 1000
  let slowSince = null
  const watchdog = thresholdBps > 0
    ? setInterval(() => {
      if (control.canceled || slow || failure !== null) return
      const now = Date.now()
      const recent = samples.filter((sample) => now - sample.at <= WINDOW_MS)
      if (recent.length < 2) return
      const span = (recent[recent.length - 1].at - recent[0].at) / 1000
      if (span < 2) return
      const speed = (recent[recent.length - 1].bytes - recent[0].bytes) / span
      if (speed >= thresholdBps) {
        slowSince = null
        return
      }
      slowSince = slowSince ?? now
      // 临近完成（剩余 <= 1 块）时放宽：多给 3 倍宽限（至少 240s），避免 99% 被慢尾杀掉后整包重下。
      const remaining = total - measure()
      const nearDone = remaining > 0 && remaining <= chunkBytes
      const grace = nearDone ? Math.max(graceMs * 3, 240 * 1000) : graceMs
      if (now - slowSince < grace) return
      slow = true
      control.slow = true
      killChildren()
      log(`watchdog: ${Math.round(speed / 1024)} KB/s 低于 ${Math.round(thresholdBps / 1024)} KB/s 持续 ${Math.round((now - slowSince) / 1000)}s，中止`)
    }, 1000)
    : null
  watchdog?.unref?.()

  const chunkSlowGraceMs = 15000
  const runCurl = (chunk, have = 0) => new Promise((resolve) => {
    const partPath = parts.get(chunk.index)
    const tmpPath = partPath + '.resume'
    const from = chunk.start + have
    const args = curlArgs(job, effective, [
      '--max-time', String(perChunkTimeout),
      '-r', from + '-' + chunk.end,
      '-o', have > 0 ? tmpPath : partPath,
      job.url,
    ])
    let child
    try {
      child = spawn(CURL, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (error) {
      log('chunk ' + chunk.index + ': spawn 失败 ' + (error?.message ?? String(error)))
      resolve(-1)
      return
    }
    children.add(child)
    let stderr = ''
    child.stderr?.on('data', (data) => {
      stderr = (stderr + String(data)).slice(-2000)
    })
    // 分段级慢速重连（仿 IDM）：本块速度持续低于阈值就掐掉，下一轮从断点续传，不重下已下部分。
    let probeSize = 0
    let probeAt = Date.now()
    let slowSince = null
    const probe = setInterval(() => {
      if (child.exitCode !== null) return
      const now = Date.now()
      const size = fileSize(have > 0 ? tmpPath : partPath) ?? 0
      const dt = (now - probeAt) / 1000
      const speed = dt > 0.5 ? (size - probeSize) / dt : 0
      probeSize = size
      probeAt = now
      if (thresholdBps > 0 && speed < thresholdBps) {
        slowSince = slowSince ?? now
        if (now - slowSince >= chunkSlowGraceMs) {
          log('chunk ' + chunk.index + ': 慢速 ' + Math.round(speed / 1024) + ' KB/s 持续 ' + Math.round((now - slowSince) / 1000) + 's，重连')
          try { child.kill('SIGKILL') } catch { }
          clearInterval(probe)
        }
      } else {
        slowSince = null
      }
    }, 1000)
    probe.unref?.()
    child.on('error', () => {
      clearInterval(probe)
      children.delete(child)
      resolve(-1)
    })
    child.on('exit', (code) => {
      clearInterval(probe)
      children.delete(child)
      if (have > 0) {
        // A resume request can come back as a whole-body response (server
        // ignoring Range, or a 200 error page). Appending that would poison the
        // chunk; compare before writing.
        const remaining = chunk.end - from + 1
        const tmpSize = fileSize(tmpPath) ?? 0
        if (tmpSize > remaining) {
          log('chunk ' + chunk.index + ': 续传文件 ' + tmpSize + ' B 超过剩余 ' + remaining + ' B，丢弃并整块重下')
          try { fs.rmSync(tmpPath, { force: true }) } catch { /* best effort */ }
          try { fs.rmSync(partPath, { force: true }) } catch { /* best effort */ }
          resolve(-2)
          return
        }
        try {
          if (fs.existsSync(tmpPath)) {
            fs.appendFileSync(partPath, fs.readFileSync(tmpPath))
            fs.rmSync(tmpPath, { force: true })
          }
        } catch (error) {
          log('chunk ' + chunk.index + ': 续传拼接失败 ' + (error?.message ?? String(error)))
        }
      }
      if (code !== 0 && stderr.trim() !== '') log('chunk ' + chunk.index + ': curl ' + code + ' ' + stderr.trim().slice(0, 200))
      resolve(typeof code === 'number' ? code : -1)
    })
  })

  const takeNext = () => {
    while (nextIndex < plan.length) {
      const chunk = plan[nextIndex]
      nextIndex += 1
      if (!chunk.done) return chunk
    }
    return null
  }

  const fetchChunk = async (chunk) => {
    const expected = chunk.end - chunk.start + 1
    const partPath = parts.get(chunk.index)
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (control.canceled || slow) return
      // Belt and braces: a part file longer than the chunk means an earlier
      // append went wrong; clamping it would mark the chunk "complete" with
      // corrupt bytes, so drop it and start this chunk over.
      const rawSize = fileSize(partPath) ?? 0
      if (rawSize > expected) {
        log(`chunk ${chunk.index}: part ${rawSize} B 超过块长 ${expected} B，丢弃重下`)
        try { fs.rmSync(partPath, { force: true }) } catch (e) {}
        try { fs.rmSync(partPath + '.resume', { force: true }) } catch (e) {}
      }
      const have = Math.min(fileSize(partPath) ?? 0, expected)
      if (have === expected) {
        chunk.done = true
        completedBytes += expected
        return
      }
      const code = await runCurl(chunk, have)
      if (control.canceled || slow) return
      const size = fileSize(partPath) ?? -1
      if (code === 0 && size === expected) {
        chunk.done = true
        completedBytes += expected
        return
      }
      // A server that ignores Range answers 200 with the whole body: fail loudly
      // instead of fetching the whole file once per chunk.
      if (size === total && expected < total) {
        failure = 'range-unsupported'
        log(`chunk ${chunk.index}: 服务器忽略 Range（返回 ${size} B 整包），中止`)
        killChildren()
        return
      }
      log(`chunk ${chunk.index}: 第 ${attempt + 1} 次失败（exit ${code}, ${size}/${expected} B）`)
      // exit 0 但大小不符：拿到的是错误响应（H@H 并发上限会返回 "You cannot have any more
      // simultaneous downloads." 这类 200 错误页），不能当断点续传，丢弃残缺数据整块重下。
      if (code === 0) {
        try { fs.rmSync(partPath, { force: true }) } catch (e) {}
        try { fs.rmSync(partPath + '.resume', { force: true }) } catch (e) {}
      }
      // 非 0 退出（慢速重连/网络中断）才保留已下载字节，下一轮从断点续传。
    }
    failure = failure ?? `chunk-${chunk.index}-incomplete`
    killChildren()
  }

  const worker = async () => {
    while (!control.canceled && !slow && failure === null) {
      const chunk = takeNext()
      if (chunk === null) return
      await fetchChunk(chunk)
    }
  }

  const cleanup = () => {
    clearInterval(ticker)
    if (watchdog !== null) clearInterval(watchdog)
    try {
      fs.rmSync(workDir, { recursive: true, force: true })
    } catch {
      /* a locked part file is retried by the next stale-directory sweep */
    }
  }

  try {
    await Promise.all(Array.from({ length: workers }, () => worker()))
    if (control.canceled) return { code: -1, bytes: null, reason: 'canceled' }
    if (slow) return { code: 5, bytes: null, reason: 'slow' }
    if (failure !== null) {
      log(`failed: ${failure}`)
      return { code: 2, bytes: null, reason: failure }
    }

    // Assemble in plan order; each part is verified again here so a truncated
    // file can never reach the destination unnoticed.
    live.phase = 'assembling'
    const fd = fs.openSync(job.outFile, 'w')
    try {
      for (const chunk of plan) {
        const part = parts.get(chunk.index)
        const size = fileSize(part)
        const expected = chunk.end - chunk.start + 1
        if (size !== expected) throw new Error(`分片 ${chunk.index} 大小 ${size}/${expected}`)
        fs.writeSync(fd, fs.readFileSync(part))
      }
    } finally {
      fs.closeSync(fd)
    }

    const bytes = fileSize(job.outFile)
    if (bytes !== total) {
      log(`size mismatch after assemble: ${bytes}/${total}`)
      return { code: 3, bytes, reason: 'size-mismatch' }
    }
    const expectedSha = typeof job.spec?.sha256 === 'string' ? job.spec.sha256.trim().toLowerCase() : ''
    if (expectedSha !== '') {
      live.phase = 'verifying'
      const actual = sha256Of(job.outFile)
      if (actual !== expectedSha) {
        log(`sha256 mismatch: ${actual}`)
        return { code: 4, bytes, reason: 'sha-mismatch' }
      }
    }
    live.phase = ''
    live.done = total
    live.pct = 100
    live.speed = 0
    live.etaSec = 0
    live.updatedAt = Date.now()
    log(`done: ${bytes} B in ${plan.length} chunks`)
    return { code: 0, bytes, reason: null }
  } catch (error) {
    log(`assemble failed: ${error?.message ?? String(error)}`)
    return { code: 3, bytes: null, reason: String(error?.message ?? error) }
  } finally {
    cleanup()
    try {
      out.end()
    } catch {
      /* already closed */
    }
  }
}

/** Fallback for servers that send no content-length: one plain stream. */
function runSingle(job, effective, timeoutSec, log) {
  return new Promise((resolve) => {
    const args = curlArgs(job, effective, ['--max-time', String(timeoutSec), '-o', job.outFile, job.url])
    const child = spawn(CURL, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', (data) => {
      stderr = (stderr + String(data)).slice(-2000)
    })
    child.on('error', () => resolve(-1))
    child.on('exit', (code) => {
      if (code !== 0) log(`single-stream exit ${code} ${stderr.trim().slice(0, 200)}`)
      resolve(typeof code === 'number' ? code : -1)
    })
  })
}

export { CURL }
