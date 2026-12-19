'use strict';
/**
 * 终端小工具（cmd / Git Bash 通用）：颜色、宽度、圆角方框、进度条、行缓冲提问器。
 * 视觉与 album-check.js 保持一致，抽出来给新脚本复用。
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');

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
      c <= 0x115f || (c >= 0x2e80 && c <= 0x303e) || (c >= 0x3041 && c <= 0x33ff) ||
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

/** 圆角方框：rows 可以是 [左, 右] 也可以是一整行字符串；'---' 画分隔线 */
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

function bar(done, total, width = 26) {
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

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } };

/** 去引号、展开 %VAR% 与 ~ */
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

/** 统计目录下音频数量（用于估算耗时，跳过回收站目录） */
function countAudio(p, exts = /\.(flac|mp3|m4a|wav|ape|ogg|aac|opus|wma|wv|dsf|dff|aiff?|alac|mp4)$/i) {
  let n = 0;
  const walk = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const q = path.join(dir, e.name);
      if (e.isDirectory()) { if (!/^\._|^\.git/.test(e.name)) walk(q); }
      else if (exts.test(e.name)) n++;
    }
  };
  walk(p);
  return n;
}

function readJson(file, key) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && (key ? j[key] : j) || '';
  } catch (e) { return ''; }
}

function writeJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) { /* 记不住上次选择不影响主流程 */ }
}

/** Windows 弹「选择文件夹」对话框；取消或失败返回空串 */
function pickFolder(desc = '选择音乐文件夹') {
  if (process.platform !== 'win32') return '';
  const script = [
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;',
    'Add-Type -AssemblyName System.Windows.Forms;',
    '$d=New-Object System.Windows.Forms.FolderBrowserDialog;',
    `$d.Description='${desc}';`,
    '$d.ShowNewFolderButton=$true;',
    "if($d.ShowDialog() -eq 'OK'){[Console]::Out.Write($d.SelectedPath)}",
  ].join(' ');
  const r = spawnSync('powershell', ['-NoProfile', '-STA', '-Command', script], { encoding: 'utf8' });
  return String((r && r.stdout) || '').trim();
}

/**
 * 行缓冲提问器：连续问多次时共用一个 readline 实例，并自己维护「行队列」。
 * 管道一次性喂入 "1\n2\n" 时，line 事件会连发两次，第二个可能没有等待者，需要先入队。
 */
function makePrompter() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const queue = [];
  const waiters = [];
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
    close() { try { rl.close(); } catch (e) { /* ignore */ } },
  };
}

module.exports = {
  C, log, dw, WIDTH, clip, pad, box, bar, fmtDur,
  isDir, expandPath, subdirCount, countAudio, readJson, writeJson, pickFolder, makePrompter,
};
