# 程序化调用 API（无 CLI、无浏览器）

> 面向：想在别的 Node 脚本 / 定时任务 / 机器人 / 后端服务里直接用这个下载器的人。
> 入口文件：仓库根目录 `index.js`（`package.json` 的 `main` 已指向它）。
> 这一层只是把现有 `lib/*` 组合起来，**没有重写任何业务逻辑**。

## 1. 引入

```js
// 绝对路径（Windows 记得写盘符，或直接用 file:// 形式）
const nm = require('D:/P/projects/neteast music');
```

前置条件：

- Node.js ≥ 18（用到全局 `fetch`）；
- 项目目录已 `npm install`（`node_modules` 存在）；
- 想下 VIP/无损就先备好登录态：走网页面板扫码登录一次，或直接改 `data/config.json` 的 `cookie`。

> **重要**：`require()` **不会**启动 HTTP 服务、不会开浏览器、不会占端口。
> 只有显式调用 `nm.server.start()` 才会监听。

## 2. 设计原则

```
        ┌───────────────┐
        │  index.js     │  ← 程序化 API（本文件）
        └───────┬───────┘
     ┌──────────┼──────────┐
     ▼          ▼          ▼
  cli/index  server.js   你的脚本
  (CLI 命令)  (HTTP/前端)  (require)
     └──────────┴──────────┘
              │
        lib/* 核心模块（netease / platforms / downloader / store / unm …）
```

- **同一个能力只有一个实现**：CLI 命令也是调这些函数，所以 CLI 能做的，代码都能做。
- 返回的都是普通对象/数组（可直接 `JSON.stringify`），错误统一 `throw new Error('中文原因')`。
- 耗时操作（下载）默认返回 Promise，进度用事件或回调拿。

## 3. 快速开始

```js
const nm = require('D:/P/projects/neteast music');

(async () => {
  const r = await nm.search('晴天 周杰伦', { limit: 3 });
  console.log(r.songs.map((s) => `${s.name} - ${s.artistText} (${s.id})`));

  const url = await nm.getUrl(r.songs[0], { quality: 'lossless' });
  console.log('直链：', url.source, url.level, url.url.slice(0, 60) + '…');

  const task = await nm.download(r.songs.slice(0, 1), {
    quality: 'exhigh',
    onEvent: (ev, d) => console.log(ev, d.name || d.id, d.error || ''),
  });
  console.log('完成：', task.status, `成功 ${task.done - task.failed} / 失败 ${task.failed}`);
})();
```

## 4. 搜索与详情

### `search(keyword, opts?) → { songs, total, … }`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `keyword` | string | 必填 | 关键词 |
| `opts.type` | number | `1` | 1 单曲 / 10 专辑 / 1000 歌单 / 100 歌手 |
| `opts.limit` | number | `30` | 每页数量 |
| `opts.offset` | number | `0` | 偏移（分页） |

返回：`type=1` 时是 `{ songs: Song[], total }`；专辑/歌单/歌手分别是 `{ albums }` / `{ playlists }` / `{ artists }`。

**Song 结构**（网易云）：

```js
{
  id: 347230, name: '晴天', artists: ['周杰伦'], artistText: '周杰伦',
  albumId: 18905, albumName: '叶惠美', duration: 269000,   // 毫秒
  cover: 'http://…jpg', track: 3, publishYear: '2003',
  _raw: { … 原始网易响应 … }
}
```

### `searchPlatform(source, keyword, opts?) → { source, sourceName, items, total, page, limit, via }`

跨平台搜索，只拿元信息（没有直链）。`source`：`netease` / `qq` / `kugou` / `kuwo` / `qishui` / `migu` / `deezer` / `audius`。后两个是 F5 新增的长尾平台：免 key 的公开 API，结果带 `_searchOnly:true`，下载时按「歌名 - 歌手」交给跨平台换源链找可下音频。
返回的 item 比网易 Song 多两个字段：`_platform`、`_platformName`，`id` 形如 `qq:0039MnYb0qxYhV`。

```js
const r = await nm.searchPlatform('kugou', '告白气球', { limit: 5 });
console.log(r.items[0].name, r.items[0]._platformName);
```

**汽水音乐（qishui）** 的 id 是它自己的 19 位 track id，下载时音频走换源，
但歌词会用汽水的 QRC 逐字歌词（详见 [qishui.md](./qishui.md)）：

```js
const r = await nm.searchPlatform('qishui', '孤勇者 陈奕迅', { limit: 3 });
const ly = await nm.qishui.lyric(r.items[0].id);   // { lrc, qrc, source:'qishui' }
const enhanced = nm.qishui.qrcToLrc(ly.qrc, { enhanced: true });
await nm.download([r.items[0]], { quality: 'lossless' });
```

### `sources() → Source[]`

各搜索源健康状态：`{ id, name, status: 'ok'|'cooldown', reason, retryAfterSec, experimental }`。

### 其它查询

| 函数 | 参数 | 返回 |
|---|---|---|
| `songDetail(ids)` | id 或 id 数组 | 单曲对象 / 数组（自动按 200 一批） |
| `album(id)` | 专辑 id | `{ album, songs }` |
| `playlist(id)` | 歌单 id | `{ playlist, songs }` |
| `artistTop(id, limit=30)` | 歌手 id | `{ songs }` 热门 |
| `artistAlbums(id, limit)` | 歌手 id | `{ artist, albums }` |
| `artistAll(id, max=300)` | 歌手 id | `{ songs }` 全部（分页拉） |
| `myPlaylists()` | — | 当前账号的歌单（需登录 cookie） |
| `dailySongs()` | — | 每日推荐（需登录） |
| `personalFm()` | — | 私人FM一批（约 3 首，需登录） |
| `likedSongs()` | — | 我喜欢的音乐（需登录） |
| `getLyric(id, opts?)` | 歌曲 id | `{ lrc, translated, romaji, lyricist, composer }` |

## 5. 取直链 / 下载

### `getUrl(songOrId, opts?) → { url, source, level, headers }`

| 参数 | 说明 |
|---|---|
| `songOrId` | Song 对象，或歌曲 id（会自动查详情） |
| `opts.quality` | 覆盖本次音质：`standard/higher/exhigh/lossless/hires/jymaster/sky` |
| `opts.source` | 指定音源（`netease`/`kuwo`/`kugou`/`qq`/`24bit`/`gdstudio`…），留空走自动换源链 |

返回 `headers` 是下载时需要的 `Referer` 等，自己下就用它。

```js
const u = await nm.getUrl(347230, { quality: 'lossless' });
// u.source = 'netease' | 'cross:bodian' | 'kuwo' …
```

### `download(input, opts?) → Promise<Task>`

`input`：Song 对象 / id / 数组（可混传）。

| 选项 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `quality` | string | 配置值 | 本次音质 |
| `source` | string | 自动 | 指定音源，失败不会偷偷换 |
| `force` | boolean | `false` | 忽略「已下载」记录强制重下 |
| `subDir` | string | `''` | 下载到 `output/<subDir>/`（整专辑用专辑名） |
| `label` | string | `程序化下载` | 任务名（只影响日志/界面） |
| `wait` | boolean | `true` | `false` = 立刻返回任务快照，不等完成 |
| `onEvent` | function | — | `(eventName, payload) => void`，逐曲进度 |
| `signal` | AbortSignal | — | 取消任务 |
| `manager` | DownloadManager | 默认单例 | 想要独立任务队列时传自己的实例 |

返回值（任务快照）：

```js
{
  id: 'task_1797…_1', status: 'finished',   // running | finished | cancelled
  label: '程序化下载', total: 3, done: 3, failed: 0,
  results: [ { id, name, rel, size, quality, source } … ],
  errors:  [ { id, name, error } … ],
  skipped: [ { id, name, reason: '已下载' } … ],
  duplicates: 0
}
```

### 事件

`download` 的 `opts.onEvent` 与 `nm.events`（全局）都能收到：

| 事件 | payload 关键字段 |
|---|---|
| `task-start` | `{ id, total, label }` |
| `task-progress` | `{ id, done, total, failed }` |
| `task-finished` | 整个任务快照 |
| `song-start` | `{ taskId, id, name }` |
| `song-progress` | `{ taskId, id, received, total }` |
| `song-done` | `{ taskId, id, name, rel, size, quality, source }` |
| `song-error` | `{ taskId, id, name, error }` |
| `song-retry` | `{ taskId, id, name, attempt, error }` |
| `song-warn` | `{ taskId, id, name, reason }` |

```js
nm.events.on('song-error', (d) => console.error('失败：', d.name, d.error));
```

### 任务管理

```js
nm.tasks.list();           // 全部任务快照
nm.tasks.get(id);          // 单个
nm.tasks.cancel(id);       // 取消运行中的任务 → boolean
nm.tasks.manager;          // 默认 DownloadManager 实例
```

> 想完全隔离（比如两个业务互不影响）：`const m = new nm.downloader.DownloadManager();`
> 然后 `nm.download(songs, { manager: m })`。

## 6. 数据 / 配置 / 日志

