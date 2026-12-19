#!/usr/bin/env node
/**
 * 音乐专辑核对 · 一键入口
 *
 * 一条命令跑完四件事：扫描本地元数据 → 检查文件是否损坏 → 对照网易云官方专辑 → 生成 HTML 报告。
 *
 * 用法:
 *   node tools/album-check.js                       # 交互选目录 + 选模式（回车用上次的）
 *   node tools/album-check.js "D:\我的音乐"          # 直接指定目录（默认完整核对，不弹选择）
 *   node tools/album-check.js --ask                 # 强制交互（管道里也能选，方便脚本/测试）
 *   node tools/album-check.js "E:\音乐" --reuse-scan       # 复用当天扫描快照（跳过 ffprobe）
 *   node tools/album-check.js "E:\音乐" --reuse-integrity  # 复用当天的损坏检测结果
 *   node tools/album-check.js "E:\音乐" --skip-integrity   # 不做损坏检查（最快）
 *   node tools/album-check.js "E:\音乐" --deep             # 损坏检查改成整段解码（慢，最彻底）
 *   node tools/album-check.js "E:\音乐" --only-integrity   # 只查坏文件，不联网比对
 *   node tools/album-check.js "E:\音乐" --no-open          # 生成完不自动打开报告
 *   node tools/album-check.js "E:\音乐" --out=报告.html
 *   node tools/album-check.js "E:\音乐" --out=E:\音乐\report          # 给目录也行：写到 <目录>\专辑核对报告-<音乐目录名>.html
 *
 * 也可以直接把文件夹拖到「专辑核对.cmd」上，或双击后按提示选序号 / 粘贴路径 / 按 b 弹选择框。
 */
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const readline = require('readline');

const ROOT_DIR = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const LAST_FILE = path.join(DATA_DIR, 'album-check-last.json');
const MODE_FILE = path.join(DATA_DIR, 'album-check-mode.json');
const DEFAULT_ROOT = 'E:\\音乐';

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const positional = argv.filter((a) => !a.startsWith('--'));
const optOf = (name, def) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};

const DELAY = optOf('delay', '150');
const OUT_OPT = String(optOf('out', '')).trim();
const NO_OPEN = flags.has('--no-open') || flags.has('--noopen');
const REUSE_SCAN = flags.has('--reuse-scan') || flags.has('--reuse');
const WANT_ASK = flags.has('--ask');
const SKIP_INTEGRITY = flags.has('--skip-integrity') || flags.has('--no-integrity') || flags.has('--nointegrity');
const REUSE_INTEGRITY = flags.has('--reuse-integrity');
const DEEP_INTEGRITY = flags.has('--deep-integrity') || flags.has('--deep');
const ONLY_INTEGRITY = flags.has('--only-integrity') || flags.has('--integrity-only') || flags.has('--only-broken');
const MODE_FIXED = SKIP_INTEGRITY || DEEP_INTEGRITY || ONLY_INTEGRITY;

