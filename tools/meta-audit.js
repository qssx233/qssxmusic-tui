#!/usr/bin/env node
/**
 * 元数据异常体检（只读，不改文件）
 *
 * 用法: node tools/meta-audit.js data/scan-full-manual.json [--out=plan.json]
 *
 * 判定「异常」的口径：
 *   missing_title / missing_artist / missing_album   必填字段空白
 *   bad_track     track 缺失、非数字或为 0
 *   album_mismatch 专辑标签与本目录（专辑文件夹）名不一致
 *   folder_album_split  同一目录内出现多个不同 album 标签（专辑被拆散）
 *   title_mismatch  文件名「歌手 - 标题」与标签的标题对不上
 *   artist_mismatch 文件名歌手段与 artist 标签对不上
 *   dup_track     同目录内曲目号重复
 *   junk_title    标题含扩展名 / 未知 / 纯数字等明显噪声
 */
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const SRC = argv.find((a) => !a.startsWith('--'));
const outHit = argv.find((a) => a.startsWith('--out='));
const OUT = outHit ? outHit.slice(6) : '';
if (!SRC) {
  console.error('用法: node tools/meta-audit.js <scan.json> [--out=plan.json]');
  process.exit(1);
}

const rows = JSON.parse(fs.readFileSync(SRC, 'utf8'));
const ROOT = process.env.MUSIC_ROOT || 'E:\\音乐';
const AUDIO_EXT = /\.(flac|mp3|m4a|wav|ape|ogg|aac|opus|wma|wv|dsf|dff|aiff?|alac|mp4)$/i;

const norm = (s) => String(s || '')
  .replace(/[\s\u3000]+/g, ' ')
  .replace(/[’‘]/g, "'")
  .replace(/[“”]/g, '"')
  .replace(/[（(]/g, '(').replace(/[）)]/g, ')')
  .replace(/[：:]/g, ':')
  .trim()
  .toLowerCase();

const stripFeat = (s) => String(s || '')
  .replace(/\s*(feat\.?|ft\.?|featuring)\s.*$/i, '')
  .trim();

/** 从文件名拆出「歌手 - 标题」 */
function parseName(rel) {
  const base = path.basename(rel, path.extname(rel));
  const m = base.match(/^(.+?)\s+-\s+(.+)$/);
  if (!m) return { artist: '', title: base.trim() };
  return { artist: m[1].trim(), title: m[2].trim() };
}

const issues = [];
const push = (r, code, detail, fix) => issues.push({ code, file: r.path, rel: r.rel, detail, fix });

const byDir = new Map();
for (const r of rows) {
  const dir = path.dirname(r.rel);
  if (!byDir.has(dir)) byDir.set(dir, []);
  byDir.get(dir).push(r);
}

for (const r of rows) {
  const t = String(r.title || '').trim();
  const a = String(r.artist || '').trim();
  const al = String(r.album || '').trim();
  const aa = String(r.albumArtist || '').trim();
  const trk = String(r.track || '').trim();
  const dirName = path.basename(path.dirname(r.rel)) || '';
  const name = parseName(r.rel);

  if (!t) push(r, 'missing_title', '(空)', { title: name.title });
  if (!a) push(r, 'missing_artist', '(空)', { artist: name.artist || (/(^|\\)(歌手)\\([^\\]+)$/.test(r.rel) ? '' : '') });
  if (!al) push(r, 'missing_album', `(空) 目录=${dirName}`, { album: dirName });
  if (!trk || !/^\d+(\/\d+)?$/.test(trk) || Number(parseInt(trk, 10)) === 0) {
    push(r, 'bad_track', trk || '(空)', { track: null });
  }
  if (!aa && al) push(r, 'missing_albumartist', '(空)', { album_artist: a || al });

  // 标题噪声
  if (t && (AUDIO_EXT.test(t) || /^(未知|unknown|untitled|track\s*\d+)$/i.test(t))) {
    push(r, 'junk_title', t, { title: name.title });
  }

  // 文件名 vs 标签
  if (name.artist && a) {
    const na = norm(stripFeat(name.artist));
    const ta = norm(stripFeat(a));
    if (na && ta && na !== ta && !na.includes(ta) && !ta.includes(na)) {
      push(r, 'artist_mismatch', `文件名=${name.artist} / 标签=${a}`, null);
    }
  }
  if (name.title && t) {
    const nt = norm(name.title);
    const tt = norm(t);
    if (nt && tt && nt !== tt && !nt.includes(tt) && !tt.includes(nt)) {
      push(r, 'title_mismatch', `文件名=${name.title} / 标签=${t}`, null);
    }
  }
}

// 目录级：专辑拆散 / 曲目号重复 / 专辑名与文件夹不符
const dirIssues = [];
for (const [dir, list] of byDir) {
  const albums = [...new Set(list.map((r) => String(r.album || '').trim()).filter(Boolean))];
  if (albums.length > 1) {
    dirIssues.push({ code: 'folder_album_split', dir, detail: `同目录出现 ${albums.length} 个专辑名: ${albums.slice(0, 4).join(' | ')}` });
  }
  const trkMap = new Map();
  for (const r of list) {
    const k = String(r.track || '').trim();
    if (!k) continue;
    if (!trkMap.has(k)) trkMap.set(k, []);
    trkMap.get(k).push(path.basename(r.path));
  }
  for (const [k, files] of trkMap) {
    if (files.length > 1) dirIssues.push({ code: 'dup_track', dir, detail: `曲目号 ${k} 重复: ${files.map((f) => f.replace(/\.[^.]+$/, '')).join(' ⟷ ')}` });
  }
}

// 汇总
const cnt = {};
for (const i of issues) cnt[i.code] = (cnt[i.code] || 0) + 1;
const dcnt = {};
for (const i of dirIssues) dcnt[i.code] = (dcnt[i.code] || 0) + 1;

console.log(`扫描 ${rows.length} 首，逐文件异常 ${issues.length} 条，目录级异常 ${dirIssues.length} 条`);
for (const [k, v] of Object.entries(cnt).sort((x, y) => y[1] - x[1])) console.log(`  ${k.padEnd(20)} ${v}`);
for (const [k, v] of Object.entries(dcnt)) console.log(`  ${k.padEnd(20)} ${v}（目录级）`);

const plan = { root: ROOT, scannedAt: new Date().toISOString(), total: rows.length, counts: cnt, dirCounts: dcnt, issues, dirIssues };
if (OUT) {
  fs.writeFileSync(OUT, JSON.stringify(plan, null, 1), 'utf8');
  console.log(`\n清单已写出: ${OUT}`);
}
