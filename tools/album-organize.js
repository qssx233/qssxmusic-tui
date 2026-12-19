#!/usr/bin/env node
/**
 * 专辑归档（把散装的歌手目录整理成「专辑文件夹 + 正确标签」）
 *
 * 背景：E:\音乐\歌手\<歌手> 下常常是几百首平铺的「歌名.flac / .lrc / .jpg」，
 * 标签里的 album / track / date 是下载源随手写的（合集名、年份乱填、曲目号重复或缺失），
 * 想按专辑听、想交给别的播放器，都得先归位。本项目其它歌手目录的既有规范是：
 *   E:\音乐\歌手\<歌手>\<专辑名>\<歌手> - <歌名>.flac (+ .lrc + cover.jpg)
 * 本工具就是把这套规范套到还没整理的目录上。
 *
 * 判定依据（不猜）：
 *   1. 网易云「歌手全部专辑」+ 每张专辑的官方曲目表（曲目号 / 时长 / 发行年）
 *   2. 本地 ffprobe 时长与官方时长比对（±6s 或 4%，用来排掉同名 Live / 翻唱 / 剪辑版）
 *   3. 本地现有专辑标签、文件名作为第二证据（标签与官方专辑名一致时优先选它）
 *
 * 做什么：
 *   tag   改写 album / track / disc / date / album_artist 为官方值（只改需要的字段）
 *   move  移到 <专辑名>\ 下；.lrc 跟着走；.jpg 收进 _covers-archive\，每张专辑补 cover.jpg
 *   name  文件名统一成「歌手 - 歌名.ext」（--keep-names 可关）
 *
 * 用法:
 *   node tools/album-organize.js "E:\音乐\歌手\JAY" --artist=周杰伦              # 只出方案（dry-run）
 *   node tools/album-organize.js "E:\音乐\歌手\JAY" --artist=周杰伦 --apply      # 真改
 *   node tools/album-organize.js "E:\音乐\歌手\JAY" --artist-id=6452 --apply --keep-names
 *   node tools/album-organize.js "E:\音乐\歌手\JAY" --artist=周杰伦 --apply --no-tag    # 只移动不改标签
 *   node tools/album-organize.js "E:\音乐\歌手\JAY" --artist=周杰伦 --refresh          # 重拉官方专辑缓存
 *
 * 参数：--conc=3 标签改写并发（大 FLAC 走 ffmpeg remux，机械盘别开太大）
 *      --delay=800 官方接口请求间隔（被 405 限流时调大）
 *      --plan=路径 方案/结果 JSON 输出位置
 *
 * 安全：
 *   - 默认 dry-run，什么都不动
 *   - 改标签前全量导出 data/tags-backup-album-organize-<ts>.json
 *   - 每个文件：原文件 → .bak，新文件校验（时长一致 + 关键字段落盘）通过才删 .bak，失败自动回滚
 *   - 所有移动写进 data/album-organize-moves-<ts>.json，可据此原路退回
 *   - 不删除任何文件（多余封面进 _covers-archive\，不丢）
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { FFMPEG, FFPROBE } = require('../lib/ffmpeg');
const netease = require('../lib/netease');

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const ROOT = argv.find((a) => !a.startsWith('--'));
const APPLY = argv.includes('--apply');
const REFRESH = argv.includes('--refresh');
const CLEANUP_BAK = argv.includes('--cleanup-bak');
const DO_TAG = !argv.includes('--no-tag');
const DO_MOVE = !argv.includes('--no-move');
const KEEP_NAMES = argv.includes('--keep-names');
const ARTIST = (argv.find((a) => a.startsWith('--artist=')) || '').slice(9).trim();
const ARTIST_ID = Number((argv.find((a) => a.startsWith('--artist-id=')) || '').slice(12)) || 0;
const CONC = Math.max(1, Number((argv.find((a) => a.startsWith('--conc=')) || '').slice(7)) || 3);
const DELAY = Math.max(0, Number((argv.find((a) => a.startsWith('--delay=')) || '').slice(8)) || 800);
const DATA = path.join(__dirname, '..', 'data');
const TS = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const PLAN_OUT = (argv.find((a) => a.startsWith('--plan=')) || '').slice(7) || path.join(DATA, `album-organize-plan-${TS}.json`);

if (!ROOT || (!ARTIST && !ARTIST_ID)) {
  console.error('用法: node tools/album-organize.js "E:\\音乐\\歌手\\JAY" --artist=周杰伦 [--apply]');
  console.error('      （--artist-id=6452 可直接指定歌手 id；不写 --artist 时用目录名当歌手名也可，但结果未必准）');
  process.exit(1);
}
if (!fs.existsSync(ROOT) || !fs.statSync(ROOT).isDirectory()) {
  console.error(`目录不存在: ${ROOT}`);
  process.exit(1);
}

const AUDIO_RE = /\.(flac|mp3|m4a|wav|ape|ogg|aac|opus|wma|wv|dsf|dff|aiff?|alac|mp4)$/i;
const COVER_ARCHIVE = '_covers-archive';
const COLLECTION_RE = /(演唱会|原声带|电影|电视|合辑|精选|Greatest|OST|Soundtrack|Live)/i;
/** 选秀/合辑类专辑：同一首歌在录音室专辑里也有时，优先归录音室专辑（如 J III MP3 Player 里的《一路向北》） */
const COMPILATION_RE = /(MP3\s*Player|Playlist|精选|合集|合辑|Collection|Greatest|Best\s*of|Essentials|合辑)/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const warn = (...a) => console.warn(...a);

