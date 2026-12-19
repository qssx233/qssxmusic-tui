# 核心下载引擎（downloader.js）

下载器的核心逻辑，负责「URL 解析 → 音质选择 → 下载 → 元数据注入 → 校验 → 入库」全流程。

## 1. 整体流程

```
resolveUrl（URL 解析，带缓存 + 滑动窗口预取）
   ↓
downloadOne（单曲下载）
   ├─ 官方直链 → UNM 换源 → 自研 provider（multisource）
   ├─ 歌词 / 封面 ── 与下载**并行**取（原来在下载后串行，每首白等 200~800ms）
   ├─ downloadFile → lib/net.js（keep-alive 连接池 + 大文件 Range 分片 + 空闲超时）
   ├─ probeFile（ffprobe 探测实际时长/码率，受子进程闸门限制）
   ├─ verifyMatch（歌名/时长校验，识别错源）
   ├─ injectMetadata（ffmpeg 注入标题/歌手/专辑/封面/歌词，受同一个闸门限制）
   ├─ exportLrcFile（导出 .lrc 歌词）
   └─ 写库（store，800ms 合并落盘）→ 重命名落盘
   ↓
（任务收尾，串行）
   ├─ 等动态封面（最多 45s，抓不到的静默失败）
   └─ 下载后自检（songSync.auto，默认开）
        只检本次新增文件（--filelist），默认 dry-run，不联网时可用 --offline
        进度走 task-verify 事件 → 前端任务卡第二根条（tertiary 色）
```

## 1.1 传输层与并发（2026-12-12 提速）

| 机制 | 位置 | 作用 |
|---|---|---|
| keep-alive 连接池 | `lib/net.js` | 不再每个请求重建 TCP/TLS（对 CDN 省 1~3 个 RTT） |
| Range 分片 | `lib/net.js` | ≥ `segment.thresholdMB`（默认 16MB）且源支持 `Accept-Ranges` 时多路并行，**任一分片失败整体回落单流** |
| 空闲超时 | `lib/net.js` | socket 静默 `downloadIdleMs`（默认 20s）即中止，交给重试换源（原来只有整请求 30s，body 卡住察觉不到） |
| 取链预取 | `downloader.js` `_run()` 的 `warm()` | 每取走一首就把队首接下来几首的直链解析提前发起（`cache.url` 单飞去重），把换源 0.3~8s 藏进上一首的下载时间 |
| 子进程闸门 | `downloader.js` `withProc()` | ffprobe/ffmpeg 同时最多 `核数/2`（2~6）个，避免并发 6 时 12 个进程抢 CPU |
| 阶段计时 | `payload.timing` | `resolveMs / downloadMs / probeMs / injectMs / totalMs / ranged / parts`，任务结束打一行 `[download]` 汇总 |

配置项：

```json
{
  "concurrency": 6,
  "prefetch": "auto",
  "segment": { "enabled": true, "thresholdMB": 16, "parts": 3 },
  "downloadIdleMs": 20000
}
```

> 分片只对「CDN 单连接限速」有意义。本机千兆下实测单流已经 17.7 MB/s，
> 10MB 文件走分片反而略慢（623ms vs 585ms），所以阈值压在 16MB，小文件不折腾。

## 2. 关键函数

| 函数 | 职责 |
|---|---|
| `resolveUrl(song, source, quality)` | 解析下载 URL（带缓存，见下） |
| `resolveUrlUncached(...)` | 实际解析：指定 source 时强制走该源，否则走完整换源链 |
| `downloadFile(url, dest, headers, onProgress, signal)` | 委托 `lib/net.js`：流式下载到 `.part`，连接池 + 可选分片 + 空闲超时 |
| `injectMetadata(filePath, song, coverPath, lyrics)` | 用 ffmpeg 注入元数据（走 `withProc` 闸门） |
| `probeFile(filePath)` | ffprobe 探测实际时长/码率/格式（走 `withProc` 闸门） |
| `verifyMatch(song, probe)` | 歌名/时长校验，发现错源返回 `suspect` |
| `downloadOne(song, index, emitter, signal, subDir, opts)` | 单曲下载主流程 |

