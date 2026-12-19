# TODO LIST

> 整理于 2026-12-19（第二轮）：本轮完成 P1（除第 4 条人工复核）、P2（除第 11 条按用户要求暂缓）、P3 全部条目；已完成条目压缩归档在文末（详细改动见 [docs/CHANGELOG.md](docs/CHANGELOG.md) 与 [docs/work-log.md](docs/work-log.md)）。原编号仅在括号里保留以便溯源。

## P1 · 一起听遗留（需人工在官方 App 上复核）

1. **官方 App 对照复核（需人工）**：代码侧双账号 A/B 实测已于 2026-12-19 完成（见 `docs/listen-together.md` §12.6：双人房 sync 协议、多人房列表 / `failedCode` / 聊天、IM SDK 双端收发、私信邀请卡结构）。仍需在官方 App 上人工确认：① 官方 App 进入我们创建的双人房后切歌 / 暂停 / 进度是否跟随（先让任一端上报一次列表，否则 `sync/playlist/get` 返回 `{}`）；② 官方端房间聊天 UI 可见性（2026-12-19 第三轮用户实测：SDK `sendText` 带 `buildChatExt` 业务扩展后可见，HTTP 发送同样可见；纯文本不可见）；③ 多人房邀请经官方 App 接受时 `multi/match/ack` 双方向 400「暂时无法使用一起听功能」的真实条件。（原 #4）

## 暂缓 / 不做

2. **PWA / 手机端适配**（原 #48）：用户 2026-12-19 明确「暂时不做」。重启时：`public/manifest.webmanifest` + 图标 + `theme-color` / `apple-touch-icon` + 基本响应式断点。
3. **Bombista 歌词对齐分诊**（原 #2，已标注「废弃 todo 暂时不考虑」）：暂不排期。若重启：先跑基准并看 QA 报告 HIGH/REVIEW/FAIL 比例，再对 REVIEW/FAIL 行做人工微调与 `--anchor` 锚点重跑（ASR 走 CPU，必要时换 base/small 模型）。

## 已完成（归档）

- **2026-12-19 第二轮（安全与工程补全，todo P1–P3）**：
  - **P1-1 凭证明文**：`lib/secret-vault.js` 凭证保险箱（Windows DPAPI 当前用户 / 其它平台 AES-256-GCM），`data/config.json`、`accounts.json`、`bili-accounts.json`、`qishui.json` 敏感字段落盘 `vault:v1:…` 密文、内存透明还原，旧明文自动迁移；`/api/health.vault`、CLI `/status`「凭证保护」、doctor 明文检查。
  - **P1-2 版本控制**：`.gitignore` + `git init -b main` 首次提交 `70b8bfe`（运行数据 `data/` `output/` `trash/` `resourcepacks/` `references/` `node_modules/` 全部忽略）。
  - **P1-3 AMLL 动态封面来源**：`data/dynamic-cover-sources.json` 记录主文件来源（路径+大小+mtime 校验），单版 Spotify Canvas 时 `amllVersions` 返回 `apple:null` / `spotify:主文件`；插件 1.4.1 尊重显式 `apple:null`。
  - **P2-6 维护工具接入**：`maintenance.*` ops（album-organize / file-integrity / lrc-audit / lrc-fix / jobs / job / cancel / tools）+ `/api/maintenance/*` + WebUI「工具箱」（`public/js/toolbox.js`），默认 dry-run。
  - **P2-7 音乐库管理**：`library.duplicates`（大小+SHA-1）、`library.rename`（批量重命名含 `.lrc`/动态封面 sidecar 与库记录同步，默认预览）、`library.exportPlaylist`（M3U/PLS 到 `_playlists/`）、`library.playlists`；对应 `/api/library/*` 与工具箱界面。
  - **P2-8 订阅追更**：`lib/subscriptions.js`（歌单/歌手基线 + 新曲目自动入队 `DownloadManager.createTask`）+ `subscriptions.*` ops + `/api/subscriptions*` + 工具箱界面。
  - **P2-9 配置导出/导入/一键备份**：`lib/backup.js`（`qssx-music-backup` v1，config 默认脱敏 + library + subscriptions [+accounts/biliAccounts 带凭证时]）、`backup-<ts>.json` 写 `data/backups/`、合并式导入不覆盖本机凭证；`/api/config/export` 下载、`/api/config/import`、`/api/backup(s)`。
  - **P2-10 `/api/health` 扩展**：新增 `disk`（剩余空间/使用率/`low`+`warn`，阈值 `config.health.diskMinFreeGB/diskMinFreePct`）、`amll`、`vault`。
  - **P2-12 定时自检 + 缓存清理**：`lib/scheduler.js`（`subs` / `cache`（audio-cache 淘汰 + browser-profile 过期缓存/日志清理）/ `check`（song-sync 体检）），`scheduler.status/run` ops + `/api/scheduler/*`，状态 `data/scheduler-state.json`。
  - **P3-14** 音量桥懒启动（首次试听 / `setVolume` 时 `volumeBridge.start()`，移除启动预热）；**P3-15** 启动重活延后（`config.startup.deferHeavyWork`，默认延后 1500ms）；**P3-16** `lib/netease.js` 按需加载 NeteaseCloudMusicApi；**P3-17** doctor 新增内存基线（空进程 49.0MB / index.js 67.8MB / server.js 78.3MB）、ffmpeg 最低版本 4.2 与 `--install-ffmpeg` 一键安装到 `data/bin/`（`lib/ffmpeg-install.js`、`npm run doctor:install-ffmpeg`）；**P3-18** `--no-web` / `--web` / `config.cli.noWeb` / `NETEASE_CLI_NO_WEB=1` 纯 CLI 模式；**P3-19** `engines.node >= 18.15.0`、版本 1.2.0；**P3-20** `docs/work-log.md` 拆出 2026-12-14 及更早 63 条到 `docs/archive/work-log-2026-12-09_2026-12-14.md`（约定见 `docs/archive/README.md`）。
  - 验证：`test:unit` 273 pass、`test:contract` 21 pass、`npm test` 通过、`docs:ops:check` 一致（202 个 op）、`doctor` 0 问题 0 警告。
