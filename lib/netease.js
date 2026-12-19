// NeteaseCloudMusicApi（894 个模块、约 33MB、启动 1.7s）改为按需加载：
// 只有真正发网易请求时才 require；纯读本地库 / 试听缓存 / 其他音源时零开销。
let _ncmApi = null;
let _ncmRequest = null;
let _createOption = null;
function ncmApi() {
  if (!_ncmApi) _ncmApi = require('NeteaseCloudMusicApi');
  return _ncmApi;
}
function ncmRequestMod() {
  if (!_ncmRequest) _ncmRequest = require('NeteaseCloudMusicApi/util/request');
  return _ncmRequest;
}
function createOptionMod() {
  if (!_createOption) _createOption = require('NeteaseCloudMusicApi/util/option');
  return _createOption;
}
const config = require('./config');
const lyricClean = require('./lyric');
const cache = require('./cache');
const risk = require('./netease-risk');

// 代理健康缓存：一旦检测到代理不可用，冷却期内直接直连（避免每次请求都白试一次超时）
let proxyDownUntil = 0;
// 非本机代理出口被 -460 后的冷却：冷却期内改走直连（仅当代理指向另一出口时才有意义）
let proxyRiskUntil = 0;
// 冷却时长读配置（默认 30s）；每次用时取，改配置无需重启。
const proxyCooldown = () => Number((config.load().timeouts || {}).proxyCooldownMs) || 30000;
const proxyRiskCooldown = () => Number((config.load().riskControl || {}).channelCooldownMs) || 10 * 60 * 1000;
/** 代理是否指向本机（本机 UNM/转发代理 = 和直连同一个出口 IP，切直连没意义） */
function isLocalProxy(url) {
  try {
    const h = new URL(String(url)).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '::1' || h === '[::1]';
  } catch (e) { return true; }
}

// 新版 song/url/v1 的风控缓存：防护层关闭（riskControl.enabled=false）时沿用旧行为——
// 一旦撞到 -460，冷却期内直接走旧接口 /song/url
let v1BlockedUntil = 0;
const V1_BLOCK_COOLDOWN = 10 * 60 * 1000; // 10 分钟

// 模块默认加密方式（与 NCMAPI 各模块内部 createOption(query, 'weapi'|'') 对齐）：
// 这些模块走 weapi 网页协议，身份保持 web（浏览器 UA），不走 eapi 身份档位；其余按 eapi 处理。
const WEAPI_MODULES = new Set([
  'album', 'artist_album', 'artist_top_song', 'song_detail', 'login_status', 'user_playlist',
  'recommend_songs', 'personal_fm', 'fm_trash', 'user_detail', 'msg_private', 'msg_private_history',
  'listentogether_status', 'register_anonimous',
]);
// 写操作模块：调度器按写间隔（默认 500ms）排队，auto 身份用 iphone（社区实证 os=iphone 对写操作更友好）
const WRITE_MODULES = new Set([
  'fm_trash', 'send_text', 'msg_private', 'listentogether_accept', 'listentogether_end',
  'listentogether_room_create', 'listentogether_play_command', 'listentogether_sync_list_command',
]);
function moduleCrypto(name) { return WEAPI_MODULES.has(name) ? 'weapi' : 'eapi'; }
function moduleKind(name) { return WRITE_MODULES.has(name) ? 'write' : 'read'; }

/** 取错误的业务码（兼容 Error.code / err.body.code / err.status） */
function errCode(err) {
  if (!err) return undefined;
  if (typeof err.code === 'number') return err.code;
  if (err.body && err.body.code !== undefined) return Number(err.body.code);
  if (err.status !== undefined) return Number(err.status);
  return undefined;
}

// 音质 level -> 旧接口的 br（旧 /song/url 只认码率数字，不认 level）
const LEVEL_BR = {
  standard: 128000,
  higher: 192000,
  exhigh: 320000,
  lossless: 999000,
  hires: 999000,
  jyeffect: 999000,
  jymaster: 999000,
  sky: 999000,
};

/**
 * 统一的 API 调用封装：自动注入 cookie、realIP、系统代理。
 * NeteaseCloudMusicApi 的每个模块函数签名为 fn(query) -> { body, ... }
 *
 * 代理策略：配置里 proxy.enabled 时，请求走系统代理（默认 UNM 的 127.0.0.1:8080）。
 * 若代理不可用（连接被拒/超时/证书错误等网络层异常），自动降级为直连重试一次，
 * 保证即使没开 UNM 程序也能正常搜索和下载（变灰歌曲再由 UNM.match() 兜底）。
 */
/** 把一次失败整理成便于日志/判断的文本（兼容 Error 与 NCMAPI 的 {status, body} 拒绝对象） */
function errText(err) {
  const parts = [];
  if (err && err.message) parts.push(String(err.message));
  if (err && err.body) {
    if (err.body.msg) parts.push(String(err.body.msg));
    if (err.body.message) parts.push(String(err.body.message));
    if (err.body.code === 502) parts.push('proxy tunnel 502');
  }
  if (!parts.length && err) parts.push(String(err));
  return parts.join(' ');
}

/**
 * 统一的「带代理降级」执行器：exec(withProxy) 返回 Promise。
 * 代理层网络错误（连接被拒/超时/证书/隧道 502 等）→ 冷却期 + 直连重试一次；
 * 网易业务错误（如 -460 / 301）不重试。
 */
function _execWithProxyFallback(cfg, label, exec) {
  const now = Date.now();
  const proxyHealthy = now >= proxyDownUntil && now >= proxyRiskUntil;
  const useProxy = !!(cfg.proxy && cfg.proxy.enabled && cfg.proxy.url && proxyHealthy);
  if (!useProxy) return exec(false);

  return exec(true).catch((err) => {
    const msg = errText(err);
    const isNetworkError = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket|certificate|self.signed|proxy|tunnel|EHOSTUNREACH|502| connect /i.test(msg);
    // 代理隧道错误（502）也算网络问题，需降级
    const proxyCode = err && err.body && (err.body.code === 502 || err.status === 502);
    if (isNetworkError || proxyCode || (err && !err.body)) {
      proxyDownUntil = Date.now() + proxyCooldown(); // 冷却期内直接直连，避免每次都白试
      console.warn(`[proxy] 代理不可用，降级直连 (${label}): ${msg.slice(0, 110)}`);
      return exec(false);
    }
    // 非本机代理（另一个出口 IP）触发 -460：冷却期内改走直连试一次；本机代理和直连同出口，切了也没用
    if (errCode(err) === -460 && cfg.proxy && cfg.proxy.url && !isLocalProxy(cfg.proxy.url)) {
      proxyRiskUntil = Date.now() + proxyRiskCooldown();
      console.warn(`[proxy] 代理出口触发 -460，冷却期改走直连 (${label})`);
      return exec(false);
    }
    throw err;
  });
}

