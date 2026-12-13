# dsh-magikarp-download

DSH 侧「下载」这件事的归属者：队列、并发、按域名策略、进程托管、日志、取消/重试、给模型的工具，外加侧边栏底部一行读数。

- 插件名 / 行 id / 设置页 id / 路由前缀：全部是 `dsh-magikarp-download`（显示名与内部 ID 一致）
- 平台：Windows 10/11（用系统自带的 `curl.exe` 与 `taskkill`；fastdl 回退用 PowerShell 7，缺省时回落到 Windows PowerShell 5.1）
- 默认引擎是插件内置的 **chunk 动态分块**（直接驱动系统 `curl.exe`，含认证头与看门狗）；`vendor\fastdl.ps1` 保留为 `engine=fastdl` 的回退
- **状态按任务隔离**：fastdl 回退路径每个任务一个私有状态文件（`jobs\<id>.attempt<n>.state.json`）；chunk 引擎的进度留在内存里，按 jobId 隔离
- 进度、取消、重试、日志、3 天历史都在插件里；旧的 `downloads\current.json` 与整个 `downloads\` 目录**已删除**，插件不读也不写

## 安装

在 DSH 插件管理器里添加安装目标：

```text
github:najizhimo/dsh-magikarp-download
```

本地开发则指向插件目录。装好后停用/启用一次，再刷新页面。

## 界面

**侧边栏底部一行**（`sidebar.footer.action`）

- 位置固定在底部块**最上面**：插槽注册顺序 `-1000`，并且本块带 CSS `order: -10`——余额插件给自己的块设了 CSS `order: -1`，只靠注册顺序会被它压下去（2026-11-28 实测踩到）
- 单任务：`↓ 45.2%  336.7/744.7 MB  11.3 MB/s  剩 33s  代理`
- 多任务：显示**最慢的那条**，行尾挂 `+2`
- 结束：`✓ 完成` / `✗ 失败` 闪 5 秒
- **空闲也不隐藏**：显示 `下载管理 · 10 分钟前`（最后一条结束的时间；相对时间，悬停看绝对时间），点一下打开队列面板看历史
- 上下各一条 1px 分隔线：与上面余额块、下面新增条目分开（颜色取 `--dsw-alias-label-secondary` + `opacity 0.38`；
  `--dsw-alias-border-l1` 是 6% 白，1px 看不见，别改回去）
- 整块常驻（含两条线）；只有真正的「还没有任何记录」时行尾不带时间

**点这一行 → 队列面板**（`shell.overlay`，浮在 footer 上方，不推挤聊天区、不加侧边栏面板）

- 顶部一行**快速调节**：同时下载数 `−/+`、代理模式下拉（`auto/direct/fixed`）——改完即时写配置，不用进设置页
- 每条：名称 / 状态 / 进度条 / 速度与 ETA / 取消 · 重试 · 移除；命中策略与保存路径在 footer 那行的悬停提示里
- 已结束区带**「清理历史」**按钮：点击立即清掉完成/失败/取消的记录与日志（**不删下载的文件**）
- Esc 或点空白关闭

**设置页**（`settings.section`，id `dsh-magikarp-download`，导航名「下载设置」）—— 常用项在浮层里就能调，这里是全量

| 设置 | 默认 | 说明 |
|---|---|---|
| 默认保存目录 | `%USERPROFILE%\Downloads` | 绝对路径，保存前会 `mkdir`，非法路径拒绝 |
| 同时下载任务数 | 8（1–16） | 全局并发闸门 |
| 默认每任务连接数 | 16 | 只在域名策略没写时使用 |
| 下载引擎 | `chunk` | `chunk` = 动态分块；`fastdl` = 回退共享脚本 |
| 分块大小 MB | 8 | chunk 引擎每块大小（1–64） |
| 代理模式 | `auto` | auto=先直连、慢/失败后改代理；direct；fixed |
| 代理地址 | `http://127.0.0.1:7890` | |
| 慢速阈值 / 持续 | 50 KB/s × 30s | 0 = 关看门狗 |
| 历史保留 | 3 天（条数不限） | 按结束时间过期，日志同步清理 |
| 完成提示音 | 关 | 复用 `dsh-turn-chime` 的 `/dsh-turn-chime/audio` |

