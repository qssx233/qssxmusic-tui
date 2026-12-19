# 网易云「一起听」功能技术文档

> 面向维护者与二次开发：讲清本项目中「一起听」房间客户端**怎么实现、怎么用、怎么排错**。
> 相关文档：
> - 接入方案调研 / 接口逆向细节 / 探针记录：[listen-together.md](./listen-together.md)
> - HTTP 路由逐字段契约：[api.md](./api.md) §13「一起听 HTTP 路由」
> - 自动生成的 ops 参数表：[ops.md](./ops.md) 、[ops-cli.md](./ops-cli.md)
> - 配置项：[config.md](./config.md) §4.3「一起听（`listenTogether`）」
> - 架构总览：[architecture.md](./architecture.md) §4.5

---

## 1. 功能定位与边界

**定位**：把本机试听播放器（`lib/preview.js` 的 ffplay 播放链路）接入网易云「一起听」房间，充当一个**房间客户端**：
建房或凭邀请链接进房 → 心跳保活 → 轮询并跟随对方播放指令 → 把本机的切歌 / 播停 / 拖进度反向上报。

**已实现能力**

| 分类 | 能力 |
|---|---|
| 双人房 | 创建 / 检查邀请链接并加入 / 退出；心跳、轮询、成员刷新；远端指令跟随与回显过滤；本机 GOTO/PLAY/PAUSE/SEEK 上报；队列列表同步上报；PROGRESS 周期上报；房间持久化与启动恢复 |
| 多人房 | 创建（私密好友房）/ 接受邀请加入 / 状态刷新 / 退出；待播与已播队列（失败降级快照）；推歌 / 置顶 / 点赞 / 切歌 / 红心 / 移除；动态 `checkToken` |
| 房间聊天 | 云信（NIM）聊天室长连接实时收发；SDK / 网络不可用时自动降级 HTTP 发送 + 多人房历史轮询；聊天缓冲与消息归一 |
| 邀请 | 解析双人 / 多人邀请链接（网页长链、App 深链、163cn.tv 短链、分享文案）；扫描最近私信提取结构化邀请；拼当前房间邀请链接发私信文本邀请；最近私信联系人 |
| 交互入口 | Web 试听条「一起听」面板与「设置 → 一起听」；HTTP 路由 + SSE；CLI `/listen-together`（`/lt`、`/一起听`） |

**明确不做（边界）**

- **随机匹配（已实现，见 §13.5）**：`/multi/match` 开始 / `/multi/match/cancel` 取消 + `/multi/match/ack`（`inviterUid:'0'`）确认；完整匹配通知走官方私有 IM 通道，HTTP 侧只能轮询「是否已进房」，不承诺一定能匹配到陌生人。多人房支持 `type=1` 私密好友房 / `type=2` 公开房。
- **不发邀请卡**：邀请好友只通过 `send_text` 发送**文本邀请链接**（上游库没有发邀请卡端点）；邀请链接仍需官方 App 生成或由本客户端拼出长链。
- **不承诺遥控官方 App**：本机下发到房间的播放指令能否被对方官方 App 跟随，取决于对方版本与房主「允许他人切歌」权限，属于上游行为，不作为承诺能力。
- 房间跟随与聊天收发的真实双端效果只能在**两个已登录账号**组成的房间里验证；单账号只验证到本机状态机与上游接受写请求。

---

## 2. 模块架构

```text
前端 (public/app.js 一起听面板 / 设置页)
   │  HTTP /api/listen-together/*        SSE /api/listen-together/events
   ▼
传输层 transport/http/listen-together.js  （取参 → ops.run → 映射响应 / 注册 SSE 事件转发）
   ▼
ops 用例层 ops/listen-together/ops.js  （17 个 lt.* 操作：参数 schema + 编排；CLI 共用）
   ▼
lib/listen-together.js  ListenTogether（EventEmitter，单例 getInstance）
   ├── lib/listen-together-multi.js   MultiRoomClient（多人房 eapi 协议 + 归一化 + 成功判据）
   ├── lib/listen-together-im.js      ListenTogetherIM（云信 IM 桥：SDK 优先，HTTP 降级）
   └── lib/listen-together-invite.js  邀请链接分类 / 提取 / 去重（纯函数）
   ▼
依赖注入：config / netease（NeteaseCloudMusicApi + callRaw/eapi + getCheckToken）/ preview / logger / queue
```

| 模块 | 职责 | 关键导出 / 入口 |
|---|---|---|
| `lib/listen-together.js` | 双人房状态机与定时器、指令应用 / 上报、队列同步、持久化恢复、多人房与 IM 集成总编排 | `ListenTogether`、`getInstance(deps)`、`parseInviteLink`、`progressAt`、`extractPlayCommand`、`neteaseIdOf` |
| `lib/listen-together-multi.js` | 多人房端点封装、快照归一、成功判据、错误码映射；不持定时器、不落盘 | `MultiRoomClient`、`OPERATE` / `OPERATE_NAMES`、`normalizeSnapshot`、`parseSongList`、`multiError` |
| `lib/listen-together-im.js` | 云信聊天室连接（懒加载 SDK）、凭证内存缓存、消息归一、HTTP 发送 / 历史轮询降级 | `ListenTogetherIM`（EventEmitter）、`normalizeImMessage`、`fetchMultiChatHistory` |
| `lib/listen-together-invite.js` | 邀请链接严格校验、私信邀请提取 / 去重 / 时效过滤（纯函数，不发网络） | `classifyInvite`、`extractInvitesFromPrivateMessages` |
| `ops/listen-together/ops.js` | 17 个 `lt.*` 操作的 schema 与业务编排（含私信扫描、联系人） | `lt.status / create / join / leave / report / invites.scan / multi.* / chat.* / im.status / invite.*` |
| `transport/http/listen-together.js` | HTTP 路由薄壳 + SSE（`state` 首帧与 `chat / chat-status / im-status / multi-state` 事件） | `registerListenTogetherRoutes(app, ctx)` |
| `app.js` | 装配单例注入真实依赖；启动时 `resumePersisted()` 恢复房间 | `createApp()` |
| `public/app.js` + `index.html` | 试听条「一起听」按钮与 `#ltPanel` 房间面板、聊天区、设置页开关 | `lt*` 系列函数 |
| `lib/cli/listen-together.js` + `commands.js` + `catalog.js` | CLI `/listen-together` 的参数解析、渲染与帮助 / 补全元数据 | `parseListenTogether`、`renderListenTogetherResult` |

依赖注入：`app.js` 用 `getInstance({ config, netease, preview, logger, queue })` 建单例；单元测试用 `createListenTogether(deps)` 注入 mock（`netease` / `preview` / `queue` / `multiClient` / `im`）与 `persist:false` 或临时 `dataDir`。

---

## 3. 状态机、数据模型与常量

### 3.1 房间状态机

```text
             create / join                leave / _expire
   idle ─────────────────────▶ hosting / joined ───────────▶ idle
    ▲                              │
    │                              │ 上游失效（inRoom=false / active=false / 488）、
    │                              │ 需要登录（301/302）、连续轮询 5 次失败、连续心跳 3 次失败
    │                              ▼
    └───────── leave / 重建 ──── expired（清空 room 与持久化；connected=false）
```

- `state`：`idle | hosting | joined | expired`；`connected = !!room && state !== 'expired'`。
- 失效时 `_expire()` 清空 `room / members / remote / timers / 持久化`，只保留 `lastError` 供 UI 提示；之后可直接 `create` 重建。
- 启动恢复只接受 `state !== 'expired'` 的落盘记录；`expired` 残留文件会被清掉，绝不复活。
- 一个账号同时只有一个房间：已有有效房间时 `create` 默认返回 `existing:true`，`force:true` 才先 `leave()` 再重建。

### 3.2 `room` 结构

| 字段 | 双人房 | 多人房 |
|---|---|---|
| `kind` | 缺省 / `'friend'`（`_roomKind()` 归一） | `'multi'` |
| `roomId` | 业务房间 id | 业务房间 id（与 `chatRoomId` 不同） |
| `inviterId` | 邀请人 uid（房主建房时为自己 uid） | 自己 / 邀请人 uid（邀请链接里的 `inviterUid`） |
| `creatorId` | 房主 uid | 房主 uid（`multiLtRoomSnapshot.creatorId`） |
| `chatRoomId` | 聊天室 id | `multiLtRoomSnapshot.multiRoomInfoDTO.chatRoomId` |
| `role` | `'host' \| 'guest'` | `'host' \| 'guest'` |
| `roomType` | — | 上游房间类型字符串 |
| `createdAt` | 进房时间戳 | 进房时间戳 |

### 3.3 对外视图