// ---------- 终端样式 ----------
const TTY = !!process.stdout.isTTY;
const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m', italic: '\x1b[3m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
  blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m', gray: '\x1b[90m',
};
const log = (s = '') => console.log(s);
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

/** 显示宽度：CJK 全角算 2，ANSI 转义不算 */
function dw(s) {
  let w = 0;
  for (const ch of stripAnsi(s)) {
    const c = ch.codePointAt(0);
    const wide = c >= 0x1100 && (
      c <= 0x115f ||
      (c >= 0x2e80 && c <= 0x303e) || (c >= 0x3041 && c <= 0x33ff) ||
      (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0xa000 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) ||
      (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) ||
      (c >= 0x1f300 && c <= 0x1f64f) || (c >= 0x1f900 && c <= 0x1f9ff)
    );
    w += wide ? 2 : 1;
  }
  return w;
}

const WIDTH = () => Math.max(48, Math.min(78, (process.stdout.columns || 80) - 1));

/** 省略到指定显示宽度 */
function clip(s, max) {
  if (dw(s) <= max) return s;
  let out = '';
  for (const ch of String(s)) {
    if (dw(out + ch) > max - 1) break;
    out += ch;
  }
  return out + '…';
}

function pad(s, width) {
  const need = width - dw(s);
  return need > 0 ? s + ' '.repeat(need) : s;
}

/** 画一个圆角方框：rows 是 [左, 右] 或单行字符串 */
function box(title, rows, accent = C.cyan) {
  const w = WIDTH();
  const inner = w - 2;
  const head = title ? ` ${title} ` : '';
  const headW = dw(head);
  const top = '╭' + '─'.repeat(Math.max(0, (inner - headW) >> 1)) + head +
    '─'.repeat(Math.max(0, inner - headW - ((inner - headW) >> 1))) + '╮';
  const out = [`${accent}${top}${C.reset}`];
  for (const r of rows) {
    if (r === '---') { out.push(`${accent}├${'─'.repeat(inner)}┤${C.reset}`); continue; }
    const [L, R] = Array.isArray(r) ? r : [r, ''];
    const rw = R ? dw(R) : 0;
    const lw = inner - rw - (R ? 2 : 0) - 2;
    out.push(`${accent}│${C.reset} ${pad(clip(L, Math.max(6, lw)), Math.max(6, lw))}${R ? '  ' + R : ''} ${accent}│${C.reset}`);
  }
  out.push(`${accent}╰${'─'.repeat(inner)}╯${C.reset}`);
  return out.join('\n');
}

function bar(done, total, width = 28) {
  const pct = total ? Math.min(1, done / total) : 0;
  const fill = Math.round(pct * width);
  const col = pct >= 1 ? C.green : C.cyan;
  return `${col}${'█'.repeat(fill)}${C.gray}${'░'.repeat(width - fill)}${C.reset} ${String(Math.round(pct * 100)).padStart(3)}%`;
}

function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m} 分 ${r} 秒` : `${m} 分`;
}

const step = (n, total, title) => {
  log('');
  log(`${C.cyan}${C.bold}  ${n}/${total}${C.reset}  ${C.bold}${title}${C.reset}`);
};
const fail = (msg) => {
  log(`\n${C.red}  ✗ ${msg}${C.reset}`);
  process.exitCode = 1;
};

function stamp() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function stampHuman() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function runScript(file, args) {
  const r = spawnSync(process.execPath, [path.join(__dirname, file), ...args], { stdio: 'inherit' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${file} 执行失败（退出码 ${r.status}）`);
}

// ---------- 目录选择 ----------
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } };

/** 把用户输入整理成绝对路径：去引号、展开 %USERPROFILE% 和 ~ */
function expandPath(input) {
  let s = String(input == null ? '' : input).trim();
  if (/^".*"$/.test(s) || /^'.*'$/.test(s)) s = s.slice(1, -1).trim();
  s = s.replace(/%([^%]+)%/g, (m, k) => process.env[k] || m);
  if (s === '~') s = os.homedir();
  else if (/^~[\\/]/.test(s)) s = path.join(os.homedir(), s.slice(2));
  return path.resolve(s);
}

function subdirCount(p) {
  try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).length; } catch (e) { return 0; }
}

/** 目录可写吗（只读盘/网络盘时报告要换个地方落） */
function canWrite(dir) {
  const probe = path.join(dir, `.album-check-probe-${process.pid}`);
  try { fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe); return true; } catch (e) { return false; }
}

function readJson(file, key) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && j[key] ? String(j[key]) : '';
  } catch (e) { return ''; }
}

function writeJson(file, data) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) { /* 记不住上次选择不影响核对本身 */ }
}

const readLast = () => readJson(LAST_FILE, 'root');
const writeLast = (root) => writeJson(LAST_FILE, { root, at: Date.now() });

