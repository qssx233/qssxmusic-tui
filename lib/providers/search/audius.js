'use strict';
/**
 * Audius 搜索 provider（F5 长尾音源）
 *
 * Audius 的公开网关每次请求前要先从 https://api.audius.co 拿一个可用 host，
 * 这里缓存 10 分钟；host 挂了会换下一个重试一次。免 API key。
 * 同样只提供搜索元数据，下载走跨平台换源链。
 */
const { fetchJson, cleanText, toMs } = require('./_http');

const DISCOVERY = 'https://api.audius.co';
const HOST_TTL = 10 * 60 * 1000;
let cachedHost = '';
let cachedAt = 0;

async function pickHost(force = false) {
  if (!force && cachedHost && Date.now() - cachedAt < HOST_TTL) return cachedHost;
  const { json } = await fetchJson(DISCOVERY, { timeout: 9000 });
  const hosts = (json && json.data) || [];
  if (!hosts.length) throw new Error('Audius 没有返回可用网关');
  cachedHost = String(hosts[Math.floor(Math.random() * hosts.length)]).replace(/\/+$/, '');
  cachedAt = Date.now();
  return cachedHost;
}

function mapSong(s) {
  const id = s.id;
  const name = cleanText(s.title);
  if (!id || !name) return null;
  const artists = [cleanText(s.user && (s.user.name || s.user.handle))].filter(Boolean);
  return {
    id: `audius:${id}`,
    platform: 'audius', platformName: 'Audius',
    name,
    artists,
    artistText: artists.join(' / '),
    albumName: cleanText(s.album_name || ''),
    albumId: '',
    duration: toMs(s.duration),
    cover: s.artwork && (s.artwork['1000x1000'] || s.artwork['480x480'] || '') || '',
    _raw: { permalink: s.permalink_url || '', description: s.description || '' },
    _platform: 'audius', _platformName: 'Audius', _platformId: String(id),
    _searchOnly: true,
  };
}

async function query(host, keyword, limit, offset) {
  const url = `${host}/v1/tracks/search?query=${encodeURIComponent(keyword)}&limit=${limit}&offset=${offset}`;
  const { json } = await fetchJson(url, { timeout: 9000 });
  if (!json || !Array.isArray(json.data)) throw new Error('Audius 返回结构异常');
  return json.data;
}

async function search(keyword, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 60);
  const page = Math.max(Number(opts.page) || 1, 1);
  const offset = (page - 1) * limit;
  let host = await pickHost();
  let data;
  try {
    data = await query(host, keyword, limit, offset);
  } catch (e) {
    // 网关可能刚好下线：强制换一个再来一次
    host = await pickHost(true);
    data = await query(host, keyword, limit, offset);
  }
  const items = data.map(mapSong).filter(Boolean);
  return { items, total: items.length, hasMore: items.length >= limit };
}

module.exports = { id: 'audius', name: 'Audius', search, experimental: true, searchOnly: true, pickHost };
