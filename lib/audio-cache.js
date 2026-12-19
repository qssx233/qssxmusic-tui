'use strict';
/**
 * 试听歌曲磁盘缓存。
 *
 * 解决什么问题：
 *   同一首歌每次试听都要重新向网易/换源链解析直链（0.3~8s，签名还有有效期），
 *   队列连续播放时切歌体验很差。这里把**听过的音频**落到 data/cache/audio，
 *   下次同曲直接当本地文件起播，零解析、零流量。
 *
 * 与 lib/store.js 的区别：
 *   store 记的是「下载目录里正式下载的成品」（进音乐库、参与增量下载）；
 *   本模块只是试听缓存，随容量上限淘汰，不进音乐库，删了也不影响任何记录。
 *
 * 文件名：<songId>_<level>.<ext>
 *   带 level 是为了同一首歌不同音质互不覆盖；播放时优先精确命中，
 *   没有精确音质就退而用任意已缓存音质（省流量优先）。
 */
const fs = require('fs');
const path = require('path');

const config = require('./config');
const net = require('./net');
const logger = require('./logger');

const log = logger.child('audio-cache');

const AUDIO_EXT = /\.(mp3|flac|m4a|aac|wav|ogg|opus|ape|wma)$/i;
const MIN_VALID_BYTES = 32 * 1024;   // 小于 32KB 视为错误页/试听碎片，不当缓存
const PRUNE_INTERVAL = 60 * 1000;    // 容量淘汰节流

/** 读配置：缓存是否开启、目录、容量上限 */
function settings() {
  const c = config.load();
  const cc = (c.cache && typeof c.cache === 'object') ? c.cache : {};
  return {
    enabled: cc.audio !== false,
    dir: cc.dir ? path.resolve(config.ROOT, String(cc.dir)) : path.join(config.DATA_DIR, 'cache', 'audio'),
    maxMB: Number(cc.maxMB) > 0 ? Number(cc.maxMB) : 2048,
    // 最多缓存多少「首」歌（同一首多个音质算一首）
    maxSongs: Number(cc.maxSongs) > 0 ? Math.floor(Number(cc.maxSongs)) : 80,
    delayMs: Number.isFinite(Number(cc.delayMs)) ? Math.max(0, Number(cc.delayMs)) : 3000,
  };
}

const safeId = (id) => String(id == null ? '' : id).replace(/[^\w.-]+/g, '_');
const safeLevel = (level) => String(level || 'unknown').replace(/[^\w-]+/g, '_');

