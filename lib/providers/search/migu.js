'use strict';
/**
 * 咪咕音乐搜索（experimental）
 *
 * 现状（2026-12 实测）：咪咕把站内搜索接口关掉/换了，老的 m.music.migu.cn
 * remoting/scr_search_tag、music.migu.cn/v3/api/search/* 现在一律返回 H5 外壳
 * 页面（text/html），不再是 JSON；app.c.migu.cn 网关在部分网络下直接 DNS/连接失败。
 *
 * 所以这里做成「多端点探测」：谁哪天先恢复 JSON 就用谁，全都不通时抛出可读原因，
 * 由上层 platforms.js 把它标记成「不可用」并在界面上说明，不影响其它平台。
 * 换源链路里的 migu（UNM provider）仍然照常工作，只是「搜索」这一步用不了。
 */
const { fetchText, cleanText, toMs, DESKTOP_UA, MOBILE_UA } = require('./_http');

const ENDPOINTS = [
  {
    name: 'h5-scr',
    build: (kw, limit, page) =>
      `https://m.music.migu.cn/migu/remoting/scr_search_tag` +
      `?keyword=${encodeURIComponent(kw)}&type=2&rows=${limit}&pgc=${page}`,
    headers: { Referer: 'https://m.music.migu.cn/', 'User-Agent': MOBILE_UA, Accept: 'application/json' },
    // { musics: [{ id, name, singerName, albumName, duration, mp3, cover }] }
    pick: (json) => ({ list: json.musics || json.data || [], total: json.totalCount || 0 }),
  },
  {
    name: 'app-gateway',
    build: (kw, limit, page) =>
      `https://app.c.migu.cn/c/strategy/search/v1.0/getSearchResult` +
      `?keyword=${encodeURIComponent(kw)}&pageNo=${page}&pageSize=${limit}&type=1`,
    headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' },
    pick: (json) => {
      const d = json.data || json;
      return { list: d.musics || d.list || d.songs || [], total: d.total || d.totalCount || 0 };
    },
  },
  {
    name: 'web-v3',
    build: (kw, limit, page) =>
      `https://music.migu.cn/v3/api/search/songs` +
      `?keyword=${encodeURIComponent(kw)}&pageNo=${page}&pageSize=${limit}`,
    headers: { 'User-Agent': DESKTOP_UA, Referer: 'https://music.migu.cn/', Accept: 'application/json' },
    pick: (json) => {
      const d = json.data || json;
      return { list: d.list || d.songs || d.musics || [], total: d.total || d.totalCount || 0 };
    },
  },
];

function mapSong(s) {
  const id = s.id || s.copyrightId || s.songId || s.contentId || '';
  const name = cleanText(s.name || s.songName || s.title || '');
  if (!id || !name) return null;
  const singers = String(cleanText(s.singerName || s.singers || s.artist || ''))
    .split(/[、,/&]\s*/)
    .map((x) => x.trim())
    .filter(Boolean);
  return {
    id: `migu:${id}`,
    platform: 'migu',
    platformName: '咪咕',
    name,
    artists: singers,
    artistText: singers.join(' / '),
    albumName: cleanText(s.albumName || s.album || ''),
    albumId: s.albumId || null,
    duration: toMs(s.duration || s.length),
    cover: s.cover || s.img || s.picUrl || s.albumPic || '',
    _raw: { fee: Number(s.pay || s.fee || 0) > 0 ? 1 : 0 },
    _platform: 'migu',
    _platformName: '咪咕',
    _platformId: String(id),
  };
}

async function search(keyword, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 60);
  const page = Math.max(Number(opts.page) || 1, 1);
  const errors = [];

  for (const ep of ENDPOINTS) {
    let r;
    try {
      r = await fetchText(ep.build(keyword, limit, page), { headers: ep.headers, timeout: opts.timeout || 8000 });
    } catch (e) {
      errors.push(`${ep.name}: ${e.message}`);
      continue;
    }
    const ct = String(r.contentType || '').toLowerCase();
    if (ct.includes('html')) {
      errors.push(`${ep.name}: 返回 H5 页面而非 JSON`);
      continue;
    }
    let json;
    try { json = JSON.parse(r.text); } catch (e) {
      errors.push(`${ep.name}: JSON 解析失败`);
      continue;
    }
    const { list, total } = ep.pick(json);
    if (!Array.isArray(list)) {
      errors.push(`${ep.name}: 响应里没有歌曲数组`);
      continue;
    }
    const items = list.map(mapSong).filter(Boolean);
    return { items, total: Number(total) || items.length, page, limit, via: ep.name };
  }

  const err = new Error(`咪咕搜索接口已失效（${errors.slice(0, 2).join('；')}）`);
  err.unavailable = true;
  throw err;
}

module.exports = { id: 'migu', name: '咪咕', search, experimental: true };