```js
nm.library.list();            // 已下载记录 [{ id, name, artist, rel, quality, size, at }]
nm.library.find(id);          // 单条
nm.library.has(id);           // 是否已下过（且文件还在）
nm.library.remove(id);        // 从库里删记录（不删文件）
nm.library.stats();           // { count, size, artists }
nm.library.importFromDisk();  // 把 output 里已有文件补录进库
nm.library.relabel(30);       // 修正老记录的音质标签

nm.errors.list();             // 下载失败记录
nm.errors.remove(id); nm.errors.clear();

nm.config.get();              // 当前配置对象
nm.config.set({ quality: 'lossless', concurrency: 4 });  // 局部合并并落盘
nm.config.path;               // data/config.json 绝对路径
nm.config.root;               // 项目根目录

nm.logger.recent({ limit: 100, level: 'warn', q: '460' }); // 翻日志缓冲
nm.logger.setLevel('debug');  // 开 debug（每个请求/换源细节都记）
nm.logger.subscribe((e) => process.stdout.write(`[${e.level}] ${e.msg}\n`));
nm.logger.hookConsole();      // 把本进程 console.* 也收进缓冲（默认不动别人的 console）
nm.logger.stats();            // 缓冲/落盘/级别统计
```

## 7. 内嵌 HTTP 服务

需要给别的进程、网页、手机用的时候（等价于跑 `server.js`，但不占 console）：

```js
const nm = require('D:/P/projects/neteast music');

const info = await nm.server.start({ port: 5273, host: '0.0.0.0', quiet: true });
console.log(info);   // { port, host, url, lan, already? }

// …自己的逻辑…

await nm.server.stop();   // 关 HTTP + 关内置 UNM 代理
```

| 方法 | 说明 |
|---|---|
| `nm.server.start({port,host,quiet})` | 启动，返回 `{port,url,lan}`；重复调用幂等 |
| `nm.server.stop()` | 关闭，返回 Promise |
| `nm.server.port()` | 当前实际端口（未启动为 0） |
| `nm.server.expressApp()` | 拿到 express 实例（要挂自己的路由时用） |

端口占用会 `throw`，message 已经是人话（含「先停止服务」或换端口的建议）。

## 8. 试听与播放控制（`nm.preview`）

> **声音由本机后端 ffplay 输出**：后端取链后 spawn ffplay 驱动声卡，浏览器只做遥控器。
> 所以这些方法**无需页面连接也能出声**（`nm.preview.now().clients === 0` 时照常从本机响）。
> 若已连接 AMLL Player，播放/暂停/进度/音量都会自动同步过去。

```js
const nm = require('D:/P/projects/neteast music');

const { songs } = await nm.search('晴天 周杰伦', { limit: 1 });
const info = await nm.preview.play(songs[0]);   // 解析 + 本机 ffplay 出声（有页面则同步 UI）

nm.preview.pause();                             // 暂停
nm.preview.resume();                            // 继续
nm.preview.toggle();                            // 播放/暂停切换
nm.preview.seek(42000);                         // 跳到 42 秒（毫秒）
nm.preview.setVolume(0.6);                      // 音量 60%（同时同步给 AMLL）
nm.preview.stop();                              // 停止并关闭播放

nm.preview.now();
// { active, name, artist, playing, positionMs, durationMs, volume(0~100),
//   level, source, clients, amll: { connected, url, peerVolume, … } }
```

| 方法 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `preview.play(song, opts?)` | `song` 归一化歌曲；`opts.quality/source` | `{ ok, sid, streamUrl, level, source, trial, trialEndMs, local, durationMs, resolveMs, clients }` | 解析 + 本机 ffplay 出声；有页面时广播 `playSong` 同步 UI；非黑胶 VIP 曲官方仅返回试听片段且换源失败时降级播片段（`trial:true`，`trialEndMs` 为片段时长） |
| `preview.start(song, opts?)` | 同上 | 同上（无 `clients`）；`lyric` 为 `{ lrc, translated, source: 'local' \| 'netease' \| 'qishui' }` | 解析 + 出声，不通知页面（网页自己点 ▶ 走这条）；歌词优先本地同曲 `.lrc` 精确匹配（见 [preview.md](./preview.md)） |
| `preview.stop()` | — | `{ ok }` | 结束会话、停 ffplay |
| `preview.pause()` / `resume()` / `toggle()` | `opts?` | `{ ok, playing }`；无会话时 `{ ok:false, error }` | 直接控制本机 ffplay，并同步给 AMLL |
| `preview.seek(ms)` | 毫秒 | `{ ok, positionMs }` | 超过总时长会被夹住 |
| `preview.setVolume(v)` | `0~1` | `{ ok, volume }` | 调 ffplay 音量 + AMLL 一起改 |
| `preview.progress(ms, playing)` | 毫秒 / 布尔 | — | 程序化播放器上报进度（出声端 ffplay 状态优先） |
| `preview.openStream(range)` | `'bytes=…'` | `{ status, mime, headers, kind, … }` | 取流描述（本地文件/远程代理，供外部播放器拉流） |
| `preview.now()` / `status()` | — | 见上 | `status()` 字段更全（含 sid/streamUrl/player/amll） |
| `preview.on('state' \| 'command', fn)` | 事件名 | — | `state` 播放状态（含 `player`）；`command` 是远端控制（含 `origin: 'cli' \| 'web' \| 'amll' \| 'player'`，`player` 是自然播完 `playEnded`） |
| `preview.amll.setVolume(v)` / `sendCommand(cmd)` | 见 [preview.md](./preview.md) | `boolean` | 直接操作 AMLL 连接器 |

**AMLL 音量为什么走 `command`**：V2 协议里 `state/volume` 的语义是「播放器广播自己的音量」，
而声音在本机 ffplay 出，我们不是 AMLL 里的播放器；要让 AMLL 那边跟着变，只能发控制指令 `command/setVolume`。
反方向（AMLL 拖音量）它发 `state/volume` 或 `command/setVolume`，我们两种都收。

## 9. 底层模块（需要更细粒度时）

```js
nm.netease      // 原始网易封装：call/search/album/playlist/songUrl/lyric/qrKey…
nm.platforms    // 多平台搜索：list/search/sourceById
nm.downloader   // DownloadManager / resolveUrl / downloadOne / relabelLibrary …
nm.multisource  // 跨平台换源链：fallback(song) / sources()
nm.unm          // UNM 封装：matchSong / check / availableSources
nm.ncm          // NCM 解密：scan / convertOne / decryptFile / selfTest
nm.bili         // B 站：qrGenerate / searchVideos / videoInfo / playUrl / favList
nm.accounts     // 多账号：publicList / setActive / logout
nm.cache, nm.store
```

> 这些就是 `lib/*` 本身，参数/返回与源码一致，升级时不用改你的调用代码。

## 10. 常见用法示例

### 10.1 整张专辑下到独立文件夹

```js
const { album, songs } = await nm.album(8220);
const task = await nm.download(songs, {
  subDir: album.name,                 // → output/叶惠美/
  quality: 'lossless',
  label: `专辑：${album.name}`,
  onEvent: (ev, d) => {
    if (ev === 'song-done') console.log('✓', d.name);
    if (ev === 'song-error') console.error('✗', d.name, d.error);
  },
});
console.log(`成功 ${task.done - task.failed}/${task.total}`);
```

### 10.2 只拿直链，自己用别的下载器下

```js
const r = await nm.search('告白气球', { limit: 1 });
const u = await nm.getUrl(r.songs[0], { quality: 'exhigh' });
const res = await fetch(u.url, { headers: u.headers });
// res.body → 自己落盘
```

### 10.3 跨平台找歌（网易没有版权的）

```js
const p = await nm.searchPlatform('kugou', '某首冷门歌', { limit: 5 });
if (p.items.length) {
  // 第三方平台的歌没有直链，交给换源链按「歌名 - 歌手」匹配
  await nm.download(p.items[0], { quality: 'exhigh' });
}
```

### 10.4 批量 + 失败重试（自己的策略）

```js
const ids = ['347230', '186016', '1330348068'];
for (const id of ids) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const t = await nm.download(id, { quality: 'exhigh' });
      if (t.failed) throw new Error(t.errors[0] && t.errors[0].error);
      break;
    } catch (e) {
      console.warn(`${id} 第 ${attempt} 次失败：${e.message}`);
      if (attempt === 3) console.error(`${id} 放弃`);
    }
  }
}
```

### 10.5 起服务给别人用（任务完成后自动关）

```js
const nm = require('D:/P/projects/neteast music');
await nm.server.start({ port: 5273, quiet: true });
process.on('SIGINT', async () => { await nm.server.stop(); process.exit(0); });
```

## 11. 注意事项

1. **不会自动监听端口**：`require` 只加载模块。要 HTTP 就 `server.start()`。
2. **不自动开浏览器**：开浏览器是 CLI 的行为，API 不管。
3. **下载默认跳过已下载**：库里已有且文件在就跳过；要覆盖传 `force: true`。目标音质更高时不会跳过，会下完替换。
4. **音质不是许愿**：拿不到时会自动降级（`autoQualityFallback`），实际档位看 `results[].quality` 或 `getUrl().level`，别假定一定无损。
5. **换源是「按名字猜」**：第三方音源靠「歌名 + 歌手 + 时长」匹配，错源会被时长校验拦下并记进 `data/source-blacklist.json`，重下时跳过。
6. **错误是 throw**：`download()` 的失败体现在返回任务的 `failed/errors` 里；参数错误、网络异常才 reject。
7. **进程可能不退出**：只要起过 HTTP 服务或内置 UNM 代理，事件循环就有句柄。收尾请 `await nm.server.stop()`；脚本模式可 `process.exit(0)`。
8. **日志默认不抢 console**：库不会劫持宿主进程的 `console.*`；需要就把 `nm.logger.hookConsole()` 显式打开。落盘与缓冲始终可用。
9. **并发**：默认按配置 `concurrency`（默认 4-8）；同时跑多个任务时同一首歌会被复用，不会下两份。
10. **登录态**：`cookie` 存在 `data/config.json`。扫码接口在 HTTP 层（`/api/qr/*`），程序化模式下要么复用已有 cookie，要么自己调 `nm.netease.qrKey/qrCreate/qrCheck` 再 `nm.config.set({cookie})`。

