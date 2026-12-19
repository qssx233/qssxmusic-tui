'use strict';
/**
 * CLI 命令实现。
 *
 * 设计原则：命令**只调用程序化 API**（根目录 index.js），不直接碰 lib/*，
 * 这样「CLI 能做的事」和「代码能做的事」始终是同一套能力，不会两头跑偏。
 * 命令输出统一走 logger（模块标签 cli/…），因此会同时出现在：
 *   - TUI 日志面板
 *   - 网页 🐞 日志面板（同一份缓冲）
 *   - data/logs/app-YYYY-MM-DD.log
 *
 * 命令支持 `--key=value` 形式的选项，也支持引号包住的关键词。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const logger = require('../logger');
const theme = require('./theme');
const api = require('../../index.js');
const { loadManual } = require('./manual');
const { renderBar } = require('./progress');
const ltCli = require('./listen-together');
const {
  TUI_DEFAULT_VALUES, TUI_RULES,
  QUALITY_VALUES, QUALITY_LEVELS, PLATFORM_VALUES, DL_SOURCE_VALUES, LEVEL_VALUES,
  COMMAND_ALIAS, COMMAND_DOCS, COMPLETION_META,
  HELP_GROUPS, HELP_MORE,
} = require('./catalog');
const {
  wrapHelpText, helpItemLines, helpFooterLines,
  inlinePlain, paintInline, renderManualBlocks, commandDocLines,
} = require('./help-render');
const {
  damerau, fuzzyWord, tokenSpans, flagSpecsOf, subsOfCmd, SUBSEQ_RULES, FLAG_VALUE_RULES,
} = require('./correct');
const {
  collectConfigPaths, configPathInfo, coerceConfigValue, setNested, maskConfigValue,
} = require('./config-utils');

const out = {
  info: (m) => logger.child('cli').info(m),
  warn: (m) => logger.child('cli').warn(m),
  err: (m) => logger.child('cli').error(m),
  debug: (m) => logger.child('cli').debug(m),
};

/**
 * 由 ops 参数 schema 生成 /help <命令> 的补充参数卡。
 * 命令文档（COMMAND_DOCS）负责「怎么用」，ops schema 负责「有哪些参数/取值」，
 * 两边都从注册表来，新增 op 后帮助自动跟上（todo 62）。
 */
function opParamHelpLines(cmdKey, paint = (k, s) => s) {
  if (!api.ops || typeof api.ops.list !== 'function') return [];
  const lines = [];
  const seen = new Set();
  for (const o of api.ops.list()) {
    const op = api.ops.describe(o.name);
    const cmds = op.cli ? (Array.isArray(op.cli) ? op.cli : [op.cli]) : [];
    if (!cmds.includes(cmdKey)) continue;
    if (!Object.keys(op.params || {}).length) continue;
    if (!lines.length) lines.push('', paint('overlay1', `  ops 参数（schema 自动生成）：`));
    for (const [name, spec] of Object.entries(op.params)) {
      if (seen.has(name)) continue;
      seen.add(name);
      const bits = [spec.type || 'any'];
      if (spec.required) bits.push('必填');
      if (spec.default !== undefined) bits.push(`默认 ${JSON.stringify(spec.default)}`);
      if (spec.enum) bits.push(`可选 ${spec.enum.join('|')}`);
      lines.push(`    ${paint('blue', `--${name}=`)} ${paint('overlay1', `<${bits.join('·')}>`)}  ${spec.desc || op.title}`);
    }
  }
  return lines;
}

