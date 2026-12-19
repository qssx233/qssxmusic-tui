# ops 操作参考（自动生成，请勿手改）

> 由 `tools/gen-ops.js` 从 `ops/` 注册表的参数 schema 生成；
> 修改操作定义后运行 `npm run docs:ops` 更新，`npm run doctor` 会检查是否过期。

当前共 **202** 个操作。返回统一为 `{ ok, data, error, code, hint }`：
`ok=true` 时业务数据在 `data`；失败时 `error` 为原因、`code` 为错误码（如 `EINVAL` / `OP_NOT_FOUND`）。

## 一览

| 操作 | 域 | 说明 | 对应 CLI 命令 |
|---|---|---|---|
| `config.get` | config | 读取配置：读取完整配置（scope=full）或网页端脱敏视图（scope=web） | `/config` |
| `config.set` | config | 更新配置：局部更新配置并落盘（web 模式走白名单与归一化；cookie 留空不覆盖） | `/config` |
| `config.export` | config | 导出配置与数据：备份包含 config.json（凭证默认脱敏）+ library.json + subscriptions.json；格式 qssx-music-backup v1 | — |
| `config.import` | config | 导入配置与数据：合并语义：配置按块合并、音乐库/订阅只补本机没有的条目；不会删除本机数据 | — |
| `backup.create` | config | 一键备份：把配置（默认脱敏）+ 音乐库索引 + 追更订阅写到 data/backups/backup-<时间>.json | — |
| `backup.list` | config | 备份列表 | — |
| `library.list` | library | 音乐库列表：列出音乐库中文件仍存在的条目，并附缺失数与统计 | `/library` |
| `library.remove` | library | 删除音乐库条目：删除记录对应的音频与歌词文件，并从下载库移除 | `/library` |
| `library.redownload` | library | 音乐库重下：按音乐库记录创建强制重下任务（支持本地导入记录按名称反查） | `/library` |
| `errors.list` | errors | 错误日志列表：列出持久化的下载失败记录与统计 | `/errors` |
| `errors.remove` | errors | 删除失败记录：删除单条（id）或批量（ids）失败记录；all=true 清空全部 | `/errors` |
| `errors.redownload` | errors | 重下失败歌曲：按错误日志记录创建强制重下任务，并把对应记录从错误日志移除 | `/errors` |
| `tasks.create` | tasks | 创建下载任务：创建批量下载任务；歌曲可传对象或 id（id 需在最近解析结果里） | `/download` |
| `tasks.list` | tasks | 任务列表：列出下载任务快照（含已完成与已取消） | `/tasks` |
| `tasks.get` | tasks | 任务详情：按 taskId 查询任务快照 | `/tasks` / `/jobs` |
| `tasks.cancel` | tasks | 取消任务：取消运行中的下载任务，返回取消后的状态 | `/cancel` |
| `tasks.resume` | tasks | 继续未完成任务：从落盘快照继续一个中断/取消的任务，只下载还没处理过的歌曲（复用 .part 断点） | `/resume` |
| `tasks.remove` | tasks | 移除任务快照：从内存与磁盘删除一个已结束的任务记录（不删除已下载的文件） | — |
| `preview.status` | preview | 试听状态：返回当前试听会话状态 | `/status` |
| `preview.start` | preview | 开始试听：开始试听一首歌（song 对象或 id）；可在设置里关闭试听功能 | `/play` |
| `preview.progress` | preview | 同步试听进度：把播放位置 / 播放状态同步给试听模块（AMLL 已连接时一并推送） | `/play` |
| `preview.stop` | preview | 停止试听：停止当前试听会话并返回结果 | `/stop` |
| `preview.control` | preview | 播放控制：pause / resume / toggle / stop / seek / volume | `/pp` / `/stop` / `/seek` / `/vol` |
| `search.query` | search | 网易云搜索：按关键词搜索歌曲/专辑/歌单/歌手，结果记入最近解析结果 | `/search` |
| `search.platforms` | search | 搜索平台列表：返回可用搜索平台与健康状态 | — |
| `search.platform` | search | 跨平台搜索：按平台搜索歌曲；结果记入最近解析结果供下载用 | `/platform` |
| `netease.album` | netease | 专辑详情：按专辑 id 取详情与曲目，记入最近解析结果 | `/album` |
| `netease.playlist` | netease | 歌单详情：按歌单 id 取详情与曲目，记入最近解析结果 | `/playlist` |
| `netease.resolve` | netease | 解析链接/ID：从网易云链接或纯 id 解析专辑/歌单/单曲/歌手，返回 type 与 data | `/url` |
| `files.list` | files | 下载目录文件列表：递归扫描下载目录中的音频文件，按修改时间倒序返回 | — |
| `sources.list` | sources | 音源列表：返回跨平台音源列表与默认回退顺序 | `/status` |
| `cache.stats` | cache | 缓存统计：返回 search/detail/lyric/url 分域缓存的命中率/条目数/上限/TTL | `/cache` |
| `cache.clear` | cache | 清空缓存：清空全部内存缓存（TTLCache 代际号递增，在途旧请求不再写回） | — |
| `netease.loginStatus` | netease | 网易云登录状态 | — |
| `netease.songDetail` | netease | 歌曲详情：按 200 一批查详情，始终返回数组 | — |
| `netease.artistTop` | netease | 歌手热门歌曲 | `/artist` |
| `netease.artistAlbums` | netease | 歌手专辑 | `/artist` |
| `netease.artistAll` | netease | 歌手全部歌曲 | `/artist` |
| `netease.userPlaylists` | netease | 用户歌单 | — |
| `netease.likedSongs` | netease | 我喜欢的音乐 | — |
| `netease.dailySongs` | netease | 每日推荐 | — |
| `netease.currentUid` | netease | 当前登录 uid | — |
| `netease.myPlaylists` | netease | 我的歌单 | — |
| `lyric.get` | lyric | 查看歌词 | `/lyric` |
| `lyric.apply` | lyric | 平移歌词并回写 | `/lyric` |
| `lyric.refetch` | lyric | 重新拉取歌词 | `/lyric` |
| `lyric.ttml` | lyric | 获取逐词歌词（TTML） | — |
| `lyrics.batchStart` | lyric | 批量补歌词 | — |
| `lyrics.batchStatus` | lyric | 批量补歌词进度 | — |
| `lyrics.batchList` | lyric | 批量补歌词任务列表 | — |
| `lyrics.batchCancel` | lyric | 取消批量补歌词 | — |
| `qishui.qrGenerate` | qishui | 生成汽水登录二维码 | — |
| `qishui.qrCheck` | qishui | 轮询汽水扫码状态 | — |
| `qishui.loginStatus` | qishui | 汽水登录状态 | — |
| `qishui.logout` | qishui | 退出汽水登录 | — |
| `url.resolve` | url | 解析直链：返回 { url, source, level, headers } | — |
| `download.create` | download | 创建下载任务 | `/download` |
| `queue.snapshot` | queue | 队列快照 | `/queue` |
| `queue.list` | queue | 队列列表 | `/queue` |
| `queue.now` | queue | 当前播放 | `/now` |
| `queue.timeInfo` | queue | 队列时间统计 | — |
| `queue.add` | queue | 加入队列 | `/queue` |
| `queue.clear` | queue | 清空队列 | `/queue` |
| `queue.removeAt` | queue | 按位置移除 | `/queue` |
| `queue.remove` | queue | 按 uid 移除 | `/queue` |
| `queue.play` | queue | 播放队列第 N 首 | `/play` |
| `queue.focus` | queue | 只移动当前指针 | `/queue` |
| `queue.next` | queue | 下一首 | `/next` |
| `queue.prev` | queue | 上一首 | `/prev` |
| `queue.setMode` | queue | 播放模式 | `/qmode` |
| `queue.setLoop` | queue | 列表循环 | `/loop` |
| `queue.setAutoNext` | queue | 自动下一首 | — |
| `queue.flush` | queue | 立即写盘 | — |
| `preview.play` | preview | 播放一首歌 | `/play` |
| `preview.pause` | preview | 暂停试听 | `/pp` |
| `preview.resume` | preview | 继续试听 | `/pp` |
| `preview.toggle` | preview | 播放/暂停切换 | `/pp` |
| `preview.seek` | preview | 跳转进度 | `/seek` |
| `preview.volume` | preview | 设置音量 | `/vol` |
| `preview.notePlayed` | preview | 记录重复播放 | — |
| `preview.setAmllCoverVersion` | preview | 切换 AMLL 动态封面版本 | `/cover` |
| `preview.reconnectAmll` | preview | 重连 AMLL | `/amll` |
| `preview.testAmll` | preview | AMLL 测试推送 | `/amll` |
| `preview.openStream` | preview | 打开试听音频流 | — |
| `preview.amllConfig` | preview | AMLL 连接配置 | `/amll` |
| `amll.status` | amll | AMLL 连接状态 | `/amll` |
| `amll.connect` | amll | 连接 AMLL | `/amll` |
| `amll.reconnect` | amll | 强制重连 AMLL | `/amll` |
| `amll.disconnect` | amll | 断开 AMLL | `/amll` |
| `amll.command` | amll | 向 AMLL 发控制指令 | `/amll` |
| `amll.clear` | amll | 清空 AMLL 显示 | `/amll` |
| `cover.status` | cover | 动态封面状态 | — |
| `cover.report` | cover | 动态封面可用性 | — |
| `cover.fetch` | cover | 拉取动态封面 | — |
| `cover.fetchBoth` | cover | 一次抓两版 | — |
| `cover.switch` | cover | 切换封面版本 | — |
| `cover.remove` | cover | 删除动态封面 | — |
| `cover.frame` | cover | 抽取封面首帧 | — |
| `cover.stats` | cover | 动态封面统计 | — |
| `cover.amllSettings` | cover | AMLL 动态封面设置 | — |
| `cover.view` | cover | 动态封面前端视图 | — |
| `cover.login` | cover | 抓取凭证登录 | — |
| `pack.create` | pack | 打包选中文件：返回 entries/zipName；HTTP 路由据此流式输出 zip | — |
| `library.find` | library | 按 id 查库 | — |
| `library.has` | library | 是否已下载 | — |
| `library.stats` | library | 音乐库统计 | — |
| `library.importFromDisk` | library | 从下载目录补录 | — |
| `library.relabel` | library | 重新探测标签 | — |
| `library.upsert` | library | 更新库记录 | — |
| `library.duplicates` | library | 重复文件检测：先按文件大小分桶，同大小的再算 SHA-1；内容完全相同的归为一组，给出可回收空间 | — |
| `library.rename` | library | 批量重命名：只改文件名不改目录；目标已存在或重名的标记为 conflict 并跳过；执行后同步更新 library.json | — |
| `library.exportPlaylist` | library | 导出歌单（M3U / PLS）：路径写成相对歌单文件的相对路径；存放在 下载目录/_playlists/ 下 | — |
| `library.playlists` | library | 已导出歌单列表 | — |
| `errors.find` | errors | 查失败记录 | — |
| `errors.stats` | errors | 失败统计 | — |
| `audioCache.stats` | audioCache | 缓存统计 | — |
| `audioCache.clear` | audioCache | 清空缓存 | — |
| `audioCache.prune` | audioCache | 按容量淘汰 | — |
| `audioCache.remove` | audioCache | 移除单曲缓存 | — |
| `audioCache.lookup` | audioCache | 查缓存文件 | — |
| `audioCache.settings` | audioCache | 缓存设置 | — |
| `accounts.list` | accounts | 账号列表 | — |
| `accounts.switch` | accounts | 切换账号 | — |
| `accounts.logout` | accounts | 退出登录 | — |
| `accounts.remove` | accounts | 删除账号 | — |
| `qr.generate` | accounts | 生成登录二维码 | — |
| `qr.check` | accounts | 轮询扫码状态 | — |
| `ncm.scan` | ncm | 扫描 NCM 文件 | — |
| `ncm.convert` | ncm | 批量转换 NCM | — |
| `ncm.selftest` | ncm | NCM 自检 | — |
| `lx.remote` | lx | 拉取远程音源列表 | — |
| `lx.local` | lx | 本地音源列表 | — |
| `lx.download` | lx | 下载音源 | — |
| `lx.import` | lx | 导入音源 | — |
| `lx.toggle` | lx | 启用/停用音源 | — |
| `lx.delete` | lx | 删除音源 | — |
| `lx.test` | lx | 测试音源 | — |
| `provider24.search` | provider24 | 24bit 搜索 | — |
| `provider24.resolve` | provider24 | 24bit 解析直链 | — |
| `qishui.health` | qishui | 汽水音乐健康检查 | — |
| `unm.status` | engine | UNM 代理状态 | — |
| `unm.start` | engine | 启动 UNM 代理 | — |
| `unm.stop` | engine | 停止 UNM 代理 | — |
| `engine.status` | engine | 引擎状态 | — |
| `theme.list` | engine | 网页配色列表 | — |
| `bili.loginStatus` | bili | B 站登录状态 | — |
| `bili.qrGenerate` | bili | B 站扫码二维码 | — |
| `bili.qrCheck` | bili | B 站扫码轮询 | — |
| `bili.accounts` | bili | B 站账号列表 | — |
| `bili.accountSwitch` | bili | 切换 B 站账号 | — |
| `bili.accountLogout` | bili | B 站退出登录 | — |
| `bili.accountRemove` | bili | 删除 B 站账号 | — |
| `bili.favorites` | bili | 收藏夹列表 | — |
| `bili.favList` | bili | 收藏夹视频 | — |
| `bili.search` | bili | B 站搜索 | — |
| `bili.parse` | bili | 解析 B 站视频 | — |
| `bili.download` | bili | 创建 B 站下载任务 | — |
| `bili.tasks` | bili | B 站任务列表 | — |
| `bili.library` | bili | B 站音乐库 | — |
| `lt.status` | listen | 一起听状态 | `/listen-together` |
| `lt.create` | listen | 创建一起听房间 | `/listen-together` |
| `lt.join` | listen | 加入一起听房间 | `/listen-together` |
| `lt.leave` | listen | 退出一起听房间 | `/listen-together` |
| `lt.report` | listen | 上报播放指令 | `/listen-together` |
| `lt.push` | listen | 把本机当前播放推送给对端（双人房） | `/listen-together` |
| `lt.playlist.sync` | listen | 同步房间播放列表到本机队列并预缓存歌曲（双人房） | `/listen-together` |
| `lt.invites.scan` | listen | 扫描私信里的一起听邀请 | `/listen-together` |
| `lt.multi.create` | listen | 创建多人一起听房间 | `/listen-together` |
| `lt.multi.join` | listen | 加入多人一起听房间 | `/listen-together` |
| `lt.match.start` | listen | 开始陌生人随机匹配 | `/listen-together` |
| `lt.match.cancel` | listen | 取消进行中的随机匹配 | `/listen-together` |
| `lt.match.status` | listen | 随机匹配状态 | `/listen-together` |
| `lt.match.ack` | listen | 确认官方匹配通知（inviterUid=0）并进房 | `/listen-together` |
| `lt.multi.leave` | listen | 离开多人一起听房间 | `/listen-together` |
| `lt.multi.status` | listen | 多人一起听房间状态 | `/listen-together` |
| `lt.multi.queue` | listen | 多人一起听队列（待播 / 已播） | `/listen-together` |
| `lt.multi.operate` | listen | 多人房歌曲操作（推歌/置顶/点赞/切歌/红心/移除） | `/listen-together` |
| `lt.chat.history` | listen | 房间聊天历史 | `/listen-together` |
| `lt.chat.send` | listen | 发送房间聊天消息 | `/listen-together` |
| `lt.im.status` | listen | 聊天 IM 桥状态 | `/listen-together` |
| `lt.invite.send` | listen | 发私信文本邀请好友（拼当前房间邀请链接） | `/listen-together` |
| `lt.invite.contacts` | listen | 最近私信联系人（邀请好友用） | `/listen-together` |
| `fm.start` | fm | 私人FM一键开台：拉一批私人FM歌曲入列并开始播放，同时打开自动续推（队列剩余不足时自动补新歌） | `/fm` |
| `fm.stop` | fm | 关闭私人FM自动续推 | `/fm` |
| `fm.status` | fm | 私人FM续推状态 | `/fm` |
| `fm.push` | fm | 手动再推一批私人FM：不打断正在播的歌，往队尾再补一批私人FM新歌 | `/fm` |
| `fm.personalFm` | fm | 拉取私人FM原始列表 | — |
| `fm.trash` | fm | 私人FM垃圾桶（不喜欢）：标记后短期内不再推这首歌 | — |
| `maintenance.albumOrganize` | maintenance | 专辑整理（tools/album-organize）：起后台任务跑 tools/album-organize.js：先出方案（plan JSON），apply=true 才真正移动/改标签/改名 | — |
| `maintenance.fileIntegrity` | maintenance | 文件完整性检测（tools/file-integrity）：起后台任务跑 tools/file-integrity.js，结果清单写到 data/integrity-<时间>.json | — |
| `maintenance.lrcAudit` | maintenance | 歌词体检（tools/lrc-audit）：只读扫描 .lrc：编码 / 无时间戳 / 广告行 / 署名行 / 越界 / 乱序等，清单写到 data/lrc-plan-<时间>.json | — |
| `maintenance.lrcFix` | maintenance | 歌词修复（tools/lrc-fix）：按体检清单修 LRC：去 BOM、剥署名/广告行、丢越界行、去重 | — |
| `maintenance.jobs` | maintenance | 维护任务列表 | — |
| `maintenance.job` | maintenance | 维护任务详情 | — |
| `maintenance.cancel` | maintenance | 取消维护任务 | — |
| `maintenance.tools` | maintenance | 维护工具清单 | — |
| `subscriptions.list` | subscriptions | 订阅追更列表：列出收藏歌单 / 关注歌手的追更订阅及其上次检查结果 | — |
| `subscriptions.add` | subscriptions | 新增追更订阅：订阅时拉一次当前曲目作为基线，之后只把新出现的曲目入队下载；重复订阅会刷新基线 | — |
| `subscriptions.remove` | subscriptions | 取消追更订阅 | — |
| `subscriptions.check` | subscriptions | 立即检查订阅更新：逐个拉取订阅对象的最新曲目，新曲目按设置自动建下载任务 | — |
| `scheduler.status` | scheduler | 定时任务状态：调度器开关、下次运行时间、上次运行结果（订阅追更 / 缓存清理 / 定时自检） | — |
| `scheduler.run` | scheduler | 立即运行定时任务：手动触发调度器里的任务；cache 会淘汰 data/cache/audio 超额部分并清 data/browser-profile 垃圾，check 对音乐库跑 song-sync | — |

