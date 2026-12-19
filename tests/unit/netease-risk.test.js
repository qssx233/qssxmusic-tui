'use strict';
/**
 * 网易云风控防护层单测（tests/unit/netease-risk.test.js）
 *
 * 走临时 NETEASE_APP_ROOT（不碰真实 data/）；NeteaseCloudMusicApi 主模块 / util/option / util/request 全部用 mock，
 * 不发任何真实请求。覆盖：
 *   - 身份档位（pc / iphone / android / web）与 Cookie 装饰（不改写用户原 cookie）
 *   - 设备指纹持久化、Set-Cookie 捕获（NMTID / _ntes_nuid / MUSIC_A）
 *   - 调度器：读/写最小间隔、并发上限、405 降速
 *   - 熔断器：-460 全局冷却指数加倍 + 封顶、通道冷却、熔断拒绝排队任务 / 降级链 bypass、落盘跨进程可见
 *   - songUrl 通道矩阵：weapi → iphone → pc → legacy 顺序、通道冷却跳过、全局熔断期间降级链可继续
 *   - call / callRaw 接入：weapi 模块、写操作身份、匿名 token 自举、非本机代理 -460 改走直连
 */
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neteast-risk-'));
process.env.NETEASE_APP_ROOT = tmp;
process.env.NETEASE_VAULT_BACKEND = 'aes';
process.env.NETEASE_CONFIG_NO_WATCH = '1';
const DATA = path.join(tmp, 'data');
fs.mkdirSync(DATA, { recursive: true });

const RC = {
  enabled: true,
  identity: 'auto',
  readIntervalMs: 5,
  writeIntervalMs: 10,
  maxConcurrent: 2,
  cooldownMs: 120,
  maxCooldownMs: 480,
  channelCooldownMs: 300,
  slowMs: 200,
  slowFactor: 3,
  songChannels: ['weapi', 'iphone', 'pc', 'legacy'],
};
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
  cookie: 'MUSIC_U=user-music-u; __csrf=csrf-token',
  quality: 'exhigh',
  proxy: { enabled: false, url: 'http://127.0.0.1:8080' },
  riskControl: RC,
}, null, 2));

// —— mock NeteaseCloudMusicApi 主模块：任何模块名都返回一个可编程替身 ——
const mainPath = require.resolve('NeteaseCloudMusicApi');
const moduleCalls = [];
let moduleImpl = () => ({ status: 200, body: { code: 200 }, cookie: [] });
const fakeApi = new Proxy({}, {
  get(_t, name) {
    if (typeof name !== 'string') return undefined;
    return (params) => {
      moduleCalls.push({ name, params });
      return Promise.resolve().then(() => moduleImpl(name, params));
    };
  },
});
const fakeMain = new Module(mainPath, null);
fakeMain.filename = mainPath;
fakeMain.loaded = true;
fakeMain.exports = fakeApi;
require.cache[mainPath] = fakeMain;

// —— mock util/request（callRaw 用）——
const requestPath = require.resolve('NeteaseCloudMusicApi/util/request');
const reqCalls = [];
let reqImpl = () => Promise.resolve({ status: 200, body: { code: 200 }, cookie: [] });
const mockRequest = (uri, data, options) => {
  reqCalls.push({ uri, data, options });
  return Promise.resolve().then(() => reqImpl(uri, data, options));
};
const fakeReqMod = new Module(requestPath, null);
fakeReqMod.filename = requestPath;
fakeReqMod.loaded = true;
fakeReqMod.exports = mockRequest;
require.cache[requestPath] = fakeReqMod;

// —— mock util/option（只做参数透传，等价于真实 createOption 的字段映射）——
const optionPath = require.resolve('NeteaseCloudMusicApi/util/option');
const fakeOption = (query, crypto = '') => ({
  crypto: query.crypto || crypto || '',
  cookie: query.cookie,
  ua: query.ua || '',
  proxy: query.proxy,
  realIP: query.realIP,
  checkToken: query.checkToken || false,
  headers: query.headers || {},
  timeout: query.timeout || 0,
  domain: query.domain,
});
const fakeOptMod = new Module(optionPath, null);
fakeOptMod.filename = optionPath;
fakeOptMod.loaded = true;
fakeOptMod.exports = fakeOption;
require.cache[optionPath] = fakeOptMod;

