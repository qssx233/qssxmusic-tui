# 洛雪音源（lx-music）接入

本项目在服务端模拟了洛雪音乐（lx-music）的音源脚本宿主环境，把社区现成的音源脚本（星海、星澜、杰翔、六音等）复用为下载器的换源兜底，尤其用于解析网易云 VIP/付费曲的直链。

## 1. 架构与工作流程

```
音源脚本 (*.js)             宿主运行时 (lx-source.js)            下载链 (multisource.js)
─────────────────          ────────────────────────────       ───────────────────────
data/lx-sources/*.js  ──►  vm 沙箱执行，注入 globalThis.lx ──►  fallbackLxSource()
                           │                                    │
                           │  拦截 inited 事件 → 拿到源列表       │  按脚本声明的高音质档位
                           │  拦截 request 事件 → 解析直链        │  逐个请求 wy 源直链
                           └────────────────────────────────────┘
```

### 核心模块

| 文件 | 职责 |
|---|---|
| `lib/providers/lx-source.js` | 洛雪宿主运行时：`vm` 沙箱加载脚本，模拟 `globalThis.lx`（`on`/`send`/`request`/`utils`），提供 `getMusicUrl` 解析直链 |
| `lib/lx-manager.js` | 音源管理：从监测站拉取列表、下载/导入/启用/禁用/删除/测试本地脚本 |
| `lib/multisource.js` | 换源链集成：`fallbackLxSource` 在下载源指定 `lxsource` 时兜底 |

## 2. 宿主运行时（lx-source.js）

### 2.1 洛雪宿主环境模拟

洛雪音源脚本运行在洛雪客户端内，通过 `globalThis.lx` 与宿主交互。本模块在 Node 服务端用 `vm` 沙箱重建这套环境：

- `lx.on(eventName, handler)` — 脚本注册事件回调（本项目只用 `request`）
- `lx.send(eventName, data)` — 脚本主动上报（拦截 `inited` 拿到源列表）
- `lx.request(url, options, callback)` — 不受 CORS 限制的 HTTP 请求
- `lx.utils` — `buffer` / `crypto`（aesEncrypt/md5/rsaEncrypt）/ `zlib` 等工具

加载流程：读取脚本 → `vm.createContext` 建沙箱 → `vm.runInContext` 执行 → 等脚本 `send('inited')`（最多 15s）→ 拿到 `sources` 声明。

### 2.2 关键实现约定（易踩坑）

以下是几处经过实践验证的洛雪规范细节，改动时务必保留：

1. **`resp.body` 是字符串，不是 Buffer**
   洛雪 `request` 回调里 `resp.body` 是 UTF-8 字符串，脚本据此 `JSON.parse` 或直接当对象用。误传 Buffer 会导致脚本 JSON 解析失效、报 `chunk argument ... Object`。当前实现返回字符串，并额外挂 `resp.bodyBuffer` 保留原始字节。

2. **对象 body 需序列化为 JSON**
   脚本发 POST 时 `body` 可能是对象（如 `{ source:'wy', musicId, quality }`）。宿主需 `JSON.stringify` 并补 `Content-Type: application/json`，否则 Node 抛 `chunk argument ... Object`。

3. **`utils.crypto.aesEncrypt(buffer, mode, key, iv)` 的 mode 是完整算法串**
   mode 形如 `'aes-128-ecb'` / `'aes-128-cbc'`，不是单独的 `'ecb'`。实现里做了兼容（无 `-` 时自动补 `aes-128-` 前缀）。

4. **网易云 id 需同时填入 `id` / `hash` / `songmid`**
   洛雪规范里网易云（`wy`）源的 songmid 就是 id，很多聚合音源后端只读 `musicInfo.hash` / `musicInfo.songmid`，不读 `musicInfo.id`。三字段都填可避免后端拿空 id 导致「无数据」。

5. **单请求硬超时上限 6 秒**
   聚合音源脚本单个后端常写 8~10s 超时，失效后端会串行拖慢整首歌。宿主把单请求超时截断到 6s（`MAX_TIMEOUT`），让失效后端快速失败。

### 2.2.1 只加载「勾选」的脚本（过滤必须在执行之前）

