#!/usr/bin/env node
/**
 * LRC 歌词体检（只读，不改文件）
 *
 * 用法: node tools/lrc-audit.js "E:\音乐" [--out=data/lrc-plan.json]
 *
 * 查什么：
 *   empty          空文件 / 只有空白
 *   encoding       BOM、UTF-16、非 UTF-8（疑似 GBK）或解出来是乱码
 *   no_timestamp   没有任何 [mm:ss] 时间戳（纯文本歌词，播放器不滚动）
 *   ad_stamp       [99:00] 这类超出 60 分钟的广告/占位行
 *   ms3            3 位毫秒时间戳（部分播放器不认）
 *   multi_stamp    一行挂多个时间戳
 *   out_of_order   时间戳倒序
 *   dup_stamp      同一时间戳出现多次
 *   credits        作词/作曲/制作人署名行（会在 00:00 抢屏）
 *   promo          广告/推广行
 *   beyond_audio   末尾时间戳超出音频时长 +10s
 *   no_audio       没有同名音频可配对的孤立歌词
 *   audio_no_lrc   有音频但同目录同名没有歌词
 */
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const ROOT = argv.find((a) => !a.startsWith('--')) || 'E:\\音乐';
const OUT = (argv.find((a) => a.startsWith('--out=')) || '').slice(6) || path.join(__dirname, '..', 'data', 'lrc-plan.json');

const AUDIO_RE = /\.(flac|mp3|m4a|wav|ape|ogg|aac|opus|wma|wv|dsf|dff|aiff?|alac|mp4)$/i;
const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const CREDIT_RE = /^\s*(?:中文|英文|日文|韩文)?(作词|作曲|填词|词|曲|编曲|制作人|监制|出品人?|发行公司|发行|混音|母带|录音师|录音|吉他|贝斯|鼓|钢琴|弦乐|和声|统筹|企划|策划|营销|宣传|设计|插画|配唱|人声|后期|文案|音乐监制|制作统筹|艺人统筹|版权运营)\s*[:：]/i;
/** 补充：Op/SP 版权方、经纪公司、制作公司、联合监制这类「标签：内容」署名 */
const CREDIT_EXTRA_RE = /^\s*(O[PS]|SP|经纪公司|制作公司|联合监制|出品公司|发行公司|录音室|母带工作室|版权公司|企划公司)\s*[:：]/i;
const PROMO_RE = /(本歌曲来自|网易音乐人|10亿现金激励|千亿流量扶持|合作：st\d+@|未经许可.*不得.*(翻唱|使用))/;

function walk(dir, lrcs, audios) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!e.name.startsWith('._trash')) walk(p, lrcs, audios); }
    else if (/\.lrc$/i.test(e.name)) lrcs.push(p);
    else if (AUDIO_RE.test(e.name)) audios.push(p);
  }
}

const lrcs = [], audios = [];
walk(ROOT, lrcs, audios);

/** 判定编码并解码 */
function decode(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.slice(3).toString('utf8'), enc: 'utf-8-bom' };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.slice(2).toString('utf16le'), enc: 'utf-16le-bom' };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const sw = Buffer.from(buf.slice(2));
    sw.swap16 && sw.length % 2 === 0 ? sw.swap16() : null;
    return { text: sw.toString('utf16le'), enc: 'utf-16be-bom' };
  }
  const utf8 = buf.toString('utf8');
  if (utf8.includes('\uFFFD')) {
    try {
      const gbk = new TextDecoder('gbk', { fatal: false }).decode(buf);
      if (!gbk.includes('\uFFFD')) return { text: gbk, enc: 'gbk' };
    } catch (e) { /* ignore */ }
    return { text: utf8, enc: 'broken' };
  }
  return { text: utf8, enc: 'utf-8' };
}

const toMs = (m, s, f) => {
  const ms = !f ? 0 : String(f).length === 1 ? Number(f) * 100 : String(f).length === 2 ? Number(f) * 10 : Number(f.slice(0, 3));
  return Number(m) * 60000 + Number(s) * 1000 + ms;
};

const stem = (p) => path.basename(p, path.extname(p)).toLowerCase();
const audioByDir = new Map();
for (const a of audios) {
  const d = path.dirname(a);
  if (!audioByDir.has(d)) audioByDir.set(d, new Map());
  audioByDir.get(d).set(stem(a), a);
}

// 音频时长懒加载：优先用 scan 快照里的 duration，没有再 ffprobe
const durCache = new Map();
const SCAN_HINT = path.join(__dirname, '..', 'data', 'scan-full-manual.json');
if (fs.existsSync(SCAN_HINT)) {
  try {
    for (const r of JSON.parse(fs.readFileSync(SCAN_HINT, 'utf8'))) {
      if (r && r.path && r.duration) durCache.set(r.path, r.duration);
    }
  } catch (e) { /* ignore */ }
}
function audioDur(file) {
  if (durCache.has(file)) return durCache.get(file);
  const { FFPROBE } = require('../lib/ffmpeg');
  const { execFileSync } = require('child_process');
  let d = 0;
  try {
    const out = execFileSync(FFPROBE, ['-v', 'quiet', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeout: 20000 }).toString().trim();
    d = Number(out) || 0;
  } catch (e) { d = 0; }
  durCache.set(file, d);
  return d;
}

