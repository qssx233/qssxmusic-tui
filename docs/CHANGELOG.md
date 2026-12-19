# CHANGELOG

本项目简要变更日志：用简要语言记录每次新增的功能和修改的内容。每次改动的详细操作见 [work-log.md](./work-log.md)（两份文件条目一一对应、标题一致）。

格式：条目按时间倒序（最新在最上），每条 `## YYYY-MM-DD — 标题` 下用「新增 / 变更 / 修复 / 移除 / 文档」列要点，修 bug 写清「现象 → 原因 → 修法」。后续每次改动须同时更新本文件与 work-log.md，规范见 [README.md](./README.md)「变更记录规范」。

## 2026-12-19 — 许可证统一为 MIT，推送脚本默认提交说明去掉括号

- 变更：根目录 `LICENSE` 由远端仓库自带的 GPL-3.0 换成 MIT 全文（`Copyright (c) 2026 qssx`），与 `package.json` 的 `"license": "MIT"` 保持一致。
- 变更：`tools/git-push.js` 默认提交说明由 `chore: 同步源码与文档（时间戳）` 改为固定的 `chore: 同步源码与文档`，不再自动拼括号/时间；需要别的说明用 `-m` 传。
- 修复：`tools/git-push.js` 白名单漏了 `LICENSE`，第一次提交许可证改动时没被暂存进去 → 已补进 `ALLOW` 与 `--help`，重新提交推送后远端 `LICENSE` 为 MIT 全文。

## 2026-12-19 — 修复：专辑核对 `--out` 给目录时报告生成失败（EISDIR，9 分钟核对白跑）

