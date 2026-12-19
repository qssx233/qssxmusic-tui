'use strict';
/**
 * 动态封面（Apple Music 的动态专辑图 / Spotify Canvas 的循环小视频）。
 *
 * 为什么要单独一个模块：
 *   1. 抓取链路和下载链路完全不同（要 cookie、要 protobuf、要 HLS），
 *      塞进 downloader.js 只会让它更难读；
 *   2. 失败率天然高（对方是非公开接口、随时改），所以每次失败都必须是「软失败」：
 *      只记日志、不影响下载、不影响入库。
 *
 * 落盘位置（看歌在不在库里，不重复存两份）：
 *   - 已入库：`<音频同名>.cover.mp4`，和音频放一起（跟着音乐走，存到手机也能带走）
 *   - 只在试听的：`data/covers/<songId>.mp4`
 *
 * 来源（按 config.dynamicCover.provider 选，auto = spotify → apple → local）：
 *   - spotify：sp_dc cookie → 网页 token → 搜歌 → spclient canvas 接口（protobuf）取 mp4
 *   - apple  ：developer token（+ 可选 media-user-token）→ amp-api 的 editorialVideo（m3u8）
 *   - local  ：音频旁边 / 配置目录里现成的视频文件
 *   - 另外还支持直接给一个链接（`/cover 3 --url=...`），从任何工具扒下来的都行
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { spawn } = require('child_process');

const config = require('./config');
const store = require('./store');
const logger = require('./logger').child('cover');
const { getFFmpeg, getFFprobe } = require('./ffmpeg');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const DATA_DIR = path.join(config.ROOT, 'data');
const CACHE_DIR = path.join(DATA_DIR, 'covers');
const VIDEO_EXT = ['.mp4', '.webm', '.mkv', '.mov', '.m4v'];
const MAX_HTML = 4 * 1024 * 1024;    // 网页/token 接口的响应上限
const MAX_PROTO = 2 * 1024 * 1024;   // canvas protobuf 上限
const MAX_VIDEO = 48 * 1024 * 1024;  // 单个动态封面上限

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function cfgOf() {
  const c = config.load().dynamicCover || {};
  const d = config.DEFAULTS.dynamicCover;
  const quality = String(c.quality || d.quality || 'high').toLowerCase() === 'std' ? 'std' : 'high';
  // 老配置里 size 固定写的是 480（那时候还没有 quality 档）：high 档下抬到 640，
  // 显式设成别的值（320 / 720…）就尊重用户的，别偷偷改。
  const rawSize = Number(c.size);
  const size = Number.isFinite(rawSize) && rawSize > 0
    ? (rawSize === 480 && quality === 'high' ? 640 : clampNum(rawSize, 128, 1080, d.size))
    : clampNum(undefined, 128, 1080, d.size);
  // 剪多长：0 = 不截断，保留原始长度。
  // 动态封面本身是整段循环，砍在中间循环点就断了（尤其 Apple 那种 15s+ 的）。
  // 默认 0；显式填了正数就按那个秒数剪（老配置里的 8 会在 config.load 时迁成 0）。
  const rawMax = Number(c.maxSeconds);
  const maxSeconds = Number.isFinite(rawMax) && rawMax > 0
    ? clampNum(rawMax, 1, 120, 0)
    : 0;
  return {
    enabled: !!c.enabled,
    provider: String(c.provider || d.provider || 'auto'),
    maxSeconds,
    size,
    quality,
    dedupe: c.dedupe === undefined ? d.dedupe !== false : !!c.dedupe,
    both: c.both === undefined ? !!d.both : !!c.both,
    prefer: String(c.prefer || d.prefer || 'apple').toLowerCase() === 'spotify' ? 'spotify' : 'apple',
    previewFetch: !!c.previewFetch,
    amllMirror: c.amllMirror === undefined ? d.amllMirror !== false : !!c.amllMirror,
    proxy: String(c.proxy || ''),
    spotify: {
      spDc: String((c.spotify || {}).spDc || ''),
      // 短效 token：/cover spotify-token 抓来的，或手动粘的。约 1 小时过期。
      accessToken: String((c.spotify || {}).accessToken || ''),
      accessTokenAt: Number((c.spotify || {}).accessTokenAt) || 0,
    },
    apple: {
      developerToken: String((c.apple || {}).developerToken || ''),
      mediaUserToken: String((c.apple || {}).mediaUserToken || ''),
      storefront: String((c.apple || {}).storefront || 'us').toLowerCase(),
    },
  };
}

function clampNum(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

function clampInt(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

function boolSetting(v, fallback) {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true' || v === 'on') return true;
  if (v === 0 || v === '0' || v === 'false' || v === 'off') return false;
  return fallback;
}

/**
 * AMLL 插件行为的生效设置（`dynamicCover.amll`）。
 * 命令行 `/cover amll ...` 与插件设置页改的是同一份：插件每 4 秒从 `/api/cover-amll` 取；
 * 传 override 时按它归一化（不读盘），不传就读当前配置并补齐默认值。
 * 约束与插件侧一致：mode 只认 both/apple/spotify，数值越界按边界夹住。
 */
function amllSettings(override) {
  const d = (config.DEFAULTS.dynamicCover && config.DEFAULTS.dynamicCover.amll) || {};
  const stored = override && typeof override === 'object'
    ? override
    : ((config.load().dynamicCover || {}).amll || {});
  const rawMode = String(stored.mode === undefined ? (d.mode || 'both') : stored.mode).trim().toLowerCase();
  const mode = rawMode === 'apple' || rawMode === 'spotify' ? rawMode : 'both';
  return {
    mode,
    canvas: boolSetting(stored.canvas, d.canvas !== false),
    canvasEverySec: clampInt(stored.canvasEverySec, 0, 600, Number(d.canvasEverySec) || 0),
    canvasTimes: clampInt(stored.canvasTimes, 1, 20, Number(d.canvasTimes) || 2),
    canvasRepeats: clampInt(stored.canvasRepeats, 1, 10, Number(d.canvasRepeats) || 1),
    canvasMaxSec: clampInt(stored.canvasMaxSec, 4, 180, Number(d.canvasMaxSec) || 20),
    canvasHideCover: boolSetting(stored.canvasHideCover, d.canvasHideCover !== false),
    canvasOnlyLyric: boolSetting(stored.canvasOnlyLyric, !!d.canvasOnlyLyric),
  };
}

/**
 * 在已有设置上打补丁（给 HTTP 写接口用：非法字段/值直接忽略，不会把当前值冲掉）。
 * 与 amllSettings 的区别：amllSettings 遇到非法 mode 会退回 both；这里非法 mode 是不改。
 */
function mergeAmllSettings(base, patch) {
  const cur = amllSettings(base);
  const out = { ...cur };
  const b = patch && typeof patch === 'object' ? patch : {};
  const m = String(b.mode == null ? '' : b.mode).trim().toLowerCase();
  if (m === 'apple' || m === 'spotify' || m === 'both') out.mode = m;
  for (const k of ['canvas', 'canvasHideCover', 'canvasOnlyLyric']) {
    if (b[k] === undefined) continue;
    const v = boolSetting(b[k], undefined);
    if (v !== undefined) out[k] = v;
  }
  for (const k of ['canvasEverySec', 'canvasTimes', 'canvasRepeats', 'canvasMaxSec']) {
    if (b[k] === undefined) continue;
    const n = Number(b[k]);
    if (Number.isFinite(n)) out[k] = n;
  }
  return amllSettings(out);
}

function safeId(id) {
  return String(id == null ? '' : id).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) || 'unknown';
}

function cachePathOf(song, ver = '') {
  const base = safeId(song && song.id);
  return path.join(CACHE_DIR, ver ? `${base}.${ver}.mp4` : `${base}.mp4`);
}

/** 已入库的歌：封面存到音频旁边（`歌 - 手.cover.mp4` / `歌 - 手.cover.apple.mp4`） */
function sidecarPathOf(song, ver = '') {
  const rec = store.find(song && song.id);
  if (!rec || !store.fileExists(rec.rel)) return null;
  const abs = store.absOf(rec.rel);
  if (!abs) return null;
  const base = abs.replace(/\.[^.\\/]+$/, '');
  return ver ? `${base}.cover.${ver}.mp4` : `${base}.cover.mp4`;
}

/** 某一版封面的目标路径（apple / spotify 各一份；ver 为空 = 主文件） */
function targetOf(song, ver = '') {
  return sidecarPathOf(song, ver) || cachePathOf(song, ver);
}

/** 磁盘上某个音频文件对应的某一版封面（`<同名>.cover.mp4` / `<同名>.cover.apple.mp4`） */
function targetOfAudio(abs, ver = '') {
  const base = String(abs || '').replace(/\.[^.\\/]+$/, '');
  if (!base) return '';
  return ver ? `${base}.cover.${ver}.mp4` : `${base}.cover.mp4`;
}

// ---------- 主文件来源记录（单版抓取时认出版本，见 versionsOf / amllVersions） ----------
/**
 * 为什么需要它：`dynamicCover.both=false` 时盘上只有主文件 `<同名>.cover.mp4`，
 * 两版文件都不存在，versionsOf 只能把主文件当成「来路不明」。AMLL 插件却必须知道
 * 主文件到底是 Apple 的 1:1 动态封面还是 Spotify 的竖屏 Canvas —— 否则只抓了
 * Spotify 版时会被当成 apple 版塞进大封面（竖屏视频糊在正方形封面里）。
 *
 * 记录按主文件绝对路径存成一张小表（data/dynamic-cover-sources.json），
 * 每次读取都核对 size + mtime：文件被替换/重抓后旧记录自动作废，不会张冠李戴。
 */
const SOURCES_FILE = path.join(DATA_DIR, 'dynamic-cover-sources.json');
const SOURCE_VER = { apple: 'apple', spotify: 'spotify' };   // 能当「版本」用的来源
let sourceMap = null;

function sourceKeyOf(abs) {
  const p = path.resolve(String(abs || ''));
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function loadSources() {
  if (sourceMap) return sourceMap;
  sourceMap = {};
  try {
    const raw = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) sourceMap = raw;
  } catch (e) { /* 没有记录文件：从空表开始 */ }
  return sourceMap;
}

