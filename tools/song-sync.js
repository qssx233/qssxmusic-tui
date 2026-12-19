#!/usr/bin/env node
/**
 * 歌曲自动对位 / 自检自修（Song Sync）
 *
 * 一条命令同时判两件事，判错就改：
 *   A. 音频自身的元数据标签（title / artist / album / track / 乱码 / 空值）
 *   B. 随附的 .lrc 歌词是否与这首歌对得上
 *
 * 判定证据（不靠猜）：
 *   1. 音频自身时长（ffprobe）—— 与官方录音时长比对，能识别「Live / 剪辑版 / 错源」
 *   2. LRCLIB 精确匹配（歌名+歌手+专辑+时长，接口自带 ±2s 容差）拿到官方 title/artist/album/同步歌词
 *   3. 文件名「歌手 - 歌名」与目录结构（歌手\<歌手>\<专辑>）作为本地交叉证据
 *   4. 歌词行级覆盖率（官方每句能否在本地找到，抗译文/繁简）
 *
 * 修什么、什么时候修：
 *   fill     标签空 / 乱码 → 用官方值或文件名补
 *   fix      标签与官方冲突，且时长对得上（确认是同一录音）→ 改
 *   replace  歌词对不上，官方有同步词，且时长对得上 → 换
 *   version_diff  时长差太多（Live/剪辑版）→ 不替换，只报告
 *   no_source     LRCLIB 无记录 → 只做本地规则，不瞎写
 *
 * 用法:
 *   node tools/song-sync.js "E:\音乐"                     # 默认只体检（dry-run）
 *   node tools/song-sync.js "E:\音乐" --apply             # 真改（标签/歌词，均先备份）
 *   node tools/song-sync.js "E:\音乐" --dir="歌手\JAY" --apply
 *   node tools/song-sync.js "E:\音乐" --tags-only         # 只查标签
 *   node tools/song-sync.js "E:\音乐" --lyrics-only       # 只查歌词
 *   node tools/song-sync.js "E:\音乐" --offline           # 不联网，只按文件名/目录/乱码判定
 *   node tools/song-sync.js "E:\音乐" --cover             # 加查封面 + 完整元数据（网易官方，只读）
 *   node tools/song-sync.js "E:\音乐" --fix-cover         # 封面判错/缺失/与专辑多数不一致时写回（先备份）
 *   node tools/song-sync.js "E:\音乐" --limit=50 --refresh
 *
 * 专辑封面统一（--cover / --fix-cover 自动）：逐首判完后按「专辑」（同目录 + 同专辑标签，合集目录按标签拆）
 * 聚类内嵌封面，取多数图当专辑封面；多图专辑里少数/缺封面的歌记 mismatch/missing，
 * --fix-cover 时直接用多数图写回，保证整张专辑封面一致。原已一致的专辑保持逐首官方判定。
 *
 * 安全：标签改动前导 data/tags-backup-song-sync-<ts>.json 全量备份，写入走 .bak 校验后替换；
 *      歌词改动前备份到 data/song-sync-backup-<ts>/<相对路径>。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const os = require('os');
const { execFileSync } = require('child_process');
const { FFMPEG, FFPROBE } = require('../lib/ffmpeg');
const lrclib = require('../lib/providers/lrclib');
const lyric = require('../lib/lyric');
const netease = require('../lib/netease');

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const ROOT = argv.find((a) => !a.startsWith('--')) || 'E:\\音乐';
const APPLY = argv.includes('--apply');
const OFFLINE = argv.includes('--offline');
const REFRESH = argv.includes('--refresh');
const FIX_COVER = argv.includes('--fix-cover');
const COVER = argv.includes('--cover') || FIX_COVER;   // --fix-cover 隐含 --cover
const TAGS_ONLY = argv.includes('--tags-only');
const LYRICS_ONLY = argv.includes('--lyrics-only');
const DIR = (argv.find((a) => a.startsWith('--dir=')) || '').slice(6);
const LIMIT = Number((argv.find((a) => a.startsWith('--limit=')) || '').slice(8)) || 0;
const MIN_RECALL = Number(((argv.find((a) => a.startsWith('--min-recall=')) || '').slice(13)) || 0.5);
const OUT_JSON = (argv.find((a) => a.startsWith('--json=')) || '').slice(7) || path.join(__dirname, '..', 'data', 'song-sync.json');
// 只检指定文件（下载器调用用）：JSON 数组，或 { files: [...] }
// 全目录扫描在「刚下完一批、只想看这几首」时既慢又没必要。
const FILELIST = (argv.find((a) => a.startsWith('--filelist=')) || '').slice(11);
// 逐首往 stdout 吐一行 JSON，供调用方解析进度（人类看的日志照常输出，解析方只取能 parse 的行）
const JSONL = argv.includes('--jsonl');
// filelist 模式下 rel 的基准目录；不给就取第一个文件的所在目录
const ROOT_OPT = (argv.find((a) => a.startsWith('--root=')) || '').slice(7);

const DATA = path.join(__dirname, '..', 'data');
const CACHE_FILE = path.join(DATA, 'song-sync-cache.json');
const AUDIO_RE = /\.(flac|mp3|m4a|wav|ape|ogg|aac|opus|wma|wv|dsf|dff|aiff?|alac|mp4)$/i;
const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const META_RE = /^\[(ti|ar|al|by|offset|re|ve|length)\s*:\s*(.*?)\]\s*$/i;
const MOJI_RE = /[\uFFFD]/;
const CATALOG_RE = /^[A-Z]{2,}[-\s]?\d{3,}([-.]\d+)?$/i;   // KSLA-0012 这类目录编号，不能当标题/专辑
const isCatalog = (s) => CATALOG_RE.test(String(s || '').trim());
const COLLECTION = /^(lo-fi|其他|下载|单专|128k|wav专辑|哔哩哔哩|歌手)$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = lrclib.norm;

// ---------- 扫描 ----------
const walk = (dir, acc = []) => {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/^\._|^\.git|^\._trash/.test(e.name)) walk(p, acc); }
    else if (AUDIO_RE.test(e.name)) acc.push(p);
  }
  return acc;
};

/** 读 --filelist 指定的文件清单（数组或 {files:[]}），只保留真实存在的音频文件 */
function readFileList(p) {
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const arr = Array.isArray(j) ? j : (j && Array.isArray(j.files) ? j.files : []);
    return arr
      .map((f) => path.resolve(String(f)))
      .filter((f) => { try { return fs.statSync(f).isFile() && AUDIO_RE.test(f); } catch (e) { return false; } });
  } catch (e) {
    console.error(`[song-sync] 读取文件清单失败：${p} → ${e.message}`);
    return [];
  }
}

