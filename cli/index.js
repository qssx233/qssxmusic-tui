#!/usr/bin/env node
'use strict';
/**
 * 源码启动入口（取代「先编译 exe 再运行」）：
 *
 *   npm start                 # = node cli/index.js，带全屏 CLI + 日志面板，自动开浏览器
 *   node cli/index.js         # 同上
 *   node cli/index.js --no-tui        # 普通命令行模式（日志直接滚屏，可交互）
 *   node cli/index.js --no-open       # 不自动开浏览器
 *   node cli/index.js --port=5274     # 换端口
 *   node cli/index.js --level=debug   # 启动即开 debug 日志
 *   node cli/index.js --no-tui --exec="/s 晴天"   # 跑一条命令就退出（自动化/自测）
 *
 * 纯 HTTP（旧行为）：node server.js
 * 纯代码调用：      const nm = require('D:/P/projects/neteast music');
 */
const path = require('path');

/**
 * 重启整个后端：拉起一个全新的 CLI 进程，继承当前启动参数。
 * 调用前必须已经完成收尾（停 TUI/播放器/AMLL/HTTP），把端口让出来。
 *
 * 两种重启方式：
 *   1) 外层启动器（启动CLI版.cmd）设了 QSSX_RESTART_LOOP=1：
 *      CLI 只以 RESTART_EXIT_CODE 退出，由批处理在同一个终端窗口里
 *      重新执行 node cli/index.js。这样窗口不会关闭、也不会卡在 pause。
 *   2) 直接 node/npm start：没有外层启动器，才由 CLI 自己 spawn 一个
 *      detached 子进程接管终端（仍继承 stdio）。
 */
const RESTART_EXIT_CODE = 75;

