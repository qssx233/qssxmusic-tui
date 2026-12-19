'use strict';
/** ops/lyric/batch —— F8 批量补歌词：启动 / 查询 / 取消后台任务 */
const { define, s, n, b, arr } = require('../_helpers');

function fail(error) { return { ok: false, error }; }

module.exports = [
  define('lyrics.batchStart', 'lyric', '批量补歌词', {
    mode: s('missing（只补缺词）/ all（全部重取并择优）', { default: 'missing' }),
    rels: arr('限定音乐库相对路径或 id（留空=全库）'),
    limit: n('最多处理多少首（0=不限）', { default: 0, min: 0 }),
    concurrency: n('并发数（暂无独立开关，用配置里的 lyrics.batchConcurrency）', { default: 0 }),
    embed: b('同时回写音频内嵌歌词标签', { default: false }),
    dryRun: b('只统计不写文件', { default: false }),
  }, (ctx, p) => {
    const mode = p.mode === 'all' ? 'all' : 'missing';
    const job = ctx.lyricsBatch.start({
      mode, rels: p.rels || [], limit: p.limit || 0,
      embed: !!p.embed, dryRun: !!p.dryRun,
    });
    return { ok: true, data: { job } };
  }),

  define('lyrics.batchStatus', 'lyric', '批量补歌词进度', {
    id: s('任务 id', { required: true, nonEmpty: true }),
  }, (ctx, p) => {
    const job = ctx.lyricsBatch.status(p.id);
    return job ? { ok: true, data: { job } } : fail('任务不存在');
  }),

  define('lyrics.batchList', 'lyric', '批量补歌词任务列表', {}, (ctx) => ({
    ok: true, data: { jobs: ctx.lyricsBatch.list() },
  })),

  define('lyrics.batchCancel', 'lyric', '取消批量补歌词', {
    id: s('任务 id', { required: true, nonEmpty: true }),
  }, (ctx, p) => {
    const cancelled = ctx.lyricsBatch.cancel(p.id);
    return { ok: cancelled, data: { cancelled }, error: cancelled ? undefined : '任务不存在或已结束' };
  }),
];
