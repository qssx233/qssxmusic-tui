const http = require('http');
const https = require('https');
const net = require('net');
const config = require('./config');
const { withSourceProxy } = require('./multisource');
const { blacklistSource, isBlacklisted } = require('./source-blacklist');

// 模块加载失败时不要拖垮整个服务，改为在检测结果里报告
let match = null;
let PROVIDERS = {};
let loadError = '';
try {
  // eslint-disable-next-line global-require
  match = require('@unblockneteasemusic/server');
  // eslint-disable-next-line global-require
  ({ PROVIDERS } = require('@unblockneteasemusic/server/src/consts.js'));
} catch (e) {
  loadError = e.message;
}

/**
 * 把归一化歌曲对象转成 UNM 需要的 data 结构。
 * UNM 的 getFormatData 期望 { id, name, alias, duration, album:{id,name}, artists:[{id,name}] }
 * 传了 data 就避免它自己请求网易 song/detail（那边可能有风控）。
 */
function toUnmData(song) {
  const raw = song._raw || {};
  const alias = raw.alia || raw.alias || [];
  const artists = (raw.ar || raw.artists || []).map((a) => ({ id: a.id, name: a.name }));
  return {
    id: song.id,
    name: song.name,
    alias,
    duration: song.duration || raw.dt || 0,
    album: { id: song.albumId, name: song.albumName },
    artists,
  };
}

/**
 * 用 UNM 匹配可用音源。返回 { url, source, br, size } 或 null。
 *
 * 多源逐个试并做「片段预筛」：酷我（kuwo）对部分收费曲只返回 30 秒内的试听片段
 * （size 只有一两百 KB），这种结果会污染下载。这里按 size/br 估算时长，
 * 明显短于目标曲目就跳过，换下一个音源（酷我的 bodian 通道通常有完整 FLAC）。
 */
// 需要稳定翻墙/易因代理问题失败的外部音源，默认不参与兜底。
// ytdlp/youtube/youtubedl 依赖 yt-dlp 走 YouTube，代理一坏就报 JSON.parse 错误；
// pyncmd 与自研 gdstudio 指向同一上游 music.gdstudio.xyz。
const UNSTABLE_SOURCES = ['ytdlp', 'youtube', 'youtubedl', 'pyncmd'];