function restartProcess(args) {
  if (process.env.QSSX_RESTART_LOOP === '1') return null; // 交给外层启动器
  const { spawn } = require('child_process');
  const argv = [];
  if (args.port) argv.push(`--port=${args.port}`);
  if (args.host && args.host !== '127.0.0.1') argv.push(`--host=${args.host}`);
  if (!args.tui) argv.push('--no-tui');
  if (!args.art) argv.push('--no-art');
  if (args.quiet) argv.push('--quiet');
  if (args.level) argv.push(`--level=${args.level}`);
  if (args.open) argv.push('--open');
  if (args.noWeb) argv.push('--no-web');
  // detached + unref：新进程脱离旧进程组，旧进程退出不会把它一起带走
  // 调试：设了 QSSX_RESTART_LOG 就把新进程输出写进该文件（默认继承原终端）
  const logFile = process.env.QSSX_RESTART_LOG;
  let stdio = 'inherit';
  let logFd = null;
  if (logFile) {
    const fs = require('fs');
    logFd = fs.openSync(logFile, 'a');
    stdio = ['ignore', logFd, logFd];
  }
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js'), ...argv], {
    cwd: process.cwd(),
    stdio,
    detached: true,
    env: {
      ...process.env,
      QSSX_RESTARTED: '1',
      // 和启动脚本/npm scripts 保持一致：屏蔽依赖内部 url.parse 的 DEP0169 警告
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --disable-warning=DEP0169`.trim(),
    },
  });
  if (logFd !== null) { try { require('fs').closeSync(logFd); } catch (e) { /* 忽略 */ } }
  child.once('error', (e) => {
    process.stderr.write(`\n  [重启失败] 拉起新进程失败：${e.message}\n\n`);
  });
  child.unref();
  return child.pid;
}

/**
 * 旧进程退出前不再打印「已退出」，交给新进程接管终端。
 * 外层启动器靠这个退出码判断"要重启而不是要 pause 关窗"。
 */
function exitForRestart(message) {
  const done = () => process.exit(RESTART_EXIT_CODE);
  if (message) {
    // 先把提示刷出去再退出，否则 process.exit 会截断 stdout
    let finished = false;
    process.stdout.write(message, () => { finished = true; done(); });
    setTimeout(() => { if (!finished) done(); }, 500).unref();
  } else done();
}

function parseArgs(argv) {
  const o = {
    // open 默认 false：启动 CLI 不再自动弹浏览器（需要时加 --open）
    port: null, host: '127.0.0.1', open: false, tui: true, level: '', exec: '', help: false, quiet: false, art: true,
    // noWeb：纯 CLI 模式，不启动内置 HTTP 服务（也不 require server.js）
    noWeb: false,
    // 打错的参数不能默默吞掉：以前 `--exe="status"`、`--port=abc` 会直接按默认值启动，
    // 用户以为命令生效了。收集起来，logger 接管后逐条提示。
    unknown: [], bad: [],
  };
  const take = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('-')) {
      o.bad.push(`${flag} 缺少值`);
      return '';
    }
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => take(a, i++);
    if (a === '--') continue;
    if (a === '--no-open') o.open = false;
    else if (a === '--open') o.open = true;
    else if (a === '--no-web') o.noWeb = true;
    else if (a === '--web') o.noWeb = false;
    else if (a === '--no-tui') o.tui = false;
    else if (a === '--tui') o.tui = true;
    else if (a === '--no-art') o.art = false;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--port' || a.startsWith('--port=')) {
      const raw = a === '--port' ? next() : a.slice(7);
      if (raw === '' && a === '--port') { /* take() 已经提示「缺少值」 */ }
      else if (!/^\d+$/.test(String(raw || '').trim()) || Number(raw) <= 0 || Number(raw) > 65535) {
        o.bad.push(`--port=${raw === '' ? '（空）' : raw} 不是有效端口（1~65535）`);
      } else o.port = Number(raw);
    } else if (a === '--host' || a.startsWith('--host=')) {
      const v = a === '--host' ? next() : a.slice(7);
      if (v) o.host = v;
      else if (a !== '--host') o.bad.push('--host 缺少地址（例：--host=0.0.0.0）');
    } else if (a === '--level' || a.startsWith('--level=')) {
      const v = a === '--level' ? next() : a.slice(8);
      if (v === '' && a === '--level') { /* take() 已经提示 */ }
      else if (!/^(debug|info|warn|error)$/i.test(String(v || '').trim())) {
        o.bad.push(`--level=${v || '（空）'} 无效（可选 debug / info / warn / error）`);
      } else o.level = String(v).toLowerCase();
    } else if (a === '--exec' || a.startsWith('--exec=')) {
      o.exec = a === '--exec' ? next() : a.slice(7);
    } else if (a.startsWith('-')) {
      o.unknown.push(a);
    } else {
      // 裸词（既不是选项也不是选项值）：不是本程序的用法，记一笔
      o.unknown.push(a);
    }
  }
  return o;
}

function printHelp() {
  process.stdout.write(`
  网易云本地下载器 —— 源码启动 / CLI

  用法
    npm start [-- 选项]                启动 CLI（默认：全屏日志面板，不自动开浏览器）
    node cli/index.js [选项]
    node server.js                     只起 HTTP 服务（旧行为，无 CLI）
    node cli/index.js --help           显示本帮助

  选项
    --port=<number>     HTTP 端口（默认 5273；裸跑 server.js 是 8088）
    --host=<ip>         监听地址（默认 127.0.0.1 仅本机；填 0.0.0.0 开放局域网，会生成访问令牌）
    --open              启动就绪后自动打开浏览器（默认不开）
    --no-tui            不用全屏面板，改成普通命令行模式
    --no-web            纯 CLI 模式：不启动内置 HTTP 服务（也可在配置里设 cli.noWeb=true）
                        关闭后依赖 HTTP 的功能不可用：AMLL 同步、动态封面插件（/api/cover-*）、手机网页端、/open
    --web               强制启动 HTTP 服务（覆盖配置 cli.noWeb=true）
    --no-art            启动画面不画点阵图（状态与一言照常）
    --level=<level>     启动时的日志级别：debug / info / warn / error
    --exec="<命令>"     执行一条 CLI 命令后退出（配合 --no-tui 做自动化）
    --quiet             不打印启动画面
    -h, --help          显示帮助

  CLI 里输入 /help 可查看全部命令与快捷键（/help all 看全部，/help <命令> 看单个）。
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printHelp(); return; }

  // 尽早接管 console，让启动阶段的日志也能进缓冲/落盘
  const logger = require('../lib/logger');
  logger.hookConsole();
  if (args.level) logger.setLevel(args.level);
  // 参数打错别静默：直接说哪条不认识/哪里不对，然后按默认值继续跑
  for (const m of args.bad || []) logger.child('cli').warn(`[参数] ${m}`);
  if (args.unknown && args.unknown.length) {
    logger.child('cli').warn(`[参数] 忽略未知参数：${args.unknown.join(' ')}（--help 查看用法）`);
  }

  const api = require('../index.js');
  const { createCommands } = require('../lib/cli/commands');

  // TUI 模式必须静音控制台：否则 console.log 会把全屏界面撕开
  const useTui = args.tui && !!process.stdout.isTTY;
  if (useTui) logger.setConsoleMuted(true);

  // ---------- 起服务（--no-web / config.cli.noWeb 时完全不触碰 server.js）----------
  // 端口优先级：命令行 --port > 环境变量 PORT > config.appPort（0=未设）> 5273
  const cliCfg = api.config.get().cli || {};
  // 环境变量 NETEASE_CLI_NO_WEB=1 也可强制纯 CLI（自动化 / 低内存场景）
  const noWeb = args.noWeb || !!cliCfg.noWeb || process.env.NETEASE_CLI_NO_WEB === '1';
  const configuredPort = Number(api.config.get().appPort) || 0;
  const port = args.port || Number(process.env.PORT) || (configuredPort > 0 ? configuredPort : 0) || 5273;
  let started = { url: '', port: 0, lan: '', token: '' };
  if (noWeb) {
    logger.child('cli').info('CLI-only 模式（--no-web / config cli.noWeb）：不启动内置 HTTP 服务，也不加载 server.js');
    logger.child('cli').info('注意：依赖 HTTP 的功能不可用 —— AMLL 同步、动态封面插件（/api/cover-*）、手机网页端、/open；其余下载 / 试听 / 音乐库命令照常');
    if (args.open) logger.child('cli').warn('--open 在 --no-web 模式下无效（没有网页端可打开）');
  } else {
    try {
      started = await api.server.start({ port, host: args.host, quiet: true });
    } catch (e) {
      logger.setConsoleMuted(false);
      process.stderr.write(`\n  [启动失败] ${e.message}\n\n`);
      process.exitCode = 1;
      return;
    }
  }
  const url = started.url || '';
  if (url) {
    logger.child('cli').info(`HTTP 服务已监听：${url}${started.lan ? `（局域网 http://${started.lan}:${started.port}${started.token ? `/?token=${started.token}` : ''}）` : ''}`);
  }
  logger.child('cli').info(`下载目录：${api.config.get().downloadDir}`);

  // 一起听房间消息：对面（官方 App / 另一账号）发来的文本实时进日志面板 / 终端。
  // WebUI 走 SSE /api/listen-together/events 的 chat 事件；CLI 与后端同进程，直接订阅同一个实例。
  // 本机自己发的消息已在 /lt chat send 的回显里出现，这里只显示对方消息，避免重复。
  if (api.listenTogether && typeof api.listenTogether.on === 'function') {
    api.listenTogether.on('chat', (m) => {
      if (!m || m.kind !== 'text' || !m.text || m.own) return;
      const who = m.nickname || (m.sendUid ? `用户 ${m.sendUid}` : '对方');
      logger.child('listen').info(`房间消息 · ${who}：${m.text}`);
    });
  }

  // 后台预热音量桥：起来之后改音量就不用重启 ffplay（不阻塞启动）
  if (!args.exec) {
    // /restart 前在播的歌：新进程起来后从原进度接着播（原本暂停就保持暂停）。
    // 快照只由 /restart 写，普通启动不会自己放歌。异步执行，不阻塞启动画面。
    setImmediate(() => {
      require('../lib/restart-state').restore(api, logger.child('cli')).catch(() => {});
    });
  }

  // ---------- --exec：跑一条命令就退出（不启界面、不开浏览器） ----------
  if (args.exec) {
    logger.setConsoleMuted(false);
    // 短进程不该在 AMLL 上「抢麦」：除了真要出声的命令，启动后立刻静默断开。
    // 否则 initialize / 心跳都从另一个进程发过去，主面板的显示可能被搅乱。
    const willPlay = /^\s*\/?(play|pp|pause|resume|toggle|stop|seek|vol(ume)?|next|n|prev|previous|qplay)\b/i.test(args.exec);
    if (!willPlay) {
      try { api.preview.amll.disconnect({ quiet: true }); } catch (e) { /* 忽略 */ }
    }
    // --exec 跑完就退出，后台检查工具必须等子进程结束，否则会被主进程收尾掐断
    const cmds = createCommands({ waitTools: true });
    cmds.watchTasks();
    // 失败要影响退出码：--exec 的用途就是「脚本/CI 里跑一条命令」，
    // 以前无论成功失败都退出 0，外面根本看不出这条命令其实报错了
    const execResult = await cmds.execute(args.exec);
    if (!execResult || !execResult.ok) process.exitCode = 1;
    // 给异步任务/日志一点落地时间
    await new Promise((r) => setTimeout(r, 300));
    // 一次性执行完也要收尾 —— 但**只清自己起播的东西**。
    // 以前无条件 shutdownClear()：跑一条 /lx、/status、/dl 这种短进程，
    // 它退出时也会把 AMLL 的清空状态（空歌名 + 空封面 + paused）推过去，
    // 于是另一边正在放歌的 AMLL 就变成「黑封面、没歌名、▶、进度却还在走」，
    // 直到队列切下一首才重新推元数据恢复。
    const own = api.preview.now();
    if (own && own.active) {
      try { api.preview.stop(); } catch (e) { /* 忽略 */ }
      try { await api.preview.amll.shutdownClear(); } catch (e) { /* 忽略 */ }
    } else {
      // 没放歌：静默断开，别动别人屏幕上的显示
      try { api.preview.amll.disconnect({ quiet: true }); } catch (e) { /* 忽略 */ }
    }
    await api.server.stop();
    // 显式收尾：AMLL 的 ws、UNM 的 keep-alive 连接、子进程……只要还剩一个句柄活着，
    // 进程就不会自己退出 —— 表现就是 `--exec="status"` 跑完了但命令一直不返回（脚本/CI 里等于卡死）。
    // 例外：这条命令起了下载任务就等它跑完再退，别把下载掐掉。
    const runningTasks = () => api.tasks.list().filter((t) => t.status === 'running').length;
    if (!runningTasks()) process.exit(process.exitCode || 0);
    const guard = setInterval(() => {
      if (runningTasks()) return;
      clearInterval(guard);
      process.exit(process.exitCode || 0);
    }, 500);
    return;
  }

  // ---------- 界面先起来：等待就绪的过程也能在面板里看到 ----------
  if (useTui) await runTui(api, url, args);
  else await runPlain(api, url, args);

  // ---------- 需要时才打开浏览器（默认不开，--open 开启） ----------
  // 以前是 start() 一 resolve 就开，页面首屏的 /api/health、/api/config
  // 会撞上「UNM 刚起 / 音乐库还在补录」的窗口期，出现一闪而过的报错。
  if (args.open && url) openAfterReady(url);
}

/**
 * 切歌到头的提示（TUI 与 /next 用同一套措辞）。
 * loop 开着时不能再说「loop off 不会绕回」—— 那是自相矛盾。
 */
function edgeHint(dir) {
  const s = api.queue.snapshot();
  const where = dir > 0 ? '最后一首' : '第一首';
  if (s.loop) return `已经是${where}（loop=on，队列只有 1 首，原地重播）`;
  return `已经是${where}（loop=off，${dir > 0 ? '/loop on 可绕回开头' : '/loop on 可跳到队尾'}）`;
}

/** 轮询 /api/health 通过后打开浏览器；失败也照样打开（并提示刷新） */
function openAfterReady(url) {
  const logger = require('../lib/logger');
  const { waitForReady } = require('../lib/ready');
  const info = logger.child('cli');
  const t0 = Date.now();
  info.info('等待服务就绪后打开浏览器…（--no-open 可关闭自动打开）');
  waitForReady(url, { timeout: 20000, interval: 400, settleMs: 600 })
    .then((r) => {
      const h = r.health || {};
      const unm = h.unm || {};
      const ff = h.ffmpeg || {};
      info.info(`服务就绪（${Date.now() - t0}ms · 探测 ${r.attempts} 次）：`
        + `UNM ${unm.online ? '在线' : '离线'}、ffmpeg ${ff.ok ? '可用' : '缺失'} → 打开浏览器 ${url}`);
      require('../lib/browser').openBrowser(url);
    })
    .catch((e) => {
      info.warn(`${e.message}；仍尝试打开浏览器 ${url}（若页面报错，稍后刷新即可）`);
      require('../lib/browser').openBrowser(url);
    });
}

// ---------- 启动图片（图片来自 config.ui.bannerImage） ----------
/**
 * 在终端里"画"一张图。Windows Terminal / cmd 不支持内联图片协议（Kitty/Sixel/iTerm），
 * 所以用真彩半块字符（▀，上下两个像素一个字符）——颜色是真的 24-bit，只是分辨率受终端列数限制。
 * 全屏面板里也一样能用：TUI 的宽度计算已忽略 ANSI 序列。
 */
/**
 * 启动画面：绿色「✔ 启动成功 耗时 · 地址」+ /about 的内容（点阵图 + 状态 + 一言）。
 * 不再单独只画一张图 —— 用户要的就是「启动完直接看到 about」。
 */
/** 启动画面内容（图 + 状态 + 一言）。TUI 会先取好再一次性上屏，避免顶栏闪。 */
async function buildStartup(url, args, tuiMode) {
  try {
    const { startupLines } = require('../lib/cli/commands');
    return await startupLines({ url, tui: tuiMode, art: args.art !== false });
  } catch (e) {
    return [];
  }
}

async function showStartup(url, args, tuiMode) {
  const lines = await buildStartup(url, args, tuiMode);
  if (!lines.length) return;
  const text = lines.join('\n');
  if (tuiMode) require('../lib/logger').child('cli').info(text);
  else process.stdout.write(`${text}\n`);
}

// ---------- 全屏 TUI 模式 ----------
async function runTui(api, url, args) {
  const logger = require('../lib/logger');
  const { createTui } = require('../lib/cli/tui');
  const { createCommands, COMPLETION_META, COMMAND_ALIAS } = require('../lib/cli/commands');
  const { createCompleter } = require('../lib/cli/complete');
  // onTui：/tui 改配置后立刻热更新面板（创建 tui 之前就先挂好回调，命令执行时 tui 已存在）
  const cmds = createCommands({
    tui: true,
    art: args.art !== false,
    onRestart: () => doRestart(),
    onTui: (tuiCfg) => { if (tui) tui.applySettings(tuiCfg); },
  });
  cmds.state.host = args.host || '127.0.0.1';
  cmds.watchTasks();
  // Tab 补全：命令表取自 commands.js（和 /help、执行通道同源），不另外维护一份
  const completer = createCompleter({ meta: COMPLETION_META, alias: COMMAND_ALIAS });

  let tui = null;
  let exiting = false;

  /** 收尾：停 TUI + 播放器 + 清 AMLL + 释放端口。退出和重启都要走这里。 */
  async function cleanup() {
    try { if (tui) tui.stop(false); } catch (e) { /* 忽略 */ }
    logger.setConsoleMuted(false);
    // 停掉本机出声的 ffplay，再把 AMLL 那边的歌/词/封面清成空白。
    try { api.preview.stop(); } catch (e) { /* 忽略 */ }
    try { await api.preview.amll.shutdownClear(); } catch (e) { /* AMLL 没开也不影响 */ }
    try { await api.server.stop(); } catch (e) { /* 忽略 */ }
  }

  async function shutdown() {
    if (exiting) return;
    exiting = true;
    await cleanup();
    // 退出后把最后几行关键信息留在原屏幕上，方便回看
    const last = logger.recent({ limit: 6 }) || [];
    for (const e of last) process.stdout.write(`[${e.level}] [${e.mod}] ${e.msg}\n`);
    process.stdout.write('\n  已退出。下次运行：npm start\n\n');
    process.exit(0);
  }

  /** /restart：收尾后拉起新进程，端口已让出，新进程接管同一终端 */
  async function doRestart() {
    if (exiting) return;
    exiting = true;
    // 必须在停播放器之前抓进度：新进程起来后从原位置续播
    try { require('../lib/restart-state').capture(api); } catch (e) { /* 快照失败不影响重启 */ }
    await cleanup();
    const pid = restartProcess(args);
    const msg = pid
      ? `\n  后端已重启（新进程 PID ${pid}），正在重新初始化…\n\n`
      : `\n  后端正在重启…\n\n`;
    exitForRestart(msg);
  }

  tui = createTui({
    title: ' qssx music tool',
    logger,
    completer,
    settings: ((api.config.get().ui || {}).tui) || {},   // 面板布局/显示开关（config.ui.tui，/tui 改）
    getStatus: () => {
      const now = api.preview.now();              // 状态栏显示当前播放
      return {
        url,
        memMB: Math.round(process.memoryUsage().rss / 1048576),
        tasks: api.tasks.list().length,
        now,
        queue: api.queue.now(),                   // 状态栏显示队列位置与模式
        queueTime: api.queue.timeInfo(now.positionMs), // 顶栏：已播时长/总时长
        progress: cmds.liveProgress(),            // 实时进度区：下载任务 / 后台检查（lib/cli/tui.js 画进度条）
      };
    },
    // Ctrl+T：播放/暂停（声音在本机 ffplay 出，这里发指令）
    onTogglePlay: async () => {
      const r = await api.preview.toggle();
      const info = logger.child('cli');
      if (!r.ok) { info.warn(r.error); return; }
      const n = api.preview.now();
      info.info(`${r.playing ? '▶ 继续播放' : '⏸ 已暂停'}：${n.name}`);
      tui.redraw();
    },
    // Ctrl+N / Ctrl+B：队列里切歌
    onNext: async () => {
      const info = logger.child('cli');
      try {
        const r = await api.queue.next();
        if (!r.ok) { info.warn(edgeHint(1)); return; }
        info.info(`下一首 [${r.index + 1}/${r.total}]：${r.song.name}`);
      } catch (e) {
        info.warn(e.message);
      }
    },
    onPrev: async () => {
      const info = logger.child('cli');
      try {
        const r = await api.queue.prev();
        if (!r.ok) { info.warn(edgeHint(-1)); return; }
        info.info(`上一首 [${r.index + 1}/${r.total}]：${r.song.name}`);
      } catch (e) {
        info.warn(e.message);
      }
    },
    onCommand: async (line) => {
      const head = String(line).trim().split(/\s+/)[0] || '';
      const name = head.replace(/^\//, '').toLowerCase();
      const rest = String(line).trim().split(/\s+/).slice(1);

      // 这几个是「界面自己的状态」，不进业务命令表
      if (name === 'quit' || name === 'exit') return shutdown();
      if (name === 'pause') { tui.setPaused(true); logger.child('cli').info('已暂停自动滚动（Ctrl+P 恢复）'); return; }
      if (name === 'resume') { tui.setPaused(false); logger.child('cli').info('已恢复自动跟随'); return; }
      if (name === 'filter') {
        const lv = String(rest[0] || 'all').toLowerCase();
        if (!['all', 'debug', 'info', 'warn', 'error'].includes(lv)) {
          logger.child('cli').warn('用法：/filter all|debug|info|warn|error');
          return;
        }
        tui.setFilter(lv === 'all' ? '' : lv);
        logger.child('cli').info(`面板过滤：${lv}`);
        return;
      }
      if (name === 'clear') { logger.clear(); tui.clearPanel(); logger.child('cli').info('面板已清空'); return; }
      return cmds.execute(line);
    },
    onExit: () => shutdown(),
  });

  // 先把启动画面整块准备好（图要 ffmpeg、一言要联网），再一次性上屏。
  // 反过来做的话，面板会先画一帧空顶栏，随后再插入二十多行图 —— 视觉上就是「顶栏闪一下」。
  const intro = [];
  let startupBlock = [];
  if (!args.quiet) {
    intro.push('日志面板已就绪：输入 /help，Ctrl+C 退出');
    startupBlock = await buildStartup(url, args, true);
    if (startupBlock.length) intro.push(startupBlock.join('\n'));
  }

  const ok = tui.start({ intro: intro.join('\n') });
  if (!ok) {
    logger.setConsoleMuted(false);
    logger.child('cli').warn('当前终端不支持全屏面板，退回普通命令行模式');
    // 启动块已经算好了，直接复用 —— 否则要重新渲染一遍图、再取一次一言
    return await runPlain(api, url, { ...args, tui: false }, startupBlock);
  }
  // 试听状态变化（后端 ffplay 出声进度 / CLI 与 AMLL 控制）→ 重绘状态栏
  api.preview.on('state', () => { if (tui.isActive()) tui.redraw(); });
  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());
}

// ---------- 普通命令行模式（无全屏） ----------
async function runPlain(api, url, args, prebuilt) {
  const logger = require('../lib/logger');
  const readline = require('readline');
  const { createCommands, COMPLETION_META, COMMAND_ALIAS } = require('../lib/cli/commands');
  const { createCompleter } = require('../lib/cli/complete');
  logger.setConsoleMuted(false);
  const usedArgs = args || { host: '127.0.0.1' };
  let exiting = false;
  /** 收尾（和 rl close 共用）：停播放器 + 清 AMLL + 释放端口 */
  async function cleanup() {
    try { api.preview.stop(); } catch (e) { /* 忽略 */ }
    try { await api.preview.amll.shutdownClear(); } catch (e) { /* 忽略 */ }
    try { await api.server.stop(); } catch (e) { /* 忽略 */ }
  }
  const cmds = createCommands({
    tui: false,
    art: usedArgs.art !== false,
    onRestart: async () => {
      if (exiting) return;
      exiting = true;
      // 必须在停播放器之前抓进度：新进程起来后从原位置续播
      try { require('../lib/restart-state').capture(api); } catch (e) { /* 快照失败不影响重启 */ }
      await cleanup();
      const pid = restartProcess(usedArgs);
      const msg = pid
        ? `\n  后端已重启（新进程 PID ${pid}），正在重新初始化…\n\n`
        : `\n  后端正在重启…\n\n`;
      exitForRestart(msg);
    },
  });
  cmds.state.host = usedArgs.host || '127.0.0.1';
  cmds.watchTasks();

  // 先把启动画面打完，再建 readline。
  // 顺序反了的话，readline 记的是「光标在 0 列」，而我们又插了一大块多行输出，
  // 之后它算光标位置就会一直差几行，表现就是「提示符/光标错位」。
  const info = logger.child('cli');
  if (!usedArgs.quiet) {
    if (Array.isArray(prebuilt) && prebuilt.length) {
      // 终端不支持全屏面板时，直接复用上面已经算好的启动块（省一次图和一言）
      process.stdout.write(`${prebuilt.join('\n')}\n`);
    } else {
      await showStartup(url, usedArgs, false);
    }
  }
  info.info('普通命令行模式（无全屏面板）。输入 /help，/quit 退出。');

  // 普通模式也接上 Tab 补全：readline 的 completer 要的是「整行候选」，
  // 所以把补全器的词级结果（== 只在光标处那个词上替换）拼回整行。
  const completer = createCompleter({ meta: COMPLETION_META, alias: COMMAND_ALIAS });
  const rlCompleter = (line) => {
    try {
      const r = completer.suggest(line, line.length);
      if (!r || !r.items.length) return [[], line];
      const head = line.slice(0, r.start);
      const tail = line.slice(r.end);
      // 唯一的候选补完补个空格（选项不加），和全屏面板保持一致
      const one = r.items.length === 1 && !tail && !r.items[0].startsWith('-') ? ' ' : '';
      return [r.items.map((it) => head + it + one + tail), line.slice(r.start, r.end)];
    } catch (e) {
      return [[], line];
    }
  };

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: '> ',
    completer: rlCompleter,
  });
  rl.prompt();

  rl.on('line', async (line) => {
    const head = line.trim().split(/\s+/)[0] || '';
    const name = head.replace(/^\//, '').toLowerCase();
    if (name === 'quit' || name === 'exit') return rl.close();
    await cmds.execute(line);
    rl.prompt();
  });

  rl.on('close', () => {
    (async () => {
      if (exiting) return;   // /restart 已经接管收尾，别再重复
      exiting = true;
      await cleanup();
      process.exit(0);
    })();
  });
  process.on('SIGINT', () => rl.close());
}

main().catch((e) => {
  process.stderr.write(`\n  [CLI 启动失败] ${(e && e.stack) || e}\n\n`);
  process.exit(1);
});
