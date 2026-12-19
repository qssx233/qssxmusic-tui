'use strict';
/**
 * raw 通道单测（tests/unit/netease-raw.test.js）
 * 通过 require.cache 预注入 mock 的 NeteaseCloudMusicApi/util/request，不发任何真实请求。
 * 覆盖：uri 拼接/校验、参数与 createOption 字段、成功/失败归一、代理降级、getRaw 域名白名单。
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// —— 在 require lib/netease.js 之前把 util/request 换成 mock ——
const requestPath = require.resolve('NeteaseCloudMusicApi/util/request');
const reqCalls = [];
let reqImpl = () => Promise.resolve({ status: 200, body: { code: 200 } });
const mockRequest = (uri, data, options) => {
  reqCalls.push({ uri, data, options });
  return reqImpl(uri, data, options);
};
const fakeMod = new Module(requestPath, null);
fakeMod.filename = requestPath;
fakeMod.loaded = true;
fakeMod.exports = mockRequest;
require.cache[requestPath] = fakeMod;

const { callRaw, getRaw, getCheckToken, clearCheckTokenCache, parseCheckTokenResponse } = require('../../lib/netease');

// 本文件只测 raw 通道本身（参数透传 / 错误归一 / 代理降级 / checkToken）：
// 关掉风控防护层（riskControl.enabled=false）保持旧行为；防护层行为在 netease-risk.test.js 单独覆盖
const baseCfg = {
  cookie: 'MUSIC_U=test-cookie-value',
  realIP: '1.2.3.4',
  proxy: { enabled: false, url: 'http://127.0.0.1:7897' },
  timeouts: { proxyCooldownMs: 30000 },
  riskControl: { enabled: false },
};

test('callRaw：拒绝非法 uri（空/无前缀/绝对 URL/协议相对/目录穿越/查询串/非字符串）', async () => {
  for (const bad of ['', null, 123, 'api/foo', 'https://music.163.com/api/foo', '//music.163.com/api/foo',
    '/api/../secret', '/api//foo', '/api/foo?x=1', '/api/foo#x', '/api/foo bar']) {
    await assert.rejects(() => callRaw(bad, {}, { config: baseCfg }), (e) => e.code === 'EINVAL', `应拒绝: ${String(bad)}`);
  }
  assert.strictEqual(reqCalls.length, 0);
});

test('callRaw：拒绝不支持的加密方式', async () => {
  await assert.rejects(() => callRaw('/api/foo', {}, { crypto: 'rsa', config: baseCfg }), (e) => e.code === 'EINVAL');
  assert.strictEqual(reqCalls.length, 0);
});

test('callRaw：默认 eapi，透传 cookie/realIP/timeout/checkToken，data 为浅拷贝，成功返回 body', async () => {
  reqCalls.length = 0;
  reqImpl = () => Promise.resolve({ status: 200, body: { code: 200, data: { token: 'T', addr: [] } } });
  const data = { bizName: 'music_listenTogether', roomId: '12345', appType: '6' };
  const body = await callRaw('/api/middle/im/token-and-chatroom-addr/get', data, {
    timeout: 8000, checkToken: true, config: baseCfg,
  });
  assert.deepStrictEqual(body, { code: 200, data: { token: 'T', addr: [] } });
  assert.strictEqual(reqCalls.length, 1);
  const c = reqCalls[0];
  assert.strictEqual(c.uri, '/api/middle/im/token-and-chatroom-addr/get');
  assert.deepStrictEqual(c.data, data);
  assert.notStrictEqual(c.data, data, 'data 应是浅拷贝，不污染调用方对象');
  assert.strictEqual(c.options.crypto, 'eapi');
  assert.strictEqual(c.options.cookie, 'MUSIC_U=test-cookie-value');
  assert.strictEqual(c.options.realIP, '1.2.3.4');
  assert.strictEqual(c.options.proxy, undefined, '代理未启用时不带 proxy');
  assert.strictEqual(c.options.timeout, 8000);
  assert.strictEqual(c.options.checkToken, true);
});

test('callRaw：未传 timeout/checkToken 时 createOption 取默认值（0/false），crypto 可指定 weapi', async () => {
  reqCalls.length = 0;
  reqImpl = () => Promise.resolve({ status: 200, body: { code: 200, msgs: [] } });
  const body = await callRaw('/api/msg/private/users', { offset: 0, limit: 30 }, {
    crypto: 'weapi', config: { ...baseCfg, cookie: '', realIP: '', proxy: { enabled: false } },
  });
  assert.deepStrictEqual(body, { code: 200, msgs: [] });
  const c = reqCalls[0];
  assert.strictEqual(c.options.crypto, 'weapi');
  assert.strictEqual(c.options.cookie, undefined);
  assert.strictEqual(c.options.realIP, undefined);
  assert.strictEqual(c.options.timeout, 0);
  assert.strictEqual(c.options.checkToken, false);
});

test('callRaw：data 缺省时传空对象；非 200 拒绝对象归一为 Error（保留 code/body/status，不带 cookie）', async () => {
  reqCalls.length = 0;
  reqImpl = () => Promise.reject({ status: 301, body: { code: 301, msg: '需要登录' }, cookie: ['MUSIC_U=leak'] });
  await assert.rejects(() => callRaw('/api/middle/im/token-and-chatroom-addr/get', undefined, { config: baseCfg }), (e) => {
    assert.ok(e instanceof Error);
    assert.strictEqual(e.code, 301);
    assert.strictEqual(e.status, 301);
    assert.deepStrictEqual(e.body, { code: 301, msg: '需要登录' });
    assert.match(e.message, /\/api\/middle\/im\/token-and-chatroom-addr\/get/);
    assert.match(e.message, /需要登录/);
    assert.strictEqual(e.cookie, undefined, '不得把响应 cookie 挂在错误上');
    assert.ok(!e.message.includes('leak'));
    return true;
  });
  assert.deepStrictEqual(reqCalls[0].data, {});
});

test('callRaw：业务错误（非 502）即使代理启用也不重试', async () => {
  reqCalls.length = 0;
  reqImpl = () => Promise.reject({ status: 400, body: { code: -460, msg: 'Cheating' } });
  const cfg = { ...baseCfg, proxy: { enabled: true, url: 'http://127.0.0.1:7897' } };
  await assert.rejects(() => callRaw('/api/foo', {}, { config: cfg }), (e) => e.code === -460);
  // 上一行能命中带代理的调用；但前面可能有冷却，若 reqCalls 只有 1 次说明没重试
  assert.strictEqual(reqCalls.length, 1);
  assert.strictEqual(reqCalls[0].options.proxy, 'http://127.0.0.1:7897');
});

test('callRaw：无响应体时抛错', async () => {
  reqCalls.length = 0;
  reqImpl = () => Promise.resolve({ status: 200 });
  await assert.rejects(() => callRaw('/api/foo', {}, { config: baseCfg }), /无响应体/);
});

test('getRaw：只放行白名单 https 域名', async () => {
  for (const bad of ['', 'not a url', 'http://ac.dun.163yun.com/v3/b?pn=1', 'https://evil.com/v3/b',
    'https://ac.dun.163yun.com.evil.com/v3/b', 'https://music.163.com@evil.com/x', 'ftp://music.163.com/x']) {
    await assert.rejects(() => getRaw(bad), (e) => e.code === 'EINVAL', `应拒绝: ${String(bad)}`);
  }
});

test('getRaw：使用原生 fetch，GET 返回 {status, ok, text}', async () => {
  const realFetch = global.fetch;
  const seen = [];
  global.fetch = async (url, init) => {
    seen.push({ url, init });
    return { status: 200, ok: true, text: async () => 'null([200,0,"TOKEN"])' };
  };
  try {
    const r = await getRaw('https://ac.dun.163yun.com/v3/b?pn=YD00000558929251', { headers: { 'User-Agent': 'ua' } });
    assert.deepStrictEqual(r, { status: 200, ok: true, text: 'null([200,0,"TOKEN"])' });
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].url, 'https://ac.dun.163yun.com/v3/b?pn=YD00000558929251');
    assert.strictEqual(seen[0].init.method, 'GET');
    assert.deepStrictEqual(seen[0].init.headers, { 'User-Agent': 'ua' });
    assert.strictEqual(seen[0].init.redirect, 'follow');
  } finally {
    global.fetch = realFetch;
  }
});

test('getRaw：fetch 网络错误原样抛出', async () => {
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('connect ETIMEDOUT'); };
  try {
    await assert.rejects(() => getRaw('https://ac.dun.163yun.com/v3/b?pn=1', { timeoutMs: 1000 }), /ETIMEDOUT/);
  } finally {
    global.fetch = realFetch;
  }
});

// —— 代理降级测试放最后（会在模块内写 proxyDownUntil 冷却）——
test('callRaw：代理隧道 502 → 降级直连重试一次，并与 call() 共用冷却', async () => {
  reqCalls.length = 0;
  const warn = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.join(' '));
  reqImpl = (uri, data, options) => {
    if (options.proxy) return Promise.reject({ status: 502, body: { code: 502, msg: 'proxy tunnel error' } });
    return Promise.resolve({ status: 200, body: { code: 200, ok: true } });
  };
  const cfg = { ...baseCfg, proxy: { enabled: true, url: 'http://127.0.0.1:7897' } };
  try {
    const body = await callRaw('/api/middle/im/token-and-chatroom-addr/get', { a: 1 }, { config: cfg });
    assert.deepStrictEqual(body, { code: 200, ok: true });
    assert.strictEqual(reqCalls.length, 2, '先代理、再直连');
    assert.strictEqual(reqCalls[0].options.proxy, 'http://127.0.0.1:7897');
    assert.strictEqual(reqCalls[1].options.proxy, undefined);
    assert.ok(warns.some((w) => w.includes('代理不可用') && w.includes('raw:/api/middle/im/token-and-chatroom-addr/get')));
    // 冷却期内再调用直接直连（不再先试代理）
    reqCalls.length = 0;
    await callRaw('/api/foo', {}, { config: cfg });
    assert.strictEqual(reqCalls.length, 1);
    assert.strictEqual(reqCalls[0].options.proxy, undefined);
  } finally {
    console.warn = warn;
    reqImpl = () => Promise.resolve({ status: 200, body: { code: 200 } });
  }
});

// ---------- 动态 checkToken（多人房写操作请求体携带） ----------
test('parseCheckTokenResponse：提取 null([200,n,"token"])；code 非 200 / 非 32 位形态不匹配返回空串', () => {
  const tok = '0123456789abcdef0123456789abcdef';
  assert.strictEqual(parseCheckTokenResponse(`null([200,0,"${tok}"])`), tok);
  assert.strictEqual(parseCheckTokenResponse(`xx null([200,12345,"${tok}"]) yy`), tok);
  assert.strictEqual(parseCheckTokenResponse(`null([400,0,"${tok}"])`), '');
  assert.strictEqual(parseCheckTokenResponse('null([200,0,""])'), '');
  assert.strictEqual(parseCheckTokenResponse('garbage'), '');
  assert.strictEqual(parseCheckTokenResponse(''), '');
  assert.strictEqual(parseCheckTokenResponse(null), '');
});

test('callRaw：data 里直接带的 checkToken 字段原样进请求体（同 music-party 用法），不影响 createOption.checkToken', async () => {
  reqCalls.length = 0;
  reqImpl = () => Promise.resolve({ status: 200, body: { code: 200 } });
  await callRaw('/api/listen/together/multi/room/create', { type: 1, songId: '123', checkToken: 'BODY_TOK' }, { crypto: 'eapi', config: baseCfg });
  assert.strictEqual(reqCalls.length, 1);
  assert.deepStrictEqual(reqCalls[0].data, { type: 1, songId: '123', checkToken: 'BODY_TOK' });
  assert.strictEqual(reqCalls[0].options.checkToken, false);
});

test('getCheckToken：GET v3 接口 + 正则提取；30s TTL 内命中缓存；force / clear / ttlMs=0 重新拉取', async () => {
  clearCheckTokenCache();
  const tok = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const seen = [];
  let text = `null([200,0,"${tok}"])`;
  let ok = true;
  let status = 200;
  const fakeGetRaw = async (url, opts) => { seen.push({ url, opts }); return { status, ok, text }; };
  const t1 = await getCheckToken({ getRaw: fakeGetRaw });
  assert.strictEqual(t1, tok);
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].url, 'https://ac.dun.163yun.com/v3/b?pn=YD00000558929251');
  assert.match(seen[0].opts.headers['User-Agent'], /Mozilla/);
  assert.strictEqual(seen[0].opts.timeoutMs, 12000);
  // 缓存命中：不再请求
  status = 200; text = 'null([200,0,"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"])';
  assert.strictEqual(await getCheckToken({ getRaw: fakeGetRaw }), tok);
  assert.strictEqual(seen.length, 1);
  // force 绕过缓存
  const t2 = await getCheckToken({ force: true, getRaw: fakeGetRaw });
  assert.strictEqual(t2, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  assert.strictEqual(seen.length, 2);
  // clear 后重新拉取
  clearCheckTokenCache();
  text = 'null([200,0,"cccccccccccccccccccccccccccccccc"])';
  assert.strictEqual(await getCheckToken({ getRaw: fakeGetRaw }), 'cccccccccccccccccccccccccccccccc');
  assert.strictEqual(seen.length, 3);
  // ttlMs=0：不缓存（下一次仍请求）
  clearCheckTokenCache();
  text = 'null([200,0,"dddddddddddddddddddddddddddddddd"])';
  assert.strictEqual(await getCheckToken({ ttlMs: 0, getRaw: fakeGetRaw }), 'dddddddddddddddddddddddddddddddd');
  assert.strictEqual(await getCheckToken({ ttlMs: 0, getRaw: fakeGetRaw }), 'dddddddddddddddddddddddddddddddd');
  assert.strictEqual(seen.length, 5);
  clearCheckTokenCache();
});

test('getCheckToken：网络错误 / HTTP 非 2xx / 响应无 token 均抛 ELT_CHECKTOKEN（不静默返回空串、不写缓存）', async () => {
  clearCheckTokenCache();
  await assert.rejects(
    () => getCheckToken({ getRaw: async () => { throw new Error('connect ETIMEDOUT'); } }),
    (e) => e.code === 'ELT_CHECKTOKEN' && /ETIMEDOUT/.test(e.message),
  );
  await assert.rejects(
    () => getCheckToken({ getRaw: async () => ({ status: 502, ok: false, text: '' }) }),
    (e) => e.code === 'ELT_CHECKTOKEN' && /HTTP 502/.test(e.message),
  );
  await assert.rejects(
    () => getCheckToken({ getRaw: async () => ({ status: 200, ok: true, text: 'null([500,0,"x"])' }) }),
    (e) => e.code === 'ELT_CHECKTOKEN' && /没有 token/.test(e.message),
  );
  // 失败后缓存仍为空：下一次成功调用会真正去拉
  let n = 0;
  const tok = await getCheckToken({ getRaw: async () => { n += 1; return { status: 200, ok: true, text: 'null([200,0,"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"])' }; } });
  assert.strictEqual(tok, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
  assert.strictEqual(n, 1);
  clearCheckTokenCache();
});