/** 候选目录：上次用的 / 默认 / 下载器 output / 系统音乐库 / 常见盘 */
function candidates() {
  const list = [];
  const seen = new Set();
  const add = (p, note) => {
    if (!p) return;
    const abs = expandPath(p);
    const key = abs.toLowerCase();
    if (seen.has(key) || !isDir(abs)) return;
    seen.add(key);
    list.push({ path: abs, note });
  };
  add(readLast(), '上次用的');
  add(DEFAULT_ROOT, '默认');
  add(path.join(ROOT_DIR, 'output'), '下载器的 output');
  add(path.join(os.homedir(), 'Music'), '系统音乐库');
  add('D:\\音乐', '');
  return list;
}

/** Windows 弹「选择文件夹」对话框；取消或失败返回空串 */
function pickFolder() {
  if (process.platform !== 'win32') return '';
  const script = [
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;',
    'Add-Type -AssemblyName System.Windows.Forms;',
    '$d=New-Object System.Windows.Forms.FolderBrowserDialog;',
    "$d.Description='选择要核对的音乐文件夹';",
    '$d.ShowNewFolderButton=$true;',
    "if($d.ShowDialog() -eq 'OK'){[Console]::Out.Write($d.SelectedPath)}",
  ].join(' ');
  const r = spawnSync('powershell', ['-NoProfile', '-STA', '-Command', script], { encoding: 'utf8' });
  return String((r && r.stdout) || '').trim();
}

// ---------- 模式 ----------
const MODES = [
  {
    id: 'full', label: '完整核对',
    hint: '扫描 + 坏文件 + 专辑比对 + 报告',
    intro: '全部做完：读元数据、查坏文件、对照网易云、出报告。',
  },
  {
    id: 'integrity', label: '只查坏文件',
    hint: '不联网，最快',
    intro: '只做解码校验，找出播不全的文件。不联网、不出专辑报告。',
  },
  {
    id: 'audit', label: '只核对曲目',
    hint: '跳过坏文件检测',
    intro: '跳过解码校验，只比对缺歌和时长。',
  },
  {
    id: 'deep', label: '深查坏文件',
    hint: '整段解码，最慢',
    intro: '逐个整段解码，最彻底；全库一两千首要一个多小时。',
  },
];

function modeById(id) {
  return MODES.find((m) => m.id === id) || MODES[0];
}

/**
 * 默认模式。
 * useMemory=true（双击交互）才读上次的选择；拖拽文件夹或脚本调用一律按 flag，
 * 没有 flag 就是完整核对——否则用户上次点了「只查坏文件」，一次拖拽就少跑一半活。
 */
function defaultMode(useMemory) {
  if (ONLY_INTEGRITY) return 'integrity';
  if (DEEP_INTEGRITY) return 'deep';
  if (SKIP_INTEGRITY) return 'audit';
  if (!useMemory) return 'full';
  const remembered = readJson(MODE_FILE, 'mode');
  return modeById(remembered).id;
}

/**
 * 交互提示器：目录和模式要连问两次，必须共用同一个 readline 实例，而且要自己缓冲行。
 *
 * 踩过的坑：① 各开各的 readline —— 第一个实例会把管道里预读的整段输入一起吞掉；
 * ② 直接用 rl.question 也不行 —— 管道一次性读入 "1\n2\n" 时会连触发两次 line 事件，
 *   第二行到达时还没有 pending 回调，就这么丢了。所以这里自己维护行队列。
 */
function makePrompter() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const queue = [];    // 已到达、还没被消费的行
  const waiters = [];  // 等着要行的人
  let closed = false;

  rl.on('line', (line) => {
    if (waiters.length) waiters.shift()(String(line));
    else queue.push(String(line));
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length) waiters.shift()('');
  });

  return {
    ask(question) {
      process.stdout.write(question);
      if (queue.length) return Promise.resolve(queue.shift());
      if (closed) return Promise.resolve('');
      return new Promise((res) => waiters.push(res));
    },
    close() { try { rl.close(); } catch (e) { /* 已关就算了 */ } },
  };
}