function saveSources() {
  try {
    ensureDir(DATA_DIR);
    const tmp = `${SOURCES_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(sourceMap || {}, null, 0), 'utf8');
    fs.renameSync(tmp, SOURCES_FILE);
  } catch (e) { logger.debug(`动态封面来源表写入失败：${e.message}`); }
}

/** 记下某个成品文件的来源（spotify / apple / local / url） */
function recordSource(abs, provider) {
  const key = sourceKeyOf(abs);
  if (!key || !provider) return;
  let st;
  try { st = fs.statSync(abs); } catch (e) { return; }
  const map = loadSources();
  map[key] = { provider: String(provider), size: st.size, mtime: Math.round(st.mtimeMs), at: Date.now() };
  // 表别无限长：超过 2000 条丢最旧的
  const keys = Object.keys(map);
  if (keys.length > 2000) {
    keys.sort((a, b) => Number((map[a] || {}).at || 0) - Number((map[b] || {}).at || 0));
    for (const k of keys.slice(0, keys.length - 2000)) delete map[k];
  }
  saveSources();
}

/** 主文件的实际来源；文件被换过（size/mtime 对不上）或没有记录 → '' */
function primaryProviderOf(song) {
  let main = '';
  try { main = targetOf(song, ''); } catch (e) { return ''; }
  if (!main) return '';
  let st;
  try { st = fs.statSync(main); } catch (e) { return ''; }
  const rec = loadSources()[sourceKeyOf(main)];
  if (!rec || !rec.provider) return '';
  if (Number(rec.size) !== st.size || Math.abs(Number(rec.mtime) - st.mtimeMs) > 2000) return '';
  return String(rec.provider);
}

/**
 * 这首歌有哪些版本、主文件当前指向哪一版。
 * 切版本用的是硬链接，所以比 inode 就能认出来；去重关掉时是复制，再退到「大小 + sha1」。
 * 只有主文件（单版抓取）时再查来源记录：主文件是 Spotify Canvas 就认成 spotify，
 * 是 Apple 的认成 apple，都没有记录才落到 custom。
 */
function versionsOf(song) {
  const out = { apple: '', spotify: '', primary: '', active: '' };
  const main = targetOf(song, '');
  try {
    if (!fs.existsSync(main)) return out;
    out.primary = main;
  } catch (e) { return out; }
  let mainSt = null;
  try { mainSt = fs.statSync(main); } catch (e) { return out; }
  let mainHash = '';
  for (const v of ['apple', 'spotify']) {
    const p = targetOf(song, v);
    let st;
    try { st = fs.statSync(p); } catch (e) { continue; }
    out[v] = p;
    if (mainSt.ino && st.ino === mainSt.ino && st.dev === mainSt.dev) { out.active = v; continue; }
    // 硬链接被跨盘/去重关闭破坏时，靠内容认
    if (st.size === mainSt.size) {
      try {
        if (!mainHash) mainHash = sha1OfFile(main);
        if (sha1OfFile(p) === mainHash) out.active = v;
      } catch (e) { /* 忽略 */ }
    }
  }
  if (!out.active) {
    const prov = primaryProviderOf(song);
    out.active = SOURCE_VER[prov] || 'custom';
    if (SOURCE_VER[prov]) out.detected = prov;   // 来自来源记录，而非盘上的分版文件
  }
  return out;
}

/**
 * 这首歌现在有没有动态封面。
 * @returns {{has:boolean, abs?:string, rel?:string, bytes?:number, mtime?:number, where?:string}}
 */
function status(song) {
  if (!song || song.id == null) return { has: false };
  const rec = store.find(song.id);
  if (rec && rec.dynRel) {
    const abs = store.absOf(rec.dynRel);
    if (abs) {
      try {
        const st = fs.statSync(abs);
        if (st.isFile() && st.size > 2048) return { has: true, abs, rel: rec.dynRel, bytes: st.size, mtime: st.mtimeMs, where: 'library' };
      } catch (e) { /* 掉盘/被删：继续看缓存 */ }
    }
  }
  const cands = [cachePathOf(song)];
  // 库里没记（老条目/手动拷进来的文件）：按同名找一遍
  const side = sidecarPathOf(song);
  if (side) cands.unshift(side);
  for (const abs of cands) {
    try {
      const st = fs.statSync(abs);
      if (st.isFile() && st.size > 2048) {
        const rel = path.relative(path.resolve(config.load().downloadDir), abs).replace(/\\/g, '/');
        return { has: true, abs, rel: rel.startsWith('..') ? '' : rel, bytes: st.size, mtime: st.mtimeMs, where: abs === side ? 'sidecar' : 'cache' };
      }
    } catch (e) { /* 不存在 */ }
  }
  return { has: false };
}

/**
 * 某一版（apple / spotify）单独在不在盘上。
 *
 * status() 只认主文件 `<同名>.cover.mp4`；一次抓两版（both）时另一版在
 * `<同名>.cover.apple.mp4` / `.cover.spotify.mp4`，AMLL 插件要分别播：
 * 封面用 apple，全屏 canvas 用 spotify。
 */
function statusVer(song, ver) {
  const v = ver === 'spotify' ? 'spotify' : 'apple';
  let abs = '';
  try { abs = targetOf(song, v); } catch (e) { abs = ''; }
  if (!abs) return { has: false };
  try {
    const st = fs.statSync(abs);
    if (st.isFile() && st.size > 2048) {
      return { has: true, abs, bytes: st.size, mtime: st.mtimeMs, where: v };
    }
  } catch (e) { /* 没有这一版 */ }
  return { has: false, abs };
}

// ---------- 给 AMLL Player 插件用的本地副本 ----------

/**
 * AMLL 插件能直接读的目录。
 *
 * Tauri 的 asset 协议白名单是 `$APPDATA/**`（见 amll-player 的 tauri.conf.json），
 * 也就是说只有 %APPDATA% 下的文件能被 `<video src>` 直接读。音乐目录在 D 盘，
 * 插件怎么拼路径都读不到 —— 所以成品 mp4 得镜像一份到这里。
 */
const AMLL_COVER_DIR = path.join(
  process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming'),
  'net.stevexmh.amllplayer',
  'amll-dynamic-cover',
);

/** 插件按 id 找文件：id 里带冒号、空格、中文，不能直接当文件名，取 sha1 前 20 位 */
function amllKeyOf(id) {
  return crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 20);
}

let mirrorSeq = 0;   // 镜像临时文件名序号（并发时避免互相踩）

/**
 * 把这首歌的动态封面镜像到 AMLL 插件目录。
 * ver 为空 = 主文件；传 'apple' / 'spotify' 就镜像对应那一版（文件名带版本后缀）。
 *
 * 同卷用硬链接（零成本，不占第二份），跨盘退回复制（C 盘 vs D 盘就是这条路）。
 * 源文件 mtime 变了（比如 `/cover pick` 切了版本）就重做一次。
 * @returns {{ok:boolean, path?:string, bytes?:number, mtime?:number, fresh?:boolean, linked?:boolean, error?:string}}
 */
function amllMirror(song, ver = '') {
  if (!song || song.id == null) return { ok: false, error: '缺少歌曲信息' };
  const v = ver === 'spotify' ? 'spotify' : ver === 'apple' ? 'apple' : '';
  const st = v ? statusVer(song, v) : status(song);
  if (!st.has || !st.abs) return { ok: false, error: v ? `没有 ${v} 版动态封面` : '没有动态封面' };
  let src;
  try { src = fs.statSync(st.abs); } catch (e) { return { ok: false, error: '源文件读不到' }; }
  // 带版本号的文件名分开存：同一个 id 可能既有 apple 版又有 spotify 版
  const dst = path.join(AMLL_COVER_DIR, `${amllKeyOf(song.id)}${v ? `.${v}` : ''}.mp4`);
  try {
    const d = fs.statSync(dst);
    if (d.size === src.size && Math.abs(d.mtimeMs - src.mtimeMs) < 2000) {
      return { ok: true, path: dst, bytes: d.size, mtime: Math.round(d.mtimeMs), fresh: true };
    }
  } catch (e) { /* 还没有，往下做 */ }
  ensureDir(AMLL_COVER_DIR);
  // 多个请求可能同时要同一首（插件、网页、命令）：临时名必须唯一，不然互相踩
  mirrorSeq = (mirrorSeq + 1) % 1000000;
  const tmp = `${dst}.${process.pid}.${mirrorSeq}.part`;
  try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  let linked = false;
  try {
    fs.linkSync(st.abs, tmp);     // 同一卷：白捡一份
    linked = true;
  } catch (e) {
    fs.copyFileSync(st.abs, tmp); // 跨盘（EXDEV）：只能老实复制
  }
  try { fs.unlinkSync(dst); } catch (e) { /* ignore */ }
  try {
    fs.renameSync(tmp, dst);
  } catch (e) {
    // 并发时另一个请求已经把它放好了：这个临时文件丢掉就行
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    if (!fs.existsSync(dst)) return { ok: false, error: `镜像写入失败：${e.message}` };
  }
  // 硬链接和源共享 inode，改时间会连源文件一起改，所以只在复制时对齐时间戳
  if (!linked) { try { fs.utimesSync(dst, new Date(), new Date(src.mtimeMs)); } catch (e) { /* ignore */ } }
  logger.debug(`AMLL 副本已${linked ? '硬链接' : '复制'}：${path.basename(dst)}`);
  return { ok: true, path: dst, bytes: src.size, mtime: Math.round(src.mtimeMs), fresh: false, linked };
}

/** 镜像目录占了多少（状态卡 / stats 用） */
function amllMirrorStats() {
  let count = 0;
  let bytes = 0;
  let ents = [];
  try { ents = fs.readdirSync(AMLL_COVER_DIR); } catch (e) { return { dir: AMLL_COVER_DIR, count: 0, bytes: 0 }; }
  for (const f of ents) {
    if (!/\.mp4$/i.test(f)) continue;
    try { bytes += fs.statSync(path.join(AMLL_COVER_DIR, f)).size; count++; } catch (e) { /* ignore */ }
  }
  return { dir: AMLL_COVER_DIR, count, bytes };
}

/**
 * 给 AMLL 插件一次拿「两版」的路径：
 *   apple   → 播放器大封面用的动态封面
 *   spotify → 全屏 Spotify Canvas（有才给，没有就是 null）
 *   primary → `<同名>.cover.mp4`，老插件 / 兜底用
 *
 * 只抓了一版（dynamicCover.both 关着）时盘上只有主文件，这时按 versionsOf().active
 * 判断主文件是哪一版（分版文件不比 inode 时看来源记录 primaryProviderOf）：
 *   - apple（或没有记录 / 本地文件 / 链接）→ 当 apple 用，spotify=null（没 canvas 就不放全屏）
 *   - spotify → 只给 spotify，**apple 给 null**：Spotify Canvas 是竖屏短片，不能冒充
 *     Apple 的 1:1 大封面。插件在 apple 模式下据 apple=null 保持静态封面，不再把 Canvas 糊上去。
 *
 * 注意：每个版本都要镜像到 %APPDATA%，插件才读得到（asset 协议只放行那里）。
 */
function amllVersions(song) {
  if (!song || song.id == null) return { ok: false, error: '缺少歌曲信息' };
  const shape = (r) => (r && r.ok
    ? { path: r.path, bytes: r.bytes, mtime: r.mtime, fresh: !!r.fresh }
    : null);
  const tryMirror = (ver) => {
    try { return shape(amllMirror(song, ver)); } catch (e) { return null; }
  };
  const primary = tryMirror('');
  let apple = tryMirror('apple');
  let spotify = tryMirror('spotify');
  if (!primary && !apple && !spotify) return { ok: false, error: '没有动态封面' };

  let active = '';
  try { active = String((versionsOf(song) || {}).active || ''); } catch (e) { active = ''; }
  if (!apple && primary && active !== 'spotify') apple = primary;
  if (!spotify && primary && active === 'spotify') spotify = primary;

  return {
    ok: true,
    id: String(song.id),
    apple,
    spotify,
    primary,
    canvas: !!spotify,
    active,
    dir: AMLL_COVER_DIR,
  };
}

// ---------- HTTP（可选走代理；代理用 CONNECT 隧道，https 才能正常握手） ----------

function parseProxy(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (!u.hostname) return null;
    return {
      protocol: u.protocol === 'https:' ? 'https:' : 'http:',
      hostname: u.hostname,
      port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
      auth: u.username ? `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}` : '',
    };
  } catch (e) { return null; }
}

/**
 * 发一个请求，把整个响应体收进 Buffer（用于 JSON / HTML / protobuf）。
 * @param {object} opts
 *   headers / proxy / timeoutMs / maxBytes / maxRedirects
 *   method  默认 GET。Spotify 的 clienttoken 和 canvaz-cache 都是 POST。
 *   body    string 或 Buffer；给了就自动补 Content-Length。
 * @returns {Promise<{status:number, headers:object, body:Buffer, url:string}>}
 */
