# 项目架构与模块划分

> 说明仓库的分层、目录职责、依赖方向，以及「新增/修改功能该改哪里」。
> 与 `docs/cli.md`（命令/面板细节）、`docs/config.md`（配置字段）、`docs/tui-manual.md`（面板使用）、`docs/api.md` / `docs/ops.md`（对外接口与操作 schema）互补。

## 1. 核心原则

- **ops 是用例的单一事实源**：网页、CLI/TUI、程序化 API 共用 `ops/` 里的同一份操作定义（参数 schema + 业务编排 + 统一返回），HTTP 路由与 CLI 命令只是薄壳。
- **`lib/` 只做领域能力**：业务模块不感知 HTTP / CLI / 前端，可被任意入口复用。
- **`app.js` 是唯一装配点**：`createApp()` 把 config、各 `lib` 服务、`EventBus`、ops 注册表装到一起；`server.js` 与 `index.js` 都从这里拿同一套服务与 ops。
- **前端无打包器**：经典脚本按固定顺序加载，共享全局词法环境；新代码按职责放进对应文件，不重复声明顶层名字。
- **变更必须有记录**：任何改动同时更新 `docs/CHANGELOG.md`（简要）与 `docs/work-log.md`（详细操作），规范见 `docs/README.md`「变更记录规范」。

## 2. 总体分层

```
┌───────────────────────────── 入口层 ─────────────────────────────┐
│ cli/index.js（CLI/TUI 启动）  server.js（HTTP 服务）  index.js（程序化 API）│
└───────┬──────────────────────────────┬──────────────────────────┘
        │                              │
┌───────▼──────────────┐   ┌───────────▼───────────────────────────┐
│ lib/cli/  CLI 能力层  │   │ 传输层                                 │
│ commands / catalog    │   │ transport/http/*.js  按域路由薄壳       │
│ tui / help-render /   │   │ transport/events.js  EventBus + SSE    │
│ complete / correct /  │   │ lib/server/*-routes.js  B 站 / 日志路由  │
│ config-utils / theme  │   │ server.js  中间件 + 未外移的核心路由     │
└───────┬──────────────┘   └───────────┬───────────────────────────┘
        │                              │
        │                    ┌─────────▼──────────┐
        │                    │ ops/ 用例层（168 个）│
        │                    │ registry 校验 + 执行 │
        │                    │ 统一 {ok,data,error, │
        │                    │       code,hint}     │
        │                    └─────────┬──────────┘
        │                              │
┌───────▼──────────────────────────────▼───────────────────────────┐
│ app.js  createApp()：config + lib 服务 + ops 注册表 + EventBus     │
└───────────────────────────────┬──────────────────────────────────┘
                                │
┌───────────────────────────────▼──────────────────────────────────┐
│ lib/*.js 领域模块（下载 / 音源 / 试听 / 播放器 / 歌词 / 动态封面 /   │
│ 一起听 / B 站 / 账号 / 日志 / 配置 / 存储 / providers/…）           │
│ 数据：data/*.json（原子写 + 防抖）  外部：网易云 / UNM / 洛雪 / 云信…  │
└──────────────────────────────────────────────────────────────────┘

public/ 前端（独立运行在浏览器侧，只通过 HTTP / SSE 与后端交互）
tools/ 独立脚本（检查/修复/编码/文档生成/编辑护栏）  tests/ 单元与契约测试
```

## 3. 目录与模块职责

### 3.1 入口与装配

| 文件 | 职责 |
|---|---|
| `app.js` | `createApp(overrides)`：延迟 require 各 `lib` 服务，创建 `EventBus` 并接入 `manager` / `biliManager` / `preview` / `logger`，注册全部 ops，恢复持久化的一起听房间；返回 `services`（即 ops 的 `ctx`）。 |
| `server.js` | Express 装配：监听鉴权、请求日志/请求号、错误统一补齐、静态资源、核心与未外移路由、`/api/events` SSE、启动/停止与导出（`require.main !== module` 时不监听）。 |
| `index.js` | 程序化门面：`createApp` 后把搜索/详情/歌词/直链/下载/任务/库/错误/配置/队列/试听/AMLL/动态封面等能力导出为函数，并导出底层模块与 `server`；`require` 即用，不监听端口、不开浏览器。 |
| `cli/index.js` | CLI 启动入口：解析 `--port / --host / --no-tui / --no-open / --exec / --level` 等参数，启动 HTTP 服务、拉起 TUI 面板、就绪后开浏览器；`/restart` 时收尾并以退出码 75 交给启动器或自行拉起新进程。 |

