'use strict';
/**
 * 维护工具 HTTP 路由（transport/http/maintenance.js）
 *
 *   POST /api/maintenance/album-organize   { dir, artist?, artistId?, apply?, keepNames?, noTag?, noMove?, refresh?, conc?, delay? }
 *   POST /api/maintenance/file-integrity   { dir, deep?, conc? }
 *   POST /api/maintenance/lrc-audit        { dir }
 *   POST /api/maintenance/lrc-fix          { plan?, apply?, only? }
 *   GET  /api/maintenance/jobs             ?tool=&limit=
 *   GET  /api/maintenance/jobs/:id
 *   POST /api/maintenance/jobs/:id/cancel
 *
 * 全部薄壳：取参 → ops.run('maintenance.*') → 映射响应。四个「运行」接口立即返回 job，
 * 前端用 GET /api/maintenance/jobs/:id 轮询直到 status 不再是 running。
 */
function registerMaintenanceRoutes(app, ctx) {
  const { ops } = ctx;
  const send = (res, r) => {
    if (!r || r.ok === false) {
      return res.json({ ok: false, error: (r && r.error) || '操作失败', ...((r && r.code) ? { code: r.code } : {}) });
    }
    // 自描述结果（op 直接 return { ok:true, job }）没有 data 包裹：展开顶层
    if (r.data === undefined) { const { ok, ...rest } = r; return res.json({ ok: true, ...rest }); }
    return res.json({ ok: true, ...(r.data || {}) });
  };

  app.post('/api/maintenance/album-organize', async (req, res) => send(res, await ops.run('maintenance.albumOrganize', req.body || {})));
  app.post('/api/maintenance/file-integrity', async (req, res) => send(res, await ops.run('maintenance.fileIntegrity', req.body || {})));
  app.post('/api/maintenance/lrc-audit', async (req, res) => send(res, await ops.run('maintenance.lrcAudit', req.body || {})));
  app.post('/api/maintenance/lrc-fix', async (req, res) => send(res, await ops.run('maintenance.lrcFix', req.body || {})));

  app.get('/api/maintenance/jobs', async (req, res) => {
    const q = { ...(req.query || {}) };
    // 清理空串，避免把 '' 当成 tool 过滤
    if (!q.tool) delete q.tool;
    if (!q.limit) delete q.limit;
    send(res, await ops.run('maintenance.jobs', q));
  });

  app.get('/api/maintenance/jobs/:id', async (req, res) => {
    const r = await ops.run('maintenance.job', { id: req.params.id });
    if (r && r.ok === false && r.code === 'ENOENT') return res.status(404).json({ ok: false, error: r.error, code: r.code });
    send(res, r);
  });

  app.post('/api/maintenance/jobs/:id/cancel', async (req, res) => send(res, await ops.run('maintenance.cancel', { id: req.params.id })));
}

module.exports = { registerMaintenanceRoutes };
