/**
 * 多音源兜底搜索 —— 当网易搜不到/歌曲变灰时，直接调用 UNM 内置的
 * 第三方音源 provider（kugou / kuwo / migu / qq / bilibili ...）按
 * "歌名 - 歌手" 关键词跨平台找可播放链接。
 *
 * 复用 @unblockneteasemusic/server 的 provider 实现（项目已依赖），
 * 不重复造轮子，也不引入新的第三方依赖。
 */
const path = require('path');
const config = require('./config');
const log = require('./logger').child('lxsource');
const twentyFourBit = require('./providers/24bit');
const rezenonance = require('./providers/rezenonance');
const gdstudio = require('./providers/gdstudio');
const lxSource = require('./providers/lx-source');
const { isBlacklisted } = require('./source-blacklist');

let PROVIDERS = {};
let matchFn = null;
let loadError = '';
try {
  ({ PROVIDERS } = require('@unblockneteasemusic/server/src/consts.js'));
  matchFn = require('@unblockneteasemusic/server/src/provider/match.js');
} catch (e) {
  loadError = e.message;
}

/**
 * 换源请求是否走系统代理。
 * UNM 的 provider（request.js）只认全局量 global.proxy，格式是 url.parse 的结果
 * （{ protocol, hostname, port }）。这里根据配置 proxy.forSource 临时注入，
 * 让 pyncmd / youtube 等需 VPN 的音源能走系统代理翻墙；用完恢复原值。
 *
 * 加固：代理地址配错（如把 Clash 的管理端口 11608 当成代理端口）会让所有
 * HTTPS 换源请求 TLS 握手失败（EPROTO packet length too long），导致整个
 * 换源链全军覆没。这里加「健康检测 + 冷却」：检测到代理不可用就自动降级直连，
 * 冷却期内不再重试，避免每次都白试一次再失败。
 */
const http = require('http');
const https = require('https');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

let proxyDownUntil = 0;
// 冷却时长读配置（默认 30s）；每次用时取，改配置无需重启。
const proxyCooldown = () => Number((config.load().timeouts || {}).proxyCooldownMs) || 30000;

/** 用代理发一个完整请求探测其是否真的可用（能连通 HTTPS 站点并完成 TLS 握手） */
function probeProxy(proxyUrl, timeout = 6000) {
  return new Promise((resolve) => {
    const proxy = require('url').parse(proxyUrl);
    const lib = proxy.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: proxy.hostname,
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: 'music.gdstudio.xyz:443',
      timeout,
    });
    let settled = false;
    const finish = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    req.on('connect', (res, socket) => {
      // 隧道建立后，在 socket 上做一次真实 HTTPS 请求，验证 TLS 真的能通
      const tlsReq = https.request({
        hostname: 'music.gdstudio.xyz', path: '/api.php', method: 'GET',
        socket, agent: false, headers: { 'User-Agent': UA, Accept: 'application/json' },
      }, (r) => {
        r.resume();
        r.on('end', () => finish(true));
      });
      tlsReq.on('error', () => { socket.destroy(); finish(false); });
      tlsReq.end();
    });
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
    req.end();
  });
}

function withSourceProxy(cfg, fn) {
  const proxyCfg = cfg.proxy || {};
  // 换源专用地址：优先 sourceUrl，留空则跟随 url
  const proxyUrl = proxyCfg.sourceUrl || proxyCfg.url;
  // 换源走代理只依赖 forSource 开关 + 地址，独立于 enabled（enabled 专属于网易 API 直连/走代理）
  const want = !!(proxyCfg.forSource && proxyUrl);
  const prev = global.proxy;
  // 代理在冷却期内（刚探测到不可用）→ 直接直连
  if (!want || Date.now() < proxyDownUntil) return Promise.resolve().then(fn);
  let parsed = null;
  try { parsed = require('url').parse(proxyUrl); } catch (e) { parsed = null; }
  if (!parsed || !parsed.hostname) return Promise.resolve().then(fn);

  global.proxy = parsed;
  const restore = () => { global.proxy = prev; };
  const markDown = () => { proxyDownUntil = Date.now() + proxyCooldown(); };

  return Promise.resolve()
    .then(async () => {
      // 首次/冷却期过后，先探测代理是否可用；不可用则降级直连
      const ok = await probeProxy(proxyUrl);
      if (!ok) {
        markDown();
        restore();
        console.warn(`[proxy] 换源代理 ${proxyUrl} 不可用，本次降级直连`);
        return fn();
      }
      return fn();
    })
    .then((v) => { restore(); return v; }, (e) => {
      restore();
      // 若因代理坏了导致 TLS/网络错误，标记冷却，下次自动直连
      if (e && /EPROTO|TLS|tls_get_more_records|packet length too long|ECONNRESET|ETIMEDOUT|socket hang up/i.test(String(e.message || e))) {
        markDown();
        console.warn(`[proxy] 换源代理疑似异常（${String(e.message || e).slice(0, 60)}），进入 ${proxyCooldown() / 1000}s 冷却`);
      }
      throw e;
    });
}

