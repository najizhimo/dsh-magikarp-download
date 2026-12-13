# 按域名的下载策略：编写规范

写给以后要改策略的人（包括别的 agent）。看完这一页就能安全地加一个站点、调一个数值，不用读源码。

- 策略表文件：`%LOCALAPPDATA%\dsh\dsh-magikarp-download\strategies.json`
- 设置页：Settings → **下载设置** → 「按域名的下载策略」（表格可视化编辑，保存即写文件）
- 也可以直接改 JSON 或 `POST /dsh-magikarp-download/strategies`（**每次取快照都会重新读文件，改完立即生效，不用重启插件**）

---

## 1. 它解决什么问题

“连接数开多少”不是全局偏好，而是**站点特性**：EX/H@H 实测 10 个并发分段最优（5→10 约 +25%，16 无收益）；普通镜像 16 连接能跑满；
某些站要 UA/Referer 才给下载；一次性归档链接一旦失败就作废，不能重试、更不能换出口。
所以每个域名可以带一套自己的参数，作业提交时还能再覆盖单项。

优先级（后者覆盖前者）：

```
全局默认（设置页字段）  →  命中域名的策略  →  单次任务参数（download_submit / POST /jobs）
```

---

## 2. 文件结构与完整字段

```jsonc
{
  "version": 1,
  "default": {
    "label": "默认",
    "connections": 16,          // 每任务并行分段数
    "minConnections": 2,        // 降并发时的下限（AutoConnections 用）
    "proxy": "auto",            // auto | direct | fixed
    "slowThresholdKbps": 50,    // 慢速阈值：单块 15s 低于它→掐掉重连；整包低于它才判失败；0 = 关
    "slowGraceSec": 30,         // 整包宽限秒数（只剩最后一块时自动放宽到 ≥240s）
    "maxAttempts": 3,           // 失败重试次数（含首次）
    "maxMinutes": 60,           // 单次尝试超时
    "referer": "",              // 站点要求时填；任务参数优先
    "note": ""
  },
  "hosts": [
    {
      "match": "hath.network",  // 域名后缀，小写，不带协议/路径/端口
      "label": "EX / H@H",
      "connections": 10,
      "minConnections": 2,
      "proxy": "fixed",
      "slowThresholdKbps": 200,
      "slowGraceSec": 90,
      "maxAttempts": 1,         // 一次性链接：不重试
      "maxMinutes": 10,
      "referer": "https://exhentai.org/",
      "note": "实测 10 连接最优（5→10 约 +25%，16 无收益）"
    }
  ]
}
```

| 字段 | 类型 / 取值 | 边界 | 含义 |
|---|---|---|---|
| `match` | 字符串，`^[a-z0-9.-]+$` | 必填、不得重复 | 域名后缀；`a.b.hath.network` 也能命中 `hath.network` |
| `label` | 字符串 | — | 给自己看的名字，界面上显示 |
| `connections` | 整数 | 1–32 | 并行分段数。**站点能承受多少就写多少，不要凭感觉往高写** |
| `minConnections` | 整数 | 1–16，且 ≤ `connections` | 自动降并发时的下限 |
| `proxy` | `auto` / `direct` / `fixed` | — | 见 §4 |
| `slowThresholdKbps` | 整数 | 0–10000，**0 = 关闭** | 喂给两个看门狗：单个分块连续 15s 低于它 → 掐掉重连并断点续传；整包窗口速度低于它持续 `slowGraceSec` → 判失败（退出码 5） |
| `slowGraceSec` | 整数 | 0–600 | 整包宽限：慢速持续多久才判失败。只剩最后一块时自动放宽到 ≥240s，避免 99% 被杀后整包重下 |
| `maxAttempts` | 整数 | 1–5 | **一次性链接必须写 1**；普通镜像 3 足够 |
| `maxMinutes` | 整数 | **0–600，0 = 不限时** | 整包总时限；0 时不定时器，单块仍有 30 分钟兜底 |
| `requiresReservation` | 布尔 | 默认 false | **一次性链接标记**：true 时插件强制该域名任务立即执行——自动占位、自动 `singleShot`、不重试、不换出口；没有空位就拒绝提交并说明原因 |
| `referer` | 字符串 | — | 策略级 Referer；任务参数里有就用任务的 |
| `note` | 字符串 | — | 写实测结论，别写“待优化”这种空话 |

