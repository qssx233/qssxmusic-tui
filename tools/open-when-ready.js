#!/usr/bin/env node
'use strict';
/**
 * 「等服务就绪 → 再开浏览器」独立小工具。
 *
 * 给 .cmd / 外部脚本用：当服务已经在跑（或刚被别的窗口拉起）时，
 * 不要立刻 `start http://...`——页面首屏可能撞上初始化窗口期。
 *
 * 用法：
 *   node tools/open-when-ready.js                 # 默认 5273，就绪后开浏览器
 *   node tools/open-when-ready.js --port=5273
 *   node tools/open-when-ready.js --url=http://localhost:5273 --timeout=30000
 *   node tools/open-when-ready.js --port=5273 --no-open    # 只等待，不开浏览器
 *   node tools/open-when-ready.js --port=5273 --quiet      # 不打印过程
 *
 * 退出码：0 = 已就绪；1 = 等待超时（仍会尝试打开浏览器，除非 --no-open）
 */
const { waitForReady } = require('../lib/ready');

function parseArgs(argv) {
  const o = { port: 5273, url: '', timeout: 20000, interval: 400, open: true, quiet: false };
  for (const a of argv) {
    if (a === '--no-open') o.open = false;
    else if (a === '--open') o.open = true;
    else if (a === '--quiet' || a === '-q') o.quiet = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a.startsWith('--port=')) o.port = Number(a.slice(7)) || o.port;
    else if (a.startsWith('--url=')) o.url = a.slice(6);
    else if (a.startsWith('--timeout=')) o.timeout = Number(a.slice(10)) || o.timeout;
    else if (a.startsWith('--interval=')) o.interval = Number(a.slice(11)) || o.interval;
  }
  if (!o.url) o.url = `http://localhost:${o.port}`;
  return o;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write([
    '等待本地服务就绪后打开浏览器',
    '',
    '  node tools/open-when-ready.js [--port=5273] [--url=...] [--timeout=20000]',
    '                                [--interval=400] [--no-open] [--quiet]',
    '',
  ].join('\n'));
  process.exit(0);
}

const say = (s) => { if (!args.quiet) process.stdout.write(s + '\n'); };

(async () => {
  const t0 = Date.now();
  let lastShown = 0;
  try {
    const r = await waitForReady(args.url, {
      timeout: args.timeout,
      interval: args.interval,
      onTick: ({ attempts }) => {
        // 每 1.5 秒最多提示一次，避免刷屏
        if (Date.now() - lastShown < 1500) return;
        lastShown = Date.now();
        say(`  等待服务就绪…（${Math.round((Date.now() - t0) / 1000)}s，第 ${attempts} 次）`);
      },
    });
    say(`  服务已就绪（${r.ms}ms）`);
    if (args.open) {
      const { openBrowser } = require('../lib/browser');
      openBrowser(args.url);
      say(`  已在浏览器打开 ${args.url}`);
    }
    process.exit(0);
  } catch (e) {
    say(`  [WARN] ${e.message}`);
    if (args.open) {
      const { openBrowser } = require('../lib/browser');
      openBrowser(args.url);
      say(`  仍然尝试打开 ${args.url}（如页面报错，稍后刷新即可）`);
    }
    process.exit(1);
  }
})();
