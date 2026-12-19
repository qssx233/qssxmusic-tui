'use strict';
/** ops/netease/extra —— 登录状态与歌手/账号相关详情（供 CLI、WebUI 与程序化入口共用） */
const { define, s, n } = require('../_helpers');

module.exports = [
  define('netease.loginStatus', 'netease', '网易云登录状态', {}, (ctx) => ctx.netease.loginStatus()),
  define('netease.songDetail', 'netease', '歌曲详情', {
    ids: { type: 'array', required: true, minItems: 1, desc: '歌曲 id 数组' },
  }, (ctx, p) => ctx.netease.songDetail(p.ids), { desc: '按 200 一批查详情，始终返回数组' }),
  define('netease.artistTop', 'netease', '歌手热门歌曲', {
    id: s('歌手 id', { required: true }), limit: n('条数', { default: 30 }),
  }, async (ctx, p) => {
    const data = await ctx.netease.artistTopSongs(p.id, p.limit);
    ctx.setLastResolved({ key: `artist:${p.id}:top`, songs: data.songs });
    return data;
  }, { cli: 'artist' }),
  define('netease.artistAlbums', 'netease', '歌手专辑', {
    id: s('歌手 id', { required: true }), limit: n('条数'), offset: n('偏移', { default: 0 }),
  }, (ctx, p) => ctx.netease.artistAlbums(p.id, p.limit, p.offset), { cli: 'artist' }),
  define('netease.artistAll', 'netease', '歌手全部歌曲', {
    id: s('歌手 id', { required: true }), max: n('上限', { default: 300 }),
  }, async (ctx, p) => {
    const data = await ctx.netease.artistSongs(p.id, p.max);
    ctx.setLastResolved({ key: `artist:${p.id}:all`, songs: data.songs });
    return data;
  }, { cli: 'artist' }),
  define('netease.userPlaylists', 'netease', '用户歌单', {
    uid: s('用户 uid'), limit: n('条数'),
  }, (ctx, p) => ctx.netease.userPlaylists(p.uid, p.limit)),
  define('netease.likedSongs', 'netease', '我喜欢的音乐', {
    uid: s('用户 uid'),
  }, (ctx, p) => ctx.netease.likedSongs(p.uid)),
  define('netease.dailySongs', 'netease', '每日推荐', {}, (ctx) => ctx.netease.dailySongs()),
  define('netease.currentUid', 'netease', '当前登录 uid', {}, async (ctx) => {
    const st = await ctx.netease.loginStatus();
    if (!st.loggedIn || !st.userId) {
      throw new Error('需要先登录网易云：网页右上角扫码登录，或 /config set cookie=<完整 cookie>');
    }
    return st.userId;
  }),
  define('netease.myPlaylists', 'netease', '我的歌单', {
    uid: s('用户 uid（留空取当前登录账号）'),
  }, async (ctx, p) => {
    const uid = p.uid || await ctx.ops.run('netease.currentUid');
    if (!uid.ok) throw new Error(uid.error);
    return ctx.netease.userPlaylists(uid.data);
  }),
];
