// pkg 打包后：所有可写数据 / 静态资源都放到 exe 旁边的真实目录，
// 而不是 pkg 的只读快照（snapshot）。必须在 require('./lib/config') 之前设置。
if (!process.env.NETEASE_APP_ROOT && process.pkg) {
  process.env.NETEASE_APP_ROOT = require('path').dirname(process.execPath);
}

const express = require('express');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const QRCode = require('qrcode');
const logger = require('./lib/logger');
// 尽早接管 console：之后所有 console.log/warn/error（包括 lib/ 里那 49 处）
// 都会自动进「内存环形缓冲 + data/logs/app-YYYY-MM-DD.log」，
// 前端「🐞 后端日志」面板因此不需要改任何一处业务代码就能看到全量输出。
logger.hookConsole();
const { wrap, describeError, checkPort, listIPv4, bestLanIP, probeFfmpeg } = require('./lib/http-utils');
const netease = require('./lib/netease');
const unm = require('./lib/unm');
const config = require('./lib/config');
const store = require('./lib/store');
const errorlog = require('./lib/errorlog');
const accounts = require('./lib/accounts');
const { DownloadManager, probeFile, rewriteLyricTag, buildLrcFile, relabelLibrary } = require('./lib/downloader');
const lyricKit = require('./lib/lyric');
const ncmKit = require('./lib/ncm');
const multisource = require('./lib/multisource');
const platforms = require('./lib/platforms');
const lxManager = require('./lib/lx-manager');
const webThemes = require('./lib/web-themes');   // 网页配色方案（只算颜色，不碰业务）
const dynamicCover = require('./lib/dynamic-cover');   // 动态封面（Apple Music / Spotify Canvas）
const preview = require('./lib/preview');
const qishui = require('./lib/qishui');
const amll = require('./lib/amll');
const secretVault = require('./lib/secret-vault');
const unmProxy = require('./lib/unm-proxy');
const cache = require('./lib/cache');
const bili = require('./lib/bili');
const biliAccounts = require('./lib/bili-accounts');
const biliMeta = require('./lib/bili-meta');
const biliLibrary = require('./lib/bili-library');
const { BiliDownloadManager } = require('./lib/bili-download');

const app = express();
// 默认端口也认 config.appPort（>0），保证裸跑 server.js 与 /api/health 上报的端口一致
const CFG_PORT = Number(config.load().appPort) || 0;
const PORT = process.env.PORT || (CFG_PORT > 0 ? CFG_PORT : 8088);
const manager = new DownloadManager();
const biliManager = new BiliDownloadManager();
// 应用装配：config + services + ops 用例层 + EventBus（与 index.js / CLI 共用同一套）
const appCtx = require('./app').createApp({
  manager,
  biliManager,
  getLastResolved: () => lastResolved,
  setLastResolved: (v) => { lastResolved = v; },
});

/** ops 结果 → 旧 HTTP 响应形状：默认展开 data；wrap=true 时保留 { ok:true, data } */
function sendOp(res, r, wrap = false) {
  if (!r || r.ok === false) {
    return res.json({
      ok: false,
      error: (r && r.error) || '操作失败',
      ...((r && r.code) ? { code: r.code } : {}),
      ...((r && r.hint) ? { hint: r.hint } : {}),
      ...((r && r.data && typeof r.data === 'object' && !Array.isArray(r.data)) ? r.data : {}),
    });
  }
  if (wrap) return res.json({ ok: true, data: r.data });
  const d = r.data;
  return res.json({ ok: true, ...(d && typeof d === 'object' && !Array.isArray(d) ? d : { data: d }) });
}

// 下载失败时把明细追加到持久化错误日志，供「错误日志」页面查看/重下
manager.emitter.on('song-error', (data) => {
  try {
    errorlog.add({
      id: data.id, name: data.name, artist: data.artist, album: data.album,
      error: data.error, source: data.source, duration: data.duration,
    });
  } catch (e) { /* 日志写入失败不影响下载主流程 */ }
});

// 静态资源优先用外部目录（exe 旁边的 public），回退到打包内 __dirname
const PUBLIC_DIR = process.env.NETEASE_APP_ROOT
  ? path.join(process.env.NETEASE_APP_ROOT, 'public')
  : path.join(__dirname, 'public');
const publicDir = fs.existsSync(PUBLIC_DIR) ? PUBLIC_DIR : path.join(__dirname, 'public');

