'use strict';
/**
 * ops/netease/resolve —— 通过链接/类型直接解析（专辑 / 歌单 / 单曲 / 歌手）
 * URL 提取规则与旧 POST /api/resolve 保持一致；结果记入最近解析结果供批量下载。
 */
module.exports = {
  name: 'netease.resolve',
  domain: 'netease',
  title: '解析链接/ID',
  desc: '从网易云链接或纯 id 解析专辑/歌单/单曲/歌手，返回 type 与 data',
  cli: 'url',
  params: {
    url: { type: 'string', default: '', desc: '链接或数字 id' },
    type: { type: 'string', default: '', desc: '显式指定类型（album/playlist/song/artist）' },
  },
  async run(ctx, p) {
    const { netease } = ctx;
    let url = String(p.url || '').trim();
    let type = p.type || '';
    if (!url && !type) return { ok: false, error: '请提供链接或类型' };
    let id = null;
    let resolvedType = type || null;
    const mAlbum = url.match(/\/album\/?\?id=(\d+)/) || url.match(/\/album\/(\d+)/);
    const mPlaylist = url.match(/\/playlist\/?\?id=(\d+)/) || url.match(/\/playlist\/(\d+)/);
    const mSong = url.match(/\/song\/?\?id=(\d+)/) || url.match(/\/song\/(\d+)/);
    // 歌手主页：music.163.com/artist?id=2116 或 #/artist?id=2116
    const mArtist = url.match(/\/artist\/?\?id=(\d+)/) || url.match(/\/artist\/(\d+)/);
    // 榜单：/discover/toplist?id=19723756 或 /toplist?id=…，本质是歌单
    const mToplist = url.match(/\/(?:discover\/)?toplist\/?\?id=(\d+)/);
    if (mAlbum) { id = mAlbum[1]; resolvedType = 'album'; }
    else if (mPlaylist) { id = mPlaylist[1]; resolvedType = 'playlist'; }
    else if (mToplist) { id = mToplist[1]; resolvedType = 'playlist'; }
    else if (mSong) { id = mSong[1]; resolvedType = 'song'; }
    else if (mArtist) { id = mArtist[1]; resolvedType = 'artist'; }
    else if (/^\d+$/.test(url)) { id = url; resolvedType = resolvedType || 'song'; }
    if (!id) {
      // 有些调用只传 id 到 type 里（兼容旧行为：url 为空但 type 有值）
      if (!url && /^\d+$/.test(String(type))) { id = String(type); resolvedType = 'song'; }
      else return { ok: false, error: '无法从链接解析出 ID' };
    }

    let data;
    if (resolvedType === 'album') data = await netease.album(id);
    else if (resolvedType === 'playlist') data = await netease.playlist(id);
    else if (resolvedType === 'artist') {
      const [top, info] = await Promise.all([
        netease.artistTopSongs(id, 50).catch(() => ({ songs: [] })),
        netease.artistAlbums(id, 1, 0).catch(() => ({ artist: { id: Number(id), name: '' } })),
      ]);
      if (!top.songs.length) return { ok: false, error: '该歌手没有可解析的歌曲' };
      data = { artist: info.artist, songs: top.songs };
    } else data = { songs: await netease.songDetail(id) };

    ctx.setLastResolved({ key: `resolve:${resolvedType}:${id}`, songs: data.songs || [] });
    return { ok: true, type: resolvedType, data };
  },
};