const risk = require(path.join(ROOT, 'lib', 'netease-risk'));
const config = require(path.join(ROOT, 'lib', 'config'));
const netease = require(path.join(ROOT, 'lib', 'netease'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeEmptyState() {
  fs.writeFileSync(risk.RISK_FILE, JSON.stringify({
    version: 1,
    global: { until: 0, level: 0, at: 0, lastChannel: '', lastLabel: '' },
    channels: {},
    slow: { until: 0, factor: 0, at: 0 },
    stats: { since: Date.now(), entries: {} },
  }));
}

function writeEmptyFp() {
  fs.writeFileSync(risk.FP_FILE, JSON.stringify({ version: 1, accounts: {}, anonymous: { token: '', at: 0 } }));
}

function setCookie(cookie) {
  const cur = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf-8'));
  cur.cookie = cookie;
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify(cur, null, 2));
  config.invalidateCache();
}

beforeEach(() => {
  risk._resetMemory();
  writeEmptyState();
  writeEmptyFp();
  moduleCalls.length = 0;
  reqCalls.length = 0;
  moduleImpl = () => ({ status: 200, body: { code: 200 }, cookie: [] });
  reqImpl = () => Promise.resolve({ status: 200, body: { code: 200 }, cookie: [] });
  setCookie('MUSIC_U=user-music-u; __csrf=csrf-token');
});

// ============ 1. 身份档位与 Cookie 装饰 ============

test('resolveIdentity：auto 读→pc / 写→iphone；weapi→web；显式档位优先；身份字段与 UA 自洽', () => {
  const cfg = config.load();
  const r = risk.resolveIdentity(cfg, { crypto: 'eapi', kind: 'read' });
  assert.strictEqual(r.id, 'pc');
  assert.strictEqual(r.cookie.os, 'pc');
  assert.match(r.ua, /NeteaseMusicDesktop/);
  const w = risk.resolveIdentity(cfg, { crypto: 'eapi', kind: 'write' });
  assert.strictEqual(w.id, 'iphone');
  assert.strictEqual(w.cookie.os, 'iphone');
  assert.match(w.ua, /iPhone; iOS 16\.2/);
  const web = risk.resolveIdentity(cfg, { crypto: 'weapi', kind: 'read' });
  assert.strictEqual(web.id, 'web');
  assert.strictEqual(web.ua, '');
  assert.strictEqual(risk.resolveIdentity(cfg, { crypto: 'eapi', kind: 'read', identity: 'android' }).id, 'android');
  // 配置改 identity 档位
  const fixed = { ...cfg, riskControl: { ...cfg.riskControl, identity: 'iphone' } };
  assert.strictEqual(risk.resolveIdentity(fixed, { crypto: 'eapi', kind: 'read' }).id, 'iphone');
});

test('decorateCookie：保留用户字段、覆盖矛盾 os、追加指纹；匿名才注入 MUSIC_A；不改原 cookie', () => {
  const raw = 'MUSIC_U=user-music-u; os=pc; __csrf=csrf-token';
  const fp = { nuid: 'a'.repeat(32), nnid: `${'a'.repeat(32)},1700`, wnmcid: 'abcdef.1700.01.0', deviceId: 'DEV', nmtid: 'NMT' };
  const out = risk.decorateCookie(raw, 'iphone', fp, { anonymousToken: 'ANON' });
  assert.match(out, /^MUSIC_U=user-music-u;/);
  assert.match(out, /__csrf=csrf-token/);
  assert.match(out, /os=iphone/);
  assert.ok(!/(?:^|; )os=pc(?:;|$)/.test(out), '旧的 os=pc 应被覆盖');
  assert.match(out, /osver=16\.2/);
  assert.match(out, /appver=9\.0\.90/);
  assert.match(out, /channel=distribution/);
  assert.match(out, new RegExp(`_ntes_nuid=${'a'.repeat(32)}`));
  assert.match(out, /WNMCID=abcdef\.1700\.01\.0/);
  assert.match(out, /deviceId=DEV/);
  assert.match(out, /NMTID=NMT/);
  assert.ok(!out.includes('MUSIC_A='), '有 MUSIC_U 时不注入匿名 MUSIC_A');
  assert.strictEqual(raw, 'MUSIC_U=user-music-u; os=pc; __csrf=csrf-token', '不应修改传入字符串');
  // 匿名 cookie：无 MUSIC_U 时注入 MUSIC_A
  const anon = risk.decorateCookie('', 'pc', fp, { anonymousToken: 'ANON' });
  assert.match(anon, /MUSIC_A=ANON/);
  assert.match(anon, /os=pc/);
  assert.match(anon, /_ntes_nnid=/);
});

// ============ 2. 设备指纹持久化 ============

test('getFingerprint：同一账号首次生成后保持稳定并落盘；不同账号互相独立；陈旧/缺字段记录会补齐', () => {
  const a1 = risk.getFingerprint('MUSIC_U=user-music-u');
  const a2 = risk.getFingerprint('MUSIC_U=user-music-u');
  assert.strictEqual(a1.rec.nuid, a2.rec.nuid);
  assert.strictEqual(a1.rec.deviceId, a2.rec.deviceId);
  assert.strictEqual(a1.rec.wnmcid, a2.rec.wnmcid);
  assert.strictEqual(a1.rec.nuid.length, 32);
  assert.strictEqual(a1.rec.deviceId.length, 52);
  assert.match(a1.rec.wnmcid, /^[a-z]{6}\.\d+\.01\.0$/);
  assert.ok(fs.existsSync(risk.FP_FILE));
  const disk = JSON.parse(fs.readFileSync(risk.FP_FILE, 'utf-8'));
  assert.strictEqual(disk.accounts[a1.key].nuid, a1.rec.nuid);
  assert.ok(!JSON.stringify(disk).includes('user-music-u'), '指纹文件不应出现 cookie 明文');

  const b = risk.getFingerprint('MUSIC_U=another-user');
  assert.notStrictEqual(b.key, a1.key);
  assert.notStrictEqual(b.rec.nuid, a1.rec.nuid);

  // 模拟旧记录缺 deviceId：重读时补齐并保留已有 nuid
  risk._resetMemory();
  const d2 = JSON.parse(fs.readFileSync(risk.FP_FILE, 'utf-8'));
  delete d2.accounts[a1.key].deviceId;
  fs.writeFileSync(risk.FP_FILE, JSON.stringify(d2));
  const a3 = risk.getFingerprint('MUSIC_U=user-music-u');
  assert.strictEqual(a3.rec.nuid, a1.rec.nuid);
  assert.strictEqual(a3.rec.deviceId.length, 52);
});

test('captureCookies：吸收 NMTID/_ntes_nuid/WNMCID；匿名 MUSIC_A 存为匿名 token（有 MUSIC_U 时不存）', () => {
  const cookie = 'MUSIC_U=user-music-u';
  const before = risk.getFingerprint(cookie).rec;
  const r = risk.captureCookies(cookie, [
    'NMTID=nm-tid-123; Path=/; Domain=.music.163.com',
    `_ntes_nuid=${'b'.repeat(32)}; Path=/`,
    'WNMCID=zzzzzz.1701.01.0; Path=/',
    'MUSIC_A=should-not-store; Path=/',
  ]);
  assert.strictEqual(r.changed, true);
  assert.strictEqual(r.nmtid, 'nm-tid-123');
  const after = risk.getFingerprint(cookie).rec;
  assert.strictEqual(after.nmtid, 'nm-tid-123');
  assert.strictEqual(after.nuid, 'b'.repeat(32));
  assert.strictEqual(after.wnmcid, 'zzzzzz.1701.01.0');
  assert.notStrictEqual(after.nuid, before.nuid);
  assert.strictEqual(risk.getAnonymousToken(), '', '已登录响应里的 MUSIC_A 不应覆盖匿名 token');

  // 相同值重复吸收不写脏
  const again = risk.captureCookies(cookie, ['NMTID=nm-tid-123; Path=/', `_ntes_nuid=${'b'.repeat(32)}`]);
  assert.strictEqual(again.changed, false);

  // 匿名：MUSIC_A 存为匿名 token
  const anon = risk.captureCookies('', ['MUSIC_A=anon-token-xyz; Path=/']);
  assert.strictEqual(anon.changed, true);
  assert.strictEqual(risk.getAnonymousToken(), 'anon-token-xyz');
});

// ============ 3. 调度器：最小间隔 / 并发上限 / 405 降速 ============

test('schedule：相邻请求按最小间隔排队；并发不超过 maxConcurrent 且确实并发', async () => {
  const starts = [];
  let active = 0;
  let peak = 0;
  // 执行 45ms > 间隔 15ms：第 2 个应在第 1 个还没结束时开始（并发 2），第 3 个必须等前两个之一结束
  const run = async () => {
    starts.push(Date.now());
    active += 1;
    peak = Math.max(peak, active);
    await sleep(45);
    active -= 1;
    return 'ok';
  };
  const t0 = Date.now();
  const results = await Promise.all([
    risk.schedule({ kind: 'read', label: 't', intervalMs: 15, run }),
    risk.schedule({ kind: 'read', label: 't', intervalMs: 15, run }),
    risk.schedule({ kind: 'read', label: 't', intervalMs: 15, run }),
  ]);
  assert.deepStrictEqual(results, ['ok', 'ok', 'ok']);
  assert.ok(starts[0] - t0 < 30, '第一个应立即开始');
  assert.ok(starts[1] - starts[0] >= 10, `第 2 个应等够间隔（实际 ${starts[1] - starts[0]}ms）`);
  assert.ok(starts[1] - starts[0] < 45, `第 2 个应在第 1 个结束前开始（实际间隔 ${starts[1] - starts[0]}ms）`);
  assert.ok(peak <= 2, `并发不应超过 2（实际 ${peak}）`);
  assert.strictEqual(peak, 2, '应出现 2 个并发');
  assert.ok(starts[2] - starts[0] >= 44, `第 3 个要等并发槽位释放（实际 ${starts[2] - starts[0]}ms）`);
});

test('recordFailure(405)：进入降速窗口，调度间隔按 slowFactor 放大；窗口过后自动恢复', async () => {
  const out = risk.recordFailure({ label: 'cloudsearch', crypto: 'eapi', identity: 'pc', code: 405 });
  assert.ok(out.slowUntil > Date.now());
  const sl = risk.slowInfo();
  assert.ok(sl && sl.factor === 3);
  const starts = [];
  const run = () => { starts.push(Date.now()); return 'ok'; };
  await risk.schedule({ kind: 'read', label: 'cloudsearch', intervalMs: 30, run });
  await risk.schedule({ kind: 'read', label: 'cloudsearch', intervalMs: 30, run });
  // 30ms × 3 = 90ms
  assert.ok(starts[1] - starts[0] >= 75, `降速后间隔应约 90ms（实际 ${starts[1] - starts[0]}ms）`);
  const st = risk.status();
  assert.strictEqual(st.stats.entries['cloudsearch|eapi|pc'].e405, 1);
  // 等窗口过期（slowMs=200）：自动不再降速
  await sleep(230);
  assert.strictEqual(risk.slowInfo(), null);
  starts.length = 0;
  await risk.schedule({ kind: 'read', label: 'cloudsearch', intervalMs: 30, run });
  await risk.schedule({ kind: 'read', label: 'cloudsearch', intervalMs: 30, run });
  assert.ok(starts[1] - starts[0] >= 25 && starts[1] - starts[0] < 75, `窗口过后应恢复 ~30ms（实际 ${starts[1] - starts[0]}ms）`);
});

// ============ 4. 熔断器 ============

test('recordFailure(-460)：全局冷却指数加倍并封顶（120→240→480→480），同时冷却通道；写盘可被其它进程读到', () => {
  const r1 = risk.recordFailure({ label: 'song_url_v1', channelKey: 'song_url_v1|eapi|pc', crypto: 'eapi', identity: 'pc', code: -460 });
  assert.strictEqual(r1.cooldownMs, 120);
  assert.strictEqual(r1.level, 1);
  assert.strictEqual(r1.channelBlocked, true);
  const b1 = risk.blockInfo();
  assert.strictEqual(b1.blocked, true);
  assert.ok(b1.retryAfterMs > 0 && b1.retryAfterMs <= 120);
  assert.strictEqual(risk.isChannelBlocked('song_url_v1|eapi|pc'), true);
  assert.strictEqual(risk.isChannelBlocked('song_url_v1|weapi|web'), false);

  const r2 = risk.recordFailure({ label: 'song_url_v1', channelKey: 'song_url_v1|eapi|pc', crypto: 'eapi', identity: 'pc', code: -460 });
  assert.strictEqual(r2.cooldownMs, 240);
  assert.strictEqual(r2.level, 2);
  const r3 = risk.recordFailure({ label: 'cloudsearch', crypto: 'eapi', identity: 'pc', code: -460 });
  assert.strictEqual(r3.cooldownMs, 480);
  const r4 = risk.recordFailure({ label: 'cloudsearch', crypto: 'eapi', identity: 'pc', code: -460 });
  assert.strictEqual(r4.cooldownMs, 480, '封顶 maxCooldownMs');
  assert.strictEqual(r4.level, 4);

  // 落盘：清内存缓存模拟另一个进程（CLI / Web）读取
  const disk = JSON.parse(fs.readFileSync(risk.RISK_FILE, 'utf-8'));
  assert.ok(disk.global.until > Date.now());
  assert.strictEqual(disk.global.level, 4);
  assert.strictEqual(disk.stats.entries['song_url_v1|eapi|pc'].e460, 2);
  risk._resetMemory();
  assert.strictEqual(risk.blockInfo().blocked, true);
  assert.strictEqual(risk.isChannelBlocked('song_url_v1|eapi|pc'), true);
});

test('recordSuccess：冷却过期后清零连续计数（下一次 -460 从基础冷却重新开始）', async () => {
  risk.recordFailure({ label: 'a', crypto: 'eapi', identity: 'pc', code: -460 });
  risk.recordFailure({ label: 'a', crypto: 'eapi', identity: 'pc', code: -460 });
  await sleep(280); // > 240ms（第 2 次冷却时长）
  assert.strictEqual(risk.blockInfo().blocked, false);
  risk.recordSuccess({ label: 'a', crypto: 'eapi', identity: 'pc' });
  risk.flushPending();
  const st = risk.status();
  assert.strictEqual(st.level, 0);
  assert.strictEqual(st.stats.entries['a|eapi|pc'].ok, 1);
  const r = risk.recordFailure({ label: 'a', crypto: 'eapi', identity: 'pc', code: -460 });
  assert.strictEqual(r.cooldownMs, 120, '成功后重新从基础冷却开始');
  assert.strictEqual(r.level, 1);
});

test('熔断期间：普通排队请求立即以 ELT_RISK_COOLDOWN 拒绝且不执行；降级链 bypassBlock 仍执行；冷却结束恢复', async () => {
  risk.recordFailure({ label: 'x', crypto: 'eapi', identity: 'pc', code: -460 });
  let ran = 0;
  await assert.rejects(
    () => risk.schedule({ kind: 'read', label: 'next', intervalMs: 5, run: () => { ran += 1; return 'nope'; } }),
    (e) => {
      assert.strictEqual(e.code, 'ELT_RISK_COOLDOWN');
      assert.strictEqual(e.body.code, -460);
      assert.ok(e.retryAfterMs > 0);
      assert.match(e.message, /-460.*冷却中/);
      return true;
    },
  );
  assert.strictEqual(ran, 0, '冷却期间不应真正执行');
  // 降级链任务允许继续
  const v = await risk.schedule({ kind: 'read', label: 'fallback', intervalMs: 5, bypassBlock: true, run: () => { ran += 1; return 'bypassed'; } });
  assert.strictEqual(v, 'bypassed');
  assert.strictEqual(ran, 1);
  // 冷却结束（cooldownMs=120）后普通任务恢复
  await sleep(150);
  const v2 = await risk.schedule({ kind: 'read', label: 'after', intervalMs: 5, run: () => 'resumed' });
  assert.strictEqual(v2, 'resumed');
});

test('在途请求触发 -460 时，队列里已排队的普通请求被立刻拒绝', async () => {
  let release;
  const p1 = risk.schedule({ kind: 'read', label: 'first', intervalMs: 500, run: () => new Promise((r) => { release = r; }) });
  // 让 first 真正开始执行
  await sleep(15);
  // 间隔 500ms：p2 只能先排在队列里
  const p2 = risk.schedule({ kind: 'read', label: 'queued', intervalMs: 500, run: () => 'should-not-run' });
  let p2err = null;
  p2.catch((e) => { p2err = e; });
  risk.recordFailure({ label: 'first', crypto: 'eapi', identity: 'pc', code: -460 });
  await sleep(5);
  assert.ok(p2err && p2err.code === 'ELT_RISK_COOLDOWN', '排队请求应被立刻拒绝');
  release('done');
  assert.strictEqual(await p1, 'done');
});

// ============ 5. call() 接入 ============

test('call：eapi 读请求自动统一成 pc 身份（os 字段 + 桌面 UA + 指纹），成功后计入统计并吸收 NMTID', async () => {
  moduleImpl = () => ({ status: 200, body: { code: 200, result: {} }, cookie: ['NMTID=from-server; Path=/'] });
  await netease.call('cloudsearch', { keywords: 'x' });
  assert.strictEqual(moduleCalls.length, 1);
  const p = moduleCalls[0].params;
  assert.match(p.cookie, /os=pc/);
  assert.match(p.cookie, /appver=3\.1\.17\.204416/);
  assert.match(p.cookie, /_ntes_nuid=[0-9a-f]{32}/);
  assert.match(p.cookie, /WNMCID=/);
  assert.match(p.cookie, /deviceId=[0-9A-F]{52}/);
  assert.match(p.ua, /NeteaseMusicDesktop/);
  assert.strictEqual(p.crypto, undefined, 'eapi 读请求不显式指定 crypto（交给模块默认）');
  risk.flushPending();
  assert.strictEqual(risk.status().stats.entries['cloudsearch|eapi|pc'].ok, 1);
  // Set-Cookie 里的 NMTID 被吸收进指纹，下一次请求带上
  moduleCalls.length = 0;
  await netease.call('cloudsearch', { keywords: 'y' });
  assert.match(moduleCalls[0].params.cookie, /NMTID=from-server/);
});

test('call：weapi 模块（song_detail）保持 web 身份（不覆盖 os/不带 UA，显式 crypto=weapi），仍带指纹', async () => {
  moduleImpl = () => ({ status: 200, body: { code: 200, songs: [] } });
  await netease.call('song_detail', { ids: '1' });
  const p = moduleCalls[0].params;
  assert.strictEqual(p.crypto, 'weapi');
  assert.strictEqual(p.ua, undefined, 'weapi 模块不覆写 UA（保持浏览器 UA）');
  assert.ok(!/(?:^|; )os=pc(?:;|$)/.test(p.cookie), 'web 身份不追加 os 字段');
  assert.match(p.cookie, /MUSIC_U=user-music-u/);
  assert.match(p.cookie, /_ntes_nuid=[0-9a-f]{32}/);
});

test('call：eapi 写操作模块（together 房间创建）auto 身份用 iphone（os=iphone + iPhone UA）；weapi 写模块（fm_trash）仍走 web', async () => {
  moduleImpl = () => ({ status: 200, body: { code: 200 } });
  await netease.call('listentogether_room_create', { type: 1 });
  const p = moduleCalls[0].params;
  assert.match(p.cookie, /os=iphone/);
  assert.match(p.cookie, /osver=16\.2/);
  assert.match(p.cookie, /channel=distribution/);
  assert.match(p.ua, /iPhone; iOS 16\.2/);
  assert.strictEqual(p.crypto, undefined);

  moduleCalls.length = 0;
  await netease.call('fm_trash', { id: 1, time: 25 });
  const p2 = moduleCalls[0].params;
  assert.strictEqual(p2.crypto, 'weapi');
  assert.ok(!/(?:^|; )os=iphone(?:;|$)/.test(p2.cookie), 'weapi 模块保持 web 身份');
  assert.strictEqual(p2.ua, undefined);
});

test('call：-460 → 抛错、进入全局熔断，下一次 call 不再发请求直接拒绝；405 → 进入降速', async () => {
  moduleImpl = () => Promise.reject({ status: 400, body: { code: -460, message: '检测到您的网络环境存在风险，请稍后再试' } });
  await assert.rejects(() => netease.call('cloudsearch', { keywords: 'x' }), (e) => e.body && e.body.code === -460);
  assert.strictEqual(moduleCalls.length, 1);
  assert.strictEqual(risk.blockInfo().blocked, true);
  await assert.rejects(() => netease.call('cloudsearch', { keywords: 'y' }), (e) => e.code === 'ELT_RISK_COOLDOWN');
  assert.strictEqual(moduleCalls.length, 1, '熔断期间不应再发请求');
  assert.strictEqual(risk.status().stats.entries['cloudsearch|eapi|pc'].e460, 1);

  // 405：换一份干净状态，验证降速窗口
  risk._resetMemory();
  writeEmptyState();
  moduleImpl = () => Promise.reject({ status: 400, body: { code: 405, msg: '操作太频繁' } });
  await assert.rejects(() => netease.call('cloudsearch', { keywords: 'z' }), (e) => e.body && e.body.code === 405);
  const sl = risk.slowInfo();
  assert.ok(sl && sl.factor === 3);
  assert.strictEqual(risk.status().stats.entries['cloudsearch|eapi|pc'].e405, 1);
});

test('call：未登录且无匿名 token → 先自举 register_anonimous(MUSIC_A)，再带 MUSIC_A 发请求；结果落盘复用', async () => {
  setCookie('');
  risk._resetMemory();
  writeEmptyFp();
  moduleCalls.length = 0;
  moduleImpl = (name) => {
    if (name === 'register_anonimous') {
      return { status: 200, body: { code: 200, cookie: 'MUSIC_A=anon-abc123; Path=/' }, cookie: ['MUSIC_A=anon-abc123; Path=/'] };
    }
    return { status: 200, body: { code: 200, result: {} }, cookie: [] };
  };
  await netease.call('cloudsearch', { keywords: 'anon' });
  assert.deepStrictEqual(moduleCalls.map((c) => c.name), ['register_anonimous', 'cloudsearch']);
  assert.strictEqual(risk.getAnonymousToken(), 'anon-abc123');
  const p = moduleCalls[1].params;
  assert.match(p.cookie, /MUSIC_A=anon-abc123/);
  assert.ok(!/MUSIC_U=/.test(p.cookie));
  // 第二次请求不再自举
  moduleCalls.length = 0;
  await netease.call('cloudsearch', { keywords: 'anon2' });
  assert.deepStrictEqual(moduleCalls.map((c) => c.name), ['cloudsearch']);
  assert.match(moduleCalls[0].params.cookie, /MUSIC_A=anon-abc123/);
});

test('call：riskControl.enabled=false 回到旧行为（不装饰 cookie / 不带 UA / 不排队不熔断）', async () => {
  const cfgPath = path.join(DATA, 'config.json');
  const cur = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
  cur.riskControl = { ...cur.riskControl, enabled: false };
  fs.writeFileSync(cfgPath, JSON.stringify(cur, null, 2));
  config.invalidateCache();
  moduleImpl = () => ({ status: 200, body: { code: 200, result: {} } });
  await netease.call('cloudsearch', { keywords: 'x' });
  const p = moduleCalls[0].params;
  assert.strictEqual(p.cookie, 'MUSIC_U=user-music-u; __csrf=csrf-token');
  assert.strictEqual(p.ua, undefined);
  assert.strictEqual(risk.blockInfo().blocked, false);
  // 还原
  cur.riskControl = { ...cur.riskControl, enabled: true };
  fs.writeFileSync(cfgPath, JSON.stringify(cur, null, 2));
  config.invalidateCache();
});

// ============ 6. songUrl 通道矩阵 ============

test('songUrl：默认顺序从 weapi 开始，成功即止；返回 channel 标记', async () => {
  moduleImpl = (name, params) => {
    assert.strictEqual(name, 'song_url_v1');
    assert.strictEqual(params.level, 'exhigh');
    return { status: 200, body: { code: 200, data: [{ url: 'https://cdn.example/weapi.mp3', freeTrialInfo: null }] } };
  };
  const r = await netease.songUrl('123', 'exhigh');
  assert.strictEqual(r.url, 'https://cdn.example/weapi.mp3');
  assert.strictEqual(r.channel, 'weapi');
  assert.strictEqual(r.trial, false);
  assert.strictEqual(moduleCalls.length, 1);
  const p = moduleCalls[0].params;
  assert.strictEqual(p.crypto, 'weapi');
  assert.strictEqual(p.ua, undefined);
  assert.match(p.cookie, /_ntes_nuid=[0-9a-f]{32}/);
});

test('songUrl：weapi -460 → 冷却该通道并立刻降级 eapi+iphone 成功；下一首跳过被冷却的 weapi', async () => {
  const seen = [];
  moduleImpl = (name, params) => {
    seen.push({ name, crypto: params.crypto || 'eapi', os: /(?:^|; )os=(\w+)/.exec(params.cookie || '') ? /(?:^|; )os=(\w+)/.exec(params.cookie)[1] : '', ua: params.ua || '' });
    if ((params.crypto || 'eapi') === 'weapi') return Promise.reject({ status: 400, body: { code: -460, message: '检测到您的网络环境存在风险' } });
    return { status: 200, body: { code: 200, data: [{ url: 'https://cdn.example/iphone.mp3' }] } };
  };
  const r = await netease.songUrl('1', 'standard');
  assert.strictEqual(r.url, 'https://cdn.example/iphone.mp3');
  assert.strictEqual(r.channel, 'iphone');
  assert.strictEqual(seen.length, 2);
  assert.strictEqual(seen[0].crypto, 'weapi');
  assert.strictEqual(seen[1].crypto, 'eapi');
  assert.strictEqual(seen[1].os, 'iphone');
  assert.match(seen[1].ua, /iPhone; iOS 16\.2/);
  assert.strictEqual(risk.isChannelBlocked('song_url_v1|weapi|web'), true);
  assert.strictEqual(risk.blockInfo().blocked, true, 'weapi -460 也触发全局熔断');

  // 全局熔断期间：新的取链请求直接停手（ELT_RISK_COOLDOWN），不再打官方接口
  seen.length = 0;
  await assert.rejects(() => netease.songUrl('2', 'standard'), (e) => e.code === 'ELT_RISK_COOLDOWN');
  assert.strictEqual(seen.length, 0, '别的新请求不应在熔断期间硬闯');
  // 冷却过期后：weapi 通道仍在冷却（300ms）直接跳过，走 iphone
  await sleep(140);
  const r2 = await netease.songUrl('2', 'standard');
  assert.strictEqual(r2.channel, 'iphone');
  assert.deepStrictEqual(seen.map((s) => s.crypto), ['eapi'], 'weapi 通道冷却中应跳过');
});

test('songUrl：三档 v1 全部 -460 → 兜底旧 /song/url（br 映射）；全部通道各自冷却', async () => {
  const names = [];
  moduleImpl = (name, params) => {
    names.push(`${name}:${params.crypto || 'eapi'}`);
    if (name === 'song_url') return { status: 200, body: { code: 200, data: [{ url: 'https://cdn.example/legacy.mp3', freeTrialInfo: { start: 0, end: 30 } }] } };
    return Promise.reject({ status: 400, body: { code: -460, message: '风控' } });
  };
  const r = await netease.songUrl('9', 'lossless');
  assert.strictEqual(r.url, 'https://cdn.example/legacy.mp3');
  assert.strictEqual(r.legacy, true);
  assert.strictEqual(r.trial, true);
  assert.strictEqual(r.trialEndMs, 30000);
  assert.deepStrictEqual(names, ['song_url_v1:weapi', 'song_url_v1:eapi', 'song_url_v1:eapi', 'song_url:eapi']);
  assert.strictEqual(moduleCalls[3].params.br, 999000, 'lossless → br=999000');
  assert.strictEqual(risk.isChannelBlocked('song_url_v1|weapi|web'), true);
  assert.strictEqual(risk.isChannelBlocked('song_url_v1|eapi|iphone'), true);
  assert.strictEqual(risk.isChannelBlocked('song_url_v1|eapi|pc'), true);
  assert.strictEqual(risk.status().stats.entries['song_url_v1|weapi|web'].e460, 1);
  assert.strictEqual(risk.status().stats.entries['song_url_v1|eapi|iphone'].e460, 1);
  assert.strictEqual(risk.status().stats.entries['song_url_v1|eapi|pc'].e460, 1);
});

test('songUrl：v1 返回 200 但无 url（变灰）直接返回 null，不降级乱试', async () => {
  moduleImpl = () => ({ status: 200, body: { code: 200, data: [{ url: null }] } });
  const r = await netease.songUrl('404', 'standard');
  assert.strictEqual(r, null);
  assert.strictEqual(moduleCalls.length, 1);
});

test('songUrl：旧接口也 -460 时抛风控错误并冷却旧通道；之后直接抛 ELT/RISK 错误不再发请求', async () => {
  moduleImpl = () => Promise.reject({ status: 400, body: { code: -460, message: '风控' } });
  await assert.rejects(() => netease.songUrl('5', 'standard'), (e) => e && e.body && e.body.code === -460);
  assert.strictEqual(risk.isChannelBlocked('song_url|eapi|pc'), true);
  assert.strictEqual(risk.isChannelBlocked('song_url_v1|weapi|web'), true);
  const callsBefore = moduleCalls.length;
  risk._resetMemory(); // 清内存但保留磁盘状态（模拟重启）
  await assert.rejects(() => netease.songUrl('5', 'standard'), (e) => {
    assert.ok(e.code === -460 || e.code === 'ELT_RISK_COOLDOWN' || (e.body && e.body.code === -460));
    return true;
  });
  // 所有通道 + 旧接口都在冷却：不应再发任何请求，直接抛
  assert.strictEqual(moduleCalls.length, callsBefore);
});

test('songUrl：riskControl.enabled=false → 旧逻辑（eapi v1，-460 后进程内冷却并改走旧接口，不写风控状态）', async () => {
  const cur = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf-8'));
  cur.riskControl = { ...cur.riskControl, enabled: false };
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify(cur, null, 2));
  config.invalidateCache();
  try {
    moduleImpl = (name) => {
      if (name === 'song_url_v1') return Promise.reject({ status: 400, body: { code: -460, message: '风控' } });
      return { status: 200, body: { code: 200, data: [{ url: 'https://cdn.example/old.mp3' }] } };
    };
    const r = await netease.songUrl('7', 'standard');
    assert.strictEqual(r.url, 'https://cdn.example/old.mp3');
    assert.strictEqual(r.legacy, true);
    assert.strictEqual(moduleCalls[0].params.crypto, undefined, '关闭防护层时不指定 weapi');
    assert.strictEqual(moduleCalls[0].params.ua, undefined);
    assert.strictEqual(risk.blockInfo().blocked, false);
  } finally {
    cur.riskControl = { ...cur.riskControl, enabled: true };
    fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify(cur, null, 2));
    config.invalidateCache();
  }
});

