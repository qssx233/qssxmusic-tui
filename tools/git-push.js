#!/usr/bin/env node
'use strict';
/**
 * git-push.js —— 安全推送脚本：只提交/推送「源码与文档」，绝不把个人隐私带上远端。
 *
 * 用法（在项目根目录）：
 *   node tools/git-push.js                      检查 → 暂存白名单 → 隐私扫描 → 提交 → 推送 origin/main
 *   node tools/git-push.js --dry-run            只检查/扫描/报告，不提交也不推送
 *   node tools/git-push.js -m "fix: xxx"        自定义提交说明
 *   node tools/git-push.js --remote <url>       还没配 origin 时顺便添加远端（之后可省略）
 *   node tools/git-push.js --no-push            只提交到本地，不推远端
 *   node tools/git-push.js --help
 *
 * 它做了什么：
 *   1. 前置检查：必须在 main 分支（或 --branch 指定）、没有未完成的 merge/rebase/cherry-pick。
 *   2. 白名单暂存：只 `git add -A` 白名单里的路径（源码/文档/脚本/测试）；
 *      data/ output/ trash/ runtime/ node_modules/ .workbuddy/ references/ resourcepacks/ 等永远不会被加入。
 *   3. 黑名单复查：暂存区里只要出现 data/、*.json 状态文件、*.log、*.bak、.env、密钥、cookie 类文件就直接中止并取消暂存。
 *   4. 隐私 / 凭证扫描：对「暂存内容」与「本次要推送的提交历史」逐行扫描——
 *        vault:v1: 密文、长 cookie/token（MUSIC_U / MUSIC_A / __csrf / sp_dc / accessToken / JWT）、私钥、云厂商 key、
 *        C:\Users\<真实用户名>、OneDrive 路径、已知个人 UID / 昵称 / 邮箱…… 命中即中止并打印文件:行号（值已打码）。
 *   5. 提交作者邮箱保护：若 git 配置的是 qq/163/gmail 等私人邮箱，提交时自动改用 <name>@users.noreply.github.com（可用 --email 指定），
 *      避免邮箱随提交元数据公开；可用 --keep-email 关闭。
 *   6. 提交（没有改动且没有未推送提交就跳过）→ `git push -u origin <branch>`。
 *
 * 退出码：0 成功；1 检查不通过 / 推送失败。
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const GIT = process.platform === 'win32' ? 'git' : 'git';

// ---------- 白名单：只有这些路径允许进入版本库 ----------
const ALLOW = [
  '.gitignore',
  'package.json',
  'package-lock.json',
  'README.md',
  'todo list.md',
  'app.js',
  'index.js',
  'server.js',
  '*.cmd',            // 根目录各启动/工具脚本（GBK+CRLF，cmd-src 转码产物）
  'amll extension',
  'cli',
  'docs',
  'lib',
  'ops',
  'public',
  'tests',
  'tools',
  'transport',
];

// ---------- 黑名单：即使被误加进版本库 / 暂存区，也绝不允许推送 ----------
const DENY_PATH = [
  /^data(\/|$)/i,
  /^output(\/|$)/i,
  /^trash(\/|$)/i,
  /^runtime(\/|$)/i,
  /^node_modules(\/|$)/i,
  /^\.workbuddy(\/|$)/i,
  /^references(\/|$)/i,
  /^resourcepacks(\/|$)/i,
  /^\.git(\/|$)/i,
  /(^|\/)\.env(\..*)?$/i,
  /(^|\/)\.secret\.key$/i,
  /(^|\/)\.vault-mode$/i,
  /(^|\/)(config|accounts|bili-accounts|qishui|library|queue|fm|listen-together|netease-risk|netease-fingerprints|scheduler-state|source-blacklist|errorlog|cookie|cookies|credentials?)\.json$/i,
  /(^|\/)(cookie|cookies|credential|credentials|password|passwd|secret|secrets|token|tokens)(\..*)?$/i,
  /\.(log|bak|tmp|part|dmp|pem|key|p12|pfx|kdbx|sqlite|db|mp3|flac|mp4|zip|7z|rar)$/i,
  /(^|\/)id_rsa/i,
];

// ---------- 隐私 / 凭证扫描规则 ----------
// [规则名, 正则, 允许的假值/占位符（匹配到则不算命中）]
const PRIVACY_RULES = [
  ['vault 密文', /vault:v1:[A-Za-z0-9+/=]{25,}/g],
  ['cookie/token 值', /(MUSIC_U|MUSIC_A|__csrf|sp_dc|spDc|accessToken|developerToken|mediaUserToken|refresh_token|sessionid)\s*[=:]\s*['"]?([A-Za-z0-9%+/=_.\-]{24,})/g,
    (m) => /test|fake|example|xxxx|super-secret|keep-me|placeholder|demo|contract|sample|mock|dummy/i.test(m[2] || '')],
  ['JWT', /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g],
  ['私钥', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ['云 / 平台 API Key', /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9]{24,}|AKIA[0-9A-Z]{16})\b/g],
  ['Windows 个人目录', /[A-Za-z]:[\\/]+Users[\\/]+(?!<|你的用户名|username\b|Public\b|Default\b|user\b)[A-Za-z0-9_.\-]+/gi],
  ['OneDrive 路径', /OneDrive[\\/][^\s'"`)]+/gi],
  // 已知个人 UID / 昵称：拆开拼接，避免本脚本自己带上这些字面量（否则扫描会命中自身）
  ['已知个人 UID / 昵称', new RegExp(['5117' + '945628', '5190' + '401233', '1678' + '843406', '3333' + '391568', '雀' + '食是屑', '不要' + '昵称', 'Chain' + 'eed'].join('|'), 'g')],
  ['私人邮箱', /\b[A-Za-z0-9._%+-]+@(?:qq|163|126|gmail|outlook|hotmail|foxmail|sina|icloud)\.com\b/gi],
];

const PERSONAL_EMAIL_RE = /@(qq|163|126|gmail|outlook|hotmail|foxmail|sina|icloud)\.com$/i;

// ---------- 参数 ----------
function parseArgs(argv) {
  const o = { dryRun: false, noPush: false, help: false, message: '', remote: '', branch: '', email: '', keepEmail: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--no-push') o.noPush = true;
    else if (a === '--keep-email') o.keepEmail = true;
    else if (a === '-m' || a === '--message') o.message = String(argv[++i] || '');
    else if (a.startsWith('--message=')) o.message = a.slice(10);
    else if (a === '--remote') o.remote = String(argv[++i] || '');
    else if (a.startsWith('--remote=')) o.remote = a.slice(9);
    else if (a === '--branch') o.branch = String(argv[++i] || '');
    else if (a.startsWith('--branch=')) o.branch = a.slice(9);
    else if (a === '--email') o.email = String(argv[++i] || '');
    else if (a.startsWith('--email=')) o.email = a.slice(8);
    else if (a.startsWith('-')) { console.error(`未知参数：${a}（--help 查看用法）`); o.help = true; }
  }
  return o;
}

function printHelp() {
  console.log(`
安全推送脚本（只推源码与文档，不推个人隐私）

  node tools/git-push.js                    检查 → 暂存 → 隐私扫描 → 提交 → 推送 origin/main
  node tools/git-push.js --dry-run          只检查/扫描，不提交也不推送
  node tools/git-push.js -m "说明"          自定义提交说明
  node tools/git-push.js --remote <url>     没有 origin 时顺手添加远端仓库地址
  node tools/git-push.js --branch <name>    指定分支（默认 main）
  node tools/git-push.js --no-push          只提交到本地，不推远端
  node tools/git-push.js --email <addr>     指定提交作者邮箱（默认：私人邮箱时换 noreply）
  node tools/git-push.js --keep-email       不替换提交作者邮箱

白名单（只有这些会进版本库）：.gitignore / package*.json / README.md / todo list.md / app.js /
index.js / server.js / 根目录 *.cmd / amll extension / cli / docs / lib / ops / public / tests / tools / transport
黑名单（出现即中止）：data/ output/ trash/ runtime/ node_modules/ .workbuddy/ references/ resourcepacks/、
*.log / *.bak / *.tmp / .env / 密钥文件 / 状态与账号 json。
`);
}

// ---------- git 帮助函数 ----------
function git(args, opts = {}) {
  const full = ['-c', 'core.quotepath=false', ...args];
  return execFileSync(GIT, full, {
    cwd: ROOT,
    encoding: opts.encoding === undefined ? 'utf8' : opts.encoding,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...(opts.env || {}) },
  });
}

function gitOk(args, opts) {
  try { return { ok: true, out: git(args, opts) }; } catch (e) {
    return { ok: false, out: e.stdout ? e.stdout.toString() : '', err: e.stderr ? e.stderr.toString() : (e.message || String(e)) };
  }
}

function norm(p) { return String(p || '').replace(/\\/g, '/'); }

/** 路径是否在白名单内（根目录 *.cmd 只匹配一层） */
function allowedPath(p) {
  const n = norm(p);
  return ALLOW.some((a) => {
    if (a.startsWith('*.')) return !n.includes('/') && n.endsWith(a.slice(1));
    return n === a || n.startsWith(`${a}/`);
  });
}

