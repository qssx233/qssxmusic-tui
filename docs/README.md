# 网易云音乐本地下载器 —— 功能文档

本目录汇总了下载器各核心模块的技术文档，供查阅和维护使用。

## 文档索引

| 文档 | 内容 |
|---|---|
| [CHANGELOG.md](./CHANGELOG.md) | **简要变更日志**：按时间倒序用简要语言记录每次新增的功能和修改的内容（每次改动一条） |
| [work-log.md](./work-log.md) | **详细工作日志**：与 CHANGELOG 条目一一对应的详细操作记录（改动文件、实现要点、探针、验证与测试） |
| [architecture.md](./architecture.md) | **项目架构与模块划分**：核心原则、总体分层、目录与模块职责（`lib` / ops 用例层 / 传输层 / CLI / 前端）、主要链路（HTTP/CLI/程序化/事件/一起听）、依赖边界与约定、新增功能检查清单、测试与校验命令、关键设计取舍 |
| [ops.md](./ops.md) | **ops 操作参考（自动生成）**：全部用例操作的参数 schema / 约束 / 对应 CLI 命令；改 ops 后 `npm run docs:ops` 更新，`doctor` 校验是否过期 |
| [ops-cli.md](./ops-cli.md) | **CLI 参数对照（自动生成）**：CLI 命令 ↔ ops 参数表，与 `/help <命令>`、Tab 补全同源 |
| [references.md](./references.md) | **参考项目克隆指南**：外部开源参考仓库清单、克隆命令（`git clone --depth 1` 到 `references/<短名>/`）、大仓库稀疏克隆、体积/许可证与对照功能表 |
| [竞品调研-可增添功能-2026-12-18.md](./竞品调研-可增添功能-2026-12-18.md) | **竞品调研报告**：21 个参考项目对照、15 个建议新增功能（细节/落点/参考地址）、改进项与优先级路线 |
| [tui-manual.md](./tui-manual.md) | **TUI 完整手册**：三种启动方式、五段布局（含实时任务进度区）、快捷键、输入行与历史、Tab 补全、日志阅读与滚动、面板 16 项配置、命令与帮助、后台任务与播放、排错 FAQ（程序内 `/manual` 阅读） |
| [cli.md](./cli.md) | **源码启动与 CLI**：启动参数、全部命令、快捷键、日志面板实现原理、自动化 `--exec` |
| [config.md](./config.md) | **CLI `/config` 参数文档**：全部可改键/类型/默认值/取值/生效时机、值转换规则、点号路径与嵌套深合并、`ui.tui` 16 项范围表、专用命令 |
| [api.md](./api.md) | **程序化调用 API**：搜索/取链/下载/任务/库/配置/日志/内嵌 HTTP 服务，含参数、返回值与示例 |
| [downloader.md](./downloader.md) | 核心下载引擎：URL 解析、音质降级、下载、元数据注入、错源校验、增量下载 |
| [preview.md](./preview.md) | 试听：后端取链 + 流式代理（Range）、AMLL Player 同步（WS 协议 V2）、接口与排错 |
| [qishui.md](./qishui.md) | 汽水音乐：搜索/详情/QRC 逐字歌词、为什么音频走换源、能力边界与排错 |
| [listen-together.md](./listen-together.md) | **网易云「一起听」接入方案调研**：9 个双人房接口、加密/登录态、邀请与房间机制、纯 HTTP 能力边界、第三方方案对比、项目落地建议；§10 补充**云信 IM 通道的越过 / 模拟 / 逆向**（IM 凭证接口、`chatroom/send`、多人房 `multi/match/*` 接口、聊天室消息格式与参考项目） |
| [listen-together-tech.md](./listen-together-tech.md) | **网易云「一起听」功能技术文档**：功能定位与边界、模块架构、状态机 / 数据模型 / 持久化、双人房与多人房运行机制、云信 IM 桥与聊天、私信邀请解析与扫描、配置项、HTTP / ops 接口一览、CLI `/listen-together` 命令、前端交互、错误码速查、测试与排错 |
| [lx-source.md](./lx-source.md) | 洛雪音源（lx-music）接入：宿主运行时、音源管理、下载源集成、性能优化、常见问题排查 |
| [bilibili.md](./bilibili.md) | B 站音乐下载：扫码登录、收藏夹、WBI 签名、元数据匹配、转码 |
| [unm-ncm-utils.md](./unm-ncm-utils.md) | UNM 换源、NCM 文件解密、账号/歌词/缓存/本地库等辅助模块 |
| [24bit-provider.md](./24bit-provider.md) | 24bit.net 高解析音源 provider 的接口分析与实现 |
| [歌曲自检（根 README 章节）](../README.md#-歌曲自检标签--歌词对位) | 批量核对/修复标签与 LRC；第 6 项查封面与完整元数据，第 7 项把错封面写回官方图 |

## 变更记录规范（后续操作必须遵守）

项目变更记录拆为两份：**简要的 `CHANGELOG.md`** 与 **详细的 `work-log.md`**。之后任何一次改动（新增功能、修改、修复、重构、文档）都必须**同时**更新两份文件，缺一不可：

| 文件 | 定位 | 每条写什么 |
|---|---|---|
| [CHANGELOG.md](./CHANGELOG.md) | 简要变更日志：让人快速知道「改了什么」 | `## YYYY-MM-DD — 一句话标题`；正文用 2~4 条要点，以「新增 / 变更 / 修复 / 移除 / 文档」开头，用简要语言叙述新增的功能和修改的内容；修 bug 用「现象 → 原因 → 修法」各一句写清，不展开代码细节 |
| [work-log.md](./work-log.md) | 详细工作日志：让维护者知道「具体怎么做的」 | `## YYYY-MM-DD — 相同标题`；放详细操作：改动文件与函数、实现要点与关键参数、操作/迁移/数据恢复步骤、真实探针、验证与测试命令及结果等 |

必须遵守的细则：

1. **标题完全一致**：同一次改动在 `CHANGELOG.md` 与 `work-log.md` 的标题（`## YYYY-MM-DD — 标题`）逐字相同，两份文件按标题一一对应。
2. **两份同时追加**：每次改动两份都要写；即使只改文档，也要按「文档」类别各记一条。只写一份视为未完成。
3. **倒序置顶**：新条目插到各自文件最顶部（最新在最上，时间倒序），不重排既有条目；同一天多条可在日期后加 `HH:MM`。
4. **简要 vs 详细**：`CHANGELOG.md` 只写功能与修改的简要叙述，不罗列文件路径/函数名/参数等实现细节；实现细节一律放 `work-log.md`。
5. **不写敏感信息**：日志中不得出现 cookie、token、密钥、二维码凭证等敏感内容。
6. **与其他文档联动**：涉及 ops / HTTP 接口 / 配置 / CLI / 前端时，先按 [architecture.md](./architecture.md) §5「新增功能检查清单」更新对应文档并跑校验（`npm run docs:ops:check`、`npm run doctor`、`npm test`），最后再补记 `CHANGELOG.md` + `work-log.md`。

## 项目架构速览

```
neteast music/
├── server.js                 # Express 装配 + 核心路由（配置/搜索/下载/试听/封面等）
├── index.js                  # 程序化调用入口（require 即用，不监听端口）
├── cli/index.js              # CLI 入口：起服务 → 拉起日志面板 → 就绪后再开浏览器
├── tools/
│   ├── open-when-ready.js    # 轮询 /api/health 通过后打开浏览器（.cmd 复用已有服务时用）
│   ├── cmd-encode.js         # 把 .cmd 转成 GBK+CRLF 并校验（批处理中文乱码的根治工具）
│   ├── cmd-src/              # .cmd 的 UTF-8 源模板（改脚本改这里再转码）
│   ├── amll-mock.js          # AMLL Player WS 协议模拟器（没有 AMLL 时自测试听同步）
│   ├── album-check.js        # 音乐库专辑核对入口
│   ├── song-sync-cli.js      # 歌曲自检交互入口（双击 歌曲自检.cmd）
│   ├── song-sync.js          # 歌曲自检核心：标签 + LRC 对位判定/修复
│   └── flac-tail-fix.js      # FLAC 尾部残帧检测/无损修复（--check / --apply / --list / --dir）
├── public/                   # 前端（index.html + style.css + js/core.js + js/debug.js + app.js + bili.js）
├── lib/
│   ├── server/               # 按域拆出的路由模块（bili-routes.js / log-routes.js，ctx 注入依赖）
│   ├── cli/                  # CLI：commands（执行）/ catalog（数据）/ help-render（排版）/ correct / config-utils / progress / manual / complete / tui
│   ├── downloader.js         # 下载核心：任务管理、URL 解析、元数据、校验
│   ├── net.js                # 传输层：keep-alive 连接池 / Range 分片 / 空闲超时
│   ├── flac-tail.js          # FLAC 尾部残帧检测 + 无损重封装（下载后自动调用）
│   ├── store.js              # 音乐库：Map 索引 + 800ms 合并落盘（原子写）
│   ├── multisource.js        # 多音源兜底：UNM + 自研 provider 统一换源链
│   ├── unm.js                # UNM（@unblockneteasemusic/server）封装
│   ├── netease.js            # 网易云 API 封装（搜索/专辑/歌手/歌单/播放链接通道路由）
│   ├── netease-risk.js       # 网易云风控防护层（身份统一/设备指纹/节流/熔断/通道冷却）
│   ├── logger.js             # 统一日志：环形缓冲 + 按天落盘 + 接管 console + SSE
│   ├── preview.js            # 试听会话：取链 + 流式代理（Range）+ 状态广播
│   ├── amll.js               # AMLL Player 连接器（WS 协议 V2 / LRC → structured）
│   ├── ready.js              # 服务就绪探测：轮询 /api/health，供 CLI 与 tools 共用
│   ├── browser.js            # 跨平台打开默认浏览器
│   ├── platforms.js          # 多平台搜索统一入口（QQ音乐/酷狗/酷我/汽水/咪咕）
│   ├── config.js             # 配置加载/保存（data/config.json）
│   ├── source-blacklist.js   # 错源黑名单（持久化）
│   ├── lx-manager.js         # 洛雪音源管理（拉取/下载/导入/启停/测试）
│   └── providers/
│       ├── 24bit.js          # 24bit.net 高解析音源
│       ├── rezenonance.js    # ReZenOnance（Qobuz/Amazon/Tidal 无损）
│       ├── gdstudio.js       # GD Studio 多音源
│       ├── lx-source.js      # 洛雪音源宿主运行时（vm 沙箱）
│       └── search/           # 第三方平台搜索（qq / kugou / kuwo / migu + _http）
├── data/
│   ├── config.json           # 用户配置（含 lxSource）
│   ├── lx-sources/           # 洛雪音源脚本（*.js）
│   └── source-blacklist.json  # 错源黑名单（运行时生成）
├── docs/                     # 本文档目录
└── trash/                    # 归档区（已废弃的 rust-core / android-app / 调试产物，见 trash/README.md）
```

## 换源链

当网易云官方只返回试听片段或歌曲变灰时，下载器按配置的音源顺序逐个尝试换源：

```
网易云官方 → UNM 音源（酷狗/酷我/咪咕/QQ/波点/B站...）
          → 自研 provider（24bit / rezenonance / gdstudio / lxsource）
```

- **UNM 音源**：复用 `@unblockneteasemusic/server` 的 provider，按「歌名 - 歌手」跨平台匹配。
- **自研 provider**：带熔断/限流保护，`gdstudio` 和 `lxsource` 对 VIP/付费曲有较强兜底能力。
- **错源黑名单**：下载后被证实「时长/歌名不符」的「歌 + 源」组合会被记录，重下时跳过（详见 [source-blacklist 说明](./lx-source.md#错源黑名单)）。

## 多平台搜索

搜索框上方可切换平台：**网易云 / QQ音乐 / 酷狗 / 酷我 / 咪咕**。这条链路和上面的换源链是两回事：

```
搜索（只拿元数据，不需要登录）
  lib/platforms.js  ──►  lib/providers/search/{qq,kugou,kuwo,qishui,migu}.js
下载（第三方平台的歌没有直链）
  downloader.js 判定 _platform !== 'netease' → 跳过网易官方取链与 UNM 匹配 → multisource.fallback()
```

- **为什么搜索和下载分开**：第三方平台搜到的歌只带 `hash / songmid / rid`，拿直链各要签一次名或带登录态；而项目本来就有成熟的换源链，直接按「歌名 - 歌手」匹配更稳，也复用了错源黑名单与时长校验。
- **归一化字段**：`{ id: '<平台>:<平台内id>', name, artists[], artistText, albumName, duration(ms), cover, _platform, _platformName }`，与网易 `song` 结构对齐，前端 `renderSongs` 直接能用。
- **熔断**：同一平台连续失败 3 次 → 冷却 5 分钟，`/api/platforms` 会把 `status: 'cooldown'` 与原因带给前端，界面给按钮打红点。
- **新增平台**：在 `lib/providers/search/` 加一个 `{ id, name, experimental, search() }`，再注册进 `lib/platforms.js` 的 `SOURCES` 即可（前端按钮在 `public/index.html` 的 `#srcSwitch` 里加一个 `data-src`）。

## 常用配置项（data/config.json）

| 配置段 | 说明 |
|---|---|
| `unm.sources` | UNM 换源顺序（逗号分隔的音源 key） |
| `twentyFourBit` | 24bit.net 高解析源开关与参数 |
| `rezenonance` | ReZenOnance 无损源开关与参数 |
| `gdstudio` | GD Studio 多音源开关与参数 |
| `lxSource` | 洛雪音源开关、脚本目录、启停白/黑名单 |
| `proxy` | 系统代理（换源请求可单独走代理） |
| `writeMetadata` | 是否用 ffmpeg 注入元数据 |
| `log` | 日志：`{ level: debug/info/warn/error, file: 是否按天落盘, keepDays: 保留天数 }`，也可用环境变量 `NETEASE_LOG_LEVEL` 覆盖 |

> 完整配置字段及默认值见 `lib/config.js` 的 `DEFAULTS`。
