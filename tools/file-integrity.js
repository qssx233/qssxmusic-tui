#!/usr/bin/env node
/**
 * 检查音乐文件是否损坏 —— 只检测，不修复。
 *
 * 用法:
 *   node tools/file-integrity.js "E:\音乐" integrity.json           # 抽样检测（快，默认）
 *   node tools/file-integrity.js "E:\音乐" integrity.json --deep    # 整段解码（慢但最彻底）
 *   node tools/file-integrity.js "E:\音乐" integrity.json --conc=8  # 并发数
 *
 * 输出: { root, scannedAt, mode, total, ok, warn, broken, short, unreadable, badFiles: [...] }
 *
 * 为什么默认只抽三段：整段解码要把每个文件从头读到尾，全库一两千首要读上百 GB，
 * 机械盘上得跑一个多小时。而实际见到的损坏几乎都是「写到一半断流」——坏点之后
 * 全部不可解，所以结尾那 12 秒必然报错。抽样命中后再对那个文件整段复检，
 * 拿到「实际能播到第几秒」，既快又不丢结论。要绝对彻底就加 --deep。
 *
 * 状态：
 *   ok         抽样/整段解码零报错
 *   warn       有报错但几乎解全了（多半是尾部 tag、最后一帧的小毛病）
 *   broken     明显没解完，或解码进程异常
 *   short      没报错却只解出一部分（少见）
 *   unreadable ffprobe 连时长都读不出来
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { FFMPEG, FFPROBE } = require('../lib/ffmpeg');

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const positional = argv.filter((a) => !a.startsWith('--'));
const optOf = (name, def) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};

const ROOT = positional[0];
const OUT = positional[1];
const DEEP = flags.has('--deep');
const CONC = Math.max(1, Math.min(16, Number(optOf('conc', 6)) || 6));
const AUDIO = new Set(['.mp3', '.flac', '.m4a', '.wav', '.ape', '.ogg', '.aac', '.opus', '.wma', '.wv', '.dsf', '.dff', '.aiff', '.aif', '.alac', '.mp4']);

if (!ROOT || !OUT) {
  console.error('用法: node tools/file-integrity.js <音乐目录> <输出.json> [--deep] [--conc=6]');
  process.exit(2);
}

function walk(dir, acc = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (AUDIO.has(path.extname(e.name).toLowerCase())) acc.push(p);
  }
  return acc;
}

function probeDuration(file) {
  return new Promise((resolve) => {
    execFile(FFPROBE, ['-v', 'quiet', '-show_entries', 'format=duration', '-of', 'csv=p=0', '-i', file],
      { timeout: 30000, windowsHide: true }, (err, stdout) => {
        const d = parseFloat(String(stdout || '').trim());
        resolve(Number.isFinite(d) && d > 0 ? d : 0);
      });
  });
}

/** 跑一段 ffmpeg 解码，回收报错行与最后解码位置 */
function runFfmpeg(file, { seek = [], limit = 0, progress = false }) {
  return new Promise((resolve) => {
    const args = ['-nostdin', '-hide_banner', '-v', 'error', ...seek, '-i', file, '-map', '0:a:0'];
    if (limit) args.push('-t', String(limit));
    args.push('-f', 'null', '-');
    if (progress) args.push('-progress', 'pipe:1');

    execFile(FFMPEG, args, { maxBuffer: 32 * 1024 * 1024, timeout: 600000, windowsHide: true, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const out = String(stdout || '');
        // ffmpeg 退出前会打最后一条 progress，最后一个 out_time_us 就是最终解到哪儿
        const hits = out.match(/out_time_us=(\d+)/g) || [];
        const decoded = hits.length ? Number(hits[hits.length - 1].split('=')[1]) / 1e6 : 0;
        const lines = String(stderr || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
          // 这几类是无害提示，不算损坏
          .filter((s) => !/Estimating duration|deprecated pixel format|Invalid UTF-8|Tag .* invalid/i.test(s))
          // 去掉 "[flac @ 0000xxxxx]" 这类内存地址前缀，报告里只留人话
          .map((s) => s.replace(/^(\[[^\]]*@\s*(?:0x)?[0-9a-fx]+\]\s*)+/i, '').trim())
          .filter(Boolean);
        resolve({ decoded, lines, killed: !!(err && err.killed) });
      });
  });
}

/** 抽样点：开头 8 秒 / 中段 8 秒 / 结尾 12 秒 */
function spots(duration) {
  const list = [{ label: '开头', seek: [], limit: 8 }];
  if (duration >= 40) {
    const mid = Math.max(8, duration * 0.55 - 4);
    list.push({ label: '中段', seek: ['-ss', mid.toFixed(1)], limit: 8 });
    list.push({ label: '结尾', seek: ['-sseof', '-12'], limit: 12 });
  } else {
    list.push({ label: '整首', seek: [], limit: 0 });
  }
  return list;
}

function judge(duration, r, extra = {}) {
  const pct = duration > 0 ? Math.min(100, (r.decoded / duration) * 100) : (r.lines.length ? 0 : 100);
  let status = 'ok';
  if (r.lines.length && pct < 99) status = 'broken';
  else if (r.lines.length) status = 'warn';
  else if (pct < 99) status = 'short';
  return {
    duration: Math.round(duration * 10) / 10,
    decoded: Math.round(r.decoded * 10) / 10,
    pct: Math.round(pct * 10) / 10,
    status,
    errCount: r.lines.length,
    // 报告只放前两条、限长；完整报错没必要全塞进去，看两条就知道是什么毛病
    errSample: r.lines.slice(0, 2).join(' | ').slice(0, 160),
    timedOut: !!r.killed,
    ...extra,
  };
}

