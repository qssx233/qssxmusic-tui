'use strict';
/**
 * 统一日志（内存环形缓冲 + 控制台 + 按天落盘 + SSE 订阅）
 *
 * 设计目标：**不改动现有 49 处 console 调用**也能全部收进日志面板。
 * 启动时调用 `hookConsole()` 接管 console.log/info/warn/error/debug：
 *   - 仍然照常打印到控制台（行首加上时间/级别）
 *   - 同时压进环形缓冲，供 /api/logs 与 /api/logs/stream 读取
 *   - `[netease] xxx`、`[proxy] xxx` 这种前缀会被自动解析成「模块」标签
 *
 * 落盘：`data/logs/app-YYYY-MM-DD.log`，默认保留 7 天，可配 log.file=false 关掉。
 * 级别：config.log.level（debug/info/warn/error）或环境变量 NETEASE_LOG_LEVEL。
 *       默认 info——控制台不会突然变吵；要排查就切 debug。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { AsyncLocalStorage } = require('async_hooks');
const config = require('./config');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const LEVEL_NAMES = { 10: 'debug', 20: 'info', 30: 'warn', 40: 'error' };
const MSG_MAX = 8000; // 单条最大字符（防止超长堆栈把缓冲撑爆）

// 内存缓冲上限：环境变量 NETEASE_LOG_BUFFER 最优先，其次 config.log.maxEntries（默认 3000）。
// 每次写入都要判断，所以配置值缓存 1 秒，避免每条日志都去 stat 配置文件。
let _bufMax = 0;
let _bufMaxAt = 0;
function resetBufferCache() { _bufMax = 0; _bufMaxAt = 0; }

function bufferMax() {
  const fromEnv = Number(process.env.NETEASE_LOG_BUFFER);
  if (fromEnv > 0) return Math.max(200, Math.min(50000, Math.round(fromEnv)));
  const now = Date.now();
  if (_bufMax && now - _bufMaxAt < 1000) return _bufMax;
  _bufMaxAt = now;
  let n = 3000;
  try {
    const c = config.load();
    const v = Number(c && c.log && c.log.maxEntries);
    if (Number.isFinite(v) && v > 0) n = v;
  } catch (e) { /* 配置坏了用默认 */ }
  _bufMax = Math.max(200, Math.min(20000, Math.round(n)));
  return _bufMax;
}

const LOG_DIR = path.join(config.ROOT, 'data', 'logs');

let seq = 0;
const buffer = [];              // { id, t, level, mod, msg }
const subscribers = new Set();  // (entry) => void
let fileReady = false;
let writeChain = Promise.resolve();
let hooked = false;
let muted = false;              // true = 不往控制台打印（TUI 模式下由面板负责显示）

// 链路上下文（reqId / songId / op）：一次请求或一条命令里的所有日志自动带上，
// 不用每个调用点都手动 child({reqId})。AsyncLocalStorage 对 Promise/回调链同样有效。
const traceStore = new AsyncLocalStorage();
function runWith(context, fn) {
  return traceStore.run({ ...(traceStore.getStore() || {}), ...(context || {}) }, fn);
}
function currentContext() { return traceStore.getStore() || {}; }
function traceSuffix() {
  const c = traceStore.getStore() || {};
  const parts = [];
  if (c.reqId) parts.push(`req=${c.reqId}`);
  if (c.songId) parts.push(`song=${c.songId}`);
  if (c.op) parts.push(`op=${c.op}`);
  return parts.length ? ` [${parts.join(' ')}]` : '';
}

/** TUI 模式用：静音控制台输出，但缓冲/落盘/SSE 订阅照常，日志面板因此不受影响 */
function setConsoleMuted(v) {
  muted = !!v;
  return muted;
}

function isConsoleMuted() { return muted; }

/** 读取配置里的日志级别（容错：配置缺失/非法都退回 info） */
function cfgLevel() {
  const fromEnv = process.env.NETEASE_LOG_LEVEL;
  const fromCfg = (() => {
    try {
      const c = config.load();
      return c && c.log && c.log.level;
    } catch (e) { return ''; }
  })();
  const v = String(fromEnv || fromCfg || 'info').toLowerCase();
  return LEVELS[v] ? v : 'info';
}

let level = cfgLevel();

function currentLevel() { return level; }

function setLevel(next) {
  const v = String(next || '').toLowerCase();
  if (!LEVELS[v]) return { ok: false, error: `未知日志级别：${next}（可选 debug/info/warn/error）` };
  level = v;
  // 级别切换本身也要记一笔，方便回看「从哪一刻开始开 debug 的」
  write('info', 'logger', `日志级别切换为 ${v}`);
  return { ok: true, level };
}

