'use strict';
/**
 * ops/config/set —— 写入配置（唯一入口）。
 *
 * mode='web'：网页端 POST /api/config 的白名单 + 归一化（ui/dynamicCover/songSync/bilibili…），
 *             与旧 server.js 的行为逐字段一致；cookie 留空（''）视为「不改」，不会清掉已登录态。
 * mode='api' / 'cli'：调用方已按 DEFAULTS 校验过路径（CLI 的 /config set 仍先做点号路径校验，
 *             保证报错信息是用户熟悉的那个），这里再做一层顶层键白名单并落盘。
 */
const { DEFAULTS } = require('../../lib/config');
const { expandPatch } = require('../registry');

const WEB_COOKIE_KEEP = '__KEEP__';

/** F8 歌词聚合配置白名单 */
function normalizeLyricsPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (raw.mode !== undefined) out.mode = raw.mode === 'aggregate' ? 'aggregate' : 'primary';
  if (raw.lrcApiBase !== undefined) {
    const u = String(raw.lrcApiBase || '').trim();
    if (/^https?:\/\//.test(u)) out.lrcApiBase = u.replace(/\/+$/, '');
  }
  for (const k of ['timeoutMs', 'batchConcurrency']) {
    if (raw[k] === undefined) continue;
    const n = Number(raw[k]);
    if (Number.isFinite(n)) out[k] = k === 'timeoutMs'
      ? Math.max(500, Math.min(60000, Math.round(n)))
      : Math.max(1, Math.min(12, Math.round(n)));
  }
  if (Array.isArray(raw.sources)) {
    out.sources = raw.sources.map((s) => String(s || '').trim().toLowerCase())
      .filter((s) => ['netease', 'qishui', 'lrclib', 'lrcapi'].includes(s)).slice(0, 4);
  }
  return out;
}

/** 试听配置白名单：F7 的逐词歌词来源 / 镜像 / 超时 / 落盘开关 */
function normalizePreviewPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const k of ['enabled', 'exportTtml']) if (raw[k] !== undefined) out[k] = !!raw[k];
  for (const k of ['quality', 'urlTtlMs']) if (raw[k] !== undefined) out[k] = raw[k];
  if (raw.volume !== undefined) {
    const n = Number(raw.volume);
    if (Number.isFinite(n)) out.volume = Math.max(0, Math.min(1, n));
  }
  if (raw.lyricSource !== undefined) {
    out.lyricSource = raw.lyricSource === 'netease-first' ? 'netease-first' : 'ttml-first';
  }
  if (raw.ttmlTimeoutMs !== undefined) {
    const n = Number(raw.ttmlTimeoutMs);
    if (Number.isFinite(n)) out.ttmlTimeoutMs = Math.max(300, Math.min(15000, Math.round(n)));
  }
  if (Array.isArray(raw.ttmlMirrors)) {
    out.ttmlMirrors = raw.ttmlMirrors.map((x) => String(x || '').trim()).filter((x) => /^https?:\/\//.test(x)).slice(0, 12);
  }
  if (raw.amll && typeof raw.amll === 'object' && !Array.isArray(raw.amll)) {
    const amll = {};
    for (const k of ['enabled', 'autoReconnect']) if (raw.amll[k] !== undefined) amll[k] = !!raw.amll[k];
    for (const k of ['url', 'port']) if (raw.amll[k] !== undefined) amll[k] = raw.amll[k];
    if (Object.keys(amll).length) out.amll = amll;
  }
  return out;
}

