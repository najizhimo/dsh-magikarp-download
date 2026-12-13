// The queue's durable half: `jobs.json` (atomic rewrite) plus history pruning.
//
// Only lifecycle facts live here — state, spec, attempts, timings. Live
// numbers (percent/speed/ETA) are never stored: they are read from the engine's
// per-attempt state file, so a stale `jobs.json` can never show fake progress.

import path from 'node:path'
import { readJson, writeJsonAtomic } from './util.js'

const ACTIVE = new Set(['queued', 'running'])

export class JobStore {
  constructor(dir) {
    this.dir = dir
    this.file = path.join(dir, 'jobs.json')
    this.jobs = []
    this.load()
  }

  load() {
    const raw = readJson(this.file, null)
    const list = raw !== null && typeof raw === 'object' && Array.isArray(raw.jobs) ? raw.jobs : []
    this.jobs = list.filter((job) => job !== null && typeof job === 'object' && typeof job.id === 'string')
    return this.jobs
  }

  save() {
    writeJsonAtomic(this.file, { version: 1, jobs: this.jobs })
  }

  list() {
    return this.jobs
  }

  get(id) {
    return this.jobs.find((job) => job.id === id) ?? null
  }

  add(job) {
    this.jobs.push(job)
    this.save()
    return job
  }

  /** Mutate one job and persist; returns the job, or null when it is gone. */
  update(id, mutate) {
    const job = this.get(id)
    if (job === null) return null
    mutate(job)
    this.save()
    return job
  }

  remove(id) {
    const index = this.jobs.findIndex((job) => job.id === id)
    if (index < 0) return false
    this.jobs.splice(index, 1)
    this.save()
    return true
  }

  active() {
    return this.jobs.filter((job) => ACTIVE.has(job.state))
  }

  running() {
    return this.jobs.filter((job) => job.state === 'running')
  }

  /**
   * Drop finished jobs older than `days` (0 = keep nothing but live work).
   * Returns the removed ids so callers can clear their logs and state files.
   */
  prune(days, now = Date.now()) {
    if (!(days > 0)) {
      const ended = this.jobs.filter((job) => !ACTIVE.has(job.state))
      this.jobs = this.jobs.filter((job) => ACTIVE.has(job.state))
      this.save()
      return ended.map((job) => job.id)
    }
    const cutoff = now - days * 24 * 60 * 60 * 1000
    const removed = []
    this.jobs = this.jobs.filter((job) => {
      if (ACTIVE.has(job.state)) return true
      const endedAt = Date.parse(String(job.endedAt ?? job.createdAt ?? ''))
      if (Number.isFinite(endedAt) && endedAt < cutoff) {
        removed.push(job.id)
        return false
      }
      return true
    })
    if (removed.length > 0) this.save()
    return removed
  }
}
