const fs = require('fs');
const path = require('path');
const vault = require('./secret-vault');

// ---------- 敏感字段（凭证）的加密存取小工具 ----------
function getPath(obj, p) {
  return String(p).split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}
function setPath(obj, p, v) {
  const ks = String(p).split('.');
  let o = obj;
  for (let i = 0; i < ks.length - 1; i++) {
    if (!o[ks[i]] || typeof o[ks[i]] !== 'object') o[ks[i]] = {};
    o = o[ks[i]];
  }
  o[ks[ks.length - 1]] = v;
}

// 打包成 exe/apk 后 __dirname 会指向只读的快照目录，
// 因此用环境变量把「数据/下载/静态资源」根目录重定向到 exe 旁边的真实目录。
// 未设置时保持原行为（源码目录）。
const ROOT = process.env.NETEASE_APP_ROOT
  ? path.resolve(process.env.NETEASE_APP_ROOT)
  : path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
// 默认下载目录：程序根目录下的 output 文件夹
const DEFAULT_OUTPUT = path.join(ROOT, 'output');

const DEFAULTS = {
  // 网易云 cookie（扫码登录后自动写入，也可手动粘贴）
  cookie: '',
  // 可选：真实出口 IP（触发 -460 风控时填，形如 1.2.3.4）
  realIP: '',
  // 网易云风控（-460）防护层，见 lib/netease-risk.js 与 docs/风控调研-460-解决方案-2026-12-19.md
  riskControl: {
    // 总开关：false = 回到旧行为（不做身份统一 / 节流 / 熔断 / 通道路由，仅保留旧 songUrl 降级）
    enabled: true,
    // eapi 身份档位：auto（读请求用 pc、写请求用 iphone）/ pc / iphone / android / web
    // weapi 模块与 weapi 通道固定走 web 身份（浏览器 UA），不受此项影响
    identity: 'auto',
    // 相邻两次网易 API 请求的最小间隔（毫秒）：读请求 / 写操作（一起听写接口、私人FM 垃圾桶等）
    readIntervalMs: 200,
    writeIntervalMs: 500,
    // 同时在途的网易 API 请求上限（下载并发只并发传输，不等于并发打 API）
    maxConcurrent: 2,
    // 任一请求收到 -460 → 全局熔断冷却基数；连续被拒指数加倍，上限 maxCooldownMs
    cooldownMs: 30000,
    maxCooldownMs: 900000,
    // 通道级冷却（接口×协议×身份）：只冷却出问题的那一档
    channelCooldownMs: 600000,
    // 收到 -405（请求过快）后的降速窗口与倍率：窗口内所有请求间隔 ×slowFactor
    slowMs: 60000,
    slowFactor: 3,
    // /song/url/v1 通道顺序（逐一降级；legacy = 旧 /song/url，放最后作兜底）
    songChannels: ['weapi', 'iphone', 'pc', 'legacy'],
  },
  // 音质: standard / exhigh / lossless / hires / jyeffect / jymaster / sky
  quality: 'exhigh',
  // 外部工具可执行文件绝对路径。留空 = 自动探测（环境变量 FFMPEG_PATH/FFPROBE_PATH/FFPLAY_PATH
  // 优先，再找 System32 / 常见安装目录 / PATH）。改这里需重启生效。
  tools: {
    ffmpegPath: '',
    ffprobePath: '',
    ffplayPath: '',
  },
  // 各类超时（毫秒）。0 = 用代码内置默认值，无需重启（每次用到时读配置）。
  timeouts: {
    // 下载后 ffmpeg 重封装/转码的基础超时；实际按文件体积放宽到最多 10 分钟
    remuxMs: 120000,
    // UNM 端口探测（tcp）与 HTTP 响应探测
    unmTcpMs: 1500,
    unmHttpMs: 4000,
    // 网易代理健康失败后的冷却时间（冷却期内直连，避免每次都白试一次超时）
    proxyCooldownMs: 30000,
    // AMLL 心跳 ping 间隔
    amllPingMs: 30000,
  },
  // /api/health 磁盘剩余空间预警：剩余低于 diskMinFreeGB 或低于 diskMinFreePct% 任一条即 low=true
  health: {
    diskMinFreeGB: 5,
    diskMinFreePct: 5,
  },
  // 启动阶段的重活（补录音乐库 importFromDisk、后台音质标签修正 relabelLibrary）默认延后到就绪后空闲时执行；
  // 设为 deferHeavyWork:false 可恢复启动时立刻跑（老行为）。
  startup: {
    deferHeavyWork: true,
    deferMs: 1500,
  },
  // CLI 专用开关：noWeb=true 等同 --no-web，纯命令行 / TUI 模式不启动内置 HTTP 服务
  cli: {
    noWeb: false,
  },
  // HTTP 服务（网页面板）端口。0 = 沿用各入口默认值（CLI 5273 / 裸跑 server.js 8088）；
  // 设成非 0 时命令行 --port 与环境变量 PORT 仍优先，其余场景统一用这个值。
  appPort: 0,
  // 输出码率（kbps）：>0 时把下载到的音频统一转成该码率的 MP3；0 = 保留原始音质
  // 例如 128 → 每首约 3~4 MB，即使音源给的是 FLAC 也会压成小体积 MP3
  outputBitrate: 0,
  // 同时下载数量
  concurrency: 4,
  // 下载限速（F1）：kbps，0 = 不限速。
  // maxKbps 是全局共享配额（所有任务/分片扣同一只桶）；perTaskKbps 是单个任务配额。
  // 两者同时设置时取更严格者；改配置后下一次下载立即生效，无需重启。
  download: {
    maxKbps: 0,
    perTaskKbps: 0,
  },
  // 下载目录（默认同级 output 文件夹）
  downloadDir: DEFAULT_OUTPUT,
  // 文件命名模板，可用变量 {index} {title} {artist} {album} {id}
  filenameTemplate: '{artist} - {title}',
  // 系统代理
  proxy: {
    // 是否让网易 API 请求（搜索/歌单/详情等）走代理；false = 直连
    enabled: true,
    // 网易 API 请求走的代理地址（通常指向 UNM 的 HTTP 端口）
    url: 'http://127.0.0.1:8080',
    // 换源请求（UNM provider / pyncmd / gdstudio / YouTube 等）是否走代理。
    // 独立于 enabled：即使网易 API 直连，换源也能单独走代理翻墙。
    forSource: false,
    // 换源请求专用的代理地址（可与 url 不同，例如 url 指向 UNM 端口、这里指向 Clash 端口）。
    // 留空 = 换源时跟随 url。
    sourceUrl: '',
  },
  // UnblockNeteaseMusic 设置
  unm: {
    enabled: true,
    // 内置 UNM 代理（unm-proxy）监听端口。默认 52100；被占用时自动复用外部进程。
    // 仅当用内置代理时生效；unm.url 指向的"服务地址"是另一回事（换源 API 地址）。
    proxyPort: 52100,
    // UNM 服务地址；留空 = 跟随 proxy.url（推荐，改了代理地址不用再改这里）
    url: '',
    // 用户是否显式填过地址（区分“默认值”与“自己指定”，便于以后改默认不覆盖用户设置）
    urlCustomized: false,
    // 音源优先级，留空则用默认（kugou/bodian/migu/ytdlp）
    sources: [],
    // 先用官方链接，拿不到或变灰时才用 UNM
    fallbackOnly: true,
    // F5：UNM 上游开关映射（重启内置 UNM 代理后生效）。
    // enableFlac 优先 FLAC；searchAlbum 搜索带专辑名；followSourceOrder 按 sources 顺序；
    // selectMaxBr 并发挑最高码率（与 followSourceOrder 互斥，优先 selectMaxBr）。
    flags: {
      enableFlac: false,
      searchAlbum: false,
      followSourceOrder: false,
      selectMaxBr: false,
    },
  },
  twentyFourBit: {
    enabled: false,
    baseUrl: 'https://www.24bit.net',
    quality: '24bit-192',
    timeout: 15000,
    token: '',
    // 登录后的浏览器 Cookie（站点对匿名访问有每日限额）
    cookie: '',
  },
  // ReZenOnance：公开的 Qobuz/Amazon/Tidal 无损网关，匿名每日有额度
  rezenonance: {
    enabled: true,
    baseUrl: 'https://rezenonance.onrender.com',
    timeout: 30000,
  },
  // GD Studio 多音源网关：跨 netease/joox/bilibili 搜索 + 直链解析，
  // 对网易云付费/无版权曲有更强的兜底换源能力
  gdstudio: {
    enabled: true,
    baseUrl: 'https://music-api.gdstudio.xyz',
    timeout: 8000,
    // 搜索用的上游音源（GD Studio 当前可用源），按顺序优先
    sources: ['netease', 'joox', 'bilibili'],
  },
  // 洛雪音源（lx-music）：在服务端模拟洛雪宿主环境，跑六音/星海/星澜等
  // 现成音源脚本，复用它们的直链解析能力（尤其网易云 VIP/付费曲）。
  lxSource: {
    enabled: true,
    // 音源脚本目录（放 .js 音源脚本）或单个 .js 文件路径
    paths: ['data/lx-sources'],
    // 单个音乐 URL 请求超时（ms）
    timeout: 15000,
    // 启用的音源脚本文件名白名单（不含目录，如 ['xinghai-v3222.js']）。
    // 非空时只加载列出的脚本；为空则加载目录下全部脚本。
    enabledSources: [],
    // 禁用的音源脚本文件名黑名单（优先级高于 enabledSources）。
    disabledSources: [],
    // 并发评选：先并发探测所有脚本的最佳档位，按「当前所选音质」选出最高的那个再下载。
    // false 则退回旧行为（按脚本顺序，谁先解出直链就用谁）。
    selectBest: true,
    // 评选总超时（ms）：脚本后端卡住时不再干等，到点就用已有结果评选
    probeTimeout: 8000,
  },
  // 下载完成后用 ffmpeg 注入元数据（标题/歌手/专辑/曲目号/歌词/封面等）
  writeMetadata: true,
  // B 站音乐（扫码登录 / 收藏夹 / 音频下载）
  bilibili: {
    // 当前账号 cookie（扫码后自动写入）
    cookie: '',
    // 下载音频统一转成 MP3 的码率（kbps）；0 = 不转码，保留原始 m4a/flac
    mp3Bitrate: 320,
    // 下载时自动用网易云搜索匹配元数据（歌名/歌手/专辑/封面/歌词）
    autoMatch: true,
    // B 站音频下载到下载目录下的哪个子文件夹
    downloadSubdir: 'B站',
    // 收藏夹下载时按「收藏夹名」再分一层子目录
    folderByFav: true,
    // 改元数据（手动编辑 / 指定元数据 / 重新匹配）后，把音频文件按「作者 - 标题」重命名
    renameOnMeta: true,
    // B 站接口是否走系统代理（默认直连，B 站对代理 IP 更敏感）
    useProxy: false,
  },
  // F8：多源歌词聚合与批量补词
  // mode=primary：保持原来的按来源取词；aggregate：下载/补词时并发比对多源择优
  lyrics: {
    mode: 'primary',
    sources: ['netease', 'qishui', 'lrclib', 'lrcapi'],
    lrcApiBase: 'https://api.lrc.cx',
    timeoutMs: 8000,
    batchConcurrency: 3,
  },
  // 元信息增强：内嵌歌词到音频标签 + 同时导出 .lrc 文件
  embedLyrics: true,       // 把歌词写进音频文件标签（lyric / unsyncedlyrics）
  exportLrc: true,         // 同时在音频同目录导出 .lrc 歌词文件
  mergeTranslation: true,  // 翻译歌词合并进原唱歌词（"原文 / 译文"）
  // 同名文件是否覆盖
  overwrite: false,
  // 增量下载：跳过 download 库里已存在且文件仍在的歌曲
  skipDownloaded: true,
  // 音质自动降级：首选音质拿不到时依次尝试 exhigh / standard
  autoQualityFallback: true,
  // 单曲失败后的重试次数（不含首次）
  retries: 2,
  // 取链预取：提前并发解析接下来几首的直链（'auto' = 跟并发数一致；0 = 关闭）
  // 换源解析是单首延迟大头（0.3~8s），预取相当于把这段等待藏到上一首的下载时间里。
  prefetch: 'auto',
  // 分片下载：大文件用多路 Range 并行拉，单连接被 CDN 限速时明显更快
  segment: {
    // 关闭后一律单流
    enabled: true,
    // 超过该体积才分片（MB）。太小反而因为多次握手变慢
    thresholdMB: 16,
    // 分片数（1~8）
    parts: 3,
  },
  // 下载过程中 socket 空闲多少毫秒算「卡住」（超时后交给重试换源）
  downloadIdleMs: 20000,
  // 错源校验：下载后用 ffprobe 比对时长/标题，UNM 匹配错歌时给出警告
  verifyMatch: true,
  // 试听：后端取链 + 流式代理（透传 Range），网页 <audio> 播放
  preview: {
    // 是否开放试听接口
    enabled: true,
    // 试听音量（0~1）：重启后恢复，避免和 AMLL 那边对不上
    volume: 1,
    // 试听音质：比下载低一档，起播更快（想听无损可改 lossless）
    quality: 'exhigh',
    // F7：AMLL 歌词来源。ttml-first 优先逐词（本地同名 .ttml → AMLL TTML DB → LRC），
    // netease-first 保持原来的「平台 LRC 优先」，拿不到词时才回退 TTML。
    lyricSource: 'ttml-first',
    // TTML 镜像（留空用内置列表），单源超时毫秒，以及下载时是否同名落盘 .ttml
    ttmlMirrors: [],
    ttmlTimeoutMs: 2500,
    exportTtml: false,
    // 直链「保鲜期」（毫秒）：暂停超过这么久再续播会先重新解析，
    // 否则拿过期签名起 ffplay 会秒退（表现为点了播放没声音）
    urlTtlMs: 10 * 60 * 1000,
    // AMLL Player 连接器（AMLL WebSocket Protocol V2，由 AMLL Player 作为 WS 服务端）
    amll: {
      enabled: false,
      // 用户手动填写；AMLL Player 默认监听这个地址
      url: 'ws://127.0.0.1:11444',
      // AMLL 端口：>0 时覆盖 url 里的端口（port 优先，url 其余部分照用）；
      // 0 = 完全按 url 原样连接。这样只改端口不用重填整条地址，且与旧配置兼容。
      port: 0,
      // 断线/连不上后是否自动重连。默认 false：只在程序启动、保存设置、手动 /amll reconnect
      // 时连接一次；连不上就停在未连接，不再后台反复重试。设 true 恢复旧的指数退避自动重连。
      autoReconnect: false,
    },
  },
  // 网易云「一起听」：把本机播放器当成房间客户端，跟随对方切歌/播放状态
  listenTogether: {
    // 是否启用（默认关：涉及真实账号进房，按需打开）
    enabled: false,
    // 轮询 sync/playlist/get 间隔（毫秒，最小 1000；默认 1s，跟随对方操作更及时）
    pollMs: 1000,
    // 心跳保活间隔（毫秒）
    heartbeatMs: 20000,
    // 是否按流逝时间补偿对方进度（PLAY 时补，PAUSE 不补）
    compensateProgress: true,
    // 是否把本机切歌/播停/拖进度自动上报给房间
    autoReport: true,
    // 本机播放中周期上报 PROGRESS 的间隔（毫秒）：5000~120000，默认 5000；0 = 关闭
    // 开启后仅在 enabled && 在房 && autoReport && 本机在播网易云歌曲 时发送；失败只记 warn、不计入房间失效计数
    progressMs: 5000,
    // 是否把房间信息落盘，重启后自动恢复心跳
    persistRoom: true,
    // 是否启用云信 IM 长连接聊天桥（关 = 只走 HTTP 发送 / 历史轮询降级）
    im: true,
    // 是否启用多人一起听房间（私密好友房；关 = 拒绝创建/加入多人房、不恢复多人房）
    multi: true,
  },
  // 试听歌曲磁盘缓存：听过的音频落盘，下次同曲直接本地起播（不进音乐库）
  cache: {
    // 是否启用试听缓存
    audio: true,
    // 缓存目录；留空 = data/cache/audio
    dir: '',
    // 容量上限（MB），超出按最久未访问淘汰
    maxMB: 2048,
    // 最多缓存多少首歌（同一首不同音质算一首），超出按最久未访问淘汰
    maxSongs: 80,
    // 起播后等多少毫秒再开始写缓存（先保证播放流畅）
    delayMs: 3000,
    // 内存 API 缓存（搜索/详情/歌词/直链）：ttlMs 过期、max 条数上限。
    // 启动时读一次，改后需重启生效。ttlMs 设 0 = 用代码默认值。
    api: {
      search: { max: 300, ttlMs: 3 * 60 * 1000 },   // 搜索结果
      detail: { max: 500, ttlMs: 30 * 60 * 1000 },  // 详情/专辑/歌单
      lyric: { max: 300, ttlMs: 60 * 60 * 1000 },   // 歌词
      url: { max: 500, ttlMs: 4 * 60 * 1000 },      // 播放链接（有失效时间）
    },
  },
  // 界面：启动点阵图 / about 页用的图片
  ui: {
    // 图片路径：留空或不存在时显示内置 ASCII 图案，不影响启动；填自己的图片绝对路径即可
    bannerImage: '',
    // 最大列宽与最大字符行数（会按终端宽度再收窄）
    bannerWidth: 44,
    bannerRows: 22,
    // 普通终端用真彩色半块；TUI 面板自动退化为灰度
    bannerColor: true,
    // 透明底：把贴着图片边缘的纯色背景挖掉，只画角色本身（白底图不会带一块白板）
    bannerTransparent: true,
    // 背景色容差：和「四边检测到的背景色」相差多少以内算背景（默认 8）
    bannerBgTol: 8,
    // 灰度图反相：null = 按图片亮度自动判断（白底图自动反相），true/false 强制
    bannerInvert: null,
    // CLI 面板/启动画面的配色（取自 fish-theme-damin 的同一套预设，见 lib/cli/theme.js）
    // mocha（默认）· macchiato · frappe · latte · gruvbox · gruvbox-light · tokyonight
    // rosepine · nord · dracula · solarized · solarized-light · base16 · base16-light
    // zenburn · colorblind · high-contrast
    cliTheme: 'mocha',
    // 网页端配色方案（见 lib/web-themes.js）：material（默认，内置 M3 紫）
    // damin/mocha · gruvbox · tokyonight · nord · dracula · rosepine · solarized
    // 只换颜色令牌，日间/深色开关照旧（每种方案都有两套）
    webTheme: 'material',
    // 毛玻璃强度（网页）：solid 关玻璃 · soft 微透 · standard 默认 · clear 能看清背景图
    // 只驱动 style.css 里的 --glass-* 变量，不影响任何功能
    glass: 'standard',
    // 启动画面 / /about 底部那句话（lib/hitokoto.js）。CLI 里用 /quote 改。
    quote: {
      // 关掉就不显示（启动画面与 /about 都留空，不影响其它任何东西）
      enabled: true,
      // auto = 只用 hitokoto 接口 · mix = 接口 + 自造句各半 · custom = 只用自造句
      mode: 'auto',
      // hitokoto 分类：a 动画 b 漫画 c 游戏 d 文学 e 原创 f 网络 g 其他
      //                h 影视 i 古诗 j 网易云 k 哲学 l 抖机灵
      // 默认不含 d 文学 / g 其他 / i 古诗（半文不白的句子太多，用户明确说不要古诗）
      categories: ['a', 'b', 'c', 'e', 'f', 'h', 'j', 'k', 'l'],
      // 自己写的句子：纯文本，或「句子 —— 出处」（也认 -- / | 分隔）
      custom: [],
    },
    // 终端面板（TUI，lib/cli/tui.js）自身的可配置项：`/tui key=value` 改，立即生效并落盘。
    // 每一项都在 config.md 有表；范围/类型在 lib/cli/commands.js 的 TUI_RULES 里校验。
    tui: {
      throttleMs: 40,       // 重绘节流毫秒（10~500）：越大越省 CPU，日志洪峰时刷新越慢
      clock: true,          // 每行开头显示时间 HH:MM:SS
      levelTag: true,       // 显示级别标签（INFO / WARN / ERROR …）
      moduleTag: true,      // 显示模块标签 [cli] [netease] …
      wrap: true,           // 长行折行；false = 单行截断（更紧凑，长内容看不全）
      maxLines: 4000,       // 面板最多保留的显示行（500~20000）
      maxEntries: 3000,     // 面板缓存的原始终日志条数（200~10000）
      historySize: 200,     // ↑/↓ 历史命令条数（20~2000）
      ghost: true,          // Tab 补全的浅灰 ghost 提示（fish 风格）
      menuDesc: true,       // 补全候选菜单右侧的说明列
      hints: true,          // 状态栏右侧快捷键提示
      playback: true,       // 状态栏显示当前曲目与进度
      header: true,         // 顶部标题栏（产品名 / 地址 / 内存 / 任务）
      playTime: true,       // 标题栏右侧「已播 xx / 总长」
      progress: true,       // 任务进度区：下载任务 / 后台检查的实时进度条（日志区下方）
      progressAnimate: true,// 进度条流光与脉冲动画（关掉静态显示，省一点 CPU）
    },
  },
  // 动态封面（Apple Music 动态专辑图 / Spotify Canvas 循环小视频，见 lib/dynamic-cover.js）
  dynamicCover: {
    // 下载完成后自动抓一遍（要 cookie/token 才有意义，默认关）
    enabled: false,
    // 整张专辑（含「歌手下全部专辑」「专辑页下载整张」）自动抓，不受上面那个开关限制。
    // 专辑是一整套的东西，缺一张动图特别显眼；单曲批量下载则听 enabled。
    autoAlbum: true,
    // auto = spotify → apple → local；也可写死 spotify / apple / local / none
    provider: 'auto',
    // 剪多长（秒）。0 = 不截断，保留原始长度 —— 动态封面本身是整段循环，
    // 砍在中间循环点就断了，所以默认不剪。想省体积再填个数字（比如 8）
    maxSeconds: 0,
    // 输出边长（像素，正方形裁切）。640 比 480 清楚一档，单张也就 300~500KB
    size: 640,
    // 转码档位：high = crf 20 / preset medium（默认，肉眼看不出块）；std = crf 24 / veryfast（快、省 CPU）
    quality: 'high',
    // 同一张专辑的每首歌抓到的其实是同一段动图：按内容 sha1 只存一份，其它位置做硬链接
    dedupe: true,
    // 一次抓两版（apple + spotify）并存成 <同名>.cover.apple.mp4 / .cover.spotify.mp4
    both: false,
    // 两版都在时，<同名>.cover.mp4 用哪一版
    prefer: 'apple',
    // 试听时也顺手抓（抓下来 AMLL 能用首帧、SPW 能直接放；见 lib/preview.js _maybeFetchCover）
    previewFetch: false,
    // 把成品 mp4 镜像一份到 %APPDATA%\net.stevexmh.amllplayer\amll-dynamic-cover\
    // 为什么要多存一份：AMLL 插件的 asset 协议只放行 $APPDATA/**，音乐目录在别的盘就读不到。
    // 镜像之后插件用 convertFileSrc 直接播本地文件，不依赖 HTTP 服务在跑
    amllMirror: true,
    // AMLL 插件行为（/cover amll 命令与插件设置页共用；插件每 4 秒从 /api/cover-amll 取一次）
    amll: {
      // 在 AMLL 上显示哪一版：both = Apple 大封面 + Spotify Canvas 全屏（默认混搭）；
      // apple = 只用 Apple 版（不放 Spotify）；spotify = 只用 Spotify（视频直接当大封面）
      mode: 'both',
      canvas: true,            // 是否允许 Spotify Canvas 全屏舞台
      canvasEverySec: 0,       // 出现频率：>0 = 每隔 N 秒一场；0 = 整首随机
      canvasTimes: 2,          // 每首最多几场（1~20）
      canvasRepeats: 1,        // 每场连续重复播放几遍（1~10；1 = 播一遍就退）
      canvasMaxSec: 20,        // 单场停留上限（秒，4~180；重复多遍时自动放宽到够播完）
      canvasHideCover: true,   // Canvas 播放时藏起大封面，只留歌名
      canvasOnlyLyric: false,  // 只在歌词页放 Canvas
    },
    // 抓取走的代理（Spotify/Apple 在国内基本都要）；留空 = 直连
    proxy: '',
    // 本地现成视频目录（相对路径也行）：<歌手 - 歌名>.mp4
    dir: '',
    spotify: {
      // 登录 open.spotify.com 后从 Cookie 里拷 sp_dc
      spDc: '',
      // web player 的 access token（短效，约 1 小时）。
      // 2026-12 起三个换 token 的接口全封了，只能靠浏览器抓：
      // /cover spotify-token（内部走 CDP 注入 sp_dc，从请求头里捞 Bearer）
      accessToken: '',
      accessTokenAt: 0,
    },
    apple: {
      // amp-api 的 developer token（长期可用，过期要换）
      developerToken: '',
      // 可选：订阅账号的 media-user-token（要会员动态封面时填）
      mediaUserToken: '',
      // 商店区域：us/jp/cn…（动态封面在 cn 区极少，默认查 us；匹配靠歌名，跟曲库区域无关）
      storefront: 'us',
    },
  },
  // 下载后自检（tools/song-sync.js，见 lib/song-sync.js 的调用封装）
  // 任务结束后对**本次新增的文件**跑一遍：查标签对不对、歌词配不配得上
  songSync: {
    // 默认开。只体检、不改文件，几秒到几十秒（每首一次 LRCLIB 查询，带缓存）
    auto: true,
    // 判错就改：标签用官方值覆盖、歌词换官方同步词。改前自动备份（song-sync 自己会做）
    apply: false,
    // 不联网：快很多，但判不出「标签与官方冲突」「歌词版本不对」，只查文件名/目录/乱码
    offline: false,
    // 整批超时（秒）。专辑十几首 + 网络慢的时候 240s 够用；超时只记日志，不影响下载结果
    timeoutSec: 240,
  },
  // 订阅追更（lib/subscriptions.js + lib/scheduler.js）：收藏歌单 / 关注歌手定时检查新增曲目
  subscriptions: {
    enabled: true,
    // 检查间隔（分钟，最少 15）
    intervalMin: 360,
    // 发现新曲目自动建下载任务；false = 只记录不下载
    autoDownload: true,
    // 单个订阅一次最多入队几首
    maxNewPerRun: 30,
    // 追更下载用的音质，空 = 跟随全局 quality
    quality: '',
  },
  // 定时任务（lib/scheduler.js）：缓存清理 + 定时自检；间隔写 0 = 关闭对应任务
  scheduler: {
    enabled: true,
    // 调度器心跳（秒，15~300）
    tickSec: 60,
    // 定时跑 song-sync 体检的间隔（分钟，最少 30；0 = 关闭）
    autoCheckMin: 720,
    // 清理试听缓存超额部分 + data/browser-profile 垃圾的间隔（分钟，最少 15；0 = 关闭）
    cacheCleanMin: 180,
    // browser-profile 里超过多少天的 Chromium 缓存 / 日志才清（0 = 只清超过 1 小时的）
    profileJunkDays: 7,
    // 单次定时体检的总超时（分钟）
    checkTimeoutMin: 15,
  },
  // 日志（lib/logger.js 读取）
  log: {
    // 控制台/落盘级别：debug | info | warn | error
    // 排查问题时切 debug，能看到每个请求、每次换源的细节
    level: 'info',
    // 是否按天写 data/logs/app-YYYY-MM-DD.log
    file: true,
    // 保留天数（超过的日志文件在启动时清理）
    keepDays: 7,
    // 内存日志缓冲最多留多少条（200~20000；环境变量 NETEASE_LOG_BUFFER 优先）。
    // 网页 🐞 面板、/log、TUI 面板都是读这份缓冲 —— 越大翻得越远，占内存也越多
    maxEntries: 3000,
  },
};

