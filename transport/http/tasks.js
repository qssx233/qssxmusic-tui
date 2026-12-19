'use strict';
/**
 * 下载任务与错误日志 HTTP 路由（transport/http/tasks.js）
 * POST /api/download · GET /api/tasks · GET /api/task/:id · POST /api/task/:id/cancel
 * GET /api/errors · POST /api/errors/redownload · DELETE /api/errors/:id · DELETE /api/errors
 * 编排全部在 ops/tasks/* 与 ops/errors/*；这里只做取参 → 调 ops → 保持旧响应形状。
 */
function registerTaskRoutes(app, ctx) {
  const { ops } = ctx;

  app.post('/api/download', async (req, res) => {
    const body = req.body || {};
    if (!Array.isArray(body.songs) || body.songs.length === 0) {
      return res.json({ ok: false, error: '没有要下载的歌曲' });
    }
    const r = await ops.run('tasks.create', {
      songs: body.songs,
      label: body.label || '批量下载',
      subDir: body.subDir || '',
      force: !!body.force,
      source: String(body.source || '').trim(),
      quality: String(body.quality || '').trim(),
      album: !!body.album,
      cover: body.cover === false ? false : undefined,
      verify: body.verify === false ? false : undefined,
      reqId: req.id || '',
    });
    if (!r.ok) return res.json({ ok: false, error: r.error, hint: r.hint });
    res.json({ ok: true, ...r.data });
  });

  app.get('/api/tasks', async (req, res) => {
    const r = await ops.run('tasks.list', {});
    res.json({ ok: true, tasks: (r.data && r.data.tasks) || [] });
  });

  app.get('/api/task/:id', async (req, res) => {
    const r = await ops.run('tasks.get', { id: req.params.id });
    res.json({ ok: !!r.ok, task: (r.data && r.data.task) || null });
  });

  app.post('/api/task/:id/cancel', async (req, res) => {
    const r = await ops.run('tasks.cancel', { id: req.params.id });
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, cancelled: r.data.cancelled, status: r.data.status });
  });

  // F2：从落盘快照继续中断的任务（前端任务卡上的「继续」按钮）
  app.post('/api/task/:id/resume', async (req, res) => {
    const r = await ops.run('tasks.resume', { id: req.params.id });
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, resumed: r.data.resumed, status: r.data.status, task: r.data.task });
  });

  app.delete('/api/task/:id', async (req, res) => {
    const r = await ops.run('tasks.remove', { id: req.params.id });
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, removed: r.data.removed });
  });

  // ---------- 错误日志（持久化，下载失败的歌）----------
  app.get('/api/errors', async (req, res) => {
    const r = await ops.run('errors.list', {});
    const d = (r.data || {});
    res.json({ ok: true, items: d.items || [], stats: d.stats || { count: 0 } });
  });

  app.post('/api/errors/redownload', async (req, res) => {
    const { ids, source, quality } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) return res.json({ ok: false, error: '未选择歌曲' });
    const r = await ops.run('errors.redownload', { ids, source: source || '', quality: quality || '' });
    res.json({ ok: r.ok, ...(r.error ? { error: r.error } : {}), ...(r.data || {}) });
  });

  app.delete('/api/errors/:id', async (req, res) => {
    const r = await ops.run('errors.remove', { id: req.params.id });
    res.json({ ok: !!r.ok, removed: !!r.ok });
  });

  app.delete('/api/errors', async (req, res) => {
    await ops.run('errors.remove', { all: true });
    res.json({ ok: true });
  });
}

module.exports = { registerTaskRoutes };