## config

### `config.get` — 读取配置

读取完整配置（scope=full）或网页端脱敏视图（scope=web）

对应 CLI 命令：`/config`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `scope` | 文本 | 否 | `"full"` | 可选值：`full` / `web`；视图 |

### `config.set` — 更新配置

局部更新配置并落盘（web 模式走白名单与归一化；cookie 留空不覆盖）

对应 CLI 命令：`/config`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `patch` | 对象 | 是 | — | 要合并写入的配置片段 |
| `mode` | 文本 | 否 | `"api"` | 可选值：`web` / `api` / `cli`；调用来源 |

### `config.export` — 导出配置与数据

备份包含 config.json（凭证默认脱敏）+ library.json + subscriptions.json；格式 qssx-music-backup v1

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `includeSecrets` | 布尔 | 否 | `false` | true=包含明文凭证（cookie / token / 账号），请妥善保管；默认 false 脱敏 |
| `save` | 布尔 | 否 | `false` | true=同时把备份写到 data/backups/（等同 backup.create） |

### `config.import` — 导入配置与数据

合并语义：配置按块合并、音乐库/订阅只补本机没有的条目；不会删除本机数据

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `bundle` | 对象 | 否 | — | 备份包对象（与 file 二选一） |
| `file` | 文本 | 否 | — | data/backups 下的备份文件名（与 bundle 二选一） |
| `withSecrets` | 布尔 | 否 | `true` | true=允许写入备份包里的凭证（脱敏包里的空凭证不会覆盖本机已有凭证）；默认 true |

