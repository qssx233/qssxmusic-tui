# CLI 参数与 ops schema 对照（自动生成，请勿手改）

> 由 `tools/gen-ops.js` 从 ops 注册表生成。`/help <命令>` 的补充参数卡和 Tab 补全的选项，
> 运行时也读这份 schema；新增参数只需改 `ops/`，无需三处手抄。

当前 **32** 条 CLI 命令关联了 **88** 个 op。

| CLI 命令 | ops 操作 | 参数 |
|---|---|---|
| `/album` | `netease.album` | `id` |
| `/amll` | `preview.reconnectAmll` / `preview.testAmll` / `preview.amllConfig` / `amll.status` / `amll.connect` / `amll.reconnect` / `amll.disconnect` / `amll.command` / `amll.clear` | `opts` `patch` `url` `command` |
| `/artist` | `netease.artistTop` / `netease.artistAlbums` / `netease.artistAll` | `id` `limit` `offset` `max` |
| `/cache` | `cache.stats` | — |
| `/cancel` | `tasks.cancel` | `id` |
| `/config` | `config.get` / `config.set` | `scope` `patch` `mode` |
| `/cover` | `preview.setAmllCoverVersion` | `version` |
| `/download` | `tasks.create` / `download.create` | `songs` `label` `subDir` `force` `source` `quality` `album` `cover` `verify` `reqId` `manager` |
| `/errors` | `errors.list` / `errors.remove` / `errors.redownload` | `id` `ids` `all` `source` `quality` |
| `/fm` | `fm.start` / `fm.stop` / `fm.status` / `fm.push` | `play` |
| `/jobs` | `tasks.get` | `id` |
| `/library` | `library.list` / `library.remove` / `library.redownload` | `downloadDir` `id` `ids` |
| `/listen-together` | `lt.status` / `lt.create` / `lt.join` / `lt.leave` / `lt.report` / `lt.push` / `lt.playlist.sync` / `lt.invites.scan` / `lt.multi.create` / `lt.multi.join` / `lt.match.start` / `lt.match.cancel` / `lt.match.status` / `lt.match.ack` / `lt.multi.leave` / `lt.multi.status` / `lt.multi.queue` / `lt.multi.operate` / `lt.chat.history` / `lt.chat.send` / `lt.im.status` / `lt.invite.send` / `lt.invite.contacts` | `force` `link` `roomId` `inviterId` `commandType` `songId` `progress` `playStatus` `precache` `limit` `type` `inviterUid` `cursor` `operate` `bizId` `text` `uid` |
| `/loop` | `queue.setLoop` | `value` |
| `/lyric` | `lyric.get` / `lyric.apply` / `lyric.refetch` | `id` `rel` `platform` `offsetMs` `mergeTranslation` `deltaMs` `text` |
| `/next` | `queue.next` | `opts` |
| `/now` | `queue.now` | — |
| `/platform` | `search.platform` | `source` `q` `limit` `page` `force` |
| `/play` | `preview.start` / `preview.progress` / `queue.play` / `preview.play` | `song` `id` `quality` `source` `reqId` `positionMs` `playing` `index` |
| `/playlist` | `netease.playlist` | `id` |
| `/pp` | `preview.control` / `preview.pause` / `preview.resume` / `preview.toggle` | `action` `volume` `positionMs` |
| `/prev` | `queue.prev` | `opts` |
| `/qmode` | `queue.setMode` | `mode` |
| `/queue` | `queue.snapshot` / `queue.list` / `queue.add` / `queue.clear` / `queue.removeAt` / `queue.remove` / `queue.focus` | `songs` `at` `dedupe` `stop` `index` `uid` |
| `/resume` | `tasks.resume` | `id` |
| `/search` | `search.query` | `q` `type` `limit` `offset` |
| `/seek` | `preview.control` / `preview.seek` | `action` `volume` `positionMs` |
| `/status` | `preview.status` / `sources.list` | — |
| `/stop` | `preview.stop` / `preview.control` | `action` `volume` `positionMs` |
| `/tasks` | `tasks.list` / `tasks.get` | `id` |
| `/url` | `netease.resolve` | `url` `type` |
| `/vol` | `preview.control` / `preview.volume` | `action` `volume` `positionMs` |