/** 选模式：回车 = 上次用的；数字 = 选对应项 */
async function chooseMode(prompter, fallback) {
  const list = MODES;
  const last = modeById(readJson(MODE_FILE, 'mode') || fallback).id;
  const lastIdx = list.findIndex((m) => m.id === last);
  const dft = lastIdx >= 0 ? lastIdx : 0;

  log('');
  log(`${C.bold}这次想做什么${C.reset}`);
  list.forEach((m, i) => {
    const mark = i === dft ? `${C.green}●${C.reset}` : `${C.gray}○${C.reset}`;
    log(`  ${mark} ${C.cyan}${i + 1}${C.reset}) ${pad(m.label, 12)}${C.gray}${m.hint}${C.reset}`);
  });
  log(`${C.gray}  回车 = ${list[dft].label}（选过会记住）${C.reset}`);

  for (;;) {
    const a = String(await prompter.ask('选择：') || '').trim();
    if (!a) return list[dft];
    if (/^\d+$/.test(a)) {
      const i = Number(a) - 1;
      if (list[i]) return list[i];
      log(`${C.yellow}没有第 ${a} 项，重新选${C.reset}`);
      continue;
    }
    return list[dft];
  }
}

/**
 * 决定核对哪个目录：
 * - 带了路径参数（含拖拽）→ 直接用它
 * - 没带参数且在终端里（双击 cmd）→ 列候选，让用户选序号 / 粘路径 / 按 b 弹选择框
 * - 没带参数也不是终端（被别的脚本调）→ 上次用的，没有就用默认
 */
async function chooseRoot(prompter) {
  const arg = String(positional[0] || '').trim();
  if (arg) return expandPath(arg);

  const fallback = expandPath(readLast() || DEFAULT_ROOT);
  if (!prompter) return fallback;

  const list = candidates();
  if (!list.length) list.push({ path: fallback, note: '默认' });

  log('');
  log(`${C.bold}选择要核对的音乐文件夹${C.reset}`);
  list.forEach((it, i) => {
    const extra = [it.note, `${subdirCount(it.path)} 个子文件夹`].filter(Boolean).join(' · ');
    log(`  ${C.cyan}${i + 1}${C.reset}) ${it.path}${C.gray}${extra ? '  ' + extra : ''}${C.reset}`);
  });
  log(`${C.gray}回车 = 第 1 项 · 也可以粘贴/输入任意路径 · 输入 b 打开文件夹选择框${C.reset}`);

  for (;;) {
    const a = String(await prompter.ask('目录：') || '').trim();

    // 直接回车 → 第一项
    if (!a) return list[0].path;

    // b → 系统文件夹选择框
    if (/^b$/i.test(a)) {
      const picked = pickFolder();
      if (picked && isDir(picked)) return picked;
      log(`${C.yellow}没选到有效目录，回退到 1) ${list[0].path}${C.reset}`);
      return list[0].path;
    }

    // 数字 → 候选项
    if (/^\d+$/.test(a)) {
      const i = Number(a) - 1;
      if (list[i]) return list[i].path;
      log(`\n${C.yellow}没有第 ${a} 项，重新选${C.reset}`);
      continue;
    }

    // 其它 → 当成路径
    const p = expandPath(a);
    if (isDir(p)) return p;
    log(`\n${C.yellow}目录不存在：${p}${C.reset}`);
    log(`${C.gray}重新输入，或按 Ctrl+C 退出${C.reset}`);
  }
}