const scanMap = new Map();
const SCAN = path.join(DATA, 'scan-full-manual.json');
if (fs.existsSync(SCAN)) {
  try { for (const r of JSON.parse(fs.readFileSync(SCAN, 'utf8'))) if (r && r.path) scanMap.set(r.path, r); } catch (e) { /* ignore */ }
}

function probe(F) {
  const hit = scanMap.get(F);
  if (hit && hit.duration) return {
    duration: hit.duration, title: hit.title || '', artist: hit.artist || '', album: hit.album || '',
    albumArtist: hit.albumArtist || '', track: hit.track || '', date: hit.date || '',
    disc: hit.disc || '', composer: hit.composer || '', lyricist: hit.lyricist || '',
  };
  try {
    const o = execFileSync(FFPROBE, ['-v', 'quiet', '-print_format', 'json',
      '-show_entries', 'format=duration:format_tags=title,artist,album,album_artist,track,date,disc,composer,lyricist', '-i', F], { timeout: 30000 }).toString();
    const j = JSON.parse(o), t = (j.format || {}).tags || {};
    const g = (k) => { const h = Object.keys(t).find((x) => x.toLowerCase() === k); return h ? String(t[h]) : ''; };
    return {
      duration: Number((j.format || {}).duration) || 0, title: g('title'), artist: g('artist'), album: g('album'),
      albumArtist: g('album_artist'), track: g('track'), date: g('date'),
      disc: g('disc'), composer: g('composer'), lyricist: g('lyricist'),
    };
  } catch (e) {
    return { duration: 0, title: '', artist: '', album: '', albumArtist: '', track: '', date: '', disc: '', composer: '', lyricist: '' };
  }
}

