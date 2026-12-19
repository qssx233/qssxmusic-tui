'use strict';
/**
 * 音乐库（本地下载库）HTTP 路由（transport/http/library.js）
 * GET /api/history · DELETE /api/history/:id · POST /api/history/redownload
 * 编排全部在 ops/library/*；这里只做取参 → 调 ops → 保持旧响应形状。
 */
function registerLibraryRoutes(app, ctx) {
  const { ops } = ctx;

  app.get('/api/history', async (req, res) => {
    const r = await ops.run('library.list', {});
    if (!r.ok) return res.json({ ok: false, error: r.error, code: r.code });
    res.json({ ok: true, ...r.data });
  });

  app.delete('/api/history/:id', async (req, res) => {
    const r = await ops.run('library.remove', { id: req.params.id });
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, removed: r.data.removed });
  });

  app.post('/api/history/redownload', async (req, res) => {
    const ids = (req.body && req.body.ids) || [];
    if (!Array.isArray(ids) || !ids.length) return res.json({ ok: false, error: '未选择歌曲' });
    const r = await ops.run('library.redownload', { ids });
    const out = { ok: r.ok, ...(r.error ? { error: r.error } : {}), ...(r.data || {}) };
    res.json(out);
  });

  // ---------- 音乐库管理：重复检测 / 批量重命名 / 歌单导出（ops/library/tools.js）----------
  app.get('/api/library/duplicates', async (req, res) => {
    const p = {};
    if (req.query && req.query.dir) p.dir = String(req.query.dir);
    const r = await ops.run('library.duplicates', p);
    if (!r.ok) return res.json({ ok: false, error: r.error, code: r.code });
    res.json({ ok: true, ...r.data });
  });

  app.post('/api/library/rename', async (req, res) => {
    const body = req.body || {};
    const p = { apply: !!body.apply };
    if (body.template !== undefined) p.template = String(body.template);
    if (Array.isArray(body.ids)) p.ids = body.ids;
    const r = await ops.run('library.rename', p);
    if (!r.ok) return res.json({ ok: false, error: r.error, code: r.code });
    if (r.data === undefined) { const { ok, ...rest } = r; return res.json({ ok: true, ...rest }); }
    res.json({ ok: true, ...r.data });
  });

  app.post('/api/library/export-playlist', async (req, res) => {
    const body = req.body || {};
    const p = {};
    if (body.format !== undefined) p.format = String(body.format);
    if (body.name !== undefined) p.name = String(body.name);
    if (body.out !== undefined) p.out = String(body.out);
    if (Array.isArray(body.ids)) p.ids = body.ids;
    const r = await ops.run('library.exportPlaylist', p);
    if (!r.ok) return res.json({ ok: false, error: r.error, code: r.code });
    if (r.data === undefined) { const { ok, ...rest } = r; return res.json({ ok: true, ...rest }); }
    res.json({ ok: true, ...r.data });
  });

  app.get('/api/library/playlists', async (req, res) => {
    const r = await ops.run('library.playlists', {});
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, playlists: (r.data && r.data.playlists) || [] });
  });
}

module.exports = { registerLibraryRoutes };
