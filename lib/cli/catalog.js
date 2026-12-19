'use strict';
/**
 * CLI 命令目录与元数据（lib/cli/catalog.js）
 *
 * 把「数据型」定义从 lib/cli/commands.js 拆出来：帮助分组表、别名表、每个命令的详细
 * 参数卡（COMMAND_DOCS）、Tab 补全元数据（COMPLETION_META）、TUI 可配置项规则（TUI_RULES）
 * 与选项合法值。commands.js 负责执行逻辑，help-render.js 负责把这里的数据画成终端文本。
 *
 * 纯数据、无副作用（只读 config DEFAULTS 取 TUI 默认值），可单独 require 做一致性检查。
 */
const { loadManual } = require('./manual');
const TUI_DEFAULT_VALUES = ((require('../config').DEFAULTS || {}).ui || {}).tui || {};

/** 音质档位（lib/config.js 的 quality 合法值） */
const QUALITY_VALUES = ['standard', 'exhigh', 'lossless', 'hires', 'jyeffect', 'jymaster', 'sky'];
const QUALITY_LEVELS = QUALITY_VALUES;
/** 多平台搜索源（lib/platforms.js SOURCES.id） */
const PLATFORM_VALUES = ['netease', 'qq', 'kugou', 'kuwo', 'qishui', 'migu', 'deezer', 'audius'];
/** --source= 认的来源（lib/downloader.js resolveSource） */
const DL_SOURCE_VALUES = ['auto', 'netease', 'unm', '24bit', 'qq', 'kugou', 'kuwo', 'qishui', 'migu', 'bilibili'];
const LEVEL_VALUES = ['debug', 'info', 'warn', 'error'];

/* ---------------- Tab 补全用的命令表 ---------------- */
/**
 * 别名表：`别名 → 主名`。resolveName 与 Tab 补全都读这一份，
 * 所以「能补出来的名字」和「真能执行的名字」永远一致。
 */
const COMMAND_ALIAS = {
  s: 'search', search: 'search',
  sa: 'searchAlbum', albums: 'searchAlbum', albumsearch: 'searchAlbum',
  sg: 'searchArtist', artists: 'searchArtist', artistsearch: 'searchArtist',
  spl: 'searchPlaylist', playlists: 'searchPlaylist', playlistsearch: 'searchPlaylist',
  mypl: 'myPlaylists', myplaylists: 'myPlaylists',
  fm: 'fm', pfm: 'fm', 私人fm: 'fm', 私人FM: 'fm',
  bf: 'bfav', bfav: 'bfav', bifav: 'bfav',
  bs: 'bsearch', bsearch: 'bsearch',
  p: 'platform', platform: 'platform',
  dl: 'download', download: 'download',
  songcheck: 'songcheck', sc: 'songcheck', selfcheck: 'songcheck',
  albumcheck: 'albumcheck', ac: 'albumcheck',
  jobs: 'jobs', job: 'jobs',
  resume: 'resume', cont: 'resume',
  h: 'help', help: 'help', '?': 'help',
  url: 'url', u: 'url',
  quit: 'quit', exit: 'quit',
  st: 'status', status: 'status',
  ls: 'library', library: 'library', lib: 'library',
  al: 'album', album: 'album',
  pl: 'playlist', playlist: 'playlist',
  ar: 'artist', artist: 'artist',
  q: 'queue', queue: 'queue', list: 'queue',
  qa: 'qadd', qadd: 'qadd', add: 'qadd',
  qrm: 'qrm', remove: 'qrm',
  qc: 'qclear', qclear: 'qclear',
  qm: 'qmode', qmode: 'qmode',
  qplay: 'qplay',
  next: 'next', n: 'next',
  prev: 'prev', previous: 'prev',
  cache: 'cache',
  cover: 'cover', dc: 'cover', dyncover: 'cover',
  play: 'play', pp: 'pp', toggle: 'pp',
  stop: 'stop', seek: 'seek',
  vol: 'vol', volume: 'vol',
  now: 'now', np: 'now', playing: 'now',
  restart: 'restart', rs: 'restart',
  about: 'about', 关于: 'about',
  quote: 'quote', 一言: 'quote', hitokoto: 'quote', yiyan: 'quote',
  amll: 'amll',
  tui: 'tui',
  manual: 'manual', man: 'manual', 手册: 'manual',
  'listen-together': 'listen-together', lt: 'listen-together', listentogether: 'listen-together', 一起听: 'listen-together',
  fuck: 'fuck', fk: 'fuck',
};

/* ---------------- TUI 面板可配置项（config.ui.tui） ---------------- */
// 和 lib/config.js 的 DEFAULTS.ui.tui、lib/cli/tui.js 的 TUI_BOUNDS 一一对应。
// `/tui` 查看/修改、`/config set ui.tui.<键>=<值>` 也认（校验走同一份规则）。
const TUI_RULES = {
  throttleMs: { type: 'number', min: 10, max: 500, desc: '重绘节流毫秒（越大越省 CPU，日志洪峰时刷新越慢）' },
  clock: { type: 'bool', desc: '每行开头时间 HH:MM:SS' },
  levelTag: { type: 'bool', desc: '级别标签（INFO / WARN / ERROR）' },
  moduleTag: { type: 'bool', desc: '模块标签（[cli] [netease] …）' },
  wrap: { type: 'bool', desc: '长行折行；false = 单行截断（更紧凑）' },
  maxLines: { type: 'number', min: 500, max: 20000, desc: '面板最多保留的显示行' },
  maxEntries: { type: 'number', min: 200, max: 10000, desc: '面板缓存的原始日志条数' },
  historySize: { type: 'number', min: 20, max: 2000, desc: '↑/↓ 历史命令条数' },
  ghost: { type: 'bool', desc: 'Tab 补全的浅灰 ghost 提示' },
  menuDesc: { type: 'bool', desc: '补全候选菜单右侧说明列' },
  hints: { type: 'bool', desc: '状态栏右侧快捷键提示' },
  playback: { type: 'bool', desc: '状态栏当前曲目与进度' },
  header: { type: 'bool', desc: '顶部标题栏（产品名 / 地址 / 内存）' },
  playTime: { type: 'bool', desc: '标题栏「已播 xx / 总长」' },
  progress: { type: 'bool', desc: '任务进度区：下载 / 后台检查的实时进度条（日志区下方）' },
  progressAnimate: { type: 'bool', desc: '进度条流光与脉冲动画（关掉静态显示，省一点 CPU）' },
};