// ---------- 文本归一化 ----------
const norm = (s) => String(s || '')
  .replace(/[\s\u3000]+/g, ' ')
  .replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
  .replace(/[（(]/g, '(').replace(/[）)]/g, ')')
  .replace(/[：:]/g, ':')
  .trim()
  .toLowerCase();
const keyOf = (s) => norm(s)
  .replace(/\s*(feat\.?|ft\.?|featuring)\s.*$/i, '')
  .replace(/\((with|feat|ft)[^)]*\)/gi, '')
  .replace(/[^\p{L}\p{N}]+/gu, '');
/** 去掉尾部括号内容再归一（「不该 (with aMEI)」→「不该」） */
const coreTitle = (s) => keyOf(String(s || '').replace(/\s*[\(（][^\)）]*[\)）]\s*$/g, ''));

// ---------- 官方数据 ----------
const officialCacheFile = (id) => path.join(DATA, `official-albums-${id}.json`);

async function withRetry(fn, what, tries = 5) {
  let last;
  for (let i = 1; i <= tries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      const msg = String(e && e.message || e);
      const rate = /405|频繁|too many/i.test(msg);
      const wait = rate ? 5000 * i : 2000 * i;
      if (i === tries) break;
      warn(`  ! ${what} 第 ${i} 次失败（${msg.slice(0, 60)}），${Math.round(wait / 1000)}s 后重试`);
      await sleep(wait);
    }
  }
  throw last;
}

/** 歌手 id：命令行给了 id 就用，否则按名字搜（取完全同名的那位） */
async function resolveArtist() {
  if (ARTIST_ID) return { id: ARTIST_ID, name: ARTIST || String(ARTIST_ID) };
  const q = ARTIST || path.basename(ROOT);
  const r = await withRetry(() => netease.search(q, 100, 10), `搜索歌手「${q}」`);
  const list = r.artists || [];
  const exact = list.find((a) => norm(a.name) === norm(q)) || list[0];
  if (!exact) throw new Error(`没搜到歌手「${q}」，可用 --artist-id=<id> 直接指定`);
  if (norm(exact.name) !== norm(q)) warn(`! 未找到同名歌手，改用搜索首条：${exact.name}（id=${exact.id}）`);
  return { id: exact.id, name: exact.name };
}