## 12. 2026-12-18 重构补充（HTTP 契约保持兼容）

- `index.js` 新增导出 `ops`（ops 注册表：`ops.run(name, params)` / `ops.runSync` / `ops.list()`），原有导出与返回形状不变；`config.set` 现在走 `ops/config/set`（拒绝未知顶层键，与网页 `/api/config` 共享归一化实现）。
- `GET /api/config` 与 `POST /api/config` 响应中的 `config.cookie` 固定为 `''`，改用 `hasCookie`（顶层与 `config` 内均有）表示是否已保存网易 cookie；POST 时 `cookie` 留空或不传表示「不修改」。
- `GET /api/events` 支持 `?topics=task,preview,bili,log`（可多选，默认 `task`）。默认主题下事件名与旧版一致（`task-start / song-done …`）；`preview` 主题事件名为 `preview.state / preview.command`，`bili` 主题为 `bili.task-start` 等，`log` 主题统一 `event: log`（支持 `since` 补发历史日志）。已建立连接会先收到 `: connected` 注释帧。旧 SSE 路径 `/api/preview/events`、`/api/bili/events`、`/api/logs/stream` 继续可用。
- 服务默认只监听 `127.0.0.1`。使用 `--host=0.0.0.0`（或 `HOST=0.0.0.0`）开放局域网时会生成访问令牌：非回环来源访问 `/api/*` 需带 `X-App-Token: <token>` 或 `?token=<token>`，否则 401（`code: 'EAUTH'`）；本机回环请求无需令牌。`/api/cover-*` 的 CORS 仅允许白名单 Origin（Tauri / 本机页面），其余 Origin 返回 403。
- 统一错误结构不变（`{ ok:false, error, stage, hint, code, reqId }`），响应头仍带 `X-Request-Id`。
- 新增自省接口 `GET /api/ops`：返回 ops 注册表（`name/domain/title/desc/params/cli`，当前 27 项）；`docs/ops.md` 由同一 schema 自动生成（`npm run docs:ops`）。`index.search()` / `searchPlatform()` 与 HTTP 搜索共用 `ops/search/*`。
- 歌词：`GET /api/lyric/ttml?id=&rel=&save=1` 取逐词歌词（F7）；`POST /api/lyric/batch` 启动批量补词（body `{mode:'missing'|'all', rels, limit, concurrency, embed, dryRun}`），`GET /api/lyric/batch` 列任务、`GET /api/lyric/batch/:id` 查进度、`POST /api/lyric/batch/:id/cancel` 取消（F8）。
- 汽水音乐登录：`POST /api/qishui/qr/generate` 生成抖音扫码二维码（返回 `{token, qrcode, copywriting}`），`POST /api/qishui/qr/check` 轮询（body `{token}`，`status`: `new/scanned/confirmed/expired`，确认后返回 `profile`），`GET /api/qishui/login-status` 查登录态与账号，`POST /api/qishui/logout` 退出（只清本机 `data/qishui.json` 的 `auth`）。
- `POST /api/download` 传入的请求号（`X-Request-Id` 对应的 `req.id`）会写入任务快照的 `reqId` 与下载事件负载；`task.results[i].timing` 新增 `resolveAttempts`（各源取链尝试的 `label/ms/ok`）、`lyricFetchMs`、`lyricWaitMs`。
- 局域网令牌也可通过 Cookie 复用：首次以 `?token=` 或 `X-App-Token` 访问成功后，响应会设置 `app_token`（HttpOnly，24h），后续同源资源请求无需再拼 token。

### 直接打开资源链接（手机/新标签页）

- 页面里的音频/封面/文件下载链接来自同源 `<img>` / `<a>`，首屏已经带过令牌时会命中 `app_token` Cookie；但用户**清掉 Cookie 后直接把 `/api/file?name=…` 粘到新标签页**会 401。
- 前端统一用 `public/js/core.js` 的 `apiUrl(url)` 给同源链接补 `?token=`（音乐库下载按钮已接入），复制出来的地址因此可直接在手机浏览器打开。
- 服务端不提供「凭空伪造令牌」的接口：令牌仅由启动时打印或 `NETEASE_APP_TOKEN` 指定；分享链接等于分享访问权，别贴到公开场合。

## 13. 2026-12-19 补充：一起听 HTTP 路由

一起听房间客户端（`lib/listen-together.js`；多人房 `lib/listen-together-multi.js`；聊天 / 云信 IM 桥 `lib/listen-together-im.js`；设计见 [listen-together.md](./listen-together.md) §7 / §11 / §12）。路由注册在 `transport/http/listen-together.js`，编排在 `ops/listen-together/ops.js`（ops 名 `lt.status / lt.create / lt.join / lt.leave / lt.report / lt.push / lt.playlist.sync / lt.invites.scan / lt.multi.create / lt.multi.join / lt.multi.leave / lt.multi.status / lt.multi.queue / lt.multi.operate / lt.chat.history / lt.chat.send / lt.im.status / lt.invite.send / lt.invite.contacts`）。
所有接口成功返回 `{ ok: true, data }`；业务失败仍为 HTTP 200 + `{ ok: false, error, code?, hint? }`（统一错误补充中间件照常带 `stage / reqId` 与 `X-Request-Id`）。**IM 凭证（accId / token）只存内存：不进任何响应、快照、SSE、日志或落盘。**

程序化入口也导出同一个房间实例：`nm.listenTogether`（EventEmitter，`on('chat' | 'state' | 'chat-status' | 'im-status' | 'play-event' | 'multi-state', fn)`）。CLI 与后端同进程，直接订阅 `chat` 事件把对面消息实时打进日志面板 / 终端；WebUI 走 SSE `GET /api/listen-together/events` 的同名 `chat` 事件。`chat` 负载：`{ kind:'text', id, sendUid, nickname, text, sendTime, own }`（`own=true` 是本机自己发的回显，CLI 不重复打印）；SDK 高阶消息缺 `nickname` 时用房间成员表补齐。