function denyReason(p) {
  const n = norm(p);
  for (const re of DENY_PATH) if (re.test(n)) return re.toString();
  return '';
}

// 把命中的敏感值打码，控制台/日志里不回显真实内容
function mask(line, start, len) {
  const hit = line.slice(start, start + len);
  const keep = hit.slice(0, Math.min(6, hit.length));
  return keep + '…[' + hit.length + '字符已打码]';
}

function scanText(text, label) {
  const hits = [];
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const [name, re, allow] of PRIVACY_RULES) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) {
        if (allow && allow(m)) continue;
        hits.push({ rule: name, where: `${label}:${i + 1}`, sample: mask(line.trim(), m.index, m[0].length) });
        if (re.lastIndex === m.index) re.lastIndex++;
        break; // 同一行同一规则只记一次
      }
    }
  }
  return hits;
}

function isBinary(buf) { return buf.includes(0); }

// 扫描一段 git 对象里的全部文本文件
function scanTree(rev, label) {
  const hits = [];
  let list;
  if (!rev) {
    list = git(['ls-files', '-z', '--cached']).split('\0').filter(Boolean);
  } else {
    list = git(['ls-tree', '-r', '--name-only', '-z', rev]).split('\0').filter(Boolean);
  }
  for (const f of list) {
    const n = norm(f);
    const dr = denyReason(n);
    if (dr) { hits.push({ rule: '黑名单路径', where: `${label}:${n}`, sample: dr }); continue; }
    let buf;
    try {
      buf = rev ? git(['show', `${rev}:${n}`], { encoding: 'buffer' }) : git(['show', `:${n}`], { encoding: 'buffer' });
    } catch (e) { continue; }
    if (!buf || buf.length > 8 * 1024 * 1024 || isBinary(buf)) continue;
    hits.push(...scanText(buf.toString('utf8'), rev ? `${label} ${n}` : n));
  }
  return hits;
}

