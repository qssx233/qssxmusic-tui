'use strict';
/**
 * 极简 TUI：上面日志面板、下面命令输入区，互不干扰。
 *
 * 为什么不用 blessed / ink 这些 TUI 框架：
 *   项目原本零 TUI 依赖，引框架要装包、要担心 Windows 终端兼容和 pkg 打包。
 *   这里只用 ANSI 转义 + readline 的 keypress 事件，80 行渲染逻辑就够用，
 *   而且日志来源直接复用 lib/logger.js 的订阅，**和网页端 🐞 面板是同一份缓冲**。
 *
 * 屏幕布局（终端高 H 行）：
 *   ┌──────────────────────────────────────────────┐
 *   │ 0  标题栏：版本 / 地址 / 端口 / 内存 / 任务数     │
 *   │ 1 …   日志面板（可滚动，按级别着色）               │
 *   │ …   实时任务进度区（仅跑任务时 1~3 行，现代渐变进度条）│
 *   │ H-2  > 命令输入行（自绘光标，支持中文宽度）        │
 *   │ H-1  状态栏：过滤级别 / 暂停 / 滚动位置 / 快捷键    │
 *   └──────────────────────────────────────────────┘
 *
 * 快捷键：
 *   Ctrl+P 暂停/恢复自动滚动   Ctrl+L 清空面板   Ctrl+F 循环级别过滤
 *   Ctrl+T 播放/暂停            Ctrl+N 下一首     Ctrl+B 上一首
 *   Ctrl+E 跳到最新  PgUp/PgDn 翻页    ↑/↓ 历史命令
 *   Tab 补全（fish 风格：光标后跟浅色提示；多个候选时再按 Tab 循环，Shift+Tab 反向）
 *   Ctrl+C 退出
 *
 * 状态栏右侧常驻显示当前播放（▶/⏸ 歌名 mm:ss/mm:ss [3/20 随机]），播放进度由 preview 的
 * state 事件每秒触发一次重绘 —— CLI 里也能看见放到了哪儿、播到队列第几首。
 */
const readline = require('readline');
const theme = require('./theme');
const { commonPrefix } = require('./complete');
const { renderBar, fmtEta } = require('./progress');

// 面板自身的可配置项（config.ui.tui，`/tui key=value` 改）。这里只做缺省与边界兜底，
// 真正的校验/提示在 lib/cli/commands.js 的 TUI_RULES；两边范围保持一致。
const TUI_DEFAULTS = require('../config').DEFAULTS.ui.tui;
const TUI_BOUNDS = {
  throttleMs: [10, 500],
  maxLines: [500, 20000],
  maxEntries: [200, 10000],
  historySize: [20, 2000],
};

/** 把一份（可能不完整的）设置合并进基准，类型/范围不对的项退回基准值 */
function normalizeSettings(patch, base) {
  const out = { ...(base || TUI_DEFAULTS) };
  if (!patch || typeof patch !== 'object') return out;
  for (const k of Object.keys(TUI_DEFAULTS)) {
    if (patch[k] === undefined) continue;
    if (typeof TUI_DEFAULTS[k] === 'boolean') out[k] = !!patch[k];
    else if (typeof TUI_DEFAULTS[k] === 'number') {
      const n = Number(patch[k]);
      if (!Number.isFinite(n)) continue;
      const [lo, hi] = TUI_BOUNDS[k] || [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
      out[k] = Math.max(lo, Math.min(hi, Math.round(n)));
    }
  }
  return out;
}

// 配色统一走 lib/cli/theme.js（参考 fish-theme-damin：底 #1e1e2e、主色 #98ABCC、副色 #E890B0）
const T = theme.current();

const ESC = '\x1b[';
const C = {
  reset: theme.reset,
  bold: theme.bold,
  dim: theme.dim,
  red: T.fg('red'),
  green: T.fg('green'),
  yellow: T.fg('yellow'),
  blue: T.fg('blue'),
  magenta: T.fg('mauve'),
  cyan: T.fg('teal'),
  gray: T.fg('overlay1'),
  // 主色/副色：标题、提示符、当前曲目用 main；强调/计数用 alt
  main: T.fg('accent'),
  alt: T.fg('accent2'),
  text: T.fg('text'),
  // ghost（Tab 补全的浅色提示）：比正文暗两档，不抢眼但读得清。
  // 用 overlay0 而不是 overlay1，是因为真彩终端里 dim(2m) 常常被忽略，
  // 只靠 2m 在 Windows Terminal 上几乎看不出区别。
  ghost: `${theme.dim}${T.fg('overlay0')}`,
  bgHead: T.bgOf('surface0'),
  bgBar: T.bgOf('bg'),
};

// Ctrl+F 的循环顺序：全部 → info → warn → error → 全部。
// 以前第一个是 debug，而「debug 过滤」在 passFilter 里等于全看，按一下只有标签变、面板一行没少，
// 看着像按键失灵，所以循环里跳过 debug（/filter debug 仍然可用）。
const FILTER_CYCLE = ['', 'info', 'warn', 'error'];
// 日志级别配色：debug 灰 → info 正文 → warn 黄 → error 红（都用主题里的同名色）
const LEVEL_COLOR = { debug: C.gray, info: C.text, warn: C.yellow, error: C.red };
const LEVEL_RANK = { debug: 10, info: 20, warn: 30, error: 40 };
// 状态栏底色下「段内变色」后要回到的样式（直接 0m 会把整行底色清掉）
const BAR_BG = `${C.bgBar}${C.gray}`;

// 状态栏右侧提示：有补全器时把 Tab 提到最前面（这是输入时最常按的键），
// 窄终端放不下时由 truncate 从尾部裁，先掉的是 Ctrl+C 那几个（/help 里都有）
const HINT_BASE = 'Ctrl+T 播放 · Ctrl+N 下一首 · Ctrl+B 上一首 · Ctrl+P 停面板 · Ctrl+C 退出';
const HINT_TAB = 'Tab 补全 · Ctrl+T 播放 · Ctrl+N/B 切歌 · Ctrl+P 停面板 · Ctrl+C 退出';

/** 估算终端显示宽度：中日韩全角算 2 列，其余 1 列 */
function charWidth(code) {
  if (code === 0) return 0;
  if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3041 && code <= 0x33ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xa000 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) return 2;
  return 1;
}

