#!/usr/bin/env node
'use strict';
/**
 * 一键自检（npm run doctor / node tools/doctor.js）
 *
 * 检查项：
 *   1. 全量 node --check 语法检查（lib/ public/ cli/ ops/ transport/ tools/ 入口文件）
 *   2. 程序化入口 index.js 可加载
 *   3. 依赖版本（package.json dependencies 是否已安装）
 *   4. ffmpeg / ffprobe 可执行与版本（含最低版本检查；缺失/过低时提示一键安装）
 *   5. 内存基线：空进程 / index.js / server.js 的 RSS 实测
 *   6. 数据目录 / 下载目录可写、config.json 合法、凭证明文检查
 *   7. 常见端口占用情况（5273 / 8088，仅提示不判失败）
 *   8. 前端 public/ 里所有 /api/* 字面量 与 server.js 实际路由求差集
 *   9. ops 注册表 与 CLI 命令表（catalog.js）差集：ops 声明了 cli 但命令不存在
 *
 * 输出人类可读报告；任一项「✗」则退出码 1。
 * 用法：node tools/doctor.js [--quiet] [--install-ffmpeg]
 *   --install-ffmpeg  先下载官方 ffmpeg 构建（gyan.dev，失败退回 BtbN GitHub）解压到 data/bin/，再体检
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QUIET = process.argv.includes('--quiet');
const rawLog = console.log.bind(console);
const problems = [];
const warnings = [];
const ok = (t) => { if (!QUIET) rawLog(`  ✓ ${t}`); };
const bad = (t) => { problems.push(t); rawLog(`  ✗ ${t}`); };
const warn = (t) => { warnings.push(t); rawLog(`  ! ${t}`); };

function walk(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const ent of entries) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.') || ent.name === '_refactor_backup') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (/\.js$/.test(ent.name)) out.push(full);
  }
  return out;
}

function section(title) {
  if (!QUIET) rawLog(`\n== ${title} ==`);
}

// ---------- 1. 语法检查 ----------
section('语法检查（node --check）');
const checkDirs = ['lib', 'public', 'cli', 'ops', 'transport', 'tools', 'tests'];
const files = new Set(['server.js', 'index.js', 'app.js'].map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f)));
for (const d of checkDirs) for (const f of walk(path.join(ROOT, d))) files.add(f);
let syntaxBad = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
  if (r.status !== 0) {
    syntaxBad++;
    bad(`语法错误：${path.relative(ROOT, f)}\n${(r.stderr || '').trim().split('\n').slice(0, 4).join('\n')}`);
  }
}
if (!syntaxBad) ok(`${files.size} 个 JS 文件语法检查全部通过`);

// ---------- 2. 入口可加载 ----------
section('入口可加载');
const load = spawnSync(process.execPath, ['-e', "require('./index.js'); console.log('loaded')"], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
if (load.status === 0 && /loaded/.test(load.stdout)) ok('index.js 可加载');
else bad(`index.js 加载失败：${(load.stderr || load.stdout || '').trim().split('\n').slice(-3).join(' | ')}`);

// ---------- 3. 依赖版本 ----------
section('依赖');
let pkg = {};
try { pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')); } catch (e) { bad('package.json 读取失败'); }
for (const [name, range] of Object.entries(pkg.dependencies || {})) {
  let ver = '';
  try { ver = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', name, 'package.json'), 'utf8')).version; } catch (e) { /* 未安装 */ }
  if (ver) ok(`${name} ${ver}（要求 ${range}）`);
  else bad(`依赖未安装：${name}（要求 ${range}）`);
}
ok(`Node ${process.version}（${process.platform}/${process.arch}）`);

