'use strict';
/**
 * 「登录一次就把凭证抓回来」。
 *
 * 平台|要什么|怎么自动拿
 *  Spotify | Cookie 里的 sp_dc | 用本机 Chrome/Edge 开一个独立 profile 打开 open.spotify.com，
 *                              CDP 轮询 Cookie（Network.getAllCookies），登录后自动收工
 *  Apple   | amp-api 的 Bearer token（+ 可选 media-user-token）
 *                           | 开 music.apple.com，监听发往 amp-api.music.apple.com 的请求头
 *
 * 为什么不用 Playwright/Puppeteer：这俩要额外装浏览器内核（几百 MB），
 * 而本机本来就有 Chrome/Edge。CDP 只要一个 WebSocket —— Node 22 自带全局 WebSocket，
 * 零依赖就能说上话。
 *
 * 用完关窗口，但**保留 profile 目录**（data/browser-profile/<kind>）：
 * 下次再抓还是登录态，不用重新输密码。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const config = require('./config');
const logger = require('./logger').child('login');

const PROFILE_ROOT = path.join(config.ROOT, 'data', 'browser-profile');
const UA_NOTE = '登录成功后这个窗口会自动关掉';

/** 找本机的 Chromium 系浏览器（Edge 在 Windows 上是必装的，优先用它） */
function findBrowser() {
  const env = process.env.BROWSER_PATH;
  const cands = [];
  if (env) cands.push(env);
  if (process.platform === 'win32') {
    const pf = process.env['PROGRAMFILES'] || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    cands.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Chromium', 'Application', 'chrome.exe'),
    );
  } else if (process.platform === 'darwin') {
    cands.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    cands.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  for (const c of cands) {
    try { if (c && fs.statSync(c).isFile()) return c; } catch (e) { /* 下一个 */ }
  }
  return '';
}

function getJson(port, p, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, timeout: timeoutMs }, (res) => {
      let buf = '';
      res.on('data', (d) => { buf += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch (e) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/** 极简 CDP 客户端：一个页面一个 WS，够用了 */
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (ev) => {
      let msg = null;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch (e) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP 出错'));
        else resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const cb of this.listeners.get(msg.method) || []) {
          try { cb(msg.params || {}); } catch (e) { /* 回调出错不影响监听 */ }
        }
      }
    });
  }

  static async connect(wsUrl, timeoutMs = 8000) {
    if (typeof WebSocket !== 'function') {
      throw new Error(`当前 Node（${process.version}）没有内置 WebSocket，自动抓 Cookie 需要 Node 22+；请手动粘贴`);
    }
    return new Promise((resolve, reject) => {
      let ws;
      try { ws = new WebSocket(wsUrl); } catch (e) { return reject(e); }
      const timer = setTimeout(() => { try { ws.close(); } catch (e) { /* ignore */ } reject(new Error('连接调试端口超时')); }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(new Cdp(ws)); });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('调试端口连接失败')); });
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(cb);
  }

  close() { try { this.ws.close(); } catch (e) { /* ignore */ } }
}

function killTree(pid) {
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(pid, 'SIGKILL');
  } catch (e) { /* 已经退了 */ }
}

/**
 * 打开浏览器 → 等用户登录 → 把凭证抓回来。
 * @param {object} opts
 *   kind        'spotify' | 'apple'
 *   url         打开哪个页面
 *   timeoutMs   最长等多久（默认 300s）
 *   onStep      (text) => void  给 CLI / 前端推状态
 * @returns {Promise<{ok:boolean, kind:string, spDc?:string, developerToken?:string, mediaUserToken?:string, ms:number, error?:string}>}
 */