async function matchSong(song, override = {}) {
  if (!match) throw new Error(`UnblockNeteaseMusic 模块未加载：${loadError || '未知原因'}`);
  const cfg = { ...config.load(), ...override };
  const unmCfg = { ...config.DEFAULTS.unm, ...(cfg.unm || {}) };
  const data = toUnmData(song);
  const expectedMs = Number(song.duration) || Number(song._raw && song._raw.dt) || 0;

  // 兜底音源：优先用用户配置；配置为空时，用 UNM 全部内置源里剔除「不稳定源」后的国内稳定源，
  // 避免 ytdlp/youtube 等需翻墙的源在代理故障时刷 JSON.parse 错误。
  const configured = (unmCfg.sources || []).filter((s) => s in PROVIDERS);
  const sources = configured.length
    ? configured
    : Object.keys(PROVIDERS).filter((s) => !UNSTABLE_SOURCES.includes(s));

  /** 结果的估算时长（毫秒）；拿不到 size/br 时返回 0 */
  const estimateMs = (r) => (r && r.size && r.br ? (r.size * 8 / r.br) * 1000 : 0);

  for (const src of sources) {
    // 已被证实为错源（时长/歌名不符）的「歌+源」组合，直接跳过，避免重下仍命中同一错版
    if (isBlacklisted(song.id, src)) {
      console.warn(`[unm] 跳过已证实的错源 ${src}（歌 ${song.id} 曾时长/歌名不符）`);
      continue;
    }
    let result;
    try {
      result = await withSourceProxy(cfg, () => match(song.id, [src], data));
    } catch (e) {
      continue; // 该源无结果/异常，换下一个
    }
    if (!result || typeof result.url !== 'string' || !result.url) continue;

    const estMs = estimateMs(result);
    if (expectedMs && estMs && estMs < expectedMs * 0.6) {
      console.warn(`[unm] ${src} 只返回片段（约 ${Math.round(estMs / 1000)}s / 全长 ${Math.round(expectedMs / 1000)}s），换下一个音源`);
      continue;
    }
    return {
      url: result.url,
      source: result.source || src,
      br: result.br || 0,
      size: result.size || 0,
      md5: result.md5 || null,
      estMs,
    };
  }

  // 所有源都没拿到「看起来完整」的结果时，回退一次默认匹配（可能仍只有片段，
  // 交给下载后的 ffprobe 校验兜底，至少不会因为预筛过严而全军覆没）。
  // 注意：UNM 的默认源 DEFAULT_SOURCE = ['kugou','bodian','migu','ytdlp'] 里含 ytdlp，
  // 会触发 yt-dlp 走 YouTube（代理故障时报 JSON.parse）。这里改成显式用国内稳定源，
  // 排除 ytdlp/youtube/youtubedl/pyncmd 这些需翻墙或已挂掉的源。
  const stable = Object.keys(PROVIDERS).filter((s) => !UNSTABLE_SOURCES.includes(s));
  // fallback 同样要排除黑名单源，否则主循环跳过的错源会在这里又被命中
  const stableClean = stable.filter((s) => !isBlacklisted(song.id, s));
  let fallback = null;
  try {
    fallback = await withSourceProxy(cfg, () => match(song.id, stableClean, data));
  } catch (e) {
    // 所有稳定源都失败时，UNM 的 Promise.any 会抛 AggregateError（内含某个源返回
    // 非 JSON 的 SyntaxError 等）。这里吞掉，返回 null 让上层走跨平台兜底，绝不能让它
    // 穿透成未捕获异常导致进程崩溃。
    console.warn(`[unm] 兜底匹配失败：${(e && e.message) || e}`);
    return null;
  }
  if (!fallback || typeof fallback.url !== 'string' || !fallback.url) return null;
  // 兜底结果也要做片段预筛：别把「仅剩试听片段」当成最终结果返回
  const fallbackEst = estimateMs(fallback);
  if (expectedMs && fallbackEst && fallbackEst < expectedMs * 0.6) {
    console.warn(`[unm] 兜底结果也只是片段（约 ${Math.round(fallbackEst / 1000)}s / 全长 ${Math.round(expectedMs / 1000)}s），放弃`);
    return null;
  }
  return {
    url: fallback.url,
    source: fallback.source || 'unm',
    br: fallback.br || 0,
    size: fallback.size || 0,
    md5: fallback.md5 || null,
    estMs: fallbackEst,
  };
}

/** 列出可用音源，供 UI 展示 */
function availableSources() {
  return Object.keys(PROVIDERS);
}

/** 模块本身的状态（不需要网络） */
function moduleStatus() {
  let version = '';
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    version = require('@unblockneteasemusic/server/package.json').version || '';
  } catch (e) { /* 忽略 */ }
  const sources = availableSources();
  return {
    ok: !!match,
    version,
    sources,
    count: sources.length,
    error: match ? '' : (loadError || '模块未安装'),
  };
}

/** 解析要探测的 UNM 地址：unm.url > proxy.url > 默认 127.0.0.1:8080 */
function parseTarget(cfg, overrideUrl) {
  const raw = (overrideUrl || (cfg.unm && cfg.unm.url) || (cfg.proxy && cfg.proxy.url) || 'http://127.0.0.1:8080').trim();
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
    return {
      url: `${u.protocol}//${u.hostname}:${port}`,
      host: u.hostname,
      port,
      protocol: u.protocol.replace(':', ''),
      from: overrideUrl ? 'request' : ((cfg.unm && cfg.unm.url) ? 'unm.url' : 'proxy.url'),
    };
  } catch (e) {
    return { url: 'http://127.0.0.1:8080', host: '127.0.0.1', port: 8080, protocol: 'http', from: 'default' };
  }
}

/** TCP 连通性 + 建连耗时 */
function tcpProbe(host, port, timeout = 1500) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const sock = new net.Socket();
    const finish = (ok, error) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve({ ok, ms: Date.now() - started, error: error || '' });
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false, '连接超时'));
    sock.once('error', (e) => finish(false, e.code || e.message));
    try { sock.connect(port, host); } catch (e) { finish(false, e.message); }
  });
}