- `snapshot()`：`enabled / connected / status / kind / roomId / inviterId / creatorId / role / chatRoomId / inviteLink / members[] / remote / local / imStatus / lastPollAt / lastHeartbeatAt / lastError / lastHeartbeatError / pollMs / heartbeatMs / progressMs / lastProgressAt / initialListReported / initialListAt / initialListError / lastPushAt / lastPushSongId / lastPrecacheAt / lastPrecache`。
  - `lastHeartbeatError` 独立于 `lastError`：轮询成功不会抹掉心跳失败信息，心跳成功才清。
  - `initialListReported / initialListAt / initialListError`：双人房初始列表是否已成功补报 / 成功时间戳 / 最近失败原因（未报过 `initialListAt=0`、`initialListError=''`）；`lastPushAt / lastPushSongId`：最近一次手动推送的时间戳与网易云歌曲 id（未推过 `0 / ''`；房主自动补推不覆盖这两个字段）。
  - `lastPrecacheAt / lastPrecache`：最近一次 `syncRoomPlaylist` 后台预缓存完成的时间戳与 `precacheSongs` 结果 `{ ok, total, cached, skipped, failed, items? }`（未跑过 `0 / null`）。
  - 内部状态（不进 snapshot）：`roomPlaylist`（最近一次看到 / 上报的房间列表 `{ displayList, randomList, playMode, versions }`）、`_lastRoomListSig`（成功上报的列表指纹）、`_listInFlight`（并发同指纹 REPLACE 去重）、`_knownPeerIds`（已见过的其他成员 uid）、`_shuffleCache`（随机列表稳定顺序缓存）、`_pushSoonTimer`（补推防抖）。
  - `local`：`{ active, song, songId, name, playing, positionMs, durationMs }`；`songId` 只认网易云歌曲 id，非网易云曲为空（不跟随 / 不上报）。
  - `remote`：`{ commandType, songId, playStatus, progress, serverSeq, at }`（最近一条对方指令，进度已补偿）。
- `multiView()`（多人房专用，SSE `multi-state` 与 `lt.multi.status` 共用）：`kind / status / active / roomId / chatRoomId / roomType / inviterId / creatorId / role / onlineNums / members / currentSongBizId / nextSongBizId / current / nextSongs / waitSongCount / playingSongZanCnt / permission / heartBeatDuration / inviteLink / lastError / at`。
- 消息视图：`{ kind:'text', id, sendUid, nickname, text, sendTime, own }`。

### 3.4 持久化

- 文件：`<dataDir>/listen-together.json`（默认 `data/listen-together.json`），受 `listenTogether.persistRoom`（默认 `true`）控制。
- 内容：`{ room, state, lastSeq, lastAppliedSig, updatedAt }`。
- 多人房只落白名单字段：`kind / roomId / inviterUid / inviterId / creatorId / chatRoomId / roomType / role / createdAt`；读取时同样白名单重建，防止手改文件带入多余字段。
- `lastAppliedSig` 是指令内容指纹（`commandType|targetSongId|progress|playStatus`），随房间落盘：重启后服务端重发的同内容指令（尤其 `serverSeq:0` 的合成回显）不会再次触发播放。
- **IM 凭证永不落盘**；`leave()` / `_expire()` 会清掉持久化文件。

### 3.5 关键常量

| 常量 | 值 | 说明 |
|---|---|---|
| `MAX_FAILURES` | 5 | 连续轮询失败上限，达到即判失效 |
| `MAX_HB_FAILURES` | 3 | 连续心跳失败上限 |
| `MEMBER_REFRESH_EVERY` | 15 | 每 N 次轮询顺带刷新一次成员 |
| `QUEUE_DEBOUNCE_MS` | 400 | 队列变化上报防抖窗口 |
| `CHAT_BUFFER_MAX` | 200 | 本机聊天环形缓冲上限 |
| `CHAT_TEXT_MAX` | 100 | 单条聊天文本上限（UTF-16 单位） |
| `PLAY_TYPES` | `GOTO / PLAY / PAUSE / SEEK / PROGRESS` | 本机上报的播放指令类型 |
| `REMOTE_TYPES` | `GOTO / PLAY / PAUSE / SEEK / PROGRESS / NEXT / PREVIOUS` | 跟随的远端指令类型（`REMOTE_ALIASES`：`PLAYING→PLAY`、`PREV→PREVIOUS`、`SKIP_NEXT→NEXT`、`SKIP_PREVIOUS→PREVIOUS`） |
| `LIST_TYPES` | `REPLACE / PLAYMODE_CHANGE` | 列表同步指令类型 |
| `PROGRESS_MIN/MAX/DEFAULT_MS` | 5000 / 120000 / 5000 | 周期 PROGRESS 间隔（0 = 关闭；2026-12-19 默认 15000 → 5000） |
| `PROGRESS_DRIFT_MS` | 8000 | 接收侧 `PROGRESS` 纠偏阈值：双方都在播且进度差超过它才 `seek` 对齐 |
| `FOLLOW_RETRY_MS` / `FOLLOW_RETRY_MAX` | 4000 / 3 | 跟随失败（非 VIP 取链失败 / 换源临时不可用）后借对方 `PROGRESS` 退避重试的间隔与上限 |
| 多人房心跳 | 5~120 秒（默认 20） | 由服务端 `heartBeatDuration` 下发并重排单次定时器链 |

---

## 4. 双人房运行机制

### 4.1 建房 / 进房 / 退房

- `create({ force })` → `listentogether_room_create`；房间信息取 `data.roomInfo`，成员归一为 `{ userId, nickname, avatarUrl }`；自己 uid 取 `creatorId` 或 `loginStatus` 缓存。
- `join({ link } | { roomId, inviterId })`：
  - 链接解析 `parseInviteLink()`：仅 `https`，host 白名单 `st.music.163.com` / `music.163.com`，路径 `/listen-together/share`（双人）或 `/listen-together/multishare[/index.html]`（多人）；`isFLT=true` 的「跟听」链接直接拒绝；`orpheus://` 深链只解析不跳转；`163cn.tv` 短链先跟 302 再按同一规则校验。
  - 多人链接自动转 `joinMulti()`；随后 `listentogether_room_check` 预检（`joinable:false` 直接给出上游失效文案 → `ELT_EXPIRED`），再调 `listentogether_accept`。
- `leave()`：先停定时器、清空内存状态与持久化、关闭 IM；双人房发 `listentogether_end`，多人房发 `multi/match/exit { exitType:'NORMAL_END' }`；上游失败只记 `warning`（本机已退出）。
- 账号操作（`ops/accounts/ops.js` 的切换 / 退出登录 / 删除当前激活账号）在动作前 best-effort 调用 `leave()`，异常只告警不阻塞；删除非当前账号不影响当前房间。

### 4.2 心跳与轮询

- 配置 `heartbeatMs`（下限 5000，默认 20000）→ 单次 `setTimeout` 链调 `listentogether_heartbeat`。
  - 本机没有网易云歌曲（`songId` 为空）时**跳过**心跳（上游会以 400 拒绝并累计失败）；恢复播放网易云歌曲时通过 `_heartbeatSoon()` 补发一次。
  - 心跳失败计入 `hbFailures`（同时写入 `lastHeartbeatError`），成功清零；连续 `MAX_HB_FAILURES` 次判失效。
- 配置 `pollMs`（下限 1000，默认 1000；2026-12-19 从 2000 调快）→ 轮询 `listentogether_sync_playlist_get`（大厅指令）+ 每 15 次刷新一次成员；代际令牌 `_pollGen` 保证 `leave` / 换房后旧轮询结果作废（`_isCurrentRoom(room)` 身份校验）。IM 聊天室的 20000 播放事件带 `serverSeq` 时也会经 `_onImPlayEvent` 实时走 `_applyRemote`（无 `serverSeq` 的留给轮询按指纹去重）。
- 失效收敛：上游 `301/302` → 需要登录（`ELT_LOGIN`）；`inRoom:false` / `488` / 连续失败上限 → `expired`。

### 4.3 远端指令应用（`_applyRemote`）

0. **轮询前先同步房间列表**：`_poll` 拿到 `sync/playlist/get` 后先 `parseRoomPlaylist()` + `_applyRoomPlaylist()` 合并 `playlist`（`displayList.result / randomList / playMode / version[] / replace`；空列表且 `replace=false` 不覆盖已知列表），再 `_notePeerSeen(cmd)`（非本人 uid 记入 `_knownPeerIds`；对方只报 `PROGRESS` 时视为对方在自己播，触发房主补推）后进入 `_applyRemote`。
1. **自回显过滤**：`cmd.userId` 等于本人 uid 的指令丢弃（上报列表后服务端会下发 `serverSeq:0` 的合成 `PLAY` 指令，跟随会劫持本机播放）。
2. **新旧判定**：`serverSeq > 0` 时要求严格大于 `lastSeq` 才应用并落盘；`serverSeq` 缺失或为 0 时用内容指纹 `sig` 与 `lastAppliedSig` 比对去重。
3. **进度补偿**：`progressAt()` 根据 `playStatus`、经过时间与 `compensateProgress` 配置估算当前应处进度。
4. **动作映射**（仅网易云歌曲 id 有效）：
   - `PAUSE` → `preview.pause({ from:'listen' })`；
   - `PLAY` 同曲 → `seek(progress)` + `resume()`；异曲 → `_playRemoteSong()` 取详情起播；
   - `GOTO / SEEK` 同曲 → `seek(progress)`，对方为播放态且本机暂停时顺手续播；异曲 → `_playRemoteSong()`；
   - `NEXT / PREVIOUS`（含别名）→ `_resolveRemoteSwitchTarget()` 定目标曲（指令自带数字 `targetSongId` 优先，否则房间 `displayList` / 本机队列按当前曲找下一首 / 上一首，首尾环绕；找不到只 warn 返回 false）→ 从头播放（`effProgress=0`）；
   - `PROGRESS`（同曲才处理，不同曲不切歌）→ 纠偏：对方在播本机暂停 → `seek + resume`；对方暂停本机在播 → `pause`；都在播且 `|positionMs - progress| > PROGRESS_DRIFT_MS(8000)` → `seek`；其余只记录不驱动；若之前跟随失败过（`_followFail` 同房同曲、冷却 `FOLLOW_RETRY_MS` 过后、`attempts < FOLLOW_RETRY_MAX`）且对方为 `PLAY` → 重试 `_playRemoteSong()`，成功清 `_followFail` 并记「PROGRESS（重试成功）」，失败累加；
   - `_playRemoteSong()` 起播后若目标曲在本机队列里，调用 `queue.focus(index)` 对齐队列指针（不重新起播）；取链走 `preview.start` → `resolveUrl(..., { allowTrial:true })`：非黑胶 VIP 曲官方仅返回 `freeTrialInfo` 试听片段且换源全失败时降级播片段（`trial:true / trialEndMs`，缺省 30s），不抛 `无可用音源` 让这首歌被跳过。
