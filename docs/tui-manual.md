# qssx music tool · TUI 完整手册

这份手册讲清楚终端面板（TUI，`lib/cli/tui.js`）的**全部行为**：怎么进、屏幕每一块是什么、每个按键干什么、Tab 补全怎么工作、日志怎么看、实时任务进度条怎么显示、16 项面板配置怎么调、命令和帮助怎么用、出问题怎么排。

> 在程序里随时读：`/manual` 看目录，`/manual 快捷键` 看单章，`/manual all` 一次看全。本文原文就是本文件 `docs/tui-manual.md`，改完不用重启程序。

<!-- id:start -->
## 启动与进入

> 三种启动方式、TTY 自动降级、退出与重启。

### 三种启动方式

| 启动方式 | 说明 |
|---|---|
| `npm start` | 推荐。全屏 TUI 日志面板，端口 5273，默认不弹浏览器（要弹加 `--open`） |
| `npm run start:plain` | 普通命令行模式（`--no-tui`），日志直接滚屏，提示符 `> `，仍可输命令与 Tab 补全 |
| `node server.js` | 只起 HTTP 服务（端口 8088），没有终端面板，全程在网页里操作 |

- 双击 `启动CLI版.cmd` 等价于 `node cli/index.js --port=5273`（可带端口与额外参数）。
- 端口优先级：`--port` > 环境变量 `PORT` > `config.appPort`（非 0）> 入口默认（CLI 5273 / 裸跑 8088）。
- 常用启动参数：`--port=N`、`--host=IP`、`--open`、`--no-tui`、`--no-art`、`--level=debug`、`--quiet`、`--exec="<命令>"`。

### 进入 TUI 的条件

- 只有 `stdout` 和 `stdin` 都是 TTY 且没传 `--no-tui` 才会进全屏面板；否则自动退回普通命令行模式，功能不减（日志照常滚、命令照常输、Tab 补全仍在，只是没有浅灰 ghost 和内联菜单）。
- `--exec="<命令>"` 是自动化模式：跑一条命令就退出，**不启界面、不读 stdin**，也不受 TUI 配置影响。

### 退出与重启

- `Ctrl+C` 或输入 `/quit`（`/exit`）退出：停面板、停本机 ffplay、清空 AMLL 显示、释放端口。
- `/restart` 重启整个后端进程：重启前在播的歌会记下进度，新进程起来后从原位置续播（原本暂停就保持暂停）。
- 面板把控制台输出静音（`setConsoleMuted`），但日志缓冲、落盘、网页 SSE 全部照常，所以退出后原屏幕还会回显最后几行日志与「已退出」提示。

<!-- id:layout -->
## 屏幕布局

> 五段式布局：标题栏、日志区、候选行、输入行、状态栏；跑任务时日志区下方按需多出「实时任务进度区」。

```text
 0  标题栏   qssx music tool          已播 12:34/45:37  88MB  级别:info  任务:2
 1  日志区   18:04:01 INFO  [cli] 搜索「晴天」3 首……
 …           （时间戳 / 级别 / 模块 / 消息；多行块续行对齐正文列）
 ?  进度区    ↓ 下载 CLI：专辑 · ███████▌░░░░░░ 62% · 8/13 首 · 剩 2分10秒 · 晴天 [unm] · 校验 …
 …           （只在有下载任务 / 后台检查时出现 1~3 行；没有任务时完全不占行）
H-2 候选行    （只在 Tab 打开候选菜单时出现，日志区让出一行）
H-1 输入行  > /help|
 H   状态栏   ▶ 跟随  过滤:全部  底部  42行  ·  ❥ 晴天 0:42/4:31 [3/20 随机]  ·  快捷键提示
```

> 屏幕总行数恒等于终端高度：进度区和候选行占用几行，日志区就自动少几行。

### 标题栏

- 左侧是主色加粗的产品名（`createTui` 的 `title`，默认 `qssx music tool`）。
- 右侧按终端宽度逐级显示，窄终端自动让位：
  - 地址 `http://localhost:5273` 始终显示；
  - 队列时长「已播 `已播时长/总长`」（`ui.tui.playTime=true` 且队列有总时长；是**累计已播**，不是剩余时间）；
  - 终端 ≥ 80 列：内存占用（MB）；
  - 终端 ≥ 100 列：当前日志级别；
  - 终端 ≥ 112 列：任务数。
