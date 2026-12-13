// dsh-magikarp-download — browser half.
//
// Three contributions:
//   1. `sidebar.footer.action` — one compact line for the running download,
//      with `+N` when several are in flight and a ✓/✗ flash when one lands.
//   2. `shell.overlay` — the queue panel that opens when that line is clicked
//      (fixed position, does not touch the sidebar layout).
//   3. `settings.section` — global defaults plus the per-domain strategy table.
//
// Everything is read from this package's own Host route (same origin, no extra
// port). Client changes need an F5; Host changes need disable/enable.

window.__ModuleLoader__.load({
  id: 'dsh-magikarp-download',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const BASE = '/dsh-magikarp-download'
    const POLL_ACTIVE_MS = 1000
    const POLL_IDLE_MS = 2500
    const FLASH_MS = 5000
    const PANEL_WIDTH = 340

    // Separators: 1 px elements painted from the label colour at RULE_ALPHA.
    // `--dsw-alias-border-l1` is rgba(255,255,255,0.06) in dark mode — invisible
    // at 1 px (2026-11-28). Air between plugins belongs OUTSIDE the divider.
    const RULE_ALPHA = 0.38
    const OUTER_GAP = 12
    const INNER_GAP = 6
    const RAIL_OUTER_GAP = 6
    const RAIL_INNER_GAP = 3

    // ------------------------------------------------------------- formatting

    const UNITS = [
      { name: 'GB', size: 1024 ** 3 },
      { name: 'MB', size: 1024 ** 2 },
      { name: 'KB', size: 1024 },
      { name: 'B', size: 1 },
    ]

    function unitFor(value) {
      for (const unit of UNITS) {
        if (value >= unit.size) return unit
      }
      return UNITS[UNITS.length - 1]
    }

    function formatBytes(value) {
      const size = Number(value)
      if (!Number.isFinite(size) || size < 0) return ''
      const unit = unitFor(size)
      if (unit.name === 'B') return `${Math.round(size)} B`
      return `${(size / unit.size).toFixed(1)} ${unit.name}`
    }

    function formatPair(done, total) {
      const have = Number(done)
      const all = Number(total)
      if (!Number.isFinite(all) || all <= 0) return formatBytes(have)
      const unit = unitFor(all)
      const digits = unit.name === 'B' ? 0 : 1
      return `${Number.isFinite(have) ? (have / unit.size).toFixed(digits) : '0'}/${(all / unit.size).toFixed(digits)} ${unit.name}`
    }

    function formatSpeed(speed) {
      const value = Number(speed)
      if (!Number.isFinite(value) || value <= 0) return ''
      return `${formatBytes(value)}/s`
    }

    function formatEta(etaSec) {
      const value = Number(etaSec)
      if (!Number.isFinite(value) || value < 0) return ''
      const seconds = Math.round(value)
      if (seconds < 60) return `${seconds}s`
      if (seconds < 3600) return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
      return `${Math.floor(seconds / 3600)}h${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`
    }

    function percentText(job) {
      const progress = job?.progress ?? {}
      const total = Number(progress.total)
      const pct = Number(progress.pct)
      if (!Number.isFinite(pct)) return '--'
      if (!Number.isFinite(total) || total <= 0) {
        return job?.phase === 'assembling' ? '100%' : '--'
      }
      return `${pct.toFixed(1)}%`
    }

    function partsOf(job) {
      const progress = job?.progress ?? {}
      const parts = [percentText(job)]
      const pair = formatPair(progress.done, progress.total)
      if (pair !== '') parts.push(pair)
      if (job?.phase === 'assembling') {
        parts.push('组装中')
      } else {
        const speed = formatSpeed(progress.speed)
        if (speed !== '') parts.push(speed)
        const eta = formatEta(progress.etaSec)
        if (eta !== '') parts.push(`剩 ${eta}`)
      }
      if (progress.usesProxy === true || job?.proxyMode === 'fixed') parts.push('代理')
      return parts
    }

    function jobTitle(job) {
      const lines = [job.label ?? job.id]
      lines.push(partsOf(job).join('  '))
      if (job.state) lines.push(`状态 ${job.state}${job.phase ? `/${job.phase}` : ''}${job.attempt > 1 ? ` · 第 ${job.attempt} 次` : ''}`)
      if (job.strategy) lines.push(`策略 ${job.strategy}${job.connections ? ` · ${job.connections} 连接` : ''}`)
      if (job.outFile) lines.push(`保存到 ${job.outFile}`)
      if (job.reason) lines.push(`原因 ${job.reason}`)
      return lines.join('\n')
    }

    // ------------------------------------------------------------- host calls

    async function fetchJson(route, options) {
      const response = await fetch(`${BASE}${route}`, {
        cache: 'no-store',
        credentials: 'same-origin',
        ...options,
      })
      const body = await response.json().catch(() => null)
      if (!response.ok || body === null || body.ok !== true) {
        throw new Error(body?.error?.message ?? `HTTP ${response.status}`)
      }
      return body
    }

    function postJson(route, payload, method = 'POST') {
      return fetchJson(route, {
        method,
        headers: { 'content-type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      })
    }

    // ------------------------------------------------------------ shared state

    const listeners = new Set()
    let snapshotCache = null
    let snapshotAt = 0
    let inflight = null
    let pollers = 0
    let pollTimer = null

    function notify() {
      for (const listener of [...listeners]) {
        try {
          listener(snapshotCache)
        } catch {
          /* one broken subscriber must not blind the others */
        }
      }
    }

    async function refresh() {
      if (inflight !== null) return inflight
      inflight = fetchJson('/state')
        .then((body) => {
          snapshotCache = body
          snapshotAt = Date.now()
          notify()
          return body
        })
        .catch(() => {
          snapshotCache = null
          snapshotAt = Date.now()
          notify()
          return null
        })
        .finally(() => {
          inflight = null
        })
      return inflight
    }

    function pollLoop() {
      clearTimeout(pollTimer)
      const active = snapshotCache !== null && snapshotCache.active === true
      pollTimer = setTimeout(async () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          pollLoop()
          return
        }
        await refresh()
        pollLoop()
      }, active ? POLL_ACTIVE_MS : POLL_IDLE_MS)
    }

    function retain() {
      pollers += 1
      if (pollers === 1) {
        void refresh()
        pollLoop()
      }
      return () => {
        pollers -= 1
        if (pollers <= 0) {
          pollers = 0
          clearTimeout(pollTimer)
          pollTimer = null
        }
      }
    }

    function useSnapshot() {
      const [value, setValue] = React.useState(snapshotCache)
      React.useEffect(() => {
        const release = retain()
        const listener = (next) => setValue(next)
        listeners.add(listener)
        setValue(snapshotCache)
        return () => {
          listeners.delete(listener)
          release()
        }
      }, [])
      return value
    }

    // --------------------------------------------------------------- panel UI

    const panel = { open: false, anchor: null }
    const panelListeners = new Set()

    function setPanel(open, anchor) {
      panel.open = open
      panel.anchor = anchor ?? panel.anchor
      for (const listener of [...panelListeners]) listener()
    }

    function usePanel() {
      const [, force] = React.useState(0)
      React.useEffect(() => {
        const listener = () => force((value) => value + 1)
        panelListeners.add(listener)
        return () => {
          panelListeners.delete(listener)
        }
      }, [])
      return panel
    }

    // -------------------------------------------------------------- footer line

    function terminalFlash(previous, next) {
      if (previous === null || next === null) return null
      const was = new Map(previous.jobs.map((job) => [job.id, job.state]))
      for (const job of next.jobs) {
        const before = was.get(job.id)
        if (before === undefined || before === job.state) continue
        if (job.state === 'done') return { state: 'done', at: Date.now(), job }
        if (job.state === 'failed') return { state: 'failed', at: Date.now(), job }
      }
      return null
    }

    /** `刚刚` / `N 分钟前` / `N 小时前` / `N 天前`, from an ISO timestamp. */
    function relativeTime(iso) {
      const at = Date.parse(String(iso ?? ''))
      if (!Number.isFinite(at)) return ''
      const delta = Math.max(0, Date.now() - at) / 1000
      if (delta < 60) return '刚刚'
      if (delta < 3600) return `${Math.floor(delta / 60)} 分钟前`
      if (delta < 86_400) return `${Math.floor(delta / 3600)} 小时前`
      return `${Math.floor(delta / 86_400)} 天前`
    }

    function absoluteTime(iso) {
      const date = new Date(String(iso ?? ''))
      if (Number.isNaN(date.getTime())) return ''
      const pad = (value) => String(value).padStart(2, '0')
      return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function FooterLine(props) {
      const wide = props === undefined || props === null || props.wide !== false
      const snapshot = useSnapshot()
      const [flash, setFlash] = React.useState(null)
      const previous = React.useRef(null)

      // Spot the running -> done/failed edge for a short ✓/✗ flash, and play the
      // configured chime on a completion. Kept in refs/state (not module scope)
      // so a remount cannot resurrect an old flash.
      React.useEffect(() => {
        const edge = terminalFlash(previous.current, snapshot)
        previous.current = snapshot === null
          ? null
          : { jobs: snapshot.jobs.map((job) => ({ id: job.id, state: job.state })) }
        if (edge === null) return
        setFlash(edge)
        if (edge.state === 'done' && snapshot?.config?.chime === true) {
          try {
            const audio = new Audio('/dsh-turn-chime/audio')
            audio.play().catch(() => {})
          } catch {
            /* no chime plugin, no sound */
          }
        }
      }, [snapshot])

      React.useEffect(() => {
        if (flash === null) return undefined
        const timer = setTimeout(() => setFlash(null), FLASH_MS)
        return () => clearTimeout(timer)
      }, [flash])

      const active = snapshot?.active === true ? snapshot.job : null
      const running = snapshot?.jobs?.filter((job) => job.state === 'running') ?? []
      const extras = Math.max(0, running.length - 1)
      const showingFlash = active === null && flash !== null && Date.now() - flash.at < FLASH_MS
      const last = snapshot?.last ?? null

      const outer = wide ? OUTER_GAP : RAIL_OUTER_GAP
      const inner = wide ? INNER_GAP : RAIL_INNER_GAP
      const parts = active === null ? [] : partsOf(active)
      const percent = parts[0] ?? ''
      const rest = wide ? parts.slice(1) : []

      // Idle is a state, not an absence: the line stays put and reports the last
      // finished job, so the seat never shifts and history is one click away.
      const idleWhen = last === null ? '' : relativeTime(last.endedAt)
      const idleText = wide
        ? (idleWhen === '' ? '下载管理' : `下载管理 · ${idleWhen}`)
        : (idleWhen === '' ? '下载' : '下载')

      const label = active !== null
        ? (wide ? `↓ ${percent}` : percent)
        : showingFlash
          ? (flash.state === 'done' ? '✓ 完成' : '✗ 失败')
          : idleText

      const tone = active !== null
        ? 'var(--dsw-alias-label-primary)'
        : showingFlash
          ? (flash.state === 'done' ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)')
          : 'var(--dsw-alias-label-secondary)'

      const title = active !== null
        ? `${jobTitle(active)}\n共 ${running.length} 个进行中 · 点击查看队列`
        : last === null
          ? '还没有下载记录 · 点击查看队列'
          : `最近：${last.label}（${last.state}）\n完成于 ${absoluteTime(last.endedAt)}\n点击查看历史`

      const toggle = (event) => {
        event?.stopPropagation?.()
        const rect = event?.currentTarget?.getBoundingClientRect?.() ?? null
        setPanel(!panel.open, rect === null ? null : { left: rect.left, top: rect.top })
      }

      return h('div', {
        'data-dsh-magikarp-download': wide ? 'wide' : 'rail',
        'data-download-state': active === null ? (showingFlash ? flash.state : 'idle') : active.state,
        style: {
          display: 'flex',
          flexDirection: 'column',
          // The balance plugin pins itself with CSS `order: -1` on its own block;
          // a negative `order` here is the only thing that outranks it — the slot
          // registration order alone loses to that.
          order: -10,
          alignSelf: 'stretch',
          width: '100%',
          maxWidth: '100%',
          minWidth: 0,
          boxSizing: 'border-box',
          lineHeight: 1,
          fontVariantNumeric: 'tabular-nums',
          color: 'var(--dsw-alias-label-secondary)',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          userSelect: 'none',
          cursor: 'pointer',
        },
      },
        rule('rule-top', outer, inner),
        h('div', {
          key: 'row',
          role: 'button',
          tabIndex: 0,
          title,
          onClick: toggle,
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') toggle(event)
          },
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: wide ? 'flex-start' : 'center',
            gap: wide ? 7 : 0,
            height: wide ? 18 : 16,
            padding: wide ? '0 8px' : '0',
            boxSizing: 'border-box',
            fontSize: wide ? 11.5 : 10.5,
          },
        },
          h('span', {
            key: 'percent',
            style: { color: tone, fontWeight: 600 },
          }, label),
          ...rest.map((part, index) => h('span', { key: `part-${index}` }, part)),
          extras > 0 ? h('span', { key: 'extras', style: { opacity: 0.7 } }, `+${extras}`) : null,
        ),
        rule('rule-bottom', inner, outer),
      )
    }

    function rule(key, marginTop, marginBottom) {
      return h('div', {
        key,
        'aria-hidden': 'true',
        'data-download-rule': '',
        style: {
          flex: '0 0 auto',
          height: 1,
          marginTop,
          marginBottom,
          backgroundColor: 'var(--dsw-alias-label-secondary)',
          opacity: RULE_ALPHA,
        },
      })
    }

    // ------------------------------------------------------------- queue panel

    function jobRow(job, actions) {
      const progress = job.progress ?? {}
      const pct = Number.isFinite(progress.pct) ? Math.max(0, Math.min(100, progress.pct)) : 0
      const active = job.state === 'running'
      return h('div', {
        key: job.id,
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: 4,
          padding: '7px 10px',
          borderRadius: 8,
          background: 'var(--dsw-alias-bg-layer-2)',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 } },
          h('span', {
            style: {
              width: 6, height: 6, borderRadius: '50%', flex: '0 0 auto',
              background: job.state === 'running'
                ? 'var(--dsw-alias-state-success-primary)'
                : job.state === 'failed'
                  ? 'var(--dsw-alias-state-error-primary)'
                  : 'var(--dsw-alias-state-idle-primary)',
            },
          }),
          h('span', {
            style: {
              flex: '1 1 auto', minWidth: 0, overflow: 'hidden',
              textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              color: 'var(--dsw-alias-label-primary)',
            },
            title: job.url,
          }, job.label),
          h('span', { style: { fontSize: 11, opacity: 0.75 } }, job.state),
        ),
        active ? h('div', {
          style: { height: 4, borderRadius: 999, background: 'var(--dsw-alias-border-l1)', overflow: 'hidden' },
        }, h('div', {
          style: { width: `${pct}%`, height: '100%', background: 'var(--dsw-alias-brand-primary)' },
        })) : null,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, opacity: 0.8 } },
          h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, partsOf(job).join('  ')),
          active ? h('button', { type: 'button', style: smallButton(false), onClick: () => actions.cancel(job.id) }, '取消')
            : job.state === 'failed' || job.state === 'canceled'
              ? h('button', { type: 'button', style: smallButton(false), onClick: () => actions.retry(job.id) }, '重试')
              : null,
          h('button', { type: 'button', style: smallButton(true), onClick: () => actions.remove(job.id) }, '移除'),
        ),
        job.reason ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary)' } }, job.reason) : null,
      )
    }

    function smallButton(ghost) {
      return {
        padding: '2px 8px',
        borderRadius: 6,
        border: `1px solid ${ghost ? 'transparent' : 'var(--dsw-alias-border-l2)'}`,
        background: ghost ? 'transparent' : 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 11,
        cursor: 'pointer',
      }
    }

    /**
     * Quick tuning inside the panel: concurrency, per-task connections and proxy
     * mode are adjusted often enough that hiding them behind Settings is a
     * detour. Everything else stays on the settings page.
     */
    function QuickTune({ config }) {
      if (config === null || config === undefined) return null
      const commit = (patch) => {
        void postJson('/config', patch).then(() => refresh()).catch(() => {})
      }
      const step = (label, key, value, min, max) => h('span', {
        key,
        style: { display: 'inline-flex', alignItems: 'center', gap: 4 },
      },
        h('span', { style: { opacity: 0.7 } }, label),
        h('button', {
          type: 'button',
          style: smallButton(true),
          'aria-label': `${label} -1`,
          onClick: () => commit({ [key]: Math.max(min, Number(value) - 1) }),
        }, '−'),
        h('span', { style: { minWidth: 14, textAlign: 'center' } }, String(value)),
        h('button', {
          type: 'button',
          style: smallButton(true),
          'aria-label': `${label} +1`,
          onClick: () => commit({ [key]: Math.min(max, Number(value) + 1) }),
        }, '+'),
      )
      return h('div', {
        key: 'tune',
        style: {
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 10,
          padding: '4px 2px 6px',
          fontSize: 11,
          borderBottom: '1px solid var(--dsw-alias-border-l1)',
        },
      },
        step('同时下载', 'maxConcurrent', config.maxConcurrent, 1, 16),
        h('span', { key: 'proxy', style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
          h('span', { style: { opacity: 0.7 } }, '代理'),
          h('select', {
            value: config.proxyMode,
            onChange: (event) => commit({ proxyMode: event.target.value }),
            style: {
              ...smallButton(true),
              padding: '2px 4px',
              color: 'var(--dsw-alias-label-primary)',
            },
          }, ...['auto', 'direct', 'fixed'].map((mode) => h('option', { key: mode, value: mode }, mode))),
        ),
      )
    }

    function QueuePanel() {
      const snapshot = useSnapshot()
      const state = usePanel()
      const rootRef = React.useRef(null)
      const [clearing, setClearing] = React.useState(false)

      React.useEffect(() => {
        if (!state.open) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') setPanel(false)
        }
        const onPointer = (event) => {
          const node = rootRef.current
          if (node !== null && node.contains(event.target)) return
          setPanel(false)
        }
        document.addEventListener('keydown', onKey, true)
        document.addEventListener('mousedown', onPointer, true)
        return () => {
          document.removeEventListener('keydown', onKey, true)
          document.removeEventListener('mousedown', onPointer, true)
        }
      }, [state.open])

      if (!state.open) return null

      const anchor = state.anchor ?? { left: 16, top: window.innerHeight - 80 }
      const width = Math.min(PANEL_WIDTH, Math.max(240, window.innerWidth - 24))
      const left = Math.max(12, Math.min(anchor.left, window.innerWidth - width - 12))
      const bottom = Math.max(12, window.innerHeight - anchor.top + 8)

      const jobs = snapshot?.jobs ?? []
      const activeJobs = jobs.filter((job) => job.state === 'running')
      const queued = jobs.filter((job) => job.state === 'queued')
      const finishedAll = jobs.filter((job) => !['running', 'queued'].includes(job.state))
      const finished = finishedAll.slice(0, 8)

      const actions = {
        cancel: (id) => { void postJson(`/jobs/${encodeURIComponent(id)}/cancel`).then(() => refresh()).catch(() => {}) },
        retry: (id) => { void postJson(`/jobs/${encodeURIComponent(id)}/retry`).then(() => refresh()).catch(() => {}) },
        remove: (id) => { void postJson(`/jobs/${encodeURIComponent(id)}`, undefined, 'DELETE').then(() => refresh()).catch(() => {}) },
      }

      const clearFinished = () => {
        if (clearing || finishedAll.length === 0) return
        setClearing(true)
        void postJson('/jobs/clear-finished')
          .then(() => refresh())
          .catch(() => {})
          .finally(() => setClearing(false))
      }

      return h('div', {
        ref: rootRef,
        style: {
          position: 'fixed',
          left,
          bottom,
          width,
          maxHeight: '60vh',
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: 10,
          borderRadius: 12,
          border: '1px solid var(--dsw-alias-border-l2)',
          background: 'var(--dsw-alias-bg-overlay)',
          boxShadow: '0 8px 28px rgba(0,0,0,0.28)',
          zIndex: 60,
          color: 'var(--dsw-alias-label-primary)',
        },
      },
        h('div', {
          key: 'head',
          style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 600 },
        },
          h('span', { style: { flex: '1 1 auto' } }, '下载队列'),
          h('span', { style: { fontSize: 11, fontWeight: 400, opacity: 0.7 } },
            `${activeJobs.length} 进行中${queued.length > 0 ? ` · ${queued.length} 排队` : ''}`),
        ),
        h(QuickTune, { key: 'tune', config: snapshot?.config ?? null }),
        snapshot === null
          ? h('div', { key: 'offline', style: { fontSize: 11, opacity: 0.7 } }, '连不上插件接口')
          : null,
        ...activeJobs.map((job) => jobRow(job, actions)),
        ...queued.map((job) => jobRow(job, actions)),
        finished.length === 0 ? null : h('div', {
          key: 'finished-title',
          style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 2 },
        },
          h('span', { style: { flex: '1 1 auto', fontSize: 11, opacity: 0.6 } }, `最近结束 · ${finishedAll.length}`),
          h('button', {
            type: 'button',
            style: smallButton(true),
            disabled: clearing,
            title: '立即移除所有已结束任务的记录与日志；不删除下载的文件',
            onClick: clearFinished,
          }, clearing ? '清理中…' : '清理历史'),
        ),
        ...finished.map((job) => jobRow(job, actions)),
        jobs.length === 0 ? h('div', { key: 'empty', style: { fontSize: 11, opacity: 0.7 } }, '还没有下载任务') : null,
      )
    }

    // ------------------------------------------------------------- settings page

    const FIELDS = [
      { key: 'saveDir', label: '默认保存目录', kind: 'text', hint: '绝对路径；留空或相对路径会被拒绝。' },
      { key: 'maxConcurrent', label: '同时下载任务数', kind: 'number', min: 1, max: 16, step: 1, hint: '全局并发上限（1–16，默认 8），和域名策略无关。' },
      { key: 'connections', label: '默认每任务连接数', kind: 'number', min: 1, max: 32, step: 1, hint: '只在域名策略没写连接数时使用。' },
      { key: 'engine', label: '下载引擎', kind: 'select', options: ['chunk', 'fastdl'], hint: 'chunk = 动态分块：谁先下完谁领下一块，单块变慢就掐掉重连并从断点续传；fastdl = 回退到共享脚本。' },
      { key: 'chunkMb', label: '分块大小 MB', kind: 'number', min: 1, max: 64, step: 1, hint: 'chunk 引擎每块大小：越小越均衡、请求越多；实测 2 MB 与 8 MB 差别不大，默认 8。' },
      { key: 'proxyMode', label: '代理模式', kind: 'select', options: ['auto', 'direct', 'fixed'], hint: 'auto = 先直连，慢或失败后改用代理；direct = 直连；fixed = 始终走代理。' },
      { key: 'proxyUrl', label: '代理地址', kind: 'text', hint: 'fixed/auto 使用，默认 http://127.0.0.1:7890。' },
      { key: 'slowThresholdKbps', label: '慢速阈值 KB/s', kind: 'number', min: 0, max: 10000, step: 1, hint: '同时喂给两个看门狗：单个分块连续 15 秒低于它就掐掉重连（断点续传），整包持续低于它才判失败。0 = 关闭。' },
      { key: 'slowGraceSec', label: '慢速持续秒数', kind: 'number', min: 0, max: 600, step: 1, hint: '整包的宽限：低于阈值持续这么久才中止；只剩最后一块时自动放宽到至少 240 秒，避免 99% 被杀后整包重下。' },
      { key: 'historyDays', label: '历史保留天数', kind: 'number', min: 0, max: 365, step: 1, hint: '条数不限，按结束时间过期。' },
      { key: 'chime', label: '完成提示音', kind: 'toggle', hint: '复用 dsh-turn-chime 的音频；默认关。' },
    ]

    const inputStyle = {
      flex: '1 1 auto',
      minWidth: 0,
      padding: '6px 9px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      font: 'inherit',
      fontSize: 12.5,
    }
    const labelStyle = { fontSize: 12.5, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }
    const hintStyle = { margin: 0, fontSize: 11.5, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' }
    const buttonStyle = {
      padding: '6px 12px',
      borderRadius: 8,
      border: '1px solid transparent',
      background: 'var(--dsw-alias-brand-primary)',
      color: 'var(--dsw-alias-bg-base)',
      fontSize: 12.5,
      cursor: 'pointer',
    }
    const ghostButton = { ...buttonStyle, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-primary)' }

    function SettingsPage(props) {
      const snapshot = useSnapshot()
      const config = snapshot?.config ?? null
      // `null` means "follow the server"; any edit detaches the draft, and a
      // successful save re-attaches it. Deriving instead of hydrating keeps the
      // form correct when the first snapshot arrives after mount.
      const [edited, setEdited] = React.useState(null)
      const [editedRows, setEditedRows] = React.useState(null)
      const [message, setMessage] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

      const serverDraft = config === null
        ? null
        : Object.fromEntries(FIELDS.map((field) => [field.key, String(config[field.key] ?? '')]))
      const draft = edited ?? serverDraft

      const serverRows = (snapshot?.strategies?.hosts ?? []).map((entry) => ({
        match: entry.match,
        label: entry.label ?? '',
        connections: String(entry.connections ?? ''),
        proxy: entry.proxy ?? 'auto',
        note: entry.note ?? '',
        requiresReservation: entry.requiresReservation === true,
        stats: entry.stats ?? null,
      }))
      const rows = editedRows ?? serverRows

      // Nudge shown next to the top action bar: how many fields differ.
      const dirtyHint = (() => {
        if (draft === null || serverDraft === null) return null
        const changed = FIELDS.filter((field) => String(draft[field.key] ?? '') !== String(serverDraft[field.key] ?? ''))
        return changed.length === 0 ? '参数与当前配置一致' : `未保存：${changed.length} 项`
      })()

      if (props?.view === 'summary') return h('span', null, '下载队列、域名策略与默认参数')

      if (snapshot === null) return h('p', { style: hintStyle }, '正在读取下载配置…')

      const setField = (key, value) => {
        setEdited({ ...(draft ?? {}), [key]: value })
        setMessage(null)
      }

      const saveConfig = async () => {
        if (busy || draft === null) return
        setBusy(true)
        setMessage(null)
        try {
          const payload = {}
          for (const field of FIELDS) {
            const raw = draft[field.key]
            if (field.kind === 'number') payload[field.key] = Number(raw)
            else if (field.kind === 'toggle') payload[field.key] = raw === 'true'
            else payload[field.key] = raw
          }
          await postJson('/config', payload)
          await refresh()
          setEdited(null)
          setMessage({ kind: 'ok', text: '已保存，立即生效。' })
        } catch (error) {
          setMessage({ kind: 'err', text: `保存失败：${error?.message ?? String(error)}` })
        } finally {
          setBusy(false)
        }
      }

      const saveStrategies = async () => {
        if (busy || rows === null) return
        setBusy(true)
        setMessage(null)
        try {
          await postJson('/strategies', {
            default: snapshot.strategies.default,
            hosts: rows
              .filter((row) => row.match.trim() !== '')
              .map((row) => ({
                match: row.match.trim().toLowerCase(),
                label: row.label,
                connections: Number(row.connections),
                proxy: row.proxy,
                note: row.note,
                requiresReservation: row.requiresReservation === true,
              })),
          })
          await refresh()
          setEditedRows(null)
          setMessage({ kind: 'ok', text: '域名策略已保存。' })
        } catch (error) {
          setMessage({ kind: 'err', text: `保存策略失败：${error?.message ?? String(error)}` })
        } finally {
          setBusy(false)
        }
      }

      const updateRow = (index, patch) => {
        setEditedRows(rows.map((row, at) => (at === index ? { ...row, ...patch } : row)))
        setMessage(null)
      }

      const removeRow = (index) => {
        setEditedRows(rows.filter((_row, at) => at !== index))
        setMessage(null)
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16, padding: '4px 0 16px' } },
        h('div', { key: 'title', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          h('p', { style: { ...labelStyle, fontSize: 14 } }, '下载'),
          h('p', { style: hintStyle }, '队列、并发、保存目录、下载引擎与按域名策略。引擎默认动态分块 + 断点续传；完成提示音复用 dsh-turn-chime。'),
        ),

        // Action bar first: the parameter form is long, so its save button must
        // not sit below the fold (2026-12-02 feedback).
        draft === null ? null : h('div', {
          key: 'actions',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            padding: '8px 10px',
            borderRadius: 10,
            background: 'var(--dsw-alias-bg-layer-2)',
          },
        },
          h('button', { type: 'button', style: busy ? { ...buttonStyle, opacity: 0.6 } : buttonStyle, disabled: busy, onClick: saveConfig }, busy ? '保存中…' : '保存参数'),
          h('button', { type: 'button', style: ghostButton, disabled: busy, onClick: () => { void refresh() } }, '刷新'),
          h('span', { style: hintStyle }, dirtyHint === null ? '' : dirtyHint),
        ),

        draft === null ? null : h('div', { key: 'fields', style: { display: 'flex', flexDirection: 'column', gap: 10 } },
          ...FIELDS.map((field) => h('div', {
            key: field.key,
            style: { display: 'flex', flexDirection: 'column', gap: 4 },
          },
            h('label', { style: labelStyle, htmlFor: `dshdl-${field.key}` }, field.label),
            field.kind === 'toggle'
              ? h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 } },
                h('input', {
                  id: `dshdl-${field.key}`,
                  type: 'checkbox',
                  checked: draft[field.key] === 'true',
                  onChange: (event) => setField(field.key, event.target.checked ? 'true' : 'false'),
                }),
                h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, draft[field.key] === 'true' ? '开' : '关'),
              )
              : field.kind === 'select'
                ? h('select', {
                  id: `dshdl-${field.key}`,
                  value: draft[field.key],
                  onChange: (event) => setField(field.key, event.target.value),
                  style: { ...inputStyle, flex: '0 0 auto', width: 180 },
                }, ...field.options.map((option) => h('option', { key: option, value: option }, option)))
                : h('input', {
                  id: `dshdl-${field.key}`,
                  type: field.kind === 'number' ? 'number' : 'text',
                  value: draft[field.key] ?? '',
                  min: field.min,
                  max: field.max,
                  step: field.step,
                  spellCheck: false,
                  onChange: (event) => setField(field.key, event.target.value),
                  style: field.kind === 'number' ? { ...inputStyle, flex: '0 0 auto', width: 120 } : inputStyle,
                }),
            h('p', { style: hintStyle }, field.hint),
          )),
        ),

        h('div', { key: 'strategies', style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h('p', { style: { ...labelStyle, fontSize: 13 } }, '按域名的下载策略'),
          h('p', { style: hintStyle }, '后缀最长命中；连接数是站点特性，不是全局偏好。EX/H@H 实测 10 连接最优（5→10 约 +25%，16 无收益）且固定走代理；勾「占位」表示一次性链接，插件强制立即执行。'),
          rows === null ? null : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            ...rows.map((row, index) => h('div', {
              key: `${row.match}-${index}`,
              style: {
                display: 'grid',
                gridTemplateColumns: '1.3fr 0.5fr 0.6fr 1fr 0.55fr auto',
                gap: 6,
                alignItems: 'center',
                padding: 8,
                borderRadius: 8,
                background: 'var(--dsw-alias-bg-layer-2)',
              },
            },
              h('input', {
                value: row.match,
                spellCheck: false,
                placeholder: 'hath.network',
                onChange: (event) => updateRow(index, { match: event.target.value }),
                style: inputStyle,
              }),
              h('input', {
                type: 'number', min: 1, max: 32, step: 1,
                value: row.connections,
                onChange: (event) => updateRow(index, { connections: event.target.value }),
                style: inputStyle,
              }),
              h('select', {
                value: row.proxy,
                onChange: (event) => updateRow(index, { proxy: event.target.value }),
                style: inputStyle,
              }, ...['auto', 'direct', 'fixed'].map((option) => h('option', { key: option, value: option }, option))),
              h('input', {
                value: row.note,
                placeholder: '备注',
                onChange: (event) => updateRow(index, { note: event.target.value }),
                style: inputStyle,
              }),
              h('label', {
                title: '一次性链接：不排队、不重试、不换出口（插件强制立即执行）',
                style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, whiteSpace: 'nowrap' },
              },
                h('input', {
                  type: 'checkbox',
                  checked: row.requiresReservation === true,
                  onChange: (event) => updateRow(index, { requiresReservation: event.target.checked }),
                }),
                '占位',
              ),
              h('button', { type: 'button', style: smallButton(true), onClick: () => removeRow(index) }, '删'),
              row.stats === null || row.stats === undefined ? null : h('div', {
                style: { gridColumn: '1 / -1', fontSize: 11, opacity: 0.65 },
              }, `实测 ${row.stats.samples} 次 · 平均 ${row.stats.avgMbps} MB/s · 最近退出码 ${row.stats.lastCode}`),
            )),
            h('div', { style: { display: 'flex', gap: 8 } },
              h('button', {
                type: 'button',
                style: ghostButton,
                onClick: () => setEditedRows([...rows, { match: '', label: '', connections: '16', proxy: 'auto', note: '', stats: null, requiresReservation: false }]),
              }, '添加域名'),
              h('button', { type: 'button', style: busy ? { ...buttonStyle, opacity: 0.6 } : buttonStyle, disabled: busy, onClick: saveStrategies }, busy ? '保存中…' : '保存策略'),
            ),
          ),
          h('p', { style: hintStyle }, `默认策略：${snapshot.strategies.default.connections} 连接 · ${snapshot.strategies.default.proxy} · 看门 ${snapshot.strategies.default.slowThresholdKbps} KB/s × ${snapshot.strategies.default.slowGraceSec}s · 最多 ${snapshot.strategies.default.maxAttempts} 次`),
        ),

        message === null ? null : h('p', {
          key: 'message',
          role: 'status',
          style: {
            ...hintStyle,
            color: message.kind === 'ok' ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)',
          },
        }, message.text),
      )
    }

    // ------------------------------------------------------------------ mount

    function apply(ctx) {
      // `sidebar.footer.action` is a list sorted by `order` ascending, and the
      // balance plugin sits at 0/1. A strongly negative order pins this line to
      // the TOP of the foot block: the queue may grow upward with UI work later,
      // and a fixed seat keeps the balance rows from pushing it around.
      ctx.slots.inject('sidebar.footer.action', function* () {
        yield ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'dsh-magikarp-download',
          order: -1000,
        }, FooterLine)
      })

      ctx.slots.inject('shell.overlay', function* () {
        yield ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-magikarp-download.queue',
          order: 20,
        }, QueuePanel)
      })

      // The nav column clips long labels, so the visible name is short even
      // though the identity stays `dsh-magikarp-download`.
      ctx.slots.inject('settings.section', function* () {
        yield ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-magikarp-download',
          order: 35,
          label: '下载设置',
        }, SettingsPage)
      })
    }

    return {
      name: 'dsh-magikarp-download',
      inject: ['slots'],
      apply,
    }
  },
})
