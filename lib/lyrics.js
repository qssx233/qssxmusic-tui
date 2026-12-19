'use strict';
/**
 * 按「歌曲来源」取歌词。
 *
 * 为什么需要这一层：
 *   网易的歌词接口以**网易 id** 为键。第三方平台（QQ/酷狗/酷我/咪咕/汽水）搜来的歌，
 *   id 是别家的，直接拿去调网易接口只会命中无关歌曲或直接失败 —— 以前下载器就是这么做的，
 *   结果第三方来源的歌会被写入**错的歌词**。
 *
 * 现在的规则：
 *   - netease  → 网易歌词（原有逻辑，含翻译合并与规范化）
 *   - qishui   → 汽水歌词（QRC 逐字 → LRC，实测覆盖率高）
 *   - 其它平台 → 返回 null（宁可不写，也不写错）
 *
 * 下载（lib/downloader.js）与试听（lib/preview.js）都走这里，保证同源同词。
 */
const fs = require('fs');
const path = require('path');
const netease = require('./netease');
const config = require('./config');
const qishui = require('./qishui');
const lyricClean = require('./lyric');
const store = require('./store');
const logger = require('./logger');

const log = logger.child('lyrics');

/** 读 .lrc 文本：兼容 UTF-8（含 BOM）/ UTF-16 BOM / GBK（老文件） */
function decodeLrc(buf) {
  if (!buf || !buf.length) return '';
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.slice(3).toString('utf8');
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const sw = Buffer.from(buf.slice(2));
    for (let i = 0; i + 1 < sw.length; i += 2) { const t = sw[i]; sw[i] = sw[i + 1]; sw[i + 1] = t; }
    return sw.toString('utf16le');
  }
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    const gbk = new TextDecoder('gbk', { fatal: false }).decode(buf);
    if (!gbk.includes('\uFFFD')) return gbk;
  } catch (e) { /* 环境没有 gbk 解码器就用 utf8 原样 */ }
  return utf8;
}

/** 读一个 .lrc 文件；不是带时间戳的歌词返回 ''（空文件/坏文件当作没有） */
function readLrcFile(abs) {
  if (!abs) return '';
  try {
    if (!fs.statSync(abs).isFile()) return '';
    const text = decodeLrc(fs.readFileSync(abs)).replace(/^\uFEFF/, '');
    if (!text.trim()) return '';
    if (!/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/.test(text)) return '';
    return text;
  } catch (e) { return ''; }
}

/**
 * 试听/下载用的「本地 LRC 精确匹配」：
 * 只认这首歌**自己的** .lrc 文件 —— 同一条音乐库记录登记的 lrcRel、或与本地音频同名的 .lrc，
 * 不按歌名/歌手去网上模糊搜（那正是「歌词对不上」的来源）。
 *
 * 优先级：
 *   1. store 记录里登记的 lrcRel（User 可能用歌词校准/歌曲自检修过偏移或换过词）
 *   2. 本地音频同目录、同名 .lrc（老记录没登记 lrcRel 也能命中）
 *   3. store 记录里音频路径对应的同名 .lrc（哪怕这次是从试听缓存起播的）
 * 返回 { lrc, path, source:'local' }；没有或内容无效返回 null。
 */
function localLyricFor(song, localPath) {
  const candidates = [];
  const push = (p) => { if (p && !candidates.some((x) => x.toLowerCase() === String(p).toLowerCase())) candidates.push(p); };
  let rec = null;
  if (song && song.id != null) {
    try { rec = store.find(String(song.id)); } catch (e) { rec = null; }
  }
  if (rec) {
    if (rec.lrcRel) { try { push(store.absOf(rec.lrcRel)); } catch (e) { /* 忽略 */ } }
    if (rec.rel) { try { push(store.absOf(rec.rel).replace(/\.[^.]+$/, '.lrc')); } catch (e) { /* 忽略 */ } }
  }
  if (localPath) push(String(localPath).replace(/\.[^.\\/]+$/, '.lrc'));
  for (const abs of candidates) {
    const lrc = readLrcFile(abs);
    if (lrc) return { lrc, path: abs, file: path.basename(abs), source: 'local' };
  }
  return null;
}

/** 该来源是否有歌词能力 */
function canFetch(platform) {
  return platform === 'netease' || platform === 'qishui';
}