音源管理面板的勾选写成 `lxSource.enabledSources` / `disabledSources`（**文件名**，如 `45d10645f1.js`）。
过滤条件通过 `loadRuntimes(paths, { filter })` 传入，在 `vm.runInContext` **之前**就筛掉 —— 否则被禁用的脚本
照样会跑起来，做自己的后端健康探测、更新检查、联网请求，日志里就会出现
「只勾了一个音源，却在 `[聚合音源] 健康探测…当前自动启用: suyinKuwo, …`」的怪现象。

### 2.2.2 脚本自己的 console 输出

沙箱里注入的是包过一层的 console：`log/info/debug/table` → `DEBUG [lx:<脚本名>]`，
`warn/error` → `WARN [lx:<脚本名>]`。音源脚本初始化时爱打印「后端数：20」「健康探测…」这类信息，
info 级别下不该刷屏，需要排查时 `--level=debug` 再看。

### 2.2.3 脚本回调抛错不会冒成「服务崩溃」

`lx.request` 的 callback 只交付一次（超时销毁、连接错误、响应结束可能同时到达），
并且 callback 里同步 throw / 返回 rejected Promise 都会被宿主吞掉记为 debug（`脚本回调里未处理的失败：…`）。
脚本内部自己漏出来的未处理拒绝，全局兜底会识别堆栈里的 `lx-sources/<文件名>:<行号>`，
记一条 `WARN [crash] 音源脚本 45d10645f1:305 内部未处理（未处理 Promise 拒绝）：…`，
60 秒内同类合并 —— 不再是我们服务的 `ERROR [crash]` 红字。

### 2.3 主要 API

```js
const lxSource = require('./lib/providers/lx-source');

// 加载目录下所有音源脚本，返回可用的运行时实例数组
const runtimes = await lxSource.loadRuntimes(['data/lx-sources'], { timeout: 15000 });

// 每个运行时实例提供：
rt.availableSourceKeys();      // ['kw','kg','tx','wy','mg',...]（排除 local）
rt.qualitysFor('wy');          // ['128k','320k','flac','flac24bit','hires','master',...]
await rt.getMusicUrl(musicInfo, 'wy', 'flac');  // 返回直链 URL 或 null
```

## 3. 换源链集成（fallbackLxSource）

`lib/multisource.js` 的 `fallbackLxSource(song, cfg)` 负责把洛雪源接入下载链：

1. 用网易云歌曲 id 构造 `musicInfo`（`id`/`hash`/`songmid` 三字段都填）。
2. **并发评选**（`lxSource.selectBest`，默认开）：先不下载，把所有脚本同时在后台探一遍，
   汇总候选后按「当前所选音质」选出最高那一个，才把链接交给 downloader 开始下载。
   以前是「按脚本顺序逐个试，谁先解出直链就用谁」—— 先返回的脚本可能只有 320k，
   排在后面能出 flac 的脚本根本没被问过。关掉 `selectBest` 可退回旧行为。
3. 档位表从低到高（含聚合脚本私有高档位）：

   ```
   128k 192k 320k flac flac24bit hires jyeffect atmos atmos_plus master sky jymaster
   ```

   `lxTargetTier(cfg.quality)` 把用户所选音质映射成「目标档」：`standard→128k`、`higher→192k`、
   `exhigh→320k`、`lossless→flac`、`hires→hires`、`jyeffect→jyeffect`、`jymaster/sky/master→最高档`
   （设置里选「母带」即 `jymaster`）。`quality` 已由 downloader 传入，命令行 `--quality` 也生效。
4. 每个脚本的探测顺序：**目标档 → 高于目标的（从低往高，少超配）→ 低于目标的（从高往低）**，
   命中一档就停；单次请求有硬超时，整轮评选默认 8s 总超时，卡住的脚本不会拖死下载。
5. 评选规则：优先「正好命中目标档」，其次「高于目标且超配最少」，最后「低于目标里最高的」；
   同档取更快者。链接扩展名会纠正档位（声明无损却给 mp3 → 记 320k，给 .flac 则至少记 flac）。
   命中后回填 `br` / `quality`（`320k` 回填 320000bps，高档位回填档名），并写一条
   `INFO [lxsource] 洛雪选源：目标 … → 取 脚本:档位（…ms，试了 N 个脚本；其余 …）`。
   > **语义已定稿（用户确认）**：「音质最高」按「当前所选音质」解读——**正好命中目标档优先于绝对最高档**。
   > 选 320k 时命中 320k 就停，不擅自升 flac；只有目标档无候选才考虑超配。当前 `quality=jymaster`（母带，
   > 已是最高档）时两种解读等价，差异仅在以后改选低档位时才出现。勿改成「无上限取最高档」。

