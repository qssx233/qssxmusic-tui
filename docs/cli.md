# CLI 与源码启动

> 面向：日常使用、排查问题、以及在终端里批量干活的人。
> 相关文件：`cli/index.js`（入口）、`lib/cli/tui.js`（日志面板/行编辑）、`lib/cli/commands.js`（命令实现）、`lib/cli/manual.js`（`/manual` 读取解析）、`lib/browser.js`（开浏览器）。
> 终端面板（TUI）的完整使用手册见 **[tui-manual.md](./tui-manual.md)**；程序内随时用 `/manual`（目录）、`/manual <章节>`、`/manual all` 阅读。

## 1. 改了什麼（与原 exe 流程的对照）

| | 以前 | 现在 |
|---|---|---|
| 启动 | `pkg` 打包出 `netease-downloader.exe` → 双击 | `npm start` / `node cli/index.js`，**源码直接跑** |
| 改代码 | 重新编译 exe 才生效 | 保存即生效，重启进程即可 |
| 界面 | 只有浏览器 | 浏览器 + **CLI 日志面板**（同时） |
| 无界面调用 | 只能自己拼 curl | `require('…/index.js')` 直接调函数 |
| 核心逻辑 | — | **完全没动**：仍是原来的 `lib/*` 与 `server.js` 路由 |

打包 exe 的能力保留（`npx pkg …` 仍可用），只是不再是唯一路径。

## 2. 三种启动方式

```bash
# ① 推荐：CLI 全屏模式（日志面板；默认不开浏览器，要开加 --open）
npm start
node cli/index.js

# ② 普通命令行（日志直接滚屏，仍可交互）
node cli/index.js --no-tui

# ③ 只起 HTTP 服务（等价于改造前的 node server.js，端口 8088）
node server.js
```

| 方式 | 界面 | 默认端口 | 自动开浏览器 |
|---|---|---|---|
| `npm start` | 全屏 TUI | 5273 | 否（加 `--open` 才开） |
| `--no-tui` | 普通终端 | 5273 | 否（加 `--open` 才开） |
| `node server.js` | 仅浏览器 | 8088 | 否 |

双击 `启动CLI版.cmd` 等价于 `node cli/index.js --port=5273`（首次会自动 `npm install`）。
端口优先级：`--port` > 环境变量 `PORT` > `config.appPort`（非 0）> 入口默认（CLI 5273 / 裸跑 8088）。
`appPort` 可在网页设置或 `/config set appPort=5274` 里改，重启生效，详见 [config.md](./config.md)。
`启动下载器.cmd` / `启动EXE版.cmd` **已废弃**（前者只起 HTTP、后者依赖旧的 pkg exe 产物），
已移入 `trash/legacy/`，需要时按 `trash/README.md` 还原。

### 2.1 浏览器什么时候才打开

不是「进程一起来就弹浏览器」，而是**等服务真正就绪**：

```
server.start()
   ↓  HTTP 已 listen + UNM 代理已拉起 + 音乐库补录完成
界面先渲染（TUI/普通模式立即可见、可输入命令）
   ↓
轮询 GET /api/health（400ms 一次，最多 20s）
   ↓  { ok: true } 通过
再等 600ms（settle，让后台 relabel 等收尾）
   ↓
调起默认浏览器 → 面板里打印「服务就绪（xxx ms · 探测 n 次）：UNM 在线、ffmpeg 可用」
```

- 实现在 `lib/ready.js` 的 `waitForReady()`，`cli/index.js` 的 `openAfterReady()` 调用它。
- 探测失败（超时）**仍会打开浏览器**，只是打一条 warn：「若页面报错，稍后刷新即可」。
- `--exec` 模式**完全不打开浏览器**（自动化跑一条命令就退出）。
- 端口已被本程序占用时，`启动CLI版.cmd` 不再直接 `start http://…`，而是调
  `node tools/open-when-ready.js --port=<port>`，同样是等健康检查通过再开。

### 2.2 改 `.cmd` 前必须知道的事

这三个批处理文件是 **GBK(936) 编码 + CRLF 行尾 + 不写 `chcp 65001`**，不是随手存的 UTF-8。
原因：cmd.exe 在中文 Windows 下按 936 逐行读批处理文件，若文件是 UTF-8/LF 行尾，中文行会被拆成
乱码片段当命令执行（`'data"' 不是内部或外部命令`、`'鎵ц' 不是内部或外部命令`），跟 Node 无关。

```bash
node tools/cmd-encode.js --check             # 校验（列出不合规文件与原因）
node tools/cmd-encode.js 启动CLI版.cmd        # 就地转 GBK + CRLF（已 GBK 会拒绝，不会越修越坏）

# 推荐：改 UTF-8 模板再生成
vim tools/cmd-src/启动CLI版.cmd.utf8
node tools/cmd-encode.js tools/cmd-src/启动CLI版.cmd.utf8 启动CLI版.cmd
```

参数：`启动CLI版.cmd [端口] [其它 CLI 参数]` —— `启动CLI版.cmd 5274`、`启动CLI版.cmd 5273 --open`
（第一个参数只有纯数字才当端口；启动后不会自动弹浏览器，需要时加 `--open`）。

## 3. 启动参数

| 参数 | 说明 | 示例 |
|---|---|---|
| `--port=<n>` | HTTP 端口，默认 5273（裸跑 `server.js` 是 8088）；也可用 `config.appPort` 设默认 | `--port=5274` |
| `--host=<ip>` | 监听地址，默认 `0.0.0.0`（局域网/手机可访问） | `--host=127.0.0.1` |
| `--open` | 启动就绪后自动打开浏览器（**默认不开**）；旧的 `--no-open` 仍兼容，等于不写 | `node cli/index.js --open` |
| `--no-tui` | 不用全屏面板，改普通命令行 | `npm run start:plain` |
| `--no-web` | 纯 CLI 模式：不启动也不加载 HTTP 服务（等同 `config.cli.noWeb=true`，环境变量 `NETEASE_CLI_NO_WEB=1` 同样生效）。关闭后 AMLL 同步、动态封面插件（`/api/cover-*`）、手机网页端、`/open` 不可用；下载 / 试听 / 音乐库 / 定时调度照常 | `node cli/index.js --no-web --no-tui` |
| `--web` | 强制启动 HTTP 服务（覆盖 `config.cli.noWeb=true`） | — |
| `--no-art` | 启动画面不画点阵图（只留启动提示 + 状态 + 一言） | `node cli/index.js --no-art` |
| `--level=<lv>` | 启动时的日志级别 `debug/info/warn/error` | `--level=debug` |
| `--exec="<命令>"` | 跑一条命令后退出（自动化/自测） | `--exec="s 晴天 --limit=3"` |
| `--quiet` | 不打印启动横幅 | — |
| `-h, --help` | 帮助 | — |

> ⚠️ 在 **Git Bash** 里传 `--exec="/status"` 会被 MSYS 当成路径改写（变成 `D:/apps/…/status`）。
> 解决办法：去掉前导斜杠写 `--exec="status"`，或写成 `--exec="//status"`。cmd / PowerShell 无此问题。

### 3.1 启动画面（图 + 状态 + 一言）

**启动成功后会直接跑一遍 `/about`**（不是只画张图）：