function getBuffer(url, opts = {}) {
  const {
    headers = {}, proxy = '', timeoutMs = 15000, maxBytes = MAX_HTML, maxRedirects = 4,
    method = 'GET', body = null,
  } = opts;
  const target = new URL(url);
  const isHttps = target.protocol === 'https:';
  const px = parseProxy(proxy);
  const payload = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf-8'));

  const fire = (socket) => new Promise((resolve, reject) => {
    const lib = isHttps ? https : http;
    const req = lib.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: target.pathname + target.search,
      method,
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...(payload ? { 'Content-Length': payload.length } : {}),
        ...headers,
      },
      ...(socket ? { socket, agent: false, servername: target.hostname } : { agent: false }),
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location, url).href; } catch (e) { return reject(new Error('重定向地址无效')); }
        if (socket) { try { socket.destroy(); } catch (e) { /* ignore */ } }
        return resolve(getBuffer(next, { ...opts, maxRedirects: maxRedirects - 1 }));
      }
      const chunks = [];
      let got = 0;
      res.on('data', (d) => {
        got += d.length;
        if (got > maxBytes) { req.destroy(new Error(`响应超过 ${Math.round(maxBytes / 1024)}KB 上限`)); return; }
        chunks.push(d);
      });
      res.on('end', () => {
        let raw = Buffer.concat(chunks);
        // 有些接口（canvaz-cache、clienttoken）即使没主动要 gzip 也可能压回来，
        // 不认 Content-Encoding 就会把 protobuf 当乱码解析。这里统一解掉。
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        if (raw.length > 2 && (enc === 'gzip' || enc === 'deflate' || enc === 'br' || raw[0] === 0x1f && raw[1] === 0x8b)) {
          try {
            if (enc === 'br') raw = zlib.brotliDecompressSync(raw);
            else if (enc === 'deflate') raw = zlib.inflateSync(raw);
            else raw = zlib.gunzipSync(raw);
          } catch (e) { logger.debug(`响应解压失败（${enc || 'gzip 魔数'}）：${e.message}`); }
        }
        resolve({ status: code, headers: res.headers, body: raw, url });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

  if (!px) return fire(null);
  // CONNECT 隧道：让 https 目标通过 HTTP 代理（Clash 之类）真正建立 TLS
  return new Promise((resolve, reject) => {
    const lib = px.protocol === 'https:' ? https : http;
    const port = target.port || (isHttps ? 443 : 80);
    const req = lib.request({
      hostname: px.hostname,
      port: px.port,
      method: 'CONNECT',
      path: `${target.hostname}:${port}`,
      headers: px.auth ? { 'Proxy-Authorization': `Basic ${Buffer.from(px.auth).toString('base64')}` } : {},
      timeout: timeoutMs,
    });
    req.on('connect', (res, socket) => {
      if ((res.statusCode || 0) !== 200) {
        socket.destroy();
        return reject(new Error(`代理隧道失败 HTTP ${res.statusCode}`));
      }
      fire(socket).then(resolve, reject);
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('代理连接超时')); });
    req.on('error', (e) => reject(new Error(`代理不可用：${e.message}`)));
    req.end();
  });
}

async function getJson(url, opts = {}) {
  const r = await getBuffer(url, opts);
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  try { return JSON.parse(r.body.toString('utf-8')); } catch (e) { throw new Error('返回的不是 JSON'); }
}

/** 下载到文件（视频本体；HLS 不在这条路上，交给 ffmpeg） */
async function downloadTo(url, dest, opts = {}) {
  ensureDir(path.dirname(dest));
  const r = await getBuffer(url, { ...opts, maxBytes: MAX_VIDEO });
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  if (r.body.length < 2048) throw new Error('文件太小（可能被拒）');
  fs.writeFileSync(dest, r.body);
  return r.body.length;
}

// ---------- protobuf 里捞 URL ----------
/**
 * Spotify 的 canvas 接口返回 protobuf，字段顺序/嵌套随版本变。
 * 与其跟着改 proto，不如按 wire format 扫一遍把所有「像 mp4 地址的字符串」捞出来 ——
 * 结构性解析只在字段真变了的时候才会坏，这里只依赖「URL 是长度分隔的字符串」，稳得多。
 */
function readVarint(buf, pos) {
  let result = 0;
  let shift = 0;
  let p = pos;
  while (p < buf.length) {
    const b = buf[p++];
    result += (b & 0x7f) * Math.pow(2, shift);
    if (!(b & 0x80)) return { value: result, next: p };
    shift += 7;
    if (shift > 63) break;
  }
  return null;
}

function harvestStrings(buf, out = [], depth = 0) {
  if (depth > 8 || !buf || !buf.length) return out;
  let p = 0;
  while (p < buf.length) {
    const key = readVarint(buf, p);
    if (!key) break;
    p = key.next;
    const field = Math.floor(key.value / 8);
    const wire = key.value % 8;
    if (field <= 0) break;
    if (wire === 0) {
      const v = readVarint(buf, p);
      if (!v) break;
      p = v.next;
    } else if (wire === 1) {
      p += 8;
    } else if (wire === 5) {
      p += 4;
    } else if (wire === 2) {
      const len = readVarint(buf, p);
      if (!len) break;
      p = len.next;
      const end = p + len.value;
      if (end > buf.length) break;
      const slice = buf.subarray(p, end);
      // 能当 UTF-8 读且是可见 ASCII 的才当字符串处理；否则继续往里递归
      const text = slice.toString('latin1');
      if (/^https?:\/\/[\x21-\x7e]+$/i.test(text)) out.push(text);
      else if (slice.length) harvestStrings(slice, out, depth + 1);
      p = end;
    } else {
      break;   // 未知 wire type：放弃，别把后面的字节当成结构
    }
  }
  return out;
}

/** 从 protobuf / JSON 文本里找最像动态封面视频的地址 */
function pickVideoUrl(body) {
  const text = Buffer.isBuffer(body) ? body.toString('latin1') : String(body || '');
  const fromProto = harvestStrings(Buffer.isBuffer(body) ? body : Buffer.from(text, 'latin1'));
  const fromText = text.match(/https?:\/\/[\w.\-/%~:?=&+,]+\.(?:mp4|webm)(?:\?[\w.\-/%~:?=&+,]*)?/gi) || [];
  const all = [...new Set([...fromProto, ...fromText])]
    .filter((u) => /\.(mp4|webm)(\?|$)/i.test(u))
    .map((u) => u.replace(/\\u002F/g, '/'));
  return all[0] || '';
}

// ---------- 各来源 ----------

// ---------- Spotify：TOTP 换 token + canvaz-cache 取 Canvas ----------
/**
 * 2026-12 的 Spotify 换了一整套玩法，旧接口全废：
 *   - 首页不再内联 `<script id="session">` 的 accessToken
 *   - `/get_access_token` 直接 403 URL Blocked（Fastly 54113）
 *   - `/api/token` 不带 totp 就 400 "not permitted under Spotify Developer Terms"
 *   - `/canvas/v1/canvas/{id}` 对任何 token 都 404 —— 那个接口已经不存在了
 *
 * 现在能走通的只有这条（思路来自 maxrave-dev/SimpMusic 的 core/service/spotify）：
 *   1. 从 spot-secrets-go 拉最新 TOTP secret（版本号会过期，硬编码的只能兜底）
 *   2. `GET /api/server-time` 拿服务器时间 —— TOTP 按服务器时间算，本机时钟偏一点就废
 *   3. 算 TOTP → `GET /api/token?productType=mobile-web-player&totp=…&totpVer=…`
 *   4. `POST clienttoken.spotify.com/v1/clienttoken` 换 client-token
 *   5. `POST spclient.wg.spotify.com/canvaz-cache/v0/canvases`（protobuf + iOS UA）
 *      → 响应里 `canvases[].canvas_url` 就是 canvaz.scdn.co 的 mp4
 *
 * 跟旧实现的差别：canvas 不再是「一个 id 一个 GET」，而是「一批 track 一次 POST」，
 * 而且必须带 client-token 和移动端 UA —— 少一样都拿不到。
 */
const SPOTIFY_TOTP_URL = 'https://raw.githubusercontent.com/xyloflake/spot-secrets-go/refs/heads/main/secrets/secretDict.json';
// 兜底 secret：字典拉不到时用它。Spotify 会回 totpVerExpired + totpValidUntil，过期了就得换新版本。
const SPOTIFY_TOTP_FALLBACK = [61, [44, 55, 47, 42, 70, 40, 34, 114, 76, 74, 50, 111, 120, 97, 75, 76, 94, 102, 43, 69, 49, 120, 118, 80, 64, 78]];
const SPOTIFY_CLIENT_ID = 'd8a5ed958d274c2e8ee717e6a4b0971d';
const SPOTIFY_APP_VERSION = '1.2.61.20.g3b4cd5b2';
// canvaz-cache 只认移动端：网页 UA 会被拒，必须是 Spotify iOS 客户端
const SPOTIFY_IOS_UA = 'Spotify/9.0.34.593 iOS/18.4 (iPhone15,3)';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0;
  let val = 0;
  let out = '';
  for (const b of buf) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  while (out.length % 8) out += '=';
  return out;
}

function base32Decode(s) {
  const clean = String(s).replace(/=+$/, '').toUpperCase();
  let bits = 0;
  let val = 0;
  const out = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) continue;
    val = (val << 5) | i;
    bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

/**
 * 把 secretDict.json 里的数字数组还原成 TOTP 的 base32 secret。
 * 变换就是 `byte ^ ((index % 33) + 9)`，然后拼成十进制字符串当 ASCII 走 base32。
 * （SimpMusic 里还套了一层 Base64.encode→decode，那是恒等操作，这里省掉）
 */
function buildTotpSecret(list) {
  const transformed = list.map((b, i) => b ^ ((i % 33) + 9));
  return base32Encode(Buffer.from(transformed.join(''), 'utf-8')).replace(/=+$/, '');
}

/** 标准 TOTP：HMAC-SHA1 / 30 秒步长 / 6 位（Google Authenticator 默认参数） */
function totpAt(secret, timestampMs) {
  const key = base32Decode(secret);
  const counter = Math.floor(timestampMs / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(buf).digest();
  const off = h[h.length - 1] & 0xf;
  const code = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(code % 1e6).padStart(6, '0');
}

// ---------- 极简 protobuf（只够 canvaz-cache 用） ----------
function pbVarint(n) {
  const out = [];
  let v = n;
  while (v > 127) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
  out.push(v);
  return Buffer.from(out);
}

function pbStr(field, str) {
  const b = Buffer.from(String(str), 'utf-8');
  return Buffer.concat([pbVarint((field << 3) | 2), pbVarint(b.length), b]);
}

function pbMsg(field, buf) {
  return Buffer.concat([pbVarint((field << 3) | 2), pbVarint(buf.length), buf]);
}

/**
 * 解一层 protobuf：`{ 字段号: [{ num } | { str, buf }] }`。
 * 不生成 schema —— canvas 的 proto 只有几个字段，而且 Spotify 时不时加字段，
 * 按 wire format 硬解比跟着改 proto 稳。
 */
function pbRead(buf) {
  const out = {};
  let p = 0;
  while (p < buf.length) {
    const k = readVarint(buf, p);
    if (!k) break;
    p = k.next;
    const field = Math.floor(k.value / 8);
    const wire = k.value % 8;
    if (field <= 0) break;
    if (wire === 0) {
      const v = readVarint(buf, p);
      if (!v) break;
      p = v.next;
      (out[field] = out[field] || []).push({ num: v.value });
    } else if (wire === 2) {
      const l = readVarint(buf, p);
      if (!l) break;
      p = l.next;
      const end = p + l.value;
      if (end > buf.length) break;
      const slice = buf.subarray(p, end);
      p = end;
      const text = slice.toString('utf-8');
      // 能当可见文本读的才当字符串，否则留原始 bytes 供上层递归
      const isText = !text.includes('\ufffd') && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text);
      (out[field] = out[field] || []).push(isText ? { str: text, buf: slice } : { buf: slice });
    } else if (wire === 5) {
      p += 4;
    } else if (wire === 1) {
      p += 8;
    } else {
      break;
    }
  }
  return out;
}

let _totpCache = null;
/** 拉最新 TOTP secret；6 小时内复用。拉不到就用内置的兜底版本。 */
async function loadTotpSecret(cfg) {
  if (_totpCache && Date.now() - _totpCache.at < 6 * 3600 * 1000) return _totpCache;
  try {
    const j = await getJson(SPOTIFY_TOTP_URL, { proxy: cfg.proxy, timeoutMs: 15000 });
    const vers = Object.keys(j || {}).map(Number).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    const ver = vers[vers.length - 1];
    const list = ver ? j[String(ver)] : null;
    if (Array.isArray(list) && list.length) {
      _totpCache = { ver, list, at: Date.now() };
      logger.debug(`Spotify TOTP secret 已更新：ver ${ver}（${list.length} 字节）`);
      return _totpCache;
    }
  } catch (e) {
    logger.debug(`Spotify TOTP secret 拉取失败：${e.message}`);
  }
  _totpCache = { ver: SPOTIFY_TOTP_FALLBACK[0], list: SPOTIFY_TOTP_FALLBACK[1], at: Date.now() };
  return _totpCache;
}

