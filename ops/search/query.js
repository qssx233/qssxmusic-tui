'use strict';
/** ops/search/query —— 网易云搜索 + 记入最近解析结果（供 /api/download 用 id 反查） */
module.exports = {
  name: 'search.query',
  domain: 'search',
  title: '网易云搜索',
  desc: '按关键词搜索歌曲/专辑/歌单/歌手，结果记入最近解析结果',
  cli: 'search',
  params: {
    q: { type: 'string', default: '', desc: '关键词' },
    type: { type: 'number', default: 1, desc: '1 单曲 / 10 专辑 / 1000 歌单 / 100 歌手' },
    limit: { type: 'number', default: 30, desc: '条数' },
    offset: { type: 'number', default: 0, desc: '偏移' },
  },
  async run(ctx, p) {
    const q = String(p.q || '').trim();
    if (!q) return { ok: false, error: '请输入关键词' };
    const data = await ctx.netease.search(q, Number(p.type) || 1, Number(p.limit) || 30, Number(p.offset) || 0);
    ctx.setLastResolved({ key: `search:${p.type || 1}:${q}:${p.offset || 0}`, songs: data.songs || [] });
    return { ok: true, data };
  },
};