### `backup.create` — 一键备份

把配置（默认脱敏）+ 音乐库索引 + 追更订阅写到 data/backups/backup-<时间>.json

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `includeSecrets` | 布尔 | 否 | `false` | true=包含明文凭证；默认 false 脱敏 |

### `backup.list` — 备份列表

无参数。

## library

### `library.list` — 音乐库列表

列出音乐库中文件仍存在的条目，并附缺失数与统计

对应 CLI 命令：`/library`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `downloadDir` | 文本 | 否 | — | 覆盖下载目录（默认读配置） |

### `library.remove` — 删除音乐库条目

删除记录对应的音频与歌词文件，并从下载库移除

对应 CLI 命令：`/library`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；歌曲 id / 本地记录 id |

### `library.redownload` — 音乐库重下

按音乐库记录创建强制重下任务（支持本地导入记录按名称反查）

对应 CLI 命令：`/library`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `ids` | 数组 | 是 | — | 至少 1 项；记录 id 数组 |

### `library.find` — 按 id 查库

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌曲 id |

### `library.has` — 是否已下载

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌曲 id |

### `library.stats` — 音乐库统计

无参数。

### `library.importFromDisk` — 从下载目录补录

无参数。

### `library.relabel` — 重新探测标签

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `limit` | 数字 | 否 | `30` | 最多探测多少首 |

