# 动态封面（Apple Music 动态专辑图 / Spotify Canvas）

试听/播放时那张封面会动起来。抓到的视频压成 **H.264 MP4**，保存成 `<音频同名>.cover.mp4` ——
这个命名正好是 [Salt Player for Windows](https://github.com/Moriafly/SPW) 的
[AMLL-into-SPW](https://github.com/GaBoron/AMLL-into-SPW) 插件认的格式：**把视频放在音频旁边、
在插件设置里打开「显示动态封面」，播放页就会循环播它**（插件按 MP4 → M4V → MOV → WebM → MKV → AVI → TS → M2TS 顺序找）。

不用 SPW 也无所谓：本项目的网页试听条、以及任何按「同名封面视频」找素材的播放器，都吃同一套文件。

实现见 [`lib/dynamic-cover.js`](../lib/dynamic-cover.js)（抓取/转码）与
[`lib/browser-login.js`](../lib/browser-login.js)（登录自动抓凭证）。

---

## 1. 只要登录一次（凭证自动抓）

| 平台 | 用户要做的 | 程序做的事 |
|---|---|---|
| Spotify | 点「登录并自动抓取」→ 在弹出的窗口里登录 | 用本机 Chrome/Edge 开独立 profile，CDP 轮询 Cookie，拿到 `sp_dc` 就关窗写配置 |
| Apple Music | 什么都不用（最多点一下播放） | 打开 music.apple.com，截 `amp-api` 请求头里的 `Authorization: Bearer`（有会员的话连 `media-user-token` 一起） |

CLI：

```bash
/cover login spotify     # 弹浏览器登录 → sp_dc 自动进配置
/cover login apple       # 打开 Apple Music，几秒就好
/cover spotify-token     # 抓 Spotify 的短效 accessToken（约 1 小时，见第 2 节）
```

网页：设置 → 外观 → 动态封面 → 每个凭证右边都有一个「登录并自动抓取」按钮。

- 用的是系统里现成的 Chrome / Edge（`BROWSER_PATH` 可指定），不下载任何内核。
- profile 留在 `data/browser-profile/<平台>/`，下次还是登录态，不用重新输密码。
- 抓完自动关窗；超时/关窗都会给一句人话提示，并附上「手动粘贴」的步骤。
- 自动抓依赖 Node 22+（内置 WebSocket 走 CDP）。更老的 Node 请手动粘贴。

> 为什么不装 Puppeteer：那要几百 MB 内核，而本机浏览器本来就有；CDP 只要一根 WebSocket。

---

## 2. 来源

| 来源 | 需要什么 | 说明 |
|---|---|---|
| `spotify` | `sp_dc`（登录自动抓） | TOTP 换 token → 搜歌 → `canvaz-cache` 批量查（protobuf）→ `canvaz.scdn.co` 的 mp4 |
| `apple` | amp-api 的 developer token（登录自动抓） | 搜歌 → `songs/{id}/albums` 拿专辑 → 专辑 `extend=editorialVideo` 的 m3u8 → ffmpeg 拉流 |
| `local` | 什么都不用 | 音频旁 `<同名>.cover.mp4`，或 `dynamicCover.dir` 里的 `歌手 - 歌名.mp4` |
| `url` | 一个 mp4 / m3u8 链接 | 别的工具扒下来的直接用 |

`provider: auto`（默认）按 **spotify → apple → local** 依次试，谁先拿到用谁。

> **Spotify 的接口在 2026 年换了一整套，旧的写法全部失效**（照老教程抄会一直 404）：
> - 首页不再内联 `<script id="session">` 的 accessToken；
> - `/get_access_token` 回 403 URL Blocked（Fastly 54113）；
> - `/api/token` **不带 totp** 就回 *not permitted under Spotify Developer Terms*；
> - `/canvas/v1/canvas/{id}` 这个接口**已经不存在**，对任何 token 都 404 0B。
>
> 现在能走通的链路（思路来自 [maxrave-dev/SimpMusic](https://github.com/maxrave-dev/SimpMusic) 的 `core/service/spotify`）：
>
> | 步骤 | 做什么 |
> |---|---|
> | 1 | 从 `spot-secrets-go` 拉最新 TOTP secret（版本号会过期，硬编码的只作兜底） |
> | 2 | `GET open.spotify.com/api/server-time` 拿服务器时间（TOTP 按服务器时间算，本机时钟偏一点就废） |
> | 3 | 算 TOTP → `GET /api/token?productType=mobile-web-player&totp=…&totpVer=…` 换 accessToken |
> | 4 | `POST clienttoken.spotify.com/v1/clienttoken` 换 client-token |
> | 5 | `POST spclient.wg.spotify.com/canvaz-cache/v0/canvases`，protobuf 请求 + **iOS 客户端 UA** |
> | 6 | 响应里 `canvases[].canvas_url` 就是 `canvaz.scdn.co` 的 mp4，公开 CDN 直接下 |
>
> 几个必须踩对的点：
> - **canvas 是 POST 一批 track_uri，不是 GET 一个 id**。请求体是 protobuf：
>   `message CanvasRequest { message Track { string track_uri = 1; } repeated Track tracks = 1; }`
> - **`canvaz-cache` 只认移动端**：UA 必须是 `Spotify/9.0.34.593 iOS/18.4 (iPhone15,3)`，
>   网页 UA 拿不到；还要带 `Client-Token`，少一样都不行。
> - **TOTP 版本会过期**：Spotify 会回 `totpVerExpired` + `totpValidUntil`。
>   字典是自动拉的（6 小时缓存），真过期了把 `SPOTIFY_TOTP_FALLBACK` 换成新版本即可。
> - **不是每首歌都有 Canvas**（实测 Blinding Lights / BIRDS OF A FEATHER 都没有，只回一个 `{2:3600}` 的 3 字节响应）。
>   没有就是没有，会退到 Apple。
> - 换来的 token 只在内存里复用（约 50 分钟），不写配置文件 —— 短效的东西落盘只会误导。
> - 想手动兜底可以 `/cover spotify-token`：开浏览器注入 `sp_dc`，从请求头捞一个 token 存进 `spotify.accessToken`。
>   正常不需要，TOTP 那条路能自己换。
> - 抓取失败后有 30 分钟冷却，不会每首都白跑。

两个细节：

- **Apple 的动态封面挂在专辑上**，单曲 `extend=editorialVideo` 永远是空的。所以要
  `songs/{id}/albums` → `albums/{albumId}?extend=editorialVideo`，字段是
  `motionDetailSquare` / `motionSquareVideo1x1`（1:1）/ `motionDetailTall`（3:4）…，每个是 `{previewFrame, video}`，
  `video` 就是 m3u8。
- **区域默认 `us`**：cn 区几乎没有动态封面（实测三首全空），而搜歌是按名字匹配，跟曲库区域无关。
  想改就 `dynamicCover.apple.storefront`。

> 两家都不是公开 API，随时可能改。**抓不到是常态**，所以整条链都是软失败：抓不到只写一行
> `cover` 模块日志，绝不影响下载、入库、试听。

---

## 3. 什么时候抓

| 场景 | 行为 |
|---|---|
| 单曲/批量下载 | 看 `dynamicCover.enabled`（设置里的「下载完成后自动抓取」） |
| **整专辑下载** | 看 `autoAlbum`（默认开，**不受上面那个开关限制**）：专辑页「下载整张」、歌手下全部专辑、`/album 1 --dl`、`/dl all`（在 `/album` 之后）都算 |
| 已有专辑目录 | ` /cover album <目录>` 批量补（见第 6 节） |
| 手动 | 浮层里的「抓取动态封面」、`/cover 3`、`/cover url 3 <链接>` |
| 试听 | 看 `previewFetch`（默认关）：开了就在起播后后台补一份，不阻塞播放 |

下载时是**入库后异步抓**，不会拖慢歌曲本身；任务结束会等封面最多 45s 再报「完成」，
日志末尾有 `动态封面：6/12 首已就绪`，任务卡片上也能看到 `covers` 计数。

写法：`/dl ... --no-cover` 可以给某次下载彻底关掉；`/dl ... --cover` 强制开。

---

## 4. 落盘位置

| 情况 | 存到哪 |
|---|---|
| 歌已经下载进库 | 音频旁边：`歌手 - 歌名.cover.mp4` |
| 只是试听、没下载 | `data/covers/<歌曲id>.mp4` |
| 补已有专辑目录 | 该音频旁边：`<同名>.cover.mp4`（子文件夹里的就放子文件夹里） |
| 开了两版（`both`） | 主文件 + `…cover.apple.mp4` / `…cover.spotify.mp4`（见第 5 节） |

统一压成**无声 mp4、`-movflags +faststart`**，再 ffprobe 验时长/体积才落盘
—— 1080p 带音轨的原片塞进播放条纯属浪费，而且 SPW 是静音循环播放，音轨留着只是白占体积。

两种画面尺寸：

| 来源 | 尺寸 |
|---|---|
| Spotify Canvas | **保持比例**（宽 ≤720、高 ≤1280），9:16 竖屏原样保留 —— AMLL 插件要拿它全屏 |
| Apple / 本地 / 直链 | 居中裁成 `size`×`size` 方图（默认 640），当封面用 |

Canvas 不能裁成方图：它本来就是竖屏构图（也有 1:1 的），裁完只剩中间一条；
而 1:1 的 Canvas 走同一条「不裁」的规则也不吃亏（输出仍是方的）。

**时长不剪，保留原始长度**（`maxSeconds` 默认 `0`）。动态封面本来就是整段循环，
砍在中间循环点，循环回来就会跳一下——尤其 Apple 那种 15 秒以上的。想省体积再填个秒数
（`maxSeconds: 8`），代价是循环不连贯。

两个省体积/提质量的开关：

| 配置 | 默认 | 说明 |
|---|---|---|
| `size` | 640 | 输出边长。480 → 640 是同一段视频清楚一档，单张也就 300~500KB |
| `quality` | `high` | `high` = `crf 20` + `preset medium`（细节实）；`std` = `crf 24` + `veryfast`（快、省 CPU） |
| `dedupe` | `true` | **同封面只占一份磁盘**，见下 |

### 去重（一张专辑不再白扔几 MB）

Apple 的动态封面是**专辑级**的：一张 12 首的专辑抓下来就是 12 个**字节完全相同**的 mp4
（每首 300~500KB，一张专辑白扔 4~6MB，1500 首的库能吃掉 1GB+）。

做法：算内容 `sha1`，在 `data/covers/_shared/<sha1>.mp4` 存一份，各首的目标位置用
`fs.linkSync` 建**硬链接**。对播放器来说仍是普通文件（删掉任意一个都不影响其它，NTFS 引用计数），
跨盘不支持硬链接时退回复制。`/cover` 状态卡里的「已省 xx」就是省下来的量。

---

## 5. 两版并存 + 一键切换

`both: true` 时一次抓两版，落盘成：

```
夜曲.flac
夜曲.cover.mp4          ← 主文件（播放器只认这个），硬链接到 prefer 那一版
夜曲.cover.apple.mp4
夜曲.cover.spotify.mp4
切换动态封面.cmd         ← 双击就能换版本
```

```bash
/cover both on                       # 之后所有抓取都抓两版
/cover prefer spotify                # 两版都在时主文件用哪版（默认 apple）
/cover album "D:\Music\周杰伦" --both # 只给这一次加两版
/cover pick spotify "D:\Music\周杰伦" # 已抓好的目录批量切到 spotify 版
```

- 切版本是**改硬链接**，瞬时完成，两版文件都留着（删一个不影响另一个）。
- `切换动态封面.cmd` 里全是 ASCII（`mklink /H`，失败退 `copy /y`）—— 不碰 cmd 的 GBK/UTF-8/BOM 编码坑。
- 哪版抓不到就只用另一版；两版都抓不到才算失败。Spotify 只有一部分歌有 Canvas（见第 2 节），
  所以实际多半只有 apple 一版，脚本会提示 `No spotify version found in this folder.`

---

## 6. 给已经存在的专辑目录补（不用重下）

```bash
/cover album "D:\Music\周杰伦\叶惠美"          # 含子文件夹（默认）
/cover album "D:\Music\周杰伦" --flat        # 只看当前层
/cover album "D:\Music" --dry               # 预演：只列出会抓哪些、哪些已有
/cover album "D:\Music" --limit=50 --jobs=4 # 限量 + 4 并发（默认 3，上限 6）
/cover album "D:\Music" --both              # 一次抓两版，并生成切换脚本
/cover album "D:\Music" --force             # 已有的也重抓
```

- 元数据优先读音频标签（title/artist/album）；没有标签就按 `歌手 - 歌名` 猜文件名。
- 已有的 `<同名>.cover.mp4` 默认跳过（再跑一次不会有任何网络请求），`--force` 才重抓。
- **并发默认 3**：瓶颈是「搜歌 + 下载 + ffmpeg 转码」，单首 6~8s，4 首并发 33s 就跑完了；
  再往上加只会让 ffmpeg 抢 CPU，收益立刻掉。上限 6。
- 每首一行进度（`[3/12] ✓ CD2\夜曲.flac（apple · 320KB · 两版 apple+spotify）`），最后给一张汇总卡。
- 扫的是**目录**，所以完全不依赖音乐库：拷来的、别人给的老专辑都能补。

---

## 7. 试听时：ws 只推静态封面，视频交给插件

AMLL 的 ws 协议 v2 里，封面只有 `setCover` 一个字段，取值是 `Uri{url}` 或
`Data{image}` —— **没有「放视频」这一项**。所以协议这条路上只能推静态封面
（`lib/preview.js` 的 `_pushAmllCover()` 就干这一件事）。

**动态封面由插件负责**（第 8 节）：它绕开协议，直接往播放器的大封面里塞
`<video>`，读的是下载器镜像到 `%APPDATA%` 的那份 mp4。推过去的静态封面正好当底图 ——
插件放不出视频（没抓、服务没起、格式不支持）时露出来的就是它。

> 早期版本还有一条「抽一帧 480px JPEG 塞 base64 当降级方案」的路子，配置叫
> `dynamicCover.amllFrame`。插件上线后那张帧图被 `<video>` 盖住、根本看不见，
> 每次切歌还白跑一次 ffmpeg，**已删除**。`data/covers/_frames/` 现在只给
> `GET /api/cover-frame`（网页上预览某一版长什么样）用。

```bash
/cover preview on     # 试听时后台抓一份（插件立刻能放，SPW 那边也能直接看到）
/cover pick apple|spotify   # 试听中切版本：主文件 + 插件镜像一起换
```

`/cover pick` 是**试听中**最顺手的那条：它同时切「磁盘上 `<同名>.cover.mp4` 指向哪一版」
和「AMLL 插件读的镜像副本」，插件靠 mtime 变化发现内容换了、自动重建 `<video>`。

---

## 8. AMLL Player 插件：把大封面换成视频

协议传不了视频，那就绕开协议。`amll extension/` 里是一个 AMLL Player 插件（单文件 JS），
它直接在播放器 DOM 里**把那张 648×648 的大专辑封面换成 `<video>`**——位置、圆角、曲率都不变，
只是动起来了。不是浮窗。

做法：AMLL 的大封面是 `div[class*="coverInner"]`，图用 `background-image` 铺、圆角用
`clip-path: path(...)` 画。插件只在里面塞一个绝对定位的 `<video>`，父级现成的 `clip-path`
会把视频按同一套曲率圆角裁掉，不用自己算圆角，也不会和 AMLL 的布局打架。

### 纯音乐 / 没有歌词 → 不显示歌词，直接显示封面大图（插件 1.5.0 起）

AMLL 歌词页由 react-full 的 `hideLyricViewAtom` 控制：`false` = 歌词视图（竖屏小封面 + 歌词），
`true` = 封面视图（竖屏 648×648 大封面 + 歌名 / 歌手 + 进度条 + 控制按钮，也就是手动收起歌词后的样子）。
纯音乐（如网易云返回「纯音乐，请欣赏」「此歌曲为没有填词的纯音乐，请您欣赏」这种占位词）如果照常推给 AMLL，
会被当成 1 行真歌词，满屏只剩这句占位词。

两层处理：

1. **下载器侧**（`lib/amll.js`）：`isInstrumentalLines()` 识别空行 / 全是占位词的歌词（简繁、括号、标点都认，
   夹了真歌词就不算），推 AMLL 前改推 **0 行** `setLyric`。AMLL 收到 0 行会自己把 `hideLyricViewAtom` 置 `true`
   （`WSProtocolMusicContext`：`store.set(hideLyricViewAtom, processed.length === 0)`），歌词视图隐藏 → 封面大图。
2. **插件侧兜底**（`InstrumentalLyricGuard`）：读 `musicLyricLinesAtom`，当前歌曲的歌词为空或全是占位词时强制
   `hideLyricViewAtom = true`（哪怕下载器还没重启 / 别的推送端还在推占位词 / 用户手动点「歌词」按钮想翻回去）。
   下一首有真歌词时 AMLL 自己会把开关置回 `false`，插件不用恢复。设置页开关 `instrumentalCover`（默认开）可停用。

`WebUI` 歌词面板、`.lrc` 文件、`/api/preview/status` 里的 `lyric` 不受影响（只改推给 AMLL 的内容）。

### 用哪版 / 全屏频率 / 重复次数（`/cover amll`）

Apple 的动态封面和 Spotify Canvas 是两种东西：前者是 1:1 的「会动的专辑图」，后者是
竖屏短视频（也有 1:1 的），本来就是全屏舞台的料。默认 `mode: both` 按下表分工；可以用命令或插件设置页改：

| mode | AMLL 大封面 / 浮窗 | 全屏 Canvas |
|---|---|---|
| `both`（默认） | Apple 优先（没 Apple 才退 Spotify） | Spotify，按下面的开关与节奏 |
| `apple` | 仅 Apple（没 Apple 就保持静态封面） | **不出现**（Spotify 全局禁用） |
| `spotify` | 仅 Spotify（竖屏按 cover 裁切进圆角封面；没 Spotify 就保持静态） | Spotify，按下面的开关与节奏（可单独关） |

命令行（`/cover amll` 看当前设置；改完插件约 4 秒内生效，不用重启 AMLL）：

```bash
/cover amll                         # 状态卡
/cover amll apple|spotify|both      # 也可写 /cover amll mode apple|spotify|both
/cover amll canvas on|off           # Spotify 全屏舞台开关（/cover canvas on|off 同效）
/cover amll every 30                # 出现频率：每隔 30 秒一场（0 = 整首随机，默认）
/cover amll times 4                 # 每首最多几场（1~20，默认 2）
/cover amll repeats 3               # 每场连续重复播放 3 遍（1~10，默认 1 = 播一遍就退）
/cover amll max 45                  # 单场停留上限秒（4~180，默认 20；repeats>1 时自动放宽到够播完）
/cover amll hide on|off             # Canvas 播放时藏起大封面，只留歌名
/cover amll lyric on|off            # 只在歌词页放 Canvas
/cover amll reset                   # 恢复默认
```

Canvas 的节奏不是「一直循环」：

1. `canvasEverySec = 0`（默认）：换歌时随机抽 1~`canvasTimes` 场（12%~85% 之间，两场之间尽量留 ≥ 15 秒）
2. `canvasEverySec > 0`：首场在开头附近随机，之后**每隔 N 秒**一场，直到 85% 或达到 `canvasTimes` 场上限
3. 播到点 → 全屏铺 Canvas；同时按 `hide` 决定是否把大封面藏起来（**屏幕上只留歌名 / 歌手**）
4. 每场连续播 `canvasRepeats` 遍（播完一遍从头重播，没到遍数不淡出）；播完 / 出错 / 超时 → 先淡出，再恢复标题和大封面

拖进度条跨过时间点只算一次（`plan.done` 只往前走），不会关了立刻又弹；
换歌 / 暂停 / 继续都跟着走。设置页（设置 → 动态封面）的「AMLL 显示版本 / Spotify Canvas」就是同一套字段：
插件每 4 秒 `GET /api/cover-amll` 拉一次，在插件设置页改动则 `POST /api/cover-amll` 写回下载器（`localStorage` 只作下载器没起时的兜底）。
下载器存 `dynamicCover.amll`，CLI 与插件共用这一份 —— `/cover amll mode spotify` 播到一半切也能在几秒内看到大封面换成 Spotify 视频。

磁盘上的两版并存/切换（`/cover both on`、`/cover pick apple|spotify`）与这里的「显示哪版」互不冲突：
前者决定盘上 `<同名>.cover.mp4` 指哪版、SPW 用哪版；后者只决定 AMLL 插件用哪版（两版都镜像了才有得选）。

两版文件名分开存（`<sha1>.apple.mp4` / `<sha1>.spotify.mp4`），新版接口一次给齐：

```http
GET /api/cover-local-versions?id=<歌曲id>
→ { ok: true, apple: {path,mtime}, spotify: {path,mtime}|null, primary: {...}, canvas: true }

# 这首没有封面（1.3.0 起是 200 + none，不再是 404，见下）
→ { ok: true, none: true, apple: null, spotify: null, canvas: false,
    reason: '上次抓取失败：…', fetching: false,
    fail: { at, ago, error }|null, canFetch: true, sources: ['spotify','apple'] }

# 手动拉取（插件按钮 / 任何只有 id 的地方）
POST /api/cover-fetch      body: { id, force?, providers?, both?, url? }
GET  /api/cover-fetch?id=<歌曲id>&force=1        ← 同一件事，GET 免预检，curl 也能直接用
→ { ok: true, provider: 'apple', bytes, duration, has: true, apple: true, spotify: true,
    reason: '', url: '/api/cover-video?id=…' }
→ { ok: false, error: '这首歌在 Spotify / Apple 都没有动态封面', fail: {…}, canFetch: true }

# AMLL 插件行为设置（/cover amll 命令改的就是这一份；插件每 4 秒轮询）
GET  /api/cover-amll
→ { ok: true, settings: { mode:'both', canvas:true, canvasEverySec:0, canvasTimes:2,
                           canvasRepeats:1, canvasMaxSec:20, canvasHideCover:true, canvasOnlyLyric:false } }
POST /api/cover-amll  body: { mode?, canvas?, canvasEverySec?, canvasTimes?, canvasRepeats?, canvasMaxSec? … }
→ { ok: true, settings: {…} }          # 插件设置页写回；非法字段忽略、数值夹边界
```

**没有封面为什么不是 404**：插件每 3 秒问一次，404 和「服务端挂了」在它眼里长得一模一样，
它只能一轮轮重问（以前还会退到 `/api/cover-video` 拿一串 404）。所以这里改成
**200 + `none:true` + 原因**，插件据此停掉轮询、把原因显示出来 —— 见下面的「没封面时」。
老插件吃这个形状也不会坏：`ok` 是 true、两版都是 null，它就安静保留静态封面。

`/api/cover-fetch` 只要求一个 `id`：插件没有歌名，服务端自己按
「音乐库 → 客户端给的 hint → 网易云歌曲详情」补齐再搜歌。失败了也是 **200 + `ok:false` + 原因**
（用 4xx/5xx 的话插件那边只会拿到 null，原因就丢了）。
同一首正在抓时会回 `busy:true`，不会并发跑两条「搜歌 + 下载 + ffmpeg」。


老版本下载器没有这个接口时，插件退回 `/api/cover-local`（只有一版，当封面用、没有 Canvas），
所以升级不影响旧环境。只有一版（`both` 关着）时按主文件当前指的那版归属：
`apple` → 当封面；`spotify` → 封面和 Canvas 都用它（不然这版就没地方放了）。
视频画面是竖屏还是 1:1 由插件读 `videoWidth/videoHeight` 后按 `object-fit: contain` 自适应，
两边用 Apple 封面做模糊底，不会留黑边。

### 没封面时：提示 → 停请求 → 一键拉取（插件 1.3.0）

「抓不到是常态」这条现实得让用户看见，不然他只会觉得插件坏了。三件事：

| 情况 | 以前 | 现在 |
|---|---|---|
| 这首没有动态封面 | 插件每 3 秒问一次，问不到还退到 `/api/cover-video` 拿 404，永远空转 | 服务端回一次 `none` + 原因，插件**停掉轮询**（12 秒后补问一次，给「试听后台抓」留个机会），静态封面照旧 |
| 用户不知道能抓 | 得回网页浮层或 CLI 才知道有这功能 | 左下角一条提示：「《歌名》没有动态封面」+ 原因（上次失败 / 没凭证 / 真没有），带「拉取动态封面」「再查一次」「✕」 |
| 想手动补一首 | 只能 `/cover 3` 或网页浮层 | 点提示里的「拉取」→ `POST /api/cover-fetch {id}` → 抓完自动装载；设置页也有同一颗按钮（对着当前播放的歌） |

细节：

- `✕` 只对**当前这一首**生效，也只记在内存里（下次启动还会提示，不至于让人以为永久坏了）。设置里
  「没有动态封面时提示一句」可以整体关掉。
- 「拉取」在 `canFetch:false` 时是灰的 —— 没凭证点下去只会白等半分钟，按钮上直接说明原因。
- 抓取中不并发：同一首已经在抓时，第二次请求回 `busy`，不重复烧 CPU。
- 抓取过程走的是和下载/试听同一条链，所以 `data/logs` 和网页的「🐞 日志」里都能看到进度与失败原因；
  失败原因会在服务端记 6 小时（内存里，重启即忘），插件下次问就能把它显示出来。

它不读流，读**本地文件**。下载器把成品 mp4 镜像到：

```
%APPDATA%\net.stevexmh.amllplayer\amll-dynamic-cover\
    <sha1(id) 前 20 位>.mp4          ← 主文件（兜底）
    <sha1(id) 前 20 位>.apple.mp4    ← 大封面
    <sha1(id) 前 20 位>.spotify.mp4  ← 全屏 Canvas
```

为什么非要放这儿：Tauri 的 asset 协议白名单是 `$APPDATA/**`（见 amll-player 的
`tauri.conf.json`），只有这个目录下的文件能被 `<video src>` 直接读；音乐目录在别的盘，
插件拼什么路径都读不到。

镜像在两个时机发生：

- **抓完就镜像**：`fetchFor()` 落盘成功后调 `amllMirror()`，缓存时就备好了
- **懒镜像**：插件请求 `GET /api/cover-local-versions?id=` 时按版本补一次
  （老封面、刚 `pick` 过版本、单版老接口 `/api/cover-local?ver=` 都靠这条）

同卷硬链接（零成本）、跨盘复制（C 盘 vs D 盘就是这条，约 800KB/首）。开关是
`dynamicCover.amllMirror`（默认开）；关掉插件自动退回 `GET /api/cover-video?id=` 的 HTTP 流。
CLI 里用 `/cover mirror on|off` 改，`/cover` 状态卡的「插件镜像」一行就是它。

安装：双击 `amll extension/install.cmd`，或把 `amll-dynamic-cover.js` 丢进
`%APPDATA%\net.stevexmh.amllplayer\extensions\`，重启 AMLL Player。设置页侧边栏会多一个
「动态封面」页面，能开关替换、改下载器地址，另外可选再浮一个小窗。

细节（插件机制、`coverInner` 选择器、`ctx.http` 作用域坑、排错）见
[amll extension/README.md](../amll%20extension/README.md)。

---

## 9. 配置

```json
"dynamicCover": {
  "enabled": false,          // 单曲下载后自动抓
  "autoAlbum": true,         // 整专辑下载自动抓（不受 enabled 限制）
  "provider": "auto",        // auto | spotify | apple | local | none
  "maxSeconds": 0,           // 0 = 不截断（默认），保留原始循环长度；填正数才剪到那秒数
  "size": 640,               // 输出边长（老配置里的 480 在 high 档下会自动抬到 640）
  "quality": "high",         // high | std
  "dedupe": true,            // 同封面按 sha1 硬链接，只占一份磁盘
  "both": false,             // 一次抓两版（apple + spotify）
  "prefer": "apple",         // 两版都在时主文件用哪版
  "previewFetch": false,     // 试听时后台也抓一份
  "amllMirror": true,        // 镜像一份 mp4 到 %APPDATA% 给 AMLL 插件读
  "amll": {                  // AMLL 插件行为（/cover amll 与插件设置页共用，插件 4 秒同步一次）
    "mode": "both",          // both（Apple 封面 + Spotify 全屏）| apple（仅 Apple）| spotify（仅 Spotify，直接当大封面）
    "canvas": true,          // 是否允许 Spotify Canvas 全屏舞台
    "canvasEverySec": 0,     // 出现频率：>0 = 每隔 N 秒一场；0 = 整首随机
    "canvasTimes": 2,        // 每首最多几场（1~20）
    "canvasRepeats": 1,      // 每场连续重复播放几遍（1~10）
    "canvasMaxSec": 20,      // 单场最多停留秒（4~180；重复多遍时自动放宽到够播完）
    "canvasHideCover": true, // Canvas 播放时藏起大封面，只留歌名
    "canvasOnlyLyric": false // 只在歌词页放 Canvas
  },
  "proxy": "",               // 抓取走的代理（open.spotify.com 在国内必须走；Canvas 接口会自动回退直连）
  "dir": "",                 // local 来源的额外目录
  "spotify": {
    "spDc": "",              // 长期凭证（登录自动抓）
    "accessToken": "",       // 短效 token，约 1 小时；/cover spotify-token 抓
    "accessTokenAt": 0       // 抓取时间戳，用来判断过没过期（50 分钟后不再复用）
  },
  "apple": {
    "developerToken": "",
    "mediaUserToken": "",
    "storefront": "us"
  }
}
```

字段级说明见 [config.md](./config.md)。

---

## 10. 排错

| 现象 | 原因 / 处理 |
|---|---|
| 点「登录并自动抓取」没反应 | 没找到 Chrome/Edge：设 `BROWSER_PATH`，或手动粘贴 |
| `当前 Node 没有内置 WebSocket` | 自动抓要 Node 22+，老版本请手动粘贴 |
| 登录了还是「等了 300s 还没检测到登录」 | 登录窗口是不是被关掉了？或者 Spotify 在另一个标签页完成了登录（重试一次，profile 会记住登录态） |
| `Apple token 失效了` | token 有有效期，`/cover login apple` 重抓 |
| `这张专辑在 Apple Music 没有动态封面` | 很多专辑（尤其国内老专辑）确实没有，换 Spotify 或自己塞视频 |
| `Spotify 里没搜到匹配的曲子` | 歌名差异太大；用 `/cover url` 手动指定 |
| **`Spotify 换 token 失败：… totpVerExpired`** | TOTP 版本过期了。字典会自动拉新版（6 小时缓存），重试一次通常就好；一直不过期说明 `spot-secrets-go` 也断了，把 `SPOTIFY_TOTP_FALLBACK` 换成新版本 |
| **`sp_dc 已失效（Spotify 只回了匿名 token）`** | Cookie 过期：`/cover login spotify` 重新登录 |
| **`这首歌在 Spotify 没有 Canvas`** | 正常。实测 Blinding Lights / BIRDS OF A FEATHER 都没有（接口只回 3 字节），`auto` 会退到 Apple |
| `Spotify 搜索被限流（HTTP 429）` | 出口 IP 请求太密（token 本身是好的）。换代理节点 `/cover proxy <地址>`，或过一阵再试 |
| Spotify 抓取要 30~40 秒 | 正常：下载 1.4MB + ffmpeg 转码 7.9s 视频。网络部分只占 3 秒左右 |
| `/cover spotify-token` 抓到的是「匿名态」 | `sp_dc` 过期了：先 `/cover spotify <新的 sp_dc>`（或 `/cover login spotify`）再抓一次 |
| 浮层里抓取一直转 | 搜歌 + 下载 + 转码，正常 3~30s |
| `转码失败` | ffmpeg 不在 PATH：设置 → 高级里填 `tools.ffmpegPath` |
| SPW 里不动 | 插件设置里要打开「显示动态封面」；确认文件名是 `<同名>.cover.mp4` 且和音频同目录 |
| 想看清是哪一步挂的 | `/level debug` 后看 `cover` / `login` 模块日志 |
| `切换动态封面.cmd` 说 `No spotify version found` | 只有 apple 一版（这首歌在 Spotify 没 Canvas），正常 |
| AMLL 上封面是静态的 | 没装插件 / 插件没开「替换播放器里的封面」。ws 协议 v2 本身没有视频字段，动态封面只能靠插件塞 `<video>`（见第 8 节） |
| 插件装了但不动 | 镜像目录里没文件：`dynamicCover.amllMirror` 关着，或这首还没抓。`/cover preview on` + 播一遍会自动补 |
| `/cover pick` 后 AMLL 还是旧版 | 插件每 3 秒问一次镜像 mtime，等一两秒；还没换就重开一次播放器（插件 1.1.1 以下没有轮询，需要重装 `install.cmd`） |
| 插件左下角一直挂着「没有动态封面」 | 这是提示，不是错误：Spotify / Apple 都没有这首的动图，或上次抓取失败（提示里就写着原因）。不想看就把这一首点 ✕，或设置里关掉「没有动态封面时提示一句」 |
| 点「拉取动态封面」一直是灰的 | `canFetch:false` —— 下载器里没有可用凭证。先 `/cover login spotify` 或 `/cover login apple`（网页：设置 → 外观 → 动态封面） |
| 点「拉取」等很久最后失败 | 看提示里带回来的原因，或网页「🐞 日志」搜 `[cover]`。常见：Spotify 没 Canvas（换 Apple）、Apple token 过期（重抓）、搜索被限流（换代理） |
| 抓完封面还是静的 | 服务端抓完会顺手镜像到 `%APPDATA%`；插件下一次探测（点「再查一次」）才装载。还不行就看镜像目录里有没有 `<sha1>.apple.mp4` |

---

## 11. 和 AMLL-into-SPW 的对应关系

| SPW 要求（[文档](https://github.com/GaBoron/AMLL-into-SPW/blob/main/docs/功能说明.md#动态封面)） | 本项目 |
|---|---|
| 同名视频放在音频旁，如 `夜曲.flac` ↔ `夜曲.cover.mp4` | ✅ 就是这个命名 |
| 建议 H.264 编码的 MP4 | ✅ `libx264` + `yuv420p` + faststart |
| 静音循环播放 | ✅ 转码时 `-an` 去音轨 |
| 按 MP4→M4V→MOV→WebM→MKV→AVI→TS→M2TS 顺序找 | ✅ 输出 MP4，排第一 |
| 暂停时仍原速播 / 切歌保留上一首封面 | 插件侧行为，与本项目无关 |

另外 SPW 识别「粤语」靠音频的 language 元数据、歌词优先 `<同名>.ttml` —— 那是歌词侧的事，
本项目的歌词写入见 [config.md](./config.md) 的 `embedLyrics` / `exportLrc`。


## 2026-12-19 补充：单版主文件的来源识别（插件 1.4.1）

- **问题**：`dynamicCover.both=false` 时盘上只有主文件 `<同名>.cover.mp4`。若它是 Spotify Canvas（竖屏），旧逻辑因为认不出主文件来源（`versionsOf().active='custom'`）把它当 apple 版返回，插件在 apple 模式下把竖屏 Canvas 糊进 1:1 大封面。
- **修法**：抓取落盘时把来源写进 `data/dynamic-cover-sources.json`（按主文件小写绝对路径记 `{provider,size,mtime,at}`，读取时核对 size 与 mtime±2s，文件被替换自动失效；超 2000 条裁旧）。`versionsOf(song).active` 在没有分版文件硬链接/哈希匹配时改读来源记录：`spotify` / `apple` 直接作为版本，其余（`local` / `url` / 无记录）仍为 `custom`。
- **`/api/cover-local-versions`**：主文件来源是 Spotify 且没有独立 apple 分版时返回 `apple: null`、`spotify: 主文件`、`primary: 主文件`、`active: 'spotify'`；Apple 单版 / 来源不明保持 `apple: 主文件`、`spotify: null` 的旧行为。
- **插件 1.4.1**（`amll extension/amll-dynamic-cover.js`）：`fetchCoverSet` 在服务端显式给出 `apple` 字段时不再用 `primary` 回退（`v.apple === null` 在 apple 模式下保持静态封面）；老服务端没有 `apple` 字段时才退回 `primary`。升级插件请重新运行 `amll extension/install.cmd` 并重启 AMLL Player。
- **测试**：`tests/unit/dynamic-cover.test.js`（4 条）。
