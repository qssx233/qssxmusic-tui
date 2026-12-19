#!/usr/bin/env node
/**
 * LRC 与音频「能不能对上」的核对（只读）
 *
 * 用法:
 *   node tools/lrc-match.js "E:\音乐"                          # 结构/时间轴核对
 *   node tools/lrc-match.js "E:\音乐" --verify                 # 追加：联网比对官方歌词内容
 *   node tools/lrc-match.js "E:\音乐" --verify --limit=80      # 只验前 N 个可疑项（省时间）
 *
 * 判定：
 *   header_mismatch  [ti:]/[ar:] 与音频标签的标题/歌手对不上
 *   too_short        末句时间戳 < 音频时长 45%（多半只配了副歌/截断）
 *   overrun          末句时间戳 > 音频时长 +3%（歌词长于音频）
 *   late_start       首句晚于 60s（前奏超长或错位）
 *   empty_span       中段连续 60s 以上没有任何歌词（大段空白，可能漏段）
 *   content_mismatch 联网比对官方歌词，文本相似度过低（配错歌）
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { FFPROBE } = require('../lib/ffmpeg');

const argv = process.argv.slice(2);
const ROOT = argv.find((a) => !a.startsWith('--')) || 'E:\\音乐';
const VERIFY = argv.includes('--verify');
const LIMIT = Number((argv.find((a) => a.startsWith('--limit=')) || '').slice(8)) || 0;
const OUT = (argv.find((a) => a.startsWith('--out=')) || '').slice(6) || path.join(__dirname, '..', 'data', 'lrc-match.json');

const AUDIO_RE = /\.(flac|mp3|m4a|wav|ape|ogg|aac|opus|wma|wv|dsf|dff|aiff?|alac|mp4)$/i;
const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const META_RE = /^\[(ti|ar|al|by|offset|re|ve|length)\s*:\s*(.*?)\]\s*$/i;

const walk = (dir, lrcs, audios) => {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!e.name.startsWith('._trash')) walk(p, lrcs, audios); }
    else if (/\.lrc$/i.test(e.name)) lrcs.push(p);
    else if (AUDIO_RE.test(e.name)) audios.push(p);
  }
};
const lrcs = [], audios = [];
walk(ROOT, lrcs, audios);

// 音频标签/时长：优先复用 scan 快照
const meta = new Map();
const SCAN = path.join(__dirname, '..', 'data', 'scan-full-manual.json');
if (fs.existsSync(SCAN)) {
  for (const r of JSON.parse(fs.readFileSync(SCAN, 'utf8'))) {
    if (r && r.path) meta.set(r.path, { duration: r.duration || 0, title: r.title || '', artist: r.artist || '', album: r.album || '' });
  }
}
const probe = (f) => {
  if (meta.has(f)) return meta.get(f);
  try {
    const o = execFileSync(FFPROBE, ['-v', 'quiet', '-print_format', 'json',
      '-show_entries', 'format=duration:format_tags=title,artist,album', '-i', f], { timeout: 20000 }).toString();
    const j = JSON.parse(o), t = (j.format || {}).tags || {};
    const g = (k) => { const h = Object.keys(t).find((x) => x.toLowerCase() === k); return h ? t[h] : ''; };
    const m = { duration: Number((j.format || {}).duration) || 0, title: g('title'), artist: g('artist'), album: g('album') };
    meta.set(f, m);
    return m;
  } catch (e) { const m = { duration: 0, title: '', artist: '', album: '' }; meta.set(f, m); return m; }
};

const norm = (s) => String(s || '')
  .replace(/[\s\u3000]+/g, ' ')
  .replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
  .replace(/[（(]/g, '(').replace(/[）)]/g, ')')
  .replace(/[：:]/g, ':')
  .replace(/[^\p{L}\p{N}]+/gu, '')
  .toLowerCase();
const toMs = (m, s, f) => {
  const ms = !f ? 0 : String(f).length === 1 ? Number(f) * 100 : String(f).length === 2 ? Number(f) * 10 : Number(f.slice(0, 3));
  return Number(m) * 60000 + Number(s) * 1000 + ms;
};

const audioByDir = new Map();
for (const a of audios) {
  const d = path.dirname(a);
  if (!audioByDir.has(d)) audioByDir.set(d, new Map());
  audioByDir.get(d).set(path.basename(a, path.extname(a)).toLowerCase(), a);
}

const rows = [];
for (const file of lrcs) {
  const dir = path.dirname(file);
  const key = path.basename(file, path.extname(file)).toLowerCase();
  const audio = (audioByDir.get(dir) || new Map()).get(key);
  if (!audio) continue;                       // 孤立歌词不参与「对得上」核对

  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const head = {};
  const stamps = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(META_RE);
    if (m) { head[m[1].toLowerCase()] = m[2].trim(); continue; }
    for (const t of line.matchAll(TIME_TAG)) {
      const content = line.replace(TIME_TAG, '').trim();
      stamps.push({ ms: toMs(t[1], t[2], t[3]), text: content });
    }
  }
  const lyricTs = stamps.filter((s) => s.text).map((s) => s.ms).sort((a, b) => a - b);
  if (!lyricTs.length) continue;
  const a = probe(audio);
  const D = a.duration;
  if (!D) continue;

  const first = lyricTs[0];
  const last = lyricTs[lyricTs.length - 1];
  const coverage = last / 1000 / D;
  const issues = [];

  // 头部标签 vs 音频标签
  if (head.ti && a.title && norm(head.ti) !== norm(a.title) && !norm(a.title).includes(norm(head.ti)) && !norm(head.ti).includes(norm(a.title))) {
    issues.push({ code: 'header_mismatch', detail: `[ti:]${head.ti} ≠ 标签 ${a.title}` });
  }
  if (head.ar && a.artist && norm(head.ar) !== norm(a.artist) && !norm(a.artist).includes(norm(head.ar)) && !norm(head.ar).includes(norm(a.artist))) {
    issues.push({ code: 'header_artist', detail: `[ar:]${head.ar} ≠ 标签 ${a.artist}` });
  }
  // 时间轴
  if (coverage < 0.45) issues.push({ code: 'too_short', detail: `歌词只到 ${(last / 1000).toFixed(0)}s / 音频 ${D.toFixed(0)}s（${(coverage * 100).toFixed(0)}%）` });
  else if (coverage > 1.03) issues.push({ code: 'overrun', detail: `歌词到 ${(last / 1000).toFixed(0)}s > 音频 ${D.toFixed(0)}s` });
  if (first > 60000) issues.push({ code: 'late_start', detail: `首句在 ${(first / 1000).toFixed(0)}s` });
  let gapMax = 0;
  for (let i = 1; i < lyricTs.length; i++) gapMax = Math.max(gapMax, lyricTs[i] - lyricTs[i - 1]);
  if (gapMax > 60000 && D > 120) issues.push({ code: 'empty_span', detail: `中段空白 ${(gapMax / 1000).toFixed(0)}s` });

  rows.push({
    rel: path.relative(ROOT, file), audio: path.relative(ROOT, audio),
    duration: Math.round(D), first: +(first / 1000).toFixed(1), last: +(last / 1000).toFixed(1),
    coverage: +(coverage * 100).toFixed(1), lines: lyricTs.length,
    title: a.title, artist: a.artist, headTi: head.ti || '', headAr: head.ar || '',
    issues,
  });
}

// 排序：问题多的、覆盖率差的排前面
rows.sort((x, y) => (y.issues.length - x.issues.length) || (x.coverage - y.coverage));

const cnt = {};
for (const r of rows) for (const i of r.issues) cnt[i.code] = (cnt[i.code] || 0) + 1;
const clean = rows.filter((r) => !r.issues.length).length;
console.log(`有音频可配对的歌词 ${rows.length} 个；完全对得上 ${clean}，有问题 ${rows.length - clean}`);
for (const [k, v] of Object.entries(cnt).sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(16)} ${v}`);

const plan = { root: ROOT, at: new Date().toISOString(), paired: rows.length, clean, counts: cnt, rows };
fs.writeFileSync(OUT, JSON.stringify(plan, null, 1), 'utf8');
console.log(`清单: ${OUT}`);

(async () => {
if (VERIFY) {
  // 内容比对改用 LRCLIB（开放歌词库，免 key，返回带时间轴的标准 LRC）
  const lrclib = require('../lib/providers/lrclib');
  const target = rows.filter((r) => r.issues.length).slice(0, LIMIT || 999);
  console.log(`\n联网核对 ${target.length} 个可疑项（LRCLIB）…`);
  const bigrams = (s) => { const t = norm(s); const set = new Set(); for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2)); return set; };
  const jac = (a, b) => { if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let i = 0;
  for (const r of target) {
    i++;
    try {
      let rec = await lrclib.get({ trackName: r.title, artistName: r.artist, duration: r.duration });
      if (!rec) {
        const list = await lrclib.search({ track_name: r.title, artist_name: r.artist });
        rec = lrclib.pickBest(list, { title: r.title, artist: r.artist, duration: r.duration });
      }
      if (!rec) { r.verify = { ok: false, why: 'LRCLIB 无记录' }; continue; }
      const official = String(rec.syncedLyrics || rec.plainLyrics || '');
      const local = fs.readFileSync(path.join(ROOT, r.rel), 'utf8').replace(/^\uFEFF/, '');
      const sim = lrclib.lineRecall(official, local);      // 行级召回率，抗译文/繁简
      r.verify = { song: rec.trackName, artist: rec.artistName, sim: +sim.toFixed(2), hasSynced: !!rec.syncedLyrics };
      if (sim < 0.5) r.issues.push({ code: 'content_mismatch', detail: `与 LRCLIB《${rec.trackName}》句覆盖仅 ${(sim * 100).toFixed(0)}%` });
    } catch (e) {
      r.verify = { ok: false, why: String((e && e.message) || e).slice(0, 60) };
    }
    if (i % 10 === 0) console.log(`  已核对 ${i}/${target.length}`);
    await sleep(1200);   // LRCLIB 未注册客户端限流较严
  }
  fs.writeFileSync(OUT, JSON.stringify(plan, null, 1), 'utf8');
  const mism = rows.filter((r) => r.issues.some((x) => x.code === 'content_mismatch')).length;
  console.log(`内容不符（相似度<35%）: ${mism}`);
}

})();