const DEFAULT_SOURCES = ['kugou', 'migu', 'kuwo', 'qq', 'bodian', 'bilibili', '24bit', 'rezenonance', 'gdstudio', 'lxsource'];
const SELF_SOURCES = ['24bit', 'rezenonance', 'gdstudio', 'lxsource'];

async function fallback24bit(song, cfg) {
  const client = twentyFourBit.makeClient({
    baseUrl: cfg.twentyFourBit && cfg.twentyFourBit.baseUrl,
    token: cfg.twentyFourBit && cfg.twentyFourBit.token,
    cookie: cfg.twentyFourBit && cfg.twentyFourBit.cookie,
    timeout: cfg.twentyFourBit && cfg.twentyFourBit.timeout,
  });
  const keyword = [song.name, song.artistText || (song.artists || []).join(' ')].filter(Boolean).join(' ');
  const hits = await client.search(keyword, 1);
  if (!hits.length) return null;
  const targetMs = Number(song.duration || 0);
  hits.sort((a, b) => (a.player === song.artistText ? -1 : 0) - (b.player === song.artistText ? -1 : 0));
  const quality = (cfg.twentyFourBit && cfg.twentyFourBit.quality) || '24bit-192';
  let lastErr = null;
  // 搜索结果里同一首歌常有多个条目，第一个解析失败就再试几个
  for (const hit of hits.slice(0, 3)) {
    try {
      const r = await client.resolve(hit, quality);
      return { url: r.url, source: '24bit', br: 0, size: r.size, format: r.format, quality: r.quality || r.level || '24bit', targetMs };
    } catch (e) {
      lastErr = e;
      // 站点限额是所有曲目的共同问题，别再浪费请求
      if (e && e.code === 'LIMIT_REACHED') throw e;
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

/** ReZenOnance：按歌名搜 Qobuz/Amazon/Tidal 无损池，再解析 FLAC 直链 */
async function fallbackRezenonance(song, cfg) {
  const rzCfg = cfg.rezenonance || {};
  const client = rezenonance.makeClient({ baseUrl: rzCfg.baseUrl, timeout: rzCfg.timeout });
  const keyword = [song.name, song.artistText || (song.artists || []).join(' ')].filter(Boolean).join(' ');
  const hits = rezenonance.pickBest(await client.search(keyword), song).slice(0, 3);
  if (!hits.length) return null;
  let lastErr = null;
  for (const hit of hits) {
    try {
      const r = await client.resolve(hit.id);
      return {
        url: r.url,
        source: 'rezenonance',
        br: 0,
        size: 0,
        format: r.format || 'flac',
        // 网关实际返回的多为 CD 级 FLAC，按 lossless 归类，避免误覆盖更高码率的旧文件
        quality: 'lossless',
        targetMs: Number(song.duration || 0),
      };
    } catch (e) { lastErr = e; }
  }
  if (lastErr) throw lastErr;
  return null;
}

/** GD Studio：在 netease/joox/bilibili 多音源里按「歌名+歌手」搜索，再解析直链 */
async function fallbackGdstudio(song, cfg) {
  const gdCfg = cfg.gdstudio || {};
  if (gdCfg.enabled === false) return null;
  const client = gdstudio.makeClient({
    baseUrl: gdCfg.baseUrl,
    timeout: gdCfg.timeout,
    sources: gdCfg.sources,
  });
  const keyword = [song.name, song.artistText || (song.artists || []).join(' ')].filter(Boolean).join(' ');
  if (!keyword) return null;
  const hits = gdstudio.pickBest(await client.search(keyword), song).slice(0, 5);
  if (!hits.length) return null;
  const targetMs = Number(song.duration || 0);
  let lastErr = null;
  for (const hit of hits) {
    try {
      const r = await client.resolve(hit, 320);
      return {
        url: r.url,
        source: 'gdstudio',
        // 记录实际命中的上游音源，便于排查（如 gdstudio:joox）
        upstream: r.source,
        br: r.br || 0,
        size: r.size || 0,
        quality: r.br ? `${Math.round(r.br / 1000)}kbps` : 'gdstudio',
        targetMs,
      };
    } catch (e) {
      lastErr = e;
      // 单个命中解析失败就试下一条（不同条目/不同源可能成功）
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

/** 由 provider 返回的 size/br 估算时长（毫秒）；拿不到时返回 0 */
function estimateMs(r) {
  return (r && r.size && r.br) ? (r.size * 8 / r.br) * 1000 : 0;
}

// 洛雪音源运行时：惰性加载 + 缓存，避免每次下载都重新解析脚本
let lxRuntimes = null;
let lxLoadPromise = null;
let lxLoadError = null;

// 脚本级冷却：某个音源脚本「整脚本所有档位都失败」时，短时间跳过它，
// 避免下一首歌又串行等它的一堆失效后端超时。
// 但一首歌失败不等于脚本坏了（可能只是这首没有资源、或某个后端偶发超时），
// 所以**连续 LX_FAIL_STREAK 首**都整脚本失败才冷却；成功一首就把计数清零。
// 冷却开始/结束各记一次日志，冷却期间的「跳过」只写 debug，不再每首歌刷一条 WARN。
const lxCooldown = new Map();   // name -> { until, reason, at }
const lxFailStreak = new Map(); // name -> 连续整脚本失败次数
const LX_COOLDOWN_MS = 120000;  // 冷却 2 分钟
const LX_FAIL_STREAK = 2;       // 连续 2 首整脚本失败才冷却

async function getLxRuntimes(cfg) {
  const lxCfg = cfg.lxSource || {};
  if (lxCfg.enabled === false) return [];
  if (!lxCfg.paths || !lxCfg.paths.length) return [];
  if (lxLoadPromise) return lxLoadPromise;
  // 按文件名白名单/黑名单过滤：用户在音源管理界面勾选的脚本才加载。
  // 注意 filter 是传给 loadRuntimes 的 —— 必须**在执行脚本之前**过滤：
  // 以前是 init 完再从结果里筛掉，被禁用的脚本照样跑起来做健康探测/联网，
  // 日志里就会出现「只勾了一个，却在探测别的聚合音源」的怪现象。
  const enabled = lxCfg.enabledSources && lxCfg.enabledSources.length
    ? new Set(lxCfg.enabledSources.map((n) => path.basename(String(n))))
    : null;
  const disabled = lxCfg.disabledSources && lxCfg.disabledSources.length
    ? new Set(lxCfg.disabledSources.map((n) => path.basename(String(n))))
    : null;
  const filter = (file, base) => {
    if (disabled && disabled.has(base)) return false;
    if (enabled && !enabled.has(base)) return false;
    return true;
  };
  lxLoadPromise = lxSource.loadRuntimes(lxCfg.paths, { timeout: lxCfg.timeout || 15000, filter })
    .then((rts) => { lxRuntimes = rts; return lxRuntimes; })
    .catch((e) => { lxLoadError = e.message; lxRuntimes = []; return []; });
  return lxLoadPromise;
}

// 洛雪脚本的音质档位，从低到高排列。含聚合脚本常见的私有高档位（jyeffect / sky / jymaster）——
// 用户设置里的「母带」就是 jymaster，漏掉它会被错降成 320k。
// 表里没有的档位一律当「未知档」排在最后，只在标准档位全都拿不到时才试。
const LX_TIERS = [
  '128k', '192k', '320k', 'flac', 'flac24bit', 'hires', 'jyeffect',
  'atmos', 'atmos_plus', 'master', 'sky', 'jymaster',
];
const LX_TIER_META = {
  '128k': { br: 128000, quality: '128k' },
  '192k': { br: 192000, quality: '192k' },
  '320k': { br: 320000, quality: '320k' },
  flac: { br: 0, quality: 'lossless' },
  flac24bit: { br: 0, quality: 'flac24bit' },
  hires: { br: 0, quality: 'hires' },
  atmos: { br: 0, quality: 'atmos' },
  atmos_plus: { br: 0, quality: 'atmos_plus' },
  master: { br: 0, quality: 'master' },
  jyeffect: { br: 0, quality: 'jyeffect' },
  sky: { br: 0, quality: 'sky' },
  jymaster: { br: 0, quality: 'jymaster' },
};

// 网易云音质档名 → 洛雪档位。评选的「目标档」由当前所选音质决定（默认 exhigh = 320k）。
const NETEASE_TO_LX = {
  standard: '128k',
  higher: '192k',
  exhigh: '320k',
  lossless: 'flac',
  hires: 'hires',
  jyeffect: 'jyeffect',   // Hi-Res 音效档
  jymaster: 'jymaster',   // 母带（设置里选「母带」时就是这个）
  sky: 'sky',
  master: 'master',
  '24bit': 'flac24bit',
  '24bit-192': 'master',
};

/** 档位序号，越大音质越高；未知档位返回 -1 */
function lxTierIndex(tier) {
  return LX_TIERS.indexOf(String(tier || ''));
}

/** 当前所选音质对应的洛雪目标档（配置里的 quality；也接受直接写洛雪档位名） */
function lxTargetTier(quality) {
  const q = String(quality || '').trim();
  if (NETEASE_TO_LX[q]) return NETEASE_TO_LX[q];
  if (LX_TIERS.includes(q)) return q;
  return NETEASE_TO_LX.exhigh;
}

/**
 * 按扩展名纠正档位：有的脚本声明无损、实际给的是 mp3（或反过来内部升档）。
 * 不纠正的话会把 320k 的 mp3 记成 lossless，评选结果就失准了。
 */
function refineLxTier(tier, url) {
  const u = String(url || '').toLowerCase();
  const idx = lxTierIndex(tier);
  if (/\.flac(\?|$)/.test(u) && idx < lxTierIndex('flac')) return 'flac';
  if (/\.(mp3|m4a|aac|ogg)(\?|$)/.test(u) && idx > lxTierIndex('320k')) return '320k';
  return tier;
}

/**
 * 单个脚本要试的档位顺序：目标档 → 比目标高的（从低往高，尽量少超配）→ 比目标低的（从高往低）。
 * 例如目标是 320k，脚本支持 128k/320k/flac/master → ['320k', 'flac', 'master', '128k']。
 */
function lxCandidatesFor(declared, target) {
  const ti = lxTierIndex(target);
  const known = [];
  const unknown = [];
  for (const q of (declared || [])) {
    const i = lxTierIndex(q);
    if (i >= 0) known.push({ q, i });
    else unknown.push(q);
  }
  const exact = known.filter((x) => x.i === ti).sort((a, b) => 0).map((x) => x.q);
  const above = known.filter((x) => x.i > ti).sort((a, b) => a.i - b.i).map((x) => x.q);
  const below = known.filter((x) => x.i < ti).sort((a, b) => b.i - a.i).map((x) => x.q);
  const list = [...exact, ...above, ...below, ...unknown];
  return list.length ? list : [target];
}

/** 给任意 Promise 加硬超时（脚本后端挂住时不至于拖死整轮评选） */
function withTimeout(promise, ms, label) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`超时 ${ms}ms${label ? `（${label}）` : ''}`)), Math.max(200, ms));
  });
  return Promise.race([promise, guard]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * 探一个脚本：按候选档位从高到低问过去，拿到第一个可用直链就停。
 * 返回 { rtName, tier, requested, url, ms, err }（tier 为 null 表示整脚本没结果）。
 */
async function probeLxScript(rt, rtName, musicInfo, candidates, deadline, perAttemptMs) {
  const started = Date.now();
  let lastErr = null;
  for (const tier of candidates) {
    const left = deadline - Date.now();
    if (left <= 300) { lastErr = lastErr || new Error('评选总超时'); break; }
    const cap = Math.min(perAttemptMs, left);
    try {
      const url = await withTimeout(
        Promise.resolve().then(() => rt.getMusicUrl(musicInfo, 'wy', tier)),
        cap,
        `${rtName}/${tier}`,
      );
      if (url && /^https?:\/\//i.test(url)) {
        return { rtName, tier: refineLxTier(tier, url), requested: tier, url, ms: Date.now() - started, err: null };
      }
    } catch (e) {
      lastErr = e;
    }
  }
  return { rtName, tier: null, requested: null, url: null, ms: Date.now() - started, err: lastErr };
}

/**
 * 从各脚本的探测结果里评选：优先「正好等于目标档」，其次「比目标高但超配最少」，
 * 最后才退到「比目标低里最高的那个」。同档位取更快的。
 */
function pickBestLx(results, target) {
  const ok = (results || []).filter((r) => r && r.url);
  if (!ok.length) return null;
  const ti = lxTierIndex(target);
  const exact = ok.filter((r) => lxTierIndex(r.tier) === ti);
  const pool = exact.length
    ? exact
    : (() => {
      const above = ok.filter((r) => lxTierIndex(r.tier) > ti);
      if (above.length) return above;
      return ok.filter((r) => lxTierIndex(r.tier) < ti);
    })();
  // 高于目标时取最低的一档（少超配）；低于目标时取最高的一档。用排序方向随场景变化。
  const higher = pool[0] && lxTierIndex(pool[0].tier) > ti;
  return pool.slice().sort((a, b) => {
    const d = lxTierIndex(a.tier) - lxTierIndex(b.tier);
    return (higher ? d : -d) || (a.ms - b.ms);
  })[0];
}

/**
 * 洛雪音源兜底：用网易云歌曲 id，通过音源脚本的「网易云源(wy)」解直链。
 * 洛雪脚本本身不做跨平台搜索，但很多聚合音源内置了网易云 VIP/付费曲的
 * 多后端直链解析（星海/星澜/杰翔等），对网易官方只给试听的曲目尤其有用。
 *
 * 选源策略（lxSource.selectBest，默认开）：
 * 以前是「按脚本顺序逐个试，谁先解出直链就用谁」—— 先返回的脚本可能只有 320k，
 * 排在后面、能出 flac 的脚本根本没被问过。现在：
 *   1. **并发**把每个脚本都探一遍（脚本内部仍按档位从高到低试，拿到一档就停）；
 *   2. 汇总候选，按「当前所选音质」评选出最高那一个（目标档 > 少超配 > 低档最高）；
 *   3. 评选结束（或到总超时）才返回，downloader 拿到这个链接才开始下载。
 * 关掉则恢复旧的「顺序取第一个」行为。
 */
async function fallbackLxSource(song, cfg) {
  const lxCfg = cfg.lxSource || {};
  if (lxCfg.enabled === false) return null;
  const runtimes = await getLxRuntimes(cfg);
  if (!runtimes.length) return null;
  // 洛雪规范里网易云(wy)源通过 songmid/hash 拿歌曲 id（网易云的 songmid == id），
  // 而很多聚合音源后端只读 musicInfo.hash / musicInfo.songmid，不读 musicInfo.id。
  // 这里把网易云 id 同时填入 id/hash/songmid，避免后端拿空 id 导致"无数据"。
  const nid = String(song.id || '');
  const musicInfo = {
    id: nid,
    hash: nid,
    songmid: nid,
    name: song.name || '',
    singer: song.artistText || (song.artists || []).map((a) => (a && a.name) || a).join('、'),
    album: song.albumName || '',
  };

  const target = lxTargetTier(cfg.quality);
  const selectBest = lxCfg.selectBest !== false;
  // 评选总超时（默认 8s）：脚本后端卡住时不能一直等，到点就把已有结果拿去评选
  const totalMs = Math.max(1000, Number(lxCfg.probeTimeout) || 8000);
  const perAttemptMs = Math.max(1000, Number(lxCfg.timeout) || 15000);

  // 本轮参与评选的脚本（有 wy 源、不在冷却期）
  const jobs = [];
  for (const rt of runtimes) {
    let hasWy = false;
    try { hasWy = rt.availableSourceKeys().includes('wy'); } catch (e) { hasWy = false; }
    if (!hasWy) continue;
    const rtName = (rt._meta && rt._meta.name) || path.basename(rt.filePath || '') || '未命名音源';
    const cd = lxCooldown.get(rtName);
    if (cd && Date.now() < cd.until) {
      log.debug(`脚本 ${rtName} 冷却中，跳过（剩 ${Math.ceil((cd.until - Date.now()) / 1000)}s）：${cd.reason}`);
      continue;
    }
    if (cd) lxCooldown.delete(rtName);   // 已过期：清掉记录，正常参与本轮
    let declared = [];
    try { declared = rt.qualitysFor('wy') || []; } catch (e) { declared = []; }
    jobs.push({ rt, rtName, candidates: lxCandidatesFor(declared, target) });
  }
  if (!jobs.length) {
    log.debug(`洛雪：没有可用的脚本（wy 源缺失或全部冷却中），目标 ${target}`);
    return null;
  }

  const deadline = Date.now() + totalMs;
  let results = [];
  if (selectBest) {
    results = await Promise.all(jobs.map((job) => probeLxScript(job.rt, job.rtName, musicInfo, job.candidates, deadline, perAttemptMs)));
  } else {
    // 旧行为：按脚本顺序，第一个拿到直链就返回
    for (const job of jobs) {
      const r = await probeLxScript(job.rt, job.rtName, musicInfo, job.candidates, deadline, perAttemptMs);
      results.push(r);
      if (r.url) break;
    }
  }

  // 冷却/失败计数统一结算：出结果的清账，整脚本没结果的累计（连续 2 首才冷却）
  let lastErr = null;
  let justCooled = false;
  for (const r of results) {
    if (r.url) {
      lxFailStreak.delete(r.rtName);
      lxCooldown.delete(r.rtName);
      continue;
    }
    if (r.err) lastErr = r.err;
    const fails = (lxFailStreak.get(r.rtName) || 0) + 1;
    if (fails >= LX_FAIL_STREAK) {
      const reason = (r.err && r.err.message) || '所有档位都拿不到直链';
      lxFailStreak.set(r.rtName, 0);
      lxCooldown.set(r.rtName, { until: Date.now() + LX_COOLDOWN_MS, at: Date.now(), reason });
      justCooled = true;
      log.warn(`脚本 ${r.rtName} 连续 ${fails} 首整脚本失败，冷却 ${Math.round(LX_COOLDOWN_MS / 1000)}s：${reason}`);
    } else {
      lxFailStreak.set(r.rtName, fails);
      log.debug(`脚本 ${r.rtName} 这首没解出直链（连续 ${fails}/${LX_FAIL_STREAK}）：${(r.err && r.err.message) || '无结果'}`);
    }
  }

  // 评选过程写 debug：哪个脚本给了哪一档、花了多久
  for (const r of results) {
    if (r.url) log.debug(`评选 ${r.rtName} → ${r.tier}（请求 ${r.requested}，${r.ms}ms）`);
  }

  const best = selectBest ? pickBestLx(results, target) : (results.find((r) => r.url) || null);
  if (!best) {
    if (lastErr && !justCooled) log.warn(`网易云直链解析失败：${(lastErr && lastErr.message) || lastErr}`);
    return null;
  }
  if (selectBest && results.length > 1) {
    const others = results.filter((r) => r.url && r !== best).map((r) => `${r.rtName}:${r.tier}`);
    log.info(`洛雪选源：目标 ${target} → 取 ${best.rtName}:${best.tier}`
      + `（${best.ms}ms，试了 ${results.length} 个脚本${others.length ? `；其余 ${others.join(' / ')}` : ''}）`);
  }
  const meta = LX_TIER_META[best.tier] || { br: 0, quality: best.tier };
  return {
    url: best.url,
    source: 'lxsource',
    upstream: `${best.rtName}:wy:${best.tier}`,
    br: meta.br,
    size: 0,
    quality: meta.quality,
    targetMs: Number(song.duration || 0),
  };
}

/** 把网易 song 对象转成 provider 需要的 info 结构 */
function buildInfo(song) {
  const raw = song._raw || {};
  return {
    id: song.id || 0,
    name: song.name || '',
    alias: raw.alia || raw.alias || [],
    duration: song.duration || raw.dt || 0,
    album: { id: song.albumId || 0, name: song.albumName || '' },
    artists: (raw.ar || raw.artists || (song.artists || []).map((n) => ({ name: n })))
      .map((a) => ({ id: a.id || 0, name: a.name || '' })),
  };
}

/**
 * 跨平台兜底换源：给定一个已归一化的 song，按配置的音源顺序逐个尝试。
 * 返回 { url, source, br, size, md5 } 或 null。
 */
async function fallback(song, override = {}) {
  const baseCfg = config.load();
  const hasAnySelfSource = (baseCfg.twentyFourBit && baseCfg.twentyFourBit.enabled !== false)
    || (baseCfg.rezenonance && baseCfg.rezenonance.enabled !== false)
    || (baseCfg.gdstudio && baseCfg.gdstudio.enabled !== false)
    || (baseCfg.lxSource && baseCfg.lxSource.enabled !== false);
  if (!matchFn && !hasAnySelfSource) {
    throw new Error(`UNM provider 未加载：${loadError || '未知原因'}`);
  }
  const cfg = { ...baseCfg, ...override };
  const unmCfg = { ...config.DEFAULTS.unm, ...(cfg.unm || {}) };
  const allowed = (s) => {
    if (s === '24bit') return !cfg.twentyFourBit || cfg.twentyFourBit.enabled !== false;
    if (s === 'rezenonance') return !cfg.rezenonance || cfg.rezenonance.enabled !== false;
    if (s === 'gdstudio') return !cfg.gdstudio || cfg.gdstudio.enabled !== false;
    if (s === 'lxsource') return !cfg.lxSource || cfg.lxSource.enabled !== false;
    return s in PROVIDERS;
  };
  let sources = (unmCfg.sources && unmCfg.sources.length) ? unmCfg.sources : DEFAULT_SOURCES;
  sources = sources.filter(allowed);
  if (!sources.length) sources = DEFAULT_SOURCES.filter(allowed);
  // gdstudio 是独立自研源，对 VIP/付费曲有最强兜底能力，不应受 unm.sources 配置约束。
  // 只要用户没显式关闭，就始终把它追加为最后兜底（去重）。
  if (allowed('gdstudio') && !sources.includes('gdstudio')) sources.push('gdstudio');

  const info = buildInfo(song);
  if (!info.name) return null;

  // 按配置顺序逐个试（Promise.any 谁快用谁，但顺序优先更可控）
  let lastErr = null;
  for (const source of sources) {
    // 已被证实为错源（时长/歌名不符）的「歌+源」组合，跳过，避免重下仍命中同一错版
    if (isBlacklisted(info.id, source)) {
      console.warn(`[multisource] 跳过已证实的错源 ${source}（歌 ${info.id} 曾时长/歌名不符）`);
      continue;
    }
    try {
      if (source === '24bit') {
        const r24 = await fallback24bit(song, cfg);
        if (r24 && r24.url) return r24;
        continue;
      }
      if (source === 'rezenonance') {
        const rz = await fallbackRezenonance(song, cfg);
        if (rz && rz.url) return rz;
        continue;
      }
      if (source === 'gdstudio') {
        const gd = await fallbackGdstudio(song, cfg);
        if (gd && gd.url) return gd;
        continue;
      }
      if (source === 'lxsource') {
        const lx = await fallbackLxSource(song, cfg);
        if (lx && lx.url) return lx;
        continue;
      }
      // match(id, [source], info) 只走指定音源，避免把已失败的网易源再试一遍。
      // 用 withSourceProxy 包裹，让 pyncmd 等需 VPN 的音源在开启「换源走代理」时能翻墙。
      const r = await withSourceProxy(cfg, () => matchFn(info.id || 0, [source], info));
      if (r && r.url) {
        const estMs = estimateMs(r);
        const targetMs = Number(info.duration || 0);
        // 片段预筛：酷我/QQ 等对部分收费曲只返回几十秒试听片段（size 只有一两百 KB），
        // 明显短于目标曲目就直接换下一个源，别把这种结果当成有效链接返回。
        if (targetMs && estMs && estMs < targetMs * 0.6) {
          console.warn(`[multisource] ${source} 只返回片段（约 ${Math.round(estMs / 1000)}s / 全长 ${Math.round(targetMs / 1000)}s），换下一个音源`);
          continue;
        }
        return {
          url: r.url,
          source: r.source || source,
          br: r.br || 0,
          size: r.size || 0,
          md5: r.md5 || null,
          estMs,
        };
      }
    } catch (e) {
      lastErr = e;
      // 指定单一音源时把真实失败原因抛上去（例如 24bit 今日限额），别只剩笼统提示
      if (sources.length === 1 && e && e.code === 'LIMIT_REACHED') throw e;
    }
  }
  if (sources.length === 1 && lastErr) throw lastErr;
  return null;
}

/** 列出可用于兜底跨平台搜索的音源 */
function sources() {
  return Object.keys(PROVIDERS);
}

/**
 * 洛雪音源脚本的运行状态（CLI `/lx`、排查「处于冷却期」用）。
 * 返回：{ file, name, wy, qualities, cooldownSec, cooldownReason, failStreak }
 */
async function lxStatus(cfg) {
  const c = cfg || config.load();
  const rts = await getLxRuntimes(c).catch(() => []);
  const now = Date.now();
  return rts.map((rt) => {
    const name = (rt._meta && rt._meta.name) || path.basename(rt.filePath || '') || '未命名音源';
    const cd = lxCooldown.get(name);
    const left = cd && cd.until > now ? Math.ceil((cd.until - now) / 1000) : 0;
    let wy = false;
    let qualities = [];
    try { wy = rt.availableSourceKeys().includes('wy'); } catch (e) { /* 脚本没上报 */ }
    try { qualities = wy ? rt.qualitysFor('wy') : []; } catch (e) { /* 忽略 */ }
    return {
      file: path.basename(rt.filePath || ''),
      name,
      wy,
      qualities,
      cooldownSec: left,
      cooldownReason: left ? cd.reason : '',
      failStreak: lxFailStreak.get(name) || 0,
    };
  });
}

/**
 * 清掉脚本级冷却（`/lx reset` 用）。
 * @param {string} [name] 脚本名（支持片段匹配）；省略或 all = 全部
 */
function resetLxCooldown(name) {
  const target = String(name || '').trim();
  if (!target || /^(all|全部)$/i.test(target)) {
    const n = lxCooldown.size;
    lxCooldown.clear();
    lxFailStreak.clear();
    log.info(`已清掉洛雪音源冷却（${n} 个脚本在冷却中）`);
    return { ok: true, cleared: n };
  }
  let cleared = 0;
  for (const key of [...lxCooldown.keys()]) {
    if (key === target || key.includes(target)) { lxCooldown.delete(key); lxFailStreak.delete(key); cleared++; }
  }
  log.info(cleared ? `已清掉 ${cleared} 个脚本的冷却：${target}` : `没有在冷却中的脚本匹配「${target}」`);
  return { ok: cleared > 0, cleared };
}

/** 配置变更后失效洛雪运行时缓存，让下次下载按新配置重新加载（顺带清掉冷却/失败计数） */
function invalidateLxRuntimes() {
  lxRuntimes = null;
  lxLoadPromise = null;
  lxLoadError = null;
  lxCooldown.clear();
  lxFailStreak.clear();
}

/**
 * 当前洛雪选源策略（`/lx` 显示用）：
 * { selectBest, target, quality, probeTimeout }
 */
function lxSelection(cfg) {
  const c = cfg || config.load();
  const lx = c.lxSource || {};
  return {
    selectBest: lx.selectBest !== false,
    target: lxTargetTier(c.quality),
    quality: c.quality || '',
    probeTimeout: Math.max(1000, Number(lx.probeTimeout) || 8000),
  };
}

module.exports = {
  fallback, sources, buildInfo, DEFAULT_SOURCES, withSourceProxy, invalidateLxRuntimes,
  lxStatus, resetLxCooldown, lxSelection, lxTargetTier,
};
