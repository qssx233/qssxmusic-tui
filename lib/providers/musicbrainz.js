'use strict';
/**
 * MusicBrainz 元数据源（https://musicbrainz.org · GitHub: metabrainz/musicbrainz-server）
 *
 * 用途：补「发行年份 / 厂牌 / 国家 / 介质 / 曲目编号 / MBID」这类网易云或扒站拿不到的权威字段。
 * 规则（务必遵守，否则会被封 UA）：
 *   - 必须带可识别的 User-Agent（含项目名与联系方式）
 *   - 每秒最多 1 个请求：本模块用全局队列串行化，最小间隔 1100ms
 *   - 不提供封面图，封面请走 Cover Art Archive（/release/{mbid} 的 cover art）
 */
const https = require('https');
const { URL } = require('url');

const BASE = 'https://musicbrainz.org';
const UA = process.env.MB_USER_AGENT || 'neteast-music-local/1.0 ( https://github.com/tranxuanthang/lrclib )';
const MIN_INTERVAL = 1100;

let lastAt = 0;
let chain = Promise.resolve();

class MusicBrainzError extends Error {
  constructor(message, code = 'MB_ERROR', details = {}) {
    super(message); this.name = 'MusicBrainzError'; this.code = code; this.details = details;
  }
}

/** 串行队列：保证任意两次请求间隔 ≥ MIN_INTERVAL */
function schedule(fn) {
  const run = chain.then(async () => {
    const wait = Math.max(0, MIN_INTERVAL - (Date.now() - lastAt));
    if (wait) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

function request(pathname, params = {}, attempt = 0) {
  const u = new URL(pathname, BASE);
  u.searchParams.set('fmt', 'json');
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    u.searchParams.set(k, String(v));
  }
  return schedule(() => new Promise((resolve, reject) => {
    const req = https.get(u.href, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    let settled = false;
    const fail = (err) => { if (settled) return; settled = true; clearTimeout(timer); try { req.destroy(); } catch (e) { /* ignore */ } reject(err); };
    const ok = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => fail(new MusicBrainzError('请求超时', 'TIMEOUT')), 15000);

    req.on('error', (e) => fail(new MusicBrainzError(e.message, 'NETWORK_ERROR')));
    req.on('response', (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('error', (e) => fail(new MusicBrainzError(e.message, 'NETWORK_ERROR')));
      res.on('end', () => {
        if ((res.statusCode === 503 || res.statusCode === 429) && attempt < 2) {
          const wait = Math.min(10000, (Number(res.headers['retry-after']) || 2) * 1000);
          setTimeout(() => request(pathname, params, attempt + 1).then(ok).catch(fail), wait);
          return;
        }
        if (res.statusCode === 404) return ok(null);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return fail(new MusicBrainzError(`HTTP ${res.statusCode}`, 'REMOTE_ERROR'));
        }
        try { ok(JSON.parse(text)); } catch (e) { fail(new MusicBrainzError('响应不是 JSON', 'BAD_RESPONSE')); }
      });
    });
  }));
}

const esc = (s) => String(s || '').replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();

/** 搜发行版：artist + release 组合查询，返回候选发行版列表 */
async function searchRelease({ artist, release, limit = 5 }) {
  if (!release) throw new MusicBrainzError('release 必填', 'BAD_ARGS');
  const parts = [`release:"${esc(release)}"`];
  if (artist) parts.push(`artist:"${esc(artist)}"`);
  const data = await request('/ws/2/release/', { query: parts.join(' AND '), limit });
  return (data && data.releases) || [];
}

/** 取发行版详情（含曲目表、厂牌、日期） */
function lookupRelease(mbid, inc = 'recordings+artist-credits+labels') {
  return request(`/ws/2/release/${encodeURIComponent(mbid)}`, { inc });
}

/** 按录音名 + 歌手查 recording（用于补 ISRC / 时长校对） */
async function searchRecording({ artist, recording, limit = 5 }) {
  const parts = [`recording:"${esc(recording)}"`];
  if (artist) parts.push(`artist:"${esc(artist)}"`);
  const data = await request('/ws/2/recording/', { query: parts.join(' AND '), limit });
  return (data && data.recordings) || [];
}

/** 把发行版压成写入标签需要的字段 */
function toTags(release) {
  if (!release) return null;
  const label = (release['label-info'] || [])[0];
  return {
    album: release.title || '',
    album_artist: ((release['artist-credit'] || [])[0] || {}).name || '',
    date: release.date || '',
    year: release.date ? String(release.date).slice(0, 4) : '',
    label: (label && label.label && label.label.name) || '',
    country: release.country || '',
    media: ((release.media || [])[0] || {}).format || '',
    mbid: release.id || '',
    tracks: (release.media || []).flatMap((m) => (m.tracks || []).map((t) => ({
      no: t.number, title: t.title, duration: t.length ? t.length / 1000 : 0,
      recordingId: t.recording && t.recording.id,
    }))),
  };
}

module.exports = { searchRelease, lookupRelease, searchRecording, toTags, BASE, MusicBrainzError };
