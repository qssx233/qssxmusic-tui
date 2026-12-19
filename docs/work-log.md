# WORK LOG

本项目详细工作日志（Work Log）：记录每次改动的具体操作、改动文件、实现要点、真实探针与验证过程。简要版见 [CHANGELOG.md](./CHANGELOG.md)，两者条目一一对应、标题一致。

格式：条目按时间倒序（最新在最上），每条以 `## YYYY-MM-DD — 标题` 开头，正文按「新增 / 变更 / 修复 / 移除 / 文档 / 测试」分节，修 bug 写清「现象 → 原因 → 修法」。后续每次改动须同时更新本文件与 CHANGELOG.md，规范见 [README.md](./README.md)「变更记录规范」。

## 2026-12-19 — 许可证统一为 MIT，推送脚本默认提交说明去掉括号

### 变更
- **`LICENSE`**：合并远端初始提交时带进来的是 GPL-3.0（674 行），但 `package.json` 一直写的是 `"license": "MIT"` → 换为标准 MIT 全文（`Copyright (c) 2026 qssx`，21 行），与 `package.json` 对齐；README / 文档没有其它 GPL/MIT 表述需要改（`rg -i "GPL|MIT License|license"` 只命中 `package.json:34`）。
- **`tools/git-push.js`**：默认提交说明 `chore: 同步源码与文档（${stamp}）` → 固定 `chore: 同步源码与文档`，去掉自动拼的括号与时间戳（用户要求提交说明不带括号内容）；自定义说明仍走 `-m`。

### 验证
- `node --check tools/git-push.js` 通过；`LICENSE` 首行为 `MIT License`。
- 第一次 `node tools/git-push.js -m "chore: 许可证统一为 MIT"` 推送后复核 `git show origin/main:LICENSE` 仍是 GPL：白名单 `ALLOW` 里没有 `LICENSE`，`git add -A -- <ALLOW>` 没把它暂存进去。修法：`ALLOW` 与 `--help` 白名单文案补上 `LICENSE`，再跑 `-m "fix: 推送白名单补上 LICENSE，完成许可证改为 MIT"` 提交并推送。
- 复核：`git show origin/main:LICENSE` 首行 `MIT License`、`origin/main:package.json` 为 `"license": "MIT"`；`git rev-parse HEAD` 与 `origin/main` 一致，工作区干净，作者 `qssx <qssx@users.noreply.github.com>`。
- 已推送的旧提交说明保持原样（如 `chore: 合并远端初始提交（LICENSE）`）；要一起去括号需重写历史并 force push，未做。

## 2026-12-19 — 修复：专辑核对 `--out` 给目录时报告生成失败（EISDIR，9 分钟核对白跑）

### 现象 / 原因
- 日志：`专辑核对（#4）失败（退出码 1） · 551.4s` → `make-report.js 执行失败（退出码 1）` → `Error: EISDIR: illegal operation on a directory, open 'E:\音乐\report'`（`errno -4068`）。任务 #4（`E:\音乐\单专`）扫描、深查损坏、联网比对都已完成（`data/integrity-20261219-bd3e4952.json` 62 KB、`data/album-audit-20261219-bd3e4952.json` 8.7 KB），只死在最后一步生成报告。
- 原因：`tools/album-check.js` 里 `REPORT_PATH = OUT_OPT ? expandPath(OUT_OPT) : …` 把 `--out=E:\音乐\report` 原样当报告文件名传给 `make-report.js`，而该路径是用户建的目录（15:09 创建）→ `fs.writeFileSync(OUT, html)` 对目录写入抛 EISDIR；而且没有任何提前校验，要等第 4 步才炸。