// ---------- 坏文件清单 ----------
function writeBadList(dir, reportDir, integ, root) {
  if (!integ || !integ.badFiles || !integ.badFiles.length) return '';
  const ts = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const statusOf = { broken: '损坏', short: '数据不全', unreadable: '读不出', warn: '可疑' };
  const lines = [
    `坏文件清单  ${stampHuman()}`,
    `目录：${root}`,
    `检测方式：${integ.mode === 'full' ? '整段解码' : '抽样三段解码（命中后整段复检）'}`,
    `共检查 ${integ.total} 个文件，异常 ${integ.badFiles.length} 个`,
    '─'.repeat(60),
    '',
  ];
  integ.badFiles.forEach((f, i) => {
    const label = statusOf[f.status] || f.status;
    const dur = f.duration > 0
      ? `能播 ${ts(f.decoded)} / 全长 ${ts(f.duration)}（丢 ${ts(f.duration - f.decoded)}，完整度 ${f.pct}%）`
      : '连时长都读不出来';
    lines.push(`${i + 1}. [${label}] ${String(f.rel).split(/[\\/]/).pop()}`);
    lines.push(`   ${dur}`);
    if (f.errSample) lines.push(`   错误：${f.errSample}`);
    lines.push(`   路径：${f.path}`);
    lines.push('');
  });
  lines.push('─'.repeat(60));
  lines.push('说明：此清单只是检测结果，没有改动任何文件。');

  const target = path.join(reportDir, `坏文件清单-${stamp()}.txt`);
  try {
    fs.writeFileSync(target, lines.join('\r\n'), 'utf8');
    return target;
  } catch (e) {
    try {
      const alt = path.join(DATA_DIR, `坏文件清单-${stamp()}.txt`);
      fs.writeFileSync(alt, lines.join('\r\n'), 'utf8');
      return alt;
    } catch (e2) { return ''; }
  }
}

