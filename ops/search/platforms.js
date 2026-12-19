'use strict';
/** ops/search/platforms —— 多平台搜索：平台列表 + 跨平台搜索（QQ/酷狗/酷我/咪咕/网易） */

const list = {
  name: 'search.platforms',
  domain: 'search',
  title: '搜索平台列表',
  desc: '返回可用搜索平台与健康状态',
  params: {},
  run(ctx) {
    return { ok: true, data: { sources: ctx.platforms.list() } };
  },
};

const search = {
  name: 'search.platform',
  domain: 'search',
  title: '跨平台搜索',
  desc: '按平台搜索歌曲；结果记入最近解析结果供下载用',
  cli: 'platform',
  params: {
    source: { type: 'string', default: 'netease', desc: '平台 id（qq/kugou/kuwo/migu/netease）' },
    q: { type: 'string', default: '', desc: '关键词' },
    limit: { type: 'number', default: 40, desc: '每页条数' },
    page: { type: 'number', default: 1, desc: '页码' },
    force: { type: 'boolean', default: false, desc: '跳过缓存强制刷新' },
  },
  async run(ctx, p) {
    const source = String(p.source || 'netease').toLowerCase();
    const q = String(p.q || '').trim();
    const limit = Number(p.limit) || 40;
    const page = Number(p.page) || 1;
    const force = !!p.force;
    if (!q) return { ok: false, error: '请输入关键词', data: { source }, sources: ctx.platforms.list() };
    try {
      const data = await ctx.platforms.search(source, q, { limit, page, force });
      ctx.setLastResolved({ key: `platform:${source}:${q}:${page}`, songs: data.items });
      return { ok: true, data, sources: ctx.platforms.list() };
    } catch (e) {
      return {
        ok: false,
        error: (e && e.message) || '搜索失败',
        unavailable: !!(e && e.unavailable),
        data: { source },
        sources: ctx.platforms.list(),
      };
    }
  },
};

module.exports = [list, search];