- `header=false` 时标题栏留空一行占位，日志区行数与输入行位置不变。

### 日志区

- 每条日志一行前缀：`HH:MM:SS` 时间 + 5 列级别（`INFO ` / `WARN ` / `ERROR` / `DEBUG`）+ `[模块]` + 消息；`ui.tui.clock=false`、`levelTag=false`、`moduleTag=false` 可分别关掉。
- **多行日志块**（`/help`、`/jobs`、`/manual`、`/info` 等）是**一条**日志带换行：只有首行带前缀，续行缩进对齐正文列，结构不会被前缀打散。
- 配色：`debug` 灰、`info` 正文色、`warn` 黄、`error` 红；模块为 `cli`（CLI 命令输出）时统一用主题主色，便于和程序日志区分。
- 长行处理：`ui.tui.wrap=true`（默认）按终端宽度折行；`wrap=false` 不折行、由行尾 `truncate` 截断（更紧凑，长内容看不全）。
- 保留上限：面板最多保留 `ui.tui.maxLines` 显示行（默认 4000）与 `ui.tui.maxEntries` 原始终条目（默认 3000），超出丢最旧。
- 宽度按东亚宽字符计算：中文/emoji 占 2 列，ANSI 颜色转义不占宽度，因此中文对齐、截断、光标列都不会错位。

### 实时任务进度区

有下载任务或后台检查（`/songcheck` `/albumcheck`）在跑时，日志区下方自动出现 1~3 行实时进度条；**没有运行中的任务时整块不显示、不占一行**。

```text
  ↓ 下载 CLI：专辑 · ███████▌░░░░░░ 62% · 8/13 首 · 剩 2分10秒 · 晴天 [unm] · 校验 ███▎░░ 40%
  ⚙ 歌曲自检 #2 · [1/4] 逐首体检 · ███████▎░░░░ 45% · 90/200 首 · 剩 45秒 · 范特西.mp3 → ok · 标签改写 2
```

- **进度条样式**（`lib/cli/progress.js` 的 `renderBar()`，`/jobs` 任务卡和 `/tasks` 列表也用同一套）：
  - 8 分格精度：整格 `█` + 边界半格 `▏▎▍▌▋▊▉`，62% 不会一格一跳；
  - 真彩渐变：跟随当前终端主题的调色板（下载粉紫蓝 `accent→mauve→accent2`，后台青绿 `teal→blue→green`），不写死颜色；
  - 流光：进行中有一道向右侧扫过的高亮；0% 时轨道上有脉冲点；完成后静止；
  - 未知总量：`ratio=null` 时显示来回滑动的 indeterminate 光条（例如后台任务刚启动、还没吐细分进度）；
  - 宽度随终端自适应（≥104 列 22 格、≥76 列 16 格、≥56 列 12 格，更窄 8 格）。
- **下载任务行**：`↓ 下载 <任务名>` + 进度条 + 百分比（按已处理 = 成功 + 失败）+ `已处理/总数 首`（有失败追加 `败N`）+ `剩 …`（按最近 30 秒完成速度估 ETA，刚起步显示 `估算中…`）+ 当前正在下的曲目（`song-start` 事件，带来源 `[unm]` 等）+ 下载后自检子进度条（`校验 ███▎░░ 40%`）+ 速度 `≈N首/分`。信息多时右侧先被截断（当前曲目优先保留）。
- **后台检查行**：`⚙ <任务名> #<编号>` + 阶段（`[1/4] 逐首体检` 等）+ 进度条 + 百分比 + `已处理/总数 单位` + 剩余时间 + 当前对象 + 附加统计（标签改写数、异常数等）；尚未拿到细分进度时按步骤号给阶梯进度或 indeterminate 光条。
- **最多 3 行**：同时有更多任务时只显示前 3 个，末行末尾追加 `…还有 N 个任务（/tasks /jobs）`；完整列表与详情用 `/jobs`（`/jobs D1` 看下载任务详情、`/jobs 1` 看后台检查详情）和 `/tasks`（全部下载记录）。
- **动画**：`ui.tui.progressAnimate=true`（默认）时，只要有运行中的任务就每 120ms 自动重绘一帧；没有任务、或关掉动画后不再自动刷新（省 CPU）。手动操作、日志、播放状态仍按正常节流重绘。
- **开关**：`/tui progress=false` 整块隐藏（日志区恢复全部行）；`/tui progressAnimate=false` 只关动画、进度条保留静态渐变。改完立即生效。
- **数据来源**：`createCommands().liveProgress()` 汇总 `api.tasks.list()` 中 `running` 的下载任务与 `bgJobs` 中运行中的后台检查；每次渲染采样一次，按 30 秒窗口算速度与 ETA。`song-done` / `task-finished` 后对应的运行中条目自动消失。