### 3.2 `lib/` 领域模块

| 域 | 模块 | 职责 |
|---|---|---|
| 基础 | `config.js` `logger.js` `ready.js` `restart-state.js` | 配置加载/保存（`DEFAULTS` 唯一默认值）；日志环形缓冲 + 落盘 + 订阅 + `AsyncLocalStorage` 链路上下文；/api/health 就绪探测；重启前后播放进度快照。 |
| 存储/缓存 | `store.js` `errorlog.js` `cache.js` `audio-cache.js` | 音乐库索引与原子落盘；下载错误日志；分域缓存（TTL/代际）；试听音频磁盘缓存。 |
| 账号/平台 | `accounts.js` `netease.js` `netease-risk.js` `qishui.js` `platforms.js` `providers/` | 网易云多账号与 API 封装（含 raw/eapi 通道与动态 `checkToken`）；风控防护层（身份统一 / 设备指纹 / 请求节流 / 熔断与通道冷却 / 播放链接通道路由，状态落盘 `data/netease-risk.json` 与 `data/netease-fingerprints.json`）；汽水音乐搜索/直连下载/扫码登录；多平台搜索统一入口；自研音源 provider（24bit / rezenonance / gdstudio / lx-source / lrclib / musicbrainz / acoustid / search 各平台）。 |
| 下载 | `downloader.js` `net.js` `rate-limit.js` `task-store.js` `flac-tail.js` `source-blacklist.js` `multisource.js` `unm.js` `unm-proxy.js` `lx-manager.js` | 下载任务编排、取链与音质降级、元数据注入、错源校验；连接池/Range 分片/续传/限速；任务快照与断点续传；FLAC 尾部残帧修复；换源链（UNM / 自研 provider）与洛雪音源管理。 |
| 歌词 | `lyric.js` `lyrics.js` `lyrics-sources.js` `lyrics-batch.js` `ttml.js` `ttml-db.js` | 歌词获取与应用；多源聚合（网易/汽水/LRCLIB/LrcApi）择优；后台批量补词；TTML / 增强 LRC 逐字解析与 AMLL TTML DB 拉取。 |
| 试听/播放 | `preview.js` `player.js` `queue.js` `amll.js` `volume-bridge.js` `dynamic-cover.js` | 试听会话与流式代理；后端 ffplay 本机出声；播放队列；AMLL Player WS 协议 V2 同步；音量桥接；动态封面（Apple Music / Spotify Canvas）抓取与缓存。 |
| 一起听 | `listen-together.js` `listen-together-multi.js` `listen-together-im.js` `listen-together-invite.js` | 房间客户端状态机（双人/多人、持久化恢复、指令跟随与回显过滤）；多人房 client；云信 IM 桥（SDK 懒加载 + HTTP 降级）；私信邀请解析纯函数。 |
| B 站 | `bili.js` `bili-accounts.js` `bili-meta.js` `bili-library.js` `bili-download.js` | B 站 API、多账号、收藏夹、元数据匹配、下载库与下载队列。 |
| 工具 | `secret-vault.js` `maintenance.js` `library-tools.js` `subscriptions.js` `scheduler.js` `backup.js` `ffmpeg-install.js` `ncm.js` `ffmpeg.js` `zip.js` `http-utils.js` `browser.js` `browser-login.js` `web-themes.js` `hitokoto.js` `ascii-art.js` `tui.js` `song-sync.js` | NCM 解密、ffmpeg/ffplay 路径解析、打包 ZIP、HTTP 工具、打开浏览器/浏览器登录抓凭证、网页配色、一言、终端小工具（`lib/tui.js` 供独立脚本复用，与 `lib/cli/tui.js` 不同）、歌曲自检核心。 |

