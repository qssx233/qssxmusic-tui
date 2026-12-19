'use strict';
/**
 * 酷狗音乐搜索（免登录）
 *
 * 主接口：songsearch.kugou.com/song_search_v2（字段最全，带封面 Image）
 * 兜底接口：mobilecdn.kugou.com/api/v3/search/song（老移动端接口，无封面但很稳）
 *
 * 两个接口都只需要普通 GET，无需签名；带手机 UA 命中率更高。
 */
const { fetchJson, cleanText, toMs, MOBILE_UA } = require('./_http');

const API_V2 = 'https://songsearch.kugou.com/song_search_v2';
const API_V3 = 'https://mobilecdn.kugou.com/api/v3/search/song';
const HEADERS = { 'User-Agent': MOBILE_UA };

/** 酷狗封面带 {size} 占位符，换成实际尺寸；不带占位符就直接用 */
function coverOf(img) {
  if (!img) return '';
  return String(img).replace('{size}', '240');
}

function mapV2(s) {
  const id = s.FileHash || s.ResFileHash || '';
  const name = cleanText(s.SongName || s.OriSongName || '');
  if (!id || !name) return null;
  const singers = String(cleanText(s.SingerName || '')).split(/[、,&]\s*/).filter(Boolean);
  return {
    id: `kugou:${id}`,
    platform: 'kugou',
    platformName: '酷狗',
    name,
    artists: singers,
    artistText: singers.join(' / '),
    albumName: cleanText(s.AlbumName || ''),
    albumId: s.AlbumID || null,
    duration: toMs(s.Duration || s.HQDuration),
    cover: coverOf(s.Image || s.AlbumImage),
    _raw: { fee: Number(s.PayType) === 3 ? 1 : 0 },
    _platform: 'kugou',
    _platformName: '酷狗',
    _platformHash: id,
  };
}

function mapV3(s) {
  const id = s.hash || '';
  const name = cleanText(s.songname || s.songname_original || '');
  if (!id || !name) return null;
  let singers = String(cleanText(s.singername || '')).split(/[、,&]\s*/).filter(Boolean);
  // v3 的 singername 偶尔是空的，用 filename「歌手 - 歌名」反推
  if (!singers.length && s.filename && String(s.filename).includes(' - ')) {
    const guess = String(s.filename).split(' - ')[0].trim();
    if (guess) singers = [cleanText(guess)];
  }
  return {
    id: `kugou:${id}`,
    platform: 'kugou',
    platformName: '酷狗',
    name,
    artists: singers,
    artistText: singers.join(' / '),
    albumName: cleanText(s.album_name || ''),
    albumId: s.album_id || null,
    duration: toMs(s.duration),
    cover: '',
    _raw: { fee: Number(s.pay_type) === 3 ? 1 : 0 },
    _platform: 'kugou',
    _platformName: '酷狗',
    _platformHash: id,
  };
}

async function searchV2(keyword, limit, page, timeout) {
  const url =
    `${API_V2}?keyword=${encodeURIComponent(keyword)}&page=${page}&pagesize=${limit}` +
    '&platform=WebFilter&userid=0&clientver=2000&iscorrection=1&privilege_filter=0&filter=10&token=&appid=1014';
  const { json } = await fetchJson(url, { headers: HEADERS, timeout });
  const data = json.data || {};
  if (json.status !== 1 && json.error_code !== 0) {
    throw new Error(`酷狗搜索失败(${json.error_msg || json.status})`);
  }
  const items = (data.lists || []).map(mapV2).filter(Boolean);
  return { items, total: Number(data.total) || items.length };
}

async function searchV3(keyword, limit, page, timeout) {
  const url =
    `${API_V3}?format=json&keyword=${encodeURIComponent(keyword)}` +
    `&page=${page}&pagesize=${limit}&showtype=1`;
  const { json } = await fetchJson(url, { headers: HEADERS, timeout });
  const data = json.data || {};
  const items = (data.info || []).map(mapV3).filter(Boolean);
  return { items, total: Number(data.total) || items.length };
}

async function search(keyword, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 60);
  const page = Math.max(Number(opts.page) || 1, 1);
  const timeout = opts.timeout;
  try {
    const r = await searchV2(keyword, limit, page, timeout);
    if (r.items.length) return { ...r, page, limit, via: 'v2' };
  } catch (e) {
    // v2 被墙/风控时退到老移动端接口
  }
  const r = await searchV3(keyword, limit, page, timeout);
  return { ...r, page, limit, via: 'v3' };
}

module.exports = { id: 'kugou', name: '酷狗', search, experimental: false };
