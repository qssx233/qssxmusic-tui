'use strict';
/**
 * UnblockNeteaseMusic 代理服务的进程内整合层。
 *
 * 背景：过去 UNM 是独立进程跑在 52100，clash 的 PAC 把网易域名转发过去。
 * 本模块把 UNM 代理纳入主进程统一管理：
 *   - 启动时探测目标端口：已被占用（外部 UNM 在跑）→ 直接复用，不重复起
 *   - 端口空闲 → 进程内启动 UNM 的 HTTP 代理接管（PAC 无需改动）
 *   - 统一 start / stop / status，供 server.js 生命周期与 API 使用
 *
 * 只用 UNM 的公开服务端对象（src/server.js 的 http），不改依赖源码。
 */
const net = require('net');
const config = require('./config');

let httpServer = null;
let state = {
  mode: 'stopped', // stopped | embedded | external
  running: false,
  port: 0,
  host: '127.0.0.1',
  error: '',
  startedAt: 0,
};

/** TCP 探测端口是否已被监听 */
function probePort(port, host, timeout = 600) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) { /* ignore */ }
      resolve(open);
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    try { sock.connect(port, host); } catch (e) { finish(false); }
  });
}

/** 正则转义（UNM whitelist 用正则字符串） */
function esc(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 初始化 UNM 所需的全局量（参考其 app.js，但不带上游代理，避免 PAC 回环）：
 * 客户端 -> clash -> PAC -> UNM(52100) -> 网易。若 UNM 再走 clash，会因 PAC 又回到 UNM 死循环。
 */
function setupGlobals(port, host) {
  // F5：UNM 的开关在模块 require 时读 process.env，必须先设好再加载上游模块。
  // 改配置后需重启内置代理（会随主进程重启生效）。
  const cfg = config.load();
  const unmCfg = cfg.unm || {};
  const flagEnv = {
    enableFlac: 'ENABLE_FLAC',
    searchAlbum: 'SEARCH_ALBUM',
    followSourceOrder: 'FOLLOW_SOURCE_ORDER',
    selectMaxBr: 'SELECT_MAX_BR',
  };
  for (const [key, env] of Object.entries(flagEnv)) {
    if ((unmCfg.flags || {})[key] !== undefined) process.env[env] = unmCfg.flags[key] ? 'true' : '';
  }

  const hook = require('@unblockneteasemusic/server/src/hook');
  const unmServer = require('@unblockneteasemusic/server/src/server');
  const { PROVIDERS } = require('@unblockneteasemusic/server/src/consts');
  const targets = Array.from(hook.target.host);

  // 用户显式配置的音源顺序 → UNM 全局匹配顺序（未配置时保持上游默认）
  const configured = (unmCfg.sources || []).filter((s) => s in PROVIDERS);
  if (configured.length) global.source = configured;
  else delete global.source;

  global.address = host;
  global.port = [port];
  global.proxy = null; // UNM 直连网易/音源，避免与 clash PAC 形成回环
  global.hosts = {};
  global.cnrelay = null;
  global.endpoint = 'https://music.163.com';

  unmServer.whitelist = [
    '://[\\w.]*music\\.126\\.net',
    '://[\\w.]*vod\\.126\\.net',
    '://acstatic-dun.126.net',
    '://[\\w.]*\\.netease\\.com',
    '://[\\w.]*\\.163yun\\.com',
    '://[\\w.]*music\\.163\\.com',
  ].concat(targets.map(esc));
  unmServer.authentication = null;
  return unmServer;
}

/** 启动/复用 UNM 代理。返回状态对象 */
async function start(opts = {}) {
  const cfg = config.load();
  const unmCfg = cfg.unm || {};
  const port = Number(opts.port || unmCfg.proxyPort || 52100);
  const host = opts.host || '127.0.0.1';

  // 端口已被占用：外部 UNM（或别的进程）在跑，直接复用
  if (await probePort(port, host)) {
    state = { mode: 'external', running: true, port, host, error: '', startedAt: Date.now() };
    return state;
  }
  if (unmCfg.enabled === false && !opts.force) {
    state = { mode: 'stopped', running: false, port, host, error: 'UNM 已在配置中关闭', startedAt: 0 };
    return state;
  }

  try {
    const unmServer = setupGlobals(port, host);
    httpServer = unmServer.http;
    await new Promise((resolve, reject) => {
      const onError = (e) => { httpServer.removeListener('listening', onListen); reject(e); };
      const onListen = () => { httpServer.removeListener('error', onError); resolve(); };
      httpServer.once('error', onError);
      httpServer.once('listening', onListen);
      httpServer.listen(port, host);
    });
    state = { mode: 'embedded', running: true, port, host, error: '', startedAt: Date.now() };
  } catch (e) {
    httpServer = null;
    state = { mode: 'stopped', running: false, port, host, error: e.message, startedAt: 0 };
  }
  return state;
}

/** 停止内置代理（external 模式不动外部进程） */
function stop() {
  if (httpServer && state.mode === 'embedded') {
    try { httpServer.close(); } catch (e) { /* ignore */ }
    httpServer = null;
  }
  state = Object.assign({}, state, { mode: 'stopped', running: false });
  return status();
}

/** 当前状态 */
function status() {
  return Object.assign({}, state);
}

module.exports = { start, stop, status, probePort };