### 3.3 `ops/` 用例层（当前 202 个，23 个域；2026-12-19 新增 maintenance / subscriptions / scheduler）

- `ops/registry.js`：`define / run / runSync / describe / list / has`。按 `params` schema 做类型、必填、默认值、枚举、范围校验；`run` 永远返回 `{ ok, data?, error?, code?, hint? }`，不向调用方抛异常；自动把 `reqId / songId / op` 写入日志链路上下文。
- `ops/_helpers.js`：`define / s / n / b / arr / obj` 等 schema 简写与库记录、歌曲对象工具。
- `ops/index.js`：`DEFS` 集中登记全部定义，`registerAll(ctx)` 注册进注册表（即 `services.ops`）。

| 域目录 | 代表操作 |
|---|---|
| `config/` | `config.get`（`scope=full|web`，web 脱敏）、`config.set`（按域白名单/归一化）、`config.export / config.import / backup.create / backup.list` |
| `maintenance/` | `maintenance.albumOrganize / fileIntegrity / lrcAudit / lrcFix / jobs / job / cancel / tools`（子进程跑 `tools/` 四个脚本，后台任务可轮询） |
| `library/`（工具） | `library.duplicates / rename / exportPlaylist / playlists` |
| `scheduler/` | `subscriptions.list / add / remove / check`、`scheduler.status / run` |
| `search/` `netease/` | `search.query / search.platform / search.platforms`、`netease.album / playlist / resolve / songDetail / artist* / likedSongs / dailySongs` 等 |
| `url/` `download/` `tasks/` | `url.resolve`、`download.create`、`tasks.create / list / get / cancel / resume / remove` |
| `queue/` `preview/` `audio-cache/` | 播放队列操作、试听 `status/start/progress/stop/control` 与 AMLL 控制、试听缓存统计/清理 |
| `lyric/` | `lyric.get / apply / refetch / ttml`、`lyrics.batchStart / batchStatus / batchList / batchCancel` |
| `library/` `errors/` `files/` `sources/` `cache/` | 音乐库/错误日志增删与重下、下载目录文件列表、音源列表、缓存统计与清空 |
| `cover/` | 动态封面查询/抓取/登录/首帧、`cover.view`、`pack.create` |
| `accounts/` `qishui/` `system/` | 网易云账号切换/退出/删除与扫码、汽水扫码登录/退出、NCM/洛雪/24bit/UNM 代理/引擎状态/主题等系统能力 |
| `bili/` | B 站登录、收藏夹、解析、下载、元数据、音乐库操作 |
| `listen-together/` | `lt.status / create / join / leave / report / invites.scan`，多人房 `lt.multi.*`，聊天 `lt.chat.*`，`lt.im.status`，邀请 `lt.invite.send / contacts` |

写法约定：

```js
module.exports = {
  name: '域.动作',
  domain: '域',
  title: '一句话标题',
  desc: '说明（用于文档/自省接口）',
  params: { id: { type: 'string', required: true, nonEmpty: true, desc: '…' } },
  cli: '/命令名',          // 可选：声明对应 CLI 命令，供 doctor 校验落差
  run(ctx, params) { /* 编排 ctx.* 业务模块，返回数据或自描述结果 */ },
};
```

### 3.4 传输层