app.use(express.json({ limit: '2mb' }));
// ---------- 监听鉴权（仅非本机访问时生效）----------
// 默认只监听 127.0.0.1；显式 --host=0.0.0.0 / HOST 环境变量放开局域网时，
// 服务启动会生成一次性访问令牌（或读 NETEASE_APP_TOKEN / 配置 appToken），
// 非回环来源必须带 X-App-Token 头或 ?token= 查询参数；本机回环请求直接放行（CLI/TUI/插件照常连）。
let appToken = '';
function isLoopbackAddr(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
app.use('/api', (req, res, next) => {
  if (!appToken) return next();
  if (isLoopbackAddr(req.socket && req.socket.remoteAddress)) return next();
  const got = String(req.headers['x-app-token'] || (req.query && req.query.token) || '');
  const cookieTok = (() => {
    const m = /(?:^|;\s*)app_token=([^;]+)/.exec(String(req.headers.cookie || ''));
    try { return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; }
  })();
  if (got && got === appToken) {
    // 首次用 ?token=/X-App-Token 通过后种下短期 cookie：图片/封面等 <img> 请求无法带自定义头，靠它自动通过
    res.setHeader('Set-Cookie', `app_token=${encodeURIComponent(appToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);
    return next();
  }
  if (cookieTok && cookieTok === appToken) return next();
  return res.status(401).json({
    ok: false,
    error: '需要访问令牌',
    code: 'EAUTH',
    hint: '局域网访问请在地址后加 ?token=<启动时打印的令牌>，或用 X-App-Token 请求头',
  });
});
// 非法 JSON body 统一返回 {ok:false}，避免返回 HTML 让前端 res.json() 崩溃
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: '请求 JSON 格式错误' });
  }
  next(err);
});
// ---------- 请求日志 + 请求号（响应头 X-Request-Id，报错时可对照日志查） ----------
let reqSeq = 0;
const httpLog = logger.child('http');
app.use((req, res, next) => {
  const t0 = process.hrtime.bigint();
  req.id = (++reqSeq).toString(36).toUpperCase();
  res.setHeader('X-Request-Id', req.id);
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const isApi = String(req.originalUrl || '').startsWith('/api');
    const bad = res.statusCode >= 400;
    const slow = ms > 1500;
    // 静态资源正常返回且不慢的时候不记（否则刷屏）
    if (!isApi && !bad && !slow) return;
    const lv = res.statusCode >= 500 ? 'error' : (bad || slow) ? 'warn' : 'debug';
    const tags = [];
    if (slow) tags.push('SLOW');
    if (bad) tags.push('FAIL');
    httpLog[lv](
      `${req.method} ${req.originalUrl} → ${res.statusCode} ${ms.toFixed(0)}ms` +
      `${tags.length ? ` [${tags.join('|')}]` : ''} reqId=${req.id}`,
    );
  });
  // 整条请求链（含异步 Promise）里的业务日志自动带 reqId，不用逐处透传
  logger.runWith({ reqId: req.id }, next);
});

// ---------- 错误响应统一补齐 stage / hint / code / reqId ----------
// 项目里有几十处路由是自己 `res.json({ok:false, error:'缺少 xx'})`，
// 逐处改既啰嗦又容易漏。这里在 /api 上套一层拦截：只要是 {ok:false} 的响应，
// 缺什么补什么——前端拿到的永远是「同一套结构」，日志里也能一眼看出是哪个接口挂的。
app.use('/api', (req, res, next) => {
  const originJson = res.json.bind(res);
  res.json = (body) => {
    try {
      if (body && typeof body === 'object' && body.ok === false) {
        const stage = (req.route && `${req.method} ${req.route.path}`) || `${req.method} ${req.originalUrl}`;
        const info = describeError({ message: body.error || '', code: body.code });
        if (!body.stage) body.stage = stage;
        if (body.hint == null && info.hint) body.hint = info.hint;
        if (body.code == null && info.code != null) body.code = info.code;
        if (!body.reqId && req.id) body.reqId = req.id;
      }
    } catch (e) { /* 兜底失败也不能影响正常返回 */ }
    return originJson(body);
  };
  next();
});

app.use(express.static(publicDir, {
  etag: false,
  lastModified: false,
  setHeaders(res, filePath) {
    // JS/CSS/HTML 禁用缓存，避免浏览器加载旧版脚本导致接口失败后界面卡「加载中」
    if (/\.(js|css|html)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    }
  },
}));

// 存放最近一次解析出的歌曲集，供 "下载选中" 使用
let lastResolved = { key: '', songs: [] };

// ---------- 配置（路由在 transport/http/config.js，编排在 ops/config/*）----------
require('./transport/http/config').registerConfigRoutes(app, { ops: appCtx.ops, onAppPort: () => syncAmllPortHint(currentPort()) });

// ---------- 登录状态 ----------
app.get('/api/login-status', wrap(async (req, res) => {
  const status = await netease.loginStatus();
  res.json({ ok: true, ...status });
}));

// ---------- 服务健康状态（顶栏状态灯）----------

/**
 * 下载目录所在磁盘的空间：剩余 GB / 使用率 / 是否低于预警阈值。
 * 阈值来自 config.health（diskMinFreeGB / diskMinFreePct），任一条件触发即 low=true。
 */
function diskHealthOf(dir, opts = {}) {
  const GB = 1024 ** 3;
  const minGB = Number.isFinite(Number(opts.diskMinFreeGB)) && Number(opts.diskMinFreeGB) >= 0 ? Number(opts.diskMinFreeGB) : 5;
  const minPct = Number.isFinite(Number(opts.diskMinFreePct)) && Number(opts.diskMinFreePct) >= 0 ? Number(opts.diskMinFreePct) : 5;
  try {
    if (typeof fs.statfsSync !== 'function') return { ok: false, path: dir, error: '当前 Node 版本不支持 statfsSync（需 18.15+）' };
    const st = fs.statfsSync(dir);
    const total = Number(st.blocks) * Number(st.bsize);
    const free = Number(st.bavail) * Number(st.bsize);
    if (!(total > 0)) return { ok: false, path: dir, error: '读不到磁盘容量' };
    const freeGB = Math.round((free / GB) * 100) / 100;
    const totalGB = Math.round((total / GB) * 100) / 100;
    const freePct = Math.round((free / total) * 1000) / 10;
    const usedPct = Math.round((100 - freePct) * 10) / 10;
    const low = free < minGB * GB || freePct < minPct;
    return {
      ok: true, path: dir, totalBytes: total, freeBytes: free, freeGB, totalGB, freePct, usedPct,
      low, minFreeGB: minGB, minFreePct: minPct,
      warn: low ? `磁盘剩余空间不足：剩 ${freeGB} GB（${freePct}%），低于阈值 ${minGB} GB / ${minPct}%` : '',
    };
  } catch (e) {
    return { ok: false, path: dir, error: e.message || String(e) };
  }
}

app.get('/api/health', wrap(async (req, res) => {
  // AMLL 插件的自动端口发现要从 WebView 里 fetch 这个接口，没 CORS 头会被浏览器拦掉，
  // 结果就是插件死守旧端口、不发 /api/cover-local —— 表现成「动态封面不显示」。
  // 只对白名单来源（Tauri / 本机页面）回显 ACAO，不再对任意网页开放。
  const healthOrigin = req.headers.origin;
  if (healthOrigin && isAllowedCoverOrigin(healthOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', healthOrigin);
    res.setHeader('Vary', 'Origin');
  }
  const cfg = config.load();
  const proxy = cfg.proxy || {};
  let host = '127.0.0.1';
  let port = 8080;
  try {
    const u = new URL(proxy.url || 'http://127.0.0.1:8080');
    host = u.hostname || host;
    port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  } catch (e) { /* 用默认值 */ }
  const proxyOnline = proxy.enabled ? await checkPort(host, port) : false;
  const ff = await probeFfmpeg();
  // UNM 单独检测：端口 + HTTP 响应（不跑解锁实测，避免拖慢轮询）
  // 52100 上的 UNM 代理只处理 /vs/ 之类的请求，普通 GET / 会一直挂着不返回，
  // 所以当它就是我们自己的代理进程时，HTTP 探测超时设短一点，别让 30s 轮询每次卡 2.5s。
  const proxyService = unmProxy.status();
  // 快速轮询故意用短超时（内置代理在跑时更短），避免拖慢 30s 一次的健康检查；
  // 这里取配置项与内部上限的较小值：调小可加速，调大不会拖慢轮询。
  const to = cfg.timeouts || {};
  const tcpCap = Number(to.unmTcpMs) || 1500;
  const httpCap = Number(to.unmHttpMs) || 4000;
  const uc = await unm.check({
    config: cfg,
    timeout: Math.min(700, tcpCap),
    httpTimeout: Math.min(proxyService.running ? 700 : 2000, httpCap),
  });
  res.json({
    ok: true,
    proxy: { enabled: !!proxy.enabled, url: proxy.url || '', online: proxyOnline },
    unm: {
      enabled: (cfg.unm || {}).enabled !== false,
      online: uc.online,
      url: uc.target.url,
      http: uc.http,
      module: { ok: uc.module.ok, count: uc.module.count, version: uc.module.version },
      latency: uc.tcp.ms,
      hint: uc.hint,
      // 整合后的代理服务状态：embedded=主进程内置 / external=复用外部进程
      proxyService,
    },
    cookie: { has: !!cfg.cookie },
    ffmpeg: { ok: ff.ok, version: ff.version },
    library: store.stats(),
    running: manager.list().filter((t) => t.status === 'running').length,
    // 磁盘剩余空间预警（下载目录所在盘）
    disk: diskHealthOf(cfg.downloadDir, cfg.health || {}),
    // AMLL Player 连接状态（顶栏状态灯 / 设置页用）
    amll: amll.status(),
    // 凭证落盘保护（DPAPI / AES）
    vault: secretVault.status(),
    // 网易风控（-460）防护层：熔断 / 通道冷却 / 降速 / 24h 统计（lib/netease-risk.js）
    risk: typeof netease.riskStatus === 'function' ? netease.riskStatus() : null,
  });
}));

// ---------- UNM 连接检测（详细 / 可实测解锁）----------
app.post('/api/unm/check', wrap(async (req, res) => {
  const { url, id, song, probe } = req.body || {};
  const cfg = config.load();
  let targetSong = null;
  if (probe) {
    if (song && song.id) targetSong = song;
    else if (id) {
      const list = await netease.songDetail([id]);
      targetSong = list[0] || null;
    } else {
      // 没指定就挑一首常见的需要解锁的歌
      const list = await netease.songDetail([347230]); // Beyond - 海阔天空
      targetSong = list[0] || null;
    }
  }
  const to = cfg.timeouts || {};
  const result = await unm.check({
    config: cfg,
    url: url || undefined,
    song: targetSong,
    timeout: Number(to.unmTcpMs) || 1500,
    httpTimeout: Number(to.unmHttpMs) || 4000,
  });
  result.probeSong = targetSong ? { id: targetSong.id, name: targetSong.name, artist: targetSong.artistText } : null;
  res.json(result);
}));

// ---------- 歌词查看 / 偏移校准 ----------
function findLibItem(rel) {
  if (!rel) return null;
  return store.list().find((it) => it.rel === rel || it.lrcRel === rel) || null;
}

function lrcAbsOf(item) {
  const lrcRel = item.lrcRel || String(item.rel || '').replace(/\.[^.]+$/, '.lrc');
  const abs = store.absOf(lrcRel);
  return { lrcRel, abs };
}

// =============== 试听（后端取链 + 流式代理）与 AMLL Player 连接器 ===============

// 试听控制路由（status/start/progress/stop/control）在 transport/http/preview.js，编排在 ops/preview/*
require('./transport/http/preview').registerPreviewRoutes(app, { ops: appCtx.ops });

// 一起听房间客户端路由（state/create/join/leave/report + SSE events）
require('./transport/http/listen-together').registerListenTogetherRoutes(app, { ops: appCtx.ops, listenTogether: appCtx.listenTogether });

/**
 * 音频流代理：透传 Range，浏览器 <audio> 才能正常拖动进度。
 * 会话校验用 sid，避免变成一个开放的代理（SSRF）。
 */
app.get('/api/preview/stream', (req, res) => {
  const sid = String(req.query.sid || '');
  const cur = preview.session;
  if (!cur || !sid || cur.sid !== sid) {
    return res.status(404).json({ ok: false, error: '试听会话已失效，请重新点播放' });
  }
  preview.openStream(req.headers.range).then((r) => {
    res.status(r.status);
    Object.entries(r.headers).forEach(([k, v]) => { if (v != null) res.setHeader(k, v); });
    if (req.method === 'HEAD') return res.end();
    if (r.kind === 'file') {
      const opt = r.start != null ? { start: r.start, end: r.end } : undefined;
      const st = fs.createReadStream(r.path, opt);
      st.on('error', () => { try { res.end(); } catch (e) { /* 忽略 */ } });
      req.on('close', () => st.destroy());
      st.pipe(res);
    } else {
      r.upstream.on('error', () => { try { res.end(); } catch (e) { /* 忽略 */ } });
      req.on('close', () => { try { r.upstream.destroy(); } catch (e) { /* 忽略 */ } });
      r.upstream.pipe(res);
    }
  }).catch((e) => {
    logger.child('preview').warn(`音频流代理失败：${e.message}`);
    if (!res.headersSent) res.json({ ok: false, error: e.message });
  });
});

// SSE：把 AMLL 回传的指令（暂停/恢复/seek/上一首/下一首）与播放状态推给页面
app.get('/api/preview/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders && res.flushHeaders();

  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const onCmd = (c) => send('command', c);
  const onState = (s) => send('state', s);
  preview.on('command', onCmd);
  preview.on('state', onState);
  preview.pageClients = (preview.pageClients || 0) + 1;
  send('state', preview.status());
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(ping);
    preview.off('command', onCmd);
    preview.off('state', onState);
    preview.pageClients = Math.max(0, (preview.pageClients || 0) - 1);
    preview.emit('state', preview.status());   // 让状态栏的「页面连接」立刻更新
  });
});

app.get('/api/preview/amll', wrap(async (req, res) => {
  sendOp(res, appCtx.ops.runSync('preview.amllConfig', {}), true);
}));

app.post('/api/preview/amll', wrap(async (req, res) => {
  const r = appCtx.ops.runSync('preview.amllConfig', { patch: req.body || {} });
  if (!r.ok && r.data) return res.json({ ok: false, error: r.error, data: r.data });
  sendOp(res, r, true);
}));

app.post('/api/preview/amll/test', wrap(async (req, res) => {
  const r = appCtx.ops.runSync('preview.testAmll', {});
  res.json({ ok: true, data: { ...(r.data || {}), status: amll.status() } });
}));

// 手动强制重连：自动重连卡在退避里、或 AMLL 重启后界面没跟上时用
app.post('/api/preview/amll/reconnect', wrap(async (req, res) => {
  const r = appCtx.ops.runSync('preview.reconnectAmll', { opts: req.body || {} });
  res.json({ ok: !!r.ok, error: r.error, data: r.data || r });
}));

// 汽水音乐健康检查：token / 设备标识 / 能否搜到东西（排查平台不可用时先看这个）
app.get('/api/qishui/health', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('qishui.health', {}), true);
}));

app.get('/api/lyric', wrap(async (req, res) => {
  // 编排在 ops/lyric/get（在线取词 / 汽水 QRC / 本地 .lrc 三条路径）
  const r = await appCtx.ops.run('lyric.get', {
    rel: String(req.query.rel || ''),
    id: String(req.query.id || ''),
    platform: String(req.query.platform || 'netease').toLowerCase(),
  });
  sendOp(res, r);
}));

// 整体平移歌词并回写（.lrc + 音频内嵌标签），deltaMs 正数=歌词延后
app.post('/api/lyric/apply', wrap(async (req, res) => {
  const { rel, deltaMs, text } = req.body || {};
  sendOp(res, await appCtx.ops.run('lyric.apply', { rel, deltaMs, text }));
}));

// 重新从网易拉歌词（可带偏移）
app.post('/api/lyric/refetch', wrap(async (req, res) => {
  const { rel, offsetMs } = req.body || {};
  sendOp(res, await appCtx.ops.run('lyric.refetch', { rel, offsetMs }));
}));

// 逐词歌词 / 批量补歌词：路由在 transport/http/lyrics.js，编排在 ops/lyric/*
require('./transport/http/lyrics').registerLyricRoutes(app, { ops: appCtx.ops });
// 汽水音乐扫码登录：路由在 transport/http/qishui.js，编排在 ops/qishui/*
require('./transport/http/qishui').registerQishuiRoutes(app, { ops: appCtx.ops });

// ---------- 本地下载库（历史记录）：路由在 transport/http/library.js，编排在 ops/library/* ----------
require('./transport/http/library').registerLibraryRoutes(app, { ops: appCtx.ops });

// ---------- 账号管理（切换账号）----------
async function ensureAccountsMigrated() {
  await accounts.syncCurrentCookie();
  const data = accounts.publicList();
  if (data.accounts.length) return data;
  const cfg = config.load();
  if (!cfg.cookie) return data;
  const st = await netease.loginStatus();
  if (st.loggedIn) {
    accounts.upsert({ userId: st.userId, nickname: st.nickname, vipType: st.vipType, cookie: cfg.cookie });
    await accounts.syncCurrentCookie();
  }
  return accounts.publicList();
}

app.get('/api/accounts', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('accounts.list', {}));
}));

app.post('/api/accounts/switch', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('accounts.switch', { userId: req.body && req.body.userId }));
}));

app.post('/api/accounts/logout', wrap(async (req, res) => {
  // accounts.logout 是 async（先 best-effort 退一起听房间再清 cookie），必须走 run + await，不能 runSync
  sendOp(res, await appCtx.ops.run('accounts.logout', {}));
}));

app.delete('/api/accounts/:userId', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('accounts.remove', { userId: req.params.userId }));
}));
// ---------- 扫码登录（自动提取 cookie）----------
// 生成二维码：返回 unikey + 二维码 dataURL
app.post('/api/qr/generate', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('qr.generate', {}));
}));

// 轮询扫码状态（前端每 2 秒调一次）
app.post('/api/qr/check', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('qr.check', { unikey: req.body && req.body.unikey }));
}));

// ---------- 歌手专辑（歌手下钻）----------
app.get('/api/artist/albums', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('netease.artistAlbums', {
    id: req.query.id, limit: Number(req.query.limit) || 200, offset: Number(req.query.offset) || 0,
  }), true);
}));

// ---------- 歌手热门单曲（前 30）----------
app.get('/api/artist/top', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('netease.artistTop', {
    id: req.query.id, limit: Math.min(50, Number(req.query.limit) || 30),
  }), true);
}));

// ---------- 歌手全部歌曲（一键下载）----------
app.get('/api/artist/all', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('netease.artistAll', {
    id: req.query.id, max: Math.min(500, Number(req.query.max) || 300),
  }), true);
}));

// 一次性下载该歌手全部歌曲（直接建任务，不经过列表勾选）
app.post('/api/artist/download', wrap(async (req, res) => {
  const { id, artistName, max, source, quality } = req.body || {};
  if (!id) return res.json({ ok: false, error: '缺少歌手 id' });
  const lim = Math.min(500, Number(max) || 300);
  const data = await netease.artistSongs(id, lim);
  if (!data.songs.length) return res.json({ ok: false, error: '该歌手没有可下载的歌曲' });
  // 歌手页「全部歌曲」基本等于批量下专辑：动态封面按整专辑处理
  const taskId = manager.createTask(data.songs, `${artistName || '歌手'} · 全部歌曲`, '', { source, quality, album: true });
  res.json({
    ok: true, taskId, total: data.songs.length,
    fetched: data.songs.length, songTotal: data.total, truncated: data.truncated,
  });
}));

// 批量拉取指定专辑的歌曲（供「下载全部专辑」和「多选下载」复用）。
// 返回 { picked, skipped, failures }，picked 每项 { name, songs }，songs 已带 _subDir。
async function fetchAlbumsWithSongs(albumIds, min = 1) {
  const picked = [];
  const skipped = [];
  const failures = [];
  let cursor = 0;
  const fetchAlbum = async (id, name) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const d = await netease.album(id);
        const songs = d.songs || [];
        if (songs.length >= min) picked.push({ name: d.album.name || name || String(id), songs });
        else skipped.push({ name: d.album.name || name || String(id), size: songs.length });
        return;
      } catch (e) {
        if (attempt === 2) { failures.push({ id, name: name || String(id), error: e.message }); return; }
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  };
  const worker = async () => {
    while (cursor < albumIds.length) {
      const item = albumIds[cursor++];
      const id = typeof item === 'object' ? item.id : item;
      const name = typeof item === 'object' ? item.name : '';
      await fetchAlbum(id, name);
    }
  };
  await Promise.all([worker(), worker()]);
  // 兜底：对首次拉取失败的专辑，串行再试一次
  for (const f of failures.splice(0)) {
    try {
      const d = await netease.album(f.id);
      const songs = d.songs || [];
      if (songs.length >= min) picked.push({ name: d.album.name || f.name, songs });
      else skipped.push({ name: f.name, size: songs.length });
    } catch (e) { failures.push(f); }
  }
  return { picked, skipped, failures };
}

// 多选下载：接收专辑 id 数组，逐张拉取歌曲合并成任务（每张专辑一个子文件夹）
app.post('/api/albums/download', wrap(async (req, res) => {
  const { ids, source, quality } = req.body || {};
  if (!Array.isArray(ids) || !ids.length) return res.json({ ok: false, error: '请选择至少一张专辑' });
  const idList = ids.map((x) => (typeof x === 'object' ? x : { id: x })).filter((x) => x && x.id);
  if (!idList.length) return res.json({ ok: false, error: '请选择至少一张专辑' });

  const { picked, skipped, failures } = await fetchAlbumsWithSongs(idList, 1);
  const songs = [];
  for (const p of picked) {
    for (const s of p.songs) songs.push({ ...s, _subDir: p.name });
  }
  if (!songs.length) {
    return res.json({ ok: false, error: '所选专辑均无可用歌曲', skippedCount: skipped.length, failures });
  }
  const taskId = manager.createTask(songs, `下载 ${picked.length} 张专辑`, '', { source, quality, album: true });
  res.json({
    ok: true, taskId, total: songs.length,
    albums: picked.length, skippedCount: skipped.length,
    failures: failures.slice(0, 5), albumNames: picked.map((p) => p.name).slice(0, 30),
  });
}));

// 一次性下载该歌手全部专辑（只挑歌数 ≥ minTracks 的专辑，每张专辑一个文件夹）
app.post('/api/artist/albums/download', wrap(async (req, res) => {
  const { id, artistName, minTracks, maxAlbums, source, quality, onlyFull } = req.body || {};
  if (!id) return res.json({ ok: false, error: '缺少歌手 id' });
  const min = Math.max(1, Math.min(50, Number(minTracks) || 5));
  const lim = Math.max(1, Math.min(300, Number(maxAlbums) || 200));

  const list = await netease.artistAlbums(id, lim, 0);
  const all = list.albums || [];
  // size 已知时先筛掉明显不合格的；size=0（未知）保留，拿到详情再判断
  let cand = all.filter((a) => !a.size || a.size >= min);
  // 只看正式专辑：排除单曲 / EP（kind 已由 artistAlbums 标记）
  if (onlyFull) cand = cand.filter((a) => a.kind !== 'single' && a.kind !== 'ep');

  const { picked, skipped, failures } = await fetchAlbumsWithSongs(cand, min);

  const songs = [];
  for (const p of picked) {
    for (const s of p.songs) songs.push({ ...s, _subDir: p.name });
  }
  if (!songs.length) {
    return res.json({
      ok: false,
      error: `没有符合条件的专辑（每张至少 ${min} 首）`,
      skippedCount: skipped.length, failures,
    });
  }
  const label = `${artistName || '歌手'} · 全部专辑（≥${min}首）`;
  const taskId = manager.createTask(songs, label, '', { source, quality, album: true });
  res.json({
    ok: true, taskId, total: songs.length,
    albums: picked.length, skippedCount: skipped.length,
    failures: failures.slice(0, 5), albumNames: picked.map((p) => p.name).slice(0, 30),
  });
}));

// ---------- 我的音乐（歌单 / 喜欢 / 每日推荐）----------
app.get('/api/me', wrap(async (req, res) => {
  const st = await netease.loginStatus();
  if (!st.loggedIn) return res.json({ ok: false, error: st.error || '未登录' });
  const data = await netease.userPlaylists(st.userId, 100);
  res.json({ ok: true, profile: st, ...data });
}));

app.get('/api/me/liked', wrap(async (req, res) => {
  const st = await netease.loginStatus();
  if (!st.loggedIn) return res.json({ ok: false, error: st.error || '未登录' });
  const data = await netease.likedSongs(st.userId);
  lastResolved = { key: 'me:liked', songs: data.songs };
  res.json({ ok: true, data });
}));

app.get('/api/me/daily', wrap(async (req, res) => {
  const data = await netease.dailySongs();
  lastResolved = { key: 'me:daily', songs: data.songs };
  res.json({ ok: true, data });
}));

// ---------- 私人FM推送（一键开台 / 自动续推 / 状态）----------
app.post('/api/fm/start', wrap(async (req, res) => {
  const play = req.body ? req.body.play !== false : true;
  const r = await appCtx.ops.run('fm.start', { play });
  if (!r.ok) return res.json({ ok: false, error: r.error });
  if (r.data && r.data.songs) lastResolved = { key: 'fm:start', songs: r.data.songs };
  res.json({ ok: true, data: r.data });
}));

app.post('/api/fm/stop', wrap(async (req, res) => {
  const r = appCtx.ops.runSync('fm.stop', {});
  if (!r.ok) return res.json({ ok: false, error: r.error });
  res.json({ ok: true, data: r.data });
}));

app.get('/api/fm/status', wrap(async (req, res) => {
  const r = appCtx.ops.runSync('fm.status', {});
  if (!r.ok) return res.json({ ok: false, error: r.error });
  res.json({ ok: true, data: r.data });
}));

// ---------- 搜索 / 平台 / 专辑 / 歌单 / 链接解析：路由在 transport/http/search.js，编排在 ops/search/* 与 ops/netease/* ----------
require('./transport/http/search').registerSearchRoutes(app, { ops: appCtx.ops });

// ---------- 下载 ----------
// body: { songs: [...], label }  —— songs 数组元素可为 song id 或 song 对象
// ---------- 下载任务 / 错误日志：路由在 transport/http/tasks.js，编排在 ops/tasks/* 与 ops/errors/* ----------
require('./transport/http/tasks').registerTaskRoutes(app, { ops: appCtx.ops });

// ---------- 列出下载目录文件（含专辑子文件夹）----------
// 文件列表 / 音源列表 / 缓存 / ops 自省：路由在 transport/http/system.js，编排在 ops/files、ops/sources、ops/cache
require('./transport/http/system').registerSystemRoutes(app, { ops: appCtx.ops });

// 维护工具（专辑整理 / 文件完整性 / 歌词体检与修复）：路由在 transport/http/maintenance.js，编排在 ops/maintenance/*
require('./transport/http/maintenance').registerMaintenanceRoutes(app, { ops: appCtx.ops });

// 订阅追更 + 定时任务调度：路由在 transport/http/scheduler.js，编排在 ops/scheduler/*
require('./transport/http/scheduler').registerSchedulerRoutes(app, { ops: appCtx.ops });

// ---------- 局域网访问地址（手机端用）----------
app.get('/api/network', wrap(async (req, res) => {
  const ips = listIPv4();
  const lan = await bestLanIP();
  const url = lan ? `http://${lan}:${PORT}` : null;
  res.json({ ok: true, port: PORT, ips, lan, url });
}));

// ---------- 手机访问二维码 ----------
app.get('/api/network/qr', wrap(async (req, res) => {
  const lan = await bestLanIP();
  if (!lan) return res.json({ ok: false, error: '未找到局域网 IP' });
  const url = `http://${lan}:${PORT}`;
  const dataUrl = await QRCode.toDataURL(url, { width: 260, margin: 1, color: { dark: '#1f2329', light: '#ffffff' } });
  res.json({ ok: true, url, qrimg: dataUrl });
}));

// ---------- 下载单个文件到手机/本地 ----------
/** 按后缀猜 MIME（音频 / 视频） */
function mimeOfFile(p) {
  const ext = path.extname(p || '').toLowerCase();
  return ({
    '.flac': 'audio/flac',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.aac': 'audio/aac',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
  })[ext] || 'application/octet-stream';
}

/**
 * 带 Range 的文件响应：<audio>/<video> 拖动进度、手机下载器断点续传都靠这套。
 * download=true → 按附件下载；false → 内联给播放器（动态封面走这条）。
 */
function serveFileWithRange(req, res, target, st, opts = {}) {
  const mime = opts.mime || mimeOfFile(target);
  const size = st.size;
  res.setHeader('Content-Type', mime);
  if (opts.download) {
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(target))}`);
  } else {
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'public, max-age=86400');
  }
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Last-Modified', st.mtime.toUTCString());

  if (!size) {
    res.setHeader('Content-Length', 0);
    return res.end();
  }

  let start = 0;
  let end = size - 1;
  let status = 200;
  const range = String(req.headers.range || '').trim();
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m || (m[1] === '' && m[2] === '')) {
      res.setHeader('Content-Range', `bytes */${size}`);
      return res.status(416).json({ ok: false, error: 'Range 不合法' });
    }
    if (m[1] === '') {
      // bytes=-N 表示最后 N 字节
      const n = Number(m[2]);
      start = Math.max(0, size - n);
    } else {
      start = Number(m[1]);
      end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
      res.setHeader('Content-Range', `bytes */${size}`);
      return res.status(416).json({ ok: false, error: 'Range 超出文件大小' });
    }
    status = 206;
  }

  res.status(status);
  res.setHeader('Content-Length', end - start + 1);
  if (status === 206) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  if (req.method === 'HEAD') return res.end();

  const stream = fs.createReadStream(target, { start, end });
  stream.on('error', (e) => {
    if (!res.headersSent) res.status(500).json({ ok: false, error: e.message });
    else res.destroy();
  });
  stream.pipe(res);
  return undefined;
}

app.get('/api/file', (req, res) => {
  const cfg = config.load();
  let rel = String(req.query.name || '');
  try { rel = decodeURIComponent(rel); } catch (e) {}
  if (!rel) return res.status(400).json({ ok: false, error: '缺少文件名' });

  // 路径穿越防护：解析后必须在 downloadDir 之内
  const root = path.resolve(cfg.downloadDir);
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) {
    return res.status(403).json({ ok: false, error: '非法路径' });
  }
  let st;
  try { st = fs.statSync(target); } catch (e) { return res.status(404).json({ ok: false, error: '文件不存在' }); }
  if (!st.isFile()) return res.status(400).json({ ok: false, error: '不是文件' });

  serveFileWithRange(req, res, target, st, { download: true });
});

// ---------- 动态封面 ----------
/**
 * 插件（Tauri WebView）是无源跨域请求：GET 本来就通，POST + JSON 会先发 OPTIONS。
 * 统一在这里放行，省得每个接口各写一遍。
 * @returns {boolean} 已经处理完（OPTIONS 预检），调用方直接 return
 */
// AMLL 插件（Tauri WebView）、本机页面与扩展的合法来源；其他网页一律拒绝跨域读取/写入 /api/cover-*
const COVER_CORS_ORIGIN_RE = [
  /^tauri:\/\/localhost$/i,
  /^https?:\/\/tauri\.localhost$/i,
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i,
  /^https?:\/\/(\[::1\])(:\d+)?$/i,
];
function isAllowedCoverOrigin(origin) {
  return COVER_CORS_ORIGIN_RE.some((re) => re.test(origin));
}
function coverCors(req, res) {
  const origin = req.headers.origin;
  if (origin) {
    if (!isAllowedCoverOrigin(origin)) {
      // 非白名单来源：直接拒绝（含 OPTIONS 预检），避免任意网页改配置 / 触发抓取
      res.status(403).json({ ok: false, error: '来源不在白名单内', origin });
      return true;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  // 无 Origin（AMLL 插件在本机直接发、curl、同源导航）照常放行，不回 ACAO
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return true;
  }
  return false;
}

/**
 * 只给了一个歌曲 id 时，把它补成抓取需要的 {id,name,artistText,albumName,duration}。
 * 顺序：库里有就用库里的（不外网请求）→ 客户端给的名字 → 网易云歌曲详情。
 * 插件只有 musicId，没有名字，所以这一层是「手动拉取」能跑起来的关键。
 */
async function resolveCoverSong(id, body) {
  const hint = (body && body.song) || {};
  const rec = store.find(id);
  if (rec && rec.name) {
    return {
      id: rec.id, name: rec.name, artistText: rec.artist || '',
      albumName: rec.album || '', duration: rec.duration || 0,
    };
  }
  if (hint.name) {
    return {
      id: hint.id != null ? hint.id : id, name: hint.name,
      artistText: hint.artistText || hint.artist || '',
      albumName: hint.albumName || hint.album || '',
      duration: hint.duration || 0,
    };
  }
  try {
    const [s] = await netease.songDetail([id]);
    if (s && s.name) {
      return {
        id: s.id, name: s.name, artistText: s.artistText || '',
        albumName: s.albumName || '', duration: s.duration || 0,
      };
    }
  } catch (e) {
    console.log(`[cover] 歌曲详情拉不到（${id}）：${e.message}`);
  }
  return null;
}

/** 某首歌有没有动态封面（试听条和大图浮层都先问这个） */
app.get('/api/dynamic-cover', wrap(async (req, res) => {
  const id = String(req.query.id || '');
  if (!id) return res.json({ ok: false, error: '缺少歌曲 id' });
  sendOp(res, appCtx.ops.runSync('cover.view', { id }));
}));

/** 登录一次就自动抓凭证：开本机浏览器 → 用户登录 → 抓 cookie/token → 写配置 */
app.post('/api/dynamic-cover/login', wrap(async (req, res) => {
  const kind = String((req.body && req.body.kind) || 'spotify').toLowerCase();
  if (!/^(spotify|apple)$/.test(kind)) return res.status(400).json({ ok: false, error: 'kind 只能是 spotify / apple' });
  // 用户要输密码 + 可能两步验证，最长给 6 分钟；顺手把本请求的 socket 超时关掉
  if (res.setTimeout) res.setTimeout(0);
  if (req.socket && req.socket.setTimeout) req.socket.setTimeout(0);
  const r = await appCtx.ops.run('cover.login', { kind, opts: { timeoutMs: 360000 } });
  const d = r.data || r;
  res.json({
    ok: r.ok,
    kind,
    ms: d.ms,
    hasSpotify: kind === 'spotify' ? !!d.spDc : undefined,
    hasApple: kind === 'apple' ? !!d.developerToken : undefined,
    error: r.ok ? undefined : r.error,
  });
}));

/** 抓一首歌的动态封面（慢操作：搜歌 + 下载 + 转码，前端要显示进度态） */
app.post('/api/dynamic-cover/fetch', wrap(async (req, res) => {
  const song = (req.body && req.body.song) || null;
  if (!song || song.id == null) return res.json({ ok: false, error: '缺少歌曲信息' });
  const r = await appCtx.ops.run('cover.fetch', {
    song,
    opts: {
      url: req.body.url ? String(req.body.url) : '',
      force: !!req.body.force,
      providers: Array.isArray(req.body.providers) ? req.body.providers : null,
    },
  });
  const d = r.data || r;
  res.json({
    ok: r.ok,
    ...d,
    url: r.ok ? `/api/cover-video?id=${encodeURIComponent(song.id)}&v=${Date.now()}` : '',
    error: r.ok ? undefined : r.error,
  });
}));

/** 删掉某首歌的动态封面 */
app.delete('/api/dynamic-cover', wrap(async (req, res) => {
  const id = String((req.query && req.query.id) || (req.body && req.body.id) || '');
  if (!id) return res.json({ ok: false, error: '缺少歌曲 id' });
  sendOp(res, appCtx.ops.runSync('cover.remove', { args: [{ id }] }));
}));

/** 动态封面视频本体：内联播放（<video> 需要 Range + inline） */
app.get('/api/cover-video', (req, res) => {
  if (coverCors(req, res)) return;
  const id = String(req.query.id || '');
  const st = id ? dynamicCover.status({ id }) : { has: false };
  if (!st.has || !st.abs) return res.status(404).json({ ok: false, error: '没有动态封面' });
  let fst;
  try { fst = fs.statSync(st.abs); } catch (e) { return res.status(404).json({ ok: false, error: '文件不存在' }); }
  serveFileWithRange(req, res, st.abs, fst, { mime: 'video/mp4' });
});

/**
 * 给 AMLL Player 插件准备的「本地视频路径」。
 *
 * 为什么不直接让插件拼路径：Tauri 的 asset 协议只放行 `$APPDATA/**`，
 * 插件读不到音乐目录（D 盘）里的 mp4。所以这里把成品镜像到
 * `%APPDATA%\net.stevexmh.amllplayer\amll-dynamic-cover\<sha1(id)>.mp4`，
 * 再把绝对路径告诉插件 —— 插件用 convertFileSrc 转成 asset URL，直接播本地文件。
 * 好处：不占内存、支持 Range、下载器关掉也能播（文件已经在盘上）。
 */
app.get('/api/cover-local', (req, res) => {
  if (coverCors(req, res)) return;
  const id = String(req.query.id || '');
  if (!id) return res.status(400).json({ ok: false, error: '缺少歌曲 id' });
  // ver=apple|spotify：只要那一版（插件老版本 / 手动排查用）
  const ver = String(req.query.ver || '').toLowerCase();
  let r;
  try {
    r = dynamicCover.amllMirror({ id }, /^(apple|spotify)$/.test(ver) ? ver : '');
  } catch (e) {
    r = { ok: false, error: e.message || String(e) };
  }
  if (!r.ok) return res.status(404).json(r);
  res.json(r);
});

/**
 * 给 AMLL 插件一次拿两版：apple（大封面）+ spotify（全屏 Canvas）。
 * 两版都会镜像到 %APPDATA%，插件用 convertFileSrc 直接播本地文件。
 * 没有 canvas 的歌 spotify=null —— 插件据此决定要不要放全屏。
 *
 * 没有封面时**也回 200 + none:true**（不是 404）。理由：插件每 3 秒问一次，
 * 404 对它来说和「服务端挂了」长得一样，它只能继续问；给出明确的 none、
 * 顺带把「在不在抓 / 上次为什么失败 / 能不能抓」一起带回去，插件就能停掉轮询
 * 并显示原因（见 amll extension 1.3.0）。
 * 老插件吃这个形状也不会坏：ok 为 true 但两版都是 null，它就安静保留静态封面。
 */
app.get('/api/cover-local-versions', (req, res) => {
  if (coverCors(req, res)) return;
  const id = String(req.query.id || '');
  if (!id) return res.status(400).json({ ok: false, error: '缺少歌曲 id' });
  let r;
  try {
    r = dynamicCover.amllVersions({ id });
  } catch (e) {
    r = { ok: false, error: e.message || String(e) };
  }
  // 顺手带上当前 AMLL 插件设置：老插件忽略；新插件即使滚动到「没有封面」也拿得到
  const amll = dynamicCover.amllSettings();
  if (!r.ok) {
    const rep = dynamicCover.report({ id });
    return res.json({
      ok: true,
      id,
      none: true,
      apple: null,
      spotify: null,
      primary: null,
      canvas: false,
      reason: rep.reason || r.error || '没有动态封面',
      fetching: !!rep.fetching,
      fail: rep.fail || null,
      canFetch: rep.canFetch !== false,
      sources: rep.sources || [],
      dir: dynamicCover.AMLL_COVER_DIR,
      amll,
    });
  }
  res.json({ ...r, none: !r.apple && !r.spotify, amll });
});

/**
 * AMLL 插件行为设置（/cover amll 命令改的就是这里）：
 *   GET  → { ok:true, settings:{ mode, canvas, canvasEverySec, canvasTimes, canvasRepeats,
 *                                canvasMaxSec, canvasHideCover, canvasOnlyLyric } }
 *   POST → 插件设置页改某项时写回下载器（只认这些字段，数值会夹边界）
 *
 * 为什么单开一条而不只塞在 /api/cover-local-versions 里：没封面的歌插件会**停掉轮询**，
 * 如果设置只在那个响应里，用户在没封面时敲 `/cover amll ...` 就要等换歌才生效。
 * 插件每隔 4 秒单独问这条，命令改完最迟约 4 秒内传到正在播放的 AMLL。
 */
app.all('/api/cover-amll', wrap(async (req, res) => {
  if (coverCors(req, res)) return;
  if (req.method === 'GET') {
    return res.json({ ok: true, settings: dynamicCover.amllSettings() });
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: '只支持 GET / POST' });
  }
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const cur = dynamicCover.amllSettings();
  const next = dynamicCover.mergeAmllSettings(cur, body);
  if (JSON.stringify(next) !== JSON.stringify(cur)) {
    config.save({ dynamicCover: { amll: next } });
    logger.child('cover').info(`AMLL 设置已更新（插件写回）：${JSON.stringify(next)}`);
  }
  res.json({ ok: true, settings: dynamicCover.amllSettings() });
}));

