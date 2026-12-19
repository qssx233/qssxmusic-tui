'use strict';
/**
 * 音乐库管理工具（lib/library-tools.js）
 *
 * 三件事（ops / WebUI / CLI 共用，全部基于 data/library.json 与下载目录里的真实文件）：
 *   1. 重复文件检测：先按文件大小分桶，同大小的再算 sha1 → 内容完全相同的算重复组
 *   2. 批量重命名：按文件名模板（默认 config.filenameTemplate）出方案 / 执行，
 *      连带改名同名 .lrc 与动态封面 sidecar（.cover.mp4 / .cover.apple.mp4 / .cover.spotify.mp4），
 *      并同步更新音乐库记录（rel / lrcRel / dynRel）；只改文件名，不跨目录移动
 *   3. 歌单导出：把音乐库（或选中的歌）导出成 M3U8（#EXTM3U 扩展 M3U）或 PLS，
 *      路径写成相对歌单文件的相对路径，放哪台机器都能直接播
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./store');
const logger = require('./logger').child('library');

const AUDIO_RE = /\.(mp3|flac|m4a|wav|ogg|aac|ape|wv|opus|aiff?|alac|dsf|dff)$/i;

function rootDir() {
  return path.resolve(config.load().downloadDir);
}

function relToSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

/** 把歌曲字段套进文件名模板；清掉 Windows 非法字符，去掉尾部点/空格 */
function renderName(template, song, index) {
  let out = String(template || '{artist} - {title}');
  const vars = {
    index: String(index + 1).padStart(2, '0'),
    title: song.name || '',
    artist: song.artist || '',
    album: song.album || '',
    id: song.id != null ? String(song.id) : '',
  };
  out = out.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  out = out.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
  out = out.replace(/[. ]+$/g, '');
  return out.slice(0, 150) || 'untitled';
}

// ======================= 1. 重复文件检测 =======================

function sha1File(abs) {
  const h = crypto.createHash('sha1');
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    // eslint-disable-next-line no-cond-assign
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/**
 * 找重复文件（按大小 + SHA-1 判定内容完全相同）。
 * @param {{dir?:string}} [opts] dir 可额外扫描一个不在音乐库里的目录（默认只扫音乐库里还在盘上的文件）
 * @returns {{scanned:number, hashed:number, groups:Array, groupCount:number, wastedBytes:number, wastedMB:number, ms:number}}
 */
function findDuplicates(opts = {}) {
  const t0 = Date.now();
  const root = rootDir();
  const items = store.list().filter((it) => it && it.rel && !it.external);
  const bySize = new Map();
  let scanned = 0;
  for (const it of items) {
    const abs = store.absOf(it.rel);
    if (!abs) continue;
    let st;
    try { st = fs.statSync(abs); if (!st.isFile()) continue; } catch (e) { continue; }
    scanned++;
    if (!bySize.has(st.size)) bySize.set(st.size, []);
    bySize.get(st.size).push({ it, abs, size: st.size });
  }
  // 可选：额外扫描一个目录里所有音频（含未入库文件）
  const extraDir = opts.dir ? path.resolve(String(opts.dir)) : '';
  if (extraDir) {
    const walk = (d) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const ent of ents) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) { walk(full); continue; }
        if (!AUDIO_RE.test(ent.name)) continue;
        let st;
        try { st = fs.statSync(full); } catch (e) { continue; }
        const rel = relToSlash(path.relative(root, full));
        if (items.some((it) => it.rel === rel)) continue;   // 库里已有，跳过
        scanned++;
        if (!bySize.has(st.size)) bySize.set(st.size, []);
        bySize.get(st.size).push({ it: { id: `extra:${rel}`, name: ent.name, rel, artist: '', album: '' }, abs: full, size: st.size });
      }
    };
    if (fs.existsSync(extraDir)) walk(extraDir);
  }
  const groups = [];
  let hashed = 0;
  for (const [size, list] of bySize) {
    if (list.length < 2) continue;
    const byHash = new Map();
    for (const entry of list) {
      let sha1 = '';
      try { sha1 = sha1File(entry.abs); hashed++; } catch (e) { continue; }
      if (!byHash.has(sha1)) byHash.set(sha1, []);
      byHash.get(sha1).push({
        id: entry.it.id, name: entry.it.name || '', artist: entry.it.artist || '', album: entry.it.album || '',
        rel: relToSlash(path.relative(root, entry.abs)), quality: entry.it.quality || '', at: entry.it.at || 0,
      });
    }
    for (const [sha1, files] of byHash) {
      if (files.length < 2) continue;
      groups.push({ size, sizeMB: Math.round((size / 1048576) * 100) / 100, sha1, count: files.length, files });
    }
  }
  groups.sort((a, b) => (b.count - 1) * b.size - (a.count - 1) * a.size);
  const wastedBytes = groups.reduce((n, g) => n + (g.count - 1) * g.size, 0);
  return {
    scanned, hashed, groups, groupCount: groups.length, wastedBytes,
    wastedMB: Math.round((wastedBytes / 1048576) * 100) / 100, ms: Date.now() - t0,
  };
}

