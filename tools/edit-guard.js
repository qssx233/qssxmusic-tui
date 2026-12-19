#!/usr/bin/env node
'use strict';
/**
 * 并发编辑协调（tools/edit-guard.js）—— 长任务改代码前的轻量护栏。
 *
 *   node tools/edit-guard.js lock "说明"            占用编辑锁（目录 mkdir 原子操作）
 *   node tools/edit-guard.js check                  对比锁里的文件快照与当前 mtime/size
 *   node tools/edit-guard.js touch                  更新快照（确认并行改动已合并后）
 *   node tools/edit-guard.js unlock                 释放锁
 *
 * 锁放在 .workbuddy/edit-lock.json，超过 2 小时自动视为过期（可用 --ttl=分钟 覆盖）。
 * 只做告警，不会自动覆盖/合并任何文件 —— 真冲突必须人工确认。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LOCK = path.join(ROOT, '.workbuddy', 'edit-lock.json');
const argv = process.argv.slice(2);
const cmd = (argv[0] || '').toLowerCase();
const arg = (name, def) => {
  const hit = argv.find((x) => x.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};
const DEFAULT_FILES = [
  'README.md', 'docs/CHANGELOG.md', 'docs/work-log.md', 'docs/README.md', 'docs/references.md',
  'docs/api.md', 'docs/ops.md', 'docs/ops-cli.md', 'todo list.md',
  'server.js', 'index.js', 'app.js', 'package.json',
  'lib/cli/commands.js', 'public/app.js',
];
const ttlMs = Math.max(1, Number(arg('ttl', 120))) * 60000;

function read() {
  try { return JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch (e) { return null; }
}
function write(obj) {
  fs.mkdirSync(path.dirname(LOCK), { recursive: true });
  fs.writeFileSync(LOCK, JSON.stringify(obj, null, 2), 'utf8');
}
function fingerprint(rel) {
  try {
    const st = fs.statSync(path.join(ROOT, rel));
    return `${st.mtimeMs}:${st.size}`;
  } catch (e) { return 'MISSING'; }
}
function snapshot(files) {
  const out = {};
  for (const f of files) out[f] = fingerprint(f);
  return out;
}
function die(msg) { console.error(msg); process.exitCode = 1; }

if (cmd === 'lock') {
  const old = read();
  if (old && Date.now() - old.at < ttlMs) {
    die(`编辑锁已被占用：${old.owner || '?'}（${old.note || '无说明'}，${new Date(old.at).toLocaleString()}）\n确认对方结束后再 lock，或先 check 看是否有并行改动。`);
  } else if (old) {
    console.log(`忽略过期锁（${new Date(old.at).toLocaleString()}）`);
  }
  const files = String(arg('files', DEFAULT_FILES.join(','))).split(',').map((x) => x.trim()).filter(Boolean);
  write({ at: Date.now(), pid: process.pid, owner: `${process.env.USERNAME || process.env.USER || 'unknown'}@${require('os').hostname()}`, note: argv.slice(1).filter((x) => !x.startsWith('--')).join(' ') || '无说明', files, snapshot: snapshot(files) });
  console.log(`已加编辑锁：${LOCK}（${files.length} 个文件，${arg('ttl', 120)} 分钟后过期）`);
} else if (cmd === 'check') {
  const cur = read();
  if (!cur) return die('没有编辑锁，先运行 node tools/edit-guard.js lock "说明"');
  const expired = Date.now() - cur.at >= ttlMs;
  const changed = (cur.files || []).filter((f) => fingerprint(f) !== cur.snapshot[f]);
  if (expired) console.log(`⚠ 锁已过期（${new Date(cur.at).toLocaleString()}）`);
  if (changed.length) {
    console.log('⚠ 锁持有期间这些文件被并行改动过：');
    for (const f of changed) console.log(`  - ${f}（${cur.snapshot[f]} → ${fingerprint(f)}）`);
    console.log('先确认/合并对方的改动，再 touch 更新快照，别直接覆盖。');
    process.exitCode = 1;
  } else {
    console.log(`✓ ${(cur.files || []).length} 个受保护文件与锁快照一致（${new Date(cur.at).toLocaleString()}）`);
  }
} else if (cmd === 'touch') {
  const cur = read();
  if (!cur) return die('没有编辑锁');
  write({ ...cur, snapshot: snapshot(cur.files || []) });
  console.log('已刷新文件快照');
} else if (cmd === 'unlock') {
  const cur = read();
  if (!cur) return die('没有编辑锁');
  const changed = (cur.files || []).filter((f) => fingerprint(f) !== cur.snapshot[f]);
  fs.unlinkSync(LOCK);
  console.log(`已释放编辑锁${changed.length ? `（注意：${changed.length} 个文件在锁内被改动过）` : ''}`);
} else {
  console.log('用法：node tools/edit-guard.js lock|check|touch|unlock [--ttl=分钟] [--files=a,b] ["说明"]');
  process.exitCode = 1;
}
