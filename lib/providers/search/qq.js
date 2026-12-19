'use strict';
/**
 * QQ 音乐搜索（免登录）
 *
 * 接口：c.y.qq.com/soso/fcgi-bin/client_search_cp
 * 注意：不要带 new_json / platform=yqq.json / remoteplace 这些参数，
 * 实测带上去后 song.list 会返回空数组（总数却还是 600，很坑）。
 * 必须带 Referer: https://y.qq.com/，否则 subcode=-10001「禁止跨域访问」。
 */
const { fetchJson, cleanText, toMs, DESKTOP_UA } = require('./_http');

const API = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp';
const HEADERS = { Referer: 'https://y.qq.com/', 'User-Agent': DESKTOP_UA };

/** QQ 的封面可以直接由 albummid 拼出来，不用再打一次接口 */
function coverOf(albummid) {
  return albummid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albummid}.jpg` : '';
}

async function search(keyword, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 60);
  const page = Math.max(Number(opts.page) || 1, 1);
  const url =
    `${API}?w=${encodeURIComponent(keyword)}&format=json&n=${limit}&p=${page}` +
    '&t=0&cr=1&g_tk=5381';

  const { json } = await fetchJson(url, { headers: HEADERS, timeout: opts.timeout });
  if (json.code !== 0) throw new Error(`QQ 音乐搜索失败(code=${json.code} ${json.subcode || ''})`);

  const song = (json.data && json.data.song) || {};
  const list = song.list || [];
  const items = list.map((s) => {
    const mid = s.songmid || s.mid || '';
    const singers = (s.singer || []).map((a) => cleanText(a.name)).filter(Boolean);
    const name = cleanText(s.songname || s.name || s.title || '');
    if (!mid || !name) return null;
    return {
      id: `qq:${mid}`,
      platform: 'qq',
      platformName: 'QQ音乐',
      name,
      artists: singers,
      artistText: singers.join(' / '),
      albumName: cleanText(s.albumname || (s.album && s.album.name) || ''),
      albumId: s.albumid || (s.album && s.album.id) || null,
      duration: toMs(s.interval || (s.interval ? s.interval : 0)),
      cover: coverOf(s.albummid || (s.album && s.album.mid)),
      // 付费标记沿用网易的结构，前端 renderSongs 会据此显示「付费」徽标
      _raw: { fee: s.pay && Number(s.pay.pay_play) > 0 ? 1 : 0 },
      _platform: 'qq',
      _platformName: 'QQ音乐',
      _platformMid: mid,
    };
  }).filter(Boolean);

  return { items, total: Number(song.totalnum) || items.length, page, limit };
}

module.exports = { id: 'qq', name: 'QQ音乐', search, experimental: false };