// Cookie 属性名（从浏览器复制 Set-Cookie 时会带上，不能当成 cookie 键值）
const COOKIE_ATTRS = /^(max-age|expires|path|domain|httponly|secure|samesite|priority|version|comment|partitioned)$/i;

/**
 * 规范化 cookie 字符串：
 *  - 兼容浏览器 / 抓包工具复制出来的 "k=v; Max-Age=...; Expires=...; Path=/..." 形式
 *  - 去掉属性项、空值，重复键保留最后一个（例如多处出现的 MUSIC_A_T）
 * 这样 NETeaseCloudMusicApi 发给网易的 header 才是干净的 "k=v; k=v"。
 */
function normalizeCookie(raw) {
  if (!raw) return '';
  const text = String(raw).trim();
  if (!text) return '';
  const map = new Map();
  for (const piece of text.split(';')) {
    const seg = piece.trim();
    if (!seg) continue;
    const i = seg.indexOf('=');
    if (i <= 0) continue;
    const name = seg.slice(0, i).trim();
    const value = seg.slice(i + 1).trim();
    if (!name || COOKIE_ATTRS.test(name) || !value) continue;
    map.set(name, value);
  }
  if (!map.size) return text;
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

let _dirsOk = false;
function ensureDirs() {
  if (_dirsOk) return;
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  // exe 首次运行时 output 目录可能不存在，提前建好，避免下载报错
  if (!fs.existsSync(DEFAULT_OUTPUT)) fs.mkdirSync(DEFAULT_OUTPUT, { recursive: true });
  _dirsOk = true;
  setupWatcher();
}

// 内存缓存：netease.call() 等热路径每次请求都会 load()。
// 以前每次 load 都 statSync(CONFIG_PATH)；现在：
//   ① fs.watch 监听 data 目录，外部手改 config.json 立即失效缓存；
//   ② 无 watch 事件时也最多每 500ms 探测一次文件指纹（兜底网络盘/事件丢失）；
//   ③ save() 写盘后直接刷新缓存并重置探测时间，紧接着的 load() 零 statSync。
const PROBE_MS = 500;
let _cache = null;
let _cacheStamp = '';
let _probeAt = 0;
let _watcher = null;
let _cacheDecrypted = false;      // _cache 是否已是「解密后的合并配置」（save 后为 true）
let _sealedRaw = new Map();       // 最近一次从磁盘读到的敏感字段密文：path → vault:v1:…
let _migrating = false;           // 正在把旧明文配置迁移成密文（防止 load → save → load 递归）

function setupWatcher() {
  if (_watcher || process.env.NETEASE_CONFIG_NO_WATCH === '1') return;
  try {
    _watcher = fs.watch(DATA_DIR, (evt, name) => {
      if (!name || String(name) === 'config.json') {
        _probeAt = 0;
        _cache = null;
        _cacheStamp = '';
      }
    });
    _watcher.on('error', () => { /* 监听失败退回 500ms 轮询 */ });
    if (_watcher.unref) _watcher.unref();
  } catch (e) { /* 某些文件系统不支持 watch，退回轮询 */ }
}

function fileStamp() {
  try {
    const st = fs.statSync(CONFIG_PATH);
    return `${st.mtimeMs}|${st.size}`;
  } catch (e) {
    return 'missing';
  }
}

function readStored() {
  const now = Date.now();
  // 500ms 内且有缓存：直接返回，不碰文件系统
  if (_cache && now - _probeAt < PROBE_MS) return { stored: _cache, stamp: _cacheStamp };
  const stamp = fileStamp();
  _probeAt = now;
  if (_cache && _cacheStamp === stamp) return { stored: _cache, stamp };
  let stored = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      stored = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
    }
  } catch (e) {
    console.warn('[config] 读取配置失败，使用默认值:', e.message);
  }
  _cache = stored;
  _cacheStamp = stamp;
  _cacheDecrypted = false;
  return { stored, stamp };
}

