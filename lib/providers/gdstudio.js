'use strict';

/**
 * GD Studio 多音源网关（music.gdstudio.xyz）
 * 一个聚合多个音乐平台的第三方 API，支持跨平台搜索 + 直链解析。
 *
 * 接口（来自 https://music-api.gdstudio.xyz/api.php 官方文档）：
 *   types=search  &source=<src>&name=<kw>&count=N&pages=P
 *     -> [{ id, name, artist[], album, pic_id, url_id, lyric_id, source }]
 *   types=url     &source=<src>&id=<id>&br=<128|192|320|740|999>
 *     -> { url, br, size, from }
 *   types=lyric   &source=<src>&id=<id>  -> { lyric, tlyric }
 *
 * 当前可用音源：netease、joox、bilibili（动态变化）。
 * 限流：5 分钟内不超过 50 次请求。
 *
 * 与 UNM 内置 pyncmd 的区别：pyncmd 只写死 types=url&source=netease 查网易云直链，
 * 本模块完整利用 search 多音源能力——在 netease/joox/bilibili 里按「歌名+歌手」
 * 搜索，打分挑最像的，再逐个解析直链，对网易云付费/无版权曲有更强兜底。
 */
const https = require('https');
const { URL } = require('url');

const DEFAULT_BASE_URL = 'https://music-api.gdstudio.xyz';
// 默认搜索的音源顺序（GD Studio 当前可用源）
const DEFAULT_SOURCES = ['netease', 'joox', 'bilibili'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

/**
 * 熔断器：GD Studio 是免费第三方网关，服务器过载/被风控时会持续返回 503。
 * 若仍逐曲目、逐源反复重试，只会加剧风控并刷屏、拖慢整批下载。
 * 这里用一个进程级熔断器：连续命中 503/超时达到阈值后进入冷却期，
 * 期间对 GD Studio 的一切请求直接短路为「静默失败」，不再真实发起网络请求。
 */
const circuit = {
  failCount: 0,
  openUntil: 0,
  THRESHOLD: 3, // 连续失败阈值
  COOLDOWN: 5 * 60 * 1000, // 冷却 5 分钟（与上游「5 分钟 50 次」限流窗口对齐）
};
/** 是否处于熔断打开状态 */
function isOpen() {
  if (Date.now() < circuit.openUntil) return true;
  // 冷却期已过，重置计数，允许再试
  if (circuit.openUntil && Date.now() >= circuit.openUntil) {
    circuit.failCount = 0;
    circuit.openUntil = 0;
  }
  return false;
}
/** 记录一次失败；达到阈值则打开熔断 */
function recordFailure() {
  circuit.failCount += 1;
  if (circuit.failCount >= circuit.THRESHOLD) {
    circuit.openUntil = Date.now() + circuit.COOLDOWN;
    circuit.failCount = 0;
    console.warn(`[gdstudio] 连续失败，熔断 ${circuit.COOLDOWN / 60000} 分钟（期间跳过 GD Studio，改用其他音源）`);
  }
}
/** 记录一次成功，重置计数 */
function recordSuccess() {
  circuit.failCount = 0;
  circuit.openUntil = 0;
}

/** GET 请求 JSON，带超时、重定向、熔断标记 */
function requestJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.get(u, {
      headers: { 'User-Agent': UA, Accept: 'application/json', Referer: `${u.origin}/` },
      timeout: options.timeout || 8000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return requestJson(new URL(res.headers.location, u).href, options).then(resolve, reject);
      }
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        // GD Studio 被限流/过载时返回 503 或 HTML。用带 code 的错误标记，供熔断器与调用方识别。
        if (res.statusCode === 503 || res.statusCode === 429) {
          const err = new Error('GD Studio 服务繁忙(503)');
          err.code = 'GDSTUDIO_503';
          return reject(err);
        }
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(text)); } catch (e) { reject(new Error('GD Studio 响应不是 JSON')); }
      });
    });
    req.on('timeout', () => {
      const err = new Error('GD Studio 请求超时');
      err.code = 'GDSTUDIO_TIMEOUT';
      req.destroy(err);
    });
    req.on('error', (e) => reject(e));
  });
}

/** 归一化：去掉大小写/空白/标点，用于模糊比对歌名与歌手 */
function norm(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_()（）\[\]《》【】.,·'"，。！!？?\/\\:：;；]/g, '');
}

/**
 * 按「歌名 + 歌手 + 时长」给搜索结果打分，挑最像目标的那几首。
 * GD Studio 的 search 返回条目字段：{ id, name, artist[], album, source }
 */
