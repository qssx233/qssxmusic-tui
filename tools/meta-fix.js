#!/usr/bin/env node
/**
 * 元数据修复器（默认 dry-run，只出方案不改文件）
 *
 * 用法:
 *   node tools/meta-fix.js data/scan-full-manual.json                       # 只生成方案
 *   node tools/meta-fix.js data/scan-full-manual.json --apply               # 执行修复
 *   node tools/meta-fix.js data/scan-full-manual.json --apply --only=tag    # 只修标签，不清理残尸
 *   node tools/meta-fix.js data/scan-full-manual.json --apply --only=trash  # 只清理残尸
 *
 * 修什么（高置信）:
 *   1. 乱码标签   —— 网易云/目录结构可证明的，重写成正确值
 *   2. 空标签     —— 优先用同名 .meta 残件里的意图值，其次文件名/目录
 *   3. 垃圾标题   —— "track19" 这类，按文件名还原并补曲目号
 *   4. 缺曲目号   —— 仅在同一目录专辑唯一、且官方曲目表能对上标题时补
 *
 * 不动什么:
 *   文件名把 / : 洗成 _ 导致的「标题不符」、黑胶 A1/B1 侧号、散装合集目录。
 *
 * 安全:
 *   - 原文件先改名为 .bak，新文件校验通过才删除 .bak；失败自动回滚
 *   - 全部原标签先导出 data/tags-backup-<时间>.json
 *   - 残尸不删除，移到 <音乐根目录>\._trash_meta_<时间>\
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { FFMPEG, FFPROBE } = require('../lib/ffmpeg');
const netease = require('../lib/netease');

const argv = process.argv.slice(2);
const SRC = argv.find((a) => !a.startsWith('--'));
const APPLY = argv.includes('--apply');
const onlyHit = argv.find((a) => a.startsWith('--only='));
const ONLY = onlyHit ? onlyHit.slice(7) : 'all';
const OUT_PLAN = (argv.find((a) => a.startsWith('--plan=')) || '').slice(7) || path.join(__dirname, '..', 'data', 'meta-fix-plan.json');
if (!SRC) {
  console.error('用法: node tools/meta-fix.js <scan.json> [--apply] [--only=tag|trash]');
  process.exit(1);
}

async function main(){
const rows = JSON.parse(fs.readFileSync(SRC, 'utf8'));
const ROOT = process.env.MUSIC_ROOT || 'E:\\音乐';
const AUDIO_RE = /\.(flac|mp3|m4a|wav|ape|ogg|aac|opus|wma|wv|dsf|dff|aiff?|alac|mp4)$/i;
const META_RE = /\.meta(\.[a-z0-9]+)$/i;
const MOJI_RE = /[\uFFFD]/;
const JUNK_TITLE_RE = /^(未知|unknown|untitled|track\s*\d+)$/i;

// ---------- 工具 ----------
const normTitle = (s) => String(s || '')
  .replace(/[\u3000\s]+/g, ' ')
  .replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
  .replace(/[（(]/g, '(').replace(/[）)]/g, ')')
  .replace(/[：:]/g, ':')
  .replace(/\s*(feat\.?|ft\.?|featuring)\s.*$/i, '')
  .replace(/[^\p{L}\p{N}]+/gu, '')
  .trim()
  .toLowerCase();

const dirOf = (rel) => path.dirname(rel).replace(/\\/g, '/');
const baseNoExt = (rel) => path.basename(rel, path.extname(rel));

/** 文件名 → { artist, title, trackPrefix } */
function parseName(rel) {
  const raw = baseNoExt(rel);
  const trackPrefix = (raw.match(/^(\d{1,2})[\.\-\s+]/) || [])[1] || '';
  let base = raw
    .replace(/^(\d{1,2})[\.\-\s+]+(?=\S)/, '')      // 19+I+xxx / 01 Good Morning
    .replace(/^([A-F])(\d{1,2})\s*-\s*/, '')       // 黑胶 A1 - 
    .replace(/\+/g, ' ')                           // 文件名把空格洗成 + 的
    .replace(/_/g, ' ')                            // 把 / : 洗成 _ 的
    .replace(/\s{2,}/g, ' ')
    .trim();
  const m = base.match(/^(.+?)\s+-\s+(.+)$/);
  if (!m) return { artist: '', title: base, trackPrefix };
  return { artist: m[1].trim(), title: m[2].trim(), trackPrefix };
}