/**
 * 给标准 API 调用拼参数：注入 cookie / realIP / 代理。
 * 防护层开启时：Cookie 追加自洽身份字段与持久设备指纹、eapi 模块带配套 UA、weapi 通道显式指定 crypto。
 */
function buildParams(cfg, query, withProxy, ctx = {}) {
  const params = { ...query };
  const guardOn = ctx.guard !== false;
  if (guardOn && ctx.identity) {
    const fp = risk.getFingerprint(cfg.cookie || '').rec;
    params.cookie = risk.decorateCookie(cfg.cookie || '', ctx.identity, fp, { anonymousToken: risk.getAnonymousToken() });
    if (ctx.identity.ua && ctx.crypto !== 'weapi') params.ua = ctx.identity.ua;
    if (ctx.crypto === 'weapi') params.crypto = 'weapi';
  } else if (cfg.cookie) {
    params.cookie = cfg.cookie;
  }
  if (cfg.realIP) params.realIP = cfg.realIP;
  if (withProxy && cfg.proxy && cfg.proxy.enabled && cfg.proxy.url) {
    params.proxy = cfg.proxy.url;
  }
  return params;
}

/**
 * 防护层包裹：排队（节流 + 并发上限）→ 执行 → 记账（成功 / -460 熔断 / -405 降速 / 其他）。
 * meta: { label, crypto, identityId, kind, guardOn, channelKey, bypassBlock, high }
 */
function _withGuard(cfg, meta, runFn) {
  const rc = cfg.riskControl || {};
  if (meta.guardOn === false || rc.enabled === false) return runFn();
  const intervalMs = meta.kind === 'write' ? rc.writeIntervalMs : rc.readIntervalMs;
  return risk.schedule({
    kind: meta.kind,
    label: meta.label,
    intervalMs,
    high: !!meta.high,
    bypassBlock: !!meta.bypassBlock,
    run: () => Promise.resolve().then(runFn).then((body) => {
      risk.recordSuccess({ label: meta.label, crypto: meta.crypto, identity: meta.identityId });
      return body;
    }, (err) => {
      if (err && err.code === 'ELT_RISK_COOLDOWN') throw err; // 熔断拒绝不是新的风控事件，不重复记账
      const code = errCode(err);
      if (code === -460 || code === 405) {
        const r = risk.recordFailure({
          label: meta.label, channelKey: meta.channelKey || null, crypto: meta.crypto, identity: meta.identityId, code,
        });
        if (code === -460) {
          console.warn(`[netease] 触发 -460 风控：${meta.label}（${meta.crypto}/${meta.identityId}）→ 全局冷却 ${Math.round((r.cooldownMs || 0) / 1000)}s（第 ${r.level} 次连续被拒）${r.channelBlocked ? '，并冷却该通道' : ''}`);
        } else {
          const sl = risk.slowInfo();
          console.warn(`[netease] 触发 405 请求过快：${meta.label} → 降速 ${sl ? sl.factor : 3}x，持续 ${sl ? Math.round(sl.retryAfterMs / 1000) : 0}s`);
        }
      } else {
        risk.recordOther({ label: meta.label, crypto: meta.crypto, identity: meta.identityId, code });
      }
      throw err;
    }),
  });
}

// 匿名 token 自举（并发去重）：仅在未登录且本地没有存过 MUSIC_A 时执行一次；
// 失败后 10 分钟内不再重试，避免每次请求都白发一次注册请求放大风控
let _anonBootstrap = null;
let _anonNextTryAt = 0;
const ANON_RETRY_MS = 10 * 60 * 1000;
async function ensureAnonymousToken(cfg) {
  if (/(^|;\s*)MUSIC_U=/.test(cfg.cookie || '')) return '';
  if (risk.getAnonymousToken()) return '';
  if (cfg.riskControl && cfg.riskControl.anonymousToken === false) return '';
  if (Date.now() < _anonNextTryAt) return '';
  if (_anonBootstrap) return _anonBootstrap;
  _anonBootstrap = (async () => {
    try {
      const api = ncmApi();
      if (typeof api.register_anonimous !== 'function') return '';
      const identity = risk.IDENTITIES.web;
      const fp = risk.getFingerprint('').rec;
      const res = await api.register_anonimous({ cookie: risk.decorateCookie('', identity, fp) });
      const body = res && res.body;
      let token = '';
      if (body && typeof body.cookie === 'string') token = risk.extractCookieValue([body.cookie], 'MUSIC_A');
      if (!token) token = risk.extractCookieValue(res && res.cookie, 'MUSIC_A');
      if (token) {
        risk.saveAnonymousToken(token);
        console.log('[netease] 已自举匿名 token（MUSIC_A），后续匿名请求会带上它');
      } else {
        _anonNextTryAt = Date.now() + ANON_RETRY_MS;
      }
      return token;
    } catch (e) {
      _anonNextTryAt = Date.now() + ANON_RETRY_MS;
      const code = errCode(e);
      if (code === -460 || code === 405) {
        risk.recordFailure({ label: 'register_anonimous', crypto: 'weapi', identity: 'web', code });
      }
      console.warn(`[netease] 匿名 token 自举失败（忽略，继续匿名请求）: ${errText(e).slice(0, 120)}`);
      return '';
    } finally {
      _anonBootstrap = null;
    }
  })();
  return _anonBootstrap;
}

/**
 * 内部统一调用入口：call() 与 songUrl 通道矩阵共用。
 * meta: { crypto, kind, identity, channelKey, bypassBlock, high, guardOn }
 */