// ---------- 4. ffmpeg / ffprobe ----------
section('外部工具');
try {
  const ff = require(path.join(ROOT, 'lib/ffmpeg'));
  const resolved = ff.resolve(true);
  const installHint = process.platform === 'win32' || process.platform === 'linux'
    ? '（可运行 node tools/doctor.js --install-ffmpeg 一键下载官方构建到 data/bin/）' : '';
  for (const [label, bin] of [['ffmpeg', resolved.FFMPEG], ['ffprobe', resolved.FFPROBE]]) {
    const r = spawnSync(bin, ['-version'], { encoding: 'utf8', timeout: 8000 });
    const ver = (r.stdout || '').split('\n')[0].trim();
    if (r.status === 0 && ver) {
      const vOk = ff.versionOk(ver);
      if (vOk) ok(`${label}: ${ver}（${bin}）`);
      else warn(`${label} 版本过低：${ver}（最低要求 ${ff.MIN_VERSION}）${installHint}`);
    } else {
      warn(`${label} 不可用或未找到：${bin}${installHint}`);
    }
  }
} catch (e) {
  warn(`ffmpeg 探测失败：${e.message}`);
}

// ---------- 内存基线（RSS）----------
section('内存基线（RSS，child 进程实测）');
try {
  const self = process.memoryUsage();
  rawLog(`  · doctor 自身：rss ${(self.rss / 1048576).toFixed(1)}MB · heapUsed ${(self.heapUsed / 1048576).toFixed(1)}MB`);
  const probes = [
    ['空进程', ''],
    ['index.js（程序化入口）', "require('./index.js');"],
    ['server.js（含 express 路由，不监听）', "require('./server.js');"],
  ];
  for (const [label, code] of probes) {
    const js = `${code}const m=process.memoryUsage();require('fs').writeSync(1, JSON.stringify({rss:m.rss,heapUsed:m.heapUsed,heapTotal:m.heapTotal,external:m.external})+'\\n');process.exit(0);`;
    const r = spawnSync(process.execPath, ['--disable-warning=DEP0169', '-e', js], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    const line = String(r.stdout || '').trim().split('\n').filter((x) => x.startsWith('{')).pop();
    if (r.status === 0 && line) {
      const m = JSON.parse(line);
      rawLog(`  · ${label}：rss ${(m.rss / 1048576).toFixed(1)}MB · heapUsed ${(m.heapUsed / 1048576).toFixed(1)}MB · heapTotal ${(m.heapTotal / 1048576).toFixed(1)}MB`);
    } else rawLog(`  ! ${label} 基线测不出来（exit ${r.status}）`);
  }
} catch (e) {
  warn(`内存基线探测失败：${e.message}`);
}

// ---------- 5. 目录与配置 ----------
section('目录与配置');
try {
  const config = require(path.join(ROOT, 'lib/config'));
  for (const [label, dir] of [['data 目录', config.DATA_DIR], ['下载目录', config.DEFAULT_OUTPUT]]) {
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      ok(`${label}可写：${dir}`);
    } catch (e) { bad(`${label}不可写：${dir}（${e.message}）`); }
  }
  if (fs.existsSync(config.CONFIG_PATH)) {
    try {
      const stored = JSON.parse(fs.readFileSync(config.CONFIG_PATH, 'utf8'));
      ok('config.json 是合法 JSON');
      // 凭证明文检查：敏感字段要么为空，要么是 vault:v1:… 密文
      try {
        const vault = require(path.join(ROOT, 'lib/secret-vault'));
        const get = (o, p) => String(p).split('.').reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), o);
        const plain = [];
        let encrypted = 0;
        for (const p of vault.SENSITIVE_PATHS) {
          const v = get(stored, p);
          if (typeof v !== 'string' || !v) continue;
          if (vault.isSealed(v)) encrypted++;
          else if (!p.startsWith('qishui.')) plain.push(p);
        }
        if (plain.length) warn(`config.json 里仍有 ${plain.length} 项明文凭证（${plain.join('、')}）：下次服务加载配置时会自动加密，或手动触发一次 config.load()`);
        else ok(`凭证均为加密存储（${encrypted} 项，后端 ${vault.status().backendText}）`);
      } catch (e) { /* 保险箱不可用不阻塞体检 */ }
    } catch (e) { bad(`config.json 不是合法 JSON：${e.message}`); }
  } else ok('config.json 尚未创建（使用默认配置）');
} catch (e) {
  bad(`配置模块读取失败：${e.message}`);
}

