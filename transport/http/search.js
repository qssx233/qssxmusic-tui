'use strict';
/**
 * 搜索 / 平台 / 专辑 / 歌单 / 链接解析 HTTP 路由（transport/http/search.js）
 * GET /api/search · /api/platforms · /api/platform/search · /api/album · /api/playlist
 * POST /api/resolve
 * 编排在 ops/search/* 与 ops/netease/*；响应形状与旧 server.js 保持一致。
 */
function registerSearchRoutes(app, ctx) {
  const { ops } = ctx;

  app.get('/api/search', async (req, res) => {
    const { q, type, limit, offset } = req.query;
    // 旧路由要求 type/limit/offset 缺省按 1/30/0 处理（Number(undefined) 会 NaN，统一在 op 内兜底）
    const r = await ops.run('search.query', { q: q == null ? '' : String(q), type: type == null ? 1 : type, limit: limit == null ? 30 : limit, offset: offset == null ? 0 : offset });
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, data: r.data });
  });

  app.get('/api/platforms', async (req, res) => {
    const r = await ops.run('search.platforms', {});
    res.json({ ok: true, sources: (r.data && r.data.sources) || [] });
  });

  app.get('/api/platform/search', async (req, res) => {
    const q = req.query.q != null ? req.query.q : (req.query.keywords != null ? req.query.keywords : '');
    const r = await ops.run('search.platform', {
      source: req.query.source == null ? 'netease' : String(req.query.source),
      q: String(q),
      limit: req.query.limit == null ? 40 : req.query.limit,
      page: req.query.page == null ? 1 : req.query.page,
      force: req.query.force === '1' || req.query.refresh === '1',
    });
    res.json(r);
  });

  app.get('/api/album', async (req, res) => {
    const r = await ops.run('netease.album', { id: req.query.id == null ? '' : String(req.query.id) });
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, data: r.data });
  });

  app.get('/api/playlist', async (req, res) => {
    const r = await ops.run('netease.playlist', { id: req.query.id == null ? '' : String(req.query.id) });
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, data: r.data });
  });

  app.post('/api/resolve', async (req, res) => {
    const body = req.body || {};
    const r = await ops.run('netease.resolve', { url: body.url == null ? '' : String(body.url), type: body.type == null ? '' : String(body.type) });
    res.json(r);
  });
}

module.exports = { registerSearchRoutes };
