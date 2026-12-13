# 设计：把 DSH 侧下载能力收进 dsh-magikarp-download（鲤鱼王）

状态：**v3.0.2 — P0–P2、动态分块引擎、DSH 0.3.0 兼容与依赖收拢已实现并验收（2026-12-13）**；P3（外部编排技能迁移）暂缓，不在近期范围。§1–§13 保留 2026-11-28 的设计与分期，其中已明显过时的事实按现状修订；实现现状见 §14，v3.0 的引擎改动见 §16，0.3.0 兼容与打包见 §17。

---

## 1. 目标与边界

**目标**：让这个插件成为 DSH 里“下载”这件事的唯一所有者——谁在下载、下到哪、多重、多快、成没成、失败了怎么重来，
都在插件里有账可查；技能与模型不再各自 shell 调 `fastdl.ps1` 然后各自记状态。

**做**：任务队列、并发调度、进程托管、状态机、日志、取消/重试、多任务展示、配置页、给 agent 的下载工具/命令。

**不做**：不替换 `curl.exe`（只是把分块调度搬进插件）；**不做整包断点续传/暂停恢复**（EX/H@H 这类站点不给整包续传，做了也用不上；v3.0 只有单块内的断点续传，见 §16）；
不做网页抓取（`webget` 是 fetch 语义，不进来）；不改 DSH 安装目录；
不写受保护目录（如系统备份、设备同步目录）；不做浏览器下载接管（DSH 页面没有下载流）。

## 2. 现状盘点（设计时，2026-11-28）

| 层 | 现在是什么 | 痛点 |
|---|---|---|
| 引擎 | `fastdl.ps1`（现已随插件内置到 `vendor/`）：curl 多连接分段拉取，参数齐全（连接数、代理、Cookie/UA/Referer、sha256、看门狗） | 本身没问题，是很好的执行器 |
| 状态 | 每次运行把进度写进**一个** `%LOCALAPPDATA%\dsh\downloads\current.json` | 单文件，最后写的赢；并发时互相覆盖；结束后不清理，靠 10s 新鲜度过期 |
| 队列 | 无。谁想下谁自己起进程（外部批量脚本、手工命令） | 没有并发上限、没有重试、没有历史、进程挂了没人知道 |
| 策略 | 散在规则里（先直连→换代理、≥20MB 用 fastdl、慢速中止…） | 每条调用方都要自己实现一遍，容易走样 |
| 展示 | 本插件一行读数 | 只能显示一个任务，且只能“看”，不能操作 |

## 3. 目标架构

```
┌──────────────────────────── DSH (Host 进程) ────────────────────────────┐
│  dsh-magikarp-download                                                  │
│                                                                         │
│  ┌── Job Manager ──────────────┐   ┌── Engine Adapter ─────────────┐    │
│  │ 队列 FIFO + 优先级          │   │ spawn/看护/杀进程树            │    │
│  │ 状态机 + 重试策略           │──▶│ 每 job 一个 -StateFile         │    │
│  │ 并发闸门 (maxConcurrent)    │   │ 退出码 → 终态                  │    │
│  │ 去重 (url+outFile)          │   └──────────────┬────────────────┘    │
│  └─────────┬───────────────────┘                  │ pwsh fastdl.ps1      │
│            │                                      ▼                     │
│            │                            curl.exe ×N（引擎不变）          │
│  ┌─────────▼───────────┐  ┌──────────────────┐  ┌──────────────────┐   │
│  │ 存储 jobs.json      │  │ HTTP / WS 路由    │  │ DSH Tools/命令    │   │
│  │ jobs/<id>.state.json│  │ /state /jobs ...  │  │ download_submit…  │   │
│  │ logs/<id>.log       │  │ /events (WS)      │  │ /dl <url>         │   │
│  └─────────────────────┘  └────────┬─────────┘  └──────────────────┘   │
└────────────────────────────────────┼────────────────────────────────────┘
                                     │ 同源、仅本机
                        ┌────────────▼─────────────┐
                        │ Client: footer 一行       │
                        │ + 点开的队列浮层          │
                        │ + Settings「下载」页      │
                        └──────────────────────────┘
```

（下图为 v0.3 的目标架构；v3.0 把执行层换成进程内的 chunk 引擎，队列、路由、界面不变。）

**关键分工**

