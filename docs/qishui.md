# 汽水音乐（搜索 / 下载 / 歌词）

> 一句话：**能搜、音频直连汽水、歌词也用汽水自己的**。
> 搜索/详情/歌词走免登录车机 SDK；音频直链来自汽水 H5 歌曲页接口（免签名，整曲 m4a）。
> 会员/付费曲未登录只下发 30~60s 试听片段时，会直接报错，**不会偷偷换源，也不会把片段当整曲入库**。

## 1. 它用的是哪个接口

| 项 | 用的接口 | 说明 |
|---|---|---|
| 搜索 | `POST https://open.douyin.com/api/luna/v1/platform/search/` | 车机开放 SDK（Luna）的公开读，`access-token` 用 `open.qishui.com/.../client/token/get/` 发的 `client_token`，**免登录** |
| 详情 | `POST …/media/mget/` | 一次性拿元数据 + 歌词（**不含** `player_info`） |
| 歌词 | 详情里的 `display_info.lyric_info.lyric_entity.content` | **QRC 逐字歌词**（`[行起始ms,行时长]<字偏移,字时长,0>字…`） |
| token | `GET https://open.qishui.com/api/luna/v1/platform/client/token/get/` | 免登录；设备标识与 token 缓存在 `data/qishui.json` |
| 音频直链 | `GET https://beta-luna.douyin.com/luna/h5/seo_track?track_id=<id>` | H5 歌曲页接口，**无需签名/登录**；`track_player.video_model`（JSON 字符串）里的 `video_list` 给 `medium / higher / highest` 三档 m4a 直链 |
| 登录二维码 | `GET https://api.qishui.com/passport/web/get_qrcode/` | 抖音 passport 扫码登录（**需用已登录的抖音 App 扫码确认**）；返回 `token` 与 base64 PNG 二维码 |
| 扫码状态 | `POST https://api.qishui.com/passport/web/check_qrconnect/` | 按 `token` 轮询，`status`：`new / scanned / confirmed / expired`；确认后从 `Set-Cookie` 取 `sessionid` |
| 账号信息 | `GET https://api.qishui.com/luna/pc/me?aid=386088` | 带 `Cookie: sessionid=...` 校验登录态并取昵称 / 抖音号 / VIP |
| 登录态播放 | `POST https://beta-luna.douyin.com/luna/media-player` | 已登录时尝试（`Luna/19.1.0 Android` UA + Cookie）；未登录或签名不被接受会返回 `1000062 应用版本有风险`，自动回退 H5 |

**为什么音频不也走车机 SDK**：
`media/mget` 在未登录时不返回 `player_info`，车机协议里没有可用的播放取链接口；
而 H5 歌曲页接口是浏览器打开分享页时本来就会请求的公开读接口，返回的 `video_list`
包含整曲音频（非会员曲）或试听片段（会员曲），不需要碰 PC 端风控签名。

**为什么不用 PC 网页版**（`api.qishui.com/luna/pc/...`）：
它要字节的风控签名（`X-Argus` / `X-Gorgon` / `x-helios` / `x-medusa`），
免登录直接请求只会得到 `HTTP 200 + Content-Length: 0` 的空响应 —— 实测如此，这条路走不通。

**为什么不内置第三方解析站**（残像 API、各种 qsmusic 镜像）：
那是别人的服务器，随时会挂、会限流，还要把你的请求转给它。所以只用字节自己的公开接口。

## 2. 能力边界（实测，2026-12）

| 能力 | 状态 | 说明 |
|---|---|---|
| 搜索 | ✅ | 单次 20 条，关键词支持「歌名 + 歌手」 |
| 元数据 | ✅ | 歌名、歌手、专辑、时长、封面都齐 |
| 歌词 | ✅ | 覆盖率高（实测流行曲都有），逐字时间完整 |
| 音频直链 | ✅（有条件） | `seo_track` 返回整曲 m4a（`video_duration` 与曲目时长一致，如 172.9s）；**会员/付费曲未登录只给 30~60s 试听片段**，`resolveAudio()` 识别后抛 `QISHUI_PREVIEW` |

三档音质（实测示例：3 分 45 秒曲目）：

| `video_meta.quality` | 码率 | 体积示例 | 对应项目档位 |
|---|---|---|---|
| `medium` | ~65 kbps AAC | ~1.4 MB | `standard` |
| `higher` | ~129 kbps AAC | ~2.8 MB | 中间档 |
| `highest` | ~257 kbps AAC | ~5.5 MB | `exhigh` 及以上（无无损档时） |