let _clientToken = { token: '', exp: 0 };
/** client-token 有效期通常 1 小时，按 expires_after_seconds 打折缓存 */
async function spotifyClientToken(cfg) {
  if (_clientToken.token && Date.now() < _clientToken.exp) return _clientToken.token;
  const r = await getBuffer('https://clienttoken.spotify.com/v1/clienttoken', {
    method: 'POST',
    proxy: cfg.proxy,
    timeoutMs: 15000,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36 Edg/135.0.0.0',
    },
    body: JSON.stringify({
      client_data: {
        client_version: '1.2.62.476.g2ad6e7f3',
        client_id: SPOTIFY_CLIENT_ID,
        js_sdk_data: {
          device_brand: 'Apple', device_model: 'unknown', os: 'macos', os_version: '10.15.7',
          device_id: '4fd0c748-b282-4927-9658-6d51a24e58b7', device_type: 'computer',
        },
      },
    }),
  });
  if (r.status !== 200) throw new Error(`clienttoken HTTP ${r.status}`);
  const j = JSON.parse(r.body.toString('utf-8'));
  const t = ((j || {}).granted_token || {}).token || '';
  if (!t) throw new Error('clienttoken 没回 granted_token');
  const ttl = Math.max(300, (Number(j.granted_token.expires_after_seconds) || 3600) - 120);
  _clientToken = { token: t, exp: Date.now() + ttl * 1000 };
  return t;
}

/**
 * TOTP 换 accessToken。
 * 先试 reason=transport（SimpMusic 实测更稳），拿到的 token 不是登录态就换 init 再来一次。
 */
async function spotifyTokenByTotp(cfg) {
  const spDc = cfg.spotify.spDc;
  const sec = await loadTotpSecret(cfg);
  const secret = buildTotpSecret(sec.list);

  const st = await getBuffer('https://open.spotify.com/api/server-time', {
    proxy: cfg.proxy,
    timeoutMs: 15000,
    headers: {
      Cookie: `sp_dc=${spDc}`,
      'App-platform': 'WebPlayer',
      'Spotify-App-Version': SPOTIFY_APP_VERSION,
      Accept: 'application/json',
      Origin: 'https://open.spotify.com',
      Referer: 'https://open.spotify.com/',
    },
  });
  if (st.status !== 200) throw new Error(`server-time HTTP ${st.status}`);
  const serverTime = Number(JSON.parse(st.body.toString('utf-8')).serverTime) || 0;
  if (!serverTime) throw new Error('server-time 没回 serverTime');

  const otp = totpAt(secret, serverTime * 1000);
  let last = '';
  for (const reason of ['transport', 'init']) {
    const q = `reason=${reason}&productType=mobile-web-player&totp=${otp}&totpServer=${otp}&totpVer=${sec.ver}`;
    const r = await getBuffer(`https://open.spotify.com/api/token?${q}`, {
      proxy: cfg.proxy,
      timeoutMs: 15000,
      headers: {
        Cookie: `sp_dc=${spDc}`,
        Accept: 'application/json',
        Origin: 'https://open.spotify.com',
        Referer: 'https://open.spotify.com/',
      },
    });
    const txt = r.body.toString('utf-8');
    if (r.status !== 200) {
      last = txt;
      // totpVerExpired：secret 版本过期，得换新版本（字典会自动更新，重试一次有机会）
      if (/totpVerExpired/.test(txt)) {
        logger.warn(`Spotify TOTP ver ${sec.ver} 已过期（${(txt.match(/"totpValidUntil":"([^"]+)"/) || [])[1] || '?'}），需要更新的 secret`);
      }
      logger.debug(`Spotify /api/token (${reason}) HTTP ${r.status}：${txt.slice(0, 160)}`);
      continue;
    }
    let j = {};
    try { j = JSON.parse(txt); } catch (e) { last = txt; continue; }
    const token = String(j.accessToken || '');
    if (!token) { last = txt; continue; }
    if (j.isAnonymous && reason === 'transport') {
      logger.debug('Spotify token 是匿名态，换 reason=init 再试');
      last = 'anonymous';
      continue;
    }
    if (j.isAnonymous) {
      throw new Error('sp_dc 已失效（Spotify 只回了匿名 token）：/cover login spotify 重新登录一次');
    }
    return { token, expMs: Number(j.accessTokenExpirationTimestampMs) || 0 };
  }
  throw new Error(`Spotify 换 token 失败：${String(last).slice(0, 120)}`);
}

/** 从 pathfinder 的 JSON 里递归捞所有 track 候选（结构随版本变，别写死路径） */
function collectTracks(node, out = [], depth = 0) {
  if (!node || depth > 10) return out;
  if (Array.isArray(node)) {
    for (const it of node) collectTracks(it, out, depth + 1);
    return out;
  }
  if (typeof node !== 'object') return out;
  const uri = node.uri || (node.data && node.data.uri);
  if (typeof uri === 'string' && /^spotify:track:[\w]{22}$/.test(uri)) {
    const d = node.data && node.data.uri ? node.data : node;
    const names = [];
    const walk = (x, dep) => {
      if (!x || dep > 6 || typeof x !== 'object') return;
      if (Array.isArray(x)) { for (const y of x) walk(y, dep + 1); return; }
      if (typeof x.name === 'string' && x.name.length) names.push(x.name);
      for (const k of Object.keys(x)) walk(x[k], dep + 1);
    };
    walk(d.artists || d.artist, 0);
    out.push({
      id: uri.slice('spotify:track:'.length),
      name: String(d.name || ''),
      artistText: [...new Set(names)].join('/'),
      duration: Number((d.duration || {}).totalMilliseconds || d.duration_ms || 0),
      albumName: String(((d.albumOfTrack || d.album || {}).name) || ''),
    });
    return out;
  }
  for (const k of Object.keys(node)) collectTracks(node[k], out, depth + 1);
  return out;
}

/** 搜歌：先用官方 v1/search（结构简单），不行退到 pathfinder */
async function spotifySearch(song, token, clientToken, cfg) {
  const q = `${song.name} ${song.artistText || ''}`.trim();
  const t0 = Date.now();
  // 搜索结果是个大 JSON（带专辑图、艺术家全套），不压一下就几百 KB 甚至几 MB
  const enc = { 'Accept-Encoding': 'gzip, deflate, br' };
  try {
    const r = await getBuffer(`https://api.spotify.com/v1/search?type=track&limit=8&q=${encodeURIComponent(q)}`, {
      proxy: cfg.proxy, timeoutMs: 15000, headers: { Authorization: `Bearer ${token}`, ...enc },
    });
    if (r.status === 200) {
      const j = JSON.parse(r.body.toString('utf-8'));
      const items = ((j.tracks || {}).items || []).map((t) => ({
        id: t.id,
        name: t.name,
        artistText: (t.artists || []).map((a) => a.name).join('/'),
        duration: Number(t.duration_ms) || 0,
        albumName: ((t.album || {}).name) || '',
      }));
      if (items.length) {
        logger.debug(`Spotify 搜索（v1）${items.length} 条 · ${Date.now() - t0}ms`);
        return items;
      }
    } else {
      logger.debug(`Spotify v1/search HTTP ${r.status}，改走 pathfinder`);
    }
  } catch (e) { logger.debug(`Spotify v1/search 失败：${e.message}，改走 pathfinder`); }

  const t1 = Date.now();
  const variable = JSON.stringify({
    searchTerm: q, offset: 0, limit: 8, numberOfTopResults: 8,
    includeAudiobooks: true, includePreReleases: false,
  });
  const sha = 'bc1ca2fcd0ba1013a0fc88e6cc4f190af501851e3dafd3e1ef85840297694428';
  const u = 'https://api-partner.spotify.com/pathfinder/v1/query?operationName=searchTracks'
    + `&variables=${encodeURIComponent(variable)}`
    + `&extensions=${encodeURIComponent(JSON.stringify({ persistedQuery: { version: 1, sha256Hash: sha } }))}`;
  const r = await getBuffer(u, {
    proxy: cfg.proxy, timeoutMs: 20000,
    headers: { Authorization: `Bearer ${token}`, 'Client-Token': clientToken, ...enc },
  });
  if (r.status !== 200) throw new Error(`Spotify 搜索 HTTP ${r.status}`);
  const list = collectTracks(JSON.parse(r.body.toString('utf-8')));
  logger.debug(`Spotify 搜索（pathfinder）${list.length} 条 · ${Date.now() - t1}ms`);
  return list;
}

/**
 * 查 canvas：POST 一批 track_uri，protobuf 回来。
 * 请求体结构（SimpMusic 的 CanvasBody）：
 *   message CanvasRequest { message Track { string track_uri = 1; } repeated Track tracks = 1; }
 * 响应结构：`canvases[].canvas_url`（字段 2）就是 mp4。
 */
async function spotifyCanvasUrl(trackId, token, clientToken, cfg) {
  const body = pbMsg(1, pbStr(1, `spotify:track:${trackId}`));
  // 直连是通的（Google 边缘节点），走代理反而偶尔超时；两个都试
  const fire = (proxy) => getBuffer('https://spclient.wg.spotify.com/canvaz-cache/v0/canvases', {
    method: 'POST',
    proxy,
    timeoutMs: proxy ? 20000 : 12000,
    maxBytes: 1024 * 1024,
    body,
    headers: {
      Accept: 'application/protobuf',
      'Content-Type': 'application/protobuf',
      Authorization: `Bearer ${token}`,
      'Client-Token': clientToken,
      'User-Agent': SPOTIFY_IOS_UA,
    },
  });
  let r;
  try { r = await fire(''); } catch (e) {
    if (!cfg.proxy) throw e;
    logger.debug(`canvaz-cache 直连失败（${e.message}），改走代理`);
    r = await fire(cfg.proxy);
  }
  if (r.status !== 200) throw new Error(`canvaz-cache HTTP ${r.status}`);
  const root = pbRead(r.body);
  const canvases = root[1] || [];
  for (const c of canvases) {
    const f = pbRead(c.buf);
    const url = ((f[2] || [])[0] || {}).str || '';
    if (/^https?:\/\//i.test(url)) {
      logger.debug(`canvaz-cache 命中（${r.body.length}B）`);
      return url;
    }
  }
  return '';
}

// Spotify 拿不到 token 时别再每首重试：一首白跑 2 秒 + 200KB，
// 整张专辑 12 首就是半分钟。失败后冷却 30 分钟，期间直接报同一句错。
const SPOTIFY_FAIL_TTL = 30 * 60 * 1000;
let _spFailAt = 0;
let _spFailMsg = '';

/** 让外部（CLI / 网页）改完凭证后能立刻重试，不用等冷却 */
function resetSpotifyCooldown() {
  _spFailAt = 0;
  _spFailMsg = '';
}

// 换来的 token 只在内存里放：它是短效的（约 1 小时），写进配置文件既没必要也容易过期后误导。
// 进程活着就一直复用，省掉每首歌都重跑一遍 TOTP。
let _spToken = { token: '', exp: 0 };

