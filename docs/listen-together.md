# 网易云音乐「一起听」接入方案调研

> 调研日期：2026-12-19（同日补充云信 IM 通道调研，见 §10） · 适用项目：本仓库（`neteast music`）
> 依据：本机 `node_modules/NeteaseCloudMusicApi@4.34.1` 源码 + 2026-12-19 只读实测 + 社区公开资料（见文末来源）

## 0. 结论摘要

1. **没有官方开放 API**。网易云音乐开放平台（`developer.music.163.com`）只开放搜索、歌曲详情、歌单、播放地址等基础数据能力，文档里没有「一起听」端点。
2. 目前唯一可行路径是第三方对客户端接口的逆向：`eapi` 加密调 `interfacepc.music.163.com/eapi/api/listen/together/*`。社区项目 `NeteaseCloudMusicApi`（2024-04-16 已归档只读）里由 kengwang 在 2023-01 通过 Issue #1676 / PR #1677 补齐了 **9 个模块**；**本机依赖 4.34.1 已全部内置**，不用再引第三方包。
3. 纯 HTTP 能做的：**建房 / 查房 / 接受邀请 / 心跳保活 / 读对方播放指令 / 上报自己的播放与列表指令 / 结束房间 / 查状态**。
4. **纯 HTTP（不连云信 IM）做不到**的：
   - **发邀请**：上游没有「发出邀请」接口。邀请只能由用户在官方 App 内发起（私信卡片，双人房私信 `type 23 + nativeUrl`）或手动拼分享链接，第三方只能读私信/解析链接后 `accept` / `multi/match/ack`。
   - **实时感知对方切歌/暂停**：只能 2s 轮询 `sync/playlist/get`；实时推送走网易云信 IM 聊天室长连接（`chatRoomId`）。
   - **房间内聊天**：走云信 IM 聊天室，普通列表接口里没有发消息能力。
   - **硬遥控对方客户端**：`play/command/report` 只是「上报」；对方官方 App 是否跟随受版本与房间权限影响，社区有相反实测（见 §10.5）。
5. **以上三件「做不到」有现实解法**（2026-12-19 晚补充调研，详见 §10）：
   - **模拟云信 IM**：用自己账号 Cookie 调 `GET interface3.music.163.com/api/middle/im/token/get?bizName=music_listenTogether` 换 `{uid, accId, token}`（本机实测可用），再用官方 SDK（`@yxim/nim-web-sdk` 或 `node-nim`）+ 公开 appKey `3a6a3e48f6854dfa4e4464f3bdaec3b4` 以 `appType=6`（Web 端）进聊天室，实时收消息。
   - **越过云信发消息**：`POST /api/middle/im/chatroom/send`（eapi）可以本人身份直接往房间聊天室发消息，不用常驻 SDK；`/api/listen/together/multi/match/msg/history` 读聊天记录。
   - **逆向云信私有协议**：无公开成功案例，也没必要——Web 端 SDK 本身就是 WebSocket，官方 SDK 直接可用；凭证由网易云按登录态签发，拿不到别人的 token。
6. 推荐接入形态：**把本机播放器当成房间里的一个普通客户端**——自己建房或接受邀请进入已有房间，按 2s 轮询（或聊天室长连接）跟随对方状态、按 20s 心跳保活，并把本机操作「上报」给房间。是否加云信 SDK 取决于要不要实时推送与房间聊天（§10.6）。
7. 合规提示：逆向接口违反网易云用户协议，存在账号风控风险，Cookie 等同账号密码。只适合自用，不对外提供服务；如需正规方案见 §6 的网易云信 NERoom。

## 1. 能力边界一览

| 能力 | 纯 HTTP | 说明 |
|---|---|---|
| 创建房间 | ✅ | `room/create`，返回 `roomId`（约 43 位字符串）与 `creatorId` |
| 查询房间状态 | ✅ | `room/check`，返回 `joinable / type / status`（`AVAILABLE` / `EXPIRED`） |
| 接受邀请加入 | ✅ | `accept`，需 `roomId` + `inviterId` 一对值 |
| 主动发出邀请 | ❌ | 上游无接口；只能手动拼分享链接给好友，或读私信里的邀请卡片 |
| 心跳保活 | ✅ | `heartbeat`，社区经验 20~60s 一次或每首歌开始时发 |
| 读取房间播放状态 | ✅ | `sync/playlist/get`，**只返回对方的命令**，单人房恒为 `{}` |
| 上报本机播放指令 | ✅ | `play/command/report`：`GOTO / PLAY / PAUSE / SEEK / PROGRESS` 等 |
| 上报本机播放列表 | ✅ | `sync/list/command/report`：`REPLACE / PLAYMODE_CHANGE` |
| 结束房间 | ✅ | `end`（上游 `/end/v2`）；只关不复活 |
| 实时推送 / 遥控对方 | ❌（仅轮询） | 纯 HTTP 只能轮询 `sync/playlist/get`；实时推送需云信聊天室长连接（§10.2）。`play/command/report` 只写服务端状态，对方是否跟随看权限/版本（§10.5） |
| 房间内聊天 | ❌（纯 HTTP 无此接口） | 接聊天室 SDK 可发；或走 `POST /api/middle/im/chatroom/send` 以本人身份直发（多人房已验证，双人房待实测，§10.3） |
| 模拟云信 IM 登录 | ✅ | 自己 Cookie 调 `GET /api/middle/im/token/get?bizName=music_listenTogether` → `{uid, accId, token}`（本机实测通过，§10.2） |
| 一起听了多久 / 相距多远 | ❌ | 接口不提供此类统计，房间信息只有房间 id、创建时间、成员列表 |

## 2. 接口清单（以本机 `NeteaseCloudMusicApi@4.34.1` 为准）

模块文件在 `node_modules/NeteaseCloudMusicApi/module/listentogether_*.js`，可经本仓库 `lib/netease.js` 的 `call(moduleName, query)` 直接调用。

| 模块名（`call` 第一个参数） | 上游路径 | 加密 | 关键参数 | 返回要点 |
|---|---|---|---|---|
| `listentogether_room_create` | `POST /api/listen/together/room/create` | eapi | 无业务参数（模块内固定 `refer: 'songplay_more'`） | `data.roomInfo.roomId`、`creatorId`；`type: 'NEW_ROOM'` |
| `listentogether_room_check` | `POST /api/listen/together/room/check` | eapi | `roomId` | `data.joinable`、`data.status`（`AVAILABLE` / `EXPIRED`）、`data.copywriting` |
| `listentogether_accept` | `POST /api/listen/together/play/invitation/accept` | eapi | `roomId`、`inviterId`（模块内固定 `refer: 'inbox_invite'`） | 加入结果、房间用户列表 |
| `listentogether_status` | `POST /api/listen/together/status/get` | weapi | 无（仅登录态） | `data.inRoom`、`data.roomInfo`（含 `roomUsers`） |
| `listentogether_heatbeat` | `POST /api/listen/together/heartbeat` | eapi | `roomId`、`songId`、`playStatus`（`PLAY`/`PAUSE`）、`progress`（毫秒） | 保活结果 |
| `listentogether_play_command` | `POST /api/listen/together/play/command/report` | eapi | `roomId` + `commandInfo`（JSON 字符串）：`commandType`、`progress`、`playStatus`、`formerSongId`、`targetSongId`、`clientSeq` | `{code:200, data:{result:true}}`（仅代表上报成功） |
| `listentogether_sync_list_command` | `POST /api/listen/together/sync/list/command/report` | eapi | `roomId` + `playlistParam`（JSON 字符串）：`commandType`（`REPLACE`/`PLAYMODE_CHANGE`）、`version:[{userId,version}]`、`anchorSongId:''`、`anchorPosition:-1`、`randomList[]`、`displayList[]` | 上报结果 |
| `listentogether_sync_playlist_get` | `POST /api/listen/together/sync/playlist/get` | eapi | `roomId` | 房间内**对方**的 `playCommand`（含 `serverSeq`）；单人房返回 `data: {}` |
| `listentogether_end` | `POST /api/listen/together/end/v2` | eapi | `roomId` | 关闭结果 |

> 注意模块名拼写：**`listentogether_heatbeat`**（少一个 r，是历史拼写）；上游路径是 `heartbeat`。
> `playlistParam` / `commandInfo` 在模块内部已经 `JSON.stringify`，调用方直接传对象/逗号分隔字符串即可（`randomList` / `displayList` 模块会 `.split(',')`）。

**取值约定**（来自 Issue #1676 与各社区实现）：

- `playStatus`：`PLAY` / `PAUSE`
- 播放 `commandType`：`GOTO`（换歌）、`PLAY`、`PAUSE`、`SEEK` / `seek`（拖进度）、`PROGRESS`（进度上报）
- 列表 `commandType`：`REPLACE`（替换播放列表）、`PLAYMODE_CHANGE`（改播放模式）
- 播放模式 `playMode`：`ORDER_LOOP` / `RANDOM` / `SINGLE_LOOP`
- `progress` 毫秒；`clientSeq` 客户端自增序号；列表 `version` 用于冲突判定

### 2026-12-19 匿名只读实测（本机）

用 `lib/netease.js` 的 `call()` 直接调（不建房、不写任何状态）：

- `listentogether_status` → `{"code":200,"data":{"inRoom":false,"roomInfo":null,"anotherDeviceInfo":null,"anotherFollowStatus":false,"status":null}}`
- `listentogether_room_check { roomId: 'test' }` → `{"code":200,"data":{"joinable":false,"type":null,"copywriting":"一起听已失效，可邀请好友进入新的一起听","status":"EXPIRED"}}`

结论：模块、路径、eapi/weapi 加密在本机依赖上均可用。未登录超时或 Cookie 缺失时返回 `{"code":301,"msg":"需要登录"}`。

## 3. 加密、登录态与项目复用点

### 3.1 两套加密

| 通道 | 用途 | 做法（`NeteaseCloudMusicApi@4.34.1` 的 `util/request.js` / `util/crypto.js`） |
|---|---|---|
| **eapi** | 除 `status` 外的全部一起听接口 | 业务参数 + header（`os`、`appver`、`osver`、`deviceId`、`requestId`、`__csrf`、`MUSIC_U` 等）序列化 → `AES-128-ECB`（key 由 `e82ckenh8dichen8` 经 MD5 派生）→ 大写 hex 放 `params`；header 带 MD5 摘要。默认域名 `https://interfacepc.music.163.com`。 |
| **weapi** | `listentogether_status`（及部分私信/账号接口） | 双重 `AES-128-CBC`（固定 key `0CoJUm6Qyw8W8jud` + 随机 16 位 key）+ `RSA` 包裹随机 key，表单 `params` + `encSecKey`；写操作要求 `csrf_token` 同时出现在 body 与 query。域名 `https://music.163.com`。 |

4.34.1 的 `createOption(query)` 不传 `crypto` 时，`request.js` 会按 `APP_CONF.encrypt` 默认走 eapi；`listentogether_status` 模块显式传了 `weapi`。

### 3.2 Cookie 要求

- 必须登录：Cookie 至少含 `MUSIC_U` 与 `__csrf`；`__csrf` 缺失时写操作容易 400。
- 4.34.1 的 `util/option.js` 取 Cookie 顺序：`query.cookie` → 请求头 `Cookie` → 环境变量 `NETEASE_COOKIE`。
- 本仓库 `lib/netease.js` 的 `call()` 已经把 `config.load().cookie`（以及 `realIP` / 系统代理）注入了 `query.cookie`，**直接复用即可**。

```js
// 现有封装示例（lib/netease.js）
const api = require('./netease');
const body = await api.call('listentogether_room_create', {});
```

### 3.3 与本项目账号体系的关系

- 当前登录态来自 `data/config.json` 的 `cookie`，多账号切换在 `lib/accounts.js`（`data/accounts.json`）。
- **一起听身份 = 当前激活账号**。一个账号同一时间只能待在一个房间，切换账号前必须先 `end` 旧房间，否则旧房间挂在原账号名下。
- 单账号自测做不了（`sync/playlist/get` 只返回对方命令，单人房为空）：自测需要第二个账号（再扫码登录一个小号，切过去发邀请/接受，再切回来）。

## 4. 房间、邀请与加入

### 4.1 房间生命周期

```
room/create ──► 拿到 roomId + creatorId
   │
   ├─ 分享/邀请（官方 App 或手拼链接）
   ▼
对方 accept(roomId, inviterId) ──► 双方在房间
   │
   ├─ 各自周期性 heartbeat（20~60s 或每首歌开始）
   ├─ 各自 2s 轮询 sync/playlist/get 读对方指令
   └─ 本机操作 → play/command/report / sync/list/command/report
   ▼
end(roomId) 或 长时间无心跳 ⇒ EXPIRED
```

### 4.2 邀请链接

- 长链格式（社区整理）：
  `https://st.music.163.com/listen-together/share/?songId=<歌曲ID>&roomId=<房间ID>&inviterId=<创建者ID>`
- 官方客户端分享可能给出 `163cn.tv` 短链（dsh-listen-together 说明长链/短链/手机分享文案均可识别），短链需要跟 302 拿到 `Location` 再解析参数。
- 邀请凭据是 `(roomId, inviterId)` **一对值**，`accept` 两个都必须传；`roomId` 是约 43 位的服务端字符串，不是可读数字房间码（社区教程提到的「6 位数字房间码」是 App 内多人模式的另一套入口，接口层未公开）。

### 4.3 邀请的另一种来源：私信

- 上游没有「发出邀请」接口，但 `accept` 的 `refer` 写死 `inbox_invite`，说明邀请在服务端表现为一条「收件箱邀请」类的特殊私信。
- 本机 NCMAPI 有 `msg_private` / `msg_private_history` / `msg_recentcontact` 等私信模块，可尝试从私信卡片里提取 `roomId` / `inviterId` 再 `accept`。
- **真实 type 23 邀请卡（2026-12-19 双账号实测）**：`msg_private_history` 返回 `{ code, isArtist, isSubed, hint, more, msgs[] }`，每条 `msgs[i]` 顶层 `{ fromUser, toUser, realFromUser, msg, tipsInfo, refPrivateMsgData, id, time, batchId }`；`msg` 是 JSON 字符串（普通文本 `{ msg, type:6, title }`；邀请卡 `{ type:23, msg, generalMsg, pushMsg, ... }`），卡片链接位于 `generalMsg.nativeUrl`，是 **多层 `orpheus://open?url1=<enc …>&url2=<enc …>` 嵌套包装**：`orpheus://open?url1=<enc orpheus://open?url1=<enc orpheus://nm/multiListenTogether/joinRoom?roomId=…&inviterId=…>&url2=<st.music.163.com/app-upgrade…>>&url2=<…>>`。需要逐层解开 `url1` 才能拿到 `roomId/inviterId`（不是平铺的 `nativeUrl` 深链，也没有顶层 `nativeUrl/url1` 字段）。
- **卡片的具体字段位置没有权威文档、字段可能随版本变化**：接入时应把「私信解析」做成 best-effort（在消息原文里用宽松正则找 `roomId` / `inviterId` 或邀请链接），并始终保留「手动粘贴邀请链接」这个兜底入口。

### 4.4 账号与房间约束（重要）

- **一个账号同一时间只能在一个房间**；对已有房间的账号再调 `room/create`，会直接返回那个已存在的房间（不会新建），但换账号/重新发起可能顶掉旧房间。
- `end` 只能关闭，不能恢复。
- 房间**约 30 分钟不活动失效**（社区实测经验值，非官方文档）；不发心跳会被判离线或 `EXPIRED`。
- **人数上限官方未明确公开**：社区教程有 2 / 5 / 6 / 10 等互相矛盾的说法，不要写死；网易云信 NERoom 的官方一起听模板明确「房间只允许两个用户同时在线」。

## 5. 同步模型（纯 HTTP 能做到的效果上限）

- **拉**：每 2s `sync/playlist/get` → 取对方 `playCommand`（谁、哪首歌、进度、播放状态、`serverSeq`）。
- **推（上报）**：本机切歌/暂停/拖进度时调 `play/command/report`；队列变化时调 `sync/list/command/report`。
- **心跳**：`heartbeat`，建议 20s 一次 + 每次换歌时补一次，避免房间过期。
- **排序**：用服务端返回的 `serverSeq` 判断指令新旧，**不要用两端本地时间**（设备时钟可能差几十秒）。
- **进度补偿**：`playCommand.progress` 是「发指令那一刻」的快照。`playStatus === 'PLAY'` 时，应用 `progress + (now - receivedAt)` 估算当前进度；`PAUSE` 不补。否则对方播了一分钟后本机看起来「慢一分钟」，反复纠偏会抖。
- **纯 HTTP 的边界**：不接云信聊天室时，上报只写服务端、对方 App 的操作只能靠轮询看到；接上聊天室（§10）后可实时收到「20000 播放事件」并可发房间消息。

## 6. 第三方方案对比