// 颜色转义序列：宽度计算要跳过，否则点阵图会被当成几百列宽而截断
const ANSI_RE = /\x1b\[[0-9;]*m/g;

/** 把一行拆成「普通文本 / ANSI 序列」片段，截断时可原样保留颜色 */
function ansiTokens(str) {
  const s = String(str == null ? '' : str);
  const out = [];
  let last = 0;
  let m;
  ANSI_RE.lastIndex = 0;
  while ((m = ANSI_RE.exec(s)) !== null) {
    if (m.index > last) out.push({ text: s.slice(last, m.index) });
    out.push({ ansi: m[0] });
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ text: s.slice(last) });
  return out;
}

function strWidth(str) {
  const plain = String(str == null ? '' : str).replace(ANSI_RE, '');
  let w = 0;
  for (const ch of plain) w += charWidth(ch.codePointAt(0));
  return w;
}

/** 按显示宽度截断（超出加 …）；ANSI 序列原样保留，不参与宽度 */
function truncate(str, maxW) {
  if (maxW <= 0) return '';
  // 没超宽就原样返回，别白改一遍（也避免把尾部颜色截掉）
  if (strWidth(str) <= maxW) return str;
  // 省略号本身占 2 列，得先给它留出位置，否则截完反而比 maxW 宽
  const ell = maxW >= 2 ? '…' : '';
  const room = maxW - strWidth(ell);
  let w = 0;
  let out = '';
  for (const t of ansiTokens(str)) {
    if (t.ansi) { out += t.ansi; continue; }
    for (const ch of t.text) {
      const cw = charWidth(ch.codePointAt(0));
      if (w + cw > room) return out ? `${out}${ell}\x1b[0m` : ell;
      out += ch;
      w += cw;
    }
  }
  return out;
}

/** 按显示宽度右补空格 */
function padTo(str, width) {
  const w = strWidth(str);
  return w >= width ? truncate(str, width) : str + ' '.repeat(width - w);
}

/** 按显示宽度截断但不加省略号（ghost 提示用：画不下的部分直接不画） */
function clipWidth(str, maxW) {
  if (maxW <= 0) return '';
  let w = 0;
  let out = '';
  for (const ch of String(str == null ? '' : str)) {
    const cw = charWidth(ch.codePointAt(0));
    if (w + cw > maxW) break;
    out += ch;
    w += cw;
  }
  return out;
}

/** 按显示宽度把一行切成多行（ANSI 序列跟着当前行，不占宽度） */
function wrapLine(str, width) {
  if (width <= 0) return [''];
  const out = [];
  let cur = '';
  let w = 0;
  for (const t of ansiTokens(str)) {
    if (t.ansi) { cur += t.ansi; continue; }
    for (const ch of t.text) {
      const cw = charWidth(ch.codePointAt(0));
      if (w + cw > width) {
        out.push(cur);
        cur = '';
        w = 0;
      }
      cur += ch;
      w += cw;
    }
  }
  out.push(cur);
  return out;
}

