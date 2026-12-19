# 参考项目克隆指南（`references/`）

> 用途：把[《竞品与参考项目调研》](./竞品调研-可增添功能-2026-12-18.md)里提到的外部开源项目**浅克隆**到项目根目录的 `references/<短名>/`，方便对照实现、抄接口字段、验证思路。
>
> 约定：`references/` 里只放**只读参考**的外部仓库 —— **不参与构建、不被 `lib/` / `ops/` / `server.js` 引用、不提交进版本库**；需要借鉴代码时先看对应仓库的开源许可证（见下表），不要整段复制 GPL/AGPL 代码进本项目。

---

## 1. 目录与命名约定

```
neteast music/
└── references/                # 参考仓库根目录（已在项目里建好，只有 README）
    ├── README.md              # 目录说明
    ├── UnblockNeteaseMusic-server/
    ├── musicdl/
    ├── yt-dlp/
    ├── gopeed/
    ├── spotify-downloader/
    ├── amll-ttml-db/          # ⚠️ 体积很大，见 §4 稀疏克隆
    ├── lrcget/
    ├── LrcApi/
    ├── Lyricify-Lyrics-Helper/
    ├── music-tag-web/
    ├── beets/
    ├── czkawka/
    ├── rsgain/
    ├── navidrome/
    ├── splayer/
    ├── listen1_chrome_extension/
    ├── lx-music-desktop/
    ├── lx-music-sync-server/
    ├── any-listen/
    ├── MusicFree/
    └── api-enhanced/
```

- 短名优先取仓库名（全小写、连字符保留）；组织名不同但仓库名相同的（如 `splayer`、`api-enhanced`）以本表为准。
- 克隆前先确认 `git` 可用（本机 `git --version` 已验证为 2.55），并在 Git Bash / PowerShell 里都能跑下面的命令（只用到 `git` 自身，不依赖 shell 特性）。

---

## 2. 一键克隆全部（Git Bash / PowerShell 通用）

在项目根目录执行（`--depth 1` 只拉最新一次提交，省时间省磁盘）：

```bash
mkdir -p references
cd references

# 换源 / 下载核心
git clone --depth 1 https://github.com/UnblockNeteaseMusic/server.git UnblockNeteaseMusic-server
git clone --depth 1 https://github.com/CharlesPikachu/musicdl.git musicdl
git clone --depth 1 https://github.com/yt-dlp/yt-dlp.git yt-dlp
git clone --depth 1 https://github.com/GopeedLab/gopeed.git gopeed
git clone --depth 1 https://github.com/spotDL/spotify-downloader.git spotify-downloader

# 歌词
git clone --depth 1 https://github.com/tranxuanthang/lrcget.git lrcget
git clone --depth 1 https://github.com/HisAtri/LrcApi.git LrcApi
git clone --depth 1 https://github.com/WXRIW/Lyricify-Lyrics-Helper.git Lyricify-Lyrics-Helper

# 曲库管理 / 标签 / 响度 / 去重
git clone --depth 1 https://github.com/xhongc/music-tag-web.git music-tag-web
git clone --depth 1 https://github.com/beetbox/beets.git beets
git clone --depth 1 https://github.com/qarmin/czkawka.git czkawka
git clone --depth 1 https://github.com/complexlogic/rsgain.git rsgain

# 多端 / 播放器 / 同步
git clone --depth 1 https://github.com/navidrome/navidrome.git navidrome
git clone --depth 1 https://github.com/SPlayer-Dev/splayer.git splayer
git clone --depth 1 https://github.com/listen1/listen1_chrome_extension.git listen1_chrome_extension
git clone --depth 1 https://github.com/lyswhut/lx-music-desktop.git lx-music-desktop
git clone --depth 1 https://github.com/lyswhut/lx-music-sync-server.git lx-music-sync-server
git clone --depth 1 https://github.com/any-listen/any-listen.git any-listen
git clone --depth 1 https://github.com/maotoumao/MusicFree.git MusicFree

# 网易云 API 上游社区分支（对照 lib/netease.js）
git clone --depth 1 https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced.git api-enhanced
```