| 方案 | 形态 | 能做什么 | 局限 |
|---|---|---|---|
| **NeteaseCloudMusicApi（本机已装 4.34.1）** | Node 库 / 本地 HTTP 服务 | 全套 9 个一起听接口，可被本仓库 `lib/netease.js` 直接调用 | 原仓库 2024-04-16 归档；eapi 签名可能过期；无推送/无发邀请 |
| api-enhanced / hana-music-api 等增强分支 | 社区维护的 fork | 跟上接口漂移，部分补了 `accept` 的类型定义 | 各自维护，质量不一 |
| **ncm-mcp-server** | Python MCP + Docker 读操作 | Claude 等 Agent 进房、心跳、加歌、私信 | 写操作走本地加密；依赖 VPS + cron 心跳；只适合被邀请方 |
| **tingxue-mcp** | MCP | 搜歌/歌词/私信/一起听状态、建房、查房、结束 | 作者实测明确写死：不能遥控切歌、不能发邀请、不能房间聊天 |
| **dsh-listen-together** | DSH 插件（Node ≥ 22，本机直连 music.163.com） | 扫码登录、粘贴邀请链接进房、心跳、跟随当前歌、记录房间消息；双人房用私信用互发消息替代房间聊天 | 单机插件；无发邀请接口；多人房聊天室能力不完全公开 |
| **云音 YunYin** | Android 客户端 | 官方接口建/加房、读对方 `playCommand`、`serverSeq` 排序 + 进度补偿、界面显示双方头像 | Android 专用；只同步歌曲与进度，不传音频流 |
| **netease-listen-together-mcp** | MCP（macOS CDP / VPS HTTP） | 桌面模式借真实客户端连接控歌；HTTP 模式只能被邀请方 | 桌面模式仅 macOS 验证；Windows 需另适配 |
| **Ianarua/netease-listen-together**（MIT，2026-12） | Node+Express 本地 Web，云信 Web SDK 聊天室 + eapi HTTP | 「多人一起听」第三方客户端：粘贴链接进房、推歌/顶歌/切歌、完整成员列表、房间聊天与官方表情、同步播放 | 只覆盖多人房（`MULTI_MATCH_SONG`），依赖 `@neteasecloudmusicapienhanced/api` 的底层 `request` 直调包外路径 |
| **tabidachinokaze/music-party**（AGPL-3.0，Electron，v0.13.1） | 桌面客户端，内置 API + 云信 Web SDK | 官方多人房第三方桌面端：进度同步、推歌/切歌、待播队列、聊天、私信、表情；`docs/` 里有完整接口目录与 IM 协议整理 | AGPL；面向多人房；文档最全（`docs/ui-data/api.md`、`docs/LT-IM.md`） |
| **Vael-KY/netease-music-mcp** v3.3 一起听扩展（MIT） | Python + 小 Node 进程（`node-nim` 原生 SDK 聊天室） | 真实双人房（Android 9.6）实测：接邀请、跟随切歌/暂停/拖进度、聊天室双向收发、暂停/继续/下一首/插歌（房间回传确认）、重启回房、私信补发聊天备份 | 需 Node 22 装 `node-nim`（~60MB）；聊天室需另备小号 Cookie |
| **AstrBot 插件 astrbot_plugin_nomi_music** | AstrBot 插件（HTTP + 轮询） | 自动接受邀请、点歌/切歌、切歌时主动发消息提醒、20s 心跳、面板 | 面向聊天机器人场景，无实时长连接说明 |
| **网易云信 NERoom + NECopyrightedMedia** | **官方正规方案**（SDK + 业务服务器） | 在自有 App 内做「一起听」：语聊房 + 版权曲库同步播放 | 需商务开通；房间 2 人上限；要自建建房/同步业务接口；成本最高但合规 |

**选型结论**：只做「轮询跟随 + 上报」时继续用已装的 `NeteaseCloudMusicApi@4.34.1`，不引入新依赖；要做实时事件/房间聊天/下发控制时，按 §10 加一个云信聊天室桥（`@yxim/nim-web-sdk` 或 `node-nim`）+ 直调包外 eapi 路径。

## 7. 本项目落地建议（草案）

> **注**：§7 记录第一轮（双人房）落地时的设计与实现；第二轮已补齐**多人房（§11）**、**房间聊天 / 云信 IM 桥 / 私信文本邀请（§12）**。下文涉及「多人房支持开发中 / 多人邀请抛 `ELT_MULTI`」的描述已被 §11 / §12 取代：`parseInviteLink` 对 multishare 链接返回 `{ roomId, inviterId, songId, kind: 'multi' }`，`join` 自动走多人房；前端多人条目可点击、新增创建多人房 / 多人队列 / 聊天 / 邀请好友 UI 与 `listenTogether.im / multi` 配置。

### 7.1 定位

只做「本机播放器作为房间客户端」的最小闭环：

1. 建房 / 接受邀请加入；
2. 心跳保活；
3. 轮询跟随对方当前歌与播放状态（进度补偿）；
4. 本机操作上报（可选）；
5. 退出/结束房间。

不做：发邀请（无接口）、遥控官方 App（做不到）、房间聊天（做不到）。

### 7.2 模块拆分（建议）

| 文件 | 职责 |
|---|---|
| `lib/listen-together.js` | 业务核心：`parseInviteLink()`（委托 `lib/listen-together-invite.js`）、`create()`、`join()`、`leave()`、`status()`、`resumePersisted()`、心跳与轮询定时器、进度补偿、`report()` / `reportList()` / `onQueueChange()`、PROGRESS 周期上报（`progressMs`）、状态持久化（`data/listen-together.json`） |
| `lib/listen-together-invite.js` | 纯函数邀请解析：`classifyInvite()`（双人 / 多人 / `isFLT` 拒绝 / 深链只解析不执行）、`extractInvitesFromPrivateMessages()`（有界递归扫描私信字段 + 去重限量）、`extractUrlsFromText()`、`normalizeTimeMs()` |
| `lib/netease.js` | `call()`（内置模块）+ `callRaw(uri, data, {crypto:'eapi', timeout, checkToken})`（任意 `/api/` 路径走 eapi，复用 cookie/realIP/代理降级）+ `getRaw(url, {headers})`（白名单 https GET，仅供 checkToken 探针类用途） |
| `ops/listen-together/ops.js` | 注册 `lt.status` / `lt.create` / `lt.join` / `lt.leave` / `lt.report` / `lt.invites.scan` 等 ops（沿用 `ops/_helpers.js` 的 `define`）；`lt.invites.scan` 读 `msg_private` + 最近 5 个联系人 `msg_private_history`，只返回结构化邀请 |
| `transport/http/listen-together.js` | REST 路由（state/create/join/leave/report/invitations）+ SSE `/api/listen-together/events` 实时推送房间快照 |
| `ops/accounts/ops.js` | 账号 `switch` / `logout` / `remove` 前若一起听有活动房间先 `leave()`（best-effort，失败只告警不阻塞） |
| `ops/config/get.js` + `ops/config/set.js` | 网页配置视图回传 `listenTogether`；白名单归一化与边界夹取（pollMs 1000~60000、heartbeatMs 5000~120000、progressMs 0 或 5000~120000） |
| `public/index.html` + `public/app.js` | 设置 → 一起听（开关 / 间隔 / `progressMs`；第二轮追加 `im` / `multi` 开关）；播放器区「一起听」条：创建 / 粘贴邀请链接加入 / 私信邀请列表（扫描按钮，双人条目点击填入并加入，多人条目显示「多人房支持开发中」不可点→**第二轮已解除门控，点即 `lt.joinMulti`**，另见 §12.5）/ 在线成员 / 退出 / 失效后「重新创建」；通过 SSE `/api/listen-together/events` 实时刷新 |
| `tests/unit/listen-together.test.js` | 一起听核心单测（见 7.8，含 PROGRESS 假时钟用例） |
| `tests/unit/listen-together-invite.test.js` | 邀请解析 + 私信扫描单测（见 7.8） |
| `tests/unit/netease-raw.test.js` | `callRaw` / `getRaw` 单测（见 7.8） |
| `tests/contract/api.test.js` | 一起听 HTTP 契约测试（路由形状 + SSE 首帧） |

**复用现有能力**：

- `lib/netease.js` 的 `call(moduleName, query)`：已经注入 cookie / realIP / proxy，直接调 9 个 `listentogether_*` 模块。
- 配置：`lib/config.js` 加 `listenTogether` 段（白名单字段 + `ops/config/set.js` 校验）。
- 账号：`lib/accounts.js` 当前激活账号就是一起听身份；`ops/accounts/ops.js` 在 `switch` / `logout` / `remove` 执行前若一起听有活动房间会先 `leave()`（best-effort，失败只告警不阻塞账号操作）。
- 播放：音频不由本机转发，只同步网易云 `songId` + 毫秒进度；本机播放复用现有试听/播放链路（`lib/preview.js` + 前端播放器），同一首歌用网易云官方 id 请求。
- 队列：`app.js` 装配时把 `lib/queue.js` 注入一起听（`attachQueue`），监听 `change` 做列表同步上报（`REPLACE` / `PLAYMODE_CHANGE`），只上报不回写本机队列。

### 7.3 建议配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `listenTogether.enabled` | `false` | 总开关；网页「设置 → 一起听」可开关。关闭时保留房间状态但停止轮询/心跳/自动上报，不产生网络请求；`create` / `join` / `report` 返回 `ELT_DISABLED` |
| `listenTogether.pollMs` | `1000` | 轮询 `sync/playlist/get` 间隔（夹取 1000 ~ 60000；2026-12-19 从 2000 调到 1000 提速跟随） |
| `listenTogether.heartbeatMs` | `20000` | 心跳间隔（夹取 5000 ~ 120000，社区经验 20~60s） |
| `listenTogether.compensateProgress` | `true` | 是否按流逝时间补偿对方进度（仅 `PLAY` 补偿，`PAUSE` 不补） |
| `listenTogether.autoReport` | `true` | 本机播放操作与队列变化是否上报 |
| `listenTogether.progressMs` | `5000` | 本机播放中周期上报 `PROGRESS` 的间隔；`0` = 关闭，正数夹取 5000 ~ 120000；修改后立即生效（下一次排表按新间隔；2026-12-19 从 15000 调到 5000，并支持用 `PROGRESS` 纠偏暂停 / 续播 / 进度） |
| `listenTogether.persistRoom` | `true` | 房间信息落盘；重启后 `room/check` 校验有效才补一次心跳并恢复定时器，`expired` 永不复活 |

### 7.4 建议 ops / HTTP

| op | 参数 | 返回 |
|---|---|---|
| `lt.status` | — | 本地房间状态 + 网易 `status` 快照（刷新成员/chatRoomId，有变化 `emit('state')`） |
| `lt.create` | `force?` | `roomId` / `inviterId` / 分享链接（已有房间默认不顶掉；`force=true` 或房间已 `expired` 时先退旧房再新建） |
| `lt.join` | `link?` 或 `roomId`+`inviterId` | 加入后的房间成员 |
| `lt.leave` | — | 结束房间并清理定时器（未在房间时 `{ok:true, ended:false}`） |
| `lt.report` | `commandType`、`songId?`、`progress?`、`playStatus?` | 上报结果（无房间 `ELT_NO_ROOM`；未启用 `ELT_DISABLED`；非网易云歌曲 `ELT_NOT_NETEASE`） |
| `lt.push` | `songId?`、`progress?`、`playStatus?` | 把本机当前播放（列表 + 同曲 GOTO）推给对端（双人房，见 §13） |
| `lt.playlist.sync` | `precache?`（默认 true）、`limit?`（1~200） | 拉房间播放列表重建本机队列并后台预缓存歌曲（双人房，见 §13.2）；无队列 `ELT_NO_QUEUE`、空列表 `ELT_EMPTY_PLAYLIST`、换房 `ELT_STALE` |
| `lt.match.start` | `songId?`（留空用当前播放曲）、`type?`（1/2，默认 2 陌生人房） | 开始随机匹配，30s 内每秒轮询 `status/get`，拿到房间快照自动进房（§13.5）；`ELT_MATCH_BUSY` / `ELT_MULTI_NO_SONG` |
| `lt.match.cancel` | — | 取消进行中的匹配（无匹配 `ELT_MATCH_IDLE`） |
| `lt.match.status` | — | 匹配中状态与上次结果（`matching / match / lastMatchResult`） |
| `lt.match.ack` | `roomId`（必填） | 用官方匹配通知里的 roomId 调 `/multi/match/ack`（`inviterUid:'0'`）确认进房 |
| `lt.invites.scan` | — | 扫描私信里的一起听邀请：登录态取本人 uid → `msg_private`（最近联系人）→ 最多 5 个联系人的 `msg_private_history`（每个 30 条）→ `extractInvitesFromPrivateMessages()`；返回 `{invites[], scannedContacts, scannedMessages, scannedAt, warnings?}`，只含结构化字段 `kind / roomId / inviterUid / songId / time / source`，不回传私信原文 / 昵称、不落盘。失败：`ELT_DISABLED`（一起听已关闭）/ `ELT_LOGIN`（未登录或上游 301）/ `ELT_API` |

HTTP 路由（响应统一 `{ok:true,data}` / `{ok:false,error,code?,hint?}`）：

| 路由 | 说明 |
|---|---|
| `GET /api/listen-together/state` | 房间快照（`enabled` / `connected` / `status` / `roomId` / `members` / `local` / `lastError` / `pollMs` / `heartbeatMs` / `progressMs` / `lastProgressAt` 等）；`expired` 时 `connected=false` |
| `POST /api/listen-together/create` | body `{force?}`；已有房间且未失效时默认返回 `existing:true` |
| `POST /api/listen-together/join` | body `{link?}` 或 `{roomId, inviterId}`；链接校验见 `classifyInvite`（严格 host/路径/参数白名单）；多人邀请 `ELT_MULTI`（→**第二轮改为自动转多人房 `multi/match/ack`，见 §11 / §12**）；无效 / `isFLT` 跟听链接 `ELT_INVITE`（带 `reason`）；房间失效 `ELT_EXPIRED` |
| `POST /api/listen-together/leave` | 退房并清理定时器与落盘；未在房间也返回 `ok:true` |
| `POST /api/listen-together/report` | body `{commandType, songId?, progress?, playStatus?}`；参数校验失败 `EINVAL` |
| `POST /api/listen-together/push` | body `{songId?, progress?, playStatus?}`；把本机当前播放推给对端（§13） |
| `POST /api/listen-together/playlist/sync` | body `{precache?, limit?}`；同步房间播放列表到本机队列并后台预缓存（§13.2） |
| `POST /api/listen-together/match/start` | body `{songId?, type?}`；开始陌生人随机匹配（§13.5） |
| `POST /api/listen-together/match/cancel` | 取消进行中的随机匹配 |
| `GET /api/listen-together/match/status` | 匹配中状态 / 上次结果；`enabled=false` → `ELT_DISABLED` |
| `POST /api/listen-together/match/ack` | body `{roomId}`；确认官方匹配通知并进房 |
| `GET /api/listen-together/invitations` | 扫描私信邀请（同 `lt.invites.scan`）；只返回结构化结果，不返回私信原文、不落盘 |
| `GET /api/listen-together/events` | SSE：建连立即推首帧 `event: state`，之后房间状态变化即推；每 15s 发 `: ping` 保活 |

### 7.5 状态机与轮询

```
idle ──create()──► hosting ──┐
  │                           ├── 定时器：heartbeat(20s) + poll(1s) ──► joined
  └──join(link)──► joining ──┘
hosting/joined ──leave()/end()──► idle
hosting/joined ──轮询连续失败 5 次 / 心跳连续失败 3 次 / 301 / room/check 失效──► expired
expired ──connected=false、本地 room 已清空（snapshot 不再有 roomId / inviteLink，不再对旧房间发 end）──► create() 可直接重建
```

轮询处理要点（对应 §5）：

