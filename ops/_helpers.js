'use strict';
/**
 * ops 定义的小工具（ops/_helpers.js）
 *
 * 新增域时不必每次手写一遍 name/domain/params 骨架：
 *   const { define, s, n, b, arr, obj } = require('../_helpers');
 *   module.exports = [define('lyric.get', 'lyric', '查看歌词', { id: s('歌曲 id') }, async (ctx, p) => ...)];
 *
 * 这些 helper 只生成「描述对象」，不碰 registry；registry 仍是唯一的校验/执行入口。
 */
function s(desc, extra = {}) { return { type: 'string', desc, ...extra }; }
function n(desc, extra = {}) { return { type: 'number', desc, ...extra }; }
function b(desc, extra = {}) { return { type: 'boolean', desc, ...extra }; }
function arr(desc, extra = {}) { return { type: 'array', desc, ...extra }; }
function obj(desc, extra = {}) { return { type: 'object', desc, ...extra }; }

function define(name, domain, title, params, run, extra = {}) {
  return {
    name,
    domain,
    title,
    desc: extra.desc || '',
    cli: extra.cli || null,
    params: params || {},
    run,
  };
}

/** 音乐库按 rel / lrcRel 找记录（与 server.js 旧 findLibItem 同口径） */
function findLibItem(ctx, rel) {
  if (!rel) return null;
  const key = String(rel);
  return ctx.store.list().find((it) => it.rel === key || it.lrcRel === key) || null;
}

/** 歌词绝对路径（与 server.js 旧 lrcAbsOf 同口径） */
function lrcAbsOf(ctx, item) {
  const lrcRel = item.lrcRel || String(item.rel || '').replace(/\.[^.]+$/, '.lrc');
  return { lrcRel, abs: ctx.store.absOf(lrcRel) };
}

/** 从 id / 歌曲对象混合数组里取出完整歌曲对象（复用最近解析结果） */
function toSongObjects(ctx, raw) {
  const arrRaw = Array.isArray(raw) ? raw : [raw];
  const resolved = (typeof ctx.getLastResolved === 'function' ? ctx.getLastResolved() : null) || { songs: [] };
  const map = new Map((resolved.songs || []).map((x) => [String(x.id), x]));
  return arrRaw.filter((x) => x !== null && x !== undefined).map((x) => {
    if (x && typeof x === 'object' && x.id !== undefined) return map.get(String(x.id)) || x;
    return map.get(String(x)) || null;
  }).filter(Boolean);
}

module.exports = { s, n, b, arr, obj, define, findLibItem, lrcAbsOf, toSongObjects };
