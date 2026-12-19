'use strict';
/**
 * 维护工具调度（lib/maintenance.js）
 *
 * 把 tools/ 里原本只能命令行跑的四个脚本接进 ops / WebUI：
 *   album-organize  专辑整理（默认 dry-run，--apply 才真改）
 *   file-integrity  音频文件完整性检测（抽样 / --deep 整段解码）
 *   lrc-audit       LRC 歌词体检（只读，产出清单 JSON）
 *   lrc-fix         按清单修 LRC（默认 dry-run，--apply 才真改，原文件有备份）
 *
 * 为什么不把脚本拆成函数：四个脚本合计 100KB，都是「顶层即执行」的一次性工具，
 * 拆开改动面大、回归风险高；子进程调用能原样保留它们的行为（日志、退出码、备份、清单文件），
 * 这里只负责：参数校验 → 起子进程 → 收集输出 → 读回清单 JSON → 登记成可查询的后台任务。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('./config');
const logger = require('./logger').child('maint');

const PROJECT_ROOT = path.join(__dirname, '..');
const TOOLS = {
  'album-organize': path.join(PROJECT_ROOT, 'tools', 'album-organize.js'),
  'file-integrity': path.join(PROJECT_ROOT, 'tools', 'file-integrity.js'),
  'lrc-audit': path.join(PROJECT_ROOT, 'tools', 'lrc-audit.js'),
  'lrc-fix': path.join(PROJECT_ROOT, 'tools', 'lrc-fix.js'),
};
const TOOL_TITLES = {
  'album-organize': '专辑整理',
  'file-integrity': '文件完整性检测',
  'lrc-audit': '歌词体检',
  'lrc-fix': '歌词修复',
};
const MAX_JOBS = 30;
const MAX_LOG = 64 * 1024;      // 每个任务保留的输出上限（尾部）

const jobs = new Map();         // id → job
let seq = 0;

function dataDir() {
  const d = path.join(config.ROOT, 'data');
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  return d;
}

function stamp() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

/** 目录参数：允许绝对路径；相对路径按下载目录解析；必须存在且是目录 */
function resolveDir(input, what = '目录') {
  const raw = String(input || '').trim();
  if (!raw) throw Object.assign(new Error(`缺少${what}`), { code: 'EINVAL' });
  const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(String(config.load().downloadDir || PROJECT_ROOT), raw);
  let st;
  try { st = fs.statSync(abs); } catch (e) { throw Object.assign(new Error(`${what}不存在：${abs}`), { code: 'ENOENT' }); }
  if (!st.isDirectory()) throw Object.assign(new Error(`${what}不是文件夹：${abs}`), { code: 'EINVAL' });
  return abs;
}

/** 输出/清单文件必须落在 data 目录内（防止网页端借 plan 路径读写任意文件） */
function ensureInData(p) {
  const abs = path.resolve(String(p || ''));
  const root = path.resolve(dataDir());
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw Object.assign(new Error(`清单文件必须位于 data 目录内：${abs}`), { code: 'EINVAL' });
  }
  return abs;
}

function trimLog(s) {
  const t = String(s || '');
  return t.length > MAX_LOG ? t.slice(-MAX_LOG) : t;
}

function pruneJobs() {
  if (jobs.size <= MAX_JOBS) return;
  const done = [...jobs.values()].filter((j) => j.status !== 'running').sort((a, b) => a.startedAt - b.startedAt);
  while (jobs.size > MAX_JOBS && done.length) jobs.delete(done.shift().id);
}

/** 对外暴露的任务快照（去掉 child 等内部字段） */
function snapshot(j) {
  if (!j) return null;
  return {
    id: j.id, tool: j.tool, title: j.title, args: j.args.slice(),
    status: j.status, startedAt: j.startedAt, finishedAt: j.finishedAt, ms: j.ms || 0,
    exitCode: j.exitCode, error: j.error || '', result: j.result || null,
    stdout: j.stdout, stderr: j.stderr, dataPath: j.dataPath || '',
  };
}

/**
 * 起一个工具子进程并登记任务。onComplete(job) 在子进程退出后执行，可读清单文件补充 result。
 */