### 修复
- `tools/album-check.js`：把报告路径解析挪到开跑前的独立逻辑（`rootName` 提前算）——`--out` 没给 → 原默认（音乐目录下 `专辑核对报告.html`，不可写退回 `data/reports/专辑核对报告-<目录名>-<时间>.html`）；给了 `--out` → 已存在目录 / 以 `\`、`/` 结尾 / 无扩展名的新路径都按**目录**处理：`mkdir -p` 后写到 `<目录>/专辑核对报告-<rootName>.html`；否则按文件处理并补建父目录；解析失败 / 目标仍是目录 → `fail('报告输出位置不可用：…')` 并 `process.exit(1)`（开跑前即失败，不再白跑）。头部用法注释补 `--out=E:\音乐\report` 示例。
- `tools/make-report.js`：`const OUT` 改 `let OUT`；若 `OUT` 是已存在目录 → 取 audit 文件名末尾的目录指纹（`album-audit-<日期>-<8位hex>.json` → hex；没有则退 `j.root` basename）拼 `专辑核对报告-<指纹>.html`（最初按 `j.root` basename 拼，实测两份 audit 的 `root` 都是 `E:\音乐` 会撞名，故改用指纹）；`OUT` 为文件时父目录不存在自动 `mkdirSync(recursive)`（直接调用也不会 EISDIR / ENOENT）。
- 文档：`README.md` 参数表 `--out=路径` 行、`docs/cli.md` `/albumcheck` 行补「可以是文件，也可以是目录」说明。

### 验证
- `runtime/node-v24.24.0-win-x64/node.exe --check tools/album-check.js tools/make-report.js` 通过。
- `make-report.js data/album-audit-20261219-bd3e4952.json "E:\音乐\report\专辑核对报告-单专.html" data/integrity-20261219-bd3e4952.json` → 退出码 0，生成 `E:\音乐\report\专辑核对报告-单专.html`（53944 字节）；`… "E:\音乐\report" …`（传目录）→ 自动落到 `E:\音乐\report\专辑核对报告-bd3e4952.html` 同逻辑分支（首次实测传目录生成过 `专辑核对报告-音乐.html`，因撞名改为指纹命名后已把旧命名文件移出）。
- `album-check.js "E:\音乐\单专" --only-integrity --reuse-integrity --out="E:\音乐\report"` → 退出码 0，损坏清单写到 `E:\音乐\report\坏文件清单-20261219.txt`（38994 字节）。
- 任务 #5（`E:\音乐\歌手`，PID 42508）仍在跑 `file-integrity`，其旧进程走到第 4 步时才启动 `make-report.js` 子进程，会直接用磁盘上已修好的版本，目录兜底生效（报告写到 `E:\音乐\report\专辑核对报告-5188d9fc.html`；旧进程摘要里的报告路径仍显示目录本身，属显示问题）。

## 2026-12-19 — 新增：安全推送脚本 `tools/git-push.js` / `推送代码.cmd`，并清理源码与文档里的个人隐私

### 新增
- **`tools/git-push.js`（安全推送脚本，`npm run push`）**：
  - 参数：`--dry-run`（只检查不提交不推送）、`-m/--message`、`--remote <url>`（无 origin 时自动 `git remote add origin`）、`--branch`（默认 main）、`--no-push`、`--email`、`--keep-email`、`--help`。
  - 流程：前置检查（.git 存在、无 MERGE_HEAD/REBASE_HEAD/CHERRY_PICK_HEAD/REVERT_HEAD、非游离 HEAD）→ 远端检查（无 origin 且非 `--no-push/--dry-run` 时提示先用 `--remote` 添加）→ 已跟踪文件黑名单检查 → 白名单 `git add -A -- <ALLOW>`（`.gitignore`、`package*.json`、`README.md`、`todo list.md`、`app.js`、`index.js`、`server.js`、根目录 `*.cmd`、`amll extension`、`cli`、`docs`、`lib`、`ops`、`public`、`tests`、`tools`、`transport`）→ 暂存区黑名单复查（命中就 `git restore --staged` 并退出 1）→ **暂存内容隐私扫描** → **历史提交隐私扫描**（`git rev-list` 得到本次会推的提交，逐个 `ls-tree` + `show rev:path` 扫）→ 提交 → `git push -u origin <branch>`。
  - 黑名单 `DENY_PATH`：`data/ output/ trash/ runtime/ node_modules/ .workbuddy/ references/ resourcepacks/ .git/`、`.env*`、`.secret.key`、`.vault-mode`、`config/accounts/bili-accounts/qishui/library/queue/fm/listen-together/netease-risk/netease-fingerprints/scheduler-state/source-blacklist/errorlog/cookie(s)/credential(s).json`、`*cookie/token/secret/password*` 文件名、`*.log/*.bak/*.tmp/*.part/*.dmp/*.pem/*.key/*.p12/*.pfx/*.kdbx/*.sqlite/*.db/*.mp3/*.flac/*.mp4/*.zip/*.7z/*.rar`、`id_rsa*`。
  - 隐私规则 `PRIVACY_RULES`：`vault:v1:` 长密文；`MUSIC_U / MUSIC_A / __csrf / sp_dc / spDc / accessToken / developerToken / mediaUserToken / refresh_token / sessionid` 后跟 ≥24 位值（值为 test/fake/example/xxxx/super-secret/keep-me/placeholder/demo/contract/sample/mock/dummy 的测试夹具放行）；JWT；`-----BEGIN … PRIVATE KEY-----`；`ghp_ / github_pat_ / sk- / AKIA`；`[盘符]:[\\/]+Users[\\/]+<真实用户名>`（放行 `<你的用户名>`、username、Public、Default、user）；`OneDrive[\\/]…`；已知个人 UID/昵称列表（在源码里用 `'5117'+'945628'` 这类拼接，避免脚本自身带上字面量而被自己扫到）；私人邮箱（qq/163/126/gmail/outlook/hotmail/foxmail/sina/icloud）。命中输出 `规则 | 文件:行号` + 打码片段（保留前 6 字符 + 命中长度），中止并 `git restore --staged`（若已暂存）。
  - 邮箱保护：`git config user.email` 命中私人邮箱域且未传 `--keep-email` 时，提交用环境变量 `GIT_AUTHOR_EMAIL/GIT_COMMITTER_EMAIL = <name>@users.noreply.github.com`（或 `--email` 指定值），并在输出里说明。
  - 历史命中时打印重建干净历史的命令提示（`git branch backup/pre-sanitize` → `git checkout --orphan clean-main` → 白名单 `git add -A` → commit → `git branch -M main`）。
- **`推送代码.cmd`**：UTF-8 源 `tools/cmd-src/推送代码.cmd.utf8`，`cmd-encode.js` 生成 GBK+CRLF 到根目录；`if exist runtime\node-v24.24.0-win-x64\node.exe` 前缀 PATH 后 `node tools\git-push.js %*`，失败显示退出码并 `pause`。
- **`package.json`**：`scripts.push = "node tools/git-push.js"`；`scripts.test` 开头加 `node --check tools/git-push.js`。

### 修复（隐私清理）
- `lib/config.js`：`DEFAULTS.ui.bannerImage` 原为开发者本机 OneDrive 图片绝对路径 → 改为 `''`（`lib/ascii-art.js` 对空串走「不存在」分支显示内置图案；用户 `data/config.json` 里已保存的路径照旧生效）。
- 真实网易云 UID / 好友昵称 / 聊天室 id 替换为假数据：`tests/unit/listen-together-im.test.js`、`tests/unit/listen-together-invite.test.js`、`tests/unit/listen-together-multi.test.js`、`docs/listen-together.md`、`docs/CHANGELOG.md`、`docs/work-log.md`、`lib/listen-together.js` 第 2993 行注释；统一映射 `1000000001` / `1000000002` / `1000000009` / `测试用户`。
- `docs/work-log.md` 里带本机用户名的备份绝对路径改为「工作区 `backup-20261219-node-fix/`（不入库）」。

### 变更（历史重建）
- 旧 3 个提交（`70b8bfe` / `644e201` / `1f85c3c`）都含真实 UID 等隐私，`git-push.js` 的历史扫描报 66 处命中 → 先 `git branch backup/pre-sanitize main` 留底（仅本地，不推送），再 `git checkout --orphan clean-main` → 白名单 `git add -A` → 用 noreply 邮箱提交单个初始提交 → `git branch -M main`。旧提交仍可通过 `backup/pre-sanitize` / reflog 找回。

### 验证
- 清理后 `node tools/git-push.js --dry-run`：工作区 0 命中（清理前此步曾命中 index 旧版本 23 处，因此 dry-run 改为直接读工作区文件），历史扫描在重建前报 66 处；重建后 `--dry-run` 通过。
- `node --test tests/unit/listen-together-im.test.js tests/unit/listen-together-invite.test.js tests/unit/listen-together-multi.test.js` → 88 pass / 0 fail。
- `node tools/cmd-encode.js --check` → 6 个 .cmd 全合规（`推送代码.cmd` 506B / CRLF）。
- 本地临时裸仓库端到端实测：`--remote <临时 bare 仓库>` 首次推送成功（`main -> main`），再改一处文件推送成功（默认生成的提交说明、增量提交）；`git log` 作者邮箱为 noreply；远端树 241→242 个文件，无 `data/`、`output/`、`runtime/`、`trash/` 等目录；随后造一个含 `C:/Users/<名>/…` 的临时文档，脚本报 1 处 `[Windows 个人目录]` 命中、退出码 1、暂存区清空、未产生新提交（临时文件与临时裸仓库测完已清理）。最后 `git reset --hard` 回干净提交、`git remote remove origin`，`--dry-run --no-push` 退出码 0。
- 顺带把本仓库的 `user.email` 设为 `qssx@users.noreply.github.com`（`--local`，只影响此仓库，之后手敲 `git commit` 也不会带私人邮箱）。

## 2026-12-19 — 清理：项目内不用的文件移入 `trash/`（data 一次性产物 + 根目录残留 + 无关材质包）

### 变更（只移动，不删除、不改内容）
- **`data/` → `trash/data-artifacts/`（70 项，190.8 MB）**：2026-12-06～12-15 工具按需生成的一次性产物——`scan-*` 14、`album-audit-*` 11、`integrity-*` 7、`lrc-*` 14（`lrc-backup-*`×5 目录、`lrc-final*.json`、`lrc-match.json`、`lrc-plan*.json`）、`meta-*` 6、`tags-backup-*` 4、`album-organize-*` 4、其余 10（`song-sync-backup-*`×2、`song-sync-cover-backup-*`×2（合计 184 MB）、`library.json.bak-20261206`、`official-albums-6452.json`、`jay-official.json`、`_jay-explore.js`、`server.log`、空目录 `reports/`）。
- **保留不动的 `data/` 在用文件**：`library.json`、`queue.json`、`config.json`(+`.bak`)、`accounts.json`、`bili-*.json`、`qishui.json`、`fm.json`、`listen-together.json`、`netease-*.json`、`scheduler-state.json`、`dynamic-cover-sources.json`、`errorlog.json`、`source-blacklist.json`、`bili-library.json`、`covers/`、`cache/`（含 `cache/audio`）、`browser-profile/`、`logs/`、`lx-sources/`、`tasks/`、`ui-cache/`、`.vault-mode`；以及工具状态/缓存：`album-check-last.json`（上次核对目录）、`song-sync-mode.json`、`song-sync-last.json`、`song-sync-last-download.json`、`song-sync.json`、`song-sync-cache.json`、`audit-cache.json`（`tools/album-audit.js` 的 CACHE_FILE，长期复用）。
- **根目录 → `trash/legacy/`**：`_stop_service_new.cmd`（4.9 KB，2026-12-12 停止脚本过渡版，2026-12-18 work-log 已记「未引用、移动失败」）；`resourcepacks/` 下两个 2025-07 Minecraft 材质包 zip（90.1 MB）→ `trash/legacy/resourcepacks/`（`resourcepacks/` 空目录保留）。
- **`trash/README.md`**：清单表补三行 + 还原命令（`mv trash/data-artifacts/* ./data/` 等）。

### 验证 / 注意
- 引用检查：`tools/` 里 `album-audit.js` 只固定使用 `data/audit-cache.json`（已保留），其余扫描/审计/计划/备份文件名都带时间戳/hash，由工具当次参数生成、不被代码回读；`resourcepacks`、`_stop_service_new` 在代码/文档（除历史 work-log）无引用；`node tools/cmd-encode.js --check` 仍全过。
- 移动过程中发现后台正跑着两组 `tools/album-check.js --deep`（`E:\音乐\单专`、`E:\音乐\歌手`，由 15:05 重启后的应用通过便携版 node 拉起）：它们 15:11–15:12 刚写出的 `data/scan-20261219-bd3e4952.json`、`data/scan-20261219-5188d9fc.json`（album-check 第 3 步 `album-audit.js` 要读）以及 `audit-cache.json` 已立刻从 trash 搬回 `data/`，在跑任务不受影响；它们跑完后新生成的 `integrity-20261219-*` / `album-audit-20261219-*` 与 `E:\音乐\report` 不在本次清理范围内。
- 结果：`trash/data-artifacts` 70 项 190.8 MB、`trash/legacy/_stop_service_new.cmd`、`trash/legacy/resourcepacks`（2 个 zip）；根目录不再有 `_stop_service_new.cmd`，`resourcepacks/` 为空。

## 2026-12-19 — 修复：CLI 运行中「莫名其妙崩溃」（退出码 -1073740791 / 0xC0000409）→ 启动脚本优先用项目内便携版 Node 24.24.0

### 现象 / 排查
- TUI 正常播歌/切歌时进程毫无征兆消失，cmd 只打出「退出码 -1073740791 —— 启动失败时先看上面的 [启动失败] 提示」；`data/logs/app-2026-12-19.log` 最后一条日志停在崩溃前几秒（如 14:18:57 `动态封面已就绪（试听）`），没有 `[crash] 未捕获异常/未处理 Promise 拒绝`，没有 stderr 堆栈，Windows Application 日志无 1000/1001 事件（`__fastfail` 绕过 WER）。
- 对照日志：v1.2.0 起来后 13:58、14:16、14:19 三次重启前都没有「正在重启整个后端进程…」那条日志，即三次都是突然结束；每次都在起播/切歌后 8–16 秒内（网络/封面/缓存异步任务完成时）。对应到进程 pid 22380 → 17884、35184 → 28312、28312 → 3560。
- `-1073740791` = `0xC0000409` = `STATUS_STACK_BUFFER_OVERRUN`（Windows fastfail：零输出、无 WER、脚本 catch 不到）。本机 `node -p process.versions`：**node 24.15.0 / V8 13.6.233.17-node.48 / libuv 1.51.0 / modules 137**，与该版本两个公开 Windows 崩溃（nodejs/node#62260：V8 Maglev JIT 触发 `__report_gsfailure`，24.19.0 修复；nodejs/node#63620 / PR #62561 / libuv aabb7651：`uv__tcp_connect` 里未初始化的 `OSVERSIONINFOW` 踩坏栈 Cookie，24.16.0 修复；本机大量连 127.0.0.1 的回环 TCP——AMLL ws、本地 HTTP、UNM 代理）逐项一致。结论：运行到坏版本窗口内的 Node 缺陷，不是项目代码的异常。

### 修复
- 下载官方 `node-v24.24.0-win-x64.zip`（`https://nodejs.org/dist/v24.24.0/`，SHA256 `97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc` 与 `SHASUMS256.txt` 一致）解压到 `runtime/node-v24.24.0-win-x64/`（ABI 仍是 modules 137，`node_modules` 不用重装；`runtime/` 加入 `.gitignore`）。
- `启动CLI版.cmd` 在 `title` 后、读 `config.appPort` 之前加：`if exist "%~dp0runtime\node-v24.24.0-win-x64\node.exe" set "PATH=%~dp0runtime\node-v24.24.0-win-x64;%PATH%"`（`setlocal` 内，只影响本次启动；系统 Node 升到 24.19+ 后可删）。根目录 cmd 之前已与 `tools/cmd-src/启动CLI版.cmd.utf8` 漂移（根目录有 appPort 读取与 `QSSX_RESTART_LOOP`），这次把 .utf8 源同步成根目录现行内容再改，并用 `node tools/cmd-encode.js "tools/cmd-src/启动CLI版.cmd.utf8" "启动CLI版.cmd"` 重新生成 GBK+CRLF。

### 验证
- `runtime/node-v24.24.0-win-x64/node.exe -p "process.version + ' | v8 ' + process.versions.v8 + ' | uv ' + process.versions.uv + ' | modules ' + process.versions.modules"` → `v24.24.0 | v8 13.6.233.17-node.66 | uv 1.52.1 | modules 137`。
- `node tools/cmd-encode.js --check` → 5 个 .cmd 全合规（启动CLI版.cmd 4704B / CRLF）。
- 实测 `cmd /c 启动CLI版.cmd`：识别端口 4567 已有本程序在跑 → 「是本程序，服务已在运行」→ 退出码 0；把 `PATH` 限成仅 `C:\Windows\System32` 再跑同样通过，证明确实命中便携版 node 的 PATH 前缀。
- 注意：当前正在运行的 pid 3560（14:19:51 启动）仍是系统 Node 24.15.0；`/quit` 后用启动脚本重开才会用上便携版。原文件备份在工作区 `backup-20261219-node-fix/`（不入库）。

## 2026-12-19 — 网易云风控（-460）防护层：请求层改造落地（身份统一 / 设备指纹 / 节流熔断 / 播放链接通道路由）

### 新增 / 变更
- **新模块 `lib/netease-risk.js`（防护层，纯逻辑不发网络请求）**：
  - **身份档位 `IDENTITIES`**：`pc`（`os=pc / appver=3.1.17.204416 / osver=Microsoft-Windows-10-Professional-build-19045-64bit / channel=netease` + NCMAPI `userAgentMap.api.pc` 桌面 UA）、`iphone`（`os=iphone / osver=16.2 / appver=9.0.90 / channel=distribution` + `NeteaseMusic 9.0.90/5038 (iPhone; iOS 16.2; zh_CN)`）、`android`（`os=android / osver=14 / appver=8.20.20.231215173437 / channel=xiaomi` + Android UA）、`web`（不覆写 os 字段、UA 留空走 NCMAPI 浏览器 UA）。`resolveIdentity(cfg,{crypto,kind,identity})`：`crypto==='weapi'` 且未显式指定 → `web`；否则 `identity` 配置为 `auto` 时读请求 `pc` / 写请求 `iphone`，显式 `pc/iphone/android/web` 优先。`decorateCookie(rawCookie, identity, fp, {anonymousToken})` 把身份字段与指纹追加/覆盖到本次请求的 cookie 串上（**不改用户保存的 cookie**；有 `MUSIC_U` 不注入 `MUSIC_A`）。
  - **设备指纹 `data/netease-fingerprints.json`**（`{version:1,accounts:{key:{nuid,nnid,wnmcid,deviceId,nmtid,createdAt,updatedAt}},anonymous:{token,at}}`）：`accountKey(cookie)` = 已登录且能在 `accounts.json` 匹配到同 cookie 的账号 → `uid:<userId>`（重登换 cookie 仍同一套指纹，需 `accounts.js` 导出 `loadAll`），否则 `mu:<sha256(MUSIC_U) 前 16 位>`，未登录 `anon`；`getFingerprint()` 首次生成 `_ntes_nuid`（32 hex）/ `_ntes_nnid`（`nuid,ts`）/ `WNMCID`（6 字母 + `.ts.01.0`）/ `deviceId`（52 位 0-9A-F），陈旧记录缺字段自动补齐并保留已有 nuid；`captureCookies(cookie, setCookies)` 吸收响应 `Set-Cookie` 的 `NMTID / _ntes_nuid / _ntes_nnid / WNMCID`（仅值变化时写盘）与匿名 `MUSIC_A`；`extractCookieValue` 解析 `k=v; …`；指纹文件不含 cookie 明文。
  - **风控状态 `data/netease-risk.json`**（`{version:1,global:{until,level,at,lastChannel,lastLabel},channels:{key:{until,at}},slow:{until,factor,at},stats:{since,entries:{key:{ok,e460,e405,other,lastAt,lastCode}}}}`）：`recordFailure({label,channelKey,crypto,identity,code})` —— `-460`：`cooldownMs×2^level` 封顶 `maxCooldownMs`，`global.until=max(旧,now+dur)`、`level+1`，有 `channelKey` 时同时写 `channels[key].until=now+channelCooldownMs`，立即写盘并 `pump()` 拒绝队列里的普通请求；`405`：写 `slow.until=now+slowMs / factor`；其他码：计入 `other`。`recordSuccess()` 走内存增量（`pendingStats`）+ 节流合并写盘（`flushPending` 以磁盘最新状态为基线，避免覆盖别进程写入的熔断；冷却过期且已有成功时把 `level/until`、`slow` 清零）；`recordOther` 仅统计。读状态按文件 `mtimeMs|size` 指纹缓存，跨进程/重启共享。`blockInfo()/isChannelBlocked()/slowInfo()` 查询；`cooldownError(info)` 生成 `code='ELT_RISK_COOLDOWN'`、`body={code:-460,message:'检测到您的网络环境存在风险…',cooldown:true}`、`retryAfterMs/until` 的错误，消息带剩余秒数。`status()` 输出 `/api/health.risk` 用的汇总（含 `queue` 长度与 `stats`）。
  - **调度器 `schedule({kind,label,intervalMs,high,bypassBlock,run})`**：单 FIFO 队列（`high` 插到非 high 前）；`pump()` 循环——先处理全局熔断（非 `bypassBlock` 的排队任务全部以 `cooldownError` 拒绝，仅保留降级链任务），再看 `maxConcurrent`，再按 `lastStartAt + interval` 决定是否 `setTimeout` 等间隔（ref 定时器，保证等待中的 Promise 能撑住事件循环）；`effectiveInterval` = 任务 `intervalMs`（读 `readIntervalMs` / 写 `writeIntervalMs`），`slow` 窗口内 ×`slowFactor`；`riskControl.enabled=false` 时调度器退化为不限并发/间隔（实际调用方直接不走调度）。`_resetMemory()` 供测试清内存缓存。
- **`lib/netease.js` 请求层接入**：
  - 顶部 `require('./netease-risk')`；模块默认加密映射 `WEAPI_MODULES`（`album/artist_album/artist_top_song/song_detail/login_status/user_playlist/recommend_songs/personal_fm/fm_trash/user_detail/msg_private/msg_private_history/listentogether_status/register_anonimous` → `weapi`，其余 `eapi`）与写操作集合 `WRITE_MODULES`（`fm_trash/send_text/msg_private/listentogether_accept/end/room_create/play_command/sync_list_command`）；`errCode(err)` 统一取业务码；`isLocalProxy(url)`；`proxyRiskUntil` + `proxyRiskCooldown()`。
  - `buildParams(cfg, query, withProxy, ctx)`：防护层开启且有 `ctx.identity` 时以 `risk.decorateCookie` 替换 `params.cookie`，eapi/api 且 `identity.ua` 非空时传 `params.ua`，`ctx.crypto==='weapi'` 时显式 `params.crypto='weapi'`；关闭时保持原始 `cfg.cookie`。
  - `_withGuard(cfg, meta, runFn)`：`riskControl.enabled!==false` 时经 `risk.schedule` 排队（`intervalMs` 取 `writeIntervalMs/readIntervalMs`），成功 `recordSuccess`；失败先忽略 `ELT_RISK_COOLDOWN`（不是新风控事件），`-460/-405` 调 `recordFailure` 并 `console.warn`（接口、协议/身份、全局冷却秒数/第几次连续被拒/是否通道冷却、405 降速倍率与窗口），其他码 `recordOther`；原样抛出。
  - `callOpt(moduleName, query, cfg, meta)`：`call()` 与 songUrl 矩阵共用；`resolveIdentity` → `_withGuard` → 先 `ensureAnonymousToken`（自举后若发现熔断已生效且非 bypass 则抛 `cooldownError`）→ `fn(buildParams(...))` → 取 `res.body`、`risk.captureCookies(cfg.cookie, res.cookie)` → `_execWithProxyFallback`。`call(moduleName, query, override)` 只做 `{...config.load(), ...override}` 后交给 `callOpt`。
  - **匿名 token 自举** `ensureAnonymousToken(cfg)`：仅在「cookie 无 `MUSIC_U` + 指纹库无 `anonymous.token` + 不在失败冷却 + 配置未禁」时，用 `web` 身份 + `anon` 指纹直接调 `ncmApi().register_anonimous({cookie})`（不经调度器），从 `body.cookie` 或 `res.cookie` 提取 `MUSIC_A` → `risk.saveAnonymousToken()` 存指纹库并尽量写 `%TEMP%/anonymous_token`；成功打日志；失败设 `_anonNextTryAt = now + 10min`，`-460/405` 计入熔断；并发调用共用同一个 `_anonBootstrap` Promise。
  - **`callRaw`**：默认 `kind='write'`（`opts.kind:'read'` 可改），`resolveIdentity` 后 `q.cookie=decorateCookie(...)`（eapi 且非 weapi 时 `q.ua=identity.ua`），`_withGuard` 包装（含匿名自举 + 熔断复查），成功 `captureCookies(res.cookie)`；`riskControl.enabled=false` 或 `opts.guard===false` 时保持旧行为（原 cookie 直传、静态 `opts.checkToken` 仍按原样透传但不默认开启）。
  - **`_execWithProxyFallback`**：`useProxy` 额外要求 `now >= proxyRiskUntil`；catch 里新增——`errCode(err)===-460` 且代理非本机（`isLocalProxy` 为 false）→ `proxyRiskUntil = now + proxyRiskCooldown()` 并 `exec(false)` 重试一次；本机代理/网络错误分支不变。
  - **`songUrl` 通道矩阵**：`SONG_CHANNELS = { weapi:{crypto:'weapi',key:'song_url_v1|weapi|web'}, iphone:{crypto:'eapi',identity:'iphone',key:'song_url_v1|eapi|iphone'}, android:{…}, pc:{crypto:'eapi',identity:'pc',key:'song_url_v1|eapi|pc'}, legacy:{key:'song_url|eapi|pc'} }`。`songUrl(id, level)`：`riskControl.enabled===false` → `songUrlCompat()`（旧逻辑原样保留：v1 eapi -460 → `v1BlockedUntil` 10min + 旧接口）；开启时按 `rc.songChannels`（默认 `weapi,iphone,pc,legacy`）逐档——`isChannelBlocked(key)` 跳过冷却档、`callOpt('song_url_v1',{id,level},{crypto,identity,channelKey,bypassBlock:sawRisk})`；本档 `-460` → 记 `lastErr`、`sawRisk=true` 继续下一档；遇到 `ELT_RISK_COOLDOWN`（别的请求触发的熔断）立即停手抛出；返回 `{url,trial,trialEndMs,item,channel}`，`code=200` 无 url 直接 `null`；循环后若 `song_url|eapi|pc` 也在冷却 → 抛 `lastErr`（风控错误）或 `cooldownError`；否则 `songUrlLegacy(id, level, {bypassBlock: sawRisk})`（`song_url` 带 `channelKey:'song_url|eapi|pc'`）。导出 `riskStatus()` 与 `risk` 供健康检查/测试。
- **`lib/config.js`**：`DEFAULTS.riskControl`（`enabled:true`、`identity:'auto'`、`readIntervalMs:200`、`writeIntervalMs:500`、`maxConcurrent:2`、`cooldownMs:30000`、`maxCooldownMs:900000`、`channelCooldownMs:600000`、`slowMs:60000`、`slowFactor:3`、`songChannels:['weapi','iphone','pc','legacy']`）；`load()` 与 `save()` 对 `riskControl` 做嵌套合并。
- **`lib/accounts.js`**：`module.exports` 增加 `loadAll`（防护层按 uid 取指纹键用）。
- **`ops/config/set.js`**：新增 `normalizeRiskControlPatch`（布尔/枚举/数值夹边界/`songChannels` 白名单去重），`normalizeWebPatch` 的 `allowed` 加入 `riskControl`，api/cli 模式也走该归一化，并导出。
- **`lib/http-utils.js`**：`-460` 提示改为「官方接口已暂停/冷却，别反复重试（会加重风控）；稍等冷却结束，或改用换源链…」；`describeError()` 在 `e.retryAfterMs>0` 且属风控错误时把剩余冷却写成「约 X 秒 / X 分 Y 秒后再试」。
- **`server.js`**：`/api/health` 返回新增 `risk: netease.riskStatus()`。
- **`package.json`**：`scripts.test` 增加 `node --check lib/netease-risk.js`；`scripts.test:unit` 追加 `tests/unit/netease-risk.test.js`。

### 测试 / 验证
- 新增 `tests/unit/netease-risk.test.js`（临时 `NETEASE_APP_ROOT` + mock `NeteaseCloudMusicApi` 主模块 / `util/option` / `util/request`，不发真实请求，25 条全过）：身份档位与 Cookie 装饰；指纹稳定性 / 账号隔离 / 缺字段补齐；`captureCookies` 吸收 NMTID/nuid/WNMCID 与匿名 `MUSIC_A`；调度器间隔 + 并发 2；`405` 降速 3x 与窗口恢复；`-460` 指数加倍 120→240→480→480 封顶 + 通道冷却 + 落盘跨进程可读；冷却过期成功后 `level` 清零；熔断拒绝普通排队任务且不执行 / `bypassBlock` 可执行 / 冷却结束恢复；在途请求 -460 立即拒绝已排队请求；`call` 读请求 pc 身份 + NMTID 回写、weapi 模块 web 身份、eapi 写模块 iphone 身份、-460 熔断与 405 降速、匿名自举与复用、关闭开关回退；`songUrl` weapi 首跳、weapi -460 → iphone 降级且新请求熔断期停手、三档全 -460 → 旧接口（br 映射）与各通道冷却、变灰返回 null、旧接口也 -460 后不再发请求、关闭开关走旧逻辑；`callRaw` 写身份 / weapi 身份 / -460 熔断 / 非本机代理 -460 改直连、本机代理不切。
- `tests/unit/netease-raw.test.js`：`baseCfg` 增加 `riskControl:{enabled:false}`（该文件只测 raw 通道旧语义，避免 `-460` 用例触发真实熔断把后续用例全部拒掉）。
- 结果：`node --test tests/unit/netease-risk.test.js` 25 pass；`npm run test:unit` 299 pass / 0 fail（较基线 274 +25）；`npm run test:contract` 21 pass；`npm test` 通过；`npm run docs:ops:check` 一致；`node tools/doctor.js` 0 问题 0 警告。
- 真实运行观察（本机运行中的服务已切到新代码，直接读 `data/netease-risk.json` 统计）：`song_url_v1|weapi|web` 5 次 ok、`song_detail|weapi|web` 4、`lyric|eapi|pc` 4、`listentogether_sync_playlist_get|eapi|pc` 267、`listentogether_play_command|eapi|iphone` 48、`listentogether_status|weapi|web` 19、`listentogether_heatbeat|eapi|pc` 13、`login_status|weapi|web` 1，全部 `e460=0 / e405=0`；未在真实账号上做 -460 对照（避免主动触发风控）。
- 注意：测试早期（未隔离 `NETEASE_APP_ROOT` 前）`netease-raw.test.js` 的 -460 用例曾在真实 `data/` 写出过 `netease-risk.json`（全局冷却 30s）与 `netease-fingerprints.json`，已用回收站移除；此后运行中的服务重新生成了正常的统计文件。

### 文档
- `docs/CHANGELOG.md` + 本文件：新增对应条目。
- `docs/config.md`：末尾新增「2026-12-19 补充（二）：网易云风控防护层 `riskControl`」字段表、示例、落盘文件与 `/api/health.risk` 说明。
- `docs/architecture.md`：§3.2 账号/平台加 `netease-risk.js`，§9 新增模块表加 `lib/netease-risk.js`，测试总数更新 299。
- `docs/README.md`：`lib/` 目录树补 `netease-risk.js`。
- `docs/风控调研-460-解决方案-2026-12-19.md`：顶部注明 P1 已落地，文末新增「§8 落地对照（2026-12-19）」表（逐条方案 → 实现 → 配置；验证结果；未做的 P2）。

## 2026-12-19 — 修复：CLI/TUI 切歌报 EASYNC 且起播慢（queue.play/next/prev 走异步 op + 歌词后台加载）

### 修复
- **EASYNC**：现象——CLI/TUI 输入 `/next`、`/prev`、`/qplay`、`/play` 或按 TUI Ctrl+N/Ctrl+B，日志只有 `WARN [cli] 操作 queue.next 是异步的，请用 ops.run()`，不切歌。原因——`ops/queue/ops.js` 的 `queue.play`（`async`）/ `queue.next` / `queue.prev` 返回 `ctx.queue.play/next/prev` 的 Promise（会等解析、起播），而 `index.js` 的 `queueApi.play/next/prev` 用 `callSyncOp`（`ops.runSync`），registry 对 thenable 直接返回 `{ok:false, code:'EASYNC'}`。修法——`index.js`：`play` 改 `callOpAsync('queue.play', …)`；`next/prev` 走新 `stepQueueOp(name, opts)`（`rawOpAsync` → `ok:true` 时 `unwrapOpData`，`reason:'no-more'` 时原样返回 `{ok:false, reason}`，其余失败抛错）；新增 `unwrapOpData()`（`{ok:true,data}` 取 data，自描述结果 `{ok:true,index,song,…}` 原样返回保留 `ok`，`callSyncOp` / `callOpAsync` 共用）。`lib/cli/commands.js` 的 `qplay/next/prev` 本来就 `await api.queue.*` 且判 `r.ok`，无需改。
- **切歌慢**：现象——按下一首后要等好几秒才出声。原因——`lib/preview.js` `start()` 在 `player.play(track)` 之前 `await fetchLyrics(...)`（在线歌词，多源聚合，超时数秒）与 `await resolveWordLyric(...)`（TTML 逐字，镜像超时 2.5s 起），歌词接口慢就拖住 ffplay 起播，后面的 `_prefetchNext()` 也被推迟。修法——`start()` 只同步读本地 `.lrc`（`localLyricFor`，纯文件读取），起播 + `_pushToAmll()`（此时 lyrics 为 null → 显式推空歌词清掉上一首）+ `_prefetchNext` 立刻执行；新增 `_loadLyricsAsync(song, localPath, cfg, sid, initialLyrics, hadLocalLrc)` 后台依次取在线 LRC / TTML 逐字，完成后校验 `this.session.sid === sid`（已切歌则丢弃），更新 `session.lyrics`、`amll.setWordLyric(lyrics, {durationMs})` 并 `emit('state', status())`；本地已命中 LRC 时只补逐字，不重复在线拉 LRC。
- **测试**：`tests/unit/features.test.js` 增「队列切歌（CLI / 程序化）：queue.play / next / prev 走异步 op，不再报 EASYNC」（清空队列 → 加 2 首 → 关循环 → next 两次 → 队尾 `{ok:false, reason:'no-more'}` → prev → play(1)；用 `nm.ops.ctx.preview.play` 桩记录播放顺序 `q1,q2,q1,q2`）。`npm run test:unit` 274 pass；`npm run test:contract` 21 pass；`npm test` 通过；`node --check index.js lib/preview.js` 通过。

## 2026-12-19 — 安全与工程补全：凭证加密、版本控制、维护工具 / 音乐库管理 / 订阅追更 / 备份 / 定时调度（todo P1–P3）

### 新增 / 变更
- **凭证保险箱 `lib/secret-vault.js`（P1-1）**：敏感字段列表 `SENSITIVE_PATHS`（`cookie`、`bilibili.cookie`、`twentyFourBit.token/cookie`、`dynamicCover.spotify.spDc/accessToken`、`dynamicCover.apple.developerToken/mediaUserToken`、`qishui.token/cookie`）。落盘格式 `vault:v1:<base64>`。后端：Windows 先用 DPAPI（`ProtectedData.Protect/Unprotect`，`CurrentUser`，批量一次 `powershell.exe -EncodedCommand`；一行一个 base64 的纯文本协议，避开 PowerShell 5.1 `ConvertFrom-Json` 数组拆包问题；探测结果写 `data/.vault-mode` 省掉每次启动探测），不可用或 `NETEASE_VAULT_BACKEND=aes` 时用 AES-256-GCM（密钥 `data/.secret.key` 32 字节，权限 0600）。`config.js`：`load()` 里批量解密还原明文，检测到旧明文凭证时自动 `save()` 迁移（`_migrating` 防递归）；`save()` 只对新增/变更的敏感字段加密，未改动的复用磁盘旧密文（`_sealedRaw`），写盘用 `toWrite` 副本、内存 `_cache` 保持明文（`_cacheDecrypted` 标记）。`accounts.js` / `bili-accounts.js` / `qishui.js` 的 cookie / token 同样加密落盘、内存还原。真机验证：`data/config.json` 5 项、`accounts.json` 2 个账号、`bili-accounts.json` 1 个账号、`qishui.json` token 均已迁移为 `vault:v1:` 密文，`config.load()` 解出 cookie 长度 1011 且含 `MUSIC_U=`；首次加载约 1.1s（含迁移写盘），同进程二次加载 0ms。`/api/health.vault`、CLI `/status` 「凭证保护」行、`doctor` 明文凭证检查。备份文件：`outputs/../backup-data-config/`（工作区，不入库）。
- **版本控制（P1-2）**：新增 `.gitignore`（忽略 `/node_modules/` `/data/` `/output/` `/trash/` `/resourcepacks/` `/references/` `/\.workbuddy/` 与 `*.log/*.bak/*.tmp/*.part` 等）；`git init -b main` + 首次提交 `70b8bfe`（221 个文件、约 4.1MB，只含源码与文档）。
- **动态封面版本来源（P1-3）**：`lib/dynamic-cover.js` 新增 `SOURCES_FILE = data/dynamic-cover-sources.json`、`recordSource(abs, provider)`、`primaryProviderOf(song)`（按小写绝对路径存 `{provider,size,mtime,at}`，读取时核对 size 与 mtime±2s，文件被替换自动失效，超 2000 条裁旧）；`fetchForCore` 落盘后 `recordSource(target, src.provider)`；`versionsOf()` 在没有分版文件硬链接/哈希匹配时查来源：`spotify`/`apple` → `active` 取该值并标 `detected`，否则 `custom`。`amllVersions()` 据此：主文件为 Spotify 且无 apple 分版 → `apple: null`、`spotify: primary`；原「`if (!apple && primary && active !== 'spotify') apple = primary;`」因此生效。`amll extension/amll-dynamic-cover.js` 升 1.4.1：`fetchCoverSet` 对 `apple` 字段存在时不再用 `primary` 回退（`hasOwnProperty(v,'apple') ? to(v.apple) : to(v.primary)`）。
- **维护工具 ops + WebUI（P2-6）**：`lib/maintenance.js`（子进程跑 `tools/album-organize.js` / `file-integrity.js` / `lrc-audit.js` / `lrc-fix.js`，内存任务表最多 30 条、输出保留尾部 64KB、`onComplete` 读回 plan/清单 JSON 做摘要，`resolveDir` 绝对或相对下载目录并校验存在，`lrc-fix` 清单必须在 `data/` 内，取消用 `child.kill()`）；`ops/maintenance/ops.js` 8 个 op（`maintenance.albumOrganize/fileIntegrity/lrcAudit/lrcFix/jobs/job/cancel/tools`）；`transport/http/maintenance.js` 路由（`POST /api/maintenance/{album-organize,file-integrity,lrc-audit,lrc-fix}`、`GET /api/maintenance/jobs[/:id]`、`POST /api/maintenance/jobs/:id/cancel`，自描述结果自动展开 `r` 顶层）；`app.js` 注入 `ctx.maintenance`。
- **音乐库管理（P2-7）**：`lib/library-tools.js`：`findDuplicates({dir})`（库内文件按大小分桶→同大小算 1MB 分块 SHA-1，可按组回收体积排序，可加扫额外目录）；`planRename({template,ids})` / `renameLibrary({...,apply})`（模板 `{index}{title}{artist}{album}{id}`，Windows 非法字符替换、冲突/缺文件标记跳过，apply 时 `fs.renameSync` 音频 + `.lrc` + `.cover.mp4/.cover.apple.mp4/.cover.spotify.mp4`，`store.patch` 更新 `rel/lrcRel/dynRel` 后 `store.flush()`）；`exportPlaylist({format:'m3u'|'pls',name,ids,out})`（M3U 带 `#EXTM3U/#EXTINF`，PLS 带 `[playlist]/FileN/TitleN/LengthN/NumberOfEntries/Version=2`，写下载目录 `_playlists/<name>.<ext>`，条目是相对歌单文件的相对路径）、`listPlaylists()`。`ops/library/tools.js` 4 个 op + `transport/http/library.js` 增 `GET /api/library/duplicates`、`POST /api/library/rename`、`POST /api/library/export-playlist`、`GET /api/library/playlists`。
- **订阅追更 + 调度器（P2-8 / P2-12）**：`lib/subscriptions.js`（`data/subscriptions.json`：`items[{key:'playlist:<id>'|'artist:<id>',type,targetId,name,cover,autoDownload,knownIds,knownCount,addedAt,lastCheckAt,lastNewAt,lastFound,lastError,totalNew,totalQueued}]`；`add()` 拉当前曲目做基线，重复订阅合并基线；`checkOne` 只把不在 `knownIds` 的曲目入队 `manager.createTask(songs, '订阅追更：<name>', '', {quality})`，单次最多 `maxNewPerRun`；`check()` 顺序执行防网易风控；`importItems()` 供备份导入）；`lib/scheduler.js`（`create({config,logger,netease,manager,audioCache,store,subscriptions,songSync})`：`tick()` 每 `scheduler.tickSec` 检查三个任务到期，`runTask` 同名去重、状态写 `data/scheduler-state.json`；`subs` → 有订阅才跑 `subscriptions.check`；`cache` → `audioCache.prune()` + `cleanProfileJunk(days)`（只删超过 `profileJunkDays` 的 `Singleton* / LOG / *.log / *.tmp` 与位于 `Cache/Code Cache/GPUCache/ShaderCache/GrShaderCache/Dawn*/Crashpad` 下的文件，`Cookies` 等 profile 数据不碰）；`check` → `lib/song-sync.run(files,{root,apply,offline,timeoutMs:checkTimeoutMin})` 对音乐库在盘文件体检；`start()` 注册 `setInterval`（unref）并把各任务上次时间初始化为当前避免启动即跑；`runNow('subs'|'cache'|'check'|'all')`；`status()`）。`ops/scheduler/ops.js` 6 个 op（`subscriptions.list/add/remove/check`、`scheduler.status/run`）；`transport/http/scheduler.js` 路由 `GET/POST /api/subscriptions`、`DELETE /api/subscriptions/:key`、`POST /api/subscriptions/check`、`GET /api/scheduler/status`、`POST /api/scheduler/run`；`app.js` 创建 `subscriptions` / `scheduler` 并 `scheduler.start()`。
- **配置导出 / 导入 / 备份（P2-9）**：`lib/backup.js`（`buildBundle({includeSecrets})` → `{format:'qssx-music-backup',version:1,exportedAt,appVersion,includeSecrets,config,library,subscriptions[,accounts,biliAccounts]}`，脱敏用 `vault.SENSITIVE_PATHS` 清空；`createBackup()` 写 `data/backups/backup-<ts>[-with-secrets].json`；`listBackups()`；`importBundle(ref,{withSecrets})` 支持对象或 `data/backups` 下文件名（basename 或 `/api/backup` 返回的 `data/backups/…` 相对路径），配置只收 DEFAULTS 顶层键、空/被禁凭证键删除不覆盖本机，音乐库 `store.upsert` 补缺后 flush，订阅 `importItems`，账号 `accounts.upsert` / `bili-accounts.upsert` 补缺）；`ops/config/backup.js` 4 个 op；`transport/http/config.js` 增 `GET /api/config/export?secrets=0|1`（`Content-Disposition` 下载）、`POST /api/config/import`、`POST /api/backup`、`GET /api/backups`。
- **`/api/health` 扩展（P2-10）**：新增 `diskHealthOf(dir, cfg.health)`（`fs.statfsSync` → `{ok,path,totalBytes,freeBytes,freeGB,totalGB,freePct,usedPct,low,minFreeGB,minFreePct,warn}`，`low` = 剩余 < `diskMinFreeGB` 或 < `diskMinFreePct%`），响应增 `disk`、`amll: amll.status()`、`vault: secretVault.status()`。真机 `D:` 剩余约 3GB 时 `low:true` 正常报警。
- **WebUI 工具箱（属于 P2-6/7/8/9/12 的界面入口）**：新增 `public/js/toolbox.js`（`index.html` 在 `bili.js` 后引入），顶部栏注入 🧰 按钮，弹窗五个标签页：维护工具 / 音乐库管理 / 订阅追更 / 备份迁移 / 定时调度（含 `/api/health` 磁盘、AMLL、凭证保护摘要），沿用现有 `md-dialog` / `md-btn` 样式，轮询 `/api/maintenance/jobs/:id`。
- **性能 / 启动（P3-14/15/16）**：`server.js` 与 `cli/index.js` 移除 `volume-bridge.warmup()`；`lib/player.js` 在 `_spawn()` 与 `setVolume()` 里 `volumeBridge.start().catch(()=>{})` 懒启动。`server.js afterListen` 的 `store.importFromDisk()` + `relabelLibrary(30)` 收进 `runHeavyStartup()`，`config.startup.deferHeavyWork`（默认 true、`deferMs` 默认 1500，`setTimeout().unref()`）延后执行，设 false 恢复旧行为。`lib/netease.js` 改用 `ncmApi()` / `ncmRequestMod()` / `createOptionMod()` 惰性 require。
- **CLI-only（P3-18）**：`cli/index.js` 新增 `--no-web` / `--web`、`config.cli.noWeb`、环境变量 `NETEASE_CLI_NO_WEB=1`；noWeb 时不调用 `api.server.start`（`index.js` 的 server 本来就是按需 require），日志提示依赖 HTTP 的 AMLL / 动态封面插件 / 手机网页端 / `/open` 不可用；`restartProcess` 透传 `--no-web`；`--exec` + `--no-web` 实测 `/status` 输出「HTTP 未启动（纯 CLI / 程序化模式）」退出码 0。
- **doctor 增强（P3-17）**：`tools/doctor.js` 新增「内存基线（RSS，child 进程实测）」一节（`fs.writeSync(1,…)` 避免 `process.exit` 截断 stdout）：空进程 49.0MB / index.js 67.8MB / server.js 78.3MB；ffmpeg / ffprobe 用 `lib/ffmpeg.js` 新增的 `parseVersion()` / `versionOk()` / `MIN_VERSION='4.2'` 检查最低版本（日期快照版如 `2025-12-24-git-…` 视为最新构建），缺失或过低提示 `node tools/doctor.js --install-ffmpeg`；`--install-ffmpeg` 调 `lib/ffmpeg-install.js`（`installFfmpeg()`：下载 gyan.dev `ffmpeg-release-essentials.zip`，失败退回 BtbN GitHub；`tar -xf` 解包，失败退回 PowerShell `Expand-Archive` / `unzip`；只把 ffmpeg/ffprobe/ffplay 复制到 `data/bin/`，`lib/ffmpeg.js` 的 `pick()` 把 `data/bin/` 排在系统路径前；自定义地址用 `FFMPEG_DOWNLOAD_URL`）；`npm run doctor:install-ffmpeg`。`doctor` 另在「目录与配置」检查 `config.json` 是否还有明文凭证。运行结果：191 个 JS 语法全过、0 问题 0 警告；实测 `server.js` 契约测试在 8088 被占用时也能通过（`server.start` 的 `wantPort` 改为显式判断 `opts.port !== undefined`，`0` 不再落到默认端口）。
- **元信息与文档（P3-19/20）**：`package.json` 版本 `1.1.0 → 1.2.0`、`engines.node: ">=18.15.0"`（`fs.statfsSync` 需要 18.15+），`scripts.test` 追加 14 个新文件 `node --check`，`scripts.test:unit` 追加 `dynamic-cover.test.js` / `secret-vault.test.js` / `features.test.js`。`docs/work-log.md` 把 2026-12-14 及更早的 63 条（1951 行）拆到 `docs/archive/work-log-2026-12-09_2026-12-14.md`，主文件保留 2026-12-15 起 41 条（约 165KB），末尾加「归档」小节，新增 `docs/archive/README.md` 归档约定（后续按季度 `work-log-YYYY-QN.md`）。`todo list.md` 同步：P1–P3 已完成项移入归档，保留 P1-4（官方 App 人工复核，需真机）与 P2-11（用户暂缓）。
- **未做**：P2-11 PWA / 手机端适配（用户明确暂缓）；P1-4 一起听官方 App 人工复核（需真机操作，无法代做）。

### 测试 / 验证
- 新增 `tests/unit/dynamic-cover.test.js`（4 条：Spotify 单版 → `apple:null`/`spotify:主文件`、Apple 单版、无来源记录保持旧兜底、来源随文件替换失效）；`tests/unit/secret-vault.test.js`（4 条：AES 往返、明文旧配置迁移、未改凭证复用旧密文、DPAPI 往返）；`tests/unit/features.test.js`（6 条：重复检测、重命名含 sidecar、M3U/PLS 导出、备份脱敏/一键备份/导入合并、订阅基线+新歌入队+调度器缓存清理（只删过期 Chromium 缓存、不碰 Cookies）+自检封装、维护工具 lrc-audit 子进程任务与清单路径越界拒绝）。
- `npm run test:unit` → 273 pass / 0 fail；`npm run test:contract` → 21 pass / 0 fail（`tests/contract/api.test.js` 的落盘 cookie 断言改为：磁盘 `vault:v1:` 密文不含明文 + 同临时根目录子进程 `config.load()` 还原明文）；`npm run docs:ops` 重新生成 `docs/ops.md`（202 个操作）/`docs/ops-cli.md`/`docs/api.md` 章节，`docs:ops:check` 一致；`npm test` 通过；`node tools/doctor.js` 0 问题 0 警告。
- 契约 HTTP 冒烟：`/api/health` 含 `disk/amll/vault`；`/api/backup` 返回 `rel` 且 `includeSecrets` 生效；`/api/config/import` 接受 rel 与 basename；`/api/library/rename` 空库返回 `{ok:true,total:0}`；`/api/maintenance/jobs/nope` → 404；`/api/maintenance/lrc-audit` 非法目录 → `{ok:false,code:'ENOENT'}`。

## 2026-12-19 — AMLL：纯音乐 / 没有歌词时不显示歌词，直接显示封面大图

### 修复
- **纯音乐在 AMLL 歌词页显示「纯音乐，请欣赏」占位词而不是封面大图**：现象——推纯音乐（如网易云 `39324845`，歌词原始返回 `[00:05.00]纯音乐，请欣赏`）时歌词页只显示这行占位词、封面缩成 96×96 小图。原因——AMLL 只按 `setLyric` 的歌词行数判断有没有歌词（`WSProtocolMusicContext`：`store.set(hideLyricViewAtom, processed.length === 0)`），占位词是 1 行所以被当成真歌词；真机实测旧插件 1.4.0 + 占位歌词：`localStorage['amll-react-full.hideLyricView']='false'`、`lyricPlayerText` 含「纯音乐，请欣赏」、封面框 96×96。修法分两层：
  - **下载器侧 `lib/amll.js`**：新增 `isInstrumentalText()` / `isInstrumentalLines()`——繁体转简体后匹配「纯音乐」「纯音乐，请欣赏」「此歌曲为没有填词的纯音乐，请您欣赏」「该歌曲为纯音乐，请欣赏」「暂无歌词 / 没有歌词 / Instrumental」等（括号 / 标点 / 空白可带可不带）；空数组或每一行都是占位词 / 空白才算，夹一行真歌词就不算。`setLyric()` 把占位歌词改成推 `lines: []`（去重键 `l|0|0|empty`，与空歌词共用）；`setLyricStructured()` 遇到占位行转走 `setLyric('', …)`；`setWordLyric()` 自动受益。两个函数挂到 `module.exports` 供测试。`preview` 的 `lyrics`、`.lrc` 文件、WebUI 歌词面板不动。
  - **插件侧 `amll extension/amll-dynamic-cover.js`（1.5.0）**：新增 `InstrumentalLyricGuard`（挂在 `Root` 最前）——读 `musicLyricLinesAtom`、`musicIdAtom`、`hideLyricViewAtom`；当前歌曲非空且 `c.instrumentalCover && !c.hidden` 时，若 `isInstrumentalLyric(lines)` 为真（同一套占位词识别；非数组 = 老版 AMLL 无此 atom → 返回 false 不动）且 `hide` 为 false，就 `useSetAtom(hideLyricViewAtom)(true)`。effect 依赖 `hide`，用户点「歌词」按钮把它翻回 false 会被立刻按回 true。下一首真歌词由 AMLL 自己的 `setLyric` 按行数重设为 false，插件不负责恢复。新增本地配置 `instrumentalCover: true`（不进 `REMOTE_KEYS`，只存 localStorage）与设置页复选框「纯音乐 / 没有歌词时不显示歌词，直接显示封面大图」。
  - 注意：改动基于当时工作区里并发存在的 1.4.1（另一任务改的 `fetchCoverSet` apple 判定），版本号升到 1.5.0；`@port-hint` 仍为 0，安装副本由脚本替换成 8088。

### 测试 / 验证
- `tests/unit/core.test.js` 新增 5 条，`node --test tests/unit/core.test.js` → 21 pass / 0 fail：占位词识别（简繁 / 括号 / 空白 16 正例 + 6 反例不误伤）；`isInstrumentalLines` 空 / 全占位 / 混真歌词；`setLyric` 占位 → `lines: []`、重复推去重、真歌词 2 行、切回纯音乐再发空行；`setLyricStructured` / `setWordLyric` 占位行 → 空行且与空歌词去重；插件能被宿主 `new AsyncFunction('extensionContext', code)` 加载且含 `InstrumentalLyricGuard` / `musicLyricLinesAtom` / `hideLyricViewAtom` / `instrumentalCover: true`。
- `node --check lib/amll.js` 通过。
- 真机验证（AMLL Player 0.0.1+1137；以 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222` 重启后用 CDP `Runtime.evaluate` / `Page.captureScreenshot` 检查，另起临时 WS 客户端向 `ws://127.0.0.1:11444` 推 `setMusic / setCover / setLyric / progress / resumed` 模拟纯音乐）：
  - 旧插件 1.4.0 + 占位歌词：`hide=false`、歌词页可见 `纯音乐，请欣赏`、`smallControls` 可见、封面框 96×96。
  - 装 1.5.0（源文件替换 `@port-hint` 为 8088 后写入 `%APPDATA%\net.stevexmh.amllplayer\extensions\amll-dynamic-cover.js`）并重启 AMLL：占位歌词 → `hide=true`、`[class*="hideLyric"]` 存在、`bigControls` 不透明度 1、`smallControls` 0、封面框 648×648、标题 / 歌手可见；CDP 截图确认画面是「大封面 + 歌名 / 歌手 + 进度条 + 控制按钮」，无歌词文字。
  - 真歌词（2 行）→ `hide=false`、封面框 96×96、歌词视图恢复；空歌词 → `hide=true`、封面框 648×648。
  - 占位歌词下点底部第一个歌词开关按钮（`setHideLyricView(!hide)`）→ 900ms 后仍 `hide=true`、封面框 648×648（守卫按回）。
  - 验证后 `POST /api/preview/amll/reconnect` 还原后端当前曲目，并以不带调试端口的方式重启 AMLL Player（9222 不再监听）；`/api/preview/status` 显示 `amll.connected=true`。临时脚本只在系统临时目录，未入库。
- 说明：`lib/amll.js` 改动需重启下载器进程后生效；插件侧装好并重启 AMLL 后已立即生效。

### 文档
- `amll extension/README.md`：简介、行为表、设置项、新增「纯音乐这一段」原理、atom 表、排错表补纯音乐行。
- `docs/preview.md`：歌词匹配段补纯音乐占位词说明、协议表加「没歌词 / 纯音乐」行、排错表更新。
- `docs/dynamic-cover.md` §8 新增「纯音乐 / 没有歌词 → 不显示歌词，直接显示封面大图（插件 1.5.0 起）」。
- `docs/CHANGELOG.md` + `docs/work-log.md` 本条目。

## 2026-12-19 — 私人FM推送（队列自动续推，官方「无限电台」体验）

### 新增
- `lib/netease.js`：`personalFm()`（NCM 模块 `personal_fm` → `/api/v1/radio/get`，`body.data` 直接是歌曲数组，`normalizeSongs` 归一化；`code=301` 时错误文案带「需要先登录」）；`fmTrash(id, time)`（`fm_trash` → `/api/radio/trash/add`，`alg` 固定 `RT`）。均导出。
- `lib/queue.js`：`upcomingCount()`——还没播到的曲目数（顺序 = 当前位置之后、倒序 = 之前、随机 = 本轮牌堆 `_bag`；`index < 0` 时算全队列），供 FM 续推判断「还够不够播」。
- `lib/fm.js`（新文件）`FmPusher`：
  - `start({play=true})`：最多拉 `MAX_BATCHES(3)` 批入列（每批 dedupe，累计 `added` 不足就多拉一批），`enable()` 开续推，`loop` 开着时 `setLoop(false)`（FM 只往前推新歌），`queue.play(首批插入位置)` 从新推第一首起播；一批全是重复 / 空列表时抛错说明。
  - 自动续推 `ensure()`：挂在 `queue.on('change')`；`upcomingCount() < THRESHOLD(2)` 时循环拉批补到够，`_feeding` 互斥防自触发死循环，单批 `added=0`（全是队列已有的歌）即停本轮（等下次切歌再试）；拉取失败 warn 一次不重试。
  - 队尾接续 `_onQueueEnd()`：挂在 `queue.on('end')`（loop 关掉后播到队尾触发），补一批并 `queue.play(新批第一首)`，连续两批无新歌则如实停在队尾并提示 `/fm add`。
  - `push()`：手动再推一批（enabled 时全重复多试两批）；`status()`：`{ enabled, threshold, upcoming, total, totalPushed, lastPushAt, pushing }`。
  - 持久化：`data/fm.json`（`enabled / totalPushed / lastPushAt`，tmp+rename 原子写）；单例 `getInstance()`（`app.js` 以真实 netease/queue/config 装配，CLI / WebUI / 程序化共用）。