// ---------- 开跑 ----------
async function main() {
  const t0 = Date.now();
  const interactive = WANT_ASK || !!(process.stdin.isTTY && process.stdout.isTTY);
  const hasPathArg = !!(positional[0] || '').trim();
  const prompter = interactive ? makePrompter() : null;

  // 双击进来时先选目录、再选模式；拖拽/带参数就直接跑，不问
  let MUSIC_ROOT, mode;
  try {
    MUSIC_ROOT = await chooseRoot(prompter);
    if (!hasPathArg && prompter && !MODE_FIXED) {
      mode = await chooseMode(prompter, defaultMode(true));
      writeJson(MODE_FILE, { mode: mode.id, at: Date.now() }); // 只记交互选的那次
    } else {
      mode = modeById(defaultMode(false));
    }
  } finally {
    // 问完就让出 stdin，后面 spawnSync 的子进程要用
    if (prompter) prompter.close();
  }

  const wantScan = mode.id !== 'integrity';
  const wantIntegrity = mode.id === 'integrity' || mode.id === 'full' || mode.id === 'deep';
  const wantAudit = mode.id !== 'integrity';
  const deep = mode.id === 'deep';

  const rootName = path.basename(MUSIC_ROOT) || MUSIC_ROOT;
  // 报告路径：默认放音乐目录下；--out 既可以是「报告文件」，也可以是「目录」
  // （已存在的目录 / 以 \ 或 / 结尾 / 没有扩展名的新路径）——目录时写到 <目录>/专辑核对报告-<目录名>.html，
  // 两个音乐目录共用一个输出目录也不会互相覆盖。以前直接把目录传给 make-report.js 会 EISDIR 失败。
  let REPORT_PATH;
  if (!OUT_OPT) {
    REPORT_PATH = path.join(MUSIC_ROOT, '专辑核对报告.html');
    if (!canWrite(MUSIC_ROOT)) {
      REPORT_PATH = path.join(DATA_DIR, 'reports', `专辑核对报告-${rootName}-${stamp()}.html`);
      try { fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true }); } catch (e) { /* 写文件那步会报错 */ }
      log(`${C.yellow}该目录不可写，报告改放：${REPORT_PATH}${C.reset}`);
    }
  } else {
    try {
      const p0 = expandPath(OUT_OPT);
      let isDirTarget = /[\\/]$/.test(OUT_OPT);
      let exists = false;
      try {
        const st = fs.statSync(p0);
        exists = true;
        if (st.isDirectory()) isDirTarget = true;
      } catch (e) { /* 不存在：末尾带斜杠才当目录，否则当文件 */ }
      if (!exists && !isDirTarget) {
        // 没有扩展名的新路径：按目录处理更符合直觉（如 --out=E:\音乐\report），有 .html/.htm 才当文件
        if (!path.extname(p0)) isDirTarget = true;
      }
      REPORT_PATH = isDirTarget ? path.join(p0, `专辑核对报告-${rootName}.html`) : p0;
      const outDir = path.dirname(REPORT_PATH);
      if (outDir && !fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
      if (fs.existsSync(REPORT_PATH) && fs.statSync(REPORT_PATH).isDirectory()) {
        throw new Error(`“${REPORT_PATH}” 是一个已存在的目录（已按目录处理仍冲突）`);
      }
    } catch (e) {
      fail(`报告输出位置不可用：${OUT_OPT}（${e.message}）`);
      process.exit(1);
    }
  }
  const headRows = [
    ['目录', `${C.bold}${clip(MUSIC_ROOT, WIDTH() - 10)}${C.reset}`],
    ['模式', `${C.bold}${mode.label}${C.reset}${C.gray} — ${mode.intro}${C.reset}`],
  ];
  if (wantAudit) headRows.push(['报告', `${C.gray}${clip(REPORT_PATH, WIDTH() - 10)}${C.reset}`]);
  headRows.push(['提示', `${C.gray}Ctrl+C 可随时中断${C.reset}`]);
  log('');
  log(box(`音乐专辑核对 · ${rootName}`, headRows));

  if (!isDir(MUSIC_ROOT)) {
    fail(fs.existsSync(MUSIC_ROOT) ? `这不是文件夹：${MUSIC_ROOT}` : `目录不存在：${MUSIC_ROOT}`);
    process.exit(1);
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (e) { /* 数据目录建不了就让它报错在写文件那步 */ }

  const date = stamp();
  // 文件名带上目录指纹：同一天核对不同目录时，快照和结果不会互相覆盖
  const rootTag = require('crypto').createHash('md5').update(MUSIC_ROOT).digest('hex').slice(0, 8);
  const scanFile = path.join(DATA_DIR, `scan-${date}-${rootTag}.json`);
  const auditFile = path.join(DATA_DIR, `album-audit-${date}-${rootTag}.json`);
  const integrityFile = path.join(DATA_DIR, `integrity-${date}-${rootTag}.json`);

  // 实际要跑的步骤数（跳过的不算），先把序号算准
  const plan = [];
  if (wantScan) plan.push('scan');
  if (wantIntegrity) plan.push('integrity');
  if (wantAudit) plan.push('audit');
  if (wantAudit) plan.push('report');
  const TOTAL = plan.length;
  let n = 0;

  try {
    // 1) 扫描
    if (wantScan) {
      step(++n, TOTAL, '扫描本地文件元数据（ffprobe）');
      if (REUSE_SCAN && fs.existsSync(scanFile)) {
        log(`${C.gray}  复用已有快照：${scanFile}${C.reset}`);
      } else {
        runScript('scan-local.js', [MUSIC_ROOT, scanFile]);
      }
    }

    // 2) 损坏检查（只检测，不修复）
    if (wantIntegrity) {
      step(++n, TOTAL, deep ? '深查文件是否损坏（整段解码，慢）' : '检查文件是否损坏（抽样解码，只报不改）');
      if (REUSE_INTEGRITY && fs.existsSync(integrityFile)) {
        log(`${C.gray}  复用已有结果：${integrityFile}${C.reset}`);
      } else {
        const arg = [MUSIC_ROOT, integrityFile];
        if (deep) arg.push('--deep');
        runScript('file-integrity.js', arg);
      }
    }

    // 3) 比对
    if (wantAudit) {
      step(++n, TOTAL, '对照网易云官方专辑（曲目 + 时长）');
      runScript('album-audit.js', [scanFile, auditFile, `--delay=${DELAY}`]);
    }

    // 4) 报告
    if (wantAudit) {
      step(++n, TOTAL, '生成 HTML 报告');
      const hasInteg = fs.existsSync(integrityFile);
      runScript('make-report.js', [auditFile, REPORT_PATH, ...(hasInteg ? [integrityFile] : [])]);
    }

    // ---------- 汇总 ----------
    let integ = null;
    if (wantIntegrity) {
      try { integ = JSON.parse(fs.readFileSync(integrityFile, 'utf8')); } catch (e) { integ = null; }
    }

    const rows = [];
    let badListPath = '';
    if (integ) {
      const badN = integ.broken + integ.short + integ.unreadable;
      const how = integ.mode === 'full' ? '整段解码' : '抽样解码';
      rows.push(['坏文件', `${badN ? C.red + C.bold : C.green}${String(badN).padStart(2)}${C.reset} 个${C.gray}（${how} ${integ.total} 个文件）${C.reset}${badN ? C.red + '  ← 优先处理' + C.reset : ''}`]);
      if (integ.warn) rows.push(['可疑文件', `${C.yellow}${String(integ.warn).padStart(2)}${C.reset} 个${C.gray}（几乎解全，多半是尾部小毛病）${C.reset}`]);
      badListPath = writeBadList(MUSIC_ROOT, path.dirname(REPORT_PATH), integ, MUSIC_ROOT);
    }

    if (wantAudit) {
      const res = JSON.parse(fs.readFileSync(auditFile, 'utf8'));
      const R = res.results || [];
      const cnt = (s) => R.filter((r) => r.status === s).length;
      // 口径与报告一致：只统计「缺歌」这一类目录的缺失曲目，散收/合集的不计
      const missing = R.filter((r) => r.status === 'incomplete').reduce((s, r) => s + (r.missing || []).length, 0);
      const dur = R.reduce((s, r) => s + (r.durationIssues || []).length, 0);
      const dup = R.reduce((s, r) => s + (r.duplicates || []).length, 0);
      rows.push('---');
      rows.push(['完全对得上', `${C.green}${String(cnt('ok')).padStart(2)}${C.reset} 张`]);
      rows.push(['缺歌 / 对不上', `${cnt('incomplete') ? C.red + C.bold : C.green}${String(cnt('incomplete')).padStart(2)}${C.reset} 张${missing ? C.red + `  （共缺 ${missing} 首）` + C.reset : ''}`]);
      if (cnt('duration')) rows.push(['只有时长问题', `${C.yellow}${String(cnt('duration')).padStart(2)}${C.reset} 张${dur ? C.gray + `  （${dur} 条）` + C.reset : ''}`]);
      if (cnt('suspect')) rows.push(['待人工确认', `${C.yellow}${String(cnt('suspect')).padStart(2)}${C.reset} 张`]);
      if (cnt('partial') + cnt('collection')) rows.push(['散装 / 合集', `${C.gray}${String(cnt('partial') + cnt('collection')).padStart(2)}${C.reset} 个`]);
      if (dup) rows.push(['重复文件', `${C.yellow}${String(dup).padStart(2)}${C.reset} 处`]);
    }

    rows.push('---');
    if (wantAudit) rows.push(['报告', `${C.cyan}${clip(REPORT_PATH, WIDTH() - 10)}${C.reset}`]);
    if (badListPath) rows.push(['清单', `${C.cyan}${clip(badListPath, WIDTH() - 10)}${C.reset}`]);

    log('');
    log(box(`核对完成 · 用时 ${fmtDur(Date.now() - t0)}`, rows, C.green));

    const badN = integ ? integ.broken + integ.short + integ.unreadable : 0;
    if (badN) {
      log(`${C.gray}  坏文件清单可直接拿去重新下载或删除，本工具不会动你的文件。${C.reset}`);
    }

    // 记住这次选的目录，下次双击直接用它当默认
    writeLast(MUSIC_ROOT);

    // 自动打开
    if (!NO_OPEN && wantAudit) {
      const { execFile } = require('child_process');
      if (process.platform === 'win32') {
        execFile('cmd', ['/c', 'start', '', REPORT_PATH], () => {});
      } else if (process.platform === 'darwin') {
        execFile('open', [REPORT_PATH], () => {});
      } else {
        execFile('xdg-open', [REPORT_PATH], () => {});
      }
    }
  } catch (e) {
    fail(e.message);
  }
}

main();