| 方法与路径 | 请求 | 成功 `data` / 失败 `code` |
|---|---|---|
| `GET /api/listen-together/state` | 无 | `data` 为房间快照：`enabled`、`connected`、`status`（`idle / hosting / joined / expired`）、`kind`（`'' / 'friend' / 'multi'`，未进房为空串）、`roomId`、`inviterId`、`creatorId`、`role`、`chatRoomId`、`inviteLink`（多人房为 `multishare?roomId=&inviterUid=&isFLT=false` 长链）、`members[]`、`remote`（远端指令或 `null`）、`local`（`active / songId / playing / positionMs`）、`imStatus`（IM 桥状态，见 `GET /api/listen-together/im/status`）、`lastPollAt`、`lastHeartbeatAt`、`lastError`、`lastHeartbeatError`（最近一次心跳失败信息，独立于 `lastError`，轮询成功不会清掉、心跳成功才清）、`pollMs`、`heartbeatMs`、`progressMs`（周期 PROGRESS 间隔，`0` = 关闭）、`lastProgressAt`（最近一次周期 PROGRESS 成功时间戳，未成功过为 `0`）、`initialListReported`（双人房进房 / 恢复 / 首次播放 / 手动推送是否已成功补报过初始播放列表）、`initialListAt`（最近一次成功上报时间戳，未报过为 `0`）、`initialListError`（最近一次初始列表上报失败原因，成功或无需上报为空）、`lastPushAt`（最近一次手动推送时间戳，未推过为 `0`）、`lastPushSongId`（最近一次手动推送的网易云歌曲 id）、`lastPrecacheAt`（最近一次房间歌单预缓存完成时间戳，未跑过为 `0`）、`lastPrecache`（最近一次预缓存结果 `{ ok, total, cached, skipped, failed, items? }` 或 `null`）、`netease`。房间存在且未过期时会向网易查一次 `listentogether_status`（双人房；刷新成员，`inRoom=false` 判 `expired`）或 `multi/match/status/get`（多人房；`active:false` / `roomId` 不一致判 `expired`）；未进房或已过期不发网络请求 |
| `POST /api/listen-together/create` | `{ force?: boolean }` | 已有有效房间且 `force` 非真 → `data` 带 `existing: true` 返回现有房间；`status === 'expired'` 时旧房间已在失效时清掉，直接新建（不再对旧房间发 `end`）；`force: true` 且房间仍有效则先退旧房再重建。失败 `ELT_DISABLED`（`enabled=false`）/ `ELT_LOGIN`（未登录）/ `ELT_API` |
| `POST /api/listen-together/join` | `{ link?: string, roomId?: string, inviterId?: string }`（`link` 或 `roomId+inviterId` 二选一） | 接受邀请进房（双人房 `room/accept`）。`link` 严格校验：仅 `https`、host 仅 `st.music.163.com` / `music.163.com`（可带路径 `/listen-together/share` 或 `/listen-together/multishare[/index.html]`）；`isFLT=true`（跟听业务）拒绝；`orpheus://` 深链只解析不执行；`163cn.tv` 短链经短链解析后再按同一规则校验。**`multishare` 链接自动转多人房 `multi/match/ack`（等价 `POST /api/listen-together/multi/join`）**，`data.kind === 'multi'`。失败 `ELT_DISABLED` / `ELT_INVITE`（链接无法解析或缺少参数，带 `reason`：`empty / unrecognized / bad_url / protocol / host / path / flt / room / inviter / deep_link`；多人房 `inviterUid` 非纯数字同）/ `ELT_MULTI_DISABLED`（`listenTogether.multi=false`）/ `ELT_EXPIRED` / `ELT_LOGIN` / `ELT_API` |
| `POST /api/listen-together/leave` | 无 body | `data.ok: true`、`data.ended: boolean`、`data.roomId?`、`data.kind?`（`'friend' \| 'multi'`）、`data.warning?`（退出上游失败但本机已退出时的提示）。双人房发 `listentogether_end`；多人房发 `multi/match/exit { roomId, exitType:'NORMAL_END' }`（`ELT_EXPIRED / ELT_NO_ROOM` 不算失败）。无房间时也返回成功（`ended: false`）。同时清聊天缓冲并关闭 IM 桥 |
| `POST /api/listen-together/report` | `{ commandType: 'GOTO'\|'PLAY'\|'PAUSE'\|'SEEK'\|'PROGRESS', songId?: string, progress?: number, playStatus?: 'PLAY'\|'PAUSE' }` | 手动上报一条播放指令；成功 `data` 为服务端回执对象 `{ commandType, songId, playStatus, progress, clientSeq }`（本机拼装的规范化参数，非上游原样返回）。失败 `EINVAL`（`commandType` 非法，`error` 含 `commandType`）/ `ELT_NO_ROOM`（未进房）/ `ELT_EXPIRED` / `ELT_DISABLED` / `ELT_NOT_NETEASE`（当前曲非网易云且未给 `songId`）/ `ELT_MULTI_UNSUPPORTED`（多人房不支持双人房的指令上报：请用 `POST /api/listen-together/multi/operate`） |
| `POST /api/listen-together/push` | `{ songId?: string, progress?: number, playStatus?: 'PLAY'\|'PAUSE' }`（留空取本机当前播放） | 手动把本机当前播放推给对端（仅双人房）：先强制补报一次 `REPLACE` 播放列表（确保对端 `sync/playlist/get` 有列表上下文），再上报 `GOTO`（带进度 / 播放态），最后补一次心跳。成功 `data`：`{ songId, name, playStatus, progress, list:{ commandType:'REPLACE', displayList, randomList, version }, play:{ commandType:'GOTO', clientSeq }, at }`（`displayList / randomList` 为逗号分隔字符串）。失败 `EINVAL`（`playStatus` 非法，schema 校验先于业务闸门）/ `ELT_NO_ROOM`（未进房，房间闸门先于 `ELT_DISABLED`）/ `ELT_EXPIRED` / `ELT_DISABLED` / `ELT_MULTI_UNSUPPORTED`（多人房请用 `multi/operate`）/ `ELT_NOT_NETEASE`（当前曲与入参 `songId` 都不是纯数字网易云 id）/ `ELT_STALE`（等待期间房间已变化）/ 补报列表或上报指令失败时返回对应 `error` |
| `POST /api/listen-together/playlist/sync` | `{ precache?: boolean, limit?: number }`（`limit` 1~200 整数，留空 = 全部；`precache` 默认 true） | `lt.playlist.sync`：把房间（对面）播放列表同步到本机队列并后台预缓存歌曲（仅双人房）。拉 `sync/playlist/get` → 去重纯数字 id → `songDetail` 回填 → 按房间 `playMode` 映射本机模式（`RANDOM → shuffle`，其余 `sequence`）重建队列（当前播放曲在列表里则 `focus` 到它，否则第 1 首）→ 刷新队列上报基线 → 后台调 `preview.precacheSongs()`（不阻塞返回；`precache:false` 关闭，`limit` 限制首数）。成功 `data:{ roomId, count, displayList[], playMode, mode, index, songs:[{ id, name }], precache:{ started, total } }`。失败 `EINVAL`（`limit` 超界 / 非整数）/ `ELT_NO_ROOM`（未进房，房间闸门先于 `ELT_DISABLED`）/ `ELT_EXPIRED` / `ELT_DISABLED` / `ELT_MULTI_UNSUPPORTED`（多人房请用 `multi/queue`）/ `ELT_NO_QUEUE`（本机队列不可用）/ `ELT_EMPTY_PLAYLIST`（房间播放列表为空）/ `ELT_STALE`（等待期间房间已变化，`skipped:true`）/ `ELT_LOGIN`（301 / 302）/ `ELT_API` |
| `POST /api/listen-together/match/start` | `{ songId?: string, type?: number }`（`type` 1/2，默认 2 陌生人房；`songId` 留空取当前播放曲） | 开始陌生人随机匹配：`/multi/match { type:2, songId, checkToken }`，成功后 30s 内每秒轮询 `status/get`，拿到房间快照自动进房。成功 `data:{ matching:true, songId, startedAt, maxWaitMs, existedRoomId }`；失败 `ELT_DISABLED` / `ELT_MULTI_DISABLED` / `ELT_MATCH_BUSY`（已在房或匹配中）/ `ELT_MULTI_NO_SONG` / `ELT_MATCH_FAILED`（上游 `failedType`）/ `ELT_API` |
| `POST /api/listen-together/match/cancel` | 无 | 取消进行中的随机匹配（`/multi/match/cancel`）；成功 `data:{ cancelled:true }`，无匹配 `ELT_MATCH_IDLE` |
| `GET /api/listen-together/match/status` | 无 | `data:{ matching, match:{ active, songId, startedAt, maxWaitMs, deadline }, lastMatchResult }`；未启用 `ELT_DISABLED` |
| `POST /api/listen-together/match/ack` | `{ roomId: string }`（必填） | 用官方匹配通知里的 roomId 调 `/multi/match/ack { inviterUid:'0', agree:true }` 确认进房；成功 `data` 为房间快照（见 `state`） |
| `GET /api/listen-together/invitations` | 无 | 扫描最近私信里的一起听邀请（只读，不落盘，不回传私信原文 / 昵称）。调用 `msg_private`（`offset:0, limit:30`）取最近联系人，最多 5 个非本人联系人各读一次 `msg_private_history`（`limit:30`），结果按 `(kind, roomId, inviterUid)` 去重、按时间倒序最多 5 条（只保留近 7 天；恶意 URL 与 `isFLT=true` 的邀请丢弃）。成功 `data`：`invites[]`（每条 `{ kind: 'duo'\|'multi', roomId, inviterUid, songId?, time, source }`）、`scannedContacts`、`scannedMessages`、`scannedAt`、`warnings?`（例如单个联系人私信读取失败的提示，不影响其余结果）。失败 `ELT_DISABLED`（`enabled=false`）/ `ELT_LOGIN`（未登录或登录态失效，上游 301 同）/ `ELT_API`（上游接口失败） |
| `POST /api/listen-together/multi/create` | `{ songId?: string, type?: 1\|2, force?: boolean }` | 创建多人一起听房间（私密好友房，`type` 默认 `1`；**不做随机匹配**）。`songId` 留空用本机正在试听的网易云歌曲（非数字 / `0` → `ELT_MULTI_NO_SONG`，不发网络）。请求体带动态 `checkToken`；成功 `data` 为房间快照（`kind:'multi'`、`roomId`、`chatRoomId`、`role:'host'`、`inviterId`、`inviteLink`、`imStatus`…）；已有有效房间且 `force` 非真 → `data.existing:true`。失败 `ELT_DISABLED` / `ELT_MULTI_DISABLED` / `ELT_MULTI_NO_SONG` / `ELT_CHECKTOKEN`（动态 checkToken 获取失败）/ `ELT_EXPIRED`（488）/ `ELT_LOGIN`（301/302）/ `ELT_API` |
| `POST /api/listen-together/multi/join` | `{ link?: string, roomId?: string, inviterUid?: string, inviterId?: string }`（`inviterId` 为 `inviterUid` 的别名） | 接受多人房邀请：`multi/match/ack { roomId, inviterUid, agree:true, checkToken }`；要求 `data.success === true` 且返回快照 `roomId` 与请求一致，否则拒绝。`link` 必须是 multishare 邀请（双人 share 链接 → `ELT_INVITE`）；`inviterUid` 必须纯数字（否则 `ELT_INVITE`）。已在同一多人房 → `data.existing:true`。成功 `data` 为房间快照（`kind:'multi'`、`role: 'host'\|'guest'`…）。失败 `ELT_DISABLED` / `ELT_MULTI_DISABLED` / `ELT_INVITE` / `ELT_CHECKTOKEN` / `ELT_EXPIRED` / `ELT_LOGIN` / `ELT_API` |
| `POST /api/listen-together/multi/leave` | 无 body | 等价 `POST /api/listen-together/leave`（多人房走 `multi/match/exit`）。无房间时 `{ ok:true, data:{ ok:true, ended:false } }` |
| `GET /api/listen-together/multi/status` | 无 | `lt.multi.status`：调 `multi/match/status/get {}` 刷新快照并返回多人房视图 `data`：`kind:'multi'`、`status`、`active`、`roomId`、`chatRoomId`、`roomType`、`inviterId`、`creatorId`、`role`、`onlineNums`、`members[]`、`currentSongBizId`、`nextSongBizId`、`current`、`nextSongs[]`、`waitSongCount`、`playingSongZanCnt`、`permission`、`heartBeatDuration`、`inviteLink`、`lastError`、`upstreamStatus`、`at`。服务端已无房间（`active:false` / `roomId` 不一致）或 488 → 收敛 `expired` 并返回 `ok:true, data:{ kind:'multi', active:false, status:'expired', roomId, lastError }`。失败 `ELT_DISABLED`（`enabled=false`，优先于 `ELT_MULTI_DISABLED`）/ `ELT_MULTI_DISABLED` / `ELT_NO_ROOM` / `ELT_EXPIRED` / `ELT_LOGIN` / `ELT_API` |
| `GET /api/listen-together/multi/queue?cursor=` | 无（`cursor` 可选） | `lt.multi.queue`：`multi/match/wait/song/list` + `multi/match/played/song/list`（真实请求体 `{ roomId, page: JSON({ size, cursor }) }`，played 带 `sort:2`）。成功 `data`：`{ kind:'multi', roomId, current, wait[], played[], waitSongCount, source:'wait/song/list'\|'snapshot', warnings?, at }`。**待播 / 已播接口异常（网络 / 上游非 200）不抛错**：降级用状态快照的 `playingSong / nextSongs / waitSongCount`（`source:'snapshot'`），`warnings[]` 说明原因；`ELT_EXPIRED / ELT_LOGIN` 则收敛失效并返回 `ok:false`；`ELT_DISABLED`（`enabled=false`，优先）/ `ELT_MULTI_DISABLED` / `ELT_NO_ROOM` / `ELT_EXPIRED` / `ELT_STALE`（等待期间房间已变化） |
| `POST /api/listen-together/multi/operate` | `{ operate: 1\|2\|3\|4\|5\|7, songId?: string, bizId?: string }` | 歌曲操作：1 推歌 / 2 置顶 / 3 点赞 / 4 切歌 / 5 红心 / 7 移除（`operate` 不在枚举 → `EINVAL`，参数 schema 校验先于业务闸门）。推歌 `songId` 留空用本机当前网易云歌（没有 → `ELT_MULTI_NO_SONG`），`bizId` 固定 `'0'`；其余操作 `songId` 若传必须纯数字。请求体带动态 `checkToken`；成功判据：ADD/SWITCH `failedCode === 0`，TOP/LIKE/HEART/REMOVE `failedCode === 0 \|\| result === true`。成功 `data`：`{ operate, name, songId, bizId, failedCode, result, at }`。失败 `ELT_DISABLED`（`enabled=false`，优先）/ `ELT_MULTI_DISABLED` / `ELT_NO_ROOM` / `ELT_EXPIRED` / `ELT_STALE` / `ELT_MULTI_NO_SONG` / `ELT_MULTI_OPERATE`（业务被拒，带 `failedCode`，房间仍有效）/ `ELT_CHECKTOKEN` / `ELT_LOGIN` / `ELT_API` |
| `GET /api/listen-together/chat/history?limit=&cursor=` | `limit` 1~50（默认 50），`cursor` 可选 | `lt.chat.history`。多人房：`multi/match/msg/history { roomId, direction:0, page: JSON.stringify({ size, cursor }) }`，解析真实记录形状（`records[i]`：`sendUid / nickname / sendTime / msgType / msgId / clientMsgId` + `imChatRoomMsgBody{ text / mainStateText / msgRichText.contentTextList[].text / emoji }`，只收 `msgType === 0` 的文本消息，`page.cursor / page.more` 为分页），按 `sendTime` 升序返回 `data:{ messages[], cursor, hasMore, source:'http', supported:true }`（消息视图 `{ kind:'text', id, sendUid, nickname, text, sendTime, own }`），并合并去重进本机缓冲；非致命错误返回 `ok:false, code, data:{ messages: 本机缓冲, cursor:'', hasMore:false, source:'im-buffer', supported:false }`（488 / 301 同时收敛房间失效）。双人房不发 HTTP：`ok:true, data:{ messages: 本机 IM 缓冲, cursor:'', hasMore:false, source:'im-buffer', supported:false }`。失败 `ELT_DISABLED`（`enabled=false`，优先）/ `ELT_IM_DISABLED` / `ELT_NO_ROOM` / `ELT_EXPIRED` / `ELT_STALE` |
| `POST /api/listen-together/chat/send` | `{ text: string }`（必填，`trim` 后 1~100 UTF-16 单位） | `lt.chat.send`：优先 SDK `sendText`（**带官方同款业务扩展 `custom`**：`buildChatExt()` 生成 `{ serverExt:{ gender, avatarUrl, nickname, msgId, userId }, appName:'music', clientExt:{ bizType:'listenTogether', ltType, roomId, clientMsgId } }`，否则对端官方 App 聊天面板看不到；建连与发送用 `user_detail` 取到的真实昵称 / 头像 / 性别，失败回退默认昵称与空头像），失败自动降级 HTTP `POST /api/middle/im/chatroom/send`（eapi；`chatroomId / msgType:0 / clientExt{bizType,ltType,roomId} / msgBody{msg,msgType:0}`）。发送目标由当前房间派生（`{ kind, roomId, chatroomId }`）并随调用传入 IM 桥：IM 桥未建连 / 连接中 / 已 fallback / 重启恢复后尚未连上时仍可走 HTTP 兜底（无需等待 `_target`）；仅当 IM 桥既无 `_target` 也拿不到房间目标时才 `ELT_IM_NOT_CONNECTED`。成功 `data:{ text, via:'sdk'\|'http', at, clientMsgId?, fallback?: true }`（降级时带 `fallback:true`），同时把本机消息（`own:true`）广播为 SSE `chat`。失败 `EINVAL`（缺少 / 空文本，schema 校验先于闸门）/ `ELT_CHAT_TOO_LONG`（超过 100 字）/ `ELT_DISABLED`（`enabled=false`，优先）/ `ELT_IM_DISABLED` / `ELT_NO_ROOM` / `ELT_EXPIRED` / `ELT_STALE`（发送期间房间已变化）/ `ELT_CHAT_RATE`（405 过频）/ `ELT_CHAT_BLOCKED`（407 内容被拦）/ `ELT_CHAT_ROOM_GONE`（404 / 488 聊天室失效）/ `ELT_IM_NOT_CONNECTED` / `ELT_IM` |
| `GET /api/listen-together/im/status` | 无 | `lt.im.status`：`data` 为非敏感 IM 桥状态 `{ enabled, available, state: 'idle'\|'disabled'\|'connecting'\|'connected'\|'reconnecting'\|'fallback', mode: 'idle'\|'sdk'\|'http', connected, fallback, reconnectAttempt, lastError, lastConnectedAt, lastMessageAt, lastSendAt, kind, at }`；未进房 / 未建桥时返回骨架（`enabled: listenTogether.im !== false`，`state: enabled ? 'idle' : 'disabled'`）。**不含 accId / token** |
| `POST /api/listen-together/invite/send` | `{ uid: string }`（必填，纯数字 uid） | `lt.invite.send`：把当前房间邀请长链经私信文本发给指定 uid（`send_text { user_ids, msg: '来和我一起听歌吧：' + link }`；**只发文本链接，不发邀请卡**）。多人房拼 `multishare` 链接（缺 `inviterId` → `ELT_NO_INVITE`），双人房拼 `share` 链接（带 `songId / roomId / inviterId`）。成功 `data:{ uid, message, link, kind: 'multi'\|'friend' }`。失败 `ELT_DISABLED`（`enabled=false`，优先于 uid 校验与 `ELT_NO_ROOM`）/ `EINVAL`（uid 非纯数字）/ `ELT_NO_ROOM` / `ELT_NO_INVITE` / `ELT_MULTI_DISABLED` / `ELT_LOGIN`（上游 301/302）/ `ELT_API` |
| `GET /api/listen-together/invite/contacts` | 无 | `lt.invite.contacts`：`msg_private { offset:0, limit:20 }` 取最近私信联系人（跳过自己、去重、最多 10 个），成功 `data:{ contacts:[{ uid, nickname }], count }`（只给 uid + 昵称，不回传私信内容）。`enabled=false` 时先返回 `ELT_DISABLED`，不查登录态、不发任何上游请求；上游拒绝值为无 `message/msg/code` 的纯对象时文案回退「未知错误」（不含 `undefined`）。失败 `ELT_DISABLED` / `ELT_LOGIN` / `ELT_API` |
| `GET /api/listen-together/events`（SSE） | 无 | `Content-Type: text/event-stream`。连上立即发首帧 `event: state` + 完整快照 JSON（**契约兼容**）；其后按事件名推送：`state`（房间快照变化：进房 / 退房 / 失效 / 成员刷新 / 远端指令 / 本机播放变化 / IM 状态变化）、`chat`（聊天消息视图 `{ kind:'text', id, sendUid, nickname, text, sendTime, own }`，本机发送成功也经此回显）、`chat-status`（`{ enabled, available, state, mode, connected, fallback, lastError, at }`）、`im-status`（完整 IM 状态）、`multi-state`（多人房视图，`state` 之后紧跟广播）；每 15 秒 `: ping` 保活 |

