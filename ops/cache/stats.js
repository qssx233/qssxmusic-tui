'use strict';
/** ops/cache/* —— 内存 API 缓存统计与清空（search/detail/lyric/url 四域） */

const stats = {
  name: 'cache.stats',
  domain: 'cache',
  title: '缓存统计',
  desc: '返回 search/detail/lyric/url 分域缓存的命中率/条目数/上限/TTL',
  cli: 'cache',
  params: {},
  run(ctx) {
    return { ok: true, data: { cache: ctx.cache.allStats() } };
  },
};

const clear = {
  name: 'cache.clear',
  domain: 'cache',
  title: '清空缓存',
  desc: '清空全部内存缓存（TTLCache 代际号递增，在途旧请求不再写回）',
  params: {},
  run(ctx) {
    ctx.cache.clearAll();
    return { ok: true, data: { cache: ctx.cache.allStats() } };
  },
};

module.exports = [stats, clear];
