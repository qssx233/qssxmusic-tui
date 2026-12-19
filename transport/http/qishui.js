'use strict';
/**
 * 汽水音乐扫码登录 HTTP 路由（transport/http/qishui.js）
 * POST /api/qishui/qr/generate   —— 生成登录二维码（dataURL + token）
 * POST /api/qishui/qr/check      —— 轮询扫码状态（new / scanned / confirmed / expired）
 * GET  /api/qishui/login-status  —— 当前登录态 + 账号信息
 * POST /api/qishui/logout        —— 退出汽水登录（清本地 sessionid）
 * 业务编排在 ops/qishui/ops.js；这里只取参 → 调 ops → 返回前端使用的形状。
 */
function registerQishuiRoutes(app, ctx) {
  const { ops } = ctx;

  app.post('/api/qishui/qr/generate', async (req, res) => {
    const r = await ops.run('qishui.qrGenerate', {});
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, ...(r.data || {}) });
  });

  app.post('/api/qishui/qr/check', async (req, res) => {
    const token = String((req.body && req.body.token) || '');
    const r = await ops.run('qishui.qrCheck', { token });
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, ...(r.data || {}) });
  });

  app.get('/api/qishui/login-status', async (req, res) => {
    const r = await ops.run('qishui.loginStatus', {});
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, ...(r.data || {}) });
  });

  app.post('/api/qishui/logout', async (req, res) => {
    const r = await ops.run('qishui.logout', {});
    if (!r.ok) return res.json({ ok: false, error: r.error });
    res.json({ ok: true, ...(r.data || {}) });
  });
}

module.exports = { registerQishuiRoutes };