- 入口三层：ops `fm.start / fm.stop / fm.status / fm.push / fm.personalFm / fm.trash`（`ops/fm/ops.js`，`ops/index.js` 注册、`app.js` services 加 `fm`）；HTTP `POST /api/fm/start|stop`、`GET /api/fm/status`（`server.js`，`fm.start` 成功把本批歌曲记入 `lastResolved`）；程序化 `nm.fm`（`start/stop/status/push/trash/on('change')`）与 `nm.personalFm()`（`index.js` 导出）。
- CLI `lib/cli/commands.js`：`/fm` 默认一键开台（`--no-play` 只入列不播）、`/fm add` 再推一批、`/fm status` 状态卡（`/fm off` 关续推，别名 `off/stop/关`、`status/st/状态`、`add/push/推`）；`lib/cli/catalog.js`：别名 `pfm / 私人fm / 私人FM`、COMMAND_DOCS 参数卡、COMPLETION_META（subs `add/status/off` + `--no-play`）、HELP_GROUPS「播放列表」分组补 `/fm` 一行（默认 `/help` 直接可见，HELP_MORE 不再重复列）。
- WebUI：`public/index.html`「我的音乐」弹窗 my-quick 加第三个入口「私人FM」；`public/app.js` `fmQuick()`——先查 `/api/fm/status`，开着时点击 = confirm 后 `POST /api/fm/stop`；否则 `POST /api/fm/start`（play=true，后端 ffplay 出声）并把本批歌曲渲染进结果区（可勾选下载）。

### 测试
- `tests/unit/fm.test.js` 7 条（`test:unit` 254 项全过）：start 入列去重 + 关列表循环 + 新推首起播；ensure 阈值补够即停（再触发不重复拉）；全重复批次停止续推不死循环（断言接口调用次数上限）；队尾 end 补批并接着播；disable 后 change/end 都不再推且队列不动；fm.json 写盘 + 新实例恢复 enabled；`/fm` 在默认 `/help`（HELP_GROUPS）、COMMAND_DOCS、COMPLETION_META 与别名表里齐全。假队列刻意对齐真实语义：零新增不发 `change`（否则会多触发一轮续推）。
- `npm test` 语法检查全过（含新文件 `lib/fm.js` / `ops/fm/ops.js`）；CLI `/fm status` `/fm off` `/fm --help` 真实执行通过。
- 真实起服验证（临时 `NETEASE_APP_ROOT`，不动用户 data/）：`POST /api/fm/start` 匿名 cookie 也能拉到 FM 真实歌曲（实测「明媚如她」），入列 5 首、自动续推补歌、ffplay 起播、`/api/fm/status` 字段齐全、`/api/fm/stop` 正常；`GET /api/ops` 列出全部 6 个 fm.* ops。
- `npm run test:contract` 因 8088 端口被本机在跑的服务（node pid 27636）占用无法执行——既有环境问题，与本次改动无关（契约测试夹具用随机端口拉起 server.js，但 `port:0` 被 server 当假值回退默认口 8088）。
- `npm run docs:ops` 重生成（180 个操作）+ `docs:ops:check` 一致。

### 文档
- `README.md` 功能清单加「📻 私人FM推送」；`docs/api.md` §14 私人FM推送（3 条路由表 + CLI / WebUI / 底层入口说明）与「其它查询」表加 `personalFm()` 行（ops 表由 `docs:ops` 自动生成 6 行）；`docs/CHANGELOG.md` + `docs/work-log.md` 本条目；`todo list.md` 无对应未完成项，不新增。

## 2026-12-19 — 一起听：陌生人随机匹配（/multi/match + 自动进房 + CLI/WebUI）

### 探针（真实账号）
- `/api/listen/together/multi/match` 只带 `songId` / 空参 / 只带 token → 上游 400/502；**`{ type:2, songId, checkToken }` → `code:200, data:{ success:true, startMatchTimeMills, maxWaitTimeMills:30000, failedType:'', existedRoomId:null, existedRoomType:null }`**；重复调用返回 `failedType:'MULTI_MATCH_ALREADY_IN_MATCH'`；`/multi/match/cancel { checkToken }` → `{ result:true }`。
- `/multi/match/status/get` 在匹配期间恒为 `data:{}`；`room/create type=2` 可建公开房但不会被 `/multi/match` 自动加入；`/multi/match/ack { roomId:'0', inviterUid:'0' }` → `MULTI_ACK_ROOM_NOT_EXIST`。结论：匹配结果的房间号走官方私有 IM 通知；HTTP 侧只能轮询「是否已进房」，确认入口是 `ack` + `inviterUid:'0'`（与既有文档记录一致）。两自有账号同时匹配 30s 未触发真实匹配，已在文档标注 beta / 推送限制。

### 新增
- `lib/listen-together-multi.js`：`MULTI_URI.match / matchCancel`；`startMatch()`（校验 songId 非 0 数字、type 1/2、带 checkToken、`success===true && !failedType` 判成功，失败按 `failedType` 映射 `ELT_MATCH_BUSY / ELT_MATCH_FAILED`）、`cancelMatch()`（`data.result===true`）、`acknowledgeMatch()`（`inviterUid:'0'`，校验快照 roomId 一致）。
- `lib/listen-together.js`：`match / lastMatchResult / _matchTimer / _matchGen` 状态；`_clearMatch()`、`_adoptMatchedRoom(snap)`（无需 inviterUid 直接 adopt 多人房）、`_scheduleMatchPoll()` / `_pollMatchOnce()`（每秒轮询 status/get，拿到快照自动进房；30s 超时 `ELT_MATCH_TIMEOUT`；登录/失效收敛）；`startMatch / cancelMatch / matchStatus / acknowledgeMatch`；`leave / _expire / dispose` 清匹配状态；`snapshot()` 暴露 `match / lastMatchResult`；`_multi()` 支持 `deps.multiClient` 注入。
- 入口：ops `lt.match.start|cancel|status|ack`；HTTP `POST /api/listen-together/match/start|cancel|ack` + `GET /match/status`；CLI `/lt match [start|cancel|status|ack <roomId>]`（别名 `random / 随机匹配 / 自动匹配`）与 `renderMatch()`；catalog 帮助 / 补全加入 `match`；WebUI `#ltMatchStart / #ltMatchCancel / #ltMatchHint` + `ltMatchStart() / ltMatchCancel()`，state 事件刷新剩余秒数与上次结果。

### 测试
- `tests/unit/listen-together-multi.test.js` +2（实测参数与 failedType 映射、cancel 与 ack 的 inviterUid=0 / roomId 校验）；`tests/unit/listen-together.test.js` +2（开始→轮询→自动进房 / 取消 / ack / 超时）；`tests/unit/cli-listen-together.test.js` +1（解析 / 渲染 / catalog）；`tests/contract/api.test.js` 新 ops 与 4 条路由闸门；`test:unit` 247 / `test:contract` 21 / `npm test` / `docs:ops`（174 ops）/ `docs:ops:check` 全过。

### 文档
- `docs/listen-together.md` §13.5、§11「不做随机匹配」改为「已实现，受 beta 推送限制」；`docs/listen-together-tech.md` §3.5/§9.1/§10/§12/§14；`docs/api.md`（ops 表由 `docs:ops` 生成，另补 4 条路由）；`todo list.md` #13 归档。

## 2026-12-19 — 一起听：对面消息实时显示（CLI/TUI 日志面板 + 昵称补齐）

### 修复
- **对面消息在 CLI 不实时显示**：现象——对面官方 App 发消息后，WebUI 聊天面板能收到，但 CLI / TUI 里要手动 `/lt chat history` 才看得到。真实链路探针：用对面账号（1000000001）调 `POST /api/middle/im/chatroom/send` 往当前房（`chatRoomId=1000000009`）发消息，`GET /api/listen-together/chat/history` 立即出现 `{ sendUid:'1000000001', text:'探针…', own:false }`，另起 SSE 连接 `GET /api/listen-together/events` 同步收到 `event: chat` 帧——说明 SDK 接收、归一化、缓冲、SSE 推送都正常，缺的只是 CLI 侧订阅。原因：`index.js` 未导出 `listenTogether` 实例，CLI 虽与后端同进程但拿不到事件源。
  - 修法（`index.js`）：`module.exports` 新增 `listenTogether: appCtx.listenTogether`（与 HTTP 路由 / ops 同一个实例，EventEmitter）。
  - 修法（`cli/index.js`）：服务起来后订阅 `api.listenTogether.on('chat', m)`，只对 `kind==='text' && text && !m.own` 的对面消息写 `logger.child('listen').info('房间消息 · 昵称：文本')`；TUI 通过 `logger.subscribe` 自动进日志面板，普通终端直接打印；本机 `/lt chat send` 的回显不重复打印。
  - 修法（`lib/listen-together.js`）：`_onChatMessage` 构造的 `msg.nickname` 为空时，从 `this.members`（`userId` 匹配 `sendUid`）补齐昵称，再入缓冲 / 广播 / SSE。

### 测试
- `tests/unit/listen-together-chat.test.js` 新增「SDK 高阶消息缺 nickname 时用房间成员表补齐」：`nickname:''` → 广播为成员表昵称；已有 nickname 不被覆盖；`own` 仍按本人 uid 计算。
- `tests/unit/core.test.js` 新增「程序化入口导出 listenTogether 实例」：断言 `on/emit` 存在，emit 一条 `chat` 后进程内订阅者收到（与 CLI 订阅方式一致）。
- 验证：`test:unit` 242 pass / 0 fail；真实探针（对面账号发消息 → 本机 SDK → 聊天缓冲 → SSE `chat` 帧）已确认收 / 推链路正常。

### 文档
- `docs/api.md` §13：补 `nm.listenTogether` EventEmitter 与 `chat` 事件说明；`docs/listen-together.md` §13.4、`docs/listen-together-tech.md`、`todo list.md` 同步。

## 2026-12-19 — 一起听：非黑胶 VIP 曲不再跳过（试听片段兜底 / 跟随失败退避重试）

### 修复
- **非黑胶 VIP 账号跟随对面 VIP 曲被跳过**：现象——本机账号 `vipType=0`，对面官方 App 播 VIP 曲时本机不播 / 直接跳过。原因：非 VIP 调 `song_url_v1`（或 -460 风控回退的 `song_url`）对 VIP 曲只返回 `freeTrialInfo` 试听片段（`trial: true`，实测 `21563094 Umbrella` 返回 `{fragmentType:-1,start:0,end:30}`）；`resolveUrlUncached` 丢弃试听片段交给 UNM / 跨平台换源，换源全失败抛 `无可用音源 (仅试听片段，UNM 与跨平台音源均未匹配到)`；`_applyRemote` 捕获异常后返回 false，但 `serverSeq` 已在入口消费，同一条 `GOTO` 不会再下发，于是这首歌被永久跳过。另一条隐性路径：若换源返回无 `size/br` 的片段，`preview` 会把 30s 片段当成整曲（`durationMs` 来自 `songDetail`）播放，片段播完被 `truncated` 判定续播 / `playEnded` 触发 `queue.next({auto:true})`，同样表现为「跳过」。
  - 修法（`lib/netease.js`）：新增 `trialEndMsOf(item)`，`songUrl` / `songUrlLegacy` 返回 `trialEndMs`（`(end-start)*1000`，缺省 30000）。
  - 修法（`lib/downloader.js`）：`resolveUrl(song, source, quality, opts)` 增加 `opts.allowTrial`（缓存 key 追加 `|trial` 区分，防止下载路径复用试听结果）；`resolveUrlUncached` 在 `allowTrial` 且官方 `trial` 时，显式 `netease` 源分支与自动模式换源全失败后都返回 `trialResolved()`（`{ url, source:'netease', level, headers, trial:true, trialEndMs, attempts }`）；默认（下载 / 预缓存 / ops.url）仍抛 `无可用音源`。
  - 修法（`lib/preview.js`）：`start()` 调 `resolveUrl(..., { allowTrial: true })`，会话新增 `origin / trial / trialEndMs`；试听片段起播点超出片段长度时从头播（`startMs >= trialEndMs-1000 → 0`）；`_onPlayerEnd` 对 `session.trial` 播到片段末尾（`playedEnough && (at >= lim-1500 || playedMs >= lim-1500)`）只置 `playing=false` 并记日志，不当截断重解析、`origin === 'listen'` 时不发 `playEnded`（不触发队列自动下一首）；0s 结束仍走 `_recoverStartFail` 自愈；`seek()` 上限改按片段时长；`resume()` 在片段已播完时进度归零重播；`status() / _payload()` 新增 `trial / trialEndMs`；`_refreshUrl` / `openStream` 403 重解析也带 `{ allowTrial: true }` 并回写 `trial / trialEndMs`；`precacheSongs / _prefetchNext` 不带 `allowTrial`（不缓存片段）。
  - 修法（`lib/listen-together.js`）：`_onPreviewState` 对 `s.trial && !playing && prev.playing && 同曲` 的片段结束只更新基线并停 PROGRESS 计时，不上报 `PAUSE`（否则会把对面官方端也暂停）；新增 `_followFail` 退避重试——`_applyRemote` 捕获跟随失败记 `{ roomId, songId, at, attempts }` 并 warn「第 N 次；对方后续 PROGRESS 会退避重试」，`PROGRESS` 同曲 `PLAY` 且冷却 `FOLLOW_RETRY_MS=4000` 过后、`attempts < FOLLOW_RETRY_MAX=3` 时重试 `_playRemoteSong`，成功清记录并日志「PROGRESS（重试成功）」，失败累加；跟随成功 / `leave` / `_expire` 清空。

### 测试
- 新增 `tests/unit/preview-vip.test.js`（5 条）：`resolveUrl` 下载拒绝 vs `allowTrial` 兜底与 attempts 标签、缓存按 `allowTrial` 隔离、`trialEndMs` 透传与 30s 缺省、显式 `netease` 源开关、换源成功不走兜底；`PreviewManager._onPlayerEnd` 片段播完收尾（`origin=listen` 不发 `playEnded` / `origin=queue` 发且带 `trial:true`）、0s 结束仍自愈、`seek` 上限按片段时长。`package.json` 的 `test:unit` 加入该文件。
- `tests/unit/listen-together.test.js` 新增 3 条（共 89 条）：跟随失败后 `PROGRESS` 冷却窗口内不重试 / 冷却后重试并累加 / 达到上限停止 / 恢复后重试成功清零并带补偿进度；`leave()` 清 `_followFail`；`_onPreviewState` 片段播完不报 `PAUSE`、普通暂停仍报。

### 验证
- `node --check lib/netease.js lib/downloader.js lib/preview.js lib/listen-together.js` 通过；`npm run test:unit` 240 pass / 0 fail；真实网络抽测 `resolveUrl(21563094, '', 'standard', { allowTrial: true })` 仍优先返回 `bodian/999kbps` 整曲（`trial:false`），兜底只在换源全失败时生效。

### 文档
- `docs/listen-together.md` 新增 §13.3；`docs/listen-together-tech.md` §3.5 常量（`FOLLOW_RETRY_MS / FOLLOW_RETRY_MAX`）与 §4.3 动作映射补试听片段兜底 / 失败重试；`docs/api.md` 的 `preview.play` 返回补 `trial / trialEndMs`；`todo list.md` 归档新增本轮条目。

## 2026-12-19 — 一起听：聊天消息对端可见（SDK 业务扩展）/ 同步提速与对面切歌 / 同步对面歌单并预缓存

### 修复
- **SDK 聊天消息对端官方 App 看不到**：现象——日志 `11:57:15 已发送：hello~（via sdk）`，对端官方 App 聊天面板无显示（对端 SDK 连接能收到文本）。原因（第三轮探针 + 用户实测）：官方 HTTP `chatroom/send` 落库消息带 `custom = { serverExt:{gender,avatarUrl,nickname,msgId,userId}, appName:'music', clientExt:{bizType:'listenTogether', ltType, roomId, clientMsgId}, clientInfo, msgTag }`，官方 App 只渲染带 `appName:'music'` + `clientExt.bizType:'listenTogether'` 的聊天室消息，裸文本被过滤。修法（`lib/listen-together-im.js`）：新增导出纯函数 `buildChatExt(o)`（数字型 `userId / msgId` 转 number，`ltType` 仅 `MULTI_MATCH_SONG` 否则 `FRIEND`）；新增导出 `defaultFetchProfile(netease, uid)` 调 `user_detail` 取 `profile.{userId,nickname,avatarUrl,gender}`（非数字 uid / 无 netease / 无 profile 返回 null）；构造注入 `fetchProfile`（默认 `defaultFetchProfile(this.deps.netease, uid)`）与 `_profile` 缓存；`_ensureProfile(accId)` 取一次缓存、失败回退 `{ userId: accId, nickname: this._nickname, avatarUrl:'', gender:0 }` 不抛错；`connect()` 在取凭证后 `await _ensureProfile()`，`_connectSdk` 的 `chatroomNick / chatroomAvatar` 用真实资料（兜底 `this._nickname` / `' '`）；`send()` 的 SDK 分支生成 `clientMsgId = lt-<ts>-<rand>`，`buildChatExt(...)` 作为 `_sdkSend(inst, trimmed, { ext })` 的 `custom` 字段（`_sdkSend` 把 `opts.ext` 塞进 `sendText({ text, custom, done })`），成功返回 `{ ok:true, via:'sdk', text, at, clientMsgId }`；`close()` 清 `_profile`。实测：HTTP 发送（A）与 SDK 带 `custom` 发送（B）官方端均可见（用户确认「能看到AB」），纯文本 C 不可见。
- **同步太慢**：现象——`11:58:40 跟随 PAUSE @6s`、`11:59:08 跟随 PAUSE @102s`、`11:59:10 跟随 PLAY @103s`，对方暂停 / 续播后本机要等数秒到几十秒。修法：① `pollMs` 默认 2000 → 1000（`lib/config.js`、`_pollMs()` 兜底、`data/config.json`）、`progressMs` 默认 15000 → 5000（`PROGRESS_DEFAULT_MS`、`lib/config.js`、`data/config.json`）；② `_bindIm` 的 `play-event` 回调新增 `_onImPlayEvent(ev)`：有 `commandType` / 双人房在房 / `serverSeq > 0` / 数字发送者时 `_applyRemote({ ...ev, userId: sender })`，无 `serverSeq` 的仍交给轮询按指纹去重；③ `_applyRemote` 的 `PROGRESS` 分支从「只记录」改为纠偏（同曲才处理：对方在播本机暂停 → `seek + resume`，对方暂停本机在播 → `pause`，都在播且 `|positionMs - progress| > PROGRESS_DRIFT_MS(8000)` → `seek`，否则只记录），日志「跟随房间指令 PROGRESS（纠偏暂停/续播/进度）」；④ `_playRemoteSong` 起播后若目标曲在本机队列里，`queue.focus(index)` 对齐队列指针（不重新起播）。
- **对面切不了歌**：现象——`data/listen-together.json` 的 `lastAppliedSig` 出现 `NEXT|16431880|0|PLAY`，本机不跟随。原因：`_applyRemote` 只认 `GOTO/PLAY/PAUSE/SEEK/PROGRESS`，官方 App 切歌发的 `NEXT / PREVIOUS` 被直接丢弃。修法：`REMOTE_TYPES = [...'NEXT', 'PREVIOUS']`、`REMOTE_ALIASES = { PLAYING:'PLAY', PREV:'PREVIOUS', SKIP_NEXT:'NEXT', SKIP_PREVIOUS:'PREVIOUS' }`；新增 `_resolveRemoteSwitchTarget(commandType, targetSongId, fromSongId)`（指令自带数字 `targetSongId` 优先；否则房间 `displayList` 非空优先，空则本机队列 `_queueIds`，按 `fromSongId` 找下一首 / 上一首，首尾环绕；列表空返回 `''`）；`NEXT / PREVIOUS` 找不到目标只 warn 返回 false，找到则 `effProgress = 0` 从头播放。

### 新增
- **同步对面歌单并预缓存**：
  - `lib/listen-together.js` 新增 `syncRoomPlaylist(params = {})`：校验（无房 `ELT_NO_ROOM` / 失效 `ELT_EXPIRED` / 关闭 `ELT_DISABLED` / 多人房 `ELT_MULTI_UNSUPPORTED` / 队列无 `clear`+`add` 时 `ELT_NO_QUEUE`）→ `listentogether_sync_playlist_get`（抛错 `ELT_API`、非 200 时 301/302 → `ELT_LOGIN` 否则 `ELT_API`、等待期间换房 `ELT_STALE`）→ `parseRoomPlaylist` + `_applyRoomPlaylist` → 取 `pl.displayList` 非空优先否则 `roomPlaylist.displayList`，过滤纯数字去重（空 → `ELT_EMPTY_PLAYLIST`）→ `netease.songDetail(ids)` 回填（抛错 / 全空 → `ELT_API`，再次校验换房 `ELT_STALE`）→ 房间 `playMode` 映射本机模式（`RANDOM → shuffle`，其余 `sequence`）→ `queue.clear()` + `queue.add(songs, { dedupe:true })` + 模式不同时 `queue.setMode()` → 当前播放曲在列表里 `queue.focus(index)` 否则 `0` → `_syncQueueBaseline(queue.snapshot())`；后台预缓存（`params.precache !== false` 且 `preview.precacheSongs` 存在时 `Promise.resolve().then(() => preview.precacheSongs(songs.slice(0, limit)))`，`limit` 取 `1..songs.length`），完成写 `lastPrecacheAt / lastPrecache`、`_emitState()`、日志「房间歌单预缓存完成：成功 X · 跳过 Y · 失败 Z」；返回 `{ ok:true, data:{ roomId, count, displayList, playMode, mode, index, songs:[{id,name}], precache:{ started, total } } }`。构造新增 `lastPrecacheAt / lastPrecache`，`_expire` 重置，`snapshot()` 输出。
  - `lib/listen-together.js` 的 `parseRoomPlaylist` 的 `ids()` 增加去重（`a.indexOf(x) === i`）。
  - `lib/preview.js` 新增 `async precacheSongs(songs, opts = {})`：过滤有 id 的歌；`cfg.cache.audio === false` → `{ ...out, ok:false, skipped:true, reason:'cache-off' }`；`quality = opts.quality || cfg.preview.quality || 'exhigh'`；逐首：`audioCache.has(song)` → skipped `'cached'`、`store.find` 已有文件 → skipped `'local'`、bvid 在 biliLibrary → skipped `'local'`、`_prefetching.has(key)` → skipped `'inflight'`，否则加入 `_prefetching`，B 站走 `bili.videoInfo / playUrl`，其余 `resolveUrl(song, source, quality)`，`audioCache.saveFromUrl(song, { level, url, headers, ext: resolved.ext || guessExt(...), delayMs:0 })`，成功 `cached++`、失败 `failed++` 只 debug；返回 `{ ok, total, cached, skipped, failed, items:[{ id, name, status }] }`。
  - 入口：`ops/listen-together/ops.js` 新增 `lt.playlist.sync`（`precache` 布尔、`limit` 整数 1~200）；`transport/http/listen-together.js` 新增 `POST /api/listen-together/playlist/sync`；`lib/cli/listen-together.js` 新增 `syncpl` 及别名 `sync-playlist / syncplaylist / pull / 同步歌单 / 同步列表 / 同步对面歌单 / 同步对面列表`（`--precache` 用 `TRUE_RE`、`--limit` 透传）与 `renderPlaylistSync(data)`；`lib/cli/catalog.js` 帮助组 / 命令文档 / 补全元数据加入 `syncpl`；`public/index.html` 的 `#ltPushRow` 加「同步对面歌单」按钮 `#ltSyncPlaylist`；`public/app.js` 新增 `ltSyncPlaylist()`（`POST /api/listen-together/playlist/sync`，成功 toast `已同步对面歌单：N 首[，后台预缓存中]`）并绑定。
  - 配置默认值：`lib/config.js` 的 `listenTogether.pollMs` 2000 → 1000、`progressMs` 15000 → 5000；`data/config.json` 同步为 `pollMs: 1000`、`progressMs: 5000`。

### 测试
- `tests/unit/listen-together.test.js`：更新 2 条 PROGRESS 默认值用例（15000 → 5000）并新增 9 条：常量与默认值、`_resolveRemoteSwitchTarget`（带 target 优先 / 列表环绕 / 回退本机队列 / 无列表空串）、`_applyRemote` 的 `NEXT / PREVIOUS` 切歌与 `queue.focus`、别名 `SKIP_NEXT / PREV / PLAYING` 与无目标 warn、`PROGRESS` 纠偏各分支、`_onImPlayEvent`（带 seq 实时跟随 / 无 seq / 多人房 / 非数字发送者 / 自身回显 / 未进房）、`syncRoomPlaylist` 正常路径与 `lastPrecache`、`limit` / `precache=false` / 无 `precacheSongs`、错误分支（无房 / 失效 / 关闭 / 多人房 / 无队列 / 接口抛错 / 301 / 500 / 空列表 / 详情全空 / 换房 stale）。
- `tests/unit/listen-together-im.test.js`：新增 4 条（`buildChatExt` 形状与数字转换、`defaultFetchProfile` 两种 profile 形状与边界、SDK `sendText` 带 `custom` + 真实资料建连 `chatroomNick / chatroomAvatar` + 资料只取一次缓存、资料失败兜底与未注入 `fetchProfile` 兼容）；`makeFakeSdk` 记录 `sendTextArgs` 与 `custom`，`makeIm` 支持注入 `fetchProfile / netease`；修复「连接超时」用例让后续 14 条从 `cancelledByParent` 恢复执行（共 43 条全过）。
- `tests/unit/cli-listen-together.test.js`：新增 `syncpl` 解析（别名 / `precache` / `limit`）与 `renderPlaylistSync` 渲染、catalog 的 `syncpl` 断言，分发用例补 `/lt syncpl --precache=false --limit=5` 与 `/lt 同步对面歌单`。
- `tests/contract/api.test.js`：state 快照补 `lastPrecacheAt / lastPrecache` 断言；新增 `POST /api/listen-together/playlist/sync` 契约（未进房 `ELT_NO_ROOM`、`limit` 超界 / 非整数 `EINVAL`、`/api/ops` 含 `lt.playlist.sync` 及参数边界）；ops 清单加入 `lt.playlist.sync`。
- 验证：`npm run test:unit` 232 pass / 0 fail / 0 cancelled；`PORT=0 npm run test:contract` 21/21（本机 8088 被既存服务占用）；`npm test` 语法与程序化入口 OK；`npm run docs:ops` 重新生成（170 个操作）且 `docs:ops:check` 通过。

### 文档
- `docs/listen-together.md`：§7.3 配置默认值（pollMs 1000 / progressMs 5000）、§7.4 新增 `lt.push / lt.playlist.sync` 与 HTTP 路由、§7.5 轮询间隔 / 远端指令（NEXT·PREVIOUS / PROGRESS 纠偏 / IM 实时事件）/ 成员刷新周期 / PROGRESS 默认 5000、§7.6 与 §7.8、§12.1 依赖 `fetchProfile`、§12.3 SDK 发送带 `custom`、§12.6 聊天可见性探针结论、新增 §13.2「同步慢 / 对面切不了歌 / 同步对面歌单并预缓存」。
- `docs/listen-together-tech.md`：§3.3 快照字段、§3.5 常量（`REMOTE_TYPES / REMOTE_ALIASES / PROGRESS_DEFAULT_MS=5000 / PROGRESS_DRIFT_MS=8000`）、§4.2 轮询与 IM 实时事件、§4.3 动作映射、§4.4 进度上报与 `syncRoomPlaylist`、§6.1 资料与 `custom`、§6.3 聊天接口、§8 配置默认值、§9.1 路由、§10 CLI `syncpl` 与补全、§11 前端按钮、§12 错误码（`ELT_NO_QUEUE / ELT_EMPTY_PLAYLIST / ELT_STALE`）、§14 测试与实测。
- `docs/api.md`：§13 ops 清单、state 字段、`playlist/sync` 路由行、`chat/send` 的 `custom` 说明、PROGRESS 默认值 / 远端指令跟随 / 同步歌单说明（ops 表由 `docs:ops` 自动更新）。
- `docs/config.md`：`listenTogether` 默认值（pollMs 1000 / progressMs 5000）与 `progressMs` 说明。
- `todo list.md`：第 4 条②标注聊天可见性已由用户实测确认；已完成归档新增本轮条目。

## 2026-12-19 — 一起听：房间列表锚点 / 业务拒绝判定 / 新成员补推（修复对端不跟随、播别的歌）