function printHits(hits, title) {
  console.error(`\n  [中止] ${title}（共 ${hits.length} 处）：`);
  for (const h of hits.slice(0, 40)) console.error(`    - [${h.rule}] ${h.where}\n        ${h.sample}`);
  if (hits.length > 40) console.error(`    …… 还有 ${hits.length - 40} 处`);
}

function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (opt.help) { printHelp(); return 0; }

  // 1. 前置检查 ----------
  if (!fs.existsSync(path.join(ROOT, '.git'))) {
    console.error('  [错误] 这里不是 git 仓库（找不到 .git）'); return 1;
  }
  const gitDir = path.join(ROOT, '.git');
  for (const f of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    if (fs.existsSync(path.join(gitDir, f))) {
      console.error(`  [错误] 仓库正处于未完成的合并/变基状态（${f}），先处理完再推送`); return 1;
    }
  }
  if (fs.existsSync(path.join(gitDir, 'rebase-merge')) || fs.existsSync(path.join(gitDir, 'rebase-apply'))) {
    console.error('  [错误] 仓库正处于 rebase 中，先处理完再推送'); return 1;
  }
  const br = gitOk(['symbolic-ref', '--short', 'HEAD']);
  if (!br.ok) { console.error('  [错误] 当前是游离 HEAD（detached），先切回分支'); return 1; }
  const branch = opt.branch || br.out.trim() || 'main';
  if (branch !== br.out.trim()) {
    const sw = gitOk(['checkout', branch]);
    if (!sw.ok) { console.error(`  [错误] 切不到分支 ${branch}：${sw.err.trim()}`); return 1; }
  }

  // 2. 远端 ----------
  const remotes = gitOk(['remote']).out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (opt.remote) {
    if (remotes.includes('origin')) {
      const cur = gitOk(['remote', 'get-url', 'origin']).out.trim();
      if (cur !== opt.remote) { console.error(`  [错误] origin 已指向 ${cur}，与 --remote ${opt.remote} 不一致；要换请先 git remote set-url origin <url>`); return 1; }
    } else {
      git(['remote', 'add', 'origin', opt.remote]);
      console.log(`  [远端] 已添加 origin → ${opt.remote}`);
      remotes.push('origin');
    }
  }
  let canPush = remotes.includes('origin');
  if (!canPush && !opt.noPush && !opt.dryRun) {
    console.error('  [提示] 还没有配置远端仓库（git remote add origin <url>）。');
    console.error('         先在 GitHub / Gitee 建一个空仓库，然后运行：');
    console.error('           node tools/git-push.js --remote https://github.com/<你>/<仓库>.git');
    return 1;
  }

  // 3. 已跟踪文件黑名单检查（历史遗留也要拦住） ----------
  const tracked = git(['ls-files', '-z']).split('\0').filter(Boolean).map(norm);
  const badTracked = tracked.filter((p) => denyReason(p));
  if (badTracked.length) {
    printHits(badTracked.map((p) => ({ rule: '黑名单路径（已跟踪）', where: p, sample: denyReason(p) })), '版本库里跟踪了不该推送的文件，先 git rm --cached 掉');
    return 1;
  }

  // 4. 白名单暂存 ----------
  const stagedAll = opt.dryRun ? [] : (git(['add', '-A', '--', ...ALLOW]), git(['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean).map(norm));
  // 防御：暂存区里混进黑名单文件（例如用户手动 git add 了 data/ 下的东西）→ 取消暂存并中止
  const stagedBad = stagedAll.filter((p) => denyReason(p));
  if (stagedBad.length) {
    gitOk(['restore', '--staged', '--', ...stagedBad]);
    printHits(stagedBad.map((p) => ({ rule: '黑名单路径（暂存区）', where: p, sample: denyReason(p) })), '暂存区里有不该推送的文件，已取消暂存');
    return 1;
  }
  // 要扫描的文件：正常模式 = 暂存区（含删除之外的改动）；dry-run = 已跟踪 + 未被忽略且在白名单内的新文件
  const untrackedAllowed = opt.dryRun
    ? git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean).map(norm).filter(allowedPath)
    : [];
  const stagedSet = opt.dryRun ? Array.from(new Set([...tracked, ...untrackedAllowed])) : stagedAll;

  // 5. 暂存内容隐私扫描 ----------
  const indexHits = [];
  for (const f of stagedSet) {
    const n = norm(f);
    let buf;
    if (opt.dryRun) {
      // dry-run 还没 git add：直接读工作区当前内容（索引里是旧版本，会误报已清理的值）
      try { buf = fs.readFileSync(path.join(ROOT, n)); } catch (e) { continue; }
    } else {
      try { buf = git(['show', `:${n}`], { encoding: 'buffer' }); } catch (e) { continue; } // 已删除 / 不在索引
    }
    if (!buf || buf.length > 8 * 1024 * 1024 || isBinary(buf)) continue;
    indexHits.push(...scanText(buf.toString('utf8'), n));
  }
  if (indexHits.length) {
    if (!opt.dryRun && stagedAll.length) gitOk(['restore', '--staged', '--', ...stagedAll]);
    printHits(indexHits, '暂存内容里发现疑似个人隐私 / 凭证，已中止（未提交、未推送）');
    console.error('\n  处理：把上面这些值改成占位符 / 假数据（测试与文档示例请用 1000000001 这类假 UID），再重新运行。');
    return 1;
  }

  // 6. 检查「本次要推送的历史提交」 ----------
  let aheadRevs = [];
  let remoteHasBranch = false;
  if (canPush && !opt.noPush) {
    const ls = gitOk(['ls-remote', '--heads', 'origin', branch]);
    if (ls.ok && ls.out.trim()) remoteHasBranch = true;
  }
  const range = remoteHasBranch ? [`origin/${branch}..${branch}`] : [];
  if (remoteHasBranch) {
    // 需要本地有远端追踪引用；没有 fetch 也能靠 ls-remote 判断存在性，这里用 merge-base 兜底
    const mb = gitOk(['merge-base', 'HEAD', `origin/${branch}`]);
    if (mb.ok) aheadRevs = git(['rev-list', `${mb.out.trim()}..HEAD`]).split(/\r?\n/).filter(Boolean);
    else aheadRevs = git(['rev-list', 'HEAD']).split(/\r?\n/).filter(Boolean);
  } else {
    aheadRevs = git(['rev-list', 'HEAD']).split(/\r?\n/).filter(Boolean);
  }
  const histHits = [];
  for (const rev of aheadRevs) {
    histHits.push(...scanTree(rev, `提交 ${rev.slice(0, 8)}`));
    if (histHits.length > 60) break;
  }
  if (histHits.length) {
    printHits(histHits, '历史提交里发现个人隐私 / 敏感内容，直接 push 会把它们一起带上去');
    console.error('\n  说明：测试/文档里的 UID、本机路径等曾经进过旧提交。');
    console.error('        在项目根目录执行下面三步，把历史重建为干净的单个提交（旧历史保留在本地分支 backup/pre-sanitize）：');
    console.error('          git branch backup/pre-sanitize');
    console.error('          git checkout --orphan clean-main');
    console.error('          git add -A -- .gitignore package.json package-lock.json README.md "todo list.md" app.js index.js server.js *.cmd "amll extension" cli docs lib ops public tests tools transport');
    console.error('          git commit -m "chore: 初始化提交（仅源码与文档，已清理个人隐私）"');
    console.error('          git branch -M main && git push -u origin main');
    return 1;
  }

  // 7. 提交 ----------
  const emailNow = (gitOk(['config', 'user.email']).out || '').trim();
  const nameNow = (gitOk(['config', 'user.name']).out || 'qssx').trim() || 'qssx';
  let commitEmail = emailNow;
  if (opt.email) commitEmail = opt.email;
  else if (!opt.keepEmail && PERSONAL_EMAIL_RE.test(emailNow)) commitEmail = `${nameNow.replace(/[^A-Za-z0-9._-]/g, '') || 'user'}@users.noreply.github.com`;

  let committed = null;
  if (!opt.dryRun) {
    const hasStaged = gitOk(['diff', '--cached', '--quiet']).ok === false;
    if (hasStaged) {
      const stamp = new Date().toLocaleString('zh-CN', { hour12: false }).replace(/[/]/g, '-');
      const msg = opt.message || `chore: 同步源码与文档（${stamp}）`;
      const env = commitEmail && commitEmail !== emailNow ? { GIT_AUTHOR_EMAIL: commitEmail, GIT_COMMITTER_EMAIL: commitEmail } : {};
      if (commitEmail && commitEmail !== emailNow) console.log(`  [邮箱] 提交作者邮箱改用 ${commitEmail}（原 ${emailNow} 属于私人邮箱，避免随提交公开）`);
      const r = gitOk(['commit', '-m', msg], { env });
      if (!r.ok) { console.error(`  [错误] git commit 失败：\n${(r.err || r.out).trim()}`); return 1; }
      committed = git(['rev-parse', '--short', 'HEAD']).trim();
      console.log(`  [提交] ${committed} ${msg}`);
      const stat = gitOk(['show', '--stat', '--oneline', '--format=', 'HEAD']).out.trim().split(/\r?\n/).pop() || '';
      if (stat) console.log(`         ${stat.trim()}`);
    } else {
      console.log('  [提交] 暂存区没有新改动，跳过提交');
    }
  } else {
    console.log(`  [dry-run] 暂存区检查通过：${stagedAll.length} 个文件有改动/待提交；未提交、未推送。`);
  }

  // 8. 推送 ----------
  if (opt.dryRun) { console.log('  [dry-run] 完成，没有做任何提交或推送。'); return 0; }
  if (opt.noPush || !canPush) { console.log('  [完成] 只做了本地提交，没有推送。'); return 0; }

  const pending = Number(gitOk(['rev-list', '--count', remoteHasBranch ? `origin/${branch}..${branch}` : 'HEAD']).out.trim() || 0);
  if (!committed && pending === 0 && remoteHasBranch) {
    console.log(`  [推送] 远端 origin/${branch} 已是最新，无需推送。`);
    return 0;
  }
  const pushed = gitOk(['push', '-u', 'origin', branch]);
  if (!pushed.ok) {
    console.error(`  [推送失败] ${(pushed.err || pushed.out).trim().split(/\r?\n/).slice(-6).join('\n              ')}`);
    console.error('  常见原因：没登录/没权限（首次 HTTPS 推送一般会弹 Git 凭据窗口）、远端仓库不存在、或需要先建空仓库。');
    return 1;
  }
  const url = gitOk(['remote', 'get-url', 'origin']).out.trim();
  console.log(`  [已推送] ${branch} → origin（${url}）`);
  return 0;
}

try {
  process.exitCode = main();
} catch (e) {
  console.error(`  [异常] ${(e && e.message) || e}`);
  process.exitCode = 1;
}
