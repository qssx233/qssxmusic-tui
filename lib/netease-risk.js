'use strict';
/**
 * 网易云风控防护层（lib/netease-risk.js）
 *
 * 把 docs/风控调研-460-解决方案-2026-12-19.md §4.2 的方案落成一个独立模块，
 * 由 lib/netease.js 的请求层调用，不直接发任何网络请求：
 *   1. 身份档位：pc / iphone / android / web，Cookie 字段与 UA 描述同一个客户端；
 *   2. 设备指纹：按账号持久化 _ntes_nuid / _ntes_nnid / WNMCID / deviceId / NMTID（data/netease-fingerprints.json）；
 *   3. 匿名 token：保存自举拿到的 MUSIC_A，匿名请求时注入 Cookie；
 *   4. 调度器：所有网易请求排队——读/写最小间隔 + 并发上限 + 405 降速窗口；
 *   5. 熔断器：任一请求 -460 → 全局冷却（30s 起指数加倍，上限 15min）+ 通道级冷却（接口×协议×身份），
 *      冷却状态落盘 data/netease-risk.json，CLI / Web / 重启共享；
 *   6. 统计：按「接口|协议|身份」记 24h 内的 ok / -460 / -405 / 其他，供 /api/health 与排障查看。
 *
 * 约定：任何日志与状态文件都不写 cookie / token 明文（指纹文件只存设备指纹与匿名 token）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const config = require('./config');

const DATA_DIR = path.join(config.ROOT, 'data');
const FP_FILE = path.join(DATA_DIR, 'netease-fingerprints.json');
const RISK_FILE = path.join(DATA_DIR, 'netease-risk.json');

const RC_DEFAULTS = {
  enabled: true,
  identity: 'auto',
  readIntervalMs: 200,
  writeIntervalMs: 500,
  maxConcurrent: 2,
  cooldownMs: 30000,
  maxCooldownMs: 15 * 60 * 1000,
  channelCooldownMs: 10 * 60 * 1000,
  slowMs: 60000,
  slowFactor: 3,
  songChannels: ['weapi', 'iphone', 'pc', 'legacy'],
};

const COOKIE_ATTRS = /^(max-age|expires|path|domain|httponly|secure|samesite|priority|version|comment|partitioned)$/i;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 与 NCMAPI util/request.js 的 userAgentMap / osMap 对齐的自洽身份档位 */
const IDENTITIES = {
  pc: {
    id: 'pc',
    cookie: {
      os: 'pc',
      osver: 'Microsoft-Windows-10-Professional-build-19045-64bit',
      appver: '3.1.17.204416',
      channel: 'netease',
    },
    ua: 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.1.29.205117',
  },
  iphone: {
    id: 'iphone',
    cookie: { os: 'iphone', osver: '16.2', appver: '9.0.90', channel: 'distribution' },
    ua: 'NeteaseMusic 9.0.90/5038 (iPhone; iOS 16.2; zh_CN)',
  },
  android: {
    id: 'android',
    cookie: { os: 'android', osver: '14', appver: '8.20.20.231215173437', channel: 'xiaomi' },
    ua: 'NeteaseMusic/9.5.61.260802021928(9005061);Dalvik/2.1.0 (Linux; U; Android 12; HBN-AL00 Build/cd737a2.0)',
  },
  // weapi 网页协议：不覆写 os 字段、不指定 UA（走 NCMAPI 的浏览器 UA）
  web: { id: 'web', cookie: {}, ua: '' },
};

function rcOf(cfg) {
  const rc = cfg && typeof cfg === 'object' ? cfg.riskControl : null;
  return { ...RC_DEFAULTS, ...(rc && typeof rc === 'object' ? rc : {}) };
}