## 参数明细

### /album

- `netease.album` — 专辑详情

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 否 | `""` | 专辑 id |

### /amll

- `preview.reconnectAmll` — 重连 AMLL

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

- `preview.testAmll` — AMLL 测试推送

无参数。

- `preview.amllConfig` — AMLL 连接配置

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `patch` | 对象 | 否 | — | 要改的配置（enabled/url/port/autoReconnect） |

- `amll.status` — AMLL 连接状态

无参数。

- `amll.connect` — 连接 AMLL

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `url` | 文本 | 否 | — | WebSocket 地址 |
| `opts` | 对象 | 否 | `{}` | 附加选项 |

- `amll.reconnect` — 强制重连 AMLL

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

- `amll.disconnect` — 断开 AMLL

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

- `amll.command` — 向 AMLL 发控制指令

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `command` | 对象 | 是 | — | 指令对象 |

- `amll.clear` — 清空 AMLL 显示

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

### /artist

- `netease.artistTop` — 歌手热门歌曲

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌手 id |
| `limit` | 数字 | 否 | `30` | 条数 |

- `netease.artistAlbums` — 歌手专辑

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌手 id |
| `limit` | 数字 | 否 | — | 条数 |
| `offset` | 数字 | 否 | `0` | 偏移 |

- `netease.artistAll` — 歌手全部歌曲

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌手 id |
| `max` | 数字 | 否 | `300` | 上限 |

### /cache

- `cache.stats` — 缓存统计

无参数。

### /cancel

- `tasks.cancel` — 取消任务

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

### /config

- `config.get` — 读取配置

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `scope` | 文本 | 否 | `"full"` | 可选值：`full` / `web`；视图 |

- `config.set` — 更新配置

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `patch` | 对象 | 是 | — | 要合并写入的配置片段 |
| `mode` | 文本 | 否 | `"api"` | 可选值：`web` / `api` / `cli`；调用来源 |

### /cover

- `preview.setAmllCoverVersion` — 切换 AMLL 动态封面版本

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `version` | 文本 | 是 | — | 可选值：`apple` / `spotify`；apple / spotify |

### /download

- `tasks.create` — 创建下载任务

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `songs` | 数组 | 是 | — | 至少 1 项；歌曲对象或 id 数组 |
| `label` | 文本 | 否 | `"批量下载"` | 任务名 |
| `subDir` | 文本 | 否 | `""` | 输出子目录（整专辑） |
| `force` | 布尔 | 否 | `false` | 强制重下 |
| `source` | 文本 | 否 | `""` | 指定音源 |
| `quality` | 文本 | 否 | `""` | 本次音质 |
| `album` | 布尔 | 否 | `false` | 整专辑（动态封面按专辑策略） |
| `cover` | 布尔 | 否 | — | 仅显式 false 关闭动态封面 |
| `verify` | 布尔 | 否 | — | 仅显式 false 关闭下载后自检 |
| `reqId` | 文本 | 否 | `""` | 发起请求的链路号（server req.id） |

- `download.create` — 创建下载任务

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `songs` | 数组 | 是 | — | 至少 1 项；歌曲对象数组 |
| `label` | 文本 | 否 | `"程序化下载"` | 任务名 |
| `subDir` | 文本 | 否 | `""` | 输出子目录 |
| `force` | 布尔 | 否 | `false` | 忽略已下载记录强制重下 |
| `source` | 文本 | 否 | `""` | 指定音源 |
| `quality` | 文本 | 否 | `""` | 本次音质 |
| `album` | 布尔 | 否 | `false` | 整专辑任务 |
| `cover` | 布尔 | 否 | — | 动态封面开关（仅显式 false 关闭） |
| `verify` | 布尔 | 否 | — | 下载后自检开关（仅显式 false 关闭） |
| `reqId` | 文本 | 否 | `""` | 链路号 |
| `manager` | 对象 | 否 | — | 自定义 DownloadManager（程序化调用用，HTTP 不传） |

### /errors

- `errors.list` — 错误日志列表

无参数。

- `errors.remove` — 删除失败记录

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 否 | — | 单条 id |
| `ids` | 数组 | 否 | — | 批量 id |
| `all` | 布尔 | 否 | `false` | 清空全部 |

