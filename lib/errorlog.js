/**
 * 下载错误日志（data/errorlog.json）
 * 持久化记录每次「歌曲下载失败」的明细，供「错误日志」页面查看与重下。
 *
 * 与 library.json 的区别：library 记「已成功下载」，这里记「下载失败的歌」。
 * 追加式写入，不清除（除非用户主动删除），重下成功后自动移除对应记录。
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');

const DATA_DIR = path.join(config.ROOT, 'data');
const FILE = path.join(DATA_DIR, 'errorlog.json');
const MAX_ITEMS = 2000;

let cache = null;

function loadAll() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
    cache = raw && Array.isArray(raw.items) ? raw : { items: [] };
  } catch (e) {
    cache = { items: [] };
  }
  return cache;
}

// 落盘策略：800ms 防抖合并 + 原子写（tmp → rename）。
// 以前每 add/remove 一次就同步整份重写 errorlog.json（最多 2000 条），批量失败时 O(n²) 卡事件循环，
// 且写一半崩溃会留下半截 JSON；这里照 store.js 的做法改成防抖 + 原子替换。
const FLUSH_MS = 800;
let dirty = false;
let flushTimer = null;

function writeNow() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf-8');
  try {
    fs.renameSync(tmp, FILE);
  } catch (e) {
    // Windows 偶发 EPERM（文件被索引器占用）：退化为直接覆盖并清掉临时文件
    fs.copyFileSync(tmp, FILE);
    try { fs.unlinkSync(tmp); } catch (e2) { /* 忽略 */ }
  }
}

function flush() {
  if (!dirty) return;
  dirty = false;
  try {
    writeNow();
  } catch (e) {
    dirty = true; // 下次再试
    console.warn('[errorlog] 写入失败:', e.message);
  }
}

function persist() {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, FLUSH_MS);
  if (flushTimer.unref) flushTimer.unref();
}

// 进程退出前补最后一次写（同步写，允许在 exit 里做）
process.once('exit', () => { try { flush(); } catch (e) { /* 忽略 */ } });

function list() {
  return loadAll().items.slice();
}

function find(id) {
  return loadAll().items.find((it) => String(it.id) === String(id)) || null;
}

/**
 * 记录一条失败。record: { id, name, artist, album, error, source, duration }
 * 同一首歌多次失败会覆盖旧记录（保留最新一次），并把时间更新到最新。
 */
function add(record) {
  if (!record || !record.id) return null;
  const items = loadAll().items;
  const idx = items.findIndex((it) => String(it.id) === String(record.id));
  const entry = {
    id: String(record.id),
    name: record.name || '',
    artist: record.artist || '',
    album: record.album || '',
    error: record.error || '',
    source: record.source || '',
    duration: record.duration || 0,
    count: idx >= 0 ? (items[idx].count || 1) + 1 : 1, // 累计失败次数
    at: Date.now(),
  };
  if (idx >= 0) items.splice(idx, 1);
  items.unshift(entry);
  if (items.length > MAX_ITEMS) items.length = MAX_ITEMS;
  persist();
  return entry;
}

/** 移除单条（重下成功/用户删除） */
function remove(id) {
  const items = loadAll().items;
  const idx = items.findIndex((it) => String(it.id) === String(id));
  if (idx < 0) return false;
  items.splice(idx, 1);
  persist();
  return true;
}

/** 批量移除 */
function removeMany(ids) {
  const set = new Set((ids || []).map((x) => String(x)));
  const items = loadAll().items;
  const before = items.length;
  cache = { items: items.filter((it) => !set.has(String(it.id))) };
  persist();
  return before - cache.items.length;
}

/** 清空全部 */
function clear() {
  cache = { items: [] };
  persist();
}

function stats() {
  const items = loadAll().items;
  return { count: items.length };
}

module.exports = { add, list, find, remove, removeMany, clear, stats, flush };
