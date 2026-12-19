'use strict';
/**
 * 订阅追更 / 定时调度 HTTP 路由（transport/http/scheduler.js）
 *   GET    /api/subscriptions           订阅列表 + 统计
 *   POST   /api/subscriptions           { type, targetId, name?, autoDownload? }
 *   DELETE /api/subscriptions/:key      取消订阅
 *   POST   /api/subscriptions/check     { key? } 立即检查
 *   GET    /api/scheduler/status        调度器状态
 *   POST   /api/scheduler/run           { task: subs|cache|check|all }
 */
function registerSchedulerRoutes(app, ctx) {
  const { ops } = ctx;
  const send = (res, r) => {
    if (!r || r.ok === false) {
      return res.json({ ok: false, error: (r && r.error) || '操作失败', ...((r && r.code) ? { code: r.code } : {}) });
    }
    if (r.data === undefined) { const { ok, ...rest } = r; return res.json({ ok: true, ...rest }); }
    return res.json({ ok: true, ...(r.data || {}) });
  };

  app.get('/api/subscriptions', async (req, res) => send(res, await ops.run('subscriptions.list', {})));

  app.post('/api/subscriptions', async (req, res) => {
    const b = req.body || {};
    const p = { type: b.type === 'artist' ? 'artist' : 'playlist', targetId: String(b.targetId == null ? '' : b.targetId).trim() };
    if (b.name !== undefined) p.name = String(b.name);
    if (b.autoDownload !== undefined) p.autoDownload = !!b.autoDownload;
    send(res, await ops.run('subscriptions.add', p));
  });

  app.delete('/api/subscriptions/:key', async (req, res) => {
    send(res, await ops.run('subscriptions.remove', { key: req.params.key }));
  });

  app.post('/api/subscriptions/check', async (req, res) => {
    const b = req.body || {};
    const p = {};
    if (b.key) p.key = String(b.key);
    send(res, await ops.run('subscriptions.check', p));
  });

  app.get('/api/scheduler/status', async (req, res) => send(res, await ops.run('scheduler.status', {})));

  app.post('/api/scheduler/run', async (req, res) => {
    const b = req.body || {};
    const task = ['subs', 'cache', 'check', 'all'].includes(String(b.task || '')) ? String(b.task) : 'all';
    send(res, await ops.run('scheduler.run', { task }));
  });
}

module.exports = { registerSchedulerRoutes };