### `library.upsert` — 更新库记录

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `item` | 对象 | 是 | — | 歌曲记录 |

### `library.duplicates` — 重复文件检测

先按文件大小分桶，同大小的再算 SHA-1；内容完全相同的归为一组，给出可回收空间

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `dir` | 文本 | 否 | — | 额外扫描的目录（可选；默认只扫音乐库里还在盘上的文件） |

### `library.rename` — 批量重命名

只改文件名不改目录；目标已存在或重名的标记为 conflict 并跳过；执行后同步更新 library.json

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `template` | 文本 | 否 | — | 文件名模板，可用 {index} {title} {artist} {album} {id}（默认取配置 filenameTemplate） |
| `ids` | 数组 | 否 | — | 只处理这些歌曲 id（省略 = 整个音乐库） |
| `apply` | 布尔 | 否 | `false` | true=真改名（连带 .lrc 与动态封面 sidecar）；默认 false 只出方案 |

### `library.exportPlaylist` — 导出歌单（M3U / PLS）

路径写成相对歌单文件的相对路径；存放在 下载目录/_playlists/ 下

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `format` | 文本 | 否 | `"m3u"` | m3u 或 pls（默认 m3u） |
| `name` | 文本 | 否 | — | 歌单文件名（不含扩展名；默认按时间生成） |
| `ids` | 数组 | 否 | — | 只导出这些歌曲 id（省略 = 整个音乐库） |
| `out` | 文本 | 否 | — | 自定义输出路径（必须位于下载目录内；省略 = 下载目录/_playlists/<name>.<ext>） |

### `library.playlists` — 已导出歌单列表

无参数。

## errors

### `errors.list` — 错误日志列表

列出持久化的下载失败记录与统计

对应 CLI 命令：`/errors`

无参数。

### `errors.remove` — 删除失败记录

删除单条（id）或批量（ids）失败记录；all=true 清空全部

对应 CLI 命令：`/errors`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 否 | — | 单条 id |
| `ids` | 数组 | 否 | — | 批量 id |
| `all` | 布尔 | 否 | `false` | 清空全部 |

### `errors.redownload` — 重下失败歌曲

按错误日志记录创建强制重下任务，并把对应记录从错误日志移除

对应 CLI 命令：`/errors`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `ids` | 数组 | 是 | — | 至少 1 项；要重下的歌曲 id 数组 |
| `source` | 文本 | 否 | `""` | 指定音源（留空自动） |
| `quality` | 文本 | 否 | `""` | 指定音质（留空按配置） |

### `errors.find` — 查失败记录

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌曲 id |

### `errors.stats` — 失败统计

无参数。

## tasks

### `tasks.create` — 创建下载任务

创建批量下载任务；歌曲可传对象或 id（id 需在最近解析结果里）

对应 CLI 命令：`/download`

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

### `tasks.list` — 任务列表

列出下载任务快照（含已完成与已取消）

对应 CLI 命令：`/tasks`

无参数。

### `tasks.get` — 任务详情

按 taskId 查询任务快照

对应 CLI 命令：`/tasks`、`/jobs`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

### `tasks.cancel` — 取消任务

取消运行中的下载任务，返回取消后的状态

对应 CLI 命令：`/cancel`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

### `tasks.resume` — 继续未完成任务

从落盘快照继续一个中断/取消的任务，只下载还没处理过的歌曲（复用 .part 断点）

对应 CLI 命令：`/resume`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

### `tasks.remove` — 移除任务快照

从内存与磁盘删除一个已结束的任务记录（不删除已下载的文件）

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

## preview

### `preview.status` — 试听状态

返回当前试听会话状态

对应 CLI 命令：`/status`

无参数。

### `preview.start` — 开始试听

开始试听一首歌（song 对象或 id）；可在设置里关闭试听功能

对应 CLI 命令：`/play`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `song` | 对象 | 否 | — | 歌曲对象 |
| `id` | 文本 | 否 | — | 歌曲 id（无 song 时按 id 查详情） |
| `quality` | 文本 | 否 | — | 试听音质 |
| `source` | 文本 | 否 | — | 指定音源 |
| `reqId` | 文本 | 否 | `""` | 链路号（透传到试听会话） |

### `preview.progress` — 同步试听进度

把播放位置 / 播放状态同步给试听模块（AMLL 已连接时一并推送）

对应 CLI 命令：`/play`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `positionMs` | 数字 | 否 | `0` | 播放位置（毫秒） |
| `playing` | 布尔 | 否 | `true` | 是否播放中 |

### `preview.stop` — 停止试听

停止当前试听会话并返回结果

对应 CLI 命令：`/stop`

无参数。

### `preview.control` — 播放控制

pause / resume / toggle / stop / seek / volume

对应 CLI 命令：`/pp`、`/stop`、`/seek`、`/vol`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `action` | 文本 | 是 | — | pause|resume|toggle|stop|seek|volume |
| `volume` | 数字 | 否 | — | 音量 0~1 |
| `positionMs` | 数字 | 否 | — | seek 位置（毫秒） |

### `preview.play` — 播放一首歌

对应 CLI 命令：`/play`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `song` | 对象 | 否 | — | 歌曲对象（留空则按 id 查详情） |
| `id` | 文本 | 否 | — | 歌曲 id |
| `quality` | 文本 | 否 | — | 试听音质 |
| `source` | 文本 | 否 | — | 指定音源 |
| `reqId` | 文本 | 否 | `""` | 链路号（写入试听会话） |

### `preview.pause` — 暂停试听

对应 CLI 命令：`/pp`

无参数。

### `preview.resume` — 继续试听

对应 CLI 命令：`/pp`

无参数。

### `preview.toggle` — 播放/暂停切换

对应 CLI 命令：`/pp`

无参数。

### `preview.seek` — 跳转进度

对应 CLI 命令：`/seek`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `positionMs` | 数字 | 是 | — | 最小 0；位置（毫秒） |

### `preview.volume` — 设置音量

对应 CLI 命令：`/vol`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `volume` | 数字 | 是 | — | 最小 0；最大 1；音量 0~1 |

### `preview.notePlayed` — 记录重复播放

无参数。

### `preview.setAmllCoverVersion` — 切换 AMLL 动态封面版本

对应 CLI 命令：`/cover`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `version` | 文本 | 是 | — | 可选值：`apple` / `spotify`；apple / spotify |

### `preview.reconnectAmll` — 重连 AMLL

对应 CLI 命令：`/amll`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

### `preview.testAmll` — AMLL 测试推送

对应 CLI 命令：`/amll`

无参数。