约定：

- `connected` 仅在「有房间且 `status !== 'expired'`」时为 `true`；过期后 `connected=false`，`lastError` 记录原因，同时清掉本地房间残留（`roomId` / `inviteLink` / `members` 为空），`POST /api/listen-together/create { force: true }` 可重新建房（不带 `force` 也可，因为 `room` 已清空）。
- 出错码汇总：`ELT_DISABLED`（配置 `listenTogether.enabled=false`）、`ELT_MULTI_DISABLED`（`listenTogether.multi=false`）、`ELT_IM_DISABLED`（`listenTogether.im=false`）、`ELT_NO_ROOM`、`ELT_EXPIRED`（房间失效 / 上游 488）、`ELT_STALE`（异步等待期间房间已变化）、`ELT_INVITE`（邀请链接非法，`reason` 见 `join` 行）、`ELT_NO_INVITE`（邀请链接缺少 inviterUid）、`ELT_SHORT_LINK`（短链解析失败）、`ELT_NOT_NETEASE`、`ELT_AUTOREPORT_OFF`（`autoReport=false` 时列表自动上报跳过）、`ELT_MULTI_UNSUPPORTED`（多人房不支持双人房上报）、`ELT_MULTI_NO_SONG`（多人房推歌 / 建房缺网易云歌曲）、`ELT_MULTI_OPERATE`（多人房歌曲操作被上游拒绝，带 `failedCode`）、`ELT_CHECKTOKEN`（动态 checkToken 获取失败）、`ELT_CHAT_TOO_LONG`、`ELT_CHAT_RATE`（405）、`ELT_CHAT_BLOCKED`（407）、`ELT_CHAT_ROOM_GONE`（404 / 488 聊天室失效）、`ELT_IM_NOT_CONNECTED`、`ELT_IM_SDK` / `ELT_IM_TOKEN` / `ELT_IM_UNREACHABLE` / `ELT_IM_CONNECT`（IM 桥内部状态，降级链路的 `lastError`）、`ELT_IM`、`ELT_LOGIN`（301 / 302）、`ELT_API`、`EINVAL`。
- 闸门优先级：参数 schema 校验（`EINVAL`）最先；其后 `listenTogether.enabled !== true` 统一优先返回 `ELT_DISABLED`（`multi/status|queue|operate`、`chat/send|history`、`invite/send|contacts`、`invitations` 以及建房/加入/上报等全部一起听路由一致，不再落到 `ELT_IM_DISABLED / ELT_MULTI_DISABLED / ELT_NO_ROOM / ELT_EXPIRED`）；`enabled=true` 后再按各自开关判定 `ELT_IM_DISABLED` / `ELT_MULTI_DISABLED`，最后才校验房间是否存在 / 过期。
- 多人房（`room.kind === 'multi'`）：写操作（建房 / 加入 / 退出 / 歌曲操作）请求体带动态 `checkToken`（`GET https://ac.dun.163yun.com/v3/b?pn=YD00000558929251` 正则提取，30s TTL 缓存；失败报 `ELT_CHECKTOKEN` 不静默）；成功判据不只看 HTTP 200：建房 / 加入 / 退出要求 `data.success === true`（加入还要求返回快照 `roomId` 与请求一致），歌曲操作 ADD/SWITCH 要求 `failedCode === 0`、TOP/LIKE/HEART/REMOVE 接受 `failedCode === 0` 或 `result === true`；队列标识是 `songBizId / bizId` 而非 `songId`；`chatRoomId` 取自快照 `multiRoomInfoDTO.chatRoomId`（与业务 `roomId` 不同）。多人房心跳按服务端 `heartBeatDuration`（秒，夹 5~120）排期；不支持双人房的 `report` / `reportList` 与 PROGRESS；多人房持久化只落白名单非敏感字段（`kind / roomId / inviterUid / inviterId / creatorId / chatRoomId / roomType / role / createdAt`）。
- 聊天 / IM 桥：IM 凭证来自 `POST /api/middle/im/token-and-chatroom-addr/get`（`bizName:'music_listenTogether', roomId: String(chatRoomId), appType:'6'`），只存内存（离房 / 失效 / 切房即清空），不写日志、不进快照 / SSE / 落盘。SDK（optionalDependencies `@yxim/nim-web-sdk`）缺失、地址 TLS 不可达、连接失败 / 超时 / 断开时自动降级为 HTTP 发送 + 多人房 `msg/history` 轮询（去重键 `(sendUid, sendTime, text)`），`im-status` / `chat-status` 反映 `state` 与 `lastError`；降级不影响进房与房间同步。`chat` 消息以 SSE `chat` 为前端唯一渲染来源，发送失败保留草稿。重启恢复双人房（`resumePersisted`）与建房 / 多人恢复一样调用 `_startImForRoom()` 重建聊天桥（`connect()` 在首次 `await` 前同步写入 `_target`），恢复后即使 SDK 尚未连通 / 凭证失败已降级，`chat/send` 仍可经 HTTP 兜底成功发送。
- 周期 PROGRESS 上报：`listenTogether.progressMs` 默认 `5000`（`0` 或 5000–120000，修改立即生效）；仅当 `enabled && 在房 && autoReport && 本机在播网易云歌曲 && 非跟随 / 抑制窗口` 时按间隔静默上报 `PROGRESS`（`progress` 单位毫秒）。切歌 / 暂停 / 续播 / `SEEK` / 离房 / 进房后重新计时；跟随窗口内的计时顺延到窗口结束后再发；失败只记 `warn` 日志，不返回给前端、不累加房间失效计数、不写 `lastError`，下一周期照常尝试。成功时更新快照 `lastProgressAt`。默认 `pollMs=1000`（1s 轮询）与 `progressMs=5000` 用于降低对端跟随延迟。
- 远端指令跟随：`GOTO / PLAY / PAUSE / SEEK / PROGRESS / NEXT / PREVIOUS`（别名 `PLAYING→PLAY`、`PREV→PREVIOUS`、`SKIP_NEXT→NEXT`、`SKIP_PREVIOUS→PREVIOUS`）；`NEXT / PREVIOUS` 优先用指令里的数字 `targetSongId`，否则在房间 `displayList`（空则本机队列）按当前曲找下一首 / 上一首（首尾环绕），从头播放并把本机队列指针 `focus` 到目标曲；同曲 `PROGRESS` 做纠偏（对方在播本机暂停 → `seek + resume`、对方暂停本机在播 → `pause`、都在播且进度差 > 8000ms → `seek`，不同曲不切歌）；IM 聊天室 20000 播放事件带 `serverSeq` 时直接走同一跟随逻辑（实时，不等轮询）。
- 私信邀请扫描（`GET /api/listen-together/invitations` / ops `lt.invites.scan`）只读：不发送私信、不标记已读、不写 `data/`；输出仅结构化 `kind / roomId / inviterUid / songId / time / source`，不回传私信正文或昵称。
- 配置读写走既有 `GET /api/config` 与 `POST /api/config` 的 `listenTogether` 段（字段与范围见 [config.md](./config.md) §4.3）；设置页「设置 → 一起听」保存后前端会刷新状态（`ltConnectEvents` 在 SSE 已连接时直接复用现有连接，不会重连）。`listenTogether` 布尔字段（`enabled / compensateProgress / autoReport / persistRoom / im / multi`）归一化语义一致：布尔原样；数字 `0 → false`、非 0 → `true`；字符串去空白小写后 `false / 0 / no / off / 空串` → `false`，`true / 1 / yes / on` → `true`；其余非法值（非法字符串 / `null` / `NaN` / 对象）忽略不写入，不再把 `'false'` 当成 `true`。
- 列表同步上报（`REPLACE` / `PLAYMODE_CHANGE`，走 `ops` 外部的 `listenTogether.reportList()` / 队列 `change` 事件自动触发）不暴露独立 HTTP 路由；自动上报只上报网易云歌曲 id，不会读远端列表回写本机队列（读取远端列表改成本机显式调用 `POST /api/listen-together/playlist/sync` / CLI `/lt syncpl` / WebUI「同步对面歌单」）。队列 `change` 有 400ms 防抖合并（只报最终列表）且上报串行执行；`version` 在发请求前同步预占保证单调递增。上报直接走 raw eapi `sync/list/command/report`，`playlistParam` 含 `commandType / version（多方：自己递增、其他成员从 sync/playlist/get 原样带回）/ anchorSongId / anchorPosition / randomList / displayList / playMode（RANDOM / ORDER_LOOP）/ clientSeq`；当前播放曲转到 `displayList` 首位并作为锚点（`anchorPosition=0`），`randomList` 首位同为当前曲且同一组 id 顺序稳定；相同内容 REPLACE 指纹去重。上游 `code=200` 但 `data.result=false`（业务拒绝）按失败返回，不标记初始列表就绪。
- 初始播放列表补报：双账号实测房间没有任何 `sync/list/command/report` 时 `sync/playlist/get` 对双方都返回 `{}`（即使 `play_command/report` 返回成功，对端也看不到切歌 / 播放状态）。因此双人房在进房（`_enter`）、重启恢复（`resumePersisted`）、首次本机播放网易云歌曲（`_onPreviewState`）时自动补报一次 `REPLACE` 初始列表（列表 = 队列 + 当前曲，当前曲在首位并锚定；队列为空则用当前网易云歌曲兜底，无歌则等下次播放），一次进房默认只尝试一次、失败不无限重试；手动推送 `POST /api/listen-together/push` 走 `force=true` 强制重报。该补报仅在 `enabled && autoReport` 开启时自动触发（`autoReport=false` 时手动推送仍可强制上报），状态经 `state` 快照的 `initialListReported / initialListAt / initialListError` 观测。
- 切歌自动上报（`_onPreviewState`）：若目标曲不在房间列表（或房间 `playMode` 与本机队列不一致），先补一次带锚点的 `REPLACE` 成功后再发 `GOTO`；已在列表则直接 `GOTO`。房主在成员刷新发现新成员、或轮询到对方只报 `PROGRESS`（对方在自己播）时，250ms 防抖补推一次「带锚点 REPLACE + 同曲 GOTO（`formerSongId === targetSongId`）+ 心跳」，自动补推不写 `lastPushAt / lastPushSongId`。
- 手动推送本地播放（`POST /api/listen-together/push` / CLI `/lt push` / WebUI「推送本地播放」按钮）：只支持双人房与网易云数字 id 歌曲（B 站 / 汽水 / 第三方本地曲无网易云 id，返回 `ELT_NOT_NETEASE`；下载库 / 试听缓存里的网易云歌曲 id 为数字即可推送）。推送 = 强制补报列表（含当前曲并锚定）+ 同曲 `GOTO`（`formerSongId === targetSongId`）+ 补心跳；成功返回 `data.list` 含 `commandType / displayList / randomList / anchorSongId / anchorPosition / playMode / version`。上游 `data.result=false` 按失败返回；对端是否真正跟随仍受官方 App 版本与权限影响。
- 同步对面歌单并预缓存（`POST /api/listen-together/playlist/sync` / ops `lt.playlist.sync` / CLI `/lt syncpl`（别名 `sync-playlist` / `syncplaylist` / `pull` /「同步歌单」「同步列表」「同步对面歌单」「同步对面列表」）/ WebUI「同步对面歌单」按钮）：仅双人房；重建本机队列后按房间 `playMode` 设本机模式，当前播放曲在列表中则队列指针指向它，并刷新队列上报基线避免把同一列表再 `REPLACE` 回房间；后台预缓存队列歌曲（默认全部，`limit` 限制首数，`precache:false` 关闭），完成写快照 `lastPrecacheAt / lastPrecache`。
- 心跳：本机没有网易云歌曲在播（暂停、汽水 / B 站等非网易云来源）时跳过心跳、不发请求、不计失败（只记一次 debug 日志），恢复播放网易云歌曲后照常补发；长时间不播网易云歌曲时房间会被服务端自然过期（约 30 分钟）。
- 远端指令过滤：`sync/playlist/get` 中 `userId` 等于本人的合成回显指令（上报列表后服务端会持续下发 `serverSeq:0` 的 `PLAY`）会被丢弃并记 debug；无 `serverSeq` 指令的内容指纹随房间落盘，重启后不会回放过期指纹指令。