| 位置 | 职责 |
|---|---|
| `transport/http/config.js` | `GET/POST /api/config` |
| `transport/http/library.js` | `/api/history*` |
| `transport/http/tasks.js` | `/api/download`、`/api/tasks`、`/api/task/:id*`、`/api/errors*` |
| `transport/http/preview.js` | `/api/preview/status|start|progress|stop|control` |
| `transport/http/search.js` | `/api/search`、`/api/platforms`、`/api/platform/search`、`/api/album`、`/api/playlist`、`/api/resolve` |
| `transport/http/lyrics.js` | `/api/lyric/ttml`、`/api/lyric/batch*` |
| `transport/http/qishui.js` | `/api/qishui/qr/*`、`/api/qishui/login-status`、`/api/qishui/logout` |
| `transport/http/system.js` | `/api/files`、`/api/sources`、`/api/cache*`、`GET /api/ops`（操作自省） |
| `transport/http/listen-together.js` | `/api/listen-together/*`（双人/多人/聊天/私信邀请）与 `/api/listen-together/events` SSE |
| `transport/events.js` | 统一事件总线：接入任务/B 站/试听/日志事件源；`/api/events?topics=task,preview,bili,log&since=` 单一 SSE 出口；日志主题支持 `since` 补发。 |
| `lib/server/bili-routes.js` | `/api/bili/*` 路由模块，`registerBiliRoutes(app, ctx)` 注入依赖。 |
| `lib/server/log-routes.js` | `/api/logs*`、`/api/web-themes`、`/api/debug/info`。 |
| `server.js` 内保留 | 中间件（鉴权、请求号/日志、错误补齐、静态资源、未知 `/api` 兜底、全局异常兜底）与尚未外移的路由：健康检查、登录状态、账号/扫码、歌手/专辑批量下载、我的音乐、试听流与旧 SSE 别名、歌词查看/应用、动态封面插件接口、打包、NCM、24bit、UNM 代理、洛雪音源管理、`/api/events` 等。新增大块路由应优先放到 `transport/http/<域>.js` 或 `lib/server/<域>-routes.js`。 |

### 3.5 CLI 层（`lib/cli/`）

| 文件 | 职责 |
|---|---|
| `cli/index.js` | 进程入口：启动服务、拉起 TUI、就绪后开浏览器、`/restart` 重启。 |
| `commands.js` | 命令处理函数集合（`createCommands().execute(line)`）、后台任务、`liveProgress()` 等；只通过 `index.js`（进而 ops/API）操作业务。 |
| `catalog.js` | 纯数据：别名、帮助分组、`COMMAND_DOCS` 参数卡、`COMPLETION_META`、`TUI_RULES`、合法值。 |
| `help-render.js` | `/help`、`/manual` 的折行、对齐、表格、参数卡渲染（纯渲染）。 |
| `correct.js` | `/fuck` 的模糊匹配与纠错工具（纯计算）。 |
| `config-utils.js` | 配置点号路径解析、值校验/类型转换、嵌套深合并、脱敏。 |
| `complete.js` | Tab 补全引擎（ghost 提示与候选循环）。 |
| `manual.js` | `docs/tui-manual.md` 的 Markdown 解析与章节检索。 |
| `progress.js` | 统一现代进度条 `renderBar()`。 |
| `theme.js` | 17 套终端配色预设与 `/theme`。 |
| `tui.js` | 全屏面板布局、键处理、日志滚动、热更新。 |

### 3.6 前端（`public/`）

按 `public/index.html` 的顺序加载（带 `?v=` 版本查询，改动后同步更新版本号）：

1. 内联首屏主题脚本（避免刷新闪配色）
2. `js/core.js`：全局 `state`、`api()`（超时/非 JSON 兜底/hint 拼接/令牌自动携带）、`apiUrl()`、`esc`/`fmtDur`/`fmtSize`/`toast`/`hms` 等基础能力
3. `js/debug.js`：后端日志调试面板（筛选、SSE 订阅、级别切换、复制/清空）
4. `js/list-view.js`：按 key 复用 DOM 的列表 patch（搜索结果、音乐库列表）
5. `js/list-view.module.mjs`：同一实现的 ES module 具名导出
6. `app.js`：主业务（搜索、下载、任务卡、设置、主题/外观、队列、试听/一起听界面、账号等）
7. `bili.js`：B 站面板
8. 页面级内联启动脚本

### 3.7 工具、测试与其他目录