5. **抑制回环**：跟随窗口内 `suppressUntil` 阻止本机状态变化再报回房间；结束后重置 `lastLocal` 基线与 PROGRESS 计时器。试听片段播完（`trial && !playing`）只更新基线、不上报 `PAUSE`；`origin === 'listen'` 的片段结束不发 `playEnded`（不触发队列切歌）。
6. **失败重试**：`_applyRemote` 捕获跟随失败记 `_followFail = { roomId, songId, at, attempts }`（`serverSeq` 已消费，同一条指令不会重发）；跟随成功 / `leave` / `_expire` 清空。

### 4.4 本机上报

- `_onPreviewState` 监听 `preview` 的 `state` 事件，只在「真的变了」时上报：切歌 `GOTO`、播放 `PLAY`、暂停 `PAUSE`、拖进度 `SEEK`；跟随远端期间（`suppressUntil`）与多人房不上报。
  - **切歌先补列表再 GOTO**：`_roomListNeedsSync(songId)`（`roomPlaylist` 为空 / 不含当前曲 / 播放模式与本机队列不一致）为真时，先 `reportList('REPLACE', { songId })` 成功后再 `_reportPlay('GOTO')`；已在列表里则直接 GOTO。`formerSongId` 取上一首，没有上一首时用当前曲（同曲 GOTO）。原因：官方端只认房间列表里的歌，对不在列表里的 GOTO 会忽略。
- **列表方案 `_roomListPlan(songId, snapshot)`**：队列网易云 id（当前曲不在队列里时补到最前）；当前曲转到 `displayList` 首位并作为 `anchorSongId`（`anchorPosition=0`）；`randomList` 首位同为当前曲，同一组 id 用 `_shuffleCache` 保持稳定顺序；`playMode` 映射 `shuffle → RANDOM`、其余 `ORDER_LOOP`。
- **`reportList(commandType, opts)`**：校验后算方案（显式 `displayList` 保留原顺序，仅补锚点 / 模式）→ 指纹去重（相同 REPLACE 跳过；并发同指纹共用 `_listInFlight`）→ `_sendListReport()`。`_sendListReport` 直接 `netease.callRaw('/api/listen/together/sync/list/command/report', { roomId, playlistParam, clientSeq }, { crypto:'eapi' })`，`playlistParam` 含 `commandType / version（多方：自己的 version 递增、其他成员从 roomPlaylist.versions 原样带回）/ anchorSongId / anchorPosition / randomList / displayList / playMode / clientSeq`；无 `callRaw` 的旧注入退回 NCM 模块 `listentogether_sync_list_command`。`code!==200` 或 `data.result===false / data.success===false` 均按失败返回（不标记初始列表就绪）；成功回写 `roomPlaylist` 与 `_lastRoomListSig`。返回值新增 `anchorSongId / anchorPosition / playMode / clientSeq`。
- **业务拒绝判定**：`_reportPlay` 同样把 `code=200` + `data.result=false` 视为失败（不再返回 ok / 写 lastPushAt）；非 PROGRESS 指令成功时记一条 info 日志（`上报 GOTO：歌曲 … @ …s（PLAY）`）。
- **房主补推**：`_noteMembersJoined(users)`（`_applyNeteaseStatus` 的 `applyUsers`）与 `_notePeerSeen(cmd)`（`_poll`）→ `_pushHostStateSoon(reason)`（250ms 防抖）→ `_pushHostState('peer-join' | 'peer-seen')`：强制 REPLACE（含当前曲并锚定）+ 同曲 GOTO（`formerSongId === targetSongId`）+ 心跳；仅房主 / 双人房 / `enabled && autoReport` / 本机在播网易云歌曲；自动补推不写 `lastPushAt / lastPushSongId`。
- `report({ commandType, songId, progress, playStatus })`（`lt.report`）：手动上报，`songId` 缺省用当前网易云曲（非网易云 → `ELT_NOT_NETEASE`），成功后 `_heartbeatSoon()`。
- **队列列表同步**：`onQueueChange(snap)` 受 `enabled` 与 `autoReport` 控制，400ms 防抖 + 串行化，调 `reportList('REPLACE' | 'PLAYMODE_CHANGE', { snapshot: snap })` 由 `_roomListPlan` 统一算方案（当前曲转到首位并锚定、playMode 随附）；只上报不回写本地队列。`autoReport=false` → `ELT_AUTOREPORT_OFF`。
- **初始列表补报（`_reportInitialList(reason, opts)`）**：双账号实测房间没有 `sync/list/command/report` 时 `sync/playlist/get` 对双方都 `{}`（功能文档 §12.6），故进房（`_enter`，`reason:'entry'`）、恢复（`resumePersisted`，`'resume'`）、首次本机播放网易云歌曲（`_onPreviewState`，`'play'`）时主动 `REPLACE` 一次初始列表——由 `_roomListPlan(local.songId)` 生成方案（队列为空用当前网易云 `songId` 兜底；当前曲不在队列里也会补到最前并锚定），无歌跳过等下次播放；一次进房默认只自动试一次（失败写 `initialListError`，不无限重试），`_initialListInFlight` 与 `reportList` 的 `_listInFlight` 双重并发去重，成功写 `_initialListDone / _initialListAt` 并 `_emitState()`。`reportList()` 成功 `REPLACE` 也会标记初始列表就绪（避免进房后队列变化报过、首次播放重复报）；业务拒绝（`data.result=false`）不算成功。受 `enabled && autoReport` 控制。
- **手动推送本地播放（`pushLocalPlayback(params)`）**：委托 `_pushHostState('manual', params)`——`reportList('REPLACE', { force:true, songId })` 强制补报含当前曲并锚定的列表（即使 `autoReport=false` 也能推；队列不含当前曲时补到首位），再 `_reportPlay('GOTO', { formerSongId: songId, targetSongId: songId, progress, playStatus })`（同曲 GOTO），再 `_heartbeatSoon()`。`songId` 留空取本机 `_localSnapshot().songId`，非纯数字 → `ELT_NOT_NETEASE`；多人房 → `ELT_MULTI_UNSUPPORTED`。成功写 `lastPushAt / lastPushSongId` 并广播 `state`，返回 `data:{ songId, name, playStatus, progress, list:{ commandType, displayList, randomList, anchorSongId, anchorPosition, playMode, version }, play:{ commandType, clientSeq }, at }`。对外入口 `lt.push` op / `POST /api/listen-together/push` / CLI `/lt push` / WebUI「推送本地播放」。
- **进度周期上报**：`progressMs` 默认 5000（`0` 关闭）；否则 `setTimeout` 链上报 `PROGRESS`（`quiet`：失败只 warn，不写 `lastError`）；切歌 / 暂停 / SEEK / 跟随远端后重置计时器。
- **同步对面歌单（`syncRoomPlaylist(params)`）**：双人房显式命令，不参与自动上报。校验（无房 `ELT_NO_ROOM` / 失效 `ELT_EXPIRED` / 关闭 `ELT_DISABLED` / 多人房 `ELT_MULTI_UNSUPPORTED` / 队列不可用 `ELT_NO_QUEUE`）→ `listentogether_sync_playlist_get`（异常 / 非 200 → `ELT_API`，301/302 → `ELT_LOGIN`；等待期间换房 `ELT_STALE`）→ `parseRoomPlaylist` + `_applyRoomPlaylist` → 去重纯数字 id（空 → `ELT_EMPTY_PLAYLIST`）→ `netease.songDetail(ids)` 回填（全空 → `ELT_API`）→ 房间 `playMode` 映射本机模式（`RANDOM → shuffle`，其余 `sequence`）→ `queue.clear()` + `queue.add(songs,{dedupe:true})` + 必要时 `queue.setMode()`，当前播放曲在列表里则 `queue.focus(index)` 否则 `0` → `_syncQueueBaseline()`（避免 change 事件把同一份列表再 REPLACE 回房间）→ 后台预缓存（`precache !== false`，`limit` 限制首数）→ 返回 `{ roomId, count, displayList, playMode, mode, index, songs, precache:{ started, total } }` 并广播 `state`。后台预缓存调 `preview.precacheSongs(songs)`（`lib/preview.js`：跳过已缓存 / 本地已有 / 进行中，其余 `resolveUrl` + `audioCache.saveFromUrl`，返回 `{ ok, total, cached, skipped, failed, items }`；`cache.audio === false` 返回 `skipped:'cache-off'`），完成后写 `lastPrecacheAt / lastPrecache` 并记 info 日志。

