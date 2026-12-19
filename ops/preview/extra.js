'use strict';
/** ops/preview/extra —— 试听播放控制与 AMLL 连接器（CLI / WebUI / 程序化入口共用） */
const { define, s, n, b, obj } = require('../_helpers');

module.exports = [
  define('preview.play', 'preview', '播放一首歌', {
    song: obj('歌曲对象（留空则按 id 查详情）'),
    id: s('歌曲 id'),
    quality: s('试听音质'),
    source: s('指定音源'),
    reqId: s('链路号（写入试听会话）', { default: '' }),
  }, async (ctx, p) => {
    let song = p.song;
    if (!song && p.id) {
      const d = await ctx.netease.songDetail([String(p.id)]);
      song = d && d[0];
    }
    if (!song) return { ok: false, error: '缺少 song 或 id' };
    const traceId = p.reqId || (ctx.logger && ctx.logger.currentContext && ctx.logger.currentContext().reqId) || '';
    const r = await ctx.preview.play(song, {
      quality: p.quality, source: p.source, reqId: traceId || undefined,
    });
    return r && r.ok === false ? r : { ok: true, data: r };
  }, { cli: 'play' }),

  define('preview.pause', 'preview', '暂停试听', {}, (ctx) => ctx.preview.pause({ from: 'ops' }), { cli: 'pp' }),
  define('preview.resume', 'preview', '继续试听', {}, async (ctx) => ctx.preview.resume({ from: 'ops' }), { cli: 'pp' }),
  define('preview.toggle', 'preview', '播放/暂停切换', {}, async (ctx) => ctx.preview.toggle({ from: 'ops' }), { cli: 'pp' }),
  define('preview.seek', 'preview', '跳转进度', {
    positionMs: n('位置（毫秒）', { required: true, min: 0 }),
  }, async (ctx, p) => {
    const r = await ctx.preview.seek(p.positionMs, { from: 'ops' });
    return r && r.ok === false ? r : { ok: true, data: r };
  }, { cli: 'seek' }),
  define('preview.volume', 'preview', '设置音量', {
    volume: n('音量 0~1', { required: true, min: 0, max: 1 }),
  }, async (ctx, p) => {
    const r = await ctx.preview.setVolume(p.volume, { from: 'ops' });
    return r && r.ok === false ? r : { ok: true, data: r };
  }, { cli: 'vol' }),
  define('preview.notePlayed', 'preview', '记录重复播放', {}, (ctx) => {
    ctx.preview.notePlayed();
    return { ok: true, data: null };
  }),
  define('preview.setAmllCoverVersion', 'preview', '切换 AMLL 动态封面版本', {
    version: s('apple / spotify', { required: true, enum: ['apple', 'spotify'] }),
  }, (ctx, p) => ({ ok: true, data: ctx.preview.setAmllCoverVersion(p.version) }), { cli: 'cover' }),
  define('preview.reconnectAmll', 'preview', '重连 AMLL', {
    opts: obj('附加选项', { default: {} }),
  }, (ctx, p) => {
    const r = ctx.preview.reconnectAmll(p.opts);
    return r && r.ok === false ? r : { ok: true, data: r };
  }, { cli: 'amll' }),
  define('preview.testAmll', 'preview', 'AMLL 测试推送', {}, (ctx) => ({ ok: true, data: ctx.preview.testAmll() }), { cli: 'amll' }),
  define('preview.openStream', 'preview', '打开试听音频流', {
    range: s('HTTP Range 头'),
  }, (ctx, p) => ({ ok: true, data: ctx.preview.openStream(p.range) })),

  define('preview.amllConfig', 'preview', 'AMLL 连接配置', {
    patch: obj('要改的配置（enabled/url/port/autoReconnect）'),
  }, (ctx, p) => {
    const cfg = ctx.config.load();
    if (!p.patch) {
      return { ok: true, data: { config: (cfg.preview || {}).amll || {}, status: ctx.amll.status() } };
    }
    const next = { ...((cfg.preview || {}).amll || {}) };
    const b = p.patch;
    if (b.enabled !== undefined) next.enabled = !!b.enabled;
    if (b.url !== undefined) next.url = String(b.url || '').trim();
    if (b.port !== undefined) {
      const port = Number(b.port) || 0;
      next.port = port > 0 && port <= 65535 ? port : 0;
    }
    if (b.autoReconnect !== undefined) next.autoReconnect = !!b.autoReconnect;
    ctx.config.save({ preview: { amll: next } });
    if (next.enabled) {
      const r = ctx.amll.connect(next.url, { enabled: true });
      if (r && r.ok === false) {
        return { ok: false, error: r.error, data: { config: next, status: ctx.amll.status() } };
      }
    } else {
      ctx.amll.disconnect();
    }
    return { ok: true, data: { config: next, status: ctx.amll.status() } };
  }, { cli: 'amll' }),
  define('amll.status', 'amll', 'AMLL 连接状态', {}, (ctx) => ({ ok: true, data: ctx.amll.status() }), { cli: 'amll' }),
  define('amll.connect', 'amll', '连接 AMLL', {
    url: s('WebSocket 地址'),
    opts: obj('附加选项', { default: {} }),
  }, (ctx, p) => {
    const r = ctx.amll.connect(p.url, p.opts);
    return r && r.ok === false ? r : { ok: true, data: r };
  }, { cli: 'amll' }),
  define('amll.reconnect', 'amll', '强制重连 AMLL', {
    opts: obj('附加选项', { default: {} }),
  }, (ctx, p) => {
    const r = ctx.amll.reconnect(p.opts);
    return r && r.ok === false ? r : { ok: true, data: r };
  }, { cli: 'amll' }),
  define('amll.disconnect', 'amll', '断开 AMLL', {
    opts: obj('附加选项', { default: {} }),
  }, (ctx, p) => {
    const r = ctx.amll.disconnect(p.opts);
    return r && r.ok === false ? r : { ok: true, data: r };
  }, { cli: 'amll' }),
  define('amll.command', 'amll', '向 AMLL 发控制指令', {
    command: obj('指令对象', { required: true }),
  }, (ctx, p) => ({ ok: true, data: ctx.amll.sendCommand(p.command) }), { cli: 'amll' }),
  define('amll.clear', 'amll', '清空 AMLL 显示', {
    opts: obj('附加选项', { default: {} }),
  }, (ctx, p) => ({ ok: true, data: ctx.amll.clear(p.opts) }), { cli: 'amll' }),
];