1. 记录已处理的最大 `serverSeq`，小于等于它的指令直接丢弃；`lastSeq` 变化立即落盘；上游不给 `serverSeq`（或为 0）时按 `commandType + targetSongId + progress + playStatus` 内容指纹与上一条已应用指令比对去重，**指纹 `lastAppliedSig` 随房间一起落盘**，重启后仍能挡住服务端重发的同内容指令（B2）；
2. **自回显过滤（B2）**：上报列表（`sync/list_command`）后，服务端会在 `sync/playlist/get` 里持续下发 `serverSeq:0`、`userId` = 上报者本人的合成 `playCommand`（`PLAY displayList[0] progress:0`）。它不是对方操作，按 `userId` 与本人 uid 字符串比较后直接丢弃并记 debug（本人 uid 取值：`_selfUserId` 缓存 → 房主可用 `room.creatorId/inviterId` → 否则查一次 `loginStatus`；**访客不能用 `room.creatorId`**，那是房主的 uid，会误杀真实远端指令）。被过滤的回显不写入内容指纹；
3. `playCommand.playStatus === 'PLAY'` 时用 `progress + (now - receivedAt)` 估算当前进度；
4. 对方换歌（`targetSongId` 变化）→ 通知播放器切歌；同曲 `PLAY` → 先 `seek` 到补偿后的进度再 `resume`；同曲 `GOTO`/`SEEK` → `seek` 到补偿后的进度，且对方为 `PLAY` 而本机暂停时顺手续播；`PAUSE` → 同步暂停；**`NEXT` / `PREVIOUS`**（官方 App 切歌指令，别名 `SKIP_NEXT` / `SKIP_PREVIOUS` / `PREV`，`PLAYING` → `PLAY`）→ 指令自带数字 `targetSongId` 优先，否则在房间 `displayList`（空则本机队列）里按当前曲找下一首 / 上一首（首尾环绕），从头播放（`progress` 忽略）并把本机队列指针 `focus` 到目标曲；**`PROGRESS`** 不再只记录：同曲时做纠偏——对方在播而本机暂停 → `seek` + `resume`；对方暂停而本机在播 → `pause`；都在播且进度差 > `PROGRESS_DRIFT_MS`（8000ms）→ `seek` 对齐；不同曲的 `PROGRESS` 不切歌；IM 聊天室的 20000 播放事件带 `serverSeq` 时也直接走 `_applyRemote`（实时跟随，不等轮询）；
5. 定时器用 `.unref()`，避免阻止进程退出；进程退出清掉；运行期关掉 `listenTogether.enabled` 时停止定时器且不再发任何网络请求；**没有网易云歌曲在播时跳过心跳**（B1：暂停 / 汽水 / B 站等 `songId` 为空，上游 `heatbeat` 会返回 400 参数错误，连发 3 次会把仍有效的房间误判失效）——不发请求、不计 `hbFailures`、只记一次 debug；恢复播放 / 切歌后由 `_heartbeatSoon()` 补发；长时间不播网易云歌曲时房间会被服务端自然过期（约 30 分钟）。心跳失败信息单独记到 `lastHeartbeatError`（不被轮询成功清掉，心跳成功才清）；
6. 每 15 次成功轮询（默认 `pollMs=1000` 时约 15s）调用一次 `listentogether_status` 刷新 `members` / `chatRoomId`，有变化时落盘并 `emit('state')`（`inRoom=false` 视为失效）；
7. 队列变化（`lib/queue.js` 的 `change`）→ 只上报：网易云 id 列表变化发 `REPLACE`，仅播放模式变化发 `PLAYMODE_CHANGE`（`listentogether_sync_list_command`，`randomList`/`displayList` 必须为逗号拼接字符串）；自动上报不回写本机队列，「读远端列表应用到本机队列」改为显式命令 `syncRoomPlaylist`（`/lt syncpl`，见 §13.2）。`onQueueChange` 有 400ms 防抖（`QUEUE_DEBOUNCE_MS`，窗口内连续变化只报最终列表），上报串行执行（上一轮请求结束才开始下一轮）；`reportList` 在发请求前同步预占 `version = max(Date.now(), last+1)`（失败也消耗版本号），避免同毫秒并发拿到重复 version；
8. 持久化：`_expire()` 清掉落盘文件并清掉本地 `room / members / remote`（snapshot 不再暴露旧 `roomId` / `inviteLink`，`create()` 也不会对已失效房间补发 `end`）；`expired` 状态重启时不会复活；启动时 `resumePersisted()` 先 `room/check` 校验，有效则补一次心跳（无网易云歌曲时按 B1 跳过）并启动定时器，**双人分支同时调用 `_startImForRoom()` 重建聊天桥**（与建房 `_enter` / 多人恢复 `_resumeMulti` 对齐；`connect()` 在首次 `await` 前同步写入 `_target`，未连上 / 降级时 `chatSend` 仍可走 HTTP 兜底），无效则转 `expired` 并清理本地残留；恢复后重建 `lastLocal` 基线避免首次 `preview state` 误报；
9. **异步续跑的房间身份校验（A3）**：`resumePersisted` / `_poll` / `_refreshRoomMembers` / `heartbeat` / `_applyRemote` 在入口捕获 `room` 对象引用，每次 `await` 后校验 `this.room === room` 且 `roomId` 不变且未 idle/expired，否则判 stale 直接返回；`_expire(reason, { room })` 只允许作用于同一 `room` 对象；`leave()` / `_enter()` 重置轮询闸门（`_pollGen` / `_polling`），旧轮询的 `finally` 不会误清新一轮的 `_polling`。启动恢复 / 轮询等待期间用户退房、`create(force)` 或 `join` 换房时，旧结果不会误杀新房间，也不会用旧指令驱动新房间的播放器；
10. **账号切换（A4）**：`leave()` / `_enter()` 清空 `_selfUserId` 缓存（`create()` 在建房成功后回填本次 uid），换账号后 `reportList` / 自回显过滤使用新账号的 userId。
11. **PROGRESS 周期上报（P3）**：文档没有规范频率，自定策略——配置 `listenTogether.progressMs` 默认 5000（2026-12-19 从 15000 调快），范围 5000~120000，`0` 关闭；发送条件 `enabled && 在房 && autoReport && 本机播放中 && 网易云歌曲（纯数字 id）&& 非 suppressUntil 跟随窗口`；用 `setTimeout` 链排表（`progressTimer` + `_progressGen` 代际令牌），不走固定 `setInterval`，这样**切歌 / 播放↔暂停 / SEEK / 跟随远端指令结束 / 离房 / `_enter` 进房**都能立刻重置计时；暂停或不满足条件时停表，等续播 / 切歌事件再启动；跟随窗口内把下一次 tick 推迟到窗口结束（`min(progressMs, suppressUntil - now)`）；payload 为 `commandType:'PROGRESS'`、`targetSongId`、`progress`（毫秒，取发送时刻本机进度）、`playStatus:'PLAY'`；**失败只记 warn**（`_reportPlay(..., {quiet:true})` 不写 `lastError`），不累加 `failures` / `hbFailures`、不触发房间失效判定，下一周期照常尝试；成功更新 `lastProgressAt`。运行期 `enabled=false` / `autoReport=false` / `progressMs=0` 时停表不发。**接收侧**对同曲 `PROGRESS` 做纠偏（暂停 / 续播 / 进度差 > 8s 对齐），见上方第 4 条。
12. **私信邀请解析与扫描（P3）**：
    - `lib/listen-together-invite.js` 为纯函数模块：`classifyInvite(text)` 只认 `https` + 域名白名单 `st.music.163.com` / `music.163.com`（拒绝子域伪装、userinfo、非 443 端口）、路径 `/listen-together/share`（双人）或 `/listen-together/multishare[/index.html]`（多人）；`isFLT` 非 `false/0` 一律以 `reason:'flt'` 拒绝（跟听业务不是一起听）；`roomId ^[A-Za-z0-9_-]{1,128}$`、邀请人 `^\d{1,24}$`、`songId` 非纯数字丢弃（不因此拒绝）；`orpheus://` 深链**只拆参数、绝不执行/跳转**（`multiListenTogether` 先判多人）；查询串片段（`roomId=..&inviterId=..`）走严格 key=value 正则兜底。`parseInviteLink()` 改为委托 `classifyInvite()`：双人 → `{roomId, inviterId, songId}`，多人 → 抛 `ELT_MULTI`（→**第二轮改为返回 `{... , kind:'multi'}`，由 `join` 分流到多人房**），无效 → 抛 `ELT_INVITE`（带 `reason`）；`163cn.tv` 短链仍用注入式 `resolveShort` 跟一次 302，跳转目标同样走 `classifyInvite`（非白名单域名 → `ELT_INVITE` / `host`，防开放重定向）。
    - `extractInvitesFromPrivateMessages(msgs, selfUid, now)`：对每条私信有界递归扫描 `msg / body / msgBody / nativeUrl / url1 / url2 / url`（字符串以 `{` / `[` 开头先 `JSON.parse` 再递归；深度 ≤ 8、节点 ≤ 600、字符串 ≤ 80 个 / 个 ≤ 16000 字符、数组每层 ≤ 50 项、消息 ≤ 500 条），跳过自己发的消息，`now` 有效时丢弃早于 now − 7 天的邀请并把未来时间夹到 now；按 `(kind, roomId, inviterUid)` 去重（保留最大时间、补全 songId），按时间倒序最多 5 条；只返回 `{kind, roomId, inviterUid, songId, time, source}`，不返回私信原文 / 昵称。兼容真实 `type:23` 私信（`msg` 为 JSON 字符串，`generalMsg.nativeUrl` 为 `orpheus://open?url1=<enc …>` 嵌套包装，`parseDeep` 逐层解包到 `orpheus://nm/…listenTogether/joinRoom?roomId=…&inviterId=…`；`url1` 为网页长链，同一房间去重合并）。
    - `lt.invites.scan` / `GET /api/listen-together/invitations`：要求登录态（拿本人 uid 跳过自己发的邀请），`msg_private {offset:0, limit:30}` 取联系人（宽松取数组字段），最多 5 个非本人不重复联系人，逐个 `msg_private_history {uid, limit:30, before:0}`；单联系人失败只记 `warnings` 不中断；不落盘、不返回原文。

### 7.6 前端交互

- 播放器区域新增「一起听」入口：未加入显示「创建房间 / 粘贴邀请链接 / 私信邀请」；加入后显示在线成员头像、当前同步歌名、「退出」按钮；`expired` 显示「房间已失效」并把入口文案切为「重新创建」（create 带 `force:true`）。
- 未加入面板的「私信邀请」区：点「扫描私信」调 `GET /api/listen-together/invitations`（30s 超时），列表**全部用 `document.createElement` + `textContent` 渲染**（不拼 HTML，不显示原文/昵称）；双人条目是按钮，点击把 `roomId / inviterUid / songId` 拼回官方网页长链填入 `#ltLink` 并走既有 `ltJoin()`；多人条目为不可点 `div`（`aria-disabled="true"`）显示「多人房支持开发中」（→**第二轮已改为可点按钮并 `lt.joinMulti`，见 §12.5**）；未扫描 / 空结果 / 失败各有提示；`enabled=false` 时整块隐藏。
- 设置 → 一起听：`enabled`（默认关闭）、`autoReport`、`compensateProgress`、`persistRoom` 开关 + `pollMs` / `heartbeatMs` / `progressMs` 数字输入（服务端再次夹边界；`progressMs` 留空按默认 5000、`0` 关闭）。
- 仅当歌曲来源为网易云（纯数字 id）时可用；`preview.status().song` 透传 `_platform`，汽水/B 站/第三方平台歌曲（即使 id 是纯数字）不会进入房间同步。
- 进房后本机播放的每首歌开始时补发一次心跳（社区约定）。

### 7.7 分阶段与工作量

| 阶段 | 内容 | 估时 |
|---|---|---|
| P0 | `parseInviteLink()` + `status/create/join/end` + 配置段 + ops + 单测 | 0.5~1 人日 |
| P1 | 心跳/轮询定时器、进度补偿、跟随对方切歌/暂停、最小 UI | 1 人日 |
| P2 | 本机操作上报、列表同步（`REPLACE` / `PLAYMODE_CHANGE`）、在线成员周期刷新、持久化恢复、设置页接入、账号切换自动退房 | 0.5~1 人日 |
| P3（可选） | 私信邀请解析（best-effort）、多人房探索、桌面 CDP 方案；云信 IM 聊天/实时事件（见 §10） | 视情况 |

### 7.8 测试方案

- **单测 `tests/unit/listen-together.test.js`（mock `lib/netease.js` 的 `call`，不发真实请求）**：
  - `parseInviteLink`：长链、含分享文案的长链、`163cn.tv` 短链（注入解析器）、缺 `roomId`/`inviterId` 报错；
  - 状态机：建房 → 加入 → 退出清理定时器；已有房间时 `create` 不顶掉；`expired` 时 `connected=false`、清掉本地 `room`（快照 `roomId`/`inviteLink` 为空）且 `create({force:true})` 可重建、不再对旧房间发 `end`；
  - 轮询：旧 `serverSeq` 丢弃；无 `serverSeq` 内容去重；`PLAY` 补流逝时间、`PAUSE` 不补；同曲 `PLAY` 先 seek 再 resume；同曲 SEEK/GOTO 在本机暂停时续播；连续失败 5 次 / 301 → `expired`；每 15 次刷新成员并 `emit('state')`；
  - A3 房间身份：`resumePersisted` 等 `room/check` 期间 `leave` + `create` 换房 → 旧校验结果（`joinable:false` / 301）判 stale 不误杀新房间；补心跳等待期间换房 → 旧心跳失败不计入新房间；旧轮询等待期间换房 → 301 / 500 / `playCommand` 全部作废（不误杀、不计 `failures`、不驱动播放器、不写 `lastSeq`）；旧轮询 `finally` 不清新轮询的 `_polling`；
  - A4：`leave` / `_enter` 清空 `_selfUserId`，换账号后 `reportList` 用新账号 userId；
  - 心跳：连续 3 次失败（500 / 301）→ `expired`，成功清零；B1：没有网易云歌曲（停播 / 汽水歌）时跳过心跳（不发请求、不计失败、只记一次 debug），恢复播放后正常发送；`resumePersisted` 无歌时跳过补心跳但仍恢复定时器；`lastHeartbeatError` 独立记录、轮询成功不清、心跳成功才清；
  - B2 自回显与指纹：`serverSeq:0` 且 `userId`=本人（房主 `_selfUserId` / `room.creatorId`、访客 `_selfUserId` / `loginStatus`，数字与字符串归一化）→ 不跟随、不写指纹、记 debug；`userId`=对方 → 正常跟随且同内容仍按指纹去重；重启后从落盘恢复 `lastAppliedSig`，重发的同内容无 `serverSeq` 指令不再驱动播放；
  - 平台边界：`preview.status().song._platform` 透传、回退读 `preview.session.song`，纯数字汽水 id 不上报；
  - 持久化：`expired` 不复活、恢复有效房间校验 + 补心跳 + 起定时器、恢复失效清理、`lastSeq` 与 `lastAppliedSig` 及时落盘、`enabled=false` 不发请求；
  - 列表上报：`reportList` 载荷字段、并发调用 version 预占不重复且单调递增（失败也消耗版本）、`onQueueChange` 的 `REPLACE` / `PLAYMODE_CHANGE` 与过滤非网易云歌曲、400ms 防抖合并连续变化只报最终列表、上报串行执行、关闭 autoReport/enabled 不上报；
  - 账号 ops：`switch` / `logout` / `remove` 前先 `leave()`（`remove` 仅删除当前激活账号才退房，删别的账号不退），退房失败不阻塞；
  - PROGRESS 周期上报（P3，假时钟 `node:test` `mock.timers`）：按 `progressMs` 周期发送与 payload（`targetSongId / progress / playStatus:'PLAY' / clientSeq` 递增）、`progressMs` 归一化（缺省 5000 / 0 关闭 / 夹 5000~120000）与 `normalizeListenTogetherPatch`、条件不满足不发（`autoReport=false` / 暂停 / 非网易云歌曲 / `suppressUntil` 跟随窗口内推迟到窗口结束 / 运行期 `enabled=false` / `progressMs=0`）、切歌 / 暂停 / SEEK / 离房重置计时、失败只 warn 不累加 `failures` / `hbFailures` 不写 `lastError` 且下一周期照常尝试（业务码失败与抛错两种）。
- **单测 `tests/unit/listen-together-invite.test.js`（纯本地，不发请求）**：双人网页链（`&amp;`、`music.163.com`、`inviterUid` 别名、查询串片段、非法 `songId` 丢弃）/ 多人链（`isFLT` 缺省或 `false` 接受，`true/TRUE/1/yes` 及双人链带 `isFLT=true` 以 `reason:'flt'` 拒绝）/ `orpheus://` 双人与多人深链（只解析不执行）/ 恶意 URL 18 例（非 https、子域伪装、userinfo、非 443 端口、路径不符、非法 roomId / 邀请人、`javascript:` 等）；`extractUrlsFromText` 去重、`normalizeTimeMs`；真实 `type:23` 私信样本（`msg` JSON 字符串 + `nativeUrl` 深链 + `url1` 长链）去重合并 `songId` 且结果不含原文 / 昵称；跳过自己发的消息与恶意 / `isFLT` 消息；去重 + 按时间倒序最多 5 条 + 秒级时间戳保留最大时间；7 天过期过滤 / 未来时间夹到 now / 无时间保留；有界递归（超深度不扫、坏 JSON 按文本扫、超长前缀截断后不扫）；`lt.invites.scan` ops（最多 5 个非本人联系人、`msg_private_history` 参数、`enabled=false` → `ELT_DISABLED`、未登录 / 301 → `ELT_LOGIN`、单联系人失败只记 `warnings`、`data.msgs` 嵌套形状容错、空联系人、输出无原文）。
- **单测 `tests/unit/netease-raw.test.js`（mock `NeteaseCloudMusicApi/util/request`）**：`callRaw` 非法 uri 拒绝（空 / 无 `/api/` 前缀 / 绝对 URL / 协议相对 / `..` / 查询串 / 非字符串）/ 不支持的加密方式 / 默认 eapi 透传 cookie、realIP、timeout、checkToken 且 data 浅拷贝 / 未传时 `createOption` 默认 0 与 false、可指定 weapi / 非 200 拒绝对象归一为 Error（保留 `code/body/status`、不带 cookie）/ 业务错误（-460）即使代理启用也不重试 / 无响应体抛错 / 代理隧道 502 降级直连并共用冷却；`getRaw` 白名单放行 https、原生 fetch 返回 `{status, ok, text}`、网络错误原样抛出。
- **契约测试**：`tests/contract/api.test.js` 覆盖 `GET /api/listen-together/state` 字段形状（含 `lastHeartbeatError`）、`POST create/join/leave/report` 响应形状（未启用 `ELT_DISABLED`、无房间 `ELT_NO_ROOM`、非法参数 `EINVAL`）、`GET /api/listen-together/events` SSE 首帧、`POST /api/accounts/logout` 返回 `ok:true` 并清掉 `cookie` / `activeUserId`（独立临时 root 预置账号）。
- **手工验证**：需要两个已登录账号（主号 + 小号）；单账号房间按设计为空，不能用来测跟随。