/**
 * 按歌曲 id 抓动态封面（AMLL 插件的手动按钮 / 任何只有 id 的地方用）。
 *
 * 为什么单独一条：插件只拿得到 musicId，没有歌名/歌手 —— 而搜歌必须要名字。
 * 这里负责把 id 补成完整歌曲信息（库里 → 客户端 hint → 网易云详情），再走同一条抓取链。
 *
 * 失败也回 200 + ok:false：插件要的是「失败原因」显示给人看，
 * 用 4xx/5xx 的话它的 fetch 封装只会拿到 null，原因就丢了。
 * 支持 GET 与 POST —— GET 免预检，方便老环境/命令行 curl 直接触发。
 */
app.all('/api/cover-fetch', wrap(async (req, res) => {
  if (coverCors(req, res)) return;
  const q = { ...(req.query || {}), ...(req.body || {}) };
  const id = String(q.id || '').trim();
  if (!id) return res.json({ ok: false, error: '缺少歌曲 id' });
  const force = q.force === true || q.force === '1' || q.force === 'true';
  const providers = Array.isArray(q.providers) && q.providers.length ? q.providers : null;
  // both 不传就按配置（dynamicCover.both）；显式传了就以调用方为准（插件/排查时能只抓一版）
  const both = q.both === undefined ? undefined
    : (q.both === true || q.both === '1' || q.both === 'true');
  const url = q.url ? String(q.url) : '';

  const before = dynamicCover.report({ id });
  if (before.has && !force) return res.json({ ...before, ok: true, skipped: true, has: true });
  if (before.fetching) return res.json({ ...before, ok: false, busy: true, error: '这首正在抓取中，稍等一下' });

  const song = await resolveCoverSong(id, q);
  if (!song) return res.json({ ...before, ok: false, error: '查不到这首歌的信息（库里没有，网易云详情也拿不到）' });

  console.log(`[cover] 手动拉取：${song.name}${song.artistText ? ` - ${song.artistText}` : ''}`);
  const r = await dynamicCover.fetchFor(song, { force, providers, url, both });
  const after = dynamicCover.report(song);
  res.json({
    ok: !!r.ok,
    id: String(song.id),
    name: song.name,
    skipped: !!r.skipped,
    busy: !!r.busy,
    provider: r.provider || '',
    matched: r.matched || '',
    bytes: r.bytes || 0,
    duration: r.duration || 0,
    ms: r.ms || 0,
    error: r.ok ? undefined : (r.error || '没抓到动态封面'),
    // 抓完之后的状态：插件拿它决定「放视频」还是「继续显示原因」
    has: after.has,
    apple: after.apple,
    spotify: after.spotify,
    reason: after.reason,
    fetching: after.fetching,
    fail: after.fail,
    canFetch: after.canFetch,
    sources: after.sources,
    url: r.ok ? `/api/cover-video?id=${encodeURIComponent(song.id)}&v=${Date.now()}` : '',
  });
}));