// ============ 7. callRaw 接入与代理出口降级 ============

test('callRaw：默认按写操作 → iphone 身份 + iPhone UA + 指纹进入 createOption；weapi 时走 web 身份', async () => {
  reqImpl = () => Promise.resolve({ status: 200, body: { code: 200, data: { ok: 1 } }, cookie: [] });
  const body = await netease.callRaw('/api/listen/together/sync/list/command/report', { roomId: 'r' });
  assert.deepStrictEqual(body, { code: 200, data: { ok: 1 } });
  assert.strictEqual(reqCalls.length, 1);
  const o = reqCalls[0].options;
  assert.strictEqual(o.crypto, 'eapi');
  assert.match(o.cookie, /os=iphone/);
  assert.match(o.cookie, /osver=16\.2/);
  assert.match(o.cookie, /MUSIC_U=user-music-u/);
  assert.match(o.cookie, /_ntes_nuid=[0-9a-f]{32}/);
  assert.match(o.ua, /iPhone; iOS 16\.2/);
  assert.strictEqual(o.checkToken, false, '不应默认带静态 checkToken');

  reqCalls.length = 0;
  await netease.callRaw('/api/msg/private/users', { offset: 0, limit: 30 }, { crypto: 'weapi', kind: 'read' });
  const o2 = reqCalls[0].options;
  assert.strictEqual(o2.crypto, 'weapi');
  assert.ok(!/(?:^|; )os=iphone(?:;|$)/.test(o2.cookie), 'weapi 不追加 eapi 身份字段');
  assert.ok(o2.ua === '' || o2.ua === undefined, 'weapi 不指定 UA');
  assert.match(o2.cookie, /_ntes_nuid=[0-9a-f]{32}/);
});