const report = [];
const lrcDirs = new Set();

for (const file of lrcs) {
  const buf = fs.readFileSync(file);
  const { text, enc } = decode(buf);
  const rel = path.relative(ROOT, file);
  const lines = text.split(/\r?\n/);
  const issues = [];

  if (!text.trim()) issues.push({ code: 'empty', detail: '文件为空' });
  if (enc !== 'utf-8') issues.push({ code: 'encoding', detail: enc, fixable: enc !== 'broken' });

  let stamps = [];
  let ms3 = 0, multi = 0, credits = 0, promo = 0;
  for (const line of lines) {
    const tags = [...line.matchAll(TIME_TAG)];
    if (tags.length > 1) multi++;
    for (const t of tags) {
      if (t[3] && t[3].length === 3) ms3++;
      stamps.push({ ms: toMs(t[1], t[2], t[3]), text: line.replace(TIME_TAG, '').trim(), raw: t[0] });
    }
    const content = line.replace(TIME_TAG, '').trim();
    if (content && (CREDIT_RE.test(content) || CREDIT_EXTRA_RE.test(content))) credits++;
    if (content && PROMO_RE.test(content)) promo++;
  }
  if (!stamps.length) issues.push({ code: 'no_timestamp', detail: '无时间戳' });
  if (ms3) issues.push({ code: 'ms3', detail: `${ms3} 处 3 位毫秒` });
  if (multi) issues.push({ code: 'multi_stamp', detail: `${multi} 行一行多戳` });
  if (credits) issues.push({ code: 'credits', detail: `${credits} 行署名` });
  if (promo) issues.push({ code: 'promo', detail: `${promo} 行广告` });

  const adStamps = stamps.filter((s) => s.ms >= 60 * 60000);
  if (adStamps.length) issues.push({ code: 'ad_stamp', detail: `${adStamps.length} 处 ≥60 分钟（如 ${adStamps[0].raw}）` });

  // 倒序 / 重复（同一时间戳同一句才算重复；同时间戳不同文本是中英对照，不算）
  let rev = 0;
  for (let i = 1; i < stamps.length; i++) if (stamps[i].ms < stamps[i - 1].ms) rev++;
  if (rev > 1) issues.push({ code: 'out_of_order', detail: `${rev} 处倒序` });
  const seen = new Map();
  for (const s of stamps) {
    const k = s.ms + '|' + s.text.replace(/\s+/g, '');
    seen.set(k, (seen.get(k) || 0) + 1);
  }
  const dups = [...seen.values()].filter((v) => v > 1).length;
  if (dups > 2) issues.push({ code: 'dup_stamp', detail: `${dups} 处同句重复` });
  // 中英对照：同时间戳两行不同文本，属于正常，单独统计
  const paired = new Map();
  for (const s of stamps) paired.set(s.ms, (paired.get(s.ms) || 0) + 1);
  const bilingual = [...paired.values()].filter((v) => v > 1).length;

  // 配对
  const dir = path.dirname(file);
  const audio = (audioByDir.get(dir) || new Map()).get(stem(file));
  lrcDirs.add(dir);
  if (!audio) {
    issues.push({ code: 'no_audio', detail: '同目录无同名音频' });
  } else {
    const dur = audioDur(audio);
    const last = stamps.length ? stamps[stamps.length - 1].ms : 0;
    const maxMs = stamps.reduce((m, s) => Math.max(m, s.ms), 0);
    if (dur && maxMs > dur * 1000 + 10000) {
      issues.push({ code: 'beyond_audio', detail: `歌词到 ${(maxMs / 1000).toFixed(0)}s，音频仅 ${dur.toFixed(0)}s` });
    }
  }

  if (issues.length) report.push({ rel, enc, bytes: buf.length, stamps: stamps.length, issues, _file: file });
}

// 有音频没歌词
const missing = [];
for (const a of audios) {
  const dir = path.dirname(a);
  const has = fs.existsSync(path.join(dir, stem(a) + '.lrc')) ||
    fs.readdirSync(dir).some((n) => /\.lrc$/i.test(n) && n.toLowerCase().startsWith(stem(a) + '.'));
  if (!has) missing.push(path.relative(ROOT, a));
}

const cnt = {};
for (const r of report) for (const i of r.issues) cnt[i.code] = (cnt[i.code] || 0) + 1;

const plan = { root: ROOT, at: new Date().toISOString(), lrcTotal: lrcs.length, audioTotal: audios.length, counts: cnt, files: report, audioNoLrc: missing };
fs.writeFileSync(OUT, JSON.stringify(plan, null, 1), 'utf8');

console.log(`歌词 ${lrcs.length} 个，音频 ${audios.length} 首；有问题 ${report.length} 个，无歌词的音频 ${missing.length} 首`);
for (const [k, v] of Object.entries(cnt).sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(14)} ${v}`);
console.log(`清单: ${OUT}`);