/** 动态封面的首帧（静态图）。
 * 用途：AMLL 的封面只能收静态图，走 ws 时是直接塞 base64（见 lib/preview.js），
 * 但网页端要预览「这一版长什么样」时还是需要一个 URL。
 */
app.get('/api/cover-frame', wrap(async (req, res) => {
  if (coverCors(req, res)) return;
  const id = String(req.query.id || '');
  const ver = String(req.query.ver || '').toLowerCase();
  if (!id) return res.status(400).json({ ok: false, error: '缺少歌曲 id' });
  if (ver && !/^(apple|spotify)$/.test(ver)) return res.status(400).json({ ok: false, error: 'ver 只能是 apple / spotify' });
  const abs = await dynamicCover.frameFor({ id }, ver, { size: Number(req.query.size) || 480 });
  if (!abs) return res.status(404).json({ ok: false, error: '没有动态封面或抽帧失败' });
  let fst;
  try { fst = fs.statSync(abs); } catch (e) { return res.status(404).json({ ok: false, error: '文件不存在' }); }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  serveFileWithRange(req, res, abs, fst, { mime: /\.png$/i.test(abs) ? 'image/png' : 'image/jpeg' });
}));

// ---------- 打包多个文件为 ZIP 下载到手机 ----------
const zip = require('./lib/zip');
app.post('/api/pack', wrap(async (req, res) => {
  const b = req.body || {};
  // 文件收集/穿越防护在 ops/pack/create；这里只负责把 zip 流式写回
  const r = await appCtx.ops.run('pack.create', {
    files: Array.isArray(b.files) ? b.files : [], name: b.name || '音乐下载.zip', all: !!b.all,
  });
  if (!r.ok) return res.status(200).json({ ok: false, error: r.error });
  const { entries, zipName } = r.data;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`);
  res.setHeader('Cache-Control', 'no-cache');
  await zip.packTo(entries, res);
  res.end();
}));

// ---------- NCM 解密（把客户端下载的 .ncm 转成 mp3/flac）----------
app.get('/api/ncm/scan', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('ncm.scan', { dir: String(req.query.dir || '').trim() }));
}));

app.post('/api/ncm/convert', wrap(async (req, res) => {
  const b = req.body || {};
  const r = await appCtx.ops.run('ncm.convert', {
    files: Array.isArray(b.files) ? b.files : [],
    outDir: String(b.outDir || '').trim(),
    template: b.template || '',
    overwrite: !!b.overwrite,
  });
  if (r.ok && r.data && !r.data.success) return res.json({ ok: false, error: '全部转换失败', ...r.data });
  sendOp(res, r);
}));

app.post('/api/ncm/selftest', wrap(async (req, res) => {
  const r = await appCtx.ops.run('ncm.selftest', {});
  if (!r.ok) return res.json({ ok: false, error: r.error });
  res.json({ ok: true, test: r.data });
}));

// ---------- 24bit.net provider ----------
app.get('/api/24bit/search', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('provider24.search', {
    q: String(req.query.q || ''), page: Number(req.query.page) || 1, force: req.query.force === '1',
  }));
}));
app.get('/api/24bit/resolve', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('provider24.resolve', {
    id: req.query.id, name: req.query.name, artist: req.query.artist, album: req.query.album,
    quality: String(req.query.quality || '24bit-192'),
  }));
}));

// ---------- UNM 代理服务（进程内整合，统一启停）----------
app.get('/api/unm-proxy', (req, res) => sendOp(res, appCtx.ops.runSync('unm.status', {})));
app.post('/api/unm-proxy/start', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('unm.start', { opts: req.body || {} }));
}));
app.post('/api/unm-proxy/stop', (req, res) => {
  sendOp(res, appCtx.ops.runSync('unm.stop', {}));
});

// ==================== B 站音乐 ====================
// 路由实现已按业务域拆到 lib/server/bili-routes.js（server.js 只做装配）
require('./lib/server/bili-routes').registerBiliRoutes(app, {
  wrap, config, bili, biliAccounts, biliMeta, biliLibrary, biliManager,
});

// ---------- SSE 实时进度：统一事件总线（/api/events?topics=task,preview,bili,log），默认 task 兼容旧事件名 ----------
app.get('/api/events', (req, res) => appCtx.bus.sse(req, res));

// ---------- 洛雪音源管理 ----------
// 列出监测站上的可用音源（含检测结果）
app.get('/api/lx-sources/remote', wrap(async (req, res) => {
  const r = await appCtx.ops.run('lx.remote', { args: [req.query.refresh === '1'] });
  if (!r.ok) return sendOp(res, r);
  const d = r.data || {};
  res.json({ ok: true, summary: d.summary, generatedAt: d.generatedAt, nextCheckAt: d.nextCheckAt,
    count: (d.sources || []).length, sources: d.sources || [], error: d.error || null });
}));

// 列出本地已安装的音源脚本（含启用状态）
app.get('/api/lx-sources/local', wrap(async (req, res) => {
  sendOp(res, await appCtx.ops.run('lx.local', {}));
}));

// 下载远程脚本到本地（body: { url, filename }）
app.post('/api/lx-sources/download', wrap(async (req, res) => {
  const { url, filename } = req.body || {};
  if (!url || !/^https?:\/\//i.test(String(url))) return res.json({ ok: false, error: '缺少有效的脚本 URL' });
  sendOp(res, await appCtx.ops.run('lx.download', { args: [String(url), filename] }));
}));

// 手动导入本地 .js 音源脚本（body: { filename, content }，content 为脚本文本）
app.post('/api/lx-sources/import', wrap(async (req, res) => {
  const { filename, content } = req.body || {};
  if (!content) return res.json({ ok: false, error: '缺少脚本内容' });
  sendOp(res, await appCtx.ops.run('lx.import', { args: [String(filename || ''), String(content)] }));
}));

// 启用/禁用某个本地脚本（body: { filename, enabled }）
app.post('/api/lx-sources/toggle', wrap(async (req, res) => {
  const { filename, enabled } = req.body || {};
  if (!filename) return res.json({ ok: false, error: '缺少 filename' });
  sendOp(res, await appCtx.ops.run('lx.toggle', { args: [String(filename), !!enabled] }));
}));

// 删除本地脚本（body: { filename }）
app.post('/api/lx-sources/delete', wrap(async (req, res) => {
  const { filename } = req.body || {};
  if (!filename) return res.json({ ok: false, error: '缺少 filename' });
  sendOp(res, await appCtx.ops.run('lx.delete', { args: [String(filename)] }));
}));

// 测试某个本地脚本的可用性（对网易云等源实际请求直链）
app.post('/api/lx-sources/test', wrap(async (req, res) => {
  const { filename } = req.body || {};
  if (!filename) return res.json({ ok: false, error: '缺少 filename' });
  sendOp(res, await appCtx.ops.run('lx.test', { args: [String(filename)] }));
}));

// ---------- 日志 / 调试 / 网页配色 ----------
// 路由实现已拆到 lib/server/log-routes.js
require('./lib/server/log-routes').registerLogRoutes(app, {
  wrap, config, logger, webThemes, platforms, store, errorlog, manager, cache,
  fs, path, publicDir, port: PORT, getLastResolved: () => lastResolved,
});

// ---------- 兜底：未知 /api 接口返回 JSON，而不是 Express 默认的 404 HTML ----------
// 前端 api() 只在 content-type 是 json 时才解析，HTML 404 会被显示成「服务返回异常（HTTP 404）」
app.use('/api', (req, res) => {
  logger.child('http').warn(`接口不存在：${req.method} ${req.originalUrl} reqId=${req.id}`);
  res.status(404).json({
    ok: false,
    error: `接口不存在：${req.method} ${req.originalUrl}`,
    stage: 'router',
    hint: '前端请求路径拼错了，或者后端还是旧版本（重启服务再试）',
    reqId: req.id,
  });
});

// /api 内的未捕获异常同样返回 JSON（静态资源请求继续交给默认处理）
app.use((err, req, res, next) => {
  if (req.path.startsWith('/api')) {
    const info = describeError(err);
    logger.child('api').error(`${req.method} ${req.originalUrl} 未捕获异常：${info.message} reqId=${req.id}\n${err && err.stack ? err.stack : ''}`);
    return res.status(500).json({
      ok: false,
      error: info.message,
      stage: `${req.method} ${req.originalUrl}`,
      ...(info.code === null ? {} : { code: info.code }),
      ...(info.hint ? { hint: info.hint } : {}),
      reqId: req.id,
    });
  }
  next(err);
});

// ============================================================
// 启动 / 停止
// 三种用法共用这一套：
//   ① 直接跑      node server.js            （等价于旧行为，端口 8088）
//   ② CLI / TUI   node cli/index.js         （端口 5273，带命令行与日志面板）
//   ③ 程序化调用  require('…/index.js').server.start({ port, quiet: true })
// 关键点：require 本文件**不会**自动监听端口，只有 require.main === module 时才自启。
// ============================================================
let httpServer = null;
let actualPort = 0;
let startingPromise = null;
let lastLanUrl = '';

/**
 * 把实际监听端口写回已安装的 AMLL 插件。
 *
 * 插件不知道 config.json 在哪（它跑在 Tauri WebView 里），以前只能手填地址；
 * appPort 一改就对不上。这里只替换插件文件里带 @port-hint 标记的那一行常量，
 * 别的一个字不碰；没装插件就静默跳过。
 */
function syncAmllPortHint(port) {
  try {
    const base = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
    const file = path.join(base, 'net.stevexmh.amllplayer', 'extensions', 'amll-dynamic-cover.js');
    if (!fs.existsSync(file)) return;
    const src = fs.readFileSync(file, 'utf8');
    const out = src.replace(/(const DOWNLOADER_PORT_HINT = )\d+(\s*;\s*\/\/\s*@port-hint)/, `$1${port}$2`);
    if (out !== src) {
      fs.writeFileSync(file, out);
      logger.child('server').debug(`AMLL 插件端口提示已更新：${port}`);
    }
  } catch (e) { /* AMLL 没装 / 没权限，忽略 */ }
}

/**
 * 启动 HTTP 服务（前端页面 + REST API + SSE）。
 * @param {{port?:number, host?:string, quiet?:boolean}} [opts]
 *   port  监听端口，默认取 PORT 环境变量 > config.appPort（>0）> 8088
 *   host  监听地址，默认 0.0.0.0（局域网可访问）
 *   quiet true = 不打印欢迎横幅（CLI/TUI 自己负责显示）
 * @returns {Promise<{port:number, host:string, url:string, lan:string, already?:boolean}>}
 */
function start(opts = {}) {
  // 默认只监听本机回环；局域网访问需显式 --host=0.0.0.0（或 HOST=0.0.0.0）
  const host = opts.host || process.env.HOST || '127.0.0.1';
  // 放开到非回环地址时启用一次性访问令牌（也可由 opts.token / NETEASE_APP_TOKEN 指定）
  const exposed = !(host === '127.0.0.1' || host === 'localhost' || host === '::1');
  if (exposed) {
    appToken = String(opts.token || process.env.NETEASE_APP_TOKEN || (config.load().appToken || '') || require('crypto').randomBytes(12).toString('hex'));
  } else {
    appToken = String(opts.token || process.env.NETEASE_APP_TOKEN || '');
  }
  // 端口优先级：显式 opts.port（含 0 = 随机空闲端口）> 环境变量 PORT > config.appPort（>0）> 默认 8088
  const wantPort = Number(opts.port !== undefined && opts.port !== null && opts.port !== '' ? opts.port : (process.env.PORT || PORT));

  // 已经起来了：直接返回现有地址（幂等，CLI 重复调用不会炸）
  if (httpServer && httpServer.listening) {
    return Promise.resolve({
      port: actualPort, host, url: `http://localhost:${actualPort}`,
      lan: lastLanUrl || '', already: true,
    });
  }
  if (startingPromise) return startingPromise;

  startingPromise = new Promise((resolve, reject) => {
    let srv;
    try {
      srv = app.listen(wantPort, host);
    } catch (e) {
      startingPromise = null;
      reject(e);
      return;
    }
    httpServer = srv;

    srv.once('listening', () => {
      const port = srv.address().port;
      actualPort = port;
      syncAmllPortHint(port);
      afterListen(port, opts)
        .then((res) => resolve({ port, host, ...res }))
        .catch((e) => {
          logger.child('server').warn(`启动后收尾工作出错：${e && e.message}`);
          resolve({ port, host, url: `http://localhost:${port}`, lan: '' });
        });
    });

    srv.once('error', (e) => {
      httpServer = null;
      startingPromise = null;
      reject(describeListenError(e, wantPort));
    });
  }).finally(() => { startingPromise = null; });

  return startingPromise;
}

