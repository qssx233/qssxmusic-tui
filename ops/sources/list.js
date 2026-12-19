'use strict';
/** ops/sources/list —— 多音源列表（跨平台 provider + 自研源）与默认回退顺序 */
module.exports = {
  name: 'sources.list',
  domain: 'sources',
  title: '音源列表',
  desc: '返回跨平台音源列表与默认回退顺序',
  cli: 'status',
  params: {},
  run(ctx) {
    const builtin = ctx.multisource.sources();
    const self = ['24bit', 'rezenonance', 'gdstudio', 'lxsource'];
    const all = Array.from(new Set([...builtin, ...self]));
    return { ok: true, data: { sources: all, fallbackOrder: ctx.multisource.DEFAULT_SOURCES } };
  },
};
