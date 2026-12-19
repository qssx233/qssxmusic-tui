'use strict';
/**
 * 汽水音乐搜索 provider。
 *
 * 只是把 lib/qishui.js 的返回套进平台统一契约（{ items, total }）：
 *   - items 已归一化，字段与网易 song 对齐，另带 _platform / _platformName
 *   - 不带歌词（歌词几十 KB/首，塞进搜索结果会让 /api/platform/search 变慢）；
 *     下载时由 lib/lyrics.js 按 id 单独取，所以「汽水下的歌用汽水歌词」是必然的。
 */
const qishui = require('../../qishui');

async function search(keyword, opts = {}) {
  const r = await qishui.search(keyword, {
    limit: Number(opts.limit) || 10,
    page: Number(opts.page) || 1,
  });
  return { items: r.items, total: r.total, hasMore: r.hasMore };
}

module.exports = { id: 'qishui', name: '汽水音乐', search, experimental: false };