// ======================= 2. 批量重命名 =======================

/**
 * 生成重命名方案（不落盘）。
 * @param {{template?:string, ids?:string[]}} [opts]
 */
function planRename(opts = {}) {
  const tpl = String(opts.template || config.load().filenameTemplate || '{artist} - {title}').trim();
  const root = rootDir();
  const wanted = Array.isArray(opts.ids) && opts.ids.length ? new Set(opts.ids.map(String)) : null;
  const all = store.list().filter((it) => it && it.rel && !it.external);
  const picked = wanted ? all.filter((it) => wanted.has(String(it.id))) : all;
  const targets = new Map();   // lower(targetRel) → id
  const items = [];
  picked.forEach((it, i) => {
    const abs = store.absOf(it.rel);
    const oldRel = relToSlash(it.rel);
    const ext = path.extname(oldRel) || '';
    const dirRel = path.posix.dirname(oldRel);
    const newBase = renderName(tpl, it, i);
    const newRel = (dirRel && dirRel !== '.' ? `${dirRel}/` : '') + newBase + ext;
    let status = 'ok';
    let reason = '';
    let absExists = false;
    try { absExists = !!abs && fs.statSync(abs).isFile(); } catch (e) { absExists = false; }
    if (!absExists) { status = 'missing'; reason = '文件不在磁盘上'; }
    else if (newRel === oldRel) { status = 'unchanged'; reason = '文件名已符合模板'; }
    else {
      const key = newRel.toLowerCase();
      if (targets.has(key)) { status = 'conflict'; reason = `与 ${targets.get(key)} 的目标文件名相同`; }
      else {
        const newAbs = path.join(root, newRel);
        if (fs.existsSync(newAbs) && newAbs.toLowerCase() !== path.join(root, oldRel).toLowerCase()) {
          status = 'conflict'; reason = '目标文件已存在';
        }
      }
    }
    if (status === 'ok') targets.set(newRel.toLowerCase(), String(it.id));
    items.push({
      id: String(it.id), name: it.name || '', artist: it.artist || '',
      from: oldRel, to: newRel, status, reason,
    });
  });
  const count = (s) => items.filter((x) => x.status === s).length;
  return {
    template: tpl, total: items.length, ok: count('ok'), unchanged: count('unchanged'),
    conflict: count('conflict'), missing: count('missing'), items,
  };
}

/**
 * 执行批量重命名（apply=true）。连同 .lrc 与动态封面 sidecar 一起改名，并更新音乐库记录。
 * @param {{template?:string, ids?:string[], apply?:boolean}} [opts]
 */