> `amll-ttml-db` 体积很大（逐词歌词库 + 多格式副本），**不要**用上面的普通浅克隆，按 §4 稀疏克隆或直接走 raw 直链。

---

## 3. 按需克隆单个项目

```bash
cd references
git clone --depth 1 https://github.com/<owner>/<repo>.git <短名>
```

例：只想看 UNM 音源实现与本项目 `lib/unm.js` / `lib/multisource.js` 的差异：

```bash
git clone --depth 1 https://github.com/UnblockNeteaseMusic/server.git UnblockNeteaseMusic-server
# 对照 src/provider/*.js 与 README 的「音源清单」「环境变量」两节
```

---

## 4. 大仓库：`amll-ttml-db` 稀疏克隆

该仓库含**全部歌词的 6 种格式**（`.ttml/.lrc/.yrc/.qrc/.lys/.eslrc`）+ 历史原始歌词，全量克隆很慢很占地方。我们只关心网易云歌词索引与 `ncm-lyrics/`，用无 blob 稀疏检出：

```bash
cd references
git clone --depth 1 --filter=blob:none --sparse https://github.com/amll-dev/amll-ttml-db.git amll-ttml-db
git -C amll-ttml-db sparse-checkout set ncm-lyrics metadata
```

也可以完全不克隆，按调研报告 F7 的直链取单曲：

```
https://raw.githubusercontent.com/amll-dev/amll-ttml-db/refs/heads/main/ncm-lyrics/<网易云歌曲ID>.ttml
```

（同目录还有 `.lrc/.yrc/.qrc/.lys/.eslrc`；镜像站见该仓库 README。）

---

## 5. 参考项目清单（地址 / 本地目录 / 体积与许可证 / 看什么）

| 本地目录 | 仓库地址 | 体积量级 | 许可证 | 主要对照内容 |
|---|---|---|---|---|
| `UnblockNeteaseMusic-server` | https://github.com/UnblockNeteaseMusic/server | 中 | LGPL-3.0 | 音源清单（`bodian/ytdlp/youtube/...`）、`ENABLE_FLAC` 等环境变量、`src/provider/*.js` |
| `musicdl` | https://github.com/CharlesPikachu/musicdl | 中 | 自定义（禁商用，见其 README） | 平台 Client 清单与统一返回字段、搜索/下载拆分 |
| `yt-dlp` | https://github.com/yt-dlp/yt-dlp | 大（大量 extractor） | Unlicense | `--limit-rate`、`-c` 续传、`--download-archive`、`--concurrent-fragments`、`--cookies-from-browser` |
| `gopeed` | https://github.com/GopeedLab/gopeed | 中 | GPL-3.0 | 任务持久化/重启恢复、REST API、扩展(extension)机制、多连接 HTTP |
| `spotify-downloader` | https://github.com/spotDL/spotify-downloader | 小 | MIT | `sync` 歌单同步、`save`/`meta` 操作、`--download-ffmpeg` 依赖自举 |
| `lrcget` | https://github.com/tranxuanthang/lrcget | 小 | MIT | 扫目录批量补 `.lrc`、按时间偏移选版本、LRCLIB 交互 |
| `LrcApi` | https://github.com/HisAtri/LrcApi | 小 | GPL-3.0 | `/lyrics`、`/jsonapi`、`/cover`、`/tag` 写回标签、`--auth` |
| `Lyricify-Lyrics-Helper` | https://github.com/WXRIW/Lyricify-Lyrics-Helper | 中 | Apache-2.0 | 8 个歌词源、格式互转、翻译/音译/罗马音、时间偏移 |
| `music-tag-web` | https://github.com/xhongc/music-tag-web | 中 | GPL-3.0（附加条款） | Web 端标签批量编辑/刮削、繁简转换、文件名拆分、CUE 分轨、Subsonic API |
| `beets` | https://github.com/beetbox/beets | 中 | MIT | 自动标签、`replaygain` / `chroma` / `duplicates` / `missing` 插件 |
| `czkawka` | https://github.com/qarmin/czkawka | 大（Rust 多 crate） | MIT（Krokiet/Cedinia 部分 GPL-3.0） | "Same Music" 近似去重算法、坏文件/同名清理工具设计 |
| `rsgain` | https://github.com/complexlogic/rsgain | 小 | 见仓库 LICENSE | ReplayGain 2.0（BS.1770）计算与写标签、`easy` 整库扫描、`-m` 多线程 |
| `navidrome` | https://github.com/navidrome/navidrome | 大（Go） | GPL-3.0 | Subsonic API 兼容面、按客户端实时转码、歌词多格式读取 |
| `splayer` | https://github.com/SPlayer-Dev/splayer | 中 | 见仓库 LICENSE | PWA、桌面/任务栏歌词、逐字歌词、Subsonic/Navidrome 多服务器、Last.fm |
| `listen1_chrome_extension` | https://github.com/listen1/listen1_chrome_extension | 小 | MIT | 7 平台统一搜索/自动切源、浏览器扩展交互 |
| `lx-music-desktop` | https://github.com/lyswhut/lx-music-desktop | 大（Electron） | Apache-2.0（附加协议） | Scheme URL + 油猴脚本、开放 API 服务、自定义源 |
| `lx-music-sync-server` | https://github.com/lyswhut/lx-music-sync-server | 小 | MIT | 多端数据同步协议、快照恢复、`LX_USER_*` 配置 |
| `any-listen` | https://github.com/any-listen/any-listen | 中 | AGPL-3.0 | WebDAV 播放与数据同步、独立播放列表、Web 服务版部署 |
| `MusicFree` | https://github.com/maotoumao/MusicFree | 中 | 见仓库 LICENSE | 插件协议（CommonJS）、WebDAV 备份（勾选内容/恢复预览/歌单追加或替换） |
| `api-enhanced` | https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced | 中 | MIT | 上游社区维护分支：对照本项目 `NeteaseCloudMusicApi` 4.34.1 的接口差异 |