- `tools/`：独立脚本与运维工具——检查/修复（`album-check.js` `album-audit.js` `file-integrity.js` `song-sync.js` `song-sync-cli.js` `lrc-audit.js` `lrc-fix.js` `lrc-match.js` `meta-audit.js` `meta-fix.js` `meta-sources.js` `flac-tail-fix.js` `album-organize.js`）、文档与校验（`gen-ops.js` `doctor.js` `edit-guard.js`）、启动辅助（`open-when-ready.js`，`cmd-encode.js` 与 `cmd-src/` 负责 `.cmd` 的 GBK+CRLF 转码），以及 `amll-mock.js` 等。
- `tests/unit/`：`core.test.js`、`netease-raw.test.js` 与 5 个一起听测试（`listen-together*.test.js`）；`tests/contract/`：`api.test.js`、`auth.test.js`、`helpers.js`。
- `data/`：运行期配置与数据（`config.json`、音乐库/错误日志/任务快照/账号/缓存等，JSON + 原子写 + 防抖）。
- `docs/`：使用与实现文档；`CHANGELOG.md`（简要）+ `work-log.md`（详细）记录每次改动，`README.md` 为索引与规范入口。
- `references/`：只读外部参考仓库（不参与运行/测试）；`trash/`：归档区；`amll extension/`：AMLL Player 插件源码与安装脚本；`resourcepacks/`、`output/`：资源与默认下载输出。
- 根目录 `.cmd`（`启动CLI版.cmd`、`停止服务.cmd`、`歌曲自检.cmd`、`专辑核对.cmd` 等）必须 GBK + CRLF，改模板后运行 `npm run cmd:check`。

## 4. 主要链路

### 4.1 HTTP 请求

```
浏览器 / 插件 / 脚本
  → server.js 中间件：
       JSON 解析（2mb，非法 JSON 返回 {ok:false}）
       → 监听鉴权（仅非回环来源且开启令牌时校验 X-App-Token / ?token= / app_token Cookie）
       → 请求号与日志（X-Request-Id；logger.runWith({reqId})；慢/失败请求标记）
       → 错误响应补齐（{ok:false} 自动补 stage / hint / code / reqId）
       → 静态资源（js/css/html 禁缓存）
  → transport/http/<域>.js 或 lib/server/*-routes.js 或 server.js 内路由
  → ops.run/runSync(name, params)（或 sendOp(res, …) 映射回旧响应形状）
  → lib/*.js 领域模块 → 网络/文件/数据
  → { ok:true, ...data } / { ok:false, error, code, hint, reqId }
```

- 薄壳路由只做「取参 → 调 ops → 映射响应」，不复制业务校验；对外路径与字段保持稳定（旧响应形状兼容）。
- 同步接口可以用 `runSync`；异步操作用 `run`/`await`，`runSync` 遇到 Promise 会返回错误码 `EASYNC`——改异步后要同步检查调用方（含 `server.js` 路由的 `wrap`）。

### 4.2 CLI 命令

```
用户输入 → cli/index.js（TUI / 普通模式 / --exec）
        → lib/cli/commands.js createCommands().execute(line)
             ├─ 解析 token / 选项
             ├─ catalog.js（别名/帮助/补全/TUI 规则）
             ├─ correct.js（/fuck 纠错）
             ├─ config-utils.js（/config 路径与校验）
             └─ index.js API → ops.run/runSync → lib/*
        → logger → 内存缓冲 → TUI / SSE / 文件日志
```

### 4.3 程序化 API

```
require('./index.js') → createApp()（共享 services / ops / EventBus）
  → 搜索/详情/歌词/直链/下载/任务/库/错误/配置/队列/试听/AMLL/动态封面…
  → 需要 HTTP 时调用 nm.server.start({ port, quiet }) / nm.server.stop()
```

### 4.4 实时事件

- 事件源：下载任务（`task-*` / `song-*`）、B 站任务（`task-*` / `item-*`）、试听（`state` / `command`）、日志（`log`）。
- `transport/events.js` 的 `publish(topic, event, data)` 统一发布；`GET /api/events?topics=task,preview,bili,log` 订阅：
  - 默认 `topics=task` 时事件名保持旧名（`task-start`、`song-done`…）；
  - 其它主题带前缀（`preview.state`、`bili.task-start`），日志统一 `event: log`，支持 `since` 补发最近 500 条；
  - 连接首帧 `: connected` 注释 + 15s 心跳注释。