```
✔ 启动成功  耗时 1.8s  ·  http://localhost:5273
           ▀▀▀▀▀▄▄▄▀▀▀▄▄▄▄        qssx music tool
         ▄▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀      ──────────────────────
        ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▄    OS            Windows x64
                ⋮                    已启动时长      0m1s
                                     已听歌数        0 首
                                     队列   3/20 · 随机
  💬 于是我们驻足，享受无法复制的瞬间。  —— 网易云热评
```

- 绿色那行是**启动成功 + 启动耗时 + 地址**（`\x1b[32m`）；耗时含图片生成与一言请求，渲染时才取
- 图在左、状态在右，底部一句**一言**（hitokoto，默认排除「诗词 / 文学 / 其他」类，
  抽到古风会自动重抽；网络不通就用自造句 / 内置白话，不会卡启动）
- 一言的分类、自造句、开关都能改：`/quote`（分类 a~l，中文名也认，例如
  `/quote cats 动画 名言 抖机灵`；加了 `i` 才会给古诗。详见第 4 节命令表）
- **一言每次都换新**：`/about` 和启动画面都会强制联网取一条，并避开上一条
  （上一句记在 `data/ui-cache/quote-last.json`，所以重启后第一次也不会和上次撞车）
- `/about` 与启动画面复用同一个渲染函数，除了一言和「已启动时长 / 已听歌数」以外完全一致

## 3.1.1 图怎么来的

Windows Terminal / conhost **不支持内联图片协议**（Kitty / Sixel / iTerm2），所以做不到按像素贴图。
这里用的是终端里通用的做法：**24-bit 真彩 + 半块字符 `▀`**，一个字符装上下两个像素
（一个字符格大约 1:2，所以 `▀` 正好是正方形像素）。颜色是真实的，分辨率等于终端列数。

**透明底（默认开）**：白底图不会带一块白板，只留角色本身。做法不是简单的「亮度阈值」——
白底图里头发本身就是白的，按颜色抠必然把头发一起挖掉（表现为「头发缺一块」）。现在的流程是：

1. 3 倍超采样解码（发丝边的墨线才不会被平均掉）；
2. 从四边向内 flood fill，只走「与四边检测到的背景色相差 ≤ 容差 **且** 几乎没有梯度」的像素，
   也就是被墨线挡住就停，所以不会渗进头发；
3. 按 3×3 下采样成字符格，**绝大多数子像素都是背景**才算透明（半透明边缘保留，不会硬切）；
4. 收尾清理：并掉 ≤2 格的前景孤立小块（「多一块」）、填掉 ≤3 格的内减小洞（「缺一块」）。

| 配置（`data/config.json` → `ui`） | 说明 |
|---|---|
| `bannerImage` | 图片路径；不存在时显示内置 ASCII 图案 |
| `bannerWidth` | 最大列宽（实际会被终端宽度再收窄） |
| `bannerRows` | 最大字符行数 |
| `bannerColor` | `false` 改用灰度字符（纯文本） |
| `bannerTransparent` | `true` = 透明底（默认）；`false` = 连背景一起画（原来的白板效果） |
| `bannerBgTol` | 背景色容差（默认 8，越大抠得越狠） |
| `bannerInvert` | `null` = 按图片亮度自动（白底图自动反相）；`true/false` 强制 |

全屏面板里的图带 20 列缩进（多行日志的续行对齐），颜色照常显示 —— 面板的宽度计算会跳过 ANSI 转义。

## 4. CLI 命令

所有命令都以 `/` 开头（`/` 可省），支持 `--key=value` 选项与引号包住的关键词。

`/help` 只列**常用**命令；`/help all` 展开全部，`/help 关键词` 只筛命中项（按分组名/用法/说明匹配，例如 `/help 后台`）；
`/help <命令>` 显示该命令的**详细参数卡**（用法 / 说明 / 子命令 / 参数表 / 示例 / 相关命令），
任何命令后加 `--help`（或 `-h`）同效且**不会真的执行**（`/dl 1 --help` 只打参数卡，不下载）。整页作为**一条**多行日志输出（TUI 里只带一次时间戳/前缀），
按「分组标题 + 全局统一对齐的用法列 + 说明」排版：括注用暗色，长说明折行后挂在说明列下；
终端太窄（说明列不足 30 列）时自动改成「用法一行、说明缩进一行」，快捷键提示按宽度换行。下表是全量参考。

