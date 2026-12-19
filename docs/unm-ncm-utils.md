# UNM 换源 + NCM 解密 + 辅助模块

本文档汇总 UNM（UnblockNeteaseMusic）换源、NCM 文件解密，以及一批辅助工具模块。

## 1. UNM 换源（lib/unm.js）

复用 `@unblockneteasemusic/server`，把网易云歌曲匹配到第三方音源（酷狗/酷我/咪咕/QQ/波点/B站等）。

### 1.1 核心逻辑

- `matchSong(song, override)`：按「歌名 - 歌手」跨平台匹配，返回 `{ url, source, br, size }`
- 音源来源：优先用户配置 `unm.sources`；为空时用「全部内置源剔除不稳定源」后的国内稳定源
- **不稳定源**（默认剔除）：`ytdlp` / `youtube` / `youtubedl` / `pyncmd`
  - ytdlp/youtube 依赖 yt-dlp 走 YouTube，代理故障时报 JSON.parse
  - pyncmd 与自研 gdstudio 指向同一上游

### 1.2 片段预筛

酷我（kuwo）对部分收费曲只返回 30 秒试听片段（size 一两百 KB）。通过 `size × 8 / br` 估算时长，明显短于目标曲目（< 60%）就跳过换下一个源。

### 1.3 错源黑名单

主循环和兜底循环都先查 [错源黑名单](./lx-source.md#错源黑名单)，跳过已证实的错源，避免重下仍命中同一错版。

### 1.4 崩溃防护

兜底匹配（`match(song.id, stableClean, data)`）包裹 try/catch：所有稳定源都失败时 UNM 的 `Promise.any` 会抛 `AggregateError`（含某个源返回非 JSON 的 SyntaxError），必须吞掉返回 null，不能让异常穿透成未捕获异常导致进程崩溃。

### 1.5 健康检测（check）

分层检测 UNM 状态：
- `module`：进程内模块是否可用、内置音源数
- `tcp`：目标地址端口是否可连
- `http`：是否能收到 HTTP 响应
- `match`：可选，真跑一次解锁验证

> 注意：UNM 代理对普通 `GET /` 常常挂着不返回，这种「TCP 通但 HTTP 超时」是正常现象，检测逻辑会正确识别，不会误报地址填错。

### 1.6 进程内代理整合（lib/unm-proxy.js）

过去 UNM 是独立进程（端口 52100）。现在整合进主进程：
- 启动时探测目标端口：已被占用（外部 UNM 在跑）→ 直接复用
- 端口空闲 → 进程内启动 UNM HTTP 代理
- 统一 start / stop / status

## 2. NCM 解密（lib/ncm.js）

把网易云客户端下载的 `.ncm` 加密文件还原成 mp3/flac（纯本地解密，不联网）。

### 2.1 文件格式（社区公开逆向成果）

1. 文件头 magic：`ctenfdam`（8 bytes）
2. 2 bytes gap + 4 bytes(LE) key 数据长度
3. key 数据每字节 `^= 0x64`，AES-128-ECB 解密（coreKey），去掉前 17 字节 `neteasecloudmusic`，剩 32 字节作 RC4 密钥
4. 4 bytes(LE) meta 数据长度，meta 每字节 `^= 0x63`，base64 解码后 AES-128-ECB 解密（metaKey），去掉前 6 字节 `music:` 得 JSON
5. 4 bytes CRC + 2 bytes gap
6. 音频数据：按 0x8000 字节分块，每块 RC4(key) 解密

> 依据：NeteaseCloudMusicApi / ncm-converter 等开源项目公开的同一套算法。仅用于个人已有文件的格式转换，请尊重版权。

### 2.2 相关 API

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/ncm/scan` | 扫描目录下 .ncm 文件 |
| POST | `/api/ncm/convert` | 解密转换 |
| POST | `/api/ncm/selftest` | 自检 |

## 3. 辅助模块

### 3.1 账号管理（lib/accounts.js / lib/bili-accounts.js）

- 网易云多账号：`data/accounts.json`，扫码登录多个账号，cookie 分别保存
- B 站多账号：`data/bili-accounts.json`，同一套思路
- 切换账号 = 把选中账号 cookie 写进 config；退出只清当前 cookie，记录保留

### 3.2 歌词（lib/lyric.js）

歌词规范化/清洗/偏移校准，解决 `.lrc` 时间戳对不上的问题：
- 剔除网易偶尔塞的 `[99:00.xx]` 广告行
- 统一毫秒位数（2 位厘秒 vs 3 位毫秒）
- 处理一行多时间戳
- 剔除「作词 : xxx」这类占 00:00~00:02 的元信息行
- 折算 `[offset:+xxx]` 标签
- UNM 换源版本的整体平移校准

### 3.3 缓存（lib/cache.js）

轻量内存缓存：TTL 过期 + LRU 淘汰 + 单飞（同一 key 并发只跑一次）。用于搜索/歌词/详情/音源解析等读多写少接口。

### 3.4 本地库与错误日志

| 模块 | 数据文件 | 用途 |
|---|---|---|
| `lib/store.js` | `data/library.json` | 已成功下载的歌（增量下载 + 音乐库页面） |
| `lib/errorlog.js` | `data/errorlog.json` | 下载失败的歌（错误日志页面 + 重下） |

### 3.5 ZIP 打包（lib/zip.js）

极简 ZIP 打包器（store 模式不压缩），零依赖，支持中文文件名（UTF-8 flag），流式输出。

### 3.6 其它工具

| 模块 | 职责 |
|---|---|
| `lib/ffmpeg.js` | 定位 ffmpeg/ffprobe 可执行文件（优先绝对路径，回退 PATH） |
| `lib/http-utils.js` | 网络探测、ffmpeg 探测、局域网 IP 识别、`wrap` 异步路由包装 |
| `lib/netease.js` | 网易云 API 封装（搜索/专辑/歌手/歌单），含风控/代理健康缓存 |