### `preview.openStream` — 打开试听音频流

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `range` | 文本 | 否 | — | HTTP Range 头 |

### `preview.amllConfig` — AMLL 连接配置

对应 CLI 命令：`/amll`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `patch` | 对象 | 否 | — | 要改的配置（enabled/url/port/autoReconnect） |

## search

### `search.query` — 网易云搜索

按关键词搜索歌曲/专辑/歌单/歌手，结果记入最近解析结果

对应 CLI 命令：`/search`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `q` | 文本 | 否 | `""` | 关键词 |
| `type` | 数字 | 否 | `1` | 1 单曲 / 10 专辑 / 1000 歌单 / 100 歌手 |
| `limit` | 数字 | 否 | `30` | 条数 |
| `offset` | 数字 | 否 | `0` | 偏移 |

### `search.platforms` — 搜索平台列表

返回可用搜索平台与健康状态

无参数。

### `search.platform` — 跨平台搜索

按平台搜索歌曲；结果记入最近解析结果供下载用

对应 CLI 命令：`/platform`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `source` | 文本 | 否 | `"netease"` | 平台 id（qq/kugou/kuwo/migu/netease） |
| `q` | 文本 | 否 | `""` | 关键词 |
| `limit` | 数字 | 否 | `40` | 每页条数 |
| `page` | 数字 | 否 | `1` | 页码 |
| `force` | 布尔 | 否 | `false` | 跳过缓存强制刷新 |

## netease

### `netease.album` — 专辑详情

按专辑 id 取详情与曲目，记入最近解析结果

对应 CLI 命令：`/album`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 否 | `""` | 专辑 id |

### `netease.playlist` — 歌单详情

按歌单 id 取详情与曲目，记入最近解析结果

对应 CLI 命令：`/playlist`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 否 | `""` | 歌单 id |

### `netease.resolve` — 解析链接/ID

从网易云链接或纯 id 解析专辑/歌单/单曲/歌手，返回 type 与 data

对应 CLI 命令：`/url`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `url` | 文本 | 否 | `""` | 链接或数字 id |
| `type` | 文本 | 否 | `""` | 显式指定类型（album/playlist/song/artist） |

### `netease.loginStatus` — 网易云登录状态

无参数。

### `netease.songDetail` — 歌曲详情

按 200 一批查详情，始终返回数组

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `ids` | 数组 | 是 | — | 至少 1 项；歌曲 id 数组 |

### `netease.artistTop` — 歌手热门歌曲

对应 CLI 命令：`/artist`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌手 id |
| `limit` | 数字 | 否 | `30` | 条数 |

### `netease.artistAlbums` — 歌手专辑

对应 CLI 命令：`/artist`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌手 id |
| `limit` | 数字 | 否 | — | 条数 |
| `offset` | 数字 | 否 | `0` | 偏移 |

### `netease.artistAll` — 歌手全部歌曲

对应 CLI 命令：`/artist`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌手 id |
| `max` | 数字 | 否 | `300` | 上限 |

### `netease.userPlaylists` — 用户歌单

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `uid` | 文本 | 否 | — | 用户 uid |
| `limit` | 数字 | 否 | — | 条数 |

### `netease.likedSongs` — 我喜欢的音乐

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `uid` | 文本 | 否 | — | 用户 uid |

### `netease.dailySongs` — 每日推荐

无参数。

### `netease.currentUid` — 当前登录 uid

无参数。

### `netease.myPlaylists` — 我的歌单

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `uid` | 文本 | 否 | — | 用户 uid（留空取当前登录账号） |

## files

### `files.list` — 下载目录文件列表

递归扫描下载目录中的音频文件，按修改时间倒序返回

无参数。

## sources

### `sources.list` — 音源列表

返回跨平台音源列表与默认回退顺序

对应 CLI 命令：`/status`

无参数。

## cache

### `cache.stats` — 缓存统计

返回 search/detail/lyric/url 分域缓存的命中率/条目数/上限/TTL

对应 CLI 命令：`/cache`

无参数。

### `cache.clear` — 清空缓存

清空全部内存缓存（TTLCache 代际号递增，在途旧请求不再写回）

无参数。

## lyric

### `lyric.get` — 查看歌词

对应 CLI 命令：`/lyric`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 否 | — | 歌曲 id（在线取词） |
| `rel` | 文本 | 否 | — | 音乐库相对路径（本地歌词优先） |
| `platform` | 文本 | 否 | `"netease"` | 平台：netease / qishui |
| `offsetMs` | 数字 | 否 | `0` | 在线歌词偏移量（毫秒） |
| `mergeTranslation` | 布尔 | 否 | `true` | 合并翻译行 |

### `lyric.apply` — 平移歌词并回写

对应 CLI 命令：`/lyric`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `rel` | 文本 | 是 | — | 音乐库相对路径 |
| `deltaMs` | 数字 | 否 | `0` | 偏移量（正数=歌词延后） |
| `text` | 文本 | 否 | — | 直接写入的歌词文本（留空则按 deltaMs 平移现有歌词） |

### `lyric.refetch` — 重新拉取歌词

对应 CLI 命令：`/lyric`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `rel` | 文本 | 是 | — | 音乐库相对路径 |
| `offsetMs` | 数字 | 否 | `0` | 偏移量 |

### `lyric.ttml` — 获取逐词歌词（TTML）

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 否 | — | 网易云数字 id（在线取词） |
| `rel` | 文本 | 否 | — | 音乐库相对路径（本地同名 .ttml 优先） |
| `save` | 布尔 | 否 | `false` | 把结果写成同名 .ttml 文件 |

### `lyrics.batchStart` — 批量补歌词

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `mode` | 文本 | 否 | `"missing"` | missing（只补缺词）/ all（全部重取并择优） |
| `rels` | 数组 | 否 | — | 限定音乐库相对路径或 id（留空=全库） |
| `limit` | 数字 | 否 | `0` | 最小 0；最多处理多少首（0=不限） |
| `concurrency` | 数字 | 否 | `0` | 并发数（暂无独立开关，用配置里的 lyrics.batchConcurrency） |
| `embed` | 布尔 | 否 | `false` | 同时回写音频内嵌歌词标签 |
| `dryRun` | 布尔 | 否 | `false` | 只统计不写文件 |

### `lyrics.batchStatus` — 批量补歌词进度

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

### `lyrics.batchList` — 批量补歌词任务列表

无参数。

### `lyrics.batchCancel` — 取消批量补歌词

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

## qishui

### `qishui.qrGenerate` — 生成汽水登录二维码

无参数。

### `qishui.qrCheck` — 轮询汽水扫码状态

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `token` | 文本 | 是 | — | 不能为空；二维码 token |

### `qishui.loginStatus` — 汽水登录状态

无参数。

### `qishui.logout` — 退出汽水登录

无参数。

### `qishui.health` — 汽水音乐健康检查

无参数。

## url

### `url.resolve` — 解析直链

返回 { url, source, level, headers }

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `song` | 对象 | 是 | — | 歌曲对象 |
| `quality` | 文本 | 否 | — | 音质（留空用配置） |
| `source` | 文本 | 否 | — | 指定音源（留空走自动换源链） |