### 候选行与输入行

- 候选行只在 Tab 打开候选菜单时占一行（日志区自动少一行），一行横排候选：选中项副色加粗，右侧跟说明（最多占 18 列，超过截断加 `…`），放不下时显示 `+N`，选中项滚动到可见区最左并加 `… ` 前缀。
- 输入行提示符 `> `（副色加粗），后跟当前输入与浅灰 ghost 提示（`ui.tui.ghost=true` 时，只在光标在行尾且未开菜单时显示）。
- 输入超过可视宽度时只显示光标附近的窗口（左侧按字符裁掉多余部分），保证光标列始终在屏幕内；全角字符按 2 列算。
- 每行最多写 `cols-1` 列：写满最后一列会触发终端自动换行，导致整屏上移、光标错位，所以渲染层统一留 1 列余量。

### 状态栏

- 第 1 段：`▶ 跟随` 或 `⏸ 暂停`（日志自动滚动状态）。
- 第 2 段：`过滤:全部` 或 `过滤:info/warn/error/debug`。
- 第 3 段：`底部` 或 `↑N行`（离底部多少行）；随后是当前显示总行数 `N行`。
- 第 4 段（`ui.tui.playback=true`）：`❥ 歌名 0:42/4:31 [3/20 随机]`；暂停时图标变 `⏸`，未播放显示 `未播放`。
- 第 5 段（`ui.tui.hints=true`）：有补全器时显示 `Tab 补全 · Ctrl+T 播放 · Ctrl+N/B 切歌 · Ctrl+P 停面板 · Ctrl+C 退出`，无补全器用不含 Tab 的版本；窄终端从尾部截断。
- 每段之间用 ` · ` 分隔，底色取主题 `bg`，段内只换前景色。

<!-- id:keys -->
## 快捷键

> 所有按键都在 TUI 的 raw 模式键处理里，普通命令行模式只有补全与行编辑由 readline 接管。

| 快捷键 | 作用 |
|---|---|
| `Tab` | 补全：唯一候选直接补上；多候选先补公共前缀再开候选行；菜单开着时循环切换 |
| `Shift+Tab` | 候选行里反向循环 |
| `Esc` | 收起候选行（浅灰 ghost 保留，继续打字会自动重算） |
| `Enter` | 提交当前输入（空行不提交） |
| `Backspace` / `Delete` | 删除光标前 / 后的字符 |
| `←` / `→` | 光标左 / 右移一个字符 |
| `Home` / `Ctrl+A` / `End` | 光标到行首 / 行尾 |
| `Ctrl+U` | 删除光标前到行首的内容 |
| `↑` / `↓` | 上 / 下一条历史命令 |
| `Ctrl+T` | 播放 / 暂停切换（等同 `/pp`） |
| `Ctrl+N` / `Ctrl+B` | 下一首 / 上一首（等同 `/next` `/prev`） |
| `Ctrl+P` | 暂停 / 恢复日志自动滚动（暂停时新日志仍入缓冲） |
| `Ctrl+F` | 循环切换显示级别：全部 → info → warn → error → 全部 |
| `Ctrl+E` | 跳回最新并恢复跟随 |
| `Ctrl+L` | 清空面板与内存日志缓冲（磁盘 `data/logs` 文件保留） |
| `PgUp` / `PgDn` | 向上 / 向下翻一页（翻页会自动暂停跟随） |
| `Ctrl+C` | 退出程序（等同 `/quit`） |

- 快捷键只在全屏 TUI 里有效；普通命令行模式由终端/readline 自己处理行编辑（`←/→/Home/End/↑↓` 可用），没有 `Ctrl+T/N/B/P` 这些面板按键。
- 输入已清空时 `↑` 调出最近历史；翻到最旧再 `↑` 停在第一条，`↓` 回到空行。
- 候选菜单开着时，除 `Tab/Shift+Tab/Esc/Enter` 外的可打印按键都会关闭菜单并继续编辑。

