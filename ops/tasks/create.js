'use strict';
/**
 * ops/tasks/create —— 创建下载任务（POST /api/download 与 CLI/程序化调用的共同编排）。
 * songs 里如果是 id（非对象），从最近一次解析结果（ctx.getLastResolved()）补全。
 */
module.exports = {
  name: 'tasks.create',
  domain: 'tasks',
    cli: 'download',
  title: '创建下载任务',
  desc: '创建批量下载任务；歌曲可传对象或 id（id 需在最近解析结果里）',
  params: {
    songs: { type: 'array', required: true, minItems: 1, desc: '歌曲对象或 id 数组' },
    label: { type: 'string', default: '批量下载', desc: '任务名' },
    subDir: { type: 'string', default: '', desc: '输出子目录（整专辑）' },
    force: { type: 'boolean', default: false, desc: '强制重下' },
    source: { type: 'string', default: '', desc: '指定音源' },
    quality: { type: 'string', default: '', desc: '本次音质' },
    album: { type: 'boolean', default: false, desc: '整专辑（动态封面按专辑策略）' },
    cover: { type: 'boolean', desc: '仅显式 false 关闭动态封面' },
    verify: { type: 'boolean', desc: '仅显式 false 关闭下载后自检' },
    reqId: { type: 'string', default: '', desc: '发起请求的链路号（server req.id）' },
  },
  run(ctx, p) {
    let songs = p.songs;
    const resolved = (typeof ctx.getLastResolved === 'function' ? ctx.getLastResolved() : null) || { songs: [] };
    if (typeof songs[0] !== 'object') {
      const map = new Map((resolved.songs || []).map((s) => [String(s.id), s]));
      songs = songs.map((id) => map.get(String(id))).filter(Boolean);
    } else {
      // 前端传来的对象可能是精简版，尝试用最近解析结果里的完整对象补齐
      const map = new Map((resolved.songs || []).map((s) => [String(s.id), s]));
      songs = songs.map((s) => (s && s.id !== undefined ? (map.get(String(s.id)) || s) : s)).filter(Boolean);
    }
    if (!songs.length) {
      return { ok: false, error: '歌曲对象缺失，请先搜索/解析', hint: '先调用 /api/search 或 /api/resolve，再传 id 下载' };
    }
    const { manager } = ctx;
    const taskId = manager.createTask(songs, p.label || '批量下载', p.subDir || '', {
      force: !!p.force,
      source: p.source || '',
      quality: p.quality || '',
      album: !!p.album,
      cover: p.cover === false ? false : undefined,
      verify: p.verify === false ? false : undefined,
      reqId: p.reqId || '',
    });
    const t = manager.get(taskId);
    return {
      ok: true,
      data: {
        taskId,
        total: (t && t.total) || 0,
        skipped: (t && t.skipped) || [],
        duplicates: (t && t.duplicates) || 0,
      },
    };
  },
};