/** 关闭 HTTP 服务 + 内置 UNM 代理，返回 Promise（不再直接 process.exit） */
function stop() {
  return new Promise((resolve) => {
    try { unmProxy.stop(); } catch (e) { /* 忽略 */ }
    const srv = httpServer;
    httpServer = null;
    actualPort = 0;
    if (!srv) return resolve({ ok: true });
    let done = false;
    const finish = () => { if (!done) { done = true; resolve({ ok: true }); } };
    try {
      srv.close(finish);
    } catch (e) { finish(); }
    // 有 SSE 长连接时 close 会等很久，2 秒兜底
    const t = setTimeout(finish, 2000);
    if (t.unref) t.unref();
    return undefined;
  });
}

/** 当前实际监听端口（未启动时返回配置里的端口） */
function currentPort() {
  return actualPort || Number(process.env.PORT) || PORT;
}

/** 把监听失败的原始错误翻译成人话（浏览器里点关闭端口被占用时最常遇到） */
function describeListenError(e, port) {
  const err = new Error(
    e && e.code === 'EADDRINUSE'
      ? `端口 ${port} 已被占用：多半是上一次的服务还在跑。先双击「停止服务.cmd」，或换一个端口（--port=5274）再启动。`
      : e && e.code === 'EACCES'
        ? `没有权限监听端口 ${port}，换一个 1024 以上的端口试试。`
        : `启动失败：${(e && e.message) || e}`,
  );
  err.code = e && e.code;
  err.cause = e;
  return err;
}