## 8. 风险与限制

- **合规**：逆向未公开接口，违反网易云用户协议，可能触发风控/封号；不要对外提供服务。
- **Cookie 安全**：`MUSIC_U` 等同账号密码；只存本机 `data/`，不写日志、不返回前端。
- **接口漂移**：NCMAPI 原仓库已归档；eapi 签名/字段随客户端版本可能过期（典型症状：全部 400 或 `xeapi public key is missing`）。
- **房间失效**：约 30 分钟无心跳会 `EXPIRED`；一个账号同时只有一个房间，`create` 前先 `status` 检查。
- **能力天花板**：主动发邀请仍无接口；硬遥控对方官方客户端不可保证（取决于 App 版本与房间权限）；拿不到「一起听了多久」类统计；单人房 `sync/playlist/get` 恒为空。房间聊天 / 实时推送需要接云信聊天室（§10）。
- **云信凭证**：`accId` + `token` 是本人账号的 IM 登录凭证（本机实测可换取），敏感度等同 Cookie；只放内存/本地，不写日志、不返回前端。该凭证只能代表自己账号，拿不到别人的。
- **人数上限**：官方未公开，社区说法矛盾；不要在文档/UI 里承诺具体人数。
- **正规替代**：网易云信 NERoom + 版权曲库方案需商务开通、2 人上限、自建业务服务器。

## 9. 排错速查

| 现象 | 原因 | 处理 |
|---|---|---|
| `{"code":301,"msg":"需要登录"}` | 未登录 / Cookie 失效 | 重新扫码登录，确认 `MUSIC_U` + `__csrf` |
| 写操作全部 400 | Cookie 缺 `__csrf`，或 eapi 加密参数过期 | 重新登录；升级/替换 NCMAPI 到仍在维护的版本 |
| `room/check` 返回 `EXPIRED` | 房间过期或已结束 | 重新 `room/create` 并邀请 |
| `room/create` 返回了旧房间 | 该账号已有房间（语义如此） | 先 `end` 再用 `force` 新建 |
| 上报 `result:true` 但对方 App 没反应 | 纯 HTTP 上报只改房间状态；实时推送/驱动靠云信聊天室；官方 App 是否跟随还受「允许他人切歌」权限与版本影响 | 接聊天室 SDK 后看 20000 回显；用两个账号在房主权限 开/关 下各测一次（§10.5） |
| 单人房 `sync/playlist/get` 为空 | 接口只返回对方的命令 | 需要两个账号 |
| 进房后列表不更新 | 没发心跳 / 对方 App 在后台 | 补心跳；官方 App 需保持前台或重新进入同步 |
| IM 凭证接口非 200 或无 `accId` | Cookie 失效，或 Cookie 里残留客户端字段 | 重新登录；`bizName=music_listenTogether`；去掉 `os/osver/appver/channel/...` 并补 `os=osx`、`appver=3.1.10.5100` 等（§10.2） |
| 聊天室连接 415 / 302 | 刚进房偶发 415；302 多为 appKey 用错（APK manifest 里的不是主聊天室 appKey） | 415 等约 20s 重连；appKey 用 `3a6a3e48f6854dfa4e4464f3bdaec3b4`，地址取 LBS 返回的 `chatwl*` |
| `chatroom/send` 返回 405 / 407 / 404 / 488 | 405 发送过频；407 内容被拦截；404/488 房间失效 | 降频 / 改文案；房间失效则重新进房 |

## 10. 补充调研（2026-12-19 晚）：云信 IM 通道的越过 / 模拟 / 逆向

> 承接 §0 第 4–5 点。目标：搞清「一起听」的房间聊天与实时推送（网易云信 IM / NIM 聊天室）能不能被**越过（用 HTTP 代替）**、**模拟（官方 SDK + 自己的凭证）**或**逆向（私有协议）**。
> 结论先行：**越过和模拟都有成熟开源实现；逆向私有协议没有公开成功案例，也不需要**——Web 端 SDK 本身就是标准 WebSocket 客户端，真正卡人的是「凭证只按自己的登录态签发」，拿不到别人的。

### 10.1 三条路一览

| 路径 | 做法 | 成熟度（公开证据） |
|---|---|---|
| **越过**：HTTP 直发房间消息 | `POST /api/middle/im/chatroom/send`（eapi），不建长连接 | ✅ Ianarua、music-party 多人房实测通过 |
| **模拟**：自己账号的 IM 凭证 + 官方 SDK 登录聊天室 | `GET /api/middle/im/token/get?bizName=music_listenTogether`（或 eapi 的 `token-and-chatroom-addr/get`）→ `{accId, token}`；公开 appKey + `@yxim/nim-web-sdk` / `node-nim` | ✅ Vael-KY 真实双人房（Android 9.6）实测；music-party 多人房实测 |
| **逆向**：破解云信私有二进制协议 / 冒充他人 | — | ❌ 无公开成功案例；token 由网易云服务端按登录态签发，只能拿自己的 |

### 10.2 模拟云信 IM：凭证接口 + 公开 appKey + 官方 SDK

**两条「用自己的 Cookie 换自己 IM 凭证」的接口**：

| 接口 | 方式 | 参数 | 返回 |
|---|---|---|---|
| `GET https://interface3.music.163.com/api/middle/im/token/get?bizName=music_listenTogether` | **普通 HTTP GET，不走 eapi**。Cookie 去掉 `os / osver / appver / channel / versioncode / buildver / resolution / requestId` 后补：`os=osx`、`osver=15.5`、`appver=3.1.10.5100`、`channel=netease`、`versioncode=140`、`buildver=<秒级时间戳>`、`resolution=1920x1080`、`requestId=<毫秒>_<4位随机>`；UA 用桌面 Chrome | `bizName=music_listenTogether` | `data = { uid, accId, token }`（本机实测 `accId` 为 10 位纯数字 = 网易云 uid，`token` 32 位） |
| `POST https://interfacepc.music.163.com/eapi/api/middle/im/token-and-chatroom-addr/get` | eapi（`request(path, data, createOption({cookie}, 'eapi'))`） | `bizName=music_listenTogether`、`roomId=<chatRoomId>`、`appType=6` | `data.accId/uid`、`data.token`（另有聊天室地址相关字段） |

> 另有 `GET /api/middle/im/token/get?bizName=platform`（music-party 写作 `bizTag:"platform"`）用于私信/匹配通知的 IM 连接，与房间聊天室不是同一个 bizName。

**聊天室接入地址**（公开配置，不需要登录）：

```http
GET https://lbs.netease.im/lbs/webconf.jsp?appkey=3a6a3e48f6854dfa4e4464f3bdaec3b4
→ common.link[] 里挑 chatwl* 地址（如 chatwl01.yunxinfw.com:443、chatwl02.yunxinfw.com:443）
```

- appKey **`3a6a3e48f6854dfa4e4464f3bdaec3b4`** 是网易云音乐客户端的主 NIM appKey（公开在多个开源项目里；music-party 用 Frida hook Android 的 `LoginInfo` 证明 `account` = 数字 UID、`token` 与 `token-and-chatroom-addr/get` 返回一致）。APK manifest 里的另一个 appKey 不是主聊天室用的，会 302。
- 本机 2026-12-19 实测：LBS 返回 HTTP 200，9 条 link，含 `chatwl01.yunxinfw.com:443`、`weblink03/04.yunxinfw.com:443`。

**官方 SDK 二选一**：

| SDK | 说明 | 关键用法（来自开源项目） |
|---|---|---|
| `@yxim/nim-web-sdk`（npm 9.21.20，解包约 12MB，纯 JS WebSocket） | Node 可直接 require 聊天室版 | `const NIMChatroom = require('@yxim/nim-web-sdk/dist/SDK/NIM_Web_Chatroom_nodejs.js')` → `NIMChatroom.getInstance({ appKey, account: accId, token, chatroomId, chatroomNick, chatroomAvatar, chatroomAddresses: [chatwl...], autoconnect: false, secure: true, onconnect, onmsgs, ondisconnect, onerror })`。`autoconnect:false` 对应 `appLogin=1`，与官方非独立聊天室模式一致 |
| `node-nim`（npm 10.11.10，原生 SDK 约 60MB） | Vael-KY 用；Node 22；npm 11 会拦下载脚本（`npm approve-scripts node-nim` 或 `node node_modules/node-nim/script/download-sdk.js`） | `new nim.ChatRoom()` → `init`、`initEventHandlers`；子进程里用 `accId+token` 调 `room.queryChatroomInfo`/取 room ticket → `room.enter(chatroomId, ticket, {values_: {nick, avatar}})` → `room.sendMsg(chatroomId, msg, '')`；`on('receiveMsg')` 收消息 |

**两个 ID 别混**：`roomId` 是业务房间 ID（约 43 位字符串）；`chatRoomId` 是云信聊天室 ID（数字串）。`chatRoomId` 取处：`listentogether_status` 的 `data.roomInfo.chatRoomId`、`accept` 返回的 `roomInfo.chatRoomId`、`multi/match/status/get` 的 `multiLtRoomSnapshot.multiRoomInfoDTO.chatRoomId`。

### 10.3 越过云信：用 HTTP 发消息 / 读消息（不需要常驻 SDK）

**多人房发送（已验证）**：

```js
// eapi：request('/api/middle/im/chatroom/send', data, createOption({ cookie }, 'eapi'))
{
  chatroomId: String(chatRoomId),
  msgType: 0,
  clientExt: JSON.stringify({ bizType: 'listenTogether', ltType: 'MULTI_MATCH_SONG', roomId: String(roomId) }),
  msgBody: JSON.stringify({ msg: text, msgType: 0 }),
}
```

- 成功 `code: 200`；`405` 发送太频繁、`407` 内容被网易云拦截、`404 / 488` 房间失效。
- 来源：Ianarua `src/routes/chat.js`、music-party `multiChatSend`（多人房聊天「提交后再读历史找回显」）。

**双人房（FRIEND）**：Vael-KY 是通过 SDK 发一条云信聊天室文本消息（见 10.4 的消息格式，`ltType: 'FRIEND'`）。`chatroom/send` 的 HTTP 通道能不能直接发 `ltType: 'FRIEND'` 的消息，公开代码里没见到实例，**接入时要先自测**；发不出去就用 SDK 发。

**多人房全套 HTTP 接口**（摘自 music-party `docs/ui-data/api.md`，共 41 个业务方法里的房间/聊天部分；路径前缀 `/api/listen/together`）：

| 用途 | 路径 | 关键参数 / 说明 |
|---|---|---|
| 邀请预览 | `/multi/landing/info/get` | `roomId`、`inviterUid` → `roomStatus`（`AVAILABLE`/`EXPIRED`）、`inviter`、`songData` |
| 创建多人房 | `/multi/room/create` | `songId`、`allowStrangerMatch?`（`type=1` 私密好友房 / `type=2` 公开好友房）→ `multiLtRoomSnapshot` |
| 接受邀请 | `/multi/match/ack` | `roomId`、`inviterUid`（匹配通知 ACK 用 `inviterUid: '0'`） |
| 状态快照 | `/multi/match/status/get` | `data.status` + `multiLtRoomSnapshot`（含 `chatRoomId`、房间类型、在线人数） |
| 心跳 | `/multi/match/heartbeat` | `roomId` → `heartBeatDuration`（秒）、`roomPlaySongInfo` |
| 匹配 / 取消 / 退出 | `/multi/match`、`/multi/match/cancel`、`/multi/match/exit` | 退出类型 `CHANGE_ROOM` / `NORMAL_END` |
| 待播 / 已播 / 单曲详情 | `/multi/match/wait/song/list`、`/multi/match/played/song/list`、`/multi/played/song/info` | `cursor` 分页；`songLists[].songInfo`（`bizId`/`resourceId`/`title`/`artistName`） |
| 成员列表 | `/multi/match/room/user/list` | `multiLtRoomUserDTOList`（`userId`/`nickname`/`avatarUrl`/`leave`） |
| 聊天历史 | `/multi/match/msg/history` | `roomId`、`direction: 0`、`page: JSON.stringify({size})` → `records[].imChatRoomMsgBody`（文本/官方表情） |
| 推歌 / 顶歌 / 点赞 / 切歌 / 红心 / 移除 | `/multi/match/song/operate` | `operate`：`1` 推荐、`2` 顶歌、`3` 点赞、`4` 切歌、`5` 红心、`7` 移除；写操作需 `checkToken`（`@neteasecloudmusicapienhanced/api` 的 `register_checktoken_v3` 模块取，本机 4.34.1 **没有**这个模块；4.34.1 的 `request.js` 有 `checkToken:true` 选项，用的是内置静态 `APP_CONF.checkToken`，两者不是一回事） |
| 私信发邀请（`privateInvite`） | `/api/msg/private/send` | **更正：不是「邀请卡片」，实为「发文本邀请链接」**——把带 `roomId` / `inviterId` 的一起听网页长链当普通私信文本发给对方（4.34.1 内置 `send_text`：`user_ids` + `msg` 即可，收件方客户端只会把它当文本链接点开，不会生成官方 `type:23` 邀请卡）。官方邀请卡仍只能由对方在官方 App 内发起 |

**双人房**仍用 §2 的 9 个 `listentogether_*` 接口（`sync/playlist/get` 轮询、`play/command/report`、`sync/list/command/report`）。

### 10.4 聊天室消息格式（抓包实证，解析要宽松）

来源：Vael-KY `together/realtime.py`（真实双人房抓到的原始消息，2026-11-22）、music-party `docs/LT-IM.md`（多人房，Android 8.8.40 静态分析 + 真实房间验证）。

| 类型 | 识别方式 | 字段 |
|---|---|---|
| **聊天文本** | `msg_type_ === 0` | 文本在 `msg_body_` 或 `msg_attach_`；发送者 uid `from_id_`；昵称优先 `from_nick_`，为空时取 `msg_setting_.ext_.serverExt.nickname`；`timetag_`、`client_msg_id_`。发送时 `msg_setting_.ext_` 里带 `{ appName:'music', clientExt:{ bizType:'listenTogether', ltType:'FRIEND', roomId, clientMsgId }, serverExt:{ userId, nickname, avatarUrl, msgId, gender } }`（多人房 `ltType` 为 `MULTI_MATCH_SONG`） |
| **播放事件**（对方切歌/暂停/拖进度） | 消息里嵌一层 `event_type` 或 `type` == `20000` 的信封 | 内部字段：`commandType`、`playStatus`、`targetSongId`、`formerSongId`、`progress`、`serverSeq`、`clientSeq`；`from_id_` 是发送者。可能藏在 `command / commandInfo / config / content / data / msg_attach_ / msg_body_ / ext_` 任意一层，建议递归找含 `commandType` 的对象 |
| **成员变化**（多人房） | 聊天室消息 `custom` 里 `serverExt.type === 30005`，`content` 为 `{ serverSeq, version, onlineNums, onlineUserInfos, currentSongBizId, nextSongBizId }` | 样本观测：约每 30s 随 `30000` 出现一次，成员进出也推；解析时校验 type 与 UID，按 `version`（没有时 `serverSeq`）排序 |

### 10.5 最终判断：房间聊天 / 实时感知 / 遥控 各能做到什么

| 目标 | 结论 | 依据 |
|---|---|---|
| 房间内聊天 | **可行** | 多人房：HTTP `chatroom/send` 或 SDK；双人房：SDK 发 `ltType: FRIEND` 文本消息。Vael-KY 真实双人房（2026-11-22，Android 9.6）双向收发通过；Ianarua / music-party 多人房通过 |
| 实时感知对方切歌/暂停/拖进度 | **可行（需聊天室长连接）** | Vael-KY 实测通过；纯 HTTP 只能 2s 轮询 `sync/playlist/get` |
| 下发暂停/继续/下一首/插歌（双人房） | **服务端接受并回显确认**；对方 App 是否跟随**待自测** | 走 `play/command/report` / `sync/list/command/report`。Vael-KY 实测「AI 侧暂停/继续/下一首/插歌，房间都回传确认」——确认来自聊天室广播的 20000 回显（`clientSeq + command + songId + status` 匹配）或 `sync_state` 状态一致。但 tingxue-mcp 纯 HTTP 实测「对方客户端纹丝不动」。差异可能来自房主「允许他人切歌」权限、App 版本或测试时间；**接入后必须用两个账号在权限开/关两种状态各测一次** |
| 多人房切歌 | **请求 / 投票，不是硬遥控** | `song/operate` `operate:4` 是「用户主动请求切当前曲」，服务端可拒绝（`failedCode`）；Ianarua README：「切歌」在多人房触发切歌请求/投票，「顶歌」排序由服务端算法决定 |
| 发邀请 | **双人房仍无接口** | 多人房场景有私信邀请卡（`privateInvite`），字段需实测 |
| 冒充别人 / 拿别人的 IM 凭证 | **不可行** | token 由网易云按登录态签发；`accId` 就是数字 UID，签名/登录都在服务端校验 |

**关于「逆向云信 IM」**：云信官方文档称客户端 SDK 与服务器之间是自研二进制私有协议 + 代码混淆 + token 唯一性；《社交娱乐行业防黑产攻击实践》描述的黑产路径是「攻克/偷取本地缓存的 AppKey、Token、accid → 用 NIM SDK 写伪装 App 登录」，前提仍是先拿到受害者凭证。公开渠道没有云信私有协议的抓包解析或开源实现。Android/iOS 走私有协议，**Web 端走的是标准 WebSocket + 官方 `@yxim/nim-web-sdk`**，所以「逆向」这一档在本场景里既无必要也无收益。music-party 用 Frida hook（`com.netease.nimlib.c.d()`、`RealLoginInfo`）只是为了确认凭证关系，不是接入方式。

