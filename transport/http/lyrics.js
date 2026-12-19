'use strict';
/**
 * 歌词扩展路由（transport/http/lyrics.js）
 * GET  /api/lyric/ttml              —— F7：逐词歌词（本地 .ttml 或 AMLL TTML DB）
 * POST /api/lyric/batch             —— F8：启动批量补歌词后台任务
 * GET  /api/lyric/batch/:id         —— F8：查询任务进度
 * GET  /api/lyric/batch             —— F8：任务列表
 * POST /api/lyric/batch/:id/cancel  —— F8：取消任务
 * 业务编排在 ops/lyric/*；这里只取参 → 调 ops → 保持旧响应形状。
 */
function registerLyricRoutes(app, ctx) {
  const { ops } = ctx;

  app.get('/api/lyric/ttml', async (req, res) => {
    const q = req.query || {};
    const r = await ops.run('lyric.ttml', {
      id: String(q.id || ''),
      rel: String(q.rel || ''),
      save: q.save === '1' || q.save === 'true',
    });
    res.json({ ok: !!r.ok, ...(r.data || {}), ...(r.ok ? {} : { error: r.error }) });
  });

  app.post('/api/lyric/batch', async (req, res) => {
    const b = req.body || {};
    const r = await ops.run('lyrics.batchStart', {
      mode: String(b.mode || 'missing'),
      rels: Array.isArray(b.rels) ? b.rels.map(String) : [],
      limit: Number(b.limit) || 0,
      concurrency: Number(b.concurrency) || 0,
      embed: b.embed === true || b.embed === 'true' || b.embed === 1,
      dryRun: b.dryRun === true || b.dryRun === 'true' || b.dryRun === 1,
    });
    if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
    res.json({ ok: true, job: r.data.job });
  });

  app.get('/api/lyric/batch', async (req, res) => {
    const r = await ops.run('lyrics.batchList', {});
    if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
    res.json({ ok: true, jobs: r.data.jobs });
  });

  app.get('/api/lyric/batch/:id', async (req, res) => {
    const r = await ops.run('lyrics.batchStatus', { id: String(req.params.id || '') });
    if (!r.ok) return res.status(404).json({ ok: false, error: r.error });
    res.json({ ok: true, job: r.data.job });
  });

  app.post('/api/lyric/batch/:id/cancel', async (req, res) => {
    const r = await ops.run('lyrics.batchCancel', { id: String(req.params.id || '') });
    if (!r.ok) return res.status(404).json({ ok: false, error: r.error });
    res.json({ ok: true, cancelled: r.data.cancelled });
  });
}

module.exports = { registerLyricRoutes };
