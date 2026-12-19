'use strict';
/**
 * 订阅追更 + 定时调度 ops（ops/scheduler/ops.js）
 *   subscriptions.list / subscriptions.add / subscriptions.remove / subscriptions.check
 *   scheduler.status / scheduler.run
 */
const { define, s, n, b } = require('../_helpers');

module.exports = [
  define('subscriptions.list', 'subscriptions', '订阅追更列表', {}, (ctx) => ({
    items: ctx.subscriptions.list(), stats: ctx.subscriptions.stats(),
  }), { desc: '列出收藏歌单 / 关注歌手的追更订阅及其上次检查结果' }),

  define('subscriptions.add', 'subscriptions', '新增追更订阅', {
    type: s('订阅类型：playlist（歌单）或 artist（歌手）', { enum: ['playlist', 'artist'], default: 'playlist' }),
    targetId: s('歌单 id 或歌手 id', { required: true, nonEmpty: true }),
    name: s('自定义备注名（省略则取歌单名 / 歌手名）'),
    autoDownload: b('发现新歌自动下载（默认 true）'),
  }, async (ctx, p) => ctx.subscriptions.add({ netease: ctx.netease }, p),
  { desc: '订阅时拉一次当前曲目作为基线，之后只把新出现的曲目入队下载；重复订阅会刷新基线' }),

  define('subscriptions.remove', 'subscriptions', '取消追更订阅', {
    key: s('订阅 key（playlist:<id> / artist:<id>，也可只写 id）', { required: true, nonEmpty: true }),
  }, (ctx, p) => ctx.subscriptions.remove(p.key)),

  define('subscriptions.check', 'subscriptions', '立即检查订阅更新', {
    key: s('只检查某一个订阅（省略 = 全部）'),
  }, async (ctx, p) => ctx.subscriptions.check({ netease: ctx.netease, manager: ctx.manager }, { key: p.key || '' }),
  { desc: '逐个拉取订阅对象的最新曲目，新曲目按设置自动建下载任务' }),

  define('scheduler.status', 'scheduler', '定时任务状态', {}, (ctx) => ctx.scheduler.status(),
  { desc: '调度器开关、下次运行时间、上次运行结果（订阅追更 / 缓存清理 / 定时自检）' }),

  define('scheduler.run', 'scheduler', '立即运行定时任务', {
    task: s('要运行的任务：subs（订阅追更）/ cache（缓存清理）/ check（自检）/ all', { enum: ['subs', 'cache', 'check', 'all'], default: 'all' }),
  }, async (ctx, p) => {
    const r = await ctx.scheduler.runNow(p.task);
    return r;
  }, { desc: '手动触发调度器里的任务；cache 会淘汰 data/cache/audio 超额部分并清 data/browser-profile 垃圾，check 对音乐库跑 song-sync' }),
];