### 脚本级冷却

某脚本**连续 2 首**都「整脚本所有档位失败」才记入冷却（2 分钟），期间跳过它，避免下一首歌又重复串行等它的一堆失效后端超时。
只失败一首（这首就是没资源 / 某个后端偶发超时）不会禁掉整个脚本；解出过一次直链就把失败计数清零。

日志措辞：

| 情况 | 级别 | 样子 |
|---|---|---|
| 单首没解出（未到冷却） | debug | `脚本 X 这首没解出直链（连续 1/2）：<原因>` |
| 连续 2 首 → 开始冷却 | warn（只一次） | `脚本 X 连续 2 首整脚本失败，冷却 120s：<原因>` |
| 冷却期间跳过 | debug | `脚本 X 冷却中，跳过（剩 87s）：<原因>` |

> 冷却在 `multisource.js` 内用 `lxCooldown` / `lxFailStreak` 两个 Map 实现（进程内存态，重启清空）。
> CLI 用 `/lx` 看所有脚本的状态（正常 / 连续失败次数 / 冷却剩余秒数与原因），
> `/lx reset [名字]` 立刻清冷却，不用干等；配置变更（`invalidateLxRuntimes`）也会一并清空。

## 4. 音源管理

### 4.1 数据来源：AnhePlayer 监测站

- 页面：<https://anhe-player.loc.cc/sources/>
- 公开 JSON 接口：<https://anhe-player.loc.cc/sources-status.json>

JSON 接口每 4 小时检测一次各音源可用性，字段含 `id` / `title` / `version` / `status`（`available`/`partial`/`unavailable`）/ `platforms[].{ok,ms,quality,error}`。

下载 URL 规律：
- 本地脚本：`https://anhe-player.loc.cc/sources/<id>.js`
- `remote: true` 的脚本：`file` 字段即完整下载 URL（通常为 GitHub raw）

### 4.2 API 接口（server.js）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/lx-sources/remote` | 列出监测站音源（`?refresh=1` 强制刷新，默认走 10 分钟缓存） |
| GET | `/api/lx-sources/local` | 列出本地已安装脚本（含启用状态） |
| POST | `/api/lx-sources/download` | 下载远程脚本（body：`{ url, filename }`） |
| POST | `/api/lx-sources/import` | 手动导入本地 js（body：`{ filename, content }`） |
| POST | `/api/lx-sources/toggle` | 启用/禁用（body：`{ filename, enabled }`） |
| POST | `/api/lx-sources/delete` | 删除本地脚本（body：`{ filename }`） |
| POST | `/api/lx-sources/test` | 测试脚本可用性（实际请求直链） |

### 4.3 配置（lxSource 段）

```json
{
  "lxSource": {
    "enabled": true,
    "paths": ["data/lx-sources"],
    "timeout": 15000,
    "enabledSources": [],   // 启用白名单（空 = 全部启用）
    "disabledSources": [],  // 禁用黑名单（优先级高于白名单）
    "selectBest": true,     // 并发评选所有脚本、按所选音质取最高档再下载；false = 顺序取第一个
    "probeTimeout": 8000    // 整轮评选总超时（ms）；timeout 仍是单次 musicUrl 请求上限
  }
}
```

- 脚本文件放 `data/lx-sources/*.js`（洛雪格式，含 `@name` 头注释、`send('inited')`）。
- 启用判定：`disabledSources` 优先，其次 `enabledSources` 白名单（非空时只加载列出的脚本）。
- 配置变更后 `multisource.invalidateLxRuntimes()` 会失效运行时缓存，下次下载按新配置重载。

### 4.4 前端音源管理面板

设置 → 音源与代理 → 洛雪音源，提供：

- **已安装脚本列表**：勾选启用/禁用、测试、删除，对照监测站数据自动打可用性徽标
- **评选开关**：「下载前先并发评选所有脚本，按当前所选音质取最高档再下载」对应 `selectBest`（默认开）；
  关掉退回旧行为（按脚本顺序，谁先解出直链用谁）。保存只提交 `enabled` / `selectBest`，其余字段按段合并不受影响