- 现象：`专辑核对` 跑完扫描/损坏检测/联网比对（约 9 分钟）后报 `make-report.js 执行失败（退出码 1）`，错误 `EISDIR: illegal operation on a directory, open 'E:\音乐\report'`。
- 原因：`--out=` 被当成报告文件名直接传给 `make-report.js`，而用户给的是目录（`E:\音乐\report` 是已存在的文件夹）→ `fs.writeFileSync(目录)` 抛 EISDIR，且路径校验拖到第 4 步才发生。
- 修法：`tools/album-check.js` 在开跑前就解析报告路径——`--out` 是已存在目录 / 以 `\`、`/` 结尾 / 无扩展名的新路径时，按目录处理，写到 `<目录>/专辑核对报告-<音乐目录名>.html`（两个音乐目录共用输出目录也不会互相覆盖），父目录不存在自动创建、不可用立刻报错退出；`tools/make-report.js` 自身也兜底：`OUT` 是目录时自动在目录内生成 `专辑核对报告-<目录指纹>.html`（指纹取 audit 文件名末尾 8 位 hex，不同音乐目录共用输出目录也不会互相覆盖）。README / `docs/cli.md` 同步说明。
- 验证：用 `单专` 已有的 `album-audit-20261219-bd3e4952.json` + `integrity-…json` 跑 `make-report.js … "E:\音乐\report\专辑核对报告-单专.html"` → 生成 `E:\音乐\report\专辑核对报告-单专.html`（53.9 KB）；`album-check.js "E:\音乐\单专" --only-integrity --reuse-integrity --out=E:\音乐\report` 退出码 0、坏文件清单落在 `E:\音乐\report\`；`make-report.js` 传目录（`… "E:\音乐\report"`）也会自动落到目录内。正在后台跑的 `歌手` 任务（旧代码进程）走到第 4 步时会调用新的 `make-report.js`，目录兜底生效，报告写到 `E:\音乐\report\专辑核对报告-5188d9fc.html`。

## 2026-12-19 — 新增：安全推送脚本 `tools/git-push.js` / `推送代码.cmd`，并清理源码与文档里的个人隐私

- 新增（安全推送）：`tools/git-push.js`（`npm run push` / 双击 `推送代码.cmd`）——只按白名单 `git add` 源码、文档、脚本与测试；`data/ output/ trash/ runtime/ node_modules/ .workbuddy/ references/ resourcepacks/`、`*.log/*.bak/*.tmp`、`.env`、密钥、账号/状态 json 一律黑名单拦截；对「暂存内容」和「本次要推送的历史提交」逐行做隐私扫描（`vault:v1:` 密文、长 cookie/token、JWT、私钥、云 API key、`C:\Users\<真实用户名>`、OneDrive 路径、已知个人 UID/昵称、私人邮箱），命中即取消暂存并中止；提交作者是 qq/163 等私人邮箱时自动改用 `@users.noreply.github.com`；最后 `git push -u origin main`。支持 `--dry-run`、`-m`、`--remote <url>`、`--branch`、`--no-push`、`--email`、`--keep-email`。
- 修复（隐私清理）：`lib/config.js` 的 `DEFAULTS.ui.bannerImage` 由开发者本机 OneDrive 绝对路径改为空串（空 = 内置 ASCII 图案，用户自己 config 里配的值不受影响）；`tests/unit/listen-together-im.test.js` / `listen-together-invite.test.js` / `listen-together-multi.test.js`、`docs/listen-together.md`、`docs/CHANGELOG.md`、`docs/work-log.md`、`lib/listen-together.js` 注释里的真实网易云 UID / 好友昵称 / 聊天室 id 全部替换为假数据（`1000000001` / `1000000002` / `1000000009` / `测试用户`）；work-log 里含本机用户名的备份路径改为工作区相对说明。
- 变更（历史）：旧 3 个本地提交里带有上述真实 UID，直接 push 会随历史泄露 → 把 `main` 重建为单个干净的初始提交；旧历史只留在本地分支 `backup/pre-sanitize`（不会被脚本推送）。
- 测试：涉及假 UID 的 3 个单测文件 88 项全过；`node tools/cmd-encode.js --check` 全合规（新增 `推送代码.cmd`）；`node tools/git-push.js --dry-run` 在清理前能拦住历史里的 66 处命中、清理后 0 命中。

## 2026-12-19 — 清理：项目内不用的文件移入 `trash/`（data 一次性产物 + 根目录残留 + 无关材质包）

- 归档（`trash/data-artifacts/`，70 项 / 190.8 MB）：`data/` 里 2026-12-06～12-15 的一次性扫描 / 审计 / 计划 / 备份产物——`scan-*` 14、`album-audit-*` 11、`integrity-*` 7、`lrc-*` 14（含 `lrc-backup-*` 目录）、`meta-*` 6、`tags-backup-*` 4、`album-organize-*` 4、其余 10（`song-sync-cover-backup-*` / `song-sync-backup-*`、`library.json.bak-20261206`、`official-albums-6452.json`、`jay-official.json`、`_jay-explore.js`、`server.log`、空目录 `reports/`）。`data/` 正在用的文件一个没动；`audit-cache.json`（`album-audit.js` 长期缓存）、`album-check-last.json`、`song-sync-mode.json`、`song-sync-template` 类工具状态与缓存全部保留。
- 归档（`trash/legacy/`）：根目录残留的 `_stop_service_new.cmd`（12-12 停止脚本过渡版，上次整理没移成）；`resourcepacks/` 两个 2025-07 的 Minecraft 材质包 zip（90.1 MB，项目无引用，`resourcepacks/` 空目录保留）。
- `trash/README.md` 补上「归档路径 / 原路径 / 体积 / 为什么归档」三行与还原命令。本轮清理无代码改动，也没删除任何文件。
- 注意：移动时发现用户正在跑 `album-check.js`（`E:\音乐\单专`、`E:\音乐\歌手`，--deep），它们刚生成的 `data/scan-20261219-*.json` 与 `album-audit.js` 要用的 `data/audit-cache.json` 已立刻还原回 `data/`，不影响在跑任务。

## 2026-12-19 — 修复：CLI 运行中「莫名其妙崩溃」（退出码 -1073740791 / 0xC0000409）→ 启动脚本优先用项目内便携版 Node 24.24.0

- 现象：TUI 正常播歌/切歌时进程毫无征兆直接消失，终端只留「退出码 -1073740791」，`data/logs` 里最后一条日志停在崩溃前几秒，没有 `[crash]` 记录、没有 stderr 堆栈、Windows 事件日志也没有应用程序错误事件。
- 原因：**不是项目代码的问题**，是本机 Node **v24.15.0** 在 Windows 上的已知运行时缺陷（`__fastfail` 静默终止，0xC0000409 = STATUS_STACK_BUFFER_OVERRUN）：① V8 Maglev JIT 触发 `__report_gsfailure`（nodejs/node#62260，24.19.0 修复）；② libuv `uv__tcp_connect` 的 `OSVERSIONINFOW` 未初始化踩坏栈 Cookie（nodejs/node#63620 / PR #62561，24.16.0 修复），本项目大量回环 TCP 连接（AMLL ws、本地 HTTP、UNM 代理）正好是触发形状。本机 `node -p process.versions` 为 `24.15.0 / V8 13.6.233.17-node.48 / libuv 1.51.0`，与上游报告逐项一致；今天日志里 13:58、14:16、14:19 前三次重启都是无重启日志的突然结束。
- 修法：官方 `node-v24.24.0-win-x64.zip`（SHA256 `97cde0e6…61fc`，与 nodejs.org `SHASUMS256.txt` 一致）解压到 `runtime/node-v24.24.0-win-x64/`（ABI 137 不变，`node_modules` 不用重装）；`启动CLI版.cmd`（源 `tools/cmd-src/启动CLI版.cmd.utf8`，已顺带与根目录 cmd 同步）开头在存在便携版时 `PATH=%~dp0runtime\node-v24.24.0-win-x64;%PATH%`；`.gitignore` 忽略 `/runtime/`。系统 Node 升级到 24.19+ 后这段 PATH 可删。
- 验证：便携版 `v24.24.0 / v8 13.6.233.17-node.66 / uv 1.52.1 / modules 137`；`node tools/cmd-encode.js --check` 全合规；把 `PATH` 限成仅 `System32` 再跑 `启动CLI版.cmd`，仍能靠自带 PATH 前缀找到便携版 node 并完成「端口 4567 已有服务在跑 → 确认是本程序 → 退出码 0」。注意：当前已在运行的旧进程（14:19:51 启动）仍是系统 Node 24.15.0，需要 `/quit` 后用启动脚本重开才生效。

## 2026-12-19 — 修复：CLI/TUI 切歌报 EASYNC 且起播慢（queue.play/next/prev 走异步 op + 歌词后台加载）

- 修复：CLI/TUI 里 `/next`、`/prev`、`/qplay`、`/play` 与 TUI Ctrl+N/Ctrl+B 切歌只出一条 `WARN [cli] 操作 queue.next 是异步的，请用 ops.run()` 就没反应 → 原因：`index.js` 的 `queue.play / next / prev` 仍用 `runSync` 调异步 op（会等解析与起播）。修法：改用异步 `ops.run()`，到队首/队尾未开循环时原样返回 `{ok:false, reason:'no-more'}` 交给 CLI 提示「已经是最后一首」。
- 修复（切歌慢）：`preview.start()` 在拉起 ffplay 之前同步等待在线歌词 + TTML 逐字歌词（歌词接口慢或超时会拖住起播数秒）→ 改为本地 `.lrc` 仍同步读，在线 LRC / TTML 放到起播后的后台任务 `_loadLyricsAsync`，取到再推 AMLL 并刷新状态；切歌后旧歌的歌词结果按会话 `sid` 丢弃，预缓存下一首也随起播立刻开始。
- 测试：`tests/unit/features.test.js` 新增队列切歌回归用例（next / prev / play 不再 EASYNC、队尾返回 no-more）；`test:unit` 274 条、`test:contract` 21 条、`npm test` 全过。

## 2026-12-19 — 网易云风控（-460）防护层：请求层改造落地（身份统一 / 设备指纹 / 节流熔断 / 播放链接通道路由）

- 新增（风控防护层 `lib/netease-risk.js`）：把《风控调研-460-解决方案-2026-12-19》§4.2 的 P1 方案落成独立模块（不发网络请求，由 `lib/netease.js` 调用）。① **客户端身份统一**：`pc / iphone / android / web` 四个自洽档位（Cookie 的 `os/osver/appver/channel` + UA 描述同一个客户端），`auto` = eapi 读请求用 `pc`（桌面 UA）、eapi 写请求用 `iphone`（iPhone UA），weapi 模块 / 通道固定 `web`（浏览器 UA、不覆写 os 字段）；身份字段只在单次请求的 Cookie 里追加/覆盖，不改写用户保存的 cookie。② **设备指纹持久化**（`data/netease-fingerprints.json`）：按账号（匹配 `accounts.json` 的 userId，其次 `MUSIC_U` 哈希，未登录 `anon`）首次生成并固定 `_ntes_nuid / _ntes_nnid / WNMCID / deviceId`，吸收响应 `Set-Cookie` 里的 `NMTID` 等字段；解决此前 Cookie 缺指纹导致 NCMAPI 每次请求随机 `_ntes_nuid`、`NMTID` 重启即丢的问题。③ **匿名 token**：未登录且本地无 `MUSIC_A` 时自举 `register_anonimous` 并落盘，匿名请求注入 Cookie，同时尽量写 `%TEMP%/anonymous_token`；失败 10 分钟内不重试。④ **调度器**：所有标准 / raw 请求排队，读请求最小间隔 200ms、写操作 500ms、并发上限 2，`-405` 进入降速窗口（默认 60s 内间隔 ×3）。⑤ **熔断器**：任一请求 `-460` → 全局冷却 30s 起连续被拒指数加倍（上限 15min）+ 通道冷却 10min（键 = `接口|协议|身份`），状态落盘 `data/netease-risk.json` 供 CLI / Web / 重启共享；冷却期间普通新请求直接以 `ELT_RISK_COOLDOWN` 拒绝（带 `retryAfterMs`），不再白发请求；只有撞到 `-460` 的那条取链降级链（`bypassBlock`）可在冷却期继续试下一档。⑥ **统计**：按 `接口|协议|身份` 记 24h 的 `ok / e460 / e405 / other`。
- 变更（`lib/netease.js` 请求层）：`call()` / 内部 `callOpt()` / `callRaw()` 接入防护层（`callRaw` 默认按写操作排队，可传 `kind:'read'`；`callRaw` 显式 `crypto:'weapi'` 走 web 身份）；`/song/url/v1` 改为**通道矩阵** `weapi → eapi+iphone → eapi+pc → 旧 /song/url`（社区实证 weapi 对该接口成功率最高），某档 `-460` 只冷却该档并立刻降级下一档，被冷却的档后续直接跳过，全部不可用才兜底旧接口；返回值新增 `channel` 字段。非本机代理出口触发 `-460` 时冷却期内改走直连重试一次（本机代理与直连同出口，不切）。`riskControl.enabled=false` 时完全回到旧行为（`songUrl` 旧的两段降级也保留）。
- 变更（配置）：`config.riskControl` 新配置段（`enabled / identity / readIntervalMs / writeIntervalMs / maxConcurrent / cooldownMs / maxCooldownMs / channelCooldownMs / slowMs / slowFactor / songChannels`），默认开启、热生效；`ops/config/set.js` 增加 web 白名单归一化；`accounts.js` 导出 `loadAll` 供防护层按 uid 取指纹键。
- 变更（可观测性）：`/api/health` 新增 `risk`（`enabled / identity / blocked / retryAfterMs / level / slow / channels / queue / stats`）；`lib/http-utils.js` 的 `-460` 人话提示改为「已暂停 / 冷却中，别反复重试，可改用换源」，错误带 `retryAfterMs` 时直接给出还需等待的秒 / 分秒数。
- 测试 / 文档：新增 `tests/unit/netease-risk.test.js` 25 条（身份档位与 Cookie 装饰、指纹持久化与陈旧记录补齐、Set-Cookie 吸收、调度间隔 / 并发 / 405 降速、熔断指数加倍封顶与跨进程落盘、熔断拒绝排队任务与降级链 bypass、`call` / `callRaw` 接入、匿名 token 自举、`songUrl` 四档通道矩阵与关闭开关回退、非本机代理 -460 改直连）；`tests/unit/netease-raw.test.js` 的 `baseCfg` 关闭防护层以保持旧语义；`test:unit` 299 项、`test:contract` 21 项、`npm test`、`docs:ops:check`、`doctor` 全过。实测本机运行中的服务切到新代码后：`song_url_v1|weapi|web`、一起听 / 歌词 / 详情等请求全部 `ok`、`e460=0`。同步 `docs/config.md`（`riskControl` 段）、`docs/architecture.md`、`docs/work-log.md`、`docs/README.md` 与调研文档的落地对照。

## 2026-12-19 — 安全与工程补全：凭证加密、版本控制、维护工具 / 音乐库管理 / 订阅追更 / 备份 / 定时调度（todo P1–P3）

- 新增（安全）：凭证保险箱 `lib/secret-vault.js` —— 网易云 / B 站 cookie、Spotify `sp_dc` / accessToken、Apple token、汽水 token 落盘前自动加密（Windows 用 DPAPI 当前用户作用域，其它平台退回 AES-256-GCM + `data/.secret.key`），内存里透明还原；旧的明文 `config.json` / `accounts.json` / `bili-accounts.json` / `qishui.json` 首次加载自动迁移成密文；`/api/health` 新增 `vault` 字段，CLI `/status` 增加「凭证保护」一行，`doctor` 检查是否还有明文凭证。浏览器登录 profile 仍在 `data/browser-profile/`（Chromium 自身格式，属于用户目录私有数据，建议随用户目录权限保护）。
- 新增（版本控制）：根目录新增 `.gitignore` 并初始化 git 仓库（运行数据 `data/` `output/` `trash/` `resourcepacks/` `references/` `node_modules/` 全部忽略，只纳入源码与文档）。
- 修复（动态封面）：只抓一版（`dynamicCover.both=false`）且主文件是 Spotify Canvas 时被当成 Apple 大封面 → 原因：主文件不记来源，`versionsOf().active` 只能落到 `custom`。修法：抓取落盘时把来源记进 `data/dynamic-cover-sources.json`（按路径 + 大小 + mtime 校验），`amllVersions` 据此让主文件为 Spotify 时返回 `apple: null`、`spotify: 主文件`；动态封面插件 1.4.1 对服务端显式给出的 `apple: null` 不再用 `primary` 回退。
- 新增（维护工具接入）：`tools/` 的专辑整理（`album-organize`）、文件完整性检测（`file-integrity`）、歌词体检（`lrc-audit`）、歌词修复（`lrc-fix`）接入为 `maintenance.*` ops + `/api/maintenance/*`（后台子进程任务，可轮询/取消）+ WebUI「工具箱」面板；默认 dry-run，改文件需显式 apply。
- 新增（音乐库管理）：`library.duplicates`（大小 + SHA-1 重复检测）、`library.rename`（按模板批量重命名，连带 `.lrc` 与动态封面 sidecar 并同步库记录，默认预览）、`library.exportPlaylist`（导出 M3U / PLS 到下载目录 `_playlists/`），对应 `/api/library/*` 与工具箱「音乐库管理」页。
- 新增（订阅追更 + 定时调度）：`lib/subscriptions.js` 收藏歌单 / 关注歌手追更（订阅时记基线，之后只把新曲目交下载队列），`lib/scheduler.js` 定时任务（订阅检查、`data/cache/audio` 超额淘汰 + `data/browser-profile` 过期缓存/日志清理、定时跑 `song-sync` 体检），`subscriptions.*` / `scheduler.*` ops 与 `/api/subscriptions*` `/api/scheduler/*`，状态落盘 `data/scheduler-state.json`。
- 新增（备份迁移）：`config.export` / `config.import` / `backup.create` / `backup.list` —— 备份包含 config（默认脱敏，可选带凭证）+ 音乐库索引 + 追更订阅，一键备份写 `data/backups/`；导入为合并语义（脱敏包的空凭证不覆盖本机凭证），对应 `/api/config/export` 下载、`/api/config/import`、`/api/backup(s)`。
- 变更（健康检查）：`/api/health` 新增 `disk`（下载目录所在盘剩余空间 / 使用率 / 低于阈值 `low` + `warn`，阈值 `config.health`）、`amll`（AMLL 连接状态）、`vault`；契约测试与环境变量 `PORT` 不再冲突（`server.start({port:0})` 显式 0 生效）。
- 变更（性能 / 启动）：音量桥改为懒启动（第一次试听或调音量时才拉起常驻 PowerShell，`server.js` / `cli/index.js` 不再预热）；启动重活（`store.importFromDisk()` 补录音乐库、`relabelLibrary(30)`）默认延后到就绪后空闲时段（`config.startup.deferHeavyWork`，可关）；`lib/netease.js` 对 NeteaseCloudMusicApi 改为按需加载（没发网易请求就不加载 894 个模块）。
- 新增（CLI / 工程）：`--no-web`（或 `config.cli.noWeb=true` / `NETEASE_CLI_NO_WEB=1`）纯 CLI 模式不启动也不加载 HTTP 服务，并在启动日志写明 AMLL / 动态封面插件 / 手机网页端不可用；`doctor` 新增内存基线（空进程 / index.js / server.js RSS）、ffmpeg 最低版本 4.2 检查与 `--install-ffmpeg` 一键下载官方构建到 `data/bin/`（新增 `lib/ffmpeg-install.js`）；`package.json` 补 `engines.node >= 18.15.0`，版本升至 1.2.0；`docs/work-log.md` 按时间拆出 2026-12-14 及更早的 63 条到 `docs/archive/`。
- 未做 / 暂缓：P2-11 PWA / 手机端适配按用户要求暂不做；P1-4 官方 App 一起听人工复核仍需真机手测（清单保留在 todo）。

## 2026-12-19 — AMLL：纯音乐 / 没有歌词时不显示歌词，直接显示封面大图

- 修复：纯音乐在 AMLL 歌词页只显示「纯音乐，请欣赏」这类占位词、封面缩成小图 → 原因：AMLL 只按 `setLyric` 的歌词行数判断有没有歌词，占位词是 1 行被当成真歌词。修法：推送前识别占位词（「纯音乐，请欣赏」「此歌曲为没有填词的纯音乐，请您欣赏」等，简繁 / 括号 / 标点都认，夹了真歌词不算），改成推空歌词；AMLL 收到 0 行会隐藏歌词视图，直接显示封面大图（大封面 + 歌名 / 歌手 + 进度条）。
- 新增：动态封面插件 1.5.0 增加「纯音乐 / 没有歌词时不显示歌词，直接显示封面大图」守卫（默认开，设置页可关）：空歌词或全是占位词时强制隐藏歌词视图，手动点「歌词」按钮也翻不回歌词；切到有真歌词的歌照常恢复。
- 文档：动态封面插件 README、试听与 AMLL 同步文档、动态封面文档同步说明。
- 测试 / 验证：`tests/unit/core.test.js` 新增 5 条（占位词识别、空行 / 占位词判定、推送改空行、插件守卫）；AMLL Player 真机验证旧插件显示占位词、新插件显示 648×648 大封面且点歌词按钮无效、真歌词 / 空歌词切换正常。

## 2026-12-19 — 私人FM推送（队列自动续推，官方「无限电台」体验）

- 新增：`lib/netease.js` 增加 `personalFm()`（`/api/v1/radio/get`，每次约 3 首，未登录 code=301 带登录提示）与 `fmTrash(id)`（垃圾桶，标记后短期不再推）。
- 新增：`lib/fm.js` FmPusher——把私人FM接进 CLI 播放队列做成无限电台：`start({play})` 拉一批入列（dedupe 去重）+ 开启自动续推 + 从新推第一首起播（顺手关闭列表循环，不绕回队首）；队列「还没播到的歌」剩 2 首以内自动再拉一批补到队尾（`queue.upcomingCount()`，顺序 / 倒序 / 随机三模式各自正确计数），播到队尾 `end` 立刻补一批接着播；连续几批全是队列已有的歌即停本轮（不无限刷接口）；续推开关与累计推送数持久化 `data/fm.json`，重启恢复。`lib/queue.js` 新增 `upcomingCount()`。
- 新增入口：ops `fm.start / fm.stop / fm.status / fm.push / fm.personalFm / fm.trash`（`ops/fm/ops.js`，`app.js` 装配 `ctx.fm`）；HTTP `POST /api/fm/start|stop`、`GET /api/fm/status`（server.js）；程序化 `nm.fm.*` 与 `nm.personalFm()`（index.js）；CLI `/fm`（一键开台）/ `/fm add` / `/fm status` / `/fm off`（别名 `/pfm`、「私人FM」，帮助分组与 Tab 补全齐）；WebUI「我的音乐 → 私人FM」一键开台（后端出声），续推开着时再点一次即关闭。
- 帮助：`/fm` 补进默认 `/help` 常用视图（「播放列表」分组，`/help all` 里不重复出现），`/help fm` 参数卡、`/help 关键词` 筛选、Tab 补全 `add/status/off` + `--no-play` 均可用。
- 测试 / 文档：新增 `tests/unit/fm.test.js` 7 条（start 入列去重 + 关循环 + 起播 / ensure 阈值补够即停 / 全重复不死循环 / 队尾 end 接续播 / disable 不动队列 / 状态持久化恢复 / `/fm` 帮助与补全在常用 `/help`、参数卡、Tab 里都有），`test:unit` 254 项全过；`npm test` 语法检查全过；真实起服验证 `/api/fm/start` 端到端（匿名 FM 拉到真实歌曲、入列、起播、自动补歌、stop）；契约测试因 8088 被本机在跑服务占用未能执行（环境问题，与改动无关）；重生成 `docs:ops`（180 个操作）并 `docs:ops:check` 一致；同步 README（CLI 命令表 + 快速上手表）、docs/api.md（§14 + personalFm 表行）、docs/cli.md（命令表 + 编号来源）、todo list.md。

## 2026-12-19 — 一起听：陌生人随机匹配（/multi/match + 自动进房 + CLI/WebUI）

- 新增：陌生人随机匹配（待办 #13）——`MultiRoomClient.startMatch({ songId, type:2 })` 走实测有效参数 `/api/listen/together/multi/match { type:2, songId, checkToken }`（无 token 时上游 400/502），返回 `startMatchTimeMills / maxWaitTimeMills(30s) / failedType / existedRoomId`；`cancelMatch()` 走 `/multi/match/cancel { checkToken }`（`data.result=true`）；`acknowledgeMatch({ roomId })` 走 `/multi/match/ack { inviterUid:'0', agree:true }`（官方匹配通知确认路径）。
- 新增：`ListenTogether.startMatch / cancelMatch / matchStatus / acknowledgeMatch`，开始后每秒轮询 `status/get`，拿到房间快照即 `_adoptMatchedRoom()` 自动进房（补心跳 / 定时器 / IM 桥）；30s 未出现收敛 `ELT_MATCH_TIMEOUT`，`failedType=MULTI_MATCH_ALREADY_IN_MATCH` → `ELT_MATCH_BUSY`，关闭 / 已在房 / 无歌曲分别 `ELT_DISABLED / ELT_MATCH_BUSY / ELT_MULTI_NO_SONG`。`snapshot()` 新增 `match / lastMatchResult`。
- 新增入口：ops `lt.match.start|cancel|status|ack`、HTTP `POST /api/listen-together/match/start|cancel|ack` 与 `GET /match/status`、CLI `/lt match [start|cancel|status|ack <roomId>]`（别名「随机匹配 / 自动匹配」）、WebUI「随机匹配 / 取消匹配」按钮与实时剩余秒数提示。
- 说明：官方「遇见陌生人」的完整匹配通知走私有 IM 通道，HTTP 侧只能观察「是否已进房」；若官方要求确认，收到通知后用 `/lt match ack <roomId>` 进房。已用两账号探针验证开始 / 取消 / ack 参数与响应，未能在两个自有账号间触发真实匹配（官方 beta 覆盖 / 推送通道限制），文档如实标注。
- 测试 / 文档：`listen-together-multi.test.js` +2、`listen-together.test.js` +2、`cli-listen-together.test.js` +1、契约测试新 ops 与 4 条路由，`test:unit` 247 项、`test:contract` 21 项、`npm test`、`docs:ops`（174 个操作）与 `docs:ops:check` 全过；同步 `docs/listen-together.md` §13.5、`docs/listen-together-tech.md`、`docs/api.md`、`todo list.md`。

## 2026-12-19 — 一起听：对面消息实时显示（CLI/TUI 日志面板 + 昵称补齐）

- 修复：对面（官方 App / 另一账号）发的聊天消息在 CLI / TUI 里看不到实时显示 → 根因：IM 桥收到 SDK 高阶文本消息、后端也经 SSE `chat` 事件推给 WebUI，但程序化入口 `index.js` 没有导出 `listenTogether` 实例，CLI 与后端同进程却没有订阅 `chat`；WebUI 聊天面板虽已支持，CLI 只能靠 `/lt chat history` 手动查。
- 新增：`index.js` 导出 `listenTogether`（与 WebUI / ops 同一个 EventEmitter），`cli/index.js` 启动后订阅 `chat`，把对方文本以 `房间消息 · 昵称：文本` 实时写进日志（TUI 日志面板 / 普通终端）；`own=true` 的本机回显跳过，避免与 `/lt chat send` 回显重复。
- 修复：`_onChatMessage` 对 SDK 高阶消息没有 `nickname` 的情况（`fromNick` 为空，实测对面消息 `nickname:''`）用房间 `members[]` 按 `sendUid` 补齐昵称；CLI 与 WebUI 不再只显示「用户 1000000001…」。
- 测试 / 验证：新增 `_onChatMessage` 昵称补齐与 `index.js.listenTogether` 导出/订阅单测；真实链路探针（对面账号 HTTP `chatroom/send` → 本机 SDK `onmsgs` → 聊天缓冲 → SSE `chat` 事件）确认消息已实时到达，缺的只是 CLI 订阅；`test:unit` 242 项全过。文档同步 `docs/listen-together.md`、`docs/listen-together-tech.md`、`docs/api.md`、`todo list.md`。

## 2026-12-19 — 一起听：非黑胶 VIP 曲不再跳过（试听片段兜底 / 跟随失败退避重试）

- 修复：本机账号不是黑胶 VIP 时，对面（官方 App）播 VIP 歌曲本机「跳过」不播 → 根因：非 VIP 调 `song_url_v1 / song_url` 对 VIP 曲只返回 `freeTrialInfo` 试听片段（`trial: true`），`lib/downloader.js` 的 `resolveUrlUncached` 丢弃试听片段后依赖 UNM / 跨平台换源，换源全失败直接抛 `无可用音源`；`_applyRemote` 捕获后返回 false 且 `serverSeq` 已消费，同一条 GOTO 不会重发，这首歌就被永久跳过（即使换源偶发成功，试听片段播完还会被 `truncated` / `playEnded` 当成截断或播完处理，触发队列自动下一首）。
- 修复（试听片段兜底）：`resolveUrl(song, source, quality, opts)` 新增 `opts.allowTrial`（缓存 key 区分，下载路径默认 false 仍严格拒绝片段）；`preview.start` 以 `{ allowTrial: true }` 取链，换源全失败时返回官方试听片段（`trial: true / trialEndMs`，取自 `freeTrialInfo.end`，缺省 30s）；`netease.songUrl / songUrlLegacy` 返回 `trialEndMs`。`preview` 按片段时长收尾：`_onPlayerEnd` 对 `session.trial` 播到片段末尾只置暂停并记日志（不续播 / 不重解析），`origin === 'listen'` 时不发 `playEnded`（不触发队列切歌）；`seek` 上限按片段时长、`resume` 在片段播完后从头重播；`status() / play()` 返回 `trial / trialEndMs`；`_onPreviewState` 对 `trial && !playing` 的片段结束不上报 PAUSE（避免把对面也暂停）；`precacheSongs / _prefetchNext` 不缓存试听片段。
- 修复（跟随失败重试）：`_applyRemote` 捕获失败时记录 `_followFail = { roomId, songId, at, attempts }`，对方周期 `PROGRESS` 同曲且 `PLAY` 时按 `FOLLOW_RETRY_MS`（4000ms）退避、最多 `FOLLOW_RETRY_MAX`（3）次重试 `_playRemoteSong`，成功清记录并按补偿进度接上；`leave / _expire` 清空。
- 测试 / 文档：新增 `tests/unit/preview-vip.test.js` 5 条（下载拒绝 / `allowTrial` 兜底与缓存隔离 / `trialEndMs` 透传 / 显式 `netease` 源 / 换源优先 / preview 片段收尾与 `seek` 上限）；`tests/unit/listen-together.test.js` 新增 3 条（`PROGRESS` 退避重试·上限·成功清零 / 退房清记录 / 片段播完不报 PAUSE），`test:unit` 240 项；同步 `docs/listen-together.md` §13.3、`docs/listen-together-tech.md`、`docs/api.md`、`todo list.md`。

## 2026-12-19 — 一起听：聊天消息对端可见（SDK 业务扩展）/ 同步提速与对面切歌 / 同步对面歌单并预缓存

- 修复：本机通过云信 SDK `sendText` 发的聊天文本对端官方 App 看不到（日志 `已发送：hello~（via sdk）`，本机 SDK 能收到、对方官方端聊天面板无显示）→ 根因：官方 App 只渲染带业务扩展的消息（`custom` 里 `appName:'music'` + `clientExt.bizType:'listenTogether'` + `serverExt`），裸文本被过滤。修法：新增 `buildChatExt()` 构造官方同款 `custom`（`serverExt.{gender,avatarUrl,nickname,msgId,userId}` / `appName:'music'` / `clientExt.{bizType,ltType,roomId,clientMsgId}`），SDK 发送经 `_sdkSend(inst, text, { ext })` 作为 `custom` 带上；新增 `defaultFetchProfile()` 经 `user_detail` 取本人真实昵称 / 头像 / 性别（`_ensureProfile` 缓存，失败回退默认昵称与空头像），同时用于建连 `chatroomNick / chatroomAvatar`；实测（用户确认「能看到AB」）HTTP 发送与 SDK 带 `custom` 发送官方端均可见。
- 修复：两边同步太慢（对方暂停 / 续播后本机数秒到几十秒才跟随）→ `pollMs` 默认 2000 → 1000、`progressMs` 默认 15000 → 5000（`lib/config.js`、`lib/listen-together.js` 兜底、`data/config.json`）；IM 聊天室 20000 播放事件带 `serverSeq` 时经 `_onImPlayEvent` 直接走 `_applyRemote`（实时跟随，不等轮询）；`PROGRESS` 从只记录改为纠偏（同曲：对方在播本机暂停 → `seek + resume`，对方暂停本机在播 → `pause`，都在播且进度差 > `PROGRESS_DRIFT_MS`(8000ms) → `seek`，不同曲不切歌）；跟随远端切歌后若目标曲在本机队列里则 `queue.focus(index)` 对齐指针。
- 修复：对面（官方 App）切歌本机不跟随 → `REMOTE_TYPES` 增加 `NEXT / PREVIOUS`，别名 `PLAYING→PLAY`、`PREV→PREVIOUS`、`SKIP_NEXT→NEXT`、`SKIP_PREVIOUS→PREVIOUS`；新增 `_resolveRemoteSwitchTarget()`（指令自带数字 `targetSongId` 优先，否则在房间 `displayList` / 本机队列按当前曲找下一首 / 上一首，首尾环绕），`NEXT / PREVIOUS` 从头播放（忽略 `progress`）。
- 新增：同步房间（对面）播放列表到本机队列并后台预缓存歌曲——`ListenTogether.syncRoomPlaylist(params)`（校验 → `sync/playlist/get` → 去重纯数字 id → `songDetail` 回填 → 按房间 `playMode` 映射 `shuffle/sequence` 重建队列、当前曲定位 `focus`、刷新队列上报基线 → 后台 `preview.precacheSongs()` 预缓存，完成后写 `lastPrecacheAt / lastPrecache`）；`lib/preview.js` 新增 `precacheSongs(songs, opts)`（跳过已缓存 / 本地已有 / 进行中，其余解析 URL 后 `audioCache.saveFromUrl`）；入口：op `lt.playlist.sync`（`precache` / `limit` 1~200）、`POST /api/listen-together/playlist/sync`、CLI `/lt syncpl`（别名 `sync-playlist / syncplaylist / pull / 同步歌单 / 同步列表 / 同步对面歌单 / 同步对面列表`，`--precache=false`、`--limit=N`）、WebUI 双人房「同步对面歌单」按钮；`snapshot()` 新增 `lastPrecacheAt / lastPrecache`。
- 修复（测试基础设施）：`tests/unit/listen-together-im.test.js` 的「连接超时」用例因超时定时器 `unref` 导致 node:test 判定事件循环已空，后续 14 个用例全部 `cancelledByParent` 从未执行 → 用例内加 ref 定时器撑住事件循环，全部恢复执行。
- 测试 / 文档：新增 IM 单测 4 条（`buildChatExt` / `defaultFetchProfile` / SDK 带 `custom` 与真实资料建连 / 资料失败兜底）、一起听单测 9 条（默认常量 / `_resolveRemoteSwitchTarget` / `NEXT`·`PREVIOUS` + 队列 `focus` / 别名 / `PROGRESS` 纠偏 / `_onImPlayEvent` / `syncRoomPlaylist` 正常与错误分支 + 预缓存开关）、CLI `syncpl` 解析渲染与 catalog、契约测试 `playlist/sync` 路由与 op 自省 / 快照新字段；`test:unit` 232 项、`test:contract` 21 项、`npm test`、`docs:ops` / `docs:ops:check` 全部通过（`docs/ops.md` 170 个操作）；同步 `docs/listen-together.md` §7.3–7.8 / §12.1–12.6 / §13.2、`docs/listen-together-tech.md`、`docs/api.md`、`docs/config.md`、`todo list.md`。

## 2026-12-19 — 一起听：房间列表锚点 / 业务拒绝判定 / 新成员补推（修复对端不跟随、播别的歌）

- 修复：本机试听 / 切歌后对端官方 App 不跟随、反而播放与本地不同的歌 → 根因：① 自动 GOTO 只在 `play/command/report` 上报，目标曲不在房间播放列表里时官方端会忽略（或按旧列表播别的歌）；② `sync/list/command/report` 走 NCM 模块，`anchorSongId` 恒为 `''`、`anchorPosition` 恒为 `-1`、`playMode` 被丢弃、`version` 只带自己——官方端收到 REPLACE 后按列表首项 / 随机列表首项定位，播到别的歌；③ 房主检测到好友加入时没有补推当前播放（官方端约定房主发同曲 GOTO）；④ 上游 `code=200` 但 `data.result=false` 的业务拒绝被当成功，列表没写进房间也显示正常。
- 变更：`reportList()` 改为直接走 raw eapi 提交完整 `playlistParam`（`commandType / version（多方，自己递增、他人原样带回） / anchorSongId / anchorPosition / randomList / displayList / playMode / clientSeq`）；当前播放曲转到 `displayList` 首位并作为锚点（`anchorPosition=0`），shuffle 模式 `randomList` 首位同为当前曲且同一组 id 顺序稳定；`playMode` 映射 `RANDOM / ORDER_LOOP`；相同内容 REPLACE 指纹去重、并发同指纹共用一次请求；保留无 `callRaw` 时的旧模块兜底。
- 变更：`_onPreviewState` 切歌时若目标曲不在房间列表（或播放模式不一致），先补带锚点的 REPLACE 成功后再 GOTO；`pushLocalPlayback` 改为 `_pushHostState('manual')`（列表包含当前曲并锚定 + 同曲 GOTO，`formerSongId === targetSongId`）；房主在成员刷新 / 轮询到对方只报 `PROGRESS` 时防抖补推当前播放（不覆盖 `lastPushAt / lastPushSongId`）。
- 修复：`_reportPlay` / `reportList` 把 `data.result=false`（或 `data.success=false`）判定为业务拒绝并按失败返回（不再标记初始列表就绪 / 推送成功）；`_poll` 解析并合并 `sync/playlist/get` 的 `playlist`（`displayList.result / randomList / playMode / version`），空列表且 `replace=false` 时不覆盖已知列表。
- 测试 / 文档：新增单测覆盖 raw 载荷（锚点 / playMode / 多方 version / 当前曲首位）、业务拒绝、已在列表只发 GOTO、新成员加入与对方 PROGRESS 补推、推送含队列外当前曲、`parseRoomPlaylist` 宽松解析；更新切歌 GOTO 用例为「先 REPLACE 后 GOTO」；同步 `docs/listen-together.md` §13.1、`docs/listen-together-tech.md`、`docs/api.md`。

## 2026-12-19 — 一起听：本机播放推送给对端（初始列表补报 + 手动推送 lt.push）

- 修复：双人房本地播放 / 切歌推给对端看似成功但对端看不到 → 根因是房间从未上报过 `sync/list/command/report` 时 `sync/playlist/get` 对双方恒返回 `{}`（双账号实测 §12.6），`play/command/report` 虽 `result:true` 却无列表上下文。修法：`_reportInitialList()` 在进房 / 恢复 / 首次本机播放网易云歌曲时主动 `REPLACE` 一次初始列表（队列空用当前网易云曲兜底，无歌等下次播放），一次进房默认只试一次、失败记 `initialListError` 不无限重试；`reportList()` 成功 `REPLACE` 也标记就绪避免重复报。
- 新增：手动推送 `pushLocalPlayback()`（强制补报列表 + `GOTO` 带进度 / 播放态 + 补心跳）及 `lt.push` op / `POST /api/listen-together/push` / CLI `/lt push`（别名「推送」「推给对面」）/ WebUI「推送本地播放」按钮（仅双人房）；支持网易云数字 id（含下载库 / 试听缓存），多人房 / 非网易云曲返回明确错误码。
- 变更：`snapshot()` 新增 `initialListReported / initialListAt / initialListError / lastPushAt / lastPushSongId` 观测字段；修复 `onQueueChange()` 的 debounce timer `unref()` 导致 `await onQueueChange()` 在空闲进程里永远挂起的测试问题。
- 测试 / 文档：补一起听单测（初始列表补报 / 手动推送强制 REPLACE+GOTO / 无房间·多人房·非网易云·`enabled=false` 错误码 / 恢复后补报）、CLI push 解析渲染与 catalog、契约测试 push 路由与快照新字段；重生成 ops 文档（169 个操作）；同步 `docs/listen-together.md` §13、`docs/listen-together-tech.md`、`docs/api.md`、`todo list.md`（第 5 条完成归档）。

## 2026-12-19 — 一起听：IM 降级自动重试与双账号实测修复（列表参数 / 失败语义 / SDK 消息 / 邀请卡解包）

- 修复：IM 聊天桥首次连接失败进入 `fallback` 后不再自动重试，网络恢复只能退房重进或重启 → 降级时按 1s→2s→5s→10s→30s→60s 退避自动重试长连接（重取凭证 / 重载 SDK / 重选可达地址，失败保持 `fallback` 并递增 `reconnectAttempt`，连上即恢复 `connected/sdk`；切房或关闭由代际号作废旧重试；房间失效 / 登录失效停重试）。
- 修复：多人房待播 / 已播列表旧参数（裸参或 `cursor+size`）返回 400 → 改用实测参数 `{ roomId, page: JSON({ size, cursor }) }`（已播另带 `sort:2`），解析 `data.page.{cursor,more}` 与真实 `songInfo` 字段；`create/join/status` 回填顶层 `multiRoomPermission`；上游拒绝文案字段 `failedMsg` 纳入错误信息。
- 修复：云信 IM SDK 真实 `onmsgs` 返回高阶消息形状（`type:'text', from, fromNick, time, text, idClient`），原实现只认底层协议字段导致真实聊天文本全部落 unknown → 兼容高阶文本 / 通知 / custom 消息并保持原有 30005 成员与 20000 播放事件解析。
- 修复：官方 type 23 邀请卡的链接在 `generalMsg.nativeUrl` 的多层 `orpheus://open?url1=…` 包装里，原解析提取为 0 → 递归解包（最多 5 层，保留域名 / `isFLT` 校验）后可从真实私信历史提取多人邀请，自己发送的仍跳过。
- 测试 / 文档：补降级自动重试、真实列表参数与分页、失败码文案、SDK 高阶消息、嵌套邀请卡单测；同步 `docs/listen-together.md` §12.6 双账号实测结论、`docs/listen-together-tech.md`、`docs/api.md` 与 `todo list.md`（第 4 项完成归档，第 5 项实测完成并拆出官方 App 人工复核 / 初始列表上报两条遗留）。

## 2026-12-19 — 修复：一起听合并验收 P1/P3/P4 缺陷与多人房历史记录解析（P2）

- 修复（P1）：重启恢复双人房后聊天发送报 `ELT_IM_NOT_CONNECTED` → `resumePersisted()` 双人分支恢复后未重建 IM 桥 → 在 `_ensureTimers()` 之后调用 `_startImForRoom()`（与 `_enter` / `_resumeMulti` 对齐）；`ListenTogetherIM.send(text, target?)` 支持由入参 / 当前房间派生发送目标，SDK 未连或目标不一致时直接走 HTTP 兜底，仅当无 `_target` 也无入参目标时抛 `ELT_IM_NOT_CONNECTED`；`lt.chat.send` 每次从当前房间派生 `{ kind, roomId, chatroomId }` 传入。
- 修复（P2）：多人房 `msg/history` 真实记录解析不出消息 → `normalizeHistoryRecord` 按真实记录形状（顶层 `sendUid / nickname / sendTime / msgType / msgId / clientMsgId` + `imChatRoomMsgBody{ text / mainStateText / msgRichText.contentTextList[].text / emoji }`，仅 `msgType === 0`）提取，保留旧嵌套 / 扁平兼容；`parseHistoryResponse` 支持 `data.records` 与 `data.page.{cursor, more}`。真实 `records[i]` 形状依据隔离根探针外层结构 + 第三方可用实现确认（探针内发送遇上游 HTTP 400 未拿到成功记录）。
- 修复（P3-1）：`lt.invite.contacts` 缺 `enabled=false` 闸门 → 补上与 `lt.invites.scan` 一致的 `ELT_DISABLED`（不查登录态、不发 `msg_private`）；`lt.invite.contacts` / `lt.invites.scan` 上游拒绝值无 `message` 时文案出现 `undefined` → 统一 `safeErrText` 回退「未知错误」。
- 修复（P3-2）：`enabled=false` 时 `multi/status|queue|operate`、`chat/send|history`、`invite/send` 返回 `ELT_NO_ROOM` 等 → 统一先判 `enabled` 返回 `ELT_DISABLED`（`EINVAL` schema 校验仍最先；`enabled=true` 后再按 `im` / `multi` / 房间状态判定）。
- 修复（P4）：`POST /api/config` 写 `listenTogether` 布尔字段时 `'false'` 被 `!!` 归一成 `true` → 新增 `normalizeBoolFlag`：布尔原样、数字 0/非 0、字符串 `false/0/no/off/''` → false、`true/1/yes/on` → true，其余非法值忽略不写入。
- 测试 / 文档：新增 / 更新单测与契约断言（恢复后聊天桥与 HTTP 兜底、真实历史形状 fixture 与分页、禁用闸门与安全文案、`enabled` 优先闸门、布尔归一）；同步 `docs/api.md` §13、`docs/config.md` §4.3、`docs/listen-together.md` §7.5 / §12。`test:unit` 198 项、`test:contract` 19 项（本机 8088 被既存进程占用，用 `PORT=0` 跑通）、`npm test`、`docs:ops:check` 全部通过。

## 2026-12-19 — 文档：整理 todo list.md（核对状态、去重、按优先级重排）

- 文档：`todo list.md` 从 73 条混合勾选记录重写为只含未完成事项的清单，未完成项连续编号（1–20）、不带勾选框，按「P1 安全与数据 / P1 功能缺陷 / P1 一起听遗留 / P2 功能 / P3 性能与工程 / 暂缓」分组；已完成条目压缩为按日期的归档，原编号保留在括号内便于溯源。
- 变更：按当前代码复核状态并合并重复项——勾掉已完成的 F1 限速（原 #42）、F2 任务持久化 + 断点续传（原 #34），删除过期的 #73 与说明性的 #69 / #70；#45 + #50、#55 + #72、#52 + #53 合并；#68 确认即 #24（AMLL 动态封面 Spotify 单版本按 apple 展示，仍未修）；更新 #31 / #38 / #40 / #41 / #44 / #46 / #47 / #48 / #49 / #51 / #54 / #71 的现状描述。
- 新增：补入一起听遗留两项——IM 桥降级后不自动重试 SDK、双账号实测清单（官方 App 跟随、多人房 failedCode、wait/played、私信历史结构、聊天可见性）。

## 2026-12-19 — 修复：一起听 IM 长连接地址不可达时回退 LBS 地址

- 修复：一起听聊天 IM 一直停在 `fallback`（最近错误「聊天室长连接地址 TLS 不可达」）→ 凭证接口返回的 `link*.yunxinfw.com` 地址在本机 TLS 被重置，而代码只在 `addr[]` 为空时才考虑 LBS，实际没有回退逻辑 → 新增 LBS 公开配置兜底：凭证地址预检失败或为空时取 `chatwl*`/`weblink*` 地址再预检，可达就用它建立云信长连接（连接与断线重连都生效），两处都不可达才降级 HTTP。
- 变更：`/lt im` 的 SDK 状态文案改为「已连通（SDK 可用）/ 未连通（SDK 已加载但尚未连上，仅 HTTP 兜底）」，避免把 TLS 不可达误解为 SDK 未安装。
- 测试 / 文档：IM 桥新增 LBS 解析与回退用例（回退成功、凭证可达不请求 LBS、双双不可达降级），单测 186 项通过；同步更新一起听调研文档、技术文档与排查说明。

## 2026-12-19 — CLI 新增一起听全套命令 + 一起听功能技术文档

- 新增：CLI 新增 `/listen-together`（别名 `/lt`、`/一起听`），覆盖一起听全部 17 个操作：状态卡、双人房创建 / 进房（邀请链接、分享文案、短链）/ 退房 / 手动上报播放指令 / 私信邀请扫描，多人房创建·加入·状态·队列·推歌置顶点赞切歌红心移除，房间聊天发送·历史·IM 状态，私信文本邀请与最近联系人；支持参数卡与 Tab 补全。
- 变更：命令输出为块状结构化摘要（房间 / 成员 / 邀请链接 / 本机播放 / 定时器 / 错误）；聊天历史接口失败降级时仍展示本机 IM 缓冲并提示原因；`/lt` 的 `--type` 按多人房类型解析，不再被搜索类型校验误拦。
- 文档：新增一起听功能技术文档 `docs/listen-together-tech.md`（定位与边界、模块架构、状态机与数据模型、双人房 / 多人房 / IM 聊天 / 私信邀请机制、配置、接口一览、CLI 用法、前端交互、错误码与排错）；README、`docs/cli.md`、`docs/tui-manual.md`、`docs/README.md`、`docs/architecture.md` 同步。
- 测试：新增 CLI 一起听命令单元测试（参数解析、渲染、命令分发链路校验 ops 调用与失败 / 降级处理），并加入语法检查与单测清单；`doctor` 的 ops↔CLI 命令表检查恢复通过。

## 2026-12-19 — 文档：重写架构文档 architecture.md

- 文档：重写 `docs/architecture.md`，按当前代码刷新为完整架构说明：核心原则、总体分层、各目录与模块职责（`lib` / 168 个 ops / 传输层 / CLI / 前端）、HTTP/CLI/程序化/事件与一起听链路、依赖边界与约定、新增功能检查清单、测试校验命令与关键设计取舍。
- 文档：移除原文档中按日期追加的「续」章节与过期计数（ops 17/27/138 等），`docs/README.md` 的架构条目描述同步更新。

## 2026-12-19 — 文档：CHANGELOG 拆分为简要变更日志与详细工作日志

- 文档：`docs/CHANGELOG.md` 改为简要变更日志，用简明语言叙述每次新增的功能和修改的内容（89 条历史记录已全部提炼为要点）。
- 文档：新增 `docs/work-log.md`，承接原 CHANGELOG 的全部详细操作记录（改动文件、实现要点、探针与测试），两份文件条目一一对应、标题一致。
- 文档：`docs/README.md` 新增「变更记录规范」，规定后续每次改动必须同时更新两份文件；`architecture.md`、`tui-manual.md` 与编辑锁默认文件同步加入 `work-log.md`。

## 2026-12-19 — 一起听 P3 第二轮：多人房状态机 + 云信 IM 桥 + 房间聊天 + 私信文本邀请 + 真实探针

- 新增：支持多人一起听房间的创建、加入、状态查询、心跳、退出以及队列歌曲操作（推歌 / 切歌 / 移除 / 点赞），会话中动态获取校验令牌用于写操作。
- 新增：房间聊天与听歌状态实时同步，接入云信 IM 作为实时通道，网络不可用时自动降级为 HTTP 轮询与发送；新增房内「邀请好友」私信文本邀请与最近联系人选择，双人房与多人房都可聊天。
- 变更：多人邀请链接点开直接进入多人房；设置页「设置 → 一起听」新增 IM 与多人功能开关；房间状态增加房间类型与 IM 状态，SSE 新增聊天、多人房等事件。
- 测试：新增多人房、IM 桥、房间聊天三套单元测试与契约测试；真实探针确认多人房创建/退出与聊天发送被服务端接受，本机网络无法直连云信，故保留 HTTP 降级链路。

## 2026-12-19 — 一起听 P3 第一批：raw eapi 通道 + 真实探针 + 私信邀请解析 + PROGRESS 周期上报

- 新增：底层新增可直接向网易云任意接口发起加密请求的通道，以及仅允许白名单域名的只读网页抓取能力；新增私信邀请解析，可从私信文本中识别双人 / 多人邀请链接并分类、去重、过滤过期与本人消息。
- 新增：一起听新增「扫描私信」入口，只返回结构化邀请列表，不回传私信原文；设置页新增「进度上报间隔」，按周期（默认 15 秒）向房间上报播放进度，失败只记警告不中断。
- 变更：多人邀请暂时提示「多人房支持开发中」，非法链接给出具体原因；修正文档中「私信邀请」其实是发送文本邀请链接的说明。
- 文档 / 测试：新增邀请解析与底层通道测试、进度上报假时钟用例；配置、API、ops 文档同步；真实探针确认 IM 凭证接口与动态校验令牌可获取。

## 2026-12-19 — 一起听修复：代码审查 A1–A7 + 真实链路缺陷 B1 / B2

- 修复：退出登录接口返回 EASYNC 且账号相关操作报错 → 接口改异步后路由未适配且账号服务漏注入 → 改为异步路由并补齐服务注入。
- 修复：删除非当前账号也会退出当前一起听房间、换账号后上报仍用旧账号 ID、同毫秒并发上报版本号可重复、房间失效后仍暴露旧房间信息 → 仅在删除当前激活账号时退房，清空缓存的本人标识，提前预占版本号并让队列上报防抖串行，失效时清空房间且不再补发结束请求。
- 修复：启动恢复或轮询等待期间换房会被旧结果误判、错误结束新房间；本机未播放网易云歌曲时发送空歌曲 ID 心跳被上游拒绝，连续失败误杀仍有效房间 → 为每次异步结果加房间身份校验，无网易云歌曲时跳过心跳、恢复播放时补发。
- 修复：上报列表后服务端回显的合成播放指令会劫持本机播放（重启后复现）→ 过滤本人回显指令并把指令指纹落盘，重启后同内容指令被挡住，对方指令照常跟随。
- 变更 / 测试：状态新增独立的心跳错误字段，轮询成功不再抹掉心跳失败信息；补充 14 条单测与 1 条退出登录契约测试。

## 2026-12-19 — 一起听完善：持久化恢复 / 状态机边界修复 + 列表同步上报 + 设置页接入

- 新增：启动时自动恢复上次未过期的房间并补发心跳、启动轮询与心跳定时器；队列变化时自动把网易云歌曲列表同步上报到房间（受启用与自动上报开关控制，只上报不回写本地队列）。
- 新增：设置页新增「设置 → 一起听」分区，可开关启用、自动上报、进度补偿、房间持久化并调整轮询 / 心跳间隔；切换、退出、删除账号前自动退出当前房间；定期刷新房间成员与聊天室信息。
- 修复：已失效的房间重启后被复活成已加入、恢复有效房间后未启动定时器与未补心跳、失效后仍显示已连接导致无法重建、设置提示指向不存在的设置项 → 失效时清理持久化、恢复时补心跳并启定时器、按状态计算连接态、更正提示文案。
- 测试 / 文档：新增 42 条一起听单元测试与 3 条契约测试，补充一起听、配置、API 文档。

## 2026-12-19 — 文档：一起听补充调研（云信 IM 通道的越过 / 模拟 / 逆向）

- 文档：新增补充调研章节，梳理云信 IM 通道的三条路径：以本人身份直接发送房间消息并读聊天记录、模拟获取 IM 凭证并接入官方 SDK、逆向私有协议（结论无必要），并整理多人房接口表与操作码。
- 文档：整理聊天文本、播放事件、成员变化的消息格式，并评估可行性：房间聊天与实时感知可行，双人房控制命令是否被对方官方客户端跟随需双账号实测。
- 文档：给出轻量档（仅 HTTP 直调）与完整档（增加聊天室桥）的落地建议，附只读实测结果与待实测清单，并修正摘要、能力边界、方案对比、风险与排错表。

## 2026-12-19 — 文档：网易云音乐「一起听」接入方案调研

- 文档：新增一起听接入方案调研文档，说明无官方开放 API，只能使用客户端逆向的 9 个接口，并整理接口清单、加密与 Cookie 要求、邀请链接格式、房间与账号约束、同步模型。
- 文档：明确纯 HTTP 能建房、查房、接受邀请、心跳、上报、读对方指令、结束房间，但不能发邀请、不能遥控对方切歌、不能房间聊天。
- 文档：对比第三方方案并给出本项目分阶段落地方案与排错表，附匿名只读实测确认依赖与加密可用；文档索引同步新增入口。

## 2026-12-19 — 汽水音乐直连下载 + 抖音扫码登录

- 新增：汽水音乐歌曲支持直连获取整曲音频（中等 / 较高 / 最高多档音质，含备用地址），不再走跨平台换源；支持用抖音 App 扫码登录汽水账号，登录态可显示昵称与 VIP 状态并支持退出。
- 新增：未登录时会员 / 付费曲只会拿到 30~60 秒试听片段，会被识别并报错，不会把片段当整曲下载；登录后优先尝试 App 播放接口，失败静默回退网页接口。
- 变更：汽水歌曲下载失败直接报错，不再自动换源；音频扩展名识别与缓存键适配汽水；健康检查顺带返回登录状态与会员信息；网页「账号」弹窗新增汽水音乐区块与扫码弹窗。
- 文档 / 测试：新增试听片段识别、直连路由与扫码登录单元测试；README 与汽水文档同步说明（登录态仅存本机，是否解锁整曲取决于上游权限）。

## 2026-12-18 — F8 多源歌词聚合 + 批量补词

- 新增：歌词支持并发查询网易、汽水、LRCLIB、LrcApi 四个源并择优，优先逐字歌词，其次是翻译 / 音译与同步行数，翻译或音译可从其它源补全后按时间戳合并。
- 新增：新增后台批量补词任务，默认只处理缺少歌词文件的曲目，支持指定范围、数量、试运行、同时回写音频内嵌歌词，可查看进度与取消，单首失败不中断；网页音乐库新增「补齐缺失歌词」按钮与取消操作。
- 变更：配置新增歌词模式（保持原逻辑或多源聚合）与并发数等选项，下载与试听在聚合模式下自动受益。
- 文档 / 测试：配置、API 文档同步，新增择优 / 翻译合并与批量补词两条单测。

## 2026-12-18 — F7 TTML 逐词歌词接入 AMLL

- 新增：支持解析 TTML 格式与增强 LRC 行内逐字标签，把逐字时间推给 AMLL 播放器实现按字高亮，不支持或未连接时自动退回逐行显示。
- 新增：新增歌词来源设置（TTML 优先 / 网易云优先）与可选的下载时导出逐词歌词；TTML 优先时可从 AMLL 歌词数据库（主源加多个镜像顺序回退）按网易云歌曲 ID 拉取逐词歌词，任何失败静默降级到普通 LRC。
- 变更：试听歌词优先级调整为本地同名 TTML → 平台已有逐字标签 → AMLL 数据库 → 普通 LRC；试听配置只接受白名单字段。
- 测试：新增 TTML 解析、LRC 行内逐字、镜像回退三条断言。

## 2026-12-18 — F5 长尾平台音源扩展（Deezer / Audius + UNM 开关映射）

- 新增：新增 Deezer 与 Audius 两个免 API key 的长尾平台搜索，结果字段与现有平台对齐，仅用于搜索。
- 新增：新增 UNM 开关映射（FLAC 优先、搜索专辑、跟随音源顺序、选最高码率）与内置音源顺序设置，重启后生效。
- 变更：两个新平台以实验性状态接入平台列表并沿用既有的失败熔断与健康检查；平台配置统一走白名单校验；两平台搜到的歌下载仍按「歌名 - 歌手」交给 UNM 与跨平台换源，不伪造直链能力。
- 文档 / 测试：同步平台清单与 UNM 开关说明，新增字段归一化单测。

## 2026-12-18 — F2 任务持久化 + 断点续传

- 新增：下载任务快照定时保存到磁盘，进程重启后运行中任务标记为「可继续」；新增继续任务与删除任务操作（`tasks.resume` / `tasks.remove`，CLI 为 `/resume`）及对应 HTTP 接口。
- 新增：网页任务卡新增「继续」按钮，刷新后可恢复中断或可继续的任务；「清除已完成」不会清掉可续任务。
- 变更：单曲失败不再一律删除未完成文件，网络中断后可复用已下字节，支持按 Range 断点续传（仅在同资源、同 ETag、同体积时给出续传起点）；只有确认是网页验证页 / 片段或音质升级未变好才丢弃残件。
- 变更：采用显式继续而非自动重跑，避免开机抢占带宽去跑用户已不想下的队列；程序化接口与命令行文档同步补命令。

## 2026-12-18 — F1 下载限速（全局 / 单任务，分片共享配额）

- 新增：下载新增全局与单任务限速（单位 kbps，0 为不限速），所有任务与分片共享配额，同时设置时取更严格者。
- 新增：限速可在运行中调整并立即生效；任务信息带限速状态，供前端与 TUI 显示「限速中」。
- 变更：单流与分片下载改为每块先按字节扣配额再写文件，避免多连接绕过限速；探测请求不参与限速；配置入口做范围校验，非法值丢弃。
- 文档 / 测试：配置文档补限速键与示例，新增令牌桶扣配额、关闭限速、取消等待三条断言。

## 2026-12-18 19:31 — todo 与竞品调研报告状态同步（按重构后代码复核）

- 文档：按重构后的代码复核并就地更新待办清单，勾选已落地事项（配置热重载、路由恢复、鉴权与 cookie 脱敏、CORS、原子写 / 防抖、自动化测试、大文件拆分等），更新未落地事项的现状。
- 文档：新增待办条目，标注状态待确认、调研落点路径失效、内存基线未固化、限速 / 续传 / 订阅 / PWA 等零实现项等问题。
- 文档：竞品调研报告为每条功能补「当前状态」并更新落点路径，新增「实施状态复核」章节（已完成工程项、零实现功能项、新架构下加功能的正确链路与落地顺序调整）；本次未改动源码。

## 2026-12-18 19:30 — 完成 todo 56+：ops 全量覆盖 / 链路日志 / keyed 列表 / schema 文档

- 新增：操作接口从 27 个扩展到 140 个，覆盖网易云、歌词、直链、下载、队列、试听、封面、音乐库、错误、音频缓存、账号扫码、系统设置、B 站等域，搜索、详情、歌词、下载等全链路改走统一操作层。
- 新增：日志新增请求链路上下文（自动带上请求号 / 歌曲 / 操作）；下载完成后按来源汇总耗时与换源统计，任务详情新增「耗时 / 换源」两行；前端列表改为按 key 复用节点的更新方式；新增编辑锁工具用于检测并行写入。
- 修复：列表按 key 复用节点后点击事件叠加，点一次触发多次 → 事件改为赋值式绑定；迁移到操作层后在线歌词偏移 / 翻译参数与歌手专辑分页参数丢失、NCM 转换全部失败仍返回成功 → 补齐参数并在成功数为 0 时恢复失败响应。
- 文档 / 测试：操作、CLI 与 API 文档由同一份定义生成并校验一致；架构文档补充 sqlite 取舍结论（暂不迁移）；新增日志上下文与耗时聚合测试，契约测试 12/12 通过。

## 2026-12-18 — 重构续：ops 扩域（搜索/解析/文件/音源/缓存）+ reqId/耗时 + 令牌自动携带

- 新增：操作层扩展到 27 个，新增搜索（含跨平台）、专辑 / 歌单详情与链接解析、文件与音源列表、缓存统计与清空，并把搜索、解析、文件、缓存等 HTTP 接口拆为独立薄壳；新增只读的 `GET /api/ops` 查询全部操作及参数说明。
- 新增：提供 `npm run docs:ops` 生成操作文档并与注册表一致校验；下载任务记录请求号并透传到任务事件与单曲结果，耗时统计补全取链、歌词拉取与等待等分段。
- 变更：前端在局域网模式下自动携带访问令牌（地址栏令牌、请求头、Cookie 种下），图片等无法加头的请求也可通过；服务端再减约 60 行代码。
- 测试 / 文档：新增操作自省 / 文件 / 缓存 / 解析契约测试与局域网鉴权契约测试、下载任务请求号透传单测；生成 ops 文档并同步索引与架构说明。

## 2026-12-18 — 架构重构：ops 用例分层 + 统一事件总线 + 安全/性能收尾

- 新增：引入统一操作层，网页与命令行共用同一套操作（配置、音乐库、错误、任务、试听共 17 个），参数校验与返回格式统一；HTTP 路由按域拆分并保持旧响应形状；统一事件总线与单一 SSE 出口，旧事件路径保留为兼容别名。
- 变更：默认仅监听本机 127.0.0.1，需要局域网时显式开启并自动生成一次性访问令牌，非本机请求访问接口必须带令牌；配置接口不再回传网易 cookie 明文，只告知是否已设置，留空视为不改；封面相关接口 CORS 收紧为白名单来源。
- 变更：配置加载热路径不再频繁探测文件、保存改为原子写并留备份；错误日志改为防抖原子写；缓存清空后旧请求不再写回、各域缓存按需读配置可热更新；ffmpeg 路径按需解析，改配置即时生效；评估后决定暂不迁移 sqlite。
- 测试 / 文档：新增契约测试、单元测试与 `npm run doctor` 自检；同步架构、API、CLI、配置与 README 文档。

## 2026-12-18 — 参考项目克隆指南文档（references/）

- 文档：新增参考项目克隆指南，列出 21 个外部参考仓库的地址、本地目录、体积、许可证与对照内容，提供一键浅克隆命令、大仓库稀疏克隆与直链方案、日常更新清理命令及与调研功能的对应表。
- 文档：明确 `references/` 只放只读参考仓库，不参与构建、运行与测试，目录保留为空壳加说明。
- 文档：文档索引新增克隆指南与竞品调研报告入口，调研报告附录追加链接。

## 2026-12-18 — 项目结构整理与模块化拆分（CLI / 路由 / 前端）

- 变更：命令行命令实现按数据、排版、纠错、配置工具拆出独立模块，对外行为不变；服务端路由按业务域拆分出 B 站与日志模块，路径与注册顺序不变；前端拆分出基础层与调试面板两个脚本文件。
- 变更：根目录清理未引用的旧中间产物并移入回收目录登记。
- 文档：新增架构文档说明分层、模块职责、三条链路、依赖边界与新增功能检查清单；更新文档索引与 README 目录树，测试链补充新模块语法检查。
- 测试：重构前对 33 条命令录制输出快照，重构后逐字符一致；路由表 122 条集合一致并冒烟通过；无头浏览器加载首页无异常。

## 2026-12-18 — `/jobs` 支持查看下载任务进度与详情

- 新增：`/jobs` 现在同时列出下载任务与后台检查，下载任务按 `D1`、`D2` 编号，卡片显示进度条、百分比、已处理 / 总数、成功 / 失败、预计剩余、速度、并发曲目与下载后自检子进度。
- 新增：`/jobs D1` 或完整任务 ID 可查看详情（输出目录、各阶段平均耗时、平均速度、最近完成曲目、失败原因、跳过清单、动态封面数），已完成或已取消任务也可查；支持 `/jobs 下载`、`/jobs 检查` 过滤。
- 修复：任务结束日志「成功」数在有失败时偏少 → 下载器的完成数只统计成功，失败数被重复扣除 → 改为直接输出成功数，并统一「已处理 = 成功 + 失败」口径，有失败时同时写明成功数与失败数。
- 文档：更新命令文档、子命令补全与 TUI 手册说明，README 检查项指引同步。

## 2026-12-18 — TUI 现代进度条 + 实时任务进度区（todo 11）

- 新增：TUI 新增实时任务进度区，在日志区下方最多显示 3 行运行中的下载与后台检查任务（进度条、首数、剩余时间、当前曲目、校验子进度、速度等），无任务时不占行，布局自动收缩日志区保持总行数不变。
- 新增：新增统一的现代进度条样式（分格精度、跟随主题的渐变配色、流光动画、完成后静止，未知进度显示滑动光条），同时用于 TUI 进度区、`/jobs` 任务卡与 `/tasks` 列表。
- 新增：新增 `progress` 与 `progressAnimate` 两项配置，可用 `/tui` 即时开关进度区显示与动画；存在运行中任务时自动逐帧刷新。
- 文档 / 测试：更新 TUI 手册、配置与 CLI 文档；验证进度条宽度与字符、进度区布局与动画行为，测试全通过。

## 2026-12-18 — TUI 完整手册：`docs/tui-manual.md` + `/manual` 命令

- 新增：新增 TUI 完整手册（启动方式、屏幕布局、快捷键、输入与历史、Tab 补全、日志阅读、面板配置、命令与帮助、后台任务与播放、排错等），并新增 `/manual`（别名 `/man`、`/手册`）命令在终端内查看。
- 新增：`/manual` 不带参数显示目录卡，可按章节名、编号、关键词或 `all` 查看指定章节或全本，找不到时给出近似章节建议；支持主题色渲染段落、列表、代码块与表格，Tab 补全可补章节名。
- 变更：中文短词的模糊纠错放宽为允许两步编辑距离，使 `/fuck` 也能纠正中文章节名输入。
- 文档 / 测试：更新 CLI、配置与 README 等文档；验证手册解析、各章节渲染、近似建议、全本输出、补全与 `/fuck` 回归。

## 2026-12-18 — 面板可配置 + 配置点号路径 + 每个命令的详细参数（todo 26）

- 新增：终端面板新增 14 项可配置设置（重绘节流、时钟、级别与模块标签、折行、缓冲与历史上限、提示行、状态栏内容等），新增 `/tui` 命令查看 / 修改 / 恢复默认，改动立即热更新并重绘。
- 新增：`/config get` 支持读取单项或嵌套配置并自动打码敏感字段，`/config set` 支持点号路径直接修改嵌套项，键名拼错会给近似建议，部分设置即时生效；新增全局日志缓冲上限配置。
- 新增：为全部 59 个命令补齐详细参数卡（`/help <命令>` 或 `<命令> --help`，后者只显示不执行）；补充搜索分页、任务命名、歌词行数与偏移 / 翻译、队列范围、日志过滤、列表数量、百分比跳转等参数；修复 Tab 补全给出的规范命令名执行时报「未知命令」的问题。
- 变更 / 文档：嵌套配置改为逐项深合并，避免单写一项覆盖其它项；同步更新配置、CLI 与 README 文档，完成 36 项自测与渲染模拟验证。

## 2026-12-18 — 歌曲自检：整张专辑封面按多数统一

- 新增：歌曲自检在逐首封面判定后新增专辑级统一：按「同一目录 + 同一专辑标签」分组，用封面相似度聚类，取曲目占比最高的那张作为整张专辑封面；无明确多数或并列第一时标记为待定，不擅自动手。
- 新增：判定结果写入专辑信息（一致、多数成员、不一致、缺失、待定），即使单曲官方判错也以专辑多数为准并保留原判定；`--fix-cover` 时把多数封面写回不一致或缺封面的歌曲并备份旧封面，失败保留原文件，被专辑接管的歌曲不再重复走单曲官方修复。
- 变更：缓存新增本地封面哈希支持离线判断；汇总输出新增「专辑封面」统计，问题列表显示「封面与专辑多数不一致」；顺手修正 `--fix-cover` 不带 `--apply` 时误显示「仅体检」的文案。
- 文档 / 测试：README 补充专辑级封面统一规则并更新参数说明；用合成 12 首测试库验证分组、判定、修复、复检与直接扫描专辑目录的场景。

## 2026-12-15 — 试听歌词精确匹配 + /fuck 纠错 + /amll 断开

- 修复：试听时 AMLL 显示的歌词偶尔与当前歌曲对不上；原因是之前每次试听都会重新联网拉取歌词，部分来源的歌曲还会被误当成网易云歌曲查询，导致歌词串歌。现在改为优先使用这首歌自己的本地歌词，本地没有时才联网，并按歌曲来源准确匹配。
- 新增：`/fuck`（别名 `/fk`）可以自动改正上一条敲错的命令并立即执行，`/fuck --dry` 只预览修正结果而不执行；它支持纠正命令名、子命令、选项名和取值，也能根据错误信息推断正确写法。
- 新增：`/amll off`（也可写 `disconnect`、`断开`、`关`）会主动断开与 AMLL Player 的连接，并写入配置，重启后也不再自动连接；同时补充 `/amll on [地址]` 与 `/amll reconnect`，手动重连成功后会写回开启状态，避免重启后连接又变回关闭。
- 文档：补全 `/amll`、`/fuck` 命令及歌词精确匹配、AMLL 歌词对不上的排错说明。

## 2026-12-15 — AMLL 动态封面可命令控制：只 Apple / 只 Spotify + Canvas 频率与重复遍数

- 新增：`/cover amll` 命令组，可以设置 AMLL 显示哪一版封面（Apple、Spotify 或两者）、Canvas 开关、出现频率、每首最多几场、每场连续重复几遍、单场停留上限，以及是否隐藏封面、是否只在歌词页显示、恢复默认等；参数逐项校验，打错只提示用法、不改动配置。
- 新增：新增 AMLL 动态封面的统一配置项，以及供插件设置页读写该配置的接口，使设置页和下载器可以互相同步。
- 变更：AMLL 插件升级到 1.4.0，按选定版本显示封面和 Canvas，支持固定间隔排点与每场连续重复播放，设置页新增「AMLL 显示版本」「每隔几秒一场 / 每场重复播放」等选项。
- 变更：`/cover mirror` 不再误把 `amll` 当成自己的别名，`/cover` 状态卡和帮助同步显示 AMLL 版本与 Canvas 设置。

## 2026-12-15 — /help 重排版 + /jobs 看得见「在干嘛、还剩多久」

- 新增：`/jobs` 任务卡为每个后台检查任务显示当前阶段、进度条、正在处理的歌曲或专辑，以及预计剩余时间；`/jobs <编号>` 可查看单个任务的详细内容与最近输出，方便排查卡住或变慢。
- 变更：`/help` 输出重排为整页一条多行日志，分组标题更清晰、用法列全局对齐、长说明自动折行、快捷键提示不再丢失；`/help <关键词>` 现在也匹配分组名，例如 `/help 后台` 能列出整组后台检查命令。
- 变更：任务结束的摘要不再混入进度数据，后台任务启动时会提示可用 `/jobs` 查看进度与剩余时间。
- 文档：更新 `/help` 排版规则与 `/jobs` 字段说明。

## 2026-12-14 — 没动态封面的歌不再空转：插件出提示、停请求，还能一键拉取

- 修复：播放没有动态封面的歌时，插件每 3 秒重复发送几条必然失败的请求，一直持续到切歌；原因是服务端无法区分「这首歌没有封面」和「服务出错」，插件只能不断重问。现在服务端明确回答「没有封面」，插件据此调整探测节奏并在确认没有封面后停下来。
- 新增：插件 1.3.0 在没有动态封面时于左下角提示「《歌名》没有动态封面」并说明原因（正在抓取、上次失败、没有可用凭证等），提供「拉取动态封面」「再查一次」「这首别再提示」按钮；设置页也可以直接为当前播放的歌曲拉取。
- 新增：手动拉取只需歌曲 id 即可发起抓取，抓取失败的原因会被记住并显示给用户。
- 变更：无封面状态改为正常响应，老插件仍可安静保留静态封面；同一首歌不会被并发重复抓取；浮窗没有视频时直接显示静态封面，不再一直转圈。

## 2026-12-14 — 用户体验体检：编号/参数/配置的「静默失败」一次清掉

- 修复：用 `/sa` 搜索专辑后，`/url 1`、`/play 1`、`/dl 1` 会播错或下错歌；原因是编号把专辑当成了歌曲去解析。现在只有最近列表确实是歌曲时才接受编号，否则会提示下一步该用的命令。
- 修复：`/help <关键词>` 查不到只存在于「更多」里的命令，例如 `/help config` 会报「没找到」；原因是只搜索了常用分组。现在改为两组一起搜索并去重，输入时带不带前导斜杠都能匹配。
- 修复：数值选项打错（例如 `--limit=jt30`）会被静默按默认值执行，`/dl 1.5`、`/dl last 0` 等非法编号或数量也会被静默处理，`/config set` 写错键名或非法取值仍显示「已更新」；现在这些情况都会明确提示并拦截，配置校验通过后回显也不再输出敏感信息。
- 修复：`/quote mode custom` 在没有自定义句子时假装切换成功，`/cover` 遇到不认识的子命令却报「还没有歌曲」，`/dl` 在歌曲全已在库时仍提示创建了 0 首任务，`/restart` 等启动参数打错被静默忽略；现在都会给出明确提示。
- 修复：网页端中文输入法组词时按回车会误提交，歌手页下载按钮和「保存设置」可以连点重复提交，AMLL 配置保存失败仍显示绿色「已保存」；现在分别跳过输入法回车、请求期间禁用按钮，并在失败时红色提示。

## 2026-12-14 — CLI 可改一言 + AMLL 插件加 Spotify Canvas 全屏舞台

- 新增：`/quote` 命令让一言可以自定义，支持开关、选择或增删分类、添加或删除自定义句子、切换自动/混合/自定义模式、预览下一句和恢复默认，改完立即生效，无需重启。
- 新增：AMLL 插件 1.2.0 新增 Spotify Canvas 全屏舞台：播放过程中随机 1~2 次全屏播放竖屏动态视频，播放期间隐藏 Apple 动态封面只留歌名和歌手，播完自动恢复。
- 变更：Spotify Canvas 转码时保留原始竖屏比例，不再裁成方图（旧的方图缓存需重新抓取才会变竖屏）；同时修复多个请求同时镜像同一首歌时互相争抢临时文件的问题。
- 文档：更新 `/quote` 命令与配置、Canvas 舞台行为及插件说明。

## 2026-12-14 — 移除 `amllFrame`（推首帧被插件取代）+ 修 appPort 不生效 + 断线自动接回

- 修复：重启 AMLL Player 后动态封面和歌词全都不推送，必须手动重连；原因是自动重连默认关闭，而安装或更新插件又必须重启 AMLL。现在只要连接成功过，之后断开就会自动退避重连并重新推送。
- 修复：配置的 `appPort` 不生效，服务仍监听旧端口导致插件连不上，插件自动发现端口也常失败，测试连接误报不通；原因是启动脚本写死了端口覆盖配置、健康检查接口缺少跨域头、插件探测方式与正常请求不一致。现在启动脚本优先读取配置端口（显式传参仍可临时覆盖），服务启动时把实际端口写回插件，探测时机与跨域头也已修正。
- 移除：删除 `amllFrame` 配置、`/cover amll on|off` 命令及相关界面；播放器大封面已由插件直接播放视频，原先推送的首帧图用不上，切歌时也省去多余的抽帧和图片推送。
- 修复：`/cover pick` 切换封面版本后 AMLL 插件仍播放旧版；原因是镜像文件路径不变，播放器不会重新读取。现在切换版本后会刷新镜像，插件发现文件更新后会自动重建视频，无需重开播放器。

## 2026-12-13 — Spotify 源修复：TOTP 换 token + canvaz-cache 取 Canvas

- 修复：Spotify 动态封面抓不到，上一版误判为 Canvas 已下线；原因是接口换代，旧的 Canvas 接口已失效，旧的换取令牌方式也已过期。现在改用新的验证码方式换取令牌，并改走新的 Canvas 查询接口，补上必需的客户端令牌和 iOS 客户端标识后已能正常抓取。
- 新增：新增浏览器登录后手动获取 Spotify 凭证的操作，作为自动换取令牌失败时的兜底；抓取失败后会冷却一段时间，避免反复发无效请求。
- 变更：Spotify 搜歌优先使用官方搜索接口，失败时切换到备用查询方式；网络请求支持提交数据并自动解压响应，结果解析更稳定。
- 实测：多首测试歌曲可以成功抓取（首首约 20 秒，后续约 35 秒），确实没有 Canvas 的歌曲会快速失败，不再空等。

## 2026-12-13 — AMLL Player 插件：把播放器那张大封面换成动态视频

- 新增：新增 AMLL Player 插件，直接在播放器界面里把原来那张静态大封面替换成动态视频播放，位置、尺寸和圆角裁切都保持不变，不影响其他界面。
- 新增：下载动态封面时会额外镜像一份到 AMLL Player 能读取的目录（同盘用硬链接、跨盘复制），并提供接口让插件获取视频位置，即使用户的音乐目录在别的盘也能播放。
- 变更：动态封面默认不再截断时长，保留完整的无缝循环（原先默认截到 8 秒，循环点处会顿一下），代价是单个文件体积变大，去重后每张专辑仍只保存一份。

## 2026-12-13 — 动态封面：多线程 / 高质量 / 同封面去重 / 两版并存 / AMLL 首帧

- 新增：动态封面支持一次抓取 Apple 与 Spotify 两版并存，主文件按偏好指向其中一版，同时生成 `切换动态封面.cmd`，在资源管理器里双击即可切换版本；哪版抓不到就只用另一版。
- 新增：`/cover` 增加 `both`、`prefer`、`quality`、`dedupe`、`preview`、`amll`、`pick` 等子命令；其中 `pick` 在试听中一条命令同时切换 AMLL 显示的首帧和磁盘主文件指向。
- 新增：AMLL 封面改用动态封面首帧（抽取一帧小块 JPEG 推送，抽帧失败则静默退回歌曲封面）；试听时后台异步抓取、不阻塞播放；另提供首帧查询接口供网页预览。
- 变更：抓取并发默认 1 提到 3（上限 6）；新增画质档 `high`（默认，边长抬到 640）/ `std`；同封面去重，内容相同的动态封面只存一份、各歌曲位置共享，状态卡显示已省空间。
- 文档：更新动态封面、试听、配置与 CLI 文档，写清两版并存、一键切换以及 AMLL 只能接收首帧的限制。

## 2026-12-13 — 修复「歌 0 秒就播完」：声卡打不开被误判成流截断

- 修复：歌曲刚起播就显示播完、反复从 0 秒续播后队列暂停自动续播 → 原因是声卡打不开时播放器以成功状态退出，被当成流截断并无限续播；修法是识别设备打不开后自动换一种音频驱动重试，仍失败就直接提示「音频输出设备打不开」并停下。
- 修复：截断判定改为只有播过 5 秒以上才算截断，0 秒结束视为起播失败；起播失败时本地文件改走在线、网络流重新解析，并避开刚删掉的坏缓存。
- 修复：索引时跳过体积过小的残片缓存并清理陈旧残片，避免这类文件一打开就立刻结束、表现和声卡失败一样。
- 文档：更新试听文档的截断判定描述，排错表新增「歌 0 秒就播完」一条。

## 2026-12-13 — WebUI UX 巡检：顶栏吸顶 / 回顶修复 / 横滑可发现性

- 修复：页面一滚顶栏（主题、账号、B 站、错误日志、设置等）就消失 → 原因是顶栏随页面滚走而导航吸顶；修法是桌面端顶栏改为吸顶并加深底色、导航下移避让，窄屏不吸顶。
- 修复：手机点底部导航「搜索」回不到页面顶部 → 原来只滚到搜索卡片；改为直接滚回页面顶部。
- 修复：手机上设置分类条与 B 站收藏夹条横滑时看不出右侧还有内容 → 在右端加渐隐提示。
- 变更：手机端顶栏明确不吸顶，想换主题或账号需先点底部「搜索」回顶。

## 2026-12-13 — 修复 TUI 顶栏「已播」时长：随机模式下是个假数字

- 修复：随机播放时顶栏「已播」时长虚高且忽大忽小 → 原因是按当前索引之前的整曲时长累加，索引乱跳就会多算；改为按真实播放进度累计（拖动进度、换直链续播不虚增，暂停不计，队列外歌曲不计）。
- 变更：顶栏时间改为「已播 32:20/45:37」带语义标注；累计已播时长随队列持久化，重启不归零，`/queue clear` 时清零。
- 文档：README 里已播时长的描述同步更新。

## 2026-12-13 — 下载后自动自检 + 任务卡双进度条（下载 / 自检 颜色区分）

- 新增：下载任务收尾自动对标签与歌词做一次自检，进度显示在任务卡第二根进度条（玫瑰色，与下载主色区分），结束后显示「全部正常 / N 待看 / 修 N」；自检期间状态标签变为「自检中」。
- 新增：设置「下载策略」新增自动自检、自动修复、离线、超时等开关；CLI `/dl ... --no-verify` 只关闭本次自检；自检报告单独保存，不覆盖手动体检结果。
- 修复：CLI `--no-cover` 无效、加了参数照样抓动态封面 → 原因是下载入口没把封面开关传下去；已接通，并顺带传递自检开关。
- 修复：Spotify 动态封面源不可用，用 spotify 源时会卡 60 秒后报请求超时 → 原因是 Spotify 网页换取 token 的接口已被官方封禁，Canvas 链路走不通；已改为 Canvas 接口先直连再走代理、token 失败给出可读提示，默认来源会静默回退到 Apple。

## 2026-12-13 — 网页毛玻璃：面板半透明、背景二次元图能看见了

- 新增：设置 → 外观新增「玻璃强度」四档（实心 / 微透 / 标准 / 通透），默认标准，点一下立即生效并保存。
- 变更：顶栏、导航、卡片、播放条、弹窗改成半透明磨砂玻璃；背景壁纸不再重度模糊、压暗层减弱，模糊交给面板本身；深色模式单独压暗底图以免插画过曝。
- 修复：背景图经常加载不出来 → 原因是首个图源国内直连常超时且没有超时兜底；改为按实测速度重排图源，每个源独立 5 秒超时后立刻换下一个。
- 修复：首次访问或清过缓存后玻璃档位不生效、非得打开一次设置才变 → 原因是启动路径没应用该档位；已在启动加载时应用，并用本地缓存避免刷新时先闪一下默认档。

## 2026-12-13 — 动态封面：整专辑自动补 / 已有目录批量 / 登录一次自动抓凭证（适配 AMLL-into-SPW）

- 新增：登录自动抓凭证——用本机浏览器开独立窗口，用户只需完成登录（Apple 甚至无需登录）即可自动获取并保存凭证，结束后自动关闭窗口并保留登录态；设置里每个凭证旁新增「登录并自动抓取」按钮。
- 新增：整专辑自动抓动态封面，覆盖专辑页整张下载、歌手下全部专辑、多选专辑、`/album N --dl`、`/dl all` 等场景，且不受总开关限制；`/dl` 新增 `--cover` / `--no-cover` 任务级开关。
- 新增：`/cover album <目录>`（别名 `dir` / `sync` / `scan`）给已有专辑目录批量补封面，支持递归/`--flat`、`--dry`、`--force`、`--limit`、`--jobs`，重复运行不发任何网络请求；`/album N --dl` 整张下载后顺带抓封面。
- 修复：Apple 动态封面永远抓不到（搜索成功但动态视频恒为空）→ 原因是该数据挂在专辑而非单曲、字段名也猜错了；改从专辑接口按方形优先取视频后正常；同时把默认商店区域由 cn 改为 us（国内几乎抓不到），token 失效直接提示重新 `/cover login apple`，搜索打分加入专辑名。
- 变更：下载任务结束最多等封面 45 秒再报完成，日志显示「动态封面：6/12 首已就绪」；抓不到只记日志，不影响下载结果与入库。

## 2026-12-13 — 动态封面（Apple Music 动态专辑图 / Spotify Canvas）

- 新增：播放条封面可以动起来，支持 Spotify Canvas、Apple Music 动态专辑图、本地同名文件、现成链接四种来源，统一压成方形、无声、默认 8 秒 480px 的视频后落盘（已入库的歌随音乐存放，仅试听的集中存放）。
- 新增：网页播放条用视频替代静态封面，点封面可打开全屏浮层看大图，浮层缺封面时可一键抓取；设置 → 外观新增动态封面开关、来源、代理与凭证配置。
- 新增：CLI `/cover`（别名 `/dc`）提供状态卡、开关、设置来源/代理/凭证、对指定歌曲抓取与删除等操作，并支持 Tab 补全。
- 变更：下载入库后若开启动态封面会顺手抓一次，抓不到只记日志、不影响结果；配置接口只告知凭证是否已填、不回显明文，网页保存设置时凭证留空不会被清掉。
- 文档：新增动态封面文档（凭证获取、本地命名、配置字段、排错），并同步 CLI、配置与 README。

## 2026-12-13 — WebUI 支持更换配色方案（8 套预设，日间/深色各一版）

- 新增：新增 8 套预设配色方案（Material 默认、Mocha、Gruvbox、Tokyonight、Nord、Dracula、Rosepine、Solarized），每套都有日间与深色两版；设置 → 外观以色块网格展示，点一下立即生效并保存。
- 变更：网页偏好新增配色方案项，网页只能写这一项界面设置；原先写死的零散颜色改为跟随方案，阴影也随主色染色；切换日间/深色会按当前方案重新上色。
- 修复：换方案后刷新会先闪一下旧配色（深色用户先看到一帧白）→ 原因是首屏渲染前未应用配色；改为先用本地缓存涂一遍再渲染。
- 文档：README 与配置文档补充配色方案说明。

## 2026-12-13 — CLI 其它功能巡检（静默改状态 / 静默没反应 / --exec 卡死）

- 修复：`--exec` 跑完命令后进程一直不退出（脚本/CI 里等于卡死）→ 原因是后台连接与子进程让事件循环一直存活；改为收尾主动退出，但有下载任务进行中时等任务结束再退，不掐下载。
- 修复：`--exec` 无论成功失败都退出 0 → 改为命令失败时退出码为 1。
- 修复：一批静默生效或毫无反应的输入——`/loop` 收到无法识别的值反而打开循环、`/qplay` 越界或非数字悄悄播了别的歌、无面板模式 `/filter` `/pause` `/resume` 毫无反应、`/clear` 提示已清空但缓冲没少、`Ctrl+F` 第一下像失灵、`/cache` 未知子命令直接显示状态卡、`/songcheck` 拼错选项被静默忽略、`/dl` 音质写错跑到看不懂的报错、连续重复命令被历史重复记录 → 各自补上校验与可读提示（非法输入报错或降级按设置执行），历史改为忽略连续重复，日志提示级别也分清警告与普通信息。
- 文档：CLI 文档补充 `/loop` `/qplay` `/clear` 的实际行为、`Ctrl+F` 过滤循环顺序，以及自动化退出码与 `--exec` 显式退出的说明。

## 2026-12-13 — Tab 补全：一轮体验自查（空行瞎补、别名补歪、窄屏只剩说明）

- 修复：空行按 Tab 凭空多出一个 `/` 并弹出一屏候选 → 原因是命令名候选统一带 `/`、公共前缀正好是 `/`；改为空行和空词不再补全（命令后的空位照常出子命令菜单）。
- 修复：别名后 Tab 补歪（如 `/s` 首项是 `/sa` 而非 `/search`）、`/dl 1,2` 后按 Tab 毫无反应 → 原因是只按字母序排列且参数位为空时只查子命令；改为别名对应的主名优先、主名打全时只留它自己并直接接空格写参数、参数位为空时同时列出子命令与选项。
- 修复：窄终端下候选行只剩说明并截掉 `+N`、Tab 循环到第 12 项看不出选中谁、普通模式补完后还要手敲空格 → 说明限宽预留 `+N` 位置、选中项始终滚到可见、唯一候选自动补上空格。
- 文档：CLI 文档补充补全规则（空行不补、主名打全、别名补主名、补完跟空格）与候选行展示说明；同时补全选项清单、修正状态栏提示（加入 Tab 并恢复 Ctrl+P）。

## 2026-12-13 — CLI 新增 Tab 补全（fish 风格浅色 ghost 提示 + 候选循环）

- 新增：CLI 新增 fish 风格 Tab 补全——输入时在光标后显示浅色候选提示，按 Tab 接受提示、补公共前缀或展开候选菜单，Shift+Tab 反向循环、Esc 关闭；候选带说明，按「命令名/别名 → 子命令 → 选项 → 选项值」逐层补全，第二个参数起不干扰。
- 新增：全屏面板与普通模式（`--no-tui`）都支持补全，普通模式没有灰字提示；状态栏提示把「Tab 补全」提到最前。
- 修复：输入 `/qm` 时不显示提示且按 Tab 弹出只差几个字母的候选菜单 → 原因是别名与正式命令同时候选、公共前缀等于已输入内容；改为自动剔掉这类别名，并支持光标停在词中间时按已输入部分补全、`--quality=loss` 这类选项值也能补出。
- 文档：CLI 文档新增「Tab 补全」整节，快捷键表与 README 同步。

## 2026-12-13 — config 新增 appPort 与 AMLL port 两个端口配置项

- 新增：新增两个端口配置：网页服务端口（`appPort`）和 AMLL 连接端口覆盖，默认都不覆盖、沿用原值；网页设置中新增「网页端口」与 AMLL「端口覆盖」两个输入框。
- 变更：端口优先级统一为命令行 `--port` 高于环境变量 `PORT`，再高于配置文件，最后用入口默认值；`/config` 无参摘要增加网页端口显示。
- 文档：配置文档、CLI 文档与 README 同步端口说明与常见问题。

## 2026-12-13 — 新增 `/config` 命令详细参数文档

- 文档：新增 `/config` 命令的参数说明文档，涵盖 `/config` 与 `/config set` 的用法、值转换规则、全部可改配置项及生效时机、已知问题和常见问题。
- 文档：文档索引、CLI 命令表和根 README 命令表都补上了该文档入口。
- 修复：`/theme` 提示和命令文档推荐的配色配置写法不生效（配置写入不支持点号路径，只生成无用键），因此相关示例改为直接用 `/theme gruvbox` 换配色，并在文档中注明点号路径无效。

## 2026-12-13 — AMLL 改为「启动连一次」，默认不再自动重连

- 变更：AMLL 改为按需触发连接，只在程序启动、保存设置或手动重连时尝试，连不上就保持未连接状态，不再后台反复握手。
- 变更：新增自动重连开关（默认关闭），需要恢复原来断线自动重试行为可在配置中开启；启动日志和状态卡文案同步去掉「断线自动重连/重试中」。
- 修复：AMLL Player 没开时后端会无限重连、刷屏日志 → 原因是此前无条件自动重连 → 现在默认关闭自动重连，仅保留触发式连接，可通过开关恢复旧行为。
- 文档：根 README 与试听相关文档更新了连接策略和手动重连说明。

## 2026-12-13 — 歌曲自检 / 专辑核对并入主 CLI（后台任务）

- 新增：主 CLI 新增 `/songcheck`（别名 `/sc`、`/selfcheck`）、`/albumcheck`（`/ac`）和查看后台任务的 `/jobs`（`/job`），提交后在后台独立运行，中间的输出只收集不刷屏，任务结束才把结果摘要整块输出。
- 新增：两种检查命令支持完整的检查选项（修复、封面检查与修复、离线快检、跳过完整性检查、生成并打开报告等），短命令模式会等检查跑完再退出。
- 变更：不带目录时优先沿用上次使用的目录，再回退到默认输出目录；`/albumcheck` 默认不自动弹开报告，需显式开启；`/help` 增加「本地检查（后台）」分组与详细选项。
- 文档：根 README 与 CLI 文档补充了这三个命令的入口和「只显示结果」的后台任务说明。

## 2026-12-13 — 歌曲自检加「封面 + 完整元数据」判定与封面修复

- 新增：歌曲自检新增 `--cover` 封面与完整元数据核对，把内嵌封面与网易官方封面做相似度比对并给出正常 / 疑似 / 错误 / 缺失 / 版本不同等判定，同时核对曲目号、年份、作词作曲等元数据。
- 新增：新增 `--fix-cover` 封面修复，仅在版本一致且封面缺失或判定错误时下载官方封面替换，并校验时长与新封面相似度；旧封面会备份，不动整首音频。
- 变更：交互入口增加对应模式及结果卡中的「封面/元数据」统计；网易匹配收紧为歌名对得上才采用官方记录，避免用别的歌的封面误判。
- 修复：`--cover` 首次运行会报错崩溃，且 `歌曲自检.cmd` 提示仍写「判定为错会自动改正」与实际默认只读不符 → 改为直接读取已探测的曲目信息并在缺失时用文件名和目录兜底，同时同步修正提示文案。
- 文档：README 功能清单、模式表、封面章节和参数表补齐判定与修复说明。

## 2026-12-13 — README 补齐「歌曲自检」完整说明

- 文档：根 README 新增「歌曲自检（标签 + 歌词对位）」章节，说明五种模式（默认只读体检，需显式开启才写文件）、命令行参数、判定依据与各判定词的处理边界、备份与报告产物，以及与单曲时间轴微调的分工。
- 文档：功能清单与使用方式表补上 `歌曲自检.cmd` 入口，目录结构补充相关文件说明，文档索引同步更新。

## 2026-12-13 — Web 面板补 selectBest 开关 + 评选语义定稿

- 新增：Web 设置面板「音源与代理 → 洛雪音源」新增「下载前先并发评选所有脚本，按当前所选音质取最高档再下载」开关，保存时不会抹掉该音源段的其它已有设置。
- 文档：评选语义经确认定稿为「正好命中目标档优先于绝对最高档」——例如所选 320k 命中 320k 即停止、不擅自升到无损，只有目标档无候选时才考虑超配或低档，并写入文档防止后续误改。
- 文档：洛雪音源文档的面板能力列表补充该勾选框说明。

## 2026-12-13 — 洛雪选源：先并发评选「所有脚本里的最高音质」，命中后再下载

- 变更：洛雪音源选源改为先并发探测所有脚本，按当前所选音质统一评选出最优结果后再下载，不再按脚本顺序谁先返回就用谁；补充识别母带等私有高档位，命令行指定的音质也会生效。
- 变更：评选规则为「正好命中目标档 > 高于目标且超配最少 > 低于目标中最高」，同档取更快；新增评选开关和探测超时配置，`/lx` 首行显示当前目标档，并支持 `/lx best on|off` 切换。
- 测试：用模拟脚本验证了正好命中、全部低于目标、优先超配、只能超配、脚本超时、关闭评选等情况，均通过。
- 文档：更新洛雪音源文档的换源链、配置与排查速查，以及 CLI 命令表。

## 2026-12-13 — AMLL 突然变成「黑封面 + 没歌名 + ▶，进度却还在走」

- 修复：执行 `--exec` 短命令时 AMLL 界面会变黑封面、没歌名、显示暂停键但进度照走 → 原因是短进程退出时无条件清空 AMLL 显示，即使另一进程正在播放 → 现在只有本进程确实播放过才清空，否则静默断开、不动显示。
- 新增：新增 `/amll resend`（与 `/amll test` 同义），会把当前曲目的元数据、封面、歌词、进度、音量和播放状态整份重推给 AMLL，显示错乱时可立即恢复而不用等切歌。
- 修复：此前提示「当前试听状态已重发」但实际没有发送任何数据 → 现在会完整重发全部播放信息。

## 2026-12-13 — 只勾了一个音源却还在探测别的；脚本超时冒成 `[crash] ERROR`

- 修复：设置里只勾选一个音源，日志却仍在探测其它未启用的音源 → 原因是所有脚本先被加载运行、之后才按启用名单过滤 → 现在改为在执行前就筛掉未启用的脚本，启动日志明显减少。
- 修复：音源脚本请求超时会以我们自己的 `[crash] ERROR` 冒出来 → 原因是超时等多条路径会重复回调脚本、其内部异常无人接收 → 现在请求结果只交付一次，脚本内部异常改为提示级日志并标注所属脚本，同类信息短时间合并。
- 变更：音源脚本日志统一打上脚本名标签并降低常规输出级别（警告与错误保留），调试级别下也能真正看到调试日志。
- 文档：洛雪音源文档补充过滤时机、脚本日志和回调异常说明及排查条目。

## 2026-12-13 — 洛雪脚本「冷却期」不再一首歌就禁、也不再刷 WARN

- 修复：日志频繁刷出脚本处于冷却期的警告且看不出原因与剩余时间，一首歌失败就会把整个脚本禁掉两分钟 → 原因是单曲所有档位失败即触发整脚本冷却，且冷却期每首歌都告警 → 现在改为连续两首歌整脚本失败才冷却、成功即清零，冷却记录原因与截止时间，开始冷却只提示一次、冷却期内降为调试日志。
- 新增：`/lx` 可列出各脚本的支持情况、音质档位和当前状态（正常 / 连续失败次数 / 冷却剩余时间与原因），`/lx reset [名字]` 可立即清除冷却，不用干等。

## 2026-12-13 — 修「/loop 明明开着，切歌却说最后一首」

- 修复：`/loop` 显示已开启，切下一首却提示「已经是最后一首」 → 原因是随机模式下重洗后牌堆为空（如队列只有一首歌）时直接判定无下一首、未考虑循环状态，且提示文案写死为未开启循环 → 现在牌堆为空且循环开启时原地重播当前曲目，提示文案按实际循环状态显示，循环状态切换后界面立即同步。
- 测试：顺序 / 随机 × 单曲 / 多曲 × 循环开 / 关 × 上一首 / 下一首的全部组合验证一致。

## 2026-12-13 — CLI 列表改成「整块一条日志」（消息不再刷屏）+ 配色改走 damin 主题

- 新增：CLI 配色改为内置 17 套主题预设（默认深色），新增 `/theme [预设名]` 查看或切换主题、重启后生效；TUI 与启动画面的标题、日志级别、提示符、状态栏颜色统一由主题控制。
- 变更：搜索结果、专辑、歌单、歌手、B 站等列表改为整块一条输出，重复的歌手/专辑列只在表头出现一次，编号与时长对齐成两列，默认不显示歌曲 ID（需要时加 `--ids`）。
- 变更：`/q`、`/library`、`/errors`、`/tasks`、`/sources` 一并改为整块输出；用法错误的提示不再刷红色错误，部分命令不带参数时会提示最近的搜索结果。
- 文档：CLI 文档新增「列表输出」小节，说明整块输出、列去重、对齐规则与 `--ids`。

## 2026-12-12 — `/restart` 改为重启整个后端进程

- 变更：`/restart`（`/rs`）从「只重启 HTTP 服务」升级为拉起全新的 CLI 进程，队列、播放器、音量、AMLL、缓存全部重新初始化。
- 变更：重启前先收尾（停 TUI 与播放、清 AMLL 显示、释放端口），新进程接管同一终端并继承原有启动参数；程序化调用仍保留原来的仅重启 HTTP 行为。
- 测试：实测普通模式下执行 `/restart`，旧进程退出、新进程在相同端口完整重启。

## 2026-12-12 — 修复重启后 CLI 与 AMLL 音量不一致

- 修复：重启后 CLI 显示 100% 音量而 AMLL 停在旧值 → 原因是 CLI 音量未持久化、发给 AMLL 的音量指令不被其处理，重连重推时也未带音量 → 现在音量写入配置并在重启后恢复，改用 AMLL 能识别的状态推送方式，AMLL 端拖动音量时 CLI 也会跟随并保存。

## 2026-12-12 — 启动/状态/顶栏显示调整

- 变更：启动成功提示不再显示当前时间，改为显示启动耗时；`/about` 去掉启动时钟，改为显示已启动时长，并新增本次进程的「已听歌数」。
- 变更：全屏顶栏新增队列「已播放时长/总时长」，超过 1 小时以时:分:秒显示，窄屏时优先保留此项。

## 2026-12-12 — 1500 首队列 + AMLL 手动重连

- 新增：新增 `/amll reconnect` 命令和网页设置中的「立即重连」按钮，手动强制重连 AMLL 并在连上后自动重推当前曲目、封面、歌词和进度。
- 修复：1500 首的大歌单加入队列时只进了前 1000 首 → 原因是歌单详情只返回前 1000 首曲目，而完整 ID 列表可用 → 现在按完整列表分批补全曲目并保持原顺序，补全失败时退回已有曲目。
- 变更：队列上限从 2000 提升到 3000。

## 2026-12-12 — 试听改为后端本地出声（ffplay），浏览器只做遥控器

- 新增：试听改为由后端用 ffplay 在本机直接出声，浏览器页面只做遥控器，CLI 播放无需打开网页也能出声；暂停、继续、定位、音量调节和自然播完自动下一首均由后端统一处理。
- 变更：进度由后端估算并持续回传页面，网页据此校准并平滑推进进度条；AMLL 的反向控制也直接作用于后端播放引擎。
- 修复：播放中 CLI 状态栏与 AMLL 进度条停在 0 不动（网页因自身插值看起来正常）→ 原因是后端播放过程中没有定期推送新进度 → 现在播放中每半秒推送一次进度并同步给 AMLL。

## 2026-12-12 — CLI 新增 `/restart` 命令（重启 HTTP 服务）

- 新增：新增 `/restart`（别名 `/rs`）命令，TUI 面板和普通命令行模式都能使用，重启 HTTP 服务并沿用当前监听的端口与地址，改完后端代码无需退出 CLI 重跑。
- 变更：该命令后续已升级为重启整个后端进程，仅在程序化调用时保留「只重启 HTTP 服务」的回退行为。

## 2026-12-12 — 新增 `tools/album-organize.js`（散装歌手目录按专辑归档）

- 新增：新增散装歌手目录按专辑归档工具，把平铺的歌曲文件整理为「歌手/专辑名/歌手 - 歌名」规范结构并让标签对齐网易云官方信息；判定依据为官方专辑与曲目表加本地时长核对，同名录音室专辑优先于合辑/精选。
- 新增：支持改标签、移动归类、统一文件名等操作，默认只预览不改动，改标签前全量备份、单文件失败可回滚，移动记录可原路退回，不删除任何文件；另提供 `--cleanup-bak` 清理残留旧备份。
- 修复：改标签替换成功后仍被统计为失败，还丢失了「已重命名、未删备份」的中间状态 → 原因是删除旧备份被安全删除策略拦截时被误判为替换失败 → 现在替换与删除分开处理，删不掉只记为残留并提示用 `--cleanup-bak` 收尾。

## 2026-12-11 — 新增 `歌曲自检.cmd`（双击入口）与终端 UI 模块

- 新增：新增 `歌曲自检.cmd` 双击入口，用法与专辑核对一致：双击弹出交互菜单，也可把文件夹拖上去直接运行；提供「体检（只读）/ 体检并修复 / 只查标签 / 只查歌词 / 离线快检」五种模式，记住上次目录与模式，开跑前显示规模与预计耗时，跑完输出结果卡。
- 变更：自检判定用词统一为中文（对得上 / 标签要改 / 歌词要换 / 需人工 / 版本不同 / 查询失败）；同目录重复运行走缓存，只补查未查过的内容，并如实显示耗时。
- 修复：`.cmd` 中文在 cmd.exe 下乱码 → 原因是按 UTF-8 加切换代码页写入，与项目 GBK 约定冲突 → 改为模板 UTF-8、发布件 GBK + CRLF 且不切换代码页，并把终端组件抽成公共模块复用，解决目录与模式连续提问时管道输入第二行可能丢失的问题。

## 2026-12-12 — FLAC 尾部残帧：定位到「源文件自带」并做无损修复

- 修复：本地库部分 FLAC 播放到结尾会报 `invalid sync code | invalid frame header`，经排查确认该残片是搬运站源文件自带的尾部垃圾，并非下载器损坏；现在采用无损重封装的方式修复，并保留封面和全部标签，解码校验结果与源文件一致。
- 新增：下载 FLAC 时自动检测尾部残帧，只有发现残帧才执行修复，正常文件不受影响，修复失败也不会破坏原文件。
- 新增：提供批量检测与修复工具，可按坏文件清单、目录或单个文件处理，并支持输出检测/修复报告。
- 变更：本地库批量修复 227 个坏文件后全部完好、没有临时文件残留；测试期间新增了对应语法检查。

## 2026-12-12 — 用户体验 bug 一轮清理（前端交互 / 竞态 / 状态一致性）

- 修复：歌手页勾选「只看正式专辑」且结果为空时页面一片空白、筛选控件也消失；原因是空列表未渲染操作条且后续取值缺少空保护，现在空列表保留操作条并给出空因说明。
- 修复：快速切换搜索平台或连按回车会闪回上一平台的结果，出现标题与歌曲对不上、下载按错源匹配；原因是搜索没有判断请求代次，切平台触发的重搜又被状态拦截，现在过期结果一律丢弃。
- 修复：试听取链失败时，播放条显示错歌名并卡在「解析中」；原因是在拿到直链前就修改了播放条文案且失败后没有回滚，现在拿到直链才更新，失败则还原上一首或收起播放条。
- 修复：同时修正列表加载失败后停在「正在解析…」且没有重试入口、文件列表截断无提示、音乐库条数与状态不一致、自定义下载目录路径包含 downloads 一词时设置框显示为空、「打包保存到手机」会把页面文字误改、B 站收藏夹快速切换串台、错误日志弹窗重复叠加监听等问题。

## 2026-12-12 — 汽水音乐搜索 / 下载 / 歌词（QRC 逐字）

- 新增：新增「汽水」搜索源，无需登录即可搜索歌曲并获取歌曲详情与逐字歌词，网页端搜索源切换、歌词获取与健康检查同步接入。
- 新增：下载时按歌曲来源分别获取歌词，并记录这首歌的歌词来自哪一家，歌词不再错配。
- 修复：QQ、酷狗、酷我、咪咕等来源的歌曲下载后，歌词对不上甚至完全无关；原因是无论歌曲来自哪个平台，都去查网易歌词，现在按来源分别获取，无法确定来源时不写歌词，避免写入错误歌词。
- 文档：补充汽水音乐的能力说明；明确其音频直链无法直接获取，下载采用汽水元数据 + 汽水歌词 + 跨平台换源音频，错源校验仍会标记可疑歌曲。

## 2026-12-12 — AMLL 音量双向 / CLI 播放控制 / `/info` 分组显示

- 修复：在 AMLL Player 界面拖音量、暂停或拖进度对网页播放没有反应；原因是 AMLL 广播的状态消息被整体忽略，现在会正确接收并执行这些操作。
- 新增：网页播放条新增音量滑块与静音（会记住设置），音量变化同步给 AMLL，并避免双方重复广播导致滑块来回抖动。
- 新增：CLI 新增播放控制命令 `/play`、`/pp`、`/stop`、`/seek`、`/vol`、`/now` 与快捷键 `Ctrl+T`，状态栏常驻显示当前歌曲与进度；没有网页连接时给出明确提示。
- 变更：`/info`、`/status`、`/now` 改为分组的对齐多行信息块，分别展示运行环境、服务、日志、数据四段，更容易阅读。

## 2026-12-12 — 性能与操作效率：写盘合并 / 子进程闸门 / 交互提速

- 变更：音乐库写盘改为定时合并写入并原子替换，避免中途退出留下损坏的曲库；查找改用索引方式大幅提速，并发下载时界面不再卡顿。
- 变更：限制同时运行的音视频探测与转码进程数量，使下载与收尾不再互相抢占资源。
- 新增：下载任务卡片支持取消任务，并显示实时速度、剩余时间，以及结束后的用时与平均速度。
- 新增：操作体验优化：Shift 连续选择、点击整行即可勾选、快捷键（`/` 聚焦搜索、`Ctrl/Cmd+Enter` 下载选中、`Ctrl/Cmd+A` 全选、`Space` 试听、`Esc` 关闭弹窗或清空选择）、Toast 轻提示、搜索防止重复请求、记住搜索平台、进度刷新合并到帧。

## 2026-12-12 — 试听（后端流式代理）+ AMLL Player 同步（WS 协议 V2）

- 新增：新增网页试听功能：搜索结果可点播，后端提供流式代理并支持拖动进度，签名链接失效时自动重新解析；底部播放条支持上一首、播放暂停、下一首和关闭，播放结束后自动切到下一首。
- 新增：支持连接 AMLL Player，同步显示歌曲信息、封面、歌词与播放进度，并可执行 AMLL 发来的暂停、切歌、拖动指令；重连后自动重新推送当前曲目信息。
- 新增：设置中新增「试听」分类，可配置启用、试听音质、AMLL 地址并测试连接；播放状态由后端维持，多设备打开网页或刷新页面都不会让 AMLL 掉线。
- 文档：补充试听与 AMLL 同步的原理、协议映射、接口与排错说明，并提供无需安装 AMLL 即可自测的模拟工具。

## 2026-12-12 — 下载提速：连接池 + 大文件分片 + 取链预取 + 阶段计时

- 新增：传输层复用连接并支持大文件按范围并发分片下载，任一分片失败都会整体回落到单流，避免产生半截或错位文件；新增空闲超时检测，连接卡住时及时中止并重试换源。
- 新增：每首下载记录各阶段耗时，任务结束时汇总输出取链、下载、校验、注入各环节耗时与整体速度。
- 变更：歌词与封面改为和下载并行获取；每取走一首就提前解析后续几首的直链，把换源延迟藏进上一首的下载时间里；默认并发数由 4 提到 6。
- 测试：本机实测两批任务 2.2 秒完成，强制分片与单流结果字节完全一致；带宽充足时单流已能跑满，分片只对限速的下载源有意义。

## 2026-12-12 — 修复 `.cmd` 中文乱码（编码根因）+ 浏览器改为"就绪后再打开"

- 修复：双击 `启动CLI版.cmd` 会刷出一长串「不是内部或外部命令」的乱码报错；原因是批处理文件用了 UTF-8 编码和 LF 换行，被中文 Windows 的 cmd 按 GBK 解析导致字节错位，现在统一改为 GBK 编码与 CRLF 换行并移除编码切换命令，同时提供编码校验/转码工具与 UTF-8 源模板。
- 变更：浏览器改为在服务真正就绪后再打开，避免首屏撞上初始化窗口期而报错；超时也会打开浏览器并记录警告。
- 变更：`--exec` 模式不再打开浏览器；启动脚本支持传入端口与其他命令行参数，端口已被本程序占用时等待就绪后再打开浏览器。
- 文档：README 与 CLI 文档补充浏览器打开时机、`.cmd` 编码约定及乱码报错 FAQ。

## 2026-12-12 — 废弃两个旧启动脚本，重写 `停止服务.cmd`

- 变更：`停止服务.cmd` 重写为三步流程：按端口确认并停止本程序（遇到非本程序占用会先询问，支持传参只停指定端口）、清理未监听端口但仍在运行的残留进程、顺带关闭已废弃的 Rust 版残留进程，输出改为分步骤中文状态行。
- 变更：`启动下载器.cmd` 与 `启动EXE版.cmd` 两个旧启动脚本移入归档，统一改用 `启动CLI版.cmd`，归档清单注明原因与还原方式。
- 文档：README 与 CLI 文档更新停止服务说明、启动方式及对旧脚本的引用，明确旧脚本已废弃归档。

## 2026-12-12 — 启动方式改造：源码直启 + CLI 日志面板 + 程序化 API

- 新增：支持源码直接启动，新增命令行入口（可指定端口、不打开浏览器、执行单条命令后退出等参数）与全屏日志面板，非终端环境自动降级为普通模式；新增双击即用的 `启动CLI版.cmd`。
- 新增：新增程序化调用入口，代码里可直接调用搜索、下载、歌词、任务与音乐库等能力，引入时不会占用端口也不会打开浏览器。
- 修复：此前想不打开浏览器批量下载只能自己拼 HTTP 请求，引入服务就会占掉端口；原因是服务模块加载即监听且缺少统一入口，现在服务改为按需启动/停止并导出接口，所有能力统一集中到程序化入口，启动失败会给出易懂的错误由调用方决定处理。
- 文档：新增 CLI 与 API 文档，说明启动参数、命令表、快捷键、调用示例与注意事项；README 启动章节改为三种启动方式。

## 2026-12-12 — 后端提示逻辑重做 + 日志体系（🐞 面板 / 落盘 / 调试接口）

- 新增：新增统一日志系统，日志同时进入内存缓冲、控制台并按天保存到文件（保留 7 天）、支持实时订阅；页面侧栏新增 🐞 后端日志面板，可实时滚动、按级别/模块/关键词筛选、复制、清空以及一键切到 debug 级别。
- 新增：新增日志与调试接口，可查询日志、订阅实时流、调整日志级别、写入测试样本、清空缓冲，并查看版本、路径、内存、缓存、各源熔断状态等系统信息。
- 变更：接口错误统一补充发生阶段、可执行建议、错误码与请求编号，前端自动把建议拼到错误提示后；每个请求记录方法、路径、状态与耗时，慢请求和非成功响应会被标出，崩溃日志并入统一日志；前端下载日志增加时间戳与级别配色。
- 修复：故障时只能看到「服务返回异常（HTTP 404）」或一句错误码，不知道是哪个接口、下一步该干什么，日志也分散在控制台、崩溃日志和页面三处且重启即丢；原因是错误响应只有简单字段、日志各自为政，现在统一由日志系统接管、响应自动补齐字段、前端消费同一份缓冲。

## 2026-12-12 — 整理项目结构：废弃实现与调试产物移入 `trash/`

- 变更：新建 `trash/` 归档区，下设废弃实现、一次性调试产物、代码备份三类；旧 Rust 后端、安卓壳工程、旧启动脚本、调试快照与代码备份全部移入归档，全部为移动、未删除任何文件，并附清单说明归档原因与逐条还原命令。
- 变更：移动前做了引用扫描确认主线代码没有引用，移动后服务健康检查与搜索功能正常；根目录项数明显减少，主线结构一眼可读。
- 文档：README 目录结构树补充归档区，安卓 apk 与 Rust 版后端章节标注「已归档」并把路径改到归档位置。
- 变更：归档为同盘移动不占额外空间，确认不要后删除可回收约 2.1 GB。

## 2026-12-12 — 接入多平台搜索（QQ音乐 / 酷狗 / 酷我 / 咪咕）

- 新增：搜索框上方新增平台切换按钮（网易云、QQ音乐、酷狗、酷我、咪咕），选中第三方平台即可直接按歌名搜歌；结果行带来源标记，第三方平台下会自动隐藏「专辑/歌单/歌手」标签并更换搜索提示文字。
- 新增：平台搜索接口与平台状态查询接口；带 3 分钟结果缓存、超时保护；某平台连续失败 3 次后自动熔断冷却 5 分钟，按钮上会标红点并提示原因与恢复时间，不影响其他平台。
- 变更：第三方平台搜到的歌曲跳过网易云专属的取链和匹配流程，直接走跨平台换源下载；若下载源被明确指定为「网易云」，系统会给出清晰提示。
- 修复：①QQ 音乐搜索结果为空 → 请求携带多余参数被服务端静默拒答，且缺少 Referer → 精简参数并补 Referer；②酷我搜索直接解析报错 → 接口返回单引号风格伪 JSON 且歌名夹杂 `&nbsp;` → 采用多级容错解析。
- 文档：README 新增「多平台搜索」章节与各平台支持状态表。

## 2026-12-11 — 新增 `tools/song-sync.js`：一眼判「标签对不对 + 歌词对不对」，判错自动改

- 新增：一个命令同时检查两件事——音频标签（标题/歌手/专辑是否为空、乱码、与目录结构和官方记录是否一致）和歌词对位（歌词覆盖度、末句时间轴落点、歌词头信息与标签是否一致），并取代原歌词同步脚本。
- 新增：分级判定与自动修复——空或乱码就补、与官方冲突且时长吻合就改、歌词不符且有官方同步词就换；时长差超过 3 秒（多半是 Live 或剪辑版）只报告不替换，查不到官方记录时只按本地规则处理，文件名是目录编号等无从下手的标为待人工。默认只报告，加 `--apply` 才落盘，改动前自动备份，支持 `--tags-only` / `--lyrics-only` / `--offline` 等选项。
- 修复：①正确歌词被误判成配错 → 官方歌词为繁体且官方一句常被本地拆成多行 → 改为连续多行窗口匹配并放宽繁简差异，正确与错误歌词能干净区分；②用户自定义歌手目录被打成「歌手不符」 → 目录名是个人分类 → 目录差异降级为旁注，只有空值、乱码、与官方冲突才触发修改；③只有目录编号的文件名被写出空标签 → 空值不写入、疑似编号的文件名只报告人工处理。
- 测试：在 clannad 目录 60 首实测，3 首判待人工，6 首缺失歌词由官方库补齐，其余 51 首通过。

## 2026-12-11 — 接入 LRCLIB / MusicBrainz / AcoustID 三个外部元数据源，加「歌词与原曲对位」核对

- 新增：接入三个免 API Key 或开源元数据源——开放歌词库（按标题+歌手+专辑+时长精确匹配，限流时自动退避重试）、MusicBrainz（补发行年份、厂牌、国家、介质等）、AcoustID 声纹识别（不依赖标签，乱码标签也能识别；缺少密钥或工具时会明确报错）。
- 新增：统一入口 `meta-sources`（支持校验/补歌词、补年份厂牌、声纹识别，默认只报告、`--apply` 才写入，可限定单张专辑或数量）与 `lrc-match` 歌词对位核对工具（检查首末句位置、空白段、歌词头与标签一致性，并用外部歌词库交叉验证内容）。
- 修复：①《メロウ》等正确歌词被判配错 → 原文加译文双行导致逐字相似度被稀释 → 改为逐句覆盖度比对，抗译文抗繁简，误判从 27 个降到 10 个真正疑似项；②对位核对全部报错 → 调用了不存在的接口名且网易云接口限流 → 内容比对改用开放的歌词库。
- 变更：首次对 E:\音乐 的 970 个歌词做对位核对，904 个完全对得上，10 首疑似配错、12 首纯音乐不参与；并实测一次性补全 Avril Lavigne 整张专辑 12 首缺失歌词。

## 2026-12-11 — 新增歌词（LRC）体检与清理工具链

- 新增：只读歌词体检工具，检测空文件、编码异常（BOM/UTF-16/疑似 GBK）、无时间戳、超长广告时间戳、一行多戳、时间戳倒序、同句重复、署名行、广告行、超出音频时长、无同名音频、有音频无歌词等 13 类问题；中英对照同一时间戳不算重复。
- 新增：歌词清理工具，默认只报告，`--apply` 才写入，执行去 BOM 转 UTF-8、剥离署名/广告行（含版权代理、经纪公司、录音棚等词）、删除超出音频时长的广告尾行、同句去重，保留并规范歌词头信息，原文件先备份。
- 修复：①Live 版歌词尾部整段被删 → 按时间戳越界整段过滤，而 Live 版音频更短 → 改为越界行只删广告和联系方式、正文一律保留并标记待人工确认；②版权代理行清不掉 → 词表漏了 SP 且区分大小写、判定范围太窄 → 补词表、忽略大小写并放宽到前 60 秒。
- 变更：首次全库清理 1307 个歌词文件，改写 271 个，BOM 全部清除，删除署名/广告行 1070 行；确定「宁可留长也不删正文」的默认策略。

## 2026-12-11 — 新增「元数据体检 + 修复」工具链，修掉残尸根因

- 新增：元数据体检工具，按统一口径检查空标题/歌手/专辑、缺失专辑歌手、缺失或非数字曲目号、垃圾标题（如 `track19`）、文件名与标签不符，以及专辑被拆散、曲目号重复等目录级问题。
- 新增：元数据修复工具，默认只报告、`--apply` 才写入，按置信度分级修复乱码标签、空标签、垃圾标题、缺曲目号四类问题；修复乱码时会用官方曲目表校验，避免套错专辑；明确不动净化后的标题差异、黑胶侧号、收纳型目录等。写入前后全量备份标签、以兜底方式校验后再替换、失败自动回滚，残尸移入回收目录而非删除。
- 修复：①出现半截的 `歌曲.meta.flac` 残尸且正式文件标签为空 → 写入超时后临时文件删除时机过早（Windows 句柄未释放导致删除失败且被静默吞掉），同时固定 120 秒超时砍断大文件 → 超时按文件体积放宽、改为进程关闭后再清理并加兜底清扫；②WAV 文件修复失败 → WAV 不支持内嵌视频流 → 只写音频流并把封面抽成同目录图片。
- 变更：首次全库 1876 首修复 29 个标签、清理 8 个残尸，5 首待人工，复验字段、乱码、时长、解码均无异常。

## 2026-12-11 — 专辑核对：加模式选择、坏文件清单导出，重做终端与报告视觉

- 新增：双击 `专辑核对.cmd` 选完目录后可选择本次模式（完整核对 / 只查坏文件 / 只核对曲目 / 深查坏文件），选择会记住供下次回车即用；「只查坏文件」不联网不生成报告，命令行可用 `--only-integrity` 等价调用；拖拽文件夹仍按完整核对直接运行。
- 新增：检出异常时在报告同目录导出 `坏文件清单-<日期>.txt`，列出每个文件的状态、可播时长、丢失时长、错误摘要与完整路径，便于直接重下或删除。
- 变更：重做终端界面与报告视觉——开场和结尾改为方框摘要、实时进度条并适配中文宽度；报告新增顶部结论条、统计卡配色与对齐优化、损坏章节显著标红、支持打印样式、标题改为跟随实际扫描目录、错误摘要精简。
- 修复：双击后第二次提问收不到输入、管道下静默退出 → 原先使用独立或共享的读取行实例会丢行 → 改由自行维护的行队列加等待者队列分发输入。

## 2026-12-11 — 专辑核对增加「文件损坏检测」（只报不改）

- 新增：逐个音频文件做解码校验（默认抽样开头/中段/结尾，命中报错后整段复检，给出可播时长与完整度），支持 `--deep` 整段解码与并发数设置；`专辑核对.cmd` 从三步变四步，报告新增「文件损坏」章节与统计卡，原有章节顺延，并提供跳过、复用当天结果等开关。
- 变更：报告生成接口向后兼容，不传损坏检测结果时行为不变；结果摘要新增一行文件完整性统计。
- 测试：在椎名林檎一张 36 首的专辑实测，抽样约 55 秒检出 11 个损坏，与全量解码结论一致。
- 文档：README 补充四步流程、新增参数与「为什么默认抽样」的说明。

## 2026-12-11 — 项目搬到 D 盘后下载目录仍指向 L 盘

- 修复：项目搬到 D 盘后界面显示的下载目录、新下载文件与音乐库扫描路径仍指向 L 盘旧目录 → 配置里手动确认过的绝对路径覆盖了默认值，搬运盘符对配置无影响，且两套运行时都原样采纳该字段 → 更正配置为 D 盘路径，并在两套运行时加入搬迁兜底：配置路径已不存在且仍含项目名时自动回退到当前根目录的 output。
- 文档：README 中的启动命令、默认下载目录示例与 Android SDK 路径说明同步改为 D 盘。

## 2026-12-11 — 专辑核对支持自选文件夹（不再写死 E:\音乐）

- 新增：双击 `专辑核对.cmd` 后先列出候选目录（上次用过的 / 默认 E:\音乐 / 下载器 output / 系统音乐库 / D:\音乐）并显示子文件夹数量，可回车选择、输入序号、粘贴路径（支持环境变量与 `~`），或输入 `b` 弹出系统文件夹选择框；拖拽文件夹仍直接生效。提供 `--ask` 强制走选择流程，并记住上次核对的目录。
- 新增：目标目录不可写时，报告自动落到项目内置报告目录，不会因为写不进整轮失败。
- 修复：目录输错就直接退出、需要重新双击 → 原先只校验一次就退出 → 交互模式下改为循环重问，越界或不存在的路径只提示并重新提问，非交互调用才直接报错。

## 2026-12-10 — 多任务并行：下载进度改成「一个任务一张卡片」

- 变更：侧栏进度区改为每个下载任务一张卡片，各自显示总进度与并发槽，不再互相覆盖；页面刷新或重连后仍在跑的任务会自动补回卡片；队列头部显示进行中与已完成数量并带「清除已完成」按钮，每张完成卡片自带「⬇ 打包」。
- 修复：①新建第二个任务后，前一任务的进度界面被清空覆盖（其实仍在后台下载）→ 前端进度区是全局单例，每个新任务都会无条件重置 → 改为按任务归属维护卡片列表，事件按任务编号分发到对应卡片；②两个任务同时下同一首歌会互相踩临时文件，可能导致文件损坏 → 临时文件名只由目标文件名决定且无互斥 → 同一首歌改为串行下载，拿到锁后先查音乐库、已下完则直接复用。
- 变更：所有单曲级进度/错误/重试事件都带上所属任务标识，同名歌曲同时出现在两个队列也不会串台；任务结束后自动清理该任务的并发槽；需重启服务后生效。

## 2026-12-10 — 专辑核对整合为可双击的小工具

- 新增：本地专辑核对总入口，一条命令跑完扫描、比对、生成报告，带步骤进度、耗时统计与结果摘要；支持复用当天快照跳过扫描、指定输出路径、不自动打开报告等参数。根目录新增 `专辑核对.cmd`，双击即核对 E:\音乐，也支持拖入任意音乐文件夹；快照与结果按日期和目录指纹命名，互不覆盖。
- 变更：结果摘要的缺失曲目口径与报告对齐，只统计不完整专辑，散收目录的缺失不再计入。
- 修复：①散收目录仍带缺失列表导致摘要合计比报告多 7 首 → 某个判定分支补完缺失后才改状态、没清空列表 → 改为该分支同时清空缺失与多余列表；②`专辑核对.cmd` 中文乱码、命令被拆散报错 → 批处理按当前代码页解析脚本，编码一错位就出错 → 脚本改为纯 ASCII，中文提示全部交给 Node 打印。
- 文档：README 新增本地专辑核对一节，含用法、参数表与判定口径说明。

## 2026-12-09 — 新增「本地专辑核对」工具链

- 新增：本地扫描工具，递归并发提取音乐目录下每个音频文件的标题、歌手、专辑、专辑歌手、曲目号、碟号与时长，输出 JSON 快照（首跑 1748 个音频全部可读）。
- 新增：专辑核对工具，按专辑标签与分类目录归组，去网易云比对官方曲目与时长，区分缺歌/多歌、仅时长不符、正常，以及散装、混合、待人工、不判定等状态；带标题归一化（繁转简、中文数字转阿拉伯、全半角、罗马数字、去屏蔽符与 feat. 合作者等）、四轮曲目匹配，并单独列出同目录重复文件。
- 新增：HTML 报告生成器，输出自包含、可折叠、深浅色自适应的核对报告。
- 修复：①大量专辑未匹配、热门专辑匹配到翻唱小专辑 → 直连接口被平台风控，且专辑搜索首位多为翻唱 → 改用加密通道并改为「先搜歌手拉全部专辑再按名匹配」，专辑搜索仅作补漏；②清缓存重跑仍大面积未匹配 → 限流产生的空结果被写入缓存永久复用 → 只在返回成功且有结果时才缓存；③同名小专辑报出一堆假的「缺失」→ 只按名字打分不看曲目数 → 增加候选二次验证，按曲目吻合度选最像的一张，吻合度过低或官方仅 1~2 首时判为待人工而不报缺失。
- 文档：首次核对 120 个专辑目录参与比对，71 张完全对得上，18 张缺歌共 35 首，5 张仅时长不符，另有 31 处重复文件。