function ensureDataDir() {
  try { if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { /* 写文件时再报 */ }
}

function stampOf(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}|${st.size}`;
  } catch (e) {
    return 'missing';
  }
}

function writeJsonAtomic(file, obj) {
  ensureDataDir();
  const tmp = `${file}.${process.pid}.tmp`;
  const text = JSON.stringify(obj, null, 2);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(tmp, text, 'utf-8');
      fs.renameSync(tmp, file);
      return true;
    } catch (e) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e2) { /* 忽略 */ }
    }
  }
  return false;
}

// ---------- 1. 身份档位 ----------

/**
 * 选出本次请求的客户端身份。
 * opts.crypto === 'weapi' → web（网页协议，保持 NCMAPI 默认浏览器 UA）；
 * 否则按 config.riskControl.identity：auto = 读请求 pc / 写请求 iphone。
 */
function resolveIdentity(cfg, opts = {}) {
  if (opts.crypto === 'weapi' && !opts.identity) return IDENTITIES.web;
  const rc = rcOf(cfg);
  let id = String(opts.identity || rc.identity || 'auto').toLowerCase();
  if (id === 'auto') id = (opts.kind === 'write') ? 'iphone' : 'pc';
  return IDENTITIES[id] || IDENTITIES.pc;
}

/** Cookie 字符串 → Map（去掉浏览器属性项；重复键保留最后一个） */
function parseCookie(raw) {
  const map = new Map();
  if (!raw) return map;
  if (typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined && v !== null && v !== '') map.set(String(k), String(v));
    }
    return map;
  }
  for (const piece of String(raw).split(';')) {
    const seg = piece.trim();
    if (!seg) continue;
    const i = seg.indexOf('=');
    if (i <= 0) continue;
    const name = seg.slice(0, i).trim();
    const val = seg.slice(i + 1).trim();
    if (!name || !val || COOKIE_ATTRS.test(name)) continue;
    map.set(name, val);
  }
  return map;
}

/**
 * 给用户保存的 cookie 追加/覆盖身份字段与设备指纹（不改写用户配置，只在本次请求生效）。
 * @param {string} rawCookie 配置里的原始 cookie
 * @param {object|string} identity IDENTITIES 里的对象或 id
 * @param {object} fp 设备指纹记录
 * @param {{anonymousToken?:string}} [opts]
 */
function decorateCookie(rawCookie, identity, fp, opts = {}) {
  const map = parseCookie(rawCookie);
  const id = typeof identity === 'string' ? IDENTITIES[identity] : identity;
  if (id && id.cookie) {
    for (const [k, v] of Object.entries(id.cookie)) map.set(k, v);
  }
  if (fp) {
    if (fp.nuid) {
      map.set('_ntes_nuid', fp.nuid);
      map.set('_ntes_nnid', fp.nnid || `${fp.nuid},${fp.createdAt || Date.now()}`);
    }
    if (fp.wnmcid) map.set('WNMCID', fp.wnmcid);
    if (fp.deviceId) map.set('deviceId', fp.deviceId);
    if (fp.nmtid) map.set('NMTID', fp.nmtid);
  }
  if (!map.get('MUSIC_U') && !map.get('MUSIC_A') && opts.anonymousToken) {
    map.set('MUSIC_A', opts.anonymousToken);
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

// ---------- 2. 设备指纹持久化 ----------

function emptyFpData() {
  return { version: 1, accounts: {}, anonymous: { token: '', at: 0 } };
}

function normalizeFpData(raw) {
  const d = emptyFpData();
  if (!raw || typeof raw !== 'object') return d;
  if (raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)) d.accounts = raw.accounts;
  if (raw.anonymous && typeof raw.anonymous === 'object' && typeof raw.anonymous.token === 'string') {
    d.anonymous = { token: raw.anonymous.token, at: Number(raw.anonymous.at) || 0 };
  }
  return d;
}

let fpCache = { stamp: '', data: null };

function readFpFresh() {
  try {
    if (fs.existsSync(FP_FILE)) return normalizeFpData(JSON.parse(fs.readFileSync(FP_FILE, 'utf-8')));
  } catch (e) { /* 坏文件按空处理 */ }
  return emptyFpData();
}

function loadFp() {
  const stamp = stampOf(FP_FILE);
  if (fpCache.data && fpCache.stamp === stamp) return fpCache.data;
  fpCache = { stamp, data: readFpFresh() };
  return fpCache.data;
}

function writeFp(data) {
  const ok = writeJsonAtomic(FP_FILE, data);
  fpCache = { stamp: ok ? stampOf(FP_FILE) : 'missing', data };
  return ok;
}

function randomHex(n) {
  return crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n);
}

function genDeviceId() {
  const chars = '0123456789ABCDEF';
  const buf = crypto.randomBytes(52);
  let out = '';
  for (let i = 0; i < 52; i++) out += chars[buf[i] % 16];
  return out;
}

function genWnmcid(now) {
  const chars = 'abcdefghijklmnopqrstuvwxyz';
  const buf = crypto.randomBytes(6);
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[buf[i] % 26];
  return `${s}.${now}.01.0`;
}

function newFingerprint(now = Date.now()) {
  const nuid = randomHex(32);
  return {
    nuid,
    nnid: `${nuid},${now}`,
    wnmcid: genWnmcid(now),
    deviceId: genDeviceId(),
    nmtid: '',
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 账号指纹键：已登录 cookie 匹配 accounts.json 里的账号 → uid:<userId>（重登换 cookie 也保持同一套指纹）；
 * 匹配不到退回 MUSIC_U 的哈希；未登录统一 anon。
 */
function accountKey(cookie) {
  const map = parseCookie(cookie);
  const mu = map.get('MUSIC_U') || '';
  if (!mu) return 'anon';
  try {
    const accounts = require('./accounts');
    const all = typeof accounts.loadAll === 'function' ? accounts.loadAll() : null;
    const norm = config.normalizeCookie(cookie);
    const hit = all && Array.isArray(all.accounts) ? all.accounts.find((a) => a && a.cookie && a.cookie === norm) : null;
    if (hit && hit.userId) return `uid:${hit.userId}`;
  } catch (e) { /* accounts.json 不可读时退回哈希 */ }
  return `mu:${crypto.createHash('sha256').update(mu).digest('hex').slice(0, 16)}`;
}

/** 取当前 cookie 对应的设备指纹；首次调用生成并落盘，之后保持不变 */
function getFingerprint(cookie, now = Date.now()) {
  const key = accountKey(cookie);
  const fp = loadFp();
  let rec = fp.accounts[key];
  if (rec && rec.nuid && rec.wnmcid && rec.deviceId) return { key, rec };
  rec = { ...newFingerprint(now), ...(rec || {}) };
  if (!rec.nuid) rec.nuid = randomHex(32);
  if (!rec.nnid) rec.nnid = `${rec.nuid},${now}`;
  if (!rec.wnmcid) rec.wnmcid = genWnmcid(now);
  if (!rec.deviceId) rec.deviceId = genDeviceId();
  rec.nmtid = rec.nmtid || '';
  rec.createdAt = rec.createdAt || now;
  rec.updatedAt = now;
  const fresh = readFpFresh();
  fresh.accounts[key] = rec;
  writeFp(fresh);
  return { key, rec };
}

/** 从 Set-Cookie 列表 / cookie 串里取某个键的值（只取第一个非空值） */
function extractCookieValue(setCookies, name) {
  const list = Array.isArray(setCookies) ? setCookies : (setCookies ? [setCookies] : []);
  const re = new RegExp(`(?:^|[;,]\\s*)${name}=([^;]+)`);
  for (const item of list) {
    const m = re.exec(String(item || ''));
    if (m && m[1]) return m[1].trim();
  }
  return '';
}

/**
 * 吸收响应下发的指纹类 Cookie（NMTID / _ntes_nuid / _ntes_nnid / WNMCID / MUSIC_A）。
 * 只在值变化时写盘；返回 { changed, nmtid }。
 */
function captureCookies(cookie, setCookies, now = Date.now()) {
  const list = Array.isArray(setCookies) ? setCookies : (setCookies ? [setCookies] : []);
  if (!list.length) return { changed: false, nmtid: '' };
  const got = {
    nmtid: extractCookieValue(list, 'NMTID'),
    nuid: extractCookieValue(list, '_ntes_nuid'),
    nnid: extractCookieValue(list, '_ntes_nnid'),
    wnmcid: extractCookieValue(list, 'WNMCID'),
    musicA: extractCookieValue(list, 'MUSIC_A'),
  };
  const hasMusicU = !!parseCookie(cookie).get('MUSIC_U');
  let changed = false;
  const fp = readFpFresh();
  const key = accountKey(cookie);
  let rec = fp.accounts[key];
  if (got.nmtid || got.nuid || got.nnid || got.wnmcid) {
    if (!rec) rec = { ...newFingerprint(now), nmtid: '' };
    if (got.nmtid && got.nmtid !== rec.nmtid) { rec.nmtid = got.nmtid; changed = true; }
    if (got.nuid && got.nuid !== rec.nuid && /^[0-9a-f]{32}$/i.test(got.nuid)) { rec.nuid = got.nuid; changed = true; }
    if (got.nnid && got.nnid !== rec.nnid) { rec.nnid = got.nnid; changed = true; }
    if (got.wnmcid && got.wnmcid !== rec.wnmcid) { rec.wnmcid = got.wnmcid; changed = true; }
    if (changed) { rec.updatedAt = now; fp.accounts[key] = rec; }
  }
  if (got.musicA && !hasMusicU && got.musicA !== fp.anonymous.token) {
    fp.anonymous = { token: got.musicA, at: now };
    changed = true;
  }
  if (changed) writeFp(fp);
  return { changed, nmtid: got.nmtid || '' };
}

function getAnonymousToken() {
  const d = loadFp();
  return (d.anonymous && d.anonymous.token) || '';
}

/** 保存自举的匿名 token（同时尽量写一份到 %TEMP%/anonymous_token，兼容 NCMAPI 自带流程） */
function saveAnonymousToken(token, now = Date.now()) {
  if (!token) return false;
  const d = readFpFresh();
  d.anonymous = { token: String(token), at: now };
  const ok = writeFp(d);
  try {
    const tmpFile = path.resolve(os.tmpdir(), 'anonymous_token');
    fs.writeFileSync(tmpFile, String(token), 'utf-8');
  } catch (e) { /* 临时目录不可写不影响主流程 */ }
  return ok;
}

// ---------- 3. 风控状态（熔断 / 通道冷却 / 降速 / 统计） ----------

function emptyState(now) {
  return {
    version: 1,
    global: { until: 0, level: 0, at: 0, lastChannel: '', lastLabel: '' },
    channels: {},
    slow: { until: 0, factor: 0, at: 0 },
    stats: { since: now, entries: {} },
  };
}

function normalizeState(raw, now) {
  const st = emptyState(now);
  if (!raw || typeof raw !== 'object') return st;
  if (raw.global && typeof raw.global === 'object') {
    st.global = {
      until: Number(raw.global.until) || 0,
      level: Math.max(0, Number(raw.global.level) || 0),
      at: Number(raw.global.at) || 0,
      lastChannel: String(raw.global.lastChannel || ''),
      lastLabel: String(raw.global.lastLabel || ''),
    };
  }
  if (raw.channels && typeof raw.channels === 'object' && !Array.isArray(raw.channels)) {
    for (const [k, v] of Object.entries(raw.channels)) {
      if (v && typeof v === 'object') st.channels[k] = { until: Number(v.until) || 0, at: Number(v.at) || 0 };
    }
  }
  if (raw.slow && typeof raw.slow === 'object') {
    st.slow = { until: Number(raw.slow.until) || 0, factor: Number(raw.slow.factor) || 0, at: Number(raw.slow.at) || 0 };
  }
  if (raw.stats && typeof raw.stats === 'object') {
    st.stats = {
      since: Number(raw.stats.since) || now,
      entries: (raw.stats.entries && typeof raw.stats.entries === 'object' && !Array.isArray(raw.stats.entries)) ? raw.stats.entries : {},
    };
  }
  return st;
}

let stCache = { stamp: '', state: null };
// 成功 / 其他错误的统计增量先记内存，节流合并写盘（避免每个请求一次同步写文件，也不会覆盖别进程写入的熔断状态）
let pendingStats = {};
let flushTimer = null;
let lastFlushAt = 0;

function readStateFresh(now = Date.now()) {
  try {
    if (fs.existsSync(RISK_FILE)) return normalizeState(JSON.parse(fs.readFileSync(RISK_FILE, 'utf-8')), now);
  } catch (e) { /* 坏文件按空状态处理 */ }
  return emptyState(now);
}

function readStateCached() {
  const stamp = stampOf(RISK_FILE);
  if (!stCache.state || stCache.stamp !== stamp) {
    stCache = { stamp, state: readStateFresh() };
  }
  return stCache.state;
}

function writeState(st) {
  const ok = writeJsonAtomic(RISK_FILE, st);
  stCache = { stamp: ok ? stampOf(RISK_FILE) : 'missing', state: st };
  return ok;
}

function rollStats(st, now) {
  if (!st.stats || typeof st.stats !== 'object') st.stats = { since: now, entries: {} };
  if (!st.stats.since || now - st.stats.since > DAY_MS) st.stats = { since: now, entries: {} };
  if (!st.stats.entries || typeof st.stats.entries !== 'object') st.stats.entries = {};
}

function entryOf(st, key) {
  let e = st.stats.entries[key];
  if (!e) {
    e = { ok: 0, e460: 0, e405: 0, other: 0 };
    st.stats.entries[key] = e;
  }
  for (const k of ['ok', 'e460', 'e405', 'other']) e[k] = Number(e[k]) || 0;
  return e;
}

function statKey(info) {
  return `${info.label || '?'}|${info.crypto || 'eapi'}|${info.identity || '-'}`;
}

function applyPending(st) {
  const keys = Object.keys(pendingStats);
  if (!keys.length) return;
  for (const k of keys) {
    const d = pendingStats[k];
    const e = entryOf(st, k);
    for (const f of ['ok', 'e460', 'e405', 'other']) if (d[f]) e[f] += d[f];
    if (d.lastAt && d.lastAt >= (Number(e.lastAt) || 0)) { e.lastAt = d.lastAt; e.lastCode = d.lastCode; }
  }
  pendingStats = {};
}

function flushPending() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (!Object.keys(pendingStats).length) return;
  const now = Date.now();
  const st = readStateFresh(now);
  rollStats(st, now);
  applyPending(st);
  // 冷却已过期则清零连续计数/降速，使下一次风控从基础冷却重新开始
  if (st.global.until && now >= st.global.until) { st.global.until = 0; st.global.level = 0; }
  if (st.slow.until && now >= st.slow.until) { st.slow.until = 0; st.slow.factor = 0; }
  writeState(st);
  lastFlushAt = now;
}

function addPending(kind, info, code) {
  const k = statKey(info);
  const d = pendingStats[k] || (pendingStats[k] = { ok: 0, e460: 0, e405: 0, other: 0, lastAt: 0, lastCode: undefined });
  d[kind] = (d[kind] || 0) + 1;
  d.lastAt = Date.now();
  d.lastCode = code;
  const now = Date.now();
  if (now - lastFlushAt >= 1000) { flushPending(); return; }
  if (!flushTimer) {
    flushTimer = setTimeout(() => { flushTimer = null; flushPending(); }, 1000);
    if (flushTimer.unref) flushTimer.unref();
  }
}

/** 全局熔断是否生效 */
function blockInfo(now = Date.now()) {
  const st = readStateCached();
  const until = Number(st.global.until) || 0;
  if (until > now) return { blocked: true, until, retryAfterMs: until - now, level: st.global.level || 0 };
  return { blocked: false, until: 0, retryAfterMs: 0, level: 0 };
}

/** 某通道（接口×协议×身份）是否在冷却中 */
function isChannelBlocked(channelKey, now = Date.now()) {
  if (!channelKey) return false;
  const st = readStateCached();
  const c = st.channels[channelKey];
  return !!(c && Number(c.until) > now);
}

/** 当前降速窗口（未生效返回 null） */
function slowInfo(now = Date.now()) {
  const st = readStateCached();
  if (st.slow && Number(st.slow.until) > now) {
    return { until: st.slow.until, retryAfterMs: st.slow.until - now, factor: Math.max(1, Number(st.slow.factor) || 3) };
  }
  return null;
}

function cooldownError(info = {}) {
  const retryAfterMs = Math.max(0, Number(info.retryAfterMs) || 0);
  const sec = Math.max(1, Math.ceil(retryAfterMs / 1000));
  const e = new Error(`网易风控(-460)冷却中，请 ${sec} 秒后再试（剩余冷却 ${sec}s）`);
  e.code = 'ELT_RISK_COOLDOWN';
  e.body = { code: -460, message: '检测到您的网络环境存在风险，请稍后再试', cooldown: true };
  e.retryAfterMs = retryAfterMs;
  e.until = Number(info.until) || 0;
  return e;
}

/**
 * 记录一次 -460 / -405 风控事件（立即写盘并唤醒调度器拒绝排队中的新请求）。
 * @returns {{blocked?:boolean, until?:number, cooldownMs?:number, level?:number, channelBlocked?:boolean, slowUntil?:number}}
 */
function recordFailure(info = {}) {
  const rc = rcOf({ riskControl: config.load().riskControl });
  if (rc.enabled === false) return {};
  const now = Date.now();
  const code = Number(info.code);
  const st = readStateFresh(now);
  rollStats(st, now);
  applyPending(st);
  const e = entryOf(st, statKey(info));
  e.lastAt = now;
  e.lastCode = code;
  const out = {};
  if (code === -460) {
    e.e460 += 1;
    const base = Math.max(0, Number(rc.cooldownMs) || RC_DEFAULTS.cooldownMs);
    const cap = Math.max(base, Number(rc.maxCooldownMs) || RC_DEFAULTS.maxCooldownMs);
    const level = Math.max(0, Number(st.global.level) || 0);
    const dur = Math.min(cap, base * Math.pow(2, level));
    const until = Math.max(Number(st.global.until) || 0, now + dur);
    st.global = { until, level: level + 1, at: now, lastChannel: statKey(info), lastLabel: String(info.label || '') };
    out.blocked = true;
    out.until = until;
    out.cooldownMs = dur;
    out.level = level + 1;
    if (info.channelKey) {
      const chan = Math.max(0, Number(rc.channelCooldownMs) || RC_DEFAULTS.channelCooldownMs);
      const prev = Number((st.channels[info.channelKey] || {}).until) || 0;
      st.channels[info.channelKey] = { until: Math.max(prev, now + chan), at: now };
      out.channelBlocked = true;
    }
    writeState(st);
    pump(); // 冷却立即生效：拒绝队列里非降级链的新请求
  } else if (code === 405) {
    e.e405 += 1;
    const win = Math.max(0, Number(rc.slowMs) || RC_DEFAULTS.slowMs);
    const prev = Number(st.slow.until) || 0;
    st.slow = { until: Math.max(prev, now + win), factor: Math.max(1, Number(rc.slowFactor) || RC_DEFAULTS.slowFactor), at: now };
    writeState(st);
    out.slowUntil = st.slow.until;
  } else {
    e.other += 1;
    writeState(st);
  }
  lastFlushAt = now;
  return out;
}

/** 记录一次成功（只累计统计，节流写盘；冷却期内不打断已生效的熔断，冷却过期后下一次成功清零） */
function recordSuccess(info = {}) {
  const rc = rcOf({ riskControl: config.load().riskControl });
  if (rc.enabled === false) return;
  addPending('ok', info, 200);
}

/** 记录其他业务失败码（仅统计） */
function recordOther(info = {}) {
  const rc = rcOf({ riskControl: config.load().riskControl });
  if (rc.enabled === false) return;
  addPending('other', info, info.code);
}

// ---------- 4. 调度器（最小间隔 + 并发上限 + 熔断拒绝） ----------

const queue = [];
let active = 0;
let lastStartAt = 0;
let pumpTimer = null;

function effectiveInterval(task, rc, now) {
  const raw = task.intervalMs !== undefined
    ? Number(task.intervalMs)
    : (task.kind === 'write' ? rc.writeIntervalMs : rc.readIntervalMs);
  let ms = Number.isFinite(raw) && raw >= 0 ? raw : (task.kind === 'write' ? RC_DEFAULTS.writeIntervalMs : RC_DEFAULTS.readIntervalMs);
  const sl = slowInfo(now);
  if (sl) ms = Math.round(ms * sl.factor);
  return ms;
}

function pump() {
  if (pumpTimer) { clearTimeout(pumpTimer); pumpTimer = null; }
  if (!queue.length) return;
  const rc = rcOf({ riskControl: config.load().riskControl });
  const guardOn = rc.enabled !== false;
  const maxConc = guardOn ? Math.max(1, Math.floor(Number(rc.maxConcurrent) || RC_DEFAULTS.maxConcurrent)) : Infinity;

  for (;;) {
    if (!queue.length) return;
    const now = Date.now();
    if (guardOn) {
      const blk = blockInfo(now);
      if (blk.blocked) {
        // 冷却期间：拒绝队列里所有普通请求；只放行同一条降级链里的 bypassBlock 任务
        for (let i = queue.length - 1; i >= 0; i--) {
          if (!queue[i].bypassBlock) {
            const [t] = queue.splice(i, 1);
            t.reject(cooldownError(blk));
          }
        }
        if (!queue.length) return;
      }
    }
    if (active >= maxConc) return; // 有任务结束时会再次 pump

    const head = queue[0];
    if (guardOn && lastStartAt > 0) {
      const wait = lastStartAt + effectiveInterval(head, rc, now) - now;
      if (wait > 0) {
        pumpTimer = setTimeout(() => { pumpTimer = null; pump(); }, wait);
        return;
      }
    }
    queue.shift();
    lastStartAt = now;
    active += 1;
    Promise.resolve()
      .then(() => head.run())
      .then(head.resolve, head.reject)
      .then(() => {
        active -= 1;
        pump();
      });
  }
}

/**
 * 把一个网易请求交给调度器排队。task: { kind:'read'|'write', label, intervalMs?, high?, bypassBlock?, run }
 * 返回 Promise（run 的结果 / 错误原样透传；熔断期间直接以 ELT_RISK_COOLDOWN 拒绝）。
 */
function schedule(task) {
  return new Promise((resolve, reject) => {
    const t = { ...task, resolve, reject };
    if (t.high) {
      const i = queue.findIndex((q) => !q.high);
      if (i < 0) queue.push(t); else queue.splice(i, 0, t);
    } else {
      queue.push(t);
    }
    pump();
  });
}

// ---------- 5. 对外状态 ----------

function cloneState(st) {
  try { return JSON.parse(JSON.stringify(st)); } catch (e) { return emptyState(Date.now()); }
}

/** 供 /api/health、排障用：当前熔断 / 通道冷却 / 降速 / 队列 / 24h 统计 */
function status(now = Date.now()) {
  const rc = rcOf({ riskControl: config.load().riskControl });
  const st = cloneState(readStateCached());
  const timeForCheck = now;
  if (st.stats && st.stats.since && now - st.stats.since > DAY_MS) st.stats = { since: now, entries: {} };
  rollStats(st, now);
  applyPending(st);
  const blk = (() => {
    const until = Number(st.global.until) || 0;
    return until > timeForCheck
      ? { blocked: true, until, retryAfterMs: until - timeForCheck, level: st.global.level || 0, lastLabel: st.global.lastLabel || '' }
      : { blocked: false, until: 0, retryAfterMs: 0, level: 0, lastLabel: '' };
  })();
  const channels = Object.entries(st.channels || {})
    .filter(([, v]) => v && Number(v.until) > timeForCheck)
    .map(([key, v]) => ({ key, until: v.until, retryAfterMs: v.until - timeForCheck }));
  const slow = st.slow && Number(st.slow.until) > timeForCheck
    ? { until: st.slow.until, retryAfterMs: st.slow.until - timeForCheck, factor: Math.max(1, Number(st.slow.factor) || 3) }
    : null;
  return {
    enabled: rc.enabled !== false,
    identity: rc.identity || 'auto',
    blocked: blk.blocked,
    until: blk.until,
    retryAfterMs: blk.retryAfterMs,
    level: blk.level,
    lastLabel: blk.lastLabel,
    slow,
    channels,
    queue: { pending: queue.length, active },
    stats: st.stats,
  };
}

/** 测试 / 账号切换时清掉本进程的内存缓存（不动磁盘文件；flush 过的统计保留） */
function _resetMemory() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (pumpTimer) { clearTimeout(pumpTimer); pumpTimer = null; }
  queue.length = 0;
  active = 0;
  lastStartAt = 0;
  pendingStats = {};
  lastFlushAt = 0;
  stCache = { stamp: '', state: null };
  fpCache = { stamp: '', data: null };
}

module.exports = {
  IDENTITIES,
  RC_DEFAULTS,
  FP_FILE,
  RISK_FILE,
  rcOf,
  resolveIdentity,
  parseCookie,
  decorateCookie,
  accountKey,
  getFingerprint,
  captureCookies,
  extractCookieValue,
  getAnonymousToken,
  saveAnonymousToken,
  blockInfo,
  isChannelBlocked,
  slowInfo,
  cooldownError,
  recordFailure,
  recordSuccess,
  recordOther,
  schedule,
  status,
  flushPending,
  _resetMemory,
};
