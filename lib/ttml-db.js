'use strict';
/**
 * AMLL TTML DB 取词（F7）：按网易云数字 id 拉逐词歌词，主源失败轮询镜像。
 * 只用于试听推给 AMLL；失败一律静默降级到平台 LRC，绝不让试听因为歌词站挂掉而失败。
 */
const { parseTtml } = require('./ttml');

const DEFAULT_MIRRORS = [
  (id) => `https://raw.githubusercontent.com/amll-dev/amll-ttml-db/refs/heads/main/ncm-lyrics/${id}.ttml`,
  (id) => `https://amll-ttml-db.stevexmh.net/ncm/${id}`,
  (id) => `https://amlldb.bikonoo.com/ncm/${id}`,
  (id) => `https://amll.mirror.dimeta.top/ncm/${id}`,
  (id) => `https://amll-ttml-db.gbclstudio.cn/ncm/${id}`,
];

function mirrorUrls(id, configured = []) {
  const templates = Array.isArray(configured) && configured.length
    ? configured.map((t) => (u) => String(u).replace(/\{id\}/g, id))
    : DEFAULT_MIRRORS;
  return templates.map((t) => t(id));
}

/**
 * @param {string|number} id 网易云数字 id
 * @param {object} [opts] { mirrors, timeoutMs, signal }
 * @returns {Promise<{ttml,lines,raw,source,mirror}|null>}
 */
async function fetchFor(id, opts = {}) {
  if (!/^\d+$/.test(String(id))) return null;
  const timeout = Math.max(300, Math.min(15000, Number(opts.timeoutMs) || 2500));
  const urls = mirrorUrls(String(id), opts.mirrors);
  for (const url of urls) {
    if (opts.signal && opts.signal.aborted) return null;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'netease-local-downloader/1.0', Accept: 'application/xml,text/plain,*/*' },
        signal: opts.signal || AbortSignal.timeout(timeout),
      });
      if (!res.ok) continue;
      const text = await res.text();
      if (!text || text.length > 2 * 1024 * 1024) continue;
      const parsed = parseTtml(text);
      return { ...parsed, mirror: url, source: 'amll-ttml-db' };
    } catch (e) {
      // 镜像挂了/超时/不是 TTML：换下一个，不写日志噪音
    }
  }
  return null;
}

module.exports = { fetchFor, mirrorUrls, DEFAULT_MIRRORS };