### 修复
- **本机试听 / 切歌后对端不跟随、反而播与本地不同的歌**：现象——双人房本机试听切歌（`play/command/report` GOTO 返回 `result:true`），对端官方 App 仍播自己的歌 / 列表里的另一首；后续队列变化上报 REPLACE 后，对端还跳到 `randomList` 里的另一首歌。原因（结合 2026-12-19 11:26–11:31 实测日志与 `sync/playlist/get` 持久化 `lastAppliedSig` 反推）：① 自动 GOTO 的目标曲不在房间播放列表里（`_reportInitialList` 只在进房 / 首次播放报列表，`/play` 试听的歌未入队就不在列表），官方端只认列表里的歌，直接 GOTO 被忽略；② `sync/list/command/report` 走 NCM 模块 `listentogether_sync_list_command`，`anchorSongId` 硬编码 `''`、`anchorPosition` 硬编码 `-1`、`playMode` 未转发、`version` 只有 `[{ 自己, version }]`——官方端 / 服务端只能按 `displayList[0]` / `randomList[0]` 定位当前曲，列表一变就切到别的歌；③ 房主检测到好友加入没有补推当前播放（官方端约定房主发同曲 GOTO 让好友跟上当前歌曲与位置）；④ 上游 `code=200` 但 `data.result=false` 是业务拒绝（列表没写进房间 / 指令被拒），原实现只看 `code` 当成功并标记初始列表就绪。
  - 修法（`lib/listen-together.js`）：
    - 新增纯函数 `wirePlayModeOf(mode)`（`shuffle → RANDOM`，其余 `ORDER_LOOP`）、`isRejectedBody(body)`（`data.result === false || data.success === false`）、`parseRoomPlaylist(pl)`（宽松解析 `displayList{changed,result}` / `randomList` / `playMode` / `version[]` / `replace|replaced`）。
    - 新增状态 `roomPlaylist / _lastRoomListSig / _listInFlight / _knownPeerIds / _pushSoonTimer / _shuffleCache`（构造、`_enter`、`leave`、`_expire`、`_stopTimers` 同步重置）。
    - `_applyRoomPlaylist(pl)`：合并 `sync/playlist/get` 返回的房间列表与多方 version；`replace=true` 或非空列表才覆盖，空列表 + `replace=false` 不清已知列表；列表被对方改过时清空 `_lastRoomListSig`。
    - `_roomListPlan(songId, snapshot)`：队列网易云 id + 当前曲不在队列时补到最前；当前曲转到 `displayList` 首位并作为 `anchorSongId`（`anchorPosition=0`）；`randomList` 首位同为当前曲，同一组 id 复用 `_shuffleCache` 保持稳定顺序；`playMode` 映射协议枚举。
    - `reportList()` 重写为「校验 → 算方案（显式 `displayList` 保留原顺序，仅补锚点 / 模式）→ 指纹去重（相同 REPLACE 跳过、并发同指纹共用 `_listInFlight`）→ `_sendListReport()`」；`_sendListReport()` 走 `netease.callRaw('/api/listen/together/sync/list/command/report', { roomId, playlistParam: JSON.stringify(param), clientSeq }, { crypto:'eapi' })`，`playlistParam` 含 `commandType / version（多方：自己递增、他人从 roomPlaylist.versions 原样带回）/ anchorSongId / anchorPosition / randomList / displayList / playMode / clientSeq`；无 `callRaw` 的旧注入（单测 mock）退回 NCM 模块；`code!==200` 或 `isRejectedBody` 均按失败返回，不标记 `_initialListDone`；成功回写 `roomPlaylist` 与 `_lastRoomListSig`。
    - `_reportPlay()` 同样识别 `isRejectedBody`，非 PROGRESS 指令成功时记一条 info 日志（上报 GOTO/PLAY/PAUSE/SEEK 歌曲与进度，便于排查）。
    - `_onPreviewState` 切歌分支：`_roomListNeedsSync(songId)`（房间无列表 / 列表不含当前曲 / 播放模式不一致）为真时先 `reportList('REPLACE', { songId })` 成功后再 `_reportPlay('GOTO')`；已在列表里则直接 GOTO；`formerSongId` 取上一首，没有上一首时用当前曲（同曲 GOTO）。
    - `_reportInitialList` 改用 `_roomListPlan(local.songId)` 交给 `reportList('REPLACE', { songId, force })`（不再手拼 `displayList/randomList`），并发由 `_listInFlight` 合并。
    - `pushLocalPlayback()` 委托 `_pushHostState('manual', params)`：强制 REPLACE（含当前曲并锚定）→ 同曲 GOTO（`formerSongId === targetSongId`）→ 心跳；`data.list` 新增 `anchorSongId / anchorPosition / playMode`。
    - 新成员补推：`_noteMembersJoined(users)`（`_applyNeteaseStatus` 的 `applyUsers` 里调用）与 `_notePeerSeen(cmd)`（`_poll` 拿到指令后调用；对方只报 `PROGRESS` 时视为对方在自己播，补推一次）→ `_pushHostStateSoon(reason)` 250ms 防抖 → `_pushHostState('peer-join' | 'peer-seen')`；仅房主 / 双人房 / `enabled && autoReport` / 本机有网易云歌曲在播；自动补推不写 `lastPushAt / lastPushSongId`。
    - `_poll` 每次拿到 `sync/playlist/get` 先 `parseRoomPlaylist` + `_applyRoomPlaylist`，再 `_notePeerSeen(cmd)` 后 `_applyRemote(cmd)`。
    - `_processQueueChange` 改传 `{ snapshot: snap }` 由 `reportList` 统一算方案（锚点 / 旋转 / playMode）。

### 测试
- `tests/unit/listen-together.test.js`：更新「`_onPreviewState` 切歌」为「先补 REPLACE（当前曲在首位）再 GOTO」并断言顺序与 `formerSongId`；新增 7 条：raw eapi 载荷（`playMode / anchorSongId / anchorPosition / 多方 version / displayList 与 randomList 首位为当前曲 / 指纹去重`）、`reportList` 业务拒绝（raw 与旧模块两条路径、不标记初始列表就绪）、`_reportPlay` 业务拒绝、目标曲已在列表只发 GOTO、房主新成员加入与对方 PROGRESS 补推（含不覆盖 `lastPush*`）、`pushLocalPlayback` 队列不含当前曲时仍入列并锚定、`parseRoomPlaylist` 宽松解析与空列表不覆盖。
- 验证：`listen-together.test.js` 77/77；`npm test` 语法与程序化入口 OK；`npm run test:contract` 20/20；`npm run test:unit` 204 pass / 0 fail / 14 cancelled（`listen-together-im.test.js` 既有 cancelled，与本轮无关）。

### 文档
- `docs/listen-together.md` 新增 §13.1「对端不跟随 / 播别的歌：根因与修法」；`docs/listen-together-tech.md` 同步 §3.3 状态字段、§4.3 / §4.4 机制；`docs/api.md` 同步 push 返回的 `list` 新字段与行为说明。

## 2026-12-19 — 一起听：本机播放推送给对端（初始列表补报 + 手动推送 lt.push）

### 修复
- **双人房本地播放推给对端看不到切歌 / 播放状态（todo #5）**：现象——本机 `play/command/report` 返回 `result:true`，对端 `sync/playlist/get` 仍为 `{}`，看不到指令。原因——双账号实测（`docs/listen-together.md` §12.6）确认房间在没有任何 `sync/list/command/report` 前 `sync/playlist/get` 对双方都返回 `{}`；原实现只在本机播放变化（`_onPreviewState`）报指令、队列变化（`onQueueChange`）报列表，进房 / 恢复 / 首次播放都没有主动建立列表上下文。修法——`lib/listen-together.js` 新增 `_reportInitialList(reason, opts)`：进房（`_enter`，`entry`）、恢复（`resumePersisted`，`resume`）、首次本机播放网易云曲（`_onPreviewState`，`play`）时主动 `reportList('REPLACE', { displayList: ids, randomList })`；队列为空用当前网易云 `songId` 兜底，无歌跳过等下次播放；一次进房默认只自动试一次，失败写 `initialListError` 不无限重试，`_initialListInFlight` 并发去重；`reportList()` 成功 `REPLACE` 也标记 `_initialListDone / _initialListAttempted / _initialListAt`（避免进房后队列变化已报、首次播放重复报）。受 `enabled && autoReport` 控制。
- **测试挂起**：`onQueueChange()` 的 400ms debounce timer 原来调用了 `unref()`，测试中 `await onQueueChange()` 在空闲进程里事件循环提前结束、timer 不执行、Promise 永远挂起（大量 `cancelledByParent`）。修法——删除 `unref()` 并注释原因。

### 新增
- **`pushLocalPlayback(params)`（`lib/listen-together.js`）**：手动把本机当前播放一次推给对端——先 `_reportInitialList('push', { force:true })` 强制补报 `REPLACE`（即使 `autoReport=false` 也能推），再 `_reportPlay('GOTO', { formerSongId:'', targetSongId, progress, playStatus })`，最后 `_heartbeatSoon()`。`songId` 留空取本机 `_localSnapshot().songId`，非纯数字 → `ELT_NOT_NETEASE`；多人房 → `ELT_MULTI_UNSUPPORTED`；等待期间房间变化 → `ELT_STALE`。成功写 `lastPushAt / lastPushSongId`、`_emitState()`，返回 `data:{ songId, name, playStatus, progress, list:{ commandType, displayList, randomList, version }, play:{ commandType, clientSeq }, at }`。
- **对外入口**：`ops/listen-together/ops.js` 新增 `lt.push`（schema `songId / progress / playStatus(enum PLAY,PAUSE)`）；`transport/http/listen-together.js` 新增 `POST /api/listen-together/push`；`lib/cli/listen-together.js` 新增 `/lt push`（别名「推送」「推给对面」）解析与 `renderPush`；`lib/cli/catalog.js` 帮助组 / 参数卡 / 补全元数据；`public/index.html` 的 `#ltPushRow / #ltPush`（仅双人房显示）与 `public/app.js` 的 `ltPush()`（成功 toast 歌名与播放态）。

### 变更
- `snapshot()` 新增 `initialListReported / initialListAt / initialListError / lastPushAt / lastPushSongId`，进房 / 离房 / 失效时重置；`leave()` / `_expire()` 同步清理。

### 测试
- `tests/unit/listen-together.test.js`：进房 / 队列空兜底 / 首次播放 / 恢复后补报初始列表；手动推送强制 `REPLACE`+`GOTO`（带进度 / 播放态，`autoReport=false` 也能推）；无房间 / 多人房 / 非网易云 / `enabled=false` 错误码。`tests/unit/cli-listen-together.test.js`：`/lt push` 解析（含别名）、`renderPush` 渲染、catalog 元数据、分发链路。`tests/contract/api.test.js`：`POST /api/listen-together/push` 契约（未进房 `ELT_NO_ROOM` / 参数 `EINVAL`）、state 快照新字段、ops 列表 `lt.push` 及 schema。
- 验证：`test:unit` 197 pass / 0 fail / 14 cancelled（IM 测试既有现象，单独跑同样 cancelled，与本轮无关）；单文件 `listen-together.test.js` 70/70、`cli-listen-together.test.js` 5/5；`PORT=0 test:contract` 19/19；`docs:ops` 重生成（169 操作）+ `docs:ops:check` 一致。

### 文档
- `docs/listen-together.md` 新增 §13「本机播放推送给对端」（原 §13 参考来源顺延 §14）；`docs/listen-together-tech.md` 补 §3.3 快照字段、§4.4 初始列表补报与手动推送、§9.1 路由、§10 CLI、§11 前端、§10 补全；`docs/api.md` 补 ops 名列表、state 字段、push 路由行、初始列表与推送约定；`docs/ops.md` / `docs/ops-cli.md` 由 `npm run docs:ops` 重生成；`todo list.md` 第 5 条完成归档。

## 2026-12-19 — 一起听：IM 降级自动重试与双账号实测修复（列表参数 / 失败语义 / SDK 消息 / 邀请卡解包）

### 修复
- **todo #4 IM 降级后自动重试 SDK**：`lib/listen-together-im.js` 的 `fallback()` 在设置 `state='fallback'/mode='http'` 并启动多人房历史轮询后调用 `_scheduleReconnect(gen)`。`_reconnectAttemptNow(gen)` 复用既有退避（1s→2s→5s→10s→30s→60s 封顶）重取 IM 凭证、重载 SDK、`_resolveAddrs`（凭证地址→LBS 回退）并 `_connectSdk`；失败时保持 `fallback`（不再改写成 `reconnecting`）、`_reconnectAttempt` 递增并续排下一次；连上后既有 `onConnect/_onSdkConnectAgain` 恢复 `connected/sdk`、清零 `attempt`、停止历史轮询。`connect()` 同目标早退 `already` 时若 `fallback` 且无重试定时器也补排一次；成功路径始终经 `_generation` / `_target` 校验，切房（`close('switch')`）或 `close()` 后旧重试作废。`_historyHalted`（多人房历史轮询遇 `ELT_EXPIRED/ELT_LOGIN`）时 `_scheduleReconnect` / `_reconnectAttemptNow` 直接返回，并在置位时清掉重连定时器。顺带在 `_connectSdk` 未连上前失败（`onerror` / `ondrop` 且 `wasConnected=false`）时对实例 `disconnect()`，避免周期重试累积僵尸实例；重试失败分支 `_dropInst()` 释放实例。
  - 测试：`tests/unit/listen-together-im.test.js` 更新原「降级不会自动重连」用例为「降级自动重试：失败保持 fallback + attempt 递增，网络恢复自动 connected，close 后停止」；新增「预检不可用降级→恢复后改走 LBS 地址连上（期间 send 走 HTTP）」「切换房间后旧 generation 重试作废」「已连上后掉线重连持续失败保持 reconnecting」；保留原 ondisconnect 重连用例。
- **多人房待播 / 已播列表参数与解析（双账号实测发现）**：`lib/listen-together-multi.js`
  - `waitList` / `playedList` → `_songList(uri, opts, prefix, extra)`：请求体改为 `{ roomId, page: JSON.stringify({ size, cursor }) }`，`size` 缺省 20 夹 1~50，`playedList` 额外带 `sort: 2`（playEnd 倒序）；根因：裸参 / 旧 `{ roomId, cursor, size }` 上游返回 `code:400`。
  - `parseSongList`：分页优先读取真实 `data.page.{ cursor, more }`（兼容旧扁平 / `data.data` 字段）；`normalizeSongItem` 对 `artistName` 数组用 `' / '` 拼接（真实项为 `songInfo.{ resourceId, bizId, title, artistName[] }`）。
  - `multiError` 的上游文案纳入 `data.failedMsg`（真实拒绝字段名，非 `failedMessage`）。
  - `create` / `join` / `status`：快照没有 `permission` 时从 `data.multiRoomPermission` 回填（真实位于 `data` 顶层，非快照内）。
  - 同步更新 `lib/listen-together.js` `multiQueue` 的过时注释。
  - 测试：`tests/unit/listen-together-multi.test.js` 更新 wait/played 参数断言；新增真实列表响应分页与 `songInfo` 解析、`parseSongList` 真实 `page`、顶层权限回填、`failedMsg` 错误文案用例。
- **IM SDK 高阶消息形状**：`lib/listen-together-im.js` `normalizeImMessage` 新增对 `@yxim/nim-web-sdk` Chatroom `onmsgs` 真实回调形状的兼容：`type:'text'` → 取 `text`，`from` / `fromNick` / `time` / `idClient` 分别映射到 `sendUid` / `nickname` / `sendTime` / `msgId+clientMsgId`；`type:'notification'` 不回退成文本（按 unknown 丢弃）；custom 候选字段扩展为 `msg_attach_ / msg_body_ / attach / content / custom`，30005 成员变更与 20000 播放指令解析不变；非 notification/tip/robot 的其他高阶 `text` 兜底。根因：真实 `onmsgs` 不是云信底层 `msg_type_/msg_body_` 结构，原实现把双人房 SDK 互发文本全部归为 unknown 丢弃。测试：`tests/unit/listen-together-im.test.js` 补高阶 text / notification / custom(30005,20000) 归一与 `onmsgs` 分发断言。
- **真实 type 23 私信邀请卡嵌套包装**：`lib/listen-together-invite.js` 新增 `decodeEncodedOrpheus` 与 `unwrapOrpheusInvite`（递归 5 层、`url1/url2/url/target/link`、`&amp;` 归一、去重防环），`parseDeep` 先解包到含 `listenTogether` 的 orpheus 深链再走原 `buildInvite`（域名 / 房间 / 邀请人 / `isFLT` 校验不变，非邀请包装仍 `deep_link`）。根因：真实卡片链接在 `msg` JSON 的 `generalMsg.nativeUrl`：`orpheus://open?url1=<enc orpheus://open?url1=<enc orpheus://nm/multiListenTogether/joinRoom?roomId=…&inviterId=…>&url2=…>&url2=<enc st.music.163.com/app-upgrade…>>`，原实现只认平铺 `nativeUrl` 深链。测试：`tests/unit/listen-together-invite.test.js` 新增嵌套包装 classify 与 `generalMsg.nativeUrl` 提取 / 自己发送跳过用例；另用真实 B→A 历史（只读、凭证零输出）验证 `extractInvitesFromPrivateMessages` 能提取 1 条 `{ kind:'multi', roomId:46 位, inviterUid:发送者, source:'deep' }`，自己发的 A 侧跳过。

### 真实探针（todo #5，2026-12-19 双账号 A/B，隔离根 `NETEASE_APP_ROOT` + 临时复制 config/accounts，凭证零输出，房间用后即退，临时目录已清理）
- **双人房同步**：A `listentogether_room_create` → B `room_check joinable:true` → B `listentogether_accept` 200（双方 `status` 均含 2 名成员）；双端心跳 200。未上报任何列表前 `sync/playlist/get` 双方均 `{}`（A GOTO / A PAUSE / B SEEK / B PLAY 上报均 `result:true` 但轮询看不到）；先 `sync/list/command/report REPLACE` 后双方轮询返回 `{ playCommand, playlist, resourceType }`，`playCommand` 含 `commandType/playStatus/progress/targetSongId/formerSongId/userId/serverSeq(epoch ms)/clientSeq`，双方都能看到最新指令（含自己上报的回显 `serverSeq:0` 合成 PLAY）。结论：协议层切歌 / 暂停 / 进度同步生效；官方 App 跟随与「进房先报初始列表」分别记为 todo 第 4、5 条。
- **多人房列表**：A `multi/room/create { type:1, songId, groupIds:'[]', inviteUids:'[]', checkToken }` 200；心跳 200（`heartBeatDuration:30`）。`wait/song/list { roomId, page: JSON.stringify({ size:20, cursor:'' }) }` → 200，`data.{ roomTagList, songLists[], version, page:{ size:20, cursor:'20', more:false } }`；`played/song/list { roomId, sort:2, page: JSON.stringify({ size:20, cursor:'' }) }` → 200，同结构；旧 `{ roomId, cursor:'', size:20 }` → 400。`songLists[i]` 含 `songInfo.{ resourceId, resourceType, bizId, title, artistName[], coverUrl, upCnt, zanCnt, redAndCollectCnt, uped }` + `rcmdUid/userSubjectId/nickname/rcmdType/status/uped/liked/playing/playEnd/addTime/selfRcmd`。
- **多人房 `song/operate` 失败码 / 成功语义**：响应 `code:200, data.{ result, failedMsg, failedCode, roomSongInfo, userRelationId, operateSongId, operateSongBizId, nextAddSongDuration, successNoToast }`。`SWITCH(4)` 传下一首 songId+bizId → `failedCode:10006, failedMsg:"切换的是已播完的歌曲", result:false`；传当前曲 songId+bizId → `failedCode:0, result:true, failedMsg:"有足够多的人不想听，切歌成功！"`；`TOP(2)` 错 bizId → `10009"歌曲已经不在待播列表中啦"`；`REMOVE(7)` 错 / 非本人推荐 bizId → `10017"抱歉，只能删除自己添加的歌曲哦～"`；`REMOVE(7)` 自己 ADD 的 bizId → `failedCode:0, result:true`；`LIKE(3)` 错 bizId → `failedCode:0, result:true, failedMsg:"你觉得这首歌很好听！"`（不校验 bizId）；`ADD(1)` 有效歌 → `failedCode:0, result:true, failedMsg:"推荐成功，加入播放列表"`，`waitSongCount` 2→3，新歌进 `nextSongs[0]`。`multiRoomPermission` 为 `data` 顶层 `{ addSong:true, switchSong:true, topSong:true, specialOperate:false }`。
- **多人房聊天**：心跳后 A `chatroom/send`（`chatroomId` 从快照 `multiRoomInfoDTO.chatRoomId`，`clientExt.ltType:'MULTI_MATCH_SONG'`）→ `code:200, data.result:true, data.biz.bizCallbackExt.{ userId, nickname, avatarUrl, gender, msgId }`；`msg/history { roomId, direction:0, page: JSON.stringify({ size:50, cursor:'' }) }` → 200，`data.{ artistGroupOrpheus, records[], page:{ size:null, cursor:'<ms 时间戳>', more:true }, ... }`；本次 3 条 records：`msgType 1` 互动、`msgType 2` 推歌卡片（带 `resourceInfo`）、`msgType 0` 本条文本（可在历史中找回）；字段并集含 `sendUid/messageId/avatarUrl/nickname/sendTime/msgType/subType/imChatRoomMsgBody/onlyCanSeeUserIds/targetUids/roomId/resourceInfo/clientExt/serverExt/msgId/bizType/ltType...`，`onlyCanSeeUserIds` 本轮为 `null`（过滤仍未实现）。
- **双人房 IM SDK 双账号**：`ListenTogetherIM.connect` 在 A/B 两端均经 LBS `chatwl*` 回退连上（`connected/sdk`，约 2.3s）；A/B `sendText` 互发：对端 SDK `onmsgs` 收到 `type:'text', flow:'in', from/fromNick/time/text`，发送方自身 SDK 不回显；HTTP `chatroom/send`（A 身份，`ltType:'FRIEND'`）同时投递给 B 的 SDK（`flow:'in'`）和 A 自己的 SDK（`flow:'out', fromClientType:'Server'`）；`type:'notification'` 成员进出通知也走 `onmsgs`（`attach.type:'memberEnter'` 等）。含 `http` 字样的测试文案触发 407，换普通中文文案 200。
- **私信结构**：`msg_private { offset:0, limit:20 }` → `{ msgs[], code, more, newMsgCount }`，条目 `{ user:{ id, fromUserId, toUserId, msgCount, newMsgCount, lastMsgTime, lastMsg }, fromUser, toUser, noticeAccountFlag, noticeAccount, lastMsg, lastMsgTime, newMsgCount, lastMsgUserId, msgSenderType, lastMsgId }`；`msg_private_history { uid, limit:30, before:0 }` → `{ code, isArtist, isSubed, hint, more, msgs[] }`，条目 `{ fromUser, toUser, realFromUser, msg, tipsInfo, refPrivateMsgData, id, time, batchId }`；`msg` 为 JSON 字符串，真实观察到的 `type`：2（专辑/新歌卡 `{ msg, album, newPub, type }`）、6（文本 `{ msg, type, title }`）、12（`{ msg, promotionUrl, title, type }`）、23（邀请/通用卡 `{ msg, pushMsg, resType, invokeOperationMap, type, generalMsg, traceInfo, extraDataMap, nonFansMessage, ... }`）。多人邀请卡 `generalMsg.nativeUrl` 解包后的最深链接同时带 `roomId` + `inviterId`。
- **多人房双账号加入受阻**：A/B 各自 `multi/room/create` 成功、`landing/info/get` 为 `AVAILABLE`、`inviteUids:[B]` 也试过，但 A 房 B ack 与 B 房 A ack（`inviterUid` 用对方 uid 或 `'0'`）全部 `code:400, msg:"暂时无法使用一起听功能"`（`data/failData/debugInfo` 均为空）；原因未知，已记入 todo 第 4 条交官方 App 流程复核。
- 探针预算：只读 `msg_private*` 与写操作均在隔离根执行，所有创建的房间均 `exit` / `end` 成功，`multi/match/status/get` 复查无活动房间。

### 验证
- `npm run test:unit` → 206 项全部通过（0 fail）；`PORT=0 npm run test:contract` → 19 项全部通过（0 fail）。

## 2026-12-19 — 修复：一起听合并验收 P1/P3/P4 缺陷与多人房历史记录解析（P2）

### 修复
- **P1 重启恢复双人房后聊天发送不可用**：`lib/listen-together.js` `resumePersisted()` 双人分支在 `_ensureTimers()` 之后补 `_startImForRoom()`（此前只有 `_enter` / `_resumeMulti` 会建桥），并新增 `_disabledResult()` 供 P3-2 使用；`chatSend` 每次从当前房间派生 `target = { kind, roomId, chatroomId }` 传给 `im.send(text, target)`。`lib/listen-together-im.js` 新增 `normalizeSendTarget(target)`（`{ kind, roomId, chatroomId | chatRoomId }`，缺必填项返回 null）；`send(text, target)` 目标取 `normalizeSendTarget(target) || this._target`，仅当两者都无时抛 `ELT_IM_NOT_CONNECTED`；SDK 发送仅在已连接且连接目标与本次发送目标完全一致时尝试，否则直接走 HTTP；`im=false` 仍最先返回 `ELT_IM_DISABLED` 且不发请求。已确认 `connect()` 在首次 `await` 前同步写入 `_target`，失败进入 `fallback` 时保留。
- **P2 多人房 `msg/history` 真实记录解析**：`lib/listen-together-im.js` 新增 `extractHistoryText(body)`（`text / msg / content / mainStateText` → `msgRichText.contentTextList[].text` 拼接 → `emoji.emojiName|name` → `[名称]` → 嵌套 `msgBody` 有界递归）；重写 `normalizeHistoryRecord(rec)`：优先处理云信原始消息体（`normalizeImMessage`）但 `kind:'text'` 且文本为空时不提前返回，继续按真实历史形状提取顶层 `sendUid / nickname / sendTime / msgType / msgId / clientMsgId` 与 `imChatRoomMsgBody`；仅 `msgType === 0` 且文本非空输出；保留旧扁平结构（`fromUserId / fromNick / content / time`）兼容。`parseHistoryResponse(body)` 支持真实外层 `{ code, data:{ records[], page:{ cursor, more, size } } }`，扁平 `cursor / hasMore / more` 优先于 `page`，按 `sendTime` 升序，返回 `{ messages, cursor, hasMore, total }`。
- **P3-1 `invite/contacts` 闸门与安全文案**：`ops/listen-together/ops.js` 新增 `safeErrText(e)`（`null → 未知错误`；字符串取非空；对象取 `message / msg / code`，都没有回退「未知错误」）；`scanRecentContacts` 在 `netease.loginStatus` / `msg_private` 之前补 `snap.enabled === false → ELT_DISABLED` 闸门；`scanPrivateInvites` 与 `scanRecentContacts` 的 `loginStatus` / `msg_private` / `msg_private_history` catch 全部改用 `safeErrText`。
- **P3-2 `enabled=false` 错误码统一**：`lib/listen-together.js` 新增 `_disabledResult()`，`multiStatus` / `multiQueue` / `multiOperate` / `chatSend` / `chatHistory` / `inviteSend` 入口先判 `enabled !== true` 返回 `ELT_DISABLED`（`enabled=true` 时保持原有 `im` → `multi` → 房间状态 / uid 校验顺序与语义）。参数 schema 校验（`EINVAL`）由 `ops/registry.js` 在进入 handler 之前完成，仍最先生效。
- **P4 配置布尔归一**：`ops/config/set.js` 新增 `normalizeBoolFlag(v)`（boolean 原样；number `NaN → undefined`、其余 `!== 0`；string 去空白小写后 `'' / false / 0 / no / off → false`、`true / 1 / yes / on → true`；其余非法值返回 `undefined`），`normalizeListenTogetherPatch` 对 `enabled / compensateProgress / autoReport / persistRoom / im / multi` 改用该函数，非法值忽略不写入。

### 测试
- `tests/unit/listen-together-im.test.js`：真实 `records[i]` 形状（脱敏占位 fixture）解析、`msgRichText` / `emoji` / `mainStateText` / 非 0 `msgType` 过滤 / 空文本丢弃、`parseHistoryResponse` 真实外层与 `page.{cursor, more}` 分页、`normalizeSendTarget`、`send(text, target)` HTTP 兜底与 `ELT_IM_NOT_CONNECTED` / `ELT_IM_DISABLED`。
- `tests/unit/listen-together-chat.test.js`：`resumePersisted` 恢复双人房后建桥（`kind=friend`）且 `chatSend` 传当前房间 target；真实 IM 桥凭证失败降级后 `chatSend` 经 HTTP 兜底成功（含 `_target` 被 `close()` 清空后仍用房间 target）；`enabled=false` 时 6 个方法 + 6 个 op 统一 `ELT_DISABLED` 且不发请求（并验证 `im/multi=false` 的优先级与 `enabled=true` 下 `ELT_IM_DISABLED / ELT_MULTI_DISABLED / EINVAL / ELT_NO_ROOM`）；`lt.invite.contacts` 未启用不发请求 + 无 `message` 拒绝对象文案无 `undefined`。
- `tests/unit/listen-together-invite.test.js`：`lt.invite.contacts` 未启用 `ELT_DISABLED`（不调 `loginStatus` / `msg_private`）、只返回 uid + 昵称且不回传私信内容、`loginStatus / msg_private / msg_private_history` 拒绝 `{}` 或 `{code}` 时文案 / warning 不含 `undefined`。
- `tests/unit/listen-together.test.js`：`normalizeListenTogetherPatch` 布尔语义归一（字符串 / 数字 / 非法值忽略 / 原样布尔）。
- `tests/contract/api.test.js`：更新「未启用」路由期望为 `ELT_DISABLED`（含 `invite/contacts`）；配置用例先验证 `enabled=false` 优先、再启用后验证 `im/multi=false`、字符串布尔 P4、非法值忽略并还原默认；新增「`enabled=true` 未进房」用例验证 `ELT_NO_ROOM` / `EINVAL` 闸门顺序。

### 探针（P2，隔离根 `NETEASE_APP_ROOT`，凭证零输出，房间用后即退）
- 隔离根临时复制真实 `data/config.json` + `data/accounts.json`，active 账号建房 → `multi/room/create` 快照键已确认（`roomId` 46 位字母数字 / `chatRoomId` 11 位数字）；`chatroom/send` 建房后立即调用返回上游 HTTP 400（NCMAPI 包装为 `status:502, code:502`），未拿到成功发送后的 `records[i]`；`msg/history` 外层 `code / data / message`，`data` 含 `records[]` 与 `page:{ cursor, more, size }`，本轮 `records` 为空数组。真实请求 6 + 7 = 13 次（超出 ≤12 预算 1 次后停止）；`multi/match/exit` 退出并确认 `multi/match/status/get` 无活动房间，隔离临时目录已删除。
- `records[i]` 真实形状改由两个独立可用第三方实现（Ianarua 聊天实现、folium 多人房文档）确认并用脱敏 fixture 单测；`onlyCanSeeUserIds` 可见性过滤 / 跨房间过滤未实现（列入风险）。

### 验证
- `npm run test:unit` → 198 项全部通过（0 fail）。
- `PORT=0 npm run test:contract` → 19 项全部通过（0 fail）；直接 `npm run test:contract` 因本机 8088 被既存进程（`node cli\index.js --port=8088`，PID 14292，非本次改动、未触碰）占用而无法绑定，属环境冲突，非代码回归。
- `npm test` → 语法检查与程序化入口 `OK`；`npm run docs:ops:check` → 与 ops 注册表一致。

## 2026-12-19 — 文档：整理 todo list.md（核对状态、去重、按优先级重排）

### 操作
- 逐条核对 `todo list.md` 原 73 条与当前代码：`lib/task-store.js` / `lib/net.js` Range 续传（F2）、`lib/downloader.js` `maxKbps` 限速（F1）、`tools/doctor.js` 检查项、`server.js` `warmup` / `importFromDisk` / `relabelLibrary` 调用点、`lib/netease.js:1` 急切 require、`/api/health` 字段、`package.json` `engines` 与版本、`docs/` 各文件体积、`tools/` 脚本清单，以及 `lib/dynamic-cover.js` 的 `versionsOf()` / `amllVersions()`。
- 重写 `todo list.md`：只保留未完成项并按优先级分组（P1 安全与数据、P1 功能缺陷、P1 一起听遗留、P2 功能、P3 性能与工程、暂缓 / 不做、已核对无需保留），未完成项连续编号（1–20）、不带勾选框；已完成条目按日期压缩成归档段落，原编号保留在括号中。