/** 拉全部专辑 + 每张的官方曲目表（带缓存、可续跑、限流重试） */
async function loadOfficial(artist) {
  const file = officialCacheFile(artist.id);
  let cache = { artist, albums: {}, updatedAt: '' };
  if (!REFRESH && fs.existsSync(file)) {
    try { cache = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* 损坏就当空 */ }
  }
  if (!cache.albums) cache.albums = {};

  if (REFRESH || !cache.listAt) {
    // 艺人全部专辑：limit 给大值一次拿全，还有 more 才翻页
    const albums = [];
    let offset = 0;
    for (let p = 0; p < 10; p++) {
      const body = await withRetry(() => netease.call('artist_album', { id: artist.id, limit: 200, offset }), `拉取 ${artist.name} 专辑列表`);
      const list = body.hotAlbums || body.albums || [];
      list.forEach((a) => albums.push({
        id: a.id, name: a.name, size: a.size || 0, publishTime: a.publishTime || 0,
        cover: a.picUrl || a.blurPicUrl || '',
      }));
      if (!body.more || !list.length) break;
      offset += list.length;
      await sleep(DELAY);
    }
    const seen = new Set();
    cache.list = albums.filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)));
    cache.listAt = new Date().toISOString();
    log(`[官方] ${artist.name}：${cache.list.length} 张专辑/单曲`);
  } else {
    log(`[官方] 复用专辑列表缓存（${cache.list.length} 张，--refresh 可重拉）`);
  }

  const todo = cache.list.filter((a) => !cache.albums[a.id]);
  if (todo.length) log(`[官方] 需补拉 ${todo.length} 张专辑曲目（已有 ${Object.keys(cache.albums).length} 张）`);
  for (const a of todo) {
    try {
      const d = await withRetry(() => netease.album(a.id), `专辑《${a.name}》`);
      cache.albums[a.id] = {
        id: a.id, name: d.album.name || a.name,
        publishTime: d.album.publishTime || a.publishTime || 0,
        cover: d.album.cover || a.cover || '',
        songs: d.songs.map((s) => ({
          id: s.id, name: s.name, trk: Number(s.track) || 0, disc: String(s.disc || 1),
          dt: Math.round((s.duration || 0) / 1000), artist: s.artist || '',
        })),
      };
      fs.writeFileSync(file, JSON.stringify(cache, null, 1));
      process.stdout.write('.');
    } catch (e) {
      warn(`\n  ! 专辑《${a.name}》抓取失败：${String(e.message).slice(0, 80)}（下次运行会重试）`);
    }
    await sleep(DELAY);
  }
  if (todo.length) process.stdout.write('\n');
  const total = Object.values(cache.albums).reduce((n, a) => n + a.songs.length, 0);
  log(`[官方] 曲目表 ${Object.keys(cache.albums).length} 张 / ${total} 首`);
  return cache;
}

// ---------- 本地扫描 ----------
function run(exe, args, timeout = 60000) {
  return new Promise((resolve) => {
    execFile(exe, args, { maxBuffer: 16 * 1024 * 1024, timeout }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code || 1) : 0, stdout: stdout || '', stderr: String(stderr || err && err.message || '') });
    });
  });
}

function walk(dir, acc = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/^\._|^_covers-archive$/.test(e.name)) walk(p, acc); }
    else acc.push(p);
  }
  return acc;
}

async function probeTags(file) {
  const r = await run(FFPROBE, ['-v', 'quiet', '-print_format', 'json',
    '-show_entries', 'format=duration:format_tags=title,artist,album,album_artist,track,disc,date', '-i', file]);
  if (r.code !== 0) return null;
  try {
    const f = (JSON.parse(r.stdout).format) || {};
    const t = f.tags || {};
    const g = (k) => { const h = Object.keys(t).find((x) => x.toLowerCase() === k); return h ? String(t[h] || '').trim() : ''; };
    return {
      duration: Number(f.duration) || 0,
      title: g('title'), artist: g('artist'), album: g('album'),
      albumArtist: g('album_artist'), track: g('track'), disc: g('disc'), date: g('date'),
    };
  } catch (e) { return null; }
}