### 4.5 启动恢复（`resumePersisted`）

- `listenTogether.enabled=false` 时跳过；读取 `data/listen-together.json` → 校验白名单 → 重建 `lastLocal` 基线。
- 双人房：调 `listentogether_status` 判定是否仍在房；仍在 → 刷新成员、补发一次心跳、启动轮询/心跳/PROGRESS 定时器与 IM 桥；已不在 → 收敛 `expired` 并清落盘；网络抖动按有效处理，由后续连续失败收敛。
- 多人房：`multi === false` → `{ skipped:true, reason:'multi-disabled' }`；`multi/match/status/get` 有效 → 刷快照 + 补心跳 + 启动多人定时器与聊天桥；`active:false` / `488` / `301` 收敛失效。

---

## 5. 多人房

### 5.1 协议封装（`lib/listen-together-multi.js`）

全部为 eapi POST `/api/listen/together/multi/*`；**写操作**在请求体带动态 `checkToken`（`netease.getCheckToken()`，30s TTL 缓存，失败抛 `ELT_CHECKTOKEN`，不静默重试）。

| 方法 | 端点 | 请求体 | 成功判据 |
|---|---|---|---|
| `create` | `/multi/room/create` | `{ type:1, songId, groupIds:'[]', inviteUids:'[]', checkToken }` | `code===200 && data.success===true` |
| `join` | `/multi/match/ack` | `{ roomId, inviterUid, agree:true, checkToken }` | `data.success===true` 且快照 `roomId === 请求 roomId` |
| `startMatch` | `/multi/match` | `{ type:2, songId, checkToken }`（实测有效；空参 / 只带 songId 上游 400/502） | `code===200 && data.success===true && !data.failedType`；返回 `startMatchTimeMills / maxWaitTimeMills(30s)`；`MULTI_MATCH_ALREADY_IN_MATCH → ELT_MATCH_BUSY` |
| `cancelMatch` | `/multi/match/cancel` | `{ checkToken }` | `code===200 && data.result===true` |
| `acknowledgeMatch` | `/multi/match/ack` | `{ roomId, inviterUid:'0', agree:true, checkToken }` | `data.success===true` 且快照 `roomId === 请求 roomId`（官方匹配通知确认路径） |
| `status` | `/multi/match/status/get` | `{}` | `code===200`；存在 `multiLtRoomSnapshot` 且 `roomClosed !== true` 即 `active` |
| `heartbeat` | `/multi/match/heartbeat` | `{ roomId }` | `code===200`；`heartBeatDuration`（秒，夹 5~120） |
| `exit` | `/multi/match/exit` | `{ roomId, exitType:'NORMAL_END', checkToken }` | `data.success===true` |
| `waitList` / `playedList` | `/multi/match/wait/song/list`、`/played/song/list` | `{ roomId, page: JSON({ size, cursor }) }`（`playedList` 另带 `sort:2`；裸参 / 旧 `cursor+size` 会 400） | `code===200`；解析 `data.songLists[]` 与 `data.page.{cursor, more}` |
| `songOperate` | `/multi/match/song/operate` | `{ roomId, operate, songId, bizId, checkToken }` | 严格（1 推歌 / 4 切歌）：`failedCode===0`；宽松（2/3/5/7）：`failedCode===0 \|\| result===true`；否则 `ELT_MULTI_OPERATE` |
| `msgHistory` | `/multi/match/msg/history` | `{ roomId, direction:0, page:JSON.stringify({ size, cursor }) }` | 见 §6.3 |

- **操作码**：`1 ADD 推歌 / 2 TOP 置顶 / 3 LIKE 点赞 / 4 SWITCH 切歌 / 5 HEART 红心 / 7 REMOVE 移除`。队列主键是 `songBizId / bizId`（不是 `songId`）；推歌 `bizId` 固定 `'0'`。
- **快照归一**：从 `multiLtRoomSnapshot` 提取 `roomId / chatRoomId / roomType / creatorId / onlineNums / onlineUserInfos / currentSongBizId / nextSongBizId / playingSong / nextSongs / waitSongCount / permission` 等；歌曲归一为 `{ songId, bizId, title, artistName, duration? }`。
- **错误映射**：`488 → ELT_EXPIRED`、`301/302 → ELT_LOGIN`、其余 → `ELT_API`（带 `upstreamCode` / `failedCode`）。`ELT_EXPIRED / ELT_LOGIN` 在上层直接收敛 `expired`，不按临时错误重试。

### 5.2 在 `ListenTogether` 中的生命周期

- `create({ kind:'multi', songId, type, force })` → `_createMulti`：未传 `songId` 时取本机正在试听的网易云歌曲，非数字 / 0 → `ELT_MULTI_NO_SONG`（不发网络）；`listenTogether.multi=false` → `ELT_MULTI_DISABLED`。
- `join({ link })` 识别 multishare 自动转 `joinMulti`；`joinMulti` 只接受多人邀请（双人链接 → `ELT_INVITE`；`inviterUid` 必须纯数字）；已在同一多人房返回 `existing:true`。
- `multiStatus()`：刷新快照返回 `multiView()`；服务端无房间 / 488 收敛 `expired` 并返回 `{ ok:true, data:{ kind:'multi', active:false, status:'expired', roomId, lastError } }`。
- `multiQueue({ cursor })`：`waitList + playedList`；**任一失败不抛错**，降级用状态快照的 `playingSong / nextSongs / waitSongCount`（`data.source='snapshot'`，`warnings[]` 说明原因）。
- `multiOperate({ operate, songId, bizId })`：成功后应用返回快照并广播 `multi-state`；`ELT_MULTI_OPERATE` 保留 `failedCode` 且房间保持有效。
- **不支持双人房能力**：多人房不提供 `report / reportList / 队列自动上报 / PROGRESS`（`lt.report` 返回 `ELT_MULTI_UNSUPPORTED`）；多人房用 `multi operate` 操作队列。
- 定时器：状态轮询（`pollMs`）与按 `heartBeatDuration` 动态排期的心跳（单次 `setTimeout` 链）。

---

## 6. 房间聊天与云信 IM 桥

### 6.1 `ListenTogetherIM`（`lib/listen-together-im.js`，EventEmitter）