### 10.6 对本项目落地的影响

- **轻量档（不引 SDK）**：可先做 `POST /api/middle/im/chatroom/send` 发房间消息 + 轮询 `multi/match/msg/history` 读消息；实时事件仍靠 2s 轮询。只需 `require('NeteaseCloudMusicApi/util/request')` + `util/option`（本机实测可直接 require，无 exports 限制）。
- **完整档（引 SDK）**：加一个 `lib/listen-together-im.js` 聊天室桥：cookie → `token/get` 换 `{accId, token}` → 连接 `chatRoomId` → 把 20000 播放事件 / 30005 成员事件 / 聊天消息归一后发事件；发送走 SDK 或 HTTP。退出/空闲 30s 断开连接；首次连接偶发 415，约 20s 后自动重连。
- **隐私**：`accId`/`token` 只放内存或本机私有数据，不进日志、不返前端；Cookie 仍按现有 `lib/accounts.js` 管理（一起听身份 = 当前激活账号，切换账号前先退房）。
- **可选依赖**：`@yxim/nim-web-sdk`（Node 直接 require，~12MB 解包）优先；只有在 Web SDK 连不上或需要原生能力时再上 `node-nim`（~60MB 原生二进制，安装脚本易被 npm 拦）。

### 10.7 本次只读实测（2026-12-19，本机）

- **IM 凭证**：`GET https://interface3.music.163.com/api/middle/im/token/get?bizName=music_listenTogether`（本机 Cookie 含 `MUSIC_U` + `__csrf`，按 10.2 去字段并补 `os=osx` 等）→ HTTP 200，`code 200`，`data` 键 `[uid, accId, token]`，`accId` 10 位纯数字、`token` 32 位。**只取了凭证，未连接聊天室、未打印凭证值。**
- **LBS**：`GET https://lbs.netease.im/lbs/webconf.jsp?appkey=3a6a3e48f6854dfa4e4464f3bdaec3b4` → HTTP 200，9 条 link，含 `chatwl01.yunxinfw.com:443`、`weblink03.yunxinfw.com:443`、`weblink04.yunxinfw.com:443`。
- **底层模块**：`require('NeteaseCloudMusicApi/util/request')` 与 `require('NeteaseCloudMusicApi/util/option')` 均为 function，可直接调包外 eapi 路径。

### 10.7.1 P3 探针实测（2026-12-19，本机，用户授权只读/最小写，凭证值不落盘不打印）

共 5 次真实请求，探完即退房并恢复 `data/config.json` / `data/queue.json`（仅记录形状 / 长度 / 存在性）：

1. **`POST /api/middle/im/token-and-chatroom-addr/get` 可用**：先 `listentogether_room_create` 建真实双人房（`roomInfo.roomId` 43 位、`roomInfo.chatRoomId` 10 位数字串），用 `lib/netease.js` 的 `callRaw('/api/middle/im/token-and-chatroom-addr/get', { bizName: 'music_listenTogether', roomId: String(chatRoomId), appType: '6' }, { crypto: 'eapi', timeout: 15000 })` → `code:200`，`data` 键 `[uid(number), accId(string, 10), token(string, 32), addr(array, 4 条 string, 各 28 字符), message(空串)]`；随后 `listentogether_end` → `code:200`，`listentogether_status` → `inRoom:false, roomInfo:null`。**结论：IM token 接口可用（注意 `roomId` 传 `chatRoomId`），第二轮可直接接 IM token 获取。**
2. **`register_checktoken_v3` 的 GET 移植可用**：`getRaw('https://ac.dun.163yun.com/v3/b?pn=YD00000558929251', { headers: { 'User-Agent': 'Mozilla/5.0 ... Chrome/124' }, timeoutMs: 12000 })` → HTTP 200，响应体 60 字符，形如 `null([<code>,<n>,"<token>"])`，正则 `/null\(\[(\d+),\d+,"([^"]+)"\]\)/` 命中，`code:'200'`、`token` 32 位。**结论：只读 GET 即可拿到动态 checkToken，第二轮多人房写操作可接入。** 注意 4.34.1 `util/request.js` 的 `checkToken` 选项只带静态 `APP_CONF.checkToken`；动态 token 的注入机制（例如修改请求 options / 在 `callRaw` 增加自定义 header 或临时更新 `util/config.json` 的 `APP_CONF.checkToken`）留待第二轮实现。

### 10.8 接入前的待实测清单（2026-12-19 第二轮探针后更新）

1. 双人房用 `chatroom/send`（`ltType: FRIEND`）对方能否看到 → **已发请求实测（§12.6）**：`code:200, data.result:true`（发送被接受）；但本机到 `wss://link*.yunxinfw.com:443` 的 TLS 被重置、SDK 未连上，**未独立确认对方可见性**，需双账号在有外网的环境复测。
2. 双人房 `play/command/report`（暂停/继续/下一首/插歌）在房主「允许他人切歌」开 / 关两种状态下，对方官方 App 实际是否跟随 → 待双账号实测（未变）。
3. `chatroom/send` 在多人房里 `clientExt.ltType` 是否需要随房间类型变化 → 未实测；实现按房间类型取 `MULTI_MATCH_SONG`（多人房）/ `FRIEND`（双人房），附 `ltType`。
4. 本机 Web SDK 以 `appLogin=1` 进聊天室，会不会把同一账号手机官方 App 的 IM 顶下线 → 待测（本机 TLS 重置未连上）。
5. ~~多人房写操作所需 `checkToken` 是否够用~~ → **已实测**：`getCheckToken()`（v3 GET + 正则 + 30s TTL 缓存）可用；`room/create` 与 `match/exit` 请求体带 `checkToken` 均返回 `code:200`。
6. 多人房写操作（`multi/match/song/operate` 等）带动态 `checkToken` 的实际返回 → **部分已测**：`multi/room/create {type:1, songId, groupIds:'[]', inviteUids:'[]', checkToken}` → `code:200, data.success:true`；`multi/match/status/get {}` → `code:200, data.status:'RECONNECT_SUCCESS'` + `multiLtRoomSnapshot`；`multi/match/exit {roomId, exitType:'NORMAL_END', checkToken}` → `code:200, data.success:true`；`multi/match/wait/song/list {roomId}` → **`code:400`**（参数形状未知 → 代码降级用状态快照里的 `nextSongs / playingSong`）。`song/operate`（ADD/SWITCH/TOP/LIKE/HEART/REMOVE）的 `failedCode` 取值、`msg/history`、`chatroom/send`（多人房）仍待真实房间 + 双账号实测。

## 11. 多人房（`room.kind === 'multi'`，2026-12-19 第二轮落地）

### 11.1 模块与端点

`lib/listen-together-multi.js` 导出 `MultiRoomClient`（构造函数 `{ netease, config, logger, getCheckToken, timeoutMs }`）与纯函数 `pickSnapshot / normalizeSnapshot / normalizeMembers / normalizeSongItem / normalizePermission / findKeyValueDeep / songOperateSucceeded / parseSongList / multiError`。所有请求都是 `callRaw(uri, data, { crypto: 'eapi', timeout })`，**写操作**在请求体带动态 `checkToken`（`getCheckToken()`，30s TTL 缓存，失败抛 `ELT_CHECKTOKEN`，不静默重试）：

| 方法 | 端点 | 请求体（eapi POST） | 成功判据 |
|---|---|---|---|
| `create` | `/api/listen/together/multi/room/create` | `{ type: 1, songId, groupIds, inviteUids, checkToken }` | `code === 200 && data.success === true` |
| `join` | `/api/listen/together/multi/match/ack` | `{ roomId, inviterUid, agree: true, checkToken }` | `data.success === true` 且 `multiLtRoomSnapshot.roomId === 请求 roomId` |
| `status` | `/api/listen/together/multi/match/status/get` | `{}` | `code === 200`；`multiLtRoomSnapshot` 存在即 `active` |
| `heartbeat` | `/api/listen/together/multi/match/heartbeat` | `{ roomId }` | `code === 200`；`heartBeatDuration`（秒）夹到 5~120 |
| `exit` | `/api/listen/together/multi/match/exit` | `{ roomId, exitType, checkToken }` | `data.success === true`；`exitType`: `NORMAL_END`（默认）/ `CHANGE_ROOM` |
| `waitList` | `/api/listen/together/multi/match/wait/song/list` | `{ roomId, page: JSON.stringify({ size, cursor }) }`（真实参数，裸参 / 旧 `cursor+size` 返回 400） | `code === 200`；解析 `data.songLists[]`、`data.page.{ cursor, more }`（失败由上层降级，不抛给用户） |
| `playedList` | `/api/listen/together/multi/match/played/song/list` | `{ roomId, sort: 2, page: JSON.stringify({ size, cursor }) }` | 同上（`sort:2` 为 playEnd 倒序，最新在前） |
| `songOperate` | `/api/listen/together/multi/match/song/operate` | `{ roomId, operate, songId, bizId, checkToken }` | `operate`: 1 推歌 / 2 置顶 / 3 点赞 / 4 切歌 / 5 红心 / 7 移除。**严格**（1 ADD / 4 SWITCH）：`failedCode === 0`；**宽松**（2/3/5/7）：`failedCode === 0 \|\| result === true`；否则抛 `ELT_MULTI_OPERATE`（带 `failedCode`） |

- 队列里的歌曲标识是 `songBizId / bizId`（不是 `songId`）；推歌（ADD）时 `bizId` 固定 `'0'`。
- 错误码映射（`multiError`）：上游 `code` 或 `failedCode` 为 `488` → `ELT_EXPIRED`；`301 / 302` → `ELT_LOGIN`；其余 → `ELT_API`；`song/operate` 被业务拒绝 → `ELT_MULTI_OPERATE`。`ELT_EXPIRED / ELT_LOGIN` 在上层直接收敛为 `expired`，不按临时错误重试。
- 快照归一（`normalizeSnapshot`）：从 `multiLtRoomSnapshot` 取 `roomId / chatRoomId / roomType / roomBizType / roomStatus / roomClosed / creatorId / firstUserId / roomCreateTime / onlineNums / onlineUserInfos / currentSongBizId / nextSongBizId / nextText / playingSong / nextSongs / waitSongCount / playingSongZanCnt / playStartTime / playedTime / songDuration / permission`。**`chatRoomId` 来自 `multiLtRoomSnapshot.multiRoomInfoDTO.chatRoomId`，与业务 `roomId` 不同。**

### 11.2 `lib/listen-together.js` 里的多人房生命周期

- `room.kind`: `'' | 'friend' | 'multi'`（`snapshot().kind`、`multiView().kind`）。`create({ kind: 'multi', songId, type, force })` 走 `_createMulti`：`songId` 缺省取本机正在试听的网易云歌曲（非纯数字 / 0 → `ELT_MULTI_NO_SONG`，不发网络）；`listenTogether.multi === false` → `ELT_MULTI_DISABLED`。
- `join({ link })` 识别 multishare 链接自动走多人房；`joinMulti({ link } | { roomId, inviterUid })` 只接受多人邀请（双人链接 → `ELT_INVITE`，`inviterUid` 必须纯数字 → 否则 `ELT_INVITE`）；已在同一多人房返回 `existing: true` 不重复 ack。
- `leave()`：多人房调 `exit({ roomId, exitType: 'NORMAL_END' })`（`ELT_EXPIRED / ELT_NO_ROOM` 视为已退出不告警）；清 `multiSnapshot / chatMessages / _im` 连接与落盘。
- `status()` / `multiStatus()`：`multi/match/status/get` 刷新快照；`active:false` 或 `roomId` 不一致 → `_expire('服务端显示已不在多人房里')`；`ELT_EXPIRED` → 失效；`ELT_LOGIN` → 失效（需要登录）。
- `heartbeat()`：多人房走 `_multiHeartbeat`，用返回的 `heartBeatDuration`（秒，夹 5~120）重排下一次单次 `setTimeout` 链；`ELT_EXPIRED / ELT_LOGIN` 直接失效，其余错误计入连续失败（`MAX_HB_FAILURES`）。
- `multiQueue({ cursor })`：`waitList + playedList`；任一失败不抛错——降级为状态快照里的 `playingSong / nextSongs / waitSongCount`，`data.source` 为 `'wait/song/list' | 'snapshot'`，`data.warnings[]` 说明降级原因；`ELT_EXPIRED / ELT_LOGIN` 则失效并返回 `ok:false`。
- `multiOperate({ operate, songId, bizId })`：推歌缺省用本机网易云歌；成功后应用返回快照/广播 `multi-state`；`ELT_EXPIRED / ELT_LOGIN` 收敛失效；`ELT_MULTI_OPERATE` 保留 `failedCode` 且房间保持有效。
- 多人房不支持双人房的 `report` / `reportList` / 队列自动上报 / PROGRESS：`lt.report`、`lt.reportList` 返回 `{ ok:false, code:'ELT_MULTI_UNSUPPORTED' }`，队列 `change` 与 `_onPreviewState` 自动上报直接跳过；`progressTimer` 不为多人房排期。
- 持久化（`data/listen-together.json`）：多人房只落白名单字段 `kind / roomId / inviterUid / inviterId / creatorId / chatRoomId / roomType / role / createdAt` + `state / lastSeq / lastAppliedSig / updatedAt`；IM 凭证永不落盘。启动 `resumePersisted()` → `_resumeMulti`：`multi === false` 返回 `{ skipped:true, reason:'multi-disabled' }`；`status()` 有效则刷快照 + 补一次心跳 + 启动定时器 + 连聊天桥；无效 / 488 / 301 收敛失效并清落盘；网络抖动按有效处理（后续心跳/轮询连续失败再收敛）。
- `multiView()`（SSE `multi-state` / `lt.multi.status` 共用，全部非敏感）：`kind / status / active / roomId / chatRoomId / roomType / inviterId / creatorId / role / onlineNums / members / currentSongBizId / nextSongBizId / current / nextSongs / waitSongCount / playingSongZanCnt / permission / heartBeatDuration / inviteLink / lastError / at`。
- **随机匹配（已实现，见 §13.5）**：提供 `/api/listen/together/multi/match` 开始 / 取消入口与 `ack`（`inviterUid:'0'`）确认；完整匹配通知走官方私有 IM 通道，HTTP 侧只能轮询「是否已进房」。`room/create` 的 `type=1` 私密好友房 / `type=2` 公开房都可用。

## 12. 房间聊天 / 云信 IM 桥 / 私信文本邀请（2026-12-19 第二轮落地）

### 12.1 `lib/listen-together-im.js`（EventEmitter）