**不会进策略的字段**

- `userAgent`：策略里可写，但通常留空，让任务参数带（不同站甚至不同画廊要求不同）。
- `cookie`：**不写进 strategies.json**，也不建议写进 `jobs.json`。当前由调用方按任务传入（EX 技能从页面取），
  后续会改成 `cookieRef` + DSH `credentials` 服务。
- 输出路径、文件名：属于任务，不属于站点。

---

## 3. 匹配规则

1. 取 URL 的 hostname，转小写。
2. 与 `hosts[].match` 比较：**完全相同，或以 `.match` 结尾**。
3. 多条命中时取 **match 最长**的那条（`x.hath.network` → 命中 `hath.network`，不是 `network`）。
4. 都不中 → `default`。

所以：

- 写 `hath.network` 就能覆盖 `abc.def.hath.network`，不必逐个主机列。
- 不支持通配符、正则、端口、路径；写了会被 `POST /strategies` 拒绝（`域名不合法` / `域名重复`）。

---

## 4. 代理模式与 `auto`

| 值 | 行为 | 什么时候用 |
|---|---|---|
| `direct` | 永远 `-NoProxy` | 直连稳定的镜像（intel 等） |
| `fixed` | 永远走 `proxyUrl`（默认 `http://127.0.0.1:7890`） | 站点对直连不稳、必须固定出口（EX/H@H） |
| `auto` | **第一次尝试直连，失败或慢速被中止后，第二次起改走代理** | 不知道站点脾气的默认值 |

⚠️ `auto` 会换出口，所以**一次性链接（`singleShot`）绝对不能配 `auto`**：`singleShot` 时插件本身只跑一次、
不会重试，但策略里也请显式写 `fixed` 或 `direct`，让读的人一眼知道这个站怎么出去的。

⚠️ `fixed` 不等于“可以中途换节点”。EX 的 `/archive/` 链接按 IP 计费，下载途中切节点 = 链接作废。
插件的 `singleShot` 任务不会主动换出口；人工换节点请先取消任务。

---

## 5. 怎么加一个新站点（配方）

1. **先测，别猜**：用一次真实下载看速度和退出码，观察 `%LOCALAPPDATA%\dsh\dsh-magikarp-download\stats.json`
   或设置页里该域名的“实测 N 次 · 平均 X MB/s · 最近退出码”。
2. **从保守值开始**：`connections: 8`、`proxy: "auto"`、`slowThresholdKbps: 100`、`slowGraceSec: 60`、`maxAttempts: 2`。
3. 在设置页表格「添加域名」→ 填域名/连接数/代理/备注 → 保存；或直接改 `strategies.json`。
4. 跑一次真下载，看 `/state` 里这个任务显示的 `strategy` / `connections` / `proxyMode` 是否就是你要的。
5. 用实测改数值：速度跑满且没被拒就把连接数往上加一档；被拒/超时/部分分片补不齐就往下调。
6. 把结论写进 `note`（例如“实测 10 连接最优；16 无收益”），下一个人才不会重复试错。

**一次性链接站点的固定写法**（`requiresReservation: true` 就是「这条规则由插件执行」，调用方不需要先 `acquire`）

```jsonc
{ "match": "example-archive.test", "requiresReservation": true, "connections": 10, "proxy": "fixed",
  "maxAttempts": 1, "maxMinutes": 10, "slowThresholdKbps": 200, "slowGraceSec": 90,
  "note": "链接一次性/按 IP 计费：不重试、不换节点" }
```

调用方只需取到链接就 `download_submit({ url, expectBytes })`；插件自己占位、自己设 `singleShot`。队列满时提交会被拒绝并说明原因（此时先取消一个任务再重试）。

**普通镜像的固定写法**

```jsonc
{ "match": "downloadmirror.intel.com", "connections": 16, "proxy": "auto",
  "maxAttempts": 3, "note": "支持 Range，多连接可跑满" }
```

---

## 6. 改完怎么验