### 状态变更
- 勾掉：原 #34 任务持久化 + 断点续传、原 #42 下载限速（均为 2026-12-18 CHANGELOG 已交付）。
- 删除 / 归档：原 #69（竞品调研报告已同步）、原 #70（前置说明非待办）、原 #73（过期，F1/F2/F5/F7/F8/F9 已落地）。
- 合并：#45 + #50（音乐库管理含 M3U/PLS 导出）、#55 + #72（doctor 内存基线）、#52 + #53（启动重活延后）。
- 确认未修：原 #68 即原 #24——`dynamicCover.both=false` 时 `amllVersions()` 仅凭 `active !== 'spotify'` 判断，Spotify 来源的主文件会被当作 `apple` 返回。
- 新增：一起听 IM 桥在 `fallback` 状态下 `connect()` 早退 `{ already: true }`、不会自动重试 SDK；一起听双账号实测 5 项清单。

## 2026-12-19 — 修复：一起听 IM 长连接地址不可达时回退 LBS 地址

### 现象与根因
- 现象：`/lt im` 显示 `state=fallback / mode=http / SDK 未连通`，`lastError=聊天室长连接地址 TLS 不可达，已降级为 HTTP 兜底`。
- 排查：`@yxim/nim-web-sdk` 已安装且 `defaultLoadSdk()` 加载正常；当前房间 `token-and-chatroom-addr/get` 返回的 `addr[]` 为 `link2-20.yunxinfw.com:443`、`link2-22.yunxinfw.com:9092`、`link16-bgp.yunxinfw.com:9092`、`link2-19.yunxinfw.com:9092`，本机对这些地址 `tls.connect` 全部 `ECONNRESET`；LBS 公开配置 `https://lbs.netease.im/lbs/webconf.jsp?appkey=3a6a3e48f6854dfa4e4464f3bdaec3b4` 返回的 `chatwl02.yunxinfw.com:443` / `chatwl01.yunxinfw.com:443` / `weblink*.yunxinfw.com:443` / `weblink-bgp.netease.im:443` 均可正常 TLS 握手（证书校验通过），且 `Chatroom.getInstance({ chatroomAddresses: ['chatwl02.yunxinfw.com:443', ...] })` 实测 `onconnect` 成功。
- 根因：原实现仅在 `creds.addr` 为空时跳过预检并把空地址交给 SDK；文档写的「为空时兜底 LBS」实际未实现，`addr[]` 非空但全部不可达时直接 `ELT_IM_UNREACHABLE` 降级，从不尝试 LBS 地址。

### 修复
- `lib/listen-together-im.js`：
  - 新增 `LBS_URI`（按 `NIM_APP_KEY` 拼 LBS webconf 地址）、`parseLbsAddrs(body)`（解析 `common.link` / `common['link.default']`，经 `orderAddrs` 过滤非法项、`chatwl*` 优先并去重；坏 JSON / 非对象返回 `[]`）、`defaultFetchLbsAddrs({ timeoutMs })`（https.get + 超时，任何失败 resolve `[]`，绝不抛出）。
  - `ListenTogetherIM` 构造函数新增可注入依赖 `fetchLbs`（默认 `defaultFetchLbsAddrs`）。
  - 新增 `_resolveAddrs(gen, tokenAddrs)`：先对凭证 `addr[]` 预检；通过 → `{ addrs, source:'token', failed:false }`；否则拉 LBS（`_fetchLbs`）排除与凭证重复后预检，通过 → `{ addrs, source:'lbs', failed:false }`；有候选但均不可达 → `failed:true`；无任何候选 → `addrs:[]` 交 SDK 自行解析；每个 await 后校验代际，房间切换 / 关闭返回 `null`。
  - `connect()` 步骤 3 与 `_reconnectAttemptNow()` 统一改用 `_resolveAddrs()`；`source==='lbs'` 时记一条 info 日志（只记来源，不记凭证）；`failed` 才返回 `ELT_IM_UNREACHABLE`。
- `lib/cli/listen-together.js`：`renderImStatus` 的 SDK 行文案改为 `已连通（SDK 可用）` / `未连通（SDK 已加载但尚未连上，仅 HTTP 兜底）`。

### 测试
- `tests/unit/listen-together-im.test.js`：`makeIm` 默认注入 `fetchLbs: async () => []` 保持离线单测；导入 `parseLbsAddrs` / `defaultFetchLbsAddrs`；新增 3 项用例：
  - `parseLbsAddrs` 清洗 / `chatwl` 优先 / 去重 / 非法输入；
  - 凭证 `link*` 预检失败 → 回退 LBS `chatwl*` 并连上 SDK（断言两次预检、SDK `chatroomAddresses` 为 LBS 地址、`state=connected/mode=sdk`、status 无 token）；
  - 凭证地址可达时不请求 LBS；凭证与 LBS 都不可达 → `ELT_IM_UNREACHABLE` 且 LBS 只请求一次、不调 `getInstance`。
- `tests/unit/cli-listen-together.test.js`：更新 IM 状态渲染文案断言。

### 文档
- `docs/listen-together.md` §12.1：地址条目改为实际逻辑（凭证 `addr[]` 预检失败或为空 → LBS 回退，连接与重连均生效；两处都不可达才降级）；§12.6 追加「2026-12-19 补测（LBS 回退修正）」探针记录。
- `docs/listen-together-tech.md` §6.1 地址条目与 §15「聊天一直是 fallback」排错项同步。

### 验证
- `node --test tests/unit/listen-together-im.test.js tests/unit/cli-listen-together.test.js`：36 项全通过。
- `npm run test:unit`：186 项全通过。
- 真实连接冒烟（用当前房间的 `roomId/chatRoomId` 构造 `ListenTogetherIM` 走默认依赖）：`CONNECT_RESULT {"ok":true,"fallback":false,"state":"connected","mode":"sdk","connected":true,"available":true,"lastError":""}`，随后 `close()`；凭证未打印。
- `node tools/doctor.js`：问题 0 项、警告 0 项。
- 注意：运行中的旧进程仍是旧代码，需要重启 CLI（或 `/restart`）后重新恢复 / 进入房间才会用 LBS 地址建立长连接。

## 2026-12-19 — CLI 新增一起听全套命令 + 一起听功能技术文档

### 新增
- `lib/cli/commands.js`：新增 `'listen-together'` 命令处理函数（`api.ops.run` 调用 `lt.*`，失败抛错由统一通道输出「原因（错误码）」；`chat history` 的 `ok:false + data` 降级形态仍渲染本机缓冲并附 `out.warn`）；`execute()` 改为 `normalizeNumericOpts(opts, cmdName)`，`listen-together` 跳过搜索 `--type` 规则（1/10/100/1000），改由多人房 `--type`（1~2）解析。
- `lib/cli/listen-together.js`（新文件，纯函数）：
  - `parseListenTogether(args, opts)`：子命令规范与中英文别名（status/create/join/leave/report/scan/multi/chat/im/invite）；双人进房支持 `link` 或 `roomId + inviterId/inviterUid`；多人房 create/join/leave/status/queue/operate（operate 支持 1-7 或 add/top/like/switch/heart/remove）；聊天 send/history/status；邀请 send/contacts（`/lt invite <纯数字>` 快捷发送）；缺参 / 未知子命令返回 `{ error }` 不误发请求。
  - `renderListenTogetherResult(kind, data, meta)`：13 类块状渲染（状态卡、房间结果、退房、上报、私信邀请列表含进房命令提示、多人房视图含权限与心跳、队列含降级来源与 warnings、歌曲操作、聊天历史 / 发送、IM 状态、邀请发送、联系人），复用 `strWidth` 对齐，时间统一 `m:ss` / `HH:MM` / 相对时间。
- `lib/cli/catalog.js`：`COMMAND_ALIAS` 新增 `listen-together / lt / listentogether / 一起听`；`HELP_GROUPS` 新增「一起听」分组（6 条）；`COMMAND_DOCS['listen-together']` 完整参数卡（15 条 subs、6 条 opts、示例与相关文档）；`COMPLETION_META` 新增 `listen-together`（10 个子命令 + `--force`，其余 `--选项` 由 ops schema 自动合并）。
- `docs/listen-together-tech.md`（新文件）：一起听功能技术文档（16 节）：定位与边界、模块架构图与模块职责表、状态机 / room / snapshot / multiView / 持久化 / 常量、双人房建房进房退房 / 心跳轮询 / 指令应用（回显过滤、serverSeq、指纹、进度补偿、抑制回环）/ 上报与列表同步 / 启动恢复、多人房协议表与生命周期、云信 IM 桥（凭证、SDK 懒加载、HTTP 降级、消息归一、SSE）、私信邀请解析与扫描、listenTogether 配置表、HTTP 路由与 ops 表、CLI `/listen-together` 子命令表、前端交互、错误码速查、安全隐私、测试验证、排错速查、参考来源。

### 文档
- `docs/README.md`：文档索引新增 `listen-together-tech.md` 一行。
- `docs/architecture.md` §4.5：补充 CLI `/listen-together` 入口与技术文档链接。
- `docs/cli.md`：命令总表新增 `/listen-together` 行；新增「网易云一起听（`/listen-together` / `/lt`）」小节（全部子命令示例、前置配置、降级与 `--type` 说明）。
- `docs/tui-manual.md`：常用命令表新增「一起听」一行。
- `README.md`：功能列表新增一起听条目；命令表新增 `/listen-together` 行；新增「网易云一起听（`/listen-together` / `/lt`）」使用小节。
- `docs/config.md` 未改（`listenTogether` 字段已在 §4.3 完整记录）；`docs/ops.md` / `docs/ops-cli.md` / `docs/api.md` 未改（ops schema 未变动）。

### 测试
- 新增 `tests/unit/cli-listen-together.test.js`：参数解析全子命令映射、缺参 / 非法子命令错误、13 类渲染关键字段断言、catalog 别名 / 文档 / 补全元数据检查、通过 `createCommands().execute()` 的 19 条命令分发断言（stub `index.js` 的 `api.ops`，含 `--type=2` 不被搜索规则丢弃、缺参不调用 ops、ops 失败带错误码、`chat history` 降级展示 IM 缓冲、`/help listen-together` 不执行命令）。
- `package.json`：`test` 脚本加入 `node --check lib/cli/listen-together.js`；`test:unit` 加入 `tests/unit/cli-listen-together.test.js`。

### 验证
- `node --check lib/cli/listen-together.js`、`lib/cli/commands.js`、`lib/cli/catalog.js` 通过。
- `node --test tests/unit/cli-listen-together.test.js`：5 项全通过。
- `npm run test:unit`：183 项全通过（含既有一起听 5 套测试）。
- `npm test`：全量语法检查 + 程序化入口加载冒烟通过。
- `node tools/doctor.js`：问题 0 项、警告 0 项（ops↔CLI 差集 `lt.* → /listen-together` 17 条全部命中；`docs/cli.md` 覆盖警告消除；生成文档一致性保持通过）。

## 2026-12-19 — 文档：重写架构文档 architecture.md

### 文档
- 按当前代码重新梳理并整篇重写 `docs/architecture.md`，替换原有按日期追加的「模块化整理 / 二次重构 / 续」章节与历史计数：
  - 核对依据：`app.js`（createApp 装配、services 注入）、`server.js`（中间件与未外移路由）、`index.js`、`cli/index.js`、`ops/index.js` 与 `ops/registry.js`、`transport/events.js`、`transport/http/*.js`、`lib/server/*.js`、`lib/*` 模块清单、`public/index.html` 脚本顺序、`package.json` 脚本、`tests/` 与 `tools/` 目录。
  - 新结构：§1 核心原则；§2 总体分层图；§3 目录与模块职责（入口与装配、lib 领域模块表、ops 用例层与 21 个域、传输层路由表、CLI 层、前端加载顺序、工具/测试/数据）；§4 主要链路（HTTP 中间件顺序与请求链路、CLI、程序化 API、EventBus/SSE、一起听复杂域）；§5 依赖边界与约定（含配置脱敏、日志链路、安全、JSON 存储、schema 文档、`.cmd` 编码、变更记录规范）；§6 新增功能检查清单；§7 测试与校验命令表；§8 关键设计取舍。
  - 实测数字：`createApp()` 注册 ops = 168；ops 域目录 21 个；`transport/http/` 9 个路由模块；`lib/server/` 2 个路由模块；前端脚本顺序为内联主题 → core.js → debug.js → list-view.js → list-view.module.mjs → app.js → bili.js → 内联启动。
- `docs/README.md`：文档索引中 `architecture.md` 一行描述改为新章节范围（去掉「模块化整理记录」）。

### 验证
- 未改动源码；文档内引用的模块路径与脚本命令均按当前仓库实际清单核对。

## 2026-12-19 — 文档：CHANGELOG 拆分为简要变更日志与详细工作日志

### 变更
- 原 `docs/CHANGELOG.md`（2497 行 / 约 274KB，89 条记录）整体迁移为 `docs/work-log.md`：文件头改为 WORK LOG 说明，原有条目正文原样保留，未改动任何历史内容。
- 新建简要版 `docs/CHANGELOG.md`：按 work-log 原始标题顺序逐条提炼，共 89 条；每条保留原日期与标题（与 work-log 逐字一致），正文 1~5 条要点以「新增 / 变更 / 修复 / 测试 / 文档」标注，用功能层语言叙述新增功能与修改内容；修复类按「现象 → 原因 → 修法」概括。
- 历史条目提炼分 6 段完成，按 work-log 的 `## ` 标题清单程序化配对并校验条数（89 = 89），修正提炼文本中的 HTML 转义实体。

### 文档
- `docs/README.md`：文档索引新增 `CHANGELOG.md`、`work-log.md` 两行；新增「变更记录规范（后续操作必须遵守）」小节，定义两份文件的定位、每条写法、标题一致、同时追加、倒序置顶、简要与详细分工、不写敏感信息及与其他文档校验的联动顺序。
- `docs/architecture.md`：§5 新增功能检查清单第 1 条改为同时更新 `docs/CHANGELOG.md`（简要）与 `docs/work-log.md`（详细），并指向 README「变更记录规范」。
- `docs/tui-manual.md`：文末文档索引说明补充详细操作见 `docs/work-log.md`。
- `tools/edit-guard.js`：`DEFAULT_FILES` 加入 `docs/work-log.md`，后续编辑锁快照覆盖该文件。

### 验证
- `grep -c '^## '` 校验 work-log.md 与 CHANGELOG.md 条目数一致，标题逐字一致。
- `node --check tools/edit-guard.js` 通过。

## 2026-12-19 — 一起听 P3 第二轮：多人房状态机 + 云信 IM 桥 + 房间聊天 + 私信文本邀请 + 真实探针

### 新增
- **动态 `checkToken`（`lib/netease.js`）**：`parseCheckTokenResponse(text)`（正则 `/null\(\[(\d+),\d+,"([^"]+)"\]\)/`，要求 `code === '200'`）；`getCheckToken({ force, ttlMs, getRaw })` 经 `getRaw('https://ac.dun.163yun.com/v3/b?pn=YD00000558929251', { headers: { 'User-Agent': Chrome/124 }, timeoutMs: 12000 })` 拉取并做 30s TTL 缓存（并发在途复用、失败不缓存、`force` 绕过、`ttlMs: 0` 关闭缓存），失败一律抛 `ELT_CHECKTOKEN`（不静默回落）；`clearCheckTokenCache()`。`callRaw(uri, data, { crypto:'eapi', timeout })` 支持 `data.checkToken` 直接放请求体（`option.createOption` 的 `checkToken` 仍为 `false`，避免 NCMAPI 再拼一次 query）。
- **多人房模块 `lib/listen-together-multi.js`**：`MultiRoomClient`（`create / join(ack) / status / heartbeat / exit / waitList / playedList / songOperate`），写操作（create / join / exit / songOperate）经注入的 `getCheckToken` 把新鲜 token 放进请求体；`heartbeat(roomId: string)` 用 `heartBeatDuration`（秒，夹 5–120）；成功判据：create / join / exit 要求 `data.success === true`（join 还要求 `multiLtRoomSnapshot.roomId === roomId`），ADD(1) / SWITCH(4) 要求 `failedCode === 0`，REMOVE(7) / UP(2) / LIKE(3) / HEART(5) 接受 `failedCode === 0 || result === true`，否则 `ELT_MULTI_OPERATE`（带 `failedCode`）；`multiError` 映射 `488 → ELT_EXPIRED`、`301/302 → ELT_LOGIN`、其余 `ELT_API`；`normalizeSnapshot / pickSnapshot / normalizeMembers / normalizeSongItem / normalizePermission / parseSongList` 归一 `multiLtRoomSnapshot`（`chatRoomId` 取自 `multiRoomInfoDTO.chatRoomId`，队列键为 `songBizId / bizId`）；`PERSIST_FIELDS` 仅非敏感字段；不提供随机匹配入口。
- **IM 桥 `lib/listen-together-im.js`（EventEmitter）**：`ListenTogetherIM` 提供 `connect({ kind, roomId, chatroomId }) / send(text) / close(reason) / status()`，事件 `status / message / play-event / members`。凭证经 `POST /api/middle/im/token-and-chatroom-addr/get { bizName:'music_listenTogether', roomId: String(chatroomId), appType:'6' }` 现取现用，仅存内存，不写日志 / 不进快照 / 不进 SSE / 不落盘，离房 / 切账号 / 过期即 `close + 清空`。SDK 懒加载 `@yxim/nim-web-sdk`（`dist/SDK/NIM_Web_Chatroom_nodejs.js`；Node 24 加载前 `try { delete globalThis.navigator } catch {}` 修 `navigator` 只读报错），`appKey 3a6a3e48f6854dfa4e4464f3bdaec3b4`、`autoconnect:false`、`secure:true`、`chatroomNick`、`chatroomAvatar:' '`、`chatroomAddresses` 用接口返回的 `addr[]`（清洗后；LBS `webconf.jsp` 过滤 `chatwl*` 仅作兜底，`orderAddrs / probeTlsAddr` 排序避坏地址）。连接超时 15s、异常退避重连 1s→60s、退房 / 空闲 30s 断开；SDK 缺失 / 加载失败 → `available:false` 降级 HTTP。消息归一 `normalizeImMessage`：文本 `msg_type_ === 0`，custom JSON `serverExt.type === 30005` 为成员变更，`20000` 信封递归找 `commandType`（`play-event`）；发送校验（空 `EINVAL`、>100 UTF-16 单位 `ELT_CHAT_TOO_LONG`），SDK `sendText`（8s 超时）失败自动回退 HTTP `chatroom/send`，`send()` 返回 `{ ok, via:'sdk'|'http', text, at, sdkError? }`。HTTP 降级发送 `defaultHttpSend`：`code 405 → ELT_CHAT_RATE`、`407 → ELT_CHAT_BLOCKED`、`404/488 → ELT_CHAT_ROOM_GONE`、`data.result === false → ELT_CHAT_BLOCKED`；降级接收用 `fetchMultiChatHistory`（`multi/match/msg/history { roomId, direction:0, page:JSON.stringify({size,cursor}) }`）轮询；去重键 `dedupeKey = (sendUid, sendTime, msgId)`；`normalizeHistoryRecord / parseHistoryResponse` 兼容 `imChatRoomMsgBody`（对象或 JSON 串）与扁平记录，按 `sendTime` 升序。
- **`lib/listen-together.js` 集成**：`room.kind: '' | 'friend' | 'multi'`；多人房生命周期（`_createMulti / _joinMulti / multiStatus / multiQueue / multiOperate / leave / _expire / resumePersisted / dispose`）委托多 client；`join` 对 multishare 链接自动转 `_joinMulti`；`snapshot()` 新增 `kind`、`imStatus`；`multiView()` 经新命名 SSE 事件 `multi-state` 广播；`chatSend / chatHistory / inviteSend` 与 IM 桥绑定（`_ensureIm / _bindIm / _startImForRoom / _closeIm`），聊天缓冲去重按 `sendUid|sendTime|text` 上限 200 条，SSE 新增 `chat / chat-status / im-status`；多人房不支持双人 `report / reportList / PROGRESS / 队列自动上报` → `ELT_MULTI_UNSUPPORTED`；持久化白名单仅 `kind / roomId / inviterUid / inviterId / creatorId / chatRoomId / roomType / role / createdAt`；不做随机匹配。
- **ops（`ops/listen-together/ops.js`，17 个）**：新增 `lt.multi.create / lt.multi.join / lt.multi.leave / lt.multi.status / lt.multi.queue / lt.multi.operate / lt.chat.history / lt.chat.send / lt.im.status / lt.invite.send / lt.invite.contacts`（`msg_private { offset:0, limit:20 }` 取最近联系人，最多 10 个、跳过本人、去重）。
- **HTTP（`transport/http/listen-together.js`）**：新增 `POST /api/listen-together/multi/create`、`/multi/join`、`/multi/leave`、`GET /multi/status`、`GET /multi/queue`、`POST /multi/operate`、`GET /chat/history`、`POST /chat/send`、`GET /im/status`、`POST /invite/send`、`GET /invite/contacts`；SSE `/api/listen-together/events` 在既有 `/events` 上追加命名事件 `chat / chat-status / im-status / multi-state`（首帧仍发 `state`，保持契约兼容）。
- **配置**：`listenTogether.im`（bool，默认 `true`）与 `listenTogether.multi`（bool，默认 `true`）；`ops/config/set.js` 的 `normalizeListenTogetherPatch` 布尔归一化；设置页「设置 → 一起听」新增两个勾选框（`#cfgLtIm / #cfgLtMulti`）。
- **前端（`public/index.html / style.css / app.js`，静态资源版本 `?v=20261219b`）**：多人邀请条目解除「开发中」门控，点击即 `lt.joinMulti` 进房；新增「创建多人房」按钮（`lt.multi.create`）；`#ltRoom` 显示房间类型；多人房队列视图（待播 / 已播）与歌曲操作按钮（推歌 / 切歌 / 移除 / 点赞）；房内聊天区（消息列表 / 输入框 / 发送按钮 / 连接状态），双人房与多人房都显示，全部 `createElement + textContent` 渲染，发送失败保留草稿；房内「邀请好友」按钮（`lt.invite.send`，输入 uid 或选最近联系人，拼 multishare / share 链接发私信文本）。
- **测试**：新增 `tests/unit/listen-together-multi.test.js`（18 条：快照归一 / 成功判据 / 错误码映射 / checkToken 注入 / 心跳夹值 / 队列解析）、`tests/unit/listen-together-im.test.js`（28 条：SDK 加载修复 / 消息归一 / 重连退避 / 降级 / 历史解析 / 去重 / 发送错误映射）、`tests/unit/listen-together-chat.test.js`（20 条：多人房生命周期与成功判据（mock）/ 持久化白名单脱敏 / resume / chat 去重与历史 / 邀请文本发送参数 / ops 接线 / 最近联系人）；`tests/unit/netease-raw.test.js` 追加 4 条（`parseCheckTokenResponse` / `callRaw` 体带 `checkToken` / `getCheckToken` 缓存·force·clear·ttl / 失败抛 `ELT_CHECKTOKEN` 且不缓存）；`tests/contract/api.test.js` 新增 2 条（新路由未启用 / 未进房时响应形状；`listenTogether.im / multi` 可写、默认 true、归一为布尔）并修正旧夹具 `inviterId:'U1'` → 纯数字 `900000001`。`package.json`：`test:unit` 加入 3 个新测试文件，`test` 的 `node --check` 清单补 `lib/listen-together-multi.js`、`lib/listen-together-im.js`、`ops/listen-together/ops.js`，`optionalDependencies` 新增 `@yxim/nim-web-sdk ^9.21.20`。

### 变更
- `lib/listen-together.js`：`join` 对多人邀请不再抛 `ELT_MULTI`，自动转多人房（保留 `join(opts)` 入口参数兼容）；`parseInviteLink` 对 multishare 返回 `{ roomId, inviterId, songId, kind:'multi' }`（`classifyInvite` 不变）；多人房 `inviteLink` 为 `https://st.music.163.com/listen-together/multishare/index.html?…`。
- `snapshot()` 新增 `kind`（空串 / `'friend'` / `'multi'`）与 `imStatus`（`enabled / available / state / mode / connected / fallback / reconnectAttempt / lastError / lastConnectedAt / lastMessageAt / lastSendAt / kind / at`）；`im: false` 时 `state:'disabled'`。
- 静态资源版本 `?v=20261219a` → `?v=20261219b`。
- `docs/ops.md` 重新生成（168 个 ops）。

### 真实探针（2026-12-19，用户授权；凭证零输出；data 已恢复；临时脚本 / 备份已删除）
- 共 3 次运行：第 1 次脚本异常中断（请求数不计入统计，遗留的双人房已在第 2 次运行内清理确认）；第 2 次 10 次请求；第 3 次 5 次请求；合计 15 次。房间均用后即退。
- **多人房**：`multi/match/status/get {}` → `code 200`；`getCheckToken` 成功；`multi/room/create { type:1, songId:'3460803535', groupIds:'[]', inviteUids:'[]', checkToken }` → `code 200, data.success:true`（**写操作带动态 `checkToken` 被接受**）；再次 `status/get {}` → `code 200, data.status:'RECONNECT_SUCCESS'` + `multiLtRoomSnapshot`；`multi/match/wait/song/list { roomId }`（裸参）→ `code 400`（**待测**：待播列表真实参数）；`multi/match/exit { roomId, exitType:'NORMAL_END', checkToken }` → `code 200, data.success:true`；`listentogether_room_create` → 200；`token-and-chatroom-addr/get` → `code 200`，`data` 键 `uid / accId(10 位) / token(32 位) / addr(4 条) / message`。
- **IM SDK**：`getInstance` 返回实例，但到 `wss://link*.yunxinfw.com:443` 的 TLS 在 `secureConnect` 前被重置且 SDK 未抛 `onerror`（宿主 `uncaughtException`），24s 后 `connected=false` → **本机网络不可直连云信**，实现据此保留 `available:false` 降级 HTTP 链路，并以 `orderAddrs / probeTlsAddr` 优先可用地址、连接超时 15s + 退避重连。
- **FRIEND 房 HTTP 发送**：`POST /api/middle/im/chatroom/send { chatroomId, msgType:0, clientExt:JSON.stringify({ bizType:'listenTogether', ltType:'FRIEND', roomId }), msgBody:JSON.stringify({ msg:text, msgType:0 }) }` → `code 200, data:{ result:true, biz:{ bizCallbackExt:'null' } }`（**被接受**；对方是否可见需双账号验证）；`listentogether_end` → 200；`listentogether_status` → `inRoom:false`。
- **数据恢复**：`data/config.json` sha1 `95f40bb62b188c4470dcaaeffaa7c453912c3cce`、`data/queue.json` sha1 `15d6a4822bf703302ab7dc2b1948c4b9d87cac2b`，与探针前备份一致；无 `data/listen-together.json` 残留。

### 修复
- `tests/contract/api.test.js` 旧夹具 `inviterId:'U1'` 改为纯数字（邀请人 uid 校验已收紧为 `^\d{1,24}$`）。
- 文档：`docs/listen-together.md` §7 历史草案中「多人房支持开发中 / 多人邀请 `ELT_MULTI`」的描述加注已被 §11 / §12 取代。

### 测试
- `npm run test:unit`：全部通过（旧套件 + `listen-together-multi` 18、`listen-together-im` 28、`listen-together-chat` 20、`netease-raw` 15）。
- `npm run test:contract`：17 / 17 通过。
- `npm test`：`node --check` 全清单 + 程序化入口通过。
- `npm run docs:ops:check`：通过。

### 文档
- `docs/listen-together.md`：§10.8 探针结果重写；新增 §11 多人房（端点 / 成功判据 / 错误码 / 快照 / 生命周期 / 持久化脱敏 / 不做随机匹配）、§12 房间聊天·云信 IM 桥·私信文本邀请（IM 桥 / 消息归一 / 聊天接口与错误码 / 邀请发送与联系人 / 前端 / 探针结论与双账号验证清单）、§13 参考来源；§7 历史草案加注。
- `docs/config.md`：`listenTogether.im / multi` 汇总行、§4.3 字段与示例、§5 命令表、`persistRoom` 说明。
- `docs/api.md` §13：`state` 快照补 `kind / imStatus`；`join` 说明 `multishare` 自动转多人房；`report` 补 `ELT_MULTI_UNSUPPORTED`；新增 11 条路由；SSE 命名事件；错误码汇总补多人房 / 聊天 / IM 桥。
- `docs/ops.md` / `docs/ops-cli.md`：`npm run docs:ops` 重新生成（168 个操作）。

## 2026-12-19 — 一起听 P3 第一批：raw eapi 通道 + 真实探针 + 私信邀请解析 + PROGRESS 周期上报

