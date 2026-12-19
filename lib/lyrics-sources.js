'use strict';
/**
 * 多源歌词聚合（F8）：统一返回
 *   { lrc, translation, roman, wordByWord?, source, raw? }
 *
 * 只用公开/项目已有的源：网易（登录态可靠）、汽水（QRC 逐字）、LRCLIB（外语覆盖好）、
 * LrcApi（酷狗+聚合，公开实例）。取词失败一律静默跳过；不用 Musixmatch 之类需要 token 的源。
 */
const netease = require('./netease');
const qishui = require('./qishui');
const lrclib = require('./providers/lrclib');
const { fetchJson, DESKTOP_UA } = require('./providers/search/_http');
const logger = require('./logger');

const log = logger.child('lyrics-sources');
const DEFAULT_SOURCES = ['netease', 'qishui', 'lrclib', 'lrcapi'];
const DEFAULT_LRCAPI = 'https://api.lrc.cx';

function metaOf(song) {
  const s = song || {};
  return {
    id: s.id,
    name: String(s.name || s.title || '').trim(),
    artist: String(s.artistText || s.artist || (s.artists || []).join(' / ')).trim(),
    album: String(s.albumName || s.album || '').trim(),
    duration: Number(s.duration) || 0,
    platform: String(s._platform || '').toLowerCase(),
  };
}

/** 把翻译行按时间戳并进原词（兜底实现；网易自己有更精细的 mergeLyrics） */
function mergeTranslation(lrc, translated) {
  if (!lrc || !translated) return lrc || '';
  const map = new Map();
  for (const line of String(translated).split(/\r?\n/)) {
    const m = line.match(/^\[(\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?)\](.*)$/);
    if (m) map.set(m[1], m[2].trim());
  }
  if (!map.size) return lrc;
  return String(lrc).split(/\r?\n/).map((line) => {
    const m = line.match(/^\[(\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?)\](.*)$/);
    if (!m) return line;
    const t = map.get(m[1]);
    return t && !m[2].includes(t) ? `${line} / ${t}` : line;
  }).join('\n');
}

async function fromNetease(song, opts) {
  const m = metaOf(song);
  if (!/^\d+$/.test(String(m.id))) return null;
  const r = await netease.lyric(m.id, { mergeTranslation: false, offsetMs: Number(opts.offsetMs) || 0 });
  if (!r || !r.lrc) return null;
  return {
    lrc: r.lrc,
    translation: r.translated || '',
    roman: r.romaji || '',
    source: 'netease',
    lyricist: r.lyricist || '', composer: r.composer || '',
  };
}

async function fromQishui(song, opts) {
  const m = metaOf(song);
  const id = String(m.id || '').replace(/^qishui:/, '');
  if (!id || (!/^\d+$/.test(id) && m.platform !== 'qishui')) return null;
  const r = await qishui.lyric(id, { enhanced: true });
  if (!r || !r.lrc) return null;
  return { lrc: r.lrc, translation: '', roman: '', qrc: r.qrc || '', wordByWord: true, source: 'qishui' };
}

async function fromLrclib(song, opts) {
  const m = metaOf(song);
  if (!m.name || !m.artist) return null;
  const rec = lrclib.pickBest(await lrclib.get({
    trackName: m.name, artistName: m.artist, albumName: m.album,
    duration: m.duration ? Math.round(m.duration / 1000) : undefined,
  }), { title: m.name, artist: m.artist, duration: m.duration ? Math.round(m.duration / 1000) : 0 });
  if (!rec || rec.instrumental) return null;
  const lrc = rec.syncedLyrics || rec.plainLyrics || '';
  if (!lrc) return null;
  return { lrc, translation: '', roman: '', source: 'lrclib', externalId: rec.id };
}

