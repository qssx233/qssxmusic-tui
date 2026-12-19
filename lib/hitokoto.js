'use strict';
/**
 * 一言（hitokoto）—— 启动画面和 /about 里那句话。
 *
 * 分类和能力从代码里搬到了 config.ui.quote（CLI 用 /quote 改，改完下次取句立刻生效）：
 *   enabled     开关
 *   mode        auto（只走接口）· mix（接口 + 自造句各半）· custom（只用自造句）
 *   categories  hitokoto 分类：a 动画 / b 漫画 / c 游戏 / d 文学 / e 原创 / f 网络 /
 *               g 其他 / h 影视 / i 古诗 / j 网易云 / k 哲学 / l 抖机灵
 *   custom      自造句（"句子 —— 出处" 或纯句子）
 *
 * 默认仍然不要古诗：categories 里没有 i 时，looksClassical() 会把像古诗的句子丢掉；
 * 选了 i 就放开这道过滤 —— 不然分类白选了。
 * 网络不通 / 超时（默认 2.5s）就退回自造句 / 内置句子 —— 绝不因为拿不到一言卡住启动。
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const logger = require('./logger');

const log = logger.child('quote');
const CACHE_MS = 10 * 60 * 1000;      // 非 force 场景下同一句最多复用 10 分钟
const TIMEOUT_MS = 2500;              // 单次请求上限
const FORCE_BUDGET_MS = 1800;         // /about 这类「必须换一句」的场景，整体最多等这么久
const DOWN_MS = 60 * 1000;            // 一次网络失败后 60 秒内不再尝试，离线时 /about 不卡

// 上一句记在磁盘上：重启后第一次 /about 也不会和上次会话最后那句撞车
const LAST_FILE = path.join(config.DATA_DIR, 'ui-cache', 'quote-last.json');
let lastText = readLast();

function readLast() {
  try {
    const d = JSON.parse(fs.readFileSync(LAST_FILE, 'utf-8'));
    return String((d && d.text) || '');
  } catch (e) {
    return '';
  }
}

function saveLast(text) {
  try {
    fs.mkdirSync(path.dirname(LAST_FILE), { recursive: true });
    fs.writeFileSync(LAST_FILE, JSON.stringify({ text, at: Date.now() }));
  } catch (e) { /* 写不进去也不影响显示 */ }
}

// 分类名（CLI 里 /quote cats 用中文也能选）
const CATEGORY_LABELS = {
  a: '动画', b: '漫画', c: '游戏', d: '文学', e: '原创', f: '网络',
  g: '其他', h: '影视', i: '古诗', j: '网易云', k: '哲学', l: '抖机灵',
};
// 默认：动画 / 漫画 / 游戏 / 原创 / 网络 / 影视 / 网易云 / 哲学 / 抖机灵
// 刻意不含：g 其他、d 文学、i 古诗 —— 后两类经常捞到半文不白的句子
const DEFAULT_CATEGORIES = ['a', 'b', 'c', 'e', 'f', 'h', 'j', 'k', 'l'];
const MODE_LABELS = { auto: '只用接口', mix: '接口 + 自造句', custom: '只用自造句' };
const MODE_VALUES = ['auto', 'mix', 'custom'];

// 拿不到网络时的兜底（自己写的白话，不引古诗）
const FALLBACK = [
  { text: '听歌这件事，从来不嫌晚。', from: '' },
  { text: '喜欢的歌，值得单曲循环；喜欢的事，也是。', from: '' },
  { text: '播放列表是心情的目录。', from: '' },
  { text: '今天也要好好听歌，好好生活。', from: '' },
  { text: '不必追赶，按下播放键，时间自己会走。', from: '' },
];

let cache = null;      // { at, quote }
let pending = null;    // 并发去重：启动时可能同时有多处要
let forceChain = Promise.resolve();   // force 请求串行化（保证连续 /about 不重复）
let downUntil = 0;     // 网络失败后的冷却截止时间（离线时不再每次都等超时）
let pool = [];         // 预取池：池里有现成的一句，/about 才能秒出
let refilling = null;  // 后台补池任务
let recent = [];       // 最近用过的句子（兜底时避开，别老是那两句）
let stamp = '';        // 上一次用的配置指纹：配置一变就清缓存/池