### 新增
- **`lib/netease.js` raw 通道**：`callRaw(uri, data, { crypto, timeout, checkToken })` 复用现有 cookie / realIP / 超时 / 代理降级管道（`_execWithProxyFallback`）与 NCMAPI `util/request` + `util/option.createOption`，可发任意 `/api/…` eapi（及 weapi / api / linuxapi）POST；`uri` 严格校验（仅 `/api/` 开头、禁 `..` / `//` / 查询串 / 绝对 URL），NCMAPI 拒绝对象归一为带 `.code / .body / .status` 的 Error 且不带 cookie；`getRaw(url, { headers, timeoutMs })` 为原生 fetch 的最小 GET helper，仅允许 https + `RAW_GET_HOSTS` 白名单（dun / music.163.com / interface*），带 AbortController 超时（1000–30000ms），返回 `{ status, ok, text }`。
- **私信邀请解析模块 `lib/listen-together-invite.js`（纯函数）**：`classifyInvite(text)` 严格校验并分类双人 / 多人 / 无效（仅 https、host 白名单 `st.music.163.com` / `music.163.com`、路径 `/listen-together/share` 或 `/listen-together/multishare[/index.html]`、`isFLT=true` 拒绝、`roomId ^[A-Za-z0-9_-]{1,128}$`、邀请人 `^\d{1,24}$`、`orpheus://` 深链只解析不执行）；`extractInvitesFromText` 有界递归扫描（深度 / 节点 / 字符串长度上限）并按 `(kind, roomId, inviterUid)` 去重、时间倒序最多 5 条、默认过滤 7 天前与本人发出的消息；`extractInvitesFromPrivateMessages(msgs, selfUid, now)` 容忍 `msg / body / msgBody / nativeUrl / url1 / url2 / url` 等字段与 `data.msgs` 包裹；`lib/listen-together.js` 的 `parseInviteLink` 改为委托 `classifyInvite`（保持导出兼容，多人邀请抛 `ELT_MULTI`，非法邀请抛 `ELT_INVITE` 并带 `.reason`）。
- **`ops lt.invites.scan` + `GET /api/listen-together/invitations`**：只读扫描最近私信（`msg_private` 取最近联系人，最多 5 个非本人联系人各查一次 `msg_private_history`），只返回结构化结果 `{ kind, roomId, inviterUid, songId?, time, source }` 与 `scannedContacts / scannedMessages / scannedAt / warnings?`，不回传私信原文 / 昵称、不落盘、不标记已读；单个联系人读取失败只记 `warnings`；未启用 `ELT_DISABLED`、未登录（含上游 301）`ELT_LOGIN`、上游失败 `ELT_API`。
- **前端「私信邀请」区**：一起听 `#ltIdle` 内新增列表与「扫描私信」按钮，纯 `textContent` 渲染；双人房邀请点击即填入加入输入框并调用现有 `ltJoin()`；多人房邀请显示「多人房支持开发中」且不可点；错误 / 空结果 / 扫描中均有提示。
- **PROGRESS 周期上报**：`listenTogether.progressMs` 配置（默认 `15000`，`0` 或 5000–120000，`normalizeListenTogetherPatch` 夹边界，空值按默认）；`lib/listen-together.js` 用 `setTimeout` 链 + 代际令牌（`_progressGen`）调度，条件为 `enabled && 在房 && autoReport && 本机在播网易云歌曲 && 非 suppressUntil 窗口`；切歌 / 暂停 / 续播 / `SEEK` / 离房 / 进房重置计时，跟随窗口内顺延到 `suppressUntil` 结束；失败只 `warn`、不累加 `failures / hbFailures`、不写 `lastError`，下一周期照常尝试；快照新增 `progressMs`、`lastProgressAt`；设置页「设置 → 一起听」新增「进度上报间隔（毫秒）」输入框。
- **真实探针（2026-12-19，用户授权，临时脚本已删、数据已恢复）**：① `listentogether_room_create` 建真实双人房后 `callRaw('/api/middle/im/token-and-chatroom-addr/get', { bizName:'music_listenTogether', roomId: String(chatRoomId), appType:'6' }, { crypto:'eapi' })` → `code:200`，`data` 键 `[uid, accId(10 位), token(32 位), addr(4 条×28 字符), message]`，随后 `listentogether_end` + `listentogether_status` 确认 `inRoom:false`；② `getRaw('https://ac.dun.163yun.com/v3/b?pn=YD00000558929251')` → HTTP 200，响应体 60 字符，正则 `/null\(\[(\d+),\d+,"([^"]+)"\]\)/` 命中，`code '200'`、token 32 位。两次探针均成功（共 5 次真实请求，凭证值未落盘 / 未打印）。

### 变更
- `snapshot()` 新增 `progressMs: number`、`lastProgressAt: number`（未成功过为 `0`，`leave()` / `_enter()` 归零）。
- `parseInviteLink` 对多人邀请改抛 `ELT_MULTI`（提示多人房支持开发中），对非法链接抛 `ELT_INVITE` 并带 `reason`（`empty / unrecognized / bad_url / protocol / host / path / flt / room / inviter / deep_link`）；`163cn.tv` 短链仍走注入式 `resolveShort` 且解析结果按同一白名单校验。
- `public/index.html` 静态资源版本号更新为 `?v=20261219a`。
- `docs/listen-together.md` §10.3 更正 `privateInvite`：不是「私信发邀请卡」，实为「发文本邀请链接」（`send_text`：`user_ids` + `msg`），收件方只当普通文本链接打开。
- `test:unit` 脚本新增 `listen-together-invite.test.js`、`netease-raw.test.js`；`test` 的 `node --check` 清单补 `lib/listen-together-invite.js`；`docs/ops.md` 重新生成（新增 `lt.invites.scan`）。

### 测试
- 新增 `tests/unit/listen-together-invite.test.js`（18 条）：双人 / 多人 / `orpheus` 深链 / `isFLT` 拒绝 / 恶意 URL / 去重限量 / 真实 `type:23` 样本 / `lt.invites.scan` ops mock。
- 新增 `tests/unit/netease-raw.test.js`：`callRaw` uri 校验 / 参数透传 / 错误归一 / 业务错误不重试 / 代理降级，`getRaw` 白名单与返回形状（mock `NeteaseCloudMusicApi/util/request`）。
- `tests/unit/listen-together.test.js` 新增 6 条 PROGRESS 假时钟用例（`node:test` `mock.timers`）：周期发送与 payload、`progressMs` 归一化、config set 归一化、条件不满足不发 / 跟随窗口顺延 / 运行期禁用 / `0` 关闭、切歌 / 暂停 / SEEK / 离房重置、失败只 warn 不计数且下周期照常；并修正旧 `join` 夹具 `inviterId` 为纯数字。

### 文档
- `docs/listen-together.md`：§7.2 模块表、§7.3 配置表、§7.4 ops / HTTP、§7.5 状态机与轮询（补 PROGRESS 策略与私信邀请实现说明）、§7.6 前端、§7.8 测试方案、§10.3 更正、§10.7.1 探针实测、§10.8 待实测清单。
- `docs/config.md`：`listenTogether.progressMs` 汇总行、§4.3 字段表与示例、§5 命令表。
- `docs/api.md` §13：新增 `GET /api/listen-together/invitations`，`state` 快照补 `progressMs / lastProgressAt`，`join` 补 `ELT_MULTI` 与 `ELT_INVITE.reason`，错误码汇总与 PROGRESS / 私信扫描约定。
- `docs/ops.md`：重新生成（`lt.invites.scan`）。

## 2026-12-19 — 一起听修复：代码审查 A1–A7 + 真实链路缺陷 B1 / B2

### 修复
- **A1（阻断）`POST /api/accounts/logout` 返回 EASYNC** → `accounts.logout` 上一轮改为 async（先 best-effort 退一起听房间），但 `server.js` 该路由仍走 `runSync`，同步抛 `EASYNC`（cookie 实际已清，前端却看到失败且不刷新登录态）→ 路由改为 `wrap(async ...)` + `await appCtx.ops.run('accounts.logout', {})`。
- **A1 连带装配缺口：`accounts.*` ops 运行时报 `Cannot read properties of undefined`** → `app.js` `createApp()` 的 `services` 漏注入 `lib/accounts`，`ctx.accounts` 为 `undefined`（`accounts.list / switch / logout / remove / qr.*` 全部受影响）→ `app.js` 补 `require('./lib/accounts')` 并加入 `services`。由新增 logout 契约测试（断言 `ok:true`）暴露。
- **A2 删除非当前账号也会退出当前账号的一起听房间** → `accounts.remove` 无条件 `leaveListenTogether` → 新增 `isActiveAccount(ctx, userId)`（优先 `accounts.publicList().activeUserId`，旧数据未回填时回退比较账号 cookie 与 `config.cookie`，统一字符串比较），只有删的是当前激活账号才退房；删别的账号不影响当前房间。
- **A3 启动恢复 / 轮询窗口内换房会被旧结果误杀** → `resumePersisted` / `_poll` 在 `await` 前捕获 `room` 与 `roomId`，但等待期间 `leave` / `create(force)` / `join` 换房后，旧房间的 `room/check` 失效判定、轮询 301 / 连续失败、旧 `playCommand` 仍会作用到新房间（`_expire` 误杀新房间或旧指令驱动新播放器）→ 新增 `_isCurrentRoom(room)`（对象引用 + `roomId` + 非 idle/expired）与 `_isSameRoom(room)`；`resumePersisted` / `_poll` / `_refreshRoomMembers` / `heartbeat` / `_applyRemote` / `_playRemoteSong` 每个 `await` 后校验，过期返回 `{ok:false, skipped:true, reason:'stale'}`；`_expire(reason, { room })` 仅允许作用于同一 `room` 对象；`leave()` / `_enter()` 调用 `_resetPollGate()` 递增 `_pollGen` 并清 `_polling`，旧轮询 `finally` 不再清新一轮的 `_polling`；`_ensureTimers` / `_heartbeatSoon` 定时器回调校验 `this.room === room`。
- **A4 换账号后 `reportList` 仍用旧账号 userId** → `_selfUserId` 缓存未随账号切换失效 → `leave()` / `_enter()` 清空 `_selfUserId`，`create()` 建房成功后用本次拿到的 uid 回填缓存；`reportList` / 自回显过滤随之使用新账号 uid。
- **A5 同毫秒并发 `reportList` 的 version 可重复；队列变化频繁时逐条上报、`_lastQueueSig` 先于请求更新** → `version = max(Date.now(), last+1)` 改为在发请求前同步预占并立即写 `_lastListVersion`（失败也消耗版本，保证单调递增）；`onQueueChange` 增加 400ms 防抖（`QUEUE_DEBOUNCE_MS`，窗口内连续 `change` 合并为一次、只报最终列表），上报串行接入 `_queueReportChain`（上一轮结束才开始下一轮）；`dispose()` 清理防抖定时器并让等待者以 `{skipped:true, reason:'disposed'}` 结束。
- **A6 `expired` 仍保留旧 `room`** → 快照继续暴露旧 `roomId` / `inviteLink`，`create()` 还会对已失效房间补发 `end` → 非启动路径的 `_expire()` 也清掉 `this.room / members / remote`（快照 `roomId` / `inviteLink` 为空），`create()` 的 `expired` 分支不再 `leave()` 发 `end`；与 A3 房间身份校验保持一致（`opts.room` 守卫）。
- **B1 空 `songId` 心跳被上游拒绝，误杀仍有效的空闲房间** → 实测 `heatbeat {roomId, songId:'', playStatus:'PAUSE', progress:0}` 返回 `{code:400, message:'参数错误'}`（非空 `songId` 返回 200 / `timeSpan:30`）；本机没有网易云歌曲（停播 / 汽水 / B 站）时仍发空串心跳，连续 3 次 400 触发 `MAX_HB_FAILURES` → `_expire`（约 40 秒就杀掉服务端仍有效 30 分钟的房间）→ `heartbeat()` 在本机无网易云 `songId` 时跳过：不发请求、不计 `hbFailures`、只记一次 debug（`_hbSkipLogged`）；恢复播放 / 切歌由既有 `_heartbeatSoon()` 补发；`resumePersisted()` 的补心跳遵守同一规则并在返回值中带 `heartbeatSkipped` / `heartbeatSkipReason`；真实连续失败（500 / 301 × 3）仍判定 `expired`。长时间不播网易云歌曲时房间由服务端自然过期（约 30 分钟）。
- **B2 上报列表后服务端回显的合成 `playCommand` 劫持本机播放，重启后复现** → 服务端在 `sync/playlist/get` 持续下发 `serverSeq:0`、`userId`=上报者本人（数字）、`PLAY targetSongId=displayList[0] progress:0`，本机跟随会切到队列首曲 / 从头重播 → 双重保险：① `_applyRemote` 自回显过滤：`cmd.userId` 为纯数字时与本人 uid 字符串比较（`_selfUserId` → 房主回退 `room.creatorId / inviterId` → 否则查 `loginStatus`；**访客不可用 `room.creatorId`**，那是房主 uid 会误杀真实远端指令），命中直接丢弃并记 debug，不写指纹；② 内容指纹 `_lastAppliedSig` 随 `data/listen-together.json` 落盘（新增 `lastAppliedSig` 字段），`_loadPersisted` 恢复，重启后重发的同内容无 `serverSeq` 指令被指纹挡住；对方 `userId` 的指令照常跟随。
- **附带改进：心跳失败在 `/state` 里无痕迹** → `resumePersisted` 补心跳失败后 `lastError` 会被下一次轮询成功清掉 → 新增独立字段 `lastHeartbeatError`（`_onHeartbeatFail` 写入、`heartbeat()` 成功时清空、`leave()` / `_enter()` 清空），`snapshot()` 暴露，轮询成功不再抹掉心跳失败信息。

### 变更
- `snapshot()` 新增 `lastHeartbeatError: string`（默认 `''`）；`expired` 态 `roomId` / `inviterId` / `creatorId` / `role` / `chatRoomId` / `inviteLink` 均为空串、`members` 为空数组。
- `reportList()` 返回的 `version` 语义：发请求前同步预占，请求失败该版本号也不回退；`module.exports` 新增 `QUEUE_DEBOUNCE_MS`。
- `resumePersisted()` 返回新增 `heartbeatSkipped: true` / `heartbeatSkipReason: 'no-song'`（跳过补心跳时），以及 `{ok:false, skipped:true, reason:'stale'}`（等待期间已换房）。
- `lib/listen-together.js` 的 `_applyRemote` 自回显过滤对访客角色改用 `loginStatus` 解析本人 uid（guidance 写的是 `_selfUserId` 或 `room.creatorId`；对访客 `room.creatorId` 是房主 uid，照用会误杀房主的真实指令）。

### 测试
- 单测（`tests/unit/listen-together.test.js`，56 条，较上轮 +14）：新增 `A2`、`A3`×3（resume 校验换房 / resume 补心跳换房 / 旧轮询 301·500·playCommand·`_pollGen` 闸门）、`A4`、`A5`×2（version 并发预占 + 失败消耗 / 防抖合并 + 串行）、`B1`×3（无歌跳过 + 恢复发送 / resume 无歌跳过 / 500·301×3 仍过期）、`B2`×3（自回显四种身份组合 / 对方 userId 正常跟随 / 重启恢复指纹）、`附带改进：lastHeartbeatError`；更新 `expired`、心跳失败、`_poll` 过期、`onQueueChange` 防抖时序与账号 mock（`activeUserId`）用例。
- 契约测试（`tests/contract/api.test.js`，新增 1 条）：`POST /api/accounts/logout：异步 handler 走 run + await，返回 ok:true 并清掉 cookie / activeUserId（A1）`——独立临时根目录预置账号 + 端口探测拿空闲端口启动独立 server 实例，断言 `ok:true`、`data:null`、磁盘 `activeUserId:null` / `cookie:''`、退出后列表 `hasCookie:false`；`GET /api/listen-together/state` 字段形状补 `lastHeartbeatError`。

### 文档
- `docs/api.md` §13（A7）：`POST /api/listen-together/report` 成功 `data` 改为「回执对象 `{commandType, songId, playStatus, progress, clientSeq}`（本机拼装的规范化参数，非上游原样返回）」；「配置保存后刷新状态并重连 SSE」改为「刷新状态（SSE 已连接时直接复用现有连接，不重连）」；快照字段补 `lastHeartbeatError`；补充 `expired` 清本地房间、`create` 不再对已过期房间发 `end`、心跳跳过（空 `songId`）与自然过期、队列防抖 / 串行 / version 预占、自回显过滤与指纹落盘说明。
- `docs/listen-together.md` §7.5 状态机（`expired` 清空房间、不再发 `end`）与轮询要点 1–10（B1 / B2 / A3 / A4 / A5 / A6 / `lastHeartbeatError`）；§7.8 测试方案同步新增用例。
- `docs/config.md` §4.3：`persistRoom` 说明补指纹落盘，补充「无网易云歌曲跳过心跳 / 长时间不播由服务端自然过期」「删除非当前账号不退房」说明。

## 2026-12-19 — 一起听完善：持久化恢复 / 状态机边界修复 + 列表同步上报 + 设置页接入

### 新增
- **设置页「一起听」**：`public/index.html` 设置弹窗新增「设置 → 一起听」分区（`enabled` 总开关、`autoReport`、`compensateProgress`、`persistRoom`、`pollMs`、`heartbeatMs`），`public/app.js` `openSettings/saveSettings` 接入并做范围夹值（`pollMs` 1000–60000、`heartbeatMs` 5000–120000）；`ops/config/get.js` 的 `webConfig()` 回传 `listenTogether` 段，保存走 `POST /api/config`（`ops/config/set.js` 已有白名单）。默认 `enabled:false`，由用户自行开启。
- **启动恢复 `resumePersisted()`**（`lib/listen-together.js`，`app.js` 初始化后调用）：落盘房间未过期且 `enabled=true` 时先 `room/check`，有效则立即补一次心跳并启动轮询/心跳定时器、还原 `lastSeq` 与 `lastLocal` 基线；判定失效（`joinable=false` / `EXPIRED` / 301 未登录）→ `expired` 并清残留；无房间 / 已失效 / 未启用不发网络请求。
- **列表同步上报 `reportList()` / `onQueueChange()`**：通过 `listentogether_sync_list_command` 上报 `REPLACE`（`displayList` / `randomList` 为逗号分隔字符串，`userId`、`version`）与 `PLAYMODE_CHANGE`；在 `app.js` 把 `queue` 注入 `listenTogether.getInstance`，监听队列 `change` 事件，仅网易云歌曲 id（`neteaseIdOf` 过滤）上报；受 `enabled` + `autoReport` 控制；只上报，不读远端列表回写本机队列。
- **周期成员刷新**：`_poll()` 每 15 次（`MEMBER_REFRESH_EVERY`）调用 `listentogether_status` 刷新 `members` / `chatRoomId`，有变化时 `emit('state')`；`status()` 亦复用同一解析（`_applyNeteaseStatus`）。
- **账号切换 / 退出 / 删除前自动退房**：`ops/accounts/ops.js` 新增 `leaveListenTogether()`，在 `accounts.switch` / `accounts.logout` / `accounts.remove` 前若存在活动房间先 `leave()`（best-effort，失败仅 warn 不阻塞账号操作；目标账号无效时不先退房）。
- 单元测试（`tests/unit/listen-together.test.js`，共 42 条一起听用例）覆盖：平台边界（纯数字汽水 id 不合并）、持久化恢复 / 过期不复活 / 恢复判定失效 / 禁用不联网 / `lastSeq` 及时落盘、过期后 `connected=false` 与 `force` 重建、心跳连续 3 次失败过期、无 `serverSeq` 指令去重、同曲远端指令续播、运行期禁用停定时与上报、周期成员刷新、列表上报载荷与门控、账号操作前退房等。
- 契约测试（`tests/contract/api.test.js`）新增 3 条：`GET /api/listen-together/state` 字段形状、`POST create/join/leave/report` 响应形状（未启用 / 未登录 / 无房间 / 参数非法）、`GET /api/listen-together/events` SSE 首帧 `event: state`。

### 变更
- `lib/preview.js` `status().song` 透传 `_platform`（`''` 兜底），修复「仅网易云歌曲同步」边界：`neteaseIdOf` 不再把纯数字汽水 id 误判为网易云；同时 `_localSnapshot()` 在缺平台标记时回退读取 `preview.session.song._platform`。
- `snapshot().connected` 改为「有房间且非 `expired`」；过期态 `create({ force: true })` 先退旧房再重建，不再被旧房间卡住。前端房间已失效时显示「房间已失效」并把按钮改为「重新创建」（带 `force`）。
- 心跳连续失败（`MAX_HB_FAILURES = 3`）判定 `expired`；心跳成功清零连续失败计数但不再误清轮询失败计数；`enabled=false` 时 `_ensureTimers` / `_poll` / `_onPreviewState` / `_heartbeatSoon` 全部短路，运行期关闭立即停定时器且不再自动上报 / 查询状态。
- `_applyRemote`：无 `serverSeq` 指令按 `commandType|songId|progress|playStatus` 指纹（`_lastAppliedSig`）去重；同曲远端 `PLAY` 先 seek 到补偿进度再 resume；同曲 `GOTO` / `SEEK` 且对方 `playStatus=PLAY`、本机暂停时 seek 后 resume，对方 `PAUSE` 不续播。
- 失败码补充：`report` / `reportList` 增加 `ELT_DISABLED`、`ELT_EXPIRED`、`ELT_AUTOREPORT_OFF`、`ELT_NO_ROOM`、`EINVAL`；`ops/accounts/ops.js` 的 `accounts.logout` / `accounts.remove` 改为 async。

### 修复
- 落盘为 `expired` 的房间重启后被复活成 `joined` → `_loadPersisted` 遇到 `expired` 直接清文件保持 `idle`，`_savePersisted` 不再写入过期状态。
- 恢复有效房间后未启动定时器 / 未补心跳、`lastSeq` 未落盘 → `resumePersisted()` 补一次心跳并启动定时器；`_applyRemote` 处理带 `serverSeq` 指令后立即 `_savePersisted()`。
- `_expire()` 后 `snapshot().connected` 仍为 `true` 导致无法重建 → 按状态计算 `connected`。
- 设置页提示文案原先指向不存在的设置项 → 改为「设置 → 一起听」。

### 文档
- `docs/listen-together.md` §7.2–§7.8 同步：文件与方法清单（`resumePersisted` / `reportList` / `onQueueChange` / ops accounts / 前端设置与 SSE）、配置范围与禁用语义、ops 与 HTTP 路由表（6 条，含错误码）、状态机与轮询要点、测试计划。
- `docs/config.md` 新增 §4.3「一起听（`listenTogether`）」字段表（默认值 / 范围 / 语义），§4.2 与 §5 增加 `listenTogether` 行。
- `docs/api.md` 新增 §13「2026-12-19 补充：一起听 HTTP 路由」：5 个 JSON 接口 + 1 个 SSE，响应形状与错误码。

## 2026-12-19 — 文档：一起听补充调研（云信 IM 通道的越过 / 模拟 / 逆向）

### 文档
- `docs/listen-together.md` 新增 §10「补充调研：云信 IM 通道的越过 / 模拟 / 逆向」，并顺延参考来源为 §11：
  - **越过**：`POST /api/middle/im/chatroom/send`（eapi）以本人身份直发房间消息（多人房 `clientExt.ltType=MULTI_MATCH_SONG` 已验证；双人房 `FRIEND` 待实测）；`multi/match/msg/history` 读聊天记录；多人房全套 `multi/match/*` 接口表（创建/ack/状态/心跳/待播/已播/成员/`song/operate` 操作码 1/2/3/4/5/7/私信邀请卡）。
  - **模拟**：IM 凭证两条路——`GET interface3.music.163.com/api/middle/im/token/get?bizName=music_listenTogether`（普通 HTTP，需按规则改写 Cookie 的 os/appver 等字段）与 eapi 的 `/api/middle/im/token-and-chatroom-addr/get`；公开主 appKey `3a6a3e48f6854dfa4e4464f3bdaec3b4`；LBS `lbs.netease.im/lbs/webconf.jsp` 取 `chatwl*` 地址；SDK 二选一 `@yxim/nim-web-sdk`（`NIMChatroom.getInstance`, `autoconnect:false` = `appLogin=1`）或 `node-nim`（`ChatRoom.enter/sendMsg`）。
  - **逆向**：云信私有二进制协议无公开成功案例也无必要；凭证由网易云按登录态签发，只能拿自己的。
  - 聊天室消息格式：聊天 `msg_type_=0` + `msg_setting_.ext_`（`clientExt`/`serverExt`）；播放事件 `20000` 信封（`commandType/playStatus/targetSongId/progress/serverSeq/clientSeq`）；成员变化 `serverExt.type=30005`。
  - 判断：房间聊天与实时感知可行（SDK 或 HTTP+轮询）；双人房控制命令服务端会回显确认，但对方官方 App 是否跟随需按房主「允许他人切歌」开/关各测一次（社区有相反实测）；多人房切歌是请求/投票。
  - 落地影响：轻量档只用 `NeteaseCloudMusicApi/util/request` + `util/option` 直调包外路径；完整档加 `lib/listen-together-im.js` 聊天室桥；`accId/token` 按敏感凭证处理。
  - 附本次只读实测（2026-12-19）：`token/get` 返回 200，`data` 键 `[uid, accId, token]`，`accId` 10 位纯数字、`token` 32 位（未连接聊天室、未打印凭证值）；LBS 返回 9 条 link 含 `chatwl01.yunxinfw.com:443`；`require('NeteaseCloudMusicApi/util/request'|'util/option')` 可用；本机 4.34.1 无 `register_checktoken_v3` 模块。附待实测清单 5 项。
- 修正前文受影响的结论：§0 摘要第 4–6 点、§1 能力边界表（新增「模拟云信 IM 登录」行）、§5 末尾「纯 HTTP 边界」、§6 对比表（新增 Ianarua/netease-listen-together、tabidachinokaze/music-party、Vael-KY/netease-music-mcp、astrbot_plugin_nomi_music 四行及选型结论）、§8 风险、§9 排错表（新增 IM 凭证 / 415·302 / 405·407 三行）。
- `docs/README.md` 索引里 `listen-together.md` 的描述补充 §10 云信 IM 内容。

## 2026-12-19 — 文档：网易云音乐「一起听」接入方案调研

### 文档
- 新增 `docs/listen-together.md`：调研网易云音乐「一起听」的接入方案。要点：无官方开放 API，只能走客户端逆向的 9 个 `listentogether_*` 接口（本机 `NeteaseCloudMusicApi@4.34.1` 已内置，可经 `lib/netease.js` 的 `call()` 直接调用）；纯 HTTP 能建房/查房/接受邀请/心跳/上报/读对方指令/结束，**不能发邀请、不能遥控对方客户端切歌、不能房间聊天**（后三者走网易云信 IM 长连接或上游压根没有接口）；整理了接口清单、eapi/weapi 与 Cookie 要求、邀请链接格式、房间与账号约束（一账号一房、过期需心跳、单人房读不到列表）、同步模型（serverSeq 排序 + 进度补偿）、第三方方案对比、本项目落地方案（模块拆分/配置/ops/HTTP/前端/分阶段/测试）与排错表。
- 2026-12-19 匿名只读实测（不建房）：`listentogether_status` 与 `listentogether_room_check` 返回 200，确认本机依赖路径与加密可用。
- `docs/README.md` 文档索引新增 `listen-together.md` 一行。

## 2026-12-19 — 汽水音乐直连下载 + 抖音扫码登录

### 新增
- **汽水音频直链**：`lib/qishui.js` 新增 `seoTrack()` / `parseVideoModel()` / `pickAudioVariant()` / `resolveAudio()`，走汽水 H5 歌曲页接口 `beta-luna.douyin.com/luna/h5/seo_track`，解析 `track_player.video_model`（JSON 字符串）里的 `video_list`，直接拿到整曲 m4a（`medium` ~65k / `higher` ~129k / `highest` ~257k，含 `backup_url` 备份地址）。
- **扫码登录**：`authQrcode()`（`GET api.qishui.com/passport/web/get_qrcode/`）、`authCheck()`（`POST /passport/web/check_qrconnect/`，按 token 缓存二维码阶段的 Cookie）、`fetchMe()`（`GET /api.qishui.com/luna/pc/me`）、`loginStatus()` / `logout()`；确认后把 `sessionid` 与昵称/抖音号/VIP 状态存到 `data/qishui.json` 的 `auth` 字段（不返回给前端）。
- 登录态下 `resolveAudio()` 先试 App 播放接口 `POST beta-luna.douyin.com/luna/media-player`（`Luna/19.1.0 Android` UA + Cookie），拿不到完整 `video_model` 再回退 H5；H5 也会带 Cookie 请求。
- ops `qishui.qrGenerate` / `qishui.qrCheck` / `qishui.loginStatus` / `qishui.logout`；HTTP `POST /api/qishui/qr/generate`、`POST /api/qishui/qr/check`、`GET /api/qishui/login-status`、`POST /api/qishui/logout`（`transport/http/qishui.js`）。
- Web「账号」弹窗新增「汽水音乐」区块：扫码登录 / 退出 / 登录态显示；新增汽水扫码弹窗（二维码、每 2 秒轮询、已扫码提示、过期刷新）。
- `tests/unit/core.test.js` 新增：汽水 `video_model` 档位选择与试听片段识别、下载器汽水直连路由、扫码登录接口（mock fetch）三条覆盖。

### 变更
- `lib/downloader.js`：`resolveUrl()` 对 `_platform=qishui`（或 `source=qishui`）的歌曲只走汽水直连，**不再进入 UNM / 跨平台换源链**；失败直接报错。`guessExt()` 识别 `mime_type=audio_mp4` / `douyinvod.com` 为 `.m4a`；URL 缓存键追加平台后缀避免网易/汽水 id 撞车。
- 会员/付费曲未登录时上游只下发 30~60 秒试听流：`resolveAudio()` 用 `video_duration`（及体积/码率估算）对比曲目时长，短于 80% 抛 `QISHUI_PREVIEW`，绝不把片段当整曲下载。
- `qishui.health` 顺带返回 `loggedIn / nickname / isVip`；Web 汽水平台提示改为「音频与逐字歌词直连汽水，会员曲未登录仅试听片段，不会自动换源」。
- `README.md`、`docs/qishui.md` 同步直连下载与登录说明。

### 说明
- 扫码需使用**已登录的抖音 App**（上游文案要求；汽水 App 扫码可能无法完成确认）；登录态仅保存在本机 `data/qishui.json`。
- `media-player` 未登录/无 App 签名时会返回 `1000062 应用版本有风险`，因此仅在已登录时尝试，失败静默回退 H5；是否解锁会员整曲取决于上游权限，不承诺一定可下。

## 2026-12-18 — F8 多源歌词聚合 + 批量补词

### 新增
- `lib/lyrics-sources.js`：并发查询网易 / 汽水 / LRCLIB / LrcApi（公开实例）四个歌词源并择优（逐字 > 翻译/音译 > 同步行数 > 同平台），翻译/音译从其它源补全后按时间戳合并进 LRC。
- `lib/lyrics-batch.js`：后台批量补词任务管理器（`start/status/list/cancel`），默认只处理「缺 .lrc」曲目，支持 `mode=all`、`limit`、`rels`、`dryRun`、`embed`（同时回写音频内嵌歌词）；并发取 `lyrics.batchConcurrency`，单个任务失败只记错不中断。
- ops `lyrics.batchStart` / `lyrics.batchStatus` / `lyrics.batchList` / `lyrics.batchCancel`；HTTP `POST /api/lyric/batch`、`GET /api/lyric/batch`、`GET /api/lyric/batch/:id`、`POST /api/lyric/batch/:id/cancel`。
- 配置段 `lyrics`：`mode`（`primary` 保持原逻辑 / `aggregate` 下载与试听都并发多源择优）、`sources`、`lrcApiBase`、`timeoutMs`、`batchConcurrency`；`ops/config/set.js` 配套 `normalizeLyricsPatch()` 白名单。

### 变更
- `lib/lyrics.js` 接入多源聚合：`aggregate` 模式直接多源择优，`fallback` 模式仅在本平台源无词时兜底；下载器与试听自动受益。
- Web 音乐库新增「补齐缺失歌词」按钮、进度文字与「取消」，打开弹窗时自动接上正在运行的补词任务。
- `docs/config.md`、`docs/api.md` 同步配置段与接口说明；`tests/unit/core.test.js` 新增择优/翻译合并与批量补词两条单测。

