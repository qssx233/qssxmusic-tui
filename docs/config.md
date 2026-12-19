# CLI `/config` 命令 · 参数文档

CLI（`cli/index.js` 启动的终端面板）里的 `/config` 用来**查看**和**修改**用户配置。配置落盘在 `data/config.json`，程序化调用侧对应 `nm.config.get() / set()`（见 [api.md](./api.md)）。

> 顶层标量用平铺键改；嵌套项用**点号路径**（`ui.tui.clock=false`、`preview.amll.port=11445`、`log.level=debug`）也能直接 `set`，详见 [§4 嵌套配置](#4-嵌套配置怎么改)。终端面板自身的可配置项（`ui.tui.*`，16 项）可走 `/tui` 或 `/config set ui.tui.<键>=<值>`。

---

## 1. 用法速览

```text
/config                         查看当前配置摘要（含 TUI / 界面摘要）
/config get <键>                读一个配置项（支持点号路径；对象展开 JSON；cookie/token 打码）
/config set key=value           改一个键（顶层键）
/config set ui.tui.clock=false  改嵌套项（点号路径）
/config set a=1 b=false c=hi    一次改多个（空格分隔）
/config set "downloadDir=D:\我的音乐"   值含空格时用引号
```

- `set` 之后**立即落盘**，打印 `已更新：键=值` 及回读后的 `quality / concurrency`（敏感值不回显）。
- 修改生效时机分三种：**立即**（下次请求/操作就用到）、**下一首**（正在播/下的这首不变）、**重启**（要 `/restart` 或重开程序），见 §3 表末列。其中 `ui.tui.*` 会即时推给终端面板重绘，`log.level` 立刻切级别、`log.maxEntries` 立刻换缓冲上限。
- 命令在终端面板、普通命令行、`--exec="/config ..."` 里都能用。
- 写错键名（`qulity`）、类型不对（`concurrency=abc`）、档位不存在（`quality=flac`）、取值越界（`ui.tui.throttleMs=2`）都会直接报错，不会写入；`set 对象=值` 这种「一组配置用一个值改」也会被拒绝并提示写到更细的键。

### 值类型转换

`key=value` 里的 `value` 按下面规则解析（不是原样字符串）：

| 写法 | 解析为 | 例子 |
|---|---|---|
| `true` / `false` | 布尔（**仅这两个小写词**，也认 `1` / `0`） | `/config set writeMetadata=false` → `false` |
| `null` | `null`（`bannerInvert` 这类三态项用） | `/config set ui.bannerInvert=null` |
| 纯数字串 | `Number`（含负数、小数，`001` → `1`） | `/config set concurrency=8` → `8` |
| `0x10` 这类 | `Number` 可识别的字面量 | → `16` |
| 其它（`auto`、`exhigh`、路径…） | 字符串 | `/config set quality=lossless` → `'lossless'` |
| `key=`（空值） | 空字符串 `''` | `/config set realIP=` → `''` |

> `true/false` 必须小写；`True`、`FALSE` 会被当普通字符串存进去，布尔判断就可能不按预期走。

---

## 2. `/config` 无参：查看摘要

不带参数时打印这些字段（**不是全部配置**，完整值看 `data/config.json`）：

```
配置文件：<data/config.json 绝对路径>
quality=... concurrency=... outputBitrate=... retries=...
downloadDir=...
代理=<url 或 关闭> · UNM=<开/关>
日志={...} · cookie=<已配置/未配置>
```

cookie 只显示「已配置 / 未配置」，不会把登录态打出来。

### `/config get`：读单项

```text
/config get quality             # quality = "jymaster"（默认 "exhigh"）
/config get ui.tui              # 展开整个 ui.tui 对象的当前值（JSON）
/config get ui.tui.clock        # ui.tui.clock = false（默认 true）
/config get cookie              # cookie = "***（已设置）"（敏感字段打码，不会回显登录态）
```

- 支持任意点号路径（顶层键或嵌套键）；只能是 DEFAULTS 里存在的键。
- 对象/子对象展开成多行 JSON；`cookie` / `token` / `spDc` / `secret` 一类字段一律显示 `***（已设置）` 或空串。

---

## 3. 顶层可改键（`/config set` 直接改）

「默认值」取自 `lib/config.js` 的 `DEFAULTS`；若你改过则以 `data/config.json` 当前值为准。

### 3.1 下载 / 音质

| 键 | 类型 | 默认值 | 可选值 / 范围 | 作用 | 生效 |
|---|---|---|---|---|---|
| `quality` | string | `exhigh` | `standard` `higher` `exhigh` `lossless` `hires` `jyeffect` `jymaster` `sky` | 请求音质档位；拿不到时按 `autoQualityFallback` 降级，`lossless` 及以上通常落 `.flac` | 立即（下次取链） |
| `appPort` | number | `0` | `0` = 沿用入口默认（CLI `5273` / 裸跑 `server.js` `8088`）；非 0 = 统一用该端口 | HTTP 网页面板端口。优先级：命令行 `--port` > 环境变量 `PORT` > 本项 > 入口默认 | **重启生效** |
| `outputBitrate` | number | `0` | `0` = 保留原始音质；>0 = 统一转该码率 MP3（如 `128`、`320`） | 下载后转码压体积；即使音源是 FLAC 也压成 MP3 | 下一首 |
| `concurrency` | number | `4` | 正整数 | 同时下载数量 | 下次任务 |
| `download.maxKbps` | number | `0` | `0` = 不限；>0 = 千比特/秒 | 全局下载限速，所有任务与分片共享同一配额 | 立即（下次下载） |
| `download.perTaskKbps` | number | `0` | `0` = 不限；>0 = 千比特/秒 | 单任务限速；与全局同时设置时取更严格者 | 立即（下次下载） |
| `downloadDir` | string | `<项目>\output` | 目录路径 | 下载目录（含 B 站音频落点） | 下次任务 |
| `filenameTemplate` | string | `{artist} - {title}` | 变量 `{index}` `{title}` `{artist}` `{album}` `{id}` | 文件命名模板 | 下一首 |
| `retries` | number | `2` | ≥0 | 单曲失败后的重试次数（不含首次） | 下一首 |
| `autoQualityFallback` | bool | `true` | true/false | 首选音质拿不到时依次退到 exhigh / standard | 立即 |
| `overwrite` | bool | `false` | true/false | 同名文件是否覆盖 | 立即 |
| `skipDownloaded` | bool | `true` | true/false | 增量下载：跳过库里已存在且文件还在的歌 | 立即 |
| `prefetch` | string\|number | `'auto'` | `auto`（=并发数）、`0`（关）、正整数 N | 提前并发解析接下来 N 首直链，把换源等待藏进上一首的下载时间 | 下次任务 |
| `downloadIdleMs` | number | `20000` | 毫秒 | 下载中 socket 空闲多久算卡住，超时交给重试换源 | 立即 |
| `verifyMatch` | bool | `true` | true/false | 下载后 ffprobe 比对时长/标题，错源给警告 | 立即 |

### 3.2 元数据 / 歌词（下载时写入）

| 键 | 类型 | 默认值 | 作用 | 生效 |
|---|---|---|---|---|
| `writeMetadata` | bool | `true` | 下载完用 ffmpeg 注入标题/歌手/专辑/曲目号/封面等 | 下一首 |
| `embedLyrics` | bool | `true` | 把歌词写进音频标签（`lyric` / `unsyncedlyrics`） | 下一首 |
| `exportLrc` | bool | `true` | 同时在音频同目录导出 `.lrc` 文件 | 下一首 |
| `mergeTranslation` | bool | `true` | 翻译歌词合并进原唱（「原文 / 译文」） | 下一首 |

### 3.3 账号 / 登录

| 键 | 类型 | 默认值 | 作用 | 生效 |
|---|---|---|---|---|
| `cookie` | string | `''` | 网易云登录 cookie。通常网页扫码自动写入；手动粘完整 cookie 才用这条 | 立即 |
| `realIP` | string | `''` | 真实出口 IP（触发 `-460` 风控时填，形如 `1.2.3.4`） | 立即 |

> 登录态建议走网页扫码；`cookie` 会被规范化（去掉 `Max-Age` 等属性项、空值，重复键保留最后一个）。若 cookie 含空格，整段要用引号：`/config set "cookie=MUSIC_U=xxx; __csrf=yyy"`。

### 3.4 顶层键完整清单（速查）

```
cookie  realIP  quality  appPort  outputBitrate  concurrency  downloadDir
filenameTemplate  writeMetadata  embedLyrics  exportLrc  mergeTranslation
overwrite  skipDownloaded  autoQualityFallback  retries  prefetch
downloadIdleMs  verifyMatch
```

其余顶层项（对象 / 数组）**不能**用 `/config set` 的平铺键改，见 §4。

---

## 4. 嵌套配置怎么改

嵌套项（对象里的字段）用**点号路径**直接改，键名逐层按 `DEFAULTS` 校验：

```text
/config set ui.tui.clock=false          # config.ui.tui.clock = false（TUI 面板立即生效）
/config set ui.cliTheme=gruvbox         # 终端配色（/restart 后生效；等价 /theme gruvbox）
/config set proxy.enabled=false         # 关掉网易请求走代理
/config set preview.amll.port=11445     # AMLL 端口覆盖（下次连接生效）
/config set log.level=debug             # 日志级别（立即生效）
/config set log.maxEntries=5000         # 内存日志缓冲上限（立即生效）
/config set ui.bannerWidth=60           # 启动画面最大列宽
```

- 只写某一项时**不会冲掉同级其它项**：`config.save()` / `load()` 对 `ui` / `ui.tui` / `ui.quote` / `log` / `songSync` / `proxy` / `preview(.amll)` / `cache.api` 等嵌套块都做了合并。
- 路径写错（该层没有这个键）会报 `未知配置键「…」（是想写 …？）`；对对象本身赋值（如 `ui.tui=1`）会报「是一组配置，请写到更细的键」。
- 特殊校验：`quality` / `preview.quality` 只认 7 个音质档；`log.level` 只认 debug/info/warn/error；`ui.cliTheme` 认 17 套预设名；`ui.webTheme` 认 8 套网页方案；`ui.glass` 只认 solid/soft/standard/clear；`appPort` / `preview.amll.port` 为 0~65535 整数；`log.maxEntries` 为 200~20000 整数；`ui.tui.*` 走下面的范围表。
- 启动画面图片相关的 7 个项（`ui.bannerImage` `bannerWidth` `bannerRows` `bannerColor` `bannerTransparent` `bannerBgTol` `bannerInvert`）改完 `/restart` 或重开生效（启动时读取一次）。

### 4.1 终端面板（TUI）可配置项：`config.ui.tui`（16 项）

终端面板（`lib/cli/tui.js`，全屏日志面板）自身的显示/交互项。两种改法等价：
`/tui <键=值> ...`（改完**立即热更新**并落盘）或 `/config set ui.tui.<键>=<值>`。查看：`/tui`（当前值 / 默认 / 范围 / 说明）或 `/config get ui.tui`。

| 键 | 类型 | 默认 | 范围 / 取值 | 作用 |
|---|---|---|---|---|
| `throttleMs` | number | `40` | 10~500 | 重绘节流毫秒：越大越省 CPU，日志洪峰时刷新越慢 |
| `clock` | bool | `true` | true/false | 日志行首时间 `HH:MM:SS` |
| `levelTag` | bool | `true` | true/false | 级别标签（`INFO` / `WARN` / `ERROR`） |
| `moduleTag` | bool | `true` | true/false | 模块标签（`[cli]` `[netease]` …） |
| `wrap` | bool | `true` | true/false | 长行折行；`false` = 单行截断（更紧凑，长内容看不全） |
| `maxLines` | number | `4000` | 500~20000 | 面板最多保留的显示行 |
| `maxEntries` | number | `3000` | 200~10000 | 面板缓存的原始日志条数（与 `log.maxEntries` 独立：这个只管面板内存） |
| `historySize` | number | `200` | 20~2000 | `↑`/`↓` 历史命令条数 |
| `ghost` | bool | `true` | true/false | Tab 补全的浅灰 ghost 提示（fish 风格） |
| `menuDesc` | bool | `true` | true/false | 补全候选菜单右侧的说明列 |
| `hints` | bool | `true` | true/false | 状态栏右侧快捷键提示 |
| `playback` | bool | `true` | true/false | 状态栏当前曲目与进度（`❥ 晴天 0:42/4:31`） |
| `header` | bool | `true` | true/false | 顶部标题栏（产品名 / 地址 / 内存 / 级别 / 任务）；`false` 时空一行占位，布局行数不变 |
| `playTime` | bool | `true` | true/false | 标题栏右侧「已播 xx / 总长」（仍需 `header=true`） |
| `progress` | bool | `true` | true/false | 实时任务进度区：正在跑的下载任务 / 后台检查任务（`/songcheck` `/albumcheck`）显示在日志区下方，最多 3 行 |
| `progressAnimate` | bool | `true` | true/false | 进度条流光 / 脉冲动画；关掉后静止显示（真彩渐变与 1/8 格精度仍保留，省一点 CPU） |

```text
/tui                             # 列出 16 项：当前值 / 默认 / 范围 / 说明
/tui clock=false wrap=false      # 改多项（true/false/1/0/on/off/开/关 都认；数字项超出范围会报错）
/tui throttleMs=80 historySize=500
/tui reset clock                 # 只恢复某一项为默认
/tui reset                       # 全部恢复默认
```

- 只改**面板显示**，不动日志缓冲/落盘/网页 🐞 面板；`/tui` 在普通命令行或 `--exec` 里只保存配置（当前没有全屏面板，下次启动生效）。
- 键名打错会提示最近似项（`/tui clok=false` → 是想写 `clock`？），值不合法/越界不写入。
- 程序化：`nm.config.set({ ui: { tui: { clock: false } } })`（见 [api.md](./api.md)）。
- **实时进度区**（`progress`）：有下载任务或后台检查在跑时，日志区下方自动出现 1~3 行任务进度条（下载 `↓ 下载 名称 ███▌░░ 62% · 8/13 首 · 剩 2分10秒 · 当前曲目 · 校验 …`，后台 `⚙ 任务 #编号 阶段 ██████░░ 45% · 90/200 首 · 剩 45秒`），没有任务时完全不占行；每行用真彩渐变 + 8 分格精度 + 流光/脉冲动画（`progressAnimate`），后台检查还带不确定进度（未知总量时来回滑动的光条）。动画只在有任务时每 120ms 刷新，闲着不占 CPU；`progress=false` 关掉整块区域。实现：`lib/cli/progress.js`（进度条渲染）+ `createCommands().liveProgress()`（任务快照与速度/ETA 估算）。
- 面板的全部行为（布局、快捷键、补全、日志、排错）见 **[tui-manual.md](./tui-manual.md)**，程序内用 `/manual` 读（`/manual 面板配置` 直达本章）。

### 4.2 其它嵌套段字段速查（`/config get <段>` 看当前值）

| 段 | 关键字段（默认值） | 作用 |
|---|---|---|
| `proxy` | `enabled:true` `url:http://127.0.0.1:8080` `forSource:false` `sourceUrl:''` | 系统代理；`forSource` 让换源请求单独走 `sourceUrl` |
| `unm` | `enabled:true` `proxyPort:52100` `url:''` `urlCustomized:false` `sources:[]` `fallbackOnly:true` `flags:{...}` | UNM 换源；`url` 留空跟随 `proxy.url`；`sources` 同时决定 UNM 全局匹配顺序（F5） |
| `unm.flags` | `enableFlac:false` `searchAlbum:false` `followSourceOrder:false` `selectMaxBr:false` | UNM 上游开关映射；改后需重启（内置代理启动时读取）。`selectMaxBr` 优先于 `followSourceOrder` |
| `twentyFourBit` | `enabled:false` `baseUrl` `quality:'24bit-192'` `timeout:15000` `token:''` `cookie:''` | 24bit.net 高解析源（匿名有每日限额） |
| `rezenonance` | `enabled:true` `baseUrl` `timeout:30000` | Qobuz/Amazon/Tidal 无损网关 |
| `gdstudio` | `enabled:true` `baseUrl` `timeout:8000` `sources:[...]` | GD Studio 多音源 |
| `lxSource` | `enabled:true` `paths:[]` `timeout:15000` `selectBest:true` `probeTimeout:8000` `enabledSources:[]` `disabledSources:[]` | 洛雪音源；详见 [lx-source.md](./lx-source.md) |
| `bilibili` | `cookie:''` `mp3Bitrate:320` `autoMatch:true` `downloadSubdir:'B站'` `folderByFav:true` `renameOnMeta:true` `useProxy:false` | B 站音乐；详见 [bilibili.md](./bilibili.md) |
| `download` | `maxKbps:0` `perTaskKbps:0` | 下载限速；例：`/config set download.maxKbps=2048` 限 2 Mbps |
| `segment` | `enabled:true` `thresholdMB:16` `parts:3` | 分片下载（1~8 片） |
| `cache` | `audio:true` `dir:''` `maxMB:2048` `maxSongs:80` `delayMs:3000` `api.{search,detail,lyric,url}` | 试听磁盘缓存 + 内存 API 缓存 |
| `preview` | `enabled:true` `quality:'exhigh'` `lyricSource:'ttml-first'` `ttmlMirrors:[]` `ttmlTimeoutMs:2500` `exportTtml:false` `amll:{...}` | F7：试听与 AMLL 歌词。`lyricSource=netease-first` 时平台 LRC 优先；`ttmlMirrors` 里可用 `{id}` 占位符 |
| `listenTogether` | `enabled:false` `pollMs:1000` `heartbeatMs:20000` `progressMs:5000` `compensateProgress:true` `autoReport:true` `persistRoom:true` `im:true` `multi:true` | 一起听房间客户端（见 §4.3）；默认关闭，开启后才能建房 / 加入 |
| `lyrics` | `mode:'primary'` `sources:['netease','qishui','lrclib','lrcapi']` `lrcApiBase:'https://api.lrc.cx'` `timeoutMs:8000` `batchConcurrency:3` | F8：多源歌词聚合与批量补词。`mode=aggregate` 时下载/试听并发比对多源择优；`sources` 只收这四个源 |
| `dynamicCover` | 见下表 | 动态封面 |
| `songSync` | `auto:true` `apply:false` `offline:false` `timeoutSec:240` | 下载后自检 |
| `tools` | `ffmpegPath:''` `ffprobePath:''` `ffplayPath:''` | 外部工具绝对路径（留空自动探测；重启生效） |
| `timeouts` | `remuxMs:120000` `unmTcpMs:1500` `unmHttpMs:4000` `proxyCooldownMs:30000` `amllPingMs:30000` | 各类超时（毫秒；0=内置默认值） |
| `ui` | `webTheme:'material'` `glass:'standard'` `cliTheme:'mocha'` `bannerImage` `bannerWidth:44` `bannerRows:22` `bannerColor:true` `bannerTransparent:true` `bannerBgTol:8` `bannerInvert:null` `quote:{…}` `tui:{…}` | 启动画面 / 终端配色 / 网页配色 / 一言（`quote` 见 `/quote`）/ 面板（`tui` 见 §4.1） |
| `log` | `level:'info'` `file:true` `keepDays:7` `maxEntries:3000` | 日志级别（立即）/ 落盘 / 保留天数 / 内存缓冲条数（200~20000，立即；环境变量 `NETEASE_LOG_BUFFER` 更优先） |

动态封面段 `dynamicCover`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 下载完成后自动抓 |
| `autoAlbum` | `true` | 整张专辑自动抓（不受 enabled 限制） |
| `provider` | `'auto'` | `auto` / `spotify` / `apple` / `local` / `none` |
| `maxSeconds` | `0` | 0 = 不截断；>0 秒数截断 |
| `size` | `640` | 输出边长像素 |
| `quality` | `'high'` | `high` / `std` |
| `dedupe` | `true` | 同封面按 sha1 硬链接只占一份 |
| `both` | `false` | 一次抓 apple + spotify 两版 |
| `prefer` | `'apple'` | 主文件用哪版 |
| `previewFetch` | `false` | 试听时后台顺手抓 |
| `amllMirror` | `true` | 镜像到 `%APPDATA%\net.stevexmh.amllplayer\amll-dynamic-cover\` |
| `amll.*` | `mode:'both'` `canvas:true` `canvasEverySec:0` `canvasTimes:2` `canvasRepeats:1` `canvasMaxSec:20` `canvasHideCover:true` `canvasOnlyLyric:false` | AMLL 插件行为，用 `/cover amll …` 或插件设置页改，两边经 `/api/cover-amll` 同步 |
| `proxy` / `dir` | `''` | 抓取代理 / 本地现成视频目录 |
| `spotify.spDc` / `accessToken` / `accessTokenAt` | `''` | Spotify 凭证（`/cover login spotify` / `spotify-token` 自动写入） |
| `apple.developerToken` / `mediaUserToken` / `storefront` | `''` / `'us'` | Apple 凭证与商店区域 |

> 完整字段与默认值以 `lib/config.js` 的 `DEFAULTS` 为准；也可以用 `/config get <点号路径>` 查任何一项。

### 4.3 一起听（`listenTogether`）

把本机播放器拉进网易云「一起听」房间（`lib/listen-together.js`，See [listen-together.md](./listen-together.md) §7）。
推荐在网页 **「设置 → 一起听」** 修改（`POST /api/config` 走 web 白名单；`GET /api/config` 回传当前值）。默认全部保持安全值：

| 字段 | 类型 | 默认 | 范围 / 取值 | 说明 |
|---|---|---|---|---|
| `enabled` | bool | `false` | true/false | 总开关。关闭时 `create` / `join` / `report` / `invitations` / `multi.*` / `chat.*` / `invite.*` 等全部一起听路由统一优先返回 `ELT_DISABLED`（先判 `enabled`，再判 `im` / `multi` 与房间状态）；运行期关闭会立即停止轮询/心跳/自动上报（保留房间状态但不再发网络请求） |
| `pollMs` | number | `1000` | 1000 ~ 60000 | 轮询 `sync/playlist/get` 间隔（毫秒，服务端夹边界；2026-12-19 默认 2000 → 1000 提速跟随）；下次建房 / 加入或重启后生效 |
| `heartbeatMs` | number | `20000` | 5000 ~ 120000 | 心跳间隔（毫秒，服务端夹边界）；下次建房 / 加入或重启后生效 |
| `compensateProgress` | bool | `true` | true/false | 是否按流逝时间补偿对方进度（`PLAY` 补偿，`PAUSE` 不补） |
| `autoReport` | bool | `true` | true/false | 是否自动上报本机播放操作（切歌 / 播放 / 暂停 / 拖动进度）与队列列表变化（`REPLACE` / `PLAYMODE_CHANGE`） |
| `progressMs` | number | `5000` | `0` 或 5000 ~ 120000 | 本机播放中周期上报 `PROGRESS` 的间隔（毫秒，服务端夹边界）。`0` = 关闭周期上报；空值 / 非数字按默认 `5000` 处理（2026-12-19 从 15000 调快）。仅在 `enabled && 在房 && autoReport && 本机在播网易云歌曲 && 不在跟随 / 抑制窗口` 时发送；切歌 / 暂停 / 续播 / `SEEK` / 离房 / 进房后重新计时；上报失败只记 `warn` 日志，不累加房间失效计数、不写 `lastError`，下一周期照常尝试。**修改后立即生效**（无需重新进房） |
| `persistRoom` | bool | `true` | true/false | 房间信息与已应用指令指纹（`lastSeq` / `lastAppliedSig`）落盘到 `data/listen-together.json`；重启后 `room/check` 校验有效才补一次心跳并恢复定时器；`expired` 不会复活。多人房只落白名单非敏感字段（`kind / roomId / inviterUid / inviterId / creatorId / chatRoomId / roomType / role / createdAt`），IM 凭证永不落盘 |
| `im` | bool | `true` | true/false | 是否启用云信 IM 长连接聊天桥（`lib/listen-together-im.js`）。关闭后不建连、不发凭证请求：`lt.chat.send` / `lt.chat.history` 返回 `ELT_IM_DISABLED`（仅当 `enabled=true`；`enabled=false` 时统一先返回 `ELT_DISABLED`），`lt.im.status` 的 `enabled=false, state='disabled'`；进房也不会调用 `im.connect`（不会降级到 HTTP 轮询） |
| `multi` | bool | `true` | true/false | 是否启用多人一起听房间（私密好友房）。关闭后 `lt.create({kind:'multi'})` / `lt.joinMulti` 抛 `ELT_MULTI_DISABLED`，`lt.multi.status / queue / operate` 返回 `ELT_MULTI_DISABLED`（仅当 `enabled=true`；`enabled=false` 时统一先返回 `ELT_DISABLED`），启动恢复跳过多人房（`resumePersisted` → `{skipped:true, reason:'multi-disabled'}`），不产生网络请求 |
| 布尔归一 | — | — | — | `enabled / compensateProgress / autoReport / persistRoom / im / multi` 写入时语义一致：布尔原样；数字 `0 → false`、非 0 → `true`；字符串去空白小写后 `false / 0 / no / off / 空串` → `false`，`true / 1 / yes / on` → `true`；其余非法值（非法字符串 / `null` / `NaN` / 对象）忽略不写入（不再把 `'false'` 当成 `true`） |

```text
/config set listenTogether.enabled=true
/config set listenTogether.pollMs=3000 listenTogether.heartbeatMs=30000
/config set listenTogether.progressMs=15000
/config set listenTogether.progressMs=0
/config set listenTogether.autoReport=false
/config set listenTogether.im=false listenTogether.multi=false
```

- 仅网易云歌曲（纯数字 id 且 `_platform` 非汽水/B 站/第三方）会进入房间同步；汽水 / B 站歌曲不会同步也不会被列表上报。
- 本机没有网易云歌曲在播（暂停 / 汽水 / B 站等）时会跳过心跳（上游要求 `songId` 非空，空值会返回 400），不产生请求也不计入失败；长时间不播网易云歌曲，房间会被服务端自然过期（约 30 分钟），恢复播放网易云歌曲后会重新补心跳。
- 一个账号同时只有一个房间；切换账号 / 退出登录前若一起听房间仍处于连接态会先退房（best-effort，退房失败只告警不阻塞）；删除账号仅在删的是当前激活账号时才退房，删别的账号不影响当前房间。退出后 `activeUserId` 清空（`data/accounts.json` 的账号记录保留，可一键切回）。

---

## 5. 有专用命令的配置（优先用命令）

| 想改的配置 | 推荐命令 | 说明 |
|---|---|---|
| `ui.cliTheme` | `/theme <名字>`（或 `/config set ui.cliTheme=gruvbox`） | 列 17 套预设；改完 `/restart` 生效 |
| `ui.tui.*` | `/tui <键=值>`（或 `/config set ui.tui.<键>=<值>`） | 16 项面板显示/交互设置，**立即热更新**并落盘，见 §4.1 |
| `ui.quote` | `/quote` | 一言开关 / 分类 / 自造句 / 模式。`/quote cats 动画 名言 抖机灵`、`/quote cats +i`（加古诗）、`/quote add 句子 —— 出处`、`/quote mode mix`；写回 `ui.quote` 整份对象 |
| `dynamicCover` | 网页「设置 → 外观」/ `/cover` | **`/cover login spotify\|apple`：开浏览器登录一次，凭证自动抓回来**；`/cover on` 单曲下载后自动抓；`/cover album <目录>` 给已有专辑补（`--jobs` 默认 3 上限 6、`--both` 抓两版）；`/cover both\|prefer\|quality\|dedupe\|preview\|amll` 调参数；`/cover pick apple\|spotify` 切当前试听/整个目录的版本；`/cover src local` 只用本地文件。凭证只存在本机，网页端只回显「已设置」 |
| `ui.webTheme` | 网页「设置 → 外观」 | 8 套方案，点一下立即生效并保存；`POST /api/config {ui:{webTheme}}` 写入，非法名字会被忽略 |
| `ui.glass` | 网页「设置 → 外观 → 玻璃强度」 | 四档 `solid` / `soft` / `standard` / `clear`，点一下立即生效并保存；`POST /api/config {ui:{glass}}` 写入，只认这四个值。同时下发在 `GET /api/web-themes` 里，前端启动就能拿到 |
| `log.level` | `/level debug\|info\|warn\|error` | 立即切，不必改文件 |
| `cache.audio` | `/cache on` / `/cache off` | 下一次起播生效 |
| `lxSource.selectBest` | `/lx best` / `/lx best off` | 洛雪并发评选开关 |
| `preview.amll` 连接 | `/amll reconnect` / `/amll on [地址]` / `/amll off` | AMLL 重开后手动连一次；`/amll off`（或 `disconnect`）断开并写入 `preview.amll.enabled=false`（重启不再自动连），`on`/`reconnect` 写回 `enabled=true` |
| `listenTogether` | 网页「设置 → 一起听」/ `/config set listenTogether.<键>=<值>` | 一起听房间客户端（见 §4.3）。`enabled` 默认 `false`，关闭时全部一起听路由统一优先返回 `ELT_DISABLED`（含 `multi.* / chat.* / invite.* / invitations`，先判 `enabled` 再判 `im` / `multi`），运行期关闭会立即停轮询与心跳；`pollMs`（1000–60000）、`heartbeatMs`（5000–120000）修改后下次建房 / 加入或重启生效；`progressMs`（`0` 或 5000–120000，默认 5000，`0` 关闭周期 `PROGRESS`）修改后立即生效；`im`（默认 `true`，云信 IM 长连接聊天桥开关）、`multi`（默认 `true`，多人一起听房间开关）为布尔值，归一化后写入，下一步进房 / 请求时生效（网页「设置 → 一起听」两个勾选框同步）；`persistRoom` 默认 `true`。布尔字段写入统一按语义归一：字符串 `'false'/'0'/'no'/'off'/''` → `false`，`'true'/'1'/'yes'/'on'` → `true`，数字 `0`/非 0 → `false`/`true`，其余非法值忽略不写入 |
| 试听音量 | `/vol <0~100>` | 同时同步后端 ffplay 与 AMLL |
| 网易登录 cookie | 网页右上角扫码 | 自动写入，比手粘 `cookie` 稳 |
| B 站 cookie | 网页 B 站登录入口 | 自动写入 `bilibili.cookie` |

---

## 6. 常见问题

**Q：`/config set` 写错了会怎样？**
A：现在写错键/值都会直接报错，不会写入半截：
- 键名拼错（`qulity`）会提示「未知配置键」并给出最接近的正确键（如 `quality`）。
- 点号路径支持嵌套键（`ui.tui.clock=false`、`proxy.enabled=false`）；路径里某个键不存在同样报错并给建议。
- 值类型不对（`concurrency=abc`）或档位不存在（`quality=flac`）同样报错，不会写进配置。
- 若 `data/config.json` 里还留着更早版本写出的字面键（`"ui.cliTheme"`、`"qulity"`），手动删掉即可。

**Q：`quality=lossless` 还是只下到 320k？**
A：`quality` 只是请求档位，拿不到会按 `autoQualityFallback` 降级；变灰/付费曲走 UNM 兜底，实际码率以文件为准（库里标签按真实音质写，不按请求档位）。

**Q：想让下载的歌都变小一点？**
A：`/config set outputBitrate=128`（统一压成 128k MP3）；想保留原画质设回 `0`。

**Q：改完 `downloadDir` 找不到文件？**
A：用绝对路径最稳，路径含空格/中文要加引号：`/config set "downloadDir=D:\我的音乐"`。相对路径基于程序根目录解析。

**Q：程序化调用怎么改配置？**
A：`nm.config.set({ quality: 'lossless', concurrency: 4 })` 传对象，支持嵌套整块合并（如 `nm.config.set({ ui: { cliTheme: 'gruvbox' } })`），不受 CLI 平铺键限制。详见 [api.md](./api.md)。

**Q：怎么改网页端口 / AMLL 端口？**
A：
- **网页端口** `appPort`：`/config set appPort=5274`，**重启后生效**；也可在网页「设置 → 默认音质那一行」的「网页端口」框里改。设回 `0` 恢复入口默认（CLI 5273 / 裸跑 8088）。命令行 `--port` 和环境变量 `PORT` 优先级更高，会盖过它。
- **AMLL 端口**：在网页「设置 → 试听」的「端口覆盖」框填数字，或 `/config set preview.amll.port=11445`，或程序化 `nm.config.set({ preview: { amll: { port: 11445 } } })`。**填了立即在下次连接生效**（保存设置会自动重连）。`0` = 用 `preview.amll.url` 里的端口。
- **终端面板长啥样**：`/tui` 查看/修改 16 项（时间戳、级别标签、模块标签、折行、行数、历史条数、ghost、候选说明、状态栏分段、标题栏、实时进度区与动画等），改完立即生效，见 §4.1。
- **日志缓冲翻得更远**：`/config set log.maxEntries=8000`（200~20000，立即生效；网页 🐞 面板、`/log`、TUI 都读这份缓冲）。

## 2026-12-18 补充：配置热更新与安全默认值

- **监听地址**：默认 `host` 由 `0.0.0.0` 改为 `127.0.0.1`（仅本机可访问）。局域网访问需显式 `--host=0.0.0.0` 或环境变量 `HOST=0.0.0.0`，此时启动会生成一次性访问令牌（或使用 `NETEASE_APP_TOKEN` / 启动参数 token），非回环请求需带 `?token=` 或 `X-App-Token`。
- **配置读取缓存**：`lib/config.js load()` 通过 `fs.watch(data)` + 500ms 指纹节流感知外部修改，不再每次调用都 `statSync`；`save()` 改为 `.tmp → rename` 原子写并保留 `config.json.bak`。设置 `NETEASE_CONFIG_NO_WATCH=1` 可关掉 fs.watch（仅保留节流探测）。
- **热更新项**：`lib/cache.js` 的 `cache.api.{search,detail,lyric,url}.{max,ttlMs}` 与 `tools.{ffmpegPath,ffprobePath,ffplayPath}` 改为按需读取，`/config set` / `/config set tools.ffmpegPath=…` 后无需重启即生效（其余需要重启的项不变，见上文说明）。
- **敏感字段回显**：网页端 `GET /api/config` 不再回传 cookie 明文，只看 `hasCookie`；设置页 cookie 输入框留空=不改，输入新值才覆盖。


## 2026-12-19 补充：凭证加密 / 订阅追更 / 调度器 / 健康检查 / 启动与 CLI-only

| 配置段 | 字段 | 默认 | 说明 |
|---|---|---|---|
| 顶层凭证 | `cookie`、`bilibili.cookie`、`twentyFourBit.token/cookie`、`dynamicCover.spotify.spDc/accessToken`、`dynamicCover.apple.developerToken/mediaUserToken`、`qishui.token/cookie` | — | 落盘自动加密为 `vault:v1:…`（Windows DPAPI 当前用户 / 其它平台 AES-256-GCM + `data/.secret.key`），代码读到的仍是明文；旧明文配置首次加载自动迁移。`NETEASE_VAULT_BACKEND=aes` 可强制 AES |
| `health` | `diskMinFreeGB` / `diskMinFreePct` | 5 / 5 | `/api/health.disk` 低于任一阈值即 `low:true` 且给 `warn` 文案（网页可改） |
| `startup` | `deferHeavyWork` / `deferMs` | true / 1500 | 启动后是否延后执行 `store.importFromDisk()` 与 `relabelLibrary(30)`；false = 老行为立刻跑 |
| `cli` | `noWeb` | false | true 等同 `--no-web`：不启动也不加载 HTTP 服务（AMLL 同步 / 动态封面插件 / 手机网页端 / `/open` 不可用） |
| `subscriptions` | `enabled` / `intervalMin` / `autoDownload` / `maxNewPerRun` / `quality` | true / 360 / true / 30 / '' | 订阅追更：检查间隔（分钟，15~10080）、发现新曲目是否自动入队下载、单次每订阅最多入队数、追更音质（空=跟随全局） |
| `scheduler` | `enabled` / `tickSec` / `autoCheckMin` / `cacheCleanMin` / `profileJunkDays` / `checkTimeoutMin` | true / 60 / 720 / 180 / 7 / 15 | 定时任务：心跳秒数（15~300）；`autoCheckMin` 定时对音乐库跑 song-sync（0=关）；`cacheCleanMin` 清 `data/cache/audio` 超额 + `data/browser-profile` 过期缓存/日志（0=关）；`profileJunkDays` 垃圾文件保留天数 |

- 网页 `POST /api/config` 可写 `subscriptions` / `scheduler` / `health`（走白名单归一化）；`startup` / `cli` 用 `/config set` 或直接改文件。
- CLI-only 也可用环境变量 `NETEASE_CLI_NO_WEB=1` 强制开启。
- 修改凭证类配置后 `config.json` 里只出现密文；`data/config.json.bak` 也是密文（旧版遗留的明文备份可手动删除）。


## 2026-12-19 补充（二）：网易云风控防护层 `riskControl`

`lib/netease-risk.js` 的配置段（方案见 [风控调研-460-解决方案](./风控调研-460-解决方案-2026-12-19.md)）。改完下一次请求立即生效，无需重启：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | true | 总开关。false = 回到旧行为（不统一身份 / 不排队节流 / 不熔断 / 不走通道路由，`songUrl` 只保留旧的「eapi v1 -460 → 进程内冷却 10 分钟 → 旧 `/song/url`」） |
| `identity` | `'auto'` | eapi 身份档位：`auto` = 读请求 `pc`、写请求 `iphone`；也可固定 `pc` / `iphone` / `android` / `web`。`weapi` 模块与 `weapi` 通道固定 `web`（浏览器 UA，不覆写 os 字段） |
| `readIntervalMs` / `writeIntervalMs` | 200 / 500 | 相邻两次网易 API 请求的最小间隔（毫秒）：读请求 / 写操作（一起听写接口、私人 FM 垃圾桶等） |
| `maxConcurrent` | 2 | 同时在途的网易 API 请求上限（下载并发只并发传输，不等于并发打 API） |
| `cooldownMs` | 30000 | 任一请求收到 `-460` 后的全局熔断冷却基数；连续被拒指数加倍（30s → 60s → 120s …） |
| `maxCooldownMs` | 900000 | 全局冷却上限（15 分钟）；冷却期间普通新请求直接以 `ELT_RISK_COOLDOWN` 拒绝（`retryAfterMs` 告诉上层还要等多久），不再白发请求 |
| `channelCooldownMs` | 600000 | 通道级冷却（接口 × 协议 × 身份，如 `song_url_v1\|weapi\|web`），只冷却出问题的那一档；状态落盘 `data/netease-risk.json`，CLI / Web / 重启共享 |
| `slowMs` / `slowFactor` | 60000 / 3 | 收到 `-405`（请求过快）后的降速窗口（毫秒）与间隔倍率 |
| `songChannels` | `['weapi','iphone','pc','legacy']` | `/song/url/v1` 的通道顺序：`weapi`（网页协议）→ eapi+iphone → eapi+pc → `legacy`（旧 `/song/url`，始终放最后兜底）；也可加 `android` |

- 例：临时关掉防护层 `/config set riskControl.enabled=false`；只把读间隔调大 `/config set riskControl.readIntervalMs=400`；身份固定成移动端 `/config set riskControl.identity=iphone`。
- 落盘文件：`data/netease-fingerprints.json`（按账号保存 `_ntes_nuid / _ntes_nnid / WNMCID / deviceId / NMTID` 与匿名 `MUSIC_A`，不存 cookie 明文）、`data/netease-risk.json`（全局熔断 / 通道冷却 / 降速窗口 / 24h 统计）。
- `/api/health.risk` 返回当前状态：`enabled / identity / blocked / retryAfterMs / level / slow / channels / queue / stats`。
- 网页 `POST /api/config` 可写 `riskControl`（走白名单归一化），`/config set riskControl.<字段>=<值>` 也可。
