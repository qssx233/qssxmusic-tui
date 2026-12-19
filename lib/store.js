/**
 * 本地下载库（data/library.json）
 * 记录每首已成功下载的歌：songId、文件相对路径、来源、音质、时间。
 * 用途：
 *   1. 增量下载 —— 同一个歌单/专辑重复下载时只补新歌
 *   2. 音乐库页面 —— 可搜索、重下、删除
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');

const DATA_DIR = path.join(config.ROOT, 'data');
const FILE = path.join(DATA_DIR, 'library.json');
const MAX_ITEMS = 8000;

let cache = null;
// id → 条目 的索引：find/has 从 O(n) 降到 O(1)。
// 批量下载时每首歌要查好几次「是否已下载」，曲库上千条时这点差别很实在。
let idIndex = null;
let flushTimer = null;
let dirty = false;

function loadAll() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
    cache = raw && Array.isArray(raw.items) ? raw : { items: [] };
  } catch (e) {
    cache = { items: [] };
  }
  buildIndex();
  return cache;
}

function buildIndex() {
  idIndex = new Map();
  for (const it of (cache && cache.items) || []) {
    if (it && it.id != null) idIndex.set(String(it.id), it);
  }
}

/**
 * 立即落盘：先写 .tmp 再 rename（原子替换），
 * 避免进程中途退出时留下半个 JSON 把整个曲库读坏。
 */
function flush() {
  if (!dirty) return;
  dirty = false;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf-8');
    fs.renameSync(tmp, FILE);
  } catch (e) {
    console.warn('[store] 写入失败:', e.message);
    dirty = true;   // 下次再试
  }
}

/**
 * 延迟落盘（默认 800ms 合并一次）。
 * 原来每 next 一首歌就整份 JSON 序列化 + 同步写盘：曲库 3000 条时一次约 1MB，
 * 并发 6 任务时会把事件循环卡住，下载进度条肉眼可见地一顿一顿。
 */
function schedulePersist(delay = 800) {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, delay);
  if (flushTimer.unref) flushTimer.unref();
}

// 进程退出前补最后一次写（同步写，允许在 exit 里做）
process.once('exit', () => { try { flush(); } catch (e) { /* 忽略 */ } });

function list() {
  return loadAll().items.slice();
}

function find(id) {
  loadAll();
  return (idIndex && idIndex.get(String(id))) || null;
}

function absOf(rel) {
  if (!rel) return null;
  const root = path.resolve(config.load().downloadDir);
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return target;
}

/** 记录的文件是否还真实存在（被手动删掉则视为未下载） */
function fileExists(rel) {
  const abs = absOf(rel);
  if (!abs) return false;
  try { return fs.statSync(abs).isFile(); } catch (e) { return false; }
}

function has(id) {
  const it = find(id);
  if (!it) return false;
  if (!fileExists(it.rel)) {
    // 文件已被删除：清掉这条记录，让它可以重新下载
    remove(id);
    return false;
  }
  return true;
}

function upsert(record) {
  if (!record || !record.id) return null;
  const items = loadAll().items;
  const key = String(record.id);
  const prev = idIndex && idIndex.get(key);
  const idx = prev ? items.indexOf(prev) : -1;
  const entry = {
    id: record.id,
    name: record.name || '',
    artist: record.artist || '',
    album: record.album || '',
    rel: record.rel || '',
    lrcRel: record.lrcRel || '',
    // 动态封面（mp4/webm）相对路径：有封面时文件就和音频放在一起，换目录搬家也不会丢
    dynRel: record.dynRel || '',
    size: record.size || 0,
    source: record.source || '',
    quality: record.quality || '',
    duration: record.duration || 0,
    // 歌词来源（netease / qishui / ''），方便区分「汽水下的歌配的是汽水的词」
    lyricSource: record.lyricSource || '',
    suspect: !!record.suspect,
    warn: record.warn || '',
    at: Date.now(),
  };
  if (idx >= 0) items.splice(idx, 1);
  items.unshift(entry);
  if (items.length > MAX_ITEMS) {
    // 超出上限被挤掉的尾巴要从索引里一起删掉
    for (const dropped of items.splice(MAX_ITEMS)) {
      if (dropped && idIndex) idIndex.delete(String(dropped.id));
    }
  }
  if (idIndex) idIndex.set(key, entry);
  schedulePersist();
  return entry;
}

/**
 * 局部更新一条记录（不新建、不挪位置）。
 * 用于给已入库的歌补上 dynamic cover 之类的附加字段 —— 走 upsert 会把它当新条目
 * 挪到队首，还会把没传的字段清空。
 */
function patch(id, partial) {
  const it = idIndex && idIndex.get(String(id));
  if (!it) return null;
  const at = it.at;
  Object.assign(it, partial);
  it.at = at;
  schedulePersist();
  return it;
}

function remove(id) {
  const items = loadAll().items;
  const key = String(id);
  const prev = idIndex && idIndex.get(key);
  const idx = prev ? items.indexOf(prev) : -1;
  if (idx < 0) return false;
  items.splice(idx, 1);
  if (idIndex) idIndex.delete(key);
  schedulePersist();
  return true;
}

function stats(items) {
  const list = items || loadAll().items;
  const totalSize = list.reduce((n, it) => n + (it.size || 0), 0);
  const artists = new Set(list.map((it) => it.artist).filter(Boolean));
  return { count: list.length, size: totalSize, artists: artists.size };
}

/**
 * 把 output 目录里已存在、但库里没有记录的音频文件补录进来（兼容加入“音乐库”功能之前下载的老文件）。
 * 这类记录 id 形如 file:<相对路径>，不能“重新下载”，只能下载到手机或删除。
 */
function importFromDisk() {
  const cfg = config.load();
  const root = path.resolve(cfg.downloadDir);
  if (!fs.existsSync(root)) return 0;
  const items = loadAll().items;
  const known = new Set(items.map((it) => it.rel));
  const audioRe = /\.(mp3|flac|m4a|wav|ogg|aac)$/i;
  const found = [];

  const walk = (dir, prefix) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) { walk(full, rel); continue; }
      if (!audioRe.test(ent.name) || known.has(rel)) continue;
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      const base = ent.name.replace(audioRe, '');
      const parts = base.split(' - ');
      const artist = parts.length > 1 ? parts[0].trim() : '';
      const name = parts.length > 1 ? parts.slice(1).join(' - ').trim() : base;
      const album = rel.includes('/') ? rel.split('/').slice(0, -1).join('/') : '';
      found.push({
        id: `file:${rel}`, name, artist, album, rel,
        lrcRel: '', size: st.size, source: '本地', quality: '',
        duration: 0, suspect: false, warn: '', external: true, at: st.mtimeMs,
      });
    }
  };
  walk(root, '');
  if (!found.length) return 0;
  found.sort((a, b) => b.at - a.at);
  items.push(...found);
  items.sort((a, b) => (b.at || 0) - (a.at || 0));
  // 补录是启动时的一次性批量操作：重建索引后立即落盘，别等 800ms 防抖
  buildIndex();
  dirty = true;
  flush();
  return found.length;
}

module.exports = { list, find, has, upsert, patch, remove, stats, fileExists, absOf, importFromDisk, flush, FILE };
