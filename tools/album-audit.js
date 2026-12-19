#!/usr/bin/env node
/**
 * 专辑完整性 + 时长核对
 *
 * 输入：tools/scan-local.js 产出的扫描 JSON
 * 流程：本地专辑分组 -> 网易云搜索专辑 -> 取官方曲目 -> 比对缺失/多余/时长偏差
 *
 * 用法: node tools/album-audit.js <scan.json> <out.json> [--limit=N] [--delay=400]
 */
const fs = require('fs');
const path = require('path');
const api = require('NeteaseCloudMusicApi');

const SCAN = process.argv[2];
const OUT = process.argv[3];
const arg = (name, def) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=')[1] : def;
};
const LIMIT = parseInt(arg('limit', '0'), 10);
const DELAY = parseInt(arg('delay', '400'), 10);
const CACHE_FILE = path.join(__dirname, '..', 'data', 'audit-cache.json');

// 直连 /api/search/get 会被网易云 405/406 风控，必须走 NeteaseCloudMusicApi 的加密通道（weapi）。
// 另外加一层本地缓存，重跑时不再打接口。
let CACHE = { search: {}, album: {}, song: {} };
try { CACHE = { ...CACHE, ...JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) }; } catch (e) { /* 首次运行无缓存 */ }
let cacheDirty = false;
function saveCache() {
  if (!cacheDirty) return;
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(CACHE), 'utf8');
    cacheDirty = false;
  } catch (e) { /* 缓存写不了不影响主流程 */ }
}

function withTimeout(promise, ms = 25000) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('请求超时')), ms)),
  ]);
}

async function rawSearch(keywords, type, limit) {
  const key = `${type}|${keywords}|${limit}`;
  if (CACHE.search[key]) return CACHE.search[key];
  const r = await withTimeout(api.search({ keywords, type, limit, offset: 0 }));
  const body = (r && r.body) || {};
  // 空结果/风控码不写缓存，否则一次限流会被永久记成「查无此专辑」
  const hasData = body.code === 200 && body.result && ((body.result.albums && body.result.albums.length) || (body.result.songs && body.result.songs.length));
  if (hasData) {
    CACHE.search[key] = body;
    cacheDirty = true;
  }
  return body;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 文本规范化 ----------
// 网易云官方名多为简体，本地标签常混繁体（八方來財 vs 八方来财），先统一转简体再比。
let t2s = (x) => x;
try {
  const OpenCC = require('opencc-js');
  t2s = OpenCC.Converter({ from: 'hk', to: 'cn' });
} catch (e) {
  console.error('[audit] 未安装 opencc-js，繁简差异可能影响匹配（npm i opencc-js 可解决）');
}

const CN_DIGIT = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
/** 中文数字转阿拉伯：十一月的萧邦 -> 11月的萧邦（官方名就是 11月的萧邦） */
function cn2num(s) {
  return String(s || '')
    .replace(/([一二三四五六七八九])?十([一二三四五六七八九])?/g, (m, a, b) => {
      const tens = a ? CN_DIGIT[a] : 1;
      const ones = b ? CN_DIGIT[b] : 0;
      return String(tens * 10 + ones);
    })
    .replace(/[一二三四五六七八九]/g, (m) => String(CN_DIGIT[m]));
}

function norm(s) {
  return t2s(cn2num(String(s || '')))
    // 全角 -> 半角；罗马数字统一；官方用 ***** 屏蔽脏词，本地写原名，屏蔽符不该参与比较
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]/g, (c) => ({ Ⅰ: 'I', Ⅱ: 'II', Ⅲ: 'III', Ⅳ: 'IV', Ⅴ: 'V', Ⅵ: 'VI', Ⅶ: 'VII', Ⅷ: 'VIII', Ⅸ: 'IX', Ⅹ: 'X' })[c])
    .toLowerCase()
    .replace(/[’'`´]/g, '')
    .replace(/&/g, 'and')
    .replace(/[\u3000\s]+/g, ' ')
    .replace(/[*＊]+/g, ' ')
    .replace(/[“”"'《》〈〉「」『』()\[\]{}【】<>·・,，、.。!！?？:：;；~～\-—_/\\|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[-ー\s]+|[-ー\s]+$/g, '')
    .trim();
}

/** 去掉常见的版本/修饰括号，保留主体标题，用于模糊比较 */
function coreTitle(s) {
  let t = String(s || '');
  t = t.replace(/[\(\（\[【][^\)\）\]】]{0,40}[\)\）\]】]/g, ' ');
  return norm(t);
}

function bigrams(s) {
  const x = s.replace(/\s/g, '');
  const out = new Map();
  for (let i = 0; i < x.length - 1; i++) {
    const g = x.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

/** Dice 系数 0~1 */
function similarity(a, b) {
  const A = bigrams(norm(a)), B = bigrams(norm(b));
  if (!A.size || !B.size) return norm(a) === norm(b) ? 1 : 0;
  let inter = 0;
  for (const [g, n] of A) if (B.has(g)) inter += Math.min(n, B.get(g));
  return (2 * inter) / (A.size + B.size);
}

// 标题里需要忽略的噪声词（版本说明不会改变曲目身份）
const NOISE = /\b(taylor'?s version|deluxe|bonus track|remaster(ed)?|explicit|clean|live|acoustic|demo|edit|mix|version|mono|stereo|from the .* soundtrack)\b/gi;
function normSong(s) {
  let x = String(s || '');
  // 去掉括号里的 feat. 合作者：官方「ME!」vs 本地「ME! (feat. Brendon Urie of Panic! At The Disco)」
  x = x.replace(/[\(\（\[【][^\)\）\]】]*\b(feat\.?|ft\.?|featuring)\b[^\)\）\]】]*[\)\）\]】]/gi, ' ');
  x = x.replace(/\s[-–—]?\s*\b(feat\.?|ft\.?|featuring)\b[\s\S]*$/i, ' ');
  return norm(x.replace(NOISE, ' '));
}

