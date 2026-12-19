'use strict';
/** ops/netease/album + playlist —— 专辑/歌单详情（顺带记入最近解析结果） */

const album = {
  name: 'netease.album',
  domain: 'netease',
  title: '专辑详情',
  desc: '按专辑 id 取详情与曲目，记入最近解析结果',
  cli: 'album',
  params: { id: { type: 'string', default: '', desc: '专辑 id' } },
  async run(ctx, p) {
    const id = String(p.id || '').trim();
    if (!id) return { ok: false, error: '缺少专辑 id' };
    const data = await ctx.netease.album(id);
    ctx.setLastResolved({ key: `album:${id}`, songs: data.songs });
    return { ok: true, data };
  },
};

const playlist = {
  name: 'netease.playlist',
  domain: 'netease',
  title: '歌单详情',
  desc: '按歌单 id 取详情与曲目，记入最近解析结果',
  cli: 'playlist',
  params: { id: { type: 'string', default: '', desc: '歌单 id' } },
  async run(ctx, p) {
    const id = String(p.id || '').trim();
    if (!id) return { ok: false, error: '缺少歌单 id' };
    const data = await ctx.netease.playlist(id);
    ctx.setLastResolved({ key: `playlist:${id}`, songs: data.songs });
    return { ok: true, data };
  },
};

module.exports = [album, playlist];