/* ---------------- 帮助数据（/help 用） ---------------- */
// 默认只列常用命令；/help all 才展开全部；/help 关键词 走过滤。
const HELP_GROUPS = [
  {
    title: '搜歌与打开',
    items: [
      ['/s 关键词', '搜单曲（网易云，--limit=10）'],
      ['/sa /sg /spl 关键词', '搜专辑 / 歌手 / 歌单'],
      ['/album N', '打开专辑（--add 整张入列）'],
      ['/pl N', '打开歌单（可直接粘网易云链接）'],
      ['/artist N', '歌手：热门 30 首 + 专辑'],
      ['--ids', '列表里带上 id（默认不显示，都按编号操作）'],
    ],
  },
  {
    title: '播放列表',
    items: [
      ['/qa 1,3 | all', '把最近列表加入队列（--play 立刻播）'],
      ['/q  /qrm N', '查看队列 / 移出某首'],
      ['/qclear', '清空播放列表（--stop 连当前播放一起停）'],
      ['/qmode seq|rev|shuffle', '顺序 / 倒序 / 随机'],
      ['/qplay N  /next  /prev', '从第 N 首播 / 切歌（Ctrl+N / Ctrl+B）'],
      ['/fm [add|off]', '私人FM推送：开台即播、播完自动续推（add 再推一批 / off 关续推）'],
    ],
  },
  {
    title: '播放控制',
    items: [
      ['/play [N|关键词]', '播放；不带参数＝继续'],
      ['/pp', '暂停 / 继续（Ctrl+T）'],
      ['/seek 90|1:30|+15', '跳进度'],
      ['/vol 60|mute', '音量'],
      ['/now', '当前曲目 / 进度 / 队列 / AMLL'],
      ['/amll reconnect', 'AMLL 断开后手动重新连接（/amll on [地址] 同）'],
      ['/amll off', '断开与 AMLL 的连接（写入配置，重启不再自动连）'],
      ['/amll resend', '把当前曲目整份重推（封面/歌词/进度错乱时救急）'],
    ],
  },
  {
    title: '一起听',
    items: [
      ['/listen-together [status]', '一起听状态卡（/lt 同）'],
      ['/lt create | join <链接> | leave', '建房 / 进房（支持邀请链接与分享文案）/ 退房'],
      ['/lt report <GOTO|PLAY|PAUSE|SEEK|PROGRESS>', '手动上报播放指令（仅双人房）'],
      ['/lt push', '把本机当前播放（列表 + GOTO）推给对端（仅双人房）'],
      ['/lt syncpl', '把对面（房间）播放列表同步到本机队列并预缓存歌曲（仅双人房）'],
      ['/lt match start|cancel|status', '陌生人随机匹配：开始 / 取消 / 查看进度（自动进房）'],
      ['/lt multi create|join|status|queue|operate', '多人房：建房 / 进房 / 状态 / 队列 / 推歌切歌等操作'],
      ['/lt chat send|history · /lt im', '房间聊天 / 聊天历史 / IM 桥状态'],
      ['/lt scan · /lt invite send|contacts', '扫描私信邀请 / 发私信文本邀请 / 最近联系人'],
    ],
  },
  {
    title: '本地检查（后台）',
    items: [
      ['/songcheck [目录]', '后台检查：歌曲自检 --apply / --cover / --fix-cover / --offline'],
      ['/albumcheck [目录]', '后台检查：专辑核对 --skip-integrity / --deep / --out=路径'],
      ['/jobs [D编号|编号]', '下载与后台检查：进度 / 当前项 / 预计剩余 / 详情'],
    ],
  },
  {
    title: '下载与其它',
    items: [
      ['/dl 1,3', '下载（[--quality=] [--sub=文件夹]）'],
      ['/cover', '动态封面：login | album 目录 | pick apple | amll（版本/Canvas 频率/重复） | rm N'],
      ['/cache', '试听缓存：on|off|clear|prune|rm N'],
      ['/about', '图片 + 软件状态 + 一言'],
      ['/quote', '一言：开关 / 分类 / 自造句'],
      ['/quit', '退出（Ctrl+C 同效）'],
    ],
  },
];

const HELP_MORE = [
  {
    title: '搜索与打开（更多）',
    items: [
      ['/mypl  /daily  /liked', '我的歌单 / 每日推荐 / 我喜欢'],
      ['/bfav [N] [--all]', 'B 站收藏夹（--add 整夹入列）'],
      ['/bs 关键词', '搜 B 站视频'],
      ['/platform 源 关键词', '跨平台：qq/kugou/kuwo/qishui/migu'],
      ['/sources', '各搜索源健康状态'],
      ['/lx [reset|best]', '洛雪音源脚本：状态 / 清冷却 / 并发评选开关'],
    ],
  },
  {
    title: '队列与播放（更多）',
    items: [
      ['/q [--all|--from=N|--limit=N]', '查看完整队列 / 按范围显示'],
      ['/loop on|off', '播到队尾是否绕回'],
      ['/stop', '停止试听'],
    ],
  },
  {
    title: '下载与库（更多）',
    items: [
      ['/url N', '只取直链不下载'],
      ['/lyric N', '歌词'],
      ['/library [关键词]', '本地音乐库'],
      ['/errors', '下载失败记录'],
    ],
  },
  {
    title: '后台检查（更多）',
    items: [
      ['/songcheck --cover', '加查封面与完整元数据（只读）'],
      ['/songcheck --fix-cover', '封面判错/缺失时写回官方图（旧封面先备份）'],
      ['/songcheck --apply', '标签/歌词判错就改（改前备份）'],
      ['/albumcheck --open', '核对完自动打开 HTML 报告（默认不弹）'],
    ],
  },
  {
    title: '运行（更多）',
    items: [
      ['/status  /tasks  /cancel N', '服务 / 任务'],
      ['/config [get 键|set 键=值]', '查看 / 修改配置（支持点号路径）'],
      ['/tui [键=值|reset]', '终端面板设置：时间戳/标签/折行/行数/ghost/状态栏（立即生效）'],
      ['/manual [章节|all]', 'TUI 完整手册：布局 / 快捷键 / 补全 / 面板配置 / 排错'],
      ['/log  /level  /filter', '日志'],
      ['/pause  /resume  /clear', '面板：暂停跟随 / 恢复 / 清空'],
      ['/theme [名称]', '配色（damin 预设，17 套）'],
      ['/open  /restart  /info', '开浏览器 / 重启服务 / 系统信息'],
      ['/amll [reconnect|on|off|resend|test]', 'AMLL 状态 / 连接 / 断开 / 重推 / 测试'],
      ['/fuck [--dry]', '自动改正上一条敲错的命令并执行（以 /fuck 本身为例：/fuck --dry "/hlep"）'],
    ],
  },
];