function invalidateCache() {
  _cache = null;
  _cacheStamp = '';
  _probeAt = 0;
}

function load() {
  ensureDirs();
  const { stored } = readStored();
  const merged = {
    ...DEFAULTS,
    ...stored,
    proxy: { ...DEFAULTS.proxy, ...(stored.proxy || {}) },
    riskControl: { ...DEFAULTS.riskControl, ...(stored.riskControl || {}) },
    unm: {
      ...DEFAULTS.unm,
      ...(stored.unm || {}),
      flags: { ...DEFAULTS.unm.flags, ...((stored.unm || {}).flags || {}) },
    },
    twentyFourBit: { ...DEFAULTS.twentyFourBit, ...(stored.twentyFourBit || {}) },
    rezenonance: { ...DEFAULTS.rezenonance, ...(stored.rezenonance || {}) },
    gdstudio: { ...DEFAULTS.gdstudio, ...(stored.gdstudio || {}) },
    bilibili: { ...DEFAULTS.bilibili, ...(stored.bilibili || {}) },
    lxSource: { ...DEFAULTS.lxSource, ...(stored.lxSource || {}) },
    preview: {
      ...DEFAULTS.preview,
      ...(stored.preview || {}),
      amll: { ...DEFAULTS.preview.amll, ...((stored.preview || {}).amll || {}) },
    },
    listenTogether: { ...DEFAULTS.listenTogether, ...(stored.listenTogether || {}) },
    segment: { ...DEFAULTS.segment, ...(stored.segment || {}) },
    download: { ...DEFAULTS.download, ...(stored.download || {}) },
    lyrics: { ...DEFAULTS.lyrics, ...(stored.lyrics || {}) },
    tools: { ...DEFAULTS.tools, ...(stored.tools || {}) },
    timeouts: { ...DEFAULTS.timeouts, ...(stored.timeouts || {}) },
    health: { ...DEFAULTS.health, ...(stored.health || {}) },
    startup: { ...DEFAULTS.startup, ...(stored.startup || {}) },
    cli: { ...DEFAULTS.cli, ...(stored.cli || {}) },
    subscriptions: { ...DEFAULTS.subscriptions, ...(stored.subscriptions || {}) },
    scheduler: { ...DEFAULTS.scheduler, ...(stored.scheduler || {}) },
    cache: {
      ...DEFAULTS.cache,
      ...(stored.cache || {}),
      api: {
        search: { ...DEFAULTS.cache.api.search, ...(((stored.cache || {}).api || {}).search || {}) },
        detail: { ...DEFAULTS.cache.api.detail, ...(((stored.cache || {}).api || {}).detail || {}) },
        lyric: { ...DEFAULTS.cache.api.lyric, ...(((stored.cache || {}).api || {}).lyric || {}) },
        url: { ...DEFAULTS.cache.api.url, ...(((stored.cache || {}).api || {}).url || {}) },
      },
    },
    ui: {
      ...DEFAULTS.ui,
      ...(stored.ui || {}),
      // 嵌套块单独合并：只写过一项（比如 /tui clock=false）时，其余项仍取默认值
      tui: { ...DEFAULTS.ui.tui, ...(((stored.ui || {}).tui) || {}) },
      quote: { ...DEFAULTS.ui.quote, ...(((stored.ui || {}).quote) || {}) },
    },
    log: { ...DEFAULTS.log, ...(stored.log || {}) },
    songSync: { ...DEFAULTS.songSync, ...(stored.songSync || {}) },
    dynamicCover: {
      ...DEFAULTS.dynamicCover,
      ...(stored.dynamicCover || {}),
      spotify: { ...DEFAULTS.dynamicCover.spotify, ...((stored.dynamicCover || {}).spotify || {}) },
      apple: { ...DEFAULTS.dynamicCover.apple, ...((stored.dynamicCover || {}).apple || {}) },
      amll: { ...DEFAULTS.dynamicCover.amll, ...((stored.dynamicCover || {}).amll || {}) },
    },
  };
  // 没被用户显式指定过地址时，一律跟随 proxy.url：
  // 这样在设置里改了代理地址，UNM 检测也跟着走，不会死盯 8080。
  if (!merged.unm.urlCustomized) merged.unm.url = '';
  // 兼容旧配置：如果之前指向 downloads，改回默认 output
  if (merged.downloadDir && merged.downloadDir.endsWith(path.join('neteast music', 'app', 'downloads'))) {
    merged.downloadDir = DEFAULT_OUTPUT;
  }
  // 项目搬家兼容：旧配置里残留的绝对路径（如整个项目换了盘符）已失效时，
  // 若仍明显属于本项目的 output，就回退到当前根目录的 output，避免继续往旧盘写。
  if (merged.downloadDir) {
    const abs = path.resolve(merged.downloadDir);
    const isStale =
      abs !== path.resolve(DEFAULT_OUTPUT) &&
      !fs.existsSync(abs) &&
      /neteast\s*music/i.test(abs);
    if (isStale) {
      console.warn('[config] 下载目录已失效，回退到默认 output:', abs, '->', DEFAULT_OUTPUT);
      merged.downloadDir = DEFAULT_OUTPUT;
    }
  }
  // 统一 cookie 格式（去除 Max-Age/Expires/Path 等属性项）
  merged.cookie = normalizeCookie(merged.cookie);

  // 凭证：磁盘上是 vault:v1:… 密文，内存里还原成明文交给业务；旧明文配置顺手迁移成密文
  if (!_cacheDecrypted) {
    const paths = vault.SENSITIVE_PATHS;
    _sealedRaw = new Map();
    const tokens = paths.map((p) => {
      const raw = getPath(stored, p);
      if (vault.isSealed(raw)) { _sealedRaw.set(p, raw); return raw; }
      return '';
    });
    const plains = vault.unsealMany(tokens);
    let plaintextCount = 0;
    paths.forEach((p, i) => {
      if (tokens[i]) {
        setPath(merged, p, plains[i]);
      } else {
        const raw = getPath(stored, p);
        if (typeof raw === 'string' && raw !== '' && !vault.isSealed(raw) && !p.startsWith('qishui.')) plaintextCount++;
      }
    });
    if (plaintextCount > 0 && !_migrating) {
      _migrating = true;
      try {
        save(merged);
        console.log(`[config] 已把 ${plaintextCount} 项明文凭证加密存储（${vault.backend() === 'dpapi' ? 'Windows DPAPI' : 'AES-256-GCM'}）`);
      } catch (e) {
        console.warn('[config] 凭证加密迁移失败，暂时仍按明文读写:', e.message);
      } finally { _migrating = false; }
    }
  }
  return merged;
}