## download

### `download.create` — 创建下载任务

对应 CLI 命令：`/download`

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

## queue

### `queue.snapshot` — 队列快照

对应 CLI 命令：`/queue`

无参数。

### `queue.list` — 队列列表

对应 CLI 命令：`/queue`

无参数。

### `queue.now` — 当前播放

对应 CLI 命令：`/now`

无参数。

### `queue.timeInfo` — 队列时间统计

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `positionMs` | 数字 | 否 | `0` | 当前播放位置（毫秒） |

### `queue.add` — 加入队列

对应 CLI 命令：`/queue`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `songs` | 数组 | 是 | — | 至少 1 项；歌曲对象数组 |
| `at` | 文本 | 否 | `"end"` | 加入位置：end / next / 数字 |
| `dedupe` | 布尔 | 否 | `true` | 去重 |

### `queue.clear` — 清空队列

对应 CLI 命令：`/queue`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `stop` | 布尔 | 否 | `false` | 同时停止播放 |

### `queue.removeAt` — 按位置移除

对应 CLI 命令：`/queue`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `index` | 数字 | 是 | — | 最小 0；0 基位置 |

### `queue.remove` — 按 uid 移除

对应 CLI 命令：`/queue`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `uid` | 文本 | 是 | — | 歌曲 uid |

### `queue.play` — 播放队列第 N 首

对应 CLI 命令：`/play`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `index` | 数字 | 是 | — | 最小 0；0 基位置 |

### `queue.focus` — 只移动当前指针

对应 CLI 命令：`/queue`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `index` | 数字 | 是 | — | 最小 0；0 基位置 |

### `queue.next` — 下一首

对应 CLI 命令：`/next`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

### `queue.prev` — 上一首

对应 CLI 命令：`/prev`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

### `queue.setMode` — 播放模式

对应 CLI 命令：`/qmode`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `mode` | 文本 | 是 | — | sequence / reverse / shuffle（也认中文） |

### `queue.setLoop` — 列表循环

对应 CLI 命令：`/loop`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `value` | 布尔 | 是 | — | 开关 |

### `queue.setAutoNext` — 自动下一首

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `value` | 布尔 | 是 | — | 开关 |

### `queue.flush` — 立即写盘

无参数。

## amll

### `amll.status` — AMLL 连接状态

对应 CLI 命令：`/amll`

无参数。

### `amll.connect` — 连接 AMLL

对应 CLI 命令：`/amll`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `url` | 文本 | 否 | — | WebSocket 地址 |
| `opts` | 对象 | 否 | `{}` | 附加选项 |

### `amll.reconnect` — 强制重连 AMLL

对应 CLI 命令：`/amll`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

### `amll.disconnect` — 断开 AMLL

对应 CLI 命令：`/amll`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

### `amll.command` — 向 AMLL 发控制指令

对应 CLI 命令：`/amll`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `command` | 对象 | 是 | — | 指令对象 |

### `amll.clear` — 清空 AMLL 显示

对应 CLI 命令：`/amll`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 附加选项 |

## cover

### `cover.status` — 动态封面状态

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `song` | 对象 | 否 | `{}` | 歌曲对象（可选） |

### `cover.report` — 动态封面可用性

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌曲 id |

### `cover.fetch` — 拉取动态封面

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `song` | 对象 | 是 | — | 歌曲对象 |
| `opts` | 对象 | 否 | `{}` | 抓取选项 |

### `cover.fetchBoth` — 一次抓两版

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `song` | 对象 | 是 | — | 歌曲对象 |
| `opts` | 对象 | 否 | `{}` | 抓取选项 |

### `cover.switch` — 切换封面版本

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `dir` | 文本 | 是 | — | 封面目录 |
| `version` | 文本 | 是 | — | 可选值：`apple` / `spotify`；apple / spotify |

### `cover.remove` — 删除动态封面

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `args` | 数组 | 否 | `[]` | 参数数组 |

### `cover.frame` — 抽取封面首帧

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `song` | 对象 | 是 | — | 歌曲对象 |
| `version` | 文本 | 否 | `""` | apple / spotify |
| `opts` | 对象 | 否 | `{}` | 抽帧选项 |

### `cover.stats` — 动态封面统计

无参数。

### `cover.amllSettings` — AMLL 动态封面设置

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `patch` | 对象 | 否 | `{}` | 要合并的设置 |

### `cover.view` — 动态封面前端视图

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌曲 id |

### `cover.login` — 抓取凭证登录

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `kind` | 文本 | 是 | — | 可选值：`apple` / `spotify`；apple / spotify |
| `opts` | 对象 | 否 | `{}` | 浏览器登录选项 |

## pack

### `pack.create` — 打包选中文件

返回 entries/zipName；HTTP 路由据此流式输出 zip

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `files` | 数组 | 否 | `[]` | 相对文件名数组 |
| `name` | 文本 | 否 | `"音乐下载.zip"` | zip 文件名 |
| `all` | 布尔 | 否 | `false` | 打包下载目录全部音频 |

## audioCache

### `audioCache.stats` — 缓存统计

无参数。

### `audioCache.clear` — 清空缓存

无参数。

### `audioCache.prune` — 按容量淘汰

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 淘汰选项（maxMB 等） |

### `audioCache.remove` — 移除单曲缓存

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `song` | 对象 | 是 | — | 歌曲对象 |

### `audioCache.lookup` — 查缓存文件

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `song` | 对象 | 是 | — | 歌曲对象 |
| `level` | 文本 | 否 | — | 音质 |

### `audioCache.settings` — 缓存设置

无参数。

## accounts

### `accounts.list` — 账号列表

无参数。

### `accounts.switch` — 切换账号

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `userId` | 文本 | 是 | — | 账号 userId |

### `accounts.logout` — 退出登录

无参数。

### `accounts.remove` — 删除账号

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `userId` | 文本 | 是 | — | 账号 userId |

### `qr.generate` — 生成登录二维码

无参数。

### `qr.check` — 轮询扫码状态

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `unikey` | 文本 | 是 | — | 二维码 unikey |

## ncm

### `ncm.scan` — 扫描 NCM 文件

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `dir` | 文本 | 是 | — | 要扫描的目录 |

### `ncm.convert` — 批量转换 NCM

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `files` | 数组 | 是 | — | 至少 1 项；文件绝对路径数组 |
| `outDir` | 文本 | 是 | — | 输出目录 |
| `template` | 文本 | 否 | `""` | 文件名模板 |
| `overwrite` | 布尔 | 否 | `false` | 覆盖已有文件 |

### `ncm.selftest` — NCM 自检

无参数。

## lx

### `lx.remote` — 拉取远程音源列表

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `args` | 数组 | 否 | `[]` | 参数数组 |

### `lx.local` — 本地音源列表

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `args` | 数组 | 否 | `[]` | 参数数组 |

### `lx.download` — 下载音源

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `args` | 数组 | 否 | `[]` | 参数数组 |

### `lx.import` — 导入音源

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `args` | 数组 | 否 | `[]` | 参数数组 |

### `lx.toggle` — 启用/停用音源

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `args` | 数组 | 否 | `[]` | 参数数组 |