<!-- id:input -->
## 输入行与历史

> 自绘输入行：字符缓冲 + 光标位置，中文按显示宽度对齐。

### 行编辑

- 支持字符插入、退格、删除、左右移动、Home/End/Ctrl+A/Ctrl+U；中文、emoji 按 2 列计算光标位置。
- 输入被窗口裁切时，光标仍在可视范围内；尾部 ghost 只画到剩余列，绝不写到最后一列。
- 粘贴多字符按完整 `key.sequence` 一次插入光标处。

### 历史

- 提交非空行才入历史；连续重复的同一条命令不重复入历史。
- 历史只保存在本会话内存里，重启清空；条数上限 `ui.tui.historySize`（默认 200，20~2000），超出丢最旧，改小后立即裁掉多余的旧历史。
- 历史是整行原文保存（包含选项与引号）。

### 提交

- `Enter` 提交：先 `trim()`，取 `head = 第一段去掉开头 / 转小写` 判断是否是界面自身的命令（`quit`/`pause`/`resume`/`filter`/`clear`）；其余交给命令执行器。
- 提交后输入行清空、光标归零、历史指针重置；命令执行异常会被捕获成一条 `cli` 错误日志，不会让面板崩掉。
- 界面自身命令：`/pause`、`/resume`、`/filter all|debug|info|warn|error`、`/clear`（还会清内存缓冲）直接由 TUI 主循环处理，不进业务命令表。

<!-- id:complete -->
## Tab 补全

> fish 风格：光标后直接跟一段浅灰 ghost，按 Tab 接受；多候选补到公共前缀后开候选菜单，再按 Tab 循环。

### 四种补全位置

| 位置 | 示例 | 补什么 |
|---|---|---|
| 命令名（第 1 个词） | `/s` → `/search`、`/h` → `/help` | 主名与别名（`/s` `/sa` `/cover` `/theme` `/关于` 等） |
| 子命令（第一个参数位置） | `/qmode s`、`/cache o`、`/p ku`、`/manual 快` | 该命令的候选值：顺序 / 缓存开关 / 搜索源 / 手册章节… |
| 选项名 | `/dl 1 --qu` | `--quality=` 这类开关 |
| 选项值 | `/dl 1 --quality=loss`、`--source=ku` | 音质档位、来源、条数、页码、手册章节等 |

- 参数位空着（刚打完命令和空格）时按 Tab，会把「子命令 + 选项」一起列出来，不需要先猜到要打 `--`。
- 第 2 个参数起普通关键词**不补**（只认 `--` 开头的选项），避免碍事。
- 引号开头的词当自由文本，不补全。

### 别帮倒忙的规则

- **主名打全就只留自己**：`/search` 按 Tab 不会拿 `/searchAlbum` 来烦你。
- **别名补成主名**：`/s` 的候选第一位是 `/search`，`/q` → `/queue`，`/h` → `/help`；`/qm` 这种「别名恰好是别的前缀」的情况会把「补了等于没补」的 `/qm` 剔掉，只留 `/qmode`。
- **补完跟一个空格**（选项不加）：`/qm` 按 Tab 得到 `/qmode `，再按一下 Tab 就出子命令菜单。
- **空行按 Tab 什么都不做**：避免一按就被硬塞一个 `/` 或铺开一百多个候选；想浏览就先打 `/` 再 Tab。
- 唯一候选直接补全并跟空格；多候选先补公共前缀，再打开候选菜单；菜单里循环选中时同步改输入行。
- 补全表与命令表同源（`COMPLETION_META` + `COMMAND_ALIAS`）：能补出来的名字一定真能执行；`/fuck` 也读同一张表纠正错误命令。
- 关掉 `ui.tui.ghost` 只是不显示浅灰提示；Tab 补全与候选菜单仍然可用。关掉 `menuDesc` 只是候选行不占右侧说明列。

```text
> /theme gr        ← 光标后浅灰 ghost：uvbox
> /qmode r         ← ghost：ev
> /dl 1 --qu       ← ghost：ality=
> /cover amll m    ← 候选菜单：amp apple / spotify / both
```

<!-- id:logs -->
## 日志阅读与滚动

