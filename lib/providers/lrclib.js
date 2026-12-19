'use strict';
/**
 * LRCLIB 歌词源（https://lrclib.net · GitHub: tranxuanthang/lrclib）
 *
 * 开放、免 API Key、覆盖大量外语歌，返回「带时间轴」的标准 LRC。
 * 官方要求带 User-Agent，未注册客户端限流较严，遇 429 必须按 Retry-After 退避。
 *
 * 主要接口：
 *   GET /api/get?artist_name=&track_name=&album_name=&duration=   精确匹配（duration 容差 ±2s，命中率最高）
 *   GET /api/search?q= 或 track_name=                             模糊搜索（最多 20 条）
 *   GET /api/get/{id}                                             按 id 取
 */
const https = require('https');
const { URL } = require('url');

const BASE = 'https://lrclib.net';
const UA = 'neteast-music-local/1.0 (local music library tool)';

class LrclibError extends Error {
  constructor(message, code = 'LRCLIB_ERROR', details = {}) {
    super(message); this.name = 'LrclibError'; this.code = code; this.details = details;
  }
}

function request(pathname, params = {}, attempt = 0) {
  const u = new URL(pathname, BASE);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    u.searchParams.set(k, String(v));
  }
  return new Promise((resolve, reject) => {
    const req = https.get(u, { headers: { 'User-Agent': UA, Accept: 'application/json' }, timeout: 15000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        // 限流：按 Retry-After 退避后重试（最多 3 次）
        if (res.statusCode === 429 && attempt < 3) {
          const wait = Math.min(10000, (Number(res.headers['retry-after']) || 2) * 1000);
          setTimeout(() => request(pathname, params, attempt + 1).then(resolve, reject), wait);
          return;
        }
        if (res.statusCode === 404) return resolve(null);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let body = null;
          try { body = JSON.parse(text); } catch (e) { /* ignore */ }
          return reject(new LrclibError(`HTTP ${res.statusCode}${body && body.message ? ': ' + body.message : ''}`, 'REMOTE_ERROR', body));
        }
        try { resolve(JSON.parse(text)); } catch (e) { reject(new LrclibError('响应不是 JSON', 'BAD_RESPONSE')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', (e) => reject(new LrclibError(e.message, 'NETWORK_ERROR')));
  });
}

/** 精确匹配：标题 + 歌手必填，专辑与时长能显著提高命中率 */
function get({ trackName, artistName, albumName, duration }) {
  if (!trackName || !artistName) return Promise.reject(new LrclibError('trackName 与 artistName 必填', 'BAD_ARGS'));
  return request('/api/get', {
    track_name: trackName,
    artist_name: artistName,
    album_name: albumName,
    duration: duration ? Math.round(Number(duration)) : undefined,
  });
}

/** 模糊搜索 */
function search({ q, trackName, artistName, albumName }) {
  return request('/api/search', { q, track_name: trackName, artist_name: artistName, album_name: albumName });
}

/** 按 id 取 */
function getById(id) {
  return request(`/api/get/${encodeURIComponent(id)}`);
}

const norm = (s) => String(s || '')
  .replace(/[\s\u3000]+/g, ' ')
  .replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
  .replace(/[（(]/g, '(').replace(/[）)]/g, ')')
  .replace(/[^\p{L}\p{N}]+/gu, '')
  .toLowerCase();

/**
 * 从候选里挑最像的一条：标题相似 > 时长接近 > 有同步歌词
 * @returns {object|null}
 */
function pickBest(records, { title, artist, duration }) {
  const list = Array.isArray(records) ? records : records ? [records] : [];
  let best = null;
  for (const r of list) {
    let score = 0;
    const nt = norm(title);
    const rt = norm(r.trackName || r.name);
    if (nt && rt === nt) score += 50;
    else if (nt && (rt.includes(nt) || nt.includes(rt))) score += 30;
    const na = norm(artist);
    const ra = norm(r.artistName);
    if (na && ra === na) score += 25;
    else if (na && ra && (ra.includes(na) || na.includes(ra))) score += 12;
    if (duration && r.duration) {
      const d = Math.abs(Number(r.duration) - Number(duration));
      if (d <= 2) score += 25;
      else if (d <= 5) score += 15;
      else if (d <= 10) score += 5;
      else score -= 10;
    }
    if (r.syncedLyrics) score += 10;
    if (r.instrumental) score -= 5;
    if (!best || score > best.score) best = { score, record: r };
  }
  return best && best.score > 0 ? best.record : null;
}

/**
 * 歌词「是不是同一首」的稳健判定：官方每句能在本地歌词里找到吗（行级召回率）
 *
 * 不用字符二元组整体相似度：本地歌词常是「原文 + 中文译文」双行、且常为简体（官方多为繁体），
 * 整篇逐字比较会被稀释成 20~30%，把对的判成错的。
 *
 * 做法：逐行比对，用「单字集合覆盖率」——官方这一行的字有多少出现在本地某一行里，
 * 繁简差异只影响个别字，不会把整句判死；译文行因为字形不同不会误命中。
 *
 * @returns {number} 0~1，官方句被本地覆盖的比例
 */
function lineRecall(official, local) {
  const strip = (s) => String(s || '').replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, '');
  const split = (s) => strip(s).split(/\r?\n/).map(norm).filter((x) => x.length >= 4);
  const O = split(official);
  const L = split(local);
  if (!O.length || !L.length) return 0;

  const charSet = (s) => new Set(Array.from(s));
  // 本地歌词的「行」和官方的「行」切分常常不一致（官方一长句，本地拆成三四行），
  // 所以同时准备 1~3 行的连续窗口，官方那句只要被某个窗口覆盖到就算命中。
  const windows = [];
  for (let size = 1; size <= 3; size++) {
    for (let i = 0; i + size <= L.length; i++) {
      windows.push(charSet(L.slice(i, i + size).join('')));
    }
  }
  let hit = 0;
  for (const ol of O) {
    const os = charSet(ol);
    if (os.size < 4) { hit++; continue; }        // 太短的行（"啊"、"哦"）直接放过
    let best = 0;
    for (const ls of windows) {
      let n = 0;
      for (const ch of os) if (ls.has(ch)) n++;
      best = Math.max(best, n / os.size);
      if (best >= 0.9) break;
    }
    if (best >= 0.6) hit++;                      // 覆盖 60% 且长度够即视为同一句（实测：正确歌词 0.76~0.91，错误 0.00）
  }
  return hit / O.length;
}

module.exports = { get, search, getById, pickBest, lineRecall, norm, BASE, LrclibError };