- **引擎是执行器，不是真相源**：v0.3 先复用 `fastdl.ps1`（支持 `-StateFile` 与 `-NoState`）；v3.0 起默认换成进程内的动态分块引擎，直接驱动 `curl.exe`，fastdl 保留为回退，队列接口不变（§16）。
- **真相源上移**：任务的生命周期（排队/重试/取消/历史）由插件持有，引擎每次尝试只是“一次运行”。
- **状态分两层**：fastdl 回退路径写 `jobs/<id>.state.json`（引擎回报：pid/pct/speed/eta），chunk 引擎的进度只留在进程内的 `live` 表；插件写 `jobs.json`（权威状态与元数据）。
  两者不一致时以插件为准（比如进程已退出但引擎没来得及写终态）。

## 4. 数据模型

```
%LOCALAPPDATA%\dsh\dsh-magikarp-download\
├─ jobs.json                 队列 + 3 天内历史（原子写：.tmp + rename）
├─ strategies.json           按域名的下载策略（可手改，设置页写同一份）
├─ stats.json                每个域名的最近 20 次实测（连接数/耗时/字节/退出码/平均 MB/s）
├─ endpoint.json             当前 Web origin/route/pid（每次启用重写，供外部脚本发现端口）
├─ jobs\<jobId>.state.json   本次尝试的引擎回报（仅 fastdl 回退路径）
└─ logs\<jobId>.log          引擎日志（fastdl stdout/stderr 或 chunk 分块事件；超过 1MB 轮转 .1，超过 3 天删）
```

> 没有 `archive\`：超过保留期的历史直接从 `jobs.json` 丢弃（连同日志），不另存按天归档。
> chunk 引擎不写 `state.json`：进度在进程内 `Engine.live`（按 jobId 隔离），分片落 `%TEMP%\dsh-magikarp-download\<job>.attempt<n>\`，尝试结束即删。

**`downloads\current.json` 已删除**（2026-11-28 主人拍板）：

- 现状：只有 `fastdl.ps1` 写、没有第二个消费者。
- 整合后：**不再需要这个文件**。状态按任务分文件写在插件目录里（`jobs\<id>.state.json`），聚合由插件在内存里做，
  没有任何外部进程需要读那个“最后一次下载”的快照。
- 决定：不再保留只读桥。`%LOCALAPPDATA%\dsh\downloads\current.json` 已移入回收站、空的 `downloads\` 目录已删除，环境记录里的说明也改成了“`-StateFile <path>`”；
  连续 7 天没人往里面写之后，删掉这个文件、删掉 `downloads\` 目录，并把说明改成指向插件目录。
- 插件自己**不写** `current.json`：两份状态就是两个真相源，宁可让老路径彻底死掉。

`jobs.json` 一条记录：

```jsonc
{
  "id": "j_20261128_1130_a1b2",
  "label": "archive-3970855.zip",        // 默认取 outFile 文件名
  "url": "https://…/archive/…",
  "outFile": "C:\\Users\\<user>\\Downloads\\…zip",
  "source": "tool" | "http" | "skill:<name>",   // external 已随旧契约移除
  "state": "queued|running|done|failed|canceled",
  "phase": "probing|downloading|assembling",  // 仅 running 时有意义
  "attempt": 1,
  "maxAttempts": 3,
  "priority": 0,
  "spec": { "connections": 16, "proxy": "auto|none|url", "cookie": null, "ua": null, "referer": null, "sha256": null },
  "progress": { "done": 0, "total": 0, "pct": 0, "speed": 0, "etaSec": -1 },
  "pid": 1234,
  "exitCode": null,
  "attempts": [ { "n": 1, "startedAt": "…", "endedAt": null, "exitCode": null, "reason": null } ],
  "createdAt": "…", "startedAt": "…", "endedAt": "…",
  "error": null
}
```

**状态机**

```
queued ──启动──▶ running ──引擎退出码 0──▶ done
   ▲               │  │
   │               │  └──退出码 2/3/4/5 或被杀──▶ failed ──重试(attempt<max)──▶ queued
   └──重试─────────┘                                   │
                                          attempt 用尽 ──▶ failed（终态，等人处理）