> 面板只是 `lib/logger.js` 环形缓冲的一个订阅者；网页日志面板、`/log`、磁盘日志读的是同一份数据。

### 数据来源与容量

- `logger.subscribe(onLog)` 逐条追加；启动时用 `logger.recent()` 回填已有缓冲，所以启动前的日志也在面板里。
- 全局日志环形缓冲上限 `log.maxEntries`（默认 3000，200~20000，环境变量 `NETEASE_LOG_BUFFER` 更优先）；`/config set log.maxEntries=8000` 立即生效，网页日志面板、`/log`、TUI 都会跟着变。
- 面板自身还有两级上限（`ui.tui.maxEntries` 原始条目、`ui.tui.maxLines` 显示行），与全局缓冲独立：改小立刻裁掉旧内容，改大等新日志慢慢填。
- 磁盘日志在 `data/logs/app-YYYY-MM-DD.log`，按 `log.keepDays` 保留；`Ctrl+L` / `/clear` 不会删磁盘文件。

### 过滤

- `Ctrl+F` 循环：全部 → info → warn → error → 全部（`debug` 在显示过滤里等价于「全部」，所以循环里跳过，免得按一下像没反应；`/filter debug` 仍可手动设置）。
- `/filter all|debug|info|warn|error` 直接设置；只影响面板显示，不影响日志缓冲、落盘与网页端。
- 过滤是「含该级别及以上」：设 `warn` 时只看 warn 与 error。

### 滚动与暂停

- 默认贴底跟随；新日志到来时自动滚到最新。
- `PgUp` / `PgDn` 翻页并自动进入暂停；任何向上滚动后状态栏显示 `↑N行`，新日志继续进缓冲但不顶走当前视图。
- `Ctrl+P` 手动切换暂停/恢复；`Ctrl+E` 跳回最新并恢复跟随；`/pause` `/resume` 同效。
- 渲染时按 `scrollFromBottom` 计算窗口，超过范围自动夹回。

### 清空与回看

- `Ctrl+L` 清空面板和内存日志缓冲（同时 `logger.clear()`）；`/clear` 还会重置面板并写一条「面板已清空」。
- 清屏后想回看更早内容：`/log [关键词] [--level=] [--mod=模块] [--since=ID] [--limit=N]` 翻缓冲；缓冲也被清了就看磁盘日志文件。
- 面板渲染节流：`markDirty` 合并 40ms（可调 `ui.tui.throttleMs`）内的多次变更，日志洪峰时不逐条重绘；新日志增量追加，不整表重排。

<!-- id:config -->
## 面板配置

> 16 项面板自身设置存放在 `config.ui.tui`，用 `/tui` 或 `/config set ui.tui.<键>=<值>` 修改，立即热更新并落盘。

### 两种改法

```text
/tui                              查看全部 16 项：当前值 / 默认 / 范围 / 说明
/tui clock=false wrap=false       改多项（布尔认 true false 1 0 on off 开 关）
/tui throttleMs=80 historySize=500
/tui reset clock                  只恢复某一项为默认
/tui reset                        全部恢复默认
/config set ui.tui.clock=false    等价写法（点号路径；/config get ui.tui 看当前值）
```

- 修改后配置写回 `data/config.json`，并立刻推给面板 `applySettings()`：合并 → 裁剪超限条目/历史 → 重排显示 → 重绘。
- 在普通命令行模式或 `--exec` 里执行 `/tui` 只保存配置（当前没有全屏面板，下次启动 TUI 生效）。
- 键名拼错会提示最近似项（`/tui clok=false` → 是想写 `clock`？）；布尔值不合法、数字越界都会直接报错不写入。

### 16 项速查