/** UNM 配置只收白名单字段；flags 四个开关必须布尔，sources 是平台名数组 */
function normalizeUnmPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const k of ['enabled', 'urlCustomized', 'fallbackOnly']) {
    if (raw[k] !== undefined) out[k] = !!raw[k];
  }
  if (raw.url !== undefined) out.url = String(raw.url || '').trim();
  if (raw.proxyPort !== undefined) {
    const n = Number(raw.proxyPort);
    if (Number.isFinite(n)) out.proxyPort = Math.max(1, Math.min(65535, Math.round(n)));
  }
  if (Array.isArray(raw.sources)) {
    out.sources = raw.sources.map((s) => String(s || '').trim().toLowerCase()).filter((s) => /^[a-z0-9_-]+$/.test(s)).slice(0, 32);
  }
  if (raw.flags && typeof raw.flags === 'object' && !Array.isArray(raw.flags)) {
    const flags = {};
    for (const k of ['enableFlac', 'searchAlbum', 'followSourceOrder', 'selectMaxBr']) {
      if (raw.flags[k] !== undefined) flags[k] = !!raw.flags[k];
    }
    if (Object.keys(flags).length) out.flags = flags;
  }
  return out;
}

/** 语义一致的布尔归一：boolean 原样；number 0→false / 非 0→true；string 去空白小写后按词表解析；其余（含非法字符串 / null / NaN）返回 undefined = 忽略不写入 */
function normalizeBoolFlag(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isNaN(v) ? undefined : v !== 0;
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    if (t === '' || t === 'false' || t === '0' || t === 'no' || t === 'off') return false;
    if (t === 'true' || t === '1' || t === 'yes' || t === 'on') return true;
  }
  return undefined;
}

/** 订阅追更配置白名单 */
function normalizeSubscriptionsPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const k of ['enabled', 'autoDownload']) {
    if (raw[k] === undefined) continue;
    const b = normalizeBoolFlag(raw[k]);
    if (b !== undefined) out[k] = b;
  }
  for (const [k, lo, hi] of [['intervalMin', 15, 10080], ['maxNewPerRun', 1, 200]]) {
    if (raw[k] === undefined) continue;
    const n = Number(raw[k]);
    if (Number.isFinite(n)) out[k] = Math.max(lo, Math.min(hi, Math.round(n)));
  }
  if (raw.quality !== undefined) {
    const q = String(raw.quality || '').trim().toLowerCase();
    if (q === '' || /^(standard|higher|exhigh|lossless|hires|jyeffect|jymaster|sky)$/.test(q)) out.quality = q;
  }
  return out;
}

/** 定时调度配置白名单（autoCheckMin / cacheCleanMin 允许 0 = 关闭对应任务） */
function normalizeSchedulerPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (raw.enabled !== undefined) {
    const b = normalizeBoolFlag(raw.enabled);
    if (b !== undefined) out.enabled = b;
  }
  const num = (k, lo, hi, zeroOff) => {
    if (raw[k] === undefined) return;
    const n = Number(raw[k]);
    if (!Number.isFinite(n)) return;
    out[k] = zeroOff && n === 0 ? 0 : Math.max(lo, Math.min(hi, Math.round(n)));
  };
  num('tickSec', 15, 300);
  num('autoCheckMin', 30, 10080, true);
  num('cacheCleanMin', 15, 10080, true);
  num('profileJunkDays', 0, 365);
  num('checkTimeoutMin', 1, 120);
  return out;
}