### `lx.delete` — 删除音源

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `args` | 数组 | 否 | `[]` | 参数数组 |

### `lx.test` — 测试音源

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `args` | 数组 | 否 | `[]` | 参数数组 |

## provider24

### `provider24.search` — 24bit 搜索

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `q` | 文本 | 是 | — | 关键词 |
| `page` | 数字 | 否 | `1` | 页码 |
| `force` | 布尔 | 否 | `false` | 忽略 enabled 开关 |

### `provider24.resolve` — 24bit 解析直链

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌曲 id |
| `name` | 文本 | 否 | `""` | 歌名 |
| `artist` | 文本 | 否 | `""` | 歌手 |
| `album` | 文本 | 否 | `""` | 专辑 |
| `quality` | 文本 | 否 | `"24bit-192"` | 24bit-192 / 24bit-96 / 16bit |

## engine

### `unm.status` — UNM 代理状态

无参数。

### `unm.start` — 启动 UNM 代理

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `opts` | 对象 | 否 | `{}` | 启动选项 |

### `unm.stop` — 停止 UNM 代理

无参数。

### `engine.status` — 引擎状态

无参数。

### `theme.list` — 网页配色列表

无参数。

## bili

### `bili.loginStatus` — B 站登录状态

无参数。

### `bili.qrGenerate` — B 站扫码二维码

无参数。

### `bili.qrCheck` — B 站扫码轮询

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `key` | 文本 | 是 | — | qrcodeKey |

### `bili.accounts` — B 站账号列表

无参数。

### `bili.accountSwitch` — 切换 B 站账号

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `mid` | 文本 | 是 | — | 账号 mid |

### `bili.accountLogout` — B 站退出登录

无参数。

### `bili.accountRemove` — 删除 B 站账号

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `mid` | 文本 | 是 | — | 账号 mid |

### `bili.favorites` — 收藏夹列表

无参数。

### `bili.favList` — 收藏夹视频

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `folderId` | 文本 | 是 | — | 收藏夹 id |
| `page` | 数字 | 否 | `1` | 页码 |

### `bili.search` — B 站搜索

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `keyword` | 文本 | 是 | — | 关键词 |
| `page` | 数字 | 否 | `1` | 页码 |

### `bili.parse` — 解析 B 站视频

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `input` | 文本 | 是 | — | BV 号 / 链接 |

### `bili.download` — 创建 B 站下载任务

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `items` | 数组 | 是 | — | 至少 1 项；视频条目 |
| `opts` | 对象 | 否 | `{}` | 任务选项 |

### `bili.tasks` — B 站任务列表

无参数。

### `bili.library` — B 站音乐库

无参数。

## listen

### `lt.status` — 一起听状态

对应 CLI 命令：`/listen-together`

无参数。

### `lt.create` — 创建一起听房间

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `force` | 布尔 | 否 | — | 已有房间时是否强制重建（默认返回现有房间） |

### `lt.join` — 加入一起听房间

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `link` | 文本 | 否 | — | 邀请链接（长链 / 分享文案 / 163cn.tv 短链） |
| `roomId` | 文本 | 否 | — | 房间 id（与 inviterId 一起用） |
| `inviterId` | 文本 | 否 | — | 邀请人用户 id（与 roomId 一起用） |

### `lt.leave` — 退出一起听房间

对应 CLI 命令：`/listen-together`

无参数。

### `lt.report` — 上报播放指令

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `commandType` | 文本 | 是 | — | 可选值：`GOTO` / `PLAY` / `PAUSE` / `SEEK` / `PROGRESS`；指令类型 |
| `songId` | 文本 | 否 | — | 网易云歌曲 id（留空用当前播放曲） |
| `progress` | 数字 | 否 | — | 进度（毫秒，留空用当前进度） |
| `playStatus` | 文本 | 否 | — | 可选值：`PLAY` / `PAUSE`；播放状态 PLAY / PAUSE（留空按当前状态） |

### `lt.push` — 把本机当前播放推送给对端（双人房）

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `songId` | 文本 | 否 | — | 网易云歌曲 id（留空用当前播放曲） |
| `progress` | 数字 | 否 | — | 进度（毫秒，留空用当前进度） |
| `playStatus` | 文本 | 否 | — | 可选值：`PLAY` / `PAUSE`；播放状态 PLAY / PAUSE（留空按当前状态） |

### `lt.playlist.sync` — 同步房间播放列表到本机队列并预缓存歌曲（双人房）

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `precache` | 布尔 | 否 | — | 是否后台预缓存队列歌曲（默认 true；false 关闭） |
| `limit` | 数字 | 否 | — | 最小 1；最大 200；整数；最多预缓存前多少首（留空 = 全部） |

### `lt.invites.scan` — 扫描私信里的一起听邀请

对应 CLI 命令：`/listen-together`

无参数。

### `lt.multi.create` — 创建多人一起听房间

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `songId` | 文本 | 否 | — | 起始歌曲的网易云 id（留空用当前播放曲；必须是非 0 的数字 id） |
| `type` | 数字 | 否 | — | 最小 1；最大 2；整数；房间类型：1 私密好友房（默认，也是唯一支持的类型） |
| `force` | 布尔 | 否 | — | 已有房间时是否强制重建（默认返回现有房间） |

### `lt.multi.join` — 加入多人一起听房间

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `link` | 文本 | 否 | — | 多人房邀请链接（multishare 长链 / 分享文案 / 163cn.tv 短链） |
| `roomId` | 文本 | 否 | — | 多人房 roomId（与 inviterUid 一起用） |
| `inviterUid` | 文本 | 否 | — | 邀请人用户 id（与 roomId 一起用） |

### `lt.match.start` — 开始陌生人随机匹配

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `songId` | 文本 | 否 | — | 匹配用的网易云歌曲 id（留空用当前播放曲） |
| `type` | 数字 | 否 | — | 最小 1；最大 2；整数；匹配类型：2 陌生人房（默认）/ 1 好友房 |

### `lt.match.cancel` — 取消进行中的随机匹配

对应 CLI 命令：`/listen-together`

无参数。

### `lt.match.status` — 随机匹配状态

对应 CLI 命令：`/listen-together`

无参数。

### `lt.match.ack` — 确认官方匹配通知（inviterUid=0）并进房

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `roomId` | 文本 | 是 | — | 匹配通知里的房间 roomId |

### `lt.multi.leave` — 离开多人一起听房间

对应 CLI 命令：`/listen-together`

无参数。

### `lt.multi.status` — 多人一起听房间状态

对应 CLI 命令：`/listen-together`

无参数。

### `lt.multi.queue` — 多人一起听队列（待播 / 已播）

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `cursor` | 文本 | 否 | — | 待播列表翻页游标 |

### `lt.multi.operate` — 多人房歌曲操作（推歌/置顶/点赞/切歌/红心/移除）

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `operate` | 数字 | 是 | — | 可选值：`1` / `2` / `3` / `4` / `5` / `7`；整数；操作：1 推歌 / 2 置顶 / 3 点赞 / 4 切歌 / 5 红心 / 7 移除 |
| `songId` | 文本 | 否 | — | 网易云歌曲 id（推歌时留空用当前播放曲） |
| `bizId` | 文本 | 否 | — | 队列歌曲的 songBizId（推歌固定 0，可留空） |