| 配置项 | 说明 |
|---|---|
| `throttleMs` | 重绘节流毫秒（10~500，默认 40）；越大越省 CPU，日志洪峰时刷新越慢 |
| `clock` | 每行开头显示时间 HH:MM:SS（默认 true） |
| `levelTag` | 显示级别标签 INFO / WARN / ERROR（默认 true） |
| `moduleTag` | 显示模块标签 [cli] [netease]（默认 true） |
| `wrap` | 长行折行（默认 true）；false = 单行截断，更紧凑 |
| `maxLines` | 面板最多保留的显示行（500~20000，默认 4000） |
| `maxEntries` | 面板缓存的原始日志条数（200~10000，默认 3000） |
| `historySize` | ↑/↓ 历史命令条数（20~2000，默认 200） |
| `ghost` | Tab 补全的浅灰 ghost 提示（默认 true） |
| `menuDesc` | 补全候选菜单右侧说明列（默认 true） |
| `hints` | 状态栏右侧快捷键提示（默认 true） |
| `playback` | 状态栏当前曲目与进度（默认 true） |
| `header` | 顶部标题栏（默认 true）；false 空一行占位 |
| `playTime` | 标题栏「已播 xx/总长」（默认 true，仍需 header=true） |
| `progress` | 实时任务进度区：下载任务 / 后台检查的进度条显示在日志区下方（默认 true）；false = 整块隐藏、不占行 |
| `progressAnimate` | 进度条流光与脉冲动画（默认 true）；false = 静止显示（保留真彩渐变与分格精度，省一点 CPU） |

### 推荐组合

```text
# 极简紧凑（小屏 / 专注命令）
/tui clock=false levelTag=false moduleTag=false wrap=false hints=false

# 宽屏看长日志（保留时间与播放信息）
/tui maxLines=10000 maxEntries=6000 historySize=500

# 低配 / 远程终端省 CPU
/tui throttleMs=120 wrap=false maxLines=2000 progressAnimate=false

# 只要最干净的状态栏
/tui hints=false playback=false header=false
```

- 程序化调用同样生效：`nm.config.set({ ui: { tui: { clock: false } } })`；字段完整说明见 `docs/config.md` 第 4.1 节。

<!-- id:commands -->
## 命令与帮助

> 所有命令以 `/` 开头（`/` 可省略），空格分 token，双引号或单引号包住含空格的关键词/整条命令。

### 语法

- 形式：`/命令 参数... [--选项=值] [--开关]`；如 `/s 晴天 周杰伦 --limit=5`、`/dl 1,3 --quality=lossless`、`/q --from=50 --limit=20`。
- 布尔开关直接写选项名：`--add`、`--play`、`--force`、`--no-verify`；带值的用等号：`--limit=10`。
- 引号：`/quote add "今天也要好好听歌 —— 热评"`；`/fuck --dry "/dl 1 --forc"` 整条带选项命令必须用引号包起来。
- 数字型选项写错（`--limit=abc`、`--page=0`、`--offset=999999`）会在入口被拦下并警告「已忽略」，不会悄悄跑偏。
- 未知音质档位（`--quality=flac`）会提示可选档位并按设置里的音质继续。

### 帮助体系

| 写法 | 作用 |
|---|---|
| `/help` | 常用命令总览（分组 + 对齐用法列 + 说明 + 快捷键） |
| `/help all` | 展开常用 + 更多全部命令 |
| `/help <命令>` | 该命令的**详细参数卡**：用法 / 说明 / 子命令 / 参数表 / 示例 / 相关命令 |
| `/<命令> --help` 或 `-h` | 同上，**不会真的执行**（`/dl 1 --help` 不会建下载任务） |
| `/help <关键词>` | 按分组名 / 用法 / 说明筛选，如 `/help 后台`、`/help 缓存` |
| `/manual` | TUI 完整手册（本手册）目录；`/manual 章节`、`/manual all` |
| `/about` | 启动画面同款：点阵图 + 软件状态 + 一言 |
| `/info` | 运行环境 / 服务 / 日志 / 数据分组信息 |

- 所有命令的别名都认（`/s` `/sa` `/sg` `/spl` `/dl` `/pl` `/ar` `/q` `/qa` `/qm` `/h` `/?` `/fk` `/man` 等）；别名与大小写不敏感匹配。
- 命令敲错 / 用法错误时，错误提示下方会直接给出「可以这样改：…（输入 `/fuck` 自动改正并执行）」。
- `/fuck`（`/fk`）自动改正上一条失败命令：命令名拼错、子命令/嵌套取值写错、`--选项` 名称或取值拼错、按错误信息兜底四层；`/fuck --dry` 只预览不执行。

### 常用命令