/** 风控防护层配置白名单（lib/netease-risk.js）：开关 / 身份档位 / 节流与熔断毫秒数 / 通道顺序 */
function normalizeRiskControlPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (raw.enabled !== undefined) {
    const b = normalizeBoolFlag(raw.enabled);
    if (b !== undefined) out.enabled = b;
  }
  if (raw.identity !== undefined) {
    const id = String(raw.identity || '').trim().toLowerCase();
    if (/^(auto|pc|iphone|android|web)$/.test(id)) out.identity = id;
  }
  for (const [k, lo, hi] of [
    ['readIntervalMs', 0, 10000], ['writeIntervalMs', 0, 10000], ['maxConcurrent', 1, 16],
    ['cooldownMs', 1000, 3600000], ['maxCooldownMs', 1000, 3600000], ['channelCooldownMs', 1000, 86400000],
    ['slowMs', 0, 3600000], ['slowFactor', 1, 20],
  ]) {
    if (raw[k] === undefined) continue;
    const n = Number(raw[k]);
    if (Number.isFinite(n)) out[k] = Math.max(lo, Math.min(hi, Math.round(n)));
  }
  if (out.cooldownMs !== undefined && out.maxCooldownMs !== undefined && out.maxCooldownMs < out.cooldownMs) out.maxCooldownMs = out.cooldownMs;
  if (Array.isArray(raw.songChannels)) {
    const order = [];
    for (const x of raw.songChannels) {
      const s = String(x || '').trim().toLowerCase();
      if (['weapi', 'iphone', 'android', 'pc', 'legacy'].includes(s) && !order.includes(s)) order.push(s);
    }
    if (order.length) out.songChannels = order;
  }
  return out;
}

/** 健康检查磁盘阈值白名单 */
function normalizeHealthPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (raw.diskMinFreeGB !== undefined) {
    const n = Number(raw.diskMinFreeGB);
    if (Number.isFinite(n)) out.diskMinFreeGB = Math.max(0, Math.min(10000, Math.round(n * 10) / 10));
  }
  if (raw.diskMinFreePct !== undefined) {
    const n = Number(raw.diskMinFreePct);
    if (Number.isFinite(n)) out.diskMinFreePct = Math.max(0, Math.min(100, Math.round(n)));
  }
  return out;
}

/** 一起听配置白名单：布尔开关 + 夹边界的毫秒数（progressMs 允许 0 = 关闭周期 PROGRESS） */
function normalizeListenTogetherPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const k of ['enabled', 'compensateProgress', 'autoReport', 'persistRoom', 'im', 'multi']) {
    if (raw[k] === undefined) continue;
    const b = normalizeBoolFlag(raw[k]);
    if (b !== undefined) out[k] = b;   // 语义不明 / 非法值直接忽略，不写入（不再把 'false' 当成 true）
  }
  if (raw.pollMs !== undefined) {
    const n = Number(raw.pollMs);
    if (Number.isFinite(n)) out.pollMs = Math.max(1000, Math.min(60000, Math.round(n)));
  }
  if (raw.heartbeatMs !== undefined) {
    const n = Number(raw.heartbeatMs);
    if (Number.isFinite(n)) out.heartbeatMs = Math.max(5000, Math.min(120000, Math.round(n)));
  }
  if (raw.progressMs !== undefined && raw.progressMs !== null && raw.progressMs !== '') {
    const n = Number(raw.progressMs);
    if (Number.isFinite(n)) out.progressMs = n === 0 ? 0 : Math.max(5000, Math.min(120000, Math.round(n)));
  }
  return out;
}

