'use strict';
/** ops/errors/list —— 下载失败错误日志列表 */
module.exports = {
  name: 'errors.list',
  domain: 'errors',
    cli: 'errors',
  title: '错误日志列表',
  desc: '列出持久化的下载失败记录与统计',
  params: {},
  run(ctx) {
    return { ok: true, data: { items: ctx.errorlog.list(), stats: ctx.errorlog.stats() } };
  },
};
