'use strict';

/**
 * ReZenOnance 高解析音源
 * 公开网关，上游为 Qobuz / Amazon / Tidal 无损池。
 * GET /search?q=<关键词>&quality=LOSSLESS  -> { tracks: [{ id, title, artist, duration, format }] }
 * GET /stream/<id>?quality=LOSSLESS        -> { url, format, quality, encrypted }
 * 直链为 FLAC（octet-stream），匿名访客每日有额度限制。
 */
const https = require('https');
const { URL } = require('url');

const DEFAULT_BASE_URL = 'https://rezenonance.onrender.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

function requestJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.get(u, {
      headers: { 'User-Agent': UA, Accept: 'application/json', Referer: `${u.origin}/` },
      timeout: options.timeout || 30000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return requestJson(new URL(res.headers.location, u).href, options).then(resolve, reject);
      }
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(text)); } catch (e) { reject(new Error('响应不是 JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', (e) => reject(e));
  });
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_()（）\[\]《》【】.,·'"]/g, '');
}

/** 按歌名/时长给搜索结果打分，挑最像目标的那几首 */
function pickBest(tracks, song) {
  const name = norm(song && song.name);
  const artist = norm(song && (song.artistText || (song.artists || [])[0]));
  const targetSec = Number(song && song.duration || 0) / 1000;
  return (tracks || []).map((t) => {
    const tName = norm(t.title);
    const tArtist = norm(t.artist);
    let score = 0;
    if (tName === name) score += 60;
    else if (tName && name && (tName.includes(name) || name.includes(tName))) score += 40;
    if (artist && tArtist && (tArtist.includes(artist) || artist.includes(tArtist))) score += 20;
    if (targetSec && t.duration) {
      const diff = Math.abs(Number(t.duration) - targetSec);
      if (diff <= 2) score += 25;
      else if (diff <= 10) score += 12;
      else if (diff > 30) score -= 15;
    }
    if (/flac/.test(t.format || '')) score += 5;
    return { ...t, _score: score };
  }).filter((t) => t._score > 0).sort((a, b) => b._score - a._score);
}

function makeClient(options = {}) {
  const baseUrl = String(options.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
  const timeout = Number(options.timeout) || 30000;
  return {
    name: 'rezenonance',
    async search(keyword) {
      const q = String(keyword || '').trim();
      if (!q) return [];
      const data = await requestJson(`${baseUrl}/search?q=${encodeURIComponent(q)}&quality=LOSSLESS`, { timeout });
      return data && Array.isArray(data.tracks) ? data.tracks : [];
    },
    async resolve(id, quality = 'LOSSLESS') {
      if (!id) throw new Error('缺少 ReZenOnance 曲目 ID');
      const data = await requestJson(`${baseUrl}/stream/${encodeURIComponent(id)}?quality=${encodeURIComponent(quality)}`, { timeout });
      if (!data || !data.url) throw new Error('ReZenOnance 未返回直链');
      return data;
    },
  };
}

module.exports = { makeClient, pickBest, DEFAULT_BASE_URL };