function callOpt(moduleName, query, cfg, meta = {}) {
  const fn = ncmApi()[moduleName];
  if (typeof fn !== 'function') {
    return Promise.reject(new Error(`NeteaseCloudMusicApi 无模块: ${moduleName}`));
  }
  const rc = cfg.riskControl || {};
  const guardOn = meta.guardOn !== false && rc.enabled !== false;
  const crypto = meta.crypto || moduleCrypto(moduleName);
  const kind = meta.kind || moduleKind(moduleName);
  const identity = risk.resolveIdentity(cfg, { crypto, kind, identity: meta.identity });
  const m = {
    label: moduleName,
    crypto,
    identityId: identity.id,
    kind,
    guardOn,
    channelKey: meta.channelKey || null,
    bypassBlock: !!meta.bypassBlock,
    high: !!meta.high,
  };
  return _withGuard(cfg, m, async () => {
    if (guardOn) {
      await ensureAnonymousToken(cfg);
      const blk = risk.blockInfo();
      if (blk.blocked && !m.bypassBlock) throw risk.cooldownError(blk);
    }
    const exec = (withProxy) => fn(buildParams(cfg, query, withProxy, { crypto, kind, identity, guard: guardOn })).then((res) => {
      const body = res && res.body;
      if (!body) throw new Error(`${moduleName} 无响应体`);
      if (guardOn) risk.captureCookies(cfg.cookie || '', res.cookie);
      return body;
    });
    return _execWithProxyFallback(cfg, moduleName, exec);
  });
}

function call(moduleName, query = {}, override = {}) {
  const cfg = { ...config.load(), ...override };
  return callOpt(moduleName, query, cfg, {});
}

// ---------- raw 通道（P3）：任意 /api/ 路径的 eapi POST ----------
/** raw 通道只放行 /api/ 开头的网易接口路径（不允许绝对 URL / 协议相对 / 目录穿越） */
const RAW_URI_RE = /^\/api\/[A-Za-z0-9_\-./]+$/;
const RAW_CRYPTOS = ['eapi', 'weapi', 'api', 'linuxapi'];

/** NCMAPI 的 request 在非 200 时 reject 原始 {status, body, cookie}：归一成 Error（保留 .body / .code / .status），不携带 cookie */
function normalizeRawError(uri, err) {
  if (err instanceof Error) return err;
  const body = (err && err.body) || null;
  const code = body && body.code !== undefined ? body.code : (err && err.status);
  const msg = (body && (body.msg || body.message)) || '';
  const e = new Error(`${uri} 请求失败${code !== undefined ? `(code=${code})` : ''}${msg ? `：${msg}` : ''}`);
  if (code !== undefined) e.code = code;
  if (body) e.body = body;
  if (err && err.status !== undefined) e.status = err.status;
  return e;
}

/**
 * 发一条任意 /api/ 路径的网易请求（默认 eapi，POST x-www-form-urlencoded）。
 * 复用 call() 的 cookie / realIP / 代理降级管道；成功返回解密后的响应体 body（含 code），
 * 业务/网络失败抛 Error（带 .code / .body / .status）。
 * @param {string} uri  形如 '/api/middle/im/token-and-chatroom-addr/get'
 * @param {object} [data] 业务参数（会浅拷贝，不修改调用方对象）
 * @param {{crypto?:'eapi'|'weapi'|'api'|'linuxapi', timeout?:number, checkToken?:boolean, config?:object}} [opts]
 */
function callRaw(uri, data = {}, opts = {}) {
  const u = typeof uri === 'string' ? uri.trim() : '';
  if (!RAW_URI_RE.test(u) || u.includes('..') || u.includes('//')) {
    return Promise.reject(Object.assign(new Error(`callRaw 仅接受 /api/ 开头的网易接口路径: ${u || '(空)'}`), { code: 'EINVAL' }));
  }
  const crypto = String((opts && opts.crypto) || 'eapi').toLowerCase();
  if (!RAW_CRYPTOS.includes(crypto)) {
    return Promise.reject(Object.assign(new Error(`callRaw 不支持的加密方式: ${crypto}`), { code: 'EINVAL' }));
  }
  const cfg = { ...config.load(), ...((opts && opts.config) || {}) };
  const timeout = Number(opts && opts.timeout);
  const checkToken = !!(opts && opts.checkToken);
  const rc = cfg.riskControl || {};
  const guardOn = rc.enabled !== false && !(opts && opts.guard === false);
  // raw 通道默认按写操作排队（一起听 / IM 的写接口居多）；只读探针可显式传 kind:'read'
  const kind = (opts && opts.kind) || 'write';
  const identity = risk.resolveIdentity(cfg, { crypto, kind, identity: opts && opts.identity });
  const label = `raw:${u}`;
  const meta = {
    label,
    crypto,
    identityId: identity.id,
    kind,
    guardOn,
    channelKey: (opts && opts.channelKey) || null,
    bypassBlock: !!(opts && opts.bypassBlock),
    high: !!(opts && opts.high),
  };

  const buildOption = (withProxy) => {
    const q = {};
    if (guardOn) {
      const fp = risk.getFingerprint(cfg.cookie || '').rec;
      q.cookie = risk.decorateCookie(cfg.cookie || '', identity, fp, { anonymousToken: risk.getAnonymousToken() });
      if (identity.ua && crypto !== 'weapi') q.ua = identity.ua;
    } else if (cfg.cookie) {
      q.cookie = cfg.cookie;
    }
    if (cfg.realIP) q.realIP = cfg.realIP;
    if (withProxy && cfg.proxy && cfg.proxy.enabled && cfg.proxy.url) q.proxy = cfg.proxy.url;
    if (Number.isFinite(timeout) && timeout > 0) q.timeout = Math.round(timeout);
    if (checkToken) q.checkToken = true;
    return createOptionMod()(q, crypto);
  };

  return _withGuard(cfg, meta, async () => {
    if (guardOn) {
      await ensureAnonymousToken(cfg);
      const blk = risk.blockInfo();
      if (blk.blocked && !meta.bypassBlock) throw risk.cooldownError(blk);
    }
    const exec = (withProxy) => Promise.resolve()
      .then(() => ncmRequestMod()(u, { ...(data || {}) }, buildOption(withProxy)))
      .then((res) => {
        const body = res && res.body;
        if (!body) throw new Error(`callRaw ${u} 无响应体`);
        if (guardOn) risk.captureCookies(cfg.cookie || '', res.cookie);
        return body;
      }, (err) => {
        throw normalizeRawError(u, err);
      });
    return _execWithProxyFallback(cfg, label, exec);
  });
}