async function spotifyToken(cfg) {
  // ⓪ 冷却期内直接失败，什么请求都不发。
  //    放在最前面（而不是 token 之后）：整条链刚才已经证明不通了，
  //    这时候手里有没有 token 都一样是白跑。
  if (_spFailAt && Date.now() - _spFailAt < SPOTIFY_FAIL_TTL) {
    throw new Error(_spFailMsg);
  }

  // ① 本进程换过的 token，没过期就接着用
  if (_spToken.token && Date.now() < _spToken.exp) return _spToken.token;

  // ② 有缓存 / 手动粘的 accessToken 且没到 50 分钟，直接用。
  //    为什么是 50 而不是 60：token 官方有效期约 1 小时，留 10 分钟余量给转码排队。
  const at = cfg.spotify.accessToken;
  const atAt = cfg.spotify.accessTokenAt;
  if (at && atAt && Date.now() - atAt < 50 * 60 * 1000) {
    _spToken = { token: at, exp: atAt + 50 * 60 * 1000 };
    return at;
  }

  const spDc = cfg.spotify.spDc;
  if (!spDc) throw new Error('没配 Spotify 的 sp_dc：/cover spotify <sp_dc>（浏览器登录 open.spotify.com 后从 Cookie 里拷）');
  try {
    const r = await spotifyTokenByTotp(cfg);
    const exp = r.expMs
      ? Math.min(r.expMs - 60000, Date.now() + 50 * 60 * 1000)
      : Date.now() + 50 * 60 * 1000;
    _spToken = { token: r.token, exp };
    logger.debug(`Spotify token 已换到（${r.token.length} 字符，${Math.round((exp - Date.now()) / 60000)} 分钟内复用）`);
    return r.token;
  } catch (e) {
    _spFailAt = Date.now();
    _spFailMsg = `Spotify 换 token 失败：${e.message}`
      + `（${SPOTIFY_FAIL_TTL / 60000} 分钟内不再重试；sp_dc 过期就 /cover login spotify 重新登录）`;
    throw new Error(_spFailMsg);
  }
}

function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[\s\u3000]+/g, '').replace(/[（(\[【].*?[)）\]】]/g, '');
}

function pickBest(list, song, nameOf, artistOf, durOf, albumOf) {
  const want = normTitle(song.name);
  const wantArtists = String(song.artistText || '').toLowerCase().split(/[\/,&、]/).map((s) => s.trim()).filter(Boolean);
  const wantAlbum = normTitle(song.albumName);
  const dur = Number(song.duration) || 0;
  let best = null;
  let bestScore = -Infinity;
  for (const it of list || []) {
    const name = nameOf(it);
    const artists = String(artistOf(it) || '').toLowerCase();
    let score = 0;
    if (normTitle(name) === want) score += 100;
    else if (normTitle(name).includes(want) || want.includes(normTitle(name))) score += 40;
    for (const a of wantArtists) if (a && artists.includes(a)) score += 25;
    const d = Math.abs((durOf(it) || 0) - dur);
    if (dur && d < 3000) score += 20;
    else if (dur && d < 8000) score += 8;
    // 专辑名对得上再加一笔：整张专辑下载时同名曲（同名 remix / 现场版）特别多，
    // 靠歌名+歌手分不开，专辑是第三个区分维度
    if (wantAlbum && albumOf && normTitle(albumOf(it)) === wantAlbum) score += 15;
    if (score > bestScore) { bestScore = score; best = it; }
  }
  return bestScore >= 40 ? best : null;
}

/** 记一次失败并进入冷却（同一句错不再重复烧时间） */
function cooldown(msg) {
  _spFailAt = Date.now();
  _spFailMsg = msg;
  return msg;
}

async function spotifyResolve(song, cfg) {
  const token = await spotifyToken(cfg);
  const clientToken = await spotifyClientToken(cfg);

  let cands;
  try {
    cands = await spotifySearch(song, token, clientToken, cfg);
  } catch (e) {
    // 429 = 这个出口 IP 被限流（token 本身是好的）。换代理节点就好了，
    // 但别每首都重撞 —— 一样进冷却。
    if (/429/.test(e.message || '')) {
      throw new Error(cooldown('Spotify 搜索被限流（HTTP 429）：这个出口 IP 请求太密了。'
        + '换个代理节点（/cover proxy <地址>），或者过一阵再试。'
        + `（${SPOTIFY_FAIL_TTL / 60000} 分钟内不再重试）`));
    }
    throw e;
  }
  const track = pickBest(cands, song, (t) => t.name, (t) => t.artistText, (t) => t.duration, (t) => t.albumName);
  if (!track) throw new Error('Spotify 里没搜到匹配的曲子');

  const url = await spotifyCanvasUrl(track.id, token, clientToken, cfg);
  if (!url) throw new Error('这首歌在 Spotify 没有 Canvas');
  return {
    url,
    kind: 'mp4',
    provider: 'spotify',
    matched: `${track.name}${track.artistText ? ` — ${track.artistText}` : ''}`,
  };
}

async function appleResolve(song, cfg) {
  const dev = cfg.apple.developerToken;
  if (!dev) throw new Error('没配 Apple Music developer token：/cover apple <token>（见 docs/dynamic-cover.md）');
  const sf = cfg.apple.storefront || 'cn';
  const base = `https://amp-api.music.apple.com/v1/catalog/${sf}`;
  const headers = {
    Authorization: `Bearer ${dev}`,
    Origin: 'https://music.apple.com',
    Referer: 'https://music.apple.com/',
    ...(cfg.apple.mediaUserToken ? { 'Media-User-Token': cfg.apple.mediaUserToken } : {}),
  };
  const q = encodeURIComponent(`${song.name} ${song.artistText || ''}`.trim());
  const search = await getJson(`${base}/search?term=${q}&types=songs&limit=8&l=zh-cn`, { proxy: cfg.proxy, headers })
    .catch((e) => {
      if (/HTTP (401|403)/.test(e.message)) throw new Error('Apple token 失效了：/cover login apple 重新抓一次');
      throw e;
    });
  const items = (((search.results || {}).songs || {}).data) || [];
  const pick = pickBest(
    items,
    song,
    (s) => (s.attributes || {}).name,
    (s) => (s.attributes || {}).artistName,
    (s) => (s.attributes || {}).durationInMillis,
    (s) => (s.attributes || {}).albumName,
  );
  if (!pick) throw new Error('Apple Music 里没搜到匹配的曲子');
  // 动态封面（editorialVideo）挂在**专辑**上：单曲 extend 永远是空对象，
  // 必须 songs/{id}/albums 拿到专辑 id，再对专辑 extend=editorialVideo。
  const albums = await getJson(`${base}/songs/${encodeURIComponent(pick.id)}/albums`, { proxy: cfg.proxy, headers });
  const albumId = (((albums.data || [])[0]) || {}).id;
  if (!albumId) throw new Error('拿不到所属专辑，跳过 Apple 动态封面');
  const detail = await getJson(`${base}/albums/${encodeURIComponent(albumId)}?extend=editorialVideo&l=zh-cn`, { proxy: cfg.proxy, headers });
  const attrs = ((detail.data || [])[0] || {}).attributes || {};
  const ev = attrs.editorialVideo || {};
  // 每个字段是 { previewFrame, video }，video 是 m3u8 地址（个别版本也见过直接给字符串/url）
  const urlOf = (v) => {
    if (!v) return '';
    if (typeof v === 'string') return /^https?:/i.test(v) ? v : '';
    const s = v.video || v.url || '';
    return typeof s === 'string' && /^https?:/i.test(s) ? s : '';
  };
  // 方形优先（播放器封面就是方的）：motionDetailSquare 是 1:1，Tall 是 3:4
  const cand = ['motionDetailSquare', 'motionSquareVideo1x1', 'motionArtistSquare1x1',
    'motionDetailTall', 'motionTallVideo3x4', 'motionArtistWide']
    .map((k) => urlOf(ev[k]))
    .filter(Boolean);
  if (!cand.length) throw new Error('这张专辑在 Apple Music 没有动态封面（只有静态图）');
  return { url: cand[0], kind: 'hls', provider: 'apple', matched: `${attrs.name || ''} — ${attrs.artistName || ''}` };
}

/** 本地现成的视频：音频旁边的 `<同名>.cover.mp4`，或 config 里指定目录的 `<歌手 - 歌名>.mp4` */
function localResolve(song) {
  const side = sidecarPathOf(song);
  const cands = [];
  if (side) cands.push(side);
  const dir = String((config.load().dynamicCover || {}).dir || '');
  if (dir && fs.existsSync(dir)) {
    const base = `${song.artistText || ''} - ${song.name}`.replace(/[\\/:*?"<>|]/g, '_');
    for (const ext of VIDEO_EXT) cands.push(path.join(dir, base + ext));
    for (const ext of VIDEO_EXT) cands.push(path.join(dir, `${song.name}${ext}`.replace(/[\\/:*?"<>|]/g, '_')));
  }
  for (const c of cands) {
    try {
      const st = fs.statSync(c);
      if (st.isFile() && st.size > 2048) return { file: c, kind: 'file', provider: 'local', matched: path.basename(c) };
    } catch (e) { /* 下一个 */ }
  }
  return null;
}

// ---------- 转码 / 校验 ----------

function run(cmd, args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const timer = setTimeout(() => { try { p.kill(); } catch (e) { /* ignore */ } finish({ ok: false, error: '超时' }); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { if (err.length < 8000) err += d; });
    p.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: e.message }); });
    p.on('close', (code) => { clearTimeout(timer); finish({ ok: code === 0, code, out, err }); });
  });
}

/** 把任意输入（mp4 / m3u8 / 本地文件）压成一段小尺寸、无声、可循环的 mp4 */
async function normalize(input, dest, cfg, kind) {
  ensureDir(path.dirname(dest));
  const size = cfg.size;
  // 质量档：high 用 crf 20 + preset medium（慢一点，细节明显更实），std 保持老参数
  const q = cfg.quality === 'std'
    ? { crf: '24', preset: 'veryfast' }
    : { crf: '20', preset: 'medium' };
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (cfg.proxy && kind === 'hls') args.push('-http_proxy', cfg.proxy);
  args.push('-i', input);
  // maxSeconds = 0 表示不截断：动态封面本来就是整段循环，砍一刀循环点就断了
  if (cfg.maxSeconds > 0) args.push('-t', String(cfg.maxSeconds));
  args.push('-an');
  // Spotify Canvas 是 9:16 竖屏（也有 1:1 的），AMLL 插件要拿它做全屏 ——
  // 裁成方图就把构图裁没了，所以只缩不裁（宽 ≤720、高 ≤1280，保持比例）。
  // Apple / 本地 / 直链还是老样子：居中裁成 size×size 的方图，当封面用。
  const canvas = kind === 'spotify';
  const vf = canvas
    ? `scale=min(720\\,iw):-2:flags=lanczos,scale=-2:min(1280\\,ih):flags=lanczos,setsar=1`
    : `scale=${size}:${size}:force_original_aspect_ratio=increase,crop=${size}:${size},setsar=1`;
  args.push('-vf', vf);
  args.push('-r', '30', '-c:v', 'libx264', '-preset', q.preset, '-crf', q.crf, '-pix_fmt', 'yuv420p');
  args.push('-movflags', '+faststart', dest);
  // 不截断时源可能是几十秒，超时给宽一点
  const timeout = cfg.maxSeconds > 0 ? Math.max(30000, cfg.maxSeconds * 6000) : 180000;
  const r = await run(getFFmpeg(), args, timeout);
  if (!r.ok) {
    const hint = /ENOENT/i.test(r.error || r.err) ? '（ffmpeg 没找到，检查 tools.ffmpegPath）' : '';
    throw new Error(`转码失败${hint}：${String(r.err || r.error || `退出码 ${r.code}`).split('\n').pop().slice(0, 120)}`);
  }
  return true;
}

// ---------- 同封面去重 ----------

const SHARED_DIR = path.join(CACHE_DIR, '_shared');

/** 文件内容 sha1（前 16 位够用，也避免目录里出现超长文件名） */
function sha1OfFile(abs) {
  const h = crypto.createHash('sha1');
  const fd = fs.openSync(abs, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    try { fs.closeSync(fd); } catch (e) { /* 忽略 */ }
  }
  return h.digest('hex').slice(0, 16);
}

/**
 * 把转好的临时文件落到目标位置，同内容在磁盘上只占一份。
 *
 * 为什么要这个：Apple 的动态封面是**专辑级**的，一张 12 首的专辑抓下来就是 12 个字节完全相同的
 * mp4（每首 300~500KB，一张专辑白扔 4~6MB；1500 首的库能吃掉 1GB+）。
 * 做法：内容 sha1 命名的共享库里放一份，目标位置建**硬链接** —— 对播放器来说仍是普通文件，
 * 删掉任意一个也不影响其它（NTFS 引用计数）。跨盘不支持硬链接，退回复制。
 */
function placeWithDedupe(tmp, target, cfg) {
  ensureDir(path.dirname(target));
  if (!cfg || !cfg.dedupe) {
    try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch (e) { /* 忽略 */ }
    fs.renameSync(tmp, target);
    return { linked: false, shared: '', hash: '' };
  }
  const hash = sha1OfFile(tmp);
  ensureDir(SHARED_DIR);
  const shared = path.join(SHARED_DIR, `${hash}.mp4`);
  if (!fs.existsSync(shared)) {
    try { fs.renameSync(tmp, shared); }
    catch (e) { fs.copyFileSync(tmp, shared); try { fs.unlinkSync(tmp); } catch (_) { /* 忽略 */ } }
  } else {
    try { fs.unlinkSync(tmp); } catch (e) { /* 忽略 */ }
  }
  try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch (e) { /* 忽略 */ }
  try {
    fs.linkSync(shared, target);
    return { linked: true, shared, hash };
  } catch (e) {
    fs.copyFileSync(shared, target);
    return { linked: false, shared, hash };
  }
}

function probeVideo(abs) {
  return new Promise((resolve) => {
    const p = spawn(getFFprobe(), ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', abs], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const timer = setTimeout(() => { try { p.kill(); } catch (e) { /* ignore */ } finish(null); }, 15000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out);
        const v = (j.streams || []).find((s) => s.codec_type === 'video');
        if (!v) return finish(null);
        finish({
          duration: Number((j.format || {}).duration) || Number(v.duration) || 0,
          width: Number(v.width) || 0,
          height: Number(v.height) || 0,
          codec: v.codec_name || '',
        });
      } catch (e) { finish(null); }
    });
    p.on('error', () => { clearTimeout(timer); finish(null); });
  });
}