function renameLibrary(opts = {}) {
  const plan = planRename(opts);
  if (!opts.apply) return { ...plan, applied: false, renamed: 0, details: [] };
  const root = rootDir();
  const details = [];
  let renamed = 0;
  for (const it of plan.items) {
    if (it.status !== 'ok') continue;
    const oldAbs = path.join(root, it.from);
    const newAbs = path.join(root, it.to);
    const oldStem = oldAbs.replace(/\.[^.\\/]+$/, '');
    const newStem = newAbs.replace(/\.[^.\\/]+$/, '');
    try {
      if (fs.existsSync(newAbs)) { it.status = 'conflict'; it.reason = '目标文件已存在'; continue; }
      fs.renameSync(oldAbs, newAbs);
      const moved = [path.basename(it.to)];
      // 同名歌词
      const rec = store.find(it.id);
      let newLrcRel = rec && rec.lrcRel ? relToSlash(rec.lrcRel) : '';
      if (newLrcRel) {
        const lrcAbs = store.absOf(newLrcRel) || path.join(root, newLrcRel);
        if (fs.existsSync(lrcAbs)) {
          const nl = `${newStem}.lrc`;
          try { fs.renameSync(lrcAbs, nl); newLrcRel = relToSlash(path.relative(root, nl)) + ''; moved.push(path.basename(nl)); } catch (e) { /* 歌词改名失败不影响音频 */ }
        }
      } else {
        const autoLrc = `${oldStem}.lrc`;
        if (fs.existsSync(autoLrc)) {
          try { fs.renameSync(autoLrc, `${newStem}.lrc`); moved.push(path.basename(newStem) + '.lrc'); } catch (e) { /* ignore */ }
        }
      }
      // 动态封面 sidecar：<同名>.cover.mp4 / .cover.apple.mp4 / .cover.spotify.mp4
      for (const suffix of ['.cover.mp4', '.cover.apple.mp4', '.cover.spotify.mp4']) {
        if (fs.existsSync(oldStem + suffix)) {
          try { fs.renameSync(oldStem + suffix, newStem + suffix); moved.push(path.basename(newStem) + suffix); } catch (e) { /* ignore */ }
        }
      }
      const patch = { rel: it.to };
      if (newLrcRel) patch.lrcRel = newLrcRel;
      const oldDyn = rec && rec.dynRel ? relToSlash(rec.dynRel) : '';
      if (oldDyn) {
        const oldDynStem = oldDyn.replace(/\.[^.\\/]+$/, '');
        const oldRelStem = it.from.replace(/\.[^.\\/]+$/, '');
        if (oldDynStem === oldRelStem || oldDynStem.startsWith(oldRelStem + '.')) {
          patch.dynRel = it.to.replace(/\.[^.\\/]+$/, '') + oldDynStem.slice(oldRelStem.length) + path.posix.extname(oldDyn);
        }
      } else if (fs.existsSync(newStem + '.cover.mp4')) {
        patch.dynRel = it.to.replace(/\.[^.\\/]+$/, '') + '.cover.mp4';
      }
      store.patch(it.id, patch);
      renamed++;
      details.push({ id: it.id, from: it.from, to: it.to, moved });
    } catch (e) {
      it.status = 'error';
      it.reason = e.message || String(e);
      details.push({ id: it.id, from: it.from, to: it.to, error: it.reason });
    }
  }
  if (renamed) {
    store.flush();
    logger.info(`音乐库批量重命名：${renamed} 首（模板 ${plan.template}）`);
  }
  return { ...plan, applied: true, renamed, details };
}

// ======================= 3. 歌单导出（M3U / PLS） =======================

function playlistTracks(ids) {
  const wanted = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
  return store.list()
    .filter((it) => it && it.rel && (!wanted || wanted.has(String(it.id))))
    .filter((it) => store.fileExists(it.rel))
    .map((it) => {
      const abs = store.absOf(it.rel);
      let bytes = it.size || 0;
      let mtime = it.at || 0;
      try { const st = fs.statSync(abs); bytes = st.size; mtime = st.mtimeMs; } catch (e) { /* ignore */ }
      return {
        id: String(it.id), name: it.name || path.basename(it.rel), artist: it.artist || '',
        album: it.album || '', rel: relToSlash(it.rel), abs, bytes, mtime,
        durationSec: Math.round((Number(it.duration) || 0) / 1000),
      };
    });
}