- `errors.redownload` — 重下失败歌曲

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `ids` | 数组 | 是 | — | 至少 1 项；要重下的歌曲 id 数组 |
| `source` | 文本 | 否 | `""` | 指定音源（留空自动） |
| `quality` | 文本 | 否 | `""` | 指定音质（留空按配置） |

### /fm

- `fm.start` — 私人FM一键开台

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `play` | 布尔 | 否 | `true` | 立即播新推的第一首 |

- `fm.stop` — 关闭私人FM自动续推

无参数。

- `fm.status` — 私人FM续推状态

无参数。

- `fm.push` — 手动再推一批私人FM

无参数。

### /jobs

- `tasks.get` — 任务详情

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

### /library

- `library.list` — 音乐库列表

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `downloadDir` | 文本 | 否 | — | 覆盖下载目录（默认读配置） |

- `library.remove` — 删除音乐库条目

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；歌曲 id / 本地记录 id |

- `library.redownload` — 音乐库重下

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `ids` | 数组 | 是 | — | 至少 1 项；记录 id 数组 |

### /listen-together

- `lt.status` — 一起听状态

无参数。

- `lt.create` — 创建一起听房间

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `force` | 布尔 | 否 | — | 已有房间时是否强制重建（默认返回现有房间） |

- `lt.join` — 加入一起听房间

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `link` | 文本 | 否 | — | 邀请链接（长链 / 分享文案 / 163cn.tv 短链） |
| `roomId` | 文本 | 否 | — | 房间 id（与 inviterId 一起用） |
| `inviterId` | 文本 | 否 | — | 邀请人用户 id（与 roomId 一起用） |

- `lt.leave` — 退出一起听房间

无参数。

- `lt.report` — 上报播放指令

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `commandType` | 文本 | 是 | — | 可选值：`GOTO` / `PLAY` / `PAUSE` / `SEEK` / `PROGRESS`；指令类型 |
| `songId` | 文本 | 否 | — | 网易云歌曲 id（留空用当前播放曲） |
| `progress` | 数字 | 否 | — | 进度（毫秒，留空用当前进度） |
| `playStatus` | 文本 | 否 | — | 可选值：`PLAY` / `PAUSE`；播放状态 PLAY / PAUSE（留空按当前状态） |

- `lt.push` — 把本机当前播放推送给对端（双人房）

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `songId` | 文本 | 否 | — | 网易云歌曲 id（留空用当前播放曲） |
| `progress` | 数字 | 否 | — | 进度（毫秒，留空用当前进度） |
| `playStatus` | 文本 | 否 | — | 可选值：`PLAY` / `PAUSE`；播放状态 PLAY / PAUSE（留空按当前状态） |

- `lt.playlist.sync` — 同步房间播放列表到本机队列并预缓存歌曲（双人房）

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `precache` | 布尔 | 否 | — | 是否后台预缓存队列歌曲（默认 true；false 关闭） |
| `limit` | 数字 | 否 | — | 最小 1；最大 200；整数；最多预缓存前多少首（留空 = 全部） |

- `lt.invites.scan` — 扫描私信里的一起听邀请

无参数。

- `lt.multi.create` — 创建多人一起听房间

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `songId` | 文本 | 否 | — | 起始歌曲的网易云 id（留空用当前播放曲；必须是非 0 的数字 id） |
| `type` | 数字 | 否 | — | 最小 1；最大 2；整数；房间类型：1 私密好友房（默认，也是唯一支持的类型） |
| `force` | 布尔 | 否 | — | 已有房间时是否强制重建（默认返回现有房间） |

- `lt.multi.join` — 加入多人一起听房间

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `link` | 文本 | 否 | — | 多人房邀请链接（multishare 长链 / 分享文案 / 163cn.tv 短链） |
| `roomId` | 文本 | 否 | — | 多人房 roomId（与 inviterUid 一起用） |
| `inviterUid` | 文本 | 否 | — | 邀请人用户 id（与 roomId 一起用） |

- `lt.match.start` — 开始陌生人随机匹配

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `songId` | 文本 | 否 | — | 匹配用的网易云歌曲 id（留空用当前播放曲） |
| `type` | 数字 | 否 | — | 最小 1；最大 2；整数；匹配类型：2 陌生人房（默认）/ 1 好友房 |