下方是**按域名的策略表**：域名后缀、连接数、代理、备注，附该域名最近实测（次数、平均 MB/s、最近退出码）。
字段含义、匹配规则、加站点的配方与踩坑：**[docs/STRATEGIES.zh.md](docs/STRATEGIES.zh.md)**（改策略前先读那一页）。
后缀最长命中；EX/H@H 预置 10 连接 + 固定代理 + 不重试（`requiresReservation`：一次性链接不排队，插件自动占位）。

## 给模型的工具

| 工具 | 作用 |
|---|---|
| `download_submit` | 入队；`wait:true` 阻塞到终态。可带 `connections / proxy / cookie / userAgent / referer / sha256 / expectBytes / singleShot / maxMinutes / reservation` |
| `download_status` | 查队列或单条 |
| `download_cancel` | 取消（杀进程树） |
| `download_acquire` | 可选：先占“立即执行位”再取链接（token 120s 过期）。域名策略带 `requiresReservation` 时插件会自己占位，调用方不必先调它 |

技能里原来 `spawn(pwsh, fastdl…)` 的地方，改成 `download_acquire` + `download_submit(wait)` 即可；
`singleShot: true` 的任务不重试、不换代理（EX 归档链接按 IP 计费，换节点等于作废）。

## HTTP（同源，不开新端口）

```
GET    /dsh-magikarp-download/state           侧边栏/工具用的快照
GET    /dsh-magikarp-download/jobs            同 state（显式名）
POST   /dsh-magikarp-download/jobs            入队
POST   /dsh-magikarp-download/jobs/:id/cancel
POST   /dsh-magikarp-download/jobs/:id/retry
DELETE /dsh-magikarp-download/jobs/:id
POST   /dsh-magikarp-download/jobs/clear-finished  # 清掉所有已结束记录（不删文件）
GET    /dsh-magikarp-download/jobs/:id/log?tail=200
POST   /dsh-magikarp-download/acquire         占位
GET/POST /dsh-magikarp-download/strategies    域名策略读写
POST   /dsh-magikarp-download/config          写 volatile 设置
```

写操作只接受本机回环请求；`outFile` 必须是文件路径，目录不存在会创建，同名文件自动加 ` (2)` 避免覆盖。
路由用 `auth: 'anonymous'` 注册（DSH 0.3 起 WebServer 默认要求认证），以便本机脚本直接读 `endpoint.json` 后访问；写操作的回环检查不变。

**端口发现**：DSH 每次重启 Web 端口都会变，脚本/技能读 `%LOCALAPPDATA%\dsh\dsh-magikarp-download\endpoint.json`
（`{origin, route, pid, updated}`，每次启用时重写）即可拿到当前 `origin`，不用猜端口；有 `$env:DSH_WEB_URL` 时优先用它。

## 状态机

```
queued → running → done
             ↓ 退出码 2/3/4/5 或异常（且 attempts 未用尽、非 singleShot）
           queued（重试，auto 模式第二次起改走代理）
             ↓ attempts 用尽 / singleShot
           failed
queued|running --取消--> canceled
```

DSH 重启：`queued` 继续，`running` 标记 `failed(interrupted)` 等人一键重试——不静默重下。


## 引擎：动态分块（默认）与 fastdl（回退）

`config.engine` 选实现，两者对队列是同一个接口（同样的进度、取消、退出码）：

| | chunk（默认） | fastdl |
|---|---|---|
| 分块 | 8 MB 一块（`chunkMb` 可调），**谁下完谁领下一块** | 固定等长 N 份 |
| 慢 peer | 单块连续 15 秒低于 `slowThresholdKbps` → **掐掉重连并从断点续传**（`.resume` 临时文件，失败也不丢已下字节） | 独占一份（600 MB ÷ 5 = 120 MB 尾巴），只能硬等 |
| 分块重试 | 保留已下载字节续传，不重下整块 | 该分段重取 |
| 传输 | 同一个 `curl.exe`、同样的代理/头/cookie | 同左 |
| 整包看门狗 | 5 秒窗口速度低于阈值持续 `slowGraceSec` → 退出码 5；**只剩最后一块时宽限放宽到 ≥240 秒**，避免 99% 被杀后整包重下 | 同阈值（脚本内实现） |
| 错误页防护 | curl 退出 0 但字节数不符 = 拿到 H@H 的 200 错误页（如 `You cannot have any more simultaneous downloads.`，约 48 B）→ **丢弃该块重下**，绝不当作断点续传拼进成品 | 无（旧引擎会把 48 B 拼进分片） |
| 续传越界守卫 | 续传请求拿回整包（200 而非 206）时，`.resume` 大于剩余字节 → **丢弃该块重下**；part 超长同样丢弃，绝不把整包追加进分块 | 无 |
| 不限时 | `maxMinutes: 0` = 整包不设总时限；单块仍有 30 分钟兜底、看门狗照常 | 同语义 |
| 服务器忽略 Range | 立即失败（`range-unsupported`），不会把整包下一遍 | 同左（分片大小不符） |