<!-- ops-schema:start -->
### ops 注册表参数（自动生成，请勿手改本节）

共 **202** 个操作。程序化调用：`nm.ops.run(name, params)`；HTTP 自省：`GET /api/ops`。
统一返回 `{ ok, data, error, code, hint }`；`reqId` 可从 params 显式传入，缺省沿用当前 HTTP 请求的 `X-Request-Id`。

| 操作 | 域 | 参数 |
|---|---|---|
| `config.get` | config | `scope` |
| `config.set` | config | `patch`* `mode` |
| `config.export` | config | `includeSecrets` `save` |
| `config.import` | config | `bundle` `file` `withSecrets` |
| `backup.create` | config | `includeSecrets` |
| `backup.list` | config | — |
| `library.list` | library | `downloadDir` |
| `library.remove` | library | `id`* |
| `library.redownload` | library | `ids`* |
| `errors.list` | errors | — |
| `errors.remove` | errors | `id` `ids` `all` |
| `errors.redownload` | errors | `ids`* `source` `quality` |
| `tasks.create` | tasks | `songs`* `label` `subDir` `force` `source` `quality` `album` `cover` `verify` `reqId` |
| `tasks.list` | tasks | — |
| `tasks.get` | tasks | `id`* |
| `tasks.cancel` | tasks | `id`* |
| `tasks.resume` | tasks | `id`* |
| `tasks.remove` | tasks | `id`* |
| `preview.status` | preview | — |
| `preview.start` | preview | `song` `id` `quality` `source` `reqId` |
| `preview.progress` | preview | `positionMs` `playing` |
| `preview.stop` | preview | — |
| `preview.control` | preview | `action`* `volume` `positionMs` |
| `search.query` | search | `q` `type` `limit` `offset` |
| `search.platforms` | search | — |
| `search.platform` | search | `source` `q` `limit` `page` `force` |
| `netease.album` | netease | `id` |
| `netease.playlist` | netease | `id` |
| `netease.resolve` | netease | `url` `type` |
| `files.list` | files | — |
| `sources.list` | sources | — |
| `cache.stats` | cache | — |
| `cache.clear` | cache | — |
| `netease.loginStatus` | netease | — |
| `netease.songDetail` | netease | `ids`* |
| `netease.artistTop` | netease | `id`* `limit` |
| `netease.artistAlbums` | netease | `id`* `limit` `offset` |
| `netease.artistAll` | netease | `id`* `max` |
| `netease.userPlaylists` | netease | `uid` `limit` |
| `netease.likedSongs` | netease | `uid` |
| `netease.dailySongs` | netease | — |
| `netease.currentUid` | netease | — |
| `netease.myPlaylists` | netease | `uid` |
| `lyric.get` | lyric | `id` `rel` `platform` `offsetMs` `mergeTranslation` |
| `lyric.apply` | lyric | `rel`* `deltaMs` `text` |
| `lyric.refetch` | lyric | `rel`* `offsetMs` |
| `lyric.ttml` | lyric | `id` `rel` `save` |
| `lyrics.batchStart` | lyric | `mode` `rels` `limit` `concurrency` `embed` `dryRun` |
| `lyrics.batchStatus` | lyric | `id`* |
| `lyrics.batchList` | lyric | — |
| `lyrics.batchCancel` | lyric | `id`* |
| `qishui.qrGenerate` | qishui | — |
| `qishui.qrCheck` | qishui | `token`* |
| `qishui.loginStatus` | qishui | — |
| `qishui.logout` | qishui | — |
| `url.resolve` | url | `song`* `quality` `source` |
| `download.create` | download | `songs`* `label` `subDir` `force` `source` `quality` `album` `cover` `verify` `reqId` `manager` |
| `queue.snapshot` | queue | — |
| `queue.list` | queue | — |
| `queue.now` | queue | — |
| `queue.timeInfo` | queue | `positionMs` |
| `queue.add` | queue | `songs`* `at` `dedupe` |
| `queue.clear` | queue | `stop` |
| `queue.removeAt` | queue | `index`* |
| `queue.remove` | queue | `uid`* |
| `queue.play` | queue | `index`* |
| `queue.focus` | queue | `index`* |
| `queue.next` | queue | `opts` |
| `queue.prev` | queue | `opts` |
| `queue.setMode` | queue | `mode`* |
| `queue.setLoop` | queue | `value`* |
| `queue.setAutoNext` | queue | `value`* |
| `queue.flush` | queue | — |
| `preview.play` | preview | `song` `id` `quality` `source` `reqId` |
| `preview.pause` | preview | — |
| `preview.resume` | preview | — |
| `preview.toggle` | preview | — |
| `preview.seek` | preview | `positionMs`* |
| `preview.volume` | preview | `volume`* |
| `preview.notePlayed` | preview | — |
| `preview.setAmllCoverVersion` | preview | `version`* |
| `preview.reconnectAmll` | preview | `opts` |
| `preview.testAmll` | preview | — |
| `preview.openStream` | preview | `range` |
| `preview.amllConfig` | preview | `patch` |
| `amll.status` | amll | — |
| `amll.connect` | amll | `url` `opts` |
| `amll.reconnect` | amll | `opts` |
| `amll.disconnect` | amll | `opts` |
| `amll.command` | amll | `command`* |
| `amll.clear` | amll | `opts` |
| `cover.status` | cover | `song` |
| `cover.report` | cover | `id`* |
| `cover.fetch` | cover | `song`* `opts` |
| `cover.fetchBoth` | cover | `song`* `opts` |
| `cover.switch` | cover | `dir`* `version`* |
| `cover.remove` | cover | `args` |
| `cover.frame` | cover | `song`* `version` `opts` |
| `cover.stats` | cover | — |
| `cover.amllSettings` | cover | `patch` |
| `cover.view` | cover | `id`* |
| `cover.login` | cover | `kind`* `opts` |
| `pack.create` | pack | `files` `name` `all` |
| `library.find` | library | `id`* |
| `library.has` | library | `id`* |
| `library.stats` | library | — |
| `library.importFromDisk` | library | — |
| `library.relabel` | library | `limit` |
| `library.upsert` | library | `item`* |
| `library.duplicates` | library | `dir` |
| `library.rename` | library | `template` `ids` `apply` |
| `library.exportPlaylist` | library | `format` `name` `ids` `out` |
| `library.playlists` | library | — |
| `errors.find` | errors | `id`* |
| `errors.stats` | errors | — |
| `audioCache.stats` | audioCache | — |
| `audioCache.clear` | audioCache | — |
| `audioCache.prune` | audioCache | `opts` |
| `audioCache.remove` | audioCache | `song`* |
| `audioCache.lookup` | audioCache | `song`* `level` |
| `audioCache.settings` | audioCache | — |
| `accounts.list` | accounts | — |
| `accounts.switch` | accounts | `userId`* |
| `accounts.logout` | accounts | — |
| `accounts.remove` | accounts | `userId`* |
| `qr.generate` | accounts | — |
| `qr.check` | accounts | `unikey`* |
| `ncm.scan` | ncm | `dir`* |
| `ncm.convert` | ncm | `files`* `outDir`* `template` `overwrite` |
| `ncm.selftest` | ncm | — |
| `lx.remote` | lx | `args` |
| `lx.local` | lx | `args` |
| `lx.download` | lx | `args` |
| `lx.import` | lx | `args` |
| `lx.toggle` | lx | `args` |
| `lx.delete` | lx | `args` |
| `lx.test` | lx | `args` |
| `provider24.search` | provider24 | `q`* `page` `force` |
| `provider24.resolve` | provider24 | `id`* `name` `artist` `album` `quality` |
| `qishui.health` | qishui | — |
| `unm.status` | engine | — |
| `unm.start` | engine | `opts` |
| `unm.stop` | engine | — |
| `engine.status` | engine | — |
| `theme.list` | engine | — |
| `bili.loginStatus` | bili | — |
| `bili.qrGenerate` | bili | — |
| `bili.qrCheck` | bili | `key`* |
| `bili.accounts` | bili | — |
| `bili.accountSwitch` | bili | `mid`* |
| `bili.accountLogout` | bili | — |
| `bili.accountRemove` | bili | `mid`* |
| `bili.favorites` | bili | — |
| `bili.favList` | bili | `folderId`* `page` |
| `bili.search` | bili | `keyword`* `page` |
| `bili.parse` | bili | `input`* |
| `bili.download` | bili | `items`* `opts` |
| `bili.tasks` | bili | — |
| `bili.library` | bili | — |
| `lt.status` | listen | — |
| `lt.create` | listen | `force` |
| `lt.join` | listen | `link` `roomId` `inviterId` |
| `lt.leave` | listen | — |
| `lt.report` | listen | `commandType`* `songId` `progress` `playStatus` |
| `lt.push` | listen | `songId` `progress` `playStatus` |
| `lt.playlist.sync` | listen | `precache` `limit` |
| `lt.invites.scan` | listen | — |
| `lt.multi.create` | listen | `songId` `type` `force` |
| `lt.multi.join` | listen | `link` `roomId` `inviterUid` |
| `lt.match.start` | listen | `songId` `type` |
| `lt.match.cancel` | listen | — |
| `lt.match.status` | listen | — |
| `lt.match.ack` | listen | `roomId`* |
| `lt.multi.leave` | listen | — |
| `lt.multi.status` | listen | — |
| `lt.multi.queue` | listen | `cursor` |
| `lt.multi.operate` | listen | `operate`* `songId` `bizId` |
| `lt.chat.history` | listen | `limit` `cursor` |
| `lt.chat.send` | listen | `text`* |
| `lt.im.status` | listen | — |
| `lt.invite.send` | listen | `uid`* |
| `lt.invite.contacts` | listen | — |
| `fm.start` | fm | `play` |
| `fm.stop` | fm | — |
| `fm.status` | fm | — |
| `fm.push` | fm | — |
| `fm.personalFm` | fm | — |
| `fm.trash` | fm | `id`* `time` |
| `maintenance.albumOrganize` | maintenance | `dir`* `artist` `artistId` `apply` `keepNames` `noTag` `noMove` `refresh` `conc` `delay` |
| `maintenance.fileIntegrity` | maintenance | `dir`* `deep` `conc` |
| `maintenance.lrcAudit` | maintenance | `dir`* |
| `maintenance.lrcFix` | maintenance | `plan` `apply` `only` |
| `maintenance.jobs` | maintenance | `tool` `limit` |
| `maintenance.job` | maintenance | `id`* |
| `maintenance.cancel` | maintenance | `id`* |
| `maintenance.tools` | maintenance | — |
| `subscriptions.list` | subscriptions | — |
| `subscriptions.add` | subscriptions | `type` `targetId`* `name` `autoDownload` |
| `subscriptions.remove` | subscriptions | `key`* |
| `subscriptions.check` | subscriptions | `key` |
| `scheduler.status` | scheduler | — |
| `scheduler.run` | scheduler | `task` |
<!-- ops-schema:end -->