// ---------- 全局异常兜底：任何未捕获异常/未处理 Promise 拒绝都记录到日志并保持进程存活 ----------
// 之前没有这些处理器，下载流程中一旦某个异步操作抛了未捕获异常，
// Node 会直接崩溃退出且不留任何日志（表现为「莫名其妙崩溃」）。
// 现在统一走 logger：既进内存缓冲（前端能看），也落盘 data/logs/app-YYYY-MM-DD.log。
const crashLog = logger.child('crash');

/**
 * 未处理异常/拒绝来自哪里？
 * 第三方洛雪音源脚本（data/lx-sources/*.js）内部的后端请求超时会自己漏出成
 * 全局未处理拒绝 —— 那不是我们的服务崩了，只是那个音源后端不可用。
 * 以前一律记 `ERROR [crash] 未处理 Promise 拒绝: …整段堆栈`，看着像崩溃；
 * 现在这类只记一条 warn，并写明是哪个脚本的第几行，堆栈不再刷屏。
 */
function thirdPartyScript(err) {
  const stack = (err && err.stack) || String(err || '');
  const m = /[\\/]lx-sources[\\/]([^\\/\s:]+)\.js(?::(\d+):\d+)?/.exec(stack);
  return m ? { file: m[1], line: m[2] || '' } : null;
}