- `lt.match.cancel` — 取消进行中的随机匹配

无参数。

- `lt.match.status` — 随机匹配状态

无参数。

- `lt.match.ack` — 确认官方匹配通知（inviterUid=0）并进房

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `roomId` | 文本 | 是 | — | 匹配通知里的房间 roomId |

- `lt.multi.leave` — 离开多人一起听房间

无参数。

- `lt.multi.status` — 多人一起听房间状态

无参数。

- `lt.multi.queue` — 多人一起听队列（待播 / 已播）

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `cursor` | 文本 | 否 | — | 待播列表翻页游标 |

- `lt.multi.operate` — 多人房歌曲操作（推歌/置顶/点赞/切歌/红心/移除）

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `operate` | 数字 | 是 | — | 可选值：`1` / `2` / `3` / `4` / `5` / `7`；整数；操作：1 推歌 / 2 置顶 / 3 点赞 / 4 切歌 / 5 红心 / 7 移除 |
| `songId` | 文本 | 否 | — | 网易云歌曲 id（推歌时留空用当前播放曲） |
| `bizId` | 文本 | 否 | — | 队列歌曲的 songBizId（推歌固定 0，可留空） |

- `lt.chat.history` — 房间聊天历史

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `limit` | 数字 | 否 | — | 最小 1；最大 50；整数；返回条数（1~50，默认 50） |
| `cursor` | 文本 | 否 | — | 翻页游标（多人房 HTTP 历史用） |

- `lt.chat.send` — 发送房间聊天消息

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `text` | 文本 | 是 | — | 消息文本（最多 100 字） |

- `lt.im.status` — 聊天 IM 桥状态

无参数。

- `lt.invite.send` — 发私信文本邀请好友（拼当前房间邀请链接）

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `uid` | 文本 | 是 | — | 对方用户 id（纯数字 uid） |

- `lt.invite.contacts` — 最近私信联系人（邀请好友用）

无参数。

### /loop

- `queue.setLoop` — 列表循环

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `value` | 布尔 | 是 | — | 开关 |

### /lyric

- `lyric.get` — 查看歌词

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 否 | — | 歌曲 id（在线取词） |
| `rel` | 文本 | 否 | — | 音乐库相对路径（本地歌词优先） |
| `platform` | 文本 | 否 | `"netease"` | 平台：netease / qishui |
| `offsetMs` | 数字 | 否 | `0` | 在线歌词偏移量（毫秒） |
| `mergeTranslation` | 布尔 | 否 | `true` | 合并翻译行 |

- `lyric.apply` — 平移歌词并回写

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `rel` | 文本 | 是 | — | 音乐库相对路径 |
| `deltaMs` | 数字 | 否 | `0` | 偏移量（正数=歌词延后） |
| `text` | 文本 | 否 | — | 直接写入的歌词文本（留空则按 deltaMs 平移现有歌词） |

- `lyric.refetch` — 重新拉取歌词

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `rel` | 文本 | 是 | — | 音乐库相对路径 |
| `offsetMs` | 数字 | 否 | `0` | 偏移量 |

### /next

- `queue.next` — 下一首

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

### /now

- `queue.now` — 当前播放

无参数。

### /platform

- `search.platform` — 跨平台搜索

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `source` | 文本 | 否 | `"netease"` | 平台 id（qq/kugou/kuwo/migu/netease） |
| `q` | 文本 | 否 | `""` | 关键词 |
| `limit` | 数字 | 否 | `40` | 每页条数 |
| `page` | 数字 | 否 | `1` | 页码 |
| `force` | 布尔 | 否 | `false` | 跳过缓存强制刷新 |

### /play

- `preview.start` — 开始试听

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `song` | 对象 | 否 | — | 歌曲对象 |
| `id` | 文本 | 否 | — | 歌曲 id（无 song 时按 id 查详情） |
| `quality` | 文本 | 否 | — | 试听音质 |
| `source` | 文本 | 否 | — | 指定音源 |
| `reqId` | 文本 | 否 | `""` | 链路号（透传到试听会话） |

- `preview.progress` — 同步试听进度

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `positionMs` | 数字 | 否 | `0` | 播放位置（毫秒） |
| `playing` | 布尔 | 否 | `true` | 是否播放中 |