- 对外：`connect({ kind, roomId, chatroomId })`、`send(text, target?)`、`close(reason)`、`status()`、`setActive(bool)`；事件 `status`（非敏感状态对象）、`message`（归一后的文本消息）、`members`（30005 成员变更）、`play-event`（20000 信封里的 `commandType` 播放事件）。依赖可注入（`config / netease / logger / appRoot / loadSdk / precheck / fetchToken / httpSend / fetchHistory / historyPollMs / connectTimeoutMs / reconnectBackoff / idleMs / nickname / fetchProfile`），测试全用注入 mock。
- 发送目标：`send(text, target?)` 的目标取 `normalizeSendTarget(target) || this._target`（`target` 形状 `{ kind, roomId, chatroomId | chatRoomId }`，缺 `roomId` / `chatroomId` 视为无效）；`lt.chat.send` 每次从当前房间派生 `{ kind, roomId, chatroomId }` 传入，因此 IM 桥尚未建连 / 连接中 / 已降级 / 重启恢复后 `_target` 为空也能走 HTTP 兜底；仅当既无入参目标也无 `_target` 时才抛 `ELT_IM_NOT_CONNECTED`。SDK 发送仅在「已连接且连接目标与本次发送目标完全一致」时尝试，否则直接走 HTTP。`im=false` 最先判定并返回 `ELT_IM_DISABLED`（不发任何请求）。`connect()` 在第一次 `await`（拉凭证 / 预检）之前同步写入 `_target`，后续失败进入 `fallback` 时保留 `_target`，`close()` 才清空。`resumePersisted` 双人分支恢复后也会调用 `_startImForRoom()` 建桥。
- 凭证：`POST /api/middle/im/token-and-chatroom-addr/get { bizName:'music_listenTogether', roomId: String(chatroomId), appType:'6' }`（eapi）→ `{ uid, accId, token, addr[] }`。**只存内存**（`_creds`），不进 `status()` / 日志 / 快照 / SSE / 落盘；`close()`（离房 / 失效 / 切房）或连接过期即清空；错误消息只带 `code`，不拼接凭证。
- 地址：优先用接口返回的 `addr[]`，连接前对地址做 TLS 预检（`probeTlsAddr`，4s 超时、并行探测任一可达即通过）；`addr[]` 为空或全部不可达时，回退拉 LBS `https://lbs.netease.im/lbs/webconf.jsp?appkey=3a6a3e48f6854dfa4e4464f3bdaec3b4`（取 `common.link` / `link.default`，过滤非法项、去重、`chatwl*` 优先）再预检，可达则改用 LBS 地址（重连同样走该回退）。两处候选都不可达 → 不调用 `Chatroom.getInstance`，直接标记 `ELT_IM_UNREACHABLE` 进入降级；完全没有候选（凭证 `addr[]` 为空且 LBS 失败）则把空地址交给 SDK 自行解析。
- SDK 懒加载：`try { delete globalThis.navigator } catch {}` 后 `require('@yxim/nim-web-sdk/dist/SDK/NIM_Web_Chatroom_nodejs.js')`（`require.resolve(..., { paths:[appRoot] })`，optionalDependencies 安装）；缺失 / 加载失败 → `available:false`、`ELT_IM_SDK` 降级 HTTP，不抛到业务。
- 连接：`Chatroom.getInstance({ appKey, account: accId, token, chatroomId, chatroomNick, chatroomAvatar:' ', chatroomAddresses, autoconnect:false, secure:true, onconnect / ondisconnect / onerror / onkicked / onmsgs })`；连接超时 15s（`ELT_IM_CONNECT`）；断开 / 被踢后 1s→2s→5s→10s→30s→60s 退避重连；**首次 `connect()` 失败进入 `fallback` 后也按同一退避自动重试（重取凭证 / 重载 SDK / 重选可达地址，失败保持 `fallback` 并递增 `reconnectAttempt`，连上即恢复 `connected/sdk`；切房 / `close()` 后由 `_generation` 作废旧重试；多人房历史轮询遇 `ELT_EXPIRED/ELT_LOGIN` 停重试）**；空闲 30s 自动断开；`connect()` 带代际号，切房 / 关闭后旧连接的回调一律作废。`onconnect` 前 SDK 就抛错（如 TLS reset 无 `onerror`）由 `uncaughtException` 监听归类为 `ELT_IM_CONNECT` / `ELT_IM_UNREACHABLE`。
- 降级（`mode: 'http'`，`state: 'fallback'`）：发送用 `POST /api/middle/im/chatroom/send`（eapi：`{ chatroomId, msgType:0, clientExt: JSON.stringify({ bizType:'listenTogether', ltType: 'MULTI_MATCH_SONG'|'FRIEND', roomId }), msgBody: JSON.stringify({ msg: text, msgType: 0 }) }`，`ltType` 按房间类型）；多人房另起 `msg/history` 轮询（默认 3s）补消息，双人房没有 HTTP 历史通道只靠 IM 缓冲；轮询遇到 `ELT_EXPIRED / ELT_LOGIN` 置 `_historyHalted` 停止重排。
- `status()` 返回：`{ enabled, available, state: 'idle'|'disabled'|'connecting'|'connected'|'reconnecting'|'fallback', mode: 'idle'|'sdk'|'http', connected, fallback, reconnectAttempt, lastError, lastConnectedAt, lastMessageAt, lastSendAt, kind, at }`（无任何凭证字段）。

### 12.2 消息归一（`normalizeImMessage` / `normalizeHistoryRecord`）

- 文本：`msg_type_ === 0`（或 `msgType === 0`）；发送者 `from_id_`（或 `fromUserId / sendUid`）；昵称 `from_nick_ || serverExt.nickname`；时间 `timetag_`；`msgId` 取 `idServer / msgId / client_msg_id_`。
- **SDK 高阶消息（真实 `onmsgs` 实收，2026-12-19 双账号验证）**：`{ chatroomId, idClient, from, fromNick, fromAvatar, fromClientType, time, type:'text'|'notification'|'custom', text, attach?, custom?, flow:'in'|'out' }`——`type:'text'` 取 `text` + `from/fromNick/time/idClient`；`notification`（成员进出通知，`attach.type` 为 `memberEnter` 等）丢弃；`custom` 消息的 `custom/attach/content` 仍是 JSON 字符串/对象，复用 30005/20000 递归解析。SDK `sendText` 只投递给其他在线成员（不回显自己，本机靠 `chatSend` 本地回显）；HTTP `chatroom/send` 同时投递给对端和发送者自己的 SDK 连接（`flow:'out'`、`fromClientType:'Server'`）。
- 多人房 `msg/history` 真实记录（`parseHistoryResponse` → `normalizeHistoryRecord`）：外层 `{ code, data:{ records[], page:{ cursor, more, size }, ... }, message }`；`records[i]` 顶层为 `sendUid`（发送者 uid）、`nickname`、`avatarUrl`、`sendTime`（毫秒时间戳）、`msgType`（0 文本 / 1 互动 / 2 推歌 / 3 通用通知）、`msgId` / `clientMsgId`，正文在 `imChatRoomMsgBody`：`text`（文字）、`mainStateText`、`msgRichText.contentTextList[].text`（富文本分段拼接）、`emoji{ emojiName | name }`（无文字时降级 `[名称]`），也兼容 `msgBody` 嵌套。只保留 `msgType === 0` 且文本非空的记录；`sendUid/nickname/sendTime/msgId/clientMsgId/text` 以扁平记录字段为准、可回退到 `msgBody` 内同名字段。分页：`cursor` 取 `data.cursor / data.nextCursor / page.cursor`，`hasMore` 取 `data.hasMore / data.more / page.more`（扁平字段优先于 `page`）。兼容旧 IM 原始结构（`imChatRoomMsgBody` 为云信原始消息体走 `normalizeImMessage`）与 `{ fromUserId, fromNick, content, time }` 扁平结构。**未实现**：`onlyCanSeeUserIds` 可见性过滤与其他房间消息过滤（留作后续，见 §12.6）。
- 自定义消息：`serverExt.type === 30005` → `{ kind:'members', onlineUserInfos?, onlineNums?, version?, currentSongBizId?, nextSongBizId? }` → `ListenTogether._applyImMembers` 刷新多人成员/在线数/当前/下一首 `songBizId` 并广播 `state`。
- 20000 信封：`custom` JSON（`content` 可能是 JSON 字符串）递归（深度≤6）找 `commandType` → `{ kind:'play-event', commandType, ... }` → `lt` 以 `play-event` 事件透传。
- 未知类型 / 空内容丢弃。聊天缓冲去重键 `(sendUid, sendTime, text)`（`_pushChat / _mergeChat`，上限 200 条）。

### 12.3 聊天接口（`lt.chat.history / lt.chat.send / lt.im.status`）

- `lt.chat.send { text }`：闸门顺序 `enabled=false → ELT_DISABLED` → `im === false → ELT_IM_DISABLED` → 未进房 / 已过期 `ELT_NO_ROOM / ELT_EXPIRED`；文本 ≤ 100 UTF-16 单位（超长 `ELT_CHAT_TOO_LONG`，空 `EINVAL`）；发送目标由当前房间派生 `{ kind, roomId, chatroomId }` 传给 `im.send(text, target)`——SDK 已连且目标一致时优先 SDK `sendText`，否则 / 失败自动降级 HTTP `chatroom/send`（返回 `data.fallback:true` + `via:'http'`）。**SDK 发送必须带官方同款业务扩展 `custom`**（`buildChatExt()` 生成：`{ serverExt:{gender,avatarUrl,nickname,msgId,userId}, appName:'music', clientExt:{bizType:'listenTogether', ltType:'FRIEND'|'MULTI_MATCH_SONG', roomId, clientMsgId } }`，作为 `sendText({ text, custom })` 的 `custom` 字段；否则消息虽进聊天室，对端官方 App 聊天面板会过滤掉不显示），发送前用 `user_detail` 取本人真实昵称 / 头像 / 性别（`_ensureProfile` 缓存，失败回退默认昵称与空头像），同时作为建连时的 `chatroomNick / chatroomAvatar`。成功把本机消息（`own:true`）压入缓冲并广播 `chat` 事件，返回 `{ ok:true, data:{ text, via:'sdk'|'http', at, fallback? } }`。HTTP 发送错误码映射：`405 → ELT_CHAT_RATE`（过频）、`407 → ELT_CHAT_BLOCKED`（内容被拦）、`404 / 488 → ELT_CHAT_ROOM_GONE`、`301 / 302 → ELT_LOGIN`、其余 `ELT_IM`。`resumePersisted` 恢复双人房后调用 `_startImForRoom()`，`_target` 在 `connect()` 首次 `await` 前同步就绪，重启后无需重新建房即可发消息。
- `lt.chat.history { limit?, cursor? }`：闸门顺序 `enabled=false → ELT_DISABLED` → `im === false → ELT_IM_DISABLED` → 未进房 `ELT_NO_ROOM`；多人房走 `POST /api/listen/together/multi/match/msg/history { roomId, direction: 0, page: JSON.stringify({ size, cursor }) }`（eapi，`limit` 夹 1~50）→ 按真实记录形状解析 `data.records`（见 §12.2，只收 `msgType===0` 文本，倒序统一按 `sendTime` 升序），`cursor / hasMore` 读 `data.page.cursor / data.page.more`，返回 `{ ok:true, data:{ messages, cursor, hasMore, source:'http', supported:true } }`，并合并去重进本机缓冲；非致命失败返回 `{ ok:false, code, data:{ messages: 本机缓冲, cursor:'', hasMore:false, source:'im-buffer', supported:false } }`（`ELT_EXPIRED / ELT_LOGIN` 同时收敛房间失效）；双人房不发 HTTP，直接返回 IM 缓冲（`source:'im-buffer', supported:false`）。消息视图：`{ kind:'text', id, sendUid, nickname, text, sendTime, own }`。
- `lt.im.status`：返回 IM 桥 `status()`（无实例时返回非敏感骨架：`enabled / available:false / state: enabled?'idle':'disabled' / mode:'idle' / connected:false / ...`）。

### 12.4 私信文本邀请（`lt.invite.send / lt.invite.contacts`）

- `lt.invite.send { uid }`：闸门顺序 `enabled=false → ELT_DISABLED` → `uid` 必须纯数字（否则 `EINVAL`）→ 未进房 `ELT_NO_ROOM` → 多人房缺 `inviterId` → `ELT_NO_INVITE`；链接：多人房 `https://st.music.163.com/listen-together/multishare/index.html?roomId=…&inviterUid=…&isFLT=false`，双人房 `https://st.music.163.com/listen-together/share/?songId=…&roomId=…&inviterId=…`；经 `netease.call('send_text', { user_ids: uid, msg: '来和我一起听歌吧：' + link })` 发送（**只发文本链接，不发邀请卡**）；上游 `code !== 200`：`301 / 302 → ELT_LOGIN`，其余 `ELT_API`；成功 `{ ok:true, data:{ uid, message, link, kind } }`。
- `lt.invite.contacts`：`enabled=false → ELT_DISABLED`（在查登录态、调 `msg_private` 之前返回，不发任何上游请求）；`msg_private { offset:0, limit:20 }` 取最近联系人（跳过自己、去重、最多 10 个），只返回 `{ contacts:[{ uid, nickname }], count }`，不返回私信内容。`lt.invite.contacts` / `lt.invites.scan` 的上游异常统一经 `safeErrText` 转文案：字符串取非空内容，对象取 `message / msg / code`，都没有回退「未知错误」（绝不出现 `undefined`）。

### 12.5 前端（`public/app.js` / `index.html` / `style.css`）

- 设置页「设置 → 一起听」新增开关：`listenTogether.im`（IM 长连接聊天桥）、`listenTogether.multi`（多人房）。
- 多人邀请条目解除「开发中」门控：点即调用 `lt.joinMulti` 进多人房；新增「创建多人房」按钮（`lt.multi.create`）。
- `#ltRoom` 房间面板：`#ltKind` 显示房间类型（双人房 / 多人房）；多人房区块显示当前播放 / 待播列表 / 已播列表，操作按钮 推歌（`operate:1`，用本机当前网易云歌）/ 切歌（4）/ 移除（7）/ 点赞（3）等；「邀请好友」区输入对方 uid 或选择最近联系人 → `lt.invite.send`。
- 聊天区（双人房与多人房都显示）：连接状态 `#ltChatStatus`、消息列表 `#ltChatList`、输入框 `#ltChatInput`（maxlength=100）、发送按钮 `#ltChatSend`；全部 `createElement / textContent` 渲染；消息以 SSE `chat` 事件为唯一渲染来源（本机发送成功也经 SSE 回显），发送失败保留草稿；连接状态来自 SSE `chat-status`。
- SSE `/api/listen-together/events`：首帧仍为 `event: state`（契约兼容），其后追加命名事件 `chat` / `chat-status` / `im-status` / `multi-state`。

### 12.6 第二轮真实探针结论（2026-12-19，用户授权；凭证零输出，房间用后即退，data 已恢复）

- **多人房写操作 checkToken 被接受**：`getCheckToken()` 拿到 32 位 token 后，`multi/room/create`（`{type:1, songId, groupIds:'[]', inviteUids:'[]', checkToken}`）→ `code:200, data.success:true`；`multi/match/status/get {}` → `code:200, data.status:'RECONNECT_SUCCESS'` 且带完整 `multiLtRoomSnapshot`；`multi/match/exit {roomId, exitType:'NORMAL_END', checkToken}` → `code:200, data:{success:true, ...}`。**结论：写操作请求体带动态 checkToken 可行，`room/create` 返回快照形状与实现一致。影响：`MultiRoomClient` 写操作统一经 `getCheckToken()` 注入请求体 `checkToken`；`create/exit` 用 `data.success` 判成功，`status` 用 `multiLtRoomSnapshot` 判 `active`。**
- **`multi/match/wait/song/list {roomId}`（裸参）返回 `code:400`**：待播/已播列表接口参数形状未知。**影响：`multiQueue` 失败不抛错，降级用状态快照 `playingSong / nextSongs / waitSongCount`（`source:'snapshot'` + `warnings`）；`lt.multi.queue` 仍可用。**
- **双人房 HTTP 发送被接受**：`POST /api/middle/im/chatroom/send`（`ltType:'FRIEND'`，`msgBody: JSON.stringify({msg, msgType:0})`）→ `code:200, data:{result:true, biz:{bizCallbackExt:'null'}}`。**影响：HTTP 发送作为 IM 不可用时的降级链路；`defaultHttpSend` 以 `code===200 && data.result !== false` 判成功。**
- **IM SDK 连接在本机未成功**：`Chatroom.getInstance` 能返回实例，但到 `wss://link*.yunxinfw.com:443` 的 TLS 握手被重置（SDK 未触发 `onerror`，只抛出未捕获异常），24s 内 `connected=false`。**影响：`lib/listen-together-im.js` 连接前做 TLS 预检（不可达直接 `ELT_IM_UNREACHABLE`，不调用 `getInstance`），连接期间挂 `uncaughtException` 归类，超时 15s 判 `ELT_IM_CONNECT`，随后进入 `fallback`（HTTP 发送 + 多人房历史轮询）。**
- **2026-12-19 补测（LBS 回退修正）**：凭证接口 `token-and-chatroom-addr/get` 返回的 `addr[]` 为 `link2-20.yunxinfw.com:443` / `link2-22.yunxinfw.com:9092` / `link16-bgp.yunxinfw.com:9092` / `link2-19.yunxinfw.com:9092`，本机对这些地址的 TLS 全部 `ECONNRESET`；而 LBS 公开配置返回的 `chatwl02.yunxinfw.com:443` / `chatwl01.yunxinfw.com:443` / `weblink*.yunxinfw.com:443` / `weblink-bgp.netease.im:443` 均能正常 TLS 握手（证书校验通过），且 `Chatroom.getInstance` 传入这些地址可 `onconnect` 成功。**修法：`connect` / 重连统一走 `_resolveAddrs`——凭证地址预检失败或为空时回退 LBS 地址并预检，可达则用 LBS 地址建连（日志记一条 info），两处都不可达才 `ELT_IM_UNREACHABLE` 降级。**
- **2026-12-19 合并验收修复轮探针（P2，隔离根 `NETEASE_APP_ROOT` + 临时复制 `data/config.json` / `data/accounts.json`，凭证零输出，房间用后即退）**：
  - `multi/room/create` 快照键：`chatRoomId, creatorId, currentSongBizId, firstUserId, nextSongBizId, nextSongs, nextText, onlineNums, onlineUserInfos, permission, playStartTime, playVersion, playedTime, playingSong, playingSongZanCnt, roomBizType, roomClosed, roomCreateTime, roomId, roomStatus, roomType, songDuration, userVersion, waitSongCount`（`roomId` 为 46 位字母数字串，`chatRoomId` 为 11 位数字串）。
  - `msg/history` 外层真实结构：顶层键 `code / data / message`；`data` 键 `artistAlreadySpeak, artistAvatarUrl, artistGroupOrpheus, artistTag, msgEntryTitle, msgEntryType, msgPageTitle, pinnedMessage, records`；分页在 `data.page = { cursor: string, more: boolean, size: null }`。本轮探针里 `records` 为空数组（见下条）。
  - `chatroom/send` 在 `room/create` 后立即调用（未先心跳）上游返回 HTTP 400（经 NCMAPI 包装为 `{ status:502, body:{ code:502, msg:'Request failed with status code 400' } }`），故本轮探针未能实测到成功发送后的 `records[i]`；原因未确认（推测与建房后房间状态 / 心跳时序有关；上一轮 E4 在 App / 完整会话下 `chatroom/send` 成功）。真实请求 6 + 7 = 13 次，超出 ≤12 预算 1 次后已停止探测。
  - `records[i]` 形状依据两个独立可用的第三方实现（Ianarua 聊天实现、folium 多人房整理文档）确认：顶层 `sendUid / nickname / avatarUrl / sendTime / msgType / msgId / clientMsgId`，正文在 `imChatRoomMsgBody`（`text` / `mainStateText` / `msgRichText.contentTextList[].text` / `emoji`）；`msgType` 0 普通文本、1 互动、2 推歌、3 通用通知。`normalizeHistoryRecord` 已按此实现并用脱敏占位 fixture 做单测；**尚未在本机真实成功发送后的 `records[i]` 上直接复核**（待测试工程师双账号验收时确认）。
  - 未确认 / 未实现：`onlyCanSeeUserIds` 可见性过滤与跨房间记录过滤尚未实现（真实 `records` 里可能混入不可见 / 其他房间消息，前端展示需关注）；聊天发送 `chatroom/send` 建房后立即调用的 HTTP 400 触发条件未知（等待心跳后再发可能规避）。
  - **双人房聊天消息官方端可见性（2026-12-19 第三轮探针，用户实测「能看到AB」）**：官方 HTTP `chatroom/send` 落库消息带 `custom = { serverExt:{gender,avatarUrl,nickname,msgId:数字,userId:数字}, appName:'music', clientExt:{bizType:'listenTogether', ltType, roomId, ...}, clientInfo, msgTag }`；官方 App 只渲染带 `appName:'music'` + `clientExt.bizType:'listenTogether'` 的聊天室消息。SDK `sendText` 不带 `custom` 时对端 SDK 能收到、官方 App 聊天面板看不到；补上 `custom = buildChatExt(...)`（A=HTTP 发送 / B=SDK 带 custom 发送，用户两端均可见）后修复；纯文本 C 仍不可见。`getHistoryMsgs` 对双人房返回 0 条（无历史）。节点连接：凭证地址 `link*.yunxinfw.com:9092` TLS 预检能过但 SDK 连接 `ECONNRESET`，可达的是 LBS 的 `chatwl02/weblink*.yunxinfw.com:443` 与 `weblink-bgp.netease.im:443`（`_resolveAddrs` 已覆盖）。
