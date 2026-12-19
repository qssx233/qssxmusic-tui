'use strict';
/** ops/library/extra —— 音乐库查找/统计/导入/重打标签（补足 CLI 直调的口子） */
const { define, s, obj } = require('../_helpers');

module.exports = [
  define('library.find', 'library', '按 id 查库', {
    id: s('歌曲 id', { required: true }),
  }, (ctx, p) => ({ ok: true, data: ctx.store.find(p.id) || null })),
  define('library.has', 'library', '是否已下载', {
    id: s('歌曲 id', { required: true }),
  }, (ctx, p) => ({ ok: true, data: ctx.store.has(p.id) })),
  define('library.stats', 'library', '音乐库统计', {}, (ctx) => ({ ok: true, data: ctx.store.stats() })),
  define('library.importFromDisk', 'library', '从下载目录补录', {}, (ctx) => {
    const r = ctx.store.importFromDisk();
    return { ok: true, data: r && r.ok === false ? { error: r.error } : r };
  }),
  define('library.relabel', 'library', '重新探测标签', {
    limit: { type: 'number', default: 30, desc: '最多探测多少首' },
  }, (ctx, p) => {
    ctx.downloader.relabelLibrary(p.limit);
    return { ok: true, data: null };
  }),
  define('library.upsert', 'library', '更新库记录', {
    item: obj('歌曲记录', { required: true }),
  }, (ctx, p) => { ctx.store.upsert(p.item); return { ok: true, data: p.item }; }),
];