/** 把一行命令切成 token（支持 "双引号" 和 '单引号'） */
function tokenize(line) {
  const tokens = [];
  let cur = '';
  let quote = '';
  for (const ch of String(line)) {
    if (quote) {
      if (ch === quote) { quote = ''; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/** 从 token 里挑出 --key=value，返回 { args, opts } */
function splitOpts(tokens) {
  const args = [];
  const opts = {};
  for (const t of tokens) {
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      if (eq === -1) opts[t.slice(2)] = true;
      else opts[t.slice(2, eq)] = t.slice(eq + 1);
    } else {
      args.push(t);
    }
  }
  return { args, opts };
}

const fmtDur = (ms) => {
  const s = Math.round((Number(ms) || 0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** 已用时长：m:ss（超过 1 小时 h:mm:ss），/jobs 用 */
const fmtClock = (ms) => {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

/** 粗略剩余时间：说人话，不报毫秒（/jobs 用） */
const fmtEta = (ms) => {
  if (ms == null || !Number.isFinite(ms)) return '';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return '不到 5 秒';
  if (s < 60) return `约 ${s} 秒`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return r >= 5 ? `约 ${m} 分 ${r} 秒` : `约 ${m} 分钟`;
  const h = Math.floor(m / 60);
  const mr = m % 60;
  return mr ? `约 ${h} 小时 ${mr} 分` : `约 ${h} 小时`;
};
const num = (v) => (v === undefined || v === null || v === '' ? '—' : v);

/** 中日韩字符按 2 列算，和 TUI 的宽度算法保持一致 */
const { strWidth, truncate, wrapLine } = require('./tui');
const {
  getQuote, CATEGORY_LABELS, DEFAULT_CATEGORIES, MODE_VALUES, MODE_LABELS,
} = require('../hitokoto');

/** 按显示宽度右补空格（中文对齐靠它，不能用 String.padEnd） */
function pad(s, width) {
  const str = String(s == null ? '' : s);
  const w = strWidth(str);
  return w >= width ? str : str + ' '.repeat(width - w);
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

function fmtUptime(sec) {
  const s = Math.floor(Number(sec) || 0);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d${h}h`;
  if (h) return `${h}h${m}m`;
  return `${m}m${s % 60}s`;
}

/**
 * 多行信息整块输出成**一条**日志：TUI 里只有第一行带时间戳，
 * 后续行自然缩进，比一行一条清楚得多。
 */
function block(lines) {
  const text = lines.filter((l, i) => !(i === 0 && l === '')).join('\n');
  logger.child('cli').info(text);
}

/** 分组标题：── 运行环境 ────────────── */function section(title) {
  const head = `── ${title} `;
  return head + '─'.repeat(Math.max(6, 36 - strWidth(head)));
}

/**
 * 解析时间：`90`（秒） · `1:30` · `1m30s` · `+15` · `-15`
 * 返回毫秒（带符号，供 /seek 做相对跳转）；无法解析返回 NaN。
 */
function parseDuration(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return NaN;
  const sign = t.startsWith('-') ? -1 : 1;
  const body = t.replace(/^[+-]/, '');
  if (/^\d+(\.\d+)?$/.test(body)) return sign * Math.round(Number(body) * 1000);
  const colon = /^(\d+):(\d{1,2})$/.exec(body);
  if (colon) return sign * (Number(colon[1]) * 60 + Number(colon[2])) * 1000;
  const hms = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(body);
  if (hms && (hms[1] || hms[2] || hms[3])) {
    return sign * ((Number(hms[1] || 0) * 3600 + Number(hms[2] || 0) * 60 + Number(hms[3] || 0)) * 1000);
  }
  return NaN;
}

/** 搜索类命令的翻页：--page=N（≥1）与 --limit 折算 offset，返回 { page, offset } */
function searchPage(opts, limit) {
  const page = Math.max(1, Math.floor(Number(opts && opts.page) || 1));
  const lim = Math.max(1, Math.floor(Number(limit) || 10));
  return { page, offset: (page - 1) * lim };
}

/** 音质档位白名单（与 config.quality 的可选值一致） */

/**
 * 校验 --quality：写错档位（比如 --quality=flac）时后面会一路走到「无可用音源」，
 * 那个报错根本看不出是自己打错了字。这里在入口就提示一句，并按设置里的音质继续。
 * @param {object} opts splitOpts 的产物（会被就地改写）
 */
function normalizeQuality(opts) {
  if (!opts || opts.quality === undefined) return;
  const q = String(opts.quality).trim();
  if (!q) { delete opts.quality; return; }
  if (QUALITY_LEVELS.includes(q.toLowerCase())) { opts.quality = q.toLowerCase(); return; }
  delete opts.quality;
  out.warn(`未知音质「${q}」（可选 ${QUALITY_LEVELS.join(' / ')}），本次按设置里的音质走`);
}

/**
 * 数值型选项的校验（用户手打时最容易错的一类）。
 *
 * 以前 `--limit=jt30`、`--jobs=abc` 会被 `Number(x) || 默认值` 悄悄吃掉：
 * 命令照常跑，只是条数/并发不对 —— 没有任何提示，用户会以为参数生效了。
 * 这里统一「打错就说、然后按默认走」。
 */
const NUMERIC_OPTS = {
  limit: { min: 0, example: '10' },
  type: { values: [1, 10, 100, 1000], example: '1' },
  page: { min: 1, example: '1' },
  from: { min: 1, example: '1' },
  lines: { min: 0, example: '12' },
  offset: { min: -60000, max: 60000, example: '500' },
  since: { min: 0, example: '1200' },
  jobs: { min: 1, max: 6, example: '3' },
  delay: { min: 0, example: '500' },
  'min-recall': { min: 0, max: 1, example: '0.9' },
};

function normalizeNumericOpts(opts, cmdName = '') {
  const label = (key, rule) => (rule.values
    ? `--${key}=${rule.example}（可选 ${rule.values.join(' / ')}）`
    : `--${key}=${rule.example}`);
  for (const [key, rule] of Object.entries(NUMERIC_OPTS)) {
    if (opts[key] === undefined) continue;
    // 一起听的 --type 是多人房类型（1~2），不是搜索类型（1/10/100/1000）
    if (key === 'type' && cmdName === 'listen-together') continue;
    if (opts[key] === true) {
      out.warn(`--${key} 需要一个值（例：${label(key, rule)}），已忽略`);
      delete opts[key];
      continue;
    }
    const raw = String(opts[key]).trim();
    const n = Number(raw);
    if (!raw || !Number.isFinite(n)) {
      out.warn(`--${key}=${raw} 不是数字，已忽略（例：${label(key, rule)}）`);
      delete opts[key];
      continue;
    }
    if (rule.values && !rule.values.includes(n)) {
      out.warn(`--${key}=${n} 不支持（可选 ${rule.values.join(' / ')}），已忽略`);
      delete opts[key];
      continue;
    }
    if ((rule.min != null && n < rule.min) || (rule.max != null && n > rule.max)) {
      const range = rule.max != null ? `${rule.min}~${rule.max}` : `≥${rule.min}`;
      out.warn(`--${key}=${n} 超出范围（应 ${range}），已忽略`);
      delete opts[key];
    }
  }
}

/**
 * /about 右侧的状态栏（neofetch 风格）。
 * 只用内存里的状态，不发网络请求，保证 /about 秒出。
 */
function aboutInfo() {
  const cfg = api.config.get();
  const st = api.logger.stats();
  const n = api.preview.now();
  const q = api.queue.now();
  const c = api.audioCache.stats();
  const lib = api.library.stats();
  const port = api.server.port();
  let biliState = '未登录';
  try { biliState = api.bili.hasCookie() ? '已登录' : '未登录'; } catch (e) { /* 忽略 */ }

  const kv = (k, v) => `${pad(k, 12)}${v}`;
  return [
    'qssx music tool',
    '─'.repeat(22),
    kv('OS', `${process.platform === 'win32' ? 'Windows' : process.platform} ${process.arch}`),
    kv('Node', process.version),
    kv('HTTP', port ? `localhost:${port}` : '未启动'),
    kv('已启动时长', fmtUptime(process.uptime())),
    kv('已听歌数', `${n.playedCount || 0} 首`),
    kv('播放', n.active ? `${n.playing ? '▶' : '⏸'} ${truncate(n.name || '', 12)}` : '空闲'),
    kv('队列', q.total ? `${q.index >= 0 ? q.index + 1 : '-'}/${q.total} · ${q.modeText}` : '空'),
    kv('缓存', `${c.count} 首 · ${c.human}`),
    kv('音乐库', `${lib.count} 首`),
    kv('B站', biliState),
    kv('AMLL', n.amll.connected ? '已连接' : '未连接'),
    kv('日志', `${st.level}${st.file.enabled ? ' · 落盘' : ''}`),
    kv('主题', `damin ${theme.currentName()}`),
  ];
}

/** 启动耗时：不到 1 秒显示 ms，之后显示秒（启动画面专用） */
function fmtCost(ms) {
  const n = Math.max(0, Math.round(Number(ms) || 0));
  if (n < 1000) return `${n}ms`;
  return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}s`;
}

/**
 * 一言：拿不到就留空，不让它影响 /about 与启动。
 * fresh=true（默认）= 每次都要新的一句，且不与上一次重复。
 * /quote off 关掉后这里直接返回空数组（启动画面不留空行）。
 */
async function quoteLines(width, opts = {}) {
  let q = null;
  try {
    if (getQuoteSettings().enabled === false) return [];
    q = await getQuote({ force: opts.fresh !== false });
  } catch (e) { /* 忽略 */ }
  if (!q || !q.text) return [];
  const line = `  💬 ${q.text}${q.from ? `  —— ${q.from}` : ''}`;
  const w = Math.max(20, Number(width) || 60);
  return ['', ...wrapLine(line, w)];
}

/**
 * 一言设置：读配置并补齐默认值。
 * 启动画面（quoteLines）和 /quote 用同一份规则，避免「/quote 显示的分类」和「实际生效的分类」不一致。
 */
function getQuoteSettings() {
  const q = (api.config.get().ui || {}).quote || {};
  const cats = (Array.isArray(q.categories) ? q.categories : DEFAULT_CATEGORIES)
    .map((c) => String(c == null ? '' : c).toLowerCase())
    .filter((c) => CATEGORY_LABELS[c]);
  const categories = [...new Set(cats)];
  const custom = (Array.isArray(q.custom) ? q.custom : []).filter((s) => typeof s === 'string' && s.trim());
  const mode = MODE_VALUES.includes(String(q.mode)) ? String(q.mode) : 'auto';
  return {
    enabled: q.enabled !== false,
    // custom 模式但一条自造句都没有 → 实际会退回 auto（lib/hitokoto.js 的同一规则）。
    // 这里不跟着归一化的话，/quote 会显示 custom、实际却走接口，最难查的那种不一致。
    mode: mode === 'custom' && !custom.length ? 'auto' : mode,
    categories: categories.length ? categories : DEFAULT_CATEGORIES.slice(),
    custom,
  };
}

/**
 * 写回一言设置。
 * config.set 对 ui 是浅合并（`{...cur.ui, ...cfg.ui}`），所以每次都整份写 quote ——
 * 只写 `{categories}` 会把 custom 一起冲掉。
 */
function saveQuoteSettings(patch) {
  const next = { ...getQuoteSettings(), ...patch };
  api.config.set({ ui: { quote: next } });
  return next;
}

/**
 * /about 的完整内容（左图 + 右状态 + 底部一言）。
 * 启动画面直接复用这一份，保证「启动看到的」和「/about 看到的」永远一致。
 */
async function aboutLines(opts = {}) {
  const artApi = require('../ascii-art');
  const cols = process.stdout.columns || 80;
  const isTui = !!opts.tui;
  const avail = Math.max(24, cols - (isTui ? 21 : 3));
  const info = aboutInfo();
  const infoW = info.reduce((m, s) => Math.max(m, artApi.visibleWidth(s)), 0);
  const artW = Math.max(16, Math.min(artApi.settings().width, isTui ? 30 : 40, avail - infoW - 3));

  // 图和一言并行：一言要联网，串着等会明显拖慢启动
  const artTask = (async () => {
    if (opts.art === false) return { lines: [] };
    try {
      // 正方形图：行数 ≈ 宽度/2（一个 ▀ 装上下两个像素）
      return await artApi.getArt({ color: true, width: artW, maxRows: Math.ceil(artW / 2) });
    } catch (e) {
      return { lines: [] };   // 图坏了只显示文字
    }
  })();
  const [a, q] = await Promise.all([artTask, quoteLines(cols - 2)]);
  const merged = a.lines.length ? artApi.mergeColumns(a.lines, info, 3) : info;
  return [...merged, ...q];
}

/**
 * 启动画面：绿色的「启动成功 + 启动耗时 + 地址」，下面是 /about 的内容（图 + 状态 + 一言）。
 * 耗时在最后渲染时才取，所以包含图片生成和一言请求的时间 —— 用户看到的就是真实等待时长。
 * @param {object} opts { url, tui, art }
 * @returns {Promise<string[]>}
 */
async function startupLines(opts = {}) {
  // 颜色统一取主题（默认 damin mocha）：成功用主题绿，分隔点用 overlay1
  const T = theme.current();
  const green = (s) => `${T.fg('green')}${s}${theme.reset}`;
  const dot = `${T.fg('overlay1')}·${theme.reset}`;
  const head = `${green('✔ 启动成功')}  ${green(`耗时 ${fmtCost(process.uptime() * 1000)}`)}`
    + (opts.url ? `  ${dot}  ${green(String(opts.url))}` : '');
  const about = await aboutLines(opts);
  return ['', head, '', ...about, ''];
}

function createCommands(opts = {}) {
  const state = {
    // 最近一次结果按类型分开存：搜完专辑能 /album 1，搜完歌手能 /artist 1，
    // 互不覆盖（以前只有一个 lastSongs，搜一次专辑就把歌曲编号冲掉了）
    lists: { songs: [], albums: [], artists: [], playlists: [], folders: [] },
    lastKind: 'songs',
    lastLabel: '',
    fromAlbum: false,
    lastVol: 80,          // /vol mute 之前记住的音量（0~100）
    lastFail: null,       // 上一条出错的命令（/fuck 自动改正用）：{ line, error, at }
    host: '0.0.0.0',      // /restart 时复用的监听地址（由 CLI 主程序注入）
    tui: !!opts.tui,      // 全屏面板模式（ANSI 图会被截坏，只能出灰度）
    art: opts.art !== false,  // 是否画点阵图（--no-art 关掉）
    // --exec 短进程要等检查工具跑完再退出；面板/普通模式则丢后台立即返回
    waitTools: !!opts.waitTools,
    // CLI 主程序注入：重启整个后端进程（停播放器/AMLL/TUI → 拉起新进程 → 旧进程退出）。
    // 程序化调用（require('./index.js')）没注入时，/restart 仍只重启 HTTP 服务。
    onRestart: typeof opts.onRestart === 'function' ? opts.onRestart : null,
    // CLI 主程序注入：/tui 改完配置后把新设置热更新给面板（createTui 的 applySettings）
    onTui: typeof opts.onTui === 'function' ? opts.onTui : null,
  };
  // 兼容旧字段：state.lastSongs 仍然指向歌曲列表
  Object.defineProperty(state, 'lastSongs', {
    get: () => state.lists.songs,
    set: (v) => { state.lists.songs = Array.isArray(v) ? v : []; },
  });

  // ---------- 后台检查工具（歌曲自检 / 专辑核对）----------
  // 面板模式下提交即返回，子进程自己跑；跑完（或失败）才把结果整块打出来。
  // --exec 短进程没地方等后台回调，所以 waitTools=true 时改成等子进程结束。
  const TOOL_ROOT = path.resolve(__dirname, '..', '..');
  const bgJobs = new Map();
  let bgSeq = 0;
  // 每个下载任务「正在下哪首」（TUI 进度条右侧的当前曲目）；song-start 事件更新
  const taskNow = new Map();
  // 每个下载任务正在并发下载的全部曲目：taskId -> Map(songId -> { id, name, source, level, at })
  const taskActive = new Map();
  // 实时进度区用的速度采样：taskId -> [{ t, work }]（work = done + failed）
  const liveSamples = new Map();
  const stripAnsi = (s) => String(s == null ? '' : s).replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '');
  const tailLines = (text, n) => String(text || '')
    .split('\n').map((l) => stripAnsi(l).trim())
    .filter((l) => l && !/^\{"t":/.test(l)) // 歌曲自检的 --jsonl 行是给进度解析用的，不往结果摘要里塞
    .slice(-n);

  function resolveToolDir(raw, lastFile) {
    if (!raw) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(TOOL_ROOT, 'data', lastFile), 'utf8'));
        if (j && j.root && fs.existsSync(j.root)) return j.root;
      } catch (_) { /* 没有上次记录就用 output */ }
      return path.join(TOOL_ROOT, 'output');
    }
    let s = String(raw).trim();
    if (s === '~') s = os.homedir();
    else if (s.startsWith('~/')) s = path.join(os.homedir(), s.slice(2));
    s = s.replace(/%USERPROFILE%/gi, os.homedir());
    return path.isAbsolute(s) ? s : path.resolve(TOOL_ROOT, s);
  }

  function toolFlags(opts, allowed, alias = {}, label = '') {
    const args = [];
    const ignored = [];
    for (const [key, value] of Object.entries(opts || {})) {
      const name = alias[key] || key;
      // 以前不认识的选项直接丢掉：/songcheck --covr 打错一个字母，检查静默地按「没加这个选项」跑完，
      // 用户以为查了封面，其实没查。至少要说一声。
      if (!allowed.includes(name)) { ignored.push(key); continue; }
      args.push(value === true ? `--${name}` : `--${name}=${value}`);
    }
    if (ignored.length) {
      out.warn(`${label ? label + '：' : ''}忽略未知选项 ${ignored.map((k) => `--${k}`).join(' ')}`
        + `（可用：${allowed.map((a) => `--${a}`).join(' ')}）`);
    }
    return args;
  }

  /* ---------- 后台任务进度：把子进程输出解析成「阶段 / 进度 / 当前对象 / 剩余时间」 ---------- */
  const JOB_ETA_WINDOW = 45000; // 只用最近 45 秒的进度样本算速度，任务忽快忽慢时跟得上

  function newJobProgress() {
    return {
      phase: '', step: 0, stepTotal: 0,
      unit: null,      // { done, total, label, startedAt, samples:[{t,done}] }
      detail: '',      // 当前正在处理的对象（歌 / 专辑）
      extra: '',       // 进度附注（已发现异常数、改写数…）
      counts: {},      // 歌曲自检的判定计数
      lastLine: '',    // 最近一条人类可读输出（没有细分进度时兜底）
      jsonl: false,
      updatedAt: 0,
    };
  }

  function newJobUnit(total, label, now, done = 0) {
    return {
      done, total: Number(total) || 0, label: label || '',
      startedAt: now, samples: [{ t: now, done }],
    };
  }

  /** 换外层阶段/步骤（专辑核对的「2/4 检查文件是否损坏…」）：重置内部进度 */
  function setJobPhase(job, title, step, stepTotal, now) {
    const p = job.progress;
    const same = p.phase === title && p.step === step && p.stepTotal === stepTotal;
    if (same) return; // 同一行重复打印不重置进度
    if (title) p.phase = title;
    if (step != null) p.step = step;
    if (stepTotal != null) p.stepTotal = stepTotal;
    p.unit = null;
    p.detail = '';
    p.extra = '';
    p.lastLine = '';
    p.updatedAt = now;
  }

  function setJobUnit(job, total, label, now, opts = {}) {
    const p = job.progress;
    const n = Number(total) || 0;
    if (!p.unit || p.unit.total !== n || opts.reset) {
      p.unit = newJobUnit(n, label, now);
    } else if (label) {
      p.unit.label = label;
    }
    p.updatedAt = now;
  }

  function advanceJobUnit(job, doneRaw, now, patch = {}) {
    const p = job.progress;
    const done = Math.max(0, Number(doneRaw) || 0);
    const u = p.unit;
    if (!u) {
      if (!patch.total) return;
      p.unit = newJobUnit(patch.total, patch.label, now, done);
    } else if (done < u.done && patch.total && patch.total !== u.total) {
      // 序号回退且总数变了 = 新一轮开始
      p.unit = newJobUnit(patch.total, patch.label, now, done);
    } else if (done > u.done) {
      if (patch.total && !u.total) u.total = Number(patch.total) || 0;
      u.done = done;
      u.samples.push({ t: now, done });
      if (u.samples.length > 80) u.samples.splice(0, u.samples.length - 80);
    }
    if (patch.detail !== undefined) p.detail = patch.detail;
    if (patch.extra !== undefined) p.extra = patch.extra;
    p.updatedAt = now;
  }

  function finishJobUnit(job, now) {
    const p = job.progress;
    const u = p.unit;
    if (u && u.total && u.done < u.total) {
      u.done = u.total;
      u.samples.push({ t: now, done: u.total });
    }
    p.updatedAt = now;
  }

  /** 解析子进程的一行输出，更新 job.progress（歌曲自检 --jsonl / 专辑核对四步 / 子脚本进度） */
  function feedJobProgress(job, rawLine, now = Date.now()) {
    const p = job.progress;
    const line = stripAnsi(rawLine).replace(/\r/g, '').trim();
    if (!line) return;

    // ---- 歌曲自检：--jsonl 每首一行 JSON（最准的进度） ----
    if (line.startsWith('{')) {
      let j = null;
      try { j = JSON.parse(line); } catch (_) { j = null; }
      if (j && j.t === 'start') {
        p.jsonl = true;
        if (!p.phase) p.phase = '逐首体检';
        setJobUnit(job, j.n, '首', now, { reset: true });
        p.detail = '';
        return;
      }
      if (j && j.t === 'song') {
        p.jsonl = true;
        if (!p.phase) p.phase = '逐首体检';
        const v = String(j.verdict || '?');
        p.counts[v] = (p.counts[v] || 0) + 1;
        advanceJobUnit(job, j.i, now, {
          total: j.n, label: '首',
          detail: `${j.rel || '(未知文件)'} → ${v}`,
        });
        return;
      }
      if (j && j.t === 'done') {
        finishJobUnit(job, now);
        p.extra = `标签改写 ${j.tagFixed || 0} · 歌词改写 ${j.lrcFixed || 0} · 网络请求 ${j.netCalls || 0}`;
        return;
      }
      if (j) return; // 其它 JSON 行不影响进度
    }

    // ---- 歌曲自检：非 JSON 兜底（例如别处改了调用方式，仍能从「20/200 … x → ok」读进度） ----
    const songLine = /^(\d+)\/(\d+)\s+…\s+(.+?)\s+→\s+(\S+)$/.exec(line);
    if (songLine && !p.jsonl) {
      if (!p.phase) p.phase = '逐首体检';
      advanceJobUnit(job, Number(songLine[1]), now, {
        total: Number(songLine[2]), label: '首', detail: `${songLine[3]} → ${songLine[4]}`,
      });
      return;
    }

    if (job.script !== 'album-check.js') return;

    // ---- 专辑核对：外层步骤「2/4  检查文件是否损坏…」 ----
    const stepLine = /^(\d+)\/(\d+)\s{2,}(\S.*)$/.exec(line);
    if (stepLine) {
      setJobPhase(job, stepLine[3].trim(), Number(stepLine[1]), Number(stepLine[2]), now);
      return;
    }

    // ---- 专辑核对 · 扫描元数据（scan-local.js） ----
    let m = /^\[scan\] 发现 (\d+) 个音频文件/.exec(line);
    if (m) { setJobUnit(job, Number(m[1]), '首', now); return; }
    m = /^\[scan\] (\d+)\/(\d+)/.exec(line);
    if (m) { advanceJobUnit(job, Number(m[1]), now, { total: Number(m[2]), label: '首' }); return; }
    if (/^\[scan\] 完成/.test(line)) { finishJobUnit(job, now); return; }

    // ---- 专辑核对 · 损坏检查（file-integrity.js） ----
    m = /^\[integrity\] 发现 (\d+) 个音频文件/.exec(line);
    if (m) { setJobUnit(job, Number(m[1]), '首', now); return; }
    m = /^\[integrity\] (\d+)\/(\d+)（(.*)）/.exec(line);
    if (m) {
      const bad = /已发现 (\d+) 个异常/.exec(m[3]);
      advanceJobUnit(job, Number(m[1]), now, {
        total: Number(m[2]), label: '首', extra: bad ? `已发现异常 ${bad[1]} 个` : '',
      });
      return;
    }
    if (/^\[integrity\] 完成/.test(line)) { finishJobUnit(job, now); return; }

    // ---- 专辑核对 · 对照官方专辑（album-audit.js） ----
    m = /^\[audit\] 待检查 (\d+) 个专辑目录/.exec(line);
    if (m) { setJobUnit(job, Number(m[1]), '张', now); return; }
    m = /^\[(\d+)\/(\d+)\]\s*(.*)$/.exec(line);
    if (m) {
      advanceJobUnit(job, Number(m[1]), now, {
        total: Number(m[2]), label: '张', detail: m[3].trim(),
      });
      return;
    }
    if (/^\[audit\] 汇总/.test(line)) { finishJobUnit(job, now); return; }

    // 没被上面规则认领的零散输出（如生成报告阶段的提示）兜底当「当前」内容
    if (!line.startsWith('[') && !/^[╭╰├│─╮╯┤]/.test(line) && line.length <= 160) p.lastLine = line;
  }

  /** 按最近一段速度估算当前步骤剩余时间；刚开始/样本不足返回 null */
  function jobEta(job, now = Date.now()) {
    const p = job.progress;
    const u = p.unit;
    if (!u || !u.total || u.done <= 0) return null;
    if (u.done >= u.total) return { etaMs: 0, rate: null };
    let dd = 0, dt = 0;
    for (let i = u.samples.length - 1; i >= 0; i--) {
      const s = u.samples[i];
      if (now - s.t > JOB_ETA_WINDOW) break;
      const dDone = u.done - s.done;
      const dT = now - s.t;
      if (dDone > 0 && dT >= 1000) { dd = dDone; dt = dT; } // 继续往前找更早的样本 → 窗口尽量长
    }
    if (!dd) { dd = u.done; dt = now - u.startedAt; } // 样本还不够：用本步平均速度
    if (dt < 800 || dd <= 0) return null;
    const rate = dd / dt;
    return { etaMs: Math.max(0, (u.total - u.done) / rate), rate };
  }

  /**
   * TUI 实时进度区（lib/cli/tui.js）读的数据：正在跑的下载任务 + 后台检查任务。
   * 全部 running 状态；每次渲染调用一次（顺带按 30s 窗口采速度算 ETA），无任务返回 []。
   *
   * @returns {Array<{
   *   kind:'download'|'job', name:string,
   *   ratio:number|null, done:number, total:number, unit:string, failed:number,
   *   etaMs:number|null, speed:number|null,
   *   phase?:string, detail?:string, extra?:string, counts?:object,
   *   verify?:{done:number,total:number,ratio:number}|null
   * }>}
   */
  /**
   * 下载任务的速度采样与 ETA（30 秒窗口，按 done+failed 的进展算）。
   * TUI 实时进度区（每帧）与 /jobs 下载卡共用；同一 now 内重复调用不会重复采样。
   * @returns {{work:number, remain:number, etaMs:number|null, speed:number|null, rate:number|null}}
   */
  function downloadSpeedInfo(t, now = Date.now()) {
    const work = (Number(t.done) || 0) + (Number(t.failed) || 0);
    let arr = liveSamples.get(t.id);
    if (!arr) { arr = []; liveSamples.set(t.id, arr); }
    if (!arr.length || arr[arr.length - 1].work !== work) arr.push({ t: now, work });
    while (arr.length > 60) arr.shift();
    const remain = Math.max(0, (Number(t.total) || 0) - work);
    let etaMs = null;
    let speed = null;
    let rate = null;
    if (arr.length >= 2 && remain > 0) {
      // 窗口里取最早的样本与最新样本算平均速度（超过 45 秒的样本不算）
      let first = arr[0];
      for (const smp of arr) { if (now - smp.t <= 45000) { first = smp; break; } }
      const last = arr[arr.length - 1];
      const dt = last.t - first.t;
      const dWork = last.work - first.work;
      if (dt >= 800 && dWork > 0) {
        rate = dWork / dt;
        speed = rate * 60000;                  // 首/分
        etaMs = remain / rate;                  // 毫秒
      }
    }
    return { work, remain, etaMs, speed, rate };
  }

  function liveProgress(now = Date.now()) {
    const items = [];

    // ---- 下载任务 ----
    const seen = new Set();
    for (const t of api.tasks.list()) {
      if (!t || t.status !== 'running') continue;
      seen.add(t.id);
      const info = downloadSpeedInfo(t, now);
      const work = info.work;
      const v = t.verify && t.verify.status === 'running' && t.verify.total
        ? { done: Number(t.verify.done) || 0, total: Number(t.verify.total) || 0,
            ratio: Math.max(0, Math.min(1, (Number(t.verify.done) || 0) / (Number(t.verify.total) || 1))) }
        : null;
      items.push({
        kind: 'download',
        name: t.label || '下载任务',
        ratio: t.total ? Math.max(0, Math.min(1, work / t.total)) : 0,
        done: Number(t.done) || 0,
        total: Number(t.total) || 0,
        unit: '首',
        failed: Number(t.failed) || 0,
        etaMs: info.etaMs,
        speed: info.speed,
        detail: taskNow.get(t.id) || '',
        verify: v,
      });
    }
    for (const k of [...liveSamples.keys()]) if (!seen.has(k)) liveSamples.delete(k);
    for (const k of [...taskNow.keys()]) if (!seen.has(k)) taskNow.delete(k);
    for (const k of [...taskActive.keys()]) if (!seen.has(k)) taskActive.delete(k);

    // ---- 后台检查任务（/songcheck /albumcheck）----
    for (const j of bgJobs.values()) {
      if (!j || j.status !== 'running') continue;
      const p = j.progress || {};
      const u = p.unit;
      let ratio = null, done = 0, total = 0, unit = '';
      if (u && u.total) {
        done = Number(u.done) || 0;
        total = Number(u.total) || 0;
        unit = u.label || '';
        ratio = Math.max(0, Math.min(1, done / total));
      } else if (p.stepTotal) {
        // 还没有细分进度：按「第几步 / 共几步」给个阶梯近似
        ratio = Math.max(0, Math.min(1, ((Number(p.step) || 1) - 1) / p.stepTotal));
      }
      const eta = (u && u.total) ? jobEta(j, now) : null;
      items.push({
        kind: 'job',
        name: `${j.label || '后台任务'} #${j.id}`,
        ratio,
        done, total, unit, failed: 0,
        etaMs: eta ? eta.etaMs : null,
        speed: eta && eta.rate != null ? eta.rate * 60000 : null,
        phase: (p.stepTotal ? `[${p.step}/${p.stepTotal}] ` : '') + (p.phase || '启动中…'),
        detail: p.detail || p.lastLine || '',
        extra: p.extra || '',
        counts: p.counts || {},
      });
    }
    return items;
  }

  /** /jobs 的单任务卡片：标题 + 目录 / 阶段 / 进度条 / 当前对象 / 剩余时间 / 统计 */
  function jobProgressCard(j, now, detailed = false) {
    const T = theme.current();
    const R = theme.reset;
    const paint = (k, s) => `${T.fg(k)}${String(s)}${R}`;
    const p = j.progress;
    const cap = Math.max(24, lineCap() - 10);
    const lines = [];
    lines.push(`  ${paint('accent', `${theme.bold}#${j.id}${R}`)} ${paint('text', `${theme.bold}${j.label}${R}`)}  ${paint('overlay1', '·')} ${paint('green', '运行中')}  ${paint('overlay1', `· 已跑 ${fmtClock(now - j.startedAt)} · PID ${j.pid || '—'}`)}`);
    const kv = (k, v) => { if (v !== '' && v != null) lines.push(`     ${paint('overlay1', pad(k, 6))}${v}`); };

    kv('目录', paint('text', truncate(j.dir, cap)));

    // 阶段
    let phase = p.phase || '启动中…';
    if (p.unit && p.unit.total && p.unit.done >= p.unit.total) phase += ` ${paint('green', '✓')}`;
    if (p.stepTotal) phase = `[${p.step}/${p.stepTotal}] ${phase}`;
    kv('阶段', paint('text', phase));

    // 进度条（和 TUI 任务区同一套：1/8 格 + 渐变 + 流光；截图时刻取 now 方便测试复现）
    const u = p.unit;
    if (u && u.total) {
      const pct = Math.max(0, Math.min(1, u.done / u.total));
      const bar = renderBar(pct, 18, { theme: T, time: now, animate: pct < 1, reset: R, palette: 'job' });
      const bits = [
        paint('text', `${String(Math.round(pct * 100)).padStart(3)}%`),
        paint('text', `${u.done}/${u.total} ${u.label || ''}`.trim()),
      ];
      if (p.extra) bits.push(paint('overlay1', p.extra));
      kv('进度', `${bar} ${bits.join(` ${paint('overlay1', '·')} `)}`);
    } else if (p.extra) {
      kv('进度', paint('overlay1', p.extra));
    }

    // 当前正在处理什么
    const cur = p.detail || (j.script === 'album-check.js' ? p.lastLine : '');
    if (cur) kv('当前', paint('text', truncate(cur, cap)));

    // 剩余时间
    if (u && u.total && u.done >= u.total) {
      kv('剩余', paint('green', '本步已完成'));
    } else {
      const eta = jobEta(j, now);
      if (eta) {
        const suffix = p.stepTotal && p.step < p.stepTotal ? `（本步，后面还有 ${p.stepTotal - p.step} 步）` : '';
        kv('剩余', `${paint('green', fmtEta(eta.etaMs))}${paint('overlay1', suffix)}`);
      } else {
        kv('剩余', paint('overlay1', u && u.done > 0 ? '估算中…（再跑几秒就能给出）' : '估算中…（收到进度后按速度粗算）'));
      }
    }

    // 歌曲自检判定统计
    const ck = Object.keys(p.counts || {});
    if (ck.length) {
      const total = ck.reduce((s, k) => s + p.counts[k], 0);
      const top = ck.sort((a, b) => p.counts[b] - p.counts[a]).map((k) => `${k} ${p.counts[k]}`).join(' · ');
      kv('统计', `${paint('overlay1', `已判定 ${total} 首：`)}${paint('text', top)}`);
    }

    if (detailed) {
      const cmd = `tools/${j.script} ${(j.args || []).map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(' ')}`;
      kv('命令', paint('overlay1', truncate(cmd, Math.max(24, lineCap() - 6))));
      const tail = tailLines(j.output, 8).filter((l) => !l.startsWith('{')).slice(-5);
      if (tail.length) {
        lines.push(`     ${paint('overlay1', '输出')}  ${paint('overlay1', '· 最近几行')}`);
        for (const l of tail) lines.push(`       ${paint('overlay1', truncate(l, cap))}`);
      }
    }
    return lines;
  }

  /**
   * /jobs 的下载任务卡片：标题 + 进度条 / 概况 / 设置 / 当前正在下的曲目 / 自检子进度；
   * detailed=true（/jobs D1 或 /jobs <完整任务 id>）再给输出目录、各阶段平均耗时、
   * 平均速度、最近完成的歌、失败清单、跳过清单。
   */
  function downloadProgressCard(t, shortId, now, detailed = false) {
    const T = theme.current();
    const R = theme.reset;
    const paint = (k, s) => `${T.fg(k)}${String(s)}${R}`;
    const cap = Math.max(24, lineCap() - 10);
    const cfg = api.config.get();
    const info = downloadSpeedInfo(t, now);
    const total = Number(t.total) || 0;
    const done = Number(t.done) || 0;
    const failed = Number(t.failed) || 0;
    const running = t.status === 'running';
    const elapsed = Math.max(0, (t.finishedAt || now) - (t.startedAt || now));
    const statusTxt = running ? paint('green', '运行中')
      : t.status === 'finished' ? paint('blue', '已完成')
        : t.status === 'cancelled' ? paint('yellow', '已取消') : paint('overlay1', String(t.status || '未知'));
    const lines = [];
    lines.push(`  ${paint('accent', `${theme.bold}${shortId}${R}`)} ${paint('text', `${theme.bold}${t.label || '下载任务'}${R}`)}  ${paint('overlay1', '·')} ${statusTxt}  ${paint('overlay1', `· ${t.id} · ${running ? '已跑' : '用时'} ${fmtClock(elapsed)}`)}`);
    const kv = (k, v) => { if (v !== '' && v != null) lines.push(`     ${paint('overlay1', pad(k, 6))}${v}`); };

    // 进度条（和 TUI 实时任务区同一套）
    const pct = total ? Math.max(0, Math.min(1, info.work / total)) : 0;
    const bar = renderBar(pct, 18, {
      theme: T, time: now, animate: running && pct < 1, reset: R, palette: 'download',
    });
    // 进度按「已处理（成功 + 失败）」算；有失败时把成功/失败都写清楚，否则 69% 配 8/13 会让人对不上
    const bits = [
      paint('text', `${String(Math.round(pct * 100)).padStart(3)}%`),
      paint('text', `${info.work}/${total} 首`),
    ];
    if (failed) {
      bits.push(paint('text', `成功 ${done}`));
      bits.push(paint('red', `失败 ${failed}`));
    }
    if (running && info.etaMs != null) bits.push(paint('overlay1', `剩 ${fmtEta(info.etaMs)}`));
    else if (running && info.work > 0 && total && info.work < total) bits.push(paint('overlay1', '估算剩余中…'));
    if (running && info.speed) bits.push(paint('overlay1', `≈${Math.round(info.speed)} 首/分`));
    kv('进度', `${bar} ${bits.join(` ${paint('overlay1', '·')} `)}`);

    // 概况：并发 / 正在下 / 跳过 / 去重 / 强制 / 专辑 / 动态封面
    const summary = [];
    if (t.concurrency) summary.push(`并发 ${t.concurrency}`);
    const act = taskActive.get(t.id);
    if (running && act && act.size) summary.push(`正在下 ${act.size} 首`);
    if (t.skipped && t.skipped.length) summary.push(`跳过 ${t.skipped.length}`);
    if (t.duplicates) summary.push(`重复 ${t.duplicates}`);
    summary.push(t.force ? '强制重下' : '跳过已下载');
    if (t.album) summary.push('整专辑');
    if (t.album || t.covers) summary.push(`动态封面 ${t.covers || 0}`);
    kv('概况', paint('text', summary.join(' · ')));

    // 设置：下载源 / 音质（请求档位）/ 子目录
    const q = t.quality || cfg.quality || '';
    kv('设置', paint('text', `源 ${t.source || 'auto'}${q ? ` · 音质 ${q}` : ''}${t.subDir ? ` · 子目录 ${t.subDir}` : ''}`));

    // 当前正在下的曲目：优先展示全部并发曲目（song-start 事件维护），退回到最近一首
    if (running) {
      if (act && act.size) {
        const names = [...act.values()].slice(-6).map((x) => `${x.name}${x.source ? ` [${x.source}]` : ''}`);
        kv('当前', paint('text', truncate(names.join(' · ') + (act.size > 6 ? ` …还有 ${act.size - 6} 首` : ''), cap)));
      } else if (taskNow.get(t.id)) {
        kv('当前', paint('text', truncate(taskNow.get(t.id), cap)));
      }
    }

    // 下载后自检子进度（任务卡第二根进度条）
    if (t.verify) {
      const v = t.verify;
      const vp = v.total ? Math.max(0, Math.min(1, (Number(v.done) || 0) / v.total)) : 0;
      const vb = renderBar(vp, 12, { theme: T, time: now, animate: running && v.status === 'running', reset: R, palette: 'job' });
      const vst = v.status === 'running' ? '运行中' : v.status === 'finished' ? '完成' : '失败';
      const vbits = [
        `${vb} ${paint('text', `${String(Math.round(vp * 100)).padStart(3)}%`)}`,
        paint('text', `${Number(v.done) || 0}/${Number(v.total) || 0} 首`),
        paint('overlay1', vst),
      ];
      const counts = Object.entries(v.counts || {});
      if (counts.length) vbits.push(paint('overlay1', `已判定 ${counts.reduce((a, [, n]) => a + n, 0)} 首：${counts.map(([k, n]) => `${k} ${n}`).join(' · ')}`));
      if (v.tagFixed || v.lrcFixed) vbits.push(paint('overlay1', `已修 标签 ${v.tagFixed || 0} / 歌词 ${v.lrcFixed || 0}`));
      if (v.error) vbits.push(paint('red', String(v.error)));
      kv('自检', vbits.join(` ${paint('overlay1', '·')} `));
    }

    // ---- 详情（-- 以下仅 /jobs D1 显示）----
    if (detailed) {
      const outDir = path.join(String(cfg.downloadDir || ''), t.subDir || '');
      kv('输出', paint('text', truncate(outDir, cap)));
      const ts = api.downloader.summarizeTaskTiming(t);
      if (ts.count) {
        const a = ts.avg;
        kv('耗时', paint('text', `取链 ${a.resolveMs}ms · 下载 ${a.downloadMs}ms · 校验 ${a.probeMs}ms · 注入 ${a.injectMs}ms`
          + ` · 歌词 拉取 ${a.lyricFetchMs}ms / 等待 ${a.lyricWaitMs}ms（${ts.count} 首均值）`));
        if (ts.attempts.length) {
          const top = ts.attempts.slice(0, 5)
            .map((x) => `${x.label} ${x.avgMs}ms · 成功 ${x.ok}/${x.count}${x.error ? ` · ${x.error}` : ''}`)
            .join('；');
          kv('换源', paint('text', truncate(top, cap)));
        }
      }
      const bytes = (t.results || []).reduce((a, r) => a + (Number(r && r.size) || 0), 0);
      if (bytes > 0) {
        const secs = Math.max(0.1, elapsed / 1000);
        kv('速度', paint('text', `平均 ${(bytes / 1048576 / secs).toFixed(2)} MB/s · 已写入 ${fmtSize(bytes)} / ${secs.toFixed(1)}s`));
      }
      if (t.skipped && t.skipped.length) {
        const names = t.skipped.slice(0, 6).map((x) => x.name || x.id);
        kv('跳过', paint('overlay1', truncate(names.join('、') + (t.skipped.length > 6 ? ` …还有 ${t.skipped.length - 6} 首` : ''), cap)));
      }
      const recent = (t.results || []).slice(-6);
      if (recent.length) {
        lines.push(`     ${paint('overlay1', '最近')}  ${paint('overlay1', `· 最近完成的 ${recent.length} 首`)}`);
        for (const r of recent.slice().reverse()) {
          const meta = [r.source || '', r.quality || r.level || ''].filter(Boolean).join(' · ');
          const tail = [meta ? `[${meta}]` : '', r.size ? fmtSize(r.size) : '', r.timing && r.timing.totalMs ? `${(r.timing.totalMs / 1000).toFixed(1)}s` : ''].filter(Boolean).join(' · ');
          lines.push(`       ${paint('green', '✓')} ${paint('text', truncate(`${r.name || r.id}${tail ? `  ${tail}` : ''}`, cap))}`);
        }
      }
      if (t.errors && t.errors.length) {
        lines.push(`     ${paint('overlay1', '失败')}  ${paint('overlay1', `· ${t.errors.length} 首失败`)}`);
        for (const e of t.errors.slice(-8)) {
          lines.push(`       ${paint('red', '✗')} ${paint('text', truncate(`${e.name || e.id}：${e.error || '未知错误'}`, cap))}`);
        }
        if (t.errors.length > 8) lines.push(`       ${paint('overlay1', `…还有 ${t.errors.length - 8} 条失败记录`)}`);
      }
      if (t.album || (t.covers || 0) > 0) {
        kv('封面', paint('text', `动态封面已抓 ${t.covers || 0} 张${t.album ? '（整专辑任务）' : ''}`));
      }
    }
    return lines;
  }

  function startTool({ script, dir, opts, label, allowed, alias = {}, always = [] }) {
    const toolArgs = [dir, ...always, ...toolFlags(opts, allowed, alias, label)];
    const id = ++bgSeq;
    const startedAt = Date.now();
    const job = {
      id, label, script, dir, args: toolArgs, startedAt,
      status: 'running', output: '', progress: newJobProgress(),
    };
    bgJobs.set(id, job);
    let resolveDone = null;
    const done = new Promise((r) => { resolveDone = r; });
    let settled = false;

    const child = spawn(process.execPath, [path.join(TOOL_ROOT, 'tools', script), ...toolArgs], {
      cwd: TOOL_ROOT,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    job.pid = child.pid;
    // 按行喂给进度解析器：子进程输出可能被拆成半行（JSON 行尤其不能拿半截去 parse）
    const lineReader = (onLine) => {
      let rest = '';
      return {
        push(buf) {
          rest += buf.toString();
          let i;
          while ((i = rest.indexOf('\n')) !== -1) {
            const line = rest.slice(0, i).replace(/\r$/, '');
            rest = rest.slice(i + 1);
            if (line) onLine(line);
          }
          if (rest.length > 8192) { onLine(rest); rest = ''; } // 防止一条不换行的超长输出撑爆
        },
        flush() { if (rest) { onLine(rest); rest = ''; } },
      };
    };
    const outReader = lineReader((line) => feedJobProgress(job, line));
    const errReader = lineReader((line) => feedJobProgress(job, line));
    const collect = (buf) => {
      job.output += buf.toString();
      if (job.output.length > 2 * 1024 * 1024) job.output = job.output.slice(-2 * 1024 * 1024);
    };
    child.stdout.on('data', (buf) => { collect(buf); outReader.push(buf); });
    child.stderr.on('data', (buf) => { collect(buf); errReader.push(buf); });

    const finish = (code, failMsg) => {
      if (settled) return;
      settled = true;
      outReader.flush();
      errReader.flush();
      bgJobs.delete(id);
      const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
      if (failMsg || code !== 0) {
        out.err(`${label}（#${id}）失败${failMsg ? '：' + failMsg : `（退出码 ${code}）`} · ${sec}s`);
        for (const line of tailLines(job.output, 8)) out.err(`  ${line}`);
      } else {
        block([`✓ ${label}（#${id}）完成 · ${sec}s`, ...tailLines(job.output, 14).map((l) => `  ${l}`)]);
      }
      if (resolveDone) resolveDone(id);
    };
    child.on('error', (e) => finish(null, e.message));
    child.on('close', (code) => finish(code));

    out.info(`${label} 已在后台启动（任务 #${id} · PID ${child.pid || '—'}）：${dir}`
      + '  ·  /jobs 看进度与预计剩余时间');
    return state.waitTools ? done : id;
  }

  let unsubEvents = null;

  // 下载进度：全局订阅一次，任务跑多久都能看到
  function watchTasks() {
    if (unsubEvents) return;
    const on = (ev, fn) => api.events.on(ev, fn);
    on('task-start', (t) => {
      taskNow.delete(t.id);
      taskActive.set(t.id, new Map());
      out.info(`▶ 任务 ${t.id} 开始：${t.total} 首（${t.label || ''}）`);
    });
    on('song-start', (d) => {
      if (!d || !d.taskId) return;
      taskNow.set(d.taskId, `${d.name || ''}${d.source ? ` [${d.source}]` : ''}`);
      if (!taskActive.has(d.taskId)) taskActive.set(d.taskId, new Map());
      taskActive.get(d.taskId).set(String(d.id == null ? d.name : d.id), {
        id: d.id, name: d.name || '', source: d.source || '', level: d.level || '', at: Date.now(),
      });
    });
    on('song-done', (d) => {
      if (d && d.taskId) {
        const act = taskActive.get(d.taskId);
        if (act) act.delete(String(d.id == null ? d.name : d.id));
        // 当前曲目只清掉「正好这首」：并发下载时别的歌还在下，不能把提示抹掉
        if (taskNow.get(d.taskId) && String(taskNow.get(d.taskId)).startsWith(d.name || '\u0000')) {
          const cur = act && act.size ? [...act.values()][act.size - 1] : null;
          taskNow.set(d.taskId, cur ? `${cur.name}${cur.source ? ` [${cur.source}]` : ''}` : '');
          if (!taskNow.get(d.taskId)) taskNow.delete(d.taskId);
        }
      }
      out.info(`  ✓ ${d.name || d.id}${d.source ? ` [${d.source}]` : ''}${d.level ? ` · ${d.level}` : ''}`);
    });
    on('song-error', (d) => {
      if (d && d.taskId && taskActive.get(d.taskId)) taskActive.get(d.taskId).delete(String(d.id == null ? d.name : d.id));
      out.err(`  ✗ ${d.name || d.id}：${d.error || '未知错误'}`);
    });
    on('song-retry', (d) => out.warn(`  ↻ ${d.name || d.id} 第 ${d.attempt} 次重试：${d.error || ''}`));
    on('song-warn', (d) => out.warn(`  ! ${d.name || d.id}：${d.reason || ''}`));
    on('task-finished', (t) => {
      if (!t) return;
      taskNow.delete(t.id);
      taskActive.delete(t.id);
      liveSamples.delete(t.id);
      out.info(`■ 任务 ${t.id} 结束：成功 ${t.done || 0} / 失败 ${t.failed || 0} / 跳过 ${(t.skipped || []).length}`);
    });
    unsubEvents = () => api.events.removeAllListeners();
  }

  /** 记住上一次结果。kind 省略时按返回结构自动判断类型 */
  function remember(data, label, kind) {
    const pick = data && (data.songs || data.items || data.albums || data.artists || data.playlists);
    const k = kind || (data && data.albums ? 'albums'
      : data && data.artists ? 'artists'
      : data && data.playlists ? 'playlists'
      : 'songs');
    state.lists[k] = Array.isArray(pick) ? pick : [];
    state.lastKind = k;
    state.lastLabel = label || '';
    // 默认认为不是「整专辑」上下文；/album 里会把它置回去（/dl all 靠它决定抓不抓动态封面）
    state.fromAlbum = false;
    return state.lists[k];
  }

  const KIND_NAME = { songs: '歌曲', albums: '专辑', artists: '歌手', playlists: '歌单', folders: '收藏夹' };

  // ---------- 列表打印 ----------
  // 以前一行一条 —— 打开一张 13 首的专辑就是 13 条带时间戳的日志，回看时满屏
  // `[cli]` 前缀，真正有用的歌名反而要一行行找。现在统一成「整块一条日志」：
  //   · 一次时间戳/标签，续行只缩进，结构一眼看得清
  //   · 同一页里重复的列（专辑页的歌手、专辑名）省掉；编号 + 时长对齐成两列
  //   · 歌 id 默认不显示（/qa /dl /play 都按编号），排查时加 --ids

  /** 一行可用的显示宽度：TUI 正文区 ≈ cols-27（缩进 25 + 左右各 1），再留点余量 */
  const lineCap = () => Math.max(40, (process.stdout.columns || 80) - 30);

  /**
   * [左, 右] 对齐成两列（中文按 2 列算）。
   * 右列先占掉宽度，左列再按剩下的空间对齐 —— 否则「左对齐 + 右边一长串 id」会顶出终端折行。
   * 左列比预算还宽时退化成「左 + 两空格 + 右」。
   */
  function alignRows(rows, cap) {
    const budget = cap || lineCap();
    const rightW = rows.reduce((m, r) => Math.max(m, strWidth(r[1] || '')), 0);
    const leftMax = Math.max(16, budget - rightW - 2);
    const w = Math.min(leftMax, rows.reduce((m, r) => Math.max(m, strWidth(r[0])), 0));
    return rows.map(([left, right]) => {
      if (!right) return left;
      const lw = strWidth(left);
      return lw > w ? `${left}  ${right}` : `${left}${' '.repeat(w - lw + 2)}${right}`;
    });
  }

  /** 一条列表日志：可选标题 + 对齐的行 + 可选尾注 */
  function blockOf(head, rows, hint) {
    const lines = [];
    if (head) lines.push(head);
    lines.push(...alignRows(rows));
    if (hint) lines.push(hint);
    block(lines);
  }

  function printAlbums(list, o = {}) {
    if (!list.length) { out.warn('没有专辑结果'); return; }
    const rows = list.map((a, i) => {
      const size = a.size != null ? a.size : a.songCount;
      const year = a.publishTime ? String(new Date(a.publishTime).getFullYear()) : '';
      // 首数已经说明是单曲还是整张，不再单独标「专辑/单曲」；EP 才值得写出来
      const tail = [size != null ? `${size} 首` : '', year, a.kind === 'ep' ? 'EP' : ''].filter(Boolean).join(' · ');
      return [
        `${String(i + 1).padStart(2, ' ')}. ${a.name || '(未命名)'} — ${a.artist || '未知歌手'}`,
        `${tail}${o.ids ? ` · id=${a.id}` : ''}`,
      ];
    });
    blockOf(o.head, rows, o.hint);
  }

  function printArtists(list, o = {}) {
    if (!list.length) { out.warn('没有歌手结果'); return; }
    blockOf(o.head, list.map((a, i) => [
      `${String(i + 1).padStart(2, ' ')}. ${a.name}`,
      o.ids ? `id=${a.id}` : '',
    ]), o.hint);
  }

  function printPlaylists(list, o = {}) {
    if (!list.length) { out.warn('没有歌单结果'); return; }
    const rows = list.map((p, i) => {
      const n = p.trackCount != null ? p.trackCount : p.songCount;
      const tail = [n != null ? `${n} 首` : '', p.subscribed ? '已收藏' : ''].filter(Boolean).join(' · ');
      return [
        `${String(i + 1).padStart(2, ' ')}. ${p.name || '(未命名)'}${p.creator ? ` — ${p.creator}` : ''}`,
        `${tail}${o.ids ? ` · id=${p.id}` : ''}`,
      ];
    });
    blockOf(o.head, rows, o.hint);
  }

  function printBiliFolders(list, o = {}) {
    if (!list.length) { out.warn('没有收藏夹'); return; }
    const rows = list.map((f, i) => [
      `${String(i + 1).padStart(2, ' ')}. ${f.title}`,
      `${f.count || 0} 个视频${f.isDefault ? ' · 默认' : ''}${o.ids ? ` · id=${f.id}` : ''}`,
    ]);
    blockOf(o.head, rows, o.hint);
  }

  /**
   * 歌曲列表（整块一条日志）。
   * @param {object} o
   *   - head  标题行（如 `专辑：xxx · 13 首 · id=21302`）
   *   - hint  尾注（默认给 /qa /dl 提示；传 '' 关掉）
   *   - ids   true 时右侧带 id（排查/取直链时用）
   */
  function printSongs(list, o = {}) {
    if (!list || !list.length) { out.warn('没有结果'); return; }
    const artOf = (s) => s.artistText || (s.artists || []).join(' / ') || '';
    // 一张专辑/一个歌单里歌手、专辑名每行都一样 —— 省掉；搜索结果是杂的就照常显示
    const oneArtist = list.length > 1 && new Set(list.map(artOf)).size <= 1;
    const oneAlbum = list.length > 1 && new Set(list.map((s) => s.albumName || '')).size <= 1;
    const rows = list.map((s, i) => {
      let left = `${String(i + 1).padStart(2, ' ')}. ${s.name || '(未知曲目)'}`;
      if (!oneArtist && artOf(s)) left += ` — ${artOf(s)}`;
      if (!oneAlbum && s.albumName) left += ` 《${s.albumName}》`;
      return [left, `${s.duration ? fmtDur(s.duration) : '—'}${o.ids ? `  id=${s.id}` : ''}`];
    });
    const hint = o.hint === undefined ? '用 /qa 1,3 入列 · /dl 1,2 下载（编号对应上面的列表）' : o.hint;
    blockOf(o.head, rows, hint);
  }

  /**
   * 切歌到头时的提示。
   * 以前无论 loop 开没开都写「/loop off 时不会绕回」—— loop 明明开着、队列又只有一首时
   * 这句提示会和刚打印的「循环 → 开」自相矛盾，所以这里按真实状态措辞。
   */
  function edgeHint(dir) {
    const s = api.queue.snapshot();
    const where = dir > 0 ? '最后一首' : '第一首';
    if (s.loop) return `已经是${where}（loop=on，队列只有 1 首，原地重播）`;
    return `已经是${where}（loop=off，${dir > 0 ? '/loop on 可绕回开头' : '/loop on 可跳到队尾'}）`;
  }

  /** 从最近列表里按编号取歌；支持 "last 5" 和 "all" */
  function pickFromLast(args, kind) {
    const k = kind || state.lastKind || 'songs';
    const list = state.lists[k] || [];
    if (!list.length) {
      throw new Error(`还没有${KIND_NAME[k] || '结果'}：先 /s 关键词、/sa 专辑、/sg 歌手 或 /spl 歌单`);
    }
    if (args.length === 1 && /^all$/i.test(args[0])) return list.slice();
    if (args.length === 1 && /^last$/i.test(args[0])) return list.slice();
    if (args.length === 2 && /^last$/i.test(args[0])) {
      const raw = String(args[1]).trim();
      const n = Number(raw);
      // 以前 `last 0`/`last abc` 都静默变成 5 首 —— 用户以为「只取 0 首」或打错也没人提醒
      if (!/^\d+$/.test(raw) || n < 1) {
        throw new Error(`last 后面要跟正数量（例：last 5）；收到「${args[1]}」`);
      }
      return list.slice(0, n);
    }
    const picked = [];
    for (const a of args) {
      for (const part of String(a).split(',')) {
        const n = Number(part);
        // 必须是整数：`/dl 1.5` 以前会算出 list[0.5] = undefined，
        // 一路传到下载器才炸，报错完全看不出是编号写错了
        if (!Number.isInteger(n) || n < 1 || n > list.length) {
          throw new Error(`编号 ${part} 无效（当前${KIND_NAME[k] || ''}列表共 ${list.length} 条，编号要是整数）`);
        }
        picked.push(list[n - 1]);
      }
    }
    return picked;
  }

  /**
   * 取「最近歌曲列表」里的编号。
   *
   * 为什么不能直接用 pickFromLast：它的编号跟着「最近一次列表」走 ——
   * `/sa 范特西` 之后列表里是**专辑**，`/url 1`、`/play 1` 会把专辑当歌曲去解析，
   * 实测直接播/下到了另一首同名翻唱（专辑 id 被当成歌曲 id 搜出来），
   * 用户完全看不出来哪里错了。要编号就得先明确「这是歌曲列表」。
   */
  function songsFromLast(args) {
    const k = state.lastKind || 'songs';
    if (k !== 'songs') {
      const hint = {
        albums: '先 /album <编号> 打开这张专辑，或 /album <编号> --dl 整张下载',
        playlists: '先 /pl <编号> 打开这个歌单',
        artists: '先 /artist <编号> 看热门歌曲',
        folders: '先 /bfav <编号> 打开这个收藏夹',
      }[k] || '先 /s 搜索，或 /album 编号 打开专辑';
      throw new Error(`最近列表是${KIND_NAME[k] || '搜索结果'}，不是歌曲 —— ${hint}`);
    }
    return pickFromLast(args, 'songs');
  }

  /**
   * 解析「编号或 id」：`1` → 最近列表第 1 条；`123456` → 当 id。
   * 列表存在且数字不超过列表长度时优先当编号（网易 id 都是 8 位以上，不会误判）；
   * 想强制当 id 就写 `id:123`。
   */
  function resolveRef(raw, kind) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) throw new Error('缺少编号或 id');
    if (/^id:/i.test(text)) return text.slice(3);
    // 允许直接粘贴链接：https://music.163.com/#/playlist?id=123、.../album?id=456
    if (/^https?:\/\//i.test(text)) {
      const m = /[?&#/]id=(\d+)/i.exec(text) || /(\d{5,})/.exec(text);
      if (m) return m[1];
    }
    const list = state.lists[kind] || [];
    if (/^\d+$/.test(text) && list.length && Number(text) >= 1 && Number(text) <= list.length) {
      const item = list[Number(text) - 1];
      if (item && item.id != null) return item.id;
    }
    return text;
  }

  /** B 站收藏夹整夹拉取（每页 20，最多 400 个视频；分页接口没有一次性全量） */
  async function loadBiliFavs(mediaId, title, firstPage, max = 400) {
    const outItems = [];
    let page = 1;
    let hasMore = true;
    let first = firstPage || null;
    while (hasMore && outItems.length < max && page <= 20) {
      const r = first || await api.bili.favList(mediaId, page, 20);
      first = null;
      outItems.push(...(r.items || []).map((x) => ({ ...x, favName: title })));
      hasMore = !!r.hasMore && (r.items || []).length > 0;
      page++;
    }
    return outItems.slice(0, max);
  }

  /** --add / --play：把一批歌整块塞进播放列表（专辑、歌单、歌手热门共用） */
  async function maybeQueue(songs, opts, label) {    if (!opts.add && !opts.play) return;
    if (!songs || !songs.length) return;
    const r = api.queue.add(songs, { dedupe: !!opts.dedupe });
    out.info(`已加入播放列表：+${r.added} 首${r.skipped ? `（跳过重复 ${r.skipped}）` : ''} → 共 ${r.total} 首 · ${label}`);
    if (opts.play && r.added) {
      const start = r.at != null ? r.at : Math.max(0, r.total - r.added);
      const p = await api.queue.play(start);
      out.info(`开始播放 [${p.index + 1}/${p.total}]：${p.song.name}（模式 ${api.queue.now().modeText}）`);
    }
  }

  const commands = {
    // ---------- 帮助 ----------
    async help(args = []) {
      // 顺手去掉前导斜杠：/help /config 和 /help config 一样好用
      const want = String((args[0] || '')).trim().toLowerCase().replace(/^\//, '');
      const all = want === 'all' || want === '全部';
      const T = theme.current();
      const R = theme.reset;
      const paint = (k, s) => `${T.fg(k)}${String(s)}${R}`;
      const strong = (s) => `${theme.bold}${String(s)}${R}`;

      // 指定的是某个命令（含别名）→ 直接输出该命令的详细参数卡
      const docKey = want && !all ? resolveName(want) : null;
      if (docKey && COMMAND_DOCS[docKey]) {
        const docLines = commandDocLines(docKey, paint, strong, lineCap());
        docLines.push(...opParamHelpLines(docKey, paint));
        docLines.push('');
        docLines.push(...helpFooterLines('更多', ['/help 常用', '/help all 全部', `/help 关键词 搜命令`, `/${docKey} --help 同效`], lineCap() - 12, paint));
        block(docLines);
        return;
      }

      // 选组：默认常用；all 全量；关键词按「分组名 / 用法 / 说明」匹配，只留有命中的组
      let groups;
      if (all) groups = HELP_GROUPS.concat(HELP_MORE);
      else if (want) {
        groups = [];
        for (const g of HELP_GROUPS.concat(HELP_MORE)) {
          const byGroup = g.title.toLowerCase().includes(want);
          const items = g.items.filter((it) => byGroup
            || it[0].toLowerCase().includes(want)
            || it[1].toLowerCase().includes(want));
          if (items.length) groups.push({ title: g.title, items });
        }
      } else groups = HELP_GROUPS;

      // 同一命令在「常用」和「更多」重复出现时只保留先出现的一条
      const seen = new Set();
      const view = [];
      const allItems = [];
      for (const g of groups) {
        const items = g.items.filter((it) => {
          if (seen.has(it[0])) return false;
          seen.add(it[0]);
          return true;
        });
        if (!items.length) continue;
        view.push({ title: g.title, items });
        allItems.push(...items);
      }
      if (want && !all && !allItems.length) {
        // 拼错命令名时给最近似的建议（/help covr → 是不是想找 /cover？）
        const near = fuzzyWord(want, [...Object.keys(commands), ...Object.keys(COMMAND_ALIAS)]);
        const canon = near ? resolveName(near.word) : null;
        out.warn(`没找到和「${want}」匹配的命令。${canon && canon !== want ? `是不是想找 /${canon}？` : ''}输入 /help 看常用，/help all 看全部。`);
        return;
      }

      // 整页作为**一条**多行日志输出：TUI 里只出现一次时间戳/标签，续行统一缩进
      const lines = [];
      const titleTxt = want && !all ? `命令帮助 · 匹配「${want}」` : all ? '命令帮助 · 全部' : '命令帮助 · 常用';
      lines.push(`${paint('accent', theme.symbols.flower || '✿')} ${paint('accent', strong(titleTxt))}  ${paint('overlay1', `· ${view.length} 组 ${allItems.length} 条`)}`);
      lines.push(`  ${paint('overlay1', want && !all
        ? '按分组名、命令用法或说明匹配；/help 看常用，/help all 看全部，/help <命令> 看详细参数'
        : all ? '/help 只看常用 · /help <命令> 看详细参数 · /help 关键词 只筛命中的'
          : '/help all 看全部 · /help <命令> 看详细参数（如 /help dl）· /help 关键词 只筛命中的')}`);

      // 列宽全局统一：所有组的「用法」列对齐到同一位置，组与组之间不再左右跳
      const maxUsage = allItems.reduce((m, it) => Math.max(m, strWidth(it[0])), 0);
      const colW = Math.min(30, Math.max(16, maxUsage + 2));
      const budget = lineCap();
      for (const g of view) {
        lines.push('');
        lines.push(`  ${paint('accent2', theme.symbols.heart || '❥')} ${paint('accent2', strong(g.title))}  ${paint('overlay1', `· ${g.items.length} 条`)}`);
        lines.push(...helpItemLines(g.items, colW, budget, paint));
      }

      lines.push('');
      const keys = ['Tab 补全', 'Ctrl+T 播放/暂停', 'Ctrl+N/B 切歌', 'Ctrl+P 停面板', 'Ctrl+L 清空', 'Ctrl+F 级别', 'PgUp/PgDn 翻页', 'Ctrl+C 退出'];
      lines.push(...helpFooterLines('快捷键', keys, budget - strWidth('快捷键') - 4, paint));
      block(lines);
    },

    // ---------- 搜索 ----------
    // ---------- 本地检查工具（提交后台，完成再显示）----------
    async songcheck(args = [], opts = {}) {
      const dir = resolveToolDir(args[0], 'song-sync-last.json');
      if (!fs.existsSync(dir)) throw new Error(`目录不存在：${dir}`);
      return startTool({
        script: 'song-sync.js', dir, opts, label: '歌曲自检',
        allowed: ['apply', 'cover', 'fix-cover', 'offline', 'tags-only', 'lyrics-only', 'refresh', 'limit', 'min-recall', 'dir', 'json'],
        alias: {
          fix: 'fix-cover', coverfix: 'fix-cover', fixcover: 'fix-cover',
          onlytags: 'tags-only', onlylyrics: 'lyrics-only',
        },
        // 逐首吐一行 JSON（人类可读日志照常输出）：/jobs 靠它精确显示第几首、判定结果和剩余时间
        always: ['--jsonl'],
      });
    },
    async albumcheck(args = [], opts = {}) {
      const dir = resolveToolDir(args[0], 'album-check-last.json');
      if (!fs.existsSync(dir)) throw new Error(`目录不存在：${dir}`);
      return startTool({
        script: 'album-check.js', dir, opts, label: '专辑核对',
        allowed: ['skip-integrity', 'reuse-scan', 'reuse-integrity', 'deep', 'deep-integrity', 'only-integrity', 'delay', 'out', 'open'],
        alias: { reuse: 'reuse-scan', nointegrity: 'skip-integrity' },
        // 面板里默认不自动弹报告，想弹就加 --open
        always: opts.open ? [] : ['--no-open'],
      });
    },
    /**
     * /jobs：查看正在跑的下载任务 + 后台检查任务（歌曲自检 / 专辑核对）。
     *   /jobs             列表（运行中的下载任务 D1/D2… + 后台检查 #1/#2…）
     *   /jobs D1          看某个下载任务的详情（进度 / 当前并发曲目 / 自检 / 输出目录 / 各阶段耗时 / 最近完成 / 失败）
     *   /jobs task_...    也可以直接给完整任务 id（含已完成 / 已取消）
     *   /jobs 1           看某个后台检查任务详情（命令与最近输出）
     *   /jobs 下载 | 检查  只看其中一类
     */
    async jobs(args = []) {
      const now = Date.now();
      const raw = String(args[0] || '').trim();
      const key = raw.replace(/^#/, '').toLowerCase();
      const allTasks = api.tasks.list();
      const activeDl = allTasks.filter((t) => t && t.status === 'running');
      const bgList = [...bgJobs.values()];
      const T = theme.current();
      const R = theme.reset;
      const flower = theme.symbols.flower || '✿';
      const title = (txt, sub) => `${T.fg('accent')}${theme.bold}${flower} ${txt}${R}  ${T.fg('overlay1')}· ${sub}${R}`;

      const showList = (dls, bgs, downloadOnly, bgOnly) => {
        const lines = [];
        const counts = [dls.length ? `下载 ${dls.length} 个运行中` : '', bgs.length ? `检查 ${bgs.length} 个运行中` : ''].filter(Boolean).join(' · ');
        const tips = [];
        if (dls.length) tips.push('/jobs D1 看下载详情');
        if (bgs.length) tips.push(`/jobs ${bgs[0].id} 看检查详情`);
        lines.push(title(downloadOnly ? '下载任务' : bgOnly ? '后台检查任务' : '后台任务', `${counts}${tips.length ? ` · ${tips.join(' · ')}` : ''}`));
        dls.forEach((t, i) => {
          lines.push('');
          lines.push(...downloadProgressCard(t, `D${i + 1}`, now, false));
        });
        bgs.forEach((j) => {
          lines.push('');
          lines.push(...jobProgressCard(j, now, false));
        });
        block(lines);
      };

      // 无参数：列出所有运行中任务（下载 + 后台检查）
      if (!raw) {
        if (!activeDl.length && !bgList.length) {
          const recent = allTasks.slice(-1)[0];
          out.info('当前没有正在运行的任务（/tasks 看全部下载任务与记录 · /songcheck /albumcheck 提交后台检查）'
            + (recent ? ` · 上一个下载任务：${recent.id} [${recent.status}] ${recent.done}/${recent.total} ${recent.label || ''}（/jobs ${recent.id} 看详情）` : ''));
          return;
        }
        showList(activeDl, bgList, false, false);
        return;
      }

      // 分类过滤：只看下载 / 只看后台检查
      if (/^(dl|d|download|下载)$/i.test(key)) {
        if (!activeDl.length) { out.info('当前没有正在运行的下载任务（/tasks 看全部下载任务与记录）'); return; }
        showList(activeDl, [], true, false);
        return;
      }
      if (/^(bg|check|检查)$/i.test(key)) {
        if (!bgList.length) { out.info('当前没有运行中的后台检查任务（/songcheck · /albumcheck 提交）'); return; }
        showList([], bgList, false, true);
        return;
      }

      // 选单个：D1 / task_xxx / 后台 #1
      let dlPick = null;
      let dlId = '';
      let bgPick = null;
      if (/^d\d+$/.test(key)) {
        const idx = Number(key.slice(1));
        if (idx >= 1 && idx <= activeDl.length) { dlPick = activeDl[idx - 1]; dlId = `D${idx}`; }
        else {
          out.warn(`没有 D${idx} 这个运行中的下载任务（运行中：${activeDl.length ? activeDl.map((t, i) => `D${i + 1} ${t.label || t.id}`).join(' · ') : '无'}）`);
          return;
        }
      } else if (allTasks.some((t) => t.id === raw)) {
        dlPick = allTasks.find((t) => t.id === raw);
        const ai = activeDl.findIndex((t) => t.id === dlPick.id);
        dlId = ai >= 0 ? `D${ai + 1}` : dlPick.id.replace(/^task_/, 'task ').slice(0, 18);
      } else if (/^\d+$/.test(key)) {
        const id = Number(key);
        if (!bgJobs.has(id)) {
          const avail = [
            ...activeDl.map((t, i) => `D${i + 1} ${t.label || t.id}`),
            ...bgList.map((j) => `#${j.id} ${j.label}`),
          ];
          out.warn(`没有编号为 #${key} 的后台检查任务（运行中：${avail.length ? avail.join(' · ') : '无'}；下载任务用 /jobs D1 或完整 id）`);
          return;
        }
        bgPick = bgJobs.get(id);
      } else {
        const avail = [
          ...activeDl.map((t, i) => `D${i + 1} ${t.label || t.id}`),
          ...bgList.map((j) => `#${j.id} ${j.label}`),
        ];
        out.warn(`没找到「${raw}」。用法：/jobs（列表）· /jobs D1（下载详情）· /jobs <任务id> · /jobs 1（检查详情）· /jobs 下载|检查`
          + (avail.length ? `；运行中：${avail.join(' · ')}` : ''));
        return;
      }

      if (dlPick) {
        const lines = [title('下载任务', `${dlId} 详情 · ${dlPick.id}`)];
        lines.push('');
        lines.push(...downloadProgressCard(dlPick, dlId, now, true));
        block(lines);
        return;
      }
      if (bgPick) {
        const lines = [title('后台检查任务', `#${bgPick.id} 详情 · 命令与最近输出`)];
        lines.push('');
        lines.push(...jobProgressCard(bgPick, now, true));
        block(lines);
      }
    },
    async search(args, opts) {
      const kw = args.join(' ').trim();
      if (!kw) throw new Error('用法：/s 晴天 周杰伦 [--limit=10] [--page=1] [--type=1]');
      const lim = Number(opts.limit) || 10;
      const { page, offset } = searchPage(opts, lim);
      const r = await api.search(kw, { limit: lim, type: Number(opts.type) || 1, offset });
      const pg = page > 1 ? `第 ${page} 页 · ` : '';
      if (r.songs && r.songs.length) {
        remember({ songs: r.songs }, kw, 'songs');
        printSongs(r.songs, { head: `网易云搜索「${kw}」${pg}${r.songs.length} 首${r.total ? `（共 ${r.total} 条）` : ''}`, ids: !!opts.ids });
      } else if (Array.isArray(r.albums)) {
        remember({ albums: r.albums }, kw, 'albums');
        printAlbums(r.albums, { head: `专辑搜索「${kw}」${pg}${r.albums.length} 张 · /album 编号 打开 · --add 整张入列`, ids: !!opts.ids });
      } else if (Array.isArray(r.playlists)) {
        remember({ playlists: r.playlists }, kw, 'playlists');
        printPlaylists(r.playlists, { head: `歌单搜索「${kw}」${pg}${r.playlists.length} 个 · /pl 编号 打开 · --add 整单入列`, ids: !!opts.ids });
      } else if (Array.isArray(r.artists)) {
        remember({ artists: r.artists }, kw, 'artists');
        printArtists(r.artists, { head: `歌手搜索「${kw}」${pg}${r.artists.length} 位 · /artist 编号 打开`, ids: !!opts.ids });
      } else {
        out.warn('没有结果');
      }
    },

    /** /sa 搜专辑 */
    async searchAlbum(args, opts) {
      const kw = args.join(' ').trim();
      if (!kw) throw new Error('用法：/sa 专辑名 [--limit=10] [--page=1]');
      const lim = Number(opts.limit) || 10;
      const { page, offset } = searchPage(opts, lim);
      const r = await api.search(kw, { limit: lim, type: 10, offset });
      const list = r.albums || [];
      remember({ albums: list }, kw, 'albums');
      if (!list.length) { out.warn(`没搜到专辑「${kw}」`); return; }
      printAlbums(list, { head: `专辑搜索「${kw}」${page > 1 ? `第 ${page} 页 · ` : ''}${list.length} 张 · /album 编号 打开 · --add 整张入列`, ids: !!opts.ids });
    },

    /** /sg 搜歌手 */
    async searchArtist(args, opts) {
      const kw = args.join(' ').trim();
      if (!kw) throw new Error('用法：/sg 歌手名 [--limit=10] [--page=1]');
      const lim = Number(opts.limit) || 10;
      const { page, offset } = searchPage(opts, lim);
      const r = await api.search(kw, { limit: lim, type: 100, offset });
      const list = r.artists || [];
      remember({ artists: list }, kw, 'artists');
      if (!list.length) { out.warn(`没搜到歌手「${kw}」`); return; }
      printArtists(list, { head: `歌手搜索「${kw}」${page > 1 ? `第 ${page} 页 · ` : ''}${list.length} 位 · /artist 编号 打开`, ids: !!opts.ids });
    },

    /** /spl 搜歌单 */
    async searchPlaylist(args, opts) {
      const kw = args.join(' ').trim();
      if (!kw) throw new Error('用法：/spl 歌单名 [--limit=10] [--page=1]');
      const lim = Number(opts.limit) || 10;
      const { page, offset } = searchPage(opts, lim);
      const r = await api.search(kw, { limit: lim, type: 1000, offset });
      const list = r.playlists || [];
      remember({ playlists: list }, kw, 'playlists');
      if (!list.length) { out.warn(`没搜到歌单「${kw}」`); return; }
      printPlaylists(list, { head: `歌单搜索「${kw}」${page > 1 ? `第 ${page} 页 · ` : ''}${list.length} 个 · /pl 编号 打开 · --add 整单入列`, ids: !!opts.ids });
    },

    /** /mypl 我的歌单（需要登录） */
    async myPlaylists(args, opts = {}) {
      const r = await api.myPlaylists();
      const list = r.playlists || [];
      remember({ playlists: list }, '我的歌单', 'playlists');
      if (!list.length) { out.warn('账号下没有歌单（或未登录）'); return; }
      printPlaylists(list, {
        head: `我的歌单 ${list.length} 个${r.more ? '（还有更多）' : ''} · /pl 编号 打开`,
        ids: !!opts.ids,
        hint: opts.add ? '提示：歌单要先用 /pl 编号 打开，再加 --add 入列' : '',
      });
    },

    /** /daily 每日推荐 */
    async daily() {
      const r = await api.dailySongs();
      if (!r.songs || !r.songs.length) { out.warn('每日推荐为空（需要登录）'); return; }
      remember(r, '每日推荐', 'songs');
      printSongs(r.songs, { head: `每日推荐 ${r.songs.length} 首`, hint: '/qa all 全部入列 · /qa 1,3 挑几首' });
    },

    /** /liked 我喜欢的音乐 */
    async liked() {
      const r = await api.likedSongs();
      if (!r.songs || !r.songs.length) { out.warn('我喜欢的音乐为空（需要登录）'); return; }
      remember(r, '我喜欢的音乐', 'songs');
      printSongs(r.songs, { head: `我喜欢的音乐 ${r.total} 首（已加载 ${r.songs.length}）`, hint: '/qa all 全部入列' });
    },

    /** /fm 私人FM推送：默认一键开台；add 再推一批；status 状态；off 关续推 */
    async fm(args, opts = {}) {
      const sub = String(args[0] || '').toLowerCase();
      if (sub === 'off' || sub === 'stop' || sub === '关') {
        await api.fm.stop();
        out.info('私人FM自动续推已关闭（队列不受影响，/fm 可再开）');
        return;
      }
      if (sub === 'status' || sub === 'st' || sub === '状态') {
        const st = await api.fm.status();
        const rows = [section('私人FM续推')];
        rows.push(`  续推状态    ${st.enabled ? '✓ 开启' : '✗ 关闭'}`);
        rows.push(`  队列待播    ${st.upcoming} 首 / 共 ${st.total} 首（剩 ${st.threshold} 首以内自动补）`);
        rows.push(`  累计推送    ${st.totalPushed} 首${st.lastPushAt ? ` · 上次 ${new Date(st.lastPushAt).toLocaleString()}` : ''}`);
        block(rows);
        return;
      }
      if (sub === 'add' || sub === 'push' || sub === '推') {
        const r = await api.fm.push();
        if (!r.added) { out.warn('私人FM没有可推的新歌（拉到的都已在队列里）'); return; }
        remember({ songs: r.songs }, '私人FM', 'songs');
        printSongs(r.songs, { head: `📻 私人FM再推 ${r.added} 首（队列共 ${r.total} 首）`, hint: '正在播的不受影响 · /dl 1,2 下载 · /fm off 关续推' });
        return;
      }
      // 默认：一键开台（入列 + 自动续推 + 立即播；--no-play 只入列不播）
      const r = await api.fm.start({ play: !opts['no-play'] });
      remember({ songs: r.songs }, '私人FM', 'songs');
      printSongs(r.songs, {
        head: `📻 私人FM开台：推 ${r.added} 首入列（队列共 ${r.total} 首）· 自动续推已开启${opts['no-play'] ? '（未起播，/qplay 挑一首播）' : ''}`,
        hint: '队列剩不足 2 首自动补新歌 · /fm add 再推一批 · /fm off 关续推 · /dl 1,2 下载',
      });
    },

    async platform(args, opts) {
      if (args.length < 2) throw new Error('用法：/p qq 晴天 [--limit=10] [--page=1]');
      const source = args[0];
      const kw = args.slice(1).join(' ').trim();
      const page = Math.max(1, Math.floor(Number(opts.page) || 1));
      const r = await api.searchPlatform(source, kw, { limit: Number(opts.limit) || 10, page });
      remember({ songs: r.items }, `${source}:${kw}`);
      printSongs(r.items, { head: `${r.sourceName} 搜索「${kw}」${page > 1 ? `第 ${page} 页 · ` : ''}${r.total} 条`, ids: !!opts.ids });
    },

    async sources() {
      const rows = [section('搜索源')];
      api.sources().forEach((s) => {
        const bad = s.status !== 'ok';
        rows.push(`  ${bad ? '✗' : '✓'} ${pad(s.id, 9)}${s.name}${s.experimental ? '（实验）' : ''}`
          + (bad ? `  ·  冷却 ${s.retryAfterSec}s：${s.reason}` : ''));
      });
      rows.push('  洛雪音源脚本单独看：/lx');
      block(rows);
    },

    /**
     * /lx：洛雪音源脚本状态。
     * 日志里「脚本 X 处于冷却期，跳过」就是这里的状态 —— 冷却中显示剩余秒数与上次失败原因，
     * /lx reset 可立刻清掉，不必干等 2 分钟。
     */
    async lx(args) {
      const sub = String(args[0] || '').toLowerCase();
      if (sub === 'reset' || sub === '清冷却') {
        const r = api.multisource.resetLxCooldown(args[1]);
        if (r.cleared) out.info(`已清掉 ${r.cleared} 个脚本的冷却，下一首会重新尝试`);
        else out.info('当前没有脚本在冷却中');
        return;
      }
      if (sub === 'best' || sub === '评选') {
        // 并发评选开关：开着就先探所有脚本、按当前所选音质取最高档再下载
        const on = !/^(off|0|false|关)$/i.test(String(args[1] || '').trim() || 'on');
        api.config.set({ lxSource: { selectBest: on } });
        out.info(on
          ? '洛雪选源：开（先并发评选所有脚本的最高档，按当前所选音质，再开始下载）'
          : '洛雪选源：关（退回旧行为：按脚本顺序，谁先解出直链就用谁）');
        return;
      }
      const list = await api.multisource.lxStatus();
      if (!list.length) {
        out.warn('没有加载到洛雪音源脚本：把 .js 放进 data/lx-sources/，或在配置 lxSource.paths 里指路径');
        return;
      }
      const sel = api.multisource.lxSelection();
      const mode = sel.selectBest ? `并发评选最高档 · 目标 ${sel.target}（所选 ${sel.quality}）` : '顺序取第一个';
      const rows = [`洛雪音源 ${list.length} 个 · ${mode} · /lx reset [名字] 清冷却 · /lx best off 关评选`];
      for (const it of list) {
        const state = it.cooldownSec
          ? `冷却 ${it.cooldownSec}s`
          : (it.failStreak ? `连续失败 ${it.failStreak}` : '正常');
        rows.push(`  ${it.wy ? '✓' : '·'} ${pad(it.name, 15)}${pad(state, 14)}`
          + (it.wy ? (it.qualities.length ? it.qualities.join('/') : '无音质声明') : '未声明 wy 源')
          + (it.cooldownReason ? `   ${it.cooldownReason}` : ''));
      }
      block(rows);
    },

    /** /bfav B 站收藏夹：不带参数列收藏夹，带编号/ID 看内容 */
    async bfav(args, opts) {
      const ref = String(args[0] || '').trim();
      if (!ref) {
        const folders = await api.bili.favFolders();
        state.lists.folders = folders;
        state.lastKind = 'folders';
        state.lastLabel = 'B站收藏夹';
        if (!folders.length) { out.warn('这个 B 站账号没有收藏夹'); return; }
        printBiliFolders(folders, { head: `B 站收藏夹 ${folders.length} 个 · /bfav 编号 打开 · --add 整夹入列`, ids: !!opts.ids });
        return;
      }
      const mediaId = resolveRef(ref, 'folders');
      const pn = Math.max(1, Number(opts.page) || 1);
      const first = await api.bili.favList(mediaId, pn, 20);
      const title = (first.info && first.info.title) || String(mediaId);
      const wantAll = !!opts.all || !!opts.add || !!opts.play;
      const raw = wantAll
        ? await loadBiliFavs(mediaId, title, pn === 1 ? first : null)
        : (first.items || []).map((x) => ({ ...x, favName: title }));
      const songs = raw.map((x) => api.biliSong(x));
      state.lists.songs = songs;
      state.lastKind = 'songs';
      state.lastLabel = `B站:${title}`;
      if (!wantAll) {
        printSongs(songs, {
          head: `B 站收藏夹《${title}》第 ${pn} 页 · ${songs.length} 个视频`,
          hint: first.hasMore ? `还有更多：/bfav ${ref} --page=${pn + 1}（整夹入列用 --add）` : '',
        });
      } else {
        // 整夹动辄几百个，不逐条刷屏；挑歌可以再 /bfav 编号 --page=n 看分页
        block([
          `B 站收藏夹《${title}》已拉全 ${songs.length} 个视频`,
          ...songs.slice(0, 3).map((s, i) => `  ${i + 1}. ${s.name} — ${s.artistText} ${fmtDur(s.duration)}`),
          songs.length > 3 ? `  …其余 ${songs.length - 3} 个已进最近列表（/qa 可挑选）` : '',
        ].filter(Boolean));
      }
      await maybeQueue(songs, opts, `B站收藏夹《${title}》`);
    },

    /** /bs 搜 B 站视频 */
    async bsearch(args, opts) {
      const kw = args.join(' ').trim();
      if (!kw) throw new Error('用法：/bs 关键词 [--page=1]');
      const page = Math.max(1, Number(opts.page) || 1);
      const items = await api.bili.searchVideos(kw, page);
      const songs = items.map((x) => api.biliSong(x));
      state.lists.songs = songs;
      state.lastKind = 'songs';
      state.lastLabel = `B站搜索:${kw}`;
      if (!songs.length) { out.warn(`B 站没搜到「${kw}」`); return; }
      printSongs(songs, { head: `B 站搜索「${kw}」第 ${page} 页 · ${songs.length} 个视频` });
    },

    // ---------- 打开专辑 / 歌单 / 歌手 ----------
    async album(args, opts) {
      if (!args[0]) {
        const n = (state.lists.albums || []).length;
        throw new Error('用法：/album <编号|专辑id> [--add] [--play] [--dl]'
          + (n ? `；最近搜到 ${n} 张，直接用编号：/album 1` : '；先 /sa 专辑名 搜一张'));
      }
      const id = resolveRef(args[0], 'albums');
      const d = await api.album(id);
      remember(d, `专辑《${d.album.name}》`, 'songs');
      // 整专辑上下文：之后 /dl all 会顺带抓动态封面
      state.fromAlbum = true;
      printSongs(d.songs, {
        head: `专辑：${d.album.name} — ${d.album.artist} · ${d.songs.length} 首 · id=${d.album.id}`,
        ids: !!opts.ids,
      });
      // --dl：整张直接下（专辑名作子目录），动态封面按整专辑策略抓
      if (opts.dl && d.songs.length) {
        watchTasks();
        const subDir = opts.sub || d.album.name;
        const task = await api.download(d.songs, {
          quality: opts.quality,
          source: opts.source,
          subDir,
          force: !!opts.force,
          album: true,
          wait: false,
          label: `专辑《${d.album.name}》`,
        });
        if (!task.total) {
          out.warn(`专辑《${d.album.name}》的 ${d.songs.length} 首都在库里了，没有创建下载（要重下请加 --force）`);
        } else {
          out.info(`已创建任务 ${task.id}：${task.total} 首 → ${subDir}/`
            + `${task.skipped && task.skipped.length ? `（跳过 ${task.skipped.length} 首已下载）` : ''}`
            + ' · 会顺带抓动态封面');
        }
      }
      await maybeQueue(d.songs, opts, `专辑《${d.album.name}》`);
    },

    async playlist(args, opts) {
      if (!args[0]) {
        const n = (state.lists.playlists || []).length;
        throw new Error('用法：/playlist <编号|歌单id> [--add] [--play]'
          + (n ? `；最近搜到 ${n} 个，直接用编号：/pl 1` : '；先 /spl 歌单名 搜一个'));
      }
      const id = resolveRef(args[0], 'playlists');
      const d = await api.playlist(id);
      remember(d, `playlist:${id}`, 'songs');
      const name = d.playlist ? d.playlist.name : id;
      printSongs(d.songs, {
        head: `歌单：${name} · ${d.songs.length} 首 · id=${d.playlist ? d.playlist.id : id}`,
        ids: !!opts.ids,
      });
      await maybeQueue(d.songs, opts, `歌单《${name}》`);
    },

    /** 歌手页：热门歌曲进「歌曲列表」，专辑进「专辑列表」 */
    async artist(args, opts) {
      if (!args[0]) {
        const n = (state.lists.artists || []).length;
        throw new Error('用法：/artist <编号|歌手id> [--add] [--play]'
          + (n ? `；最近搜到 ${n} 位，直接用编号：/artist 1` : '；先 /sg 歌手名 搜一位'));
      }
      const id = resolveRef(args[0], 'artists');
      const top = await api.artistTop(id, 30);
      let albums = [];
      let name = '';
      try {
        const ar = await api.artistAlbums(id, 50);
        albums = ar.albums || [];
        name = (ar.artist && ar.artist.name) || '';
      } catch (e) { /* 专辑拉不到不影响热门歌 */ }
      remember(top, `artist:${name || id}`, 'songs');
      state.lists.albums = albums;
      printSongs(top.songs, {
        head: `歌手：${name || id} · 热门 ${top.songs.length} 首${albums.length ? ` · 专辑 ${albums.length} 张` : ''}`,
        ids: !!opts.ids,
      });
      if (albums.length) {
        printAlbums(albums.slice(0, 20), {
          head: `专辑 ${albums.length} 张${albums.length > 20 ? '（只列前 20）' : ''} · /album 编号 打开`,
          ids: !!opts.ids,
        });
      }
      await maybeQueue(top.songs, opts, `歌手 ${name || id} 热门`);
    },

    async url(args, opts) {
      if (!args.length) throw new Error('用法：/url 1 [--quality=lossless] [--source=kuwo]');
      normalizeQuality(opts);
      const songs = songsFromLast(args);
      for (const s of songs) {
        const r = await api.getUrl(s, { quality: opts.quality, source: opts.source });
        out.info(`${s.name} → [${r.source} ${r.level}] ${r.url}`);
      }
    },

    // ---------- 下载 ----------
    async download(args, opts) {
      if (!args.length) throw new Error('用法：/dl 1,2 或 /dl last 5 [--quality=] [--source=] [--sub=] [--cover|--no-cover] [--no-verify]');
      normalizeQuality(opts);
      watchTasks();
      const songs = songsFromLast(args);
      // 专辑上下文（/album 1 之后直接 /dl all）默认按整专辑处理：会顺带抓动态封面。
      // --cover / --no-cover 可以强开/强关。
      const albumTask = opts.cover === true || (state.fromAlbum && opts['no-cover'] !== true);
      const task = await api.download(songs, {
        quality: opts.quality,
        source: opts.source,
        subDir: opts.sub || '',
        force: !!opts.force,
        album: albumTask,
        cover: opts['no-cover'] === true ? false : undefined,
        // 下载后自检：默认按配置（songSync.auto），--no-verify 只关这一次
        verify: opts['no-verify'] === true ? false : undefined,
        wait: false,
        label: opts.label ? `CLI：${String(opts.label)}` : `CLI：${state.lastLabel || '下载'}`,
      });
      // 一首都不用下时别说「已创建任务 0 首」：看起来像建了个空任务，其实什么都没发生
      if (!task.total) {
        out.warn(`这 ${songs.length} 首都已经在库里了，没有创建下载（要重下请加 --force）`);
        return;
      }
      out.info(`已创建任务 ${task.id}：${task.total} 首${task.skipped && task.skipped.length ? `，跳过 ${task.skipped.length} 首已下载` : ''}`
        + (albumTask && opts['no-cover'] !== true ? ' · 整专辑，会顺带抓动态封面' : ''));
    },

    async lyric(args, opts = {}) {
      if (!args.length) throw new Error('用法：/lyric 1 [--lines=12] [--offset=±毫秒] [--trans] [--raw]');
      const songs = songsFromLast(args);
      const wantN = opts.lines !== undefined ? Math.max(0, Math.floor(Number(opts.lines) || 0)) : 12;
      const offsetMs = Number(opts.offset) || 0;
      for (const s of songs) {
        const l = await api.getLyric(s.id, { offsetMs });
        const body = (l && l.lrc) || '';
        if (!body.trim()) { out.warn(`${s.name} 没有歌词`); continue; }
        const all = body.split('\n');
        const head = `${s.name} 歌词（${all.length} 行${offsetMs ? ` · 偏移 ${offsetMs > 0 ? '+' : ''}${offsetMs}ms` : ''}`
          + `${l.lyricist || l.composer ? ` · ${l.lyricist || '?'} 词 / ${l.composer || '?'} 曲` : ''}）：`;
        out.info(head);
        const show = wantN === 0 ? all : all.slice(0, wantN);
        show.forEach((line) => out.info(`  ${line}`));
        if (wantN > 0 && all.length > wantN) out.info(`  …还有 ${all.length - wantN} 行（--lines=0 看全部）`);
        if (opts.trans || opts.raw) {
          const trans = String((l && l.translated) || '').trim();
          if (!trans) out.info('  （这首歌没有翻译歌词）');
          else {
            const tlines = trans.split('\n');
            out.info('  翻译歌词：');
            (wantN === 0 ? tlines : tlines.slice(0, Math.max(wantN, 12))).forEach((line) => out.info(`    ${line}`));
          }
        }
      }
    },

    // ---------- 播放列表（队列） ----------
    async queue(args, opts) {
      const snap = api.queue.snapshot();
      if (!snap.total) {
        out.info('播放列表是空的。加入方式：');
        out.info('  /qa 1,3            把「最近歌曲列表」的第 1、3 首加入（/qa all 全加）');
        out.info('  /album 1 --add     整张专辑加入（/pl 1 --add 整个歌单；加 --play 立即播）');
        out.info('  /mypl  → /pl 1 --add   我的歌单也一样');
        return;
      }
      const cur = snap.index;
      const totalMs = snap.items.reduce((n, it) => n + (Number(it.song.duration) || 0), 0);
      let from = 0;
      let to = snap.total;
      // 显示窗口：默认当前附近 21 首；--all 全部；--from=N 起点；--limit=N 条数
      // （--from 单独用 = 从该编号看到队尾；--limit 单独用 = 以当前曲目为中心取 N 首）
      if (opts.all !== true) {
        const hasFrom = opts.from !== undefined;
        const hasLimit = opts.limit !== undefined && Number(opts.limit) > 0;
        if (hasFrom) {
          from = Math.max(0, Math.min(snap.total - 1, Math.floor(Number(opts.from)) - 1));
          to = hasLimit ? Math.min(snap.total, from + Math.max(1, Math.floor(Number(opts.limit)))) : snap.total;
        } else if (hasLimit) {
          const n = Math.min(snap.total, Math.max(1, Math.floor(Number(opts.limit))));
          const center = cur >= 0 ? cur : 0;
          from = Math.max(0, center - Math.floor((n - 1) / 2));
          to = Math.min(snap.total, from + n);
          from = Math.max(0, to - n);
        } else if (snap.total > 21) {
          const center = cur >= 0 ? cur : 0;
          from = Math.max(0, center - 10);
          to = Math.min(snap.total, center + 11);
        }
      }
      // 整块一条：21 行逐个打印会把面板刷掉一屏（和列表打印同样的道理）
      const rows = [`播放列表：${snap.total} 首 · ${snap.modeText}${snap.loop ? ' · 循环' : ' · 播完停'} · 共 ${fmtDur(totalMs)}`
        + (from > 0 || to < snap.total ? ` · 当前显示 ${from + 1}–${to}` : '')];
      if (from > 0) rows.push(`  … 前面还有 ${from} 首（/q --all 看全部 · /q --from=${from} 看这里）`);
      const lines = [];
      for (let i = from; i < to; i++) {
        const it = snap.items[i];
        lines.push([
          `${i === cur ? '▶' : ' '} ${String(i + 1).padStart(2, ' ')}. ${it.song.name}${it.song.artistText ? ` — ${it.song.artistText}` : ''}`,
          fmtDur(it.song.duration),
        ]);
      }
      rows.push(...alignRows(lines));
      if (to < snap.total) rows.push(`  … 后面还有 ${snap.total - to} 首（/q --all 看全部 · /q --from=${to + 1} 看后面）`);
      rows.push('操作：/qadd · /qrm 编号 · /qclear · /qmode shuffle · /next · /prev · /qplay 编号 · /q --from=N --limit=M');
      block(rows);
    },

    /** /qadd 把最近列表加入队列；--play 立即播新加的第一首 */
    async qadd(args, opts) {
      if (!state.lists.songs.length) {
        throw new Error('当前没有歌曲列表：先 /s 搜索，或 /album 1 / /pl 1 打开专辑/歌单（可加 --add 直接入列）');
      }
      const songs = songsFromLast(args.length ? args : ['all']);
      const r = api.queue.add(songs, { dedupe: !!opts.dedupe, at: opts.next ? 'next' : 'end' });
      out.info(`加入播放列表：+${r.added} 首${r.skipped ? `（跳过重复 ${r.skipped}）` : ''} → 共 ${r.total} 首`);
      if (opts.play && r.added) {
        const start = r.at != null ? r.at : Math.max(0, r.total - r.added);
        const p = await api.queue.play(start);
        out.info(`开始播放 [${p.index + 1}/${p.total}]：${p.song.name}`);
      }
    },

    async qrm(args) {
      if (!args.length) throw new Error('用法：/qrm 3 或 /qrm 1,5（编号看 /q）');
      const snap = api.queue.snapshot();
      const idx = [];
      for (const a of args) {
        for (const p of String(a).split(',')) {
          const n = Number(p);
          if (!Number.isInteger(n) || n < 1 || n > snap.total) {
            throw new Error(`编号 ${p} 无效（队列共 ${snap.total} 首）`);
          }
          idx.push(n - 1);
        }
      }
      // 从后往前删：前面的删掉会让后面的编号错位
      [...new Set(idx)].sort((a, b) => b - a).forEach((i) => {
        const s = api.queue.snapshot().items[i];
        api.queue.removeAt(i);
        out.info(`已移除：${s ? s.song.name : i + 1}`);
      });
      out.info(`队列剩余 ${api.queue.snapshot().total} 首`);
    },

    async qclear(args) {
      const n = api.queue.snapshot().total;
      const stop = args.includes('--stop') || args.includes('stop');
      if (!n) { out.warn('播放列表本来就是空的'); return; }
      api.queue.clear({ stop });
      out.info(`已清空播放列表（${n} 首）${stop ? '，并停止播放' : '，当前播放不受影响'}`);
    },

    async qmode(args) {
      if (!args.length) {
        const q = api.queue.now();
        out.info(`当前播放模式：${q.modeText}（${q.mode}）· 队列 ${q.total} 首`);
        out.info('切换：/qmode seq（顺序） · /qmode rev（倒序） · /qmode shuffle（随机）');
        return;
      }
      const r = api.queue.setMode(args[0]);
      out.info(`播放模式 → ${r.text}`);
    },

    async loop(args) {
      if (!args.length) {
        out.info(`循环：${api.queue.snapshot().loop ? '开' : '关'}（/loop on|off）`);
        return;
      }
      // 以前「不是 off 就当 on」：打错一个字（/loop of）会把循环悄悄打开，
      // 而且没有任何提示 —— 这类静默改状态最难查，所以只认明确写出来的值
      const raw = String(args[0]).trim().toLowerCase();
      let on;
      if (['on', '1', 'true', 'yes', '开'].includes(raw)) on = true;
      else if (['off', '0', 'false', 'no', '关'].includes(raw)) on = false;
      else throw new Error(`用法：/loop on|off（收到的是「${args[0]}」）`);
      api.queue.setLoop(on);
      out.info(`循环 → ${on ? '开（播到队尾回到第一首）' : '关（播到队尾停止）'}`);
    },

    async qplay(args) {
      const snap = api.queue.snapshot();
      if (!snap.total) throw new Error('播放列表是空的：/qa 或 /album 1 --add');
      let at;
      if (args.length) {
        const n = Number(args[0]);
        // 越界时 queue.play 会夹到最后一首 —— 对用户来说就是「点了 999 播了另一首」，
        // 所以这里先挡掉，宁可报错也别默默换歌
        if (!Number.isInteger(n) || String(args[0]).trim() === '') {
          throw new Error(`编号看不懂：${args[0]}（用法：/qplay 1~${snap.total}，要整数）`);
        }
        const i = n;
        if (i < 1 || i > snap.total) throw new Error(`编号超出范围：${i}（当前共 ${snap.total} 首，编号看 /q）`);
        at = i - 1;
      } else {
        at = snap.index >= 0 ? snap.index : 0;
      }
      const r = await api.queue.play(at);
      out.info(`播放 [${r.index + 1}/${r.total}]：${r.song.name} — ${r.song.artistText || ''} · ${api.queue.now().modeText}`);
    },

    async next() {
      if (!api.queue.snapshot().total) throw new Error('播放列表是空的：/qa 或 /album 1 --add');
      const r = await api.queue.next();
      if (!r.ok) { out.warn(edgeHint(1)); return; }
      out.info(`下一首 [${r.index + 1}/${r.total}]：${r.song.name} — ${r.song.artistText || ''}`);
    },

    async prev() {
      if (!api.queue.snapshot().total) throw new Error('播放列表是空的：/qa 或 /album 1 --add');
      const r = await api.queue.prev();
      if (!r.ok) { out.warn(edgeHint(-1)); return; }
      out.info(`上一首 [${r.index + 1}/${r.total}]：${r.song.name} — ${r.song.artistText || ''}`);
    },

    // ---------- 试听缓存 ----------
    async cache(args) {
      const sub = String(args[0] || '').toLowerCase();
      if (sub === 'clear' || sub === '清空') {
        const r = api.audioCache.clear();
        out.info(`已清空试听缓存：${r.removed} 个文件，释放 ${fmtSize(r.freed)}`);
        return;
      }
      if (sub === 'prune' || sub === '清理') {
        const r = api.audioCache.prune({});
        out.info(r.removed ? `已淘汰 ${r.removed} 个文件，释放 ${fmtSize(r.freed)}` : '缓存未超上限，无需淘汰');
        return;
      }
      if (sub === 'on' || sub === 'off') {
        api.config.set({ cache: { audio: sub === 'on' } });
        out.info(`试听缓存 → ${sub === 'on' ? '开' : '关'}（下一次起播生效）`);
        return;
      }
      if (sub === 'rm' || sub === 'remove') {
        if (!args[1]) throw new Error('用法：/cache rm 编号（最近歌曲列表里的编号）');
        const song = songsFromLast([args[1]])[0];
        const r = api.audioCache.remove(song);
        out.info(`已删除《${song.name}》的缓存：${r.removed} 个文件`);
        return;
      }
      // 不认识的子命令：以前会直接掉到「状态卡片」，看起来像命令生效了
      if (sub) out.warn(`没有这个子命令：${args[0]}（可用：on | off | clear | prune | rm N；不带参数＝看状态）`);
      const st = api.audioCache.stats();
      const rows = [section('试听缓存')];
      const kv = (k, v, extra) => rows.push(`  ${pad(k, 11)}${v}${extra ? `   ${extra}` : ''}`);
      kv('状态', st.enabled ? '开启' : '关闭', '/cache on|off');
      kv('目录', st.dir);
      kv('占用', `${st.count} 个文件 · ${st.human} / ${st.maxHuman}`, `涉及 ${st.songs} 首歌`);
      kv('首数上限', `${st.songs} / ${st.maxSongs} 首`, '超出按最久未用淘汰');
      const byLevel = Object.entries(st.byLevel).map(([k, v]) => `${k} ${v.count}`).join(' · ');
      kv('音质分布', byLevel || '—');
      kv('本次运行', `命中 ${st.counters.hits} · 写入 ${st.counters.writes}（${fmtSize(st.counters.bytes)}）`, `失败 ${st.counters.failures}`);
      block(rows);
    },

    // ---------- 动态封面（Apple Music 动态专辑图 / Spotify Canvas） ----------
    async cover(args, opts) {
      const dc = api.dynamicCover;
      let sub = String(args[0] || '').toLowerCase();
      // /cover canvas … 是 /cover amll canvas … 的快捷写法（Spotify Canvas 全屏舞台）
      if (sub === 'canvas' || sub === 'spotifycanvas' || sub === '舞台') {
        args = ['amll', 'canvas', ...args.slice(1)];
        sub = 'amll';
      }
      const cur = () => (api.config.get().dynamicCover || {});

      // 状态卡（不带参数）
      if (!sub || sub === 'status' || sub === '状态') {
        const st = dc.stats();
        const c = cur();
        const rows = [section('动态封面')];
        const kv = (k, v, extra) => rows.push(`  ${pad(k, 10)}${v}${extra ? `   ${extra}` : ''}`);
        kv('自动抓', c.enabled ? '开（下载完成后自动补）' : '关', '/cover on|off');
        kv('整专辑', c.autoAlbum === false ? '关（按上面的开关）' : '开（专辑下载自动补，不受上面开关限制）');
        kv('来源', `${c.provider || 'auto'}`, 'auto = spotify → apple → local');
        kv('凭证', `Spotify ${st.hasSpotify ? '已配 sp_dc' : '—'}`
          + `${st.spotifyToken ? `（token 剩 ${Math.round(st.spotifyTokenLeft / 60000)} 分钟）` : ''}`
          + ` · Apple ${st.hasApple ? '已配 token' : '—'}`,
        '/cover spotify <sp_dc> · /cover spotify-token · /cover apple <token>');
        kv('画质', `${st.size}px · ${st.quality === 'std' ? '标准（crf 24，快）' : '高（crf 20，默认）'}`, '/cover quality high|std');
        kv('两版', st.both ? `开（主文件用 ${st.prefer}）` : '关（只抓一版）', '/cover both on|off · /cover prefer apple|spotify');
        kv('去重', st.dedupe ? '开（同封面只占一份磁盘）' : '关（每首各存一份）', '/cover dedupe on|off');
        kv('插件镜像', c.amllMirror === false ? '关（插件走 HTTP 流）' : '开（%APPDATA% 存一份）', '/cover mirror on|off');
        const am = dc.amllSettings();
        kv('AMLL 版本', { both: 'both（Apple 大封面 + Spotify 全屏）', apple: '仅 apple（不放 Spotify）', spotify: '仅 spotify（视频直接当大封面）' }[am.mode],
          '/cover amll mode apple|spotify|both');
        kv('Canvas', `${am.canvas ? '开' : '关'}${am.canvas ? ` · 每首最多 ${am.canvasTimes} 场 · 每场 ${am.canvasRepeats} 遍`
          + ` · ${am.canvasEverySec > 0 ? `每 ${am.canvasEverySec} 秒一场` : '整首随机'} · 上限 ${am.canvasMaxSec}s` : ''}`,
        '/cover amll canvas on|off · times|every|repeats');
        kv('试听抓', st.previewFetch ? '开（试听时后台补一份）' : '关', '/cover preview on|off');
        if (c.proxy) kv('代理', c.proxy, '抓取走这个代理');
        const sizeNote = st.saved > 0
          ? `${fmtSize(st.realBytes)} 实占 · 已省 ${fmtSize(st.saved)}`
          : fmtSize(st.realBytes || st.bytes);
        kv('已抓', `库里 ${st.library} 首 · 试听缓存 ${st.cached} 个`, sizeNote);
        if (st.shared || st.frames) kv('缓存件', `共享视频 ${st.shared} 个 · 首帧图 ${st.frames} 个`, '删掉会自动重建');
        kv('目录', st.dir);
        rows.push(`  ${section('用法')}`);
        rows.push('    /cover login spotify|apple   开浏览器登录，自动抓凭证（只需登录这一步）');
        rows.push('    /cover spotify-token         从浏览器抓 Spotify 短效 token（换 token 的接口已封，只能这么拿）');
        rows.push('    /cover 3 | last 5 | all       抓最近列表的这几首');
        rows.push('    /cover album D:\\Music\\专辑名  给已有专辑目录补（默认含子文件夹）');
        rows.push('    /cover url 3 https://…        用现成链接抓（任何工具扒下来的都行）');
        rows.push('    /cover pick apple|spotify     切当前试听那首的两版（AMLL 和主文件一起换）');
        rows.push('    /cover mirror on|off          是否镜像一份到 %APPDATA% 给 AMLL 插件直接读（默认开）');
        rows.push('    /cover amll [mode|canvas|every|times|repeats|max|hide|lyric|reset]  AMLL 插件：显示哪版 / Spotify 频率 / 重复次数（/cover amll 看状态）');
        rows.push('    /cover rm 3                   删掉这首歌的动态封面');
        block(rows);
        return;
      }

      // /cover both on|off —— 一次抓两版（apple + spotify 并存，主文件指 prefer 那版）
      if (sub === 'both' || sub === '两版') {
        const v = String(args[1] || '').toLowerCase();
        if (!/^(on|off|1|0|true|false|开|关)$/.test(v)) throw new Error('用法：/cover both on|off');
        const on = /^(on|1|true|开)$/.test(v);
        api.config.set({ dynamicCover: { both: on } });
        out.info(`动态封面两版并存 → ${on ? '开' : '关'}`
          + (on ? '（抓下来是 <同名>.cover.apple.mp4 + .cover.spotify.mp4，目录里会生成「切换动态封面.cmd」）' : ''));
        return;
      }
      // /cover prefer apple|spotify —— 两版都在时主文件用哪版
      if (sub === 'prefer' || sub === '默认版') {
        const v = String(args[1] || '').toLowerCase();
        if (!/^(apple|spotify)$/.test(v)) throw new Error('用法：/cover prefer apple|spotify');
        api.config.set({ dynamicCover: { prefer: v } });
        out.info(`两版并存时主文件用 → ${v}`);
        return;
      }
      // /cover quality high|std —— 转码档位（high 更清楚，std 更快）
      if (sub === 'quality' || sub === '画质') {
        const v = String(args[1] || '').toLowerCase();
        if (!/^(high|std)$/.test(v)) throw new Error('用法：/cover quality high|std（high = crf 20 更清楚，std = crf 24 更快）');
        api.config.set({ dynamicCover: { quality: v } });
        out.info(`动态封面画质 → ${v === 'std' ? '标准（crf 24 / veryfast）' : '高（crf 20 / medium）'}`
          + '（只影响之后抓的，已有文件要 /cover album … --force 重抓）');
        return;
      }
      // /cover dedupe on|off —— 同封面只占一份磁盘
      if (sub === 'dedupe' || sub === '去重') {
        const v = String(args[1] || '').toLowerCase();
        if (!/^(on|off|1|0|true|false|开|关)$/.test(v)) throw new Error('用法：/cover dedupe on|off');
        const on = /^(on|1|true|开)$/.test(v);
        api.config.set({ dynamicCover: { dedupe: on } });
        out.info(`同封面去重 → ${on ? '开（内容 sha1 相同就做硬链接，一张专辑只占一份）' : '关（每首各存一份）'}`);
        return;
      }
      // /cover preview on|off —— 试听时后台抓一份
      if (sub === 'preview' || sub === '试听') {
        const v = String(args[1] || '').toLowerCase();
        if (!/^(on|off|1|0|true|false|开|关)$/.test(v)) throw new Error('用法：/cover preview on|off');
        const on = /^(on|1|true|开)$/.test(v);
        api.config.set({ dynamicCover: { previewFetch: on } });
        out.info(`试听时后台抓动态封面 → ${on ? '开（AMLL 能拿到首帧，SPW 也能直接放）' : '关'}`);
        return;
      }
      // /cover amll ... —— AMLL 插件行为：显示哪版（apple/spotify/both）、Canvas 开关、出现频率、重复次数
      if (sub === 'amll') {
        const normMode = (v) => {
          const s = String(v || '').trim().toLowerCase().replace(/^only\s*/, '').replace(/^仅/, '');
          if (s === 'both' || s === 'mix' || s === '混搭' || s === 'all') return 'both';
          if (s === 'apple' || s === '苹果') return 'apple';
          if (s === 'spotify') return 'spotify';
          return '';
        };
        const saveAmll = (patch) => api.config.set({ dynamicCover: { amll: patch } });
        const modeName = (m) => ({
          both: 'both（Apple 大封面 + Spotify 全屏 Canvas）',
          apple: 'apple（只用 Apple 版，不放 Spotify）',
          spotify: 'spotify（Spotify 视频直接当大封面）',
        }[m] || m);
        const statusAmll = () => {
          const s = dc.amllSettings();
          const rows = [section('AMLL 动态封面')];
          const kv = (k, v, extra) => rows.push(`  ${pad(k, 8)}${v}${extra ? `   ${extra}` : ''}`);
          kv('版本', modeName(s.mode), '/cover amll mode apple|spotify|both');
          kv('Canvas', s.canvas ? '开（Spotify 全屏舞台）' : '关（不放 Spotify 全屏）', '/cover amll canvas on|off');
          kv('频率', s.canvasEverySec > 0 ? `每 ${s.canvasEverySec} 秒一场（首场随机）` : '整首随机（12%~85%）', '/cover amll every N（0=随机）');
          kv('次数', `每首最多 ${s.canvasTimes} 场 · 每场重复播放 ${s.canvasRepeats} 遍`, '/cover amll times N · /cover amll repeats N');
          kv('上限', `单场最多 ${s.canvasMaxSec} 秒（重复多遍时自动放宽到够播完）`, '/cover amll max N');
          kv('行为', `放 Canvas 时藏封面 ${s.canvasHideCover ? '开' : '关'} · 只在歌词页 ${s.canvasOnlyLyric ? '开' : '关'}`, '/cover amll hide on|off · /cover amll lyric on|off');
          kv('生效', 'AMLL 插件每 4 秒从 /api/cover-amll 取；插件设置页同名项改的也是这一份');
          rows.push('    /cover amll reset              恢复默认（both · Canvas 开 · 整首随机 · 每首 2 场 · 每场 1 遍 · 20 秒）');
          block(rows);
        };

        const key = String(args[1] || '').trim().toLowerCase();
        if (!key || key === 'status' || key === '状态') { statusAmll(); return; }

        // 直接 /cover amll apple|spotify|both
        const directMode = normMode(key);
        if (directMode) {
          saveAmll({ mode: directMode });
          out.info(`AMLL 动态封面版本 → ${modeName(directMode)}（插件 ~4 秒内切；正在放的 Canvas 计划会按新版本重排）`);
          return;
        }

        if (key === 'reset' || key === '重置' || key === '默认') {
          saveAmll({
            mode: 'both', canvas: true, canvasEverySec: 0, canvasTimes: 2,
            canvasRepeats: 1, canvasMaxSec: 20, canvasHideCover: true, canvasOnlyLyric: false,
          });
          out.info('AMLL 动态封面设置 → 已恢复默认（both · Canvas 开 · 整首随机 · 每首最多 2 场 · 每场 1 遍 · 单场 20 秒）');
          return;
        }

        if (key === 'mode' || key === 'version' || key === '版本' || key === 'only' || key === '仅') {
          const m = normMode(args[2]);
          if (!m) throw new Error('用法：/cover amll mode apple|spotify|both（spotify = Spotify 视频直接当大封面，both = Apple 封面 + Spotify 全屏）');
          saveAmll({ mode: m });
          out.info(`AMLL 动态封面版本 → ${modeName(m)}`);
          return;
        }

        const boolArg = (label) => {
          const v = String(args[2] || '').toLowerCase();
          if (/^(on|1|true|开)$/.test(v)) return true;
          if (/^(off|0|false|关)$/.test(v)) return false;
          throw new Error(`用法：/cover amll ${label} on|off`);
        };

        if (key === 'canvas' || key === 'on' || key === 'off' || key === 'onoff' || key === '舞台') {
          // /cover amll on|off 直接当 Canvas 开关
          const on = key === 'on' ? true : key === 'off' ? false : boolArg('canvas');
          saveAmll({ canvas: on });
          out.info(`Spotify Canvas 全屏舞台 → ${on
            ? '开（有 spotify 版的歌偶尔全屏出现；频率/次数按 every/times）'
            : '关（只在 AMLL 显示动态封面，不铺全屏）'}`);
          return;
        }

        if (key === 'hide' || key === 'coverhide' || key === '藏封面') {
          const on = boolArg('hide');
          saveAmll({ canvasHideCover: on });
          out.info(`Canvas 播放时藏起大封面 → ${on ? '开（只留歌名/歌手）' : '关（大封面继续显示）'}`);
          return;
        }
        if (key === 'lyric' || key === 'onlylyric' || key === '歌词页') {
          const on = boolArg('lyric');
          saveAmll({ canvasOnlyLyric: on });
          out.info(`只在歌词页放 Canvas → ${on ? '开' : '关（主界面也会出现）'}`);
          return;
        }

        if (key === 'every' || key === 'interval' || key === 'freqsec' || key === '间隔') {
          const raw = String(args[2] || '').trim();
          const n = Number(raw);
          if (!/^\d+$/.test(raw) || n < 0 || n > 600) {
            throw new Error('用法：/cover amll every 0~600（秒；0 = 整首随机，>0 = 每隔 N 秒一场）');
          }
          saveAmll({ canvasEverySec: n });
          const cur = dc.amllSettings();
          out.info(n > 0
            ? `Spotify Canvas 出现频率 → 每 ${n} 秒一场（每首最多 ${cur.canvasTimes} 场，可用 /cover amll times N 调大；every 0 = 整首随机）`
            : 'Spotify Canvas 出现频率 → 整首随机（12%~85%）');
          return;
        }

        if (key === 'times' || key === 'freq' || key === 'frequency' || key === '次数' || key === '频率') {
          const raw = String(args[2] || '').trim();
          const n = Number(raw);
          if (!/^\d+$/.test(raw) || n < 1 || n > 20) {
            throw new Error('用法：/cover amll times 1~20（每首最多几场 Spotify Canvas）');
          }
          saveAmll({ canvasTimes: n });
          const cur = dc.amllSettings();
          out.info(`Spotify Canvas 每首最多场次 → ${n} 场`
            + (cur.canvasEverySec > 0 ? `（当前每隔 ${cur.canvasEverySec} 秒一场）` : '（整首随机抽点）'));
          return;
        }

        if (key === 'repeats' || key === 'repeat' || key === '重复') {
          const raw = String(args[2] || '').trim();
          const n = Number(raw);
          if (!/^\d+$/.test(raw) || n < 1 || n > 10) {
            throw new Error('用法：/cover amll repeats 1~10（每场连续重复播放几遍；1 = 播一遍就退）');
          }
          saveAmll({ canvasRepeats: n });
          out.info(`Spotify Canvas 每场重复播放 → ${n} 遍${n > 1 ? '（单场上限自动放宽到够播完 N 遍）' : ''}`);
          return;
        }

        if (key === 'max' || key === 'maxsec' || key === '上限') {
          const raw = String(args[2] || '').trim();
          const n = Number(raw);
          if (!/^\d+$/.test(raw) || n < 4 || n > 180) {
            throw new Error('用法：/cover amll max 4~180（单场最多停留秒数）');
          }
          saveAmll({ canvasMaxSec: n });
          out.info(`Spotify Canvas 单场停留上限 → ${n} 秒`);
          return;
        }

        throw new Error(`不认识的 /cover amll 子命令「${key}」：用 /cover amll 看用法（mode / canvas / every / times / repeats / max / hide / lyric / reset）`);
      }
      // /cover mirror on|off —— 是否额外镜像一份到 %APPDATA%（给 AMLL 插件直接读本地文件）
      if (sub === 'mirror' || sub === '镜像') {
        const v = String(args[1] || '').toLowerCase();
        if (!/^(on|off|1|0|true|false|开|关)$/.test(v)) throw new Error('用法：/cover mirror on|off');
        const on = /^(on|1|true|开)$/.test(v);
        api.config.set({ dynamicCover: { amllMirror: on } });
        out.info(`AMLL 插件镜像 → ${on ? '开（%APPDATA% 里存一份，下载器关了也能放）' : '关（插件改用 /api/cover-video 流，下载器得一直开着）'}`);
        return;
      }
      // /cover pick apple|spotify [目录] —— 切版本：有试听中的歌就切那一首，否则按目录批量切
      if (sub === 'pick' || sub === 'switch' || sub === '切') {
        const v = String(args[1] || '').toLowerCase();
        if (!/^(apple|spotify)$/.test(v)) throw new Error('用法：/cover pick apple|spotify [目录]');
        const dir = String(args[2] || '').trim();
        // 注意别写 api.preview.session：previewApi 是只暴露方法的包装对象，
        // 内部 session 字段没透出来，读它永远是 undefined（状态栏走 now() 所以没事）。
        const snap = api.preview.now();
        if (!dir && snap && snap.active) {
          const r = await api.preview.setAmllCoverVersion(v);
          if (!r.ok) throw new Error(r.error);
          out.info(`《${snap.name}》的动态封面 → ${v}`
            + `（主文件${r.switched ? '已切' : '切换失败'}`
            + ` · 插件副本${r.mirrored ? '已更新' : '没更新（amllMirror 关着或没抓过）'}`
            + ` · AMLL ${r.amll ? '在线' : '没连，连上会自动读镜像'}）`);
          return;
        }
        if (!dir) {
          throw new Error('现在没有在试听的歌；要按目录批量切请给路径：/cover pick apple D:\\Music\\专辑名');
        }
        const r = dc.switchVersion(dir, v);
        if (!r.ok) throw new Error(r.error);
        out.info(r.switched
          ? `已把 ${r.switched} 首切到 ${v} 版（${r.root}）`
          : `这个目录里没有 .cover.${v}.mp4（先 /cover album … --both 抓两版）`);
        return;
      }

      // /cover login spotify|apple —— 开浏览器让你登录，抓完 cookie 自动写配置
      if (sub === 'login' || sub === '登录') {
        const kind = String(args[1] || 'spotify').toLowerCase();
        if (!/^(spotify|apple|applemusic)$/.test(kind)) throw new Error('用法：/cover login spotify|apple');
        const target = kind === 'spotify' ? 'spotify' : 'apple';
        out.info(target === 'spotify'
          ? '即将打开浏览器 → 登录 Spotify（登录成功后窗口会自动关掉）'
          : '即将打开浏览器 → 打开 music.apple.com（随便播一首歌，抓到 amp-api 的 token 就自动关）');
        const r = await dc.login(target, { onStep: (t) => out.info(t) });
        if (!r.ok) {
          out.warn(`没抓到：${r.error}`);
          out.info(target === 'spotify'
            ? '也可以手动：F12 → Application → Cookies → open.spotify.com → 拷 sp_dc → /cover spotify <值>'
            : '也可以手动：F12 → Network → amp-api.music.apple.com 的请求 → Authorization: Bearer 后面那段');
          return;
        }
        out.info(target === 'spotify'
          ? `Spotify sp_dc 已自动保存（${(r.ms / 1000).toFixed(1)}s，长度 ${String(r.spDc || '').length}）`
          : `Apple token 已自动保存（${(r.ms / 1000).toFixed(1)}s${r.mediaUserToken ? '，含 media-user-token' : ''}）`);
        return;
      }

      if (sub === 'on' || sub === 'off') {
        api.config.set({ dynamicCover: { enabled: sub === 'on' } });
        out.info(`下载后自动抓动态封面 → ${sub === 'on' ? '开' : '关'}` +
          (sub === 'on' && !dc.stats().hasSpotify && !dc.stats().hasApple ? '（还没配 sp_dc / Apple token，会自动退回本地文件）' : ''));
        return;
      }
      if (sub === 'src' || sub === 'source' || sub === '来源') {
        const v = String(args[1] || '').toLowerCase();
        if (!/^(auto|spotify|apple|local|none)$/.test(v)) throw new Error('用法：/cover src auto|spotify|apple|local|none');
        api.config.set({ dynamicCover: { provider: v } });
        out.info(`动态封面来源 → ${v}`);
        return;
      }
      if (sub === 'proxy') {
        const v = String(args[1] || '');
        api.config.set({ dynamicCover: { proxy: v } });
        out.info(v ? `动态封面抓取代理 → ${v}` : '动态封面抓取改为直连');
        return;
      }
      if (sub === 'spotify') {
        const v = String(args[1] || '').trim();
        if (!v) {
          const has = dc.stats().hasSpotify;
          throw new Error(has ? '已配置 sp_dc（重新设置：/cover spotify <新值>）' : '用法：/cover spotify <sp_dc>（浏览器登录 open.spotify.com → F12 → Cookie 里的 sp_dc）');
        }
        api.config.set({ dynamicCover: { spotify: { spDc: v } } });
        out.info('Spotify sp_dc 已保存（只存在本机 data/config.json，不会外传）');
        return;
      }
      if (sub === 'spotify-token' || sub === 'stoken' || sub === 'token') {
        // 换 token 的接口全封了，只能开浏览器从请求头里捞（约 1 小时有效）
        out.info('打开浏览器抓 Spotify token…（已配 sp_dc 的话会自动注入，不用手动登录）');
        const r = await dc.spotifyTokenLogin({ onStep: (t) => out.info(`  ${t}`) });
        if (!r.ok) throw new Error(r.error || '抓取失败');
        out.info(`已保存：${r.token.length} 字符 · ${r.anonymous ? '匿名态（权限不够，拿不到 Canvas）' : '登录态'}`
          + ` · 用时 ${(r.ms / 1000).toFixed(1)}s · 约 50 分钟内有效`);
        if (r.anonymous) out.warn('抓到的是匿名 token：sp_dc 可能过期了，先 /cover spotify <新的 sp_dc> 再抓一次');
        return;
      }
      if (sub === 'apple') {
        const v = String(args[1] || '').trim();
        if (!v) throw new Error('用法：/cover apple <developer token>（amp-api 的 Bearer token，见 docs/dynamic-cover.md）');
        api.config.set({ dynamicCover: { apple: { developerToken: v } } });
        out.info('Apple Music developer token 已保存');
        return;
      }
      // /cover album <目录> —— 给已经存在的专辑目录补封面（默认连子文件夹一起扫）
      if (sub === 'album' || sub === 'dir' || sub === 'folder' || sub === 'sync' || sub === 'scan') {
        const target = String(args[1] || '').trim();
        if (!target) {
          throw new Error('用法：/cover album <专辑目录> [--flat] [--force] [--limit=N] [--jobs=N] [--both] [--dry]'
            + '（默认含子文件夹；--jobs 默认 3，上限 6；--dry 只列出会抓哪些）');
        }
        const root = path.resolve(target);
        if (!fs.existsSync(root)) throw new Error(`目录不存在：${root}`);
        const deep = opts.flat !== true;
        const dry = !!opts.dry;
        // 并发默认 3：抓取链路是「搜歌 + 下载 + ffmpeg 转码」，瓶颈在网络和 ffmpeg，
        // 单线程一首 6~8s，4 首一起 33s 就够了；再往上加 ffmpeg 抢 CPU，收益立刻掉。
        const jobs = Math.max(1, Math.min(6, Number(opts.jobs) || 3));
        const both = opts.both === true;
        out.info(`扫描 ${root}（${deep ? '含子文件夹' : '仅当前层'}）· 并发 ${jobs}${both ? ' · 抓两版' : ''}…`);
        let failures = 0;
        const t0 = Date.now();
        const res = await dc.fillFolder(root, {
          deep,
          dry,
          force: !!opts.force,
          limit: Number(opts.limit) || 0,
          jobs,
          both,
          onStep: ({ index, total, file, result }) => {
            const rel = path.relative(root, file) || path.basename(file);
            const tag = `[${String(index).padStart(String(total).length)}/${total}]`;
            if (result && result.ok && result.skipped) {
              out.info(`${tag} · ${rel}（已有）`);
            } else if (result && result.ok && result.dry) {
              out.info(`${tag} · ${rel}（会抓${both ? '两版' : ''}）`);
            } else if (result && result.ok) {
              const kb = Math.round((Number(result.bytes) || 0) / 1024);
              const vers = Array.isArray(result.both) && result.both.length > 1 ? ` · 两版 ${result.both.join('+')}` : '';
              out.info(`${tag} ✓ ${rel}（${result.provider || 'local'}${kb ? ` · ${kb}KB` : ''}${vers}）`);
            } else {
              failures++;
              out.warn(`${tag} ✗ ${rel} — ${(result && result.error) || '失败'}`);
              if (failures >= 15 && failures % 15 === 0) {
                out.warn(`已失败 ${failures} 首，还继续（想停就 Ctrl+C）`);
              }
            }
          },
        });
        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        if (!res.files.length) {
          out.warn(`这个目录里没找到音频文件（${deep ? '含子文件夹' : '仅当前层'}）`);
          return;
        }
        const rows = [section(dry ? '动态封面 · 预演' : '动态封面 · 补全完成')];
        rows.push(`  ${pad('目录', 9)}${res.root}${deep ? '（含子文件夹）' : ''}`);
        rows.push(`  ${pad('音频', 9)}共 ${res.files.length} 个${res.total !== res.files.length ? `，本次处理 ${res.total} 个（--limit）` : ''}`);
        rows.push(`  ${pad('结果', 9)}新增 ${res.ok} · 已有 ${res.skipped} · 失败 ${res.failed}${res.bytes ? ` · 共 ${fmtSize(res.bytes)}` : ''}`);
        rows.push(`  ${pad('耗时', 9)}${secs}s${res.total > 1 ? `（并发 ${jobs}，平均 ${(secs / res.total).toFixed(1)}s/首）` : ''}`);
        if (dry) {
          rows.push(`  ${pad('提示', 9)}预演模式，什么都没抓；去掉 --dry 真的抓`);
          block(rows);
          return;
        }
        block(rows);
        // 这份目录是 Salt Player for Windows（AMLL-into-SPW）认的格式：音频旁 <同名>.cover.mp4
        out.info('视频已放在音频旁边、命名为「<同名>.cover.mp4」——SPW(AMLL-into-SPW) 打开「显示动态封面」就能直接用');
        if (both) {
          const script = path.join(root, '切换动态封面.cmd');
          out.info(fs.existsSync(script)
            ? '两版都在：「<同名>.cover.apple.mp4」+「<同名>.cover.spotify.mp4」，双击「切换动态封面.cmd apple|spotify」就能换（也可以 /cover pick apple <目录>）'
            : '这次没生成切换脚本（一首都没抓成功）');
        }
        return;
      }

      if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
        if (!args[1]) throw new Error('用法：/cover rm 编号（最近歌曲列表里的编号）');
        const song = songsFromLast([args[1]])[0];
        const r = dc.remove(song);
        out.info(r.removed ? `已删掉《${song.name}》的动态封面` : `《${song.name}》本来就没有动态封面`);
        return;
      }

      // /cover url 3 https://…
      let url = '';
      let rest = args;
      if (sub === 'url') {
        url = String(args[1] || '').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('用法：/cover url 3 https://…mp4|…m3u8');
        rest = args.slice(2);
        if (!rest.length) throw new Error('还要给编号：/cover url 3 https://…');
      }

      // 走到这里只能是「按编号抓最近列表」。以前任何不认识的子命令都会掉进来，
      // 于是 `/cover amll` 报的是「还没有歌曲」—— 用户根本看不出是子命令拼错了。
      if (!/^(\d+(,\d+)*|last|all|全部)$/i.test(sub)) {
        throw new Error(`不认识的子命令「${args[0]}」（/cover 看用法：login / album / pick / both / mirror / rm / url …）`);
      }
      const songs = songsFromLast(rest);
      if (!songs.length) throw new Error('没选中任何歌');
      if (!cur().enabled && !url) {
        // 手动抓不需要开自动开关，只是提醒一句，别让用户以为开关没生效
        out.info('提示：只抓这一首；想在下载后自动抓就 /cover on');
      }
      let ok = 0;
      let fail = 0;
      for (const song of songs) {
        const label = `${song.name}${song.artistText ? ` — ${song.artistText}` : ''}`;
        try {
          const r = await dc.fetchFor(song, { url });
          if (r.ok && r.skipped) {
            out.info(`已有动态封面：${label}`);
            ok++;
          } else if (r.ok) {
            const vers = Array.isArray(r.both) && r.both.length > 1 ? ` · 两版 ${r.both.join('+')}` : '';
            out.info(`✓ ${label}（${r.provider}${r.matched ? ` · ${r.matched}` : ''} · ${Math.round((r.bytes || 0) / 1024)}KB · ${(r.duration || 0).toFixed(1)}s${vers}）`);
            ok++;
          } else {
            out.warn(`✗ ${label} — ${r.error || '失败'}`);
            fail++;
          }
        } catch (e) {
          out.warn(`✗ ${label} — ${e.message}`);
          fail++;
        }
      }
      if (songs.length > 1) out.info(`动态封面：成功 ${ok} 首，失败 ${fail} 首`);
    },

    // ---------- 播放控制（声音在本机 ffplay 出，这里控制它） ----------
    async play(args) {
      const before = api.preview.now();
      if (!args.length) {
        if (!before.active) throw new Error('用法：/play <编号> 或 /play <关键词>；先 /s 搜索再用编号更稳');
        const r = await api.preview.resume();
        out.info(r.ok ? `继续播放：${before.name}` : r.error);
        return;
      }
      let song = null;
      const only = String(args[0]);
      if (/^\d+$/.test(only) && args.length === 1) {
        song = songsFromLast([only])[0];
      } else {
        const kw = args.join(' ').trim();
        const r = await api.search(kw, { limit: 5 });
        if (!r.songs || !r.songs.length) throw new Error(`没搜到「${kw}」`);
        remember(r, kw);
        song = r.songs[0];
        out.info(`匹配到「${kw}」的第 1 条：${song.name} — ${song.artistText || ''}`);
        out.info('  要播别的：先 /s 看列表，再 /play 编号');
      }
      const r = await api.preview.play(song);
      out.info(`开始播放：${song.name}${r.local ? '（本地文件）' : ` · ${r.source}/${r.level}`} · 后端出声 · 解析 ${r.resolveMs}ms`);
      // 这首正好在播放列表里：把队列指针挪过来，之后 /next 才接得顺
      try {
        const at = api.queue.snapshot().items.findIndex((it) => String(it.song.id) === String(song.id));
        if (at >= 0) api.queue.focus(at);
      } catch (e) { /* 队列不可用不影响播放 */ }
    },

    async pp() {
      const n = api.preview.now();
      if (!n.active) throw new Error('没有正在播放的歌：/play 3 或 /play 晴天');
      const r = await api.preview.toggle();
      if (!r.ok) throw new Error(r.error);
      out.info(`${r.playing ? '▶ 继续播放' : '⏸ 已暂停'}：${n.name}`);
    },

    async stop() {
      const n = api.preview.now();
      if (!n.active) { out.warn('本来就没在播放'); return; }
      api.preview.stop();
      out.info(`■ 已停止：${n.name}`);
    },

    async seek(args) {
      const n = api.preview.now();
      if (!n.active) throw new Error('没有正在播放的歌');
      if (!args.length) throw new Error('用法：/seek 90（秒） · /seek 1:30 · /seek +15 · /seek -15 · /seek 50%');
      const raw = String(args[0]).trim();
      let target;
      const pct = /^(\d+(?:\.\d+)?)%$/.exec(raw);
      if (pct) {
        // 百分比跳转：按整首时长折算（50% = 中间）
        const p = Math.max(0, Math.min(100, Number(pct[1])));
        target = Math.round((Number(n.durationMs) || 0) * p / 100);
      } else {
        const delta = parseDuration(raw);
        if (!Number.isFinite(delta)) throw new Error(`看不懂的时间：${raw}（用 90 / 1:30 / +15 / -15 / 50%）`);
        target = /^[+-]/.test(raw) ? n.positionMs + delta : delta;
      }
      const r = api.preview.seek(target);
      out.info(`跳转到 ${fmtDur(r.positionMs)} / ${fmtDur(n.durationMs)}`);
    },

    async vol(args) {
      const n = api.preview.now();
      if (!args.length) {
        out.info(`音量：${n.volume}%（用法：/vol 60 · /vol +10 · /vol -10 · /vol mute）`);
        return;
      }
      const a = String(args[0]).toLowerCase();
      let target;
      if (a === 'mute' || a === '静音') {
        if (n.volume > 0) { state.lastVol = n.volume; target = 0; }
        else target = state.lastVol || 80;
      } else if (/^[+-]/.test(a)) {
        target = n.volume + Number(a);
      } else {
        target = Number(a);
      }
      if (!Number.isFinite(target)) throw new Error(`看不懂的音量：${args[0]}`);
      target = Math.max(0, Math.min(100, Math.round(target)));
      api.preview.setVolume(target / 100);
      out.info(`音量 → ${target}%`);
    },

    async now() {
      const n = api.preview.now();
      if (!n.active) { out.info('没在播放。用 /s 搜索后 /play 编号，或直接 /play 晴天'); return; }
      const rows = [section('正在播放')];
      const kv = (k, v, extra) => rows.push(`  ${pad(k, 11)}${v}${extra ? `   ${extra}` : ''}`);
      kv('歌曲', `${n.name}${n.artist ? ` — ${n.artist}` : ''}`);
      kv('状态', `${n.playing ? '▶ 播放中' : '⏸ 暂停'}`, `${fmtDur(n.positionMs)} / ${fmtDur(n.durationMs)}`);
      kv('音量', `${n.volume}%`);
      kv('音源', `${n.source}/${n.level}`, `页面连接 ${n.clients}`);
      const q = api.queue.now();
      if (q.total) kv('列表', `${q.index >= 0 ? q.index + 1 : '-'}/${q.total}`, `${q.modeText}${q.loop ? ' · 循环' : ' · 播完停'}`);
      kv('AMLL', n.amll.connected ? `已连接 ${n.amll.url}` : `未连接${n.amll.enabled ? '' : '（设置 → 试听 里填地址）'}`);
      block(rows);
    },
    // ---------- 运行状态 ----------
    async status() {
      const port = api.server.port();
      const n = api.preview.now();
      const rows = [section('服务')];
      const kv = (k, v, extra) => rows.push(`  ${pad(k, 11)}${v}${extra ? `   ${extra}` : ''}`);
      kv('HTTP', port ? `http://localhost:${port}` : '未启动（纯 CLI / 程序化模式）');
      kv('试听', n.active ? `${n.playing ? '▶ 播放中' : '⏸ 暂停'}  ${n.name}` : '空闲（/play 起一首）',
        n.active ? `${fmtDur(n.positionMs)} / ${fmtDur(n.durationMs)} · 音量 ${n.volume}%` : '');
      kv('页面', `${n.clients} 个连接`, n.clients ? '' : '无页面＝纯本机出声（ffplay）');
      kv('AMLL', n.amll.connected ? `已连接 ${n.amll.url}` : '未连接');
      kv('日志', api.logger.level(), api.logger.stats().file.enabled ? `落盘 ${api.logger.stats().file.dir}` : '不落盘');
      try {
        const v = require('../secret-vault').status();
        kv('凭证保护', '已加密存储', v.backendText || v.backend);
      } catch (e) { /* 保险箱不可用不影响 /status */ }

      const t = api.tasks.list();
      rows.push(section(`任务（${t.length}）`));
      if (!t.length) rows.push('  没有任务');
      t.forEach((task) => rows.push(
        `  ${task.id} [${task.status}] ${task.done}/${task.total}${task.failed ? ` 失败 ${task.failed}` : ''} ${task.label || ''}`,
      ));
      block(rows);
    },

    async tasks() {
      const list = api.tasks.list();
      // 没有任务是正常状态，不是警告（面板上刷黄字会让人以为出了问题）
      if (!list.length) { out.info('没有正在跑的下载任务'); return; }
      const T = theme.current();
      const R = theme.reset;
      const now = Date.now();
      const rows = [`任务 ${list.length} 个`];
      list.forEach((t) => {
        const pct = t.total ? Math.max(0, Math.min(1, ((t.done || 0) + (t.failed || 0)) / t.total)) : 0;
        const running = t.status === 'running';
        const bar = running ? ` ${renderBar(pct, 14, { theme: T, time: now, animate: true, reset: R, palette: 'download' })}` : '';
        rows.push(`  ${t.id} [${t.status}]${bar} ${Math.round(pct * 100)}% ${t.done}/${t.total} 失败${t.failed || 0} ${t.label || ''}`);
      });
      block(rows);
    },

    async cancel(args) {
      if (!args[0]) throw new Error('用法：/cancel <taskId>');
      const ok = api.tasks.cancel(args[0]);
      out.info(ok ? `已取消 ${args[0]}` : `没找到运行中的任务 ${args[0]}`);
    },

    async resume(args) {
      if (!args[0]) throw new Error('用法：/resume <任务id>（/tasks 可列出中断的任务）');
      const ok = api.tasks.resume(args[0]);
      out.info(ok ? `已继续 ${args[0]}（未处理的歌曲会从断点接着下）` : `无法继续 ${args[0]}：任务不存在、正在运行或没有待续传的歌曲`);
    },

    async library(args, opts = {}) {
      const kw = args.join(' ').trim().toLowerCase();
      const showN = opts.limit !== undefined ? Math.max(1, Math.min(500, Math.floor(Number(opts.limit)) || 30)) : 30;
      const list = api.library.list().filter((it) => !kw || `${it.name || ''} ${it.artist || ''}`.toLowerCase().includes(kw));
      if (!list.length) { out.warn(`音乐库里没有${kw ? `匹配「${kw}」的` : ''}记录`); return; }
      const rows = [`音乐库 ${list.length} 条${kw ? `（筛选：${kw}）` : ''}${list.length > showN ? ` · 显示前 ${showN} 条` : ''}`];
      list.slice(0, showN).forEach((it) => rows.push(`  ${it.name || it.id}${it.artist ? ` — ${it.artist}` : ''}`
        + `${it.quality ? `  [${it.quality}]` : ''}${it.rel ? `  ${it.rel}` : ''}`));
      if (list.length > showN) rows.push(`  …还有 ${list.length - showN} 条（/library --limit=${Math.min(500, list.length)}${kw ? ` ${kw}` : ''} 看更多）`);
      block(rows);
    },

    async errors(args = [], opts = {}) {
      if (String(args[0] || '').toLowerCase() === 'clear' || args[0] === '清空') {
        const n = api.errors.list().length;
        api.errors.clear();
        out.info(n ? `已清空 ${n} 条失败记录` : '本来就没有失败记录');
        return;
      }
      const showN = opts.limit !== undefined ? Math.max(1, Math.min(500, Math.floor(Number(opts.limit)) || 30)) : 30;
      const list = api.errors.list();
      if (!list.length) { out.info('没有失败记录'); return; }
      const rows = [`失败记录 ${list.length} 条（按次数排）${list.length > showN ? ` · 显示前 ${showN} 条` : ''}`];
      list.slice(0, showN).forEach((e) => rows.push(`  ${e.name || e.id} — ${e.error}（失败 ${e.count} 次）`));
      if (list.length > showN) rows.push(`  …还有 ${list.length - showN} 条（/errors --limit=${Math.min(500, list.length)} 看更多）`);
      block(rows);
    },

    // ---------- 配置 / 日志 ----------
    async config(args = []) {
      const defaults = api.config.defaults || {};
      const sub = String(args[0] || '').toLowerCase();

      // /config get <键>：读取单项（支持点号路径；对象则展开 JSON；cookie/token 打码）
      if (sub === 'get' || sub === 'show') {
        const key = args.slice(1).join(' ').trim();
        if (!key) throw new Error('用法：/config get <键>（例：/config get ui.tui、/config get log.level）');
        const info = configPathInfo(defaults, key);
        if (info.error) throw new Error(info.error);
        let v = api.config.get();
        for (const part of info.parts) v = v == null ? undefined : v[part];
        const masked = maskConfigValue(info.parts[info.parts.length - 1], v);
        if (info.def && typeof info.def === 'object' && !Array.isArray(info.def)) {
          const text = JSON.stringify(masked, null, 2);
          block([`${info.path} =`, ...text.split('\n')]);
        } else {
          const defTxt = JSON.stringify(info.def);
          out.info(`${info.path} = ${JSON.stringify(masked)}${defTxt !== undefined ? `（默认 ${defTxt}）` : ''}`);
        }
        return;
      }

      // /config set <键=值> ...：支持顶层键与点号路径（ui.tui.clock=false / log.level=debug …）
      if (sub === 'set') {
        const kv = args.slice(1);
        if (!kv.length) throw new Error('用法：/config set 键=值 [...]（例：/config set quality=lossless，或 /config set ui.tui.clock=false；键名见 /config get 或 docs/config.md）');
        const patch = {};
        const keys = [];
        for (const item of kv) {
          const eq = item.indexOf('=');
          if (eq === -1) throw new Error(`格式错误：${item}（应为 key=value）`);
          const key = item.slice(0, eq).trim();
          let val = item.slice(eq + 1);
          if (val === 'true') val = true;
          else if (val === 'false') val = false;
          else if (val === 'null') val = null;
          else if (val.trim() !== '' && !Number.isNaN(Number(val))) val = Number(val);

          const info = configPathInfo(defaults, key);
          if (info.error) throw new Error(info.error);
          const checked = coerceConfigValue(info.path, info.def, val, item);
          setNested(patch, info.parts, checked);
          keys.push(`${info.path}=${typeof checked === 'string' ? checked : JSON.stringify(checked)}`);
        }
        const next = api.config.set(patch);
        // 立即生效的几项：TUI 配置推给面板、日志级别直接切
        const flat = Object.keys(patch);
        if (patch.ui && patch.ui.tui && state.onTui) state.onTui((next.ui || {}).tui);
        if (patch.log && patch.log.level) {
          try { api.logger.setLevel(patch.log.level); } catch (e) { /* 已校验过，忽略 */ }
        }
        if (patch.log && patch.log.maxEntries && typeof logger.resetBufferCache === 'function') logger.resetBufferCache();
        // 只报键名（敏感值不进日志），附当前核心值方便确认
        out.info(`已更新：${keys.join('、')}`);
        out.info(`当前：quality=${next.quality} concurrency=${next.concurrency}`
          + `${patch.ui && patch.ui.tui ? ' · TUI 面板已即时生效' : ''}`
          + `${patch.log && patch.log.level ? ` · 日志级别=${next.log.level}` : ''}`);
        return;
      }

      if (sub && sub !== 'show') {
        throw new Error(`用法：/config [get <键> | set <键=值> ...]（不认识的子命令「${args[0]}」）`);
      }
      const cfg = api.config.get();
      const tuiCfg = (cfg.ui || {}).tui || {};
      const tuiOn = ['clock', 'levelTag', 'moduleTag', 'wrap', 'ghost', 'menuDesc', 'hints', 'playback', 'header', 'playTime']
        .filter((k) => tuiCfg[k] === false);
      out.info(`配置文件：${api.config.path}（单项查看 /config get <键>；支持点号路径）`);
      out.info(`quality=${cfg.quality} concurrency=${cfg.concurrency} outputBitrate=${cfg.outputBitrate} retries=${cfg.retries}`);
      out.info(`appPort=${cfg.appPort || 0}（0=用入口默认） downloadDir=${cfg.downloadDir}`);
      out.info(`代理=${cfg.proxy && cfg.proxy.enabled ? cfg.proxy.url : '关闭'} · UNM=${cfg.unm && cfg.unm.enabled !== false ? '开' : '关'}`);
      out.info(`日志=${JSON.stringify(cfg.log || {})} · cookie=${/MUSIC_U=/.test(cfg.cookie || '') ? '已配置' : '未配置'}`);
      out.info(`TUI：重绘 ${tuiCfg.throttleMs}ms · 最多 ${tuiCfg.maxLines} 行 · 历史 ${tuiCfg.historySize} 条`
        + `${tuiOn.length ? ` · 关闭了 ${tuiOn.join('/')}` : ''}（/tui 查看与修改）`);
      out.info(`界面：终端配色 ${(cfg.ui || {}).cliTheme} · 网页主题 ${(cfg.ui || {}).webTheme}/${(cfg.ui || {}).glass}`);
    },

    async log(args, opts) {
      const q = args.join(' ').trim();
      const list = api.logger.recent({
        limit: Number(opts.limit) || 30,
        q,
        level: opts.level,
        mod: String(opts.mod || opts.module || '').trim(),
        since: Number(opts.since) || 0,
      });
      if (!list.length) { out.warn('没有匹配的日志'); return; }
      list.forEach((e) => out.info(`[${e.level}] [${e.mod}] ${String(e.msg).replace(/\n/g, ' ⏎ ')}`));
    },

    async level(args) {
      if (!args[0]) {
        out.info(`当前日志级别：${api.logger.level()}（可选 debug/info/warn/error）`);
        return;
      }
      const r = api.logger.setLevel(args[0]);
      // 敲错了用黄色一句提示就够了，别写成 info（info 是「已经照做了」的语气）
      if (r.ok) out.info(`日志级别 → ${r.level}（debug 会记录每个请求与换源细节）`);
      else out.warn(r.error || `未知日志级别：${args[0]}（可选 debug/info/warn/error）`);
    },

    // 下面三条是「界面自己的状态」，只有全屏面板里才有意义：
    // TUI 会在命令通道之前拦掉它们；走到这里的都是 --no-tui / --exec，
    // 以前这里直接 throw，被 execute 当成 handled:'tui' 吞掉 —— 用户敲完没有任何反应。
    async filter() {
      if (state.tui) throw new Error('filter 由 TUI 直接处理，不走命令通道');
      out.warn('/filter 只有全屏面板里有意义（--no-tui 下日志直接滚屏，不存在过滤）');
    },
    async pause() {
      if (state.tui) throw new Error('pause 由 TUI 直接处理');
      out.warn('/pause 只有全屏面板里有意义（--no-tui 下没有日志面板）');
    },
    async resume() {
      if (state.tui) throw new Error('resume 由 TUI 直接处理');
      out.warn('/resume 只有全屏面板里有意义（--no-tui 下没有日志面板）');
    },
    /** 面板/普通模式都清内存缓冲（磁盘日志不动）。TUI 里还会额外清屏上的面板 */
    async clear() {
      api.logger.clear();
      out.info('日志缓冲已清空（data/logs 里的文件不动）');
    },

    async open() {
      const { openBrowser } = require('../browser');
      const port = api.server.port();
      if (!port) { out.warn('HTTP 服务没启动，先 /status 看看'); return; }
      openBrowser(`http://localhost:${port}`);
    },

    async restart() {
      const port = api.server.port();
      if (!port) throw new Error('HTTP 服务没启动（纯 CLI / 程序化模式），无服务可重启');

      // CLI 模式下：重启整个后端进程（队列/播放器/AMLL/音量/缓存全部重新初始化）
      if (state.onRestart) {
        out.info('正在重启整个后端进程…');
        try {
          await state.onRestart();
        } catch (e) {
          out.warn(`重启失败：${(e && e.message) || e}`);
        }
        return;
      }

      // 程序化调用没注入进程重启回调：退回「只重启 HTTP 服务」
      out.info(`正在重启 HTTP 服务（原端口 ${port}）…`);
      await api.server.stop();
      const r = await api.server.start({ port, host: state.host || '0.0.0.0', quiet: true });
      out.info(`已重启：${r.url}${r.lan ? `（局域网 http://${r.lan}:${r.port}）` : ''}`);
    },

    /** /amll：查看连接状态；reconnect / on：手动连接；off：断开；resend / test：重推 */
    async amll(args) {
      const sub = String(args[0] || '').toLowerCase();
      if (sub === 'reconnect' || sub === 're' || sub === 'rc' || sub === 'on' || sub === 'connect' || sub === '连接') {
        // 顺带把 enabled 写回配置：之前 /amll off 关掉过的话，手动重连后重启也还记得要连
        let target = String(args[1] || '').trim();
        if (!target) {
          try { target = String(((api.config.get().preview || {}).amll || {}).url || '').trim(); } catch (e) { /* 忽略 */ }
        }
        if (sub === 'on' || sub === 'connect' || sub === '连接') {
          if (!target) throw new Error('用法：/amll on [ws://地址]（配置里还没有 AMLL 地址）');
          api.config.set({ preview: { amll: { enabled: true, url: target } } });
        } else {
          api.config.set({ preview: { amll: { enabled: true } } });
        }
        const r = sub === 'on' || sub === 'connect' || sub === '连接'
          ? (() => { const c = api.preview.amll.connect(target, { enabled: true }); return c.ok ? { ok: true, url: target } : c; })()
          : api.preview.reconnectAmll();
        if (!r.ok) throw new Error(r.error || 'AMLL 重连失败');
        out.info(`AMLL 正在重连：${r.url}`);
        const st = api.preview.amll.status();
        if (!st.connected) out.info(`当前 ${st.state}${st.lastError ? ` · ${st.lastError}` : ''}；连上后会自动重推当前曲目`);
        return;
      }
      if (sub === 'off' || sub === 'disconnect' || sub === '断开' || sub === '关' || sub === '关闭') {
        const before = api.preview.amll.status();
        api.preview.amll.disconnect();
        try { api.config.set({ preview: { amll: { enabled: false } } }); } catch (e) { /* 配置落盘失败也先断开 */ }
        if (before.connected) out.info(`已断开与 AMLL 的连接（${before.url}）`);
        else out.info(`AMLL 本来就没连（${before.state}${before.lastError ? ` · ${before.lastError}` : ''}）`);
        out.info('已写入配置 preview.amll.enabled=false（重启后也不会自动连）。要再连：/amll on 或 /amll reconnect');
        return;
      }
      if (sub === 'test' || sub === 'resend' || sub === '重发') {
        // 有会话时 = 把当前曲目（封面/歌词/进度/音量/播放态）整份重推一遍，
        // AMLL 显示被清空或错乱时用它救，不用等切歌
        const r = api.preview.testAmll();
        if (r.ok) out.info(`AMLL ${sub === 'test' ? '测试' : '重发'}：${r.note || '已发送'}`);
        else out.warn(`AMLL 重发失败：${r.note || '未知原因'}`);
        return;
      }
      if (sub) {
        throw new Error(`用法：/amll [reconnect|on [地址]|off|disconnect|resend|test]（不认识子命令「${args[0]}」）`);
      }
      const st = api.preview.amll.status();
      out.info(`AMLL：${st.connected ? `已连接 ${st.url}` : '未连接'}${st.enabled ? '' : '（已在配置里关闭）'}`);
      if (!st.connected && st.lastError) out.info(`原因：${st.lastError}`);
      out.info('用法：/amll reconnect | on [地址]（手动连接） · /amll off | disconnect（断开） · /amll resend（把当前曲目重推给 AMLL）');
    },

    /** /listen-together（/lt）：网易云一起听房间客户端（ops lt.*） */
    async 'listen-together'(args = [], opts = {}) {
      const parsed = ltCli.parseListenTogether(args, opts);
      if (parsed.error) throw new Error(parsed.error);
      const r = await api.ops.run(parsed.op, parsed.params || {});
      if (!r.ok) {
        // 聊天历史在 HTTP 历史接口失败时会带回本机 IM 缓冲：照样显示缓冲，再提示失败原因
        if (parsed.render === 'chat-history' && r.data) {
          block(ltCli.renderListenTogetherResult(parsed.render, r.data, { action: parsed.action, error: r.error, code: r.code }));
          out.warn(`读取聊天历史失败：${r.error || '未知原因'}${r.code ? `（${r.code}）` : ''}；以上为本机 IM 缓冲`);
          return;
        }
        const hint = r.hint ? `（${r.hint}）` : '';
        throw new Error(`${r.error || '一起听操作失败'}${r.code ? `（${r.code}）` : ''}${hint}`);
      }
      block(ltCli.renderListenTogetherResult(parsed.render, r.data, { action: parsed.action }));
    },

    /** /fuck：把上一条打错的命令自动改对并执行（参考 thefuck）；--dry 只看怎么改 */
    async fuck(args, opts) {
      const explicit = args.join(' ').trim();
      const last = state.lastFail;
      const target = explicit || (last && last.line) || '';
      const errMsg = explicit ? '' : (last && last.error) || '';
      if (!target) {
        out.warn('没有可改的命令：先敲一条命令（出错后输入 /fuck 会自动改正并执行），或 /fuck --dry "<命令>" 只预览怎么改');
        return;
      }
      const fixed = fixCommandLine(target, errMsg);
      if (!fixed.ok) {
        out.warn(`改不出来：${fixed.reason || '没看出哪里敲错了'}（原命令：${target}）`);
        out.info('可以 /help 看一下用法，或 /fuck --dry "<命令>" 手动检查');
        return;
      }
      out.info(`已修正：${fixed.line}${fixed.notes.length ? `（${fixed.notes.join(' · ')}）` : ''}`);
      if (opts && (opts.dry || opts.n)) {
        out.info('（--dry 只预览，不执行）');
        return;
      }
      // 先清掉旧失败记录：正确命令若再失败会写回新的，成功则不会再被 /fuck 翻出来
      state.lastFail = null;
      const r = await execute(fixed.line);
      if (r && r.ok === false) out.warn('修正后的命令仍然失败，看看上面的提示');
    },

    /**
     * /manual：在面板里读完整 TUI 手册（原文 docs/tui-manual.md，lib/cli/manual.js 解析）。
     * 不带参数＝目录（章节标题 + 一句话摘要）；给章节标题/编号/关键词＝只渲染那一章；all＝全本。
     * 手册按 mtime+size 缓存，直接改 md 文件即可生效，不用重启程序。
     */
    async manual(args = []) {
      const loaded = loadManual();
      if (!loaded.ok) throw new Error(`读不到 TUI 手册：${loaded.path}（${loaded.error}）`);
      const doc = loaded.doc;
      const T = theme.current();
      const R = theme.reset;
      const paint = (k, ss) => `${T.fg(k)}${String(ss)}${R}`;
      const strong = (ss) => `${theme.bold}${String(ss)}${R}`;
      const budget = lineCap();
      const flower = theme.symbols.flower || '✿';
      const want = args.join(' ').trim();
      const all = /^(all|全部|全本|完整|整本)$/i.test(want);

      // ---- 目录 ----
      if (!want) {
        const lines = [];
        lines.push(`  ${paint('accent', flower)} ${paint('accent', strong('TUI 完整手册'))}  ${paint('overlay1', `· ${doc.sections.length} 章 · /manual <章节|编号|关键词> 看单章 · /manual all 看全本`)}`);
        const introP = (doc.intro || []).find((b) => b.type === 'p');
        if (introP) {
          const segs = wrapHelpText(inlinePlain(introP.text), Math.max(24, budget - 4)).map((x) => x.s);
          segs.forEach((seg) => lines.push(`  ${paint('overlay1', seg)}`));
        }
        lines.push('');
        lines.push(`  ${paint('accent2', strong('目录'))}`);
        for (const sec of doc.sections) {
          lines.push(`    ${paint('blue', `${sec.index}. ${sec.title}`)}`);
          if (sec.brief) {
            const segs = wrapHelpText(inlinePlain(sec.brief), Math.max(20, budget - 10)).map((x) => x.s);
            segs.forEach((seg, i) => lines.push(`      ${i === 0 ? paint('overlay1', '- ') : '  '}${paint('overlay1', seg)}`));
          }
        }
        lines.push('');
        lines.push(...helpFooterLines('提示', ['/manual 快捷键 看单章', '/manual all 一次看全', '原文 docs/tui-manual.md'], budget - 4, paint));
        block(lines);
        return;
      }

      // ---- 选章节 ----
      const pick = [];
      if (all) {
        pick.push(...doc.sections);
      } else {
        const lw = want.toLowerCase();
        const segs = String(want).split(/\s+/).filter(Boolean);
        const has = (x, w) => {
          const wl = w.toLowerCase();
          return x.id.toLowerCase() === wl || x.title.toLowerCase().includes(wl) || x.brief.toLowerCase().includes(wl);
        };
        let sec = doc.sections.find((x) => String(x.index) === want)
          || doc.sections.find((x) => x.id.toLowerCase() === lw)
          || doc.sections.find((x) => x.title.toLowerCase() === lw)
          || doc.sections.find((x) => has(x, want));
        if (!sec) {
          for (const w of segs) {
            sec = doc.sections.find((x) => has(x, w));
            if (sec) break;
          }
        }
        if (!sec) {
          // 近似建议：编辑距离 + 共有汉字加分（「快睫」→「快捷键」而不是「启动」）
          const scored = doc.sections.map((x) => {
            const t = x.title.toLowerCase();
            const d = damerau(lw, t);
            let common = 0;
            for (const ch of new Set(lw)) if (ch.trim() && t.includes(ch)) common++;
            return { title: x.title, d, score: d - common * 0.75 };
          }).filter((z) => z.d <= 2 && z.score <= 1.25).sort((a, b) => a.score - b.score || a.d - b.d);
          const near = scored.length ? scored[0].title : '';
          out.warn(`手册里没有「${want}」这一章。${near ? `是不是想找「${near}」？` : ''}可用章节：${doc.sections.map((x) => `${x.index}.${x.title}`).join(' · ')}（/manual 看目录）`);
          return;
        }
        pick.push(sec);
      }

      // ---- 渲染 ----
      const lines = [];
      pick.forEach((sec, i) => {
        if (i) {
          lines.push('');
          lines.push(`  ${paint('overlay1', '─'.repeat(Math.max(10, Math.min(48, budget - 6))))}`);
          lines.push('');
        }
        lines.push(`  ${paint('accent', flower)} ${paint('accent', strong(`TUI 手册 · ${sec.index}/${doc.sections.length} ${sec.title}`))}`);
        if (sec.brief) {
          const segs = wrapHelpText(inlinePlain(sec.brief), Math.max(24, budget - 6)).map((x) => x.s);
          segs.forEach((seg, si) => lines.push(`  ${si === 0 ? paint('overlay1', '│ ') : paint('overlay1', '│ ')}${paint('overlay1', seg)}`));
        }
        lines.push('');
        // 每章开头的引用块已经作为摘要画在上面，正文里不再重复
        const bodyBlocks = (sec.blocks[0] && sec.blocks[0].type === 'quote' && sec.blocks[0].text === sec.brief)
          ? sec.blocks.slice(1) : sec.blocks;
        lines.push(...renderManualBlocks(bodyBlocks, paint, strong, budget));
      });
      lines.push('');
      lines.push(...helpFooterLines('继续', ['/manual 目录', '/manual all 全本', '原文 docs/tui-manual.md'], budget - 4, paint));
      block(lines);
    },

    /**
     * /tui：终端面板（TUI）自身的可配置项（config.ui.tui）。
     * 不带参数看全部（当前值/默认/范围/说明）；key=value 改（立即生效并落盘）；reset 恢复默认。
     * 与 /config set ui.tui.<键>=<值> 共用同一套 TUI_RULES 校验。
     */
    async tui(args = []) {
      const defaults = TUI_DEFAULT_VALUES;
      const cfg = api.config.get();
      const cur = Object.assign({}, defaults, (cfg.ui || {}).tui || {});
      const T = theme.current();
      const R = theme.reset;
      const paint = (k, ss) => `${T.fg(k)}${String(ss)}${R}`;
      const strong = (ss) => `${theme.bold}${String(ss)}${R}`;
      const budget = lineCap();

      if (!args.length) {
        const rows = [];
        rows.push(`${paint('accent', theme.symbols.flower || '✿')} ${paint('accent', strong('TUI 面板设置'))}  ${paint('overlay1', '· config.ui.tui · 修改立即生效并落盘')}`);
        rows.push(`  ${paint('overlay1', '改：/tui 键=值 ...（如 /tui clock=false wrap=false）· 恢复：/tui reset [键...] · 等价于 /config set ui.tui.<键>=<值>')}`);
        rows.push('');
        const items = Object.entries(TUI_RULES).map(([k, r]) => {
          const v = cur[k];
          const range = r.type === 'number' ? `，${r.min}~${r.max}` : '';
          const changed = v !== defaults[k] ? '（已改）' : '';
          return [
            `${k}=${typeof v === 'string' ? `"${v}"` : v}`,
            `${r.desc}（默认 ${JSON.stringify(defaults[k])}${range}）${changed}`,
          ];
        });
        rows.push(...helpItemLines(items, 26, budget, paint));
        rows.push('');
        rows.push(...helpFooterLines('示例', ['/tui clock=false levelTag=false', '/tui throttleMs=80', '/tui reset wrap', '/manual 面板配置'], budget - 4, paint));
        block(rows);
        return;
      }

      const patch = {};
      const keys = [];
      if (/^(reset|重置|默认)$/i.test(String(args[0]))) {
        const want = args.slice(1);
        if (!want.length) {
          for (const k of Object.keys(defaults)) { patch[k] = defaults[k]; keys.push(k); }
        } else {
          for (const raw of want) {
            const k = String(raw).replace(/=.*$/, '').trim();
            if (!(k in TUI_RULES)) throw new Error(`未知 TUI 配置项「${raw}」（可配：${Object.keys(TUI_RULES).join(' / ')}）`);
            patch[k] = defaults[k];
            keys.push(k);
          }
        }
      } else {
        for (const item of args) {
          const eq = item.indexOf('=');
          if (eq === -1) throw new Error(`格式错误：${item}（应为 键=值，例：clock=false；看全部 /tui）`);
          const k = item.slice(0, eq).trim();
          const rule = TUI_RULES[k];
          if (!rule) {
            const near = fuzzyWord(k, Object.keys(TUI_RULES));
            throw new Error(`未知 TUI 配置项「${k}」${near ? `（是想写 ${near.word}？）` : ''}（可配：${Object.keys(TUI_RULES).join(' / ')}）`);
          }
          const rawVal = item.slice(eq + 1).trim();
          let val;
          if (rule.type === 'bool') {
            if (/^(true|1|on|yes|开)$/i.test(rawVal)) val = true;
            else if (/^(false|0|off|no|关)$/i.test(rawVal)) val = false;
            else throw new Error(`${k} 只能是 true / false（收到「${rawVal}」）`);
          } else {
            const n = Number(rawVal);
            if (!rawVal || !Number.isFinite(n)) throw new Error(`${k} 需要数字（收到「${rawVal}」，范围 ${rule.min}~${rule.max}）`);
            if (n < rule.min || n > rule.max) throw new Error(`${k} 需在 ${rule.min}~${rule.max} 之间（收到 ${rawVal}）`);
            val = Math.round(n);
          }
          patch[k] = val;
          keys.push(`${k}=${val}`);
        }
      }

      api.config.set({ ui: { tui: patch } });
      const nextTui = Object.assign({}, cur, patch);
      if (state.onTui) {
        state.onTui(nextTui);
        out.info(`TUI 设置已更新并立即生效：${keys.join('、')}`);
      } else {
        out.info(`TUI 设置已保存：${keys.join('、')}（当前不是全屏面板 / 或在 --exec 里执行，下次启动面板生效）`);
      }
    },

    /** /about：点阵/彩色图 + 软件状态（neofetch 风） */
    async about() {
      // 启动画面用的是同一个函数，所以「启动看到的」和 /about 看到的一定一致
      block(await aboutLines({ tui: !!state.tui, art: state.art !== false }));
    },

    /**
     * /theme：查看/切换配色。
     * 预设与配色值取自 fish-theme-damin（默认 mocha：#98ABCC 主色 / #E890B0 副色 / #1e1e2e 底）。
     * 面板颜色在启动时解析一次（省得每帧读配置），所以切换后要 /restart 才看得到。
     */
    async theme(args) {
      const cur = theme.current();
      if (!args.length) {
        const names = theme.list();
        block([
          `配色：damin ${cur.name}（${cur.label}）· ${cur.dark ? '暗色' : '亮色'}`
          + ` · 主色 #${cur.accent} · 副色 #${cur.accent2} · 底 #${cur.bg}`,
          `  可选 ${names.length} 套：${names.join(' · ')}`,
          '  换一套：/theme gruvbox → /restart 生效（面板启动时读配色）；也可 /config set ui.cliTheme=gruvbox（同样需重启）',
          `  只管终端面板：网页那套配色在网页「设置 → 外观」里换（${(require('../web-themes').normalize(api.config.get().ui && api.config.get().ui.webTheme))}），互不影响`,
          `  字形：纯 dingbat（✿ ❥）· 字体：英文 ${theme.font.latin}，中文 ${theme.font.cjk}（都不装也能正常显示）`,
          `  出处：${theme.source}`,
        ]);
        return;
      }
      const name = String(args[0]).trim().toLowerCase().replace(/^damin[-_ ]?/, '');
      if (!theme.has(name)) throw new Error(`没有这套配色：${args[0]}（可选 ${theme.list().join(' / ')}）`);
      api.config.set({ ui: { cliTheme: name } });
      out.info(`配色 → damin ${name}，/restart 后生效`);
    },

    /**
     * /quote：启动画面与 /about 底部那句话（lib/hitokoto.js）。
     * 分类 a~l 与自造句都存 config.ui.quote；改完不用重启，下一次取句就读到。
     */
    async quote(args) {
      const sub = String(args[0] || '').toLowerCase();
      const S = getQuoteSettings();
      const catText = (k) => `${k}=${CATEGORY_LABELS[k]}`;
      const NAME2KEY = {
        名言: 'k', 语录: 'f', 网抑云: 'j', 诗词: 'i', 段子: 'l',
      };
      for (const [k, v] of Object.entries(CATEGORY_LABELS)) NAME2KEY[v] = k;
      const resolveCat = (raw) => {
        const t = String(raw || '').trim();
        const k = t.toLowerCase();
        if (CATEGORY_LABELS[k]) return k;
        if (NAME2KEY[t]) return NAME2KEY[t];
        if (t === 'all' || t === '全部') return 'all';
        return '';
      };

      if (!sub) {
        block([
          section('一言'),
          `  开关：${S.enabled ? '开' : '关'}　模式：${S.mode}（${MODE_LABELS[S.mode]}）`,
          `  分类：${S.categories.map(catText).join(' · ')}`,
          `  自造句：${S.custom.length ? `${S.custom.length} 条（/quote list 查看）` : '无'}`,
          `  ${S.categories.includes('i') ? '古诗：已选（i），不再过滤' : '古诗：未选（分类 i）。想要古诗：/quote cats +i'}`,
          '  改分类：/quote cats a,l,k　或　/quote cats 古诗 名言 抖机灵　或　/quote cats +i / -f',
          '  改模式：/quote mode auto|mix|custom　　开关：/quote on|off',
          '  加句子：/quote add 今天也要好好听歌 —— 网易云热评（出处可省）',
          '  看效果：/quote next　　恢复默认：/quote reset',
        ]);
        return;
      }

      if (sub === 'on' || sub === 'off') {
        saveQuoteSettings({ enabled: sub === 'on' });
        out.info(`一言已${sub === 'on' ? '打开' : '关闭'}（启动画面与 /about ${sub === 'on' ? '照常显示' : '不再显示'}）`);
        return;
      }

      if (sub === 'mode') {
        const m = String(args[1] || '').toLowerCase();
        if (!MODE_VALUES.includes(m)) throw new Error(`用法：/quote mode auto|mix|custom（当前 ${S.mode}）`);
        // custom 但一句都没写 → 显示「已切换」、实际退回 auto，等于骗人。直接拦住给下一步。
        if (m === 'custom' && !S.custom.length) {
          throw new Error('还没有自造句：先 /quote add <句子>（可加多条），或改用 /quote mode mix（接口 + 自造句各半）');
        }
        saveQuoteSettings({ mode: m });
        out.info(`一言模式 → ${m}（${MODE_LABELS[m]}）`);
        return;
      }

      if (sub === 'cats' || sub === 'cat' || sub === 'categories') {
        const raw = args.slice(1).join(' ');
        const tokens = raw.split(/[,，、;；\s]+/).map((t) => t.trim()).filter(Boolean);
        if (!tokens.length) throw new Error(`用法：/quote cats a,l,k（当前 ${S.categories.join(',')}）`);
        // 全是裸分类＝整组替换；只要有一个带 +/- 就在当前分类上增减
        // （`+i,k` 也按「追加 i 和 k」理解，不会把现有的清掉）
        const plain = tokens.every((t) => !/^[+-]/.test(t));
        let next = plain ? [] : S.categories.slice();
        for (const t of tokens) {
          const op = /^[+-]/.test(t) ? t[0] : '';
          const key = resolveCat(op ? t.slice(1) : t);
          if (!key) {
            throw new Error(`不认识的分类「${t}」（可选 ${Object.keys(CATEGORY_LABELS).map(catText).join(' ')}，或 all 全部）`);
          }
          if (key === 'all') { next = Object.keys(CATEGORY_LABELS); continue; }
          if (op === '-') next = next.filter((k) => k !== key);
          else if (!next.includes(key)) next.push(key);
        }
        next = [...new Set(next)];
        if (!next.length) throw new Error('至少要留一个分类（想全选用 /quote cats all，恢复默认用 /quote reset）');
        saveQuoteSettings({ categories: next });
        out.info(`一言分类 → ${next.map(catText).join(' · ')}`);
        if (next.includes('i')) out.info('已选「古诗」：这次不再过滤诗词，想要白话就 /quote cats -i');
        return;
      }

      if (sub === 'add') {
        const text = args.slice(1).join(' ').trim();
        if (!text) throw new Error('用法：/quote add <句子>（可写成「句子 —— 出处」）');
        // 存的是 custom、但之前因为一条都没有而「临时按 auto 跑」：加完这句就真的切过去了，
        // 得说一声，不然用户以为还在 auto。
        const wasCustomWaiting = String((api.config.get().ui || {}).quote?.mode || '') === 'custom' && !S.custom.length;
        saveQuoteSettings({ custom: [...S.custom, text] });
        out.info(`已加第 ${S.custom.length + 1} 句：${text}`);
        if (wasCustomWaiting) out.info('custom 模式已就绪：之后只用自造句取句');
        else if (S.mode === 'auto') out.info('当前 auto 模式只走接口；想让自造句出场：/quote mode mix（各半）或 custom（只用它们）');
        return;
      }

      if (sub === 'list' || sub === 'ls') {
        if (!S.custom.length) { out.info('还没有自造句（/quote add 加一句）'); return; }
        const rows = [section(`自造句（${S.custom.length}）`)];
        S.custom.forEach((t, i) => rows.push(`  ${pad(String(i + 1), 3)}${t}`));
        block(rows);
        return;
      }

      if (sub === 'rm' || sub === 'del' || sub === 'remove') {
        const n = Number(args[1]);
        if (!Number.isInteger(n) || n < 1 || n > S.custom.length) {
          throw new Error(`用法：/quote rm <编号>（1~${S.custom.length || 0}，先 /quote list 看）`);
        }
        const list = S.custom.slice();
        const [gone] = list.splice(n - 1, 1);
        saveQuoteSettings({ custom: list });
        out.info(`已删第 ${n} 句：${gone}`);
        if (!list.length && S.mode === 'custom') out.warn('自造句空了，custom 模式会退回 auto（只走接口）');
        return;
      }

      if (sub === 'clear') {
        saveQuoteSettings({ custom: [] });
        out.info('自造句已清空（/quote reset 可连分类一起恢复默认）');
        return;
      }

      if (sub === 'next' || sub === 'preview') {
        const q = await getQuote({ force: true });
        if (!q || !q.text) { out.warn('这次没拿到句子（接口不通，也没有自造句/内置句）'); return; }
        const src = { api: '接口', custom: '自造句', fallback: '内置句', offline: '离线兜底' }[q.source] || q.source;
        out.info(`💬 ${q.text}${q.from ? `  —— ${q.from}` : ''}（${src}）`);
        return;
      }

      if (sub === 'reset') {
        saveQuoteSettings({ enabled: true, mode: 'auto', categories: DEFAULT_CATEGORIES.slice(), custom: [] });
        out.info('一言已恢复默认（开 · auto · 不含古诗 · 无自造句）');
        return;
      }

      throw new Error('用法：/quote [on|off|mode|cats|add|list|rm|clear|next|reset]');
    },

    async info() {
      const cfg = api.config.get();
      const st = api.logger.stats();
      const n = api.preview.now();
      const lib = api.library.stats();
      const errs = api.errors.stats();
      const caches = api.cache.allStats();
      const ver = require('../../package.json').version;
      const port = api.server.port();

      const rows = [];
      const kv = (k, v, extra) => rows.push(`  ${pad(k, 13)}${v}${extra ? `   ${extra}` : ''}`);

      rows.push(section('运行环境'));
      kv('版本', `v${ver}`, `Node ${process.version} · ${process.platform}/${process.arch}`);
      kv('进程', `pid ${process.pid} · 内存 ${Math.round(process.memoryUsage().rss / 1048576)}MB`, `已运行 ${fmtUptime(process.uptime())}`);
      kv('根目录', api.config.root);
      kv('下载目录', cfg.downloadDir);

      rows.push(section('服务'));
      kv('HTTP', port ? `http://localhost:${port}` : '未启动（纯 CLI / 程序化调用）');
      kv('试听', n.active ? `${n.playing ? '▶ 播放中' : '⏸ 暂停'}  ${n.name}` : '空闲',
        n.active ? `${fmtDur(n.positionMs)}/${fmtDur(n.durationMs)} · 音量 ${n.volume}% · ${n.source}/${n.level}` : '');
      kv('页面连接', `${n.clients} 个`, n.clients ? '' : '无页面＝纯本机出声（ffplay）');
      kv('AMLL', n.amll.connected ? `已连接 ${n.amll.url}` : `未连接${n.amll.enabled ? `（${n.amll.lastError || '连不上，可 /amll reconnect 手动重连'}）` : '（设置 → 试听 里填地址）'}`);
      kv('下载', `并发 ${cfg.concurrency} · 质量 ${cfg.quality}`, `重试 ${cfg.retries} 次 · 校验 ${cfg.verifyMatch ? '开' : '关'}`);
      kv('UNM', cfg.unm && cfg.unm.enabled !== false ? '启用' : '关闭', `代理 ${cfg.proxy && cfg.proxy.enabled ? cfg.proxy.url : '直连'}`);

      rows.push(section('日志'));
      kv('级别', st.level, `落盘 ${st.file.enabled ? '开' : '关'} · 保留 ${st.file.keepDays} 天`);
      kv('缓冲', `${st.bufferSize} / ${st.bufferMax} 条`, `最近 ${st.counts.warn || 0} warn · ${st.counts.error || 0} error`);
      if (st.file.enabled) kv('目录', st.file.dir);

      rows.push(section('数据'));
      kv('音乐库', `${lib.count} 首 · ${fmtSize(lib.size)}`, `${lib.artists} 位歌手`);
      kv('失败记录', `${errs.count} 条`);
      const hits = Object.values(caches).reduce((s2, v) => s2 + (Number(v && v.hits) || 0), 0);
      const misses = Object.values(caches).reduce((s2, v) => s2 + (Number(v && v.misses) || 0), 0);
      const rate = hits + misses ? Math.round((hits / (hits + misses)) * 100) : 0;
      kv('缓存', `命中 ${hits} / 未命中 ${misses}（${rate}%）`,
        Object.entries(caches).map(([k, v]) => `${k} ${v && v.size != null ? v.size : '—'}`).join(' · '));

      block(rows);
    },

    async quit() { throw new Error('quit 由 CLI 主程序处理'); },
  };

  /**
   * 把一行打错的命令修正成能执行的样子（/fuck 的脑子）。
   * 分层：命令名 → 子命令/嵌套取值 → --选项名与取值 → 错误信息里的候选值兜底。
   * 返回 { ok, line, notes, reason? }；不打印、不执行（纯逻辑，方便单测）。
   */
  function fixCommandLine(line, errorMsg = '') {
    const raw = String(line || '').trim();
    if (!raw) return { ok: false, line: raw, notes: [], reason: '命令是空的' };
    const spans = tokenSpans(raw);
    if (!spans.length) return { ok: false, line: raw, notes: [], reason: '命令是空的' };
    const edits = new Map();   // sp.start -> { sp, text, note }
    const notes = [];
    const editSpan = (sp, text, note) => {
      if (!sp || sp.quoted || sp.text === text) return false;
      const cur = edits.get(sp.start);
      if (cur && cur.text === text) return false;
      edits.set(sp.start, { sp, text, note });
      if (note && !notes.includes(note)) notes.push(note);
      return true;
    };

    // ---- ① 命令名 ----
    let cmdName = resolveName(spans[0].text);
    if (!cmdName) {
      const hadSlash = /^\//.test(spans[0].text);
      const body = spans[0].text.replace(/^\/+/, '');
      const pool = [];
      const seen = new Set();
      for (const k of Object.keys(COMMAND_ALIAS)) {
        const lk = String(k).toLowerCase();
        if (!seen.has(lk)) { seen.add(lk); pool.push(k); }
      }
      for (const k of Object.keys(commands)) {
        const lk = String(k).toLowerCase();
        if (!seen.has(lk)) { seen.add(lk); pool.push(k); }
      }
      const f = fuzzyWord(body, pool);
      if (!f) return { ok: false, line: raw, notes, reason: `认不出命令「${spans[0].text}」` };
      const fixedToken = (hadSlash ? '/' : '') + f.word;
      editSpan(spans[0], fixedToken, `${spans[0].text} → ${fixedToken}`);
      cmdName = resolveName(f.word);
      if (!cmdName) return { ok: false, line: raw, notes, reason: `认不出命令「${spans[0].text}」` };
    }

    // ---- ② 子命令（positional：跳过 --选项 和引号包住的自由文本）----
    const pos = spans.slice(1).filter((sp) => !sp.text.startsWith('--') && !sp.quoted);
    const textOf = (sp) => { const e = edits.get(sp.start); return e ? e.text : sp.text; };
    const tryFixPos = (sp, cands, label) => {
      if (!sp || !cands || !cands.length) return;
      const cur = textOf(sp);
      const exact = cands.find((c) => c.toLowerCase() === cur.toLowerCase());
      if (exact) { if (exact !== cur) editSpan(sp, exact, `${cur} → ${exact}`); return; }
      const f = fuzzyWord(cur, cands);
      if (!f || f.word.toLowerCase() === cur.toLowerCase()) return;
      editSpan(sp, f.word, `${label ? label + ' ' : ''}${cur} → ${f.word}`);
    };
    const baseSubs = subsOfCmd(cmdName);
    if (pos[0]) {
      if (baseSubs.length) tryFixPos(pos[0], baseSubs, '');
      else if (SUBSEQ_RULES[cmdName]) tryFixPos(pos[0], SUBSEQ_RULES[cmdName], '');
    }
    for (let k = 1; k < pos.length; k++) {
      const before = pos.slice(0, k).map((p) => textOf(p).toLowerCase());
      const key = [cmdName, ...before].join(' ');
      const rule = SUBSEQ_RULES[key];
      if (!rule) break;
      tryFixPos(pos[k], rule, '');
    }

    // ---- ③ --选项名 / 取值 ----
    const specs = flagSpecsOf(cmdName);
    const specNames = specs.map((x) => x.name);
    const globalNames = [];
    for (const m of COMPLETION_META) {
      for (const sp of flagSpecsOf(m.name)) if (!globalNames.includes(sp.name)) globalNames.push(sp.name);
    }
    const flagRe = /^--([^=]+)(?:=([\s\S]*))?$/;
    for (const sp of spans.slice(1)) {
      if (sp.quoted) continue;
      const m = flagRe.exec(textOf(sp));
      if (!m) continue;
      const rawName = m[1];
      const hasEq = m[2] !== undefined;
      const val = m[2] == null ? '' : m[2];
      const lowerName = rawName.toLowerCase();
      let fixedName = rawName;
      let known = specNames.find((n) => n.toLowerCase() === lowerName)
        || globalNames.find((n) => n.toLowerCase() === lowerName);
      if (known) fixedName = known;
      else {
        const f = fuzzyWord(rawName, specNames.length ? specNames : globalNames, { maxDist: rawName.length <= 4 ? 1 : 2 });
        if (f) fixedName = f.word;
      }
      let nextVal = val;
      if (hasEq) {
        const rule = FLAG_VALUE_RULES[fixedName] || FLAG_VALUE_RULES[fixedName.toLowerCase()];
        if (rule && rule.length && !rule.includes(String(val))) {
          const fv = fuzzyWord(String(val), rule, { maxDist: 2, prefix: false });
          if (fv && fv.word && fv.word.toLowerCase() !== String(val).toLowerCase()) nextVal = fv.word;
        }
      }
      const nextToken = `--${fixedName}${hasEq ? '=' + nextVal : ''}`;
      if (nextToken !== sp.text) {
        const xp = [];
        if (fixedName !== rawName) xp.push(`--${rawName} → --${fixedName}`);
        if (nextVal !== val) xp.push(`${val} → ${nextVal}`);
        editSpan(sp, nextToken, xp.join(' · '));
      }
    }

    // ---- ④ 按上一条错误信息兜底 ----
    if (errorMsg) {
      const msg = String(errorMsg);
      const alts = [];
      const altRe = /([A-Za-z][A-Za-z0-9_.+-]*|\d+)(?:\s*[|/·]\s*([A-Za-z][A-Za-z0-9_.+-]*|\d+))+/g;
      let mm;
      while ((mm = altRe.exec(msg)) !== null) {
        for (const part of mm[0].split(/\s*[|/·]\s*/)) {
          const t = part.trim();
          if (t && !alts.includes(t)) alts.push(t);
        }
      }
      const nearM = /是想写\s+([^？）]+)？/.exec(msg);
      const nearWord = nearM ? String(nearM[1]).trim() : '';
      const quoted = [];
      const qre = /「([^」]{1,80})」/g;
      let qm;
      while ((qm = qre.exec(msg)) !== null) quoted.push(qm[1]);
      for (const sp of spans) {
        if (sp.quoted || edits.has(sp.start)) continue;
        let cur = sp.text;
        // (a) 值打错：错误里「exhig」+ 可选列表
        for (const wrong of quoted) {
          if (!wrong || !cur.includes(wrong)) continue;
          const pool = nearWord ? [...alts, nearWord] : alts;
          const f = fuzzyWord(wrong, pool, { maxDist: 2, prefix: false });
          if (f && f.word && f.word.toLowerCase() !== wrong.toLowerCase()) {
            cur = cur.split(wrong).join(f.word);
          }
        }
        // (b) 「未知配置键「qaulity」（是想写 quality？）」这类
        if (cur === sp.text && nearWord) {
          const stripped = cur.replace(/=.*$/, '');
          const f = fuzzyWord(stripped, [nearWord], { maxDist: Math.max(2, Math.floor(stripped.length / 2)) });
          if (f && f.word && f.word.toLowerCase() !== stripped.toLowerCase()) cur = f.word + cur.slice(stripped.length);
        }
        if (cur !== sp.text) editSpan(sp, cur, `${sp.text} → ${cur}`);
      }
    }

    if (!edits.size) return { ok: false, line: raw, notes: [], reason: '没看出哪里敲错了' };
    let outLine = raw;
    const list = [...edits.values()].sort((a, b) => b.sp.start - a.sp.start);
    for (const e of list) outLine = outLine.slice(0, e.sp.start) + e.text + outLine.slice(e.sp.end);
    return { ok: outLine !== raw, line: outLine, notes };
  }

  // 别名只引用模块级那份（Tab 补全也要读同一张表，见文件下方 COMMAND_ALIAS）
  const alias = COMMAND_ALIAS;

  function resolveName(name) {
    const n = String(name || '').toLowerCase().replace(/^\//, '');
    if (alias[n]) return alias[n];
    if (commands[n]) return n;
    // 规范化命令名里有大写字母的（searchAlbum / searchArtist / searchPlaylist / myPlaylists）：
    // Tab 补全给的就是这些主名，以前输入 /searchAlbum 会报「未知命令」（alias 表里只有小写缩写）
    for (const k of Object.keys(commands)) {
      if (k.toLowerCase() === n) return k;
    }
    return null;
  }

  /**
   * 执行一行命令。
   * @returns {Promise<{ok:boolean, error?:string, cmd?:string}>}
   */
  async function execute(line) {
    const raw = String(line || '').trim();
    if (!raw) return { ok: true };
    const tokens = tokenize(raw);
    const { args, opts } = splitOpts(tokens.slice(1));
    const cmdName = resolveName(tokens[0]);
    // `/<命令> --help` 或 -h：只显示该命令的详细参数卡，不真的执行（/dl 1 --help 不会开始下载）
    if (cmdName && (opts.help === true || tokens.slice(1).includes('-h'))) {
      await commands.help([cmdName]);
      return { ok: true, cmd: 'help' };
    }
    if (!cmdName) {
      out.err(`未知命令：${tokens[0]}（/help 看全部命令）`);
      state.lastFail = { line: raw, error: `未知命令：${tokens[0]}`, at: Date.now() };
      const fix = fixCommandLine(raw, state.lastFail.error);
      if (fix.ok && fix.line !== raw) out.info(`是不是想输入：${fix.line}？输入 /fuck 自动改正并执行`);
      return { ok: false, error: 'unknown command', cmd: tokens[0] };
    }
    try {
      normalizeNumericOpts(opts, cmdName);
      await commands[cmdName](args, opts);
      // /fuck --dry 只是预览，别把上一条失败记录清掉（用户接着敲 /fuck 还能改）
      if (!(cmdName === 'fuck' && (opts.dry || opts.n))) state.lastFail = null;
      return { ok: true, cmd: cmdName };
    } catch (e) {
      if (/由 (TUI|CLI) /.test(String(e && e.message))) return { ok: false, error: e.message, cmd: cmdName, handled: 'tui' };
      const msg = (e && e.message) || String(e);
      // 用法错误是「敲错了」，不是服务挂了 —— 用黄色一句提示，别刷成红字错误
      if (/^用法：/.test(msg)) out.warn(msg);
      else out.err(`${cmdName} 失败：${msg}`);
      if (cmdName !== 'fuck') {
        state.lastFail = { line: raw, error: msg, at: Date.now() };
        const fix = fixCommandLine(raw, msg);
        if (fix.ok && fix.line !== raw) out.info(`可以这样改：${fix.line}（输入 /fuck 自动改正并执行）`);
      }
      return { ok: false, error: msg, cmd: cmdName };
    }
  }

  return { execute, commands, state, watchTasks, fixCommandLine, liveProgress, bgJobs };
}

module.exports = {
  createCommands, tokenize, splitOpts, startupLines, aboutLines,
  // Tab 补全用：命令表 + 别名表（lib/cli/complete.js 消费）
  COMPLETION_META, COMMAND_ALIAS,
};