下载流程：

```
汽水搜索（元数据 + 汽水歌词）
   ↓ 勾选下载
resolveUrl()   → song._platform = 'qishui'（或显式 source=qishui）
                 lib/qishui.js resolveAudio()：
                 seo_track → video_model.video_list
                 → 按音质选档：standard→medium；exhigh→highest；
                   lossless/hires→有无损用无损，否则 highest
                 → 校验 video_duration 与曲目时长，短于 80% 判为试听片段 → QISHUI_PREVIEW
                 → 汽水歌曲只走这一条路，失败也不回退到 UNM / 跨平台换源
   ↓
字节 CDN 直下 m4a（带 Referer: https://music.douyin.com/；扩展名按 mime_type=audio_mp4 直接定为 .m4a）
   ↓
ffprobe 时长校验（对不上就标 suspect）+ 元数据/封面/汽水逐字歌词写入
```

也就是说：**汽水搜到的歌，音频与歌词都来自汽水**；遇到会员曲拿不到完整版就明确失败，
不会悄悄拿别家音源顶上。

## 3. 使用

### 网页

搜索框上方点 **汽水** → 输入关键词 → 勾选 → 下载。
结果行会带 `汽水音乐` 徽标，`susp` 标记与普通下载一致；提示条会注明「会员曲未登录仅试听片段，不会自动换源」。

### CLI

```bash
node cli/index.js --no-tui --no-open --port=8104 --exec="p qishui 孤勇者 --limit=5"
# 或者进 TUI：
/p qishui 孤勇者
/dl 1 --quality=lossless
/dl 1 --source=qishui        # 显式指定汽水源（非汽水歌曲会直接报错）
```

### 程序化

```js
const nm = require('D:/P/projects/neteast music');

const r = await nm.searchPlatform('qishui', '孤勇者 陈奕迅', { limit: 5 });
const song = r.items[0];                  // 已带 _platform='qishui'
const lyric = await nm.qishui.lyric(song.id);
console.log(lyric.lrc);                   // 标准 LRC
console.log(lyric.qrc.slice(0, 120));     // 原始 QRC（逐字）

const audio = await nm.qishui.resolveAudio(song.id, { quality: 'exhigh' });
// { url, backups, quality:'highest', bitrate, size, format:'m4a', durationMs, headers, ... }
// 会员曲未登录只给试听片段时抛 err.code === 'QISHUI_PREVIEW'

await nm.download([song], { quality: 'lossless' });   // 音频直连汽水，歌词用汽水
```

### HTTP

```http
GET /api/platforms                              → 列表里会出现 qishui
GET /api/platform/search?source=qishui&q=孤勇者&limit=5
GET /api/lyric?id=<汽水trackId>&platform=qishui  → 汽水歌词（LRC）
GET /api/qishui/health                          → token / 设备标识 / 能否搜到 / 是否已登录
```

### 扫码登录（与网易云登录同款流程）

网页右上角「账号」→ 汽水音乐区块点「扫码登录」，或直接调用：

```http
POST /api/qishui/qr/generate   → { ok, token, qrcode(dataURL), copywriting, expireAt }
POST /api/qishui/qr/check      → body { token }；status: new / scanned / confirmed / expired
GET  /api/qishui/login-status  → { ok, loggedIn, userId, nickname, douyinId, isVip, vipStage }
POST /api/qishui/logout        → 清除本机保存的汽水登录态
```

- 必须用**已登录的抖音 App** 扫码（上游文案要求；汽水 App 扫码可能无法确认）。
- 确认后 `sessionid` 保存在 `data/qishui.json` 的 `auth` 字段（只存本机，不会返回给前端页面之外的接口）。
- 已登录时 `resolveAudio()` 会带上 Cookie 请求 H5，并额外尝试 `/luna/media-player`（拿到整曲流时优先）；如果上游仍只返回试听片段，照样按 `QISHUI_PREVIEW` 报错，不会拿片段冒充整曲。
- 扫码请求要带生成二维码时拿到的 `passport_csrf_token` Cookie，`lib/qishui.js` 在内存里按 `token` 缓存；**重启进程后未扫完的二维码会失效，需要重新生成**。

## 4. 歌词格式

汽水给的是 **QRC**：

```
[22280,3990]<0,310,0>都<2960,260,0>是<3220,120,0>勇<3340,170,0>敢<3680,310,0>的
```