function fileEnabled() {
  try {
    const c = config.load();
    return !(c && c.log && c.log.file === false);
  } catch (e) { return true; }
}

function keepDays() {
  try {
    const c = config.load();
    const n = c && c.log && Number(c.log.keepDays);
    return n > 0 ? n : 7;
  } catch (e) { return 7; }
}

// ---------- 格式化 ----------
function pad(n, w = 2) { return String(n).padStart(w, '0'); }

function clockOf(t) {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function dateKey(t = Date.now()) {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 把 console 的多个参数拼成一行可读文本（Error 取 stack，对象转 JSON） */
function formatArgs(args) {
  const parts = [];
  for (const a of args) {
    if (a === null || a === undefined) { parts.push(String(a)); continue; }
    if (a instanceof Error) { parts.push(a.stack || `${a.name}: ${a.message}`); continue; }
    if (typeof a === 'object') {
      try { parts.push(JSON.stringify(a)); } catch (e) { parts.push(String(a)); }
      continue;
    }
    parts.push(String(a));
  }
  const s = parts.join(' ');
  return s.length > MSG_MAX ? `${s.slice(0, MSG_MAX)}…(已截断 ${s.length - MSG_MAX} 字符)` : s;
}

/** `[netease] 出错了` -> { mod: 'netease', msg: '出错了' } */
function splitModule(text) {
  const m = /^\s*\[([\w.:\-/ ]{1,24})\]\s*/.exec(text);
  if (!m) return { mod: 'app', msg: text };
  return { mod: m[1].trim(), msg: text.slice(m[0].length) };
}

// ---------- 落盘 ----------
function ensureFileReady() {
  if (fileReady) return;
  fileReady = true;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    pruneOldFiles();
  } catch (e) { /* 目录建不了就只走控制台 */ }
}

function pruneOldFiles() {
  const keep = keepDays();
  const cutoff = Date.now() - keep * 86400000;
  let names = [];
  try { names = fs.readdirSync(LOG_DIR); } catch (e) { return; }
  for (const name of names) {
    if (!/^app-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue;
    const p = path.join(LOG_DIR, name);
    try {
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    } catch (e) { /* 单个文件失败忽略 */ }
  }
}

/** 异步追加，串行队列避免同文件并发写乱序；失败静默（不能因为写日志拖垮服务） */
function appendFile(line) {
  if (!fileEnabled()) return;
  ensureFileReady();
  const p = path.join(LOG_DIR, `app-${dateKey()}.log`);
  writeChain = writeChain
    .then(() => fs.promises.appendFile(p, line, 'utf-8'))
    .catch(() => { /* 磁盘满/权限问题忽略 */ });
}

// ---------- 核心写入 ----------
function write(lv, mod, msg) {
  const l = LEVELS[lv] ? lv : 'info';
  const trace = traceStore.getStore() || {};
  const entry = {
    id: ++seq,
    t: Date.now(),
    level: l,
    mod: mod || 'app',
    msg: String(msg == null ? '' : msg),
  };
  if (trace.reqId) entry.reqId = trace.reqId;
  if (trace.songId) entry.songId = trace.songId;
  if (trace.op) entry.op = trace.op;

  // 缓冲策略：info 及以上常驻；debug 只有在「当前级别=debug」时才进缓冲，
  // 否则高频调试日志会把 info 挤出去，出问题时反而看不到关键几行。
  const keep = LEVELS[l] >= LEVELS.info || level === 'debug';
  if (!keep) return entry;

  buffer.push(entry);
  const cap = bufferMax();
  if (buffer.length > cap) buffer.splice(0, buffer.length - cap);

  if (LEVELS[l] >= LEVELS[level]) {
    const line = `[${clockOf(entry.t)}] ${l.toUpperCase().padEnd(5)} [${entry.mod}]${traceSuffix()} ${entry.msg}`;
    appendFile(line.replace(/\n/g, '\n    ') + '\n');
  }

  for (const fn of subscribers) {
    try { fn(entry); } catch (e) { /* 单个订阅者异常不影响其它 */ }
  }
  return entry;
}

// ---------- console 接管 ----------
let originals = null;

function hookConsole() {
  if (hooked) return;
  hooked = true;
  originals = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug.bind(console),
  };
  const route = (lv) => (...args) => {
    const text = formatArgs(args);
    const { mod, msg } = splitModule(text);
    const entry = write(lv, mod, msg);
    // 控制台照旧输出：级别低于当前阈值就静默（避免 debug 噪音刷屏）；
    // TUI 模式（muted）下完全不打印，交给日志面板渲染，否则会撕裂屏幕。
    if (!muted && LEVELS[lv] >= LEVELS[level]) {
      const line = `[${clockOf(entry.t)}] ${lv.toUpperCase().padEnd(5)} [${mod}]${traceSuffix()} ${msg}`;
      (originals[lv] || originals.log)(line);
    }
    return undefined;
  };
  console.log = route('info');
  console.info = route('info');
  console.warn = route('warn');
  console.error = route('error');
  console.debug = route('debug');
}

/** 原始控制台（日志模块自己打 banner 时用，避免被自己接管后重复记录） */
function raw() { return originals || console; }

/** 显式写日志（模块内部用，不走 console 也能进缓冲） */
function child(mod) {
  const tag = mod || 'app';
  const print = (lv, line) => { if (!muted && LEVELS[lv] >= LEVELS[level]) line(); };
  const lineFor = (lv, m) => `[${clockOf(Date.now())}] ${lv.padEnd(5)} [${tag}]${traceSuffix()} ${m}`;
  return {
    // debug 以前只进缓冲/落盘、从不打控制台：切到 --level=debug 却看不到任何调试输出。
    // 现在和 info/warn/error 一致：级别够就打印（info 级别下依然静默）。
    debug: (m) => { print('debug', () => raw().debug(lineFor('DEBUG', m))); write('debug', tag, m); },
    info: (m) => { print('info', () => raw().log(lineFor('INFO', m))); write('info', tag, m); },
    warn: (m) => { print('warn', () => raw().warn(lineFor('WARN', m))); write('warn', tag, m); },
    error: (m) => { print('error', () => raw().error(lineFor('ERROR', m))); write('error', tag, m); },
  };
}

// ---------- 查询 ----------
/** 按条件取日志（默认取最近 300 条，从旧到新） */
function recent(opts = {}) {
  const since = Number(opts.since) || 0;
  const limit = Math.min(Math.max(Number(opts.limit) || 300, 1), bufferMax());
  const minLv = opts.level && LEVELS[opts.level] ? LEVELS[opts.level] : 0;
  const mod = opts.mod ? String(opts.mod) : '';
  const q = opts.q ? String(opts.q).toLowerCase() : '';
  const reqId = opts.reqId ? String(opts.reqId) : '';

  let out = buffer.filter((e) => {
    if (e.id <= since) return false;
    if (reqId && e.reqId !== reqId) return false;
    if (minLv && LEVELS[e.level] < minLv) return false;
    if (mod && e.mod !== mod) return false;
    if (q && !(e.msg.toLowerCase().includes(q) || e.mod.toLowerCase().includes(q))) return false;
    return true;
  });
  if (out.length > limit) out = out.slice(out.length - limit);
  return out;
}

function stats() {
  const counts = { debug: 0, info: 0, warn: 0, error: 0 };
  const mods = {};
  for (const e of buffer) {
    counts[e.level] = (counts[e.level] || 0) + 1;
    mods[e.mod] = (mods[e.mod] || 0) + 1;
  }
  return {
    level,
    bufferSize: buffer.length,
    bufferMax: bufferMax(),
    lastId: seq,
    counts,
    modules: Object.entries(mods).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([m, n]) => ({ mod: m, count: n })),
    file: { enabled: fileEnabled(), dir: LOG_DIR, keepDays: keepDays() },
  };
}

function clear() {
  buffer.length = 0;
  return { ok: true };
}

/** SSE 订阅：返回取消函数 */
function subscribe(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

/** 启动 banner 之类的一次性信息（走原生 console，不进缓冲） */
function banner(lines) {
  for (const l of lines) raw().log(l);
}

module.exports = {
  LEVELS,
  runWith,
  currentContext,
  bufferMax,
  resetBufferCache,
  hookConsole,
  setConsoleMuted,
  isConsoleMuted,
  child,
  setLevel,
  currentLevel,
  recent,
  stats,
  clear,
  subscribe,
  banner,
  clockOf,
  logDir: LOG_DIR,
  systemInfo: () => ({
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    uptimeSec: Math.round(process.uptime()),
    hostname: os.hostname(),
    cpus: os.cpus().length,
    memMB: Math.round(process.memoryUsage().rss / 1048576),
  }),
};