function save(cfg) {
  ensureDirs();
  const cur = load();
  const merged = { ...cur, ...cfg };
  if (cfg.proxy) merged.proxy = { ...cur.proxy, ...cfg.proxy };
  if (cfg.riskControl) merged.riskControl = { ...cur.riskControl, ...cfg.riskControl };
  if (cfg.twentyFourBit) merged.twentyFourBit = { ...cur.twentyFourBit, ...cfg.twentyFourBit };
  if (cfg.rezenonance) merged.rezenonance = { ...cur.rezenonance, ...cfg.rezenonance };
  if (cfg.gdstudio) merged.gdstudio = { ...cur.gdstudio, ...cfg.gdstudio };
  if (cfg.bilibili) merged.bilibili = { ...cur.bilibili, ...cfg.bilibili };
  if (cfg.lxSource) merged.lxSource = { ...cur.lxSource, ...cfg.lxSource };
  if (cfg.preview) {
    merged.preview = { ...cur.preview, ...cfg.preview };
    if (cfg.preview.amll) merged.preview.amll = { ...cur.preview.amll, ...cfg.preview.amll };
  }
  if (cfg.listenTogether) merged.listenTogether = { ...cur.listenTogether, ...cfg.listenTogether };
  if (cfg.segment) merged.segment = { ...cur.segment, ...cfg.segment };
  if (cfg.download) merged.download = { ...cur.download, ...cfg.download };
  if (cfg.lyrics) merged.lyrics = { ...cur.lyrics, ...cfg.lyrics };
  if (cfg.tools) merged.tools = { ...cur.tools, ...cfg.tools };
  if (cfg.timeouts) merged.timeouts = { ...cur.timeouts, ...cfg.timeouts };
  if (cfg.health) merged.health = { ...cur.health, ...cfg.health };
  if (cfg.startup) merged.startup = { ...cur.startup, ...cfg.startup };
  if (cfg.cli) merged.cli = { ...cur.cli, ...cfg.cli };
  if (cfg.subscriptions) merged.subscriptions = { ...cur.subscriptions, ...cfg.subscriptions };
  if (cfg.scheduler) merged.scheduler = { ...cur.scheduler, ...cfg.scheduler };
  if (cfg.cache) {
    merged.cache = { ...cur.cache, ...cfg.cache };
    if (cfg.cache.api) {
      merged.cache.api = { ...cur.cache.api };
      for (const k of ['search', 'detail', 'lyric', 'url']) {
        merged.cache.api[k] = { ...cur.cache.api[k], ...(cfg.cache.api[k] || {}) };
      }
    }
  }
  if (cfg.ui) {
    merged.ui = { ...cur.ui, ...cfg.ui };
    if (cfg.ui.tui) merged.ui.tui = { ...cur.ui.tui, ...cfg.ui.tui };
    if (cfg.ui.quote) merged.ui.quote = { ...cur.ui.quote, ...cfg.ui.quote };
  }
  if (cfg.log) merged.log = { ...cur.log, ...cfg.log };
  if (cfg.songSync) merged.songSync = { ...cur.songSync, ...cfg.songSync };
  if (cfg.dynamicCover) {
    merged.dynamicCover = { ...cur.dynamicCover, ...cfg.dynamicCover };
    if (cfg.dynamicCover.spotify) merged.dynamicCover.spotify = { ...cur.dynamicCover.spotify, ...cfg.dynamicCover.spotify };
    if (cfg.dynamicCover.apple) merged.dynamicCover.apple = { ...cur.dynamicCover.apple, ...cfg.dynamicCover.apple };
    if (cfg.dynamicCover.amll) merged.dynamicCover.amll = { ...cur.dynamicCover.amll, ...cfg.dynamicCover.amll };
  }
  if (cfg.unm) {
    merged.unm = { ...cur.unm, ...cfg.unm };
    if (cfg.unm.flags) merged.unm.flags = { ...cur.unm.flags, ...cfg.unm.flags };
    // 显式填了地址 → 记住“自定义”，否则继续跟随 proxy.url
    if (cfg.unm.url !== undefined) {
      const u = String(cfg.unm.url || '').trim();
      merged.unm.url = u;
      merged.unm.urlCustomized = !!u;
    }
  }
  if (cfg.cookie !== undefined) merged.cookie = normalizeCookie(cfg.cookie);

  // 凭证落盘加密：内存里保持明文（cur 已是解密后的值），写盘的是 vault:v1:… 密文。
  // 没改动的凭证直接沿用磁盘上已有的密文，不必每次保存都重新加密。
  const toWrite = JSON.parse(JSON.stringify(merged));
  const needSealPaths = [];
  const needSealPlains = [];
  for (const p of vault.SENSITIVE_PATHS) {
    const plain = getPath(merged, p);
    const text = typeof plain === 'string' ? plain : '';
    if (!text) { setPath(toWrite, p, ''); continue; }
    const prevPlain = typeof getPath(cur, p) === 'string' ? getPath(cur, p) : '';
    const prevRaw = _sealedRaw.get(p);
    if (prevRaw && prevPlain === text) { setPath(toWrite, p, prevRaw); continue; }
    needSealPaths.push(p);
    needSealPlains.push(text);
  }
  if (needSealPlains.length) {
    const sealed = vault.sealMany(needSealPlains);
    needSealPaths.forEach((p, i) => setPath(toWrite, p, sealed[i]));
  }
  _sealedRaw = new Map();
  for (const p of vault.SENSITIVE_PATHS) {
    const v = getPath(toWrite, p);
    if (vault.isSealed(v)) _sealedRaw.set(p, v);
  }

  // 原子写：先写 .tmp 再 rename 覆盖，写一半崩掉也不会留下半截 JSON 把配置读坏；
  // 旧文件先留一份 config.json.bak（下次成功写入时滚动更新）。
  const tmp = CONFIG_PATH + '.tmp';
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(tmp, JSON.stringify(toWrite, null, 2), 'utf-8');
      try {
        if (fs.existsSync(CONFIG_PATH)) fs.copyFileSync(CONFIG_PATH, CONFIG_PATH + '.bak');
      } catch (e) { /* 备份失败不影响写入 */ }
      fs.renameSync(tmp, CONFIG_PATH);
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      // Windows 上 rename 偶发 EPERM（被杀毒/索引器短暂占用），退化成直接写
      try { if (fs.statSync(tmp).isFile()) fs.copyFileSync(tmp, CONFIG_PATH); } catch (e2) { /* 继续重试 */ }
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e3) { /* 忽略 */ }
    }
  }
  if (lastErr) throw lastErr;
  // 写盘后同步刷新内存缓存，避免下一次 load() 读到旧值（并重置探测时间：紧接着的 load 零 statSync）
  _cache = merged;
  _cacheStamp = fileStamp();
  _probeAt = Date.now();
  _cacheDecrypted = true;
  return merged;
}

module.exports = { load, save, invalidateCache, normalizeCookie, DEFAULTS, ROOT, DATA_DIR, CONFIG_PATH, DEFAULT_OUTPUT };
