'use strict';
/**
 * 试听控制 HTTP 路由（transport/http/preview.js）
 * /api/preview/status|start|progress|stop|control —— 编排在 ops/preview/control.js。
 * 音频流代理 /api/preview/stream 与 SSE /api/preview/events 仍在 server.js（涉及流与长连接）。
 */
function registerPreviewRoutes(app, ctx) {
  const { ops } = ctx;

  app.get('/api/preview/status', async (req, res) => {
    const r = await ops.run('preview.status', {});
    res.json({ ok: true, data: r.data });
  });

  app.post('/api/preview/start', async (req, res) => {
    const { song, id, quality, source } = req.body || {};
    const r = await ops.run('preview.start', { song, id, quality, source });
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, data: r.data });
  });

  app.post('/api/preview/progress', async (req, res) => {
    const { positionMs, playing } = req.body || {};
    await ops.run('preview.progress', { positionMs, playing });
    res.json({ ok: true });
  });

  app.post('/api/preview/stop', async (req, res) => {
    const r = await ops.run('preview.stop', {});
    res.json({ ok: true, data: r.data });
  });

  app.post('/api/preview/control', async (req, res) => {
    const { action, volume, positionMs } = req.body || {};
    const r = await ops.run('preview.control', { action: action == null ? '' : String(action), volume, positionMs });
    if (!r.ok) return res.json({ ok: false, error: r.error, ...(r.hint ? { hint: r.hint } : {}) });
    res.json({ ok: true, data: r.data });
  });
}

module.exports = { registerPreviewRoutes };