// raw GET 只放行探针类只读用途的固定网易域名（不接受任意用户可控 URL）
const RAW_GET_HOSTS = new Set([
  'ac.dun.163yun.com',
  'dun.163.com',
  'acstatic-dun.126.net',
  'music.163.com',
  'interface.music.163.com',
  'interface3.music.163.com',
  'interfacepc.music.163.com',
]);

/**
 * 最小 GET helper（原生 fetch）：仅供 checkToken 探针等只读探测，不发任意 URL。
 * 只允许 https + 白名单域名；返回 { status, ok, text }（不自动解析 JSON）。
 * @param {string} url
 * @param {{headers?:object, timeoutMs?:number}} [opts]
 */
async function getRaw(url, opts = {}) {
  let u;
  try {
    u = new URL(String(url || ''));
  } catch (e) {
    throw Object.assign(new Error('getRaw：URL 格式不对'), { code: 'EINVAL' });
  }
  if (u.protocol !== 'https:' || !RAW_GET_HOSTS.has(u.hostname.toLowerCase())) {
    throw Object.assign(new Error(`getRaw：只允许白名单内的 https 网易域名（${u.hostname || '非法'}）`), { code: 'EINVAL' });
  }
  if (typeof fetch !== 'function') {
    throw Object.assign(new Error('getRaw：当前 Node 没有 fetch'), { code: 'EINVAL' });
  }
  const timeoutMs = Math.max(1000, Math.min(30000, Number(opts && opts.timeoutMs) || 10000));
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(u.toString(), {
      method: 'GET',
      headers: (opts && opts.headers) || {},
      redirect: 'follow',
      signal: ctrl ? ctrl.signal : undefined,
    });
    const text = await res.text();
    return { status: res.status, ok: !!res.ok, text };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------- 动态 checkToken（多人房写操作请求体携带，P3 第二轮）----------
// 只读 GET 拿新鲜 token（形如 null([200,<n>,"<32位token>"])），短 TTL 缓存；失败抛错不静默。
const CHECKTOKEN_URL = 'https://ac.dun.163yun.com/v3/b?pn=YD00000558929251';
const CHECKTOKEN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const CHECKTOKEN_TTL_MS = 30000;
let checkTokenCache = { token: '', expiresAt: 0 };

/** 从 v3 响应文本里提取 checkToken：形如 null([200,<n>,"<token>"])；提不到 / code 非 200 返回 '' */
function parseCheckTokenResponse(text) {
  const m = /null\(\[(\d+),\d+,"([^"]+)"\]\)/.exec(String(text || ''));
  if (!m) return '';
  if (String(m[1]) !== '200') return '';
  return m[2] || '';
}

/**
 * 取一个新鲜的动态 checkToken（写操作放进请求体 checkToken 字段）。
 * 30s 短 TTL 缓存（opts.ttlMs 可覆盖）；失败抛 Error（code='ELT_CHECKTOKEN'），不静默返回空串。
 * @param {{force?:boolean, ttlMs?:number, getRaw?:Function}} [opts]
 */
async function getCheckToken(opts = {}) {
  const force = !!(opts && opts.force);
  const ttlRaw = opts && opts.ttlMs !== undefined ? Number(opts.ttlMs) : CHECKTOKEN_TTL_MS;
  const ttlMs = Number.isFinite(ttlRaw) ? Math.max(0, ttlRaw) : CHECKTOKEN_TTL_MS;
  const now = Date.now();
  if (!force && checkTokenCache.token && now < checkTokenCache.expiresAt) return checkTokenCache.token;
  const fetchRaw = opts && typeof opts.getRaw === 'function' ? opts.getRaw : getRaw;
  let res;
  try {
    res = await fetchRaw(CHECKTOKEN_URL, { headers: { 'User-Agent': CHECKTOKEN_UA }, timeoutMs: 12000 });
  } catch (e) {
    throw Object.assign(new Error(`获取 checkToken 失败：${(e && e.message) || e}`), { code: 'ELT_CHECKTOKEN' });
  }
  if (!res || !res.ok) {
    throw Object.assign(new Error(`获取 checkToken 失败(HTTP ${res && res.status})`), { code: 'ELT_CHECKTOKEN' });
  }
  const token = parseCheckTokenResponse(res.text);
  if (!token) {
    throw Object.assign(new Error('获取 checkToken 失败：响应里没有 token'), { code: 'ELT_CHECKTOKEN' });
  }
  checkTokenCache = { token, expiresAt: now + ttlMs };
  return token;
}

/** 清掉 checkToken 缓存（测试 / 账号切换时用） */
function clearCheckTokenCache() {
  checkTokenCache = { token: '', expiresAt: 0 };
}

/** 把网易的 song 对象归一化成下载器内部结构（含完整元信息） */
function normalizeSong(raw) {
  if (!raw) return null;
  const artists = raw.ar || raw.artists || [];
  const album = raw.al || raw.album || {};
  const artistText = artists.map((a) => a.name || '').filter(Boolean).join(' / ');
  return {
    id: raw.id,
    name: raw.name,
    artists: artists.map((a) => a.name || '').filter(Boolean),
    artistText,
    albumId: album.id || null,
    albumName: album.name || '',
    albumArtist: (album.artist && album.artist.name) || artistText,
    duration: raw.dt || raw.duration || 0,
    cover: album.picUrl || album.blurPicUrl || '',
    publishYear: raw.publishTime ? String(new Date(raw.publishTime).getFullYear()) : '',
    // 元信息补充
    track: raw.no || 0,                       // 曲目号
    disc: raw.cd || '1',                      // 光盘号
    alias: (raw.alia || raw.alias || []).join(' / '), // 别名
    // 作曲/作词：优先歌曲详情字段，歌词里的"作词:xxx"行稍后由 lyric 解析补充
    composer: (raw.composers || []).map((c) => c.name).filter(Boolean).join(' / ') || '',
    lyricist: (raw.lyricists || []).map((l) => l.name).filter(Boolean).join(' / ') || '',
    _raw: raw,
  };
}

function normalizeSongs(list) {
  return (list || []).map(normalizeSong).filter(Boolean);
}

/** 搜索：type 1=单曲 10=专辑 100=歌手 1000=歌单 */
async function search(keywords, type = 1, limit = 30, offset = 0) {
  const ck = `${type}|${keywords}|${limit}|${offset}`;
  return cache.search.get(ck, async () => {
    const body = await call('cloudsearch', { keywords, type, limit, offset });
    if (body.code !== 200) throw new Error(`搜索失败(code=${body.code})`);
    const result = body.result || {};
    const out = { type, keyword: keywords, total: result.songCount || result.albumCount || result.artistCount || result.playlistCount || 0 };

    switch (Number(type)) {
      case 1:
        out.songs = normalizeSongs(result.songs);
        break;
      case 10:
        out.albums = (result.albums || []).map((a) => ({
          id: a.id, name: a.name,
          artist: (a.artist && a.artist.name) || (a.artists && a.artists[0] && a.artists[0].name) || '',
          cover: a.picUrl || a.blurPicUrl || '',
          size: a.size || 0,
          publishTime: a.publishTime,
        }));
        break;
      case 100:
        out.artists = (result.artists || []).map((a) => ({ id: a.id, name: a.name, picUrl: a.picUrl || '' }));
        break;
      case 1000:
        out.playlists = (result.playlists || []).map((p) => ({
          id: p.id, name: p.name,
          creator: p.creator && p.creator.nickname || '',
          cover: p.coverImgUrl || '',
          trackCount: p.trackCount || 0,
        }));
        break;
      default:
        out.songs = normalizeSongs(result.songs);
    }
    return out;
  });
}

/** 专辑详情 -> { album, songs } */
async function album(id) {
  return cache.detail.get(`album|${id}`, async () => {
    const body = await call('album', { id });
    if (body.code !== 200) throw new Error(`专辑获取失败(code=${body.code})`);
    const ab = body.album || {};
    const albumArtist = ab.artist && ab.artist.name || (ab.artists && ab.artists[0] && ab.artists[0].name) || '';
    // 专辑级艺术家（album.artist）才是「专辑艺术家」；单曲数据里的 al 对象通常不带 artist 字段，
    // 导致 normalizeSong 里 albumArtist 退化成每首歌的演唱者。这里把专辑艺术家注入到每首歌，
    // 让整张专辑的所有歌曲都正确标记 album_artist（合辑里各曲演唱者不同时尤其重要）。
    const songs = normalizeSongs(body.songs).map((s) => (albumArtist ? { ...s, albumArtist } : s));
    return {
      album: {
        id: ab.id, name: ab.name,
        artist: albumArtist,
        cover: ab.picUrl || ab.blurPicUrl || '',
        publishTime: ab.publishTime,
        description: ab.description || '',
      },
      songs,
    };
  });
}

/** 歌手详情 + 全部专辑（歌手下钻用，自动翻页拉全量） */
async function artistAlbums(id, limit = 200, offset = 0, maxPages = 20) {
  const raw = [];
  let artist = null;
  let cur = offset;
  let more = true;
  // 网易云 artist/albums 接口 more=true 时需 offset 翻页，否则多产歌手（如洛天依 900+ 张）会被截断
  for (let p = 0; p < maxPages && more; p++) {
    const body = await call('artist_album', { id, limit, offset: cur });
    if (body.code !== 200) throw new Error(`歌手专辑获取失败(code=${body.code})`);
    if (!artist) artist = body.artist || {};
    const list = body.hotAlbums || body.albums || [];
    list.forEach((a) => raw.push({
      id: a.id, name: a.name,
      artist: a.artist && a.artist.name || '',
      cover: a.picUrl || a.blurPicUrl || '',
      size: a.size || 0,
      publishTime: a.publishTime || 0,
    }));
    more = !!body.more && list.length > 0;
    cur += list.length;
  }
  // 网易云 artist/albums 接口把「单曲 / EP / Remix / 翻唱」也混进 hotAlbums，
  // 这里按「歌曲数」归类并排序，让正式专辑靠前、杂项单曲沉底，避免列表被刷屏。
  const classify = (a) => (a.size >= 8 ? 'full' : a.size >= 3 ? 'ep' : 'single');
  raw.forEach((a) => { a.kind = classify(a); });
  // 去重（翻页边界偶有重叠）
  const seen = new Set();
  const uniq = raw.filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)));
  uniq.sort((x, y) => {
    const kx = { full: 0, ep: 1, single: 2 }[x.kind];
    const ky = { full: 0, ep: 1, single: 2 }[y.kind];
    if (kx !== ky) return kx - ky;              // 正式专辑优先
    if (y.size !== x.size) return y.size - x.size; // 歌曲数多优先
    return (y.publishTime || 0) - (x.publishTime || 0); // 新的优先
  });
  const fullCount = uniq.filter((a) => a.kind === 'full').length;
  return {
    artist: { id: artist ? artist.id : id, name: artist ? artist.name : '', picUrl: artist ? (artist.picUrl || artist.img1v1Url) : '' },
    albums: uniq,
    total: uniq.length,
    fullCount,
    truncated: more,
  };
}

