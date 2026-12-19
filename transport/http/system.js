'use strict';
/**
 * 系统/工具类 HTTP 路由（transport/http/system.js）
 * GET /api/files · /api/sources · /api/cache · POST /api/cache/clear · GET /api/ops（新增：ops 注册表自省）
 */
function registerSystemRoutes(app, ctx) {
  const { ops } = ctx;

  app.get('/api/files', async (req, res) => {
    const r = await ops.run('files.list', {});
    if (!r.ok) return res.json({ ok: false, error: r.error, files: [], dir: (r.data && r.data.dir) || '' });
    res.json({ ok: true, files: r.data.files, dir: r.data.dir });
  });

  app.get('/api/sources', async (req, res) => {
    const r = await ops.run('sources.list', {});
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, sources: r.data.sources, fallbackOrder: r.data.fallbackOrder });
  });

  app.get('/api/cache', async (req, res) => {
    const r = await ops.run('cache.stats', {});
    res.json({ ok: true, cache: (r.data && r.data.cache) || {} });
  });

  app.post('/api/cache/clear', async (req, res) => {
    const r = await ops.run('cache.clear', {});
    res.json({ ok: true, cache: (r.data && r.data.cache) || {} });
  });

  // 新增（只增不改）：ops 注册表自省，排查「某个操作是否注册 / 参数 schema」用
  app.get('/api/ops', (req, res) => {
    const list = ops.list().map((o) => ops.describe(o.name));
    res.json({ ok: true, count: list.length, ops: list });
  });
}

module.exports = { registerSystemRoutes };