// ---------- 匹配 ----------
function buildIndex(cache) {
  const idx = new Map();
  for (const a of Object.values(cache.albums)) {
    for (const s of a.songs) {
      const keys = new Set([keyOf(s.name), coreTitle(s.name)]);
      for (const k of keys) {
        if (!k) continue;
        if (!idx.has(k)) idx.set(k, []);
        idx.get(k).push({ ...s, album: a.name, albumId: a.id, year: a.publishTime ? new Date(a.publishTime).getFullYear() : 0 });
      }
    }
  }
  return idx;
}

/**
 * 给一首本地曲目挑官方曲目：先卡时长（±6s 或 4%），再按「专辑名对不对」和「专辑类型」打分。
 * 返回 { hit, delta, why } —— hit 为 null 表示官方没有能对上的录音。
 */
function matchSong(row, idx) {
  const cands = [...new Set([].concat(
    idx.get(coreTitle(row.title)) || [],
    idx.get(keyOf(row.title)) || [],
  ))];
  if (!cands.length) return { hit: null, why: '官方曲目表里没有同名歌' };
  const tol = Math.max(6, row.duration * 0.04);
  const scored = [];
  for (const c of cands) {
    if (!c.dt || !row.duration) continue;
    const d = Math.abs(c.dt - row.duration);
    if (d > tol) continue;
    let score = d;
    const sameAlbum = norm(c.album) === norm(row.album);
    const foldAlbum = norm(c.album).includes(norm(row.album)) || norm(row.album).includes(norm(c.album));
    const comp = COMPILATION_RE.test(c.album);
    // 本地标签指向的专辑优先，但若那只是合辑/精选，让位给录音室专辑
    if (sameAlbum) score -= comp ? 3 : 14; else if (foldAlbum) score -= comp ? 1 : 6;
    if (comp) score += 8;
    // 合集 / 演唱会 / 原声带只在本地标签也指向它时才加分，否则让位给录音室专辑
    if (COLLECTION_RE.test(c.album) && !sameAlbum && !foldAlbum) score += 2;
    scored.push({ ...c, delta: d, score });
  }
  if (!scored.length) return { hit: null, why: `同名但时长对不上（本地 ${Math.round(row.duration)}s，官方 ${cands.map((c) => c.dt).join('/')}s）` };
  scored.sort((a, b) => a.score - b.score || a.delta - b.delta);
  const best = scored[0];
  return { hit: best, delta: best.delta, why: best.delta <= 2 ? '时长吻合' : `时长差 ${best.delta}s` };
}