```pwsh
# 1. 文件合法、默认值/条数符合预期
curl.exe -s http://127.0.0.1:<端口>/dsh-magikarp-download/strategies

# 2. 某个 URL 会命中哪条（看任务视图里的 strategy / connections / proxyMode）
curl.exe -s -X POST http://127.0.0.1:<端口>/dsh-magikarp-download/jobs `
  -H 'content-type: application/json' `
  --data-binary '{"url":"https://x.hath.network/archive/1/a.zip","label":"probe"}'
# 返回的 job.connections / job.proxyMode 就是合并后的结果；验完 DELETE 掉这条任务

# 3. 写坏了的文件不会被采用：非法 JSON/越界数值会被 clamp 或整表拒绝
```

- **clamp**：数值越界不报错，按边界取（`connections` 超 32 当 32；`slowThresholdKbps` 负数当 0）。
- **拒绝**：`match` 空/含非法字符/重复 → `POST /strategies` 返回 400，文件保持原样。
- **手改文件**：下次取快照就生效；写坏了 `loadStrategies` 会回落到内置默认表，不会让队列停摆。

---

## 7. 踩过的坑

| 坑 | 后果 | 正确做法 |
|---|---|---|
| 给 H@H 写 16 连接 | 没有额外收益，反而更容易被对端限速 | 10，实测最优（16 无收益） |
| 因一个 1.3 GB 大合集报 zip 损坏就把连接数降回 5 | 慢一倍，且问题根源不是连接数 | 保持 10；损坏来自 H@H 的 200 错误页被当进度拼接，引擎已丢弃重下 |
| 续传时拿回整包（200 而非 206） | 把 48 B～整包的错误页当进度追加，成品损坏 | 引擎已在追加前比对 `.resume` 与剩余字节，超长即丢弃重下；日志关键字「超过剩余」 |
| 把 `maxMinutes` 写成 0 却仍被 1 分钟杀掉 | 旧代码 `Math.max(1, …)` 会把 0 夹成 1 | 已修；改完确认 `/state.config` 与日志里没有再出现 `超过 1 分钟` |
| 一次性链接配 `maxAttempts: 3` | 链接作废后重试，白跑还多耗流量 | `maxAttempts: 1` + `singleShot` |
| 一次性链接配 `proxy: "auto"` | 第二次尝试换出口，链接按 IP 计费直接失效 | `fixed` |
| `slowThresholdKbps` 给小（如 20） | 正常慢 peer 被误杀 | 200 KB/s × 90s 是 EX 实测值；不熟就 100 × 60 |
| `slowThresholdKbps: 0` 当“更快” | 关掉两个看门狗：慢块不再重连、卡死只能等 `maxMinutes` | 只在信任的镜像上关 |
| 把 cookie 写进 `strategies.json` | 明文长期驻留，换账号后失效还排查不到 | cookie 走任务参数（未来 `cookieRef`） |
| 用 `*.hath.network` 想匹配子域 | 不是通配符语法，会被拒 | 直接写 `hath.network`（后缀匹配） |
| 手改完不验证就批量跑 | 命中错误的策略，速度或成功率崩 | 先单条 `POST /jobs` 看 `strategy` 字段 |
| 同一 peer 上堆 4 个任务（4×10 连接） | 周期性收到 48 B 拒绝页、chunk 反复重试，速度抖动 | 跨任务并发按 peer 限 3 个；拒绝页会被引擎丢弃重下，不会报 job 失败 |

---

## 8. 与其它配置的边界

- **全局并发**（`maxConcurrent`，1–16，默认 8）与策略无关：策略只管“一条任务内部怎么拉”。批量同时下多少、怎么避开 48 B 拒绝，属于调用方编排与实测调参，不在策略表里。
- **默认连接数**（设置页 `connections`）只在策略没写时才用；写了就不看它。
- **引擎与分块大小**（`engine` / `chunkMb`）是全局设置，不按域名配；单次任务可用 `engine` / `chunkMb` 覆盖（走 HTTP `POST /jobs` 的任务 spec，`download_submit` 工具暂未暴露这两个参数）。
- **`auto` 的出口地址**来自设置页 `proxyUrl`，不是策略字段。
- **历史保留 3 天**、日志随任务：与策略无关。
- `stats.json` 只记录事实（连接数、耗时、字节数、退出码、平均 MB/s），**不会自动改策略**——
  一次网络抖动不该推翻已经验证过的数值，改不改由人决定。