// ---------- 对外 ----------

/**
 * 抓一首歌的动态封面。
 * @param {object} song  {id, name, artistText, albumName, duration}
 * @param {object} opts  {url?:string, providers?:string[], force?:boolean, target?:string}
 *   target：显式指定输出文件（补已有专辑目录时用，和音乐库无关）
 * @returns {Promise<{ok:boolean, has?:boolean, abs?:string, rel?:string, bytes?:number, provider?:string, matched?:string, ms?:number, skipped?:boolean, error?:string}>}
 */
async function fetchForCore(song, opts = {}) {
  const t0 = Date.now();
  if (!song || song.id == null) return { ok: false, error: '缺少歌曲信息' };
  const cfg = cfgOf();
  // 一次要两版：交给 fetchBoth（它会分别调回这里，both=false 防止递归）
  const both = opts.both === undefined ? cfg.both : !!opts.both;
  if (both && !opts.target) return fetchBoth(song, opts, cfg);
  const explicit = opts.target ? path.resolve(opts.target) : '';
  if (!opts.force) {
    if (explicit) {
      try {
        const st = fs.statSync(explicit);
        if (st.isFile() && st.size > 2048) return { ok: true, skipped: true, has: true, abs: explicit, bytes: st.size, mtime: st.mtimeMs };
      } catch (e) { /* 不存在就继续抓 */ }
    } else {
      const st = status(song);
      if (st.has) return { ok: true, skipped: true, ...st, ms: Date.now() - t0 };
    }
  }

  const chain = Array.isArray(opts.providers) && opts.providers.length
    ? opts.providers
    : (opts.url ? ['url'] : (cfg.provider === 'auto' ? ['spotify', 'apple', 'local'] : [cfg.provider]));

  let lastErr = '';
  for (const name of chain) {
    const pid = String(name || '').trim();
    if (!pid) continue;
    let src = null;
    try {
      if (pid === 'url') {
        if (!opts.url) throw new Error('没给链接');
        src = { url: String(opts.url), kind: /\.m3u8(\?|$)/i.test(String(opts.url)) ? 'hls' : 'mp4', provider: 'url', matched: '' };
      } else if (pid === 'spotify') {
        src = await spotifyResolve(song, cfg);
      } else if (pid === 'apple' || pid === 'applemusic') {
        src = await appleResolve(song, cfg);
      } else if (pid === 'local') {
        src = localResolve(song);
        if (!src) throw new Error('本地没找到现成的动态封面');
      } else {
        throw new Error(`未知来源 ${pid}`);
      }
    } catch (e) {
      lastErr = e.message || String(e);
      logger.debug(`动态封面 · ${pid} 失败：${lastErr}`);
      continue;
    }

    const target = explicit || sidecarPathOf(song) || cachePathOf(song);
    const tmp = `${target}.part.mp4`;
    try {
      if (src.kind === 'file') {
        await normalize(src.file, tmp, cfg, 'file');
      } else if (src.kind === 'hls') {
        await normalize(src.url, tmp, cfg, 'hls');
      } else {
        const rawTmp = `${target}.src`;
        const tDl = Date.now();
        // Spotify 的 canvas 放在 canvaz.scdn.co（Google 边缘节点），国内直连通常比走代理快一截。
        // 先直连，失败了再按配置走代理 —— 两个环境都能跑。
        if (src.provider === 'spotify') {
          try {
            await downloadTo(src.url, rawTmp, { proxy: '', timeoutMs: 20000 });
          } catch (e) {
            if (!cfg.proxy) throw e;
            logger.debug(`canvas 直连下载失败（${e.message}），改走代理`);
            try { fs.unlinkSync(rawTmp); } catch (e2) { /* 可能没生成 */ }
            await downloadTo(src.url, rawTmp, { proxy: cfg.proxy, timeoutMs: 40000 });
          }
        } else {
          await downloadTo(src.url, rawTmp, { proxy: cfg.proxy, timeoutMs: 30000 });
        }
        const dlMs = Date.now() - tDl;
        try {
          const tEnc = Date.now();
          // 把来源一起传下去：spotify 的 canvas 要保留竖屏比例（见 normalize）
          await normalize(rawTmp, tmp, cfg, src.provider);
          logger.debug(`${src.provider} 下载 ${dlMs}ms · 转码 ${Date.now() - tEnc}ms`);
        } finally {
          try { fs.unlinkSync(rawTmp); } catch (e) { /* ignore */ }
        }
      }
      const info = await probeVideo(tmp);
      let bytes = 0;
      try { bytes = fs.statSync(tmp).size; } catch (e) { bytes = 0; }
      if (!info || !info.duration || bytes < 2048) {
        try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
        throw new Error('转出来的文件不是有效视频');
      }
      // 落盘：同内容（同一张专辑的动图）只占一份磁盘，目标位置建硬链接
      const placed = placeWithDedupe(tmp, target, cfg);
      recordSource(target, src.provider);   // 记住这版是哪来的（单版抓取时靠它认版本）
      const rel = path.relative(path.resolve(config.load().downloadDir), target).replace(/\\/g, '/');
      const inLib = !explicit && !!store.find(song.id);
      if (inLib && !rel.startsWith('..')) store.patch(song.id, { dynRel: rel });
      logger.info(`动态封面已就绪：${song.name}（${src.provider}${src.matched ? ` · ${src.matched}` : ''}`
        + ` · ${Math.round(bytes / 1024)}KB · ${info.duration.toFixed(1)}s`
        + `${placed.linked ? ' · 同封面已去重' : ''}）`);
      // 顺手给 AMLL 插件镜像一份：插件只能读 %APPDATA%，读不到音乐目录
      if (cfg.amllMirror) {
        try { amllMirror(song); } catch (e) { logger.debug(`AMLL 副本写入失败：${e.message}`); }
      }
      return {
        ok: true, has: true, abs: target,
        rel: rel.startsWith('..') ? '' : rel,
        bytes, provider: src.provider, matched: src.matched,
        duration: info.duration, width: info.width, height: info.height,
        ms: Date.now() - t0,
      };
    } catch (e) {
      lastErr = e.message || String(e);
      logger.warn(`动态封面 · ${pid} 转码/落盘失败：${lastErr}`);
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (err) { /* ignore */ }
    }
  }
  return { ok: false, error: lastErr || '没有可用的动态封面来源', ms: Date.now() - t0 };
}

// ---------- 抓取状态（给 AMLL 插件判断「还要不要继续问」） ----------
/**
 * 为什么要记这两张表：
 *   插件每 3 秒问一次「这首有没有封面」。没封面的歌如果一直问，它就只能一直空转，
 *   以前还会退到 `/api/cover-video` 拿 404（每首每 3 秒两条请求）。
 *   把「正在抓 / 上次为什么失败」记在这里，一次就能告诉插件：停下，原因是什么。
 *
 * 只在内存里 —— 重启后自然重试，不落盘（失败原因是短效信息，写文件只会误导）。
 */
const fetchInflight = new Set();                  // 正在抓的歌曲 id
const fetchFails = new Map();                     // id → { at, error }
const FETCH_FAIL_TTL = 6 * 60 * 60 * 1000;        // 失败信息记 6 小时

/** @returns {{fetching:boolean, fail:{at:number,ago:number,error:string}|null}} */
function fetchStateOf(id) {
  const key = String(id == null ? '' : id);
  if (!key) return { fetching: false, fail: null };
  const f = fetchFails.get(key);
  if (f && Date.now() - f.at > FETCH_FAIL_TTL) fetchFails.delete(key);
  const cur = fetchFails.get(key) || null;
  return {
    fetching: fetchInflight.has(key),
    fail: cur ? { at: cur.at, ago: Date.now() - cur.at, error: cur.error } : null,
  };
}

/** 忘掉上次的失败（`/cover --force`、手动重试前用） */
function clearFetchFail(id) {
  fetchFails.delete(String(id == null ? '' : id));
}

/**
 * 现在能不能抓：按 provider 链看凭证/目录有没有配。
 * 插件据此决定「拉取」按钮该不该亮 —— 一个没凭证的按钮只会让人白等半分钟。
 */
function sourcesReady() {
  const cfg = cfgOf();
  const tokenFresh = cfg.spotify.accessToken
    && Date.now() - Number(cfg.spotify.accessTokenAt || 0) < 50 * 60 * 1000;
  const spotify = !!cfg.spotify.spDc || !!tokenFresh;
  const apple = !!cfg.apple.developerToken;
  const local = !!cfg.dir;
  const chain = cfg.provider === 'auto' ? ['spotify', 'apple', 'local'] : [cfg.provider];
  const usable = chain.filter((n) => n === 'url'
    || (n === 'spotify' && spotify)
    || (n === 'apple' && apple)
    || (n === 'local' && local));
  return { spotify, apple, local, chain: usable, ok: usable.length > 0 };
}

/**
 * 一首歌的动态封面「体检报告」：有没有、两版各在不在、在不在抓、上次为什么失败。
 * 插件一次拿全，不用再自己拼结论。
 */
function report(song) {
  if (!song || song.id == null) return { ok: false, error: '缺少歌曲信息' };
  const id = String(song.id);
  const main = status(song);
  const apple = statusVer(song, 'apple');
  const spotify = statusVer(song, 'spotify');
  const has = !!(main.has || apple.has || spotify.has);
  const stt = fetchStateOf(id);
  const src = sourcesReady();
  const cfg = cfgOf();
  const reason = has ? ''
    : stt.fetching ? '正在抓取…'
      : stt.fail ? `上次抓取失败：${stt.fail.error}`
        : src.ok ? '这首歌在 Spotify / Apple 都没有动态封面'
          : '还没有可用的来源（先在下载器里登录 Spotify，或抓一次 Apple token）';
  return {
    ok: true,
    id,
    has,
    primary: !!main.has,
    apple: !!apple.has,
    spotify: !!spotify.has,
    bytes: main.bytes || apple.bytes || spotify.bytes || 0,
    mtime: Math.round(main.mtime || apple.mtime || spotify.mtime || 0),
    where: main.where || '',
    fetching: stt.fetching,
    fail: stt.fail,
    canFetch: src.ok,
    sources: src.chain,
    both: cfg.both,
    prefer: cfg.prefer,
    reason,
  };
}