/* ---------------- 每个命令的详细参数卡（/help <命令> 或 /命令 --help） ---------------- */
// opts: [写法, 说明]；subs: [子命令, 说明]；eg: 示例；see: 相关命令
const COMMAND_DOCS = {
  help: {
    usage: '/help [命令 | 关键词 | all]',
    desc: '查看帮助：不带参数列常用命令；给命令名看该命令的详细参数卡；给关键词按分组名/用法/说明筛选；all 展开全部。',
    opts: [
      ['<命令>', '显示该命令的详细参数卡（如 /help dl、/help cover、/help config）'],
      ['<关键词>', '列出所有匹配的分组与条目（如 /help 后台、/help vol）'],
      ['all', '展开常用 + 更多两组全部命令'],
    ],
    eg: ['/help', '/help dl', '/help all', '/help 缓存'],
    see: '任意命令后加 --help 同效：/dl --help',
  },
  search: {
    usage: '/s <关键词...> [--limit=10] [--page=1] [--type=1] [--ids]',
    desc: '在网易云搜索歌曲（type 换类型可等价于 /sa /sg /spl）。结果进入「最近歌曲列表」，编号可给 /qa /dl /play 使用。',
    opts: [
      ['--limit=N', '返回条数，默认 10（最小 0）'],
      ['--page=N', '页码，从 1 开始；offset = (page-1) × limit，默认 1'],
      ['--type=N', '1 单曲（默认）· 10 专辑 · 100 歌手 · 1000 歌单'],
      ['--ids', '列表右侧附带网易 id'],
    ],
    eg: ['/s 晴天 周杰伦', '/s 晴天 周杰伦 --limit=5 --page=2', '/s 范特西 --type=10'],
    see: '/sa /sg /spl /platform',
  },
  searchAlbum: {
    usage: '/sa <关键词...> [--limit=10] [--page=1] [--ids]',
    desc: '搜索专辑；结果进专辑列表，可用 /album 编号 打开并 --add / --dl。',
    opts: [
      ['--limit=N', '条数，默认 10'],
      ['--page=N', '页码，从 1 开始，默认 1'],
      ['--ids', '结果右侧带专辑 id'],
    ],
    eg: ['/sa 范特西', '/sa 周杰伦 --limit=20 --page=2'],
    see: '/album',
  },
  searchArtist: {
    usage: '/sg <关键词...> [--limit=10] [--page=1] [--ids]',
    desc: '搜索歌手；结果进歌手列表，可用 /artist 编号 打开。',
    opts: [
      ['--limit=N', '条数，默认 10'],
      ['--page=N', '页码，从 1 开始，默认 1'],
      ['--ids', '结果右侧带歌手 id'],
    ],
    eg: ['/sg 周杰伦'],
    see: '/artist',
  },
  searchPlaylist: {
    usage: '/spl <关键词...> [--limit=10] [--page=1] [--ids]',
    desc: '搜索歌单；结果进歌单列表，可用 /pl 编号 打开。',
    opts: [
      ['--limit=N', '条数，默认 10'],
      ['--page=N', '页码，从 1 开始，默认 1'],
      ['--ids', '结果右侧带歌单 id'],
    ],
    eg: ['/spl 华语', '/spl 周杰伦 --limit=20'],
    see: '/playlist /pl',
  },
  myPlaylists: {
    usage: '/mypl [--add] [--play] [--ids]',
    desc: '列出当前账号的歌单（需登录）。歌单本身不能直接入列：先 /pl 编号 打开，再加 --add。',
    opts: [
      ['--ids', '结果右侧带歌单 id'],
    ],
    eg: ['/mypl', '/mypl → /pl 1 --add'],
    see: '/playlist',
  },
  daily: {
    usage: '/daily',
    desc: '拉取每日推荐歌曲，结果进入最近歌曲列表（可用 /qa all 入列）。',
    opts: [],
    eg: ['/daily', '/qa all'],
  },
  liked: {
    usage: '/liked',
    desc: '拉取「我喜欢的音乐」（需登录），结果进入最近歌曲列表。',
    opts: [],
    eg: ['/liked', '/dl last 5'],
  },
  fm: {
    usage: '/fm [add|status|off] [--no-play]',
    desc: '私人FM推送：默认一键开台（拉一批入列并播放，打开自动续推；队列剩不足 2 首时自动补新歌）。add=再推一批；status=看续推状态；off=只关续推（队列不动）。需登录。',
    opts: [
      ['add', '往队尾再推一批 FM 新歌（不打断播放）'],
      ['status', '查看续推状态 / 累计推送数'],
      ['off', '关闭自动续推（队列里已有的歌不受影响）'],
      ['--no-play', '开台但不立即播放（只入列 + 开续推）'],
    ],
    eg: ['/fm', '/fm --no-play', '/fm add', '/fm status', '/fm off'],
    see: '/daily /liked /qadd /queue',
  },
  platform: {
    usage: '/p <源> <关键词...> [--limit=10] [--page=1] [--ids]',
    desc: '跨平台搜索：直接向第三方音乐源搜单曲，结果可 /qa /dl /play。',
    opts: [
      ['<源>', 'netease / qq / kugou / kuwo / qishui / migu（也认中文名：网易云/QQ/酷狗/酷我/汽水/咪咕）'],
      ['--limit=N', '条数，默认 10（平台上限 60）'],
      ['--page=N', '页码，从 1 开始，默认 1'],
      ['--ids', '结果右侧带各平台原始 id'],
    ],
    eg: ['/p qq 告白气球', '/p kugou 晴天 --limit=5 --page=2'],
    see: '/sources /s',
  },
  sources: {
    usage: '/sources',
    desc: '查看各搜索源的熔断/健康状态：✓ 正常，✗ 冷却中（附剩余秒数与上次失败原因）。',
    opts: [],
    eg: ['/sources'],
    see: '/lx /platform',
  },
  lx: {
    usage: '/lx [reset [名字] | best on|off]',
    desc: '洛雪音源脚本：查看加载的脚本、冷却与选源策略；reset 清冷却，best 开关「并发评选最高档」。',
    subs: [
      ['reset [名字]', '清掉全部或某个脚本的冷却，下一首立刻重新尝试'],
      ['best on|off', '开/关并发评选（开着先探所有脚本，按当前音质选最高档；写回 lxSource.selectBest）'],
    ],
    opts: [],
    eg: ['/lx', '/lx reset', '/lx reset 栖弦', '/lx best off'],
    see: '/sources',
  },
  bfav: {
    usage: '/bfav [编号|id] [--page=N] [--all] [--add] [--play] [--ids]',
    desc: 'B 站收藏夹：不带参数列收藏夹；带编号/ID 看内容；--add 整夹入列（最多 400 个视频）。',
    opts: [
      ['--page=N', '查看某一页，默认 1（每页 20 个视频）'],
      ['--all', '拉取整夹全部页（配合查看或入列）'],
      ['--add', '整夹加入播放队列（等于强制拉全）'],
      ['--play', '整夹入列并立刻播放第一首'],
      ['--ids', '列表带 bvid'],
    ],
    eg: ['/bfav', '/bfav 1', '/bfav 1 --page=2', '/bfav 1 --add'],
    see: '/bsearch /qa',
  },
  bsearch: {
    usage: '/bs <关键词> [--page=N]',
    desc: '搜索 B 站视频，结果转成可入列/试听的歌曲（id 形如 bili:BV…）。',
    opts: [
      ['--page=N', '页码，默认 1'],
    ],
    eg: ['/bs 晴天', '/bs 晴天 --page=2'],
    see: '/bfav /qa /dl',
  },
  album: {
    usage: '/album <编号|专辑id|链接> [--add] [--play] [--dl] [--sub=文件夹] [--force] [--ids]',
    desc: '打开专辑并打印曲目；编号来自最近一次 /sa 的专辑列表。--dl 会把整张专辑作为下载任务（默认以专辑名作子目录，并顺带抓动态封面）。',
    opts: [
      ['--add', '整张加入播放队列'],
      ['--play', '整张入列并立即从第一首开始播'],
      ['--dl', '整张直接下载（后台任务，/jobs /status 看进度）'],
      ['--sub=文件夹', '配合 --dl：指定输出子目录，默认专辑名'],
      ['--force', '配合 --dl：忽略已下载记录强制重下'],
      ['--ids', '曲目列表右侧带歌曲 id'],
    ],
    eg: ['/sa 范特西', '/album 1', '/album 1 --add', '/album 1 --dl', '/album id:147779282'],
    see: '/playlist /artist',
  },
  playlist: {
    usage: '/playlist <编号|歌单id|链接> [--add] [--play] [--ids]',
    desc: '打开歌单并打印曲目（可直接粘网易云歌单链接）；编号来自最近一次 /spl。',
    opts: [
      ['--add', '整个歌单加入播放队列'],
      ['--play', '入列并立即播放第一首'],
      ['--ids', '曲目列表带歌曲 id'],
    ],
    eg: ['/pl 2899752812', '/pl 1 --add', '/pl 1 --play'],
    see: '/mypl /album',
  },
  artist: {
    usage: '/artist <编号|歌手id> [--add] [--play] [--ids]',
    desc: '打开歌手：拉取热门 30 首（进歌曲列表）与最多 20 张专辑（进专辑列表）。',
    opts: [
      ['--add', '热门 30 首加入播放队列'],
      ['--play', '入列并立即播放'],
      ['--ids', '列表右侧带 id'],
    ],
    eg: ['/sg 周杰伦', '/artist 1', '/artist 1 --add'],
    see: '/searchArtist',
  },
  url: {
    usage: '/url <编号...> [--quality=] [--source=]',
    desc: '只解析并打印可下载直链，不下载。编号来自最近歌曲列表。',
    opts: [
      ['--quality=档位', 'standard / exhigh / lossless / hires / jyeffect / jymaster / sky'],
      ['--source=来源', 'auto / netease / unm / 24bit / qq / kugou / kuwo / qishui / migu / bilibili'],
    ],
    eg: ['/url 1', '/url 1,3 --quality=lossless', '/url 2 --source=kuwo'],
    see: '/download',
  },
  download: {
    usage: '/dl <编号...> | all | last [N] [--quality=] [--source=] [--sub=文件夹] [--label=任务名] [--force] [--cover|--no-cover] [--no-verify]',
    desc: '批量下载最近歌曲列表里的编号（all 全部 / last N 前 N 首）。默认跳过库里已有且文件还在的歌；整专辑上下文（/album 打开后）默认顺带抓动态封面。',
    opts: [
      ['--quality=档位', '本次音质：standard / exhigh / lossless / hires / jyeffect / jymaster / sky'],
      ['--source=来源', '指定音源（auto / netease / unm / 24bit / qq / kugou / kuwo / qishui / migu / bilibili）'],
      ['--sub=文件夹', '输出到下载目录下的子文件夹'],
      ['--label=任务名', '任务显示名（任务列表 / 日志里看到的名字）'],
      ['--force', '忽略「已下载」记录与同名文件，强制重下'],
      ['--cover / --no-cover', '强制开/关整专辑动态封面抓取'],
      ['--no-verify', '本次跳过下载后的歌曲自检（默认按 songSync.auto）'],
    ],
    eg: ['/dl 1,3', '/dl last 5 --quality=lossless', '/dl 1,2 --sub=周杰伦 --label=精选', '/dl all --force'],
    see: '/url /songcheck /jobs',
  },
  lyric: {
    usage: '/lyric <编号> [--lines=12] [--offset=±毫秒] [--trans] [--raw]',
    desc: '查看最近歌曲列表里某首歌的歌词（LRC 预览）。',
    opts: [
      ['--lines=N', '预览行数，默认 12；0 = 全部显示'],
      ['--offset=毫秒', '时间轴整体平移（正数延后、负数提前），如 --offset=-500'],
      ['--trans', '另外打印翻译歌词'],
      ['--raw', '同 --trans：附带原始翻译（未合并版）'],
    ],
    eg: ['/lyric 1', '/lyric 1 --lines=0', '/lyric 1 --offset=500 --trans'],
    see: '/play /songcheck',
  },
  queue: {
    usage: '/q [--all] [--from=起始编号] [--limit=条数]',
    desc: '查看播放队列。默认队列超过 21 首时只显示当前曲目附近 21 首。',
    opts: [
      ['--all', '显示完整队列'],
      ['--from=N', '从第 N 首（1 基）开始显示'],
      ['--limit=N', '显示 N 首：单独用时以当前曲目为中心；配合 --from 时从起始编号往后数 N 首'],
    ],
    eg: ['/q', '/q --all', '/q --from=50 --limit=20', '/q --limit=10'],
    see: '/qadd /qrm /qplay /qmode',
  },
  qadd: {
    usage: '/qa <编号...|all> [--play] [--next] [--dedupe]',
    desc: '把最近歌曲列表里的编号加入播放队列（编号看 /s /album 等结果）。',
    opts: [
      ['--play', '加入后立刻从新加的第一首开始播放'],
      ['--next', '插到当前播放曲目之后（默认加到队尾）'],
      ['--dedupe', '跳过队列里已有的同一首歌'],
    ],
    eg: ['/qa 1,3', '/qa all --next', '/qa 2 --play'],
    see: '/q /qrm',
  },
  qrm: {
    usage: '/qrm <编号...>',
    desc: '从播放队列移除指定编号（编号看 /q），支持逗号分隔。',
    opts: [],
    eg: ['/qrm 3', '/qrm 2,5'],
    see: '/q',
  },
  qclear: {
    usage: '/qclear [--stop]',
    desc: '清空播放队列。',
    opts: [
      ['--stop', '顺便停止当前正在播放的歌'],
    ],
    eg: ['/qclear', '/qclear --stop'],
    see: '/q',
  },
  qmode: {
    usage: '/qmode [seq|rev|shuffle]',
    desc: '查看或切换播放顺序：seq 顺序 / rev 倒序 / shuffle 随机（随机一轮内不重复）。',
    opts: [],
    eg: ['/qmode shuffle', '/qmode rev'],
    see: '/q',
  },
  loop: {
    usage: '/loop [on|off]',
    desc: '播到队尾是否绕回第一首（只认 on/off，也认 0/1、开/关）。',
    opts: [],
    eg: ['/loop on', '/loop off'],
    see: '/q',
  },
  qplay: {
    usage: '/qplay <编号>',
    desc: '从队列第 N 首开始播放（编号看 /q）。',
    opts: [],
    eg: ['/qplay 5'],
    see: '/q /next /prev',
  },
  next: { usage: '/next', desc: '下一首（Ctrl+N 同效）。', opts: [], eg: ['/next'], see: '/prev /qplay' },
  prev: { usage: '/prev', desc: '上一首（Ctrl+B 同效；随机模式下沿真实播放历史回退）。', opts: [], eg: ['/prev'], see: '/next' },
  cache: {
    usage: '/cache [on|off|clear|prune|rm <编号>]',
    desc: '试听磁盘缓存：不带参数看占用/命中/上限；子命令开关、清空、淘汰或删单曲。',
    subs: [
      ['on | off', '开关试听缓存（写 cache.audio，下一次起播生效）'],
      ['clear', '清空全部试听缓存文件'],
      ['prune', '按容量/首数上限淘汰最久未用'],
      ['rm <编号>', '删除最近歌曲列表里某首歌的缓存'],
    ],
    opts: [],
    eg: ['/cache', '/cache off', '/cache prune', '/cache rm 1'],
    see: '/config',
  },
  cover: {
    usage: '/cover [子命令...]',
    desc: '动态封面（Apple Music 动态专辑图 / Spotify Canvas 循环小视频）：抓取、查看、删除、版本切换、AMLL 插件行为。全部参数见 docs/dynamic-cover.md。',
    subs: [
      ['(无参数)', '状态卡：开关 / 抓取策略 / 已有封面统计'],
      ['login spotify|apple', '开浏览器登录一次，自动抓取凭证并存到本机'],
      ['album <目录> [--flat] [--force] [--dry] [--limit=N] [--jobs=N] [--both]', '给已有专辑目录补抓动态封面'],
      ['<编号|last N|all>', '给最近歌曲列表里的歌抓动态封面'],
      ['url N <链接> / rm N', '按链接抓单个视频 / 删除某首的封面'],
      ['on|off · src 来源 · proxy 地址', '自动抓取开关 / 来源（spotify|apple|local|auto）/ 抓取代理'],
      ['spotify <sp_dc> · spotify-token · apple token <值>', '设置 Spotify / Apple 凭证'],
      ['both on|off · prefer apple|spotify · pick apple|spotify [目录]', '两版并存 / 主文件用哪版 / 切换当前版本'],
      ['quality high|std · dedupe on|off · preview on|off · mirror on|off', '画质档 / 同封面硬链接去重 / 试听时顺手抓 / 镜像到 AMLL 目录'],
      ['amll [mode apple|spotify|both] [canvas on|off] [every N] [times N] [repeats N] [max N] [hide on|off] [lyric on|off] [reset]', 'AMLL 插件显示版本 / Canvas 全屏开关 / 出现频率 / 每首场次 / 每场重复遍数 / 单场上限'],
    ],
    opts: [
      ['--jobs=N', 'album 并发数 1~6（默认 3）'],
      ['--limit=N', '最多处理多少首/张'],
      ['--flat', 'album 目录不按专辑建子目录，直接平铺'],
      ['--both / --force / --dry', '抓两版 / 强制重抓 / 只预览不落盘'],
    ],
    eg: ['/cover', '/cover album D:/Music/叶惠美 --both --jobs=4', '/cover amll spotify', '/cover amll repeats 2', '/cover pick apple'],
    see: 'docs/dynamic-cover.md',
  },
  play: {
    usage: '/play [编号|关键词]',
    desc: '播放：给编号播最近歌曲列表里那首，给关键词直接搜第一首播；不带参数＝继续播放。',
    opts: [],
    eg: ['/play 3', '/play 晴天 周杰伦'],
    see: '/pp /stop /seek /vol',
  },
  pp: { usage: '/pp', desc: '播放 / 暂停切换（Ctrl+T 同效）。', opts: [], eg: ['/pp'], see: '/play /stop' },
  stop: { usage: '/stop', desc: '停止试听（停掉本机 ffplay 并清空 AMLL 显示）。', opts: [], eg: ['/stop'], see: '/pp' },
  seek: {
    usage: '/seek <秒|mm:ss|±秒|百分比%>',
    desc: '跳转播放进度：纯数字为绝对秒数，mm:ss / h:m:s，带 + / - 为相对当前位置，带 % 为整首百分比。',
    opts: [],
    eg: ['/seek 90', '/seek 1:30', '/seek +15', '/seek -10', '/seek 50%'],
    see: '/now',
  },
  vol: {
    usage: '/vol [0-100|±N|mute]',
    desc: '查看或设置试听音量（同步给 AMLL Player）。',
    opts: [],
    eg: ['/vol', '/vol 60', '/vol -10', '/vol mute'],
    see: '/now',
  },
  now: { usage: '/now', desc: '当前播放状态：曲目 / 进度 / 音量 / 音源 / 队列位置 / AMLL。', opts: [], eg: ['/now'], see: '/status' },
  status: { usage: '/status', desc: '服务状态：端口、试听、日志级别、下载任务概览（分组显示）。', opts: [], eg: ['/status'], see: '/tasks /info' },
  tasks: { usage: '/tasks', desc: '列出下载任务与进度。', opts: [], eg: ['/tasks'], see: '/cancel /jobs' },
  cancel: { usage: '/cancel <任务id>', desc: '取消运行中的下载任务（id 从 /tasks 或任务开始日志里看）。', opts: [], eg: ['/cancel task_1765…_1'], see: '/tasks' },
  resume: { usage: '/resume <任务id>', desc: '继续一个中断/取消的下载任务；只下没处理过的歌，复用 .part 断点。', opts: [], eg: ['/resume task_1765…_1'], see: '/tasks' },
  library: {
    usage: '/library [关键词] [--limit=N]',
    desc: '按歌名/歌手查本地音乐库（数据来自下载记录）。',
    opts: [
      ['--limit=N', '最多显示多少条，默认 30，范围 1~500'],
    ],
    eg: ['/library', '/library 周杰伦', '/library 晴天 --limit=100'],
    see: '/errors /songcheck',
  },
  errors: {
    usage: '/errors [clear] [--limit=N]',
    desc: '查看下载失败记录（按失败次数排）；clear 清空全部失败记录。',
    opts: [
      ['--limit=N', '最多显示多少条，默认 30，范围 1~500'],
    ],
    subs: [['clear', '清空全部失败记录']],
    eg: ['/errors', '/errors --limit=100', '/errors clear'],
    see: '/library',
  },
  config: {
    usage: '/config [get <键> | set <键=值> ...]',
    desc: '查看/修改配置（立即落盘）。键名按 DEFAULTS 校验，支持点号路径改嵌套项（如 ui.tui.clock、log.level、preview.amll.port）；写错键/类型/档位都会报错不会写入。不回显 cookie/token 的值。完整字段见 docs/config.md。',
    subs: [
      ['get <键>', '读取一个配置项（点号路径，敏感值打码）：/config get ui.tui.clock、/config get log.level'],
      ['set <键=值> ...', '改一个或多个配置项，可平铺顶层键，也可用点号改嵌套项'],
    ],
    opts: [
      ['set <键=值> ...', '布尔写 true/false（或 1/0）；数字直接写；文本直接写；值含空格用引号包整段'],
    ],
    eg: ['/config', '/config get ui.tui', '/config set quality=lossless concurrency=4', '/config set ui.tui.clock=false ui.tui.wrap=false', '/config set log.level=debug'],
    see: '/tui /theme /quote',
  },
  log: {
    usage: '/log [关键词] [--level=] [--mod=模块] [--since=ID] [--limit=30]',
    desc: '翻内存日志缓冲（和面板、网页 🐞 同一份）：按关键词、级别、模块筛选，按时间正序打印最近 N 条。',
    opts: [
      ['--level=级别', 'debug / info / warn / error（含该级别及以上）'],
      ['--mod=模块', '只看某个模块（也认 --module=），如 cli / netease / queue'],
      ['--since=ID', '只看条目 id 大于该值之后的日志'],
      ['--limit=N', '最多打印条数，默认 30'],
    ],
    eg: ['/log', '/log 460 --level=warn', '/log --mod=queue --limit=50', '/log --since=1200'],
    see: '/level /filter',
  },
  level: { usage: '/level [debug|info|warn|error]', desc: '查看/切换后端日志级别（立即生效，写配置 log.level）。', opts: [], eg: ['/level', '/level debug'], see: '/log /filter' },
  filter: {
    usage: '/filter [all|debug|info|warn|error]',
    desc: '面板显示过滤（只影响 TUI 屏幕，不影响落盘与 /log）。',
    opts: [], eg: ['/filter warn', '/filter all'], see: '/log /level',
  },
  pause: { usage: '/pause', desc: '暂停面板自动滚动（日志仍入缓冲，Ctrl+P 或 /resume 恢复）。', opts: [], eg: ['/pause'], see: '/resume' },
  resume: { usage: '/resume', desc: '恢复面板自动跟随最新日志。', opts: [], eg: ['/resume'], see: '/pause' },
  clear: { usage: '/clear', desc: '清空内存日志缓冲；TUI 里连屏幕一起清（data/logs 磁盘日志保留）。', opts: [], eg: ['/clear'], see: '/log' },
  theme: {
    usage: '/theme [预设名]',
    desc: '查看/切换终端面板配色（17 套 damin 预设，默认 mocha）；切换写入 ui.cliTheme，/restart 生效。',
    opts: [], eg: ['/theme', '/theme gruvbox'], see: '/config',
  },
  amll: {
    usage: '/amll [reconnect|on [地址]|off|disconnect|resend|test]',
    desc: 'AMLL Player 连接管理。',
    subs: [
      ['(无参数)', '连接状态卡'],
      ['on [ws 地址] / reconnect', '连接（on 可带地址并写回 preview.amll.enabled=true）；reconnect 也写回 enabled=true'],
      ['off / disconnect / 断开', '断开并写入 preview.amll.enabled=false，重启不再自动连'],
      ['resend', '把当前曲目整份重推（封面/歌词/进度错乱时救急）'],
      ['test', '发一条测试状态'],
    ],
    opts: [],
    eg: ['/amll', '/amll on ws://127.0.0.1:11444', '/amll off', '/amll resend'],
    see: '/now',
  },
  'listen-together': {
    usage: '/listen-together [子命令] [参数...]（简写 /lt、/一起听）',
    desc: '网易云「一起听」房间客户端：把本机试听播放器当作房间端（建房 / 进房 / 退房、心跳、轮询与指令跟随由后端自动完成），并支持多人房、房间聊天、私信文本邀请与私信邀请扫描。需在配置里开启 listenTogether.enabled=true（双人房）；多人房与聊天另受 listenTogether.multi / listenTogether.im 控制。',
    subs: [
      ['(无参数) / status', '房间状态卡：状态 / 房间与成员 / 邀请链接 / 本机播放 / 心跳轮询 / IM / 最近错误'],
      ['create [--force]', '创建双人一起听房间（已有房间默认返回现有房；--force 先退旧房再重建）'],
      ['join <邀请链接|分享文案> | --roomId= --inviterId=', '加入双人房（多人链接会自动转多人房；支持 163cn.tv 短链与 App 深链）'],
      ['leave', '退出当前房间（双人房结束房间 / 多人房 NORMAL_END，并清理持久化与 IM 连接）'],
      ['report <GOTO|PLAY|PAUSE|SEEK|PROGRESS> [--songId=] [--progress=] [--playStatus=PLAY|PAUSE]', '手动上报播放指令（仅双人房；多人房用 multi operate）'],
      ['push [--songId=] [--progress=] [--playStatus=PLAY|PAUSE]', '把本机当前播放（列表 + GOTO）推给对端（仅双人房）'],
      ['syncpl [--precache=false] [--limit=N]', '把房间（对面）播放列表同步到本机队列，并后台预缓存队列歌曲（仅双人房；别名 pull / 同步歌单）'],
      ['match [start|cancel|status|ack <roomId>]', '陌生人随机匹配：/multi/match 开始，轮询房间状态自动进房；收到官方通知用 ack 确认（别名 随机匹配 / 自动匹配）'],
      ['scan', '扫描最近私信里的双人 / 多人邀请（最多 5 个联系人 × 30 条，只返回结构化邀请、不回传私信原文）'],
      ['multi create [--songId=] [--type=1] [--force]', '创建多人一起听房间（songId 留空用当前试听的网易云歌曲）'],
      ['multi join <邀请链接> | --roomId= --inviterUid=', '加入多人房（只接受 multishare 邀请）'],
      ['multi leave / multi status', '离开多人房 / 刷新并查看多人房状态（成员 / 当前曲 / 待播 / 权限）'],
      ['multi queue [--cursor=]', '多人房待播 / 已播队列（上游列表失败时降级为房间状态快照）'],
      ['multi operate <1-7|add|top|like|switch|heart|remove> [--songId=] [--bizId=]', '多人房歌曲操作：1 推歌 / 2 置顶 / 3 点赞 / 4 切歌 / 5 红心 / 7 移除'],
      ['chat send <文本...> [--text=]', '发房间聊天消息（≤100 字；IM 长连接优先，不可用时自动 HTTP 降级）'],
      ['chat history [--limit=N] [--cursor=]', '聊天历史（多人房走 HTTP 历史接口，双人房返回本机 IM 缓冲）'],
      ['im / chat status', '云信 IM 桥状态（state / mode / 是否降级 / 最近错误）'],
      ['invite send <uid> | invite contacts', '把当前房间邀请链接发成私信文本 / 列出最近私信联系人'],
    ],
    opts: [
      ['--force', 'create / multi create：已有房间时强制重建'],
      ['--songId= / --bizId=', '指定歌曲 / 队列歌曲 bizId（推歌 bizId 默认 0）'],
      ['--progress= / --playStatus=', '上报进度（毫秒）/ 播放状态 PLAY|PAUSE'],
      ['--limit= / --cursor=', '聊天历史条数（1~50，默认 50）/ 翻页游标'],
      ['--roomId= / --inviterId= / --inviterUid=', '没有链接时手动给房间 id 与邀请人 uid'],
      ['--type=1|2', '多人房类型（默认 1 私密好友房；不做随机匹配）'],
    ],
    eg: ['/lt', '/lt create', '/lt join "https://st.music.163.com/listen-together/share/?roomId=…&inviterId=…"', '/lt multi create --songId=123456', '/lt multi operate add', '/lt chat send 这首歌真好听', '/lt scan'],
    see: 'docs/listen-together-tech.md · docs/listen-together.md · /config get listenTogether',
  },
  fuck: {
    usage: '/fuck [--dry] ["命令"]',
    desc: '自动改正上一条敲错的命令并执行（命令名/子命令/选项/取值/错误信息多层纠错）。--dry 只预览；带 --选项 的指定命令请用引号把整条包起来。',
    opts: [
      ['--dry', '只显示会怎么改，不执行（也不清空上一条失败记录）'],
      ['"命令"', '预览/修正任意一条命令，例：/fuck --dry "/dl 1 --forc"'],
    ],
    eg: ['/fuck', '/fuck --dry', '/fuck --dry "/cover amll mode spotfy"'],
    see: '/help',
  },
  about: { usage: '/about', desc: '启动画面同款：点阵图 + 软件状态 + 一言（每次换新的一句）。', opts: [], eg: ['/about'], see: '/info' },
  quote: {
    usage: '/quote [on|off|mode|cats|add|list|rm|clear|next|reset]',
    desc: '改启动画面与 /about 底部那句一言：开关、分类、自造句、模式。',
    subs: [
      ['on | off', '开关一言显示'],
      ['mode auto|mix|custom', 'auto 只用接口 · mix 接口+自造句各半 · custom 只用自造句'],
      ['cats <分类...>', '设置分类（a~l 或中文名，如 动画 名言 抖机灵；支持 +i / -f 增减）'],
      ['add <句子 [—— 出处]>', '加一条自造句'],
      ['list / rm <编号> / clear', '查看 / 删除一条 / 清空自造句'],
      ['next', '立刻取一条看效果'],
      ['reset', '恢复默认'],
    ],
    opts: [], eg: ['/quote', '/quote cats 动画 名言 抖机灵', '/quote add 今天也要好好听歌 —— 热评', '/quote mode mix'],
    see: '/about',
  },
  info: { usage: '/info', desc: '系统信息：运行环境 / 服务 / 日志 / 数据分组显示。', opts: [], eg: ['/info'], see: '/status /about' },
  quit: { usage: '/quit', desc: '退出 CLI（Ctrl+C 同效）。注意 /q 是播放队列不是退出。', opts: [], eg: ['/quit'], see: '/restart' },
  open: { usage: '/open', desc: '再打开一次网页面板（默认浏览器）。', opts: [], eg: ['/open'], see: '/status' },
  restart: { usage: '/restart', desc: '重启整个后端进程（队列/播放器/AMLL/音量/缓存全部重新初始化）；重启前在播的歌会从原进度续播。', opts: [], eg: ['/restart'], see: '/quit' },
  songcheck: {
    usage: '/songcheck [目录] [--apply] [--cover] [--fix-cover] [--offline] [--tags-only] [--lyrics-only] [--refresh] [--limit=N] [--min-recall=x] [--dir=子目录] [--json=路径]',
    desc: '后台歌曲自检（tools/song-sync.js）：不填目录用上次目录或 output；提交即返回，结束才整块显示结果，进度用 /jobs 看。默认只读体检；--cover 查封面与完整元数据，--fix-cover 写回官方封面，--apply 改标签/歌词（改前备份）。',
    opts: [
      ['--apply', '判错就改：标签用官方值、歌词替换（改前自动备份）'],
      ['--cover', '加查封面与完整元数据（含专辑封面按多数统一判定）'],
      ['--fix-cover', '把判错/缺失的封面写回官方图（旧封面先备份；不带 --apply 也能单独用）'],
      ['--offline', '不联网：只查文件名/目录/乱码与本地标签'],
      ['--tags-only / --lyrics-only', '只查标签 / 只查歌词'],
      ['--refresh', '忽略缓存重新判定'],
      ['--limit=N', '只处理前 N 首'],
      ['--min-recall=x', '歌词匹配最低相似度 0~1'],
      ['--dir=子目录', '只检查指定子目录'],
      ['--json=路径', '结果另存为 JSON 文件'],
    ],
    eg: ['/songcheck', '/songcheck output --cover', '/songcheck output --cover --fix-cover', '/songcheck output --apply'],
    see: '/jobs /albumcheck',
  },
  albumcheck: {
    usage: '/albumcheck [目录] [--skip-integrity] [--reuse-scan] [--reuse-integrity] [--deep] [--deep-integrity] [--only-integrity] [--delay=N] [--out=路径] [--open]',
    desc: '后台专辑核对（tools/album-check.js）：扫描文件/完整性/元数据并生成 HTML 报告；提交即返回，结束显示摘要与报告路径；面板里默认不自动弹浏览器。',
    opts: [
      ['--skip-integrity', '跳过完整性检查（更快）'],
      ['--reuse-scan / --reuse-integrity', '复用上次扫描 / 完整性结果'],
      ['--deep / --deep-integrity', '完整性深度检查'],
      ['--only-integrity', '只做完整性检查'],
      ['--delay=N', '每项处理间隔毫秒（默认 150）'],
      ['--out=路径', '报告输出路径'],
      ['--open', '完成后自动打开 HTML 报告'],
    ],
    eg: ['/albumcheck', '/albumcheck output --skip-integrity', '/albumcheck output --only-integrity --open'],
    see: '/jobs /songcheck',
  },
  jobs: {
    usage: '/jobs [D编号 | 编号 | 任务id | 下载 | 检查]',
    desc: '查看正在运行的下载任务与后台检查任务（/songcheck /albumcheck）：下载任务给出现代进度条、完成/总数、失败、预计剩余、速度、并发与正在下的曲目、下载后自检子进度；后台检查给出阶段、进度条、当前处理的歌/专辑、剩余时间与判定统计。带 D编号（或完整任务 id）看下载任务详情（输出目录 / 各阶段平均耗时 / 平均速度 / 最近完成 / 失败与跳过清单）；带数字编号看后台检查详情（命令与最近输出）。',
    opts: [
      ['(无参数)', '列出所有运行中任务（下载 D1/D2… + 后台检查 #1/#2…）'],
      ['D<n>', '第 n 个运行中下载任务详情，如 /jobs D1'],
      ['<task_…>', '按完整任务 id 看下载详情（已完成 / 已取消的任务也能看）'],
      ['<n>', '后台检查任务 #n 详情（/songcheck /albumcheck）'],
      ['下载 | 检查', '只列其中一类（也认 dl / d / bg）'],
    ],
    eg: ['/jobs', '/jobs D1', '/jobs 1', '/jobs 下载', '/jobs task_1734..._1'],
    see: '/tasks /cancel /songcheck /albumcheck',
  },
  manual: {
    usage: '/manual [章节 | 编号 | 关键词 | all]',
    desc: '在面板里读完整 TUI 手册（原文 docs/tui-manual.md）：启动进入、五段布局、快捷键、输入行与历史、Tab 补全、日志阅读与滚动、实时任务进度区、面板 16 项配置、命令与帮助、后台任务与播放、排错 FAQ、相关文档。不带参数看目录，给章节名/编号/关键词看单章，all 一次输出全本。',
    opts: [
      ['(无参数)', '目录：每章标题 + 一句话摘要 + 章节数'],
      ['<章节|编号|关键词>', '只看一章：如 /manual 快捷键、/manual 补全、/manual 5；拼错会给近似建议'],
      ['all', '一次输出整本手册（一条多行日志，PgUp/PgDn 翻看）'],
    ],
    eg: ['/manual', '/manual 快捷键', '/manual 面板配置', '/manual all'],
    see: '/tui /help docs/tui-manual.md',
  },
  tui: {
    usage: '/tui [键=值 ... | reset [键...]]',
    desc: '查看/修改终端面板（TUI）自身配置（config.ui.tui）：时间戳、标签、折行、保留行数、历史条数、ghost、候选说明、状态栏分段、实时任务进度区与动画等（共 16 项）；修改立即生效并落盘。',
    subs: [
      ['(无参数)', '列出全部可配置项、当前值、默认值与范围'],
      ['<键=值> ...', '改一项或多项，如 /tui clock=false wrap=false maxLines=8000'],
      ['reset [键...]', '恢复全部或指定项为默认值'],
    ],
    opts: Object.entries(TUI_RULES).map(([k, r]) => [
      `${k}=${r.type === 'bool' ? 'true|false' : `<${r.min}~${r.max}>`}`,
      `${r.desc}（默认 ${JSON.stringify(TUI_DEFAULT_VALUES[k])}）`,
    ]),
    eg: ['/tui', '/tui clock=false levelTag=false', '/tui throttleMs=80 historySize=500', '/tui reset wrap'],
    see: '/config，或直接用 /config set ui.tui.<键>=<值>',
  },
};