// 同一个脚本同一行、同一句错误 60s 内只记一条：换源时一个失效后端可能连续超时好几次
const crashSeen = new Map();

function reportCrash(kind, err) {
  const script = thirdPartyScript(err);
  const text = (err && err.stack) || String(err);
  if (script) {
    const where = `${script.file}${script.line ? `:${script.line}` : ''}`;
    const headline = text.split('\n')[0];
    const key = `${where}|${headline}`;
    const now = Date.now();
    const prev = crashSeen.get(key);
    if (prev && now - prev.at < 60000) { prev.n++; return; }
    if (crashSeen.size > 200) crashSeen.clear();
    crashSeen.set(key, { at: now, n: 0 });
    const merged = prev && prev.n ? `（前 60s 同类 ${prev.n} 次已合并）` : '';
    crashLog.warn(`音源脚本 ${where} 内部未处理（${kind}）：${headline}${merged}`);
    return;
  }
  crashLog.error(`${kind}: ${text}`);
}

process.on('uncaughtException', (err) => reportCrash('未捕获异常', err));
process.on('unhandledRejection', (reason) => reportCrash('未处理 Promise 拒绝', reason));

/**
 * 监听成功后的收尾工作：UNM 代理整合、音乐库补录、音质标签修正、局域网地址。
 * 全部「尽力而为」——任何一步失败都不该让服务起不来。
 * 输出统一走 logger：TUI 模式下 console 被静音，但仍会进缓冲/落盘，面板里看得到。
 */