### 说明
- LrcApi 使用其公开实例 `https://api.lrc.cx` 的 `/api/v1/lyrics/advance` 检索接口（可在配置里换自建地址），未接入需要 token 的商业源。

## 2026-12-18 — F7 TTML 逐词歌词接入 AMLL

### 新增
- `lib/ttml.js`：轻量 TTML 解析（`<p>/<span>` 的 begin/end、tickRate、实体转义）→ AMLL V2 structured lines；同时解析增强 LRC 行内逐字标签 `<00:12.34>词`，让汽水 QRC 也能按字高亮。
- `lib/ttml-db.js`：按网易云数字 id 拉 AMLL TTML DB，主源 + 4 个镜像顺序回退，单源超时可配；任何失败静默降级到 LRC。
- `amll.setLyricStructured()` / `setWordLyric()`：有逐字时间就推 `words[{startTime,endTime,word}]`，否则退回原有逐行 LRC，不破坏原链路。
- ops `lyric.ttml`（HTTP `GET /api/lyric/ttml`，可 `save=1` 写同名 `.ttml`）；`transport/http/lyrics.js` 承载歌词扩展路由。
- 配置 `preview.lyricSource`（`ttml-first` / `netease-first`）、`ttmlMirrors`、`ttmlTimeoutMs`、`exportTtml`；网页「设置 → 试听」新增歌词来源下拉框。

### 变更
- `lib/preview.js` 的歌词解析优先级：本地同名 `.ttml` → 平台歌词已有的逐字标签 → AMLL TTML DB → 普通 LRC；`ttml-first` 才主动联网取词，`netease-first` 只在平台无词时兜底。
- `lib/downloader.js`：`preview.exportTtml=true` 时下载完成把逐词歌词同名落盘（默认关，避免每首多一次网络往返）。
- `ops/config/set.js` 新增 `normalizePreviewPatch()`，网页/API 两条入口只收试听白名单字段。
- `tests/unit/core.test.js` 新增 TTML 解析、LRC 行内逐字、镜像回退三条断言。

### 说明
- AMLL V2 的 `setLyric` 协议本身支持 `words` 的逐字时间，本次没有改播放器协议、也没有把 TTML 原文直接塞给 WS；转换在后端完成，AMLL 没连/不支持时自动退回逐行显示。

## 2026-12-18 — F5 长尾平台音源扩展（Deezer / Audius + UNM 开关映射）

### 新增
- `lib/providers/search/deezer.js` / `audius.js`：两个免 API key 的公开长尾平台搜索（Deezer `/search`；Audius 发现网关 + `/v1/tracks/search`，网关自动换）。统一返回现有 `{items,total}` 契约，歌曲字段对齐网易 song 并带 `_platform` / `_searchOnly:true`。
- `unm.flags`：`enableFlac` / `searchAlbum` / `followSourceOrder` / `selectMaxBr` 映射到 UNM 上游环境变量；内置 UNM 启动时按 `unm.sources` 设置 `global.source`（音源顺序）。**重启生效**（上游在 require 时读 env）。

### 变更
- `lib/platforms.js` / `PLATFORM_VALUES`：注册 Deezer、Audius 两个 experimental 平台，沿用既有 3 次失败熔断 5 分钟的健康检查；Web 增加两个平台按钮与提示。
- `ops/config/set.js` 新增 `normalizeUnmPatch()`：`unm.*` 全部走白名单（port 夹边界、sources 过滤、flags 强制布尔），网页与 API/CLI 两条入口一致。
- `lib/config.js` `load/save` 合并 `unm.flags` 嵌套块；`docs/config.md`、`docs/api.md`、`README.md` 同步平台清单与 UNM 开关说明。
- `tests/unit/core.test.js` 用 mock fetch 验证两个 provider 的字段归一化。

### 说明
- Deezer / Audius 只解决「搜得到」：两家直链有地域/版权限制，勾选下载仍按「歌名 - 歌手」交给 UNM + 跨平台换源链，日志里的 source 会是 `cross:*`。没给它们伪造直链能力。
- 未升级 `@unblockneteasemusic/server` 版本（当前 0.28.0）：升级会引入不可控的上游行为变化，本次只把已有开关完整暴露出来。

## 2026-12-18 — F2 任务持久化 + 断点续传

### 新增
- `lib/task-store.js`：任务快照落盘 `data/tasks/<id>.json`（原子写 + 500ms 防抖），启动时把 `running` 改标 `interrupted`。只存可 JSON 化字段，不碰运行时对象。
- `DownloadManager.resume(id)` / `.remove(id)`：从快照恢复任务，只跑 `processedIds` 之外的歌；`publicTask()` 新增 `resumable` / `interruptedAt`。
- ops `tasks.resume`（CLI `/resume`）/ `tasks.remove`，HTTP `POST /api/task/:id/resume`、`DELETE /api/task/:id`。
- Web 任务卡新增「↻ 继续」按钮，刷新后从 `/api/tasks` 恢复中断/可继续的任务；「清除已完成」不会清掉可续任务。
- `lib/net.js` 的 `.part.json` 元数据：记录 URL（只比 origin+pathname，忽略签名 query）、ETag、体积、模式；`resumableOffset()` 只在「同资源 + 同 ETag + 同体积 + 单流残件」时给出续传起点。

### 变更
- **不再**在单曲失败时一律删 `.part`：网络中断的重试/任务继续可复用已下字节。只有确认为 HTML 验证页/片段、或音质升级未变好时才调用 `net.clearPart()` 丢弃残件。
- `downloadSingle()` 支持 `Range: bytes=N-` 续传（206 追加写、起点不符或无 Range 时安全重来），进度从已下字节起算；分片仍走整文件预分配，残件标记为 `ranged`，下次从头下，避免稀疏文件续错。
- `downloadOne()` 记 `timing.resumedFrom` 并打日志；`_run()` 每首完成后累计 `processedIds` 并防抖落盘，任务结束/取消立即落盘。
- `index.js` 的程序化 `tasks.resume()` 与 CLI `catalog.js` / `docs/cli.md` 同步补命令。

### 说明
- 这是「显式继续」而不是自动重跑：进程启动时只把任务标成可继续，避免刚开机就抢占带宽去跑用户已经不想下的队列。

## 2026-12-18 — F1 下载限速（全局 / 单任务，分片共享配额）

### 新增
- `lib/rate-limit.js`：按字节令牌桶 `TokenBucket` + 进程级 `globalBucket`。`take(bytes, signal)` 配额不足时等待，支持运行中改速率（唤醒等待者重算）与 AbortSignal 取消；`consume(buckets, ...)` 并发扣多只桶。
- 配置 `download.maxKbps` / `download.perTaskKbps`（0 = 不限速，kbps）。全局桶所有任务/所有分片共享，任务桶由 `DownloadManager` 每个任务发一只，两者同时设置取更严格者。
- `publicTask()` 带 `rateKbps` 快照，供前端/TUI 显示「限速中」。

### 变更
- `lib/net.js`：单流下载由 `res.pipe(file)` 改为手动串行写流——每块先 `await consume()` 再写文件，天然背压，避免多连接绕过配额；分片下载的每片在写入前同样扣桶。`probe()` 不参与限速。
- `lib/downloader.js`：每次起下载前 `globalBucket.setRate()`，配置改了立即生效；`downloadOne` 接收任务桶，`_run` 创建并在 worker 内透传。
- `ops/config/set.js` 网页配置白名单收 `download.*` 并做数值夹边界（0~1048576），非法值丢弃。
- `docs/config.md` §3.1 与 §4 补限速键与示例。
- `tests/unit/core.test.js` 新增 TokenBucket 扣配额 / 关闭限速 / 取消等待三条断言。

### 说明
- 限速按字节配额实现，单位是 kbps（1 kbps = 128 B/s）；令牌桶容量上限为 1 秒配额，突发最多 1 秒。

## 2026-12-18 19:31 — todo 与竞品调研报告状态同步（按重构后代码复核）

### 文档
- `todo list.md`：按 19:16~19:27 落地的重构代码逐条复核，就地勾选并改写过期条目——第 8 条（配置热重载）、27（路由恢复）、28~30（鉴权/cookie 脱敏/CORS）、32~33（原子写/防抖）、35~36（热重载收尾/TTLCache 代际）、37（自动化测试）、39（大文件拆分，注明仍未拆的 3 个前端大文件）；未落地条目更新现状（31 凭证明文、34 断点续传、38 仓库卫生、40 文档膨胀、41 元信息）。新增第 68~73 条：第 24 条状态待确认、调研落点路径失效、F4/F12 鉴权前置已解除、F15 完成一半、内存基线未固化、限速/续传/订阅/PWA 仍为零实现。
- `docs/竞品调研-可增添功能-2026-12-18.md`：F1~F15 每条补「当前状态（19:31）」并更新落点为 `ops/<域>` + `transport/http/` + schema 驱动；§0 加实施状态注记；§3 改进项 2/4 更新；§4 依赖表按鉴权已完成修正；新增 §5「实施状态复核」（已完成工程项表 / 零实现功能项 / 新架构下加功能的正确链路 / 落地顺序调整）。
- 本次仅改上述两份文档，未改动源码；复核依据为 `docs/CHANGELOG.md`、目录清单和关键词 grep。

## 2026-12-18 19:30 — 完成 todo 56+：ops 全量覆盖 / 链路日志 / keyed 列表 / schema 文档

### 新增
- **ops 27 → 140 个**：`ops/_helpers.js`（define/s/n/b/arr/obj + 库记录与歌曲对象工具）；新增 `netease/extra`（详情/歌手/登录）、`lyric/ops`（get/apply/refetch）、`url/ops`、`download/ops`、`queue/ops`、`preview/extra`（播放控制 + AMLL 配置）、`cover/ops`（含 cover.view 与 pack.create）、`library/extra`、`errors/extra`、`audio-cache/ops`、`accounts/ops`（账号 + 扫码）、`system/ops`（NCM/洛雪音源/24bit/汽水/UNM/引擎/主题）、`bili/ops`。`docs/ops.md`、`docs/ops-cli.md`、`docs/api.md` 的 ops 章节由同一 schema 生成。
- **`lib/logger.js` 链路上下文**：`runWith({reqId,songId,op}, fn)` 基于 `AsyncLocalStorage`，所有 `console.*` / `logger.child()` 行自动带 ` [req=… song=… op=…]`；`recent({reqId})` 可按链路过滤。`ops/registry.js` 在 `run/runSync` 外层自动注入 trace（显式 reqId 优先，否则取 HTTP 请求上下文）。
- **`lib/downloader.js` `summarizeTaskTiming(task)`**：按来源聚合 `resolveAttempts`（平均耗时/成功数/失败样本），完成日志输出前 3 名与歌词拉取/等待均耗时；`/jobs <id>` 详情新增「耗时 / 换源」两行。
- **`public/js/list-view.js`**：keyed DOM patch（按 key 复用节点、头/脚插槽、增删/重排保序、checked 态保留），`public/js/list-view.module.mjs` 提供 ES module 具名导出。
- **`tools/edit-guard.js`**（`npm run guard:lock|check|unlock`）：编辑锁 + 文件 mtime/size 快照，检测并行写入，冲突只告警不自动合并。

### 变更
- `index.js`：搜索、详情、歌词、直链、创建下载、任务/库/错误/配置、队列、试听缓存、试听与 AMLL 控制全部改走 ops；CLI 仍只 `require('../../index.js')`，底层模块保持导出兼容。
- `app.js`：`services` 补 `queue/ncm/biliAccounts/biliMeta`，供新 ops 域注入。
- `server.js`：`/api/lyric*`、账号/扫码、歌手详情、NCM、24bit、UNM 代理、洛雪音源、`/api/pack`、动态封面状态/抓取/删除、AMLL 配置等接口改由 ops 编排，新增统一 `sendOp(res, r)` 保持旧响应形状；文件流/Range/CORS 专用路由保留原实现。
- 试听会话记录 `reqId`（`session.reqId` / `status()` / `_payload()`），ops 层把当前链路号透传 `preview.start/play`。
- 前端搜索结果与音乐库列表接入 keyed patch；音乐库下载链接改走 `apiUrl()`（局域网令牌自动补 `?token=`）。
- `/help <命令>` 参数卡、Tab 补全选项改读 ops schema；`npm run docs:ops` 同时更新 `docs/ops.md`、`docs/ops-cli.md` 与 `docs/api.md` 的标记章节，`doctor` 与 `docs:ops:check` 校验三处一致。
- `docs/architecture.md` 增 §9：ops 覆盖、链路、前端、schema 文档、编辑护栏与 **sqlite 取舍结论（暂不迁移，理由见 §9.5）**；`docs/README.md` 登记 `ops-cli.md`。`todo list.md` 56~67 全部勾选并注明实现范围。

### 修复
- **现象**：keyed 更新复用 DOM 节点后，搜索/音乐库行上的点击处理器会叠加，点一次触发多次（播放/删除弹多个确认）。
  **原因**：原代码每次渲染都 `addEventListener`，而 keyed patch 保留了旧节点。
  **修法**：列表内事件绑定统一改为 `btn.onclick = …` / `row.onclick = …` 赋值式，重复渲染自动覆盖旧处理器。
- **现象**：`index.getLyric(id, { offsetMs })` 迁到 ops 后在线歌词偏移与翻译开关失效。
  **原因**：`lyric.get` schema 未声明这两个参数，路由到 op 时丢失。
  **修法**：补 `offsetMs/mergeTranslation` 参数并按原语义传给 `netease.lyric()`。
- **现象**：`/api/artist/albums` 原支持 `offset`，迁 ops 后查询被忽略。
  **原因**：`netease.artistAlbums` op 签名漏了第三参。
  **修法**：补 `offset` 参数并透传。
- **现象**：`/api/ncm/convert` 全部转换失败时旧接口返回 `ok:false`，ops 包装后变成 `ok:true`。
  **原因**：ops 统一成功/失败约定与旧接口业务级失败口径不同。
  **修法**：HTTP 薄壳在 `success === 0` 时恢复 `{ok:false, error:'全部转换失败', ...}`。

### 测试 / 验证
- `npm test`（全量 `node --check` + 入口加载）通过；`npm run test:unit` **7/7**（新增 logger 上下文、耗时聚合两条）；`npm run test:contract` **12/12**；`npm run doctor`：0 问题 0 警告（140 个 ops、123 条路由、98 个前端字面量、生成文档一致）。
- 改动前源码备份：`_refactor_backup/20261218-todo56/`。

## 2026-12-18 — 重构续：ops 扩域（搜索/解析/文件/音源/缓存）+ reqId/耗时 + 令牌自动携带

### 新增
- **ops 扩域**（17 → 27 个操作）：
  - `ops/search/query.js`（`search.query`）：网易云搜索 + 记入最近解析结果；`ops/search/platforms.js`（`search.platforms` / `search.platform`）：平台列表与跨平台搜索（失败保留 `unavailable`、`sources`）。
  - `ops/netease/album.js`（`netease.album` / `netease.playlist`）与 `ops/netease/resolve.js`（`netease.resolve`）：专辑/歌单详情、链接/ID 解析（URL 提取规则与旧路由一致，保留歌手/榜单/纯数字处理）。
  - `ops/files/list.js`（`files.list`）、`ops/sources/list.js`（`sources.list`）、`ops/cache/stats.js`（`cache.stats` / `cache.clear`）。
- **`transport/http/search.js`**：`/api/search`、`/api/platforms`、`/api/platform/search`、`/api/album`、`/api/playlist`、`/api/resolve` 从 `server.js` 搬出为薄壳（响应形状与校验语义保持）。
- **`transport/http/system.js`**：`/api/files`、`/api/sources`、`/api/cache`、`/api/cache/clear` 薄壳；新增只增不改的 `GET /api/ops`（返回 ops 注册表：名称/域/标题/说明/参数 schema/对应 CLI 命令）。
- **`tools/gen-ops.js`**（`npm run docs:ops` / `--check`）：由 ops 参数 schema 生成 **`docs/ops.md`**（27 个操作一览 + 每操作参数表：类型/必填/默认/枚举/范围/说明）；`npm run doctor` 现会校验 `docs/ops.md` 是否与注册表一致（过期判问题）。
- **`app.js` 服务扩展**：`services` 增加 `platforms / multisource / amll / qishui / audioCache / lxManager / unmProxy`，供新 ops 域使用。

### 变更
- **`index.js` 搜索走 ops**：`search()` → `ops/search/query`、`searchPlatform()` → `ops/search/platform`（保留空关键词报错、`unavailable` 属性与返回结构）。
- **`lib/downloader.js`**：
  - 任务记录新增 `reqId`（`createTask(..., { reqId })`，来自 `POST /api/download` 的 HTTP `req.id`，经 `ops/tasks/create` 透传）；`publicTask()` 带 `reqId`。
  - 所有任务级/单曲事件统一由 `DownloadManager._emitTask(task, event, data)` 发出，自动附带 `reqId`；`downloadOne` 的 `emit` 与结果 payload 也带 `reqId`。
  - 分段耗时补全：`resolveAttempts`（`netease:<level>` / `unm` / `source:<name>` / `cross` 每次尝试的毫秒与成败）、`lyricFetchMs`、`lyricWaitMs`（原已有 resolve/download/probe/inject/tailFix/total）。
- **前端局域网令牌自动携带**（`public/js/core.js`）：读取地址栏 `?token=` 或 `sessionStorage.appToken`；新增 `apiUrl(url)`（补 `?token=`）；`api()` 自动带 `X-App-Token` 头与 `apiUrl`；`public/app.js`（`/api/pack` fetch、`/api/events`、`/api/preview/events`）、`public/js/debug.js`（`/api/logs/stream`）、`public/bili.js`（`/api/bili/events`）改用 `apiUrl`；`index.html` 脚本版本号 `20261218a → 20261218b`。
- **服务端令牌 Cookie**：`?token=` / `X-App-Token` 首次通过后设置 `Set-Cookie: app_token=<token>; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`；认证中间件亦接受该 Cookie（`<img>` 等无法带头的资源请求自动通过）。
- **`server.js`**：再减约 60 行（1724 行）；`/api/files`、`/api/sources`、`/api/cache*`、搜索/解析段移除，改由 `transport/http/{search,system}.js` 注册。

### 测试 / 验证
- `tests/contract/api.test.js` 新增第 11 项：`/api/ops` 自省（>=27 项且含参数 schema）、`/api/files`、`/api/sources`、`/api/cache` + 清空、`/api/resolve` 坏链接、空搜索、缺专辑/歌单 id。
- 新增 `tests/contract/auth.test.js`：`host=0.0.0.0 + token` 下，回环免令牌 200、局域网 IP 无令牌 401 `EAUTH`、`?token=` 200 且种下 `app_token` cookie、`X-App-Token` 200、凭 Cookie 200、错令牌 401（无局域网 IP 时自动 skip）。
- `tests/unit/core.test.js` 新增下载任务 `reqId` 透传单测（任务快照 + `task-finished` 事件 + `_emitTask`）。
- `npm test` 通过；`npm run test:unit` 5/5；`npm run test:contract` 12/12（API 11 + 鉴权 1）；`npm run doctor` 0 问题 0 警告（123 条路由、27 个 ops、`docs/ops.md` 一致、98 个前端字面量均匹配）。

### 文档
- 新建/生成 `docs/ops.md`；`docs/README.md` 索引新增 `ops.md`；`docs/architecture.md` §7 的分层说明所提 ops 数由 17 更新为 27（本条目为准）。

## 2026-12-18 — 架构重构：ops 用例分层 + 统一事件总线 + 安全/性能收尾

### 新增（ops 用例层：WebUI 与 CLI 共用同一套 API）
- **`ops/registry.js`**：操作注册表。`define({ name, domain, title, desc, params, cli, run(ctx, params) })`；参数 schema 校验（string/number/boolean/array/object，required/default/enum/min/max/minItems/nonEmpty/maxLen/trim）；统一返回 `{ ok, data, error, code, hint }`；`run()` 永不抛异常，`runSync()` 供同步调用（遇到异步操作返回 `EASYNC`）；`expandPatch/setNested` 支持点号路径配置键。
- **`ops/index.js`**：集中登记全部操作定义（17 个）：`config.get|set`、`library.list|remove|redownload`、`errors.list|remove|redownload`、`tasks.create|list|get|cancel`、`preview.status|start|progress|stop|control`。每个操作只定义一次，HTTP 路由与 CLI 都是薄壳。
- **`app.js`**（根目录）：应用装配点 `createApp({ manager, biliManager, getLastResolved, setLastResolved })` —— 组装 config + lib 服务 + ops 注册表 + EventBus；`server.js` 与 `index.js` 通过它拿到同一套服务与操作。
- **`transport/events.js`**：统一 EventBus（命名空间 `task.* / preview.* / bili.* / log.*`）与一条 SSE 出口 `/api/events?topics=task,preview,bili,log&since=<logId>`；不传 topics 默认 task 且事件名保持旧名（`task-start / song-done …`），其它主题带前缀（`preview.state / bili.task-start / log`）；连接建立先发 `: connected` 注释帧；旧路径 `/api/preview/events`、`/api/bili/events`、`/api/logs/stream` 保留为兼容别名；事件负载尽量附 `taskId / songId`。
- **`transport/http/{config,library,tasks,preview}.js`**：按域拆出的 Express 路由模块（`registerXxxRoutes(app, ctx)`），只做「取参 → 调 ops → 保持旧响应形状」；`server.js` 减少约 420 行（由 2196 行降至 1777 行）。

### 变更（链接三处校验归一）
- `POST /api/config` 的白名单与归一化逻辑从 `server.js` 移入 `ops/config/set.js`（mode=web）；`/config set`（CLI，仍先做点号路径与 `coerceConfigValue` 校验以保留熟悉报错）和 `index.js` 的 `config.set` 改走同一 ops（mode=api/cli，拒绝未知顶层键），不再直接 `config.save` 开后门。`index.js` 导出新增 `ops`。
- `index.js` 的 `tasks/list|get|cancel`、`library/list|remove`、`errors/list|remove|removeMany|clear` 改调 ops 并解包 data，保持原有返回类型；`TASK_EVENTS` 改为引用 `transport/events.js`（不再两份）。
- `ops` 定义带 `cli` 字段声明对应 CLI 命令，供 `tools/doctor.js` 校验「ops 注册了但 CLI/文档没有」。
- 后端监听默认从 `0.0.0.0` 改为 **`127.0.0.1`**（`server.js start()` / CLI `--host` 默认值同步改；`cli/index.js` 帮助文本更新）。仅监听回环时不再打印/上报局域网地址。需要局域网时显式 `--host=0.0.0.0` 或 `HOST=0.0.0.0`：自动生成一次性访问令牌（或 `opts.token` / `NETEASE_APP_TOKEN`），非回环来源访问 `/api/*` 必须带 `X-App-Token` 头或 `?token=`，否则 `401 { ok:false, code:'EAUTH' }`；本机回环请求（TUI/脚本/AMLL 插件）直接放行。
- **`GET /api/config` 不再回传网易 cookie 明文**：返回 `config.cookie: ''` + `hasCookie: boolean`（顶层也附 `hasCookie`）；`POST /api/config` 响应同样脱敏。网页设置页 cookie 输入框改为「留空=不改，输入才覆盖」（placeholder 显示已设置/未登录），保存时为空则不发送该字段；`ops/config/set.js` 层面也把空 cookie 视为不改，旧前端发 `cookie:''` 也不会清掉登录态。
- **`/api/cover-*` CORS 收紧**：新增 `isAllowedCoverOrigin()` 白名单（`tauri://localhost`、`http(s)://tauri.localhost`、`localhost/127.0.0.1/[::1]` 任意端口）；`coverCors()` 对白名单来源回显该 Origin + `Vary: Origin`，无 Origin（本机直接请求/curl）照常放行；非白名单来源（含 OPTIONS 预检）直接 `403`。`/api/cover-video`、`/api/cover-local`、`/api/cover-frame` 统一接入；`/api/health` 只对白名单来源回 ACAO。
- 前端 `public/app.js`：cookie 输入框只显示占位提示不回填明文；保存时为空则不带 `cookie` 字段。

### 性能 / 可靠性
- **`lib/config.js`**：
  - `load()` 热路径不再每次 `statSync`：`fs.watch(data)` 监听 `config.json` 立即失效缓存；无事件时最多每 500ms 探测一次文件指纹（`NETEASE_CONFIG_NO_WATCH=1` 可关 watch）；`save()` 后重置探测时间，紧随其后的 `load()` 零 statSync。`ensureDirs()` 只执行一次。
  - `save()` 改为**原子写**（`.tmp` → `rename`，写前留一份 `config.json.bak`；Windows 偶发 EPERM 退化 copy 并清理 tmp）。
- **`lib/errorlog.js`**：`persist()` 改为 **800ms 防抖 + `.tmp→rename` 原子写**（退出时 exit 钩子补写；导出新增 `flush()`），不再每首失败同步整份重写。
- **`lib/cache.js`**：`TTLCache` 增加代际号 `gen` —— `clear()` 后旧代际在途 Promise 回来不再写回 map（`inflight` 清理只删自己那个 Promise）；stats 增加 `gen`。各域缓存（search/detail/lyric/url）改为**按需读配置**（`resolve` 回调），`/config set cache.api.*.max|ttlMs` 热更新、无需重启；`NETEASE_CACHE_DISABLE=1` 仍可整体关闭。
- **`lib/ffmpeg.js`**：改为按需解析 `getFFmpeg()/getFFprobe()/getFFplay()`（配置 tools.*Path 变了自动重选，未变复用缓存不反复 statSync）；旧导出 `FFMPEG/FFPROBE/FFPLAY` 以 getter 保留兼容（tools/ 脚本无需改）。`lib/` 内 7 个调用方（ascii-art / bili-meta / downloader / dynamic-cover / flac-tail / http-utils / player）改用新函数，改配置后热生效。
- **sqlite 评估结论**：`store.json / errorlog.json / history` 采用 Node 22 内置 `node:sqlite` 迁移风险大于收益（用户数据格式外部可读、现有工具/脚本直接读 JSON、跨版本实验性警告），**本次不采用**；先做防抖 + 原子写（已完成 errorlog/config）。列入 todo 后续评估。

### 工程 / 测试
- **新增 `tests/contract/`**（`npm run test:contract`，`node:test` + `fetch`，无新依赖）：`helpers.js` 用临时 `NETEASE_APP_ROOT` + 随机端口（`port:0`，绑定 127.0.0.1）拉起真实 `server.js` 子进程，测试结束销毁进程与临时目录；`api.test.js` 10 项契约：`/api/health`、`/api/config` GET/POST（脱敏、白名单归一化、cookie 留空不覆盖、落盘检查）、搜索/解析/下载参数校验（联网用例失败自动 skip）、音乐库/错误日志/任务、试听控制、SSE 首帧（`/api/events` 与旧路径）、B 站只读接口非 404、前端 98 个 `/api/*` 字面量全部非 404。
- **新增 `tests/unit/core.test.js`**（`npm run test:unit`）：TTLCache 代际、ops 注册表校验/runSync、config 原子写与缓存、errorlog 防抖落盘（配置/错误日志用临时根目录子进程，不碰真实数据）。
- **新增 `tools/doctor.js`**（`npm run doctor`）：全量 `node --check`、`index.js` 可加载、依赖版本、ffmpeg/ffprobe 版本、目录可写与 config.json 合法、端口占用提示、前端 `/api/*` 字面量 vs 服务端路由差集、ops 注册表 vs CLI 命令表/`docs/cli.md` 覆盖检查；人类可读报告 + 有问题退出码 1。
- `package.json`：`test` 链追加 18 个新文件 `node --check`；新增 `test:contract`、`test:unit`、`doctor` 脚本。

### 文档
- 更新 `docs/architecture.md`（新增 ops/transport/app.js 分层与事件总线说明）、`docs/api.md`（`/api/config` 脱敏、`/api/events` topics、鉴权令牌）、`docs/cli.md`（`--host` 默认值）、`docs/config.md`（热更新/原子写/局域网 token）、`README.md`（启动地址与安全提示）；`todo list.md` 追加 56 起遗留事项。

### 验证
- `npm test` 通过；`npm run test:contract` 10/10 通过；`npm run test:unit` 4/4 通过；`node tools/doctor.js` 问题 0、警告 0（122 条路由、98 个前端字面量、17 个 ops）。
- CLI 非交互：`--port=5399 --no-tui --exec "/config get quality" / "/library --limit=1" / "/jobs" / "/config set nope=1"`（后者按预期报未知配置键错误）；前后 `data/config.json` md5 不变。
- 备份：改动前源码存于 `_refactor_backup/20261218-184345/`。

## 2026-12-18 — 参考项目克隆指南文档（references/）

### 文档
- 新增 `docs/references.md`（参考项目克隆指南）：21 个外部参考仓库的清单（地址 / 本地短名目录 / 体积量级 / 许可证 / 对照内容）、一键 `git clone --depth 1` 命令（克隆到 `references/<短名>/`）、`amll-ttml-db` 大仓库的 `--filter=blob:none --sparse` 稀疏克隆与 raw 直链方案、日常更新/清理命令、`.gitignore` 写法、与调研报告 F1~F15 的对应表。
- 新增 `references/README.md`：说明 `references/` 只放只读参考仓库（不参与构建/运行/测试，不被 `lib/ ops/ transport/ server.js` 引用）；`references/` 目录保留为空壳 + 说明。
- `docs/README.md` 文档索引新增 `references.md` 与《竞品调研-可增添功能-2026-12-18.md》两行；调研报告附录追加克隆指南链接。

## 2026-12-18 — 项目结构整理与模块化拆分（CLI / 路由 / 前端）

### 变更（模块化）
- **`lib/cli/commands.js` 4845 → 3606 行**，按「执行 / 数据 / 排版 / 工具」拆出 4 个零业务依赖模块：
  - `lib/cli/catalog.js`（796 行）：别名表、帮助分组 `HELP_GROUPS/HELP_MORE`、`COMMAND_DOCS`、`COMPLETION_META`、`TUI_RULES/TUI_DEFAULT_VALUES` 与合法值常量；纯数据，`manual` 的补全子命令闭包改为内部 `require('./manual')`。
  - `lib/cli/help-render.js`（266 行）：`wrapHelpText / helpItemLines / helpFooterLines / commandDocLines / inlinePlain / paintInline / renderManualBlocks`，本地 `padWidth` 避免反向依赖 commands。
  - `lib/cli/correct.js`（152 行）：`damerau / fuzzyWord / tokenSpans / flagSpecsOf / subsOfCmd / SUBSEQ_RULES / FLAG_VALUE_RULES`，供 `/fuck` 的 `fixCommandLine()` 使用。
  - `lib/cli/config-utils.js`（118 行）：`collectConfigPaths / configPathInfo / coerceConfigValue / setNested / maskConfigValue`（依赖 catalog + correct 的 `damerau`）。
  - commands.js 顶部统一从这四个模块解构导入，移除重复常量定义。