// ---------- 专辑候选打分 ----------
function scoreAlbum(cand, group) {
  const want = group.albumName;
  const wantArtist = group.artist;
  const sName = similarity(want, cand.name);
  const cName = similarity(coreTitle(want), coreTitle(cand.name));
  const nameScore = Math.max(sName, cName * 0.95);
  const artistHit = wantArtist && cand.artist ? similarity(wantArtist, cand.artist) : 0;
  const exactName = norm(want) === norm(cand.name) ? 1 : 0;
  // 曲目数接近度：本地少几首是正常的，多太多说明不是同一张
  const n = group.files.length;
  const size = cand.size || 0;
  let sizeScore = 0;
  if (size > 0) {
    if (size >= n) sizeScore = Math.max(0, 1 - (size - n) / Math.max(size, 8) * 0.6);
    else sizeScore = Math.max(0, 1 - (n - size) / Math.max(n, 8));
  }
  return {
    total: nameScore * 0.55 + artistHit * 0.25 + exactName * 0.1 + sizeScore * 0.1,
    nameScore, artistHit, exactName, sizeScore,
  };
}

async function searchAlbums(name, artist) {
  const q = artist ? `${name} ${artist}` : name;
  const body = await rawSearch(q, 10, 10);
  const list = (body.result && body.result.albums) || [];
  return list.map((a) => ({
    id: a.id,
    name: a.name,
    artist: (a.artist && a.artist.name) || '',
    size: a.size || 0,
    picUrl: a.picUrl || '',
    publishTime: a.publishTime || 0,
  }));
}

async function albumDetail(id) {
  if (CACHE.album[id]) return CACHE.album[id];
  const r = await withTimeout(api.album({ id }));
  const body = (r && r.body) || {};
  if (!Array.isArray(body.songs)) throw new Error(`专辑详情失败(code=${body.code})`);
  const songs = body.songs.map((s, i) => ({
    id: s.id,
    name: s.name,
    artist: (s.ar && s.ar.map((x) => x.name).join('/')) || '',
    dt: s.dt || (s.duration || 0),
    no: s.no || i + 1,
  }));
  const det = {
    songs,
    name: (body.album && body.album.name) || '',
    artist: (body.album && body.album.artist && body.album.artist.name) || '',
  };
  CACHE.album[id] = det;
  cacheDirty = true;
  return det;
}

// ---------- 找官方专辑：搜索级联 ----------
async function searchSongs(name, artist) {
  const q = artist ? `${name} ${artist}` : name;
  const body = await rawSearch(q, 1, 6);
  return ((body.result && body.result.songs) || []).map((s) => ({
    id: s.id,
    name: s.name,
    artist: (s.ar && s.ar.map((x) => x.name).join('/')) || (s.artists && s.artists.map((x) => x.name).join('/')) || '',
    albumId: (s.al && s.al.id) || (s.album && s.album.id) || 0,
    albumName: (s.al && s.al.name) || (s.album && s.album.name) || '',
    dt: s.dt || (s.duration || 0),
  }));
}