- 旧 SSE 路径（`/api/preview/events`、`/api/bili/events`、`/api/logs/stream`）保留为兼容别名；一起听使用独立 SSE `/api/listen-together/events`（首帧 `state`，后续命名事件 `chat / chat-status / im-status / multi-state`）。

### 4.5 一起听房间客户端（复杂域示例）

- `lib/listen-together.js`：单例 `getInstance({ config, netease, preview, logger, queue })`；状态机 `idle → hosting/joined（失效转 expired）`，负责建房/进房/心跳/轮询/指令跟随与回显过滤/列表同步上报/持久化恢复（`resumePersisted`）/账号切换或退出前退房；对多人房委托 `lib/listen-together-multi.js`。
- `lib/listen-together-multi.js`：`MultiRoomClient`（创建/加入/状态/心跳/退出/队列/歌曲操作），写操作注入动态 `checkToken`。
- `lib/listen-together-im.js`：`ListenTogetherIM`（EventEmitter），懒加载 `@yxim/nim-web-sdk` 连接聊天室；凭证仅存内存；SDK 不可用或本机网络不通时降级 HTTP 轮询/发送。
- `lib/listen-together-invite.js`：私信文本邀请链接分类、提取、去重纯函数。
- 对外经 `ops/listen-together/ops.js`（`lt.*`）、`transport/http/listen-together.js`、前端试听播放条面板与 CLI `/listen-together`（`/lt`）暴露；不提供随机匹配，不代发邀请。完整技术说明见 [listen-together-tech.md](./listen-together-tech.md)。

## 5. 依赖边界与约定

| 位置 | 允许做 | 不要做 |
|---|---|---|
| `lib/*.js`（业务） | 读写数据/网络/文件、导出类与纯函数 | 依赖 `lib/cli`、前端或 Express |
| `app.js` | 装配 services、EventBus、ops | 写具体业务逻辑 |
| `ops/<域>/` | 参数 schema + 编排 `ctx.*` 业务模块 | 直接读写 `req/res`、直接发 SSE |
| `transport/http/*` `lib/server/*` | 取参、调 ops、映射响应、注册路由 | 复制业务校验；引用 `server.js` 局部变量；直接 `app.listen` |
| `index.js` | 聚合 API 门面、导出 ops 与底层模块 | 隐式监听端口 / 打开浏览器 |
| `lib/cli/commands.js` | 参数解析、命令编排、日志输出 | 直接改下载器/队列内部状态（走 api/ops） |
| `lib/cli/catalog.js` | 纯数据表 | require `commands.js`（避免循环） |
| `lib/cli/help-render.js` / `correct.js` / `config-utils.js` | 纯渲染 / 纯计算 / 配置校验 | 产生副作用或执行命令 |
| `public/js/core.js` | 无业务基础能力 | 依赖 `app.js` 顶层执行期就需要的函数（运行时回调可用） |
| `public/app.js` / `bili.js` | 页面业务 | 重复声明 core/debug/list-view 已定义的顶层名字 |

其他全局约定：

