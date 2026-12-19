'use strict';
/**
 * 订阅追更（lib/subscriptions.js）
 *
 * 收藏的歌单 / 关注的歌手：记录「订阅时已有的曲目 id」（knownIds），之后每次检查只把
 * 新出现的曲目交给下载队列（复用 DownloadManager.createTask），已下载过的歌由 downloader
 * 的「已下载跳过」逻辑自动过滤。
 *
 * 状态文件：data/subscriptions.json
 *   { items: [{ key, type:'playlist'|'artist', targetId, name, cover, autoDownload,
 *               knownIds:[], knownCount, addedAt, lastCheckAt, lastNewAt, lastFound, lastError, totalNew }], updatedAt }
 *
 * 定时检查由 lib/scheduler.js 负责；这里只做数据与单次检查逻辑（ops / CLI / 调度器共用）。
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const logger = require('./logger').child('subs');

const DATA_DIR = path.join(config.ROOT, 'data');
const FILE = path.join(DATA_DIR, 'subscriptions.json');
const MAX_KNOWN = 5000;
const MAX_NEW_PER_RUN = 50;

let cache = null;

function loadAll() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    cache = raw && Array.isArray(raw.items) ? raw : { items: [], updatedAt: 0 };
  } catch (e) {
    cache = { items: [], updatedAt: 0 };
  }
  return cache;
}

function persist() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    cache.updatedAt = Date.now();
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8');
    fs.renameSync(tmp, FILE);
  } catch (e) {
    logger.warn(`订阅状态写入失败：${e.message}`);
  }
}

/** 对外展示（不带完整 knownIds 列表，避免响应过大） */
function publicItem(it) {
  return {
    key: it.key, type: it.type, targetId: it.targetId, name: it.name || '', cover: it.cover || '',
    autoDownload: it.autoDownload !== false, knownCount: (it.knownIds || []).length,
    addedAt: it.addedAt || 0, lastCheckAt: it.lastCheckAt || 0, lastNewAt: it.lastNewAt || 0,
    lastFound: it.lastFound || 0, lastError: it.lastError || '', totalNew: it.totalNew || 0,
    totalQueued: it.totalQueued || 0,
  };
}

function list() {
  return loadAll().items.map(publicItem);
}

function find(key) {
  const k = String(key || '').trim();
  return loadAll().items.find((it) => it.key === k || String(it.targetId) === k) || null;
}

function makeKey(type, targetId) {
  return `${type === 'artist' ? 'artist' : 'playlist'}:${String(targetId).trim()}`;
}

/** 从网易云拉某个订阅对象当前的曲目（normalizeSongs 之后的对象数组） */
async function fetchSongs(netease, type, targetId) {
  if (type === 'artist') return await netease.artistSongs(targetId, 300);
  const pl = await netease.playlist(targetId);
  return (pl && pl.songs) || [];
}

/**
 * 新增订阅：拉一次当前曲目作为基线（不会把已有曲目当新歌下载）。
 * @param {object} deps { netease }
 * @param {{type:string, targetId:string|number, name?:string, autoDownload?:boolean}} p
 */
async function add(deps, p = {}) {
  const type = String(p.type || 'playlist').toLowerCase() === 'artist' ? 'artist' : 'playlist';
  const targetId = String(p.targetId == null ? '' : p.targetId).trim();
  if (!targetId) throw Object.assign(new Error('缺少歌单 id 或歌手 id'), { code: 'EINVAL' });
  const key = makeKey(type, targetId);
  const data = loadAll();
  let name = String(p.name || '').trim();
  let cover = '';
  const songs = await fetchSongs(deps.netease, type, targetId);
  if (type === 'playlist') {
    try { const meta = await deps.netease.playlist(targetId); if (meta && meta.playlist) { name = name || meta.playlist.name; cover = meta.playlist.cover || ''; } } catch (e) { /* 上面已经拉过一次，失败不影响 */ }
  } else if (!name) {
    const first = songs[0];
    name = (first && first.artists && first.artists[0] && first.artists[0].name) || (first && first.artistText) || `歌手 ${targetId}`;
  }
  const ids = songs.map((s) => String(s.id)).filter(Boolean);
  const exist = data.items.find((it) => it.key === key);
  if (exist) {
    exist.name = name || exist.name;
    if (cover) exist.cover = cover;
    if (p.autoDownload !== undefined) exist.autoDownload = !!p.autoDownload;
    // 重新订阅 / 更新：把当前曲目并入已知集合，避免历史曲目被当新歌
    const set = new Set(exist.knownIds || []);
    ids.forEach((x) => set.add(x));
    exist.knownIds = [...set].slice(-MAX_KNOWN);
    persist();
    logger.info(`订阅已更新：${exist.key}《${exist.name}》已知 ${exist.knownIds.length} 首`);
    return { ok: true, item: publicItem(exist), existed: true, baseline: ids.length };
  }
  const item = {
    key, type, targetId, name: name || key, cover,
    autoDownload: p.autoDownload !== false,
    knownIds: ids.slice(-MAX_KNOWN),
    addedAt: Date.now(), lastCheckAt: 0, lastNewAt: 0, lastFound: 0, lastError: '', totalNew: 0, totalQueued: 0,
  };
  data.items.unshift(item);
  persist();
  logger.info(`新增订阅：${key}《${item.name}》基线 ${item.knownIds.length} 首`);
  return { ok: true, item: publicItem(item), existed: false, baseline: ids.length };
}

function remove(key) {
  const data = loadAll();
  const idx = data.items.findIndex((it) => it.key === String(key) || String(it.targetId) === String(key));
  if (idx < 0) return { ok: false, error: '订阅不存在', code: 'ENOENT' };
  const [gone] = data.items.splice(idx, 1);
  persist();
  logger.info(`已取消订阅：${gone.key}《${gone.name}》`);
  return { ok: true, removed: publicItem(gone) };
}