function acceptCandidate(best, g) {
  if (!best) return false;
  const { c, s } = best;
  if (s.total >= 0.62) return true;
  // 曲目数吻合 + 歌手名接近，也算认得出来（应对繁简/大小写差异）
  const sizeMatch = Math.abs((c.size || 0) - g.trackCount) <= 2;
  if (sizeMatch && (s.artistHit >= 0.45 || s.nameScore >= 0.45)) return true;
  return false;
}

// 网易云的「专辑搜索」对热门专辑会返回一堆翻唱/beat（搜「七里香 周杰伦」第一名是 1 首的翻唱），
// 所以主力改成：先搜到歌手，再拉这个歌手的全部专辑列表，按专辑名精确匹配。
async function artistAlbumList(artistName) {
  if (CACHE.artistAlbums && CACHE.artistAlbums[artistName]) return CACHE.artistAlbums[artistName];
  const out = [];
  try {
    const body = await rawSearch(artistName, 100, 3);
    const artists = (body.result && body.result.artists) || [];
    for (const a of artists.slice(0, 2)) {
      try {
        const r = await withTimeout(api.artist_album({ id: a.id, limit: 100, offset: 0 }));
        const list = (r && r.body && r.body.hotAlbums) || [];
        for (const x of list) {
          out.push({ id: x.id, name: x.name, artist: a.name, size: x.size || 0, score: 0 });
        }
      } catch (e) { /* 单个歌手失败不影响其它 */ }
      await sleep(120);
    }
  } catch (e) { /* 搜不到歌手就交给后面的专辑搜索 */ }
  CACHE.artistAlbums = CACHE.artistAlbums || {};
  if (out.length) {
    CACHE.artistAlbums[artistName] = out;
    cacheDirty = true;
  }
  return out;
}

async function findAlbum(g) {
  const tries = [];
  const pool = new Map();
  const push = (c, s) => {
    const cur = pool.get(c.id);
    if (!cur || s.total > cur.s.total) pool.set(c.id, { c, s });
  };

  // 1) 歌手全专辑列表（主力）
  if (g.artist) {
    const list = await artistAlbumList(g.artist);
    tries.push({ via: 'artist-albums', n: list.length });
    for (const c of list) push(c, scoreAlbum(c, g));
    // 歌手名脏（多位歌手拼接）时，用当前文件最多的 artist 再试一次
    const mainArtist = g.files.map((f) => (f.artist || '').trim()).filter(Boolean);
    const counter = new Map();
    for (const a of mainArtist) counter.set(a, (counter.get(a) || 0) + 1);
    const alt = [...counter.entries()].sort((x, y) => y[1] - x[1])[0];
    if (alt && alt[0] !== g.artist && alt[1] >= 2) {
      const list2 = await artistAlbumList(alt[0]);
      tries.push({ via: 'artist-albums-alt', q: alt[0], n: list2.length });
      for (const c of list2) push(c, scoreAlbum(c, g));
    }
  }

  // 2) 专辑名搜索（补漏）
  let cands = await searchAlbums(g.albumName, g.artist);
  tries.push({ q: `${g.albumName} ${g.artist}`.trim(), n: cands.length });
  for (const c of cands) push(c, scoreAlbum(c, g));

  // 3) 反查歌名 -> 专辑（最后兜底）
  const top = [...pool.values()].sort((a, b) => b.s.total - a.s.total);
  if (!top.length || top[0].s.total < 0.7) {
    const probe = g.files.slice(0, 3);
    const votes = new Map();
    for (const f of probe) {
      const title = f.title || path.basename(f.rel, f.ext);
      await sleep(120);
      let songs = [];
      try { songs = await searchSongs(title, f.artist || g.artist); } catch (e) { continue; }
      if (!songs.length) { try { songs = await searchSongs(title, ''); } catch (e) { continue; } }
      for (const s of songs) {
        if (!s.albumId) continue;
        const sim = Math.max(similarity(g.albumName, s.albumName), similarity(coreTitle(g.albumName), coreTitle(s.albumName)));
        if (similarity(title, s.name) < 0.7) continue;
        const v = votes.get(s.albumId) || { albumId: s.albumId, albumName: s.albumName, hits: 0, sim: 0 };
        v.hits++;
        v.sim = Math.max(v.sim, sim);
        votes.set(s.albumId, v);
      }
    }
    for (const v of [...votes.values()].sort((a, b) => b.hits - a.hits)) {
      push({ id: v.albumId, name: v.albumName, artist: '', size: 0 },
        { total: 0.7 + v.sim * 0.2, nameScore: v.sim, artistHit: 0 });
    }
    tries.push({ via: 'song-lookup', votes: votes.size });
  }

  const candidates = [...pool.values()]
    .sort((a, b) => b.s.total - a.s.total)
    .slice(0, 6)
    .map((x) => ({ ...x.c, score: Math.round(x.s.total * 100) / 100 }));

  return { candidates, tries, via: tries.map((t) => t.via || 'album').join('>') };
}