- **`server.js` 2794 → 2196 行**，路由按业务域拆出 `lib/server/`：
  - `lib/server/bili-routes.js`（497 行）：`/api/bili/*` 全部路由（登录/多账号/收藏夹/搜索/解析/下载/音乐库/元数据/封面代理/SSE），导出 `registerBiliRoutes(app, ctx)`，依赖从 ctx 注入（`wrap / config / bili / biliAccounts / biliMeta / biliLibrary / biliManager`）。
  - `lib/server/log-routes.js`（153 行）：`/api/logs`、`/api/logs/stream`、`/api/logs/clear|level|sample`、`/api/web-themes`、`/api/debug/info`，导出 `registerLogRoutes(app, ctx)`（注入 `wrap / config / logger / webThemes / platforms / store / errorlog / manager / cache / fs / path / publicDir / port / getLastResolved`）；`package.json` 改为模块顶部静态 `require('../../package.json')`。
  - `server.js` 只在原位置调用两个注册函数；路由注册顺序、路径、方法不变。
- **`public/app.js` 3899 → 3553 行**，前端拆为基础层 + 调试面板：
  - `public/js/core.js`（164 行）：`$ / state / navSeq·navTicket·navStale / loadBackground / api / isImeEnter / fmtDur / fmtSize / esc / toast / hms`。
  - `public/js/debug.js`（201 行）：`dbg / DBG_RANK / dbg* / openDebug / closeDebug` 后端日志调试面板。
  - `public/index.html` 加载顺序改为 `js/core.js?v=20261218a` → `js/debug.js?v=20261218a` → `app.js?v=20261218a` → `bili.js`；三份脚本顶层声明无重复。
- **根目录整理**：未引用的旧中间产物 `_tmp_stop.cmd.utf8` 移入 `trash/legacy/` 并登记到 `trash/README.md`（`_stop_service_new.cmd` 因文件系统拒绝移动仍留在根目录，同样未被任何代码引用）。

### 文档
- 新增 **`docs/architecture.md`**：分层图、目录与模块职责、CLI / HTTP / 前端三条链路、依赖边界表、新增功能检查清单、本次重构记录。
- `docs/README.md` 索引加入 `architecture.md` 并更新架构树（`lib/server/`、`lib/cli/`、`public/js/`）；`README.md` 目录结构树同步。
- `package.json` 的 `test` 链增加 8 个新模块的 `node --check`。

### 验证
- 重构前用 33 条 CLI 命令（`/help*`、`/manual*`、`/tui`、`/config*`、`/jobs*`、`/fuck --dry`、`/unknowncmd` 等）录制输出快照，重构后逐字符对比：**33/33 完全一致（diff 0）**。
- 服务端路由表快照：重构前后均为 **122 条且集合完全一致**；对拆出的路由做真实请求冒烟（`/api/health`、`/api/debug/info`、`/api/logs`、`/api/web-themes`、`/api/bili/login-status|accounts|favorites|tasks|library` 全部 `200 ok=true`）。
- 前端无头 Chrome（CDP）加载首页：`Runtime.exceptionThrown` 0、console error 0；脚本顺序正确，`state/api/toast/fmtDur/hms/esc/dbg/openDebug/dbgOpenStream/addLog/loadBackground/renderSongs` 全部为已定义类型。
- `npm test` 通过；`data/config.json` 未被测试改动。

## 2026-12-18 — `/jobs` 支持查看下载任务进度与详情

### 新增
- **`/jobs` 纳入下载任务**（原来只看 `/songcheck` `/albumcheck` 后台检查）：
  - `/jobs` 无参数：列出所有运行中任务——下载任务按顺序编号 `D1`、`D2`…，后台检查保持 `#1`、`#2`…；标题给出各类数量与详情入口提示；没有任何运行中任务时提示 `/tasks` 及最近一个下载任务（可用 `/jobs <task_id>` 查看详情）。
  - 下载任务卡片（紧凑）：`D1 任务名 · 运行中 · task_xxx · 已跑 1:02` + 真彩渐变进度条（与 TUI 进度区同一套 `renderBar`）+ 百分比 + `已处理/总数 首` + 成功/失败 + 预计剩余（30 秒滑动窗口速度，复用 `downloadSpeedInfo()`）+ 速度（首/分）+ 概况（并发 / 正在下几首 / 跳过 / 重复 / 强制重下 / 整专辑 / 动态封面数）+ 设置（源 / 音质 / 子目录）+ 当前（来自 `song-start` 维护的并发曲目表 `taskActive`，最多列 6 首；`taskNow` 兜底）+ 下载后自检子进度条（百分比 / 已判定统计 / 已修标签歌词 / 错误）。
  - `/jobs D1` 或 `/jobs <完整 task_id>`（已完成 / 已取消也能查）详情：输出目录（`downloadDir + subDir`）、各阶段平均耗时（取链 / 下载 / 校验 / 注入，基于 `results[].timing`）、平均速度（MB/s + 已写入体积 / 用时）、最近完成 6 首（源 / 实际音质 / 体积 / 单首耗时）、失败清单（最多 8 条含原因）、跳过清单（前 6 首）、动态封面数量；任务完成/取消后 `verify` 状态、已处理数量等照常展示。
  - 分类过滤：`/jobs 下载`（`dl` / `d`）只看下载任务，`/jobs 检查`（`bg`）只看后台检查；`/jobs 1`、`/jobs D1` 仍可单独看详情；找不到编号时列出可用编号并提示下载任务用 `D1` 或完整 id。
- **`lib/downloader.js` 的 `publicTask()` 补 `subDir`**：`/jobs` 详情能显示精确输出目录与子目录名。
- **命令文档/补全**：`COMMAND_DOCS.jobs` 更新为 `/jobs [D编号 | 编号 | 任务id | 下载 | 检查]`（含参数卡与示例）；`HELP_MORE` 行同步；`COMPLETION_META.jobs` 给出 `D1 / D2 / 下载 / 检查` 子命令补全。

### 修复
- **现象**：下载任务结束日志里的「成功」数在有失败时偏少（例如 8 成功 1 失败显示「成功 7」）。
  原因：`watchTasks` 的 `task-finished` 用 `t.done - t.failed`，但下载器 `done` 只统计成功（失败单独计入 `failed`），失败数被重复扣了一次。
  修法：改成直接输出 `t.done`；同时进度显示统一为「已处理 = 成功 + 失败」口径，有失败时同时写明 `成功 N · 失败 M`（`/jobs` 卡片 + TUI 进度区），避免百分比与 `x/y 首` 对不上。

### 文档
- `docs/cli.md`：`/jobs` 命令表行重写；新增「下载任务进度与详情（`/jobs`）」小节（列表/详情/过滤/口径/数据源），后台检查小节交叉引用。
- `docs/tui-manual.md`：进度区与后台任务章节补充 `/jobs` 下载详情用法与 FAQ。
- `README.md`：检查项指引更新为 `/jobs` 同时覆盖下载与后台检查。

### 验证
- 31 项断言全 PASS：列表含 `D1`/进度条/69% · 9/13 首 · 成功 8 · 失败 1/概况/设置/并发曲目（事件驱动 `晴天 [unm] · 七里香 [qq]`）/自检子进度/提示；`/jobs D1` 含输出目录/四阶段均值/平均 MB/s/最近 6 首/失败原因/跳过清单/封面；完整 task id 查已完成任务；`下载`、`dl`、`检查` 过滤；混合列表同时含 `D1` 与 `#1`；`/jobs 1` 后台详情不回归；不存在编号/非法参数提示；空任务提示；`/help jobs` 参数卡与 `COMPLETION_META.jobs`。
- 测试前后 `data/config.json` 未改动；`npm test` 通过。

## 2026-12-18 — TUI 现代进度条 + 实时任务进度区（todo 11）

### 新增
- **统一现代进度条 `lib/cli/progress.js`**（零依赖，供 TUI / `/jobs` / `/tasks` 共用）：
  - `renderBar(ratio, width, opts)`：8 分格精度（整格 `█` + 边界半格 `▏▎▍▌▋▊▉`）、真彩横向渐变（按当前终端主题调色板取色：下载 `accent→mauve→accent2`，后台 `teal→blue→green`，不写死颜色）、进行中流光高亮（1.6s 扫过）、0% 轨道脉冲点、完成后静止；`ratio=null` 显示来回滑动的 indeterminate 光条；宽度恰为 `width` 列、支持自定义 `reset`（放进带底色行时不清行底色）。
  - `fmtEta()` / `fmtRate()`：人话剩余时间与速度（首/分）。
- **TUI 实时任务进度区**（`lib/cli/tui.js`，日志区下方，最多 3 行，无任务完全不占行）：
  - 下载任务行：`↓ 下载 <任务名> · <条> 62% · 8/13 首 · 剩 2分10秒 · 当前曲目 [来源] · 校验 <子条> 40% · ≈N首/分`（有失败追加 `败N`；信息多时右侧先截断，当前曲目优先保留；自检进度画独立小子条）。
  - 后台检查行（`/songcheck` `/albumcheck`）：`⚙ 任务 #编号 · [1/4] 阶段 · <条> 45% · 90/200 首 · 剩 45秒 · 当前对象 · 附加统计`；尚无细分进度时按步骤号给阶梯进度或 indeterminate 光条。
  - 布局随进度区自动收缩日志区（`liveRows` 扣行），屏幕总行数恒等于终端高度；候选菜单、输入行、状态栏位置不变；任务多于 3 个时末行追加 `…还有 N 个任务（/tasks /jobs）`。
  - 动画：`ui.tui.progressAnimate`（默认 true）时只要存在运行中任务就每 120ms 自动刷新一帧；无任务 / 关动画 / 面板停止后不刷新（`unref`，不额外占 CPU）。
- **`createCommands().liveProgress(now)`**：汇总 `api.tasks.list()` 中 `running` 下载任务与 `bgJobs` 运行中后台检查，返回结构化条目（`kind/name/ratio/done/total/unit/failed/etaMs/speed/phase/detail/extra/verify`）；下载任务按 30 秒滑动窗口采样 `(done+failed)` 算速度与 ETA，`song-start` 事件记录当前曲目（`taskNow`，`task-finished` 清理），`bgJobs` 复用 `jobEta()`。
- **`ui.tui.progress` / `ui.tui.progressAnimate` 两项配置**（`lib/config.js` DEFAULTS + `TUI_RULES`；`/tui` 即时热更新）：`progress=false` 整块隐藏、`progressAnimate=false` 静态显示。
- **`/jobs` 任务卡与 `/tasks` 列表改用同一套进度条**：`jobProgressCard` 的进度行换成 `renderBar(pct, 18, { palette:'job' })`，`/tasks` 运行中任务带 14 列 `download` 渐变进度条与百分比。

### 文档
- `docs/tui-manual.md`：屏幕布局加入进度区示意 + 新增「实时任务进度区」小节（样式 / 两条任务行字段 / 3 行上限 / 动画 / 数据来源）；配置章 14→16 项表补 `progress` / `progressAnimate`；推荐组合与 FAQ 补相关条目；`docs/config.md` §4.1（16 项 + 进度区说明）、`docs/cli.md` 命令表与 §7.2、`README.md`、`docs/README.md` 同步；`package.json` 的 `test` 增加 `node --check lib/cli/progress.js`；`todo list.md` 第 11 条勾选。

### 验证
- `renderBar`：宽 8/10/16/22 × 比例 0/0.01/0.42/0.5/0.995/1 全部 `strWidth===width` 且仅含块/轨道字符；42% 为 8 整格 + `▍` + 11 轨道；0% 全轨道、100% 全满；流光随时间变化、静态不变化；indeterminate 移动且宽度准确；自定义 reset 不带 `0m`。
- 命令层：`/tui` 列出并可改/重置 `progress`、`progressAnimate`；伪造下载任务调用 `liveProgress`：比例 0.5→0.8、校验子比例 0.4、采样速度与 ETA 生效、任务消失后条目清空；伪造 `bgJobs`：比例 0.25、ETA、阶段/当前对象正确，无细分进度时 `[1/4]` 阶梯比例 0；`/jobs 7` 卡片与 `/tasks` 输出含渐变块进度条。
- TUI 伪 TTY 截帧（100×24）：进度区出现在日志区下方（行 20/21、底色 surface0）、下载/后台两条内容与 `校验 40%`/`剩 45秒` 完整、无 `undefined`；总行数仍 24；动画开启 420ms 内自动多帧、关闭 `progress` 后进度区消失且无自动帧、`progressAnimate=false` 静态显示且无自动帧、无任务时保持安静。
- `node --check`（含 `progress.js`）、`npm test` 通过；测试前后备份还原 `data/config.json`。

## 2026-12-18 — TUI 完整手册：`docs/tui-manual.md` + `/manual` 命令

### 新增
- **`docs/tui-manual.md`（TUI 完整手册，11 章）**：启动与进入（三种启动方式 / TTY 降级 / 退出与重启）· 屏幕布局（标题栏 / 日志区 / 候选行 / 输入行 / 状态栏逐字段 + 五段示意图）· 快捷键（全表）· 输入行与历史 · Tab 补全（四种补全位置 + 别帮倒忙规则 + 示例）· 日志阅读与滚动（缓冲容量 / 过滤 / 暂停 / 清空 / 回看）· 面板配置（14 项速查表 + 推荐组合）· 命令与帮助（语法 / 帮助体系 / 常用命令分类 / `/fuck`）· 后台任务与播放 · 排错 FAQ（17 条现象→处理）· 相关文档。每章开头有隐藏锚点 `<!-- id:… -->` 与一句话摘要。
- **`lib/cli/manual.js`**：读取 / 解析手册（零依赖纯逻辑）——按 `##` 切章、解析块（段落 / `###` 小标题 / `-` 列表 / `>` 引用 / ``` 代码块 / Markdown 管道表）、`splitTableRow`、`isTableSeparator`；文件按 `mtime+size` 缓存，改 md 即时生效；导出 `loadManual` / `parseManual` / `manualFile` / `MANUAL_REL`。
- **CLI `/manual`（别名 `/man` `/手册`）**：
  - 不带参数：目录卡——手册简介 + 11 章「标题 + 一句话摘要」+ 用法提示（`/manual <章节|编号|关键词>` / `/manual all` / 原文路径）。
  - `/manual <章节|编号|关键词|all>`：按编号、id、标题/摘要（大小写不敏感）匹配；如 `/manual 快捷键`、`/manual 5`、`/manual faq`、`/manual Tab`、`/manual all` 输出全本（一条多行日志，PgUp/PgDn 翻看）。
  - 找不到章节时给近似建议：编辑距离 + 共有汉字加分（`快睫` → 快捷键，而不是「启动」），并列出全部章节。
  - 渲染：`renderManualBlocks()` 把结构化块转成带主题色的行——段落/列表按宽度折行（续行悬挂对齐）、代码块蓝字（`#` 注释灰）、引用灰竖线、两列及多列表格用 `helpItemLines` 对齐（说明列折行）、`paintInline()` 行内 `**粗体**` → strong、`` `代码` `` → 蓝色，跨行拆开的残留标记自动清掉不露半截符号；章节正文跳过首段引用（已作摘要显示，不再重复）。
  - 接入命令体系：`COMMAND_ALIAS`（`manual` `man` `手册`）、`COMPLETION_META`（`subs` 动态读手册章节标题，补全可补章节）、`COMMAND_DOCS`（`/help manual`、`/manual --help` 参数卡）、`HELP_MORE` 行、`/tui` 卡片页脚提示 `/manual 面板配置`。
- **`fuzzyWord()` 放宽中文短词**：2 个及以上汉字的输入允许 2 步编辑距离（`快睫` → `快捷键`），英文短词仍按原规则；`/fuck` 现在也能把 `/manual 快睫` 改成 `/manual 快捷键`。

### 文档
- `docs/tui-manual.md` 新增；`docs/README.md` 索引补 `tui-manual.md` 并更新 `config.md` 摘要；`docs/cli.md` 头部指向手册、命令表新增 `/manual` 行、§5 补手册入口；`docs/config.md` §4.1 补手册链接；`README.md` CLI 简介与命令表补 `/manual` 与手册链接；`package.json` 的 `test` 增加 `node --check lib/cli/manual.js`。
- `todo list.md` 第 26 条补记「TUI 完整手册 + /manual」。

### 验证
- 手册解析：11 章、id 顺序 `start,layout,keys,input,complete,logs,config,commands,jobs,faq,docs`、每章 brief 非空；边界用例（标题/引用/列表/代码块/表格）块类型正确。
- `/manual`：目录含全部 11 章标题且每章摘要只出现一次；`快捷键` `补全` `配置` `文档` `faq` `3` `5` `6` 全部命中对应章节并渲染非空（逐章循环全过）；`/manual 快睫` 提示「是不是想找「快捷键」？」；`/manual all` 631 行 / 约 31.8k 字符、含全部章节头、无残留 `**` 或反引号；`/manual --help`、`/help manual` 参数卡正常。
- 补全：`/manual 快` → `快捷键`；`/manual ` 列出 `all` + 各章标题；`/fuck --dry "/manual 快睫"` → `/manual 快捷键`；回归 `/fuck`（`hlep`、`shufle`、`forc`、`spotfy`、`canvas of`、`loop of`、错误信息兜底 `qaulity`）全部通过。
- `node --check`（含 `lib/cli/manual.js`）、`npm test` 通过；测试未写入 `data/config.json`（手册命令只读）。

## 2026-12-18 — 面板可配置 + 配置点号路径 + 每个命令的详细参数（todo 26）

### 新增
- **终端面板可配置 `config.ui.tui`（14 项）+ `/tui` 命令**：
  - 配置项（`lib/config.js` DEFAULTS）：`throttleMs`（重绘节流 10~500ms）、`clock`、`levelTag`、`moduleTag`、`wrap`（折行 vs 单行截断）、`maxLines`（500~20000）、`maxEntries`（200~10000）、`historySize`（20~2000）、`ghost`、`menuDesc`、`hints`、`playback`、`header`、`playTime`。
  - `/tui`（无参看全部：当前值/默认/范围/说明；`/tui 键=值 ...` 改多项；`/tui reset [键...]` 恢复默认）与 `/config set ui.tui.<键>=<值>` 等价、共用 `TUI_RULES` 校验（bool 认 `true/false/1/0/on/off/开/关`；数字越界报错；键名打错给最近似建议）。
  - **立即热更新**：`lib/cli/tui.js` 新增 `settings` / `applySettings()` / `getSettings()` / `normalizeSettings()`；`cli/index.js` 的 `createCommands({ onTui })` 把新设置推给 `tui.applySettings()`（合并→裁剪原始终条目与历史→`rebuildDisplay()` 重排→`markDirty()` 重绘）。
  - 渲染改造：抽出 `formatEntry()` 统一「时间戳 / 级别标签 / 模块标签 / 折行」前缀与续行对齐（`rebuildDisplay()` 与增量 `onLog()` 共用，去掉两处重复逻辑）；`header=false` 顶栏留空占位保持行数；`playback` / `hints` 分段拼状态栏；`ghost=false` 不算/不画浅灰提示；`menuDesc=false` 不占说明列；`throttleMs` 用于 `markDirty` 定时器；`historySize` / `maxEntries` / `maxLines` 生效。
- **`/config get <键>` 与 `/config set` 点号路径**：
  - `/config get <点号路径>` 读单项：普通值一行 `key = value（默认 …）`；对象展开多行 JSON；`cookie/token/spDc/secret/password` 字段打码为 `***（已设置）`。
  - `/config set ui.tui.clock=false`、`proxy.enabled=false`、`preview.amll.port=11445`、`log.level=debug`、`log.maxEntries=5000`、`ui.cliTheme=gruvbox` 等嵌套项直接改；键名逐层按 DEFAULTS 校验（含 Damerau 近似建议，`qulity` → 是想写 `quality`？），类型/枚举/范围校验统一走 `coerceConfigValue()`（音质 7 档、日志级别、17 套终端配色、8 套网页主题、glass 四档、端口 0~65535、`log.maxEntries` 200~20000、`ui.tui.*` 走 TUI_RULES）；对对象赋值（`ui.tui=1`）报「是一组配置，请写到更细的键」。
  - `set` 后即时生效：`ui.tui.*` 推面板重绘；`log.level` 调 `logger.setLevel`；`log.maxEntries` 调 `logger.resetBufferCache()` 立刻换缓冲上限（日志模块 `bufferMax()` 改为读配置，缓存 1 秒，环境变量 `NETEASE_LOG_BUFFER` 优先）。
- **新增配置 `log.maxEntries`**（默认 3000，200~20000，立即生效）：`lib/logger.js` 的内存环形缓冲上限从常量改为可配置（`bufferMax()` / `resetBufferCache()`），`recent()`、`stats().bufferMax` 同步。
- **嵌套配置深合并**：`lib/config.js` 的 `load()` / `save()` 补 `ui.tui`、`ui.quote`、`log`、`songSync` 的逐项合并（以前 `log` / `songSync` 局部写会整块覆盖，`ui.tui` 单写一项会丢其它项）。
- **每个命令的详细参数卡（59 个命令全覆盖）**：
  - `COMMAND_DOCS`：每个命令记录 `usage / desc / subs / opts / eg / see`；`/help <命令>`（别名、大小写都认）输出「标题（别名）+ 用法 + 说明 + 子命令 + 参数 + 示例 + 相关」。
  - 任意命令后加 `--help` / `-h` 同效且**不执行**（`/dl 1 --help` 只打参数卡，不建下载任务；`/help --help` 显示 help 自身参数卡）。
  - 修复：Tab 补全给出的规范化主名 `/searchAlbum` `/searchArtist` `/searchPlaylist` 以前在执行侧 `resolveName()` 里查不到（alias 表只有小写缩写 / commands 键是驼峰）而报「未知命令」，现在按小写匹配命令键可执行。
- **补齐一批实际参数（并同步 COMPLETION_META 补全与 /fuck 纠错）**：
  - `/s` `/sa` `/sg` `/spl`：`--page=N`（offset=(page-1)×limit，结果显示页码，`/s` 顺带回显总数）。
  - `/p` `/platform`：`--page=N`（透传 `searchPlatform` 的 page）。
  - `/dl`：`--label=任务名`（任务显示名覆盖默认 `CLI：…`）。
  - `/lyric`：`--lines=N`（0=全部）、`--offset=±毫秒`（时间轴平移，透传 `getLyric` offsetMs）、`--trans` / `--raw`（打印翻译歌词）；显示词曲作者。
  - `/q`：`--from=N`（起始编号）、`--limit=N`（单独=以当前为中心取 N 首；配 `--from` = 往后数 N 首）；标题显示 `当前显示 a–b` 与前后跳转提示。
  - `/log`：`--mod=`（别名 `--module=`，模块过滤）、`--since=ID`。
  - `/library` / `/errors`：`--limit=N`（默认 30，1~500）；`/errors clear` 清空失败记录。
  - `/seek`：支持百分比（`/seek 50%` 按整首时长折算）。
  - `/albumcheck`：新增 `--deep-integrity` 透传；NUMERIC_OPTS 新增 `from / lines / offset / since` 校验。
- **日志缓冲/面板联动**：`ui.tui.maxEntries` 只裁剪面板自身缓存；`log.maxEntries` 是全局日志环形缓冲（网页 🐞、`/log`、TUI 同一份）。

### 文档
- `docs/config.md`：§1 加 `get` 与点号示例；§4 重写为「点号路径改嵌套 + 4.1 TUI 14 项表 + 4.2 其它嵌套段速查（补 dynamicCover 与 tools/timeouts/log.maxEntries）」；FAQ 更新。
- `docs/cli.md`：`/help` 详细参数卡与 `--help`、`/tui` 行、`/config get`、各命令新参数、新增 §7.2.1「面板可配置项」；去掉「点号写法不生效」旧说明。
- `README.md`：CLI 简介补详细参数卡 / `/tui` / 点号配置；命令表补 `/tui`、`/config get`、`/q` 范围。
- `todo list.md`：第 26 条勾选并写完成摘要。

### 验证
- 自测脚本（临时备份并在结束后还原 `data/config.json`）：`/tui` 卡片、`/tui clock=false wrap=off throttleMs=80 historySize=50` 生效 + `onTui` 收到推送、默认值保留；非法值（`clock=maybe`、`throttleMs=2`、未知键、拼写建议）全部被拒；`/config get ui.tui|ui.tui.clock|cookie`（对象/叶子/打码）；`/config set ui.tui.historySize=300`、`preview.amll.port=11445`、`log.maxEntries=1500`（`bufferMax()===1500`）、`log.level=debug`（立即切换）、`ui.cliTheme=nope`/`log.level=verbose`/`qulity`（建议 `quality`）/`ui.tui=1`（拒绝）等 36 项断言全部 PASS；`/help dl`、`/dl --help`（无下载任务创建）、`/h tui`、`/help all`、`/help 后台`；59 个命令 `/<命令> --help` 全部有参数卡、全部在 COMPLETION_META 里。
- TUI 渲染模拟（伪 TTY + 截帧）：全关设置帧无标题栏/无时间/无级别与模块标签/无状态栏曲目与快捷键；`applySettings` 打开后同一帧出现标题栏、`HH:MM:SS INFO [cli]`、续行对齐、状态栏曲目与快捷键；`normalizeSettings` 越界裁剪（throttleMs 99999→500、maxLines 1→500）。
- `node --check` 通过（config/logger/tui/commands/cli-index）；`npm test` 通过。

## 2026-12-18 — 歌曲自检：整张专辑封面按多数统一

### 新增
- **专辑级封面判定与统一**（todo 25，`tools/song-sync.js` 的 `--cover` / `--fix-cover` 自动生效，无需新参数）：
  - **分专辑**：逐首判完后按「专辑」分组——同一物理目录 + 同一专辑标签；`lo-fi / 128k / 单专 / 歌手` 等合集目录（以及直接扫的根目录）里平铺的歌只按标签拆，没标签的不参与；普通专辑目录里标签空/乱码的歌并入该目录的主标签；分组少于 2 首不处理。
  - **定封面**：各首内嵌封面用已有 `imageHash` 算出的 16×16 灰度 aHash 做聚类（相似度 ≥ 0.92 算同一张），**取成员最多的簇（曲目占比最高的那张图）作为整张专辑封面**；要求多数簇 ≥ 2 首且无并列第一，否则记 `meta.album.verdict = ambiguous`，不擅自动。
  - **判定写入 `meta.album`**：`{ name, size, share, images, verdict }`；`verdict` = `consistent`（本来就同一张，保留逐首官方判定）/ `member`（多数簇成员，即使单曲官方判 `wrong` 也以专辑多数为准，原判定留在 `cover.officialStatus` 并标 `albumOverride: true`，`meta.notes` 说明）/ `mismatch`（用了少数图，`cover.status = album_mismatch`）/ `missing`（缺封面）/ `ambiguous`（无明确多数）/ `no_cover`。
  - **修复**：`--fix-cover` 时从多数簇选一首导出内嵌封面当母图（`extractCover`），对 `mismatch` / `missing` 的歌复用 `writeCoverFromFile`（原 `writeCover` 拆出文件版）替换封面流：同样校验时长差 < 0.3s 且新封面与母图相似度 ≥ 0.92，旧封面导出备份到 `data/song-sync-cover-backup-<ts>/<rel>.png`，失败保留原文件记 `fixError`；成功记 `cover.fixed / cover.albumFixed / cover.after` 并更新缓存 mtime/哈希。多数簇成员不动。
  - **单曲官方修复保留**：移出逐首循环，改到专辑阶段之后统一处理，仅针对 `consistent / ambiguous / no_cover / 单曲` 里 `cover.status` 为 `wrong / missing`（联网、有官方 URL）的歌；被专辑多数接管的歌不重复修，避免单曲官方误匹配把专辑封面又改乱。
  - **缓存**：`meta.cover` 新增 `hash`（本地封面哈希，离线也有）；旧格式缓存没有这个字段会被判为未命中重查一次。专辑阶段结果写回 `data/song-sync-cache.json`。
  - **统计/展示**：`tools/song-sync.js` 汇总多打一行「专辑封面：多图专辑 N 张（按多数已统一 x 首、待统一 y 首）· 原已一致 z 张 · 无多数 w 张」；`coverBad` / CLI 的 `metaIssue` 收录 `album_mismatch`；`tools/song-sync-cli.js` 结果卡在 `--cover` 模式下新增「专辑封面」行，问题列表把 `album_mismatch` 显示为「封面与专辑多数不一致（xx% 曲目用另一张）」，`problems` 原因里也含 `album_mismatch`。
  - 顺手修正：`--fix-cover`（不带 `--apply`）时开头误显示「仅体检（dry-run）」、结尾误报「未写任何文件」的文案 → 改为「执行修复」并显示封面改写数。

### 文档
- `README.md`：歌曲自检「封面 + 完整元数据」小节补「专辑级封面统一」规则（分组、选图、判定、修复、离线），参数表 `--cover` / `--fix-cover` 说明同步更新。
- `todo list.md`：第 25 条勾选并记完成摘要。

### 验证
- `node --check tools/song-sync.js`、`node --check tools/song-sync-cli.js` 通过。
- 合成 12 首测试库（多数专辑 2A+1B+1 缺、一致专辑 2A、打平专辑 1A+1B、`lo-fi` 合集两专辑各 2 首）`--offline --cover`：多数专辑判 `member/member/mismatch/missing`（share 0.5、images 2），一致/合集专辑 `consistent`，打平 `ambiguous`，`lo-fi` 两专辑按标签各成一组未被互串。
- `--offline --cover --fix-cover`：多数专辑两首异图/缺封面被写成母图（`cover.fixed/albumFixed`，旧图成功备份），其余专辑零改动；`--refresh` 复检 4 张专辑全部 `consistent`，两首修复歌哈希与多数簇一致（`1111…`）。
- 直接扫单张专辑目录（含 1 首专辑标签为空的歌）：空标签并入目录主标签组，组内 3A+1B+1(空标签B)=5 首判 share 0.6，`mismatch` 两首；根目录下不同标签的散歌各自成组，`meta.album` 未生成（单首不成专辑）。
- 经 `tools/song-sync-cli.js <目录> --cover` 跑通结果卡，新增「专辑封面」行显示正常；测试后已清理临时备份目录并还原 `data/song-sync*.json`。

---

## 归档

- [archive/work-log-2026-12-09_2026-12-14.md](./archive/work-log-2026-12-09_2026-12-14.md)：2026-12-14 及更早的条目（63 条）。本文件只保留 2026-12-15 起的最近记录；后续按季度把更早的条目移入 `docs/archive/work-log-YYYY-QN.md`。