/**
 * 检查一个订阅：返回新增曲目，按设置自动建下载任务。
 * @param {object} deps { netease, manager, logger }
 */
async function checkOne(deps, item) {
  const now = Date.now();
  const cfg = (config.load().subscriptions) || {};
  const res = { key: item.key, type: item.type, targetId: item.targetId, name: item.name, newCount: 0, newSongs: [], taskId: '', error: '' };
  try {
    const songs = await fetchSongs(deps.netease, item.type, item.targetId);
    const known = new Set((item.knownIds || []).map(String));
    const fresh = songs.filter((s) => s && s.id != null && !known.has(String(s.id)));
    // 基线为空（订阅时拉取失败 / 手动改文件）时不要把整份歌单当新歌全下：只记基线
    if (!known.size && songs.length) {
      item.knownIds = songs.map((s) => String(s.id)).slice(-MAX_KNOWN);
      item.lastCheckAt = now;
      item.lastFound = 0;
      item.lastError = '';
      res.baselineOnly = true;
      res.message = '首次拉取基线，未入队';
      return res;
    }
    res.newCount = fresh.length;
    res.newSongs = fresh.slice(0, 30).map((s) => ({ id: s.id, name: s.name || '', artist: s.artistText || '' }));
    if (fresh.length) {
      item.lastNewAt = now;
      item.totalNew = (item.totalNew || 0) + fresh.length;
      const addIds = fresh.map((s) => String(s.id));
      item.knownIds = [...new Set([...(item.knownIds || []), ...addIds])].slice(-MAX_KNOWN);
      const auto = cfg.autoDownload !== false && item.autoDownload !== false;
      if (auto && deps.manager && typeof deps.manager.createTask === 'function') {
        const take = fresh.slice(0, Math.max(1, Number(cfg.maxNewPerRun) || MAX_NEW_PER_RUN));
        try {
          const taskId = deps.manager.createTask(take, `订阅追更：${item.name}（${take.length} 首）`, '', { quality: String(cfg.quality || '') });
          res.taskId = taskId;
          item.totalQueued = (item.totalQueued || 0) + take.length;
          logger.info(`订阅《${item.name}》发现 ${fresh.length} 首新歌，已建下载任务 ${taskId}（${take.length} 首）`);
        } catch (e) {
          res.error = `建下载任务失败：${e.message || e}`;
        }
      } else if (fresh.length) {
        logger.info(`订阅《${item.name}》发现 ${fresh.length} 首新歌（自动下载已关闭，只记录）`);
      }
    }
    item.lastCheckAt = now;
    item.lastFound = fresh.length;
    item.lastError = res.error || '';
  } catch (e) {
    res.error = e.message || String(e);
    item.lastCheckAt = now;
    item.lastError = res.error;
    logger.warn(`订阅检查失败 ${item.key}《${item.name}》：${res.error}`);
  }
  return res;
}

/**
 * 检查全部（或指定 key）的订阅。
 * @param {object} deps { netease, manager }
 * @param {{key?:string}} [opts]
 */
async function check(deps, opts = {}) {
  const data = loadAll();
  let targets = data.items;
  if (opts.key) {
    const one = find(opts.key);
    if (!one) return { ok: false, error: '订阅不存在', code: 'ENOENT' };
    targets = [one];
  }
  const results = [];
  for (const it of targets) {
    // 顺序检查：避免并发打爆网易接口（风控）
    // eslint-disable-next-line no-await-in-loop
    const r = await checkOne(deps, it);
    results.push(r);
  }
  if (targets.length) persist();
  const newTotal = results.reduce((n, r) => n + (r.newCount || 0), 0);
  return { ok: true, checked: results.length, newTotal, results, at: Date.now() };
}

/** 从备份导入订阅（按 key 合并，已存在的跳过）；返回新增数量 */
function importItems(items) {
  const data = loadAll();
  const have = new Set(data.items.map((it) => it.key));
  let added = 0;
  for (const raw of Array.isArray(items) ? items : []) {
    if (!raw || !raw.key || !raw.targetId) continue;
    if (have.has(String(raw.key))) continue;
    const type = raw.type === 'artist' ? 'artist' : 'playlist';
    const item = {
      key: String(raw.key), type, targetId: String(raw.targetId), name: String(raw.name || raw.key), cover: String(raw.cover || ''),
      autoDownload: raw.autoDownload !== false,
      knownIds: (Array.isArray(raw.knownIds) ? raw.knownIds : []).map(String).slice(-MAX_KNOWN),
      addedAt: Number(raw.addedAt) || Date.now(), lastCheckAt: Number(raw.lastCheckAt) || 0,
      lastNewAt: Number(raw.lastNewAt) || 0, lastFound: Number(raw.lastFound) || 0,
      lastError: String(raw.lastError || ''), totalNew: Number(raw.totalNew) || 0, totalQueued: Number(raw.totalQueued) || 0,
    };
    data.items.push(item);
    have.add(item.key);
    added++;
  }
  if (added) persist();
  return added;
}

function stats() {
  const items = loadAll().items;
  return { count: items.length, playlists: items.filter((i) => i.type === 'playlist').length, artists: items.filter((i) => i.type === 'artist').length, totalNew: items.reduce((n, i) => n + (i.totalNew || 0), 0), totalQueued: items.reduce((n, i) => n + (i.totalQueued || 0), 0) };
}

module.exports = { list, find, add, remove, check, checkOne, importItems, stats, fetchSongs, FILE, _reset: () => { cache = null; } };