// ---------- 6. 端口占用（提示） ----------
section('端口占用（仅提示）');
const net = require('net');
function probePort(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.setTimeout(400);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('timeout', () => { s.destroy(); resolve(false); });
    s.once('error', () => resolve(false));
  });
}

// ---------- 7/8 需要加载 server.js 与 catalog ----------
async function main() {
  // --install-ffmpeg：先把官方构建下载到 data/bin/，再做常规体检
  if (process.argv.includes('--install-ffmpeg')) {
    section('安装 ffmpeg 到 data/bin/');
    try {
      const inst = require(path.join(ROOT, 'lib/ffmpeg-install'));
      let lastPct = -1;
      const r = await inst.installFfmpeg({
        log: (m) => rawLog(`  ${m}`),
        onProgress: (p) => {
          if (p.pct - lastPct >= 10 || p.pct === 100) { lastPct = p.pct; rawLog(`  … ${p.pct}%${p.total ? `（${(p.got / 1048576).toFixed(1)} / ${(p.total / 1048576).toFixed(1)} MB）` : ''}`); }
        },
      });
      if (r.ok) {
        ok(`已安装到 ${r.binDir}：${r.version}`);
        if (!r.versionOk) warn(`下载到的版本低于最低要求 ${r.minVersion}`);
      } else bad(`ffmpeg 安装失败：${r.error}`);
    } catch (e) {
      bad(`ffmpeg 安装异常：${e.message}`);
    }
    try { require(path.join(ROOT, 'lib/ffmpeg')).resolve(true); } catch (e) { /* ignore */ }
  }

  for (const p of [5273, 8088]) {
    const busy = await probePort(p);
    if (busy) rawLog(`  ! 端口 ${p} 已被占用（可能已有服务在运行）`);
  }

  section('前端 /api/* 调用 vs 服务端路由');
  let routeList = [];
  try {
    // server.js 会 hookConsole 接管 console：先静音，报告统一走 rawLog
    try { require(path.join(ROOT, 'lib/logger')).setConsoleMuted(true); } catch (e) { /* 忽略 */ }
    const srv = require(path.join(ROOT, 'server.js'));
    const stack = (srv.app.router && srv.app.router.stack) || [];
    for (const layer of stack) {
      if (!layer || !layer.route) continue;
      const p = layer.route.path;
      if (typeof p === 'string' && p.startsWith('/api')) routeList.push(p);
    }
    ok(`服务端已注册 ${routeList.length} 条 /api 路由`);
  } catch (e) {
    bad(`server.js 加载失败，无法比对路由：${e.message}`);
  }
  if (routeList.length) {
    const feFiles = ['public/app.js', 'public/bili.js', 'public/index.html', 'public/js/core.js', 'public/js/debug.js', 'public/js/toolbox.js']
      .map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f));
    const literals = new Set();
    for (const f of feFiles) {
      const src = fs.readFileSync(f, 'utf8');
      const re = /['"`](\/api\/[A-Za-z0-9_/-]+)/g;
      let m;
      while ((m = re.exec(src))) literals.add(m[1]);
    }
    const routeRe = routeList.map((r) => {
      const clean = r.replace(/\/:[A-Za-z0-9_]+/g, '/__param__').replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === '_' ? '_' : `\\${ch}`));
      const pat = '^' + clean.replace(/__param__/g, '[^/]+').replace(/\\\*/g, '.*') + '(?:/.*)?$';
      return new RegExp(pat);
    });
    const missing = [];
    for (const rawLit of literals) {
      const lit = rawLit.replace(/\/+$/, '') || '/api';
      if (routeRe.some((re) => re.test(lit))) continue;
      // 模板拼接的路径（如 `/api/task/${id}`）提取后只剩前缀 `/api/task/`，按前缀匹配
      if (rawLit.endsWith('/') && routeList.some((r) => r.startsWith(rawLit) || r.startsWith(lit + '/'))) continue;
      missing.push(rawLit);
    }
    if (missing.length) bad(`前端调用但服务端没有对应路由（${missing.length}）：${missing.join('、')}`);
    else ok(`前端 ${literals.size} 个 /api 字面量都有对应服务端路由`);
  }

  section('ops 注册表 vs CLI 命令表');
  try {
    const { createApp } = require(path.join(ROOT, 'app.js'));
    const appCtx = createApp();
    const ops = appCtx.ops.list();
    const full = ops.map((o) => appCtx.ops.describe(o.name));
    const catalog = require(path.join(ROOT, 'lib/cli/catalog.js'));
    const cliNames = new Set([...Object.values(catalog.COMMAND_ALIAS), ...Object.keys(catalog.COMMAND_DOCS || {})]);
    const missingCli = [];
    for (const op of full) {
      if (!op.cli) continue;
      const cmds = Array.isArray(op.cli) ? op.cli : [op.cli];
      for (const c of cmds) if (!cliNames.has(c)) missingCli.push(`${op.name} → /${c}`);
    }
    if (missingCli.length) bad(`ops 声明了 CLI 命令但 catalog 里不存在：${missingCli.join('、')}`);
    else ok(`ops 共 ${ops.length} 个，声明的 CLI 命令全部存在`);
    // 元数据驱动文档：docs/ops.md 必须与注册表 schema 生成的完全一致
    try {
      const gen = require(path.join(ROOT, 'tools/gen-ops.js'));
      const expect = gen.renderOpsDoc(appCtx);
      const actual = fs.existsSync(gen.OUT) ? fs.readFileSync(gen.OUT, 'utf8') : '';
      if (actual !== expect) bad('docs/ops.md 已过期（运行 npm run docs:ops 更新）');
      else ok('docs/ops.md 与 ops 注册表一致（元数据驱动文档）');
      try {
        const wantCli = gen.renderOpsCliDoc(appCtx);
        const haveCli = fs.existsSync(gen.CLI_OUT) ? fs.readFileSync(gen.CLI_OUT, 'utf8') : '';
        const wantApi = gen.renderApiSection(appCtx);
        const haveApi = fs.existsSync(gen.API_OUT) ? fs.readFileSync(gen.API_OUT, 'utf8') : '';
        if (haveCli !== wantCli) bad('docs/ops-cli.md 已过期（运行 npm run docs:ops 更新）');
        else if (!haveApi.includes(wantApi)) bad('docs/api.md 的 ops-schema 章节已过期');
        else ok('docs/ops-cli.md 与 docs/api.md ops 章节均由 schema 生成且一致');
      } catch (e) { warn('CLI/API 生成文档校验失败：' + e.message); }
    } catch (e) { warn('docs/ops.md 校验失败：' + e.message); }
    // 文档覆盖：docs/cli.md 至少提到命令名
    try {
      const cliDoc = fs.readFileSync(path.join(ROOT, 'docs/cli.md'), 'utf8');
      const undocumented = [];
      for (const op of full) {
        if (!op.cli) continue;
        const first = Array.isArray(op.cli) ? op.cli[0] : op.cli;
        if (!new RegExp(`[/\\\`]${first}\\b`).test(cliDoc)) undocumented.push(`${op.name}（/${first}）`);
      }
      if (undocumented.length) warn(`docs/cli.md 未明确提及：${undocumented.join('、')}`);
      else ok('ops 对应的 CLI 命令在 docs/cli.md 中均有记录');
    } catch (e) { warn('docs/cli.md 读取失败，跳过文档覆盖检查'); }
  } catch (e) {
    bad(`ops 注册表检查失败：${e.message}`);
  }

  // ---------- 汇总 ----------
  rawLog('\n===== doctor 汇总 =====');
  rawLog(`问题 ${problems.length} 项，警告 ${warnings.length} 项`);
  if (problems.length) {
    for (const p of problems) rawLog(`  ✗ ${p}`);
    process.exitCode = 1;
  } else {
    rawLog('  ✓ 全部关键检查通过');
  }
}

main().catch((e) => {
  console.error('doctor 异常：', e);
  process.exitCode = 1;
});
