'use strict';
/**
 * Deezer 搜索 provider（F5 长尾音源）
 *
 * 公开 API，无需 key：https://api.deezer.com/search?q=...&index=&limit=
 * 这里只提供「搜索元数据」；Deezer 的直链受地域/版权限制，下载仍走本项目既有的
 * 跨平台换源链（按 歌名 - 歌手 去 UNM/GD Studio 等源找可下音频），不直接下 Deezer 流。
 */
const { fetchJson, cleanText, toMs } = require('./_http');

async function search(keyword, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 60);
  const page = Math.max(Number(opts.page) || 1, 1);
  const index = (page - 1) * limit;
  const url = 'https://api.deezer.com/search?q=' + encodeURIComponent(keyword)
    + `&index=${index}&limit=${limit}&output=json`;
  const { json } = await fetchJson(url, { timeout: Number(opts.timeout) || 9000 });
  if (!json || !Array.isArray(json.data)) throw new Error('Deezer 返回结构异常');
  const items = json.data.map((s) => {
    const id = s.id;
    const name = cleanText(s.title);
    if (!id || !name) return null;
    const artists = [cleanText(s.artist && s.artist.name)].filter(Boolean);
    return {
      id: `deezer:${id}`,
      platform: 'deezer', platformName: 'Deezer',
      name,
      artists,
      artistText: artists.join(' / '),
      albumName: cleanText(s.album && s.album.name),
      albumId: s.album && s.album.id ? `deezer:${s.album.id}` : '',
      duration: toMs(s.duration),
      cover: (s.album && (s.album.cover_medium || s.album.cover)) || '',
      // 原样保留，给后续的「按歌名换源」和人工核对用
      _raw: { link: s.link || '', preview: s.preview || '', explicit: !!s.explicit },
      _platform: 'deezer', _platformName: 'Deezer', _platformId: String(id),
      _searchOnly: true,
    };
  }).filter(Boolean);
  return { items, total: Number(json.total) || items.length, hasMore: index + items.length < Number(json.total || 0) };
}

module.exports = { id: 'deezer', name: 'Deezer', search, experimental: true, searchOnly: true };