### `lt.chat.history` — 房间聊天历史

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `limit` | 数字 | 否 | — | 最小 1；最大 50；整数；返回条数（1~50，默认 50） |
| `cursor` | 文本 | 否 | — | 翻页游标（多人房 HTTP 历史用） |

### `lt.chat.send` — 发送房间聊天消息

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `text` | 文本 | 是 | — | 消息文本（最多 100 字） |

### `lt.im.status` — 聊天 IM 桥状态

对应 CLI 命令：`/listen-together`

无参数。

### `lt.invite.send` — 发私信文本邀请好友（拼当前房间邀请链接）

对应 CLI 命令：`/listen-together`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `uid` | 文本 | 是 | — | 对方用户 id（纯数字 uid） |

### `lt.invite.contacts` — 最近私信联系人（邀请好友用）

对应 CLI 命令：`/listen-together`

无参数。

## fm

### `fm.start` — 私人FM一键开台

拉一批私人FM歌曲入列并开始播放，同时打开自动续推（队列剩余不足时自动补新歌）

对应 CLI 命令：`/fm`

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `play` | 布尔 | 否 | `true` | 立即播新推的第一首 |

### `fm.stop` — 关闭私人FM自动续推

对应 CLI 命令：`/fm`

无参数。

### `fm.status` — 私人FM续推状态

对应 CLI 命令：`/fm`

无参数。

### `fm.push` — 手动再推一批私人FM

不打断正在播的歌，往队尾再补一批私人FM新歌

对应 CLI 命令：`/fm`

无参数。

### `fm.personalFm` — 拉取私人FM原始列表

无参数。

### `fm.trash` — 私人FM垃圾桶（不喜欢）

标记后短期内不再推这首歌

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 歌曲 id |
| `time` | 数字 | 否 | `25` | 标记时长（秒，官方默认 25） |

## maintenance

### `maintenance.albumOrganize` — 专辑整理（tools/album-organize）

起后台任务跑 tools/album-organize.js：先出方案（plan JSON），apply=true 才真正移动/改标签/改名

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `dir` | 文本 | 是 | — | 不能为空；待整理的歌手 / 专辑目录（绝对路径，或相对下载目录） |
| `artist` | 文本 | 否 | — | 歌手名（按名字搜官方专辑；与 artistId 二选一） |
| `artistId` | 数字 | 否 | — | 最小 1；整数；歌手 id（已知时直接指定，更准） |
| `apply` | 布尔 | 否 | `false` | true=真改（改名/移动/改标签）；默认 false 只出方案（dry-run） |
| `keepNames` | 布尔 | 否 | `false` | 不改文件名（默认统一成「歌手 - 歌名.ext」） |
| `noTag` | 布尔 | 否 | `false` | 只移动不改标签 |
| `noMove` | 布尔 | 否 | `false` | 只改标签不移动文件 |
| `refresh` | 布尔 | 否 | `false` | 重拉官方专辑缓存 |
| `conc` | 数字 | 否 | — | 最小 1；最大 8；整数；标签改写并发（1~8，默认 3） |
| `delay` | 数字 | 否 | — | 最小 0；最大 10000；整数；官方接口请求间隔毫秒（默认 800） |

### `maintenance.fileIntegrity` — 文件完整性检测（tools/file-integrity）

起后台任务跑 tools/file-integrity.js，结果清单写到 data/integrity-<时间>.json

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `dir` | 文本 | 是 | — | 不能为空；待检测的音乐目录 |
| `deep` | 布尔 | 否 | `false` | 整段解码（慢但最彻底）；默认只抽三段 |
| `conc` | 数字 | 否 | — | 最小 1；最大 16；整数；并发数（1~16，默认 6） |

### `maintenance.lrcAudit` — 歌词体检（tools/lrc-audit）

只读扫描 .lrc：编码 / 无时间戳 / 广告行 / 署名行 / 越界 / 乱序等，清单写到 data/lrc-plan-<时间>.json

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `dir` | 文本 | 是 | — | 不能为空；待体检的音乐目录 |

### `maintenance.lrcFix` — 歌词修复（tools/lrc-fix）

按体检清单修 LRC：去 BOM、剥署名/广告行、丢越界行、去重

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `plan` | 文本 | 否 | — | 歌词体检清单路径（省略 = 用 data 下最新一份 lrc-plan*.json） |
| `apply` | 布尔 | 否 | `false` | true=真改（原文件先备份到 data/lrc-backup-<时间>/）；默认 false 只出方案 |
| `only` | 文本 | 否 | `"all"` | 只处理某类问题：all / bom / credits / promo / overflow / dup |

### `maintenance.jobs` — 维护任务列表

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `tool` | 文本 | 否 | — | 只看某个工具的任务 |
| `limit` | 数字 | 否 | — | 最小 1；最大 30；整数；最多返回条数（1~30，默认 10） |

### `maintenance.job` — 维护任务详情

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

### `maintenance.cancel` — 取消维护任务

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `id` | 文本 | 是 | — | 不能为空；任务 id |

### `maintenance.tools` — 维护工具清单

无参数。

## subscriptions

### `subscriptions.list` — 订阅追更列表

列出收藏歌单 / 关注歌手的追更订阅及其上次检查结果

无参数。

### `subscriptions.add` — 新增追更订阅

订阅时拉一次当前曲目作为基线，之后只把新出现的曲目入队下载；重复订阅会刷新基线

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `type` | 文本 | 否 | `"playlist"` | 可选值：`playlist` / `artist`；订阅类型：playlist（歌单）或 artist（歌手） |
| `targetId` | 文本 | 是 | — | 不能为空；歌单 id 或歌手 id |
| `name` | 文本 | 否 | — | 自定义备注名（省略则取歌单名 / 歌手名） |
| `autoDownload` | 布尔 | 否 | — | 发现新歌自动下载（默认 true） |

### `subscriptions.remove` — 取消追更订阅

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `key` | 文本 | 是 | — | 不能为空；订阅 key（playlist:<id> / artist:<id>，也可只写 id） |

### `subscriptions.check` — 立即检查订阅更新

逐个拉取订阅对象的最新曲目，新曲目按设置自动建下载任务

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `key` | 文本 | 否 | — | 只检查某一个订阅（省略 = 全部） |

## scheduler

### `scheduler.status` — 定时任务状态

调度器开关、下次运行时间、上次运行结果（订阅追更 / 缓存清理 / 定时自检）

无参数。

### `scheduler.run` — 立即运行定时任务

手动触发调度器里的任务；cache 会淘汰 data/cache/audio 超额部分并清 data/browser-profile 垃圾，check 对音乐库跑 song-sync

| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |
|---|---|---|---|---|
| `task` | 文本 | 否 | `"all"` | 可选值：`subs` / `cache` / `check` / `all`；要运行的任务：subs（订阅追更）/ cache（缓存清理）/ check（自检）/ all |

