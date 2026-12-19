'use strict';
/**
 * 轻量内存缓存：TTL 过期 + LRU 淘汰 + 单飞（同一 key 并发只跑一次）。
 * 用于搜索/歌词/歌曲详情/音源解析等读多写少的 API，减少重复请求。
 */
class TTLCache {
  constructor(opts = {}) {
    this.max = opts.max || 200;
    this.ttl = opts.ttl || 5 * 60 * 1000;
    this.map = new Map();       // key -> { value, at }
    this.inflight = new Map();  // key -> Promise
    this.hits = 0;
    this.misses = 0;
    // 代际号：clear() 后递增，旧代际的在途 Promise 回来时不再写回 map（避免清缓存后旧值复活）
    this.gen = 0;
    // 可选动态配置解析器：每次访问前刷新 max/ttl（配置热更新，改完 /config set cache.* 不用重启）
    this._resolve = typeof opts.resolve === 'function' ? opts.resolve : null;
    if (this._resolve) this._refresh();
  }

  _refresh() {
    if (!this._resolve) return;
    try {
      const r = this._resolve() || {};
      if (r.max != null) this.max = Math.max(0, Number(r.max) || 0);
      if (r.ttl != null) this.ttl = Math.max(1, Number(r.ttl) || this.ttl);
      if (this.map.size > this.max) this._trim();
    } catch (e) { /* 配置读不到时沿用旧值 */ }
  }

  /** 命中返回缓存值；未命中执行 fn 并缓存。force=true 跳过缓存 */
  async get(key, fn, opts = {}) {
    this._refresh();
    const ttl = opts.ttl != null ? opts.ttl : this.ttl;
    if (!opts.force) {
      const hit = this.map.get(key);
      if (hit && Date.now() - hit.at < ttl) {
        // LRU：命中后移到末尾
        this.map.delete(key);
        this.map.set(key, hit);
        this.hits++;
        return hit.value;
      }
      if (hit) this.map.delete(key);
      // 单飞：相同 key 正在计算，直接复用那个 Promise
      if (this.inflight.has(key)) {
        this.misses++;
        return this.inflight.get(key);
      }
    }
    this.misses++;
    const gen = this.gen;
    const p = Promise.resolve().then(fn).then((value) => {
      // 只把「同一代际」的结果写回缓存：clear() 之后回来的旧请求不再污染 map
      if (gen === this.gen && value !== undefined && value !== null) {
        this.map.set(key, { value, at: Date.now() });
        this._trim();
      }
      return value;
    }).finally(() => {
      if (this.inflight.get(key) === p) this.inflight.delete(key);
    });
    if (!opts.force) this.inflight.set(key, p);
    return p;
  }

  _trim() {
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  /** 删除单个 key 或按前缀清空 */
  del(key) { this.map.delete(key); }
  clearPrefix(prefix) {
    for (const k of this.map.keys()) if (String(k).startsWith(prefix)) this.map.delete(k);
  }
  clear() {
    this.gen++;
    this.map.clear();
    this.inflight.clear();
  }

  stats() {
    this._refresh();
    const total = this.hits + this.misses;
    return {
      size: this.map.size,
      max: this.max,
      ttl: this.ttl,
      hits: this.hits,
      misses: this.misses,
      hitRate: total ? +(this.hits / total).toFixed(3) : 0,
      inflight: this.inflight.size,
      gen: this.gen,
    };
  }
}

// 分域缓存实例：不同数据用不同 TTL。
// 配置按需读取（resolve 回调）：/config set cache.api.search.ttlMs=… 后热更新，不用重启；
// 环境变量覆盖：NETEASE_CACHE_DISABLE=1 可整体关掉内存缓存（排障用）。
const mk = (name, dftMax, dftTtl) => new TTLCache({
  resolve: () => {
    let apiCfg = {};
    try { apiCfg = (require('./config').load().cache || {}).api || {}; } catch (e) { /* 用内置默认 */ }
    const c = apiCfg[name] || {};
    const disabled = process.env.NETEASE_CACHE_DISABLE === '1';
    return {
      max: disabled ? 0 : (Number(c.max) || dftMax),
      ttl: disabled ? 1 : (Number(c.ttlMs) || dftTtl),
    };
  },
});
const search = mk('search', 300, 3 * 60 * 1000);   // 搜索结果 3 分钟
const detail = mk('detail', 500, 30 * 60 * 1000);  // 详情/专辑/歌单 30 分钟
const lyric = mk('lyric', 300, 60 * 60 * 1000);    // 歌词 1 小时
const url = mk('url', 500, 4 * 60 * 1000);         // 播放链接（有失效时间）4 分钟

function allStats() {
  return {
    search: search.stats(),
    detail: detail.stats(),
    lyric: lyric.stats(),
    url: url.stats(),
  };
}

function clearAll() {
  search.clear(); detail.clear(); lyric.clear(); url.clear();
}

module.exports = { TTLCache, search, detail, lyric, url, allStats, clearAll };