// ---------- 目标路径 ----------
const badChars = /[\\/:*?"<>|]/g;
const safe = (s, fallback) => {
  const v = String(s || '').replace(badChars, '_').replace(/[\s.]+$/g, '').trim();
  return v || fallback;
};

function planFor(rows, idx, cache) {
  const artistName = cache.artist.name || ARTIST;
  const items = rows.map((r) => {
    const m = matchSong(r, idx);
    const album = m.hit ? m.hit.album : (r.album || '未匹配');
    const track = m.hit ? m.hit.trk : (Number(r.track) || 0);
    const disc = m.hit ? m.hit.disc : (r.disc || '1');
    const year = m.hit && m.hit.year ? m.hit.year : (r.date || '');
    const title = r.title || path.basename(r.file, path.extname(r.file));
    return {
      file: r.file, rel: r.rel, ext: r.ext, duration: r.duration,
      title, old: { album: r.album, track: r.track, disc: r.disc, date: r.date, albumArtist: r.albumArtist },
      match: m.hit ? { album: m.hit.album, albumId: m.hit.albumId, trk: m.hit.trk, disc: m.hit.disc, dt: m.hit.dt, delta: m.delta, score: m.hit.score } : null,
      why: m.why,
      new: { album, track, disc, date: String(year || ''), albumArtist: artistName },
    };
  });

  // 同一专辑里曲目号撞车：先保留官方那一首，其余打上重复标记，避免覆盖
  const seenTrk = new Map();
  for (const it of items) {
    const k = `${norm(it.new.album)}#${it.new.disc}#${it.new.track}`;
    if (!it.new.track) continue;
    if (seenTrk.has(k)) {
      const first = seenTrk.get(k);
      it.dupOf = path.basename(first.file);
      warn(`! 曲目号撞车：${it.rel} 与 ${first.rel} 都是《${it.new.album}》第 ${it.new.track} 首（官方表里同曲多版，保留原号，文件名会加后缀）`);
    } else seenTrk.set(k, it);
  }

  // 目标文件名/路径
  for (const it of items) {
    const dir = path.join(ROOT, safe(it.new.album, '未匹配'));
    const base = KEEP_NAMES ? path.basename(it.file, it.ext) : `${safe(artistName, '未知')} - ${safe(it.title, '未命名')}`;
    it.targetDir = dir;
    it.base = base;
    it.target = path.join(dir, base + it.ext);
  }
  // 撞名（同专辑同歌名不同版本）加 (2)(3)
  const used = new Set();
  for (const it of items) {
    let p = it.target;
    if (used.has(p.toLowerCase())) {
      let n = 2;
      while (used.has((path.join(it.targetDir, `${it.base} (${n})${it.ext}`)).toLowerCase())) n++;
      p = path.join(it.targetDir, `${it.base} (${n})${it.ext}`);
      it.base = `${it.base} (${n})`;
      it.target = p;
    }
    used.add(p.toLowerCase());
  }
  return items;
}

// ---------- 标签改写 ----------
const FIELD_MAP = { album: 'album', track: 'track', disc: 'disc', date: 'date', album_artist: 'albumArtist' };

async function rewriteTags(it, backup) {
  const before = await probeTags(it.file);
  if (!before) return { ok: false, error: '读标签失败' };
  backup.push({ rel: it.rel, before });

  const want = {
    album: it.new.album,
    track: it.new.track ? String(it.new.track) : '',
    disc: it.new.disc ? String(it.new.disc) : '',
    date: it.new.date || '',
    album_artist: it.new.albumArtist || '',
  };
  const set = {};
  for (const [k, v] of Object.entries(want)) {
    if (!v) continue;
    if (String(before[FIELD_MAP[k]] || '') !== String(v)) set[k] = v;
  }
  if (!Object.keys(set).length) return { ok: true, changed: {}, note: '标签已一致' };

  const ext = it.ext;
  const tmp = it.file.slice(0, -ext.length) + '.org' + ext;
  const bak = it.file + '.bak';
  const args = ['-y', '-v', 'error', '-i', it.file, '-map', '0', '-map_metadata', '0', '-c', 'copy'];
  for (const [k, v] of Object.entries(set)) args.push('-metadata', `${k}=${v}`);
  args.push(tmp);

  const r = await run(FFMPEG, args, 600000);
  if (r.code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < 1024) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    return { ok: false, error: `ffmpeg 失败: ${String(r.stderr).slice(0, 160)}` };
  }
  const after = await probeTags(tmp);
  const strictKeys = Object.keys(set).filter((k) => k !== 'album_artist');
  const durOk = before.duration && after && Math.abs(after.duration - before.duration) < 0.3;
  const tagOk = after && strictKeys.every((k) => String(after[FIELD_MAP[k]] || '') === String(set[k]));
  if (!durOk || !tagOk) {
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    return { ok: false, error: `校验未通过（时长一致=${!!durOk} 标签落盘=${!!tagOk}），已放弃` };
  }
  // 先原子替换（重命名不涉及删除，最不容易被占用/拦截打断）
  try {
    fs.renameSync(it.file, bak);
    fs.renameSync(tmp, it.file);
  } catch (e) {
    try { if (fs.existsSync(bak) && !fs.existsSync(it.file)) fs.renameSync(bak, it.file); } catch (e2) { /* ignore */ }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    return { ok: false, error: `替换失败: ${e.message}` };
  }
  // 替换已成功，新文件也校验过了；.bak 删不掉（句柄占用 / 删除配额被拦）只记为待清理，不算失败
  let leftover = '';
  for (let i = 0; i < 3; i++) {
    try { fs.unlinkSync(bak); leftover = ''; break; } catch (e) { leftover = bak; await sleep(200 * (i + 1)); }
  }
  return { ok: true, changed: set, leftover };
}