- `queue.play` — 播放队列第 N 首

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `index` | 数字 | 是 | — | 最小 0；0 基位置 |

- `preview.play` — 播放一首歌

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `song` | 对象 | 否 | — | 歌曲对象（留空则按 id 查详情） |
| `id` | 文本 | 否 | — | 歌曲 id |
| `quality` | 文本 | 否 | — | 试听音质 |
| `source` | 文本 | 否 | — | 指定音源 |
| `reqId` | 文本 | 否 | `""` | 链路号（写入试听会话） |

### /playlist

- `netease.playlist` — 歌单详情

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 否 | `""` | 歌单 id |

### /pp

- `preview.control` — 播放控制

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `action` | 文本 | 是 | — | pause|resume|toggle|stop|seek|volume |
| `volume` | 数字 | 否 | — | 音量 0~1 |
| `positionMs` | 数字 | 否 | — | seek 位置（毫秒） |

- `preview.pause` — 暂停试听

无参数。

- `preview.resume` — 继续试听

无参数。

- `preview.toggle` — 播放/暂停切换

无参数。

### /prev

- `queue.prev` — 上一首

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

### /qmode

- `queue.setMode` — 播放模式

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `mode` | 文本 | 是 | — | sequence / reverse / shuffle（也认中文） |

### /queue

- `queue.snapshot` — 队列快照

无参数。

- `queue.list` — 队列列表

无参数。

- `queue.add` — 加入队列

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `songs` | 数组 | 是 | — | 至少 1 项；歌曲对象数组 |
| `at` | 文本 | 否 | `"end"` | 加入位置：end / next / 数字 |
| `dedupe` | 布尔 | 否 | `true` | 去重 |

- `queue.clear` — 清空队列

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `stop` | 布尔 | 否 | `false` | 同时停止播放 |

- `queue.removeAt` — 按位置移除

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `index` | 数字 | 是 | — | 最小 0；0 基位置 |

- `queue.remove` — 按 uid 移除

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `uid` | 文本 | 是 | — | 歌曲 uid |

- `queue.focus` — 只移动当前指针

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `index` | 数字 | 是 | — | 最小 0；0 基位置 |

### /resume

- `tasks.resume` — 继续未完成任务

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

### /search

- `search.query` — 网易云搜索

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `q` | 文本 | 否 | `""` | 关键词 |
| `type` | 数字 | 否 | `1` | 1 单曲 / 10 专辑 / 1000 歌单 / 100 歌手 |
| `limit` | 数字 | 否 | `30` | 条数 |
| `offset` | 数字 | 否 | `0` | 偏移 |

### /seek

- `preview.control` — 播放控制

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `action` | 文本 | 是 | — | pause|resume|toggle|stop|seek|volume |
| `volume` | 数字 | 否 | — | 音量 0~1 |
| `positionMs` | 数字 | 否 | — | seek 位置（毫秒） |

- `preview.seek` — 跳转进度

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `positionMs` | 数字 | 是 | — | 最小 0；位置（毫秒） |

### /status

- `preview.status` — 试听状态

无参数。

- `sources.list` — 音源列表

无参数。

### /stop

- `preview.stop` — 停止试听

无参数。

- `preview.control` — 播放控制

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `action` | 文本 | 是 | — | pause|resume|toggle|stop|seek|volume |
| `volume` | 数字 | 否 | — | 音量 0~1 |
| `positionMs` | 数字 | 否 | — | seek 位置（毫秒） |

### /tasks

- `tasks.list` — 任务列表

无参数。

- `tasks.get` — 任务详情

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

### /url

- `netease.resolve` — 解析链接/ID

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `url` | 文本 | 否 | `""` | 链接或数字 id |
| `type` | 文本 | 否 | `""` | 显式指定类型（album/playlist/song/artist） |

### /vol

- `preview.control` — 播放控制

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `action` | 文本 | 是 | — | pause|resume|toggle|stop|seek|volume |
| `volume` | 数字 | 否 | — | 音量 0~1 |
| `positionMs` | 数字 | 否 | — | seek 位置（毫秒） |

- `preview.volume` — 设置音量

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `volume` | 数字 | 是 | — | 最小 0；最大 1；音量 0~1 |

