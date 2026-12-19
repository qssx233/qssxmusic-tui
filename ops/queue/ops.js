'use strict';
/** ops/queue/* —— CLI 播放队列（WebUI 与 TUI 共用同一套编排） */
const { define, s, n, b, arr, obj } = require('../_helpers');

const snapshot = define('queue.snapshot', 'queue', '队列快照', {}, (ctx) => ctx.queue.snapshot(), { cli: 'queue' });
const list = define('queue.list', 'queue', '队列列表', {}, (ctx) => ctx.queue.list(), { cli: 'queue' });
const now = define('queue.now', 'queue', '当前播放', {}, (ctx) => ctx.queue.now(), { cli: 'now' });
const timeInfo = define('queue.timeInfo', 'queue', '队列时间统计', {
  positionMs: n('当前播放位置（毫秒）', { default: 0 }),
}, (ctx, p) => ctx.queue.timeInfo(p.positionMs));
const add = define('queue.add', 'queue', '加入队列', {
  songs: arr('歌曲对象数组', { required: true, minItems: 1 }),
  at: s('加入位置：end / next / 数字', { default: 'end' }),
  dedupe: b('去重', { default: true }),
}, (ctx, p) => {
  const at = /^\d+$/.test(String(p.at)) ? Number(p.at) : p.at;
  return ctx.queue.add(p.songs, { at, dedupe: p.dedupe });
}, { cli: 'queue' });
const clear = define('queue.clear', 'queue', '清空队列', {
  stop: b('同时停止播放', { default: false }),
}, (ctx, p) => ctx.queue.clear({ stop: p.stop }), { cli: 'queue' });
const removeAt = define('queue.removeAt', 'queue', '按位置移除', {
  index: n('0 基位置', { required: true, min: 0 }),
}, (ctx, p) => ctx.queue.removeAt(p.index), { cli: 'queue' });
const remove = define('queue.remove', 'queue', '按 uid 移除', {
  uid: s('歌曲 uid', { required: true }),
}, (ctx, p) => ctx.queue.remove(p.uid), { cli: 'queue' });
const play = define('queue.play', 'queue', '播放队列第 N 首', {
  index: n('0 基位置', { required: true, min: 0 }),
}, async (ctx, p) => ctx.queue.play(p.index), { cli: 'play' });
const focus = define('queue.focus', 'queue', '只移动当前指针', {
  index: n('0 基位置', { required: true, min: 0 }),
}, (ctx, p) => ctx.queue.focus(p.index), { cli: 'queue' });
const next = define('queue.next', 'queue', '下一首', {
  opts: obj('附加选项', { default: {} }),
}, (ctx, p) => ctx.queue.next(p.opts), { cli: 'next' });
const prev = define('queue.prev', 'queue', '上一首', {
  opts: obj('附加选项', { default: {} }),
}, (ctx, p) => ctx.queue.prev(p.opts), { cli: 'prev' });
const setMode = define('queue.setMode', 'queue', '播放模式', {
  mode: s('sequence / reverse / shuffle（也认中文）', { required: true }),
}, (ctx, p) => ctx.queue.setMode(p.mode), { cli: 'qmode' });
const setLoop = define('queue.setLoop', 'queue', '列表循环', {
  value: b('开关', { required: true }),
}, (ctx, p) => { ctx.queue.setLoop(p.value); return { ok: true, data: null }; }, { cli: 'loop' });
const setAutoNext = define('queue.setAutoNext', 'queue', '自动下一首', {
  value: b('开关', { required: true }),
}, (ctx, p) => { ctx.queue.setAutoNext(p.value); return { ok: true, data: null }; });
const flush = define('queue.flush', 'queue', '立即写盘', {}, (ctx) => { ctx.queue.flush(); return { ok: true, data: null }; });

module.exports = [snapshot, list, now, timeInfo, add, clear, removeAt, remove, play, focus, next, prev, setMode, setLoop, setAutoNext, flush];