- 对外：`connect({ kind, roomId, chatroomId })`、`send(text)`、`close(reason)`、`status()`、`setActive(bool)`；事件 `status / message / members / play-event`。依赖全部可注入，测试用 mock。
- **凭证**：`POST /api/middle/im/token-and-chatroom-addr/get`（eapi）`{ bizName:'music_listenTogether', roomId: String(chatroomId), appType:'6' }` → `{ uid, accId, token, addr[] }`。**只存内存**（`_creds`），不进 `status()` / 日志 / SSE / 落盘；`close()`（离房 / 失效 / 切房）或连接过期即清空；错误消息只带 `code`，不拼接凭证。
- **地址**：优先接口返回的 `addr[]`，连接前做 TLS 预检（`probeTlsAddr`，单次 4s、并行探测任一可达即通过）；`addr[]` 为空或全部不可达时，回退拉 LBS 公共配置 `https://lbs.netease.im/lbs/webconf.jsp?appkey=<NIM_APP_KEY>`（`common.link` / `link.default` → `parseLbsAddrs` 过滤非法项、去重、`chatwl*` 优先 → `defaultFetchLbsAddrs` 任何失败返回 `[]`）再预检；LBS 地址可达则改用它建连并记一条 info 日志，重连路径同样回退。两处候选都不可达 → 不调用 SDK，直接 `ELT_IM_UNREACHABLE` 降级；完全没有候选（凭证 `addr[]` 为空且 LBS 失败）则把空地址交给 SDK 自行解析。典型现象：凭证接口返回的 `link*.yunxinfw.com` 在某些网络被 TLS 重置，而 LBS 的 `chatwl*.yunxinfw.com:443` 可正常握手。
- **SDK 懒加载**：`try { delete globalThis.navigator } catch {}` 后 `require('@yxim/nim-web-sdk/dist/SDK/NIM_Web_Chatroom_nodejs.js')`（optionalDependencies，经 `require.resolve` 按 appRoot 解析）；缺失 / 加载失败 → `available:false`、`ELT_IM_SDK` 降级 HTTP。
- **连接**：`Chatroom.getInstance({ appKey, account: accId, token, chatroomId, chatroomNick, chatroomAvatar, autoconnect:false, secure:true, onconnect / ondisconnect / onerror / onkicked / onmsgs })`；`chatroomNick / chatroomAvatar` 用 `user_detail` 取到的本人真实昵称 / 头像（`fetchProfile` 依赖可注入，`defaultFetchProfile()` 调 `netease.call('user_detail',{uid})` 取 `profile.{userId,nickname,avatarUrl,gender}`；`_ensureProfile()` 缓存，失败回退 `nickname` 与 `' '`，不抛错）；连接超时 15s（`ELT_IM_CONNECT`）；断开 / 被踢后 1s→2s→5s→10s→30s→60s 退避重连；**首次 `connect()` 失败进入 `fallback` 后也按同一退避自动重试 `_reconnectAttemptNow`（每次重取凭证 / 重载 SDK / 重选可达地址，保持 `fallback` 状态直到连上；切房 / `close()` 由 `_generation` 作废旧重试；多人房历史轮询遇 `ELT_EXPIRED/ELT_LOGIN` 置 `_historyHalted` 并停重试）**；空闲 30s 断开；`connect()` 带代际号，切房 / 关闭后旧连接回调作废；SDK 在 `onconnect` 前抛未捕获异常由 `uncaughtException` 监听归类。
- **SDK 发送带业务扩展**：`send()` 的 SDK 分支调 `_sdkSend(inst, text, { ext })`，`ext = buildChatExt({ userId, nickname, avatarUrl, gender, ltType, roomId, clientMsgId })` → `JSON.stringify({ serverExt:{ gender, avatarUrl, nickname, msgId, userId }, appName:'music', clientExt:{ bizType:'listenTogether', ltType, roomId, clientMsgId } })` 作为 `sendText({ text, custom })` 的 `custom`（数字型 userId / msgId 转 number；`clientMsgId = lt-<ts>-<rand>` 一并返回）。官方 App 只渲染带 `appName:'music'` + `clientExt.bizType:'listenTogether'` 的消息（功能文档 §12.6）。
- **降级**（`mode:'http'`, `state:'fallback'`）：发送走 `POST /api/middle/im/chatroom/send`（`{ chatroomId, msgType:0, clientExt: JSON.stringify({ bizType:'listenTogether', ltType:'MULTI_MATCH_SONG'|'FRIEND', roomId }), msgBody: JSON.stringify({ msg:text, msgType:0 }) }`）；多人房另起 `msg/history` 轮询（默认 3s）补消息；遇到 `ELT_EXPIRED / ELT_LOGIN` 置 `_historyHalted` 停止重排。双人房没有 HTTP 历史通道，只靠 IM 缓冲。
- `status()` 返回非敏感字段：`{ enabled, available, state: 'idle'|'disabled'|'connecting'|'connected'|'reconnecting'|'fallback', mode: 'idle'|'sdk'|'http', connected, fallback, reconnectAttempt, lastError, lastConnectedAt, lastMessageAt, lastSendAt, kind, at }`。

### 6.2 消息归一

- 文本消息：`msg_type_ === 0`；发送者 `from_id_`，昵称 `from_nick_ || serverExt.nickname`，时间 `timetag_`。
- **SDK 高阶消息（真实 `onmsgs` 形状，2026-12-19 双账号实测）**：`{ chatroomId, idClient, from, fromNick, fromAvatar, time, type:'text'|'notification'|'custom'|..., text, attach, custom, flow }`；`type:'text'` 直接取 `text`，`from/fromNick/time/idClient` 对应 `sendUid/nickname/sendTime/msgId+clientMsgId`；`notification`（成员进出通知）归一为 unknown 丢弃；`custom`/`attach`/`custom` 字段里的 30005 / 20000 载荷仍按下面规则解析。SDK `sendText` 只投递给其他在线成员，不回显给发送者自己；HTTP `chatroom/send` 会同时投递给对端与发送者自己的 SDK 连接（`flow:'out'`、`fromClientType:'Server'`）。
- 自定义 `serverExt.type === 30005` → 成员变化 `{ kind:'members', onlineUserInfos?, onlineNums?, version?, currentSongBizId?, nextSongBizId? }` → 刷新多人成员 / 在线数 / 当前与下一首 bizId。
- 自定义 `serverExt.type === 20000` → 播放事件信封：递归（深度 ≤ 6）在 `command / commandInfo / config / content / data / msg_attach_ / msg_body_ / ext_` 等任意一层找含 `commandType` 的对象 → `{ kind:'play-event', commandType, ... }`。
- 未知类型 / 空内容丢弃。本机聊天缓冲 `chatMessages` 按 `(sendUid, sendTime, text)` 去重，上限 200 条；本机发送成功直接压入缓冲并广播 SSE `chat`。`_onChatMessage` 在 SDK 高阶消息缺 `nickname`（实测对面官方端 `fromNick` 为空）时用房间 `members[]` 按 `sendUid` 补齐，避免 CLI / WebUI 只显示「用户 xxxxxx…」。

### 6.3 聊天接口

| op / HTTP | 行为 |
|---|---|
| `lt.chat.send` / `POST /api/listen-together/chat/send` | 文本 1~100 UTF-16 单位（超长 `ELT_CHAT_TOO_LONG`，空 `EINVAL`）；`listenTogether.im=false` → `ELT_IM_DISABLED`；未进房/失效 → `ELT_NO_ROOM / ELT_EXPIRED`；优先 SDK `sendText`（8s 超时，**带 `custom = buildChatExt(...)` 业务扩展**，否则官方 App 看不到），失败自动回退 HTTP；成功 `data:{ text, via:'sdk'\|'http', at, clientMsgId?, fallback? }`。HTTP 错误映射：`405 → ELT_CHAT_RATE`、`407 → ELT_CHAT_BLOCKED`、`404/488 → ELT_CHAT_ROOM_GONE`、`301/302 → ELT_LOGIN`、其余 `ELT_IM` |
| `lt.chat.history` / `GET /api/listen-together/chat/history` | 多人房走 `multi/match/msg/history`（`limit` 夹 1~50），按 `sendTime` 升序返回 `data:{ messages, cursor, hasMore, source:'http', supported:true }` 并合并进本机缓冲；非致命失败返回 `{ ok:false, code, data:{ messages: 本机缓冲, source:'im-buffer', supported:false } }`；双人房不发 HTTP，直接返回 IM 缓冲 |
| `lt.im.status` / `GET /api/listen-together/im/status` | 返回 IM 桥 `status()`；无实例时返回非敏感骨架 |

### 6.4 SSE 事件（`GET /api/listen-together/events`）

- 首帧 `event: state`（契约兼容，完整快照）；每 15 秒 `: ping` 保活。
- 命名事件：`state`（房间快照变化）、`multi-state`（多人房视图）、`chat`（单条消息视图，本机发送也经此回显）、`chat-status`（`{ enabled, available, state, mode, connected, fallback, lastError, at }`）、`im-status`（完整 IM 状态）。
- 网页聊天区以 SSE `chat` 为唯一渲染来源（`createElement / textContent` 渲染，防 XSS）；发送失败保留输入框草稿。
- 程序化入口 `index.js` 导出同一个 `listenTogether` 实例（`nm.listenTogether.on('chat' | 'state' | 'chat-status' | 'im-status' | 'play-event' | 'multi-state', fn)`）。CLI 与后端同进程，`cli/index.js` 启动后订阅 `chat`，把对方文本以 `房间消息 · 昵称：文本` 实时写进日志（TUI 日志面板 / 普通终端）；`own=true` 的本机回显跳过，避免与 `/lt chat send` 回显重复。

---

## 7. 私信邀请与邀请扫描

### 7.1 邀请链接解析（`lib/listen-together-invite.js`）

- 三类来源：双人网页长链 `/listen-together/share/?songId=&roomId=&inviterId=`（`music.163.com` 同路径也认，`inviterUid` 作为别名）；双人 App 深链 `orpheus://...listenTogether...?roomId=&inviterId=`；多人网页长链 `/listen-together/multishare/index.html?roomId=&inviterUid=&isFLT=false` 与多人深链 `orpheus://nm/multiListenTogether/joinRoom?...`。
- 严格校验：仅 `https` + 域名白名单（拒绝子域伪装、userinfo、非 443 端口）；路径白名单；`isFLT=true` 拒绝（`reason:'flt'`）；`roomId ^[A-Za-z0-9_-]{1,128}$`；邀请人 `^\d{1,24}$`；`songId` 非纯数字丢弃但不因此拒绝。
- 失败返回 `{ kind:'invalid', reason, message }`（`reason`：`empty / unrecognized / bad_url / protocol / host / path / flt / room / inviter / deep_link`）。
- `163cn.tv` 短链由 `lib/listen-together.js` 的 `parseInviteLink` 联网跟 302 后再交上述规则校验（失败 `ELT_SHORT_LINK`）。

### 7.2 私信邀请扫描（`lt.invites.scan`）