function spawnTool(tool, args, opts = {}) {
  const script = TOOLS[tool];
  if (!script) throw Object.assign(new Error(`未知工具：${tool}`), { code: 'EINVAL' });
  const id = `m${Date.now().toString(36)}${(++seq).toString(36)}`;
  const job = {
    id, tool, title: TOOL_TITLES[tool] || tool, args: args.slice(),
    status: 'running', startedAt: Date.now(), finishedAt: 0, ms: 0, exitCode: null, error: '',
    result: null, stdout: '', stderr: '', dataPath: opts.dataPath || '', child: null,
  };
  jobs.set(id, job);
  pruneJobs();
  logger.info(`启动维护任务 ${id}（${job.title}）：node tools/${tool}.js ${args.join(' ')}`);
  let child;
  try {
    child = spawn(process.execPath, ['--disable-warning=DEP0169', script, ...args], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, NETEASE_TOOL_CHILD: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (e) {
    job.status = 'error';
    job.error = e.message || String(e);
    job.finishedAt = Date.now();
    return job;
  }
  job.child = child;
  child.stdout.on('data', (d) => { job.stdout = trimLog(job.stdout + d.toString()); });
  child.stderr.on('data', (d) => { job.stderr = trimLog(job.stderr + d.toString()); });
  child.on('error', (e) => {
    if (job.status === 'running') {
      job.status = 'error';
      job.error = `启动失败：${e.message || e}`;
      job.finishedAt = Date.now();
      job.ms = job.finishedAt - job.startedAt;
    }
  });
  child.on('close', (code, signal) => {
    job.child = null;
    job.exitCode = code;
    job.finishedAt = Date.now();
    job.ms = job.finishedAt - job.startedAt;
    if (job.status === 'cancelled') {
      job.error = job.error || '已取消';
    } else if (code === 0) {
      job.status = 'done';
    } else {
      job.status = 'error';
      job.error = signal ? `被信号 ${signal} 终止` : `工具退出码 ${code}`;
    }
    try {
      const extra = typeof opts.onComplete === 'function' ? opts.onComplete(job) : null;
      if (extra && typeof extra === 'object') job.result = { ...(job.result || {}), ...extra };
    } catch (e) {
      job.result = { ...(job.result || {}), summaryError: `读取结果失败：${e.message || e}` };
    }
    const tail = (job.stderr || job.stdout || '').trim().split(/\r?\n/).slice(-1)[0] || '';
    logger[job.status === 'done' ? 'info' : 'warn'](`维护任务 ${id}（${job.title}）${job.status === 'done' ? '完成' : '失败'}：${job.ms}ms${tail ? ` · ${tail.slice(0, 160)}` : ''}`);
  });
  job.promise = new Promise((resolve) => { child.once('close', () => resolve(snapshot(job))); });
  return job;
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

// ---------- 四个工具 ----------

/** 专辑整理：默认 dry-run；返回任务快照（含 plan 摘要） */
function startAlbumOrganize(p = {}) {
  const dir = resolveDir(p.dir, '待整理目录');
  const artist = String(p.artist || '').trim();
  const artistId = Number(p.artistId) || 0;
  if (!artist && !artistId) throw Object.assign(new Error('需要 artist（歌手名）或 artistId（歌手 id）'), { code: 'EINVAL' });
  const d = dataDir();
  const planPath = path.join(d, `album-organize-plan-${stamp()}.json`);
  const args = [dir];
  if (artist) args.push(`--artist=${artist}`);
  if (artistId > 0) args.push(`--artist-id=${artistId}`);
  if (p.apply) args.push('--apply');
  if (p.keepNames) args.push('--keep-names');
  if (p.noTag) args.push('--no-tag');
  if (p.noMove) args.push('--no-move');
  if (p.refresh) args.push('--refresh');
  if (p.conc) args.push(`--conc=${Math.max(1, Math.min(8, Math.round(Number(p.conc) || 3)))}`);
  if (p.delay) args.push(`--delay=${Math.max(0, Math.min(10000, Math.round(Number(p.delay) || 0)))}`);
  args.push(`--plan=${planPath}`);
  return spawnTool('album-organize', args, {
    dataPath: planPath,
    onComplete(job) {
      const plan = readJsonSafe(planPath);
      if (!plan) return { planPath };
      const albums = new Map();
      for (const it of plan.items || []) {
        const k = (it.new && it.new.album) || (it.old && it.old.album) || '（未分专辑）';
        albums.set(k, (albums.get(k) || 0) + 1);
      }
      return {
        planPath, apply: !!plan.apply, artist: plan.artist || null,
        stats: plan.stats || null, result: plan.result || null,
        albums: [...albums.entries()].map(([album, count]) => ({ album, count })),
        unmatched: (plan.items || []).filter((it) => !it.match || it.match === 'none').length,
      };
    },
  });
}

/** 文件完整性检测：产出 data/integrity-<ts>.json */
function startFileIntegrity(p = {}) {
  const dir = resolveDir(p.dir, '检测目录');
  const outPath = path.join(dataDir(), `integrity-${stamp()}.json`);
  const args = [dir, outPath];
  if (p.deep) args.push('--deep');
  if (p.conc) args.push(`--conc=${Math.max(1, Math.min(16, Math.round(Number(p.conc) || 6)))}`);
  return spawnTool('file-integrity', args, {
    dataPath: outPath,
    onComplete() {
      const sum = readJsonSafe(outPath);
      if (!sum) return { outPath };
      return {
        outPath, root: sum.root, mode: sum.mode, total: sum.total,
        ok: sum.ok, warn: sum.warn, broken: sum.broken, short: sum.short, unreadable: sum.unreadable,
        badFiles: (sum.badFiles || []).slice(0, 100),
      };
    },
  });
}

/** 歌词体检（只读）：产出 data/lrc-plan-<ts>.json */
function startLrcAudit(p = {}) {
  const dir = resolveDir(p.dir, '歌词目录');
  const outPath = path.join(dataDir(), `lrc-plan-${stamp()}.json`);
  return spawnTool('lrc-audit', [dir, `--out=${outPath}`], {
    dataPath: outPath,
    onComplete() {
      const plan = readJsonSafe(outPath);
      if (!plan) return { planPath: outPath };
      return {
        planPath: outPath, lrcTotal: plan.lrcTotal, audioTotal: plan.audioTotal,
        counts: plan.counts || {}, problemFiles: (plan.files || []).length,
        audioNoLrc: (plan.audioNoLrc || []).length,
        sample: (plan.files || []).slice(0, 60).map((f) => ({
          rel: f.rel, issues: (f.issues || []).map((i) => i.code),
        })),
      };
    },
  });
}

/** 找最近一份歌词体检清单 */
function latestLrcPlan() {
  const d = dataDir();
  let list = [];
  try {
    list = fs.readdirSync(d).filter((f) => /^lrc-plan.*\.json$/i.test(f)).map((f) => path.join(d, f));
  } catch (e) { return ''; }
  if (!list.length) return '';
  list.sort((a, b) => { try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch (e) { return 0; } });
  return list[0];
}

/** 按清单修 LRC：默认 dry-run；--apply 真改（原文件先备份到 data/lrc-backup-<ts>/） */
function startLrcFix(p = {}) {
  let planPath = String(p.plan || '').trim();
  if (planPath) {
    const abs = path.resolve(planPath);
    ensureInData(abs);
    if (!fs.existsSync(abs)) throw Object.assign(new Error(`清单不存在：${abs}`), { code: 'ENOENT' });
    planPath = abs;
  } else {
    planPath = latestLrcPlan();
    if (!planPath) throw Object.assign(new Error('还没有歌词体检清单，请先运行歌词体检'), { code: 'ENOENT' });
  }
  const only = String(p.only || 'all').toLowerCase();
  const args = [planPath];
  if (p.apply) args.push('--apply');
  if (only && only !== 'all') args.push(`--only=${only}`);
  return spawnTool('lrc-fix', args, {
    dataPath: planPath,
    onComplete(job) {
      const lines = String(job.stdout || '').trim().split(/\r?\n/).filter(Boolean);
      return { planPath, apply: !!p.apply, only, summaryLines: lines.slice(-6) };
    },
  });
}

function getJob(id) {
  return snapshot(jobs.get(String(id || '')) || null);
}

function listJobs(opts = {}) {
  let list = [...jobs.values()];
  if (opts.tool) list = list.filter((j) => j.tool === opts.tool);
  const limit = Math.max(1, Math.min(MAX_JOBS, Number(opts.limit) || 10));
  return list.sort((a, b) => b.startedAt - a.startedAt).slice(0, limit).map(snapshot);
}

function cancelJob(id) {
  const j = jobs.get(String(id || ''));
  if (!j) return { ok: false, error: '任务不存在', code: 'ENOENT' };
  if (j.status !== 'running') return { ok: false, error: `任务已结束（${j.status}）` };
  j.status = 'cancelled';
  j.error = '用户取消';
  try { if (j.child) j.child.kill(); } catch (e) { /* 忽略 */ }
  return { ok: true, job: snapshot(j) };
}

function toolsInfo() {
  return Object.keys(TOOLS).map((k) => ({ id: k, title: TOOL_TITLES[k], script: TOOLS[k], exists: fs.existsSync(TOOLS[k]) }));
}

module.exports = {
  TOOLS, TOOL_TITLES,
  startAlbumOrganize, startFileIntegrity, startLrcAudit, startLrcFix,
  latestLrcPlan, getJob, listJobs, cancelJob, toolsInfo, resolveDir,
};