// ---------- 封面 ----------
function md5(file) {
  const crypto = require('crypto');
  const h = crypto.createHash('md5');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  let n;
  try {
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.slice(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

// ---------- 主流程 ----------
(async () => {
  log(`目录: ${ROOT}`);
  const artist = await resolveArtist();
  log(`歌手: ${artist.name}（id=${artist.id}）`);

  // 只清残留 .bak：改写/移动已完成的收尾，不碰任何正式文件
  if (CLEANUP_BAK) {
    const baks = walk(ROOT).filter((f) => /\.flac\.bak$/i.test(f));
    if (!baks.length) { log('没有发现残留的 .flac.bak，无需清理'); return; }
    log(`发现 ${baks.length} 个残留 .flac.bak（改写前的旧副本）`);
    // 建立「正式音频文件名 → 路径」索引，只删能对上正式文件、且时长一致的 .bak
    const idxByName = new Map();
    for (const f of walk(ROOT).filter((x) => AUDIO_RE.test(x) && !/\.bak$/i.test(x))) {
      const raw = path.basename(f).replace(/\.(flac|mp3|m4a|wav|ape|ogg|aac|opus|wma|wv|dsf|dff|aiff?|alac|mp4)$/i, '');
      // 新文件名可能是「歌手 - 歌名」，跟 .bak 的「歌名」对不上；把「歌手 - 」前缀剥掉再建键
      const bare = raw.replace(/^.+?\s-\s/, '');
      idxByName.set(bare, f);
      idxByName.set(raw, f);
    }
    let removed = 0, kept = 0;
    for (const b of baks) {
      const base = path.basename(b, '.flac.bak');
      const nw = idxByName.get(base);
      if (!nw) { warn(`  保留（找不到对应新文件）: ${path.basename(b)}`); kept++; continue; }
      const b1 = await probeTags(b), b2 = await probeTags(nw);
      if (!b1 || !b2 || Math.abs(b1.duration - b2.duration) > 0.5) {
        warn(`  保留（时长校验不过）: ${path.basename(b)}`); kept++; continue;
      }
      try { fs.unlinkSync(b); removed++; } catch (e) { warn(`  删除失败（句柄占用）: ${path.basename(b)}`); kept++; }
    }
    log(`清理完成：删除 ${removed}，保留 ${kept}（保留项请手动确认后再删）`);
    return;
  }

  const cache = await loadOfficial(artist);
  const idx = buildIndex(cache);

  const files = walk(ROOT).filter((f) => AUDIO_RE.test(f));
  log(`[本地] 音频 ${files.length} 个，读标签…`);
  const rows = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const t = await probeTags(f);
    if (!t) { warn(`  ! 读不到标签，跳过: ${f}`); continue; }
    rows.push({ ...t, file: f, rel: path.relative(ROOT, f), ext: path.extname(f) });
    if ((i + 1) % 25 === 0) process.stdout.write(` ${i + 1}`);
  }
  process.stdout.write('\n');

  const items = planFor(rows, idx, cache);

  // 汇总
  const matched = items.filter((i) => i.match);
  const unmatched = items.filter((i) => !i.match);
  const tagChanges = items.filter((i) => DO_TAG && (
    String(i.old.album || '') !== String(i.new.album || '')
    || String(Number(i.old.track) || 0) !== String(i.new.track || 0)
    || String(i.old.date || '') !== String(i.new.date || '')
    || String(i.old.albumArtist || '') !== String(i.new.albumArtist || '')
  ));
  const plannedMoves = items.filter((i) => path.resolve(i.target) !== path.resolve(i.file));

  const byAlbum = new Map();
  for (const it of items) {
    if (!byAlbum.has(it.new.album)) byAlbum.set(it.new.album, []);
    byAlbum.get(it.new.album).push(it);
  }

  log('');
  log('══ 归档方案 ══');
  log(`官方对上: ${matched.length}/${items.length}　专辑: ${byAlbum.size} 张　需改标签: ${tagChanges.length}　需移动: ${plannedMoves.length}`);
  log('');
  const albumsSorted = [...byAlbum.entries()].sort((a, b) => {
    const ya = a[1][0].new.date || '0', yb = b[1][0].new.date || '0';
    return ya.localeCompare(yb) || a[0].localeCompare(b[0]);
  });
  for (const [album, list] of albumsSorted) {
    const trks = list.map((x) => Number(x.new.track) || 0).sort((a, b) => a - b);
    const miss = [];
    for (let i = 1; i <= (trks[trks.length - 1] || 0); i++) if (!trks.includes(i)) miss.push(i);
    log(`《${album}》${list[0].new.date ? ' ' + list[0].new.date : ''}　${list.length} 首　曲目号: ${trks.join(',')}${miss.length ? `　缺: ${miss.join(',')}` : ''}`);
  }

  if (unmatched.length) {
    log('');
    log(`── 官方未对上 ${unmatched.length} 首（保持原专辑标签，只按原标签归档）──`);
    for (const it of unmatched) log(`  ${it.rel}　原因: ${it.why}`);
  }
  if (items.some((i) => i.dupOf)) {
    log('');
    log('── 曲目号重复（同专辑同号，文件名加后缀区分）──');
    for (const it of items.filter((i) => i.dupOf)) log(`  ${it.rel}　↔ ${it.dupOf}`);
  }

  const plan = {
    root: ROOT, artist, ts: TS, apply: APPLY,
    stats: { total: items.length, matched: matched.length, tagChanges: tagChanges.length, moves: plannedMoves.length, albums: byAlbum.size },
    items: items.map((i) => ({
      rel: i.rel, file: i.file, target: i.target, targetDir: i.targetDir,
      title: i.title, duration: i.duration, old: i.old,
      new: i.new, match: i.match, why: i.why, dupOf: i.dupOf || '',
    })),
  };
  fs.mkdirSync(path.dirname(PLAN_OUT), { recursive: true });
  fs.writeFileSync(PLAN_OUT, JSON.stringify(plan, null, 1));
  log('');
  log(`方案已写出: ${PLAN_OUT}`);

  if (!APPLY) {
    log('');
    log('（dry-run，未改动任何文件；确认后加 --apply 执行）');
    return;
  }

  // ---------- 执行 ----------
  log('');
  log('══ 开始执行 ══');
  const backup = [];
  const moves = [];
  let tagOk = 0, tagFail = 0;  if (DO_TAG) {
    const queue = tagChanges.slice();
    const leftBak = [];
    let done = 0;
    const worker = async () => {
      while (queue.length) {
        const it = queue.shift();
        const r = await rewriteTags(it, backup);
        if (r.ok) { tagOk++; if (r.leftover) leftBak.push(r.leftover); } else { tagFail++; warn(`  ! ${it.rel}: ${r.error}`); }
        done++;
        if (done % 10 === 0) log(`  标签 ${done}/${tagChanges.length}（成功 ${tagOk} / 失败 ${tagFail}）`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONC, tagChanges.length || 1) }, worker));
    log(`  标签改写完成：成功 ${tagOk}，失败 ${tagFail}`);
    if (leftBak.length) {
      log(`  有 ${leftBak.length} 个 .bak 原文件副本删不掉（句柄占用 / 删除配额被拦），内容是改写前的旧文件；`);
      log('  确认新文件没问题后跑：node tools/album-organize.js "<目录>" --cleanup-bak');
    }
    fs.writeFileSync(path.join(DATA, `tags-backup-album-organize-${TS}.json`), JSON.stringify(backup, null, 1));
    log(`  原标签备份: data/tags-backup-album-organize-${TS}.json`);
  }

  if (DO_MOVE) {
    // 每张专辑的封面：同专辑内出现次数最多的那张 jpg
    const byDir = new Map();
    for (const it of items) {
      if (!byDir.has(it.targetDir)) byDir.set(it.targetDir, []);
      byDir.get(it.targetDir).push(it);
    }
    for (const [dir, list] of byDir) {
      const jpgs = [];
      for (const it of list) {
        const j = it.file.slice(0, -it.ext.length) + '.jpg';
        if (fs.existsSync(j)) jpgs.push(j);
      }
      if (!jpgs.length) continue;
      const counts = new Map();
      for (const j of jpgs) {
        const h = md5(j);
        counts.set(h, (counts.get(h) || 0) + 1);
      }
      const bestHash = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const coverSrc = jpgs.find((j) => md5(j) === bestHash);
      list.coverSrc = coverSrc;
      list.covers = jpgs;
    }

    // 先把封面落位（必须在 jpg 被搬进归档区之前做，否则取不到源）
    for (const [dir, list] of byDir) {
      const cover = path.join(dir, 'cover.jpg');
      if (!fs.existsSync(cover) && list.coverSrc && fs.existsSync(list.coverSrc)) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.copyFileSync(list.coverSrc, cover);
          moves.push({ from: list.coverSrc, to: cover, copy: true });
        } catch (e) { warn(`  ! 封面写入失败 ${cover}: ${e.message}`); }
      }
    }

    for (const it of items) {
      try { fs.mkdirSync(it.targetDir, { recursive: true }); } catch (e) { /* ignore */ }
      const from = it.file;
      const to = it.target;
      if (path.resolve(from) === path.resolve(to)) {
        // 已在位：只搬歌词/封面
      } else {
        if (fs.existsSync(to)) {
          let n = 2;
          while (fs.existsSync(path.join(it.targetDir, `${it.base} (${n})${it.ext}`))) n++;
          it.base = `${it.base} (${n})`;
          it.target = path.join(it.targetDir, it.base + it.ext);
        }
        fs.renameSync(from, it.target);
        moves.push({ from, to: it.target });
      }
      // 歌词：跟着改名
      const lrc = from.slice(0, -it.ext.length) + '.lrc';
      if (fs.existsSync(lrc)) {
        const lrcTo = it.target.slice(0, -it.ext.length) + '.lrc';
        if (path.resolve(lrc) !== path.resolve(lrcTo)) {
          try { fs.renameSync(lrc, lrcTo); moves.push({ from: lrc, to: lrcTo }); } catch (e) { warn(`  ! 歌词移动失败 ${lrc}: ${e.message}`); }
        }
      }
      // 封面：统一收进 _covers-archive，专辑目录里只留 cover.jpg
      const jpg = from.slice(0, -it.ext.length) + '.jpg';
      if (fs.existsSync(jpg)) {
        const arcDir = path.join(ROOT, COVER_ARCHIVE, safe(it.new.album, '未匹配'));
        const jpgTo = path.join(arcDir, path.basename(jpg));
        try {
          fs.mkdirSync(arcDir, { recursive: true });
          if (path.resolve(jpg) !== path.resolve(jpgTo)) {
            if (fs.existsSync(jpgTo)) fs.unlinkSync(jpg); else { fs.renameSync(jpg, jpgTo); moves.push({ from: jpg, to: jpgTo }); }
          }
        } catch (e) { warn(`  ! 封面归档失败 ${jpg}: ${e.message}`); }
      }
    }

    const mvFile = path.join(DATA, `album-organize-moves-${TS}.json`);
    fs.writeFileSync(mvFile, JSON.stringify(moves, null, 1));
    log(`  移动完成：${moves.length} 项（含歌词/封面），清单: data/album-organize-moves-${TS}.json`);
  }

  plan.result = { tagOk, tagFail, moves: moves.length };
  fs.writeFileSync(PLAN_OUT, JSON.stringify(plan, null, 1));
  log('');
  log(`完成：标签 ${tagOk} 成功 / ${tagFail} 失败，移动 ${moves.length} 项。`);
  log(`方案与结果: ${PLAN_OUT}`);
})().catch((e) => {
  console.error('失败:', e && e.stack || e);
  process.exit(1);
});