/** 歌单详情 -> { playlist, songs } */
async function playlist(id) {
  return cache.detail.get(`playlist|${id}`, async () => {
    const body = await call('playlist_detail', { id });
    if (body.code !== 200) throw new Error(`歌单获取失败(code=${body.code})`);
    const pl = body.playlist || {};

    // 注意：/api/v6/playlist/detail 的 playlist.tracks 只带前 1000 首，
    // 但 playlist.trackIds 是全量。1500 首的歌单必须按 trackIds 再取一次详情，
    // 否则 /pl N --add 只会入列 1000 首（剩下 500 首静默丢失）。
    let songs = normalizeSongs(pl.tracks);
    const ids = (Array.isArray(pl.trackIds) ? pl.trackIds : [])
      .map((t) => t && t.id)
      .filter((x) => x != null && x !== '');
    if (ids.length > songs.length) {
      try {
        const full = await songDetail(ids);            // 内部按 200 一批
        const byId = new Map();
        for (const s of songs) byId.set(String(s.id), s);
        for (const s of full) byId.set(String(s.id), s);
        songs = ids.map((sid) => byId.get(String(sid))).filter(Boolean);
      } catch (e) {
        // 全量详情失败就退回已有的前 N 首，别让整个歌单打不开
        console.warn(`[netease] 歌单 ${id} 全量曲目获取失败，只用前 ${songs.length} 首：${e.message}`);
      }
    }

    return {
      playlist: {
        id: pl.id, name: pl.name,
        creator: pl.creator && pl.creator.nickname || '',
        cover: pl.coverImgUrl || '',
        trackCount: pl.trackCount || ids.length || songs.length,
      },
      songs,
    };
  });
}