- 流程：`loginStatus` 取本人 uid（未登录 `ELT_LOGIN`）→ `msg_private { offset:0, limit:30 }` 取最近联系人（跳过自己、最多 5 个）→ 每个联系人 `msg_private_history { uid, limit:30, before:0 }` → `extractInvitesFromPrivateMessages()`。
- 提取：只扫描消息字段 `msg / body / msgBody / nativeUrl / url1 / url2 / url`，支持对象 / JSON 字符串 / 纯文本；递归边界（深度 8、节点 600、字符串 80、单串 16000、候选 10）；只接受近 7 天；按 `(kind, roomId, inviterUid)` 去重取最新，最多 5 条。**真实 type 23 邀请卡**：`msgs[].msg` 是 JSON 字符串，正文链接在 `generalMsg.nativeUrl`，为多层 `orpheus://open?url1=<enc orpheus://open?url1=<enc orpheus://nm/multiListenTogether/joinRoom?roomId=…&inviterId=…>&url2=…>&url2=…>` 包装；`parseDeep` 会逐层解开 `url1/url2/url/target/link`（最多 5 层，参数 URLSearchParams 解码 + 兜底 percent-decode）找到真正的邀请深链，非邀请包装仍按 `deep_link` 拒绝，`isFLT=true` 仍拒绝。
- 返回：`{ invites:[{ kind:'duo'|'multi', roomId, inviterUid, songId, time, source }], scannedContacts, scannedMessages, scannedAt, warnings? }`。**只读**：不发私信、不标已读、不写 `data/`，不回传私信正文 / 昵称。

### 7.3 私信文本邀请（`lt.invite.send` / `lt.invite.contacts`）

- `invite.send { uid }`：uid 必须纯数字（否则 `EINVAL`）；未进房 `ELT_NO_ROOM`；多人房缺 `inviterId` → `ELT_NO_INVITE`。链接：多人房 `multishare?roomId=&inviterUid=&isFLT=false`，双人房 `share/?songId=&roomId=&inviterId=`。调 `netease.call('send_text', { user_ids: uid, msg: '来和我一起听歌吧：' + link })`（**只发文本链接，不发邀请卡**）；上游 `301/302 → ELT_LOGIN`，其余非 200 → `ELT_API`。
- `invite.contacts`：`msg_private { offset:0, limit:20 }` 取最近联系人，跳过自己、去重、最多 10 个，只返回 `{ contacts:[{ uid, nickname }], count }`。

---

## 8. 配置项（`listenTogether`）

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | bool | `false` | 总开关；关闭时不建房 / 不进房 / 不上报，运行期关闭立即停轮询与心跳（`ELT_DISABLED`） |
| `pollMs` | number | `1000` | 轮询间隔，下限 1000（2026-12-19 从 2000 调快） |
| `heartbeatMs` | number | `20000` | 心跳间隔，下限 5000 |
| `progressMs` | number | `5000` | 周期 `PROGRESS` 间隔；`0` 关闭，正数夹到 5000~120000（2026-12-19 从 15000 调快） |
| `compensateProgress` | bool | `true` | 跟随远端指令时是否按经过时间补偿进度 |
| `autoReport` | bool | `true` | 队列变化是否自动上报列表（`sync_list_command`） |
| `persistRoom` | bool | `true` | 房间信息是否落盘，支持启动恢复 |
| `im` | bool | `true` | 云信 IM 长连接聊天桥开关（关闭时聊天返回 `ELT_IM_DISABLED`） |
| `multi` | bool | `true` | 多人房开关（关闭时拒绝创建 / 加入多人房、不恢复多人房） |

修改方式：网页「设置 → 一起听」；或 `/config set listenTogether.enabled=true`、`/config set listenTogether.im=false listenTogether.multi=false`。写入经 `ops/config/set.js` 的 `normalizeListenTogetherPatch` 归一化 / 白名单校验，web 读取走脱敏视图（`ops/config/get.js`）。

---

## 9. 接口一览

### 9.1 HTTP 路由（`transport/http/listen-together.js`）

| 方法 | 路径 | ops | 说明 |
|---|---|---|---|
| GET | `/api/listen-together/state` | `lt.status` | 房间快照 + 网易侧核对（`netease`） |
| POST | `/api/listen-together/create` | `lt.create` | 创建双人房 |
| POST | `/api/listen-together/join` | `lt.join` | 加入（多人链接自动转多人房） |
| POST | `/api/listen-together/leave` | `lt.leave` | 退出 |
| POST | `/api/listen-together/report` | `lt.report` | 手动上报播放指令（双人房） |
| POST | `/api/listen-together/push` | `lt.push` | 手动把本机当前播放推给对端（双人房：强制补报列表 + `GOTO` + 补心跳） |
| POST | `/api/listen-together/playlist/sync` | `lt.playlist.sync` | 同步房间播放列表到本机队列并后台预缓存（双人房；body `{ precache?, limit? }`） |
| POST | `/api/listen-together/match/start` | `lt.match.start` | 开始陌生人随机匹配（body `{ songId?, type? }`，30s 内轮询自动进房） |
| POST | `/api/listen-together/match/cancel` | `lt.match.cancel` | 取消进行中的随机匹配 |
| GET | `/api/listen-together/match/status` | `lt.match.status` | 匹配中状态 / 上次结果（未启用 `ELT_DISABLED`） |
| POST | `/api/listen-together/match/ack` | `lt.match.ack` | 用官方通知的 roomId 确认进房（body `{ roomId }`） |
| GET | `/api/listen-together/invitations` | `lt.invites.scan` | 扫描私信邀请 |
| POST | `/api/listen-together/multi/create` | `lt.multi.create` | 创建多人房 |
| POST | `/api/listen-together/multi/join` | `lt.multi.join` | 加入多人房 |
| POST | `/api/listen-together/multi/leave` | `lt.multi.leave` | 离开多人房 |
| GET | `/api/listen-together/multi/status` | `lt.multi.status` | 多人房状态 |
| GET | `/api/listen-together/multi/queue` | `lt.multi.queue` | 多人房待播 / 已播队列 |
| POST | `/api/listen-together/multi/operate` | `lt.multi.operate` | 多人房歌曲操作 |
| GET | `/api/listen-together/chat/history` | `lt.chat.history` | 聊天历史 |
| POST | `/api/listen-together/chat/send` | `lt.chat.send` | 发送聊天消息 |
| GET | `/api/listen-together/im/status` | `lt.im.status` | IM 桥状态 |
| POST | `/api/listen-together/invite/send` | `lt.invite.send` | 私信文本邀请 |
| GET | `/api/listen-together/invite/contacts` | `lt.invite.contacts` | 最近私信联系人 |
| GET | `/api/listen-together/events` | — | SSE：`state / multi-state / chat / chat-status / im-status` |

完整请求 / 响应字段见 [api.md](./api.md) §13。

### 9.2 返回约定

所有 ops 返回 `{ ok, data?, error?, code?, hint? }`；HTTP 失败时返回 `{ ok:false, error, code?, hint? }`。`lt.chat.history` 与 `lt.multi.queue` 有「带数据的降级 / 非致命失败」形态（见 §5.2、§6.3）。

---

## 10. CLI 命令：`/listen-together`

别名 `/lt`、`/一起听`、`listentogether`。与网页 / HTTP 共用同一套 `lt.*` ops；输出为一条块状日志（TUI 里只带一次时间戳前缀）。

| 子命令 | 对应 op | 说明 / 示例 |
|---|---|---|
| `/lt` 或 `/lt status` | `lt.status` | 状态卡：开关 / 状态 / 房间与成员 / 邀请链接 / 本机播放 / 心跳轮询 / 进度上报 / 远端指令 / IM / 最近错误 / 服务端核对 |
| `/lt create [--force]` | `lt.create` | 创建双人房；已有房间默认返回现有房，`--force` 先退旧房再重建 |
| `/lt join <链接\|分享文案>` | `lt.join` | 加入双人房；也支持 `/lt join --roomId=… --inviterId=…`；多人链接自动转多人房 |
| `/lt leave` | `lt.leave` | 退出当前房间（双人 `end` / 多人 `NORMAL_END`） |
| `/lt report <GOTO\|PLAY\|PAUSE\|SEEK\|PROGRESS> [--songId=] [--progress=] [--playStatus=PLAY\|PAUSE]` | `lt.report` | 手动上报播放指令（仅双人房） |
| `/lt push [--songId=] [--progress=] [--playStatus=PLAY\|PAUSE]`（别名「推送」「推给对面」） | `lt.push` | 把本机当前播放推给对端（双人房：强制补报列表 + `GOTO`；留空取当前曲 / 当前进度 / 当前播放态） |
| `/lt syncpl [--precache=false] [--limit=N]`（别名 `sync-playlist` / `syncplaylist` / `pull` /「同步歌单」「同步列表」「同步对面歌单」「同步对面列表」） | `lt.playlist.sync` | 拉房间（对面）播放列表重建本机队列并后台预缓存歌曲（仅双人房；`--precache=false` 关闭预缓存，`--limit` 限制前 N 首） |
| `/lt match [start\|cancel\|status\|ack <roomId>]`（别名 `random` /「随机匹配」「自动匹配」） | `lt.match.start/cancel/status/ack` | 陌生人随机匹配：开始后每秒轮询房间状态，成功自动进房；官方通知给 roomId 时用 `ack` 确认（§13.5） |
| `/lt scan` | `lt.invites.scan` | 扫描最近私信邀请（也认 `invites`），只返回结构化结果 |
| `/lt multi create [--songId=] [--type=1] [--force]` | `lt.multi.create` | 创建多人房；`--songId` 留空取本机当前网易云曲，`--type` 默认 1 |
| `/lt multi join <链接>` / `--roomId= --inviterUid=` | `lt.multi.join` | 加入多人房（仅 multishare 邀请） |
| `/lt multi leave` | `lt.multi.leave` | 离开多人房 |
| `/lt multi status` | `lt.multi.status` | 多人房视图：成员 / 当前 / 待播 / 权限 / 心跳 / 邀请链接 |
| `/lt multi queue [--cursor=]` | `lt.multi.queue` | 待播 / 已播队列；列表接口失败时显示快照降级与 warnings |
| `/lt multi operate <1-7\|add\|top\|like\|switch\|heart\|remove> [--songId=] [--bizId=]` | `lt.multi.operate` | 1 推歌 / 2 置顶 / 3 点赞 / 4 切歌 / 5 红心 / 7 移除 |
| `/lt chat send <文本...>` | `lt.chat.send` | 发聊天消息（最多 100 字；支持 `--text=` 或直接跟文本） |
| `/lt chat history [--limit=N] [--cursor=]` | `lt.chat.history` | 聊天历史（`/lt chat` 默认即 history）；降级时仍显示本机缓冲并给出警告 |
| `/lt im` 或 `/lt chat status` | `lt.im.status` | IM 桥状态（SDK 可用性 / state / mode / 是否降级 / 最近连接与错误） |
| `/lt invite send <uid>` | `lt.invite.send` | 把当前房间邀请链接发成私信文本 |
| `/lt invite contacts` | `lt.invite.contacts` | 最近私信联系人（`/lt invite` 默认即 contacts） |

