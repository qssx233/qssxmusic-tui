'use strict';
/** ops/audio-cache/* —— 试听磁盘缓存（CLI / WebUI 共用） */
const { define, s, n, obj } = require('../_helpers');

module.exports = [
  define('audioCache.stats', 'audioCache', '缓存统计', {}, (ctx) => ({ ok: true, data: ctx.audioCache.stats() })),
  define('audioCache.clear', 'audioCache', '清空缓存', {}, (ctx) => ({ ok: true, data: ctx.audioCache.clear() })),
  define('audioCache.prune', 'audioCache', '按容量淘汰', {
    opts: obj('淘汰选项（maxMB 等）', { default: {} }),
  }, (ctx, p) => ({ ok: true, data: ctx.audioCache.prune(p.opts) })),
  define('audioCache.remove', 'audioCache', '移除单曲缓存', {
    song: obj('歌曲对象', { required: true }),
  }, (ctx, p) => ({ ok: true, data: ctx.audioCache.remove(p.song) })),
  define('audioCache.lookup', 'audioCache', '查缓存文件', {
    song: obj('歌曲对象', { required: true }),
    level: s('音质'),
  }, (ctx, p) => ({ ok: true, data: ctx.audioCache.lookup(p.song, p.level) })),
  define('audioCache.settings', 'audioCache', '缓存设置', {}, (ctx) => ({ ok: true, data: ctx.audioCache.settings() })),
];