/** 单曲详情（支持数组，内部按 200 一批请求） */
async function songDetail(ids) {
  const idList = (Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean);
  if (!idList.length) return [];
  return cache.detail.get(`detail|${idList.join(',')}`, async () => {
    const out = [];
    for (let i = 0; i < idList.length; i += 200) {
      const part = idList.slice(i, i + 200);
      // 注意：song_detail 模块要求的是逗号分隔的 ids，不是 c 参数
      const body = await call('song_detail', { ids: part.join(',') });
      if (body.code !== 200) throw new Error(`歌曲详情失败(code=${body.code})`);
      out.push(...normalizeSongs(body.songs));
    }
    return out;
  });
}

/** freeTrialInfo → 试听片段时长（ms）；缺字段时按 30s 兜底 */
function trialEndMsOf(item) {
  const ft = item && item.freeTrialInfo;
  if (!ft) return 0;
  const end = Number(ft.end) || 0;
  const start = Number(ft.start) || 0;
  const ms = (end - start) * 1000;
  return ms > 0 ? ms : 30000;
}

// /song/url/v1 通道矩阵（docs/风控调研-460-解决方案-2026-12-19.md §4.2.2）：
//   weapi（AlgerMusicPlayer #801：同账号同 cookie 下 weapi 20/20 成功）→ eapi + iphone → eapi + pc → 旧 /song/url。
// 每档冷却键 = 接口×协议×身份，落盘共享；同一首曲的降级链（bypassBlock）在全局冷却期间仍允许走完下一档。
const SONG_CHANNELS = {
  weapi: { id: 'weapi', crypto: 'weapi', identity: undefined, key: 'song_url_v1|weapi|web' },
  iphone: { id: 'iphone', crypto: 'eapi', identity: 'iphone', key: 'song_url_v1|eapi|iphone' },
  android: { id: 'android', crypto: 'eapi', identity: 'android', key: 'song_url_v1|eapi|android' },
  pc: { id: 'pc', crypto: 'eapi', identity: 'pc', key: 'song_url_v1|eapi|pc' },
  legacy: { id: 'legacy', crypto: 'eapi', identity: undefined, key: 'song_url|eapi|pc' },
};

/** 旧接口 /song/url：v1 各通道都被 -460 时的兜底（实测免费曲能拿到完整 320k） */
async function songUrlLegacy(id, level, opts = {}) {
  const br = LEVEL_BR[level] || 320000;
  const cfg = { ...config.load(), ...(opts.cfgOverride || {}) };
  const body = await callOpt('song_url', { id, br }, cfg, {
    crypto: 'eapi', bypassBlock: !!opts.bypassBlock, channelKey: SONG_CHANNELS.legacy.key,
  });
  if (body.code !== 200) {
    const err = new Error(`播放链接返回异常(code=${body.code}, msg=${body.message || body.msg || ''})`);
    err.code = body.code;
    throw err;
  }
  const item = (body.data || [])[0];
  if (!item || !item.url) return null;
  // 旧接口对无版权/VIP 曲也会给 128k 试听片段，用 freeTrialInfo 标记
  return { url: item.url, trial: !!item.freeTrialInfo, trialEndMs: trialEndMsOf(item), item, legacy: true };
}

/** 是否是 -460（风控 / 无权限），该错误值得降级到旧接口而不是直接放弃 */
function isRiskControl(err) {
  return !!err && (err.code === -460 || (err.body && err.body.code === -460));
}

/** 防护层关闭时的旧行为：eapi v1 撞 -460 → 进程内冷却 10 分钟并改走旧 /song/url */
async function songUrlCompat(id, lvl) {
  if (Date.now() < v1BlockedUntil) return songUrlLegacy(id, lvl, { bypassBlock: true });
  try {
    const body = await call('song_url_v1', { id, level: lvl });
    if (body.code === -460) {
      v1BlockedUntil = Date.now() + V1_BLOCK_COOLDOWN;
      console.warn('[netease] song/url/v1 触发 -460 风控，本进程改用旧接口 song/url（10 分钟内不再尝试 v1）');
      return songUrlLegacy(id, lvl, { bypassBlock: true });
    }
    if (body.code !== 200) {
      const err = new Error(`播放链接返回异常(code=${body.code}, msg=${body.message || ''})`);
      err.code = body.code;
      throw err;
    }
    const item = (body.data || [])[0];
    if (!item || !item.url) return null;
    return { url: item.url, trial: !!item.freeTrialInfo, trialEndMs: trialEndMsOf(item), item };
  } catch (e) {
    if (isRiskControl(e)) {
      v1BlockedUntil = Date.now() + V1_BLOCK_COOLDOWN;
      console.warn('[netease] song/url/v1 触发 -460 风控，本进程改用旧接口 song/url（10 分钟内不再尝试 v1）');
      return songUrlLegacy(id, lvl, { bypassBlock: true });
    }
    throw e;
  }
}

/**
 * 获取官方播放链接；变灰返回 null。
 * 防护层开启时按 songChannels 逐档尝试（通道被冷却则跳过），某档 -460 只冷却该档并继续下一档，
 * 全部不可用后兜底旧 /song/url（再由下载器交给 UNM / 跨平台换源）。
 */
