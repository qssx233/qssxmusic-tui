'use strict';
/**
 * ops/errors/redownload —— 重下异常歌曲（支持指定下载源换源）。成功后从错误日志移除。
 */
module.exports = {
  name: 'errors.redownload',
  domain: 'errors',
    cli: 'errors',
  title: '重下失败歌曲',
  desc: '按错误日志记录创建强制重下任务，并把对应记录从错误日志移除',
  params: {
    ids: { type: 'array', required: true, minItems: 1, desc: '要重下的歌曲 id 数组' },
    source: { type: 'string', default: '', desc: '指定音源（留空自动）' },
    quality: { type: 'string', default: '', desc: '指定音质（留空按配置）' },
  },
  async run(ctx, { ids, source, quality }) {
    const { netease, manager, errorlog } = ctx;
    const numeric = [];
    const unresolved = [];
    for (const raw of ids) {
      const sid = String(raw);
      if (/^\d+$/.test(sid)) numeric.push(sid);
      else unresolved.push(sid); // 本地导入无网易 id 的记录，无法换源重下
    }
    if (!numeric.length) {
      return { ok: false, error: '所选歌曲没有网易歌曲 ID，无法重新下载', data: { unresolved } };
    }
    const songs = [];
    for (let i = 0; i < numeric.length; i += 100) {
      const part = numeric.slice(i, i + 100);
      try {
        const detail = await netease.songDetail(part);
        songs.push(...detail);
      } catch (e) { /* 单批失败不阻塞其余 */ }
    }
    if (!songs.length) return { ok: false, error: '歌曲信息获取失败', data: { unresolved } };
    const opts = { force: true };
    if (source) opts.source = source;
    if (quality) opts.quality = quality;
    const label = `重下 ${songs.length} 首${source ? `（换源：${source}）` : ''}`;
    const taskId = manager.createTask(songs, label, '', opts);
    // 失败的歌重新进入下载队列后，从错误日志移除（若再次失败会重新记录）
    errorlog.removeMany(numeric);
    return { ok: true, data: { taskId, total: songs.length, unresolved, removed: numeric.length } };
  },
};
