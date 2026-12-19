'use strict';
/**
 * 配置 HTTP 路由（transport/http/config.js）
 * GET /api/config（网页脱敏视图：cookie 只回 hasCookie）· POST /api/config（白名单 + 归一化在 ops/config/set）
 */
function registerConfigRoutes(app, ctx) {
  const { ops } = ctx;

  app.get('/api/config', async (req, res) => {
    const r = await ops.run('config.get', { scope: 'web' });
    if (!r.ok) return res.json({ ok: false, error: r.error, code: r.code });
    res.json({ ok: true, ...r.data });
  });

  app.post('/api/config', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const r = await ops.run('config.set', { patch: body, mode: 'web' });
    if (!r.ok) return res.json({ ok: false, error: r.error, code: r.code, hint: r.hint });
    // appPort 改了要重启才生效；这里先把「当前仍在监听的端口」同步给 AMLL 插件
    if (body.appPort !== undefined && typeof ctx.onAppPort === 'function') {
      try { ctx.onAppPort(); } catch (e) { /* 插件没装/没权限，忽略 */ }
    }
    res.json({ ok: true, config: r.data.config, hasCookie: r.data.hasCookie });
  });

  // ---------- 配置导出 / 导入 / 一键备份（ops/config/backup.js）----------
  // GET /api/config/export?secrets=0|1 —— 浏览器直接下载一个备份包 JSON 文件
  app.get('/api/config/export', async (req, res) => {
    const includeSecrets = String(req.query.secrets || '') === '1' || String(req.query.secrets || '') === 'true';
    const r = await ops.run('config.export', { includeSecrets, save: false });
    if (!r.ok) return res.json({ ok: false, error: r.error, code: r.code });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="qssx-music-backup-${stamp}${includeSecrets ? '-with-secrets' : ''}.json"`);
    res.send(JSON.stringify(r.data.bundle, null, 1));
  });

  app.post('/api/config/import', async (req, res) => {
    const b = req.body || {};
    const p = {};
    if (b.bundle && typeof b.bundle === 'object') p.bundle = b.bundle;
    else if (b.file) p.file = String(b.file);
    if (b.withSecrets !== undefined) p.withSecrets = !!b.withSecrets;
    const r = await ops.run('config.import', p);
    if (!r.ok) return res.json({ ok: false, error: r.error, code: r.code });
    if (r.data === undefined) { const { ok, ...rest } = r; return res.json({ ok: true, ...rest }); }
    res.json({ ok: true, ...r.data });
  });

  app.post('/api/backup', async (req, res) => {
    const b = req.body || {};
    const r = await ops.run('backup.create', { includeSecrets: !!b.includeSecrets });
    if (!r.ok) return res.json({ ok: false, error: r.error, code: r.code });
    if (r.data === undefined) { const { ok, ...rest } = r; return res.json({ ok: true, ...rest }); }
    res.json({ ok: true, ...r.data });
  });

  app.get('/api/backups', async (req, res) => {
    const r = await ops.run('backup.list', {});
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, ...r.data });
  });
}

module.exports = { registerConfigRoutes };
