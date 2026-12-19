'use strict';
/** ops/errors/remove —— 删除错误日志：单条 / 批量 / 清空 */
module.exports = {
  name: 'errors.remove',
  domain: 'errors',
    cli: 'errors',
  title: '删除失败记录',
  desc: '删除单条（id）或批量（ids）失败记录；all=true 清空全部',
  params: {
    id: { type: 'string', desc: '单条 id' },
    ids: { type: 'array', desc: '批量 id' },
    all: { type: 'boolean', default: false, desc: '清空全部' },
  },
  run(ctx, { id, ids, all }) {
    if (all) {
      ctx.errorlog.clear();
      return { ok: true, data: { cleared: true } };
    }
    if (Array.isArray(ids) && ids.length) {
      const removed = ctx.errorlog.removeMany(ids);
      return { ok: true, data: { removed } };
    }
    if (id !== undefined) {
      const ok = ctx.errorlog.remove(id);
      return { ok, data: { removed: ok }, error: ok ? undefined : '记录不存在' };
    }
    return { ok: false, error: '缺少 id / ids / all' };
  },
};
