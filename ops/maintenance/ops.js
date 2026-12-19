'use strict';
/**
 * 维护工具 ops（ops/maintenance/ops.js）
 *
 * 把 tools/ 里四个只能命令行跑的脚本接成 ops（WebUI / CLI / 程序化调用共用）：
 *   maintenance.albumOrganize  专辑整理（默认 dry-run）
 *   maintenance.fileIntegrity  文件完整性检测
 *   maintenance.lrcAudit       LRC 歌词体检
 *   maintenance.lrcFix         按清单修 LRC（默认 dry-run）
 *   maintenance.jobs           最近的后台维护任务
 *   maintenance.job            单个任务详情
 *   maintenance.cancel         取消运行中的任务
 *   maintenance.tools          可用工具清单
 *
 * 四个运行类操作都是「起后台子进程 → 立即返回 job 快照」，前端/CLI 用 maintenance.job 轮询结果。
 */
const { define, s, n, b } = require('../_helpers');

module.exports = [
  define('maintenance.albumOrganize', 'maintenance', '专辑整理（tools/album-organize）', {
    dir: s('待整理的歌手 / 专辑目录（绝对路径，或相对下载目录）', { required: true, nonEmpty: true }),
    artist: s('歌手名（按名字搜官方专辑；与 artistId 二选一）'),
    artistId: n('歌手 id（已知时直接指定，更准）', { integer: true, min: 1 }),
    apply: b('true=真改（改名/移动/改标签）；默认 false 只出方案（dry-run）', { default: false }),
    keepNames: b('不改文件名（默认统一成「歌手 - 歌名.ext」）', { default: false }),
    noTag: b('只移动不改标签', { default: false }),
    noMove: b('只改标签不移动文件', { default: false }),
    refresh: b('重拉官方专辑缓存', { default: false }),
    conc: n('标签改写并发（1~8，默认 3）', { integer: true, min: 1, max: 8 }),
    delay: n('官方接口请求间隔毫秒（默认 800）', { integer: true, min: 0, max: 10000 }),
  }, (ctx, p) => {
    const job = ctx.maintenance.startAlbumOrganize(p);
    return { job: ctx.maintenance.getJob(job.id) };
  }, { desc: '起后台任务跑 tools/album-organize.js：先出方案（plan JSON），apply=true 才真正移动/改标签/改名' }),

  define('maintenance.fileIntegrity', 'maintenance', '文件完整性检测（tools/file-integrity）', {
    dir: s('待检测的音乐目录', { required: true, nonEmpty: true }),
    deep: b('整段解码（慢但最彻底）；默认只抽三段', { default: false }),
    conc: n('并发数（1~16，默认 6）', { integer: true, min: 1, max: 16 }),
  }, (ctx, p) => {
    const job = ctx.maintenance.startFileIntegrity(p);
    return { job: ctx.maintenance.getJob(job.id) };
  }, { desc: '起后台任务跑 tools/file-integrity.js，结果清单写到 data/integrity-<时间>.json' }),

  define('maintenance.lrcAudit', 'maintenance', '歌词体检（tools/lrc-audit）', {
    dir: s('待体检的音乐目录', { required: true, nonEmpty: true }),
  }, (ctx, p) => {
    const job = ctx.maintenance.startLrcAudit(p);
    return { job: ctx.maintenance.getJob(job.id) };
  }, { desc: '只读扫描 .lrc：编码 / 无时间戳 / 广告行 / 署名行 / 越界 / 乱序等，清单写到 data/lrc-plan-<时间>.json' }),

  define('maintenance.lrcFix', 'maintenance', '歌词修复（tools/lrc-fix）', {
    plan: s('歌词体检清单路径（省略 = 用 data 下最新一份 lrc-plan*.json）'),
    apply: b('true=真改（原文件先备份到 data/lrc-backup-<时间>/）；默认 false 只出方案', { default: false }),
    only: s('只处理某类问题：all / bom / credits / promo / overflow / dup', { default: 'all' }),
  }, (ctx, p) => {
    const job = ctx.maintenance.startLrcFix(p);
    return { job: ctx.maintenance.getJob(job.id) };
  }, { desc: '按体检清单修 LRC：去 BOM、剥署名/广告行、丢越界行、去重' }),

  define('maintenance.jobs', 'maintenance', '维护任务列表', {
    tool: s('只看某个工具的任务'),
    limit: n('最多返回条数（1~30，默认 10）', { integer: true, min: 1, max: 30 }),
  }, (ctx, p) => ({ jobs: ctx.maintenance.listJobs(p), tools: ctx.maintenance.toolsInfo() })),

  define('maintenance.job', 'maintenance', '维护任务详情', {
    id: s('任务 id', { required: true, nonEmpty: true }),
  }, (ctx, p) => {
    const job = ctx.maintenance.getJob(p.id);
    if (!job) return { ok: false, error: '任务不存在（可能进程重启过，内存里的任务记录已清空）', code: 'ENOENT' };
    return { job };
  }),

  define('maintenance.cancel', 'maintenance', '取消维护任务', {
    id: s('任务 id', { required: true, nonEmpty: true }),
  }, (ctx, p) => ctx.maintenance.cancelJob(p.id)),

  define('maintenance.tools', 'maintenance', '维护工具清单', {}, (ctx) => ({ tools: ctx.maintenance.toolsInfo() })),
];