/**
 * 抓封面的唯一入口（同一首不会被并发抓两遍）。
 *
 * 插件连点「拉取」、试听后台抓、网页浮层抓撞在一起时，以前会同时跑两条
 * 「搜歌 + 下载 + ffmpeg」——白烧两次 CPU，还可能互相踩临时文件。
 * 这里做一次去重：第二个人直接被告知「正在抓」，等就是了。
 */
async function fetchFor(song, opts = {}) {
  if (!song || song.id == null) return fetchForCore(song, opts);
  const key = String(song.id);
  if (fetchInflight.has(key)) return { ok: false, busy: true, error: '这首正在抓取中，稍等一下' };
  fetchInflight.add(key);
  try {
    const r = await fetchForCore(song, opts);
    if (r && r.ok) fetchFails.delete(key);
    else if (r) fetchFails.set(key, { at: Date.now(), error: r.error || '没抓到动态封面' });
    return r;
  } catch (e) {
    fetchFails.set(key, { at: Date.now(), error: e.message || String(e) });
    throw e;
  } finally {
    fetchInflight.delete(key);
  }
}

// ---------- 两版并存 + 一键切换 ----------

const SWITCH_SCRIPT = '切换动态封面.cmd';

/**
 * 把 dst 换成指向 src 的硬链接（跨盘不支持硬链接就退回复制）。
 * song 可选：给了就顺手更新库里的 dynRel，网页那边立刻能播到新的一版。
 */
function linkFile(dst, src, song) {
  if (!dst || !src) return '';
  try {
    if (!fs.existsSync(src)) return '';
    try { if (fs.existsSync(dst)) fs.unlinkSync(dst); } catch (e) { /* 忽略 */ }
    try { fs.linkSync(src, dst); } catch (e) { fs.copyFileSync(src, dst); }
    if (song && song.id != null) {
      const rec = store.find(song.id);
      if (rec) {
        const rel = path.relative(path.resolve(config.load().downloadDir), dst).replace(/\\/g, '/');
        if (!rel.startsWith('..')) store.patch(song.id, { dynRel: rel });
      }
    }
    return dst;
  } catch (e) {
    logger.debug(`切换主封面失败：${e.message}`);
    return '';
  }
}

/** 把主文件 `<同名>.cover.mp4` 换成指向某一版的硬链接（播放器只认主文件，所以切换是瞬时的） */
function linkPrimary(song, ver) {
  return linkFile(targetOf(song, ''), targetOf(song, ver), song);
}

/**
 * 在目录里放一个切换脚本。
 * 为什么是「脚本」而不是程序里切：SPW 之类播放器只认同目录的 `<同名>.cover.mp4`，
 * 用户在资源管理器里双击一下就换版本，不用回命令行。
 * 脚本内容全是 ASCII —— cmd 的编码坑（GBK/UTF-8/BOM）一次都不要踩。
 */
function writeSwitchScriptAt(dir) {
  if (!dir) return '';
  const file = path.join(dir, SWITCH_SCRIPT);
  const body = [
    '@echo off',
    'setlocal enabledelayedexpansion',
    'rem Switch the dynamic cover version for every song in this folder.',
    'rem It only rewrites <song>.cover.mp4 (a hard link), the apple/spotify copies stay.',
    'if "%~1"=="" goto usage',
    'set "VER=%~1"',
    'if /i not "%VER%"=="apple" if /i not "%VER%"=="spotify" goto usage',
    'set /a N=0',
    'for %%F in ("*.cover.%VER%.mp4") do (',
    '  set "NAME=%%~nF"',
    '  set "BASE=!NAME:.cover.%VER%=.cover!"',
    '  del /f /q "!BASE!.mp4" >nul 2>nul',
    '  mklink /H "!BASE!.mp4" "%%F" >nul 2>nul',
    '  if errorlevel 1 copy /y "%%F" "!BASE!.mp4" >nul',
    '  set /a N+=1',
    '  echo   !BASE!.mp4  ^<-  %VER%',
    ')',
    'if "!N!"=="0" echo No %VER% version found in this folder.',
    'goto end',
    ':usage',
    'echo Usage: %~nx0 apple ^| spotify',
    ':end',
    'endlocal',
    '',
  ].join('\r\n');
  try {
    fs.writeFileSync(file, body, 'ascii');
    return file;
  } catch (e) {
    logger.debug(`切换脚本写入失败：${e.message}`);
    return '';
  }
}

/** 入库的歌：脚本放在音频所在目录 */
function writeSwitchScript(song) {
  const side = sidecarPathOf(song);
  return side ? writeSwitchScriptAt(path.dirname(side)) : '';
}

/**
 * 一次抓两版（apple + spotify），主文件按 `prefer` 指向其中一版。
 * 哪版抓不到就只用另一版——两版都抓不到才算失败。
 * @param {object} opts 可传 `_targetOf(ver)` / `_scriptDir` 覆盖落盘位置（按文件补封面时用）
 */
async function fetchBoth(song, opts = {}, cfg = cfgOf()) {
  const t0 = Date.now();
  const vers = ['apple', 'spotify'];
  const tf = typeof opts._targetOf === 'function' ? opts._targetOf : (v) => targetOf(song, v);
  const rs = await Promise.all(vers.map((v) => fetchForCore(song, {
    ...opts, both: false, providers: [v], target: tf(v),
  }).catch((e) => ({ ok: false, error: e.message || String(e) }))));
  const got = {};
  rs.forEach((r, i) => { if (r && r.ok && r.has) got[vers[i]] = r; });
  const names = Object.keys(got);
  if (!names.length) {
    const errs = rs.map((r) => (r && r.error) || '').filter(Boolean).join(' / ');
    return { ok: false, error: errs || '两版都没抓到', ms: Date.now() - t0 };
  }
  const pick = got[cfg.prefer] ? cfg.prefer : names[0];
  const primary = linkFile(tf(''), tf(pick), song);
  const script = writeSwitchScriptAt(opts._scriptDir
    || (sidecarPathOf(song) ? path.dirname(sidecarPathOf(song)) : ''));
  logger.info(`动态封面两版：${names.join(' + ')}（当前用 ${pick}）`);
  return {
    ok: true, has: true, both: names, prefer: pick, primary, script,
    abs: tf(pick), bytes: got[pick].bytes, provider: pick,
    duration: got[pick].duration, width: got[pick].width, height: got[pick].height,
    ms: Date.now() - t0,
  };
}

/** 遍历目录，把所有 `<同名>.cover.<ver>.mp4` 换成主文件（TUI `/cover pick` 用） */
function switchVersion(dir, ver) {
  const v = String(ver || '').toLowerCase();
  if (!/^(apple|spotify)$/.test(v)) return { ok: false, error: '版本只能是 apple 或 spotify' };
  const root = path.resolve(String(dir || ''));
  let st;
  try { st = fs.statSync(root); } catch (e) { return { ok: false, error: `目录不存在：${root}` }; }
  if (!st.isDirectory()) return { ok: false, error: `不是目录：${root}` };
  const suffix = `.cover.${v}.mp4`;
  let switched = 0;
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of ents) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) { walk(full); continue; }
      if (!ent.name.toLowerCase().endsWith(suffix)) continue;
      const base = full.slice(0, -suffix.length) + '.cover.mp4';
      try {
        try { if (fs.existsSync(base)) fs.unlinkSync(base); } catch (e) { /* 忽略 */ }
        try { fs.linkSync(full, base); } catch (e) { fs.copyFileSync(full, base); }
        switched++;
      } catch (e) {
        logger.debug(`切换失败 ${ent.name}：${e.message}`);
      }
    }
  };
  walk(root);
  if (switched) logger.info(`动态封面已切到 ${v}：${switched} 首（${root}）`);
  return { ok: true, switched, root, version: v };
}

// ---------- 抽一帧当静态封面（给 AMLL 用） ----------

const FRAMES_DIR = path.join(CACHE_DIR, '_frames');

/**
 * 从动态封面里抽一帧静态图（默认 480×480 JPEG）。
 *
 * 为什么要这个：AMLL Player 的 ws 协议 v2 里，封面只有 `setCover` 一个字段，
 * 取值是 `Uri{url}` 或 `Data{image}` —— **没有「放视频」这一项**，动态封面根本传不过去。
 * 退一步的做法：把首帧抽出来、base64 塞进 `Data{image}` 推过去。好处很实在 ——
 * 动态封面是 640×640 的官方图，比网易云那 300px 的封面清楚得多，AMLL 上看到的是同一张画面。
 *
 * 用 JPEG 而不是 PNG：480px 的 PNG 有三四百 KB，base64 之后接近 1MB，
 * 一首一首往 WebSocket 里塞没必要；JPEG 同尺寸只要 30~50KB，AMLL 那点显示面积看不出区别。
 *
 * 帧文件按 mp4 的「路径 + 大小 + mtime + 尺寸」缓存，同一个文件只抽一次。
 * @param {string} mp4Abs 动态封面 mp4
 * @param {object} [opts] { at=0 取第几秒, size=480, mime='image/jpeg' }
 * @returns {Promise<string>} 图片绝对路径，失败返回 ''
 */
async function frameOf(mp4Abs, opts = {}) {
  if (!mp4Abs || !fs.existsSync(mp4Abs)) return '';
  let st;
  try { st = fs.statSync(mp4Abs); } catch (e) { return ''; }
  if (st.size < 2048) return '';
  ensureDir(FRAMES_DIR);
  const size = clampNum(opts.size, 96, 1080, 480);
  const jpeg = String(opts.mime || 'image/jpeg').includes('jpeg');
  const key = crypto.createHash('sha1')
    .update(`${mp4Abs}|${st.size}|${Math.round(st.mtimeMs)}|${size}|${jpeg ? 'jpg' : 'png'}`)
    .digest('hex').slice(0, 16);
  const out = path.join(FRAMES_DIR, `${key}.${jpeg ? 'jpg' : 'png'}`);
  try {
    if (fs.statSync(out).size > 1024) return out;
  } catch (e) { /* 还没抽过 */ }
  const at = Math.max(0, Number(opts.at) || 0);
  const r = await run(getFFmpeg(), [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-ss', String(at), '-i', mp4Abs, '-frames:v', '1',
    '-vf', `scale=${size}:${size}:force_original_aspect_ratio=increase,crop=${size}:${size}`,
    ...(jpeg ? ['-q:v', '4'] : ['-q:v', '3']),
    out,
  ], 20000);
  if (!r.ok) {
    logger.debug(`抽帧失败：${String(r.err || r.error || '').split('\n').pop().slice(0, 120)}`);
    try { fs.unlinkSync(out); } catch (e) { /* 忽略 */ }
    return '';
  }
  try { return fs.statSync(out).size > 1024 ? out : ''; } catch (e) { return ''; }
}

/** 某首歌某一版封面的首帧（ver 为空 = 当前主文件） */
async function frameFor(song, ver = '', opts = {}) {
  return frameOf(targetOf(song, ver), opts);
}

/** 清掉抽出来的帧（切版本 / 删封面时顺手调，别让 _frames 越堆越多） */
function cleanFrames(keep = []) {
  const keepSet = new Set(keep.map((p) => path.basename(String(p || ''))).filter(Boolean));
  let removed = 0;
  let ents = [];
  try { ents = fs.readdirSync(FRAMES_DIR); } catch (e) { return 0; }
  for (const f of ents) {
    if (!/\.(png|jpg)$/i.test(f) || keepSet.has(f)) continue;
    try { fs.unlinkSync(path.join(FRAMES_DIR, f)); removed++; } catch (e) { /* 忽略 */ }
  }
  return removed;
}

