// HTTP surface on the DSH Web server (same origin, no extra port).
//
//   GET    /state                 sidebar snapshot (jobs + active + config)
//   GET    /jobs                  same payload, explicit name for tools/UI
//   POST   /jobs                  submit { url, outFile?, ... }
//   POST   /jobs/:id/cancel       cancel (kills the process tree)
//   POST   /jobs/:id/retry        reset attempts and requeue
//   DELETE /jobs/:id              drop a finished job from the queue
//   POST   /jobs/clear-finished   drop every finished job and its log
//   GET    /jobs/:id/log?tail=200 log tail for triage
//   POST   /acquire               reserve an immediate-execution slot
//   GET    /strategies            the per-domain table
//   POST   /strategies            replace the per-domain table
//   POST   /config                write volatile settings

import fs from 'node:fs'
import path from 'node:path'

const ROUTE = '/dsh-magikarp-download'
const BODY_LIMIT = 64 * 1024

function sendJson(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  })
  response.end(body)
}

function fail(response, status, message, code = 'magikarp-download/error') {
  sendJson(response, status, { ok: false, error: { code, message } })
}

async function readJsonBody(request) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > BODY_LIMIT) throw new Error(`请求体超过 ${BODY_LIMIT} 字节`)
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/** Writes are only accepted from this machine. */
function isLoopback(request) {
  const address = request.socket?.remoteAddress ?? ''
  return address === '127.0.0.1'
    || address === '::1'
    || address === '::ffff:127.0.0.1'
    || address === ''
}

function tailFile(file, lines) {
  try {
    const size = fs.statSync(file).size
    const readBytes = Math.min(size, 256 * 1024)
    const buffer = Buffer.alloc(readBytes)
    const fd = fs.openSync(file, 'r')
    try {
      fs.readSync(fd, buffer, 0, readBytes, size - readBytes)
    } finally {
      fs.closeSync(fd)
    }
    const all = buffer.toString('utf8').split(/\r?\n/)
    return all.slice(-Math.max(1, lines)).join('\n')
  } catch {
    return ''
  }
}

export function createHandler({ service, saveConfig, saveStrategies, logsDir }) {
  return async function route(request, response) {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname
      const method = request.method ?? 'GET'

      if (method === 'OPTIONS') {
        response.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '600',
        })
        response.end()
        return
      }

      if ((pathname === `${ROUTE}/state` || pathname === `${ROUTE}/jobs`) && (method === 'GET' || method === 'HEAD')) {
        const payload = service.snapshot()
        if (method === 'HEAD') {
          sendJson(response, 200, { ok: true })
          return
        }
        sendJson(response, 200, payload)
        return
      }

      if (pathname === `${ROUTE}/strategies` && method === 'GET') {
        sendJson(response, 200, { ok: true, ...service.snapshot().strategies })
        return
      }

      const logMatch = /^\/dsh-magikarp-download\/jobs\/([^/]+)\/log$/.exec(pathname)
      if (logMatch !== null && method === 'GET') {
        const job = service.store.get(decodeURIComponent(logMatch[1]))
        if (job === null) {
          fail(response, 404, '没有这个任务', 'magikarp-download/no-job')
          return
        }
        const lines = Math.max(1, Math.min(2000, Number(url.searchParams.get('tail') ?? 200) || 200))
        const text = tailFile(path.join(logsDir, `${job.id}.log`), lines)
        sendJson(response, 200, { ok: true, jobId: job.id, text })
        return
      }

      if (pathname.startsWith(`${ROUTE}/jobs`) || pathname === `${ROUTE}/acquire`
        || pathname === `${ROUTE}/config` || pathname === `${ROUTE}/strategies`) {
        if (!isLoopback(request)) {
          fail(response, 403, '只接受本机请求', 'magikarp-download/remote-denied')
          return
        }
      }

      if (pathname === `${ROUTE}/jobs/clear-finished` && method === 'POST') {
        sendJson(response, 200, service.clearFinished())
        return
      }

      if (pathname === `${ROUTE}/jobs` && method === 'POST') {
        const body = await readJsonBody(request)
        const job = service.submit(body, { source: 'http' })
        service.prune(service.readConfig().historyDays)
        sendJson(response, 200, { ok: true, job: service.view(job) })
        return
      }

      const controlMatch = /^\/dsh-magikarp-download\/jobs\/([^/]+)\/(cancel|retry)$/.exec(pathname)
      if (controlMatch !== null && method === 'POST') {
        const id = decodeURIComponent(controlMatch[1])
        const result = controlMatch[2] === 'cancel' ? service.cancel(id) : service.retry(id)
        if (result.ok !== true) {
          fail(response, 409, result.error ?? '操作失败', 'magikarp-download/rejected')
          return
        }
        sendJson(response, 200, { ok: true, ...result })
        return
      }

      const deleteMatch = /^\/dsh-magikarp-download\/jobs\/([^/]+)$/.exec(pathname)
      if (deleteMatch !== null && method === 'DELETE') {
        const result = service.remove(decodeURIComponent(deleteMatch[1]))
        if (result.ok !== true) {
          fail(response, 409, result.error ?? '操作失败', 'magikarp-download/rejected')
          return
        }
        sendJson(response, 200, { ok: true })
        return
      }

      if (pathname === `${ROUTE}/acquire` && method === 'POST') {
        const body = await readJsonBody(request)
        sendJson(response, 200, service.acquire(body))
        return
      }

      if (pathname === `${ROUTE}/config` && method === 'POST') {
        const body = await readJsonBody(request)
        const saved = await saveConfig(body)
        sendJson(response, 200, { ok: true, config: saved })
        return
      }

      if (pathname === `${ROUTE}/strategies` && method === 'POST') {
        const body = await readJsonBody(request)
        const table = saveStrategies(body)
        sendJson(response, 200, { ok: true, strategies: table })
        return
      }

      fail(response, 404, `no route for ${method} ${pathname}`, 'magikarp-download/not-found')
    } catch (error) {
      if (!response.headersSent) {
        fail(response, 400, error?.message ?? String(error))
      } else {
        try {
          response.end()
        } catch {
          /* already closing */
        }
      }
    }
  }
}

export { ROUTE }