- **待人工 / 官方 App 验证**：① 官方 App 是否跟随本客户端上报的暂停 / 继续 / 切歌 / 拖进度；② 官方端房间聊天 UI 可见性（第三轮已由用户实测 SDK 带 custom 可见）；③ 多人房邀请经官方 App 接受时 `multi/match/ack` 返回 `code=400 暂时无法使用一起听功能` 的真实原因（2026-12-19 双账号探针：A/B 均可各自建房、落地页 `AVAILABLE`，但双向 ack 均 400）。
- **2026-12-19 双账号（真实账号 A/B）实测清单结果（用户授权、隔离根 `NETEASE_APP_ROOT`、凭证零输出、房间用后即退）**：
  - **双人房同步**：A `room/create` → B `room/check` `joinable:true` → B `accept` 成功，双方 `status` 都显示 2 名成员；A/B 心跳 200。**重要前提**：房间尚未有任何 `sync/list/command/report` 时，`sync/playlist/get` 对双方都返回 `{}`（GOTO/PAUSE/SEEK/PLAY 上报虽 `result:true` 也看不到）；先 `sync/list/command/report REPLACE` 后，`data` 返回 `{ playCommand, playlist, resourceType }`，双方都能看到最新指令（A GOTO / B PAUSE 等）及 `userId`、`serverSeq`（epoch 毫秒时间戳）、`clientSeq`、`progress`、`playStatus`；`playCommand` 会回显给双方（含发送者自己），本机靠既有指纹/回显过滤忽略自身。⇒ 切歌/暂停/进度同步在协议层生效，官方 App 跟随仍需人工复核。
  - **多人房列表接口**：`wait/song/list` 与 `played/song/list` 真实参数为 `{ roomId, page: JSON.stringify({ size: 20, cursor: '' }) }`（played 另带 `sort: 2`），返回 `code:200, data:{ roomTagList, songLists[], version, page:{ size, cursor, more } }`；旧 `{ roomId, cursor, size }` / 裸参返回 400。`songLists[i]` 形状：`{ songInfo:{ resourceId, resourceType, bizId, title, artistName[数组], coverUrl, upCnt, zanCnt, redAndCollectCnt, uped }, rcmdUid, userSubjectId, nickname, rcmdType, status, uped, liked, playing, playEnd, addTime, selfRcmd }`（playing+next 一起列出，`waitSongCount` 含当前曲）。已修 `MultiRoomClient._songList` 请求体与 `parseSongList` 对 `page.{cursor,more}`、`songInfo.resourceId/bizId/artistName[]` 的解析。
  - **多人房 `song/operate` 失败语义**：返回 `code:200` + `data.{ result, failedMsg, failedCode, roomSongInfo, userRelationId, operateSongId, operateSongBizId, nextAddSongDuration, successNoToast }`，拒绝信息字段是 **`failedMsg`**（非 `failedMessage`）。实测：`SWITCH(4)` 用下一首的 songId/bizId → `failedCode=10006, failedMsg="切换的是已播完的歌曲"`；用**当前播放曲**的 songId/bizId → `failedCode=0, result:true, failedMsg="有足够多的人不想听，切歌成功！"`；`TOP(2)` 不存在 bizId → `10009 "歌曲已经不在待播列表中啦"`；`REMOVE(7)` 非自己推荐 → `10017 "抱歉，只能删除自己添加的歌曲哦～"`；`REMOVE(7)` 自己刚推的歌 → `failedCode=0, result:true`；`LIKE(3)` 错 bizId 仍返回 `failedCode=0, result:true, failedMsg="你觉得这首歌很好听！"`（该操作上游不校验 bizId）；`ADD(1)` 有效歌 → `failedCode=0, result:true, failedMsg="推荐成功，加入播放列表"`，随后状态 `waitSongCount+1` 且新歌排在 `nextSongs[0]`（bizId 取 `operateSongBizId`）。
  - **多人房 `create`/`status` 权限**：`data.multiRoomPermission = { addSong:true, switchSong:true, topSong:true, specialOperate:false }` 位于 `data` 顶层（非快照内）；已在 create/join/status 回填 `snapshot.permission`。
  - **多人房聊天**：先 `heartbeat` 再 `chatroom/send`（`ltType:'MULTI_MATCH_SONG'`）→ `code:200, data.result:true, biz.bizCallbackExt.{ userId, nickname, avatarUrl, gender, msgId }`；`msg/history` 返回 `data.{ artistGroupOrpheus, records[], page:{ size, cursor, more }, ... }`，`page.cursor` 为时间戳串；单条 record 顶层字段含 `sendUid, nickname, avatarUrl, sendTime, msgType, msgId, imChatRoomMsgBody, onlyCanSeeUserIds, targetUids, roomId, resourceInfo, clientExt, serverExt, bizType, ltType, interactType, subType...`；`msgType 0` 为文本（自测文本可在历史中找回）、`1` 互动、`2` 推歌卡片（带 `resourceInfo`）；`onlyCanSeeUserIds` 字段存在（本轮为 `null`），可见性过滤仍未实现。
  - **双人房 IM SDK 实测**：A/B 两端 `ListenTogetherIM.connect` 均经 LBS 回退 `chatwl*` 成功（`connected/sdk`，约 2.3s）；`sendText` 互发文本：对方 SDK `onmsgs` 收到 `type:'text', flow:'in', from/fromNick/time/text`，发送者自身 SDK 不回显；HTTP `chatroom/send`（A 身份）同时投递给 B 的 SDK（`flow:'in'`）与 A 自己的 SDK（`flow:'out', fromClientType:'Server'`）。**原 `normalizeImMessage` 只认云信原始 `msg_type_/msg_body_` 形状导致真实 SDK 文本全部落 unknown；已按高阶形状修正并补单测**。`flow` 自己发送的 HTTP 回显与本地 `chatSend` 回显可能重复（按 `(sendUid,sendTime,text)` 键暂未合并，后续可留意）。
  - **私信结构**：`msg_private` 返回 `{ msgs[], code, more, newMsgCount }`，`msgs[i]` 形状 `{ user:{ id, fromUserId, toUserId, msgCount, newMsgCount, lastMsgTime, lastMsg }, fromUser, toUser, noticeAccountFlag, noticeAccount, lastMsg, lastMsgTime, newMsgCount, lastMsgUserId, msgSenderType, lastMsgId }`；`msg_private_history` 返回 `{ code, isArtist, isSubed, hint, more, msgs[] }`，`msgs[i]` 顶层 `{ fromUser, toUser, realFromUser, msg, tipsInfo, refPrivateMsgData, id, time, batchId }`，`msg` 是 JSON 字符串（文本 `{ msg, type:6, title }`；邀请卡 `type:23` 见 §4.3，字段 `generalMsg.nativeUrl` 嵌套 `orpheus://open?url1=…` 两层后才是 `orpheus://nm/multiListenTogether/joinRoom?roomId=…&inviterId=…`；外层还有 `st.music.163.com/app-upgrade/index/index.html` 的 `url2` 噪声）。**原 `parseDeep` 不认 `open` 包装层导致真实邀请卡提取为 0；已实现多层解包 + 单测，并用真实 B→A 历史验证可提取 `{ kind:'multi', roomId:46位, inviterUid:发送者, source:'deep' }`，自己发的消息仍被跳过**。真实双人 `type:23` 样本未在本次历史中找到（仅有文本链 + 多人卡），字段边界仍按深链结构兼容处理。
  - **多人房双账号加入受阻**：A/B 各自 `multi/room/create` 均成功、`landing/info/get` 显示 `roomStatus:'AVAILABLE'`、`inviteUids:[B]` 也尝试过；但 A 房 B `ack` 与 B 房 A `ack` 双方向均返回 `code:400, msg:"暂时无法使用一起听功能"`（`data/failData/debugInfo` 为空，`inviterUid` 用 A/B 对方或 `'0'` 都一样）。⇒ 多人房「对方可见性 / 双账号切歌退房」需改用官方 App 邀请流程或确认该错误的上游条件。

## 13. 本机播放推送给对端（2026-12-19 落地）

- **要解决的问题**：双人房进房后若从未上报过 `sync/list/command/report`，`sync/playlist/get` 对双方都返回 `{}`（§12.6 双账号实测）；此时即使 `play/command/report` 返回 `result:true`，对端也看不到切歌 / 播放状态。原先只有本机播放变化时 `_onPreviewState` 上报指令，队列变化时 `onQueueChange` 上报列表，进房 / 恢复 / 首次播放都没有主动建立列表上下文，导致「推给对面」看似成功却无效。
- **自动补报初始列表（`_reportInitialList`）**：`lib/listen-together.js` 在进房（`_enter`）、重启恢复（`resumePersisted`）、首次本机播放网易云歌曲（`_onPreviewState`）时各触发一次 `REPLACE` 初始列表上报——队列为空时用当前网易云 `songId` 兜底（无歌则跳过，等下次播放再试）。一次进房默认只自动尝试一次（失败记 `initialListError`，不每 500ms 无限重试）；`version` 与 `onQueueChange` 共用同一序列；与 `onQueueChange` 共用 `reportList`（同一 version 序列），不重复 baseline。仅在 `enabled && autoReport` 时自动触发。
- **手动推送（`lt.push` / `POST /api/listen-together/push` / WebUI 按钮）**：`pushLocalPlayback()` 把本机当前播放一次性推给对端——先用 `force=true` 强制补报 `REPLACE` 列表（即使 `autoReport=false` 也能手动推），再上报 `GOTO`（带 `progress` 与 `playStatus`），最后补一次心跳。入参 `songId / progress / playStatus` 留空取本机当前播放；调用链：`ops lt.push` → `pushLocalPlayback` → `reportList` + `_reportPlay`。状态经 `state` 快照的 `initialListReported / initialListAt / initialListError / lastPushAt / lastPushSongId` 观测。
- **能力边界**：只支持双人房 + 网易云数字 id 歌曲（多人房用 `lt.multi.operate add`；B 站 / 汽水 / 第三方本地曲无网易云 id → `ELT_NOT_NETEASE`；下载库 / 试听缓存里的网易云歌曲 id 为数字即可推送）。协议层只保证指令与列表已上报到房间，**对端官方 App 是否真正跟随仍受 App 版本与权限影响，需人工复核**（§12.6 遗留项）。
- **WebUI / CLI**：双人房房间面板显示「推送本地播放」按钮（`public/index.html` 的 `ltPushRow` / `public/app.js` 的 `ltPush()`，多人房隐藏）；CLI `/lt push`（别名「推送」「推给对面」）支持 `--songId / --progress / --playStatus`。
- **测试**：`tests/unit/listen-together.test.js` 覆盖进房 / 恢复 / 首次播放的初始列表补报、手动推送强制 `REPLACE` + `GOTO`、无房间 / 多人房 / 非网易云 / `enabled=false` 错误码；`tests/unit/cli-listen-together.test.js` 覆盖 `/lt push` 解析与渲染；`tests/contract/api.test.js` 覆盖 `POST /api/listen-together/push` 契约与快照新字段。

### 13.1 对端不跟随 / 播别的歌：根因与修法（2026-12-19 追加）

- **现象**：本机试听切歌后对端（官方 App）不跟着切，反而播与本地不同的歌（如本机播 A，对端仍播自己的歌或房间列表里另一首）；队列变化（加歌）后对端又跳到列表里的别的歌。
- **根因**：
  1. **GOTO 目标不在房间列表**：自动上报只在 `_onPreviewState` 发 `play/command/report`，房间列表只在进房 / 首次播放 / 队列变化时上报；`/play` 试听的歌没入队就不在列表里。官方端只认列表里的歌，对不在列表里的 `GOTO` 直接忽略（或按旧列表播别的歌）。
  2. **列表上报缺锚点 / 模式 / 多方版本**：`sync/list/command/report` 走 NCM 模块 `listentogether_sync_list_command`，`anchorSongId` 恒为 `''`、`anchorPosition` 恒为 `-1`、`playMode` 未转发、`version` 只有 `[{自己, version}]`。官方端收到 REPLACE 后只能按 `displayList[0]` / `randomList[0]` 定位当前曲，列表一变就切到别的歌；只带自己版本时对端列表也可能不更新（社区实现均上报真实锚点并带回多方版本）。
  3. **房主没补推**：官方端约定房主检测到好友加入时发一次同曲 `GOTO` 让好友跟上当前歌曲与位置；原实现只在成员列表里更新 UI，没有补推，好友进来后按自己的歌 / 列表首项播。
  4. **业务拒绝被当成功**：上游 `code=200` 但 `data.result=false`（列表没写进房间 / 指令被拒）时原实现只看 `code`，照样标记初始列表就绪 / 推送成功。
- **修法**：
  - **完整 `playlistParam`（raw eapi）**：`reportList` 直接 `callRaw('/api/listen/together/sync/list/command/report')`，提交 `{ commandType, version（多方：自己递增、其他成员从 sync/playlist/get 原样带回）, anchorSongId, anchorPosition, randomList, displayList, playMode, clientSeq }`；无 `callRaw` 的旧注入仍退回 NCM 模块。
  - **当前曲锚定在首位**：`_roomListPlan` 把当前播放曲转到 `displayList` 首位并设 `anchorSongId=当前曲 / anchorPosition=0`；不在队列里时补到最前；shuffle 模式 `randomList` 首位同为当前曲，同一组 id 用 `_shuffleCache` 保持稳定顺序；`playMode` 映射 `RANDOM / ORDER_LOOP`。
  - **先补列表再 GOTO**：`_onPreviewState` 切歌时若 `_roomListNeedsSync`（房间无列表 / 列表不含当前曲 / 播放模式不一致）为真，先 `reportList('REPLACE')` 成功后再发 `GOTO`（`formerSongId` 为上一首，无上一首时用当前曲）；已在列表里则只发 `GOTO`。
  - **房主补推**：`_noteMembersJoined`（成员刷新）与 `_notePeerSeen`（轮询到对方只报 `PROGRESS`）触发 250ms 防抖的 `_pushHostState('peer-join' | 'peer-seen')` = 强制 REPLACE（含当前曲并锚定）+ 同曲 GOTO（`formerSongId === targetSongId`）+ 心跳；仅房主 / 双人房 / `enabled && autoReport` / 本机在播网易云歌曲；自动补推不写 `lastPushAt / lastPushSongId`。手动推送 `pushLocalPlayback` 复用同一通道（`reason='manual'`）。
  - **业务拒绝**：`_reportPlay` / `reportList` 把 `data.result === false`（或 `data.success === false`）判为失败返回，不标记初始列表就绪；`_poll` 解析 `sync/playlist/get` 的 `playlist`（`displayList.result / randomList / playMode / version`），空列表且 `replace=false` 不覆盖已知列表。
- **测试**：`tests/unit/listen-together.test.js` 新增 raw 载荷 / 业务拒绝 / 已在列表只发 GOTO / 新成员补推 / 推送含队列外当前曲 / `parseRoomPlaylist` 等 7 条用例（共 77 条）。

### 13.2 同步慢 / 对面切不了歌 / 同步对面歌单并预缓存（2026-12-19 第三轮）