async function afterListen(port, opts = {}) {
  const quiet = opts.quiet === true;
  const srvLog = logger.child('server');
  const pkgVersion = (() => { try { return require('./package.json').version || '—'; } catch (e) { return '—'; } })();

  if (!quiet) {
    console.log(`\n  网易云音乐本地下载器已启动  v${pkgVersion}`);
    console.log(`  本机访问:   http://localhost:${port}`);
    console.log(`  进程/日志:  pid ${process.pid} · 级别 ${logger.currentLevel()} · ${logger.stats().file.enabled ? logger.logDir : '仅内存不落盘'}`);
    if (logger.currentLevel() !== 'debug') {
      console.log(`  排查模式:   界面右上「🐞 日志」→ 级别切 debug，可看到每个请求与每次换源细节`);
    }
    console.log(`  调试接口:   GET /api/debug/info · GET /api/logs · GET /api/logs/stream`);
  } else {
    srvLog.info(`HTTP 服务已监听 http://localhost:${port}（v${pkgVersion}, pid ${process.pid}）`);
  }

  // 整合 UNM 代理：52100 空闲则内置接管，已被占用则复用外部进程
  let unmText = '';
  // 音量桥改为懒启动：第一次试听 / 调音量时才拉起常驻 PowerShell（见 lib/player.js），不再在服务启动时预热
  try {
    const st = await unmProxy.start();
    if (st.mode === 'embedded') unmText = `内置运行 @ http://${st.host}:${st.port}（已整合进主进程）`;
    else if (st.mode === 'external') unmText = `复用外部服务 @ http://${st.host}:${st.port}`;
    else unmText = `未启动 ${st.error || ''}`;
  } catch (e) {
    unmText = `启动失败: ${e.message}`;
    srvLog.warn(`UNM 代理启动失败: ${e.message}`);
  }
  if (!quiet) console.log(`  UNM 代理:   ${unmText}`);
  else srvLog.info(`UNM 代理: ${unmText}`);

  // AMLL Player 连接器：只有用户填过地址并在设置里启用才连（连不上不影响下载）
  try {
    const amllCfg = (config.load().preview || {}).amll || {};
    if (amllCfg.enabled && amllCfg.url) {
      const r = amll.connect(amllCfg.url, { enabled: true });
      const mode = amllCfg.autoReconnect === true ? '断线自动重连' : '仅启动时连接一次，断线不自动重连';
      const msg = r.ok ? `${amllCfg.url}（${mode}）` : `配置有误：${r.error}`;
      if (!quiet) console.log(`  AMLL Player: ${msg}`);
      else srvLog.info(`AMLL Player: ${msg}`);
    }
  } catch (e) { srvLog.warn(`AMLL 初始化失败：${e.message}`); }

  // 启动重活：① 把 output 里已有的老文件补录进音乐库（只补没记录的）；
  //          ② 后台修正老记录的音质标签（老数据存的是请求档位，和文件实际对不上）。
  // 默认延后到服务就绪后的空闲时段（config.startup.deferHeavyWork，默认 true），
  // 先让 /api/health、/api/config 等首屏请求及时返回；设成 false 则恢复启动时立刻跑。
  const runHeavyStartup = () => {
    try {
      const n = store.importFromDisk();
      if (n) {
        if (quiet) srvLog.info(`音乐库补录: ${n} 首已存在的本地文件`);
        else console.log(`  音乐库补录: ${n} 首已存在的本地文件`);
      }
    } catch (e) { /* 忽略 */ }
    return relabelLibrary(30)
      .then((n) => {
        if (!n) return;
        if (quiet) srvLog.info(`音质标签修正: ${n} 首`);
        else console.log(`  音质标签修正: ${n} 首`);
      })
      .catch(() => { /* 忽略 */ });
  };
  const startupCfg = config.load().startup || {};
  if (startupCfg.deferHeavyWork !== false) {
    const deferMs = Math.max(0, Math.min(60000, Number(startupCfg.deferMs) || 1500));
    const t = setTimeout(() => {
      srvLog.debug(`启动重活延后 ${deferMs}ms 执行（音乐库补录 / 音质标签修正）`);
      runHeavyStartup();
    }, deferMs);
    if (t.unref) t.unref();
  } else {
    runHeavyStartup();
  }

  // 仅当监听地址不是回环时才算「局域网可访问」；只监听 127.0.0.1 时不再误报局域网地址
  let lan = '';
  const listenHost = opts.host || process.env.HOST || '127.0.0.1';
  const lanExposed = !(listenHost === '127.0.0.1' || listenHost === 'localhost' || listenHost === '::1');
  if (lanExposed) {
    try { lan = await bestLanIP(); } catch (e) { lan = ''; }
  }
  lastLanUrl = lan;
  if (lan) {
    // 局域网放开时附带一次性访问令牌（本机 localhost 不需要）
    const lanUrl = `http://${lan}:${port}${appToken ? `/?token=${appToken}` : ''}`;
    if (appToken) {
      if (quiet) srvLog.warn(`局域网已开放（需访问令牌）：${lanUrl}`);
      else console.log(`  手机/局域网: ${lanUrl}   ← 需带 token（?token=…）\n`);
    } else if (quiet) srvLog.info(`手机/局域网: http://${lan}:${port}`);
    else console.log(`  手机/局域网: http://${lan}:${port}   ← 手机连同一 WiFi 用这个\n`);
  }

  return { url: `http://localhost:${port}`, lan, ...(appToken ? { token: appToken } : {}) };
}

// ---------- 直接运行（node server.js）时自启；被 require 时只导出，不监听 ----------
if (require.main === module) {
  start().catch((e) => {
    console.error(`\n  [启动失败] ${e.message}\n`);
    process.exit(1);
  });
  // 关服务前把 AMLL 那边清干净（否则它的歌词/封面会一直停在最后播的那首）
  const bye = async () => {
    try { preview.stop(); } catch (e) { /* 忽略 */ }
    try { await amll.shutdownClear(); } catch (e) { /* 忽略 */ }
    try { await stop(); } catch (e) { /* 忽略 */ }
    process.exit(0);
  };
  process.once('SIGINT', bye);
  process.once('SIGTERM', bye);
}

module.exports = { app, start, stop, currentPort, logger };