const POOL_KEEP = 1;   // 池里常备几条（启动一次拉两条：一条显示，一条留池）

/** 自定义句子 → { text, from }；"句子 —— 出处" / "句子 -- 出处" / "句子 | 出处" 都认 */
function parseCustom(raw) {
  const s = String(raw == null ? '' : raw).replace(/\r?\n/g, ' ').trim();
  if (!s) return null;
  const m = /^(.+?)\s+(?:——|—|--|\|)\s+(.+)$/.exec(s);
  if (m && m[1].trim() && m[2].trim()) return { text: m[1].trim(), from: m[2].trim() };
  return { text: s, from: '' };
}

/**
 * 当前的一言设置（读配置 + 补默认值）。
 * 每次取句都读一遍：/quote 改完不用重启。
 */
function quoteCfg() {
  let ui = {};
  try { ui = (config.load() || {}).ui || {}; } catch (e) { ui = {}; }
  const raw = ui.quote || {};
  const cats = (Array.isArray(raw.categories) ? raw.categories : DEFAULT_CATEGORIES)
    .map((c) => String(c == null ? '' : c).toLowerCase())
    .filter((c) => CATEGORY_LABELS[c]);
  const categories = [...new Set(cats)];
  const custom = (Array.isArray(raw.custom) ? raw.custom : []).map(parseCustom).filter(Boolean);
  const mode = MODE_VALUES.includes(String(raw.mode)) ? String(raw.mode) : 'auto';
  return {
    enabled: raw.enabled === undefined ? true : !!raw.enabled,
    // custom 模式但一条自造句都没写：退回 auto（否则会永远只显示兜底句）
    mode: mode === 'custom' && !custom.length ? 'auto' : mode,
    categories: categories.length ? categories : DEFAULT_CATEGORIES.slice(),
    custom,
    // 选了「古诗」就放开古诗过滤，否则那类白选
    allowClassical: categories.includes('i'),
  };
}

function cfgStamp(cfg) {
  return `${cfg.mode}|${cfg.categories.join(',')}|${cfg.custom.map((c) => `${c.text}\u0001${c.from}`).join('\u0002')}`;
}

/** 配置变了就清缓存与预取池：不然刚加的自造句要等 10 分钟才轮得到 */
function syncConfig(cfg) {
  const s = cfgStamp(cfg);
  if (s === stamp) return;
  stamp = s;
  cache = null;
  pool = [];
  downUntil = 0;
}