- **现象**：① 两边同步太慢——日志 `11:58:40 跟随 PAUSE @6s`、`11:59:08 跟随 PAUSE @102s`、`11:59:10 跟随 PLAY @103s`，对方暂停 / 续播后本机要等数秒到几十秒才跟随；② 对面（官方 App）切歌本机不跟随（`data/listen-together.json` 里 `lastAppliedSig` 出现 `NEXT|16431880|0|PLAY` 但 `_applyRemote` 只认 `GOTO/PLAY/PAUSE/SEEK/PROGRESS`，直接把 `NEXT` 丢了）；③ 本机没有把房间（对面）播放列表同步到本机队列并提前缓存歌曲的能力。
- **同步提速（修法）**：
  - 默认轮询间隔 `pollMs` 2000 → **1000**（`lib/config.js`、`_pollMs()` 兜底、`data/config.json`）；`progressMs` 15000 → **5000**（`PROGRESS_DEFAULT_MS`、`lib/config.js`、`data/config.json`）。
  - IM 聊天室的 20000 播放事件（带 `serverSeq`）直接 `_onImPlayEvent` → `_applyRemote`，实时跟随，不等轮询；无 `serverSeq` 的事件仍交给轮询按指纹去重，避免 IM 与轮询两条通道重复执行。
  - `PROGRESS` 从「只记录」改为「纠偏」：同曲时对方在播本机暂停 → `seek` + `resume`；对方暂停本机在播 → `pause`；都在播且进度差 > `PROGRESS_DRIFT_MS`（8000ms）→ `seek` 对齐；不同曲不切歌（对方续播只发 PROGRESS 时也能跟上）。
  - 跟随远端切歌后若目标曲在本机队列里，`_playRemoteSong` 调 `queue.focus(index)` 对齐队列指针（不重新起播），之后 `/next` `/prev` 接得顺。
- **对面切歌（修法）**：`REMOTE_TYPES` 增加 `NEXT` / `PREVIOUS`，别名 `{ PLAYING:'PLAY', PREV:'PREVIOUS', SKIP_NEXT:'NEXT', SKIP_PREVIOUS:'PREVIOUS' }`；`_resolveRemoteSwitchTarget(commandType, targetSongId, fromSongId)`——指令自带数字 `targetSongId` 优先，否则在房间 `displayList`（空则本机队列）按当前曲找下一首 / 上一首（首尾环绕），找不到只 warn 返回 false；`NEXT` / `PREVIOUS` 从头播放（`effProgress = 0`，忽略指令里的 progress）。
- **同步对面歌单并预缓存（新增）**：
  - `ListenTogether.syncRoomPlaylist(params)`：校验（无房 `ELT_NO_ROOM` / 失效 `ELT_EXPIRED` / 关闭 `ELT_DISABLED` / 多人房 `ELT_MULTI_UNSUPPORTED` / 无队列 `ELT_NO_QUEUE`）→ `listentogether_sync_playlist_get` 读 `playlist`（`parseRoomPlaylist` 宽松解析并合并进 `roomPlaylist`，去重）→ 空列表 `ELT_EMPTY_PLAYLIST` → `netease.songDetail(ids)` 回填歌曲（全查不到 `ELT_API`；等待期间换房 `ELT_STALE`）→ 按房间 `playMode` 映射本机队列模式（`RANDOM → shuffle`，其余 `sequence`）重建队列（`queue.clear()` + `queue.add(songs,{dedupe:true})`，必要时 `setMode`），当前播放曲在列表里则 `focus` 到它否则 `0`，刷新队列上报基线（`_syncQueueBaseline`，避免 change 事件把同一份列表再 REPLACE 回房间）。
  - 预缓存：默认开启（`params.precache !== false`，`limit` 限制前 N 首），后台调用 `preview.precacheSongs(songs)` 不阻塞返回；`lib/preview.js` 新增 `precacheSongs(songs, opts)`——逐首跳过已缓存（`audioCache.has`）/ 本地已有（`store.find` / bilibili 库）/ 进行中（`_prefetching`），其余解析 URL 后 `audioCache.saveFromUrl(song, { level, url, headers, ext, delayMs:0 })`，返回 `{ ok, total, cached, skipped, failed, items }`；`cfg.cache.audio === false` 直接 `{ ok:false, skipped:true, reason:'cache-off' }`。完成后写 `lastPrecacheAt / lastPrecache`、emit state、记日志「房间歌单预缓存完成：成功 X · 跳过 Y · 失败 Z」。
  - 返回 `{ ok:true, data:{ roomId, count, displayList, playMode, mode, index, songs:[{id,name}], precache:{started,total} } }`；状态快照新增 `lastPrecacheAt / lastPrecache`（`lastPushSongId` 之前已有）。
  - 入口：op `lt.playlist.sync`（`precache` / `limit` 1~200）、`POST /api/listen-together/playlist/sync`、CLI `/lt syncpl`（别名 `sync-playlist` / `syncplaylist` / `pull` /「同步歌单」「同步列表」「同步对面歌单」「同步对面列表」，`--precache=false` / `--limit=N`，渲染 `renderPlaylistSync`）、WebUI 双人房「同步对面歌单」按钮（`#ltSyncPlaylist` → `ltSyncPlaylist()`）。
- **测试**：`tests/unit/listen-together.test.js` 新增 7 条（默认常量 / `_resolveRemoteSwitchTarget` / `NEXT`/`PREVIOUS` + 队列 `focus` / 别名 / `PROGRESS` 纠偏 / `_onImPlayEvent` / `syncRoomPlaylist` 正常 + 错误分支 + `precache` 开关）；`tests/unit/listen-together-im.test.js` 新增 4 条（`buildChatExt` / `defaultFetchProfile` / SDK `sendText` 带 `custom` + 真实资料建连 / 资料失败兜底），并修掉连接超时用例让 node:test 把后续用例全部 `cancelledByParent` 的既有问题；`tests/unit/cli-listen-together.test.js` 补 `syncpl` 解析 / 渲染 / catalog；`tests/contract/api.test.js` 补 `POST /api/listen-together/playlist/sync` 契约、op 自省与快照新字段。

### 13.3 非黑胶 VIP 曲被跳过：试听片段兜底 / 跟随失败退避重试（2026-12-19 第四轮）

- **现象**：本机账号不是黑胶 VIP（`vipType=0`）时，对面官方 App 播 VIP 歌曲，本机直接跳过不播。
- **原因**：非 VIP 调 `song_url_v1`（或 -460 风控回退的 `song_url`）对 VIP 曲只返回 `freeTrialInfo` 试听片段（`trial: true`，如 `21563094 Umbrella` 返回 `{fragmentType:-1,start:0,end:30}`）。`lib/downloader.js` 的 `resolveUrlUncached` 丢弃试听片段后交给 UNM / 跨平台换源，换源全失败抛 `无可用音源 (仅试听片段，UNM 与跨平台音源均未匹配到)`；`_applyRemote` 捕获后返回 false，但 `serverSeq` 已在入口消费，同一条 `GOTO` 不会重发，于是这首歌被永久跳过。即便换源偶发返回片段（无 `size/br` 无法预筛），30s 片段也会被 `truncated` 续播 / `playEnded` → 队列自动下一首，同样表现为跳过。
- **修法（取链）**：`lib/netease.js` 的 `songUrl / songUrlLegacy` 返回 `trialEndMs`（`freeTrialInfo` 的 `(end-start)*1000`，缺省 30000）；`resolveUrl(song, source, quality, opts)` 新增 `opts.allowTrial`（缓存 key 追加 `|trial` 隔离）；`preview.start` 以 `{ allowTrial: true }` 取链，换源全失败时返回官方试听片段 `{ trial:true, trialEndMs }`；下载 / 预缓存 / `ops.url` 不传 `allowTrial`，仍严格拒绝片段。
- **修法（试听片段播放）**：`preview` 会话记录 `origin / trial / trialEndMs`；试听片段起播点超出片段长度时从头播；`_onPlayerEnd` 对 `session.trial` 播到片段末尾只置暂停并记日志（不当截断重解析，`origin === 'listen'` 时不发 `playEnded`，不触发队列切歌）；0s 结束仍走 `_recoverStartFail` 自愈；`seek` 上限按片段时长、`resume` 在片段播完后从头重播；`status() / play()` 返回 `trial / trialEndMs`；`preview` 的 `_onPreviewState` 对 `trial && !playing` 的片段结束不上报 `PAUSE`（避免把对面也暂停）。
- **修法（跟随失败重试）**：`_applyRemote` 捕获失败时记录 `_followFail = { roomId, songId, at, attempts }`；对方周期 `PROGRESS` 同曲 `PLAY` 时，冷却 `FOLLOW_RETRY_MS`（4000ms）过后、`attempts < FOLLOW_RETRY_MAX`（3）次内重试 `_playRemoteSong`，成功清记录并按补偿进度接上，失败累加；跟随成功 / `leave` / `_expire` 清空。
- **测试**：新增 `tests/unit/preview-vip.test.js` 5 条（下载拒绝 / `allowTrial` 兜底与缓存隔离 / `trialEndMs` 透传 / 显式 `netease` 源 / 换源优先 / preview 片段收尾与 `seek` 上限）；`tests/unit/listen-together.test.js` 新增 3 条（PROGRESS 退避重试与上限 / 退房清记录 / 片段播完不报 PAUSE）；`npm run test:unit` 240 项全过。

### 13.4 对面消息实时显示（CLI/TUI，2026-12-19 第四轮）

- **现象**：对面（官方 App / 另一账号）发的聊天消息在 WebUI 聊天面板能实时出现，但 CLI / TUI 里只有手动 `/lt chat history` 才看得到。
- **真实链路探针**：用对面账号（1000000001）调 `POST /api/middle/im/chatroom/send` 往当前房 `chatRoomId=1000000009` 发消息 → 本机 SDK `onmsgs` 收到 → `GET /api/listen-together/chat/history` 立即返回 `{ sendUid:'1000000001', text:'探针…', own:false }`；另起 SSE 连接 `GET /api/listen-together/events` 同步收到 `event: chat` 帧。说明接收 / 归一化 / 缓冲 / SSE 推送链路正常，缺的只是 CLI 订阅。
- **修法**：`index.js` 导出 `listenTogether`（与 HTTP 路由 / ops 同一个 EventEmitter），`cli/index.js` 启动后订阅 `chat`，把对方文本以 `房间消息 · 昵称：文本` 实时写进日志（TUI 日志面板 / 普通终端）；`own=true` 的本机回显跳过，避免和 `/lt chat send` 回显重复。`_onChatMessage` 对 SDK 高阶消息缺 `nickname`（实测 `fromNick` 为空、`nickname:''`）的情况用房间 `members[]` 按 `sendUid` 补齐昵称，CLI 与 WebUI 不再只显示「用户 1000000001…」。
- **测试**：`tests/unit/listen-together-chat.test.js` 新增昵称补齐用例，`tests/unit/core.test.js` 新增入口导出与订阅用例；`npm run test:unit` 242 项全过。

### 13.5 陌生人随机匹配（2026-12-19 第五轮，待办 #13）

- **真实探针**（两个自有账号）：
  - `/api/listen/together/multi/match` 空参 / 只带 `songId` / 只带 `checkToken` → 上游 400/502；**`{ type:2, songId, checkToken }` → `code:200, data:{ success:true, startMatchTimeMills, maxWaitTimeMills:30000, failedType:'', existedRoomId:null, existedRoomType:null }`**；重复调用返回 `failedType:'MULTI_MATCH_ALREADY_IN_MATCH'`。
  - `/api/listen/together/multi/match/cancel { checkToken }` → `code:200, data.result:true`。
  - `/api/listen/together/multi/match/status/get {}` 在匹配期间恒为 `data:{}`；`room/create type=2` 可建公开房，但不会被 `/multi/match` 自动加入；`ack { roomId:'0', inviterUid:'0' }` → `MULTI_ACK_ROOM_NOT_EXIST`。
  - 结论：匹配结果的房间号走官方私有 IM 通知；HTTP 侧只能观察「是否已进房」，确认入口是 `ack` + `inviterUid:'0'`。两自有账号同时匹配 30s 未触发真实匹配（官方 beta 覆盖 / 推送通道限制），**不能承诺一定能匹配到陌生人**。
- **实现**：`MultiRoomClient.startMatch / cancelMatch / acknowledgeMatch` + `ListenTogether.startMatch / cancelMatch / matchStatus / acknowledgeMatch`。开始后每秒轮询 `status/get`，拿到房间快照即 `_adoptMatchedRoom()` 自动进房（补心跳 / 定时器 / IM 桥）；30s 未出现收敛 `ELT_MATCH_TIMEOUT`，失败码 `MULTI_MATCH_ALREADY_IN_MATCH → ELT_MATCH_BUSY`。`snapshot()` 新增 `match / lastMatchResult`。
- **入口**：ops `lt.match.start|cancel|status|ack`、HTTP `POST /api/listen-together/match/start|cancel|ack` + `GET /match/status`、CLI `/lt match [start|cancel|status|ack <roomId>]`（别名 `random / 随机匹配 / 自动匹配`）、WebUI「随机匹配 / 取消匹配」按钮与剩余秒数提示。
- **使用**：`/lt match start`（用当前播放曲，或 `--songId=…`）→ 等待期间 `/lt match status` 看进度 → 成功自动进房；若官方通知给了 roomId 而本机未自动进房，用 `/lt match ack <roomId>` 确认；`/lt match cancel` 取消。
- **测试**：`listen-together-multi.test.js` +2、`listen-together.test.js` +2、`cli-listen-together.test.js` +1、契约测试新 ops 与 4 条路由；`test:unit` 247 项全过。

## 14. 参考来源

- [NeteaseCloudMusicApi Issue #1676：一起听系列接口分析](https://github.com/Binaryify/NeteaseCloudMusicApi/issues/1676)
- [NeteaseCloudMusicApi PR #1677：一起听 API 实现](https://github.com/Binaryify/NeteaseCloudMusicApi/pull/1677/files)
- [DeepWiki：Listen Together APIs](https://deepwiki.com/yanranxiaoxi/NeteaseCloudMusicApi/5.5-listen-together-apis)
- [hana-music-api：一起听 - 接受邀请](https://hana-music-api.netlify.app/api/together/listentogether-accept) / [播放指令](https://hana-music-api.netlify.app/api/together/listentogether-play-command)
- [听雪 tingxue-mcp：能力边界实测](https://lobehub.com/ar/mcp/efg1741182358-lgtm-tingxue-mcp)
- [ncm-mcp-server](https://himcp.cn/server/ncm-mcp-server)
- [云音 YunYin](https://github.com/hhz522/YunYin)
- [dsh-listen-together 插件介绍](https://blog.yeyupiaoling.cn/article/1793824708303)
- [netease-listen-together-mcp](https://kaiyuanbang.cn/zh-cn/repo/zbqbbm-netease-listen-together-mcp.html)
- [网易云信：实现一起听（基于 NERoom 房间组件）](https://doc.yunxin.163.com/group-voice-room/guide/TA0NzkwOTU)
- [网易云音乐开放平台](https://developer.music.163.com/st/developer)
- 本机源码：`node_modules/NeteaseCloudMusicApi/module/listentogether_*.js`、`util/request.js`、`util/option.js`、`util/config.json`
- （§10 补充调研）[Ianarua/netease-listen-together](https://github.com/Ianarua/netease-listen-together)：`src/services/nim.js`（`NIMChatroom.getInstance` + `token-and-chatroom-addr/get` + LBS）、`src/routes/chat.js`（`chatroom/send`、`msg/history`）、`src/routes/room.js`（`multi/match/song/operate` 等）
- [tabidachinokaze/music-party](https://github.com/tabidachinokaze/music-party)：[`docs/LT-IM.md`](https://github.com/tabidachinokaze/music-party/blob/main/docs/LT-IM.md)（NIM 信令、30005 成员消息、appKey/autoconnect）、[`docs/PROTOCOL-GUIDE.md`](https://github.com/tabidachinokaze/music-party/blob/main/docs/PROTOCOL-GUIDE.md)（`privateInvite`、`token/get` bizTag=platform）、[`docs/ui-data/api.md`](https://github.com/tabidachinokaze/music-party/blob/main/docs/ui-data/api.md)（多人房 41 个业务方法与上游路径）
- [Vael-KY/netease-music-mcp](https://github.com/Vael-KY/netease-music-mcp)：[`server/mcp-server/together/README.md`](https://github.com/Vael-KY/netease-music-mcp/blob/main/server/mcp-server/together/README.md)（真机实测记录）、`together/api.py`（`realtime_credentials`、`play_command`、`replace_queue`）、`together/realtime.py`（聊天/播放事件解码与消息构造）、`together/worker.py`（控制确认）、`together/nim/sidecar.mjs`（`node-nim` 接入）
- [AstrBot 插件 astrbot_plugin_nomi_music](https://plugins.eloina.cn/plugin/shamate-tv/astrbot_plugin_nomi_music)
- 网易云信官方：[信息安全说明](http://doc.yunxin.163.com/general/concept/jk3MzAyMDk)（自研二进制私有协议、SDK 混淆、Token 唯一性）、[社交娱乐行业防黑产攻击实践](https://doc.yunxin.163.com/messaging2/guide/zM1MjIzODU)
- npm：[`@yxim/nim-web-sdk`](https://www.npmjs.com/package/@yxim/nim-web-sdk)（9.21.20）、[`node-nim`](https://www.npmjs.com/package/node-nim)（10.11.10）
- 实测接口（公开配置）：`https://lbs.netease.im/lbs/webconf.jsp?appkey=3a6a3e48f6854dfa4e4464f3bdaec3b4`