running ──用户取消──▶ canceled（杀进程树，留日志）
```

退出码映射（沿用 fastdl）：`0 done`、`2 分片不全`、`3 大小不符`、`4 sha256 不符`、`5 慢速中止`、其它/被 kill `canceled 或 failed`。

## 5. 关键决策

1. **不做“暂停/继续”，只做取消与重试。** 没有暂停状态：暂停＝丢掉已下字节。v3.0 的 chunk 引擎在**分块级**做了断点续传——慢块/断连后只重取该块剩余字节（`.resume`），但整包仍不能跨进程“接着下”；fastdl 依旧没有续传能力（§16）。
2. **并发默认 8 个任务**（上限 16），每任务连接数默认 16，可配。避免一次把带宽和单 IP 上限吃满。
3. **代理策略集中实现**：`auto` = 第一次直连，失败或慢速中止后第二次起走固定代理（`proxyUrl`，默认 `http://127.0.0.1:7890`）；
   每次尝试记进 `attempts[]`，不再让每个调用方自己写。不专门处理 403（UA/Referer 由任务或策略提供）。
4. **旧契约已废弃**：`downloads\current.json` 不再读也不再写（文件和目录已删）；`source: "external"` 这一路随之移除。
   技能若仍直接调 fastdl，插件看不到这些下载，但也不会打断它们；插件**不写**第二个状态文件。
5. **每任务独立状态**：fastdl 回退路径强制 `-StateFile jobs\<id>.state.json`，不再共用 `current.json`；chunk 引擎把进度放在进程内 `live` 表（按 jobId 隔离），从根上解决“并发时互相覆盖”。
6. **进程托管用 Node 的 `child_process`**（直接 spawn curl / pwsh，退出时 `taskkill /T` 杀树）；
   插件启用时把上次残留的 `running` 一律标 `failed(interrupted)`，不做 pid 复用核对（踩坑 #6）。
7. **UI 不侵入**：footer 仍然只有一行；队列细节放在“点开的小浮层”，参数放 Settings，不再新增侧边栏面板（主人明确不要）。

## 5.1 按域名的下载策略（本次定稿的核心功能）

“连接数开多少”从来不是全局最优，而是**站点特性**：EX/H@H 实测 10 连接最优（5→10 约 +25%，16 无收益），
普通镜像 16 连接能跑满，某些站还要 UA/Referer 才给下载。所以策略是“域名 → 一组参数”，而不是一个全局常量。

```jsonc
// %LOCALAPPDATA%\dsh\dsh-magikarp-download\strategies.json
{
  "version": 1,
  "default": {
    "label": "默认",
    "connections": 16, "minConnections": 2, "proxy": "auto",
    "slowThresholdKbps": 50, "slowGraceSec": 30,
    "maxAttempts": 3, "maxMinutes": 60
  },
  "hosts": [
    {
      "match": "hath.network",            // 后缀匹配，x.y.hath.network 也命中
      "label": "EX / H@H",
      "requiresReservation": true,        // 一次性链接：立即执行、不排队、不重试
      "connections": 10, "minConnections": 2,
      "proxy": "fixed",
      "referer": "https://exhentai.org/",
      "slowThresholdKbps": 200, "slowGraceSec": 90,
      "maxAttempts": 1, "maxMinutes": 0,
      "note": "实测 10 连接最优（5→10 约 +25%，16 无收益）；一次性链接，失败不重下、不换节点"
    },
    {
      "match": "downloadmirror.intel.com",
      "connections": 16, "proxy": "auto"
    }
  ]
}
```

规则：

- **匹配**：域名后缀最长者胜（`a.b.hath.network` 命中 `hath.network` 而不是 `network` 的兜底），都不中就用 `default`。
- **覆盖**：显式提交任务时，`spec` 里的单项覆盖策略（比如临时把某个任务降到 2 连接）。
- **留痕**：`/state` 的每个任务带 `strategy` / `connections` / `proxyMode`（由 URL 现算），排查时能看出命中了哪条、为什么是 10 个连接。
- **头信息**：`referer` 可以写在策略里，任务参数优先；**User-Agent 目前只能按任务传**（策略加载器会丢弃该字段）。
- **Cookie**：当前按任务传 `cookie` 参数，会落在 `jobs.json` 的 `spec.cookie` 里；`cookieRef` + DSH `credentials` 未实现。
- **实测回填**：每个 host 记最近 N 次结果（连接数、平均速度、退出码），设置页显示“10 连接 25–40 MB/s；16 连接被拒”
  这类事实，供人选连接数用；**不自动改策略**（避免一次网络抖动就改坏已验证的最优解）。
- **单个任务不设限**：并发闸门仍然是全局的（默认 8 个任务同时跑，上限 16），域名策略只管“这一条任务内部怎么拉”。

## 6. 接口