- `[行起始ms, 行时长ms]`
- `<字相对偏移ms, 字时长ms, 0>` 后跟该字（直到下一个标签）

转成标准 LRC：

```
[00:22.28]都是勇敢的
```

需要**逐字**时（AMLL、洛雪、Salt Player 等支持行内时间）：

```js
nm.qishui.qrcToLrc(qrc, { enhanced: true });
// [00:22.28]<00:22.28>都<00:25.24>是<00:25.50>勇<00:25.62>敢<00:25.96>的
```

默认写进 `.lrc` 的是**标准格式**（兼容性最好，网易云客户端、车机、手机播放器都认）。
想改成逐字，在代码里把 `lib/lyrics.js` 里 `qishui.lyric(...)` 的 `enhanced` 传 `true` 即可
（暂未做成配置项，避免给设置页再加一堆开关）。

转换后会过一次 `lib/lyric.js` 的 `normalize()`，与网易歌词走同一套清洗
（统一时间戳、剔除版权尾行），所以两种来源的 `.lrc` 格式完全一致。

## 5. 为什么「第三方平台的歌」以前会配错歌词

老逻辑是 `netease.lyric(song.id)` —— 但 QQ/酷狗/酷我/汽水 的 id 是别家的。
拿汽水的 19 位 id 去查网易，要么 404，要么**命中一首完全无关的歌**并写进文件。

现在统一到 `lib/lyrics.js`：

| 来源 | 歌词 |
|---|---|
| `netease` | 网易歌词（原逻辑，含翻译合并） |
| `qishui` | 汽水 QRC → LRC |
| 其它（qq/kugou/kuwo/migu） | **返回 null**（宁可不写，也不写错） |

下载与试听（`lib/downloader.js` / `lib/preview.js`）都走这一层，保证「听到的」和「写进文件的」是同一份词。

## 6. 排错

| 现象 | 原因 / 处理 |
|---|---|
| 下载报「汽水音乐仅返回试听片段（60s / 全长 313s）」 | 会员/付费曲未登录只有 30~60s 试听流；不会换源，也不会下载残缺文件。可先在「账号 → 汽水音乐」扫码登录后再试（是否解锁取决于上游权限），或改用其它平台的搜索源 |
| 汽水扫码后一直「已扫码待确认」或过期 | 必须用**已登录的抖音 App** 确认；二维码有效期约 3 分钟，过期点「刷新二维码」；重启后端后旧二维码 token 缓存的 Cookie 丢失，需重新生成 |
| 扫码提示「上游已确认登录但没有返回 sessionid」 | 上游风控未下发 `sessionid`，稍后重新扫码；或检查本机网络/时间是否正常 |
| 汽水登录态显示「未登录（汽水登录态无效…）」 | `sessionid` 过期或被风控；退出后重新扫码即可，不影响其它账号与下载文件 |
| 汽水按钮显示「暂不可用」 | 连续失败 3 次触发熔断（5 分钟）。点 `/sources` 看原因；通常是网络或接口临时抽风 |
| 搜索能出结果，但下载后是别的歌手的音 | 汽水有大量同名翻唱。下载后会做时长校验，对不上会标 `可疑`；换一条再下 |
| 歌词为空 | 纯音乐 / 无版权词。`/api/lyric` 会返回「汽水音乐没有这首歌的歌词」 |
| 想删掉缓存的设备标识 | 删 `data/qishui.json`，下次自动重新生成（19 位数字） |

## 7. 相关文件

| 文件 | 职责 |
|---|---|
| `lib/qishui.js` | 客户端：设备标识、token 缓存、搜索 / 详情 / 歌词、QRC→LRC、`seoTrack()` / `resolveAudio()` 音频直链解析、`authQrcode()` / `authCheck()` / `loginStatus()` / `logout()` 扫码登录 |
| `ops/qishui/ops.js` / `transport/http/qishui.js` | 登录相关 ops 与 HTTP 路由（生成二维码、轮询、状态、退出） |
| `lib/providers/search/qishui.js` | 套进平台统一契约（`search(keyword, {limit,page})`） |
| `lib/platforms.js` | 注册为第六个搜索源（含 3 分钟缓存与熔断） |
| `lib/lyrics.js` | 按来源取歌词（download / preview 共用） |
| `lib/downloader.js` | 汽水歌曲直连分支（`resolveUrlUncached`）；`guessExt` 识别字节 CDN 的 m4a；库里记 `lyricSource` |
