'use strict';
/**
 * 下载任务持久化（F2）：把任务队列快照写到 data/tasks/<id>.json。
 *
 * 目标：进程退出/崩溃后不丢批量任务。任务状态在 create / progress / finish / cancel 时落盘，
 * 启动时把仍标记为 running 的任务改成 interrupted，等待用户显式「继续」（不自动重跑，
 * 免得刚启动就抢占带宽或重试一个用户已经不想下的队列）。
 *
 * 这里只负责「存/取/修状态」，不碰下载逻辑；序列化格式由 lib/downloader.js 的
 * serializeTask() 决定，避免把 AbortController / EventEmitter 之类的运行时对象写进 JSON。
 */
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./config');

const TASKS_DIR = path.join(DATA_DIR, 'tasks');
const timers = new Map();   // id -> { timer, record }
const DEBOUNCE_MS = 500;

function ensureDir() {
  if (!fs.existsSync(TASKS_DIR)) fs.mkdirSync(TASKS_DIR, { recursive: true });
  return TASKS_DIR;
}

function fileOf(id) {
  const safe = String(id || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!safe) return '';
  return path.join(ensureDir(), `${safe}.json`);
}

function save(record) {
  const file = fileOf(record && record.id);
  if (!file) return false;
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* 忽略 */ }
    return false;
  }
}

/** 进度事件很密，合并成 500ms 一次写盘；flush() 保证退出/结束时落盘 */
function saveDebounced(record) {
  const id = record && record.id;
  if (!id) return;
  const prev = timers.get(id);
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => { timers.delete(id); save(record); }, DEBOUNCE_MS);
  if (timer.unref) timer.unref();
  timers.set(id, { timer, record });
}

/** 退出/任务结束时把还没到点的快照立即写下去 */
function flush() {
  for (const [id, pending] of timers) {
    clearTimeout(pending.timer);
    save(pending.record);
    timers.delete(id);
  }
}

function load(id) {
  const file = fileOf(id);
  if (!file || !fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function loadAll() {
  ensureDir();
  const out = [];
  for (const name of fs.readdirSync(TASKS_DIR)) {
    if (!/^[A-Za-z0-9_-]+\.json$/.test(name)) continue;
    try { out.push(JSON.parse(fs.readFileSync(path.join(TASKS_DIR, name), 'utf8'))); } catch (e) { /* 坏快照跳过 */ }
  }
  return out.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
}

/** 启动时把「上次没跑完」的任务标为 interrupted */
function markInterruptedOnStartup() {
  let n = 0;
  for (const rec of loadAll()) {
    if (rec.status !== 'running') continue;
    rec.status = 'interrupted';
    rec.interruptedAt = Date.now();
    save(rec);
    n++;
  }
  return n;
}

function remove(id) {
  const file = fileOf(id);
  if (!file) return false;
  try { fs.unlinkSync(file); return true; } catch (e) { return false; }
}

module.exports = {
  TASKS_DIR, save, saveDebounced, flush, load, loadAll, markInterruptedOnStartup, remove,
};