- 帮助：`/help listen-together` 或 `/lt --help`（参数卡还会按 ops schema 自动追加全部 `--参数` 说明）。
- Tab 补全：命令名、子命令（`status / create / join / leave / report / push / syncpl / scan / multi / chat / im / invite`）与各 `--选项`（由 `catalog.js` 的 `COMPLETION_META` + ops schema 合并生成）。
- 实现：`lib/cli/listen-together.js`（纯函数 `parseListenTogether` / `renderListenTogetherResult`）+ `lib/cli/commands.js` 的 `'listen-together'` 方法（调用 `api.ops.run`，失败抛错由统一错误通道输出；`chat history` 的降级 `ok:false + data` 会展示缓冲并附警告）。
- 退出码：`--exec "/lt status"` 等自动化模式同样可用；业务失败时命令返回 `ok:false` 并打印「原因（错误码）」。
- 提示：`/lt` 的 `--type` 按多人房类型（1~2）解析，不套用搜索命令的 `--type`（1/10/100/1000）校验。

---

## 11. 前端交互（`public/app.js` / `index.html`）

- 试听播放条「一起听」按钮 `#pbLt` → 打开 `#ltPanel` 房间面板：启用状态提示、创建 / 创建多人房 / 粘贴邀请链接进房、成员、当前同步歌、退出、邀请好友（uid 或最近联系人）、扫描私信邀请、聊天区（`#ltChatStatus / #ltChatList / #ltChatInput / #ltChatSend`）。
- 「推送本地播放」按钮 `#ltPush`（`#ltPushRow`，仅双人房显示）：点 `POST /api/listen-together/push` 把本机当前播放（列表 + `GOTO`）推给对端，成功 toast 提示歌名与播放态；多人房 / 非网易云曲由后端返回明确错误码。
- 「同步对面歌单」按钮 `#ltSyncPlaylist`（同在 `#ltPushRow`，仅双人房显示）：点 `POST /api/listen-together/playlist/sync` 拉房间播放列表重建本机队列并后台预缓存，成功 toast `已同步对面歌单：N 首[，后台预缓存中]`；队列更新经既有 preview / state SSE 刷新。
- 多人与聊天相关设置：「设置 → 一起听」`#cfgLtEnabled / #cfgLtMulti / #cfgLtIm / 间隔项`；`listenTogether.enabled=false` 时面板提示去设置开启。
- 事件连接：`ltConnectEvents()` 连 SSE `/api/listen-together/events`；已连接时复用而不重连；`state / multi-state / chat / chat-status / im-status` 分别驱动面板、聊天区与连接状态。
- 所有聊天与成员文本使用 `createElement / textContent` 渲染；聊天历史、邀请扫描只显示结构化信息，不展示私信原文。

---

## 12. 错误码速查

| 错误码 | 含义 / 常见触发 | 处理建议 |
|---|---|---|
| `ELT_DISABLED` | 总开关 `listenTogether.enabled=false` | `/config set listenTogether.enabled=true` |
| `ELT_MULTI_DISABLED` | `listenTogether.multi=false` | 打开多人房开关 |
| `ELT_IM_DISABLED` | `listenTogether.im=false` | 打开聊天开关 |
| `ELT_LOGIN` | 未登录 / Cookie 失效（上游 301/302） | 重新扫码登录网易云 |
| `ELT_EXPIRED` | 房间失效（`joinable:false` / `inRoom:false` / 488 / 连续失败上限） | 重新建房或让对方重新邀请 |
| `ELT_NO_ROOM` | 当前不在房间里却调用房间内操作 | 先 `create` / `join` |
| `ELT_INVITE` | 邀请链接 / 参数不合法（缺 roomId/inviter、类型不符） | 检查链接或手动给 `--roomId/--inviterId` |
| `ELT_SHORT_LINK` | 163cn.tv 短链解析失败 | 检查网络 / 换长链 |
| `ELT_API` | 上游接口失败 / 未返回 200 | 看 `error` 中的上游 code 与 msg |
| `ELT_NOT_NETEASE` | 当前曲不是网易云歌曲且未给 `songId` | 播一首网易云歌或显式 `--songId=` |
| `ELT_MULTI_NO_SONG` | 多人房创建 / 推歌 / 随机匹配缺少有效网易云 songId（空 / 0） | 先试听网易云歌或 `--songId=` |
| `ELT_MATCH_BUSY` | 已在房间 / 已有进行中的随机匹配 | 先 `leave` 或 `match cancel` |
| `ELT_MATCH_TIMEOUT` | 30s 内未观察到匹配房间 | 官方匹配有 beta 覆盖与推送限制；重试或用 `match ack <roomId>` |
| `ELT_MATCH_FAILED` / `ELT_MATCH_IDLE` | 上游 `failedType` 拒绝 / 取消时无进行中匹配 | 看 error 中的上游 failedType；重新 `match start` |
| `ELT_MULTI_UNSUPPORTED` | 多人房调用了仅双人房支持的 `report` | 改用 `lt.multi.operate` |
| `ELT_MULTI_OPERATE` | 多人房歌曲操作被业务拒绝（带 `failedCode`） | 检查权限 / 队列 bizId；房间仍有效 |
| `ELT_CHECKTOKEN` | 动态 `checkToken` 获取失败 | 稍后重试或检查网络 |
| `ELT_STALE` | 异步等待期间房间已变化 | 以当前房间状态为准重试 |
| `ELT_AUTOREPORT_OFF` | 队列自动上报被关闭 | 打开 `listenTogether.autoReport` |
| `ELT_NO_QUEUE` / `ELT_EMPTY_PLAYLIST` | `syncRoomPlaylist` 时本机队列不可用 / 房间播放列表为空 | 确认队列已注入 / 让对方先上报一次列表 |
| `ELT_STALE`（`skipped:true, reason:'stale'`） | `syncRoomPlaylist` 等待期间房间已变化 | 以当前房间状态重试 |
| `ELT_IM_SDK` / `ELT_IM_UNREACHABLE` / `ELT_IM_CONNECT` | IM SDK 缺失 / 地址不可达 / 连接失败 | 自动降级 HTTP；可访问云信网络后复测 |
| `ELT_IM_NOT_CONNECTED` / `ELT_IM` | IM 桥未连接 / 其他发送失败 | 看 `lt.im.status` 的 `lastError` |
| `ELT_IM_TOKEN` | IM 凭证获取失败 | 检查登录态与网络 |
| `ELT_CHAT_TOO_LONG` | 聊天文本超过 100 字 | 缩短内容 |
| `ELT_CHAT_RATE` / `ELT_CHAT_BLOCKED` / `ELT_CHAT_ROOM_GONE` | 发送过频（405）/ 内容被拦（407）/ 聊天室失效（404/488） | 放慢 / 改内容 / 重新进房 |
| `ELT_NO_INVITE` | 缺少可发送的邀请链接（没拿到自己 uid） | 重新登录后再试 |
| `EINVAL` | 参数不合法（如 operate 不在枚举、uid 非纯数字、空文本） | 按提示修正参数 |

---

## 13. 安全与隐私

- IM 凭证（`accId / token / uid`）只存内存，不落盘、不进日志 / 快照 / SSE；`close()` 即清空。
- 日志、快照、SSE 不记录 cookie、token 等敏感信息；私信扫描只返回结构化邀请（`kind / roomId / inviterUid / songId / time / source`），不回传私信正文与昵称、不标已读、不写文件。
- 邀请链接严格白名单校验，`orpheus://` 深链只解析不打开；`isFLT=true` 拒绝。
- 前端聊天与成员渲染全部使用 `textContent`，不拼 HTML。
- 持久化只存非敏感房间字段白名单；`expired` 不落盘、不复活。

