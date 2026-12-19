'use strict';
/**
 * 多平台搜索统一入口。
 *
 * 现在接的平台：网易云（官方接口）、QQ音乐、酷狗、酷我、汽水音乐、咪咕（experimental）、
 * Deezer / Audius（experimental，搜索元数据用，下载走跨平台换源链）。
 * 每个 provider 只需实现 search(keyword, { limit, page, timeout }) -> { items, total }，
 * items 是归一化后的歌曲对象（字段和网易 song 对齐，另外带 _platform / _platformName）。
 *
 * 这一层负责：
 *   - 关键词/分页参数校验、结果缓存（3 分钟，和网易搜索共用 search 域缓存）
 *   - 超时保护 + 错误归一（网络错误 / 接口下线段 / 未知）
 *   - 熔断：同一平台连续失败 3 次，冷却 5 分钟内直接返回「暂不可用」，不再白等
 */
const netease = require('./netease');
const cache = require('./cache');

const qq = require('./providers/search/qq');
const kugou = require('./providers/search/kugou');
const kuwo = require('./providers/search/kuwo');
const migu = require('./providers/search/migu');
const qishui = require('./providers/search/qishui');
// F5：免密钥的长尾平台（搜索元数据用，下载仍走跨平台换源链）
const deezer = require('./providers/search/deezer');
const audius = require('./providers/search/audius');

const THIRD_PARTY = [qq, kugou, kuwo, migu, qishui, deezer, audius];

const SOURCES = [
  { id: 'netease', name: '网易云音乐', builtin: true, experimental: false },
  ...THIRD_PARTY.map((p) => ({
    id: p.id,
    name: p.name,
    builtin: false,
    experimental: !!p.experimental,
    searchOnly: !!p.searchOnly,
  })),
];

const DEFAULT_TIMEOUT = Number(process.env.PLATFORM_SEARCH_TIMEOUT) || 9000;
const FAIL_THRESHOLD = 3;             // 连续失败几次开始熔断
const CIRCUIT_COOLDOWN = 5 * 60 * 1000; // 熔断冷却 5 分钟

/** provider id -> { fails, until, reason } */
const circuit = new Map();

function sourceById(id) {
  return SOURCES.find((s) => s.id === id) || null;
}

/** 平台列表 + 当前健康状态（给前端画下拉/提示） */
function list() {
  const now = Date.now();
  return SOURCES.map((s) => {
    const c = circuit.get(s.id);
    const tripped = !!(c && c.until > now);
    return {
      ...s,
      status: tripped ? 'cooldown' : 'ok',
      reason: tripped ? c.reason : '',
      retryAfterSec: tripped ? Math.ceil((c.until - now) / 1000) : 0,
    };
  });
}

function noteSuccess(id) {
  if (circuit.has(id)) circuit.delete(id);
}

function noteFailure(id, reason) {
  const c = circuit.get(id) || { fails: 0, until: 0, reason: '' };
  c.fails += 1;
  c.reason = String(reason || '').slice(0, 160);
  if (c.fails >= FAIL_THRESHOLD) c.until = Date.now() + CIRCUIT_COOLDOWN;
  circuit.set(id, c);
}

/** 带超时的调用（provider 内部一般已带 timeout，这里再兜一层） */
function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时(${ms}ms)`)), ms + 1500);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/** 网易云：复用已有搜索（只搜单曲），补上平台标记 */
async function searchNetease(keyword, limit, page) {
  const offset = (page - 1) * limit;
  const data = await netease.search(keyword, 1, limit, offset);
  const songs = (data.songs || []).map((s) => ({ ...s, _platform: 'netease', _platformName: '网易云' }));
  return { items: songs, total: Number(data.total) || songs.length };
}

/**
 * 统一搜索。
 * @param {string} source 平台 id（netease / qq / kugou / kuwo / migu）
 * @returns {Promise<{ source, sourceName, items, total, page, limit, cached?, via? }>}
 */
async function search(source, keyword, opts = {}) {
  const id = String(source || 'netease').toLowerCase();
  const src = sourceById(id);
  if (!src) throw new Error(`未知搜索平台：${source}`);
  const kw = String(keyword || '').trim();
  if (!kw) throw new Error('请输入搜索关键词');

  const limit = Math.min(Math.max(Number(opts.limit) || 40, 1), 60);
  const page = Math.max(Number(opts.page) || 1, 1);
  const timeout = Number(opts.timeout) || DEFAULT_TIMEOUT;

  // 熔断检查
  const c = circuit.get(id);
  if (c && c.until > Date.now()) {
    const err = new Error(`${src.name} 暂不可用（${c.reason || '连续请求失败'}），${Math.ceil((c.until - Date.now()) / 1000)} 秒后自动重试`);
    err.unavailable = true;
    err.circuit = true;
    throw err;
  }

  const cacheKey = `platform|${id}|${kw}|${limit}|${page}`;
  const force = !!opts.force;

  return cache.search.get(cacheKey, async () => {
    let result;
    try {
      if (id === 'netease') {
        result = await withTimeout(searchNetease(kw, limit, page), timeout, '网易云搜索');
      } else {
        const p = THIRD_PARTY.find((x) => x.id === id);
        result = await withTimeout(p.search(kw, { limit, page, timeout }), timeout, `${p.name}搜索`);
      }
    } catch (e) {
      noteFailure(id, (e && e.message) || String(e));
      throw e;
    }
    if (!result || !Array.isArray(result.items)) {
      noteFailure(id, '没有返回结果数组');
      throw new Error(`${src.name} 返回结构异常`);
    }
    noteSuccess(id);
    return {
      source: id,
      sourceName: src.name,
      items: result.items,
      total: Number(result.total) || result.items.length,
      page,
      limit,
      via: result.via || '',
    };
  }, { force, ttl: 3 * 60 * 1000 });
}

module.exports = { SOURCES, list, search, sourceById };
