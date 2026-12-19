'use strict';
/** ops/fm/* —— 私人FM推送（一键开台 / 自动续推 / 手动推一批），CLI / WebUI / 程序化共用 */
const { define, b, s } = require('../_helpers');

module.exports = [
  define('fm.start', 'fm', '私人FM一键开台', {
    play: b('立即播新推的第一首', { default: true }),
  }, async (ctx, p) => {
    const fm = ctx.fm;
    return fm.start({ play: p.play });
  }, {
    desc: '拉一批私人FM歌曲入列并开始播放，同时打开自动续推（队列剩余不足时自动补新歌）',
    cli: 'fm',
  }),
  define('fm.stop', 'fm', '关闭私人FM自动续推', {}, (ctx) => ctx.fm.disable(), { cli: 'fm' }),
  define('fm.status', 'fm', '私人FM续推状态', {}, (ctx) => ctx.fm.status(), { cli: 'fm' }),
  define('fm.push', 'fm', '手动再推一批私人FM', {}, (ctx) => ctx.fm.push(), {
    desc: '不打断正在播的歌，往队尾再补一批私人FM新歌',
    cli: 'fm',
  }),
  define('fm.personalFm', 'fm', '拉取私人FM原始列表', {}, (ctx) => ctx.netease.personalFm()),
  define('fm.trash', 'fm', '私人FM垃圾桶（不喜欢）', {
    id: s('歌曲 id', { required: true }),
    time: { type: 'number', default: 25, desc: '标记时长（秒，官方默认 25）' },
  }, (ctx, p) => ctx.netease.fmTrash(p.id, p.time), { desc: '标记后短期内不再推这首歌' }),
];