// ---------- 曲目匹配 ----------
/** 本地曲名：标签是 track19 / 纯数字这类占位值时，退回文件名（文件名一般还带着真歌名） */
function localTitle(f) {
  const t = (f.title || '').trim();
  if (!t || /^track\s*\d+$/i.test(t) || /^\d+$/.test(t) || /^未知/.test(t)) {
    // 下载器把文件名里的空格写成了 +，还原一下
    const fromFile = path.basename(f.rel, f.ext)
      .replace(/\+/g, ' ')
      .replace(/^\s*\d{1,3}\s*[-._、)）]\s*/, '')
      .trim();
    return fromFile || t;
  }
  return t;
}

function matchTracks(localFiles, officialSongs) {
  const locals = localFiles.map((f) => ({
    file: f,
    t: normSong(localTitle(f)),
    raw: localTitle(f),
    used: false,
  }));

  const pickBest = (off, minScore, scoreFn) => {
    let best = null;
    for (const lc of locals) {
      if (lc.used) continue;
      const sc = scoreFn(off, lc);
      if (sc >= minScore && (!best || sc > best.sc)) best = { lc, sc };
    }
    return best;
  };

  const pairs = officialSongs.map((off) => ({ off, local: null, score: 0 }));
  // 三轮匹配：先精确（避免「メグメル Short Ver.」抢走「メグメル Full Ver.」的本地文件），
  // 再高相似，最后才用去括号的主体标题兜底。
  const rounds = [
    { min: 1.0, fn: (off, lc) => (normSong(off.name) === lc.t ? 1 : 0) },
    { min: 0.85, fn: (off, lc) => similarity(normSong(off.name), lc.t) },
    // 前缀包含：官方用 ***** 屏蔽脏词（That's My ***** vs That's My Bitch），或本地多带了后缀
    { min: 0.8, fn: (off, lc) => {
      const a = normSong(off.name), b = lc.t;
      if (!a || !b) return 0;
      if (a.startsWith(b) && a.length - b.length <= 20) return 0.82;
      if (b.startsWith(a) && b.length - a.length <= 20) return 0.82;
      return 0;
    } },
    { min: 0.72, fn: (off, lc) => Math.max(
      similarity(coreTitle(off.name), coreTitle(lc.raw)),
      similarity(normSong(off.name), coreTitle(lc.raw)) * 0.98,
    ) },
  ];
  for (const r of rounds) {
    for (const p of pairs) {
      if (p.local) continue;
      const hit = pickBest(p.off, r.min, r.fn);
      if (hit) {
        hit.lc.used = true;
        p.local = hit.lc.file;
        p.score = hit.sc;
      }
    }
  }

  const extra = locals.filter((l) => !l.used).map((l) => l.file);
  // 同目录内同一首歌出现多个文件（flac + mp3 之类的重复收录）。
  // 这里用严格标题（保留 (Live)/(Acoustic) 等版本信息），否则不同版本会被误判成重复。
  const byKey = new Map();
  for (const l of locals) {
    const k = norm(l.raw);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(l.file);
  }
  const duplicates = [...byKey.entries()]
    .filter(([, arr]) => arr.length > 1)
    .map(([, arr]) => ({
      name: arr[0].title || path.basename(arr[0].rel, arr[0].ext),
      files: arr.map((f) => ({ file: f.rel, durSec: f.duration, ext: f.ext })),
    }));
  return { pairs, extra, duplicates };
}

