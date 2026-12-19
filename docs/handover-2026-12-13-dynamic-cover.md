# 交接：动态封面（todo 第 9 条 + 三条追加需求）· 2026-12-13

> 给下一个 session / 下一位同事看的一页纸。先看「现在的状态」，再按需翻「代码地图」。

## 1. 这次做了什么

原始待办：`todo list.md` 第 9 条 —— Apple Music 动态封面 / Spotify Canvas。
做的时候用户追加了三条需求，最终交付是 4 件事：

| # | 需求 | 状态 |
|---|---|---|
| 1 | 抓动态封面，转成 mp4（试听条能看、能点开大图） | ✅ 完成，可运行 |
| 2 | 下载专辑时自动匹配并下载动态封面 | ✅ 完成（`autoAlbum`，默认开） |
| 3 | CLI 给已有专辑目录补 mp4（用户给路径，含子文件夹） | ✅ 完成（`/cover album <目录>`） |
| 4 | 凭证自动抓，用户只需「登录」这一个动作 | ✅ 完成（`/cover login spotify\|apple` + 网页按钮） |
| 5 | 目的是适配 [AMLL-into-SPW](https://github.com/GaBoron/AMLL-into-SPW) | ✅ 对齐（命名/编码已验证一致） |

`todo list.md` 第 9 条已勾掉。

## 2. 现在的状态（能跑的部分 / 不能跑的部分）

**能跑、已实测：**

- Apple Music 动态封面端到端：自动抓 token（4.3s）→ amp-api 搜歌 → 专辑 `editorialVideo` →
  ffmpeg 拉 m3u8 → 480×480 / 8s / 17KB MP4。（实测曲目：Taylor Swift《Fortnight》）
- 目录批量：3 个音频（含子目录、含无标签文件）→ 3 个 `<同名>.cover.mp4`，幂等、`--flat`、非音频过滤都过。
- 网页：试听条用视频顶掉静态图、点封面开全屏浮层、浮层里抓取、设置里的开关与「登录并自动抓取」按钮。
- CLI：`/cover` 全套子命令 + Tab 补全 + `/album --dl` + `/dl --cover/--no-cover`。
- `npm test` 全过（含新文件语法检查）。

**不能跑 / 没验：**

- **Spotify 端到端没验**（本机没有 Spotify 登录态）。登录抓取这条链路本身验过：Edge 启动 → CDP 连上 →
  轮询 Cookie → 超时提示 → 自动关窗、无残留进程。真正拿到 `sp_dc` 之后能不能换到 Canvas，需要用户登录后实测。
- Spotify 的 canvas 接口是 protobuf，用「扫字符串」的野办法取地址（见 §4），对方改协议时可能失效。

## 3. 代码地图

| 文件 | 作用 | 关键符号 |
|---|---|---|
| `lib/dynamic-cover.js` | 抓取/转码/落盘/批量/统计 | `status` `fetchFor` `fetchForFile` `fillFolder` `stats` `login` `probeAudio` `probeVideo` |
| `lib/browser-login.js` | 开本机浏览器抓凭证（零依赖 CDP） | `capture` `captureAndSave` `findBrowser` |
| `lib/store.js` | 库里补 `dynRel` 字段 | `patch(id, partial)`（新增） |
| `lib/downloader.js` | 下载后触发 + 任务级开关 | `createTask(..., {album, cover})`、`_run` 里的 `wantCover` / `coverJobs` |
| `server.js` | 4 个接口 + 配置白名单 | `/api/dynamic-cover`(GET/POST/DELETE)、`/api/dynamic-cover/login`、`/api/cover-video`、`serveFileWithRange()` |
| `lib/cli/commands.js` | `/cover` 命令 + `/album --dl` + `/dl --cover` | `cover(args)`、`COMMAND_ALIAS`、`COMPLETION_META` |
| `public/app.js` | 播放条视频 / 浮层 / 设置 | `loadDynCover` `showDynCover` `openCoverStage` `fetchDynCoverForStage` `loginDynCredential` |
| `public/index.html` / `style.css` | 浮层 DOM、设置项、样式 | `#coverStage` `#pbCoverVid` `#cfgDyn*` `.cover-stage` |
| `docs/dynamic-cover.md` | 用户文档（含 SPW 对应表与排错） | — |

数据落盘：

- 已入库的歌 → 音频旁 `歌手 - 歌名.cover.mp4`；库里记 `dynRel`
- 只试听 → `data/covers/<id>.mp4`
- 补已有目录 → 该音频旁 `<同名>.cover.mp4`
- 登录 profile → `data/browser-profile/<spotify|apple>/`（保留登录态，别删）

## 4. 关键决策与踩过的坑

1. **Apple 的动态封面挂在专辑上**（第一版抓不到就是这个原因）。单曲 `extend=editorialVideo` 恒空；
   正确路径：`songs/{id}/albums` → `albums/{albumId}?extend=editorialVideo`，
   字段 `motionDetailSquare` / `motionSquareVideo1x1` / `motionDetailTall` / `motionTallVideo3x4`，
   每项 `{ previewFrame, video }`，地址在 **`video`**（m3u8）。
2. **storefront 默认改成 `us`**：cn 区几乎没有动态图（实测三首全空），而匹配靠歌名，跟曲库区域无关。
3. **Spotify Canvas 是 protobuf 且字段随版本变** → 不写 proto 解析，按 wire format 递归扫长度分隔字段，
   捞「像 mp4 地址的字符串」（`harvestStrings` / `pickVideoUrl`）。只依赖「URL 是字符串」。
4. **凭证自动抓 = CDP，不装 Puppeteer**：Node 22 自带全局 WebSocket，自己写 60 行 CDP 客户端；
   用系统现成的 Chrome/Edge + 独立 profile；抓完 `taskkill /T /F`，profile 留着供下次复用。
5. **软失败**：整条抓取链 `catch(() => {})`，失败只写 `cover` 模块 debug 日志，绝不影响下载/入库/试听。
6. **任务结束等封面最多 45s** 再报「完成」，否则前端计数永远是 0。
7. **SPW 的命名要求就是 `<同名>.cover.mp4`**（`夜曲.flac` ↔ `夜曲.cover.mp4`），
   和我们一开始选的名字刚好一致；它建议 H.264 MP4 —— 我们正是 `libx264 + yuv420p + faststart + -an`。

## 5. 后续可做（没做，不是 bug）

- Spotify 实机验证（拿到 sp_dc 后跑 `/cover login spotify` → `/cover 1`）。
- Apple `media-user-token`：只有会员专属动态图才需要，目前抓到就存，没抓就空着。
- 转码参数可配：现在是正方形裁切（适合 SPW 的 `sleeve`/`replace`）；若要保留竖屏原比例，
  可加 `dynamicCover.aspect: 'original'`。
- 已下载专辑的批量补也可以做进网页（现在只有 CLI）；`fillFolder` 已经支持 `onStep` 回调，接线成本低。
- `dynamicCover.dir`（local 来源目录）目前只按 `歌手 - 歌名.mp4` 找，没做模糊匹配。

## 6. 怎么快速自测（不用真下载、不用凭证）

```bash
# 目录批量：造 3 个音频（含子目录/无标签），本地起 http 当来源，验证落盘与幂等
node /tmp/foldertest.js      # 脚本在临时目录，逻辑见 docs/dynamic-cover.md 第 5 节

# CLI 预演
node cli/index.js --no-tui --port=8100 --exec="cover album D:/Music/某专辑 --dry"

# Apple 真链路（会开一次浏览器抓 token，约 5~30s）
node cli/index.js --no-tui --port=8100 --exec="cover login apple"
node cli/index.js --no-tui --port=8100 --exec="cover album D:/Music/某专辑 --limit=3 --jobs=2"
```

## 7. 风险提示

- 两家的接口都是非公开的，改了就会失效 —— 失效表现是「抓不到」，不是报错崩掉。
- 自动抓凭证会**弹出一个浏览器窗口**（这是特性，不是 bug）；不要在没有交互的环境里调它。
- 不要把 `data/config.json` 里的 `sp_dc` / token 提交进仓库。