---

## 14. 测试与验证

| 范围 | 文件 / 命令 |
|---|---|
| 单元测试 | `tests/unit/listen-together.test.js`、`listen-together-invite.test.js`、`listen-together-multi.test.js`、`listen-together-im.test.js`、`listen-together-chat.test.js`、`cli-listen-together.test.js`、`preview-vip.test.js` |
| 契约测试 | `tests/contract/api.test.js`、`tests/contract/auth.test.js`（真实子进程 + 随机端口） |
| 运行 | `npm run test:unit`、`npm run test:contract`、`npm test`（含 `lib/cli/listen-together.js` 语法检查）、`npm run doctor`（ops ↔ CLI 命令表、生成文档一致性） |

真实链路探针结论（机内已记录，详见 [listen-together.md](./listen-together.md) §10.7 / §12.6）：

- 已确认：双人房建房 / 查房 / 心跳 / 上报 / 结束房、私信邀请解析接口、IM 凭证接口、动态 `checkToken`、多人房创建 / 状态 / 退出、HTTP 聊天发送被上游接受。
- **2026-12-19 双账号（A/B）真实探针**：双人房 `accept` 双端进房、`sync/playlist/get` 需先有列表上报才返回 `playCommand/playlist`（上报后能看到双方最新指令与 `serverSeq` 时间戳）；多人房 `wait/played` 列表真实分页参数与字段、`song/operate` 失败码（10006 切已播完 / 10009 不在待播 / 10017 只能删自己推的歌）与 `failedMsg`；多人房 `chatroom/send` + `msg/history` 真实记录（`msgType 0/1/2`、`onlyCanSeeUserIds` 字段存在）；双人房 IM SDK 两账号均经 LBS 回退连上并互相收到高阶 `onmsgs` 文本消息；私信 `msg_private_history` 真实结构与 type 23 邀请卡 `generalMsg.nativeUrl` 嵌套包装；多人房 `multi/match/ack` 双方向均返回 `code=400 暂时无法使用一起听功能`（账号可各自建房 / 落地页 `AVAILABLE`），待官方 App 链接流程复核。
- 仍需**人工 / 官方 App** 验证：对方官方 App 是否跟随本客户端上报的暂停 / 继续 / 切歌 / 拖进度；多人房邀请链接经官方 App 接受（ack 400 的真实原因）。**2026-12-19 第三轮已由用户实测：SDK `sendText` 带 `buildChatExt` 业务扩展后，官方 App 能看到本机聊天消息（HTTP 发送 / SDK 带 custom 均可见；不带 custom 的纯文本不可见）。**
- **2026-12-19 第三轮测试**：`listen-together.test.js` 86 条（新增默认常量 / `_resolveRemoteSwitchTarget` / `NEXT`·`PREVIOUS` + 队列 `focus` / 别名 / `PROGRESS` 纠偏 / `_onImPlayEvent` / `syncRoomPlaylist` 正常与错误分支 + 预缓存开关）、`listen-together-im.test.js` 43 条（新增 `buildChatExt` / `defaultFetchProfile` / SDK `sendText` 带 `custom` 与真实资料建连 / 资料失败兜底；并修复连接超时用例导致后续用例 `cancelledByParent` 的既有问题）、`cli-listen-together.test.js` 6 条、契约测试 21 条，全部通过。
- **2026-12-19 第四轮测试**：`listen-together.test.js` 89 条（新增跟随失败 `PROGRESS` 退避重试与上限 / 退房清 `_followFail` / 片段播完不报 `PAUSE`）、`preview-vip.test.js` 5 条（`resolveUrl` 下载拒绝 vs `allowTrial` 兜底与缓存隔离 / `trialEndMs` / 显式 `netease` 源 / 换源优先 / `preview` 片段收尾与 `seek` 上限）、`listen-together-chat.test.js` 新增 SDK 缺 nickname 时按成员表补齐、`core.test.js` 新增 `index.js.listenTogether` 导出与订阅，`test:unit` 共 242 条全过。

- **2026-12-19 第五轮测试**：`listen-together-multi.test.js` 22 条（新增 `startMatch` 实测参数与 `failedType` 映射、`cancelMatch` 与 `acknowledgeMatch` 的 `inviterUid:'0'` / roomId 校验）、`listen-together.test.js` 91 条（新增开始→轮询→自动进房 / 取消 / ack / 超时）、`cli-listen-together.test.js` 7 条（新增 match 解析 / 渲染 / catalog）、契约测试 21 条（新 ops 与 4 条路由闸门），`test:unit` 共 247 条全过；`docs:ops` 生成 174 个操作。

---

## 15. 排错速查

| 现象 | 排查 |
|---|---|
| `/lt` 显示「启用 关」 | `/config set listenTogether.enabled=true`；确认当前登录网易云账号 |
| `/lt create` 提示 `ELT_LOGIN` | 重新扫码登录；`/status` 看登录态 |
| 进房报「一起听已失效」 | 邀请链接过期或房间已结束，让对方重新建房 / 重新分享 |
| `/lt join` 报 `ELT_INVITE` | 链接必须是 `st.music.163.com` / `music.163.com` 的 https 邀请；不要用「跟听」链接（`isFLT=true`）；多人链接请用 `/lt multi join` 或直接 `/lt join`（会自动识别） |
| 创建多人房报 `ELT_MULTI_NO_SONG` | 先试听一首网易云歌曲，或 `/lt multi create --songId=123456` |
| 多人房 `multi queue` 出现降级 warnings | 先看 `warnings`：正常情况下 `wait/song/list` + `played/song/list` 已用真实参数 `{ roomId, page: JSON({ size, cursor }) }`（played 带 `sort:2`）返回；仅在网络 / 上游异常时降级到房间状态快照 |
| 双人房对端收不到切歌 / 暂停 | 上游 `sync/playlist/get` 在房间尚无任何 `sync/list/command/report` 时返回 `{}`（2026-12-19 双账号实测）；先让任一端上报一次列表（`lt report` 前的队列变化或手动 `reportList`）后再验证 |
| 聊天一直是 `fallback` | 先看 `/lt im` 的「最近错误」：凭证 `link*.yunxinfw.com` 地址 TLS 不可达会自动回退 LBS 的 `chatwl*` 地址；若 LBS 地址也不可达或本机无法直连云信 / 未装 `@yxim/nim-web-sdk`，则发送自动走 HTTP。多人房历史可轮询，双人房历史只有本机缓冲。进入 `fallback` 后会按 1s→2s→5s→10s→30s→60s 退避自动重试长连接，网络恢复无需退房重进（`/lt im` 的 `reconnectAttempt` 可看重试次数） |
| 房间突然 `expired` | 看 `/lt status` 的「最近错误 / 心跳错误」；连续轮询 5 次或心跳 3 次失败会判失效；重新建房即可 |
| 重启后房间回来了但没心跳 | 确认 `listenTogether.enabled=true` 且 `persistRoom !== false`；启动恢复会补一次心跳并重启定时器 |
| 本机不跟随远端指令 | 远端歌曲必须是网易云歌曲 id；检查 `suppressUntil` 期间是否本机切换过；看日志里是否「忽略服务端回显的本机指令」 |
| 非 VIP 跟随对面 VIP 曲像被跳过 | 非黑胶 VIP 对 VIP 曲官方只返回试听片段（`freeTrialInfo`），优先走 UNM / 跨平台换源；换源全失败时降级播 30s 试听片段（日志「试听片段播完 / 非黑胶 VIP 仅能播放试听片段」）；若取链彻底失败，看日志「跟随房间指令 X 失败（歌曲 …，第 N 次；对方后续 PROGRESS 会退避重试）」，并检查 `/api/health` 的 UNM 状态与 `unm.sources` |
| `/lt match start` 30s 后超时（ELT_MATCH_TIMEOUT） | 官方「遇见陌生人」是 beta 且匹配结果走私有 IM 通知，HTTP 侧只能轮询「是否已进房」；两个自有账号互配未触发真实匹配。若官方 App 收到匹配通知并给出 roomId，用 `/lt match ack <roomId>` 确认进房；否则重试或改用好友房邀请 |
| `/lt` 命令不被识别 | 该功能在 `lib/cli/commands.js` / `catalog.js`；确认启动的是最新代码（重启 CLI） |

---

## 16. 参考

- [listen-together.md](./listen-together.md)：接入方案调研、接口清单与逆向细节、云信 IM 补充调研、多人房与聊天落地记录、真实探针结论
- [api.md](./api.md) §13：一起听 HTTP 路由逐字段说明与示例
- [ops.md](./ops.md) / [ops-cli.md](./ops-cli.md)：`lt.*` 参数 schema 自动生成文档
- [config.md](./config.md) §4.3：`listenTogether` 配置项与归一化规则
- [cli.md](./cli.md)：`/listen-together` 命令表与实现说明
- 外部参考：NeteaseCloudMusicApi Issue #1676 / PR #1677、DeepWiki Listen Together APIs、hana-music-api、听雪 tingxue-mcp