function buildM3U(tracks, playlistAbs) {
  const dir = path.dirname(playlistAbs);
  const lines = ['#EXTM3U'];
  for (const t of tracks) {
    const p = relToSlash(path.relative(dir, t.abs));
    const title = t.artist ? `${t.artist} - ${t.name}` : t.name;
    lines.push(`#EXTINF:${t.durationSec > 0 ? t.durationSec : -1},${title.replace(/[\r\n]/g, ' ')}`);
    lines.push(p);
  }
  return `${lines.join('\r\n')}\r\n`;
}

function buildPLS(tracks, playlistAbs) {
  const dir = path.dirname(playlistAbs);
  const lines = ['[playlist]'];
  tracks.forEach((t, i) => {
    const n = i + 1;
    lines.push(`File${n}=${relToSlash(path.relative(dir, t.abs))}`);
    lines.push(`Title${n}=${(t.artist ? `${t.artist} - ${t.name}` : t.name).replace(/[\r\n]/g, ' ')}`);
    lines.push(`Length${n}=${t.durationSec > 0 ? t.durationSec : -1}`);
  });
  lines.push(`NumberOfEntries=${tracks.length}`);
  lines.push('Version=2');
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * 导出歌单到下载目录下的 _playlists/<name>.<ext>（也可用 out 指定，必须落在下载目录内）。
 * @param {{format?:'m3u'|'pls', name?:string, ids?:string[], out?:string}} [opts]
 */
function exportPlaylist(opts = {}) {
  const format = String(opts.format || 'm3u').toLowerCase() === 'pls' ? 'pls' : 'm3u';
  const root = rootDir();
  const tracks = playlistTracks(opts.ids);
  if (!tracks.length) throw Object.assign(new Error('没有可导出的歌曲（音乐库为空，或选中的文件都不在磁盘上）'), { code: 'EINVAL' });
  let abs;
  if (opts.out) {
    const raw = String(opts.out);
    abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root, raw);
  } else {
    const base = String(opts.name || `歌单-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)}`)
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 80) || 'playlist';
    const dir = path.join(root, '_playlists');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    abs = path.join(dir, `${base}.${format}`);
  }
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw Object.assign(new Error('歌单只能导出到下载目录内'), { code: 'EINVAL' });
  }
  const extOk = format === 'pls' ? /\.pls$/i.test(abs) : /\.(m3u8?|m3u)$/i.test(abs);
  if (!extOk) abs += `.${format}`;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const text = format === 'pls' ? buildPLS(tracks, abs) : buildM3U(tracks, abs);
  const tmp = `${abs}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, abs);
  const relOut = relToSlash(path.relative(root, abs));
  logger.info(`歌单已导出（${format.toUpperCase()}）：${tracks.length} 首 → ${relOut}`);
  return {
    ok: true, format, count: tracks.length, path: abs, rel: relOut, bytes: Buffer.byteLength(text, 'utf8'),
    tracks: tracks.map((t) => ({ id: t.id, name: t.name, artist: t.artist, rel: t.rel })),
  };
}

function listPlaylists() {
  const root = rootDir();
  const dir = path.join(root, '_playlists');
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => /\.(m3u8?|pls)$/i.test(f)); } catch (e) { return []; }
  return names.map((f) => {
    let size = 0; let mtime = 0;
    try { const st = fs.statSync(path.join(dir, f)); size = st.size; mtime = st.mtimeMs; } catch (e) { /* ignore */ }
    return { name: f, rel: relToSlash(path.relative(root, path.join(dir, f))), format: /\.pls$/i.test(f) ? 'pls' : 'm3u', size, mtime };
  }).sort((a, b) => b.mtime - a.mtime);
}

module.exports = {
  renderName, findDuplicates, planRename, renameLibrary,
  playlistTracks, buildM3U, buildPLS, exportPlaylist, listPlaylists,
};