/** F8：多源聚合（惰性 require，避免与本模块形成加载环） */
async function aggregate(song, opts) {
  try {
    const sources = require('./lyrics-sources');
    const cfg = config.load().lyrics || {};
    return await sources.fetchBest(song, {
      sources: cfg.sources,
      lrcApiBase: cfg.lrcApiBase,
      timeoutMs: cfg.timeoutMs,
      mergeTranslation: opts.mergeTranslation !== false,
    });
  } catch (e) {
    log.debug(`多源歌词聚合失败：${e.message}`);
    return null;
  }
}

/**
 * @param {object} song 归一化歌曲（至少要有 id 与 _platform）
 * @param {object} [opts] { mergeTranslation, enhanced }
 * @returns {Promise<{lrc, translated, romaji, lyricist, composer, source} | null>}
 */
async function fetchLyrics(song, opts = {}) {
  if (!song || !song.id) return null;
  // 来源判定：优先 song._platform；缺省时（典型：网页「音乐库」点 ▶ 只传 id/name）
  // 先看 id 前缀（qq:/kuwo:/kugou:/migu:/qishui:/bili:），再查 store 登记过的 lyricSource。
  // 以前一律按 netease 兜底：拿别家 id 去问网易歌词，偶尔就命中一首不相干的歌。
  let platform = String(song._platform || '').trim().toLowerCase();
  if (!platform) {
    const pref = /^(qq|kuwo|kugou|migu|qishui|bili)\s*:/i.exec(String(song.id));
    if (pref) platform = pref[1].toLowerCase();
  }
  if (!platform) {
    try {
      const rec = store.find(String(song.id));
      if (rec && rec.lyricSource) platform = String(rec.lyricSource).toLowerCase();
    } catch (e) { /* store 不可用按 netease 兜底 */ }
  }
  if (!platform) platform = 'netease';

  // F8：aggregate = 一上来就并发多源择优；fallback = 本机平台源拿不到时才聚合
  const mode = opts.multiSource === true ? 'aggregate'
    : opts.multiSource === 'fallback' ? 'fallback'
      : ((config.load().lyrics || {}).mode || 'primary');
  const fallback = async (r) => (r || mode !== 'fallback' ? r : aggregate(song, opts));
  if (mode === 'aggregate') {
    const agg = await aggregate(song, opts);
    return agg ? { ...agg, source: agg.source || 'aggregate' } : null;
  }

  if (platform === 'netease') {
    // 网易歌词接口以数字 id 为键：第三方平台 id / 本地导入的 file:… 拿去问只会串到别的歌，
    // 宁可不给歌词，也不要推一首不相干的词到 AMLL。
    if (!/^\d+$/.test(String(song.id))) {
      log.debug(`不是网易数字 id，跳过在线歌词（${song.id}）`);
      return fallback(null);
    }
    try {
      return fallback(await netease.lyric(song.id, { mergeTranslation: opts.mergeTranslation !== false }));
    } catch (e) {
      log.debug(`网易歌词获取失败（${song.id}）：${e.message}`);
      return fallback(null);
    }
  }

  if (platform === 'qishui') {
    try {
      const r = await qishui.lyric(song.id, { enhanced: !!opts.enhanced });
      if (!r.lrc) return fallback(null);
      // 与网易歌词一样走同一套清洗（统一时间戳、去掉版权尾行），保证写进文件里的格式一致
      let lrc = r.lrc;
      try {
        const cleaned = lyricClean.normalize(r.lrc, { offsetMs: 0 });
        if (cleaned && cleaned.lrc) lrc = cleaned.lrc;
      } catch (e) { /* 清洗失败就用原始转换结果 */ }
      return fallback({
        lrc,
        raw: r.qrc,
        original: r.qrc,
        translated: '',
        romaji: '',
        lyricist: '',
        composer: '',
        source: 'qishui',
        qrc: r.qrc,
      });
    } catch (e) {
      log.warn(`汽水歌词获取失败（${song.id}）：${e.message}`);
      return fallback(null);
    }
  }

  log.debug(`来源 ${platform} 暂无歌词能力，跳过（避免用错 id 写错词）`);
  return fallback(null);
}

module.exports = { fetchLyrics, canFetch, localLyricFor, readLrcFile, decodeLrc };