| 分类 | 命令 |
|---|---|
| 搜索 | `/s` 搜单曲 · `/sa` 专辑 · `/sg` 歌手 · `/spl` 歌单 · `/p` 跨平台 · `/sources` 源健康 |
| 打开 | `/album` `/pl` `/artist` `/mypl` `/daily` `/liked` `/bfav` `/bs` |
| 队列 | `/q` `/qa` `/qrm` `/qclear` `/qmode` `/loop` `/qplay` `/next` `/prev` |
| 播放 | `/play` `/pp` `/stop` `/seek` `/vol` `/now` |
| 一起听 | `/listen-together`（`/lt`）状态 · `create` / `join` / `leave` · `multi create|join|status|queue|operate` · `chat send|history` · `im` · `scan` · `invite send|contacts` |
| 下载 | `/dl` `/url` `/lyric` `/library` `/errors` `/tasks` `/cancel` |
| 检查 | `/songcheck` `/albumcheck` `/jobs` |
| 设置 | `/config` `/tui` `/theme` `/quote` `/amll` `/cover` `/cache` `/log` `/level` `/filter` |
| 会话 | `/status` `/about` `/info` `/manual` `/fuck` `/restart` `/quit` `/open` `/pause` `/resume` `/clear` |

- 完整命令表与参数见 `docs/cli.md`；每个命令的实时参数卡用 `/help <命令>` 看，永远以程序内为准。

<!-- id:jobs -->
## 后台任务与播放

> 后台检查提交即返回、结束才整块出结果；播放状态在状态栏与 `/now` 实时可见。

### 后台检查

- `/songcheck [目录]` 与 `/albumcheck [目录]` 把 `tools/song-sync.js`、`tools/album-check.js` 丢到后台跑：提交立即返回，中间输出只收集不刷屏，结束（成功或失败）才把结果摘要整块打进日志。
- 不带目录时用各工具记住的上次路径（`data/song-sync-last.json` / `data/album-check-last.json`），都没有就用下载目录 `output`。
- `/jobs` 看所有运行中任务：下载任务显示为 `D1`/`D2`…（任务名、进度条、已处理/成功/失败、预计剩余、速度、并发、正在并发下载的曲目、下载后自检子进度），后台检查显示为 `#1`/`#2`…（目录、阶段、进度条、已处理/总数、当前对象、剩余时间、判定统计）。
- `/jobs D1`（或完整 `task_…` id）看下载任务详情：输出目录、各阶段平均耗时（取链/下载/校验/注入）、平均 MB/s、最近完成 6 首、失败清单、跳过清单、动态封面数量；`/jobs 1` 看后台检查详情并附「命令」与「输出 · 最近几行」；`/jobs 下载` / `/jobs 检查` 只列一类。
- `--exec` 短进程会等检查跑完再退出；面板/普通模式丢后台立即返回。
- 后台任务日志和普通日志一样进面板，只是结果块更长，可 `PgUp` 翻看。

### 播放状态

- 状态栏的 `❥/⏸ 歌名 0:42/4:31 [3/20 随机]` 由试听 `state` 事件每秒触发重绘；未播放显示 `未播放`。
- 标题栏「已播 12:34/45:37」是队列累计已播时长（真实累计，不是当前歌进度），随机模式队列跳序也不会算错。
- `/now` 看当前曲目 / 状态 / 进度 / 音量 / 音源 / 队列位置 / AMLL 连接；`/status` 看端口、试听、日志级别、任务概览。
- `/q [--all] [--from=N] [--limit=N]` 查看播放列表；`▶` 标当前项；超长队列默认只显示当前附近 21 首。
- `Ctrl+T` 播放/暂停、`Ctrl+N` 下一首、`Ctrl+B` 上一首；切歌到头会给出 loop 状态提示。

<!-- id:faq -->
## 排错 FAQ

> 终端面板常见现象与处理。