function pickBest(tracks, song) {
  const name = norm(song && song.name);
  const artist = norm(song && (song.artistText || (song.artists || [])[0]));
  return (tracks || []).map((t) => {
    const tName = norm(t.name);
    const tArtist = norm(Array.isArray(t.artist) ? t.artist.join('') : t.artist);
    let score = 0;
    if (tName === name) score += 60;
    else if (tName && name && (tName.includes(name) || name.includes(tName))) score += 40;
    if (artist && tArtist && (tArtist.includes(artist) || artist.includes(tArtist))) score += 20;
    // 歌手精确命中且歌名也命中时再加权重
    if (tName === name && artist && tArtist === artist) score += 10;
    return { ...t, _score: score };
  }).filter((t) => t._score > 0).sort((a, b) => b._score - a._score);
}

function makeClient(options = {}) {
  const baseUrl = String(options.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
  // 超时：GD Studio 是第三方免费网关，挂掉时不应拖慢整批下载。
  // 默认 8 秒（而非 20 秒），既给正常响应留足时间，又不让「无响应」卡太久。
  const timeout = Number(options.timeout) || 8000;
  // 搜索音源顺序；留空用默认
  const sources = (Array.isArray(options.sources) && options.sources.length)
    ? options.sources
    : DEFAULT_SOURCES;

  return {
    name: 'gdstudio',
    /**
     * 在指定 GD Studio 音源里搜索关键词，返回聚合结果（带 source 标记）。
     */
    async search(keyword, sourceList) {
      const q = String(keyword || '').trim();
      if (!q) return [];
      // 熔断打开时直接静默返回，不再真实请求（避免持续撞 503）
      if (isOpen()) return [];
      const list = (sourceList && sourceList.length) ? sourceList : sources;
      const results = [];
      let saw503 = false;
      // 逐个源搜索（顺序优先，避免一次并发打满限流）
      for (const src of list) {
        try {
          const data = await requestJson(
            `${baseUrl}/api.php?types=search&source=${encodeURIComponent(src)}&name=${encodeURIComponent(q)}&count=20`,
            { timeout }
          );
          recordSuccess();
          if (Array.isArray(data)) {
            for (const item of data) results.push({ ...item, source: src });
          }
        } catch (e) {
          // 单个源搜索失败不致命，继续下一个源。
          // 503/限流属上游过载：记一次熔断失败并静默跳过（不再刷屏 3 行），
          // 其余错误保持原有单行 warn。
          if (e && (e.code === 'GDSTUDIO_503' || e.code === 'GDSTUDIO_TIMEOUT' || /503|429|繁忙|超时|timeout/i.test(String(e.message)))) {
            saw503 = true;
            recordFailure();
            if (isOpen()) break; // 已触发熔断，其余源不再白试
          } else {
            console.warn(`[gdstudio] ${src} 搜索失败：${e.message}`);
          }
        }
      }
      // 整轮都没成功且主要是 503 导致时，给一条汇总提示（只一次，不刷屏）
      if (saw503 && results.length === 0) {
        console.warn('[gdstudio] 上游服务繁忙(503)，本次搜索降级跳过');
      }
      return results;
    },

    /**
     * 解析某条搜索结果的直链。返回 { url, br, size } 或抛错。
     * br 取 320（MP3 高质量），拿不到再降 128。
     */
    async resolve(item, br = 320) {
      // 熔断打开时直接抛错，走下一个音源兜底
      if (isOpen()) throw new Error('GD Studio 熔断中，已跳过');
      const id = typeof item === 'object' ? item.id : item;
      const src = typeof item === 'object' ? (item.source || 'netease') : 'netease';
      if (!id) throw new Error('缺少 GD Studio 曲目 ID');
      const levels = [br, 128];
      let last = null;
      for (const lv of levels) {
        try {
          const data = await requestJson(
            `${baseUrl}/api.php?types=url&source=${encodeURIComponent(src)}&id=${encodeURIComponent(id)}&br=${lv}`,
            { timeout }
          );
          recordSuccess();
          // br > 0 且有 url 才算成功；br 为 0/-1 表示该源无可用资源
          if (data && data.url && Number(data.br) > 0) {
            return {
              url: data.url,
              br: Number(data.br) || 0,
              size: Number(data.size) || 0,
              source: src,
            };
          }
          last = new Error(`${src} 无可用直链（br=${data && data.br}）`);
          break; // 明确无资源，不用重试
        } catch (e) {
          last = e;
          // 503/限流/超时是上游过载：记一次熔断失败，直接放弃（退避重试只会浪费时间和加剧风控）。
          if (e && (e.code === 'GDSTUDIO_503' || e.code === 'GDSTUDIO_TIMEOUT' || /503|429|繁忙|超时|timeout/i.test(String(e.message)))) {
            recordFailure();
            break;
          }
          // 其它错误（网络抖动等）放弃该码率
          break;
        }
      }
      throw last || new Error('GD Studio 未返回直链');
    },
  };
}

module.exports = { makeClient, pickBest, DEFAULT_BASE_URL, DEFAULT_SOURCES };