function derive(file, info) {
  const rawBase = path.basename(file, path.extname(file)).replace(/_/g, ' ').replace(/\+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const base = rawBase.replace(/^(\d{1,2})[\.\-\s]+(?=\S)/, '');     // 去掉 "03.メグメル" 的曲目号前缀
  const m = base.match(/^(.+?)\s+-\s+(.+)$/);
  const fileArtist = m ? m[1].trim() : '';
  const fileTitle = m ? m[2].trim() : base;
  const parts = path.dirname(file).split(path.sep);
  const i = parts.lastIndexOf('歌手');
  const pathArtist = i >= 0 ? parts[i + 1] || '' : '';
  const folder = parts[parts.length - 1] || '';
  const folderAlbum = folder && !COLLECTION.test(folder) && !/^\d+$/.test(folder) ? folder : '';
  return { fileArtist, fileTitle, pathArtist, folderAlbum };
}

function parseLrc(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const head = {};
  const ms = [];
  for (const line of raw.split(/\r?\n/)) {
    const h = line.match(META_RE);
    if (h) { head[h[1].toLowerCase()] = h[2].trim(); continue; }
    for (const t of line.matchAll(TIME_TAG)) {
      const val = Number(t[1]) * 60000 + Number(t[2]) * 1000 +
        (!t[3] ? 0 : String(t[3]).length === 1 ? Number(t[3]) * 100 : String(t[3]).length === 2 ? Number(t[3]) * 10 : Number(String(t[3]).slice(0, 3)));
      if (line.replace(TIME_TAG, '').trim()) ms.push(val);
    }
  }
  ms.sort((a, b) => a - b);
  return { raw, head, count: ms.length, first: ms[0] || 0, last: ms[ms.length - 1] || 0 };
}

// ---------- 网络证据 ----------
async function lookup({ title, artist, album, duration }) {
  if (OFFLINE || !title || !artist) return { record: null, via: OFFLINE ? 'offline' : 'missing-tags' };
  try {
    let rec = await lrclib.get({ trackName: title, artistName: artist, albumName: album, duration });
    if (rec) return { record: rec, via: 'exact' };
    const list = await lrclib.search({ track_name: title, artist_name: artist });
    rec = lrclib.pickBest(list, { title, artist, duration });
    return { record: rec || null, via: rec ? 'search' : 'none' };
  } catch (e) {
    return { record: null, via: 'error', error: String(e.message).slice(0, 80) };
  }
}

/** 网易官方记录：LRCLIB 不给封面和曲目号，完整元数据只能从网易搜索拿 */
async function lookupNetease({ title, artist, album, duration }) {
  if (!title || !artist || OFFLINE) return null;
  try {
    const r = await netease.search(`${title} ${artist}`, 1, 8);
    const list = (r && r.songs) || [];
    const nt = lrclib.norm(title), na = lrclib.norm(artist), nb = lrclib.norm(album);
    let best = null;
    for (const s of list) {
      const st = lrclib.norm(s.name || '');
      const sa = lrclib.norm(s.artistText || '');
      const d = duration && s.duration ? Math.abs(Number(s.duration) / 1000 - duration) : 999;
      const titleHit = st === nt || (!!nt && (st.includes(nt) || nt.includes(st)));
      const artistHit = sa === na || (!!na && !!sa && (sa.includes(na) || na.includes(sa)));
      // 歌名都对不上就别拿别的歌的封面来判错；歌手不像且时长也不近同理
      if (!titleHit || (!artistHit && d > 2)) continue;
      let score = 0;
      if (st === nt) score += 50; else score += 30;
      if (sa === na) score += 25;
      else if (artistHit) score += 12;
      if (nb && lrclib.norm(s.albumName || '').includes(nb)) score += 10;
      if (d <= 2) score += 25;
      else if (d <= 5) score += 15;
      else if (d <= 10) score += 5;
      else score -= 10;
      if (!best || score > best.score) best = { score, song: s };
    }
    return best && best.score > 0 ? best.song : null;
  } catch (e) {
    return null;
  }
}

/** ffmpeg 把图缩成 16x16 灰度，按平均亮度生成 256 位 aHash */
function grayHash(buf) {
  const size = 16;
  if (!Buffer.isBuffer(buf) || buf.length < size * size) return null;
  const bytes = Array.from(buf.slice(0, size * size));
  const avg = bytes.reduce((a, b) => a + b, 0) / bytes.length;
  let bits = '';
  for (const b of bytes) bits += b >= avg ? '1' : '0';
  return bits;
}

/** 从音频内嵌封面 / 图片文件取哈希；没有封面流返回 null */
function imageHash(file) {
  try {
    const buf = execFileSync(FFMPEG,
      ['-v', 'error', '-i', file, '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=16:16', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'],
      { timeout: 30000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    return grayHash(buf);
  } catch (e) {
    return null;
  }
}

/** 汉明距离占位数比例：0 = 同一张图，1 = 完全不同 */
function hashDiff(a, b) {
  if (!a || !b || a.length !== b.length) return null;
  let d = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
  return d / a.length;
}

/** 下载网易封面到临时文件（只用于比对，用完即删） */
function downloadCover(url) {
  if (!url || !/^https?:\/\//i.test(String(url))) return Promise.resolve(null);
  const tmp = path.join(os.tmpdir(), `song-sync-cover-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
  const lib = String(url).startsWith('https:') ? https : http;
  return new Promise((resolve) => {
    const fail = () => { try { fs.unlinkSync(tmp); } catch (_) {} resolve(null); };
    const req = lib.get(String(url), { headers: { 'User-Agent': 'Mozilla/5.0 neteast-music-local/1.0' }, timeout: 15000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return fail(); }
      const f = fs.createWriteStream(tmp);
      res.pipe(f);
      f.on('finish', () => f.close(() => resolve(tmp)));
      f.on('error', fail);
    });
    req.on('error', fail);
    req.on('timeout', () => req.destroy(new Error('封面下载超时')));
  });
}

/** 扩展元数据比对：track / disc / 年份 / album_artist / 作词作曲。只读，不改文件 */
function compareFullMeta(info, song, sameRecording) {
  const out = { via: song ? 'netease' : 'none', official: null, problems: [], notes: [] };
  if (!song) return out;
  const year = (v) => { const m = String(v || '').match(/\d{4}/); return m ? m[0] : ''; };
  const first = (v) => String(v == null ? '' : v).split('/')[0].trim();
  const equal = (a, b) => {
    const x = lrclib.norm(a), y = lrclib.norm(b);
    return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
  };
  const official = {
    title: song.name || '', artist: song.artistText || '', album: song.albumName || '',
    albumArtist: song.albumArtist || '', track: first(song.track), disc: first(song.disc),
    date: year(song.publishYear), composer: song.composer || '', lyricist: song.lyricist || '',
    duration: song.duration ? +(Number(song.duration) / 1000).toFixed(1) : 0,
    cover: song.cover || '',
  };
  out.official = official;
  if (!sameRecording) {
    out.notes.push(`网易版本时长 ${official.duration}s，与本地相差 ${Math.abs(official.duration - info.duration).toFixed(1)}s，扩展元数据仅供参考`);
    return out;
  }
  const check = (label, cur, want, allowEmpty = false) => {
    if (!want) return;
    if (!cur) { if (!allowEmpty) out.problems.push(`${label} 为空（官方：${want}）`); return; }
    if (!equal(cur, want)) out.problems.push(`${label}「${cur}」≠ 官方「${want}」`);
  };
  check('track', first(info.track), official.track, false);
  check('disc', first(info.disc), official.disc, false);
  check('date', year(info.date), official.date, false);
  check('album_artist', info.albumArtist, official.albumArtist, true);
  check('composer', info.composer, official.composer, false);
  check('lyricist', info.lyricist, official.lyricist, false);
  return out;
}

/** 内嵌封面 vs 网易官方封面：1 - 汉明距离，≥0.92 同上，≥0.75 可疑，其余为错 */
async function checkCover(file, song, localHash) {
  if (!song) return { status: 'no_source', similarity: null, official: '' };
  if (!song.cover) return { status: 'no_source', similarity: null, official: '' };
  if (!localHash) return { status: 'missing', similarity: null, official: song.cover };
  const tmp = await downloadCover(song.cover);
  if (!tmp) return { status: 'unreadable', similarity: null, official: song.cover };
  const officialHash = imageHash(tmp);
  try { fs.unlinkSync(tmp); } catch (_) {}
  if (!officialHash) return { status: 'unreadable', similarity: null, official: song.cover };
  const diff = hashDiff(localHash, officialHash);
  if (diff === null) return { status: 'unreadable', similarity: null, official: song.cover };
  const sim = +(1 - diff).toFixed(3);
  return { status: sim >= 0.92 ? 'ok' : sim >= 0.75 ? 'suspect' : 'wrong', similarity: sim, official: song.cover };
}

/** 把旧封面单独导出留底（不备份整首音频，省空间） */
function backupCover(file, ts, rel) {
  try {
    const buf = execFileSync(FFMPEG,
      ['-v', 'error', '-i', file, '-map', '0:v:0', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', '-'],
      { timeout: 30000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    if (!buf.length) return null;
    const dst = path.join(DATA, `song-sync-cover-backup-${ts}`, path.dirname(rel), path.basename(rel) + '.png');
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, buf);
    return dst;
  } catch (e) {
    return null;
  }
}

/** 用给定封面图替换内嵌封面；时长与封面哈希都校验通过才落盘（expectHash 不给就现算图文件的） */
function writeCoverFromFile(file, coverFile, ts, rel, info, expectHash) {
  const officialHash = expectHash || imageHash(coverFile);
  if (!officialHash) throw new Error('封面解码失败');
  const ext = path.extname(file);
  const tmp = file.slice(0, -ext.length) + '.sc' + ext;
  const bak = file + '.sc.bak';
  const args = [
    '-y', '-v', 'error', '-i', file, '-i', coverFile,
    '-map', '0:a:0', '-map', '1:v:0', '-map_metadata', '0', '-c', 'copy', '-id3v2_version', '3',
    '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)',
    '-disposition:v:0', 'attached_pic', tmp,
  ];
  execFileSync(FFMPEG, args, { timeout: 300000, stdio: 'ignore' });
  const after = probe(tmp);
  if (!after.duration || Math.abs(after.duration - info.duration) >= 0.3) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw new Error('时长校验未通过');
  }
  const newHash = imageHash(tmp);
  const sim = newHash && officialHash ? 1 - hashDiff(newHash, officialHash) : 0;
  if (!(sim >= 0.92)) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw new Error(`封面校验未通过（相似度 ${sim.toFixed(2)}）`);
  }
  const backup = backupCover(file, ts, rel);
  fs.renameSync(file, bak);
  fs.renameSync(tmp, file);
  fs.unlinkSync(bak);
  return { similarity: +sim.toFixed(3), backup };
}

/** 下载官方封面到临时文件再写回 */
async function writeCover(file, coverUrl, ts, rel, info) {
  const tmpCover = await downloadCover(coverUrl);
  if (!tmpCover) throw new Error('官方封面下载失败');
  try {
    return writeCoverFromFile(file, tmpCover, ts, rel, info);
  } finally {
    try { fs.unlinkSync(tmpCover); } catch (_) {}
  }
}

/** 把音频里的内嵌封面导出成 png 文件（同专辑统一封面时当母图用） */
function extractCover(file, dst) {
  try {
    const buf = execFileSync(FFMPEG,
      ['-v', 'error', '-i', file, '-map', '0:v:0', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', '-'],
      { timeout: 30000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    if (!buf.length) return false;
    fs.writeFileSync(dst, buf);
    return true;
  } catch (e) {
    return false;
  }
}

// ---------- 整张专辑：封面统一（--cover / --fix-cover）----------
const COVER_SAME = 0.92;   // 判定「同一张封面」的相似度阈值，与单曲官方比对一致

/**
 * 按专辑分组：同一目录 + 同一专辑标签。
 * - 目录本身是合集（lo-fi / 128k / 单专 / 歌手…）且歌直接平铺在里面 → 只按标签拆，没标签的歌不参与专辑统一；
 * - 普通专辑目录 → 以目录为主，标签为空/乱码的歌并入目录里的主标签，避免把一张专辑拆散。
 */
function groupAlbums(results, ctx, baseRoot) {
  const rootAbs = path.resolve(baseRoot || '.');
  const byDir = new Map();
  for (const r of results) {
    if (!r || !r.rel || !r.meta || !r.meta.cover) continue;
    const cx = ctx.get(r.rel);
    const absDir = cx && cx.file ? path.dirname(path.resolve(cx.file)) : path.dirname(path.resolve(rootAbs, r.rel));
    if (!byDir.has(absDir)) byDir.set(absDir, []);
    byDir.get(absDir).push(r);
  }
  const groups = new Map();
  for (const [dir, arr] of byDir) {
    const folder = path.basename(dir);
    // 合集目录（含直接扫的根目录）里没专辑标签的散歌：不参与专辑统一，免得把不同专辑硬凑成一张
    const collection = COLLECTION.test(folder) || dir === rootAbs;
    const tagCount = new Map();
    for (const r of arr) {
      const raw = String((r.tags && r.tags.local && r.tags.local.album) || '').trim();
      const t = norm(raw);
      if (t) { const c = tagCount.get(t) || { n: 0, raw }; c.n++; c.raw = raw || c.raw; tagCount.set(t, c); }
    }
    let domTag = '', domRaw = '';
    for (const [t, c] of tagCount) if (c.n > (domTag ? tagCount.get(domTag).n : 0)) { domTag = t; domRaw = c.raw; }
    for (const r of arr) {
      const raw = String((r.tags && r.tags.local && r.tags.local.album) || '').trim();
      const t = norm(raw);
      if (collection && !t) continue;        // 合集目录里没专辑标签的散歌：没有专辑可归
      const ident = t || domTag || norm(folder) || '.';
      const key = `${dir}\u0000${ident}`;
      if (!groups.has(key)) groups.set(key, { dir, folder, members: [], names: new Map() });
      const g = groups.get(key);
      g.members.push(r);
      if (raw) g.names.set(raw, (g.names.get(raw) || 0) + 1);
    }
  }
  // 组名：组内出现最多的专辑标签，没有就用目录名
  for (const g of groups.values()) {
    let name = '', n = 0;
    for (const [raw, c] of g.names) if (c > n) { name = raw; n = c; }
    g.name = name || g.folder || '(根目录)';
  }
  return [...groups.values()];
}

/**
 * 专辑级封面判定/统一（在逐首判定完成后跑）：
 *   1) 每首歌已判完自己的元数据 + 封面，这里拿各首内嵌封面哈希聚类（相似度 ≥ 0.92 算同一张）；
 *   2) 多数曲目用的那张图 = 专辑封面；
 *   3) 一致专辑保持原单曲判定；多图专辑里不在多数簇的歌 →
 *      check：标 album_mismatch / missing 待人看；fix：直接把多数簇的图写回去，其他歌不受影响。
 * 返回统计；统计里 fixed 首数由调用方计入 coverFixed。
 */
async function applyAlbumCovers(results, ctx, cache, ts, baseRoot) {
  const stat = { albums: 0, consistent: 0, ambiguous: 0, noCover: 0, fixed: 0, pending: 0 };
  for (const g of groupAlbums(results, ctx, baseRoot)) {
    const size = g.members.length;
    if (size < 2) continue;                 // 单首不构成「整张专辑」
    const clusters = [];                    // { hash, members: [] }
    for (const r of g.members) {
      const h = r.meta.cover.hash || null;
      if (!h) continue;
      let hit = null;
      for (const c of clusters) {
        const d = hashDiff(c.hash, h);
        if (d !== null && (1 - d) >= COVER_SAME) { hit = c; break; }
      }
      if (!hit) { hit = { hash: h, members: [] }; clusters.push(hit); }
      hit.members.push(r);
    }
    clusters.sort((a, b) => b.members.length - a.members.length);
    const dom = clusters[0] || { hash: null, members: [] };
    const base = {
      name: g.name, size,
      share: +(dom.members.length / size).toFixed(2),
      images: clusters.length,
    };

    if (!clusters.length) {                 // 整张专辑都没封面：无从取多数
      for (const r of g.members) r.meta.album = { ...base, verdict: 'no_cover' };
      stat.noCover++;
      continue;
    }
    if (clusters.length === 1 && dom.members.length === size) {   // 本来就一致：保留单曲官方判定
      for (const r of g.members) r.meta.album = { ...base, verdict: 'consistent' };
      stat.consistent++;
      continue;
    }
    const tied = clusters.length > 1 && clusters[1].members.length === dom.members.length;
    if (dom.members.length < 2 || tied) {   // 没有多数（1 张图 + 缺封面 / 票数打平）：不擅自统一
      for (const r of g.members) r.meta.album = { ...base, verdict: 'ambiguous' };
      stat.ambiguous++;
      continue;
    }

    // 有明确多数图：专辑以它为准
    stat.albums++;
    const domSet = new Set(dom.members);
    for (const r of dom.members) {
      const c = r.meta.cover;
      if (!['ok', 'present'].includes(c.status)) {
        c.officialStatus = c.officialStatus || c.status;
        c.albumOverride = true;
        c.status = 'ok';
        r.meta.notes = r.meta.notes || [];
        r.meta.notes.push(`单曲官方判定封面 ${c.officialStatus}，但专辑 ${Math.round(base.share * 100)}% 曲目用这张图，按专辑多数统一为 ok`);
      }
      r.meta.album = { ...base, verdict: 'member' };
    }
    const others = g.members.filter((r) => !domSet.has(r));
    for (const r of others) {
      const c = r.meta.cover;
      const missing = !c.hash;
      if (missing) { c.officialStatus = c.officialStatus || c.status; c.status = 'missing'; r.meta.album = { ...base, verdict: 'missing' }; }
      else { c.officialStatus = c.officialStatus || c.status; c.status = 'album_mismatch'; r.meta.album = { ...base, verdict: 'mismatch' }; }
      if (!FIX_COVER) { stat.pending++; continue; }
    }
    if (!FIX_COVER || !others.length) continue;

    // 修复：从多数簇里挑一首能导出封面的当母图，把不一样/缺封面的歌全换成它
    const rep = dom.members.find((r) => ctx.get(r.rel));
    const repTmp = path.join(os.tmpdir(), `song-sync-album-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
    let motherOk = false;
    try {
      if (rep && extractCover(ctx.get(rep.rel).file, repTmp)) motherOk = true;
      for (const r of others) {
        const c = r.meta.cover;
        const cx = ctx.get(r.rel);
        if (!motherOk || !cx) {
          c.fixError = motherOk ? '找不到本地文件' : '专辑代表封面导出失败';
          stat.pending++;
          continue;
        }
        try {
          const info = cx.info && cx.info.duration ? cx.info : probe(cx.file);
          const fixed = writeCoverFromFile(cx.file, repTmp, ts, r.rel, info, dom.hash);
          c.fixed = true; c.after = fixed; c.status = 'ok'; c.albumFixed = true;
          r.meta.album = { ...r.meta.album, fixed: true };
          stat.fixed++;
          // 文件已换：同步缓存里的 mtime / 哈希，下次命中缓存而不是再判一次旧的
          const ce = cache[r.rel];
          if (ce) {
            try { ce.mtime = fs.statSync(cx.file).mtimeMs; } catch (_) {}
            c.hash = imageHash(cx.file) || c.hash;
          }
        } catch (e) {
          c.fixError = String(e.message).slice(0, 120);
          stat.pending++;
        }
      }
    } finally {
      try { fs.unlinkSync(repTmp); } catch (_) {}
    }
  }
  return stat;
}

// ---------- 标签写入 ----------
function writeTags(file, set, info) {
  const ext = path.extname(file);
  const tmp = file.slice(0, -ext.length) + '.ss' + ext;
  const bak = file + '.ss.bak';
  const isWav = ext.toLowerCase() === '.wav';
  const args = ['-y', '-v', 'error', '-i', file];
  if (isWav) args.push('-map', '0:a:0'); else args.push('-map', '0');
  args.push('-map_metadata', '0', '-c', 'copy');
  for (const [k, v] of Object.entries(set)) args.push('-metadata', `${k}=${v}`);
  args.push(tmp);
  execFileSync(FFMPEG, args, { timeout: 300000, stdio: 'ignore' });
  const after = probe(tmp);
  const durOk = info.duration && after.duration && Math.abs(after.duration - info.duration) < 0.3;
  const map = { title: 'title', artist: 'artist', album: 'album', album_artist: 'albumArtist', track: 'track', date: 'date' };
  const strict = Object.keys(set).filter((k) => k !== 'album_artist' || !isWav);
  const tagOk = strict.every((k) => String(after[map[k]] || '') === String(set[k]));
  if (!durOk || !tagOk) {
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    throw new Error(`校验未通过（时长=${durOk} 标签=${tagOk}）`);
  }
  fs.renameSync(file, bak);
  fs.renameSync(tmp, file);
  fs.unlinkSync(bak);
  return after;
}

function writeLrc(lrcPath, text, duration, ts, rel) {
  const dir = path.join(DATA, `song-sync-backup-${ts}`, path.dirname(rel));
  if (fs.existsSync(lrcPath)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(lrcPath, path.join(dir, path.basename(rel)));
  }
  const tmp = lrcPath + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  const p = parseLrc(tmp);
  if (!p.count) { fs.unlinkSync(tmp); throw new Error('写出的歌词没有时间戳'); }
  if (duration && p.last > (duration + 15) * 1000) { fs.unlinkSync(tmp); throw new Error('歌词时间超出音频'); }
  fs.renameSync(tmp, lrcPath);
  return p;
}

function buildLrc(rec) {
  const body = lyric.normalize(String(rec.syncedLyrics || ''), { dropCredits: true, keepEmpty: true }).lrc;
  const head = [
    rec.trackName ? `[ti:${rec.trackName}]` : '',
    rec.artistName ? `[ar:${rec.artistName}]` : '',
    rec.albumName ? `[al:${rec.albumName}]` : '',
    '[by:LRCLIB]', '[offset:0]',
  ].filter(Boolean).join('\n');
  return `${head}\n${body}\n`;
}

// ---------- 主流程 ----------
(async () => {
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const files = FILELIST ? readFileList(FILELIST) : walk(DIR ? path.join(ROOT, DIR) : ROOT);
  // rel 的基准：filelist 模式用 --root，其次第一个文件所在目录；普通模式就是扫描根
  const baseRoot = FILELIST ? (ROOT_OPT || (files[0] ? path.dirname(files[0]) : ROOT)) : ROOT;
  const target = LIMIT ? files.slice(0, LIMIT) : files;
  const cache = REFRESH || !fs.existsSync(CACHE_FILE) ? {} : JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  const tagBackup = [];
  let coverFixed = 0;

  console.log(`[song-sync] ${target.length} 首 · ${APPLY || FIX_COVER ? '执行修复' : '仅体检（dry-run）'}${OFFLINE ? ' · 离线' : ''}`);
  const results = [];
  const ctx = new Map();   // rel → { file, info }（专辑统一封面 / 延后修封面时要用到本地文件）
  let netCalls = 0;
  // 逐首进度（--jsonl）：一行一首，调用方（下载器 / WebUI）按行解析，不用等全部跑完
  const jl = (i, rel, verdict, extra) => {
    if (!JSONL) return;
    console.log(JSON.stringify({ t: 'song', i: i + 1, n: target.length, rel, verdict, ...(extra || {}) }));
  };
  if (JSONL) console.log(JSON.stringify({ t: 'start', n: target.length, apply: APPLY, offline: OFFLINE }));

  for (let i = 0; i < target.length; i++) {
    const file = target[i];
    const rel = path.relative(baseRoot, file);
    const lrcPath = file.replace(new RegExp(path.extname(file) + '$'), '.lrc');
    const hasLrc = fs.existsSync(lrcPath);

    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch (e) { /* ignore */ }
    const c = cache[rel];
    // 上次判「封面错/缺」且这次是修复模式，不能被缓存挡住；
    // --cover 模式下旧缓存没有本地封面哈希（clusters 要用）就重判一次
    const coverNeedFix = FIX_COVER && c && c.meta && c.meta.cover && !c.meta.cover.fixed
      && ['wrong', 'missing', 'unreadable'].includes(c.meta.cover.status);
    const cacheOk = c && c.mtime === mtime && c.verdict && !coverNeedFix
      && (!COVER || (c.meta && c.meta.cover && c.meta.cover.hash !== undefined));
    if (cacheOk) {
      const hit = { rel, cached: true, verdict: c.verdict, tags: c.tags, lrc: c.lrc, meta: COVER ? c.meta : undefined };
      results.push(hit);
      ctx.set(rel, { file, info: null });
      jl(i, rel, c.verdict, { cached: true });
      continue;
    }

    const info = probe(file);
    if (!info.duration) { results.push({ rel, verdict: 'unreadable' }); jl(i, rel, 'unreadable'); continue; }
    ctx.set(rel, { file, info });
    const d = derive(file, info);
    const entry = { rel, duration: +info.duration.toFixed(1), tags: {}, lrc: {}, actions: [] };
    let recFull = null;   // 官方完整记录（含同步歌词），标签/歌词两个环节共用，避免重复请求

    // ===== A. 标签判定（本地规则 + 官方证据）=====
    if (!LYRICS_ONLY) {
      const problems = [];
      const notes = [];
      const set = {};
      const tagTitle = (info.title || '').trim();
      const tagArtist = (info.artist || '').trim();
      const tagAlbum = (info.album || '').trim();

      if (!tagTitle || MOJI_RE.test(tagTitle)) {
        if (!isCatalog(d.fileTitle)) { problems.push(tagTitle ? 'title 乱码' : 'title 为空'); set.title = d.fileTitle; }
        else notes.push(`文件名是目录编号（${d.fileTitle}），不自动当标题`);
      }
      if (!tagArtist || MOJI_RE.test(tagArtist)) { problems.push(tagArtist ? 'artist 乱码' : 'artist 为空'); set.artist = d.fileArtist || d.pathArtist; }
      if (!tagAlbum || MOJI_RE.test(tagAlbum)) {
        if (d.folderAlbum && !isCatalog(d.folderAlbum)) { problems.push(tagAlbum ? 'album 乱码' : 'album 为空'); set.album = d.folderAlbum; }
        else problems.push(tagAlbum ? 'album 乱码' : 'album 为空');
      }
      // 文件名 / 目录差异只作旁证（notes）：目录如「歌手\JAY」是用户自己的分类，不算标签错误
      if (tagTitle && d.fileTitle && norm(tagTitle) !== norm(d.fileTitle) && !norm(tagTitle).includes(norm(d.fileTitle)) && !norm(d.fileTitle).includes(norm(tagTitle))) {
        notes.push(`title 与文件名不同（${d.fileTitle}）`);
      }
      if (tagArtist && d.fileArtist && norm(tagArtist) !== norm(d.fileArtist) && !norm(tagArtist).includes(norm(d.fileArtist)) && !norm(d.fileArtist).includes(norm(tagArtist))) {
        notes.push(`artist 与文件名不同（${d.fileArtist}）`);
      }
      if (tagArtist && d.pathArtist && !norm(tagArtist).includes(norm(d.pathArtist)) && !norm(d.pathArtist).includes(norm(tagArtist))) {
        notes.push(`歌手目录为「${d.pathArtist}」`);
      }
      entry.tags.local = { title: tagTitle, artist: tagArtist, album: tagAlbum, track: info.track, date: info.date };
      entry.tags.problems = problems;
      entry.tags.notes = notes;

      // 官方证据
      let rec = null;
      if (!OFFLINE) {
        netCalls++;
        const r = await lookup({ title: tagTitle || d.fileTitle, artist: tagArtist || d.fileArtist || d.pathArtist, album: tagAlbum || d.folderAlbum, duration: info.duration });
        rec = r.record;
        recFull = r.record;
        entry.tags.via = r.via;
        if (r.error) entry.tags.lookupError = r.error;
      }

      if (rec) {
        const durDiff = Math.abs(Number(rec.duration) - Number(info.duration));
        entry.tags.official = { title: rec.trackName, artist: rec.artistName, album: rec.albumName, duration: rec.duration, durDiff: +durDiff.toFixed(1) };
        const sameRecording = durDiff <= 3;

        // title
        if (rec.trackName) {
          const t = tagTitle || set.title;
          if (norm(t) !== norm(rec.trackName) && !norm(rec.trackName).includes(norm(t)) && !norm(t).includes(norm(rec.trackName))) {
            if (set.title || sameRecording) { set.title = rec.trackName; problems.push(`title → 官方《${rec.trackName}》`); }
          }
        }
        // artist
        if (rec.artistName) {
          const parts = String(rec.artistName).split(/\s*[\/、&]\s*/).map(norm).filter(Boolean);
          const cur = norm(tagArtist || set.artist);
          if (!parts.some((p) => cur.includes(p) || p.includes(cur)) && sameRecording) {
            set.artist = rec.artistName;
            problems.push(`artist → 官方「${rec.artistName}」`);
          }
        }
        // album
        if (rec.albumName && sameRecording) {
          const cur = norm(tagAlbum || set.album);
          if (cur && norm(rec.albumName) !== cur && !norm(rec.albumName).includes(cur) && !cur.includes(norm(rec.albumName))) {
            const folderOk = d.folderAlbum && norm(d.folderAlbum) === cur;
            if (!folderOk) { set.album = rec.albumName; problems.push(`album → 官方《${rec.albumName}》`); }
          }
        }
      }
      entry.tags.set = Object.fromEntries(Object.entries(set).filter(([, v]) => String(v || '').trim()));   // 空值不写
      if (Object.keys(entry.tags.set).length) entry.actions.push('tags');
      else if (problems.length) entry.tags.manual = true;      // 有毛病但无从下手（如文件名是目录编号），只报告
    }

    // ===== B. 歌词判定 =====
    if (!TAGS_ONLY) {
      const local = hasLrc ? parseLrc(lrcPath) : null;
      entry.lrc.has = hasLrc;
      if (local) {
        entry.lrc.lines = local.count;
        entry.lrc.coverage = +(local.last / 1000 / info.duration).toFixed(2);
      }
      let rec = recFull;
      if (!rec && !OFFLINE) {
        netCalls++;
        const q = entry.tags.local
          ? { title: entry.tags.local.title || d.fileTitle, artist: entry.tags.local.artist || d.fileArtist, album: entry.tags.local.album || d.folderAlbum }
          : { title: d.fileTitle, artist: d.fileArtist || d.pathArtist, album: d.folderAlbum };
        const r = await lookup({ ...q, duration: info.duration });
        rec = r.record;
      }

      if (!hasLrc) {
        entry.lrc.verdict = rec && rec.syncedLyrics ? 'create' : 'missing';
        entry.lrc.new = rec && rec.syncedLyrics ? buildLrc(rec) : null;
      } else if (rec && rec.syncedLyrics) {
        const durDiff = Math.abs(Number(rec.duration) - Number(info.duration));
        const recall = lrclib.lineRecall(rec.syncedLyrics, local.raw);
        entry.lrc.recall = +recall.toFixed(2);
        if (durDiff > 3) entry.lrc.verdict = 'version_diff';
        else entry.lrc.verdict = recall >= MIN_RECALL ? 'ok' : 'replace';
        if (entry.lrc.verdict === 'replace') entry.lrc.new = buildLrc(rec);
      } else {
        entry.lrc.verdict = entry.lrc.coverage !== undefined && entry.lrc.coverage < 0.45 ? 'suspect' : 'ok';
      }
      if (['create', 'replace'].includes(entry.lrc.verdict)) entry.actions.push('lrc');
    }

    // ===== C. 封面 + 完整元数据（--cover 开启；逐首只判定，修复/专辑统一放到全部判完之后）=====
    if (COVER) {
      const localHash = imageHash(file);
      if (OFFLINE) {
        entry.meta = {
          via: 'offline', official: null, problems: [], notes: ['离线模式无法比对官方封面与扩展元数据'],
          cover: { status: localHash ? 'present' : 'missing', similarity: null, official: '', hash: localHash },
        };
      } else {
        netCalls++;
        const songNet = await lookupNetease({
          title: String(info.title || '').trim() || d.fileTitle,
          artist: String(info.artist || '').trim() || d.fileArtist || d.pathArtist,
          album: String(info.album || '').trim() || d.folderAlbum,
          duration: info.duration,
        });
        const sameNet = songNet && songNet.duration
          ? Math.abs(Number(songNet.duration) / 1000 - info.duration) <= 3 : true;
        const meta = compareFullMeta(info, songNet, sameNet);
        // 版本都对不上（Live / 剪辑 / 重制）时，拿官方封面判本地封面没有意义
        meta.cover = sameNet
          ? await checkCover(file, songNet, localHash)
          : { status: 'version_diff', similarity: null, official: songNet ? songNet.cover : '' };
        meta.cover.hash = localHash;
        entry.meta = meta;
      }
    }

    entry.verdict = entry.actions.length ? entry.actions.join('+') : (entry.tags.manual ? 'manual' : entry.lrc.verdict === 'version_diff' ? 'version_diff' : 'ok');

    // ===== 执行 =====
    if (APPLY && entry.actions.length) {
      if (entry.actions.includes('tags') && Object.keys(entry.tags.set).length) {
        tagBackup.push({ rel, before: entry.tags.local });
        try {
          entry.tags.after = writeTags(file, entry.tags.set, info);
          entry.tags.written = true;
        } catch (e) {
          entry.tags.error = String(e.message).slice(0, 90);
          entry.actions = entry.actions.filter((a) => a !== 'tags');
        }
      }
      if (entry.actions.includes('lrc') && entry.lrc.new) {
        try {
          const p = writeLrc(lrcPath, entry.lrc.new, info.duration, ts, rel);
          entry.lrc.written = true;
          entry.lrc.lines = p.count;
          delete entry.lrc.new;
        } catch (e) {
          entry.lrc.error = String(e.message).slice(0, 90);
          entry.actions = entry.actions.filter((a) => a !== 'lrc');
        }
      }
      entry.verdict = entry.actions.length ? entry.actions.join('+') : 'ok';
    } else {
      delete entry.lrc.new;      // dry-run 不把整段歌词塞进报告
    }

    const cacheEntry = { mtime, verdict: entry.verdict, tags: entry.tags, lrc: entry.lrc, at: new Date().toISOString() };
    if (COVER) cacheEntry.meta = entry.meta;
    cache[rel] = cacheEntry;
    results.push(entry);
    jl(i, rel, entry.verdict);
    if ((i + 1) % 20 === 0) {
      console.log(`  ${i + 1}/${target.length} … ${path.basename(rel)} → ${entry.verdict}`);
      fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1), 'utf8');
    }
    if (!OFFLINE) await sleep(1200);
  }

  // ===== D. 整张专辑：封面统一（--cover / --fix-cover）=====
  let albumStat = null;
  if (COVER) {
    albumStat = await applyAlbumCovers(results, ctx, cache, ts, baseRoot);
    coverFixed += albumStat.fixed;
    // 没被专辑多数接管的歌（本就一致的专辑 / 无多数 / 单曲）仍按单曲官方判定修封面
    if (FIX_COVER && !OFFLINE) {
      for (const r of results) {
        const c = r.meta && r.meta.cover;
        if (!c || !r.rel || c.albumOverride) continue;
        const av = r.meta.album && r.meta.album.verdict;
        if (['member', 'mismatch', 'missing'].includes(av)) continue;   // 已被专辑多数统一处理过
        if (!['wrong', 'missing'].includes(c.status) || !c.official || r.meta.via !== 'netease') continue;
        const cx = ctx.get(r.rel);
        if (!cx) continue;
        try {
          const info = cx.info && cx.info.duration ? cx.info : probe(cx.file);
          if (!info.duration) throw new Error('读不到时长');
          const fixed = await writeCover(cx.file, c.official, ts, r.rel, info);
          c.fixed = true; c.after = fixed; c.status = 'ok';
          coverFixed++;
          const ce = cache[r.rel];
          if (ce) {
            try { ce.mtime = fs.statSync(cx.file).mtimeMs; } catch (_) {}
            c.hash = imageHash(cx.file) || c.hash;
          }
        } catch (e) {
          c.fixError = String(e.message).slice(0, 120);
        }
      }
    }
    // 专辑阶段可能补了 album/cover 字段：写回各自缓存（cached 命中项与 cache 是同一对象，这里兜底）
    for (const r of results) {
      const ce = r.rel && cache[r.rel];
      if (ce && r.meta) ce.meta = r.meta;
    }
  }

  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1), 'utf8');
  if (tagBackup.length) fs.writeFileSync(path.join(DATA, `tags-backup-song-sync-${ts}.json`), JSON.stringify(tagBackup, null, 1), 'utf8');
  fs.writeFileSync(OUT_JSON, JSON.stringify({ root: baseRoot, at: new Date().toISOString(), apply: APPLY, offline: OFFLINE, coverCheck: COVER, coverFix: FIX_COVER, minRecall: MIN_RECALL, results }, null, 1), 'utf8');

  const cnt = {};
  for (const r of results) cnt[r.verdict] = (cnt[r.verdict] || 0) + 1;
  const tagFixed = results.filter((r) => r.tags && r.tags.written).length;
  const lrcFixed = results.filter((r) => r.lrc && r.lrc.written).length;
  if (JSONL) console.log(JSON.stringify({ t: 'done', n: target.length, counts: cnt, tagFixed, lrcFixed, netCalls }));
  console.log('\n判定汇总：');
  for (const [k, v] of Object.entries(cnt).sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(16)} ${v}`);
  console.log(`\n网络请求 ${netCalls} 次；${APPLY || FIX_COVER ? `标签改写 ${tagFixed} 首、歌词改写 ${lrcFixed} 个${FIX_COVER ? `、封面改写 ${coverFixed} 首` : ''}` : '未写任何文件（dry-run）'}`);
  if (COVER) {
    const coverBad = results.filter((r) => r.meta && r.meta.cover && ['missing', 'wrong', 'unreadable', 'album_mismatch'].includes(r.meta.cover.status)).length;
    const coverSuspect = results.filter((r) => r.meta && r.meta.cover && ['suspect', 'version_diff'].includes(r.meta.cover.status)).length;
    const metaBad = results.filter((r) => r.meta && r.meta.problems && r.meta.problems.length).length;
    console.log(`封面/元数据：封面异常 ${coverBad} 首、相似待确认 ${coverSuspect} 首、扩展元数据异常 ${metaBad} 首${FIX_COVER ? `；封面已修 ${coverFixed} 首` : '（只读，不自动改）'}`);
    if (albumStat) {
      console.log(`专辑封面：多图专辑 ${albumStat.albums} 张（按多数已统一 ${albumStat.fixed} 首${albumStat.pending ? `、待统一 ${albumStat.pending} 首` : ''}）· 原已一致 ${albumStat.consistent} 张 · 无多数 ${albumStat.ambiguous} 张${albumStat.noCover ? ` · 全缺封面 ${albumStat.noCover} 张` : ''}`);
    }
  }
  console.log(`明细: ${OUT_JSON}`);
})();
