'use strict';
/** ops/errors/extra —— 错误日志查找与统计 */
const { define, s } = require('../_helpers');

module.exports = [
  define('errors.find', 'errors', '查失败记录', {
    id: s('歌曲 id', { required: true }),
  }, (ctx, p) => ({ ok: true, data: ctx.errorlog.find(p.id) || null })),
  define('errors.stats', 'errors', '失败统计', {}, (ctx) => ({ ok: true, data: ctx.errorlog.stats() })),
];
