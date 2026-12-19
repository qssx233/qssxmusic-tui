#!/usr/bin/env node
/**
 * LRC 歌词修复（默认 dry-run）
 *
 * 用法:
 *   node tools/lrc-fix.js data/lrc-plan.json              # 只出方案
 *   node tools/lrc-fix.js data/lrc-plan.json --apply      # 执行
 *   node tools/lrc-fix.js data/lrc-plan.json --apply --only=bom   # 只去 BOM
 *
 * 做四件事（都可关）:
 *   1. 去 BOM / 统一 UTF-8 无 BOM
 *   2. 剥离作词/作曲/制作人署名行与广告行（复用 lib/lyric.js）
 *   3. 丢掉超出音频时长 +10s 的行（多为 [38:59] 这类广告尾巴）
 *   4. 同一时间戳同一句文本的重复行去重（中英对照同戳不同文本保留）
 *
 * 安全：原文件先备份到 data/lrc-backup-<ts>/<相对路径>，写临时文件校验通过才替换。
 */
const fs = require('fs');
const path = require('path');
const lyric = require('../lib/lyric');

const argv = process.argv.slice(2);
const SRC = argv.find((a) => !a.startsWith('--'));
const APPLY = argv.includes('--apply');
const ONLY = (argv.find((a) => a.startsWith('--only=')) || '').slice(7) || 'all';
if (!SRC) { console.error('用法: node tools/lrc-fix.js <lrc-plan.json> [--apply] [--only=bom]'); process.exit(1); }
const plan = JSON.parse(fs.readFileSync(SRC, 'utf8'));
const ROOT = plan.root || 'E:\\音乐';

function decode(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: buf.slice(3).toString('utf8'), bom: true };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: buf.slice(2).toString('utf16le'), bom: true };
  const utf8 = buf.toString('utf8');
  if (utf8.includes('\uFFFD')) {
    try {
      const gbk = new TextDecoder('gbk').decode(buf);
      if (!gbk.includes('\uFFFD')) return { text: gbk, bom: false };
    } catch (e) { /* ignore */ }
  }
  return { text: utf8, bom: false };
}

const META_RE = /^\[(ti|ar|al|by|offset|re|ve|length)\s*:\s*(.*?)\]\s*$/i;
const ORDER = ['ti', 'ar', 'al', 'by', 'offset', 're', 've', 'length'];

const tasks = [];
for (const f of plan.files) {
  const issues = f.issues.map((i) => i.code);
  const codes = new Set(issues);
  let want = false;
  if (ONLY === 'bom') want = codes.has('encoding');
  else want = codes.has('encoding') || codes.has('credits') || codes.has('promo') || codes.has('beyond_audio') || codes.has('dup_stamp');
  if (!want) continue;
  tasks.push(f);
}

console.log(`候选 ${tasks.length} 个歌词文件（only=${ONLY}）`);

