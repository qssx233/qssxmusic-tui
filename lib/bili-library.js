/**
 * B 站音乐下载库（data/bili-library.json）
 * 每首歌记录：B 站视频信息 + 落盘文件 + 当前元数据来源/字段，
 * 供「下载库 · 元数据」页面做自动匹配、指定元数据、批量修改。
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');

const DATA_DIR = path.join(config.ROOT, 'data');
const FILE = path.join(DATA_DIR, 'bili-library.json');
const MAX_ITEMS = 4000;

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

function persist() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(cache, null, 2), 'utf-8');
  } catch (e) {
    console.warn('[bili-library] 写入失败:', e.message);
  }
}

function list() {
  return loadAll().items.slice();
}

function find(id) {
  return loadAll().items.find((it) => String(it.id) === String(id)) || null;
}

function rootDir() {
  const cfg = config.load();
  const sub = (cfg.bilibili && cfg.bilibili.downloadSubdir) || 'B站';
  return path.join(cfg.downloadDir, sub);
}

function absOf(rel) {
  if (!rel) return null;
  const root = path.resolve(rootDir());
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return target;
}

function fileExists(rel) {
  const abs = absOf(rel);
  if (!abs) return false;
  try { return fs.statSync(abs).isFile(); } catch (e) { return false; }
}

function upsert(record) {
  if (!record || !record.id) return null;
  const items = loadAll().items;
  const idx = items.findIndex((it) => String(it.id) === String(record.id));
  const prev = idx >= 0 ? items[idx] : {};
  const entry = {
    ...prev,
    ...record,
    at: prev.at || Date.now(),
    updatedAt: Date.now(),
  };
  if (idx >= 0) items.splice(idx, 1, entry);
  else items.unshift(entry);
  if (items.length > MAX_ITEMS) items.length = MAX_ITEMS;
  persist();
  return entry;
}

function remove(id) {
  const items = loadAll().items;
  const idx = items.findIndex((it) => String(it.id) === String(id));
  if (idx < 0) return false;
  items.splice(idx, 1);
  persist();
  return true;
}

function stats(items) {
  const rows = items || list();
  return {
    count: rows.length,
    size: rows.reduce((n, it) => n + (it.size || 0), 0),
    matched: rows.filter((it) => it.meta && it.meta.source === 'netease').length,
    root: rootDir(),
  };
}

/** 对外返回：带上文件是否还在、绝对路径（方便前端判断 / 播放） */
function publicList() {
  return list().map((it) => ({
    ...it,
    exists: fileExists(it.fileRel),
    path: it.fileRel ? absOf(it.fileRel) : '',
  }));
}

module.exports = { list, find, upsert, remove, stats, publicList, absOf, fileExists, rootDir, FILE };