async function fromLrcApi(song, opts) {
  const m = metaOf(song);
  if (!m.name) return null;
  const base = String(opts.lrcApiBase || DEFAULT_LRCAPI).replace(/\/+$/, '');
  const url = `${base}/api/v1/lyrics/advance?title=${encodeURIComponent(m.name)}`
    + `&artist=${encodeURIComponent(m.artist)}&album=${encodeURIComponent(m.album)}`;
  const { json } = await fetchJson(url, { timeout: Number(opts.timeoutMs) || 8000, headers: { 'User-Agent': DESKTOP_UA } });
  const list = Array.isArray(json) ? json : [];
  if (!list.length) return null;
  const n = lrclib.norm;
  const title = n(m.name);
  const artist = n(m.artist);
  let best = null;
  for (const item of list) {
    if (!item || !item.lyrics) continue;
    let score = 0;
    const it = n(item.title);
    const ia = n(item.artist);
    if (it === title) score += 50;
    else if (it && title && (it.includes(title) || title.includes(it))) score += 25;
    if (ia === artist) score += 30;
    else if (ia && artist && (ia.includes(artist) || artist.includes(ia))) score += 12;
    const lines = String(item.lyrics).split(/\r?\n/).filter((l) => /\[\d{1,3}:\d{1,2}/.test(l)).length;
    score += Math.min(20, lines);
    if (!best || score > best.score) best = { score, item };
  }
  if (!best || best.score < 25) return null;
  return { lrc: best.item.lyrics, translation: '', roman: '', source: 'lrcapi', externalId: best.item.id };
}

const FETCHERS = { netease: fromNetease, qishui: fromQishui, lrclib: fromLrclib, lrcapi: fromLrcApi };

/** 并发取所有启用源；单个源失败不影响其它源 */
async function fetchAll(song, opts = {}) {
  const m = metaOf(song);
  const sources = (Array.isArray(opts.sources) && opts.sources.length ? opts.sources : DEFAULT_SOURCES)
    .filter((s) => FETCHERS[s]);
  const settled = await Promise.allSettled(sources.map((s) => FETCHERS[s](song, opts)));
  const out = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled' && r.value && r.value.lrc) out.push(r.value);
    else if (r.status === 'rejected') log.debug(`歌词源 ${sources[i]} 失败：${(r.reason && r.reason.message) || r.reason}`);
  });
  // 同一首歌的歌词去重（不同源偶尔返回完全一样的文本）
  const seen = new Set();
  return out.filter((r) => {
    const k = r.lrc.replace(/\s+/g, '');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 择优：有逐字时间 > 有翻译/音译 > 同步行多 > 本平台源优先 */
function pickBest(results, song) {
  if (!results || !results.length) return null;
  const m = metaOf(song);
  let best = null;
  for (const r of results) {
    const lines = String(r.lrc || '').split(/\r?\n/).filter((l) => /\[\d{1,3}:\d{1,2}/.test(l)).length;
    let score = Math.min(30, lines);
    if (r.wordByWord) score += 25;
    if (r.translation) score += 15;
    if (r.roman) score += 10;
    if (m.platform && r.source === m.platform) score += 12;
    if (!best || score > best.score) best = { score, result: r };
  }
  return best.result;
}

/** 聚合取词并按配置合并翻译；失败返回 null */
async function fetchBest(song, opts = {}) {
  const all = await fetchAll(song, opts);
  const best = pickBest(all, song);
  if (!best) return null;
  const richer = { ...best };
  // 翻译/音译只从其它源补；不覆盖歌词源自己给的字段
  for (const r of all) {
    if (r === best) continue;
    if (!richer.translation && r.translation) richer.translation = r.translation;
    if (!richer.roman && r.roman) richer.roman = r.roman;
  }
  if (opts.mergeTranslation !== false && richer.translation) {
    richer.lrc = mergeTranslation(richer.lrc, richer.translation);
  }
  richer.sources = all.map((r) => r.source);
  return richer;
}

module.exports = {
  fetchAll, fetchBest, pickBest, mergeTranslation, metaOf, DEFAULT_SOURCES,
};