为什么换：2026-11-28 EX 实测，固定等长分段时多个画廊「前段 5–13 MB/s、尾段 0.1–0.3 MB/s」，
642.9 MB 的 `3797324` 卡在 73% 被人工取消。换成动态分块 + 断点续传后同一画廊 643 MB / 81 块 / 350 秒下完，
尾段仍在 1.3–3.3 MB/s，过程中 4 个分块各失败一次（curl 56/52）也都只重取了 8 MB。

`engine: fastdl` 保留为回退（脚本出问题、或站点行为怪异时）；回退脚本随包内置在 `vendor\fastdl.ps1`，
只改了默认 `-StateFile` 与注释，下载逻辑没有改动。
## 目录

```
dsh-magikarp-download/
├─ index.js                 入口垫片（loader 只认根目录 index.js）
├─ src/host/
│  ├─ index.js              Config、apply、路由/工具接线、过期分片清理
│  ├─ service.js            队列、状态机、占位、历史、统计
│  ├─ engine.js             引擎选择、进度读取、进程树击杀（chunk / fastdl）
│  ├─ chunk-engine.js       动态分块：分段调度、断点续传、看门狗、组装校验
│  ├─ store.js              jobs.json 原子读写与保留策略
│  ├─ strategies.js         域名策略：默认表、校验、最长后缀匹配
│  ├─ routes.js             HTTP 路由
│  ├─ tools.js              download_* 工具（JSON Schema 定义）
│  └─ util.js               原子写、时间、字节格式化
├─ client.js                footer 一行 + 队列面板 + 设置页
├─ cordis.patch.yml
├─ locale/{en,zh}.json
├─ vendor/fastdl.ps1        回退引擎（随包内置）
├─ docs/                    DESIGN / STRATEGIES / DETAIL
├─ LICENSE                  GPL-3.0-only
└─ README.md
```

## 产物落点

| 位置 | 类型 | 寿命 | 清理 |
|---|---|---|---|
| `%LOCALAPPDATA%\dsh\dsh-magikarp-download\` | state | 跨重启 | 删了丢队列与历史 |
| `…\logs\<job>.log` | log | 随任务保留 3 天，1MB 内 | 自动 |
| `…\logs\plugin.log` | log | 只记注册/异常 | 自动 |
| `…\jobs\*.state.json` | 引擎回报 | 任务终态即删 | 自动 |
| `%TEMP%\fastdl-*` | 分片 | 取消/被杀会残留 | 启动时清理 >24h 的 |
| `%TEMP%\dsh-magikarp-download\` | 临时 | run-end | 手动/清理技能 |

启动时把状态目录与日志目录登记到 `%LOCALAPPDATA%\dsh\artifacts\dsh-magikarp-download.jsonl`。

## 排障

| 现象 | 判据 | 处理 |
|---|---|---|
| 工具列表里没有 `download_*` | `logs\plugin.log` 有 `注册工具 … 失败` | 看报错；VERSION 3 起工具用标准 JSON Schema 定义 |
| 任务一直 `queued` | `/state` 里 `counts.running` 已等于 `maxConcurrent` | 调大并发，或等前面的跑完 |
| `failed / interrupted` | DSH 重启时该任务正在跑 | 面板里点“重试” |
| `failed / slow` | 看门狗触发 | 检查代理；EX 站点别再提高连接数 |
| 取消后 `%TEMP%\fastdl-*` 还在 | fastdl 只在正常结束才删分片 | 插件启动时清 >24h 的；也可手动删 |
| 改了 `client.js` 没变化 | 插槽还是旧组件 | F5 |
| 改了 Host 没变化 | 路由/工具行为没变 | 停用再启用插件 |

## 许可证

GPL-3.0-only，见 `LICENSE`。
