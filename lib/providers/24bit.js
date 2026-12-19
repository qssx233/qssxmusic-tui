'use strict';

const https = require('https');
const { URL } = require('url');

const DEFAULT_BASE_URL = 'https://www.24bit.net';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

class TwentyFourBitError extends Error {
  constructor(message, code = '24BIT_ERROR', details = {}) {
    super(message); this.name = 'TwentyFourBitError'; this.code = code; this.details = details;
  }
}

function requestJson(url, body, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = JSON.stringify(body || {});
    const req = https.request(u, { method: 'POST', headers: {
      'User-Agent': UA, Accept: 'application/json', 'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload), Referer: `${u.origin}/`,
      ...(options.token ? { Token: options.token } : {}),
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(options.headers || {}),
    }, timeout: options.timeout || 15000 }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let data; try { data = JSON.parse(text); } catch (_) { return reject(new TwentyFourBitError(`响应不是 JSON（HTTP ${res.statusCode}）`, 'BAD_RESPONSE')); }
        if (res.statusCode < 200 || res.statusCode >= 300 || data.status === false) {
          return reject(new TwentyFourBitError((data.result && data.result.message) || `HTTP ${res.statusCode}`, 'REMOTE_ERROR', data));
        }
        resolve(data.result);
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', (e) => reject(new TwentyFourBitError(e.message, e.message === '请求超时' ? 'TIMEOUT' : 'NETWORK_ERROR')));
    req.write(payload); req.end();
  });
}

function requestText(url, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url); const req = https.get(u, { headers: { 'User-Agent': UA, Referer: `${u.origin}/`, ...(options.cookie ? { Cookie: options.cookie } : {}), ...(options.headers || {}) }, timeout: options.timeout || 15000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) return requestText(new URL(res.headers.location, u).href, options).then(resolve, reject);
      let text = ''; res.setEncoding('utf8'); res.on('data', (c) => { text += c; });
      res.on('end', () => res.statusCode === 200 ? resolve(text) : reject(new TwentyFourBitError(`详情页 HTTP ${res.statusCode}`, 'REMOTE_ERROR')));
    });
    req.on('timeout', () => req.destroy(new Error('请求超时'))); req.on('error', (e) => reject(new TwentyFourBitError(e.message, 'NETWORK_ERROR')));
  });
}

function parseDetail(html, id, quality) {
  const text = String(html || '');
  // 站点对匿名访问有每日限额：命中时限流页里没有 itemMusic，别再报含糊的解析失败
  if (/今日访问已达限额|访问已达限额|请登录后再访问/.test(text)) {
    throw new TwentyFourBitError('24bit 今日访问限额已用完（站点要求登录或明日再来）', 'LIMIT_REACHED');
  }
  // Next.js RSC 将 JSON 属性转义为 \\\"；先归一化后解析，避免依赖构建 hash。
  const normalized = text.replace(/\\(["{}])/g, '$1');
  const m = normalized.match(/"itemMusic":\{.*?"url":"(https?:\\?\/\/[^"\\]+)".*?"size":"([^"]*)".*?"quality":"([^"]*)".*?"format":"([^"]*)"/s);
  if (!m) return null;
  const unescape = (s) => s.replace(/\\\//g, '/').replace(/\\u0026/g, '&').replace(/\\\\/g, '\\');
  const url = unescape(m[1]);
  if (!/^https?:\/\//.test(url)) return null;
  return { id: String(id), url, size: m[2], quality: m[3], format: m[4] || 'flac', source: '24bit', level: quality };
}

function makeClient(options = {}) {
  const baseUrl = String(options.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
  const token = options.token || '';
  const cookie = options.cookie || '';
  const timeout = options.timeout || 15000;
  return {
    name: '24bit',
    async search(keyword, page = 1) {
      const q = String(keyword || '').trim(); if (!q) throw new TwentyFourBitError('搜索关键词为空', 'INVALID_ARGUMENT');
      const [one, two] = await Promise.all([
        requestJson(`${baseUrl}/api/player/searchOnlineMusicOne`, { keyword: q, page }, { token, timeout, cookie }),
        requestJson(`${baseUrl}/api/player/searchOnlineMusicTwo`, { keyword: q, page }, { token, timeout, cookie }).catch(() => []),
      ]);
      return [...(Array.isArray(one) ? one : []), ...(Array.isArray(two) ? two : [])].map((x) => ({ ...x, source: '24bit' }));
    },
    async resolve(item, quality = '24bit-192') {
      const id = typeof item === 'object' ? item.id : item; if (!id) throw new TwentyFourBitError('缺少 24bit 歌曲 ID', 'INVALID_ARGUMENT');
      const types = quality === '24bit-96' ? ['c', 'a', 'b'] : quality === '16bit' ? ['b', 'c', 'a'] : ['a', 'c', 'b'];
      let last = null;
      for (const type of types) {
        try { const parsed = parseDetail(await requestText(`${baseUrl}/music/${type}/${encodeURIComponent(id)}`, { timeout, cookie }), id, type); if (parsed) return { ...parsed, title: item.name || '', artist: item.player || '', album: item.album || '' }; }
        catch (e) { last = e; }
      }
      throw last || new TwentyFourBitError('详情页未返回可下载直链', 'NO_SOURCE');
    },
  };
}

module.exports = { makeClient, TwentyFourBitError, parseDetail, DEFAULT_BASE_URL };