- **配置**：默认值只在 `lib/config.js` 的 `DEFAULTS`；`ops/config/set.js` 按域提供归一化/白名单（如 `normalizeListenTogetherPatch`、`normalizePreviewPatch`、`normalizeLyricsPatch`、`normalizeUnmPatch`）；web 入口读配置用 `scope=web` 脱敏，cookie/凭证不回传明文、留空表示不改。
- **日志与追踪**：`logger.runWith({reqId, songId, op}, fn)` 基于 `AsyncLocalStorage`，`ops/registry.js` 自动注入 `op/reqId`；`logger.recent({reqId})` 可按链路过滤；前端日志面板与 SSE 消费同一份缓冲。
- **安全**：默认只监听 `127.0.0.1`；`--host=0.0.0.0` 时生成一次性访问令牌，非回环请求需带令牌，首次通过后种 `app_token` HttpOnly Cookie；`/api/cover-*` CORS 只回显白名单来源；日志/快照/SSE 不记录 cookie、token、IM 凭证等敏感信息。
- **数据层**：保留 JSON + `.tmp → rename` 原子写 + 防抖（`store.json` / `errorlog.json` / `tasks/*.json` 等），外部脚本可直接读取；暂不迁移 sqlite。
- **文档生成**：`docs/ops.md`、`docs/ops-cli.md`、`docs/api.md` 的 ops 章节由 ops 参数 schema 生成（`npm run docs:ops`），`npm run docs:ops:check` / `npm run doctor` 校验过期；`/help <命令>` 参数卡与 Tab 补全选项也来自同一 schema。
- **`.cmd` 编码**：批处理必须是 GBK + CRLF（模板放 `tools/cmd-src/`，用 `tools/cmd-encode.js` 转换/校验，`npm run cmd:check`）。
- **文档记录**：按 `docs/README.md`「变更记录规范」，同一次改动在 `docs/CHANGELOG.md`（简要功能叙述）与 `docs/work-log.md`（详细操作）各写一条、标题逐字一致、倒序置顶。

## 6. 新增功能检查清单

1. **ops 操作**：在 `ops/<域>/` 写定义（`name/domain/title/desc/params/cli/run`）→ 在 `ops/index.js` 的 `DEFS` 登记 → `npm run docs:ops` 更新生成文档 → `npm run docs:ops:check`。
2. **HTTP 接口**：优先新建/修改 `transport/http/<域>.js`（`registerXxxRoutes(app, ctx)`）并在 `server.js` 注册；取出参 → `ops.run/runSync` → 映射响应；同步更新 `docs/api.md` 并冒烟请求验证（`npm run doctor` 会核对前端字面量路由）。
3. **CLI 命令**：`commands.js` 处理函数 → `catalog.js` 的 `COMMAND_ALIAS`、`COMMAND_DOCS`、`COMPLETION_META`、`HELP_GROUPS/HELP_MORE`（按需）→ `docs/cli.md` → `docs/tui-manual.md`（若涉及面板行为）。
4. **配置项**：`lib/config.js` `DEFAULTS` → `ops/config/set.js` 归一化白名单 →（TUI 项同步 `catalog.js` 的 `TUI_RULES` 与 `tui.js`）→ `docs/config.md` §4.1 / `docs/tui-manual.md`。
5. **前端**：基础能力进 `core.js`，调试面板进 `debug.js`，keyed 列表进 `list-view.js`，业务进 `app.js`（B 站进 `bili.js`）→ 更新 `index.html` 的 `?v=` 版本号 → 无头浏览器冒烟（无运行时异常、关键元素/函数存在）。
6. **实时事件**：新事件源在 `transport/events.js` 的 `attach()` 接入并统一命名空间；不要往 `server.js` 加新 SSE 路径。
7. **测试**：同步更新 `package.json` 的 `test`（语法检查清单）、`test:unit`、`test:contract`（显式文件列表，不同步就不会被执行）；跑 `npm test`、`npm run test:unit`、`npm run test:contract`、`npm run doctor`。
8. **文档与记录**：更新对应功能文档；最后在 `docs/CHANGELOG.md` 与 `docs/work-log.md` 顶部同时追加同标题条目。

## 7. 测试与校验命令

| 命令 | 作用 |
|---|---|
| `npm test` | 全量 `node --check` 语法检查（显式文件清单）+ `require('./index.js')` 入口冒烟。 |
| `npm run test:unit` | 单元测试：`tests/unit/core.test.js`、`netease-raw.test.js`、`listen-together*.test.js`（5 个）。 |
| `npm run test:contract` | 契约测试：`tests/contract/api.test.js`、`auth.test.js`；`helpers.js` 用临时 `NETEASE_APP_ROOT` + `start.port=0` 拉起真实 `server.js` 子进程断言真实路由。 |
| `npm run doctor` | 体检：语法/入口/依赖/ffmpeg/目录与配置/端口/路由差集/ops-CLI 差集/生成文档一致性。 |
| `npm run docs:ops` / `docs:ops:check` | 生成 / 校验 schema 驱动的 ops 文档。 |
| `npm run cmd:check` | 校验 `.cmd` 均为 GBK + CRLF。 |
| `npm run guard:lock|check|unlock` | 编辑护栏：目录锁 + 文件 mtime/size 快照检测并行写入（冲突只告警）。 |