async function songUrl(id, level) {
  const cfg = config.load();
  const lvl = level || cfg.quality;
  const rc = cfg.riskControl || {};
  if (rc.enabled === false) return songUrlCompat(id, lvl);

  const order = Array.isArray(rc.songChannels) && rc.songChannels.length
    ? rc.songChannels
    : ['weapi', 'iphone', 'pc', 'legacy'];
  let lastErr = null;
  // 只有「本次调用链自己刚撞到 -460」之后，才允许在全局冷却期间继续试下一档；
  // 若是别的请求触发的熔断（调度器直接拒绝），本首立即停手交给上层换源，不当新请求硬闯。
  let sawRisk = false;
  for (const name of order) {
    if (name === 'legacy') break; // 旧接口统一放到最后兜底
    const ch = SONG_CHANNELS[name];
    if (!ch) continue;
    if (risk.isChannelBlocked(ch.key)) continue;
    try {
      const body = await callOpt('song_url_v1', { id, level: lvl }, cfg, {
        crypto: ch.crypto, identity: ch.identity, channelKey: ch.key, bypassBlock: sawRisk,
      });
      if (body.code === -460) {
        // 正常不会走到这里（request 层已拒绝并记账）；兜底处理保持等价语义
        risk.recordFailure({ label: 'song_url_v1', channelKey: ch.key, crypto: ch.crypto, identity: ch.identity || 'web', code: -460 });
        lastErr = Object.assign(new Error('播放链接返回异常(code=-460)'), { code: -460, body });
        sawRisk = true;
        continue;
      }
      if (body.code !== 200) {
        const err = new Error(`播放链接返回异常(code=${body.code}, msg=${body.message || ''})`);
        err.code = body.code;
        throw err;
      }
      const item = (body.data || [])[0];
      if (!item || !item.url) return null;
      return { url: item.url, trial: !!item.freeTrialInfo, trialEndMs: trialEndMsOf(item), item, channel: ch.id };
    } catch (e) {
      if (e && e.code === 'ELT_RISK_COOLDOWN') throw e; // 别的请求已触发全局熔断：本首不再打官方接口
      if (isRiskControl(e)) { lastErr = e; sawRisk = true; continue; }
      throw e;
    }
  }
  if (risk.isChannelBlocked(SONG_CHANNELS.legacy.key)) {
    // 连旧接口也在冷却：直接按风控冷却报错（上层交给换源兜底），不再白发请求
    throw lastErr && isRiskControl(lastErr) ? lastErr : risk.cooldownError({ retryAfterMs: 1000 });
  }
  return songUrlLegacy(id, lvl, { bypassBlock: sawRisk });
}

/**
 * 获取歌词并合并为完整 LRC。
 * 返回 { lrc, translated, romaji, lyricist, composer }：
 *  - lrc: 原唱歌词（或翻译合并版，取决于配置）
 *  - translated: 单独翻译歌词文本
 *  - lyricist/composer: 从 lrc 的 "[00:xx] 作词 : xxx" 行解析出的作者
 */
async function lyric(id, opts = {}) {
  const lk = `lyric|${id}|${opts.mergeTranslation !== false ? 1 : 0}|${Number(opts.offsetMs) || 0}`;
  return cache.lyric.get(lk, () => fetchLyric(id, opts));
}

async function fetchLyric(id, opts = {}) {
  const body = await call('lyric', { id });
  if (body.code !== 200) throw new Error(`歌词获取失败(code=${body.code})`);
  const orig = (body.lrc && body.lrc.lyric) || '';
  const trans = (body.tlyric && body.tlyric.lyric) || '';
  const roma = (body.romalrc && body.romalrc.lyric) || '';

  // 从原唱歌词里解析作词/作曲/编曲（网易把这些写在 LRC 前面的时间轴行里）
  let lyricist = '';
  let composer = '';
  const metaRe = /^\[\d{2}:\d{2}[.:]\d+\]\s*(作词|作曲|编曲|Lyricist|Composer|Arranger)\s*[:：]\s*(.+)$/gim;
  let m;
  while ((m = metaRe.exec(orig)) !== null) {
    const val = m[2].trim();
    if (/^(作词|Lyricist)$/i.test(m[1]) && !lyricist) lyricist = val;
    if (/^(作曲|Composer)$/i.test(m[1]) && !composer) composer = val;
  }

  // 合并翻译：把翻译行拼到对应时间轴后面，形如 "[00:12.00]原词 / 译词"
  let merged = orig;
  if (opts.mergeTranslation !== false && trans) {
    merged = mergeLyrics(orig, trans);
  }

  // 规范化：统一时间戳格式、剔除 [99:xx] 广告尾巴与作词/版权署名行、可选整体平移
  const cleaned = lyricClean.normalize(merged, { offsetMs: Number(opts.offsetMs) || 0 });

  // 从署名行里补一次作词/作曲（正常歌词里那几行已被清洗掉，但信息仍保留在 credits 中）
  if (!lyricist || !composer) {
    for (const c of cleaned.credits) {
      const mm = c.match(/^(作词|作曲)\s*[:：]\s*(.+)$/);
      if (!mm) continue;
      if (mm[1] === '作词' && !lyricist) lyricist = mm[2].trim();
      if (mm[1] === '作曲' && !composer) composer = mm[2].trim();
    }
  }

  return {
    lrc: cleaned.lrc,
    raw: merged,
    original: orig,
    translated: trans,
    romaji: roma,
    lyricist,
    composer,
    credits: cleaned.credits,
    stats: {
      lines: cleaned.lines.filter((l) => l.text).length,
      first: cleaned.first,
      last: cleaned.last,
      dropped: cleaned.dropped,
      offsetMs: cleaned.offsetMs,
    },
  };
}