async function checkOne(file) {
  let size = 0;
  try { size = fs.statSync(file).size; } catch (e) { /* 文件消失按 0 */ }
  const base = { path: file, rel: path.relative(ROOT, file), size };

  const duration = await probeDuration(file);
  if (!duration) {
    return { ...base, duration: 0, decoded: 0, pct: 0, status: 'unreadable', errCount: 1, errSample: 'ffprobe 读不出时长', timedOut: false };
  }

  // 整段模式：一跑到底
  if (DEEP) {
    const r = await runFfmpeg(file, { progress: true });
    return { ...base, ...judge(duration, r, { mode: 'full' }) };
  }

  // 抽样模式：任一采样点报错 → 对该文件整段复检，拿到真实完整度
  for (const s of spots(duration)) {
    const r = await runFfmpeg(file, { seek: s.seek, limit: s.limit });
    if (r.lines.length || r.killed) {
      const full = await runFfmpeg(file, { progress: true });
      const j = judge(duration, full, { mode: 'sample', hitAt: s.label });
      // 抽样明明报错、整段却零错误：可能是 seek 边界误报，按整段结果为准但仍记一笔
      if (j.status === 'ok') { j.status = 'warn'; j.hitAt = s.label; }
      return { ...base, ...j };
    }
  }
  return {
    ...base, duration: Math.round(duration * 10) / 10, decoded: Math.round(duration * 10) / 10,
    pct: 100, status: 'ok', errCount: 0, errSample: '', timedOut: false, mode: 'sample',
  };
}

(async () => {
  const files = walk(ROOT);
  const mode = DEEP ? 'full' : 'sample';
  const TTY = !!process.stderr.isTTY;
  const bar = (d, t, w = 26) => {
    const pct = t ? Math.min(1, d / t) : 0;
    const f = Math.round(pct * w);
    return `\x1b[36m${'█'.repeat(f)}\x1b[90m${'░'.repeat(w - f)}\x1b[0m ${String(Math.round(pct * 100)).padStart(3)}%`;
  };

  console.error(`[integrity] 发现 ${files.length} 个音频文件，模式：${DEEP ? '整段解码（慢）' : '抽样三段（快）'}，并发 ${CONC}`);
  if (!files.length) {
    fs.writeFileSync(OUT, JSON.stringify({ root: ROOT, scannedAt: new Date().toISOString(), mode, total: 0, ok: 0, warn: 0, broken: 0, short: 0, unreadable: 0, badFiles: [] }, null, 1), 'utf-8');
    console.log(JSON.stringify({ 总数: 0 }, null, 0));
    return;
  }
  const t0 = Date.now();

  const results = new Array(files.length);
  let idx = 0, done = 0, badSoFar = 0;
  // 非 TTY（被 CLI /jobs 管道接管）时也按节奏吐进度：每 20 个或每 2 秒一条，供估算剩余时间
  let lastReport = 0;
  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= files.length) return;
      try {
        results[i] = await checkOne(files[i]);
      } catch (e) {
        results[i] = {
          path: files[i], rel: path.relative(ROOT, files[i]), size: 0,
          duration: 0, decoded: 0, pct: 0, status: 'unreadable',
          errCount: 1, errSample: String(e.message).slice(0, 200), timedOut: false,
        };
      }
      done++;
      if (results[i] && results[i].status !== 'ok') badSoFar++;
      if (TTY) {
        const s = Math.round((Date.now() - t0) / 1000);
        const tail = badSoFar ? `  \x1b[31m异常 ${badSoFar}\x1b[0m` : '';
        process.stderr.write(`\r  ${bar(done, files.length)}  ${String(done).padStart(4)}/${files.length}  ${s}s${tail}\x1b[K`);
      } else {
        const now = Date.now();
        if (done % 20 === 0 || now - lastReport >= 2000 || done === files.length) {
          lastReport = now;
          const s = Math.round((now - t0) / 1000);
          console.error(`[integrity] ${done}/${files.length}（${s}s，已发现 ${badSoFar} 个异常）`);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));
  if (TTY) process.stderr.write('\r\x1b[K');

  const cnt = (st) => results.filter((r) => r && r.status === st).length;
  const bad = results.filter((r) => r && r.status !== 'ok');
  const summary = {
    root: ROOT,
    scannedAt: new Date().toISOString(),
    mode,
    total: files.length,
    ok: cnt('ok'),
    warn: cnt('warn'),
    broken: cnt('broken'),
    short: cnt('short'),
    unreadable: cnt('unreadable'),
    badFiles: bad.sort((a, b) => (a.pct - b.pct) || String(a.rel).localeCompare(String(b.rel))),
  };

  fs.writeFileSync(OUT, JSON.stringify(summary, null, 1), 'utf-8');
  const s = Math.round((Date.now() - t0) / 1000);
  console.error(`[integrity] 完成（${s}s）。正常 ${summary.ok} / 可疑 ${summary.warn} / 损坏 ${summary.broken} / 不完整 ${summary.short} / 读不出 ${summary.unreadable} -> ${OUT}`);
  console.log(JSON.stringify({
    总数: summary.total, 正常: summary.ok, 可疑: summary.warn,
    损坏: summary.broken, 不完整: summary.short, 读不出: summary.unreadable, 耗时秒: s,
  }, null, 0));
})();