// ---------- 已有专辑目录：按文件补封面 ----------

/** 读音频的标签/时长（补旧目录时用；读不到就退回按文件名猜） */
function probeAudio(abs) {
  return new Promise((resolve) => {
    const p = spawn(getFFprobe(), ['-v', 'quiet', '-print_format', 'json', '-show_format', abs], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const timer = setTimeout(() => { try { p.kill(); } catch (e) { /* ignore */ } finish(null); }, 15000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => {
      clearTimeout(timer);
      try {
        const f = (JSON.parse(out) || {}).format || {};
        const tags = f.tags || {};
        const key = (...names) => {
          for (const k of Object.keys(tags)) {
            if (names.includes(k.toLowerCase())) return String(tags[k] || '');
          }
          return '';
        };
        finish({
          duration: Math.round((Number(f.duration) || 0) * 1000),
          name: key('title'),
          artistText: key('artist', 'album_artist', 'albumartist'),
          albumName: key('album'),
        });
      } catch (e) { finish(null); }
    });
    p.on('error', () => { clearTimeout(timer); finish(null); });
  });
}

/** 音频旁边的动态封面路径：`<同名>.cover.mp4` */
function sidecarOfAudio(abs) {
  return String(abs).replace(/\.[^.\\/]+$/, '') + '.cover.mp4';
}

/** 从音频文件的标签（读不到就按「歌手 - 歌名」猜）拼一个假 song，喂给 fetchFor */
function songFromAudio(abs, meta = {}) {
  const stem = path.basename(String(abs).replace(/\.[^.\\/]+$/, ''));
  let name = meta.name;
  let artist = meta.artistText;
  if (!name) {
    const parts = stem.split(' - ');
    if (parts.length > 1) {
      artist = parts[0].trim();
      name = parts.slice(1).join(' - ').trim();
    } else {
      name = stem;
    }
  }
  return {
    id: `file:${path.basename(abs)}`,
    name: name || stem,
    artistText: artist || '',
    albumName: meta.albumName || '',
    duration: meta.duration || 0,
  };
}

/**
 * 给磁盘上的一个音频文件补动态封面（不查音乐库，直接写同目录同名 .cover.mp4）。
 * 元数据优先用文件标签；没有标签就按下载器默认的「歌手 - 歌名」猜。
 * opts.both 为真时抓两版：`<同名>.cover.apple.mp4` + `<同名>.cover.spotify.mp4`，
 * 主文件指向 prefer 那版，并在目录里放一份切换脚本。
 */
async function fetchForFile(abs, opts = {}) {
  const t0 = Date.now();
  if (!abs || !fs.existsSync(abs)) return { ok: false, file: abs, error: '文件不存在' };
  const cfg = cfgOf();
  const both = opts.both === undefined ? cfg.both : !!opts.both;
  const target = opts.target || sidecarOfAudio(abs);
  if (!opts.force && !both) {
    try {
      const st = fs.statSync(target);
      if (st.isFile() && st.size > 2048) return { ok: true, skipped: true, file: abs, abs: target, bytes: st.size, ms: Date.now() - t0 };
    } catch (e) { /* 没有就继续 */ }
  }
  const meta = (await probeAudio(abs)) || {};
  const song = songFromAudio(abs, meta);
  const r = both
    // 两版：各版有自己的目标文件，已存在的会被 fetchFor 跳过，所以这里不强制 force
    ? await fetchBoth(song, {
      ...opts,
      both: true,
      _targetOf: (v) => (v ? targetOfAudio(abs, v) : target),
      _scriptDir: path.dirname(abs),
    }, cfg)
    : await fetchFor(song, { ...opts, target, force: true });
  return { ...r, file: abs, name: song.name, artistText: song.artistText, albumName: song.albumName };
}

const AUDIO_RE = /\.(mp3|flac|m4a|wav|ogg|aac|ape|wv|aiff?|wma|opus)$/i;

/**
 * 扫一个目录（默认含子文件夹）给里面的音频补动态封面。
 * @param {string} dir 专辑/根目录
 * @param {object} opts
 *   deep      是否递归子文件夹（默认 true）
 *   force     已有的也重抓
 *   limit     最多处理多少个文件（0 = 不限）
 *   jobs      并发数（默认 1；对面限流时别调大）
 *   dry       true = 只列计划，不真抓
 *   onStep    ({ index, total, file, result }) => void  每首结束时回调
 * @returns {Promise<{root:string, total:number, ok:number, skipped:number, failed:number, bytes:number, ms:number, items:object[]}>}
 */
async function fillFolder(dir, opts = {}) {
  const t0 = Date.now();
  const root = path.resolve(String(dir || ''));
  let st;
  try { st = fs.statSync(root); } catch (e) { throw new Error(`目录不存在：${root}`); }
  if (!st.isDirectory()) throw new Error(`不是目录：${root}`);

  const deep = opts.deep !== false;
  const files = [];
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    for (const ent of ents) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) { if (deep) walk(full); continue; }
      if (AUDIO_RE.test(ent.name)) files.push(full);
    }
  };
  walk(root);
  const limit = Math.max(0, Number(opts.limit) || 0);
  const picked = limit ? files.slice(0, limit) : files;
  const total = picked.length;

  const items = [];
  let ok = 0;
  let skipped = 0;
  let failed = 0;
  let bytes = 0;
  const jobs = Math.max(1, Math.min(6, Number(opts.jobs) || 3));
  let cursor = 0;
  let done = 0;

  const one = async () => {
    while (cursor < picked.length) {
      const idx = cursor++;
      const file = picked[idx];
      let r;
      if (opts.dry) {
        const target = sidecarOfAudio(file);
        const has = fs.existsSync(target);
        r = { ok: true, skipped: has, dry: true, file, abs: has ? target : '', name: path.basename(file) };
      } else {
        try {
          r = await fetchForFile(file, {
            force: !!opts.force,
            providers: opts.providers,
            url: opts.url,
            proxy: opts.proxy,
            both: opts.both,
          });
        } catch (e) {
          r = { ok: false, file, error: e.message || String(e) };
        }
      }
      done++;
      if (r.ok && r.skipped) skipped++;
      else if (r.ok) { ok++; bytes += Number(r.bytes) || 0; }
      else failed++;
      items.push(r);
      if (typeof opts.onStep === 'function') {
        try { opts.onStep({ index: done, total, file, result: r }); } catch (e) { /* 回调出错不影响批量 */ }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, picked.length || 1) }, one));

  return { root, total, ok, skipped, failed, bytes, ms: Date.now() - t0, items, files };
}

/** 清掉某首歌的动态封面（文件 + 库里字段） */function remove(song) {
  if (!song || song.id == null) return { ok: false, error: '缺少歌曲信息' };
  const st = status(song);
  let removed = 0;
  if (st.has && st.abs) {
    try { fs.unlinkSync(st.abs); removed++; } catch (e) { /* ignore */ }
  }
  const rec = store.find(song.id);
  if (rec && rec.dynRel) store.patch(song.id, { dynRel: '' });
  return { ok: true, removed };
}

/** 统计：库里记了多少、缓存目录有多少、总体积 */
function stats() {
  const items = store.list().filter((it) => it.dynRel);
  let bytes = 0;       // 逻辑体积：每首歌各算一份
  let realBytes = 0;   // 磁盘实际占用：同 inode 只算一次（硬链接去重后）
  const seen = new Set();
  for (const it of items) {
    const abs = store.absOf(it.dynRel);
    try {
      const st = fs.statSync(abs);
      bytes += st.size;
      const key = `${st.dev}:${st.ino}`;
      if (st.ino && seen.has(key)) continue;
      if (st.ino) seen.add(key);
      realBytes += st.size;
    } catch (e) { /* ignore */ }
  }
  let cached = 0;
  let cachedBytes = 0;
  try {
    for (const f of fs.readdirSync(CACHE_DIR)) {
      if (!/\.mp4$/i.test(f)) continue;
      cached++;
      try { cachedBytes += fs.statSync(path.join(CACHE_DIR, f)).size; } catch (e) { /* ignore */ }
    }
  } catch (e) { cached = 0; }
  let shared = 0;
  try { shared = fs.readdirSync(SHARED_DIR).filter((f) => /\.mp4$/i.test(f)).length; } catch (e) { shared = 0; }
  let frames = 0;
  try { frames = fs.readdirSync(FRAMES_DIR).filter((f) => /\.(png|jpg)$/i.test(f)).length; } catch (e) { frames = 0; }
  const cfg = cfgOf();
  const amll = amllMirrorStats();
  return {
    library: items.length, cached, bytes, realBytes, saved: Math.max(0, bytes - realBytes),
    cachedBytes, shared, frames,
    // 给 AMLL 插件的那份副本（%APPDATA% 下，插件用 convertFileSrc 直接读）
    amllCount: amll.count, amllBytes: amll.bytes, amllDir: amll.dir,
    enabled: cfg.enabled, provider: cfg.provider,
    quality: cfg.quality, size: cfg.size, dedupe: cfg.dedupe, both: cfg.both, prefer: cfg.prefer,
    maxSeconds: cfg.maxSeconds,
    previewFetch: cfg.previewFetch, amllMirror: cfg.amllMirror,
    hasSpotify: !!cfg.spotify.spDc, hasApple: !!cfg.apple.developerToken,
    // 短效 token 的状态：有没有、还能用多久（毫秒，负值=已过期）
    spotifyToken: !!cfg.spotify.accessToken,
    spotifyTokenLeft: cfg.spotify.accessToken && cfg.spotify.accessTokenAt
      ? Math.max(0, 50 * 60 * 1000 - (Date.now() - cfg.spotify.accessTokenAt))
      : 0,
    spotifyCooling: !!(_spFailAt && Date.now() - _spFailAt < SPOTIFY_FAIL_TTL),
    dir: CACHE_DIR,
  };
}

module.exports = {
  status, fetchFor, remove, stats, probeVideo,
  // 抓取状态：有没有 / 在不在抓 / 上次为什么失败 / 能不能抓
  report, sourcesReady, fetchStateOf, clearFetchFail,
  fetchForFile, fillFolder, sidecarOfAudio, probeAudio,
  // 两版并存：抓两版 / 切换主文件 / 生成一键切换脚本
  fetchBoth, switchVersion, linkPrimary, linkFile, writeSwitchScript, writeSwitchScriptAt,
  targetOf, targetOfAudio, versionsOf, recordSource, primaryProviderOf,
  // 抽一帧当静态封面（AMLL 只收静态图，动态封面传不过去）
  frameOf, frameFor, cleanFrames,
  // 给 AMLL Player 插件的本地副本（%APPDATA% 下，asset 协议才读得到）
  amllMirror, amllVersions, amllMirrorStats, AMLL_COVER_DIR, statusVer,
  // AMLL 插件行为设置（版本 / Canvas 频率 / 重复次数），命令与插件设置页共用
  amllSettings, mergeAmllSettings,
  /**
   * 登录一次就拿到凭证（打开本机浏览器，用户只做登录这一步）。
   * spotify → sp_dc；apple → amp-api 的 Bearer token。抓完直接写配置。
   */
  login: (kind, opts = {}) => require('./browser-login').captureAndSave(kind, opts),
  /**
   * 抓 Spotify 的短效 accessToken（web player 的 Bearer）。
   * 换 token 的接口全封了，只能从浏览器请求头里捞 —— 见 browser-login.js 里的注释。
   */
  spotifyTokenLogin: (opts = {}) => {
    resetSpotifyCooldown();
    return require('./browser-login').captureSpotifyTokenAndSave(opts);
  },
  resetSpotifyCooldown,
  // 给测试用的内部件
  _internals: { harvestStrings, pickVideoUrl, readVarint, normalize, cfgOf, getBuffer, getJson, cachePathOf, sidecarPathOf, pickBest, sourceKeyOf, resetSources: () => { sourceMap = null; } },
};