test('callRaw：-460 归一成 Error(code=-460) 并触发熔断；下一次 callRaw 直接 ELT_RISK_COOLDOWN 不发请求', async () => {
  reqImpl = () => Promise.reject({ status: 400, body: { code: -460, msg: 'Cheating' }, cookie: [] });
  await assert.rejects(() => netease.callRaw('/api/foo', {}), (e) => e instanceof Error && e.code === -460 && e.cookie === undefined);
  assert.strictEqual(reqCalls.length, 1);
  assert.strictEqual(risk.blockInfo().blocked, true);
  await assert.rejects(() => netease.callRaw('/api/foo', {}), (e) => e.code === 'ELT_RISK_COOLDOWN');
  assert.strictEqual(reqCalls.length, 1);
});

test('callRaw：非本机代理出口 -460 → 冷却期内改走直连重试一次；本机代理不切直连', async () => {
  // 先测本机代理：-460 不重试
  const localCfg = {
    cookie: 'MUSIC_U=user-music-u',
    proxy: { enabled: true, url: 'http://127.0.0.1:8080' },
    timeouts: { proxyCooldownMs: 30000 },
    riskControl: { ...RC, enabled: false },
  };
  reqImpl = () => Promise.reject({ status: 400, body: { code: -460, msg: 'Cheating' } });
  await assert.rejects(() => netease.callRaw('/api/foo', {}, { config: localCfg }), (e) => e.code === -460);
  assert.strictEqual(reqCalls.length, 1, '本机代理与直连同出口，不应重试直连');
  assert.strictEqual(reqCalls[0].options.proxy, 'http://127.0.0.1:8080');

  // 非本机代理：先代理（-460）→ 再直连（成功）
  reqCalls.length = 0;
  const remoteCfg = {
    cookie: 'MUSIC_U=user-music-u',
    proxy: { enabled: true, url: 'http://10.0.0.5:8888' },
    timeouts: { proxyCooldownMs: 30000 },
    riskControl: { ...RC, enabled: false },
  };
  const warn = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.join(' '));
  reqImpl = (uri, data, options) => {
    if (options.proxy) return Promise.reject({ status: 400, body: { code: -460, msg: 'Cheating' } });
    return Promise.resolve({ status: 200, body: { code: 200, ok: true }, cookie: [] });
  };
  try {
    const body = await netease.callRaw('/api/foo', {}, { config: remoteCfg });
    assert.deepStrictEqual(body, { code: 200, ok: true });
    assert.strictEqual(reqCalls.length, 2, '先代理、再直连');
    assert.strictEqual(reqCalls[0].options.proxy, 'http://10.0.0.5:8888');
    assert.strictEqual(reqCalls[1].options.proxy, undefined);
    assert.ok(warns.some((w) => w.includes('代理出口触发 -460')));
    // 冷却期内下一次直接直连（不再先试代理）
    reqCalls.length = 0;
    await netease.callRaw('/api/foo', {}, { config: remoteCfg });
    assert.strictEqual(reqCalls.length, 1);
    assert.strictEqual(reqCalls[0].options.proxy, undefined);
  } finally {
    console.warn = warn;
  }
});
