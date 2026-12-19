# 试听与 AMLL Player 同步

> 面向：想直接听、并把歌词/封面同步到 [AMLL Player](https://github.com/ITManCHINA/amll-player) 的人。
> 相关文件：`lib/preview.js`（试听会话 + 流代理）、`lib/player.js`（本机 ffplay 出声引擎）、
> `lib/amll.js`（WS 客户端 + 歌词转换）、`public/app.js` 的「试听」段、`tools/amll-mock.js`（没有 AMLL 时的模拟服务端）。

## 1. 它做了什么

```
网页点 ▶
   ↓
POST /api/preview/start         后端取链（本地文件优先 → 官方 → UNM 换源）
   ↓                            同时取歌词（本地同曲 .lrc 精确匹配优先 → 在线同源）
后端 spawn ffplay 在本机出声（声卡），返回 sid + 状态
   ↓
浏览器只做遥控器：进度/音量/暂停等通过 SSE 回传驱动 UI
   ↓
后端把状态推给 AMLL Player（WS V2）
```

**"后端出声"的含义**：后端负责取链、鉴权、状态广播，**真正出声的是后端在本机 spawn 的 ffplay 进程**，
驱动的是这台机器的声卡，浏览器 `<audio>` 不再发声。这跟以前的区别：以前是后端取链、网页 `<audio>` 出声；
现在是后端取链、后端 ffplay 出声，网页纯粹当遥控器。

三个设计要点：

| 决策 | 原因 |
|---|---|
| 不直接用 `<audio>` 出声 | 用户要求「播放不走浏览器」；网易 CDN 校验 `Referer`，直连常 403；签名链接还会过期 |
| 用 ffplay 而非原生音频库 | `speaker` 等原生模块在 Windows + Node v22 + 无 MSVC 下几乎装不上；ffplay 随 ffmpeg（System32）现成自带，零新依赖 |
| AMLL 由**后端**连，而不是网页连 | 手机/别的设备打开网页时，浏览器不在 AMLL 那台机上，直连 `127.0.0.1:11444` 连不上；后端常驻也不会因为刷新页面掉线 |

**进度同步**：ffplay 不主动报进度，后端用「起播时间 + 已播放时长」估算；暂停/seek/音量都靠
「记录状态 + 重启 ffplay（`-ss` 从指定位置起播）」，本地文件与网络流统一一套逻辑。

**暂停与恢复的几个坑（都已处理）**：

| 现象 | 原因 | 现在的做法 |
|---|---|---|
| 暂停后点播放没声，界面却显示「正在播放」 | 暂停时把 ffplay 进程杀了；再次播放同一首走了「复用会话」分支，只改内存状态、没重新起进程 | 复用会话时发现进程不在就真的起播（`resume()`），并用会话进度校准播放器位置 |
| 暂停很久后再放直接静音 | 直链签名过期，ffplay 拿废链接一起播就秒退 | 暂停超过 `urlTtlMs`（默认 10 分钟）自动重新解析；播放中异常秒退也会自动重解析并从原进度续播一次 |
| 暂停后播放条/按钮消失 | 旧版靠 ffplay 的退出码/信号判断「是否播完」，Windows 上被 kill 的进程退出码不稳定，偶尔被判成播完 → 发 `playEnded` → 页面自动切歌甚至收条 | 主动 kill 的进程直接作废（`startSeq`），永不发 `playEnded`；页面端也加了「暂停中收到播完就忽略」的兜底 |
| 按钮图标和真实状态对不上 | 只在 `playing` 变化时刷图标，漏一次就一直错 | 每次状态同步都刷；恢复失败时自动重播这一首，而不是干瞪眼 |
| **歌播到一半突然跳下一首** | CDN 断流/抖动时 ffplay 会「正常」退出（code 0），被当成这一首播完了 | ① 网络流加 `-reconnect / -reconnect_streamed / -reconnect_at_eof`，让 ffmpeg 自己重连；② 退出时比对进度：**播过 5 秒以上**且明显短于总时长才判定为「流被截断」，换新直链从原位续播一次（每首歌只抢救一次，避免死循环）。0 秒就结束不算截断——那是「没播起来」，走起播失败的处理（见排错表最后一条） |
| **调音量时卡一下** | ffplay 的音量只能在启动时用 `-volume` 指定，运行时改只能重启进程；拖滑块会连发几十次 | Windows 上改的是**音频会话音量**（`ISimpleAudioVolume`，按进程 PID），ffplay 的 `-volume` 固定 100 —— 纯软件增益，立即生效、**不重启进程**，运行时 16ms 一步渐变；起播先静音再淡入，避免第一声过响。非 Windows / 桥不可用时退回「320ms 防抖 + 重启一次」 |
| **网页开着播队列时连跳两首** | 后端队列的 `autoNext` 与页面 `playEnded → 下一首` 各切了一次 | 页面收到 `playEnded` 后先等 700ms；期间若收到后端 `playSong`（队列已接手）就放弃自己切歌 |

## 2. 网页操作

1. 搜索出结果后，每行封面右侧有一个 **▶**
2. 点它 → 后端 ffplay 出声，底部升起播放条：封面 / 歌名 / 歌手 / 可拖动进度 / 上一首 / 播放暂停 / 下一首 / 关闭
3. 同一首再点 ▶ = 暂停/恢复；播完自动下一首（后端发 `playEnded` 命令，页面按当前结果列表顺序切）
4. 已下载过的歌**直接播本地文件**，不走网络也不重新取链
5. 播放条上有**音量滑块 + 静音按钮**：拖动即时生效（发给后端调 ffplay 音量），值存 localStorage（刷新不丢），
   同时会以 `command/setVolume` 同步给 AMLL Player

命令行里也能控制同一套播放：`/play 3`、`/pp`（或 `Ctrl+T`）、`/vol 60`、`/seek +15`，
见 [cli.md](./cli.md#4-cli-命令)。后端 `/api/preview/control` 是同一个入口。
**CLI `/play` 无需打开网页也能出声**（ffplay 在本机响）。

连续播放用播放列表：`/qa`、`/album 1 --add` 入列，`/qmode shuffle` 切随机，`/next` `/prev` 切歌
（`Ctrl+N` / `Ctrl+B`）。听过的音频会缓存到 `data/cache/audio`，下次同曲直接本地起播（`/cache` 查看）。
详见 [cli.md](./cli.md#播放队列与缓存)。

B 站内容也能播（网页收藏夹/下载库行内 ▶、CLI `/bfav`）：已下载的播本地文件，否则现场取 DASH 音频流。
**B 站曲不配歌词**——视频不一定是那首歌，按标题匹配容易「歌词对不上」；切到 B 站曲时会向 AMLL
显式发送空歌词，不会留着上一首的词。封面用视频封面（已匹配元数据的用音乐封面）。

**纯音乐 / 没有歌词 → 不显示歌词，直接显示封面大图**：网易云对纯音乐不给空歌词，而是塞一行占位词
（「纯音乐，请欣赏」「此歌曲为没有填词的纯音乐，请您欣赏」等）。`lib/amll.js` 推 AMLL 前用
`isInstrumentalLines()` 识别：空行或每一行都是占位词（简繁、括号、标点都认）就改推**空歌词**；
只要夹了一行真歌词就照常推。AMLL 收到 0 行歌词会自动隐藏歌词视图、切成大封面 + 歌名 + 进度条
（`hideLyricViewAtom = lines.length === 0`）；动态封面插件 1.5.0 也会读 `musicLyricLinesAtom` 兜底
强制隐藏（含用户手动点「歌词」按钮想翻回去的情况）。WebUI / `.lrc` 文件本身不受影响，占位词照旧保留。

**歌词精确匹配（其它来源）**：试听优先用这首歌**自己的**本地 `.lrc`，不重新在线拉一份旧词：

1. 本地音频同一首对应的 `.lrc` —— 先看 store 记录登记的 `lrcRel`（歌词校准 / 歌曲自检改过的就是这份），
   再看本地音频同目录同名 `.lrc`，最后看 store 登记音频的同名 `.lrc`（从试听缓存起播也能命中）。
   只认这种「同曲文件配对」，不按歌名/歌手模糊搜；读取兼容 UTF-8（含 BOM）/ UTF-16 / GBK，空文件或无时间戳当没有。
2. 本地没有可用的 `.lrc` 才在线取，且只按**同源**取：`song._platform`（`netease` / `qishui`）→
   id 前缀（`qq:` / `kuwo:` / `kugou:` / `migu:` / `qishui:` / `bili:`）→ store 记录的 `lyricSource`；
   仍未知才按网易，且网易只接受**纯数字 id** —— 第三方平台 / 本地导入的 `file:…` id 宁可不配词，也不拿去问网易命中不相干的歌。
3. `/api/preview/start` 返回的 `lyric` 带 `source`（`local` / `netease` / `qishui`）；日志会写
   `试听歌词：歌名 · 本地 LRC 精确匹配（文件名）` 或 `在线（来源）`，一眼能看出用的是哪份词。

## 3. AMLL Player 同步

### 3.1 填地址

设置 → 左侧「试听」：

- 勾选 **同步到 AMLL Player（WebSocket 协议 V2）**
- 填 **WS 地址**，默认 `ws://127.0.0.1:11444`（AMLL Player 的默认监听端口）
- 点「测试连接」→ 会向 AMLL 发一条测试元数据
- 保存后后端立即建连，状态显示在输入框下方（已连接 / 连不上 / 连接中）

地址存在 `data/config.json` 的 `preview.amll.url`。连接策略分两种：

- **连上过又断了**（典型场景：为了装/更新动态封面插件重启了 AMLL Player）→ 自动指数退避重连，
  不受开关影响，最长 30s 一次；连上后自动把当前曲目、封面、歌词、进度整体重推一遍。
- **从没连上**（AMLL 压根没开）→ 默认不后台重试，避免刷日志/握手。要让它一直试，把
  `preview.amll.autoReconnect` 设为 `true`。

任何时候都可以用 CLI `/amll reconnect`（或 `/amll on [地址]`）或网页设置里「立即重连」手动接一次；
想主动停掉同步：CLI 输入 **`/amll off`**（`/amll disconnect` / `/amll 断开` 同义）——立即断开并写入配置
`preview.amll.enabled=false`，重启后也不会自动连；要再连用 `/amll on` 或 `/amll reconnect`（都会写回 `enabled=true`）。

### 3.2 推送了什么

按 AMLL WebSocket Protocol **V2**（[PROTOCOL_V2.md](https://github.com/amll-dev/ws-protocol)）：

| 时机 | 消息 |
|---|---|
| 连接建立 | `{"type":"initialize"}` → 之后 30s 一次 `ping`/`pong` |
| 开始播放 | `state/setMusic`（musicId、musicName、albumId、albumName、artists[]、duration 毫秒） |
| 有封面 | `state/setCover`（`source:"uri"` + 封面 URL）。动态封面不从这里走，见下 |
| 有歌词 | `state/setLyric`（`format:"structured"`，LRC 行 → `LyricLine[]`，无逐字时间时整行当一个 word） |
| 没歌词 / 纯音乐 | `state/setLyric` 推 **0 行**（空歌词，或只有「纯音乐，请欣赏」这类占位词 → 当空歌词）→ AMLL 隐藏歌词视图，直接显示封面大图（大封面 + 歌名 + 进度条） |
| 播放中 | `state/progress`（毫秒，节流 500ms，最后一条必发） |
| 暂停 / 继续 | `state/paused` / `state/resumed` |
| 改音量 | `command/setVolume`（`{command:"setVolume", volume:0~1}`） |
| 启动连接 / 手动重连成功 | 把上面整组**重推一遍**（否则 AMLL 会停在上一首或丢封面/歌词） |
| **关闭程序**（退出 CLI / 停服务） | 先把状态推空：`setMusic`（空歌名/无歌手）+ `setCover`（1×1 透明图）+ `setLyric`（0 行）+ `progress 0` + `paused`，等约 160ms 让帧发完，再断开连接 |
| **`--exec` 短进程退出** | **只有本进程自己起播过（`preview.now().active`）才推空**；否则只静默断开连接，不碰 AMLL 上的显示 |

> **为什么要「推空」**：协议 V2 没有 clear 指令，直接断开连接的话 AMLL 会保留最后一次的
> 歌名/歌词/封面，看着像程序还在跑。封面同理没有「清空」字段，用一张 1×1 全透明 PNG
> （`source:"data"`）把它顶掉。

### 动态封面：协议传不了，交给插件

协议 V2 的 `StateUpdate` 里**没有视频字段**（只有 `SetMusic / SetCover / SetLyric / Progress /
Volume / Paused / Resumed / AudioData / ModeChanged`），`AlbumCover` 是 `Uri{url}` 或
`Data{image:{mimeType,data}}` —— 动态封面（mp4）传不过去。

所以 ws 这条路只推**静态封面**（`_pushAmllCover()`），动态封面由 AMLL Player 插件
（`amll extension/amll-dynamic-cover.js`）解决：它往 `div[class*="coverInner"]` 里塞一个
`<video>` 覆盖层，读的是下载器镜像到 `%APPDATA%\net.stevexmh.amllplayer\amll-dynamic-cover\`
的 mp4。详见 [dynamic-cover.md](./dynamic-cover.md) 第 8 节。

> 早期版本会把动态封面抽一帧 JPEG 塞 `Data{image}` 推过去（配置 `dynamicCover.amllFrame`）。
> 插件上线后那张图被 `<video>` 盖住、看不见，每次切歌还白跑一次 ffmpeg，**已删除**。

| 命令 / 配置 | 作用 |
|---|---|
| `dynamicCover.previewFetch`（默认 `false`） | 试听时后台抓一份动态封面（插件立刻能放，SPW 也能直接放） |
| `/cover preview on\|off` | 同上 |
| `dynamicCover.amllMirror`（默认 `true`） | 把 mp4 镜像到 `%APPDATA%`，插件靠 `convertFileSrc` 直接读 |
| `/cover pick apple\|spotify` | 试听中切版本：主文件 + 插件镜像一起换，插件按 mtime 自动重建 `<video>` |

> **为什么音量用 `command` 而不是 `state`**：协议里 `state/volume` 的语义是
> 「**播放器**说自己的音量是 x」，而我们的声音在网页出，我们不是播放器；
> 要改变 AMLL 那边，只能发控制指令 `command/setVolume`。

### 3.3 反向控制

AMLL Player 上按暂停、拖动进度、拖音量、上一首/下一首，会以 `command` **或** `state` 回传：

| AMLL 发来 | 网页行为 |
|---|---|
| `command/pause` | 暂停 `<audio>` |
| `command/resume` | 继续播放 |
| `command/seekPlayProgress` | `audio.currentTime = progress/1000` |
| `command/forwardSong` | 播放列表中下一首 |
| `command/backwardSong` | 上一首 |
| `command/setVolume` | 设 `audio.volume` + 同步滑块 |
| `state/volume` | 同上（AMLL 作为播放器广播自己的音量） |
| `state/paused` / `state/resumed` | 暂停 / 继续 |
| `state/progress` | 与本地差 >1.5s 才当 seek（滤掉回声） |

链路：AMLL → 后端 WS → `preview` 事件 → SSE `/api/preview/events` → 网页执行。

**去回声**：我们把音量发给 AMLL 后，它可能把自己的 volume 广播回来。后端在 900ms 内、
差值 <2% 的回声直接丢弃；网页收到远端 `setVolume` 也只应用、不再回传 ——
否则「页面 → AMLL → 页面」会互相顶，滑块一直抖。

### 3.4 一个重要限制

AMLL 的 V2 协议**没有"让它播放某个音频 URL"的字段**（只有元数据、歌词、进度、PCM/封面二进制）。
所以 AMLL Player 负责**显示**（歌词、封面、进度），声音由本项目**后端本机的 ffplay** 播放。

如果你希望 AMLL 自己出声，需要它在本地打开同一个音频文件——那是 AMLL 自己的功能，本协议不涉及。

## 4. 接口

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/preview/start` | POST | body `{ song }` 或 `{ id }`，可选 `quality` / `source`；返回 `{ sid, streamUrl, directUrl, level, source, local, durationMs, resolveMs, song, lyric }`；`lyric` 为 `{ lrc, translated, source: 'local' \| 'netease' \| 'qishui' }`（本地同曲 `.lrc` 精确匹配优先） |
| `/api/preview/stream?sid=` | GET | 音频流代理，透传 `Range` → 206；校验 sid，避免变成开放代理（供 CLI / 外部播放器拉流，主出声走 ffplay） |
| `/api/preview/progress` | POST | `{ positionMs, playing }`，程序化调用上报进度（页面已不靠它出声） |
| `/api/preview/control` | POST | `{ action, volume?, positionMs? }`；`action` 取 `pause/resume/toggle/stop/seek/volume`，直接驱动本机 ffplay |
| `/api/preview/stop` | POST | 结束会话，停 ffplay，通知 AMLL `paused` |
| `/api/preview/status` | GET | 当前会话 + `volume` + `clients`（挂着的页面数）+ `player`（本机 ffplay 状态）+ AMLL 状态 |
| `/api/preview/events` | GET (SSE) | `state`（播放状态，含 `player`）、`command`（含 `playEnded` 自然播完、AMLL 指令） |
| `/api/preview/amll` | GET / POST | 读/写 `{ enabled, url }`，写会立即建连或断开 |
| `/api/preview/amll/test` | POST | 发一条测试状态，验证连接 |

配置项（`data/config.json`）：

```json
{
  "preview": {
    "enabled": true,
    "quality": "exhigh",
    "urlTtlMs": 600000,
    "amll": { "enabled": true, "url": "ws://127.0.0.1:11444" }
  }
}
```

`urlTtlMs`：直链保鲜期（毫秒，默认 10 分钟）。暂停超过这个时长再续播会先重新解析签名——
网易/B 站的链接都会过期，拿旧地址起 ffplay 会一起播就秒退（表现就是「点了播放没声音」）。

## 5. 自测（没有 AMLL Player 也能验）

```bash
# 1) 起服务
node server.js                       # 8088

# 2) 起一个假的 AMLL 服务端（会打印收到的每一条协议消息）
node tools/amll-mock.js              # 监听 ws://127.0.0.1:11444

# 3) 在设置里勾选 AMLL、地址填 ws://127.0.0.1:11444，保存
#    然后点任意一首的 ▶ —— 后端 ffplay 在本机出声，mock 终端会依次打印：
#    initialize → setMusic → setCover → setLyric → progress → resumed
#    1.2s 后 mock 还会主动发 pause、2.4s 后发 seekPlayProgress=42000，
#    后端会真的暂停并跳到 42 秒，用来验证反向通道。
```

## 6. 排错

| 现象 | 原因 / 处理 |
|---|---|
| 点 ▶ 报「没有拿到可播放的链接」 | 该曲所有源都失败（VIP 且 UNM 没开）。先看 `data/logs` 里的 `[preview]`，或直接下载验证能否取链 |
| 点了 ▶ 但本机没声音 | ① 确认机器有 ffplay（`where ffplay`）；② 看 `data/logs` 里 `[player]` 或 `[preview]` 的报错；③ 检查系统音量/静音（ffplay 走默认输出设备） |
| 歌「0 秒就播完」、日志刷 `提前结束（0s/…）` 然后队列暂停自动续播 | 声卡打不开。ffplay 只吐一句 `audio open failed` 并以 **code 0** 退出，从退出码看不出是失败，旧逻辑会误判成「流被截断」反复从 0s 续播。现在 `[player]` 会识别这句并**自动回退到 directsound** 重试一次（蓝牙切换 / 设备被独占时 wasapi 常打不开）；两条驱动都不行才报「音频输出设备打不开」，不再循环续播 |
| 播放条进度不动 | 页面靠后端 SSE 回传进度 + 本地插值；刷新页面或等服务端 `state` 推送校准即可 |
| 拖动进度后跳回 0 | 源站不支持 Range（少见）。ffplay 用 `-ss` 从指定位置起播，若是源站问题会记 `[preview]` warn |
| AMLL 显示「连不上」 | AMLL Player 没开、或地址写错。它在设置里能看到自己的监听端口；也可先跑 `tools/amll-mock.js` 验证本项目的 WS 客户端没问题 |
| AMLL 有歌名但没歌词 | 该曲没歌词（纯音乐），或歌词为空 → 推 0 行 `setLyric`，AMLL 隐藏歌词视图、直接显示封面大图（正常现象）。若纯音乐还显示「纯音乐，请欣赏」占位词：重启下载器（用上 `lib/amll.js` 的占位词过滤），或把动态封面插件更新到 1.5.0+ 并重开 AMLL Player |
| AMLL 歌词和当前歌对不上 | 看 `data/logs` 里 `[preview] 试听歌词：… 本地 LRC 精确匹配（…）` / `在线（…）` 确认用的哪份词：本地有同名 `.lrc` 时优先本地（想换词就改那份 `.lrc`，或在网页该行点 🎤 歌词校准/重拉）；在线取也只认同源数字 id，不会拿第三方 id 去问网易。若本地 `.lrc` 本身就是错的，删掉它后重新 `/play` 会在线重新取 |
| AMLL 变成黑封面、没歌名、▶，但进度还在走 | 显示被「推空」了（典型来源：另一个 `--exec` 短进程退出时无条件清空）。在本进程里 `/amll resend` 立刻重推当前曲目即可；队列切下一首也会自动恢复 |
| 手机访问网页点 ▶ 声音从电脑出 | 正常现象：声音由**电脑后端**的 ffplay 出（后端出声），手机网页只是遥控器，声音不从手机扬声器出 |