## 14. 2026-12-19 补充：私人FM推送

把网易云私人FM接进 CLI 播放队列，做成官方 App 那样的「无限电台」（`lib/fm.js`，ops 编排在 `ops/fm/ops.js`）。
`fm.start` 拉一批 FM 歌曲入列（去重）并打开自动续推；之后队列里「还没播到的歌」剩 2 首以内自动再拉一批补到队尾，
播到队尾（`end`，FM 模式会顺手关掉列表循环）也会立刻补一批接着播。续推开关持久化在 `data/fm.json`，重启后仍生效。

程序化入口：`nm.fm`（`start({play}) / stop() / status() / push() / trash(id) / on('change', fn)`）；原始一批列表 `nm.personalFm()`。

| 方法与路径 | 请求 | 成功 `data` / 失败 |
|---|---|---|
| `POST /api/fm/start` | `{ play?: boolean }`（默认 `true`，立即播新推的第一首） | `data`：`{ enabled:true, songs[]（本批歌曲）, added, total（队列总数）, index（新推第一首的 0 基位置）, playing }`。失败 `{ ok:false, error }`（未登录时网易返回 code=301，error 含「需要先登录」提示；FM 拉到的全是队列里已有的歌也会报错说明） |
| `POST /api/fm/stop` | 无 body | `data`：`{ enabled:false }`。只关自动续推，队列里已有的歌不动 |
| `GET /api/fm/status` | 无 | `data`：`{ enabled, threshold, upcoming（还没播到的首数）, total（队列总数）, totalPushed（累计推送）, lastPushAt, pushing }` |