function compareDuration(offMs, localSec) {
  const offS = offMs / 1000;
  if (!offS || !localSec) return { off: 0, local: 0, diff: 0, level: 'unknown' };
  const diff = Math.round((localSec - offS) * 10) / 10;
  const rel = Math.abs(diff) / offS;
  let level = 'ok';
  if (Math.abs(diff) > 60 || rel > 0.25) level = 'bad';
  else if (Math.abs(diff) > 10 || rel > 0.06) level = 'warn';
  return { off: Math.round(offS * 10) / 10, local: Math.round(localSec * 10) / 10, diff, rel: Math.round(rel * 1000) / 10, level };
}

// ---------- 分组 ----------
// 以「album 标签 + 顶级分类目录」为单元：多碟专辑（同 album 标签的 CD1/CD2/CD3 子目录）能合起来比，
// 而同一专辑在 128k\ 和 单专\ 各有一份时又互不干扰。
// 标签全乱/缺失的目录退回按目录分组。
function isGarbled(s) {
  return /[\uFFFD]/.test(s) || /[\u00C0-\u00FF]{3,}/.test(s);
}

function buildGroups(files) {
  const map = new Map();
  for (const f of files) {
    const dir = path.dirname(f.rel);
    const topDir = f.rel.split(path.sep)[0] || '';
    const albumTag = (f.album || '').trim();
    const useTag = albumTag && !isGarbled(albumTag);
    const key = useTag ? `ALB|${norm(albumTag)}|${topDir}` : `DIR|${dir}`;
    if (!map.has(key)) {
      map.set(key, {
        dir: useTag ? topDir : dir,
        files: [],
        albums: new Map(),
        artists: new Map(),
        dirs: new Set(),
        fallbackName: useTag ? '' : (path.basename(dir) || dir),
      });
    }
    const g = map.get(key);
    g.files.push(f);
    g.dirs.add(dir);
    if (albumTag && !isGarbled(albumTag)) g.albums.set(albumTag, (g.albums.get(albumTag) || 0) + 1);
    const ar = (f.albumArtist || f.artist || '').trim();
    if (ar && !isGarbled(ar)) g.artists.set(ar, (g.artists.get(ar) || 0) + 1);
  }
  const groups = [...map.values()].map((g) => {
    const albums = [...g.albums.entries()].sort((a, b) => b[1] - a[1]);
    const artists = [...g.artists.entries()].sort((a, b) => b[1] - a[1]);
    const n = g.files.length;
    const albumUniq = albums.length;
    // 专辑名优先用标签；标签缺失/乱码时退回目录名（乱码时目录名往往才是干净的）
    let albumName;
    if (albums.length && albums[0][1] >= Math.max(2, n * 0.6)) albumName = albums[0][0];
    else albumName = g.fallbackName || path.basename(g.dir) || g.dir;
    const firstDir = path.basename([...g.dirs][0] || '');
    if (!albums.length && firstDir) albumName = firstDir;
    return {
      key: g.dirs.size ? [...g.dirs][0] : g.dir,
      albumName,
      albumTagCount: albumUniq,
      dominantRatio: n ? Math.round((albums.length ? albums[0][1] / n : 0) * 100) / 100 : 0,
      albumTagUniform: albumUniq === 1,
      artist: artists.length ? artists[0][0] : '',
      dir: g.dir,
      topDir: g.dir.split(path.sep)[0] || '',
      dirList: [...g.dirs],
      files: g.files.slice().sort((a, b) => (parseInt(a.track, 10) || 999) - (parseInt(b.track, 10) || 999)),
      trackCount: n,
      totalDur: g.files.reduce((s, f) => s + (f.duration || 0), 0),
    };
  });
  groups.sort((a, b) => a.albumName.localeCompare(b.albumName, 'zh'));
  return groups;
}