| 命令 | 简写 | 参数 | 示例 | 说明 |
|---|---|---|---|---|
| `/help` | `/h` `?` | `[命令\|all\|关键词]` | `/help`、`/help all`、`/help dl`、`/help 后台` | 分组列命令；`all` 展开全部；给**命令名/别名**输出该命令的详细参数卡（用法/子命令/参数/示例/相关）；其它关键词按**分组名 / 用法 / 说明**过滤（常用 + 更多两组都搜，`/help /config` 也认） |
| `/search` | `/s` | `<关键词...> [--limit=10] [--page=1] [--type=1] [--ids]` | `/s 晴天 周杰伦 --limit=5`、`/s 晴天 --page=2` | 网易云搜索；`--page` 翻页（offset=(page-1)×limit）；`type` 1单曲 10专辑 1000歌单 100歌手；`--ids` 列表带 id |
| `/sa` | — | `<关键词...> [--limit=10] [--page=1] [--ids]` | `/sa 范特西`、`/sa 周杰伦 --page=2` | 搜专辑，结果可用 `/album 编号` 打开；支持 `--page` 翻页 |
| `/sg` | — | `<关键词...> [--limit=10] [--page=1] [--ids]` | `/sg 周杰伦` | 搜歌手，结果可用 `/artist 编号` 打开；支持 `--page` 翻页 |
| `/spl` | — | `<关键词...> [--limit=10] [--page=1] [--ids]` | `/spl 华语` | 搜歌单，结果可用 `/pl 编号` 打开；支持 `--page` 翻页 |
| `/platform` | `/p` | `<源> <关键词...> [--limit=10] [--page=1] [--ids]` | `/p qq 告白气球`、`/p kugou 晴天 --page=2` | 跨平台搜索，源：`netease/qq/kugou/kuwo/qishui/migu`；`--page` 翻页 |
| `/sources` | — | — | `/sources` | 各搜索源健康状态（含熔断冷却原因） |
| `/lx` | — | `[reset [名字]\|best on\|off]` | `/lx`、`/lx reset 栖弦`、`/lx best off` | 洛雪音源脚本状态 + 当前选源策略（并发评选 / 目标档）；`reset` 清冷却、`best` 开关并发评选 |
| `/album` | `/al` | `<编号\|id> [--add] [--play] [--dl] [--sub=文件夹] [--force]` | `/album 11 --add`、`/album 11 --dl` | 打开专辑；`--add` 整张入列，`--play` 入列并播放；`--dl` 整张直接下（专辑名作子目录，并顺带抓动态封面）；支持粘贴链接 |
| `/playlist` | `/pl` | `<编号\|id> [--add] [--play]` | `/pl 2899752812 --add` | 打开歌单（同上） |
| `/artist` | `/ar` | `<编号\|id> [--add]` | `/artist 1` | 歌手热门 30 首 + 全部专辑 |
| `/mypl` | — | — | `/mypl` | 我的歌单（需登录） |
| `/daily` | — | — | `/daily` | 每日推荐 |
| `/fm` | `/pfm` | `[add\|status\|off] [--no-play]` | `/fm`、`/fm add`、`/fm off` | 私人FM推送：一键开台（拉一批入列即播 + 自动续推，队列剩 2 首内自动补）；`add` 再推一批；`status` 看状态；`off` 只关续推（需登录） |
| `/liked` | — | — | `/liked` | 我喜欢的音乐（需登录） |
| `/bfav` | `/bf` | `[编号\|id] [--page=n\|--all] [--add] [--play]` | `/bfav`、`/bfav 1 --add` | B 站收藏夹：不带参数列夹子；带编号看内容，`--add` 整夹入列 |
| `/bs` | — | `<关键词> [--page=n]` | `/bs 晴天` | 搜 B 站视频，结果可 `/qa` 入列 |
| `/q` | `/q` `/queue` `/list` | `[--all] [--from=N] [--limit=N]` | `/q`、`/q --from=50 --limit=20` | 查看播放列表；`▶` 标当前项。默认队列 >21 首只显当前附近 21 首；`--all` 全部；`--from=N` 从第 N 首起；`--limit=N` 单独用＝以当前曲目为中心取 N 首，配 `--from` ＝往后数 N 首 |
| `/qadd` | `/qa` `/add` | `<编号...\|all> [--play] [--next]` | `/qa 1,3`、`/qa all --play` | 把最近歌曲列表入列；`--next` 插到当前之后 |
| `/qrm` | — | `<编号...>` | `/qrm 2,5` | 从队列移除 |
| `/qclear` | `/qc` | `[--stop]` | `/qclear` | 清空播放列表（`--stop` 顺便停播） |
| `/qmode` | `/qm` | `[seq\|rev\|shuffle]` | `/qmode shuffle` | 顺序 / 倒序 / 随机（随机一轮不重复） |
| `/loop` | — | `[on\|off]` | `/loop off` | 播到队尾是否回到第一首。只认 on/off（0/1、开/关也行），打错会提示而不是默认当「开」 |
| `/qplay` | — | `[编号]` | `/qplay 5` | 从队列第 N 首开始播；编号超出范围会报错（不会悄悄播成最后一首） |
| `/next` | `/n` | — | `/next` | 下一首（`Ctrl+N` 同效） |
| `/prev` | — | — | `/prev` | 上一首（`Ctrl+B` 同效） |
| `/url` | `/u` | `<编号...> [--quality=] [--source=]` | `/url 1 --quality=lossless` | 只取直链，不下载 |
| `/download` | `/dl` | `<编号...>` 或 `last [n]`，`[--quality=] [--source=] [--sub=] [--label=] [--force] [--cover\|--no-cover] [--no-verify]` | `/dl 1,3` `\n/dl last 5 --quality=exhigh` `\n/dl 1 --sub=周杰伦 --no-verify` | 批量下载；编号对应**最近歌曲列表**（最近一次是专辑/歌单/歌手/收藏夹时会提示先打开，不会拿错编号）。`last` 后必须跟正整数；`--no-verify` 跳过下载后的自检（默认按 `songSync.auto`） |
| `/lyric` | — | `<编号> [--lines=12] [--offset=±毫秒] [--trans] [--raw]` | `/lyric 1`、`/lyric 1 --lines=0`、`/lyric 1 --offset=-500 --trans` | 取歌词：`--lines=12` 预览行数（`0`=全部）；`--offset` 时间轴整体平移毫秒（负=提前）；`--trans`/`--raw` 附带翻译歌词 |
| `/cache` | — | `[on\|off\|clear\|prune\|rm 编号]` | `/cache`、`/cache clear` | 试听缓存：占用 / 开关 / 清空 / 淘汰 / 删单曲 |
| `/cover` | `/dc` | `login spotify\|apple`、`album <目录> [--flat] [--force] [--dry] [--limit=n] [--jobs=n] [--both]`、`[3\|last 5\|all]`、`url N 链接`、`rm N`、`on\|off`、`src 来源`、`proxy 地址`、`spotify sp_dc`、`apple token`、`both on\|off`、`prefer apple\|spotify`、`quality high\|std`、`dedupe on\|off`、`preview on\|off`、`mirror on\|off`、`pick apple\|spotify [目录]`、`amll [mode apple\|spotify\|both · canvas on\|off · every N · times N · repeats N · max N · hide/lyric on\|off · reset]`、`canvas on\|off`（= `/cover amll canvas`） | `/cover login spotify`、`/cover album D://Music//叶惠美 --both`、`/cover amll spotify`、`/cover amll every 30`、`/cover amll repeats 2` | 动态封面（Apple / Spotify Canvas）：登录自动抓凭证、给已有专辑目录补（`--jobs` 默认 3 上限 6）、按编号抓、两版并存与一键切换、删掉；`/cover amll …` 调 AMLL 插件（显示哪版 / Canvas 开关 / 出现频率秒数 / 每首场次 / 每场重复遍数 / 单场上限，插件 ~4 秒内生效）。详见 [dynamic-cover.md](./dynamic-cover.md) |
| `/play` | — | `[编号\|关键词]` | `/play 3`、`/play 晴天` | 播一首；不带参数＝继续播放（声音在本机 ffplay 出） |
| `/pp` | `/toggle` | — | `/pp` | 播放 / 暂停切换（`Ctrl+T` 同效） |
| `/stop` | — | — | `/stop` | 停止试听 |
| `/seek` | — | `<秒\|mm:ss\|±秒>` | `/seek 90`、`/seek 1:30`、`/seek +15` | 跳转进度；带 `+/-` 是相对当前位置 |
| `/vol` | `/volume` | `[0-100\|±N\|mute]` | `/vol 60`、`/vol -10`、`/vol mute` | 音量；同步给 AMLL Player |
| `/now` | `/np` | — | `/now` | 当前播放状态（曲目/进度/音量/队列位置） |
| `/amll` | — | `[reconnect\|on [ws 地址]\|off\|disconnect\|resend\|test]` | `/amll`、`/amll off`、`/amll on ws://127.0.0.1:11444`、`/amll reconnect`、`/amll resend` | AMLL Player 连接：看状态 / 手动连接（`on` 同 `reconnect`，可带地址并写回 `preview.amll.enabled=true`）/ **断开**（`off`/`disconnect`/`断开`，断开并写入 `preview.amll.enabled=false`，重启后不再自动连）/ 把当前曲目整份重推 / 发测试状态 |
| `/listen-together` | `/lt` `/一起听` | `[status\|create\|join <链接>\|leave\|report <类型>\|scan\|multi create\|join\|leave\|status\|queue\|operate\|chat send\|history\|status\|im\|invite send\|contacts]` + `--force` `--songId=` `--progress=` `--playStatus=` `--limit=` `--cursor=` `--roomId=` `--inviterId=` `--inviterUid=` `--type=` `--bizId=` `--uid=` `--text=` | `/lt`、`/lt create`、`/lt join "https://st.music.163.com/listen-together/share/?roomId=…&inviterId=…"`、`/lt multi create --songId=123456`、`/lt multi operate add`、`/lt chat send 这首歌真好听`、`/lt scan` | 网易云「一起听」房间客户端：状态卡 / 双人房建房进房退房 / 手动上报播放指令 / 私信邀请扫描 / 多人房（创建、加入、状态、队列、推歌置顶点赞切歌红心移除）/ 房间聊天与 IM 桥状态 / 私信文本邀请与最近联系人。全部走 `lt.*` ops；详见 [listen-together-tech.md](./listen-together-tech.md) |
| `/status` | `/st` | — | `/status` | 端口、试听状态、日志级别、任务概览（分组显示） |
| `/tasks` | — | — | `/tasks` | 任务列表与进度 |
| `/cancel` | — | `<taskId>` | `/cancel task_1765…_1` | 取消运行中的任务 |
| `/resume` | — | `<taskId>` | `/resume task_1765…_1` | 继续中断/取消的任务（只下未处理的歌，复用 `.part` 断点） |
| `/library` | `/ls` `/lib` | `[关键词] [--limit=N]` | `/library 周杰伦`、`/library 晴天 --limit=100` | 查本地音乐库；默认显示前 30 条，`--limit` 1~500 |
| `/errors` | — | `[clear] [--limit=N]` | `/errors`、`/errors --limit=100`、`/errors clear` | 下载失败记录（含次数，默认前 30 条）；`clear` 清空全部失败记录 |
| `/songcheck` | `/sc` `/selfcheck` | `[目录] [--apply] [--cover] [--fix-cover] [--offline] [--tags-only] [--lyrics-only] [--refresh] [--limit=n] [--min-recall=x] [--dir=子目录] [--json=路径]` | `/songcheck`、`/sc output --cover --fix-cover` | 后台歌曲自检：提交即返回，成功/失败才整块显示结果 |
| `/albumcheck` | `/ac` | `[目录] [--skip-integrity] [--reuse-scan] [--reuse-integrity] [--deep] [--deep-integrity] [--only-integrity] [--delay=n] [--out=路径] [--open]` | `/albumcheck output --skip-integrity` | 后台专辑核对：默认不自动打开报告，完成后显示摘要与报告路径。`--out=路径` 可以是报告文件，也可以是目录（写到 `<目录>/专辑核对报告-<目录名>.html`） |
| `/jobs` | `/job` | `[D编号 \| 编号 \| 任务id \| 下载 \| 检查]` | `/jobs`、`/jobs D1`、`/jobs 1`、`/jobs 下载`、`/jobs task_1734…_1` | 查看正在运行的**下载任务**（`D1/D2…`：现代进度条、已处理/成功/失败、预计剩余、速度、并发、正在并发下载的曲目、下载后自检子进度）与**后台检查任务**（`#1/#2…`：目录、阶段、进度条、当前对象、剩余时间、判定统计）。`/jobs D1` 或完整任务 id 看下载详情（输出目录 / 各阶段平均耗时 / 平均 MB/s / 最近完成 / 失败与跳过清单，已完成或已取消任务也可查）；`/jobs 1` 看检查详情（命令 + 最近输出）；`下载` / `检查` 只列一类 |
| `/config` | — | 无 / `get <键>` / `set <键=值> ...` | `/config`、`/config get ui.tui`、`/config set quality=lossless`、`/config set ui.tui.clock=false log.level=debug` | 查看/读单项/修改配置（立即落盘）。键名按 `DEFAULTS` 校验（写错会给最近似建议），值按类型+枚举/范围校验；**支持点号路径改嵌套项**；`get` 对象展开 JSON、cookie/token 打码；`set ui.tui.*` 即时推给面板、`log.level`/`log.maxEntries` 立即生效。**全部字段见 [config.md](./config.md)** |
| `/manual` | `/man` `手册` | `[章节\|编号\|关键词\|all]` | `/manual`、`/manual 快捷键`、`/manual 5`、`/manual all` | 读完整 TUI 手册（原文 [tui-manual.md](./tui-manual.md)，`lib/cli/manual.js` 解析，改文件即生效）：不带参数列目录（11 章标题 + 一句话摘要）；给章节名/编号/关键词只渲染那一章（拼错给近似建议，如「快睫」→「快捷键」）；`all` 一次输出全本；`/manual --help` 同命令参数卡 |
| `/tui` | — | `[键=值 ...]` / `reset [键...]` | `/tui`、`/tui clock=false wrap=false`、`/tui reset` | 终端面板自身的 16 项配置（config.ui.tui）：重绘节流 / 时间 / 级别与模块标签 / 折行 / 最大行数 / 原始条数 / 历史条数 / ghost / 候选说明 / 状态栏分段 / 标题栏 / 已播时长 / 实时进度区与动画；**改完立即热更新并落盘**，`/tui reset [键]` 恢复默认；详见 [config.md §4.1](./config.md#41-终端面板tui可配置项configuiti16-项) |
| `/log` | — | `[关键词] [--level=] [--mod=模块] [--since=ID] [--limit=30]` | `/log 460 --level=warn`、`/log --mod=queue --limit=50` | 翻日志缓冲（和面板同一份）；`--mod`（也认 `--module`）只看某模块，`--since=ID` 看某条之后 |
| `/level` | — | `[debug\|info\|warn\|error]` | `/level debug` | 查看/切换后端日志级别 |
| `/filter` | — | `[all\|debug\|info\|warn\|error]` | `/filter warn` | 面板显示过滤（不影响落盘） |
| `/pause` `/resume` | — | — | `/pause` | 暂停/恢复面板自动滚动 |
| `/clear` | — | — | `/clear` | 清空内存日志缓冲（面板模式连屏幕一起清；磁盘 `data/logs` 保留） |
| `/open` | — | — | `/open` | 再开一次浏览器 |
| `/about` | — | — | `/about` | 图片 + 软件状态 + 一言（每次换新的一句；neofetch 风：版本/系统/已启动时长/已听歌数/端口/播放/队列/缓存/音乐库/B站/AMLL） |
| `/quote` | `/一言` | `[on\|off\|mode\|cats\|add\|list\|rm\|clear\|next\|reset]` | `/quote`、`/quote cats +i`、`/quote add 今天也要好好听歌 —— 热评`、`/quote next` | 改启动画面与 `/about` 底部那句一言：开关、分类（a~l，支持中文名与 `+/-`）、自造句、模式（auto/mix/custom）。改完下次取句立刻生效，不用重启 |
| `/theme` | — | `[预设名]` | `/theme`、`/theme gruvbox` | 看/换配色（17 套 damin 预设，默认 mocha）；切换写入 `ui.cliTheme`，`/restart` 生效 |
| `/restart` | `/rs` | — | `/restart` | 重启**整个后端进程**（队列/播放器/AMLL/音量/缓存全部重新初始化）。重启前正在播放的话，新进程会从原进度续播（原本暂停就保持暂停）；用「启动CLI版.cmd」启动时由批处理在同一窗口重新拉起，直接 `node`/`npm start` 时由 CLI 自己拉起 |
| `/info` | — | — | `/info` | 运行环境 / 服务 / 日志 / 数据分组显示 |
| `/quit` | `/exit` | — | `/quit` | 退出（Ctrl+C 同效）。注意 `/q` 是「播放列表」，不是退出 |
| `/fuck` | `/fk` | `[--dry] ["命令"]` | `/fuck`、`/fuck --dry`、`/fuck --dry "/dl 1 --forc"` | 自动改正上一条打错的命令并执行（thefuck 风格）；`--dry` 只预览不执行，带选项的指定命令请用引号包起来 |

### 网易云一起听（`/listen-together` / `/lt`）

`/listen-together`（别名 `/lt`、`/一起听`）把 `ops/listen-together/ops.js` 的 17 个 `lt.*` 操作接到终端：与网页「一起听」面板、HTTP 路由共用同一套参数校验与错误码。实现见 `lib/cli/listen-together.js`（解析 / 渲染纯函数）与 `lib/cli/commands.js` 的 `'listen-together'` 方法。

```text
/lt                                  # 状态卡（当前房间、成员、邀请链接、本机播放、心跳轮询、IM、错误）
/lt create [--force]                 # 创建双人房（--force 先退旧房再重建）
/lt join <邀请链接|分享文案>          # 进双人房（支持 163cn.tv 短链与 App 深链；多人链接自动转多人房）
/lt join --roomId=<id> --inviterId=<uid>
/lt leave                            # 退房
/lt report GOTO|PLAY|PAUSE|SEEK|PROGRESS [--songId=] [--progress=] [--playStatus=PLAY|PAUSE]
/lt scan                             # 扫描最近私信里的一起听邀请（只返回结构化结果）
/lt multi create [--songId=] [--type=1] [--force]   # 创建多人房（songId 留空用本机当前网易云曲）
/lt multi join <链接> | --roomId=<id> --inviterUid=<uid>
/lt multi leave | status | queue [--cursor=]
/lt multi operate <1-7|add|top|like|switch|heart|remove> [--songId=] [--bizId=]
/lt chat send <文本...>              # 发房间聊天（≤100 字）
/lt chat history [--limit=50] [--cursor=]            # /lt chat 默认即 history
/lt im                               # IM 桥状态（或 /lt chat status）
/lt invite send <uid> | contacts     # 私信文本邀请 / 最近联系人（/lt invite 默认即 contacts）
```

- 前置：`/config set listenTogether.enabled=true`（默认关闭）；多人房与聊天另受 `listenTogether.multi` / `listenTogether.im` 控制。
- 输出为一条块状日志（TUI 中只带一次时间戳前缀），与 `/help listen-together`（或 `/lt --help`）的参数卡、Tab 补全（子命令 + ops schema 生成的 `--选项`）同源。
- `chat history` 在多人房 HTTP 历史接口失败时会展示本机 IM 缓冲并附黄色警告（不当作命令失败）；其余 ops 业务失败输出「原因（错误码）」。
- `--type` 在 `/lt` 下按多人房类型（1~2）解析，不套用搜索命令的 `--type`（1/10/100/1000）校验。
- 完整机制、错误码与排错见 [listen-together-tech.md](./listen-together-tech.md)。

### 输错命令自动改正：`/fuck`

打错命令后不用重敲，直接输入 `/fuck`（或 `/fk`）—— 它会取出**上一条失败的命令**，按下面几层改对并立刻执行：

| 错误类型 | 例子（`/fuck --dry "<命令>"` 预览） |
|---|---|
| 命令名拼错 / 缩写少字（编辑距离 + 前缀，相邻换位算 1 步） | `/hlep` → `/help`、`/downloa 1` → `/download 1`、`/help covr` → `/help cover` |
| 子命令 / 嵌套取值 | `/qmode shufle` → `/qmode shuffle`、`/cover amll mode spotfy` → `/cover amll mode spotify`、`/cover amll canvas of` → `/cover amll canvas off`、`/quote mode autp` → `/quote mode auto`、`/loop of` → `/loop off`、`/amll recnect` → `/amll reconnect` |
| `--选项` 名称 / 取值 | `/dl 1 --forc` → `--force`、`/s 晴天 --limt=10` → `--limit=10`、`/dl 1 --quality=exhig` → `--quality=exhigh` |
| 错误信息兜底（`「值」` + `a / b / c` 候选、`是想写 xxx？`） | `/config set qaulity=lossless` → `/config set quality=lossless`、`/config set quality=exhig` → `quality=exhigh` |

- 未知命令 / 用法错误 / 子命令错误且能改时，当场会提示「是不是想输入：…？输入 `/fuck` 自动改正并执行」或「可以这样改：…（输入 `/fuck` 自动改正并执行）」。
- 只记住**最近一条**失败；任何命令成功执行后会清空（`/fuck --dry` 预览不会清，可连续检查）。`/fuck` 自己不会盖掉失败记录。
- 指定一行预览：`/fuck --dry "/cover amll mode spotfy"`（命令行带 `--选项` 时必须用引号把整条包成一个参数，否则会被当成 `/fuck` 自己的选项）。
- 修正后的执行若仍失败，会保留新的错误提示，可再 `/fuck` 或 `/help` 查用法；实在改不出来只输出警告，不会乱执行。

### 下载任务进度与详情（`/jobs`）

下载是后台异步任务（`/dl` 提交后立刻返回），`/jobs` 把运行中的下载任务也纳入后台任务列表：

- `/jobs` 无参数：列出所有正在运行的任务——下载任务按出现顺序显示为 `D1`、`D2`…（卡片含进度条、`已处理/总数 首`、成功/失败、预计剩余、速度、并发、正在并发下载的曲目、下载后自检子进度），后台检查显示为 `#1`、`#2`…；标题栏给出两侧数量与详情入口提示。
- `/jobs D1`（或 `/jobs <完整 task_id>`，已完成 / 已取消的任务也能查）：下载任务详情——
  - 进度行：同一套真彩渐变进度条（`lib/cli/progress.js`）+ 百分比 + 已处理/总数 + 成功/失败 + ETA（按最近 30 秒完成速度）+ 速度（首/分）；
  - 概况 / 设置：并发、正在下几首、跳过、去重、强制重下、整专辑、动态封面已抓数量、源（auto/qq/…）、请求音质、子目录；
  - 当前：并发下载中的曲目名与来源（`song-start` 事件维护，最多列 6 首）；自检：下载后自检子进度条 + 已判定统计 + 已修标签/歌词；
  - 详细区：输出目录（`downloadDir/subDir`）、各阶段平均耗时（取链/下载/校验/注入，基于已完成曲目的 `timing`）、平均速度（MB/s 与已写入体积）、最近完成的 6 首（源/实际音质/体积/耗时）、失败清单（最多 8 条含原因）、跳过清单（前 6 首）、动态封面数量。
- `/jobs 下载`（`dl` / `d`）只看下载任务，`/jobs 检查`（`bg`）只看后台检查；不用参数漏看别的类型。
- 口径说明：`已处理 = 成功 + 失败`，进度条与 `x/y 首` 都按已处理算；有失败时会同时写出 `成功 N · 失败 M`，避免 69% 配 `8/13` 对不上。任务结束日志里的成功数直接等于 `done`（修了旧版把失败数重复扣掉的显示错误）。
- 与 TUI 实时进度区同一份数据源（`createCommands().liveProgress()` + `downloadSpeedInfo()`）；`/jobs` 是静态快照（每条命令重绘一次进度条），TUI 区域则每 120ms 动画刷新。

### 后台检查任务（`/songcheck` / `/albumcheck`）

这两条命令把 `tools/song-sync.js` 和 `tools/album-check.js` 当子进程丢到后台：**提交后立刻返回**，中间输出只收集不刷屏，任务结束（成功或失败）才把结果摘要整块打进日志，不会打断当前播放和面板输入。

- 不带目录时，先读各工具记住的上次路径（`data/song-sync-last.json` / `data/album-check-last.json`），都没有就用下载目录 `output`。
- `/songcheck` 默认只读体检；`--apply` 改标签/歌词，`--cover` 查封面与完整元数据，`--fix-cover` 把判错的封面写回官方图。
- `/albumcheck` 默认生成报告但**不弹浏览器**，要弹出加 `--open`。
- `/jobs` 显示在跑任务的卡片：编号 / 名称 / 已跑时间、目录、当前阶段（专辑核对带 `[2/4]` 步骤号）、进度条与 `已处理/总数`、当前正在处理的歌或专辑、预计剩余时间、歌曲自检的判定统计（下载任务卡片见上一节「下载任务进度与详情」）。
  剩余时间按最近 45 秒的进度样本估速度（`tools/song-sync.js` 走 `--jsonl` 每首一行；`scan-local.js` / `file-integrity.js` 在非 TTY 下每 20 个或每 2 秒吐一条 `[scan]/[integrity] d/N`；`album-audit.js` 每个专辑一条），刚开始或样本不足时显示「估算中…」，不是精确承诺。
  `/jobs 编号` 只看一个任务，并多出「命令」和「输出 · 最近几行」（排查卡住/变慢时用）。
- `--exec` 短进程会等检查跑完再退出（不会把子进程丢成孤儿）；面板/普通命令行模式则立即返回。

### 配色与字形（参考 fish-theme-damin）

面板、启动画面、`/about` 的颜色都从 `lib/cli/theme.js` 取，预设搬自
[fish-theme-damin](https://github.com/miniex/fish-theme-damin) 的配色表（默认 mocha）：

| 用途 | 颜色 |
|---|---|
| 面板底色 | `#1e1e2e` |
| 标题栏底 / 正文 | `#313244` / `#cdd6f4` |
| 主色（标题、`[cli]` 日志、提示前缀） | `#98abcc` |
| 副色（提示符 `> `、当前曲目 ❥） | `#e890b0` |
| debug / info / warn / error | `#7f849c` / `#cdd6f4` / `#f9e2af` / `#f38ba8` |
| 成功 / 当前项 | `#a6e3a1` / `#f5c2e7` |

- 换预设：`/theme` 列 17 套（mocha · macchiato · frappe · latte · gruvbox · tokyonight · rosepine · nord ·
  dracula · solarized · base16 · zenburn · colorblind · high-contrast …），
  `/theme gruvbox` 写入配置，`/restart` 后生效（颜色在启动时解析一次，免得每帧读配置）。
  也可以用点号路径 `/config set ui.cliTheme=gruvbox`（同样 `/restart` 生效，详见 [config.md](./config.md#4-嵌套配置怎么改)）。
- 只用 24-bit 真彩加 `0m/1m/2m`，不写死 256 色索引 —— Windows Terminal / conhost 都能正确显示。
- **字形全是 dingbat**（✿ ❥ ✔ ✖ ·），不依赖 Nerd Font。字体按「拉丁 + 中文」两段配：
  **英文/数字 D2Coding**（等宽，作者 kitty 配置同款），**中文回退 ChillRoundM**（寒蝉全圆体）——
  两个都装上后，终端会按字形覆盖自动分工（ASCII 走 D2Coding，汉字走 ChillRoundM），
  行宽假设不变（ASCII 1 列、汉字 2 列），列表对齐照旧。
  提示符本身仍是 ASCII 的 `> `：dingbat 属「东亚模糊宽度」，有的终端算 1 列、有的算 2 列，放在输入行会让光标列算错。

### 列表输出（为什么只有一条日志）

搜索/专辑/歌单这些结果是**一条日志带多行**，不是「一行一条日志」：

```
专辑：Groupies吉他手 — 陈绮贞 · 13 首 · id=21302
 1. 我亲爱的偏执狂         2:56
 2. 太聪明                 4:23
 …
用 /qa 1,3 入列 · /dl 1,2 下载（编号对应上面的列表）
```

- 只有首行带时间戳与 `[cli]`，续行缩进到正文列 —— 打开一张 13 首的专辑不再刷 13 条前缀。
- **重复的列自动省掉**：同一页里歌手、专辑名全都一样时不重复（专辑/歌单页每行只留「编号 + 曲名 + 时长」）；
  搜索结果是杂的就照常显示歌手与专辑。
- 编号 + 时长对齐成两列（按东亚宽字符算宽度，中文不会错位）；一行放不下时左列自然占满，**不截断歌名**。
- 歌/专辑/歌单 **id 默认不显示**（`/qa` `/dl` `/play` 都按编号操作）；要看 id 加 `--ids`：
  `/sa 范特西 --ids`、`/album 1 --ids`。
- 用法敲错时只输出一行**黄色提示**（`用法：…`），不再刷成红色错误 —— 那不是服务故障。

### 编号怎么来的

`/s`、`/sa`、`/sg`、`/spl`、`/album`、`/pl`、`/artist`、`/daily`、`/liked`、`/fm` 会记住「最近一次结果」，
并且**按类型分开存**：搜完专辑不影响歌曲编号，搜完歌单也不影响专辑编号。

```
> /s 晴天 周杰伦 --limit=3      # 歌曲列表 → 编号 1..3
> /dl 1,2 --quality=lossless    # 下载第 1、2 首
> /qa 3                         # 第 3 首加入播放列表

> /sa 范特西                    # 专辑列表 → 编号 1..
> /album 2 --add                # 打开第 2 张，整张入列

> /sg 周杰伦                    # 歌手列表
> /artist 1                     # 打开歌手：热门 30 首进「歌曲列表」，专辑进「专辑列表」
```

数字超过当前列表长度时按网易 id 处理；想强制当 id 写 `/album id:147779282`。
`/album`、`/pl` 也接受完整链接（`https://music.163.com/#/playlist?id=...`）。

### 播放队列与缓存

- 一首播完自动接下一首（`preview` 收到本机 ffplay 的 `playEnded` 后调 `queue.next()`）
- 模式：`/qmode seq` 顺序从前往后、`rev` 从后往前、`shuffle` 随机（一轮内不重复，`/prev` 沿真实历史回退）
- 队列持久化在 `data/queue.json`，重启后还在，但不会自动开播
- 试听缓存：起播 3 秒后后台写入 `data/cache/audio`，并**预缓存下一首**；命中后直接当本地文件播（解析 0ms）；
  上限默认 2GB / 80 首，`/cache` 看占用，`/cache off` 关掉
- 配置项：`cache: { audio, dir, maxMB, maxSongs, delayMs }`
- B 站曲（`/bfav`、`/bs` 入列的）：优先播 `B站/` 里已下载的本地文件，否则现场取 DASH 音频流；
  **不配歌词**（视频不一定是那首歌，标题匹配容易歌词对不上），AMLL 切歌时会显式清空歌词，
  上一条"播放列表"里也有说明

## 5. 快捷键

| 快捷键 | 作用 |
|---|---|
| `Tab` | **补全**：唯一候选直接补上；多个候选先补公共前缀再开候选行，继续 `Tab` 循环切换 |
| `Shift+Tab` | 候选行里反向循环 |
| `Esc` | 收起候选行（浅色提示还在，继续打字会自动重算） |
| `Ctrl+T` | 播放 / 暂停切换（等同 `/pp`，状态栏会跟着变） |
| `Ctrl+N` | 下一首（等同 `/next`） |
| `Ctrl+B` | 上一首（等同 `/prev`） |
| `Ctrl+P` | 暂停 / 恢复**日志**自动滚动（暂停后新日志仍入缓冲，只是不跳） |
| `Ctrl+L` | 清空面板（内存缓冲一起清，`data/logs/*.log` 不动） |
| `Ctrl+F` | 循环切换显示级别：全部 → info → warn → error → 全部（`debug` 在过滤里等价于「全部」，循环里跳过，免得按一下像是没反应） |
| `Ctrl+E` | 跳回最新并恢复跟随 |
| `PgUp` / `PgDn` | 向上/向下翻页（翻页会自动暂停跟随） |
| `Ctrl+U` | 清空当前输入行 |
| `←` `→` `Home` `End` `Backspace` `Delete` | 行内编辑（支持中文光标定位） |
| `↑` / `↓` | 历史命令 |
| `Ctrl+C` | 退出（优雅关闭 HTTP 服务与内置 UNM 代理） |

> 每个控件的详细行为、状态栏各字段含义、补全的「别帮倒忙」规则与常见排错，见 **[tui-manual.md](./tui-manual.md)**（或程序里 `/manual`）。

## 6. Tab 补全（fish 风格）

**一句话：光标后面直接跟着一段浅灰色提示（ghost），按 `Tab` 补上；候选多的时候补到公共前缀，再按 `Tab` 在候选里循环。**

```
> /theme gr      ← 屏幕上实际是 /theme gr|uvbox（竖线后面那段是浅灰 ghost）
> /qmode r       ← ghost: ev
> /dl 1 --qu     ← ghost: ality=
```

- **浅色提示**只在光标贴行尾时给（和 fish 一样）：光标在词中间还要在字符之间塞一段灰字，会把后面的字顶来顶去。
  颜色取主题的 `overlay0` 再叠 `2m`（`theme.dim`）—— 只靠 `2m` 在 Windows Terminal 上几乎看不出差别，所以底色也压暗两档。
- **候选来源和命令表同源**：`lib/cli/commands.js` 的 `COMPLETION_META`（说明/子命令/选项）+ `COMMAND_ALIAS`（别名表）。
  `resolveName()` 与补全都是读这张表，所以**能补出来的名字一定真能执行**，不存在两份表跑偏。

补全的层级（由粗到细）：

| 位置 | 例子 | 补什么 |
|---|---|---|
| 第 1 个词 | `/s` → `/search` | 命令名与别名（`/s`、`sa`、`help`、`关于` 都算） |
| 子命令 | `/qmode s`、`/cache o`、`/platform ku`、`/theme gr`、`/help al` | 该命令的候选值（顺序 / 缓存开关 / 搜索源 / 配色预设 / 命令名） |
| 选项名 | `/dl 1 --qu` | `--quality=` 这类开关 |
| 选项值 | `/dl 1 --quality=loss`、`/dl 1 --source=ku` | 音质档位、来源、条数、页码等 |
| 参数位空着 | `/dl 1,2 ▏` | 子命令 + 选项一起列（不然得先猜到 `--` 才有反应） |
| 第 2 个参数起 | `/s 晴天 …` | 只有 `--` 开头才补，普通关键词**不补**（补全会碍事） |

几条「别帮倒忙」的规矩：

- **打全的主名就只留它自己**：`/search ▏Tab` 直接补成 `/search ▏`，不会拿 `/searchAlbum` 来烦你。
- **别名补成主名**：`/s Tab` 的候选第一位是 `/search`（`/s` 本身是别名，补了等于没补），`/q Tab` → `/queue`、
  `/h Tab` → `/help`（这条只有一个候选，ghost 会直接把 `elp` 显示出来）。
- **补完跟一个空格**（选项除外）：`/qm ▏Tab` → `/qmode ▏`，再一下 Tab 就出子命令菜单，省一次打字。
- **空行（或只有空格）按 Tab 什么都不做**：102 个候选（含别名）是噪音，而且会硬塞一个你没打的 `/`。
  想浏览命令就先打 `/` 再 Tab。
- **`/qm` 这种「别名恰好是别的前缀」的情况**：候选里那个「补了等于没补」的 `/qm` 会被剔掉，
  所以 ghost 正常显示 `ode`，Tab 一次就到 `/qmode`。
- **候选行**占日志区一行（日志自动让出这一行，状态栏不动），选中项用副色加粗，右边跟一句说明：
  ```
  > /theme gr
    gruvbox  gruvbox-light                 配色预设
  ```
  候选多了会在末尾显示 `+N`（还有几项没显示）；`Tab` 循环到看不见的位置时，列表会把选中项滚到最左
  并加个 `…` 前缀 —— 只有一行的地方，选中项被截在屏幕外的话，你只能看见输入框在变。说明最多占 18 列，
  否则窄终端（40 列）里候选全被挤掉，只剩一句说明。
- 普通命令行模式（`--no-tui`）接的是 readline 的 `completer`：行为一致，只是没有浅灰 ghost
  （`Tab` 两下看候选列表，这是 readline 自己的画法）。
- 实现文件：`lib/cli/complete.js`（纯逻辑、零依赖，可单独 require 自测）+ `lib/cli/tui.js` 的渲染。
  参考的是 fish 的 autosuggestion、[node-term](https://github.com/ItzArty/node-term) 的
  `completion(input, suggest)` 回调，以及 tabsmith / inshellisense 的「内联灰字 + 候选下拉」；
  **没有引任何 TUI 依赖**（理由和面板自绘一样：Windows 终端兼容 + pkg 打包）。

## 7. 日志面板是怎么实现的

**一句话：不引 TUI 框架，用 ANSI 转义自绘一帧帧画面，数据源直接复用现有 `lib/logger.js`。**

### 7.1 数据来源（与现有日志系统完全兼容）

```
console.* / logger.child(...).info(...)      ← 业务代码（一行没改）
        │
        ▼
lib/logger.js  write()  ──►  环形缓冲(3000)  ──►  SSE /api/logs/stream ──► 网页 🐞 面板
        │                ├─►  data/logs/app-YYYY-MM-DD.log
        │                └─►  subscribers ──►  lib/cli/tui.js 日志面板
```

- CLI 用 `logger.subscribe(fn)` 订阅新条目，用 `logger.recent()` 回填启动前的日志——**和网页面板看的是同一份缓冲**，不需要第二条日志通路。
- TUI 启动时调用 `logger.setConsoleMuted(true)`：控制台打印被静音（否则 `console.log` 会把全屏画面撕开），但**缓冲、落盘、SSE 全部照常**。退出时恢复。

### 7.2 渲染

- 进入终端备用屏幕（`\x1b[?1049h`），布局固定 4 段：标题栏 / 日志区 / 输入行 / 状态栏。
- 每帧一次性拼好 `rows` 行，`\x1b[H` 光标归位后逐行写 `… \x1b[K`（清行尾），最后把光标放到输入行的正确列。
- **宽度按东亚宽字符算**：中文/emoji 占 2 列，自己实现 `charWidth()`/`strWidth()`/`truncate()`，所以中文输入的光标、日志截断、换行都不会错位。
- **节流 40ms**：日志洪峰时不会每条都重绘；新日志只做增量追加（不整表重排），过万行也不卡。
- 每条日志按级别着色：debug 灰、info 默认、warn 黄、error 红；`cli` 模块的输出用青色，和程序日志区分开。
- **多行信息块**（`/info`、`/status`、`/now`）是**一条**日志带 `\n`：只有首行有时间戳与 `[cli]`，续行对齐到正文列。
  这样「分组标题 + 对齐的 key/value」不会被每行的前缀打散。
- **状态栏常驻播放信息**：`▶ 晴天 0:42/4:31`（未播放时 `♪ 未播放`），进度由 `preview` 的 `state`
  事件（网页每秒上报）触发重绘，所以在终端里就能看见放到哪儿了。
- **实时任务进度区**（`ui.tui.progress`）：日志区下方按需出现 1~3 行任务进度条（下载任务 / `/songcheck` `/albumcheck` 后台任务），没有任务不占行；数据来自 `createCommands().liveProgress()`（下载器 `task-progress`、`song-start`、后台任务进度解析 + 45 秒速度窗口估 ETA），渲染走 `lib/cli/progress.js` 的 `renderBar()`：真彩渐变（按 23 套终端主题调色板）、1/8 格精度块字符、流光高亮、0% 脉冲、未知总量不确定光条；有任务时每 120ms 自动刷新一帧（`progressAnimate=false` 可关，`progress=false` 整块隐藏）。TUI 日志行数自动扣掉进度区占的行，总行数仍等于终端高度。

### 7.2.1 面板可配置项（config.ui.tui，`/tui`）

面板外观/交互不再写死：`config.ui.tui` 有 16 项（`throttleMs` 重绘节流、`clock` 时间戳、`levelTag` 级别标签、`moduleTag` 模块标签、`wrap` 折行 vs 截断、`maxLines` / `maxEntries` 保留行数/条数、`historySize` 历史条数、`ghost` 补全浅灰提示、`menuDesc` 候选说明列、`hints` 快捷键提示、`playback` 状态栏曲目进度、`header` 标题栏、`playTime` 已播/总长、`progress` 实时任务进度区、`progressAnimate` 进度条动画）。

- 改：`/tui 键=值 ...`（如 `/tui clock=false wrap=false throttleMs=80`）或 `/config set ui.tui.<键>=<值>`；看：`/tui` / `/config get ui.tui`；恢复：`/tui reset [键...]`。
- **立即热更新**：TUI 的 `applySettings()` 合并新设置 → 裁剪超出上限的原始终条目/历史 → `rebuildDisplay()` 重排（格式由 `formatEntry()` 统一产出，`clock/levelTag/moduleTag/wrap` 只影响前缀与折行）→ `markDirty()` 重绘；`throttleMs` 直接用于下一次 `markDirty` 的定时器。
- `header=false` 时首行留空占位（不改变日志区行数与输入行位置）；`ghost=false` 时不再计算/绘制浅灰提示；`menuDesc=false` 时候选菜单不占说明列；状态栏 `playback` / `hints` 各自成段可关。
- 完整范围表与说明见 [config.md §4.1](./config.md#41-终端面板tui可配置项configuiti16-项)。

### 7.3 交互（为什么不用 readline）

raw 模式下 readline 的行编辑会被禁用，所以输入行是**自己实现的编辑器**：字符缓冲 + 光标位置，处理 `backspace/delete/←/→/Home/End/Ctrl+U/↑↓历史`；提交后交给 `lib/cli/commands.js`。

- 滚动模型是「离底部多少行」(`scrollFromBottom`)：0 = 贴底跟随；翻页会自动置为暂停，避免新日志把视图顶走。
- `Ctrl+P`（暂停）、`Ctrl+F`（过滤）、`Ctrl+L`（清空）都在按键层直接改状态并重绘，不经过命令通道。
- 按键统一进 `onKey()`：先记录 `input+cursor`，跑完 `handleKey` 再比对 —— 一变就让候选菜单失效并重算 ghost。
  这样十几个「会改输入」的分支（退格/删除/方向键/历史/Ctrl+U/可打印字符）不用各自记得收尾。
  `Tab` 例外（它自己管菜单），靠一个 `tabTouched` 标记跳过这次清理。
- 补全逻辑在 `lib/cli/complete.js`，不 import 任何终端相关模块，可以直接 node 里 require 出来测。

### 7.4 降级

`process.stdout.isTTY` 为 false（被重定向、CI、部分 IDE 终端）或传了 `--no-tui` 时，自动退回**普通命令行模式**：日志正常滚屏 + `> ` 提示符交互，功能不减。

## 8. 自动化 / 自测

```bash
# 跑一条命令就退出（适合脚本、CI、冒烟测试）
node cli/index.js --no-tui --port=8100 --exec="status"
node cli/index.js --no-tui --port=8100 --exec="s 晴天 --limit=3"
node cli/index.js --no-tui --port=8100 --exec="dl last 1 --quality=exhigh"

# 退出码：命令成功 0，失败（未知命令 / 参数错 / 执行异常）1 —— 可以直接 if 判断
node cli/index.js --no-tui --port=8100 --exec="loop bad" || echo "这条命令报错了"

# npm 脚本
npm start                 # 全屏 CLI（不开浏览器）
npm run start:plain       # 普通 CLI
npm run start:noopen      # 同 npm start（浏览器默认就不开了，脚本留着兼容）
npm run server            # 只起 HTTP（8088）
npm test                  # 语法 + 程序化入口自检
```

> `--exec` 跑完会**显式退出**：进程里还挂着 AMLL 的 ws、UNM 的 keep-alive 连接、子进程等句柄，
> 不主动退的话命令会一直挂着（脚本里就是「卡死」）。如果这条命令起了下载任务，会等任务跑完再退。

退出码：`0` 正常；`1` 启动失败（端口占用等，提示里会写原因）。

## 9. 常见问题

| 现象 | 原因 / 解决 |
|---|---|
| 提示「端口 5273 已被占用」 | 上次的服务还在跑：双击 `停止服务.cmd`，或 `--port=5274` |
| 面板花屏 / 出现乱码 | 用 Windows Terminal 或 VS Code 终端；老 conhost 对备用屏幕支持差，可改 `--no-tui` |
| 看不到某条日志 | 面板被过滤了：状态栏看 `过滤:`，按 `Ctrl+F` 切回「全部」 |
| 暂停后日志不滚 | 这是设计行为：暂停只停滚屏，条目仍在缓冲（`Ctrl+P` 或 `Ctrl+E` 恢复） |
| 中文命令报「未知命令」 | Git Bash 会把 `/xxx` 当路径改写，去掉斜杠或写 `//xxx` |
| Ctrl+C 之后端口没释放 | 等 1-2 秒（会先关 UNM 代理）；仍占用就 `停止服务.cmd` |

## 2026-12-18 补充：`--host` 默认值与局域网令牌

- `--host` 默认值由 `0.0.0.0` 改为 `127.0.0.1`（仅本机可访问）。需要手机/局域网访问时显式 `node cli/index.js --host=0.0.0.0` 或 `HOST=0.0.0.0`。
- 开放到非回环地址时启动日志会打印带令牌的局域网地址（`http://<lan>:<port>/?token=<token>`）；非回环请求访问 `/api/*` 必须携带 `?token=` 或 `X-App-Token` 头，否则 401。本机 TUI/脚本/AMLL 插件走回环，不受影响。
- `/config set` 的校验逻辑保持不变（点号路径 + `coerceConfigValue`），底层改由 `ops/config/set` 落盘；未知顶层键在程序化 `index.config.set` 中同样会被拒绝。