**HTTP（同源、仅本机、不开新端口）**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/dsh-magikarp-download/state`、`/jobs` | 同一份快照：`jobs[]`、`active`、`last`、`counts`、`config`、`strategies` |
| GET | `/dsh-magikarp-download/jobs/:id/log?tail=200` | 日志尾（默认 200 行） |
| POST | `/dsh-magikarp-download/jobs` | 入队：`{url, outFile?, connections?, proxy?, cookie?, userAgent?, referer?, sha256?, expectBytes?, singleShot?, maxMinutes?, reservation?, priority?, label?}` |
| POST | `/dsh-magikarp-download/jobs/:id/cancel` | 取消（chunk 置取消标志；fastdl 杀进程树） |
| POST | `/dsh-magikarp-download/jobs/:id/retry` | 重置 attempts 再入队 |
| DELETE | `/dsh-magikarp-download/jobs/:id` | 从历史移除（删状态文件与日志，不动下载成品） |
| POST | `/dsh-magikarp-download/jobs/clear-finished` | 清掉所有已结束（done/failed/canceled）的记录与日志，不动运行/排队任务 |
| POST | `/dsh-magikarp-download/acquire` | 占“立即执行位”（TTL 120s） |
| GET/POST | `/dsh-magikarp-download/strategies` | 域名策略读写 |
| POST | `/dsh-magikarp-download/config` | 写 volatile 设置 |
| ~~GET /jobs/:id~~ | 未实现 | 单条从 `/jobs` 快照里过滤 |
| ~~WS /events~~ | 未实现 | 改用 1s/2.5s 自适应轮询 |

路由在 DSH 0.3 下用 `auth: 'anonymous'` 注册（0.3 起 WebServer 默认要求认证，不声明会 401），
供本机脚本直接访问；写操作仍只接受本机回环请求（`socket.remoteAddress`）；`outFile` 目前只校验是绝对文件路径并确保父目录存在，
**没有目录白名单，也不强制拦截只读路径**——受保护目录（如系统备份、设备同步目录）靠调用方不传，插件不做兜底。

**给模型/技能的工具**（`ctx.get('tools').register({ name, description, parameters, output, execute })`）

| 工具 | 参数 | 返回 |
|---|---|---|
| `download_submit` | `url`（必填）、`outFile`、`connections`、`proxy`、`cookie`、`userAgent`、`referer`、`sha256`、`expectBytes`、`singleShot`、`maxMinutes`、`reservation`、`wait`、`timeoutSec` | 任务摘要（`id/state/phase/pct/speedBps/etaSec/outFile/reason/text`） |
| `download_status` | `jobId?`（省略＝全部）、`includeFinished?` | `{active, jobs[], text}` |
| `download_cancel` | `jobId` | `{ok, state, text}` |
| `download_acquire` | `strategy?`、`note?` | `{granted, token, ttlSec, running, capacity, text}` |

**给人用的命令（未实现）**（`commands.register`）：`/dl <url> [as <name>]`、`/dl status`、`/dl cancel <id>`。
工具已覆盖“让 agent 入队”的诉求，命令留到 P3 与技能一起。

## 7. 界面

### 7.1 footer 那一行（现状保留，只加两件事）

- 单任务时和现在完全一样：`↓ 45.2% 336.7/744.7 MB 11.3 MB/s 剩 33s 代理`。
- 多任务时主行显示**最慢的活跃任务**，行尾挂 `+2`（还有 2 个在跑）。
- 完成/失败各闪 5 秒 `✓` / `✗`（现在是一到终态就消失，看不到“刚刚成了”）。

### 7.2 “浮层”是什么

就是**点 footer 那一行，在它正上方弹出来的一个小面板**（类似右键菜单/Tooltip，浮在界面上方，
不推挤聊天区、不改变侧栏宽度、也不新增侧栏入口）。点空白或按 Esc 关闭。这样“瞄进度”是零成本，
而“管理队列”只在需要时才展开，不占地方。

```
侧边栏                        对话区
  …
  余额            ¥50.41
  今日            ¥5.90
  周末时段——全谷价
  ─────────────────────────
  ↓ 45.2% 336.7/744.7 MB …   ← 点这一行
  ─────────────────────────
  账户    136****30

            ↓ 弹出（浮在上方，不占布局）
        ┌──────────────────────────────────┐
        │ 下载队列                2 进行中 │
        │ 同时下载 − 8 +   代理 auto ▾    │
        │ ● archive_4004925.zip  45% 11.3 MB/s│
        │   [取消] [移除]                  │
        │ ● gfx_win…exe       80%  5.1 MB/s│
        │   [取消] [移除]                  │
        │ 最近结束 · 2          [清理历史] │
        │ ○ kiln.exe          100%         │
        │   [移除]                         │
        └──────────────────────────────────┘