function normalizeWebPatch(ctx, body) {
  const { webThemes, dynamicCover } = ctx;
  const allowed = ['cookie', 'realIP', 'quality', 'appPort', 'outputBitrate', 'concurrency', 'download', 'downloadDir', 'filenameTemplate', 'proxy', 'unm', 'riskControl', 'writeMetadata', 'embedLyrics', 'exportLrc', 'mergeTranslation', 'overwrite', 'skipDownloaded', 'autoQualityFallback', 'retries', 'verifyMatch', 'twentyFourBit', 'rezenonance', 'gdstudio', 'bilibili', 'preview', 'listenTogether', 'segment', 'prefetch', 'downloadIdleMs', 'tools', 'timeouts', 'cache', 'ui', 'dynamicCover', 'songSync', 'lyrics', 'subscriptions', 'scheduler', 'health'];
  const patch = {};
  for (const k of allowed) if (body[k] !== undefined) patch[k] = body[k];
  // cookie：网页端拿不到明文，留空=保持原值；只有真的粘了新 cookie 才覆盖
  if (patch.cookie !== undefined && !String(patch.cookie || '').trim()) delete patch.cookie;
  // ui：网页只能改配色方案与玻璃强度，别的 ui.*（启动画面图、终端配色）不接受网页写入。
  // 两个字段各自独立校验、按需保留 —— 只传 glass 时不能把 webTheme 一起丢掉。
  if (patch.ui) {
    const ui = {};
    const name = String((patch.ui && patch.ui.webTheme) || '').trim();
    if (name && webThemes.has(name)) ui.webTheme = webThemes.normalize(name);
    const glass = String((patch.ui && patch.ui.glass) || '').trim();
    if (/^(solid|soft|standard|clear)$/.test(glass)) ui.glass = glass;
    if (Object.keys(ui).length) patch.ui = ui;
    else delete patch.ui;
  }
  // 动态封面：只收白名单字段，别的（比如误传的对象）一律丢掉
  if (patch.dynamicCover) {
    const src = patch.dynamicCover || {};
    const dc = {};
    for (const k of ['enabled', 'autoAlbum', 'provider', 'maxSeconds', 'size', 'proxy', 'dir']) {
      if (src[k] !== undefined) dc[k] = src[k];
    }
    for (const k of ['dedupe', 'both', 'previewFetch', 'amllMirror']) {
      if (src[k] !== undefined) dc[k] = !!src[k];
    }
    if (src.quality !== undefined) {
      const q = String(src.quality || '').toLowerCase();
      if (/^(high|std)$/.test(q)) dc.quality = q;
    }
    if (src.prefer !== undefined) {
      const p = String(src.prefer || '').toLowerCase();
      if (/^(apple|spotify)$/.test(p)) dc.prefer = p;
    }
    // AMLL 插件行为：和 /cover amll、/api/cover-amll 走同一个归一化（模式白名单 + 数值夹边界）
    if (src.amll && typeof src.amll === 'object') {
      dc.amll = dynamicCover.mergeAmllSettings(dynamicCover.amllSettings(), src.amll);
    }
    if (src.spotify && src.spotify.spDc !== undefined) dc.spotify = { spDc: String(src.spotify.spDc || '').trim() };
    if (src.apple) {
      dc.apple = {};
      for (const k of ['developerToken', 'mediaUserToken', 'storefront']) {
        if (src.apple[k] !== undefined) dc.apple[k] = String(src.apple[k] || '').trim();
      }
    }
    if (dc.provider && !/^(auto|spotify|apple|local|none)$/i.test(String(dc.provider))) delete dc.provider;
    patch.dynamicCover = dc;
  }
  // 下载限速：只收两个数字，负数/非法值丢弃（0 = 不限速）
  if (patch.download) {
    const dl = {};
    for (const k of ['maxKbps', 'perTaskKbps']) {
      if (patch.download[k] === undefined) continue;
      const n = Number(patch.download[k]);
      if (Number.isFinite(n)) dl[k] = Math.max(0, Math.min(1024 * 1024, Math.round(n)));
    }
    if (Object.keys(dl).length) patch.download = dl;
    else delete patch.download;
  }
  // 下载后自检：只收白名单字段，布尔/数字各自校验（避免前端误传对象把配置写坏）
  if (patch.songSync) {
    const src = patch.songSync || {};
    const ss = {};
    if (src.auto !== undefined) ss.auto = !!src.auto;
    if (src.apply !== undefined) ss.apply = !!src.apply;
    if (src.offline !== undefined) ss.offline = !!src.offline;
    if (src.timeoutSec !== undefined) {
      const n = Number(src.timeoutSec);
      if (Number.isFinite(n)) ss.timeoutSec = Math.max(30, Math.min(1800, Math.round(n)));
    }
    if (Object.keys(ss).length) patch.songSync = ss;
    else delete patch.songSync;
  }
  if (patch.unm) patch.unm = normalizeUnmPatch(patch.unm);
  if (patch.preview) patch.preview = normalizePreviewPatch(patch.preview);
  if (patch.listenTogether) patch.listenTogether = normalizeListenTogetherPatch(patch.listenTogether);
  if (patch.lyrics) patch.lyrics = normalizeLyricsPatch(patch.lyrics);
  if (patch.subscriptions) {
    patch.subscriptions = normalizeSubscriptionsPatch(patch.subscriptions);
    if (!Object.keys(patch.subscriptions).length) delete patch.subscriptions;
  }
  if (patch.scheduler) {
    patch.scheduler = normalizeSchedulerPatch(patch.scheduler);
    if (!Object.keys(patch.scheduler).length) delete patch.scheduler;
  }
  if (patch.health) {
    patch.health = normalizeHealthPatch(patch.health);
    if (!Object.keys(patch.health).length) delete patch.health;
  }
  if (patch.riskControl) {
    patch.riskControl = normalizeRiskControlPatch(patch.riskControl);
    if (!Object.keys(patch.riskControl).length) delete patch.riskControl;
  }
  // B 站账号 cookie 只由扫码/账号接口管理，配置页不允许直接覆盖
  if (patch.bilibili) {
    patch.bilibili = { ...patch.bilibili };
    delete patch.bilibili.cookie;
    delete patch.bilibili.hasCookie;
  }
  return patch;
}

