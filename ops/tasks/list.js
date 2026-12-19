'use strict';
/** ops/tasks/list —— 任务列表 / 单个任务 / 取消任务（三个动作同域，CLI 与 HTTP 共用） */
module.exports = [
  {
    name: 'tasks.list',
    domain: 'tasks',
    cli: 'tasks',
    title: '任务列表',
    desc: '列出下载任务快照（含已完成与已取消）',
    params: {},
    run(ctx) {
      return { ok: true, data: { tasks: ctx.manager.list() } };
    },
  },
  {
    name: 'tasks.get',
    domain: 'tasks',
    cli: ['tasks', 'jobs'],
    title: '任务详情',
    desc: '按 taskId 查询任务快照',
    params: { id: { type: 'string', required: true, nonEmpty: true, desc: '任务 id' } },
    run(ctx, { id }) {
      const task = ctx.manager.get(id);
      return { ok: !!task, data: { task: task || null }, error: task ? undefined : '任务不存在' };
    },
  },
  {
    name: 'tasks.cancel',
    domain: 'tasks',
    cli: 'cancel',
    title: '取消任务',
    desc: '取消运行中的下载任务，返回取消后的状态',
    params: { id: { type: 'string', required: true, nonEmpty: true, desc: '任务 id' } },
    run(ctx, { id }) {
      const t = ctx.manager.get(id);
      if (!t) return { ok: false, error: '任务不存在' };
      const cancelled = ctx.manager.cancel(id);
      // manager.get() 返回的是快照，取消后要重新取一次才拿到 cancelled 状态
      const after = ctx.manager.get(id);
      return { ok: true, data: { cancelled, status: (after && after.status) || t.status } };
    },
  },
  {
    name: 'tasks.resume',
    domain: 'tasks',
    cli: 'resume',
    title: '继续未完成任务',
    desc: '从落盘快照继续一个中断/取消的任务，只下载还没处理过的歌曲（复用 .part 断点）',
    params: { id: { type: 'string', required: true, nonEmpty: true, desc: '任务 id' } },
    run(ctx, { id }) {
      const t = ctx.manager.get(id);
      if (!t) return { ok: false, error: '任务不存在' };
      const resumed = ctx.manager.resume(id);
      const after = ctx.manager.get(id);
      return {
        ok: resumed,
        data: { resumed, status: (after && after.status) || t.status, task: after || null },
        error: resumed ? undefined : '任务正在运行或没有待续传的歌曲',
      };
    },
  },
  {
    name: 'tasks.remove',
    domain: 'tasks',
    title: '移除任务快照',
    desc: '从内存与磁盘删除一个已结束的任务记录（不删除已下载的文件）',
    params: { id: { type: 'string', required: true, nonEmpty: true, desc: '任务 id' } },
    run(ctx, { id }) {
      const removed = ctx.manager.remove(id);
      return { ok: removed, data: { removed }, error: removed ? undefined : '任务不存在或仍在运行' };
    },
  },
];