## 8. 关键设计取舍

- **ops 单一事实源**：网页、CLI、程序化入口共用参数校验与业务编排，避免「两套入口行为不一致」；代价是新增功能要按 schema 写定义并维护生成文档。
- **传输层渐进外移**：核心与历史路由仍在 `server.js`，已外移的按域薄壳与旧响应形状兼容；新路由不再堆进 `server.js`。
- **EventBus 统一 SSE 但保留旧别名**：新前端用 `/api/events?topics=…`，旧路径继续可用，避免一次性破坏插件与脚本。
- **JSON 存储**：可读性与外部脚本直读是业务的一部分，保留原子写 + 防抖；曲库规模继续增长再评估 append-only 日志或 sqlite。
- **后端本机出声（ffplay）**：试听由后端进程驱动声卡，浏览器只做遥控器，CLI/多端/AMLL 共享同一播放状态；避免原生音频模块编译问题。
- **一起听可降级**：云信 IM 为可选依赖，本机网络/SDK 不可用时降级 HTTP 轮询与发送；凭证只存内存。
- **文档分层**：`CHANGELOG.md` 只留简要功能叙述，实现细节、探针与验证过程放 `work-log.md`。


## 9. 2026-12-19 补充：新增模块与边界

| 模块 | 职责 |
|---|---|
| `lib/secret-vault.js` | 凭证保险箱：DPAPI（Windows）/ AES-256-GCM（其它）加密 `vault:v1:…`；被 `config.js`、`accounts.js`、`bili-accounts.js`、`qishui.js`、`lib/backup.js` 使用；不依赖 config（避免循环） |
| `lib/netease-risk.js` | 网易云风控（-460）防护层：身份档位 `pc/iphone/android/web` 与 Cookie 装饰、按账号持久设备指纹（`_ntes_nuid/_ntes_nnid/WNMCID/deviceId/NMTID`）、匿名 `MUSIC_A` 存取、请求调度器（读写最小间隔 + 并发上限 + 405 降速）、全局熔断（-460 指数退避）与通道冷却（`data/netease-risk.json` 跨进程共享）、24h 统计；被 `lib/netease.js` 的 `call/callRaw/songUrl` 使用，自身不发网络请求 |
| `lib/maintenance.js` | 维护工具子进程调度（任务表在内存，最长 30 条；输出尾 64KB；`album-organize` / `file-integrity` / `lrc-audit` / `lrc-fix`） |
| `lib/library-tools.js` | 重复检测 / 批量重命名（含 sidecar 与 `library.json` 同步）/ M3U、PLS 导出 |
| `lib/subscriptions.js` `lib/scheduler.js` | 订阅追更（`data/subscriptions.json`）与定时任务（`data/scheduler-state.json`：subs / cache / check）；`app.js` 创建并 `start()` |
| `lib/backup.js` | `qssx-music-backup` v1 打包 / 一键备份（`data/backups/`）/ 合并式导入 |
| `lib/ffmpeg-install.js` | 官方 ffmpeg 构建下载解包到 `data/bin/`（`doctor --install-ffmpeg`） |
| `transport/http/maintenance.js` `transport/http/scheduler.js` | 维护工具与订阅/调度的薄壳路由 |
| `public/js/toolbox.js` | 网页「工具箱」弹窗（维护 / 音乐库管理 / 订阅 / 备份 / 调度），独立脚本不改 `app.js` |

- 新增测试：`tests/unit/dynamic-cover.test.js`、`tests/unit/secret-vault.test.js`、`tests/unit/features.test.js`、`tests/unit/netease-risk.test.js`（`test:unit` 共 299 条）。
- `docs/work-log.md` 历史条目已拆到 `docs/archive/`（见 `docs/archive/README.md`）；`docs/CHANGELOG.md` 保持单文件。