## 3. URL 解析（resolveUrl）

- 指定 `source`（下载源下拉选择）时，强制走该源：
  - `netease` → 网易官方
  - `unm` → UNM 换源
  - `24bit` / `rezenonance` / `gdstudio` / `lxsource` → 自研 provider
  - 其它 → 对应 UNM 音源 key
- 未指定（`auto`）时走完整换源链（见 [README](./README.md#换源链)）。
- 自研源在 `resolveUrlUncached` 里通过 `isSelf` 判断，指定时强制 `override` 启用。

## 4. 音质选择与降级

- `qualityRank(level)` 给音质档位排序：`sky > jymaster > jyeffect > hires > lossless > exhigh > standard`
- `qualityChain(cfg)` 生成音质降级链：首选音质 → 逐级降级（`autoQualityFallback` 配置控制）
- `targetQualityRank(cfg, source)` 计算目标音质档位（不同 source 可能不同）
- 下载后 `actualQuality()` 用 ffprobe 探测实际音质，修正展示

## 5. 内容真实性校验（防止假音频入库）

**问题背景**：洛雪聚合源偶尔会返回 HTTP 200 的 HTML 风控验证页（如百度 `baidu_ssp_verify`），URL 以 `.flac` 结尾时会被 `guessExt` 存成 `.flac`，ffprobe 解析不出时长（`duration=0`），导致片段校验和错源校验都被跳过，假文件被当成成功下载入库（典型特征：107191 字节的「FLAC 3kbps」文件，实际内容是 HTML）。

**防护**（`downloadOne` 在 probe 之后、片段校验之前）：

- `looksLikeAudio(filePath)`：读文件头 magic bytes，必须是已知音频格式（`fLaC`/`ID3`/`OggS`/`RIFF`/`ftyp` 等），否则判为无效
- 结合 ffprobe 结果：必须能解析出有效 `duration`（`> 0`）
- 校验失败：删除文件 + 清 URL 缓存 + 记错源黑名单 + 抛错换源

## 6. 错源校验（verifyMatch）

下载后校验实际文件与目标歌曲是否一致：

- **歌名校验**：`normTitle` 归一化后比对
- **时长校验**：ffprobe 探测的时长 vs 目标时长，明显不符（如 3:57 vs 4:44）判为错源
- 发现错源时：
  1. 返回 `suspect` 标记，UI 提示「疑似错源，可在音乐库重下」
  2. 把「歌 id + 源」记入 [错源黑名单](./lx-source.md#错源黑名单)
  3. 重下时跳过该源

## 7. 元数据注入

`writeMetadata` 配置开启时，用 ffmpeg 注入：
- 标题 / 歌手 / 专辑 / 专辑艺术家 / 曲目号
- 封面图（`downloadCover` 先下载封面）
- 歌词（`embedLyrics` 配置，写入 `lyric`/`unsyncedlyrics` 标签）

`exportLrc` 配置开启时，额外导出 `.lrc` 歌词文件（`exportLrcFile`）。

## 8. 增量下载与复用

- `skipDownloaded` 配置：下载前查 `store`，已存在且文件仍在的歌曲跳过
- `reuseOldPayload`：重下时复用旧文件的元数据 payload（避免重复拉取）

## 9. 文件命名

- `filenameTemplate` 配置，变量：`{index}` `{title}` `{artist}` `{album}` `{id}`
- `sanitize` 清理非法字符（Windows 保留字符、控制字符）
- `guessExt` 根据 URL/Content-Type/音质档位推断扩展名（`.flac`/`.m4a`/`.mp3`/`.wav`/`.ogg`）

## 10. 相关 API

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/download` | 提交下载任务（单曲/多曲） |
| GET | `/api/tasks` | 任务列表 |
| GET | `/api/task/:id` | 单任务状态（SSE 进度） |
| POST | `/api/task/:id/cancel` | 取消任务 |
| POST | `/api/resolve` | 解析下载 URL（不下载） |
| GET | `/api/sources` | 可用音源列表 |
