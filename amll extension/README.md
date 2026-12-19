# AMLL 动态封面插件

给 [AMLL Player](https://github.com/amll-dev/amll-player) 用的单文件插件：

- **Apple Music / Spotify 动态封面**：把播放器里那张大专辑封面换成动态视频，位置、圆角、曲率全都不变。
- **Spotify Canvas 全屏舞台**：整首歌里按设置的频率出现（随机或每隔 N 秒一场），每场可连续重复 N 遍，播完就退场、不一直循环。
- **显示哪版可切**：`both`（Apple 大封面 + Spotify 全屏，默认）/ `apple`（仅 Apple）/ `spotify`（Spotify 视频直接当大封面）。
- **纯音乐 / 没有歌词**：不显示歌词，歌词页直接切成封面大图（大封面 + 歌名 / 歌手 + 进度条）。

不是浮窗，不是角落小窗——封面就是原来那个 648×648 的大图，只是它动起来了；
Canvas 则是偶尔盖满整屏的一次「舞台」，播完自动收起，回到封面 + 标题。

---

## 为什么需要它

AMLL Player 通过 WebSocket 协议接收播放状态，协议 v2 的 `StateUpdate` 只有这些字段：

```
SetMusic / SetCover / SetLyric / Progress / Volume / Paused / Resumed / AudioData / ModeChanged
```

封面 `AlbumCover` 只有两种形态：

```rust
AlbumCover::Uri { url }        // 图片 URL
AlbumCover::Data { image }     // 内嵌图片字节（mimeType + base64）
```

**没有视频字段。** 动态封面这条数据在协议层就断了，发送端再努力也推不过去。

之前退了一步：`ffmpeg` 从 mp4 抽首帧，base64 塞进 `setCover`。静态图，能动才怪。

这个插件换了条路：**不碰协议，直接在播放器 DOM 里把封面换掉**。

---

## 安装

### 方式一：脚本

双击 `install.cmd`，它把 `amll-dynamic-cover.js` 复制到：

```
%APPDATA%\net.stevexmh.amllplayer\extensions\
```

然后重启 AMLL Player。

### 方式二：手动

把 `amll-dynamic-cover.js` 整个文件拖进上面那个目录，重启播放器。

> 目录不存在就自己建一个。插件是**单文件**，不要放子文件夹里——AMLL 只扫目录下的 `*.js`。

### 验证装上了

`设置 → 侧边栏最下面` 会多出一个「动态封面」页面。能看到就说明加载成功。

关掉插件：把文件改名成 `amll-dynamic-cover.js.disabled`（官方约定的禁用后缀），重启即可。

---

## 用法

装好就完事，没有额外操作：**播到有动态封面的歌，大封面自己会动。**

| 场景 | 行为 |
|---|---|
| 显示哪版 | `mode`：`both`（默认，Apple 大封面 + Spotify 全屏）、`apple`（仅 Apple，不放 Spotify）、`spotify`（仅 Spotify，视频直接当大封面） |
| 有动态封面 | 大封面换成对应版本视频，按原始长度循环（`mode=spotify` 时竖屏按 cover 裁进圆角封面） |
| 有 Spotify Canvas | 按 `canvasEverySec / canvasTimes` 排场次，每场连续播 `canvasRepeats` 遍就收；不一直循环 |
| Canvas 播放时 | 大封面暂停并隐藏，屏幕上只留歌名 / 歌手（可用 `canvasHideCover` 关） |
| Canvas 播完 | 淡出，恢复标题和大封面 |
| 纯音乐 / 没有歌词 | 不显示歌词（空歌词或只有「纯音乐，请欣赏」这类占位词都算）：歌词视图隐藏，直接显示封面大图（大封面 + 歌名 / 歌手 + 进度条 + 控制按钮）；有真歌词的歌照常显示 |
| 没有动态封面 | 左下角提示「《歌名》没有动态封面」+ 原因，带「拉取动态封面」按钮；静态封面照旧，不报错、不闪烁 |
| 抓取中 / 抓完 | 提示条显示进度，抓完自动装载；服务端顺手镜像一份到 `%APPDATA%` |
| 切歌 | 自动换，跟着 `musicId` 走 |
| 切到别的页面 | 视频节点跟着 DOM 走，回来重新挂上 |

设置页里能调的：

- **下载器地址**：不用手填。下载器每次启动会把实际端口写进插件文件（`@port-hint` 那一行），插件按它连；万一没写成功，还会依次探测「上次保存的地址 → 8088 → 5273」，谁回 `/api/health` 就用谁。「测试连接」不通时也会自动找一次。
- **替换播放器里的封面**：主功能开关。关掉就退回静态图。
- **纯音乐 / 没有歌词时不显示歌词，直接显示封面大图**：默认开。空歌词或只有「纯音乐，请欣赏」这类占位词都当作没有歌词，强制隐藏歌词视图；手动点「歌词」按钮也会被按回封面视图，关掉本项才恢复 AMLL 原样。
- **AMLL 显示版本**：`both` / `仅 Apple` / `仅 Spotify`（与下载器 `/cover amll mode ...` 同步）。
- **播放 Canvas**：全屏舞台开关；「每首最多几场」（1~20）、「每隔几秒一场」（0 = 整首随机，>0 = 每隔 N 秒一场）、「每场重复播放」（1~10 遍）、「单次上限」（4~180 秒，重复多遍时自动放宽到够播完）、「Canvas 播放时藏起动态封面」、「只在歌词页放」。
- **没有动态封面时提示一句**：角落那条小提示；关掉就完全安静。
- **为当前播放的歌曲拉取**：手动触发一次（`POST /api/cover-fetch`），不用回播放页找提示条。
- **另外浮一个小窗**：默认关。开了可以在右下角浮一个可拖拽、可滚轮缩放的动态封面（也是 Apple 那版）。
- **整个关掉插件**：临时停用，不用删文件。

---

## 视频从哪来

**不跑流，读本地文件。**

Tauri 的 asset 协议白名单是 `$APPDATA/**`（见 amll-player 的 `tauri.conf.json`），也就是说只有 `%APPDATA%` 下的文件能被 `<video src>` 直接读。音乐目录在 D 盘，插件怎么拼路径都读不到。

所以下载器在缓存动态封面时**顺手镜像一份**到：

```
%APPDATA%\net.stevexmh.amllplayer\amll-dynamic-cover\<sha1(歌曲id) 前20位>.mp4          ← 主文件（兜底）
%APPDATA%\net.stevexmh.amllplayer\amll-dynamic-cover\<sha1(歌曲id) 前20位>.apple.mp4    ← 大封面
%APPDATA%\net.stevexmh.amllplayer\amll-dynamic-cover\<sha1(歌曲id) 前20位>.spotify.mp4  ← 全屏 Canvas
```

插件问下载器要路径（`GET /api/cover-local-versions?id=<歌曲id>`，一次给两版），
拿 `convertFileSrc` 一转，直接播本地文件。老服务端没有这个接口时退回
`GET /api/cover-local`（只有一版，当封面用、没有 Canvas）。

这么做的好处：

| | 本地镜像 | HTTP 流 |
|---|---|---|
| 内存 | 不占（浏览器自己 mmap） | 要解复用 |
| Range / 循环 | 原生支持 | 靠服务端实现 |
| 下载器关掉 | 照放 | 黑屏 |
| 端口改了 | 不受影响 | 要重配 |

跨盘会复制（C 盘 vs D 盘就是这条路，800KB/首），同卷直接硬链接、不占第二份。

镜像开关是 `dynamicCover.amllMirror`（默认开）。关掉就退回 HTTP 流。

### 兜底链

1. `convertFileSrc` 存在 + `/api/cover-local-versions` 返回路径 → **本地文件**
2. 老服务端只有 `/api/cover-local` → 只有一版，当封面用、没有 Canvas
3. 服务端明确回 `none` → **不造任何地址**，停掉轮询 + 出提示（1.3.0 起）
4. 服务端完全没响应 → 每 15 秒再问一次（服务没起/老版本），不刷屏

任何一步失败都不会弹错，也不会卡住播放。

### 轮询节奏（为什么不会一直发请求）

| 状态 | 间隔 |
|---|---|
| 有封面 | 3 秒（只为盯 mtime：`/cover pick` 切版本、现抓之后立刻换上） |
| 正在抓 | 4 秒（等结果） |
| 明确没有 | **停**，12 秒后补问一次就彻底停；点「拉取」/「再查一次」/换歌才重新开始 |
| 连不上 | 15 秒 |

---

## 原理

### 换封面这一段

AMLL 的大封面是：

```html
<div class="Q2PpKa_coverInner" style="clip-path: path('M 646.254 0 c ...')"></div>
```

图是 `background-image` 铺的，圆角是 `clip-path: path(...)` 画的曲率圆角（Apple Music 那个招牌形状）。

插件的做法很省事：**不动它的图，只在里面塞一个绝对定位的 `<video>`**。

```js
host.style.position = 'relative';           // 原本是 static
video.style = { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' };
host.appendChild(video);
```

父级已经有 `clip-path`，视频会被**同一套曲率圆角**裁掉——不用自己算圆角，也不会和 AMLL 的布局打架。

class 带 hash（`Q2PpKa_`），所以选择器是 `[class*="coverInner"]`。切歌、切路由时 React 会重建节点，注入的 video 会被一起带走，所以用 `MutationObserver` + 800ms 定时器双保险重新挂。

### 纯音乐这一段

AMLL 的歌词页有两个形态，由 react-full 的 `hideLyricViewAtom` 决定：

- `false`：歌词视图（竖屏 = 小封面 + 歌词；横屏 = 左封面右歌词）
- `true`：封面视图（竖屏 = 648×648 大封面 + 歌名 / 歌手 + 进度条 + 控制按钮，也就是截图那样）

WS 协议没有「切到封面视图」这种指令，但 AMLL 收到 `setLyric` 时会按歌词行数设这个开关：`lines.length === 0` 就置 `true`。所以下载器（`lib/amll.js`）先把纯音乐的占位歌词（「纯音乐，请欣赏」「此歌曲为没有填词的纯音乐，请您欣赏」…）识别成「没有歌词」改推空行。

插件这边再兜一层：`InstrumentalLyricGuard` 读 `musicLyricLinesAtom`，只要当前歌曲的歌词为空、或者每一行都是占位词，就把 `hideLyricViewAtom` 置 `true`；用户点「歌词」按钮想翻回歌词视图时也会被按回来（这首本来就没有歌词可看）。下一首有真歌词时不用插件恢复——AMLL 自己会按新的行数把它置回 `false`。设置项 `instrumentalCover` 关掉即可停用这层兜底。

### Canvas 这一段

Canvas 不进封面，走的是另一层：一个 `position: fixed; inset: 0` 的整页覆盖层，`z-index` 压在所有 UI 上面，但 `pointer-events: none`——它只是「舞台背景」，播放器该怎么点还怎么点。

```
┌──────────────────────────────────────┐
│  Apple 封面 → 模糊、压暗，铺满整屏    │  ← 竖屏 Canvas 两边不留黑边
│    ┌──────────────┐                  │
│    │ Spotify      │  object-fit:     │
│    │ Canvas       │  contain         │
│    │ (9:16)       │                  │
│    └──────────────┘                  │
│  歌名                                 │  ← 只保留标题
│  歌手  ·  SPOTIFY CANVAS              │
└──────────────────────────────────────┘
```

时间点不是随便定时器拍脑袋，而是读播放进度：

- `musicDurationAtom` / `musicPlayingPositionAtom` / `musicPlayingAtom` 都来自 `amllStates`（React-full 的模块副本），和歌词是同一份状态，拖进度条也准。
- `canvasEverySec = 0`：换歌时随机抽 1~`canvasTimes` 个点（12%~85%，两场之间尽量留 ≥15 秒）；`canvasEverySec > 0`：首场在开头附近随机，之后每隔 N 秒一场，最多 `canvasTimes` 场。`plan.done` 只往前走，拖过多个点也只放一次。
- 每场连续播 `canvasRepeats` 遍：视频保持 `loop = false`，`ended` 里判断还没到遍数就 `currentTime = 0` 再 `play()`；播完 / 出错 / 超时（`canvasMaxSec`，重复多遍时至少放宽到「时长 × 遍数 + 1.2s」）→ 先淡出，再恢复。
- 开演时给注入的大封面 `<video>` 打 `hiddenByCanvas` 标记并 `pause()`，结束后清掉标记再 `play()`——「只保留标题」就是这一步；新挂上的 `<video>` 也认这个全局标志。

Canvas 视频是竖屏（9:16）还是 1:1，插件不写死：`object-fit: contain` 交给浏览器，两边用 Apple 封面模糊底填满。

### 插件系统这一段

AMLL Player 的插件机制比想象中简单，几条硬规则：

1. **插件是一个 `.js` 单文件**，放在 `%APPDATA%\net.stevexmh.amllplayer\extensions\`。不是子目录，不打包也行。
2. **文件开头必须是连续的 `// @key value` 注释**，解析器遇到第一行非注释就停止：
   ```js
   const META_REGEX = /^\/\/\s*@(\S+)\s*(.+)$/;
   ```
   `@id` / `@version` / `@icon` 三个必需，缺一个就 `MissingMetadata` 不加载。`@name:zh-CN` 这类会注册进 i18n。
3. **执行方式是 `AsyncFunction`**：
   ```js
   new AsyncFunction("extensionContext", resolve, reject, waitForDependency, code)
     .bind(context, context, ...)
   ```
   所以插件里 `extensionContext` 是形参，`this` 也是它，**顶层可以直接 `await`**。
4. **不需要打包**。`window.React`、`window.ReactDOM`、`window.Jotai`、`window.RadixTheme`、`window.JSXRuntime` 都由宿主预先挂好，直接 `React.createElement`（这也是这个插件只有 20KB 的原因）。
5. **两个注入点**（`registerComponent(name, Component)`）：
   - `context` —— 挂在 `<App>` 顶层、`<Theme>` 外面，适合做无 UI 的逻辑组件。**这里不要用 Radix 组件**。
   - `settings` —— 设置页侧边栏会多一个你自己的页面，标题用 `@name`、图标用 `@icon`。
6. **状态读法**：`extensionContext.amllStates` 是 `@applemusic-like-lyrics/react-full` 整个模块的副本，`extensionContext.playerStates` 是播放器自己的 atom。注入的组件就在 App 的 jotai Provider 树里，直接 `Jotai.useAtomValue(amllStates.musicIdAtom)` 就能读。

用到的 atom：

| atom | 用途 |
|---|---|
| `musicIdAtom` | 当前歌曲 id → 拼 `/api/cover-local?id=` |
| `musicNameAtom` | 浮窗悬停时显示歌名 |
| `musicCoverAtom` | 浮窗的静态兜底 |
| `isLyricPageOpenedAtom` | 浮窗「只在歌词页显示」 |
| `musicLyricLinesAtom` | 判断当前歌词是否为空 / 只有纯音乐占位词 |
| `hideLyricViewAtom` | 纯音乐时置 `true`：隐藏歌词视图，显示封面大图 |

### 一个踩过的坑

`extensionContext.http`（Tauri 的 http 插件）看着最"正规"，但它有 URL 作用域限制，请求 `127.0.0.1` 直接抛：

```
url not allowed on the configured scope: http://127.0.0.1:8088/api/cover-local?...
```

所以 `fetchJson()` 是**先普通 `fetch`、失败再试 `ctx.http`**。下载器那边给了 `Access-Control-Allow-Origin: *`，普通 fetch 实测是通的。

---

### 显示版本与 Canvas 频率：和下载器同一份

这些设置由下载器配置 `dynamicCover.amll` 统一管理，命令和设置页改的是**同一份**：

| 字段 | 默认 | 说明 | 命令 |
|---|---|---|---|
| `mode` | `both` | `both` = Apple 大封面 + Spotify 全屏；`apple` = 仅 Apple（Spotify 不出现）；`spotify` = 仅 Spotify（视频直接当大封面） | `/cover amll apple\|spotify\|both` |
| `canvas` | `true` | Spotify Canvas 全屏舞台开关 | `/cover amll canvas on\|off` |
| `canvasEverySec` | `0` | 出现频率：0 = 整首随机；>0 = 每隔 N 秒一场（首场随机） | `/cover amll every 30` |
| `canvasTimes` | `2` | 每首最多几场（1~20） | `/cover amll times 4` |
| `canvasRepeats` | `1` | 每场连续重复播放几遍（1~10） | `/cover amll repeats 3` |
| `canvasMaxSec` | `20` | 单场停留上限秒（4~180；重复多遍时自动放宽） | `/cover amll max 45` |
| `canvasHideCover` | `true` | Canvas 播放时藏起大封面 | `/cover amll hide on\|off` |
| `canvasOnlyLyric` | `false` | 只在歌词页放 Canvas | `/cover amll lyric on\|off` |

- 插件 `Root` 每 4 秒 `GET /api/cover-amll` 拉一次（单独一条轮询，跟封面探测分开 —— 没封面的歌停掉封面轮询时设置照样更新）；插件设置页改动会 `POST /api/cover-amll` 写回下载器，失败时本地 `localStorage` 继续兜底。
- 下载器没起 / 老版本没有该接口时：完全沿用本地 `localStorage` 的设置（和 1.3.0 一样）。
- `GET /api/cover-local-versions` 响应里也带一份 `amll` 设置，老插件忽略即可。

## 排错

| 现象 | 原因 / 办法 |
|---|---|
| 设置里没有「动态封面」 | 文件没被认出来。检查：是不是放在子目录？开头三行 `@id`/`@version`/`@icon` 齐不齐？后缀是不是 `.js`？ |
| 大封面还是静的 | 那首歌没有动态封面（左下角提示里能看到原因），或下载器没跑且没镜像过。 |
| 纯音乐还是显示「纯音乐，请欣赏」 | 插件版本低于 1.5.0，或设置里关掉了「纯音乐 / 没有歌词时不显示歌词，直接显示封面大图」；更新插件并重启 AMLL Player。 |
| 左下角一直挂着「没有动态封面」 | 提示，不是错误：Spotify / Apple 都没有这首的动图，或上次抓取失败（原因就写在提示里）。点 ✕ 只对这首生效；设置里可以整体关掉。 |
| 「拉取动态封面」是灰的 | 下载器里没有可用凭证（提示里有「还没有可用的来源」）。先去下载器登录 Spotify 或抓 Apple token。 |
| 点「拉取」等很久最后失败 | 提示里会带回来原因；详情看下载器日志搜 `[cover]`。常见：Spotify 没 Canvas、Apple token 过期、搜索被限流。 |
| 抓完还是静的 | 点一次「再查一次」（让插件重新读镜像）；还不行就看 `%APPDATA%\net.stevexmh.amllplayer\amll-dynamic-cover\` 里有没有 `<sha1>.apple.mp4`。 |
| 大封面变黑了 | 视频加载失败但 opacity 没回落。设置页关掉「替换封面」再开一次，或重启播放器。 |
| 测试连接显示「连不上」 | 先看下载器在不在跑（`http://localhost:<appPort>/api/health`）。服务在跑但端口不对，点一次测试会自动找到正确端口并写回；再点一次确认。 |
| 改了 `appPort` 之后插件连不上 | 老版 `启动CLI版.cmd` 写死 `PORT=5273`，会把配置盖掉；已修成跟 `config.appPort` 走。重启下载器和 AMLL Player 各一次。 |
| 换封面了但不动 | 检查是不是走成了 HTTP 流且服务端 Range 有问题；设置页点「测试连接」。 |
| 有 Canvas 但不全屏 | ① 这首歌要有 spotify 版（`/cover both on` 或那次抓取带了 spotify）；② `mode` 不是 `apple` 且「播放 Canvas」开着（`/cover amll` 看状态）；③ 整首场次按 `canvasTimes`/`canvasEverySec` 排，可能还没到时间点。 |
| Canvas 播放时封面还亮着 | 看设置里「Canvas 播放时藏起动态封面」；刚切歌时 React 会重建封面节点，最多 800ms 后补隐藏。 |
| Canvas 像是一直循环 | 不会：单次上限（默认 20s）到点强制收。真遇到循环，先重启播放器（可能有别的脚本改了 `loop`）。 |
| 改了插件没生效 | 插件只在启动时加载，**必须重启 AMLL Player**。 |
| AMLL 更新后失效 | `[class*="coverInner"]` 这个选择器是逆向出来的，官方改结构就得跟着改。设置页会静默不注入，不会崩。 |
| 想看日志 | 开 WebView2 远程调试：`set WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222` 再启动播放器，`http://127.0.0.1:9222` 连上去看 console，标签 `[动态封面]`。 |

---

## 已知限制

- **只认 `musicId`**：本地音乐模式（不走 WS）拿不到下载器的歌曲 id，只能显示静态封面。要覆盖这种情况得按文件路径反查 `<同名>.cover.mp4`，但 asset 协议读不到音乐目录，还得下载器配合开 `?path=` 接口。
- **只换主界面的大封面**：歌词页里那个 96×96 的小封面（`SqBoeq_phonySmallCover`）和播放条上的 75×75 缩略图没动。要一起换就把选择器加进 `attach()`。
- **Canvas 要有 spotify 版才放**：`both` 关着、又只抓到 apple 那版的歌，全屏舞台没东西可放，插件就安静地只做封面（不会报错）。
- **旧缓存是方图**：2026-12 之前抓的 Canvas 已经被裁成 1:1，全屏放会是居中的方形（两边模糊底），重新 `/cover` 抓一次才会拿到竖屏原比例。
- **镜像会占地方**：每首听过的歌在 C 盘留一份（约 800KB，跨盘时是复制）。不想占就把 `dynamicCover.amllMirror` 关掉。
- **不接管播放源**：`registerPlayerSource` 在这版 AMLL 里是 `console.warn("Unimplemented")`，想让 AMLL 直接播下载器的库，现在做不到。

---

## 文件

| 文件 | 说明 |
|---|---|
| `amll-dynamic-cover.js` | 插件本体（单文件，直接可装） |
| `install.cmd` | 复制到 extensions 目录并提示重启 |
| `README.md` | 本文档 |