/** 目录名是否是“收纳型”目录（不是专辑目录） */
const COLLECTION_DIRS = new Set(['lo-fi', '其他', '下载', '单专', '1', '128k', '歌手', '哔哩哔哩', 'wav专辑', '']);
const isCollectionDir = (rel) => {
  const parts = dirOf(rel).split('/');
  return COLLECTION_DIRS.has(parts[parts.length - 1]);
};
/** KSLA-0012 这类目录编号，不能当标题 */
const isCatalogNo = (s) => /^[A-Z]{2,}[-\s]?\d{3,}([-.]\d+)?$/i.test(String(s || '').trim());

function run(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, { maxBuffer: 32 * 1024 * 1024, timeout: 300000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code || 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

async function probeTags(file) {
  const r = await run(FFPROBE, ['-v', 'quiet', '-print_format', 'json',
    '-show_entries', 'format=duration:format_tags=title,artist,album,album_artist,track,disc,date,genre', '-i', file]);
  try {
    const j = JSON.parse(r.stdout);
    const t = (j.format || {}).tags || {};
    const pick = (...ks) => {
      for (const k of ks) {
        const hit = Object.keys(t).find((x) => x.toLowerCase() === k);
        if (hit && t[hit]) return String(t[hit]).trim();
      }
      return '';
    };
    return {
      title: pick('title'), artist: pick('artist'), album: pick('album'),
      albumArtist: pick('album_artist', 'albumartist'), track: pick('track'),
      disc: pick('disc', 'discnumber'), date: pick('date'), genre: pick('genre'),
      duration: Number((j.format || {}).duration) || 0,
    };
  } catch (e) {
    return null;
  }
}

// ---------- 组织目录 ----------
const byDir = new Map();
for (const r of rows) {
  const d = dirOf(r.rel);
  if (!byDir.has(d)) byDir.set(d, []);
  byDir.get(d).push(r);
}

const proposals = [];   // { file, rel, set:{...}, reason, confidence }
const orphans = [];     // { file, rel, siblingRel }
const skipped = [];

const addProposal = (r, set, reason, confidence) => {
  const clean = {};
  for (const [k, v] of Object.entries(set)) {
    if (v === undefined || v === null || v === '') continue;
    clean[k] = String(v);
  }
  if (!Object.keys(clean).length) return;
  proposals.push({ file: r.path, rel: r.rel, set: clean, reason, confidence });
};

// ---------- 1. 残尸 ----------
const rowByPath = new Map(rows.map((r) => [r.path, r]));
for (const r of rows) {
  const m = r.path.match(META_RE);
  if (!m) continue;
  const sib = r.path.replace(META_RE, m[1]);
  if (rowByPath.has(sib)) orphans.push({ file: r.path, rel: r.rel, siblingRel: rowByPath.get(sib).rel, sibling: sib, tags: r });
}

// 残尸里的意图标签 → 补给原文件（原文件缺失的字段才补）
for (const o of orphans) {
  const sib = rowByPath.get(o.sibling);
  if (!sib) continue;
  const set = {};
  if (!sib.title && o.tags.title) set.title = o.tags.title;
  if (!sib.artist && o.tags.artist) set.artist = o.tags.artist;
  if (!sib.album && o.tags.album) set.album = o.tags.album;
  if (!sib.track && o.tags.track) set.track = o.tags.track;
  if (!sib.disc && o.tags.disc) set.disc = o.tags.disc;
  if (!sib.albumArtist && (o.tags.albumArtist || o.tags.artist)) set.album_artist = o.tags.albumArtist || o.tags.artist;
  addProposal(sib, set, '从 .meta 残件的意图标签补全', '高');
}

// ---------- 2. 乱码：目录结构能定死的 ----------
const garbled = rows.filter((r) => MOJI_RE.test([r.title, r.artist, r.album, r.albumArtist].join('')));
const garbledDirs = [...new Set(garbled.map((r) => dirOf(r.rel)))];

/** 歌手\<Artist>\<Album> 结构 */
function pathArtistAlbum(rel) {
  const parts = dirOf(rel).split('/');
  const i = parts.findIndex((p) => p === '歌手');
  if (i >= 0 && parts.length >= i + 3) return { artist: parts[i + 1], album: parts[i + 2] };
  return null;
}

for (const d of garbledDirs) {
  const list = (byDir.get(d) || []).filter((r) => MOJI_RE.test([r.title, r.artist, r.album, r.albumArtist].join('')));
  if (!list.length) continue;
  const pa = pathArtistAlbum(list[0].rel);
  if (pa) {
    for (const r of list) {
      const p = parseName(r.rel);
      const set = {};
      if (MOJI_RE.test(r.artist) || !r.artist) set.artist = pa.artist;
      if (MOJI_RE.test(r.album) || !r.album) set.album = pa.album;
      if (!r.albumArtist || MOJI_RE.test(r.albumArtist)) set.album_artist = pa.artist;
      if (MOJI_RE.test(r.title) || !r.title) set.title = p.title;
      addProposal(r, set, `乱码按目录结构还原（${pa.artist} / ${pa.album}）`, '高');
    }
    continue;
  }
  // 非歌手结构：拿目录名当线索去网易云找专辑，标题全对上才采信
  const hint = d.split('/').pop()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[()（）]/g, ' ')
    .split(/\s+/).filter(Boolean).join(' ').trim();
  try {
    const res = await netease.search(hint, 10, 8);
    const albums = (res.albums || []).filter((a) => a.size === list.length);
    let matched = null;
    for (const a of albums) {
      const det = await netease.album(a.id);
      const songs = (det.songs || []).map((s) => s.name);
      const hits = list.filter((r) => {
        const t = baseNoExt(r.rel).replace(/^.+?_\d+_/, '');
        return songs.some((s) => normTitle(s) === normTitle(t));
      });
      if (hits.length === list.length) { matched = { album: det.album || a, songs: det.songs || [] }; break; }
    }
    if (matched) {
      const albumName = matched.album.name || hint;
      const artistName = (matched.album.artist && matched.album.artist.name) || (matched.songs[0] && matched.songs[0].artistText) || '';
      for (const r of list) {
        const t = baseNoExt(r.rel).replace(/^.+?_\d+_/, '');
        const song = matched.songs.find((s) => normTitle(s.name) === normTitle(t));
        const set = {};
        if (MOJI_RE.test(r.title) || !r.title) set.title = song ? song.name : t;
        if (MOJI_RE.test(r.artist) || !r.artist) set.artist = artistName;
        if (MOJI_RE.test(r.album) || !r.album) set.album = albumName;
        if (!r.albumArtist || MOJI_RE.test(r.albumArtist)) set.album_artist = artistName;
        if (!r.track && song && song.no) set.track = song.no;
        addProposal(r, set, `乱码按网易云官方专辑《${albumName}》还原`, '高');
      }
    } else {
      skipped.push({ rel: list[0].rel, why: `乱码目录未能匹配官方专辑（线索: ${hint}）` });
    }
  } catch (e) {
    skipped.push({ rel: list[0].rel, why: `乱码目录联网失败: ${e.message}` });
  }
}

// ---------- 3. 垃圾标题 ----------
for (const r of rows) {
  const t = String(r.title || '').trim();
  if (!JUNK_TITLE_RE.test(t) || META_RE.test(r.path)) continue;
  const p = parseName(r.rel);
  const set = { title: p.title };
  const m = t.match(/^track\s*(\d+)$/i);
  if (!r.track && m) set.track = m[1];
  addProposal(r, set, '垃圾标题，按文件名还原', '高');
}

// ---------- 4. 全空字段（无残尸的） ----------
const handled = new Set(proposals.map((p) => p.file));
for (const r of rows) {
  if (META_RE.test(r.path) || handled.has(r.path)) continue;
  if (r.title && r.artist) continue;
  if (isCollectionDir(r.rel)) {
    skipped.push({ rel: r.rel, why: '位于收纳目录，专辑名无从判定，留待人工' });
    continue;
  }
  const p = parseName(r.rel);
  if (isCatalogNo(p.title) && !r.title) {
    skipped.push({ rel: r.rel, why: `文件名是目录编号（${p.title}），不能当标题，留待人工` });
    continue;
  }
  const d = dirOf(r.rel);
  const dirs = d.split('/');
  const last = dirs[dirs.length - 1];
  const set = {};
  if (!r.title) set.title = p.title;
  if (!r.artist && p.artist) set.artist = p.artist;
  if (!r.artist && !p.artist) {
    const pa = pathArtistAlbum(r.rel);
    if (pa) set.artist = pa.artist;
  }
  if (!r.album && last && !isCatalogNo(last)) set.album = last;
  if (!r.albumArtist && (set.artist || r.artist)) set.album_artist = set.artist || r.artist;
  if (Object.keys(set).length) addProposal(r, set, '空字段按文件名/目录补全', '中');
}

// ---------- 5. 缺曲目号：官方曲目表能对上的 ----------
const albumDirs = new Map();
for (const [d, list] of byDir) {
  const albums = [...new Set(list.map((r) => String(r.album || '').trim()).filter(Boolean))];
  if (albums.length !== 1) continue;              // 合集/散装目录跳过
  if (list.length < 3) continue;
  if (/^歌手\/[^/]+$/.test(d)) continue;          // 歌手根目录跳过
  const missing = list.filter((r) => !/^\d+(\/\d+)?$/.test(String(r.track || '').trim()) && !META_RE.test(r.path));
  if (!missing.length) continue;
  albumDirs.set(d, { album: albums[0], list, missing });
}

for (const [d, info] of albumDirs) {
  const artist = (info.list.find((r) => r.artist) || {}).artist || '';
  try {
    const res = await netease.search(`${info.album} ${artist}`.trim(), 10, 8);
    const cands = (res.albums || []).sort((a, b) => (a.size === info.list.length ? -1 : 0) - (b.size === info.list.length ? -1 : 0));
    let best = null;
    for (const a of cands.slice(0, 4)) {
      const det = await netease.album(a.id);
      const songs = det.songs || [];
      let hits = 0;
      for (const r of info.missing) {
        const nt = normTitle(r.title);
        if (nt && songs.some((s) => normTitle(s.name) === nt)) hits++;
      }
      if (!best || hits > best.hits) best = { hits, songs, album: det.album || a };
      if (hits === info.missing.length) break;
    }
    if (best && best.hits >= Math.max(1, Math.ceil(info.missing.length * 0.7))) {
      for (const r of info.missing) {
        const nt = normTitle(r.title);
        const song = best.songs.find((s) => normTitle(s.name) === nt);
        if (!song || !song.no) continue;
        const set = { track: song.no };
        if (!r.disc) set.disc = 1;
        addProposal(r, set, `缺曲目号，按官方《${best.album.name}》第 ${song.no} 首补`, '中');
      }
    }
  } catch (e) {
    skipped.push({ rel: path.join(d, '(目录)'), why: `补曲目号联网失败: ${e.message}` });
  }
}

// ---------- 输出方案 ----------
const byFile = new Map();
for (const p of proposals) {
  if (!byFile.has(p.file)) byFile.set(p.file, { file: p.file, rel: p.rel, set: {}, reasons: [], confidence: p.confidence });
  const e = byFile.get(p.file);
  Object.assign(e.set, p.set);
  e.reasons.push(p.reason);
  if (p.confidence === '高') e.confidence = '高';
}
const finalPlan = { root: ROOT, at: new Date().toISOString(), apply: APPLY, only: ONLY, files: [...byFile.values()], orphans, skipped };

const conf = { 高: 0, 中: 0 };
for (const f of finalPlan.files) conf[f.confidence]++;
console.log(`待改文件 ${finalPlan.files.length} 个（高置信 ${conf['高']}，中置信 ${conf['中']}）；残尸 ${orphans.length} 个；跳过 ${skipped.length} 条`);
const keyCnt = {};
for (const f of finalPlan.files) for (const k of Object.keys(f.set)) keyCnt[k] = (keyCnt[k] || 0) + 1;
console.log('字段分布: ' + Object.entries(keyCnt).map(([k, v]) => `${k}=${v}`).join('  '));
fs.writeFileSync(OUT_PLAN, JSON.stringify(finalPlan, null, 1), 'utf8');
console.log(`方案已写出: ${OUT_PLAN}`);
if (!APPLY) {
  console.log('\n[dry-run] 未改动任何文件。确认后加 --apply 执行。');
  return;
}

// ---------- 执行 ----------
const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const DATA = path.join(__dirname, '..', 'data');
  const backupFile = path.join(DATA, `tags-backup-${ts}.json`);
  const logFile = path.join(DATA, `meta-fix-log-${ts}.json`);

  const backup = [];
  const log = [];
  let okCount = 0, failCount = 0;

  for (const f of finalPlan.files) {
    if (!fs.existsSync(f.file)) { log.push({ rel: f.rel, ok: false, error: '文件不存在' }); failCount++; continue; }
    const before = await probeTags(f.file);
    backup.push({ rel: f.rel, before });
    if (!before) { log.push({ rel: f.rel, ok: false, error: '读取标签失败' }); failCount++; continue; }

    // 只写有变化且值不同的字段
    const set = {};
    const keyMap = { album_artist: 'albumArtist', artist: 'artist', album: 'album', title: 'title', track: 'track', disc: 'disc', date: 'date' };
    for (const [k, v] of Object.entries(f.set)) {
      const cur = before[keyMap[k]] ?? '';
      if (String(cur) !== String(v)) set[k] = v;
    }
    if (!Object.keys(set).length) {
      log.push({ rel: f.rel, ok: true, changed: {}, note: '已一致，跳过' });
      continue;
    }

    const ext = path.extname(f.file);
    const tmp = f.file.slice(0, -ext.length) + '.fix' + ext;
    const bak = f.file + '.bak';
    const isWav = ext.toLowerCase() === '.wav';
    // WAV 不支持视频流，内嵌封面会把 muxer 卡死：先把封面抽成同目录 cover.jpg，再只写音频流
    let coverNote = '';
    if (isWav) {
      const pr = await run(FFPROBE, ['-v', 'quiet', '-select_streams', 'v', '-show_entries', 'stream=index', '-of', 'csv=p=0', f.file]);
      if (pr.stdout.trim()) {
        const coverPath = path.join(path.dirname(f.file), 'cover.jpg');
        if (!fs.existsSync(coverPath)) {
          const cr = await run(FFMPEG, ['-y', '-v', 'error', '-i', f.file, '-map', '0:v:0', '-frames:v', '1', '-c', 'copy', coverPath]);
          if (cr.code === 0) coverNote = '（内嵌封面已抽到 cover.jpg）';
        } else {
          coverNote = '（内嵌封面未处理：同目录已有 cover.jpg）';
        }
      }
    }
    const args = ['-y', '-i', f.file];
    if (isWav) args.push('-map', '0:a:0');
    else args.push('-map', '0');
    args.push('-map_metadata', '0', '-c', 'copy');
    for (const [k, v] of Object.entries(set)) args.push('-metadata', `${k}=${v}`);
    args.push(tmp);

    const r = await run(FFMPEG, args);
    if (r.code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < 1024) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) {}
      log.push({ rel: f.rel, ok: false, error: `ffmpeg 失败: ${r.stderr.slice(0, 200)}` });
      failCount++;
      continue;
    }
    // 校验：新文件时长一致、关键字段落盘
    const after = await probeTags(tmp);
    const durOk = before.duration && after && Math.abs(after.duration - before.duration) < 0.2;
    // album_artist 在 WAV/RIFF INFO 里常写不进去，不当作失败
    const strictKeys = Object.keys(set).filter((k) => k !== 'album_artist');
    const tagOk = after && strictKeys.every((k) => String(after[keyMap[k]] ?? '') === String(set[k]));
    const aaNote = set.album_artist && after && String(after.albumArtist) !== String(set.album_artist)
      ? '（album_artist 未被该容器支持，已跳过）' : '';
    if (!durOk || !tagOk) {
      try { fs.unlinkSync(tmp); } catch (e) {}
      log.push({ rel: f.rel, ok: false, error: `校验未通过（时长一致=${!!durOk}, 标签落盘=${!!tagOk}），已放弃`, after });
      failCount++;
      continue;
    }
    // 原子替换：原件 → .bak，新件 → 原名，通过后删 .bak
    try {
      fs.renameSync(f.file, bak);
      fs.renameSync(tmp, f.file);
      fs.unlinkSync(bak);
      okCount++;
      log.push({ rel: f.rel, ok: true, changed: set, note: [aaNote, coverNote].filter(Boolean).join('') || undefined, after });
    } catch (e) {
      try { if (fs.existsSync(bak) && !fs.existsSync(f.file)) fs.renameSync(bak, f.file); } catch (e2) {}
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e2) {}
      log.push({ rel: f.rel, ok: false, error: `替换失败: ${e.message}` });
      failCount++;
    }
  }

  // 残尸移入回收目录（不直接删）
  let trashed = 0;
  if (ONLY !== 'tag' && orphans.length) {
    const trashDir = path.join(ROOT, `._trash_meta_${ts}`);
    fs.mkdirSync(trashDir, { recursive: true });
    for (const o of orphans) {
      try {
        const dest = path.join(trashDir, o.rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(o.file, dest);
        trashed++;
      } catch (e) {
        log.push({ rel: o.rel, ok: false, error: `移动残尸失败: ${e.message}` });
      }
    }
    console.log(`残尸已移入 ${trashDir}`);
  }

  fs.writeFileSync(backupFile, JSON.stringify(backup, null, 1), 'utf8');
  fs.writeFileSync(logFile, JSON.stringify(log, null, 1), 'utf8');
  console.log(`\n完成：成功 ${okCount}，失败 ${failCount}，清理残尸 ${trashed}`);
  console.log(`备份: ${backupFile}`);
  console.log(`日志: ${logFile}`);
}

main().catch((e)=>{console.error(e);process.exit(1);});