CLI：`/fm`（一键开台）、`/fm add`（再推一批）、`/fm status`、`/fm off`（别名 `/pfm`、`私人FM`）。
WebUI：「我的音乐 → 私人FM」一键开台，续推开着时再点一次即关闭。
底层：`nm.netease.personalFm()`（`/api/v1/radio/get`）、`nm.netease.fmTrash(id)`（垃圾桶，短期内不再推这首歌）。


## 15. 2026-12-19 补充：维护工具 / 音乐库管理 / 订阅追更 / 定时调度 / 备份迁移 HTTP 路由

所有接口都走对应的 ops（`/api/ops` 可自省 schema）；失败统一 `{ ok:false, error, code? , stage?, hint? }`。

| 方法与路径 | 说明 |
|---|---|
| `GET /api/health` | 在原有 proxy / unm / cookie / ffmpeg / library / running 之外新增 `disk`（`{ok,path,totalBytes,freeBytes,freeGB,totalGB,freePct,usedPct,low,minFreeGB,minFreePct,warn}`）、`amll`（`amll.status()`：`enabled,url,state,connected,lastError,retry,peerVolume`）、`vault`（`{backend:'dpapi'|'aes',backendText,protected,fields}`） |
| `POST /api/maintenance/album-organize` | body `{dir, artist?, artistId?, apply?, keepNames?, noTag?, noMove?, refresh?, conc?, delay?}` → `{ok, job}`（后台子进程，默认 dry-run） |
| `POST /api/maintenance/file-integrity` | body `{dir, deep?, conc?}` → `{ok, job}`；完成后 `job.result` 含 `outPath,total,ok,warn,broken,short,unreadable,badFiles` |
| `POST /api/maintenance/lrc-audit` | body `{dir}` → `{ok, job}`；完成后 `job.result` 含 `planPath,lrcTotal,audioTotal,counts,problemFiles,audioNoLrc,sample` |
| `POST /api/maintenance/lrc-fix` | body `{plan?, apply?, only?}`（`plan` 省略用 data 下最新 `lrc-plan*.json`，必须在 `data/` 内）→ `{ok, job}` |
| `GET /api/maintenance/jobs?tool=&limit=` | 最近维护任务列表 + `tools` 清单 |
| `GET /api/maintenance/jobs/:id` | 单个任务详情（不存在 404 `ENOENT`）；`job.status`: running/done/error/cancelled |
| `POST /api/maintenance/jobs/:id/cancel` | 取消运行中的任务 |
| `GET /api/library/duplicates?dir=` | 重复文件检测 → `{ok,scanned,hashed,groups[{size,sizeMB,sha1,count,files[]}],groupCount,wastedBytes,wastedMB,ms}` |
| `POST /api/library/rename` | body `{template?, ids?, apply?}` → `{ok,template,total,ok,unchanged,conflict,missing,items[],applied,renamed,details[]}` |
| `POST /api/library/export-playlist` | body `{format?:'m3u'|'pls', name?, ids?, out?}` → `{ok,format,count,path,rel,bytes,tracks[]}`（写到下载目录 `_playlists/`） |
| `GET /api/library/playlists` | 已导出的歌单 `{ok,playlists[{name,rel,format,size,mtime}]}` |
| `GET /api/subscriptions` | `{ok,items[],stats}` |
| `POST /api/subscriptions` | body `{type:'playlist'|'artist', targetId, name?, autoDownload?}` → `{ok,item,existed,baseline}` |
| `DELETE /api/subscriptions/:key` | `{ok,removed}` |
| `POST /api/subscriptions/check` | body `{key?}` → `{ok,checked,newTotal,results[],at}` |
| `GET /api/scheduler/status` | `{ok,enabled,timerRunning,subscriptions,config,running,nextAt,state}` |
| `POST /api/scheduler/run` | body `{task:'subs'|'cache'|'check'|'all'}` → 任务结果（`subs`：`checked/newTotal/results`；`cache`：`audioCache{removed,freed,songs,maxMB}` + `profileJunk{removed,freed,scanned}`；`check`：song-sync 结果） |
| `GET /api/config/export?secrets=0|1` | 下载备份包 JSON（`qssx-music-backup` v1；默认脱敏，`secrets=1` 含明文凭证） |
| `POST /api/config/import` | body `{bundle?|file?, withSecrets?}` → `{ok,config,libraryAdded,librarySkipped,subscriptionsAdded,accountsAdded,biliAccountsAdded,warnings}` |
| `POST /api/backup` | body `{includeSecrets?}` → `{ok,file,rel,bytes,includeSecrets,exportedAt,summary}`（写 `data/backups/`） |
| `GET /api/backups` | 已有备份列表 |