/** 把翻译歌词按时间轴合并进原唱歌词 */
function mergeLyrics(orig, trans) {
  const parseMap = (text) => {
    const map = new Map();
    const re = /\[(\d{2}:\d{2}[.:]\d{1,3})\](.*)$/gm;
    let m;
    while ((m = re.exec(text)) !== null) {
      const key = m[1].replace('.', ':');
      const val = m[2].trim();
      if (val) map.set(key, val);
    }
    return map;
  };
  const tMap = parseMap(trans);
  if (tMap.size === 0) return orig;

  const lines = orig.split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    const mm = line.match(/^\[(\d{2}:\d{2}[.:]\d{1,3})\](.*)$/);
    if (mm) {
      const key = mm[1].replace('.', ':');
      const tv = tMap.get(key);
      if (tv && mm[2].trim() && tv !== mm[2].trim()) {
        // 必须补回方括号：mm[1] 只捕获了 "00:14.330"，漏掉 [] 会让整行失去时间戳，
        // 后续 normalize 会把整首歌词当无时间戳的注释全部丢掉（lrc 变空）
        out.push(`[${mm[1]}]${mm[2]} / ${tv}`);
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n');
}

/** 登录状态。cookieOverride 用于校验“刚扫码拿到的 cookie”或切换账号前的检查 */
async function loginStatus(cookieOverride) {
  try {
    const ck = cookieOverride !== undefined
      ? config.normalizeCookie(cookieOverride)
      : (config.load().cookie || '');
    // 关键 cookie 缺失时直接给出提示，避免只显示“未登录”让人以为 cookie 没保存
    if (ck && !/(^|;\s*)MUSIC_U=/.test(ck)) {
      return { loggedIn: false, error: 'cookie 中缺少 MUSIC_U，请重新扫码登录或粘贴完整 cookie' };
    }
    const body = await call('login_status', {}, cookieOverride !== undefined ? { cookie: ck } : {});
    // 新版 NeteaseCloudMusicApi 把结果多包了一层 data：{ data: { code, account, profile } }
    const d = (body && body.data) || body || {};
    const code = d.code !== undefined ? d.code : body.code;
    if (code !== undefined && Number(code) !== 200) {
      return { loggedIn: false, error: `登录状态查询失败(code=${code}, msg=${d.message || body.message || ''})` };
    }
    const p = d.profile || body.profile;
    return {
      loggedIn: !!(p && p.userId),
      nickname: (p && p.nickname) || '',
      userId: (p && p.userId) || '',
      vipType: (p && p.vipType) || 0,
    };
  } catch (e) {
    return { loggedIn: false, error: e.message };
  }
}

// ---------- 账号相关（需要登录）----------
/** 我的歌单（含“我喜欢的音乐”，subscribed=收藏的歌单） */
async function userPlaylists(uid, limit = 100) {
  const body = await call('user_playlist', { uid, limit });
  if (body.code !== 200) throw new Error(`歌单列表获取失败(code=${body.code})`);
  return {
    more: !!body.more,
    playlists: (body.playlist || []).map((p) => ({
      id: p.id,
      name: p.name,
      cover: p.coverImgUrl || '',
      trackCount: p.trackCount || 0,
      creator: (p.creator && p.creator.nickname) || '',
      subscribed: !!p.subscribed,
      specialType: p.specialType || 0,
    })),
  };
}

/** 我喜欢的音乐（id 列表 -> 歌曲详情） */
async function likedSongs(uid) {
  const body = await call('likelist', { uid });
  if (body.code !== 200) throw new Error(`喜欢列表获取失败(code=${body.code})`);
  const ids = (body.ids || []).slice(0, 1000);
  const songs = await songDetail(ids);
  return { total: ids.length, songs };
}

/** 每日推荐 */
async function dailySongs() {
  const body = await call('recommend_songs', {});
  if (body.code !== 200) throw new Error(`每日推荐获取失败(code=${body.code})`);
  const list = (body.data && body.data.dailySongs) || body.recommend || [];
  return { songs: normalizeSongs(list) };
}

/**
 * 私人FM（/api/v1/radio/get，每次约 3 首）。
 * 需要登录 cookie；未登录时网易返回 code=301。
 */
async function personalFm() {
  const body = await call('personal_fm', {});
  if (body.code !== 200) {
    const hint = body.code === 301 ? '，需要先登录（网页右上角扫码）' : '';
    throw new Error(`私人FM获取失败(code=${body.code}${hint})`);
  }
  const list = body.data || [];
  return { songs: normalizeSongs(list) };
}

/**
 * 私人FM垃圾桶：把某首标记为「不喜欢」（songId + time，alg 固定 RT）。
 * 官方语义：垃圾桶里的歌短期内不再出现在私人FM推送里。
 */
async function fmTrash(id, time = 25) {
  const body = await call('fm_trash', { id, time });
  if (body.code !== 200) {
    throw new Error(`私人FM垃圾桶失败(code=${body.code})`);
  }
  return { ok: true, id };
}

/** 歌手热门单曲（默认取前 30 首，按网易热度排序） */
async function artistTopSongs(id, limit = 30) {
  const body = await call('artist_top_song', { id });
  if (body.code !== 200) throw new Error(`歌手热门歌曲获取失败(code=${body.code})`);
  return { songs: normalizeSongs(body.songs || []).slice(0, limit) };
}

/** 歌手全部歌曲（分页拉取，最多 max 首） */
async function artistSongs(id, max = 300) {
  const songs = [];
  const pageSize = 100;
  let offset = 0;
  let total = Infinity;
  while (offset < Math.min(max, total)) {
    const body = await call('artist_songs', { id, order: 'time', limit: pageSize, offset });
    if (body.code !== 200) throw new Error(`歌手歌曲获取失败(code=${body.code})`);
    const part = body.songs || [];
    total = body.total || part.length;
    songs.push(...normalizeSongs(part));
    if (!part.length) break;
    offset += pageSize;
  }
  return { total, songs: songs.slice(0, max), truncated: total > max };
}

// ---------- 扫码登录 ----------
/** 1. 获取扫码登录 unikey */
async function qrKey() {
  const body = await call('login_qr_key', {});
  if (body.code !== 200 || !body.data || !body.data.unikey) {
    throw new Error(`获取登录二维码失败(code=${body.code})`);
  }
  return { unikey: body.data.unikey };
}

/** 2. 生成二维码（dataURL）与登录链接 */
async function qrCreate(unikey) {
  const body = await call('login_qr_create', { key: unikey, qrimg: true });
  const d = (body && body.data) || {};
  return { qrurl: d.qrurl || `https://music.163.com/login?codekey=${unikey}`, qrimg: d.qrimg || '' };
}

/** 3. 轮询扫码状态：801 等待 / 802 等待确认 / 803 授权成功(含 cookie) / 800 已过期 */
async function qrCheck(unikey) {
  const body = await call('login_qr_check', { key: unikey });
  const code = body.code;
  const result = { code, message: body.message || '' };
  if (code === 803 && body.cookie) {
    result.success = true;
    result.cookie = body.cookie;
    // 自动写入配置
    config.save({ cookie: body.cookie });
  }
  return result;
}

/** 风控防护层状态（/api/health.risk、排障用） */
function riskStatus() {
  return risk.status();
}

module.exports = {
  call, callRaw, getRaw, getCheckToken, clearCheckTokenCache, parseCheckTokenResponse, normalizeSong, normalizeSongs, search, album, artistAlbums, artistSongs, artistTopSongs, playlist, userPlaylists, likedSongs, dailySongs, personalFm, fmTrash,
  songDetail, songUrl, lyric, loginStatus, qrKey, qrCreate, qrCheck, riskStatus, risk,
};