/** 顶层键白名单：只允许 DEFAULTS 里存在的顶层配置键（防止乱写垃圾字段） */
function checkTopKeys(patch) {
  const allowed = new Set(Object.keys(DEFAULTS));
  const bad = Object.keys(patch).filter((k) => !allowed.has(k.split('.')[0]));
  if (bad.length) throw new Error(`未知配置键：${bad.join('、')}（可用 /config get 查看，或参考 docs/config.md）`);
}

module.exports = {
  name: 'config.set',
  domain: 'config',
    cli: 'config',
  title: '更新配置',
  desc: '局部更新配置并落盘（web 模式走白名单与归一化；cookie 留空不覆盖）',
  params: {
    patch: { type: 'object', required: true, desc: '要合并写入的配置片段' },
    mode: { type: 'string', enum: ['web', 'api', 'cli'], default: 'api', desc: '调用来源' },
  },
  run(ctx, { patch: rawPatch, mode }) {
    const base = expandPatch(rawPatch || {});
    // web 模式走白名单过滤（未知键静默丢弃，与旧 POST /api/config 行为一致）；api/cli 模式拒绝未知键
    if (mode !== 'web') {
      checkTopKeys(base);
      if (base.unm !== undefined) base.unm = normalizeUnmPatch(base.unm);
      if (base.preview !== undefined) base.preview = normalizePreviewPatch(base.preview);
      if (base.listenTogether !== undefined) base.listenTogether = normalizeListenTogetherPatch(base.listenTogether);
      if (base.lyrics !== undefined) base.lyrics = normalizeLyricsPatch(base.lyrics);
      if (base.riskControl !== undefined) base.riskControl = normalizeRiskControlPatch(base.riskControl);
    }
    const patch = mode === 'web' ? normalizeWebPatch(ctx, base) : base;
    // cookie 归一化只在非空时做（config.save 内部已处理 normalizeCookie）
    if (patch.cookie === WEB_COOKIE_KEEP) delete patch.cookie;
    // 如果本次没有剩余字段（比如网页只传了空 cookie），直接返回当前配置，不写盘
    const saved = Object.keys(patch).length ? ctx.config.save(patch) : ctx.config.load();
    const { cookie, ...rest } = saved;
    return { ok: true, data: { config: { ...rest, cookie: '' }, hasCookie: !!cookie } };
  },
  normalizeWebPatch, normalizeUnmPatch, normalizePreviewPatch, normalizeLyricsPatch, normalizeListenTogetherPatch,
  normalizeSubscriptionsPatch, normalizeSchedulerPatch, normalizeHealthPatch, normalizeRiskControlPatch,
};
