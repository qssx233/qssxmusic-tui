'use strict';
/** ops/url/resolve —— 解析可下载直链（index.getUrl 与后续 CLI 共用） */
const { define, s, obj } = require('../_helpers');

module.exports = [
  define('url.resolve', 'url', '解析直链', {
    song: obj('歌曲对象', { required: true }),
    quality: s('音质（留空用配置）'),
    source: s('指定音源（留空走自动换源链）'),
  }, async (ctx, p) => {
    const base = ctx.config.load();
    const quality = p.quality || base.quality;
    const r = await ctx.downloader.resolveUrl(p.song, p.source || '', quality);
    return { ok: true, data: r };
  }, { desc: '返回 { url, source, level, headers }' }),
];