- **一键只启用可用脚本**：批量禁用已失效脚本
- **导入脚本**：手动选择本地 `.js` 文件导入（支持多选，默认启用）
- **监测站音源列表**：展示可用性检测结果，支持下载启用

> 列表渲染已做「本地优先」优化：先立即显示本地脚本，监测站可用性徽标异步补充，避免网络慢时卡「加载中」。
> 监测站不可达时（超时/无缓存），`/api/lx-sources/remote` 返回 `{ok:true, sources:[], error:...}` 而非报错，前端显示「监测站暂时不可达」，本地脚本列表不受影响。

## 5. 下载源集成

下载界面的「下载源」下拉已支持选 `lxsource`（洛雪音源），覆盖三个入口：

- 主搜索区（单曲/专辑/歌单/歌手搜索结果）
- 歌手专辑页（整张/多张专辑下载）
- 错误日志的「换源重下」

实现要点（`lib/downloader.js`）：

- `lxsource` 归入自研源 `isSelf` 判断，指定时强制 `override.lxSource.enabled = true`
- `multisource.fallback` 的早退判断已覆盖 `gdstudio` / `lxsource`，即使 UNM 未加载也能单独走洛雪源
- `/api/sources` 返回自研源（含 `lxsource`），前端动态填充下拉

## 6. 错源黑名单

`lib/source-blacklist.js` 记录下载后被证实为错源（时长/歌名明显不符）的「歌 id → 源」组合：

- **持久化**：落盘 `data/source-blacklist.json`，重启后保留
- **TTL 7 天**：错源未必每次都错（音源匹配有波动），超时自动失效，避免永久误屏蔽
- **共用实例**：`unm.js` 和 `multisource.js` 引用同一模块实例，改动对两处调用点都生效

## 7. 已知限制与说明

- **洛雪脚本只做「平台 ID → 直链」，不做跨平台搜歌**。当前 `fallbackLxSource` 只用网易云 id 走 `wy` 源，未实现用歌名+歌手在洛雪脚本里跨平台搜索。
- **免费聚合音源后端时效短**：星海/杰翔等聚合脚本的后端几天就换一批，失效属正常现象。用音源管理面板的「测试」按钮和监测站「可用/部分可用」标记随时换新脚本。
- **高音质档位依赖 Cookie**：母带（master）/高解析（hires）/24bit 等档位，多数脚本在未配 `@wy_cookie` / `@tx_cookie` 时只声明 `128k/320k/flac`，母带档会被自动跳过。
- **黑名单与冷却均为进程级语义**：黑名单持久化（7 天 TTL），脚本冷却为进程内内存态（重启清空）。

## 8. 排查速查

| 现象 | 原因 | 处理 |
|---|---|---|
| 日志刷 `chunk argument ... Object` | `resp.body` 传了 Buffer 或对象 body 未序列化 | 确认宿主返回字符串 + 对象 body JSON 序列化 |
| 大量后端「无数据」 | musicInfo 缺 `hash`/`songmid` | 三字段都填网易云 id |
| `request timeout` 多 | 后端失效 + 超时过长 | 硬超时 6s + 脚本冷却已缓解 |
| `脚本 X 处于冷却期，跳过` | 该脚本连续 2 首整脚本失败 | `/lx` 看剩余秒数与失败原因；确认后端恢复后 `/lx reset X` 立刻重试 |
| 下载到的音质比所选的低 | 目标档没命中，退到了低档 | `/lx` 看「目标 X」与各脚本声明档位；`--level=debug` 看每个脚本的评选结果 |
| `WARN [crash] 音源脚本 X:行 内部未处理：request timeout` | 该脚本某个后端的请求超时，它自己没兜住 | 正常现象（已降级+合并）；持续刷说明该源后端不稳，可在面板取消勾选 |
| 「已安装脚本」一直加载中 | ① 远程监测站阻塞（旧版）；② 主服务 8088 未运行/请求挂起；③ 浏览器缓存旧版 JS | 已改本地优先 + 接口 10s 超时 + 失败显示「加载失败/重试」+ 静态资源禁缓存；若服务未启动请先 `npm start` |
| 音质只有 128k/320k/flac | 脚本未配 Cookie | 配 `@wy_cookie` 或接受无损封顶 |