/** '.mp3' / 'mp3' / '' → '.mp3' */
function extOf(ext) {
  const s = String(ext || '').trim().toLowerCase();
  const m = /\.?([a-z0-9]{2,5})$/.exec(s);
  return m ? `.${m[1]}` : '.mp3';
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

class AudioCache {
  constructor() {
    this.index = new Map();       // songId -> [{ path, name, level, size, mtime }]
    this.inflight = new Map();    // "<id>_<level>" -> Promise
    this.indexedDir = '';
    this.indexedAt = 0;
    this.lastPruneAt = 0;
    this.counters = { hits: 0, misses: 0, writes: 0, bytes: 0, failures: 0 };
  }

  dir() {
    const { dir } = settings();
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* 权限问题在写入时再报 */ }
    return dir;
  }

  /** 扫一遍缓存目录建索引（目录变了或首次调用才扫） */
  _ensureIndex(force = false) {
    const { dir } = settings();
    const fresh = !force && this.indexedDir === dir && this.indexedAt > 0;
    if (fresh) return;
    this.index = new Map();
    this.indexedDir = dir;
    this.indexedAt = Date.now();
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    for (const name of names) {
      if (!AUDIO_EXT.test(name)) continue;
      const full = path.join(dir, name);
      let st;
      try {
        st = fs.statSync(full);
        if (!st.isFile()) continue;
      } catch (e) { continue; }
      const base = name.replace(AUDIO_EXT, '');
      // 0 字节 / 几十 KB 的残片（下载中断、上游错误页）不进索引：ffplay 打开就是立刻 EOF，
      // 表现成「歌 0 秒播完」，上层还会把它误判成流截断。正在写的文件不动（mtime 很近）。
      if (st.size < MIN_VALID_BYTES) {
        if (Date.now() - st.mtimeMs > 5 * 60 * 1000) {
          try { fs.unlinkSync(full); log.debug(`清理无效缓存（${fmtSize(st.size)}）：${name}`); } catch (e) { /* 忽略 */ }
        }
        continue;
      }
      const cut = base.lastIndexOf('_');
      const id = cut > 0 ? base.slice(0, cut) : base;
      const level = cut > 0 ? base.slice(cut + 1) : '';
      if (!id) continue;
      const list = this.index.get(id) || [];
      list.push({ path: full, name, level, size: st.size, mtime: st.mtimeMs });
      this.index.set(id, list);
    }
  }

  /** 该歌曲已缓存的文件（自动剔除被手动删除的条目） */
  _filesOf(songOrId) {
    this._ensureIndex();
    const id = safeId(typeof songOrId === 'object' && songOrId ? songOrId.id : songOrId);
    const list = this.index.get(id) || [];
    const alive = [];
    for (const f of list) {
      try {
        if (fs.statSync(f.path).isFile()) { alive.push(f); continue; }
      } catch (e) { /* 不存在 */ }
    }
    if (alive.length !== list.length) this.index.set(id, alive);
    return alive;
  }

  /**
   * 找可播放的缓存文件。
   * @param {object} song 归一化歌曲（用 id）
   * @param {string} [level] 期望音质：有精确命中优先，否则退任意音质
   * @returns {string} 绝对路径；没有则 ''
   */
  lookup(song, level) {
    const files = this._filesOf(song);
    if (!files.length) { this.counters.misses++; return ''; }
    if (level) {
      const want = safeLevel(level);
      const hit = files.find((f) => f.level === want);
      if (hit) { this.counters.hits++; return hit.path; }
    }
    // 任意音质兜底：优先体积大的（通常音质更高）
    const best = files.slice().sort((a, b) => b.size - a.size)[0];
    if (best) { this.counters.hits++; return best.path; }
    this.counters.misses++;
    return '';
  }

  /** 精确匹配（同 id 同音质才算），供「是否需要重新缓存」判断 */
  exact(song, level) {
    const want = safeLevel(level);
    const hit = this._filesOf(song).find((f) => f.level === want);
    return hit ? hit.path : '';
  }

  /** 这首歌是否已有任意音质的缓存（预取前先问一句，省一次解析） */
  has(songOrId) { return this._filesOf(songOrId).length > 0; }

  /**
   * 把一个已经解析好的直链后台写入缓存。失败只记一次日志，不影响播放。
   * @param {object} song
   * @param {object} opts { level, url, headers, ext, delayMs }
   * @returns {Promise<string|null>} 缓存文件路径
   */
  async saveFromUrl(song, opts = {}) {
    const cfg = settings();
    if (!cfg.enabled) return null;
    if (!song || song.id == null || !opts.url) return null;
    if (/^file:/i.test(String(opts.url))) return null;

    const id = safeId(song.id);
    const level = safeLevel(opts.level || 'unknown');
    const key = `${id}_${level}`;

    // 已有同音质文件：直接复用
    const existing = this.exact(song, opts.level || 'unknown');
    if (existing) return existing;

    // 同 key 正在写：复用同一个 Promise，避免并发重复下载
    if (this.inflight.has(key)) return this.inflight.get(key);

    const delayMs = Number.isFinite(Number(opts.delayMs)) ? Math.max(0, Number(opts.delayMs)) : cfg.delayMs;
    const task = (async () => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      // 延迟期间可能已经有别的路径写完了
      const again = this.exact(song, opts.level || 'unknown');
      if (again) return again;

      const dir = this.dir();
      const ext = extOf(opts.ext || opts.url);
      const dest = path.join(dir, `${id}_${level}${ext}`);
      try {
        await net.downloadFile(opts.url, dest, opts.headers || {}, null, null, {
          segment: { enabled: true, thresholdMB: 8, parts: 2 },
          idleMs: 30000,
        });
        const st = fs.statSync(dest);
        if (st.size < MIN_VALID_BYTES) {
          try { fs.unlinkSync(dest); } catch (e) { /* 忽略 */ }
          throw new Error(`文件过小（${fmtSize(st.size)}）`);
        }
        this.counters.writes++;
        this.counters.bytes += st.size;
        this.indexedAt = 0; // 让下次 lookup 重扫
        this._ensureIndex(true);
        log.info(`已缓存：${song.name || song.id} · ${level} · ${fmtSize(st.size)}`);
        this._maybePrune({ keep: opts.keep || [] });
        return dest;
      } catch (e) {
        this.counters.failures++;
        try { if (fs.existsSync(dest + '.part')) fs.unlinkSync(dest + '.part'); } catch (_) { /* 忽略 */ }
        log.debug(`缓存失败（不影响播放）：${song.name || song.id} · ${e.message}`);
        return null;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, task);
    return task;
  }

  /** 超过上限就按最久未访问（mtime）淘汰，节流 60s */
  _maybePrune() {
    if (Date.now() - this.lastPruneAt < PRUNE_INTERVAL) return { removed: 0, skipped: true };
    this.lastPruneAt = Date.now();
    return this.prune();
  }

  prune(opts = {}) {
    const cfg = settings();
    const maxBytes = cfg.maxMB * 1048576;
    this._ensureIndex(true);
    const all = [];
    for (const list of this.index.values()) all.push(...list);
    let total = all.reduce((n, f) => n + f.size, 0);
    const keep = opts.keep || [];
    let removed = 0;
    let freed = 0;

    // 先按「首数」淘汰：同一首歌多个音质算一首，整首一起删，避免留下半套
    if (this.index.size > cfg.maxSongs) {
      const songs = [...this.index.entries()].map(([id, files]) => ({
        id, files,
        mtime: Math.max(...files.map((f) => f.mtime)),
        size: files.reduce((n, f) => n + f.size, 0),
      }));
      songs.sort((a, b) => a.mtime - b.mtime); // 最久没用的先走
      for (const song of songs) {
        if (this.index.size <= cfg.maxSongs) break;
        if (song.files.some((f) => keep.includes(f.path))) continue;
        for (const f of song.files) {
          try {
            fs.unlinkSync(f.path);
            total -= f.size; freed += f.size; removed++;
          } catch (e) { /* 被占用就算了 */ }
        }
        this.index.delete(song.id);
      }
    }

    // 再按容量淘汰（老逻辑：单文件 LRU）
    if (total > maxBytes) {
      const rest = [];
      for (const list of this.index.values()) rest.push(...list);
      rest.sort((a, b) => a.mtime - b.mtime);
      for (const f of rest) {
        if (total <= maxBytes) break;
        if (keep.includes(f.path)) continue;
        try {
          fs.unlinkSync(f.path);
          total -= f.size; freed += f.size; removed++;
        } catch (e) { /* 被占用就算了 */ }
      }
    }
    if (removed) log.info(`缓存淘汰 ${removed} 个文件，释放 ${fmtSize(freed)}`);
    this.indexedAt = 0;
    this._ensureIndex(true);
    return { removed, freed, total, maxBytes, songs: this.index.size, maxSongs: cfg.maxSongs };
  }

  /** 删除某首歌的缓存（所有音质） */
  remove(songOrId) {
    const files = this._filesOf(songOrId);
    let removed = 0;
    for (const f of files) {
      try { fs.unlinkSync(f.path); removed++; } catch (e) { /* 忽略 */ }
    }
    this.indexedAt = 0;
    return { removed };
  }

  /** 清空全部缓存 */
  clear() {
    this._ensureIndex(true);
    let removed = 0;
    let freed = 0;
    for (const list of this.index.values()) {
      for (const f of list) {
        try { fs.unlinkSync(f.path); removed++; freed += f.size; } catch (e) { /* 忽略 */ }
      }
    }
    this.index = new Map();
    this.indexedAt = Date.now();
    this.counters = { hits: 0, misses: 0, writes: 0, bytes: 0, failures: 0 };
    return { removed, freed };
  }

  stats() {
    const cfg = settings();
    this._ensureIndex();
    const all = [];
    for (const list of this.index.values()) all.push(...list);
    const size = all.reduce((n, f) => n + f.size, 0);
    const byLevel = {};
    for (const f of all) {
      const lv = f.level || 'unknown';
      byLevel[lv] = byLevel[lv] || { count: 0, size: 0 };
      byLevel[lv].count++;
      byLevel[lv].size += f.size;
    }
    return {
      enabled: cfg.enabled,
      dir: cfg.dir,
      count: all.length,
      songs: this.index.size,
      size,
      maxMB: cfg.maxMB,
      maxSongs: cfg.maxSongs,
      byLevel,
      counters: { ...this.counters },
      inflight: this.inflight.size,
      human: fmtSize(size),
      maxHuman: fmtSize(cfg.maxMB * 1048576),
    };
  }
}

module.exports = new AudioCache();
module.exports.AudioCache = AudioCache;
module.exports.settings = settings;
module.exports.fmtSize = fmtSize;