/** 看着像古诗/词就丢掉（没选「古诗」分类时才用） */
function looksClassical(text) {
  const t = String(text || '');
  if (!t) return false;
  if (/[兮矣焉哉孰岂汝吾尔]/.test(t)) return true;
  // 全中文 + 用逗号分成 2 或 4 段 + 每段等长（5 言 / 7 言）→ 近体诗模样
  const parts = t.split(/[，,]/).map((s) => s.replace(/[。！？!?；;、\s…·“”"'「」]/g, '')).filter(Boolean);
  if (parts.length >= 2 && parts.length <= 4) {
    const pure = parts.every((p) => /^[\u4e00-\u9fa5]+$/.test(p));
    const lens = new Set(parts.map((p) => p.length));
    if (pure && lens.size === 1 && [...lens][0] >= 4 && [...lens][0] <= 8) return true;
  }
  return false;
}

/** 拉一条一言；失败返回 null（不抛错） */
async function fetchQuote(cfg, timeoutMs) {
  if (typeof fetch !== 'function') return null;
  // _ 时间戳 + 随机数：这个接口对同一组参数会缓存几秒，不加就老返回同一句
  const cats = cfg.categories.map((c) => `&c=${c}`).join('');
  const url = `https://v1.hitokoto.cn/?encode=json${cats}&_=${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(400, Number(timeoutMs) || TIMEOUT_MS));
  if (timer.unref) timer.unref();
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'user-agent': 'netease-local-downloader/1.x (+cli)' },
    });
    if (!r.ok) return null;
    const d = await r.json();
    const text = String(d.hitokoto || '').trim();
    if (!text) return null;
    return {
      text,
      from: String(d.from_who || d.from || '').trim(),
      type: String(d.type || ''),
    };
  } catch (e) {
    log.debug(`一言获取失败：${e.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 自造句里挑一句：避开上一句，也尽量避开最近用过的 */
function pickCustom(cfg, avoid) {
  if (!cfg.custom.length) return null;
  const banned = new Set([avoid, ...recent]);
  let list = cfg.custom.filter((f) => !banned.has(f.text));
  if (!list.length) list = cfg.custom.filter((f) => f.text !== avoid);
  if (!list.length) list = cfg.custom;
  return { ...list[Math.floor(Math.random() * list.length)], source: 'custom' };
}

/** 兜底句：自造句优先，其次内置句；避开上一句与最近用过的（离线时轮着来） */
function pickFallback(cfg, avoid, source = 'fallback') {
  const all = [
    ...cfg.custom.map((c) => ({ ...c, source: 'custom' })),
    ...FALLBACK.map((f) => ({ ...f, source })),
  ];
  const banned = new Set([avoid, ...recent]);
  let list = all.filter((f) => !banned.has(f.text));
  if (!list.length) list = all.filter((f) => f.text !== avoid);
  if (!list.length) list = all;
  return { ...list[Math.floor(Math.random() * list.length)] };
}

/**
 * 拉一条（避开 avoid 里的所有文本）。
 * @returns {{quote:object|null, replied:boolean}}
 *   replied=false 表示一次有效响应都没拿到 → 网络问题，可以进冷却
 */
async function pull(cfg, avoid, budgetMs) {
  const avoidList = (Array.isArray(avoid) ? avoid : [avoid]).filter(Boolean);
  let replied = false;
  const t0 = Date.now();
  for (let i = 0; i < 4; i++) {
    const left = budgetMs - (Date.now() - t0);
    if (i > 0 && left < 350) break;
    const one = await fetchQuote(cfg, Math.min(TIMEOUT_MS, Math.max(700, left)));
    if (!one) break;
    replied = true;
    if (!cfg.allowClassical && looksClassical(one.text)) continue;  // 没选古诗：丢掉
    if (avoidList.includes(one.text)) continue;   // 和手里的重复，重抽
    return { quote: one, replied: true };
  }
  return { quote: null, replied };
}

/**
 * 一次拉两条：第一条马上显示，第二条放进池子留给下一次。
 * （只发一次 RTT，启动不会因为「要两条」而变慢）
 */
async function prime(cfg, avoid) {
  if (Date.now() < downUntil) return { quote: null, replied: false };
  const base = [avoid, lastText].filter(Boolean);
  const [a, b] = await Promise.all([
    pull(cfg, base, FORCE_BUDGET_MS),
    pull(cfg, base, FORCE_BUDGET_MS),
  ]);
  const got = [];
  for (const r of [a, b]) {
    const q = r && r.quote;
    if (q && !got.some((x) => x.text === q.text)) got.push(q);
  }
  if (!got.length) {
    return { quote: null, replied: !!(a && a.replied) || !!(b && b.replied) };
  }
  const first = got.shift();
  // 多出来的留到池里，/about 才能秒出
  for (const q of got) {
    if (pool.length < POOL_KEEP) pool.push({ ...q, source: 'api' });
  }
  return { quote: first, replied: true };
}

/**
 * 后台补池：池里的被取走后就悄悄补一条回去。
 * 不阻塞任何 UI —— 用户输入 /about 时永远先拿池里现成的。
 */
function refill(cfg) {
  if (refilling) return refilling;
  if (pool.length >= POOL_KEEP) return Promise.resolve();
  if (Date.now() < downUntil) return Promise.resolve();
  refilling = (async () => {
    const { quote, replied } = await pull(cfg, [lastText, ...pool.map((x) => x.text)], FORCE_BUDGET_MS);
    if (quote) {
      pool.push({ ...quote, source: 'api' });
      downUntil = 0;
      log.debug(`一言池已补充：${quote.text.slice(0, 20)}`);
    } else if (!replied) {
      downUntil = Date.now() + DOWN_MS;
      log.debug('一言接口连不上，60 秒内先用内置句');
    }
  })().catch(() => {}).finally(() => { refilling = null; });
  return refilling;
}

/** 记成「上一句」并落盘 */
function remember(quote) {
  lastText = quote.text;
  recent.push(quote.text);
  if (recent.length > 4) recent.shift();
  saveLast(lastText);
  cache = { at: Date.now(), quote };
  return quote;
}

/** 池里有就立刻取一条（取走后马上后台补） */
function takeFromPool(cfg, avoid) {
  const idx = pool.findIndex((q) => q.text !== avoid);
  if (idx < 0) return null;
  const [q] = pool.splice(idx, 1);
  refill(cfg).catch(() => {});
  return remember(q);
}

/**
 * 取一句。
 * @param {object} [opts]
 *   force  忽略缓存（/about 每次都要新的一句）
 *   avoid  不要这句（默认用上一句，保证连续两次不重复）
 * @returns {Promise<{text:string, from:string, source:'api'|'custom'|'fallback'|'offline'}>}
 */
async function getQuote(opts = {}) {
  const force = !!opts.force;
  const cfg = quoteCfg();
  syncConfig(cfg);
  const fixedAvoid = opts.avoid == null ? null : String(opts.avoid || '');

  if (!force && cache && Date.now() - cache.at < CACHE_MS) {
    return { ...cache.quote, source: cache.quote.source || 'api' };
  }
  if (!force && pending) return pending;

  const run = async () => {
    // 放在 run 里读：串行执行时能拿到上一条刚更新的 lastText
    const avoid = fixedAvoid == null ? lastText : fixedAvoid;

    // ① 自造句：custom 模式全用，mix 模式一半
    if (cfg.custom.length && (cfg.mode === 'custom' || (cfg.mode === 'mix' && Math.random() < 0.5))) {
      return remember(pickCustom(cfg, avoid));
    }

    // ② 只用自造句但一句都没写（正常情况 quoteCfg 已退回 auto，这里只是防御）
    if (cfg.mode === 'custom') {
      return remember(pickFallback(cfg, avoid, 'fallback'));
    }

    // ③ 池里现成的：秒出（这是 /about 的常态路径）
    const cached = takeFromPool(cfg, avoid);
    if (cached) return cached;

    // ③.5 后台正在补池（上一次刚取走）：等它，比再发一轮请求快
    if (refilling) {
      await refilling.catch(() => {});
      const again = takeFromPool(cfg, avoid);
      if (again) return again;
    }

    // ④ 池空：一次拉两条，用第一条、留第二条
    const { quote, replied } = await prime(cfg, avoid);
    if (quote) return remember({ ...quote, source: 'api' });

    // ⑤ 还是没拿到：自造句 / 内置句兜底（冷却期内直接走这里，不再等网络）
    if (!replied && Date.now() >= downUntil) downUntil = Date.now() + DOWN_MS;
    return remember(pickFallback(cfg, avoid, Date.now() < downUntil ? 'offline' : 'fallback'));
  };

  if (force) {
    // 串行：连按两次 /about 时，第二次要等第一次落定，才能保证「不和上一条重复」
    const p = forceChain.then(run);
    forceChain = p.catch(() => {});
    return p;
  }

  pending = run();
  try {
    return await pending;
  } finally {
    pending = null;
  }
}

/** 清掉缓存（测试用） */
function reset() {
  cache = null;
  pending = null;
  lastText = '';
  downUntil = 0;
  pool = [];
  refilling = null;
  stamp = '';
  try { fs.unlinkSync(LAST_FILE); } catch (e) { /* 没有就算了 */ }
}

/** 上一句（调试 / 测试用） */
function last() { return lastText; }

/** 池子状态（调试 / 测试用） */
function status() {
  return { pool: pool.map((q) => q.text), last: lastText, down: downUntil > Date.now() };
}

/** 当前设置（/quote 显示用；字段都补过默认值） */
function settings() {
  const c = quoteCfg();
  return {
    enabled: c.enabled,
    mode: c.mode,
    categories: c.categories.slice(),
    custom: c.custom.map((x) => (x.from ? `${x.text} —— ${x.from}` : x.text)),
    allowClassical: c.allowClassical,
  };
}

module.exports = {
  getQuote, reset, last, status, settings,
  CATEGORIES: DEFAULT_CATEGORIES, DEFAULT_CATEGORIES,
  CATEGORY_LABELS, MODE_VALUES, MODE_LABELS, CACHE_MS,
};