| 现象 | 原因与解决 |
|---|---|
| 面板花屏 / 乱码 | 老 conhost 对备用屏幕支持差；换 Windows Terminal 或 VS Code 终端，或加 `--no-tui` 用普通模式 |
| 看不到某条日志 | 被过滤了：看状态栏 `过滤:`，`Ctrl+F` 切回「全部」或 `/filter all` |
| 按 `Ctrl+F` 像没反应 | 循环顺序是 全部→info→warn→error→全部，debug 过滤等价全部，故不在循环里；`/filter debug` 手动设 |
| 暂停后日志不滚 | 设计如此：暂停只停滚屏，日志仍在缓冲；`Ctrl+P` 或 `Ctrl+E` 恢复，`PgDn` 翻到底也会恢复跟随 |
| 翻上去后新日志把视图顶走 | 不会：向上滚动自动置暂停，状态栏显示 `↑N行`；`Ctrl+E` 一跳到底 |
| 中文命令报未知命令 | Git Bash 会把 `/xxx` 当路径改写；去掉斜杠或写 `//xxx` |
| `/help` 某个命令找不到 | 拼错时会给近似建议；也可直接 `/<命令> --help`，或 `/manual` 看手册 |
| `/tui` 改完没反应 | 在普通命令行或 `--exec` 下只保存配置；回全屏 TUI 启动后生效。`header=false` 是空行占位不是隐藏整行 |
| 下载/自检在跑但看不到进度区 | 检查 `ui.tui.progress` 是否被关（`/tui progress=true` 恢复）；没有 `running` 状态的下载任务或后台检查时本来就不显示；`/tasks` `/jobs` 可看任务是否还活着，`/jobs D1` 看下载任务详情 |
| 进度条没有流动的流光 | `ui.tui.progressAnimate=false` 时静态显示（不刷新画面省 CPU）；`/tui progressAnimate=true` 打开。完成任务后进度条本来就会静止 |
| 进度条只有 3 行、任务看不全 | 设计如此（最多 3 行，末行提示 `…还有 N 个`）；用 `/jobs`（`D1` 下载 / `#1` 检查）或 `/tasks` 看完整任务与详细指标 |
| Tab 按了没候选 | 空行按 Tab 不动作（先打 `/`）；引号开头不补；第 2 个参数起普通词不补，只有 `--` 开头才补 |
| Tab 不显示浅灰提示 | 检查 `ui.tui.ghost` 是否被关；关了只是不显示提示，Tab 本身仍能补全和开候选菜单 |
| 候选菜单只剩说明 / 候选被截断 | 终端太窄，说明列最多占 18 列；拉宽终端或 `/tui menuDesc=false` |
| 历史命令少了 | `ui.tui.historySize` 被调小，或重启了程序（历史只在本会话内存里） |
| 早先日志翻不到了 | `Ctrl+L` 清过屏、超过 `maxLines` 被挤出，或超过 `log.maxEntries` 环形淘汰；调大这两项（`/tui maxLines=10000`、`/config set log.maxEntries=10000`） |
| 端口 5273 被占用 | 上次服务还在跑：用 `停止服务.cmd`，或 `--port=5274` 换端口 |
| `Ctrl+C` 后端口没释放 | 等 1-2 秒（先关 UNM 代理）；仍占用就 `停止服务.cmd` |
| `/restart` 后歌没接着播 | 重启前需处于播放/暂停中的曲目才会记录进度并续播；空闲或已 `/stop` 不恢复 |
| UI 错位 / 光标跑偏 | 终端最小建议 40 列以上；超窄屏幕会自动截断右侧信息，仍错位时 `--no-tui` 或调整窗口大小（resize 会重排） |

<!-- id:docs -->
## 相关文档

> 本手册是 TUI 的完整说明；其余按主题分的文档如下。

| 文档 | 内容 |
|---|---|
| `docs/tui-manual.md` | 本手册：TUI 布局 / 快捷键 / 补全 / 面板配置 / 排错 |
| `docs/cli.md` | CLI 启动方式、全部命令与参数、Tab 补全实现、面板渲染实现、自动化用法 |
| `docs/config.md` | 配置字段全集、点号路径读写、`ui.tui` 16 项范围表、`log.maxEntries`、FAQ |
| `docs/preview.md` | 试听、播放队列、缓存、AMLL 歌词同步 |
| `docs/dynamic-cover.md` | Apple Music 动态封面 / Spotify Canvas 与 AMLL 插件 |
| `docs/api.md` | 程序化调用（`require('./index.js')`）与 HTTP 接口 |
| `README.md` | 项目总览、安装、启动、目录结构、歌曲自检等 |

- 文档索引与最新变更：`docs/CHANGELOG.md`（简要变更日志，详细操作见 `docs/work-log.md`）；配置默认值以 `lib/config.js` 的 `DEFAULTS` 为准。
- 程序内速查：`/help`（常用）、`/help <命令>`（详细参数卡）、`/tui`（面板配置）、`/manual`（本手册）。
