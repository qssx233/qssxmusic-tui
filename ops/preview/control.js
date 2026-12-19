'use strict';
/** ops/preview/* —— 试听控制（状态 / 开始 / 进度 / 停止 / 播放控制），Web 与 CLI 共用同一套编排 */

const status = {
  name: 'preview.status',
  domain: 'preview',
    cli: 'status',
  title: '试听状态',
  desc: '返回当前试听会话状态',
  params: {},
  run(ctx) {
    return { ok: true, data: ctx.preview.status() };
  },
};

const start = {
  name: 'preview.start',
  domain: 'preview',
    cli: 'play',
  title: '开始试听',
  desc: '开始试听一首歌（song 对象或 id）；可在设置里关闭试听功能',
  params: {
    song: { type: 'object', desc: '歌曲对象' },
    id: { type: 'string', desc: '歌曲 id（无 song 时按 id 查详情）' },
    quality: { type: 'string', desc: '试听音质' },
    source: { type: 'string', desc: '指定音源' },
    reqId: { type: 'string', default: '', desc: '链路号（透传到试听会话）' },
  },
  async run(ctx, { song, id, quality, source, reqId }) {
    const cfg = ctx.config.load();
    if ((cfg.preview || {}).enabled === false) return { ok: false, error: '试听功能已在设置里关闭' };
    let target = song;
    if (!target && id) {
      const list = await ctx.netease.songDetail([String(id)]);
      target = list && list[0];
    }
    if (!target) return { ok: false, error: '缺少 song 或 id' };
    const traceId = reqId || (ctx.logger && ctx.logger.currentContext && ctx.logger.currentContext().reqId) || '';
    const data = await ctx.preview.start(target, { quality, source, reqId: traceId });
    return { ok: true, data };
  },
};

const progress = {
  name: 'preview.progress',
  domain: 'preview',
    cli: 'play',
  title: '同步试听进度',
  desc: '把播放位置 / 播放状态同步给试听模块（AMLL 已连接时一并推送）',
  params: {
    positionMs: { type: 'number', default: 0, desc: '播放位置（毫秒）' },
    playing: { type: 'boolean', default: true, desc: '是否播放中' },
  },
  run(ctx, { positionMs, playing }) {
    ctx.preview.progress(positionMs, playing);
    return { ok: true, data: null };
  },
};

const stop = {
  name: 'preview.stop',
  domain: 'preview',
    cli: 'stop',
  title: '停止试听',
  desc: '停止当前试听会话并返回结果',
  params: {},
  run(ctx) {
    return { ok: true, data: ctx.preview.stop() };
  },
};

const control = {
  name: 'preview.control',
  domain: 'preview',
    cli: ['pp', 'stop', 'seek', 'vol'],
  title: '播放控制',
  desc: 'pause / resume / toggle / stop / seek / volume',
  params: {
    action: { type: 'string', required: true, desc: 'pause|resume|toggle|stop|seek|volume' },
    volume: { type: 'number', desc: '音量 0~1' },
    positionMs: { type: 'number', desc: 'seek 位置（毫秒）' },
  },
  async run(ctx, { action, volume, positionMs }) {
    const preview = ctx.preview;
    const a = String(action || '').toLowerCase();
    let r;
    if (a === 'pause') r = await preview.pause({ from: 'web' });
    else if (a === 'resume') r = await preview.resume({ from: 'web' });
    else if (a === 'toggle') r = await preview.toggle({ from: 'web' });
    else if (a === 'stop') r = preview.stop();
    else if (a === 'seek') r = preview.seek(positionMs, { from: 'web' });
    else if (a === 'volume' || a === 'setvolume') r = preview.setVolume(volume, { from: 'web' });
    else {
      return {
        ok: false,
        error: `未知操作：${action || '(空)'}`,
        hint: 'action 只能是 pause / resume / toggle / stop / seek / volume',
      };
    }
    if (r && r.ok === false) return { ok: false, error: r.error };
    return { ok: true, data: { ...r, status: preview.status() } };
  },
};

module.exports = [status, start, progress, stop, control];