/** HTTP 响应探测：收到任何状态码都说明 HTTP 服务活着 */
function httpProbe(base, timeout = 4000) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const lib = base.startsWith('https:') ? https : http;
    const finish = (obj) => { if (done) return; done = true; resolve(obj); };
    let req;
    try {
      req = lib.get(`${base}/`, { timeout, headers: { 'User-Agent': 'NeteaseDownloader/1.0' } }, (res) => {
        const info = {
          ok: true,
          status: res.statusCode,
          ms: Date.now() - started,
          server: res.headers.server || '',
          type: res.headers['content-type'] || '',
        };
        res.resume();
        finish(info);
      });
    } catch (e) {
      return finish({ ok: false, status: 0, ms: Date.now() - started, error: e.message });
    }
    req.on('timeout', () => { req.destroy(); finish({ ok: false, status: 0, ms: Date.now() - started, error: 'HTTP 超时' }); });
    req.on('error', (e) => finish({ ok: false, status: 0, ms: Date.now() - started, error: e.code || e.message }));
  });
}

/**
 * 分层检测 UNM：
 *  - module：进程内模块是否可用、内置音源数
 *  - tcp：目标地址端口是否可连（判断"服务在不在"）
 *  - http：是否能收到 HTTP 响应（判断"是不是 UNM 这类 HTTP 服务"）
 *  - match：可选，真跑一次解锁（慢，5~20s），验证"真的能用"
 */
async function check(opts = {}) {
  const cfg = opts.config || config.load();
  const target = parseTarget(cfg, opts.url);
  const started = Date.now();
  const module = moduleStatus();
  const to = cfg.timeouts || {};
  const tcp = await tcpProbe(target.host, target.port, opts.timeout || Number(to.unmTcpMs) || 1500);
  const httpInfo = tcp.ok
    ? await httpProbe(target.url, opts.httpTimeout || Number(to.unmHttpMs) || 4000)
    : { ok: false, status: 0, ms: 0, error: tcp.error || '端口未连通' };

  // 端口通就算在线；HTTP 响应能进一步确认是 HTTP 服务
  const online = tcp.ok;

  let matchResult = null;
  if (opts.song && match) {
    const t0 = Date.now();
    try {
      const r = await matchSong(opts.song, { unm: { ...(cfg.unm || {}) } });
      matchResult = r
        ? { ok: true, source: r.source, br: r.br, ms: Date.now() - t0, preview: String(r.url).slice(0, 80) }
        : { ok: false, ms: Date.now() - t0, error: '未匹配到可用音源（该曲可能本就正常，或音源被限流）' };
    } catch (e) {
      matchResult = { ok: false, ms: Date.now() - t0, error: e.message };
    }
  }

  let hint = '';
  const viaProxyUrl = target.from === 'proxy.url';
  const looksLikeHttpProxy = httpInfo.ok && (httpInfo.status === 407 || /proxy|clash|mihomo|squid|v2ray/i.test(`${httpInfo.server} ${httpInfo.type}`));
  // UNM 代理只认它自己要的路径（/vs/… 等），普通 GET / 常常挂着不返回。
  // 这种「TCP 通但 HTTP 超时」是正常现象，不能提示成地址填错。
  const httpHangs = !httpInfo.ok && /超时|ETIMEDOUT|ESOCKETTIMEDOUT/i.test(String(httpInfo.error || ''));
  if (!module.ok) hint = 'UNM 模块未加载，解锁功能不可用';
  else if (!tcp.ok) hint = `连不上 ${target.host}:${target.port}，请先启动 UnblockNeteaseMusic`;
  else if (httpHangs) hint = `端口 ${target.port} 已连通（UNM 代理不响应普通 GET，属正常），换源可用`;
  else if (!httpInfo.ok) hint = '端口有响应但不是 HTTP 服务，请检查地址是否填错';
  else if (matchResult && !matchResult.ok) hint = 'UNM 在线但未能解锁，检查音源或网络';
  else if (looksLikeHttpProxy) hint = `${target.host}:${target.port} 是 HTTP 代理端口（当前配置的地址），换源走的是本地 UNM 模块`;
  else if (viaProxyUrl) hint = `UNM 连接正常（地址跟随系统代理 ${target.host}:${target.port}）`;
  else hint = 'UNM 连接正常';

  return {
    ok: true,
    online,
    hint,
    looksLikeHttpProxy,
    elapsed: Date.now() - started,
    target,
    module,
    tcp,
    http: httpInfo,
    match: matchResult,
  };
}

module.exports = { matchSong, availableSources, toUnmData, moduleStatus, parseTarget, check, blacklistSource, isBlacklisted };