function clockOf(t) {
  const d = new Date(t);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** mm:ss，用于播放进度 */
function mmss(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** 队列时长：小于 1 小时用 m:ss，超过用 h:mm:ss（1500 首歌可能几十小时） */
function fmtQueueTime(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s % 60)}` : `${m}:${p(s % 60)}`;
}

/**
 * @param {object} opts
 *   title       标题栏左侧文字
 *   getStatus   () => ({ url, port, level, tasks, memMB, paused, filter, follow, sources })
 *   onCommand   async (line) => void       提交命令时回调
 *   onExit      () => void                 Ctrl+C / exit 时回调（在恢复屏幕之后）
 *   logger      日志模块（默认 require('../logger')），用它的 subscribe/recent
 *   completer   Tab 补全器（lib/cli/complete.js 的 createCompleter）；不传就是没有补全
 * @returns {{start:Function, stop:Function, redraw:Function, isActive:Function, setInput:Function}}
 */
function createTui(opts = {}) {
  const logger = opts.logger || require('../logger');
  const getStatus = typeof opts.getStatus === 'function' ? opts.getStatus : () => ({});
  const onCommand = typeof opts.onCommand === 'function' ? opts.onCommand : () => {};
  const onExit = typeof opts.onExit === 'function' ? opts.onExit : () => {};
  const completer = opts.completer && typeof opts.completer.suggest === 'function' ? opts.completer : null;

  const state = {
    entries: [],        // 原始日志条目（最多 3000 条）
    display: [],        // 展开后的显示行 [{ text, level, mod }]
    filter: '',         // '' | debug | info | warn | error
    paused: false,      // true = 不自动跟随滚动
    scrollFromBottom: 0, // 离底部多少行（0 = 贴底）
    input: '',
    cursor: 0,
    history: [],
    histIdx: -1,
    ghost: '',          // 光标后的浅色提示（fish 风格的 autosuggestion）
    menu: null,         // Tab 打开的候选菜单 { items, descs, idx, start, end, baseInput }
    running: false,
    unsub: null,
    stdout: process.stdout,
    cols: 80,
    rows: 24,
    liveRows: 0,        // 上一帧实时进度区占的行数（翻页时日志区行数要扣掉它）
    settings: normalizeSettings(opts.settings),
  };

  let dirty = false;
  let timer = null;
  let animTimer = null;
  let keyHandler = null;
  let tabTouched = false;   // 本次按键是 Tab（Tab 会自己管菜单，别被下面的「一改输入就关菜单」清掉）

  /**
   * 按键总入口：Tab 之外的任何改动都让候选菜单失效并重算 ghost。
   * 之所以包一层，是因为 handleKey 里有十几个会改 input/cursor 的分支，
   * 每个分支后面都补一遍 refreshGhost() 太容易漏。
   */
  function onKey(str, key) {
    const sig = `${state.input}\u0000${state.cursor}`;
    tabTouched = false;
    handleKey(str, key);
    if (`${state.input}\u0000${state.cursor}` === sig) return;
    if (!tabTouched) state.menu = null;
    refreshGhost();
    markDirty();
  }

  // ---------- 数据 ----------
  function passFilter(e) {
    if (!state.filter) return true;
    if (state.filter === 'debug') return true; // debug 过滤 = 全看
    return LEVEL_RANK[e.level] >= LEVEL_RANK[state.filter];
  }

  /**
   * 一条日志 → 若干显示行（按 ui.tui 的 clock / levelTag / moduleTag / wrap 开关排版）。
   * 续行只对齐到正文列，不再重复前缀 —— 多行信息块（/info 之类）才看得清结构。
   */
  function formatEntry(e, width) {
    const st = state.settings;
    const head = st.clock ? `${clockOf(e.t)} ` : '';
    const lv = st.levelTag ? `${String(e.level || 'info').toUpperCase().padEnd(5)} ` : '';
    const tag = st.moduleTag ? `[${e.mod}] ` : '';
    const prefix = `${head}${lv}${tag}`;
    const pad = ' '.repeat(strWidth(prefix));
    const bodyWidth = Math.max(10, width - strWidth(prefix));
    const rows = [];
    String(e.msg == null ? '' : e.msg).split('\n').forEach((raw, idx) => {
      const clean = raw.replace(/\t/g, '  ');
      // wrap=false：一行不管多长都只占一行，交给渲染层的 truncate 截断（更紧凑）
      const segs = st.wrap ? wrapLine(clean, bodyWidth) : [clean];
      segs.forEach((seg, si) => {
        rows.push({
          level: e.level,
          mod: e.mod,
          text: idx === 0 && si === 0 ? `${prefix}${seg}` : `${pad}${seg}`,
        });
      });
    });
    return rows;
  }

  function displayCap() { return Math.max(50, state.settings.maxLines); }

  function rebuildDisplay() {
    const width = Math.max(20, state.cols - 2);
    const out = [];
    const list = state.entries.filter(passFilter);
    for (const e of list) out.push(...formatEntry(e, width));
    // 只保留最近 maxLines 显示行（默认 4000），防止内存/CPU 无限增长
    const cap = displayCap();
    state.display = out.length > cap ? out.slice(out.length - cap) : out;
  }

  function onLog(entry) {
    state.entries.push(entry);
    const entCap = Math.max(50, state.settings.maxEntries);
    if (state.entries.length > entCap) state.entries.shift();
    if (!passFilter(entry)) { markDirty(); return; }
    // 增量追加，避免每条日志都全量重排（全量重排在万行时肉眼可见卡顿）
    const width = Math.max(20, state.cols - 2);
    state.display.push(...formatEntry(entry, width));
    const cap = displayCap();
    if (state.display.length > cap) state.display.splice(0, state.display.length - cap);
    markDirty();
  }

  // ---------- 补全（fish 风格的 ghost 提示 + 候选菜单） ----------
  /** 菜单开着没（开着时日志区要让出一行） */
  function menuOpen() { return !!(state.menu && state.menu.items.length); }

  /**
   * 算「光标后那段浅色提示」。
   * 只在光标贴行尾时给 —— 光标在中间还要在字符之间插一段提示，会把后面的字顶来顶去。
   */
  function refreshGhost() {
    if (!completer || !state.settings.ghost) { state.ghost = ''; return; }
    if (state.cursor !== state.input.length) { state.ghost = ''; return; }
    try {
      const r = completer.suggest(state.input, state.cursor);
      state.ghost = (r && r.ghost) || '';
    } catch (e) {
      state.ghost = '';
    }
  }

  /** 把候选写进输入行（start/end 是静默词的范围，来自 suggest） */
  function takeCandidate(text, range) {
    const next = completer.apply(state.input, range, text);
    state.input = next.line;
    state.cursor = next.cursor;
  }

  /** Tab：唯一候选直接接受；多个候选先补公共前缀、再打开菜单；菜单开着时循环 */
  function handleTab(shift) {
    if (!completer) return;
    if (menuOpen()) {
      const m = state.menu;
      m.idx = ((m.idx + (shift ? -1 : 1)) % m.items.length + m.items.length) % m.items.length;
      state.input = m.baseInput.slice(0, m.start) + m.items[m.idx] + m.baseInput.slice(m.end);
      state.cursor = m.start + m.items[m.idx].length;
      state.ghost = '';
      markDirty();
      return;
    }
    let r;
    try { r = completer.suggest(state.input, state.cursor); } catch (e) { return; }
    if (!r) return;
    // 空行（或只有空格）按 Tab 什么都不做：102 个候选是噪音，还会往里塞一个用户没打的 '/'。
    // 但「命令后面已经空了」要放过去 —— 那是想看子命令（/qmode ▏ 按 Tab）
    if (!r.core && !r.cmd) return;
    if (!r.items.length) return;
    if (r.items.length === 1) {
      const cand = r.items[0];
      takeCandidate(cand, r);
      // 补完顺手跟一个空格（选项不加：--add 之后多半还要接别的）：
      // 这样 /qm ▏Tab 得到 /qmode ▏，再一下 Tab 就能看子命令，不用自己敲空格
      if (!cand.startsWith('-') && state.cursor === state.input.length && !/\s$/.test(state.input)) {
        state.input += ' ';
        state.cursor = state.input.length;
      }
      state.menu = null;
      refreshGhost();
      markDirty();
      return;
    }
    // 多个候选：先补到公共前缀（省打字、也更像 fish），剩下的交给菜单。
    // 空词不补前缀：用户还没打字就被塞进几个字母，比没补更让人困惑。
    const pre = r.core ? commonPrefix(r.items) : '';
    if (pre.length > r.core.length) takeCandidate(pre, r);
    let r2 = r;
    try { r2 = completer.suggest(state.input, state.cursor) || r; } catch (e) { /* 用旧的 */ }
    state.menu = {
      items: r2.items.length ? r2.items : r.items,
      descs: r2.items.length ? r2.descs : r.descs,
      idx: -1,
      start: r2.items.length ? r2.start : r.start,
      end: r2.items.length ? r2.end : r.end,
      cmdDesc: (r2.cmdDesc || r.cmdDesc || ''),
      baseInput: state.input,
    };
    state.ghost = '';
    markDirty();
  }

  // ---------- 渲染 ----------
  function markDirty() {
    if (dirty) return;
    dirty = true;
    timer = setTimeout(() => { dirty = false; render(); }, state.settings.throttleMs);
  }

  function logRows() { return Math.max(3, state.rows - 3 - (menuOpen() ? 1 : 0) - (state.liveRows || 0)); }

  // ---------- 实时任务进度区（下载任务 / 后台检查：现代进度条） ----------
  /** 区内用色：只换前景色，不 reset（reset 0m 会把整行底色清掉） */
  function fgc(color, text) { return `${color}${text}${C.text}`; }

  /** 进度区里的剩余时间写紧凑些（"约 2 分 10 秒" → "2分10秒"，一行能多塞点信息） */
  function etaShort(ms) {
    return fmtEta(ms).replace(/^约\s*/, '').replace(/^不到\s*/, '<').replace(/\s+/g, '');
  }

  /**
   * 单条任务 → 一行（背景 surface0，宽度恰为 cols-1；放不下由 truncate 从右侧截）。
   * suffix：任务多于进度区容量时追加在末行末尾的「…还有 N 个」。
   */
  function liveLine(it, cols, timeMs, suffix = '') {
    const set = state.settings;
    const sep = fgc(C.gray, ' · ');
    const barW = cols >= 104 ? 22 : cols >= 76 ? 16 : cols >= 56 ? 12 : 8;
    const reset = `${C.bgHead}${C.text}`;
    const anim = set.progressAnimate;
    const pct = it.ratio == null ? null : Math.round(Math.max(0, Math.min(1, it.ratio)) * 100);
    const parts = [];

    if (it.kind === 'download') {
      parts.push(`${fgc(C.magenta, '↓')} ${fgc(C.alt, '下载')} ${fgc(C.text, String(it.name || '任务'))}`);
      const bar = renderBar(it.ratio == null ? null : it.ratio, barW, {
        theme: T, time: timeMs, animate: anim, reset, palette: 'download',
      });
      parts.push(`${bar} ${fgc(C.text, `${pct == null ? ' --' : String(pct).padStart(3)}%`)}`);
      // 与进度条口径一致：分子用「已处理（成功+失败）」，有失败再补败数
      const processed = (Number(it.done) || 0) + (Number(it.failed) || 0);
      let cnt = `${processed}/${it.total}${it.unit ? ` ${it.unit}` : ''}`;
      if (it.failed) cnt += ` 败${it.failed}`;
      parts.push(fgc(C.text, cnt));
      if (it.etaMs != null) parts.push(fgc(C.gray, `剩 ${etaShort(it.etaMs)}`));
      else if (it.done > 0 && pct != null && pct < 100) parts.push(fgc(C.gray, '估算中…'));
      // 「当前曲目」比校验/速度重要：窄屏先保住它，速度/校验放最后被截也能接受
      if (it.detail) parts.push(fgc(C.gray, truncate(it.detail, cols >= 100 ? 22 : 14)));
      if (it.verify) {
        const vb = renderBar(it.verify.ratio, Math.max(6, Math.min(10, Math.floor(barW / 2))), {
          theme: T, time: timeMs, animate: anim, reset, palette: 'job',
        });
        parts.push(`${fgc(C.gray, '校验')} ${vb} ${fgc(C.gray, `${Math.round(it.verify.ratio * 100)}%`)}`);
      }
      if (it.speed) parts.push(fgc(C.gray, `≈${Math.round(it.speed)}${it.unit || '首'}/分`));
    } else {
      const head = `${fgc(C.cyan, '⚙')} ${fgc(C.alt, String(it.name || '后台任务'))}`;
      parts.push(it.phase ? `${head}${sep}${fgc(C.gray, it.phase)}` : head);
      const bar = renderBar(it.ratio == null ? null : it.ratio, barW, {
        theme: T, time: timeMs, animate: anim, reset, palette: 'job',
      });
      parts.push(pct == null ? bar : `${bar} ${fgc(C.text, `${String(pct).padStart(3)}%`)}`);
      if (it.total) {
        parts.push(fgc(C.text, `${it.done}/${it.total}${it.unit ? ` ${it.unit}` : ''}`));
      }
      if (it.etaMs != null) parts.push(fgc(C.gray, `剩 ${etaShort(it.etaMs)}`));
      if (it.detail) parts.push(fgc(C.gray, truncate(String(it.detail), cols >= 100 ? 20 : 12)));
      if (it.extra) parts.push(fgc(C.gray, String(it.extra)));
      if (it.speed) parts.push(fgc(C.gray, `≈${Math.round(it.speed)}${it.unit || '首'}/分`));
    }
    let raw = `  ${parts.join(sep)}`;
    if (suffix) raw += `${sep}${fgc(C.gray, suffix)}`;
    // truncate 截断时会在结尾补 0m；这里补回「底色+正文色」，整行底色不断
    const fixed = truncate(raw, cols - 1).replace(/\x1b\[0m$/, reset);
    return `${C.bgHead}${padTo(fixed, cols - 1)}${C.reset}`;
  }

  /** 当前帧的进度区行（最多 3 行；任务多时末行追加「…还有 N 个」） */
  function buildLiveZone(st, cols, timeMs) {
    const set = state.settings;
    if (!set.progress) return [];
    const all = st && Array.isArray(st.progress) ? st.progress : [];
    if (!all.length) return [];
    const maxRows = Math.max(1, Math.min(3, state.rows - 9));
    const more = Math.max(0, all.length - maxRows);
    return all.slice(0, maxRows).map((it, i) => liveLine(
      it, cols, timeMs, more && i === maxRows - 1 ? `…还有 ${more} 个任务（/tasks /jobs）` : '',
    ));
  }

  /** 候选菜单行：一条横排，选中项用副色加粗，右边跟一句说明 */
  function menuLine(cols) {
    const m = state.menu;
    const selDesc = m.idx >= 0 && m.descs[m.idx] ? String(m.descs[m.idx].desc || '') : '';
    // 子命令/配色预设这类候选本身没写说明，就退回命令自己的说明（菜单背后是「在补什么」）
    const full = selDesc || String(m.cmdDesc || '');
    // 说明最多占 18 列：否则窄终端里候选全被挤掉、只剩一句说明（40 列时只剩「about… + 说明」）
    let desc = state.settings.menuDesc ? clipWidth(full, 18) : '';
    if (full && desc && desc.length < full.length) desc += '…';
    const descW = desc ? strWidth(desc) + 2 : 0;
    // 再给末尾的「+N」留 4 列，否则候选一多它就被 truncate 吃掉，看不出还剩几项
    const budget = Math.max(8, cols - 3 - descW - 4);
    // 选中项滚到最左：候选行只有一行，选中项被截在可视区外时，用户就只能看见输入框在变
    const from = m.idx > 0 ? m.idx : 0;
    const parts = [];
    let w = from > 0 ? 2 : 0;          // 前面的「… 」占 2 列
    let cut = -1;
    for (let i = from; i < m.items.length; i++) {
      const label = m.items[i];
      const cw = strWidth(label) + 2;
      if (w + cw > budget) { cut = i; break; }
      parts.push(i === m.idx ? `${C.alt}${C.bold}${label}${C.reset}${C.gray}` : label);
      w += cw;
    }
    if (cut >= 0) parts.push(`+${m.items.length - cut}`);
    const left = `  ${from > 0 ? '… ' : ''}${parts.join('  ')}`;
    const tail = desc ? `  ${C.ghost}${desc}${C.reset}` : '';
    // 合计不超过 cols-1：留 1 列，写满最后一列会触发终端自动换行（整屏上移，光标错位）
    return `${C.gray}${truncate(left, desc ? Math.max(8, cols - 3 - descW) : cols - 1)}${tail}${C.reset}`;
  }

  function render() {
    if (!state.running) return;
    const cols = state.cols;
    const rows = state.rows;
    const st = getStatus() || {};
    const zone = buildLiveZone(st, cols, Date.now());
    state.liveRows = zone.length;
    const pane = logRows();
    const out = [];

    // 标题栏：产品名用主题主色，右侧地址/内存用正文色（都在 surface0 底上）
    const set = state.settings;
    const memMB = st.memMB || 0;
    if (set.header) {
      const headLeft = ` ${C.main}${C.bold}${opts.title || 'qssx music tool'}${C.text}`;
      // 窄终端别把右侧塞满，否则左侧产品名会被挤掉（60 列时就只剩 URL 了）
      const rightParts = [st.url || ''];
      // 队列时长优先显示：这是用户要盯的信息，内存/级别/任务在窄屏先让位
      if (set.playTime && st.queueTime && st.queueTime.totalMs > 0) {
        const { playedMs, totalMs } = st.queueTime;
        // 「已播」这两个字必须留着：只写 32:20/45:37 时太容易被当成「当前这首歌播到哪了」。
        // playedMs 是真实累计已播（随机模式队列乱跳，靠索引算出来的是假的，todo 第 10 条），
        // totalMs 是队列总长。两个数不是「剩余」，所以不能写成倒计时。
        rightParts.push(`已播 ${fmtQueueTime(playedMs)}/${fmtQueueTime(totalMs)}`);
      }
      if (cols >= 80) rightParts.push(`${memMB}MB`);
      if (cols >= 100) rightParts.push(`级别:${logger.currentLevel()}`);
      if (cols >= 112 && st.tasks !== undefined) rightParts.push(`任务:${st.tasks}`);
      const headRight = rightParts.filter(Boolean).join('  ');
      // 中间那个空格必须显式写：标题正好填满可用宽度时（40 列的窄终端），
      // padTo 一个空格都不剩，标题会直接粘在地址上（`qssx music toolhttp://…`）
      const headText = `${padTo(headLeft, Math.max(1, cols - strWidth(headRight) - 3))} ${headRight} `;
      // 每行最多 cols-1 列：写满最后一列会触发终端自动换行，整屏会被顶上去一行（光标就错位了）
      out.push(`${C.bgHead}${C.text}${truncate(headText, cols - 1)}${C.reset}`);
    } else {
      out.push('');   // header=off：顶栏留空占位，日志区行数/输入行位置不变
    }

    // 日志面板
    const total = state.display.length;
    const maxFromBottom = Math.max(0, total - pane);
    if (state.scrollFromBottom > maxFromBottom) state.scrollFromBottom = maxFromBottom;
    const end = total - state.scrollFromBottom;
    const start = Math.max(0, end - pane);
    const visible = state.display.slice(start, end);
    const padTop = pane - visible.length;
    for (let i = 0; i < padTop; i++) out.push('');
    for (const line of visible) {
      const color = LEVEL_COLOR[line.level] || C.reset;
      const isCli = line.mod === 'cli';
      const text = `${isCli ? C.main : color}${truncate(line.text, cols - 1)}${C.reset}`;
      out.push(text);
    }

    // 实时任务进度区：紧贴日志区下方（占 N 行，日志区相应少 N 行）
    for (const line of zone) out.push(line);

    // 候选菜单（Tab 打开时占一行，日志区自动让出一行）
    if (menuOpen()) out.push(menuLine(cols));

    // 输入行
    // 提示符用主题副色（#E890B0）；字符仍是 ASCII `> ` —— dingbat 是「东亚模糊宽度」，
    // 有的终端按 1 列、有的按 2 列，放在提示符位置会让光标列算错，所以只出现在标题/状态栏
    const prompt = `${C.alt}${C.bold}> ${C.reset}`;
    // 留 1 列余量：写满最后一列会触发自动换行，整屏上移，光标就错位
    const avail = Math.max(4, cols - 3);
    // 输入过长时，只显示光标附近的窗口
    let shown = state.input;
    let cur = state.cursor;
    const wAll = strWidth(shown);
    if (wAll > avail) {
      // 从左侧裁掉多余部分（按字符逐个裁，保证宽度不超）
      let cut = 0;
      let w = wAll;
      while (w > avail - 1 && cut < shown.length) {
        w -= charWidth(shown.codePointAt(cut));
        cut++;
      }
      shown = shown.slice(cut);
      cur = Math.max(0, cur - cut);
    }
    // 光标后的浅色提示（fish 的 autosuggestion）：只在光标贴行尾、且没开菜单时画；
    // 剩余列不够就截断，绝不写到最后一列（会触发自动换行，整屏顶上去）
    let inputLine = `${prompt}${truncate(shown, avail)}`;
    const ghost = (menuOpen() || !set.ghost) ? '' : state.ghost;
    if (ghost) {
      const room = avail - strWidth(shown);
      if (room > 0) inputLine += `${C.ghost}${clipWidth(ghost, room)}`;
    }
    out.push(`${inputLine}${C.reset}`);

    // 状态栏：日志面板状态 + 当前播放（CLI 也能看见在放什么）
    // 状态栏底色由 BAR_BG 提供，段内只换前景色 —— 不能在这里 0m，否则后面的底色会被清掉
    const paused = state.paused ? `${C.yellow}⏸ 暂停${C.gray}` : `${C.green}▶ 跟随${C.gray}`;
    const atBottom = state.scrollFromBottom === 0;
    const filt = state.filter ? `过滤:${state.filter}` : '过滤:全部';
    const pos = `${atBottom ? '底部' : `↑${state.scrollFromBottom}行`}`;
    const n = st.now;
    const q = st.queue;
    const queueTag = q && q.total ? ` [${q.index >= 0 ? q.index + 1 : '-'}/${q.total} ${q.modeText}]` : '';
    const music = n && n.active
      ? `${C.alt}${n.playing ? '❥' : '⏸'}${C.gray} ${truncate(n.name || '', 16)} ${mmss(n.positionMs)}/${mmss(n.durationMs)}${queueTag}`
      : `${C.alt}${theme.symbols.heart}${C.gray} 未播放${queueTag}`;
    const hint = completer ? HINT_TAB : HINT_BASE;
    // 状态栏分段按 ui.tui 开关拼：playback 控制当前曲目段，hints 控制快捷键段
    let bar = ` ${paused}  ${filt}  ${pos}  ${total}行`;
    if (set.playback) bar += `  ·  ${music}`;
    if (set.hints) bar += `  ·  ${hint}`;
    out.push(`${BAR_BG}${truncate(bar, cols - 1)}${C.reset}`);

    // 一次性写屏：光标归位 + 逐行清空到行尾
    let frame = `${ESC}H`;
    for (let i = 0; i < rows; i++) {
      frame += `${out[i] === undefined ? '' : out[i]}${ESC}K`;
      if (i < rows - 1) frame += '\r\n';
    }
    // 把光标放回输入行对应列（全角按 2 列算）
    const inputRow = rows - 1;                     // 1-based，倒数第二行
    const cursorCol = 3 + strWidth(shown.slice(0, cur));
    frame += `${ESC}${inputRow};${Math.max(1, Math.min(cols - 1, cursorCol))}H`;
    try {
      state.stdout.write(frame);
    } catch (e) { /* 输出被管道断开时忽略 */ }
  }

  // ---------- 键处理 ----------
  function submit() {
    const line = state.input.trim();
    state.input = '';
    state.cursor = 0;
    state.histIdx = -1;
    if (line) {
      // 连续重复的命令不重复入历史：否则连按两次 ↑ 会看到同一行两次，像是按键没反应
      if (state.history[state.history.length - 1] !== line) state.history.push(line);
      const histCap = Math.max(5, state.settings.historySize);
      if (state.history.length > histCap) state.history.splice(0, state.history.length - histCap);
    }
    markDirty();
    if (line) {
      Promise.resolve(onCommand(line)).catch((e) => {
        logger.child('cli').error(`命令执行异常：${e && e.message}`);
        markDirty();
      });
    }
  }

  function handleKey(str, key) {
    if (key.ctrl && key.name === 'c') { stop(true); return; }
    // Tab / Shift+Tab：补全。菜单开着时是在候选间循环（不再重新算候选）
    if (key.name === 'tab') { tabTouched = true; handleTab(!!key.shift); return; }
    // Esc：收起候选菜单（ghost 保留，光标后那段浅色提示不算「打开」了东西）
    if (key.name === 'escape') {
      if (state.menu) { state.menu = null; markDirty(); }
      return;
    }
    if (key.ctrl && key.name === 'p') {
      state.paused = !state.paused;
      if (state.paused) state.scrollFromBottom = 0;
      markDirty();
      return;
    }
    if (key.ctrl && key.name === 'l') {
      state.entries = [];
      state.display = [];
      state.scrollFromBottom = 0;
      logger.clear();
      markDirty();
      return;
    }
    if (key.ctrl && key.name === 'f') {
      const idx = FILTER_CYCLE.indexOf(state.filter);
      state.filter = FILTER_CYCLE[(idx + 1) % FILTER_CYCLE.length];
      rebuildDisplay();
      markDirty();
      return;
    }
    if (key.ctrl && key.name === 'e') {
      state.paused = false;
      state.scrollFromBottom = 0;
      markDirty();
      return;
    }
    // Ctrl+T：播放/暂停；Ctrl+N / Ctrl+B：下一首 / 上一首
    if (key.ctrl && key.name === 't') {
      if (typeof opts.onTogglePlay === 'function') {
        Promise.resolve()
          .then(() => opts.onTogglePlay())
          .catch((e) => logger.child('cli').warn(`播放切换失败：${(e && e.message) || e}`));
      }
      return;
    }
    if (key.ctrl && key.name === 'n') {
      if (typeof opts.onNext === 'function') {
        Promise.resolve()
          .then(() => opts.onNext())
          .catch((e) => logger.child('cli').warn(`下一首失败：${(e && e.message) || e}`));
      }
      return;
    }
    if (key.ctrl && key.name === 'b') {
      if (typeof opts.onPrev === 'function') {
        Promise.resolve()
          .then(() => opts.onPrev())
          .catch((e) => logger.child('cli').warn(`上一首失败：${(e && e.message) || e}`));
      }
      return;
    }
    if (key.name === 'pageup') {
      state.paused = true;
      state.scrollFromBottom = Math.min(
        state.display.length,
        state.scrollFromBottom + logRows(),
      );
      markDirty();
      return;
    }
    if (key.name === 'pagedown') {
      state.scrollFromBottom = Math.max(0, state.scrollFromBottom - logRows());
      markDirty();
      return;
    }
    if (key.name === 'return' || key.name === 'enter') { submit(); return; }
    if (key.name === 'backspace') {
      if (state.cursor > 0) {
        state.input = state.input.slice(0, state.cursor - 1) + state.input.slice(state.cursor);
        state.cursor--;
        markDirty();
      }
      return;
    }
    if (key.name === 'delete') {
      state.input = state.input.slice(0, state.cursor) + state.input.slice(state.cursor + 1);
      markDirty();
      return;
    }
    if (key.name === 'left') {
      if (state.cursor > 0) { state.cursor--; markDirty(); }
      return;
    }
    if (key.name === 'right') {
      if (state.cursor < state.input.length) { state.cursor++; markDirty(); }
      return;
    }
    if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
      state.cursor = 0; markDirty(); return;
    }
    if (key.name === 'end') {
      state.cursor = state.input.length; markDirty(); return;
    }
    if (key.ctrl && key.name === 'u') {
      state.input = state.input.slice(state.cursor);
      state.cursor = 0;
      markDirty();
      return;
    }
    if (key.name === 'up') {
      if (!state.history.length) return;
      if (state.histIdx === -1) state.histIdx = state.history.length;
      state.histIdx = Math.max(0, state.histIdx - 1);
      state.input = state.history[state.histIdx] || '';
      state.cursor = state.input.length;
      markDirty();
      return;
    }
    if (key.name === 'down') {
      if (state.histIdx === -1) return;
      state.histIdx++;
      if (state.histIdx >= state.history.length) {
        state.histIdx = -1;
        state.input = '';
      } else {
        state.input = state.history[state.histIdx] || '';
      }
      state.cursor = state.input.length;
      markDirty();
      return;
    }
    // 可打印字符（含中文：key.sequence 是完整字符串）
    if (!key.ctrl && !key.meta && str && str >= ' ' && key.name !== 'tab') {
      state.input = state.input.slice(0, state.cursor) + str + state.input.slice(state.cursor);
      state.cursor += str.length;
      markDirty();
    }
  }

  // ---------- 进度条动画（只在有进行中任务时刷新，闲着不占 CPU） ----------
  function startAnim() {
    if (animTimer) return;
    if (!state.settings.progress || !state.settings.progressAnimate) return;
    animTimer = setInterval(() => {
      if (!state.running) return;
      if (dirty) return;                      // 已有待重绘帧，不抢
      if (!state.settings.progress || !state.settings.progressAnimate) return;
      let st = null;
      try { st = getStatus() || {}; } catch (e) { return; }
      const live = Array.isArray(st.progress) ? st.progress : [];
      if (!live.length) return;               // 没任务就什么都不做
      render();
    }, 120);
    if (animTimer.unref) animTimer.unref();
  }

  function stopAnim() {
    if (animTimer) { clearInterval(animTimer); animTimer = null; }
  }

  // ---------- 生命周期 ----------
  function measure() {
    state.cols = process.stdout.columns || 80;
    state.rows = process.stdout.rows || 24;
    if (state.rows < 8) state.rows = 8;
  }

  function start(startOpts = {}) {
    if (state.running) return true;
    if (!process.stdout.isTTY || !process.stdin.isTTY) return false;

    state.running = true;
    process.stdout.write(`${ESC}?1049h`);   // 备用屏幕
    process.stdout.write(`${ESC}?25l`);     // 先藏光标，渲染后再放出来
    measure();

    // 初始内容：把已有缓冲读进来（条数不超过面板自己的 maxEntries）
    state.entries = (logger.recent({ limit: Math.max(800, state.settings.maxEntries) }) || []).slice(-state.settings.maxEntries);
    // 启动画面在 start 之前就准备好了，这里并进初始内容 —— 第一帧就完整，
    // 不会出现「先画空顶栏、再补一大块图」的闪动。
    const intro = String(startOpts.intro || '').trim();
    if (intro) {
      state.entries.push({ t: Date.now(), level: 'info', mod: 'cli', msg: intro });
    }
    rebuildDisplay();
    state.scrollFromBottom = 0;
    state.unsub = logger.subscribe(onLog);

    readline.emitKeypressEvents(process.stdin);
    try { process.stdin.setRawMode(true); } catch (e) { /* 终端不支持就算了 */ }
    process.stdin.resume();
    keyHandler = (str, key) => onKey(str, key || { name: '', ctrl: false, meta: false });
    process.stdin.on('keypress', keyHandler);

    process.stdout.on('resize', onResize);
    process.stdout.write(`${ESC}?25h`);
    render();
    startAnim();
    return true;
  }

  function onResize() {
    measure();
    rebuildDisplay();
    try { process.stdout.write(`${ESC}2J`); } catch (e) { /* 忽略 */ }
    dirty = false;
    render();
  }

  function stop(exitProcess = false) {
    if (!state.running) {
      if (exitProcess) onExit();
      return;
    }
    state.running = false;
    if (timer) { clearTimeout(timer); timer = null; }
    stopAnim();
    if (state.unsub) { try { state.unsub(); } catch (e) { /* 忽略 */ } state.unsub = null; }
    if (keyHandler) { try { process.stdin.off('keypress', keyHandler); } catch (e) { /* 忽略 */ } keyHandler = null; }
    try { process.stdout.off('resize', onResize); } catch (e) { /* 忽略 */ }
    try { if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch (e) { /* 忽略 */ }
    try {
      process.stdout.write(`${ESC}?25h`);   // 恢复光标
      process.stdout.write(`${ESC}?1049l`); // 退出备用屏幕（原屏幕内容还在）
    } catch (e) { /* 忽略 */ }
    if (exitProcess) onExit();
  }

  return {
    start,
    stop,
    redraw: markDirty,
    isActive: () => state.running,
    setInput: (text) => {
      state.input = text;
      state.cursor = text.length;
      state.menu = null;
      refreshGhost();
      markDirty();
    },
    setFilter: (lv) => { state.filter = lv || ''; rebuildDisplay(); markDirty(); },
    setPaused: (v) => {
      state.paused = !!v;
      if (!state.paused) state.scrollFromBottom = 0;
      markDirty();
    },
    clearPanel: () => {
      state.entries = [];
      state.display = [];
      state.scrollFromBottom = 0;
      markDirty();
    },
    /** 热更新面板设置（/tui 用）：合并、重排显示、立即重绘 */
    applySettings: (patch) => {
      state.settings = normalizeSettings(patch, state.settings);
      // maxEntries 缩小后立刻裁掉多出来的原始终条目
      const entCap = Math.max(50, state.settings.maxEntries);
      if (state.entries.length > entCap) state.entries.splice(0, state.entries.length - entCap);
      const histCap = Math.max(5, state.settings.historySize);
      if (state.history.length > histCap) state.history.splice(0, state.history.length - histCap);
      rebuildDisplay();
      markDirty();
      if (state.settings.progress && state.settings.progressAnimate) startAnim();
      else stopAnim();
      return { ...state.settings };
    },
    getSettings: () => ({ ...state.settings }),
    state,
  };
}

module.exports = { createTui, strWidth, truncate, padTo, wrapLine, fmtQueueTime, normalizeSettings, TUI_DEFAULTS };
