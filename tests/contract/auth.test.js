'use strict';
/**
 * 局域网访问令牌契约测试（tests/contract/auth.test.js）
 * 以 host=0.0.0.0 + 固定 token 拉起服务，验证：
 *   - 本机回环请求不需要令牌（TUI / 脚本 / AMLL 插件照常）
 *   - 通过局域网 IP 访问 /api/* 无令牌 401 EAUTH
 *   - ?token= 与 X-App-Token 通过，且首次通过后种下 app_token cookie，后续凭 cookie 也能访问
 * 机器没有非回环 IPv4 或网络受限时自动跳过。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const { startServer } = require('./helpers');

let srv;
let lanIP = '';
const TOKEN = 'contract-secret-123';

before(async () => {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const it of list || []) {
      if (it && it.family === 'IPv4' && !it.internal) { lanIP = it.address; break; }
    }
    if (lanIP) break;
  }
  srv = await startServer({ start: { host: '0.0.0.0', token: TOKEN } });
});
after(async () => { if (srv) await srv.close(); });

test('回环请求不需要令牌；局域网 IP 无令牌 401，带令牌/ Cookie 200', async (t) => {
  const local = await srv.request('/api/health');
  assert.strictEqual(local.status, 200);
  assert.strictEqual(local.json.ok, true);
  if (!lanIP) return t.skip('没有可用的非回环 IPv4 地址，跳过局域网令牌断言');

  const base = `http://${lanIP}:${srv.port}`;
  const call = async (path, opts = {}) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4000);
    try {
      const res = await fetch(base + path, { ...opts, signal: ac.signal });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (e) { /* 非 JSON */ }
      return { status: res.status, json, headers: res.headers };
    } finally { clearTimeout(timer); }
  };

  let r;
  try { r = await call('/api/health'); } catch (e) { return t.skip(`无法通过局域网地址访问（可能被防火墙拦截）：${e.message}`); }
  assert.strictEqual(r.status, 401, '无令牌应 401');
  assert.strictEqual(r.json.ok, false);
  assert.strictEqual(r.json.code, 'EAUTH');

  const viaQuery = await call(`/api/health?token=${encodeURIComponent(TOKEN)}`);
  assert.strictEqual(viaQuery.status, 200);
  assert.strictEqual(viaQuery.json.ok, true);
  const setCookie = viaQuery.headers.get('set-cookie') || '';
  assert.match(setCookie, /app_token=/);
  const cookieVal = /app_token=([^;]+)/.exec(setCookie)[1];

  const viaHeader = await call('/api/ops', { headers: { 'X-App-Token': TOKEN } });
  assert.strictEqual(viaHeader.status, 200);
  assert.strictEqual(viaHeader.json.ok, true);

  const viaCookie = await call('/api/health', { headers: { Cookie: `app_token=${cookieVal}` } });
  assert.strictEqual(viaCookie.status, 200);

  const wrong = await call('/api/health?token=wrong');
  assert.strictEqual(wrong.status, 401);
});