// ---------- 主流程 ----------
(async () => {
  const raw = JSON.parse(fs.readFileSync(SCAN, 'utf8'));
  const files = raw.filter((f) => !path.basename(f.rel).startsWith('_') && f.duration > 0);
  const groups = buildGroups(files);
  console.error(`[audit] ${groups.length} 个专辑组 / ${files.length} 首`);

  const results = [];
  const albumGroups = groups.filter((g) => g.trackCount >= 2);
  const singleGroups = groups.filter((g) => g.trackCount === 1);
  const todo = LIMIT > 0 ? albumGroups.slice(0, LIMIT) : albumGroups;
  console.error(`[audit] 待检查 ${todo.length} 个专辑目录，另跳过 ${singleGroups.length} 个单曲目录`);
  let i = 0;

  for (const g of todo) {
    i++;
    const rec = {
      group: g.albumName,
      artist: g.artist,
      topDir: g.topDir,
      dirs: g.dirList,
      localCount: g.trackCount,
      totalDurSec: Math.round(g.totalDur),
      albumTagCount: g.albumTagCount,
      status: 'pending',
      albumId: null,
      albumName: null,
      albumArtist: null,
      officialCount: 0,
      missing: [],
      extra: [],
      durationIssues: [],
      matchScore: null,
      error: null,
    };

    // 单曲不构成专辑，跳过联网
    if (g.trackCount === 1) {
      rec.status = 'single';
      results.push(rec);
      continue;
    }
    // 散装判定：专辑标签多且没有明显主专辑（如 JAY 目录 32 种标签、lo-fi 目录 171 种）
    // 只有 2-3 种标签且主标签占大头（如 Lover 18/21）仍按专辑处理
    if (g.albumTagCount >= 3 && g.dominantRatio < 0.6) {
      rec.status = 'loose';
      rec.note = `目录内 ${g.albumTagCount} 种专辑标签、主标签仅占 ${Math.round(g.dominantRatio * 100)}%，属于散装/混合目录，不做完整性判定`;
      results.push(rec);
      console.error(`[${i}/${todo.length}] ~ 散装 ${g.dir} (${g.trackCount}首/${g.albumTagCount}种专辑)`);
      continue;
    }

    try {
      const found = await findAlbum(g);
      rec.matchVia = found.via;
      if (!found.candidates.length) {
        rec.status = 'unmatched';
        rec.matchScore = 0;
        results.push(rec);
        console.error(`[${i}/${todo.length}] ✗ 未匹配 ${g.albumName} (${g.artist})`);
        continue;
      }

      // 候选二次验证：同名专辑一大把（单曲版/伴奏版/现场版），光看名字会撞错。
      // 拿最多 4 个候选取详情，用「曲目吻合 F1」挑最像的那张。
      let pick = null;
      for (const c of found.candidates.slice(0, 4)) {
        let det;
        try { det = await albumDetail(c.id); } catch (e) { continue; }
        const { pairs, extra, duplicates } = matchTracks(g.files, det.songs);
        const matched = pairs.filter((p) => p.local).length;
        const f1 = (2 * matched) / Math.max(1, g.trackCount + det.songs.length);
        const ev = { c, det, pairs, extra, duplicates, matched, f1 };
        if (!pick || f1 > pick.f1 + 0.02) pick = ev;
        if (f1 >= 0.9) break; // 已经很吻合，不必再试
        await sleep(150);
      }

      if (!pick) throw new Error('所有候选专辑详情都取不到');
      // 本地只零星收了几首、官方专辑曲目远多于本地：这目录是散装收录，不是「专辑缺歌」
      if (g.trackCount <= 6 && pick.det.songs.length >= g.trackCount * 3) {
        rec.status = 'partial';
        rec.albumId = pick.c.id;
        rec.albumName = pick.det.name || pick.c.name;
        rec.officialCount = pick.det.songs.length;
        rec.matched = pick.matched;
        rec.completion = Math.round((g.trackCount / pick.det.songs.length) * 100) / 100;
        rec.note = `仅收录 ${g.trackCount} 首 / 官方 ${pick.det.songs.length} 首，疑似散装收录`;
        rec.duplicates = pick.duplicates || [];
        results.push(rec);
        console.error(`[${i}/${todo.length}] ~ 散收 ${g.albumName} (${g.trackCount}/${pick.det.songs.length})`);
        continue;
      }
      // 候选全都不吻合：多半搜索撞到同名小专辑（1 首的伴奏/单曲版），不能拿它报缺失
      if (pick.f1 < 0.34 || (pick.det.songs.length <= 2 && g.trackCount >= 2)) {
        rec.status = 'suspect';
        rec.matchScore = pick.c.score;
        rec.albumId = pick.c.id;
        rec.albumName = pick.det.name || pick.c.name;
        rec.officialCount = pick.det.songs.length;
        rec.note = pick.det.songs.length <= 2
          ? `官方只有 ${pick.det.songs.length} 首（单曲/EP），无法判断完整性`
          : `候选「${pick.c.name}」(${pick.det.songs.length}首) 与本地对不上，疑似匹配错误`;
        rec.candidates = found.candidates.slice(0, 3);
        results.push(rec);
        console.error(`[${i}/${todo.length}] ✗ 待人工 ${g.albumName} (${g.artist}) ${pick.det.songs.length}首 f1=${pick.f1.toFixed(2)}`);
        continue;
      }

      const { c, det, pairs, extra, duplicates, matched, f1 } = pick;
      rec.matchScore = c.score;
      rec.f1 = Math.round(f1 * 100) / 100;
      rec.matched = matched;
      rec.albumId = c.id;
      rec.albumName = det.name || c.name;
      rec.albumArtist = det.artist || c.artist;
      rec.officialCount = det.songs.length;

      for (const p of pairs) {
        if (!p.local) {
          rec.missing.push({ no: p.off.no, name: p.off.name, durSec: Math.round(p.off.dt / 100) / 10 });
        } else {
          const d = compareDuration(p.off.dt, p.local.duration);
          if (d.level === 'bad' || d.level === 'warn') {
            rec.durationIssues.push({
              name: p.off.name,
              file: p.local.rel,
              officialSec: d.off,
              localSec: d.local,
              diffSec: d.diff,
              pct: d.rel,
              level: d.level,
            });
          }
        }
      }
      rec.extra = extra.map((f) => ({ name: f.title || path.basename(f.rel, f.ext), file: f.rel, durSec: f.duration }));
      rec.duplicates = duplicates || [];

      const completion = det.songs.length ? g.trackCount / det.songs.length : 1;
      rec.completion = Math.round(completion * 100) / 100;
      const flags = [];
      if (rec.missing.length) flags.push(`缺${rec.missing.length}`);
      if (rec.extra.length) flags.push(`多${rec.extra.length}`);
      if (rec.durationIssues.length) flags.push(`时长${rec.durationIssues.length}`);
      if (rec.duplicates.length) flags.push(`重复${rec.duplicates.length}`);

      if (g.trackCount > det.songs.length * 1.35 && g.trackCount - det.songs.length >= 4) {
        // 本地曲目远多于官方专辑：这个目录不是单张专辑（合集/标签错乱）
        rec.status = 'collection';
        rec.note = `本地 ${g.trackCount} 首 / 官方专辑 ${det.songs.length} 首，疑似合集或专辑标签错乱，缺失项不作数`;
        rec.missing = [];
        rec.extra = [];
        console.error(`[${i}/${todo.length}] ~ 合集 ${g.albumName} (${g.trackCount}/${det.songs.length})`);
      } else if (completion < 0.5 && g.trackCount <= 6) {
        // 只零散收了几首（lo-fi/散装目录常见），不算「专辑缺歌」，单列一档
        rec.status = 'partial';
        rec.note = `仅收录 ${g.trackCount} 首 / 官方 ${det.songs.length} 首，疑似散装收录`;
        rec.missing = [];
        rec.extra = [];
        console.error(`[${i}/${todo.length}] ~ 散收 ${g.albumName} (${g.trackCount}/${det.songs.length})`);
      } else if (!rec.missing.length && !rec.extra.length && !rec.durationIssues.length) {
        rec.status = 'ok';
      } else if (!rec.missing.length && !rec.extra.length) {
        rec.status = 'duration';
      } else {
        rec.status = 'incomplete';
      }
      if (rec.status !== 'collection' && rec.status !== 'partial') {
        console.error(`[${i}/${todo.length}] ${rec.status === 'ok' ? '✓' : '!'} ${g.albumName} (${g.trackCount}/${det.songs.length}) ${flags.join(' ')}`);
      }
    } catch (e) {
      rec.status = 'error';
      rec.error = String(e.message).slice(0, 160);
      console.error(`[${i}/${todo.length}] ERR ${g.albumName}: ${rec.error}`);
    }
    results.push(rec);
  }

  fs.writeFileSync(OUT, JSON.stringify({
    scannedAt: new Date().toISOString(),
    root: 'E:\\音乐',
    totalDirs: groups.length,
    albumDirs: albumGroups.length,
    singleDirs: singleGroups.length,
    singleFiles: singleGroups.reduce((s, g) => s + g.trackCount, 0),
    results,
  }, null, 1), 'utf-8');
  saveCache();
  const stat = results.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {});
  console.error('[audit] 汇总:', JSON.stringify(stat));
})();