async function capture(opts = {}) {
  const t0 = Date.now();
  const kind = opts.kind === 'apple' ? 'apple' : 'spotify';
  const timeoutMs = Math.max(30000, Number(opts.timeoutMs) || 300000);
  const step = typeof opts.onStep === 'function' ? opts.onStep : () => {};
  const exe = findBrowser();
  if (!exe) return { ok: false, kind, ms: 0, error: '没找到 Chrome / Edge，请手动粘贴' };

  const port = 9200 + Math.floor(Math.random() * 300);
  const profile = path.join(PROFILE_ROOT, kind);
  try { fs.mkdirSync(profile, { recursive: true }); } catch (e) { /* ignore */ }

  const url = opts.url || (kind === 'spotify'
    ? 'https://open.spotify.com/'
    : 'https://music.apple.com/cn/browse');

  step(`打开浏览器（${path.basename(exe)}），请登录…`);
  const child = spawn(exe, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--new-window',
    url,
  ], { stdio: 'ignore' });

  let cdp = null;
  let exited = false;
  child.on('exit', () => { exited = true; });

  const cleanup = () => {
    try { if (cdp) cdp.close(); } catch (e) { /* ignore */ }
    if (!exited) killTree(child.pid);
  };

  try {
    // 等调试端口起来（Chromium 冷启动 1~4s，首次建 profile 更久）
    let list = null;
    for (let i = 0; i < 60; i++) {
      if (exited) return { ok: false, kind, ms: Date.now() - t0, error: '浏览器被关掉了' };
      list = await getJson(port, '/json/list');
      if (Array.isArray(list) && list.length) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!Array.isArray(list) || !list.length) {
      cleanup();
      return { ok: false, kind, ms: Date.now() - t0, error: '打不开浏览器调试端口（可能被安全软件拦了）' };
    }
    const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || list.find((t) => t.webSocketDebuggerUrl);
    if (!page) {
      cleanup();
      return { ok: false, kind, ms: Date.now() - t0, error: '没有可调试的页面' };
    }

    cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await cdp.send('Network.enable').catch(() => {});
    // 把新的标签页也接上（登录常常会跳新窗口/新标签）
    cdp.on('Target.targetCreated', () => { /* 需要 flatten 模式才有意义，这里只作为心跳 */ });

    let spDc = '';
    let devToken = '';
    let mediaToken = '';

    // Apple：Authorization / media-user-token 只在请求头里，得监听发出的请求
    cdp.on('Network.requestWillBeSentExtraInfo', (p) => {
      const h = (p && p.headers) || {};
      const auth = h.Authorization || h.authorization;
      if (auth && /^Bearer\s+/i.test(auth)) {
        const tok = auth.replace(/^Bearer\s+/i, '').trim();
        // amp-api 的 Bearer 是一段 JWT（eyJ…），别把别家的 token 当宝贝
        if (/^eyJ[\w-]{10,}/.test(tok) && tok.length > 200) devToken = tok;
      }
      const mu = h['Media-User-Token'] || h['media-user-token'];
      if (mu && String(mu).length > 20) mediaToken = String(mu);
    });
    cdp.on('Network.requestWillBeSent', (p) => {
      const h = (p && p.request && p.request.headers) || {};
      const auth = h.Authorization || h.authorization;
      if (auth && /^Bearer\s+/i.test(auth)) {
        const tok = auth.replace(/^Bearer\s+/i, '').trim();
        if (/^eyJ[\w-]{10,}/.test(tok) && tok.length > 200) devToken = tok;
      }
    });

    step('等登录…（登录成功后会自动关掉这个窗口）');
    const deadline = Date.now() + timeoutMs;
    let lastListAt = 0;
    while (Date.now() < deadline) {
      if (exited) {
        // 用户自己关了窗口：先看看已经抓到没有
        break;
      }
      // 每 1.5s 看一次 Cookie（getAllCookies 很轻，比 Domains 查询全）
      try {
        const r = await cdp.send('Network.getAllCookies', {}, 5000);
        const cookies = (r && r.cookies) || [];
        const hit = cookies.find((c) => c.name === 'sp_dc' && c.value && c.value.length > 40);
        if (hit) {
          spDc = hit.value;
          break;
        }
      } catch (e) {
        // 页面切换（登录跳转）时 WS 可能换 target，隔一会儿重连一次
        if (Date.now() - lastListAt > 3000) {
          lastListAt = Date.now();
          const l2 = await getJson(port, '/json/list');
          const p2 = Array.isArray(l2) ? (l2.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || l2[0]) : null;
          if (p2 && p2.webSocketDebuggerUrl && p2.webSocketDebuggerUrl !== page.webSocketDebuggerUrl) {
            try {
              cdp = await Cdp.connect(p2.webSocketDebuggerUrl);
              await cdp.send('Network.enable').catch(() => {});
            } catch (e2) { /* 下次再试 */ }
          }
        }
      }
      if (kind === 'apple' && devToken) break;
      await new Promise((r) => setTimeout(r, 1500));
    }

    const ms = Date.now() - t0;
    if (kind === 'spotify') {
      if (!spDc) return { ok: false, kind, ms, error: exited ? '浏览器被关掉了，没拿到 sp_dc' : `等了 ${Math.round(timeoutMs / 1000)}s 还没检测到登录` };
      return { ok: true, kind, spDc, ms };
    }
    if (!devToken) {
      return {
        ok: false, kind, ms,
        error: exited ? '浏览器被关掉了，没拿到 token' : '没抓到 amp-api 的请求：在打开的窗口里随便播一首歌，再等几秒',
      };
    }
    return { ok: true, kind, developerToken: devToken, mediaUserToken: mediaToken, ms };
  } catch (e) {
    return { ok: false, kind, ms: Date.now() - t0, error: e.message || String(e) };
  } finally {
    cleanup();
    logger.debug(`登录抓取 ${kind} 结束：${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}

/** 抓完直接写进配置（只写拿到的字段，别的原样保留） */
async function captureAndSave(kind, opts = {}) {
  const r = await capture({ ...opts, kind });
  if (!r.ok) return r;
  if (kind === 'spotify') {
    config.save({ dynamicCover: { spotify: { spDc: r.spDc } } });
  } else {
    config.save({ dynamicCover: { apple: { developerToken: r.developerToken, ...(r.mediaUserToken ? { mediaUserToken: r.mediaUserToken } : {}) } } });
  }
  logger.info(`${kind === 'spotify' ? 'Spotify sp_dc' : 'Apple Music token'} 已自动写入配置（${(r.ms / 1000).toFixed(1)}s）`);
  return r;
}

/**
 * 抓 Spotify 的 web player access token。
 *
 * 跟 capture({kind:'spotify'}) 不是一回事：那个只等 Cookie 里的 sp_dc（长期凭证），
 * 这个要的是**请求头里的 Bearer**（短效，约 1 小时）。
 *
 * 为什么非要绕浏览器：2026-12 实测三条换 token 的接口全封了 ——
 *   首页 <script id="session"> 里的 accessToken 已经不再内联；
 *   /get_access_token 直接 403 URL Blocked（Fastly 54113）；
 *   /api/token 回 400 "not permitted under Spotify Developer Terms"。
 * 而浏览器里页面自己发的请求头是正常的，从那儿捞是唯一还活着的路。
 *
 * 匿名态也会发 Bearer（144 字符左右），登录态是 416 左右，靠长度区分。
 * 配置里已有 sp_dc 的话会先注入 Cookie —— 不用手动登录，直接就是登录态。
 *
 * @returns {Promise<{ok:boolean, token?:string, anonymous?:boolean, ms:number, error?:string}>}
 */
async function captureSpotifyToken(opts = {}) {
  const t0 = Date.now();
  const timeoutMs = Math.max(15000, Number(opts.timeoutMs) || 45000);
  const step = typeof opts.onStep === 'function' ? opts.onStep : () => {};
  const exe = findBrowser();
  if (!exe) return { ok: false, ms: 0, error: '没找到 Chrome / Edge' };

  const spDc = String(opts.spDc || (config.load().dynamicCover || {}).spotify?.spDc || '').trim();
  const port = 9200 + Math.floor(Math.random() * 300);
  const profile = path.join(PROFILE_ROOT, 'spotify');
  try { fs.mkdirSync(profile, { recursive: true }); } catch (e) { /* ignore */ }

  step(`打开浏览器（${path.basename(exe)}）…`);
  const child = spawn(exe, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--new-window',
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  let exited = false;
  child.on('exit', () => { exited = true; });
  const cleanup = () => {
    try { if (cdp) cdp.close(); } catch (e) { /* ignore */ }
    if (!exited) killTree(child.pid);
  };

  try {
    let list = null;
    for (let i = 0; i < 60; i++) {
      if (exited) return { ok: false, ms: Date.now() - t0, error: '浏览器被关掉了' };
      list = await getJson(port, '/json/list');
      if (Array.isArray(list) && list.length) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!Array.isArray(list) || !list.length) {
      cleanup();
      return { ok: false, ms: Date.now() - t0, error: '打不开浏览器调试端口（可能被安全软件拦了）' };
    }
    const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || list.find((t) => t.webSocketDebuggerUrl);
    if (!page) {
      cleanup();
      return { ok: false, ms: Date.now() - t0, error: '没有可调试的页面' };
    }

    cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await cdp.send('Network.enable').catch(() => {});
    await cdp.send('Page.enable').catch(() => {});

    // 收集所有见过的 Bearer：同一个 token 会重复出现很多次，按长度挑最长的
    // （登录 token 明显长于匿名 token，这就是最省事的判据）
    const seen = new Map();
    const note = (headers) => {
      const h = headers || {};
      const auth = h.Authorization || h.authorization;
      if (!auth || !/^Bearer\s+/i.test(auth)) return;
      const tok = auth.replace(/^Bearer\s+/i, '').trim();
      if (tok.length < 80) return;
      seen.set(tok, (seen.get(tok) || 0) + 1);
    };
    cdp.on('Network.requestWillBeSentExtraInfo', (p) => note(p && p.headers));
    cdp.on('Network.requestWillBeSent', (p) => note(p && p.request && p.request.headers));

    if (spDc) {
      // 注入 sp_dc：浏览器直接进登录态，省掉「请先登录」这一步。
      // domain 必须是 .spotify.com（前面带点），否则 open.spotify.com 认不到。
      const r = await cdp.send('Network.setCookie', {
        name: 'sp_dc', value: spDc, domain: '.spotify.com', path: '/',
        secure: true, httpOnly: true, sameSite: 'None',
      }, 8000).catch(() => null);
      if (r && r.success) step('已注入 sp_dc，打开播放器…');
      else step('注入 sp_dc 失败，按匿名态试…');
    } else {
      step('没有 sp_dc，只能抓匿名 token（拿不到 Canvas）');
    }

    await cdp.send('Page.navigate', { url: 'https://open.spotify.com/' }).catch(() => {});

    const deadline = Date.now() + timeoutMs;
    let best = '';
    while (Date.now() < deadline) {
      if (exited) break;
      const cand = [...seen.entries()].sort((a, b) => b[0].length - a[0].length)[0];
      if (cand) {
        best = cand[0];
        // 登录 token 一般 350+ 字符，到这就别等了
        if (best.length > 200) break;
      }
      await new Promise((r) => setTimeout(r, 800));
    }

    const ms = Date.now() - t0;
    if (!best) {
      return {
        ok: false, ms,
        error: exited
          ? '浏览器被关掉了，没抓到 token'
          : '没抓到 Bearer：页面可能没加载完，重试一次或者手动开浏览器播一首歌',
      };
    }
    const anonymous = best.length <= 200;
    logger.debug(`Spotify token 抓取：${best.length} 字符 · ${anonymous ? '匿名' : '登录'}态 · ${(ms / 1000).toFixed(1)}s`);
    return { ok: true, token: best, anonymous, ms };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: e.message || String(e) };
  } finally {
    cleanup();
    logger.debug(`抓 Spotify token 结束：${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}

/** 抓 token 并写进配置（accessToken + 抓取时间，用来判断过期） */
async function captureSpotifyTokenAndSave(opts = {}) {
  const r = await captureSpotifyToken(opts);
  if (!r.ok) return r;
  config.save({ dynamicCover: { spotify: { accessToken: r.token, accessTokenAt: Date.now() } } });
  logger.info(`Spotify access token 已写入配置（${r.token.length} 字符 · ${r.anonymous ? '匿名' : '登录'}态 · ${(r.ms / 1000).toFixed(1)}s）`);
  return r;
}

module.exports = {
  capture, captureAndSave, captureSpotifyToken, captureSpotifyTokenAndSave, findBrowser,
  _internals: { Cdp, getJson },
};