/**
 * 补全元数据：Tab 补全（lib/cli/complete.js）拿它算候选。
 * 只写「名字之外的东西」——名字/别名来自 commands 对象与 COMMAND_ALIAS，
 * 这里多一条少一条不会影响命令能不能执行，只是那一项补不出来。
 *
 *   subs  第一参数位置的候选（字符串数组，或函数——用来避开 require 顺序问题）
 *   flags 选项；'--add' 这种是开关，{ flag:'--limit=', values:[...] } 才会补值
 */

const COMPLETION_META = [
  { name: 'help', desc: '帮助（all / 命令名 / 关键词）', subs: () => ['all', ...COMPLETION_META.map((m) => m.name)] },
  { name: 'search', desc: '搜单曲（网易云）', flags: [{ flag: '--limit=', values: ['5', '10', '20', '50'], desc: '条数' }, { flag: '--page=', values: ['1', '2', '3'], desc: '页码' }, { flag: '--type=', values: ['1', '10', '100', '1000'], desc: '类型' }, '--ids'] },
  { name: 'searchAlbum', desc: '搜专辑', flags: [{ flag: '--limit=', values: ['5', '10', '20'], desc: '条数' }, { flag: '--page=', values: ['1', '2', '3'], desc: '页码' }, '--ids'] },
  { name: 'searchArtist', desc: '搜歌手', flags: [{ flag: '--limit=', values: ['5', '10', '20'], desc: '条数' }, { flag: '--page=', values: ['1', '2', '3'], desc: '页码' }, '--ids'] },
  { name: 'searchPlaylist', desc: '搜歌单', flags: [{ flag: '--limit=', values: ['5', '10', '20'], desc: '条数' }, { flag: '--page=', values: ['1', '2', '3'], desc: '页码' }, '--ids'] },
  { name: 'myPlaylists', desc: '我的歌单（需登录）' },
  { name: 'daily', desc: '每日推荐' },
  { name: 'fm', desc: '私人FM推送（开台/续推）', subs: ['add', 'status', 'off'], flags: ['--no-play'] },
  { name: 'liked', desc: '我喜欢的音乐' },
  { name: 'platform', desc: '跨平台搜索（源 + 关键词）', subs: PLATFORM_VALUES, flags: [{ flag: '--limit=', values: ['5', '10', '20'], desc: '条数' }, { flag: '--page=', values: ['1', '2', '3'], desc: '页码' }, '--ids'] },
  { name: 'sources', desc: '各搜索源健康状态' },
  { name: 'lx', desc: '洛雪音源脚本', subs: ['reset', 'best'] },
  { name: 'bfav', desc: 'B 站收藏夹', flags: ['--all', { flag: '--page=', values: ['1', '2', '3'], desc: '页码' }, '--add', '--play', '--ids'] },
  { name: 'bsearch', desc: '搜 B 站视频', flags: [{ flag: '--page=', values: ['1', '2', '3'], desc: '页码' }] },
  { name: 'album', desc: '打开专辑（编号/ID/链接）', flags: ['--add', '--play', '--ids'] },
  { name: 'playlist', desc: '打开歌单', flags: ['--add', '--play', '--ids'] },
  { name: 'artist', desc: '歌手热门 + 专辑', flags: ['--add', '--play', '--ids'] },
  { name: 'url', desc: '只取直链', flags: [{ flag: '--quality=', values: QUALITY_VALUES }, { flag: '--source=', values: DL_SOURCE_VALUES }] },
  { name: 'download', desc: '下载（编号 / last N / all）', flags: [{ flag: '--quality=', values: QUALITY_VALUES }, { flag: '--source=', values: DL_SOURCE_VALUES }, { flag: '--sub=', desc: '子目录' }, { flag: '--label=', desc: '任务名' }, '--force', '--cover', '--no-cover', '--no-verify'] },
  { name: 'lyric', desc: '看歌词', flags: [{ flag: '--lines=', values: ['12', '50', '0'], desc: '显示行数' }, { flag: '--offset=', values: ['-500', '-200', '200', '500'], desc: '时间轴偏移(ms)' }, '--trans', '--raw'] },
  { name: 'queue', desc: '查看播放列表', flags: ['--all', { flag: '--from=', values: ['1', '10', '50'], desc: '起始编号' }, { flag: '--limit=', values: ['10', '20', '50'], desc: '显示条数' }] },
  { name: 'qadd', desc: '把最近列表加入队列', flags: ['--play'] },
  { name: 'qrm', desc: '移出队列某首' },
  { name: 'qclear', desc: '清空播放列表', flags: ['--stop'] },
  { name: 'qmode', desc: '播放顺序', subs: ['seq', 'rev', 'shuffle'] },
  { name: 'loop', desc: '播到队尾是否绕回', subs: ['on', 'off'] },
  { name: 'qplay', desc: '从队列第 N 首播' },
  { name: 'next', desc: '下一首' },
  { name: 'prev', desc: '上一首' },
  { name: 'play', desc: '播放（编号 / 关键词）' },
  { name: 'pp', desc: '暂停 / 继续' },
  { name: 'stop', desc: '停止试听' },
  { name: 'seek', desc: '跳进度', subs: ['+15', '-15', '+30', '-30'] },
  { name: 'vol', desc: '音量', subs: ['mute', '+10', '-10'] },
  { name: 'now', desc: '当前曲目 / 进度 / 队列' },
  { name: 'cache', desc: '试听缓存', subs: ['on', 'off', 'clear', 'prune', 'rm'] },
  { name: 'cover', desc: '动态封面（抓取/查看/删除/切版本/AMLL 设置）', subs: ['status', 'on', 'off', 'login', 'album', 'dir', 'sync', 'src', 'proxy', 'spotify', 'spotify-token', 'apple', 'rm', 'url', 'both', 'prefer', 'pick', 'quality', 'dedupe', 'preview', 'mirror', 'amll', 'canvas'], flags: ['--flat', '--force', '--dry', '--both', { flag: '--limit=', values: ['10', '50', '200'] }, { flag: '--jobs=', values: ['1', '2', '3', '4', '6'] }] },
  { name: 'status', desc: '服务状态' },
  { name: 'tasks', desc: '下载任务' },
  { name: 'cancel', desc: '取消下载任务' },
  { name: 'library', desc: '本地音乐库', flags: [{ flag: '--limit=', values: ['10', '30', '100', '500'], desc: '条数' }] },
  { name: 'errors', desc: '下载失败记录', subs: ['clear'], flags: [{ flag: '--limit=', values: ['10', '30', '100'], desc: '条数' }] },
  { name: 'config', desc: '查看 / 修改配置', subs: ['set', 'get'] },
  { name: 'log', desc: '查日志', flags: [{ flag: '--limit=', values: ['10', '30', '100'], desc: '条数' }, { flag: '--level=', values: LEVEL_VALUES }, { flag: '--mod=', desc: '模块名' }, { flag: '--since=', desc: '条目ID之后' }] },
  { name: 'level', desc: '日志级别', subs: LEVEL_VALUES },
  { name: 'filter', desc: '面板级别过滤', subs: ['all', ...LEVEL_VALUES] },
  { name: 'pause', desc: '面板：暂停跟随' },
  { name: 'resume', desc: '面板：恢复跟随' },
  { name: 'clear', desc: '清空日志面板' },
  { name: 'theme', desc: '配色预设', subs: () => theme.list() },
  { name: 'amll', desc: 'AMLL 连接（on / off 断开）', subs: ['reconnect', 'on', 'connect', 'off', 'disconnect', 'resend', 'test'] },
  { name: 'listen-together', desc: '网易云一起听（房间 / 多人 / 聊天 / 邀请）', subs: ['status', 'create', 'join', 'leave', 'report', 'push', 'syncpl', 'match', 'scan', 'multi', 'chat', 'im', 'invite'], flags: ['--force'] },
  { name: 'fuck', desc: '改正上一条敲错的命令并执行', flags: ['--dry'] },
  { name: 'about', desc: '状态卡（图 + 一言）' },
  { name: 'quote', desc: '一言（开关 / 分类 / 自造句）', subs: ['on', 'off', 'mode', 'cats', 'add', 'list', 'rm', 'clear', 'next', 'reset'] },
  { name: 'tui', desc: 'TUI 面板设置（查看 / 修改 / 重置）', subs: ['reset', ...Object.keys(TUI_RULES)] },
  { name: 'manual', desc: 'TUI 完整手册（目录 / 章节 / all）', subs: () => { try { const r = loadManual(); return ['all', ...(r.ok ? r.doc.sections.map((x) => x.title) : [])]; } catch (e) { return ['all']; } } },
  { name: 'info', desc: '系统信息' },
  { name: 'songcheck', desc: '后台：歌曲自检', flags: ['--apply', '--cover', '--fix-cover', '--offline', '--tags-only', '--lyrics-only', '--refresh', { flag: '--limit=', values: ['10', '50', '100'] }, { flag: '--min-recall=', values: ['0.8', '0.9', '0.95'] }, { flag: '--dir=', desc: '子目录' }, { flag: '--json=', desc: '输出路径' }] },
  { name: 'albumcheck', desc: '后台：专辑核对', flags: ['--skip-integrity', '--reuse-scan', '--reuse-integrity', '--deep', '--deep-integrity', '--only-integrity', { flag: '--delay=', values: ['200', '500', '1000'] }, { flag: '--out=', desc: '报告路径' }, '--open'] },
  { name: 'jobs', desc: '下载与后台检查任务（进度 / 详情）', subs: ['D1', 'D2', '下载', '检查'] },
  { name: 'open', desc: '打开浏览器' },
  { name: 'restart', desc: '重启后端' },
  { name: 'quit', desc: '退出' },
];



module.exports = {
  TUI_DEFAULT_VALUES, TUI_RULES,
  QUALITY_VALUES, QUALITY_LEVELS, PLATFORM_VALUES, DL_SOURCE_VALUES, LEVEL_VALUES,
  COMMAND_ALIAS, COMMAND_DOCS, COMPLETION_META,
  HELP_GROUPS, HELP_MORE,
};