```

浮层里每行：名称 / 状态 / 进度条 / 速度与 ETA；进行中有「取消 + 移除」，失败或取消有「重试 + 移除」，排队只有「移除」。
已结束区最多列 8 条，带「清理历史」按钮：点击立即清掉所有终态记录与日志，不弹确认（不动运行/排队任务，也不删下载的文件）。
没有「打开所在文件夹」，也没有日志尾按钮——日志由 `GET /jobs/:id/log` 提供；命中策略与保存路径只在 footer 的悬停提示里。

### 7.3 Settings → 下载（`settings.section`，id `dsh-magikarp-download`）

| 设置项 | 默认 | 说明 |
|---|---|---|
| 默认保存目录 | 当前下载目录（`%USERPROFILE%\Downloads`） | 文本输入；保存时校验绝对路径并 `mkdir` 父目录，不做试写；没有“浏览…”按钮 |
| 同时下载任务数 | 8（1–16） | 全局并发闸门，与域名策略无关 |
| 默认每任务连接数 | 16（1–32） | 只在域名策略没写时使用 |
| 下载引擎 | `chunk` | `chunk` = 动态分块；`fastdl` = 回退共享脚本 |
| 分块大小 | 8 MB（1–64） | chunk 引擎每块大小 |
| 代理模式 | `auto` | auto = 第一次直连，失败或慢速中止后第二次起走代理；也可固定地址或直连 |
| 慢速看门 | 50 KB/s × 30s | 低于阈值持续 30 秒即中止并换策略重试；0 = 关 |
| 历史保留 | 3 天（条数不限） | 按 `endedAt` 过期；0 = 只留活跃任务 |
| 完成提示音 | **关** | 打开后播放 `/dsh-turn-chime/audio`；未装该插件时静默无声音，不置灰 |
| 域名策略 | 表格 | 域名 / 连接数 / 代理 / 备注，直接编辑 `strategies.json` 的字段；附最近实测速度 |

设置页只放“全局默认”；单站点最优解在域名策略表里，单次任务还可以在提交时覆盖。

## 8. 观测与失败处理

- 慢速看门：`-SlowThresholdKbps 50 -SlowGraceSec 30`（可配），触发即记 `reason: slow` 并按策略换代理重试。
- **未做**：磁盘满/目标不可写预检（起跑前 `stat` + 试写 1 字节）与空间预估（`total × 1.2`）。目前只确保父目录存在，失败靠 curl 退出码与日志暴露。
- 孤儿进程：DSH 重启后 `running` 一律标 `failed(interrupted)`；插件停用/DSH 退出时对仍在跑的 fastdl 进程树统一击杀（chunk 引擎置取消标志）。
- 队列恢复：DSH 重启后 `queued` 继续；原来 `running` 的标 `failed(reason: interrupted)` 并提示一键重试（不静默重下）。

## 9. 产物与清理

| 位置 | 类型 | 寿命 | 清理 |
|---|---|---|---|
| `%LOCALAPPDATA%\dsh\dsh-magikarp-download\` | `state` | 跨重启 | `manual`/`review`，删了丢队列与历史 |
| `logs\` | `log` | 3 天，1MB 轮转 | `selfCleaning: true` |
| `%TEMP%\dsh-magikarp-download\` | 临时（chunk 分片） | attempt 结束 | chunk 自行删；被杀留下的目录由清理技能处理 |
| `%TEMP%\fastdl-*` | 临时（fastdl 分片） | 取消/被杀会残留 | 启动时清理 >24h 的 |

启动时按 `plugin-artifacts.md` 追加登记；`jobs\` 里的引擎状态文件随任务终态清理；
`downloads\current.json` 与 `downloads\` 目录已在 2026-11-28 删除（§4）。

## 10. 分期（每期都能单独验收、单独回滚）

| 期 | 内容 | 估算 | 验收 |
|---|---|---|---|
| P0 ✅ | 多任务聚合：`jobs[]`、footer `+N`、浮层列表 | 0.5 天 | 桩测：多任务取最慢 + `+N` |
| P1 ✅ | 内建队列 + 进程托管 + 取消/重试 + 日志 + 状态机 + 状态目录收进插件 + Settings 页 | 2 天 | 真下 1 个文件跑通；取消实测：16 个 curl 全灭、状态 canceled；队列/重试/占位桩测全绿 |
| P2 ✅ | Tools（submit/status/cancel/**acquire**）+ **域名策略表**（EX 特例 + 实测回填）+ `singleShot`/`expectBytes` + 预约位 TTL | 2 天 | 工具直接入队并跑完 359,995 B；`hath.network` 命中 10 连接/固定代理；占位满员时拒绝、TTL 过期自动释放。`/dl` 命令与 WS 推送未做（改 1s 轮询） |
| P3 ⏸ | 外部编排技能迁移（只产 URL 列表 → 提交队列） | 1 天 | 暂缓，不在近期范围；插件侧接口已就绪 |

~~P4 整包断点续传~~ —— 不做整包暂停/恢复：EX/H@H 本身不支持跨请求续传。v3.0 只做到**分块级**续传（单块被掐断后从断点继续），见 §16；若以后要给“暂停/恢复”做整包语义，再单开一期。

## 11. 风险

- **绕过队列的下载不可见**：技能若仍直接调 `fastdl.ps1`，插件看不到也管不了；迁移完成后应以 `download_submit` 为唯一入口。
- **DSH 升级**：slots/tools/webServer 的 API 变动会波及客户端与服务端两侧（这也是把功能分期、每期可回滚的理由）。
- **带宽争抢**：并发 + 高连接数会拖慢 DSH 自身的模型请求；默认保守。
- **孤儿进程与磁盘**：进程托管 + 空间预检只能降低概率，仍需要日志与“一键清理”。

## 12. 已定 / 待定

**已定（v0.2）**

1. **不做整包断点续传**：没有暂停/恢复；v3.0 的 chunk 引擎只在单块内做断点续传（§16），省掉整包续传那一期。
2. **`current.json` 已退休**：状态全部收进 `%LOCALAPPDATA%\dsh\dsh-magikarp-download\`，老文件与 `downloads\` 目录已删除，插件不写第二份状态。
3. **默认保存目录可配置**，默认仍是当前下载目录（`%USERPROFILE%\Downloads`）。
4. **完成提示音复用 `dsh-turn-chime`**，设置页开关，**默认关**。
5. **历史保留 3 天、条数不限**。
6. **并发/连接数按域名策略走**：EX 的 10 连接是“已验证的特例”，不是全局默认；其它站点用 `default` 策略。
7. 界面形态：footer 一行 + 点开的浮层 + Settings「下载」页（不加侧边栏面板）。

**待定（不影响开工，边做边定）**

1. 域名策略表除了 `hath.network`（EX）和 `downloadmirror.intel.com`，还要预置哪些常用站点？
2. EX 的 Cookie 由调用方按任务传 `cookie`（会落在 `jobs.json`）；`cookieRef` + DSH `credentials` 未实现，P3 再定。
3. 浮层要不要快捷键（例如 `Ctrl+Shift+D`）？
4. 任务完成后要不要顺手做 sha 校验 / 按站点规则改名（EX 的 zip 名带随机串）？
5. 全局并发默认 8（上限 16）；实测 8 已能满足批量下载，是否还需要更高留待实测。

---

## 13. 与外部编排技能的边界

本插件只负责通用下载执行：队列、并发、取消/重试、按域名策略、日志与 `download_*` 工具。
浏览器自动化、站点解锁/取一次性链接、内容整理与命名属于调用方技能，不进入插件。

窄契约保持通用：

```
download_acquire { strategy?, note? }      → { granted, token, ttlSec, running, capacity }
download_submit  {
  url, outFile?, label?, reservation?,
  connections?, proxy?,                    // 不给就按 URL 域名命中策略
  cookie?, userAgent?, referer?,
  expectBytes?,                            // 调用方 HEAD 得到的期望值，下完就地校验
  singleShot?, maxMinutes?, wait, timeoutSec
}                                          → { id, state, phase, pct, speedBps, etaSec, outFile, reason, text }
download_cancel { jobId }                  → { ok, state, text }
```

- **一次性链接不能排队**：调用方先 `download_acquire` 拿立即执行位，取到链接后 `download_submit`；
  `requiresReservation` 的域名由插件自动占位、自动 `singleShot`。
- **下载途中不换出口**：`singleShot` 任务不重试、不换代理，只靠 chunk 的 `.resume`/fastdl 分段重试补断连。
- **失败即止**：退出码非 0 或字节数不符 → `failed`，是否重来由调用方决定。

---

## 14. 实现现状（2026-11-28，P0–P2；引擎见 §16）

**已实现并验收**

| 能力 | 落点 | 验收方式 |
|---|---|---|
| 队列 + 状态机 + 并发闸门 | `src/host/service.js` | `tests/host-queue-test.mjs`（提交/推进/重试/取消/保留） |
| 进程托管 + 进程树击杀 | `src/host/engine.js` | 真下载中取消：16 个 curl 全部消失，状态 `canceled` |
| 每任务私有状态 | 同上 | fastdl 真跑一次：`jobs\<id>.attempt1.state.json` 生成、终态即删；chunk 用内存 `live` 表 |
| 域名策略（最长后缀）+ 实测回填 | `src/host/strategies.js` | `hath.network` → 10 连接/固定代理/不重试；默认 → 16/auto |
| 占位（一次性链接不能排队） | `service.acquire/takeReservation` | 满员 `granted:false`；TTL 120s 过期自动释放；`requiresReservation` 自动占位 |
| HTTP 接口 | `src/host/routes.js` | `POST /jobs` 真跑通；`/config` 走 `configEditor` 即时生效 |
| 工具 | `src/host/tools.js` | `download_submit(wait)` 直接下完 359,995 B |
| footer 一行 + 多任务 `+N` + 完成闪示 | `client.js` | `tests/client-stub-test.mjs` |
| 队列面板（浮层） | `client.js`（`shell.overlay`） | 桩测覆盖注册；交互需 F5 手验 |
| 设置页（参数 + 策略表 + 实测） | `client.js`（`settings.section`） | 桩测覆盖渲染；保存走 HTTP |
| ~~旧 `current.json` 只读桥~~ | 已删除 | 主人 2026-11-28 决定直接废弃 |

**与原设计的偏差（有意）**

1. **WS 推送未做**，改 1s/2.5s 自适应轮询：同源 `fetch` 已够用，少一个长连接故障面。
2. **`/dl` 斜杠命令未做**：工具已经覆盖“让 agent 入队”的诉求，命令留到 P3 与技能一起。
3. **`document.cookie` 直传**：技能把从页面拿到的 cookie 作为 `cookie` 参数传入，暂未接入 `credentials` 服务；
   `jobs.json` 会保存该字段，等 P3 迁移时改成 `cookieRef`。
4. **取消后的分片残留**：fastdl 只在正常结束删 `%TEMP%\fastdl-*`；插件在启动时清理超过 24 小时的分片目录。

**端口发现**：Host 每次启用会把 `{origin, route, pid, updated}` 写进 `%LOCALAPPDATA%\dsh\dsh-magikarp-download\endpoint.json`，
供技能脚本与 `.bat` 启动器定位当前 Web 端口（`DSH_WEB_URL` 在双击启动时不存在）。

**下一步**：P3（技能迁移）暂缓，不在近期范围；插件侧接口已就绪，引擎改造见 §16。

---

## 15. 命名（2026-11-28 定稿）

`dsh-magikarp-download` 既是**正式名称**，也是**内部 ID**，全部对齐：

| 位置 | 值 |
|---|---|
| 包名 / 目录名 | `dsh-magikarp-download` |
| `cordis.patch.yml` 行 id | `dsh-magikarp-download` |
| Client 模块 id | `dsh-magikarp-download` |
| `sidebar.footer.action` 条目 id / order | `dsh-magikarp-download` / `-1000` + 块上 CSS `order:-10`（余额插件用 CSS `order:-1` 抢位，只改注册顺序不够） |
| `shell.overlay` 条目 id | `dsh-magikarp-download.queue` |
| `settings.section` 条目 id / 标签 | `dsh-magikarp-download` / 「下载设置」（导航栏会截断长标签，显示名用短名，ID 不变） |
| HTTP 前缀 | `/dsh-magikarp-download` |
| 状态目录 / artifacts | `%LOCALAPPDATA%\dsh\dsh-magikarp-download\` / `%LOCALAPPDATA%\dsh\artifacts\dsh-magikarp-download.jsonl` |
| 图标 | `icon.png`（鲤鱼王，230×213，94 KB；DSH 支持 svg/png/jpg/webp，≤256 KB） |

旧身份 `dsh-download-progress` 已完全移除：包目录、行 id、路由、状态目录、artifacts 文件、`downloads\` 目录一并清掉。

---

## 16. v3.0：动态分块引擎（2026-12-02）

**为什么换**：固定等长分段时，600 MB 画廊被切成 5 份后，慢 peer 独占 120 MB 的尾巴，整包速度被它拽到 0.1–0.3 MB/s。
2026-11-28 实测 642.9 MB 的 `3797324` 卡在 73% 被人工取消。

**现在**（`src/host/chunk-engine.js`，默认 `config.engine = 'chunk'`）：

- 8 MB 一块（`chunkMb` 可调），worker 数取 `connections`（上限 16），谁下完谁领下一块；只有最后一块可能拖尾，且最多一块。
- 单块连续 15 秒低于 `slowThresholdKbps` → 掐掉该 curl，下一轮从 `.resume` 续传该块**剩余字节**，不重下整块。
- 错误页防护：curl 退出 0 但字节数不符（H@H 的 48 B `You cannot have any more simultaneous downloads.` 一类 200 错误页）→ 丢弃该块重下，绝不拼进成品。
- 续传越界守卫：服务器忽略 Range 回 200 整包、或 `.resume` 比剩余字节长 → 丢弃重下；part 超长同样丢弃。
- 服务器明确忽略 Range（每块都拿回整包）→ 立即 `range-unsupported` 失败，不逐块重下整包。
- 整包看门狗：5 秒窗口速度低于阈值持续 `slowGraceSec` → 退出码 5；只剩最后一块时宽限自动放宽到 ≥240 秒（最少 3 倍）。
- `maxMinutes: 0` = 整包不限时（不创建整包定时器）；单块仍有 30 分钟 `--max-time` 兜底，看门狗照常。
- 无 `content-length` → 退化为单流 curl，不假装分块。
- 组装按块序写目标文件，写前逐块复核大小；组装后校验总字节与 `sha256`。

**验收**（2026-11-28 / 12-02）：同一 643 MB 画廊 81 块 / 350 秒完成；
`tests/chunk-engine-test.mjs` 用本地 Range 服务器验字节、sha、每请求带 Range、临时目录清理、忽略 Range 必失败、取消回传 `canceled`、慢速看门狗回传 5。
真机近期：250–304 MB 的 H@H 画廊约 1 分钟；日志开头的 48 B 错误页会被逐块重试掉，不影响成品。

**回退**：`config.engine = 'fastdl'` 时走包内 `vendor/fastdl.ps1`（包内缺失才退回 `~\.dsh\scripts\fastdl.ps1`），退出码与进度接口不变。
vendored copy 只调整了默认 `-StateFile` 路径与注释，下载逻辑未改。
`engine` / `chunkMb` 是全局设置；工具与 HTTP 入队参数尚未暴露单任务覆盖，需要切换时改全局配置。

**仍然不做**：整包暂停/恢复（跨进程续传）。chunk 的续传只覆盖“同一块在本次尝试内被掐断后继续”，不是“关掉再来”。

---

## 17. DSH 0.3.0 兼容（2026-12-13）

- **路由认证**：0.3.0-rc.1 起 `webServer.register` 默认 `auth: 'required'`；插件路由改为 `auth: 'anonymous'`，否则 `endpoint.json` 的外部脚本与文档里的 `curl` 全部 401。写操作仍由 `socket.remoteAddress` 回环检查保护。
- **兼容声明**：`package.json` 增加 `"engines": { "dsh": "^0.3.0-rc.1" }`，版本升到 `3.0.2`。
- **依赖收拢**：回退脚本内置为 `vendor/fastdl.ps1`（优先于 `~\.dsh\scripts\fastdl.ps1`）；PowerShell 解析顺序为 PS7 → PATH 中的 `pwsh` → Windows PowerShell 5.1。发布包不再包含 `tests/` 与内部并发调研文档。
- **已核对无需改动**：React 19（只用 createElement/hooks）、list slot 行根（无直接子元素选择器）、Slot 标准 props（由运行时注入）、Client 模块 `meta`（可选）、`ctx.tools` 注册与 `configEditor`/`ctx.fiber.entry` 路径。
- **未验证**：界面视觉（footer 位置、浮层尺寸/按钮）需刷新后人工看一眼；数据请求的认证阻塞已随匿名路由解除。