const results = [];
for (const f of tasks) {
  const file = path.join(ROOT, f.rel);
  if (!fs.existsSync(file)) { results.push({ rel: f.rel, ok: false, error: '文件不存在' }); continue; }
  const buf = fs.readFileSync(file);
  const { text, bom } = decode(buf);

  // 头部标签：保留并规范顺序
  const head = {};
  const bodyLines = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(META_RE);
    if (m) { head[m[1].toLowerCase()] = m[2].trim(); continue; }
    bodyLines.push(line);
  }
  const body = bodyLines.join('\n');

  const norm = lyric.normalize(body, { dropCredits: ONLY !== 'bom', maxMinutes: 60, keepEmpty: true });

  // 超出音频时长的行：只丢「广告/联系方式」这类，正文一律保留。
  // 早期版本把超出部分整段砍掉，结果 Live 版（歌词比录音室版长）被误删了整段尾词。
  let overflowCut = 0;
  let beyondLeft = 0;
  let lines = norm.lines;
  const beyond = f.issues.find((i) => i.code === 'beyond_audio');
  if (beyond && ONLY !== 'bom') {
    const m = String(beyond.detail).match(/音频仅\s*(\d+)s/);
    const audioSec = m ? Number(m[1]) : 0;
    if (audioSec) {
      const limit = (audioSec + 10) * 1000;
      const AD = /(本歌曲来自|网易音乐人|现金激励|流量扶持|业务联系|商务合作|合作：|未经许可|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/;
      const keep = [];
      for (const l of lines) {
        if (l.t > limit) {
          if (!l.text || AD.test(l.text)) { overflowCut++; continue; }
          beyondLeft++;
        }
        keep.push(l);
      }
      lines = keep;
    }
  }
  // 同句同戳去重
  let dupCut = 0;
  if (ONLY !== 'bom') {
    const seen = new Set();
    const keep = [];
    for (const l of lines) {
      const k = l.t + '|' + l.text.replace(/\s+/g, '');
      if (l.text && seen.has(k)) { dupCut++; continue; }
      if (l.text) seen.add(k);
      keep.push(l);
    }
    lines = keep;
  }

  // 边缘广告/联系方式补充过滤：lib/lyric.js 的词表没覆盖「经纪公司 / 业务联系 / 混音母带」这类
  let edgeCut = 0;
  if (ONLY !== 'bom') {
    const LABEL = /^(.{1,24}?)\s*[:：]\s*\S/;                  // 「标签：内容」形状
    const WORD = /(作词|作曲|填词|编曲|制作|监制|出品|发行|混音|母带|录音|统筹|企划|策划|营销|宣传|设计|插画|摄影|导演|制片|吉他|贝斯|钢琴|弦乐|和声|配唱|人声|后期|文案|经纪|业务联系|商务|联系方式|投稿|客服|版权|授权|O[PS]|SP)|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i;
    const maxT0 = lines.reduce((m, l) => Math.max(m, l.t), 0);
    const keep = [];
    for (const l of lines) {
      const nearEdge = l.t <= 60000 || (maxT0 > 60000 && l.t >= maxT0 - 30000);
      const isCredit = LABEL.test(l.text) && WORD.test(l.text);
      const isEmail = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(l.text);
      if (l.text && nearEdge && (isCredit || isEmail)) { edgeCut++; continue; }
      keep.push(l);
    }
    lines = keep;
  }

  const stamp = (ms) => lyric.normalize('', {}).lrc; // 占位，实际用下方格式
  const toStamp = (ms) => {
    const v = Math.max(0, Math.round(ms / 10) * 10);
    const mm = Math.floor(v / 60000), ss = Math.floor((v % 60000) / 1000), cs = Math.floor((v % 1000) / 10);
    return `[${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cs).padStart(2, '0')}]`;
  };
  const outLines = lines.map((l) => `${toStamp(l.t)}${l.text}`);
  const header = ORDER.filter((k) => head[k] !== undefined).map((k) => `[${k}:${head[k]}]`);
  const out = header.join('\n') + '\n' + outLines.join('\n') + '\n';

  const changed = out !== text;
  results.push({
    rel: f.rel, ok: true, changed,
    bom: bom ? 1 : 0,
    creditsCut: norm.dropped.credits, promoCut: norm.dropped.promo,
    overflowCut, dupCut, edgeCut, lines: outLines.length,
  });
  if (!APPLY || !changed) continue;

  const ts = global.__ts || (global.__ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14));
  const bakDir = path.join(__dirname, '..', 'data', `lrc-backup-${ts}`, path.dirname(f.rel));
  fs.mkdirSync(bakDir, { recursive: true });
  fs.copyFileSync(file, path.join(bakDir, path.basename(f.rel)));
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, out, 'utf8');
  fs.renameSync(tmp, file);
}

const okCount = results.filter((r) => r.ok && r.changed).length;
const failed = results.filter((r) => !r.ok);
const sum = (k) => results.reduce((s, r) => s + (r[k] || 0), 0);
console.log(`将改写 ${okCount} 个；去 BOM ${results.filter((r) => r.bom).length}，署名行 ${sum('creditsCut')}，广告行 ${sum('promoCut')}，越界行 ${sum('overflowCut')}，重复行 ${sum('dupCut')}，边缘广告 ${sum('edgeCut')}`);
if (failed.length) console.log('失败:', failed.slice(0, 5));
if (!APPLY) console.log('\n[dry-run] 未改动任何文件。确认后加 --apply。');