- **2026-12-19（随机匹配，原 #13）**：实现 `/lt match start|cancel|status|ack <roomId>`（别名「随机匹配 / 自动匹配」）+ ops `lt.match.*` + HTTP `/api/listen-together/match/*` + WebUI 按钮；`/multi/match { type:2, songId, checkToken }` 开始，30s 内轮询 `status/get` 拿快照自动进房，超时 `ELT_MATCH_TIMEOUT`，官方通知用 `ack`（`inviterUid:'0'`）确认。两账号探针发现匹配结果走官方私有 IM 通道、HTTP 侧只能观察是否已进房，文档如实标注 beta 限制；单测 247 / 契约 21 / docs:ops 174 ops 全过。
- **2026-12-19（对面消息实时显示）**：真实探针确认对面 SDK 文本已进本机聊天缓冲并经 SSE `chat` 推送，缺的只是 CLI 订阅；`index.js` 导出 `listenTogether` 实例，`cli/index.js` 订阅 `chat` 把对方消息实时写进日志面板 / 终端（`own` 回显跳过），`_onChatMessage` 对缺 `nickname` 的 SDK 高阶消息用房间成员表补齐；补单测（`test:unit` 242 项）并同步 listen-together.md §13.4 / tech / api / CHANGELOG / work-log。
- **2026-12-19（非 VIP 曲不再跳过）**：本机非黑胶 VIP 跟随对面 VIP 曲时，官方只返回 `freeTrialInfo` 试听片段 → `resolveUrl` 换源全失败抛错且 `serverSeq` 已消费导致永久跳过。修法：`resolveUrl` 新增 `opts.allowTrial`（下载仍拒绝片段），`preview.start` 换源失败时降级播官方试听片段（`trial / trialEndMs`，按片段时长收尾，`origin=listen` 不发 `playEnded`，片段播完不上报 `PAUSE`）；`netease.songUrl` 返回 `trialEndMs`；`_applyRemote` 新增 `_followFail` 退避重试（`FOLLOW_RETRY_MS=4000` / `FOLLOW_RETRY_MAX=3`，借对方 `PROGRESS` 重试）；新增 `tests/unit/preview-vip.test.js` 与 3 条一起听单测（`test:unit` 240 项），同步 `docs/listen-together.md` §13.3 / tech / api / CHANGELOG / work-log。
- **2026-12-19（聊天可见 / 同步提速 / 切歌 / 同步对面歌单）**：SDK 聊天发送带官方同款业务扩展 `custom`（`buildChatExt`：`serverExt + appName:'music' + clientExt`）并用 `user_detail` 真实昵称 / 头像 / 性别建连，修复对端官方 App 看不到本机消息；同步提速（默认 `pollMs` 1000 / `progressMs` 5000、IM 20000 播放事件实时跟随、`PROGRESS` 纠偏暂停 / 续播 / 进度差 > 8s）；支持远端 `NEXT / PREVIOUS`（含别名）切歌并 `focus` 本机队列；新增 `syncRoomPlaylist`（`lt.playlist.sync` / `POST /api/listen-together/playlist/sync` / CLI `/lt syncpl` / WebUI「同步对面歌单」）重建本机队列并后台预缓存（`preview.precacheSongs`），快照新增 `lastPrecacheAt / lastPrecache`；补单测（IM 4 条、一起听 9 条、CLI、契约）并同步全部文档（详见 `docs/listen-together.md` §12.6 / §13.2）。
- **2026-12-19（本地播放推送）**：双人房进房 / 恢复 / 首次播放主动补报初始播放列表（`_reportInitialList`，队列空用当前网易云曲兜底，失败不无限重试），解决 `sync/playlist/get` 无列表上下文导致对端看不到指令（原 #5）；新增手动推送 `pushLocalPlayback`（强制补报列表 + `GOTO` + 补心跳）及 `lt.push` op / `POST /api/listen-together/push` / CLI `/lt push` / WebUI「推送本地播放」按钮；支持网易云数字 id 曲（含下载库 / 试听缓存），多人房与非网易云曲明确拒绝；补单测 + 契约测试 + ops 文档，同步 `docs/listen-together.md` §13 / `docs/listen-together-tech.md` / `docs/api.md`。
- **2026-12-19**：一起听全链路（双人房 / 多人房 / 云信 IM 桥 / 房间聊天 / 私信邀请 / 持久化恢复 / 真实链路修复 / LBS 地址回退）；CLI `/listen-together` 全套命令 + 技术文档 `docs/listen-together-tech.md`；架构文档重写；CHANGELOG 拆分为 CHANGELOG + work-log；IM 桥降级后按退避自动重试 SDK（原 #4）；双账号实测清单（原 #5，真实账号 A/B 覆盖双人房同步 / 多人房列表与 `failedCode` / 房间聊天 / IM SDK / 私信结构与邀请卡，并据实测修复列表参数、失败码字段、SDK 高阶消息解析与 orpheus 嵌套邀请卡解包；官方 App 人工复核项并入第 4 条，双人房初始列表上报并入第 5 条）。
- **2026-12-18**：竞品调研 F1 下载限速、F2 任务持久化 + 断点续传、F5 长尾音源、F7 TTML、F8 多源歌词、F9 批量标签编辑；架构重构（ops 分层 168 个操作、`server.js` 2794→1492 行、统一事件总线与 SSE、reqId 贯穿、keyed 列表、ops 文档自动生成、并发编辑锁）；安全与可靠性（监听鉴权 token、`/api/config` 脱敏、`coverCors` 白名单、`config.save` 原子写、`errorlog` 防抖、`TTLCache` 代际、config 热重载、自动化单测 + 契约测试 + doctor）；TUI 现代进度条、`config.ui.tui` 可配置项、全命令参数卡、TUI 手册、元数据专辑封面自检（原 #8、#11、#25、#26、#27–#30、#32–#33、#35–#37、#39、#56–#67）。
- **2026-12-15 及更早**：试听 LRC 精确匹配、`/fuck` 纠错、help 排版、`/jobs` 详情与 ETA、`/cover amll` 动态封面显示设置、`/amll off|on`、歌曲自检、动态封面抓取 / 两版切换 / 插件联动 / 无封面提示 / 手动拉取（#9、#12–#15、#17、#19、#20）、WebUI 配色与毛玻璃、CLI Tab 补全、TUI 已播时间、一言配置（原 #1、#3–#7、#10、#16、#18、#21–#23）。