> 体积量级为大致判断（小 < 20MB、中几十 MB、大上百 MB 以上），以实际克隆为准；许可证以仓库内 `LICENSE` 为准。

---

## 6. 日常维护

- **更新某个参考仓库**（浅克隆改动了 `.git` 历史时用 `fetch` 更稳）：

```bash
git -C references/yt-dlp fetch --depth 1 origin && git -C references/yt-dlp reset --hard origin/HEAD
```

- **移除**：直接删除 `references/<短名>/` 整个目录即可，不影响项目任何代码。
- **查看已克隆了哪些**：

```bash
ls -d references/*/ 2>/dev/null
```

- 把 `references/` 加进 `.gitignore`（如果以后 `git init`），避免把几十 MB 的外部仓库带进版本库：

```
references/*
!references/README.md
```

- 克隆失败（超时/被墙）时优先检查代理：`git config --global http.proxy http://127.0.0.1:7890`，或改用 `https://ghproxy` 类镜像；项目内不需要任何脚本依赖 `references/`，克隆失败不影响运行与测试。

---

## 7. 与调研报告的对应关系

| 调研功能 | 建议先克隆 |
|---|---|
| F1 下载限速 / F2 任务持久化+断点续传 / F15 依赖自举 | `yt-dlp`、`gopeed`、`spotify-downloader` |
| F3 订阅追更 / F6 外部歌单导入 | `spotify-downloader`、`musicdl` |
| F4 一键发送链接 | `lx-music-desktop`、`listen1_chrome_extension`、`gopeed` |
| F5 长尾平台音源 | `musicdl`、`UnblockNeteaseMusic-server`、`api-enhanced` |
| F7 TTML 歌词 / F8 多源歌词 | `amll-ttml-db`、`lrcget`、`LrcApi`、`Lyricify-Lyrics-Helper` |
| F9 标签编辑 / F10 指纹去重 / F11 ReplayGain | `music-tag-web`、`beets`、`czkawka`、`rsgain` |
| F12 Subsonic / F13 PWA / F14 云备份 | `navidrome`、`splayer`、`any-listen`、`lx-music-sync-server`、`MusicFree` |
