'use strict';
/**
 * 契约测试（tests/contract/api.test.js）
 * 目标：用最小依赖（node:test + fetch）锁住对外 HTTP 契约，重构后必须继续通过。
 * 不联网也能跑：涉及联网的用例超时/失败时跳过（t.skip），不影响其余断言。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { startServer, ROOT } = require('./helpers');

let srv;

before(async () => { srv = await startServer(); });
after(async () => { if (srv) await srv.close(); });

/** 读取 SSE 首帧（注释帧也算，确认连接建立且未挂起） */
async function readFirstSseChunk(pathname, timeoutMs = 3000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(srv.base + pathname, { signal: ac.signal });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    const reader = res.body.getReader();
    const { value } = await reader.read();
    try { reader.cancel(); } catch (e) { /* 忽略 */ }
    return value ? Buffer.from(value).toString('utf8') : '';
  } finally {
    clearTimeout(t);
  }
}

test('GET /api/health 返回 200 与基本结构', async () => {
  const r = await srv.request('/api/health');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.ok, true);
  assert.ok(r.json.proxy && typeof r.json.proxy.enabled === 'boolean');
  assert.ok(r.json.cookie && typeof r.json.cookie.has === 'boolean');
  assert.ok(r.json.library && typeof r.json.library.count === 'number');
});

test('GET /api/config：cookie 不明文回传，只给 hasCookie；字段结构保持', async () => {
  const r = await srv.request('/api/config');
  assert.strictEqual(r.status, 200);
  const c = r.json.config;
  assert.ok(c, '缺少 config');
  assert.strictEqual(c.cookie, '', '不应回传 cookie 明文');
  assert.strictEqual(typeof r.json.hasCookie, 'boolean');
  assert.strictEqual(typeof c.hasCookie, 'boolean');
  assert.ok(Array.isArray(r.json.qualityOptions) && r.json.qualityOptions.includes('lossless'));
  assert.ok(c.ui && typeof c.ui.webTheme === 'string' && typeof c.ui.glass === 'string');
  assert.strictEqual(typeof r.json.defaultDownloadDir, 'string');
  assert.ok(!/MUSIC_U=/.test(r.text), '响应体不应包含 cookie 明文');
});

test('POST /api/config：白名单归一化 + cookie 留空不覆盖 + 不污染真实数据目录', async () => {
  const before = (await srv.request('/api/config')).json;
  const prevQuality = before.config.quality;
  const prevTheme = before.config.ui.webTheme;

  // 先写入一个 cookie 再验证「留空不改」
  const set1 = await srv.request('/api/config', {
    method: 'POST',
    body: {
      quality: 'lossless',
      cookie: 'MUSIC_U=test-cookie-contract',
      ui: { webTheme: '不存在的方案', glass: 'clear' },
      dynamicCover: { provider: 'invalid-provider', both: true },
      songSync: { timeoutSec: 99999 },
      bilibili: { cookie: 'should-be-stripped' },
      someUnknownKey: 123,
    },
  });
  assert.strictEqual(set1.status, 200);
  assert.strictEqual(set1.json.ok, true);
  assert.strictEqual(set1.json.config.cookie, '', 'POST 响应也不应回传 cookie 明文');
  assert.strictEqual(set1.json.hasCookie, true);
  assert.strictEqual(set1.json.config.quality, 'lossless');
  // 非法 webTheme 丢弃，只保留合法 glass
  assert.strictEqual(set1.json.config.ui.webTheme, prevTheme);
  assert.strictEqual(set1.json.config.ui.glass, 'clear');
  // 非法 provider 被删除 → 保持原值（默认 auto）
  assert.notStrictEqual(set1.json.config.dynamicCover.provider, 'invalid-provider');
  // timeoutSec 夹到 1800 上限
  assert.strictEqual(set1.json.config.songSync.timeoutSec, 1800);
  // bilibili.cookie 不允许从配置页写（响应与磁盘都不应出现它）
  assert.ok(!JSON.stringify(set1.json).includes('should-be-stripped'));

  // 配置文件确实落在临时目录，且未写入被拒绝的字段
  const cfgFile = path.join(srv.tmpRoot, 'data', 'config.json');
  const disk = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert.strictEqual(disk.quality, 'lossless');
  // 凭证加密落盘（P1-1）：磁盘上只能是 vault:v1:… 密文，不能出现明文；config.load() 在内存里透明还原
  assert.ok(String(disk.cookie).startsWith('vault:v1:'), 'cookie 应加密落盘');
  assert.ok(!JSON.stringify(disk).includes('MUSIC_U=test-cookie-contract'), '磁盘上不应出现明文 cookie');
  const chk = spawnSync(process.execPath, ['-e', "const c=require('./lib/config').load();process.stdout.write(c.cookie)"], {
    cwd: ROOT, env: { ...process.env, NETEASE_APP_ROOT: srv.tmpRoot, NETEASE_CONFIG_NO_WATCH: '1' }, encoding: 'utf8', timeout: 60000,
  });
  assert.ok(/MUSIC_U=test-cookie-contract/.test(chk.stdout || ''), 'config.load 应透明还原明文 cookie');
  assert.ok(!/should-be-stripped/.test(JSON.stringify(disk)), 'bilibili.cookie 不应被写入');
  assert.strictEqual(disk.someUnknownKey, undefined, '未知顶层键不应写入');

  // 再次保存：cookie 留空（''）→ 保持原 cookie 不被清掉
  const set2 = await srv.request('/api/config', { method: 'POST', body: { cookie: '', quality: prevQuality } });
  assert.strictEqual(set2.json.ok, true);
  assert.strictEqual(set2.json.hasCookie, true, '留空 cookie 不应清掉已保存的 cookie');
  // 还原改动的项
  await srv.request('/api/config', { method: 'POST', body: { quality: prevQuality, ui: { glass: before.config.ui.glass } } });
});

test('搜索关键路径：空关键词报错；联网失败时安全跳过', async (t) => {
  const bad = await srv.request('/api/search?q=');
  assert.strictEqual(bad.json.ok, false);
  assert.match(bad.json.error, /关键词/);
  try {
    const r = await srv.request('/api/search?q=' + encodeURIComponent('晴天') + '&limit=1', { timeoutMs: 8000 });
    if (!r.json) return t.skip('非 JSON 响应（可能无网络）');
    if (!r.json.ok) return t.skip(`联网不可用，跳过：${r.json.error}`);
    assert.ok(Array.isArray(r.json.data.songs));
  } catch (e) {
    t.skip(`搜索请求超时/无网络，跳过：${e.message}`);
  }
});

test('解析与下载关键路径（离线参数校验）', async () => {
  const resolve = await srv.request('/api/resolve', { method: 'POST', body: {} });
  assert.strictEqual(resolve.json.ok, false);
  assert.match(resolve.json.error, /链接|类型/);
  // 统一错误补充中间件：ok:false 带 stage / reqId
  assert.ok(resolve.json.stage, '缺少 stage');
  assert.ok(resolve.json.reqId, '缺少 reqId');
  assert.ok(resolve.headers.get('x-request-id'), '缺少 X-Request-Id 响应头');

  const dl1 = await srv.request('/api/download', { method: 'POST', body: { songs: [] } });
  assert.strictEqual(dl1.json.ok, false);
  assert.match(dl1.json.error, /没有要下载/);
  const dl2 = await srv.request('/api/download', { method: 'POST', body: { songs: ['不存在id'] } });
  assert.strictEqual(dl2.json.ok, false);
  assert.match(dl2.json.error, /缺失|没有/);

  // 非法 JSON body → 统一 {ok:false}（不是 HTML）
  const raw = await srv.request('/api/download', { method: 'POST', headers: { 'content-type': 'application/json' }, body: undefined });
  assert.ok(raw.status < 500);
});

test('音乐库 / 错误日志 / 任务接口', async () => {
  const h = await srv.request('/api/history');
  assert.strictEqual(h.status, 200);
  assert.strictEqual(h.json.ok, true);
  assert.ok(Array.isArray(h.json.items));
  assert.strictEqual(typeof h.json.missing, 'number');
  assert.strictEqual(typeof h.json.total, 'number');
  assert.ok(h.json.stats);
  assert.strictEqual(typeof h.json.downloadDir, 'string');

  const del = await srv.request('/api/history/no-such-id', { method: 'DELETE' });
  assert.strictEqual(del.json.ok, false);
  assert.match(del.json.error, /不存在/);

  const errs = await srv.request('/api/errors');
  assert.strictEqual(errs.json.ok, true);
  assert.ok(Array.isArray(errs.json.items));
  const cd = await srv.request('/api/history/redownload', { method: 'POST', body: { ids: [] } });
  assert.strictEqual(cd.json.ok, false);
  const er = await srv.request('/api/errors/redownload', { method: 'POST', body: { ids: [] } });
  assert.strictEqual(er.json.ok, false);
  const delErr = await srv.request('/api/errors/nope', { method: 'DELETE' });
  assert.strictEqual(delErr.json.ok, false);
  const clrErr = await srv.request('/api/errors', { method: 'DELETE' });
  assert.strictEqual(clrErr.json.ok, true);

  const tasks = await srv.request('/api/tasks');
  assert.strictEqual(tasks.json.ok, true);
  assert.ok(Array.isArray(tasks.json.tasks));
  const tget = await srv.request('/api/task/nope');
  assert.strictEqual(tget.json.ok, false);
  const tcancel = await srv.request('/api/task/nope/cancel', { method: 'POST' });
  assert.strictEqual(tcancel.json.ok, false);
});

test('试听控制接口', async () => {
  const st = await srv.request('/api/preview/status');
  assert.strictEqual(st.json.ok, true);
  assert.ok(st.json.data && typeof st.json.data === 'object');
  const prog = await srv.request('/api/preview/progress', { method: 'POST', body: { positionMs: 0, playing: false } });
  assert.strictEqual(prog.json.ok, true);
  const bad = await srv.request('/api/preview/control', { method: 'POST', body: { action: 'bogus' } });
  assert.strictEqual(bad.json.ok, false);
  assert.match(bad.json.hint || '', /pause/);
  const start = await srv.request('/api/preview/start', { method: 'POST', body: {} });
  assert.strictEqual(start.json.ok, false);
  assert.match(start.json.error, /缺少 song/);
  const stop = await srv.request('/api/preview/stop', { method: 'POST' });
  assert.strictEqual(stop.json.ok, true);
});

test('SSE 首帧：/api/events（统一总线）与旧路径', async () => {
  const first = await readFirstSseChunk('/api/events');
  assert.match(first, /connected|^event:/);
  const logFirst = await readFirstSseChunk('/api/events?topics=log&since=0');
  assert.match(logFirst, /connected|event: log/);
  const previewFirst = await readFirstSseChunk('/api/preview/events');
  assert.match(previewFirst, /event: state|data:/);
});

test('B 站只读接口不再 404', async () => {
  for (const p of ['/api/bili/login-status', '/api/bili/accounts', '/api/bili/tasks', '/api/bili/library']) {
    const r = await srv.request(p);
    assert.notStrictEqual(r.status, 404, `${p} 返回 404`);
    assert.ok(r.json && typeof r.json.ok === 'boolean', `${p} 应返回 JSON`);
  }
});

test('前端调用的每个 /api/* 字面量都能拿到非 404', async () => {
  const feFiles = ['public/app.js', 'public/bili.js', 'public/index.html', 'public/js/core.js', 'public/js/debug.js']
    .map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f));
  const literals = new Set();
  for (const f of feFiles) {
    const src = fs.readFileSync(f, 'utf8');
    const re = /['"`](\/api\/[A-Za-z0-9_/-]+)/g;
    let m;
    while ((m = re.exec(src))) literals.add(m[1]);
  }
  const failures = [];
  const methods = ['GET', 'POST', 'DELETE'];
  for (const lit of literals) {
    const clean = lit.replace(/\/+$/, '') || '/api';
    const candidates = [...new Set([lit, clean, clean + '1', clean + '/1'])];
    let pass = false;
    let last = '';
    for (const cand of candidates) {
      for (const method of methods) {
        try {
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 1200);
          const res = await fetch(srv.base + cand, {
            method,
            headers: method === 'GET' ? undefined : { 'content-type': 'application/json' },
            body: method === 'GET' ? undefined : '{}',
            signal: ac.signal,
          });
          clearTimeout(timer);
          const ct = res.headers.get('content-type') || '';
          if (ct.includes('text/event-stream')) { try { ac.abort(); } catch (e) { /* 忽略 */ } }
          else { try { await res.text(); } catch (e) { /* 忽略 */ } }
          if (res.status !== 404 && res.status !== 405) { pass = true; break; }
          last = `${method} ${cand} → ${res.status}`;
        } catch (e) {
          // 超时：说明路由存在且处理器在干活（可能卡在联网），算作非 404
          pass = true;
          break;
        }
      }
      if (pass) break;
    }
    if (!pass) failures.push(`${lit}（最后尝试：${last}）`);
  }
  assert.deepStrictEqual(failures, [], `以下前端调用 404：\n${failures.join('\n')}`);
});

test('新增 ops 相关接口：/api/ops 自省 · /api/files · /api/sources · /api/cache · 解析错误路径', async () => {
  const ops = await srv.request('/api/ops');
  assert.strictEqual(ops.status, 200);
  assert.strictEqual(ops.json.ok, true);
  assert.ok(Array.isArray(ops.json.ops) && ops.json.ops.length >= 27);
  assert.ok(ops.json.ops.some((o) => o.name === 'search.query' && o.params && o.params.q));
  assert.ok(ops.json.ops.some((o) => o.name === 'files.list'));

  const files = await srv.request('/api/files');
  assert.strictEqual(files.json.ok, true);
  assert.ok(Array.isArray(files.json.files));
  assert.strictEqual(typeof files.json.dir, 'string');

  const src = await srv.request('/api/sources');
  assert.strictEqual(src.json.ok, true);
  assert.ok(Array.isArray(src.json.sources) && src.json.sources.includes('24bit'));
  assert.ok(Array.isArray(src.json.fallbackOrder));

  const cache = await srv.request('/api/cache');
  assert.strictEqual(cache.json.ok, true);
  assert.ok(cache.json.cache && cache.json.cache.search);
  const cleared = await srv.request('/api/cache/clear', { method: 'POST', body: {} });
  assert.strictEqual(cleared.json.ok, true);

  const badResolve = await srv.request('/api/resolve', { method: 'POST', body: { url: 'https://example.com/not-a-song' } });
  assert.strictEqual(badResolve.json.ok, false);
  assert.match(badResolve.json.error, /无法从链接解析/);
  const ws = await srv.request('/api/search?q=%20%20');
  assert.strictEqual(ws.json.ok, false);
  assert.match(ws.json.error, /关键词/);
  const noAlbum = await srv.request('/api/album');
  assert.strictEqual(noAlbum.json.ok, false);
  assert.match(noAlbum.json.error, /缺少专辑/);
  const noList = await srv.request('/api/playlist');
  assert.match(noList.json.error, /缺少歌单/);
});

test('一起听：GET /api/listen-together/state 字段形状（默认未启用、未进房）', async () => {
  const r = await srv.request('/api/listen-together/state');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.ok, true);
  const d = r.json.data;
  assert.ok(d && typeof d === 'object');
  assert.strictEqual(typeof d.enabled, 'boolean');
  assert.strictEqual(typeof d.connected, 'boolean');
  assert.strictEqual(typeof d.status, 'string');
  assert.strictEqual(typeof d.roomId, 'string');
  assert.strictEqual(typeof d.inviterId, 'string');
  assert.strictEqual(typeof d.creatorId, 'string');
  assert.strictEqual(typeof d.role, 'string');
  assert.strictEqual(typeof d.chatRoomId, 'string');
  assert.strictEqual(typeof d.inviteLink, 'string');
  assert.ok(Array.isArray(d.members));
  assert.strictEqual(d.remote, null);
  assert.ok(d.local && typeof d.local === 'object');
  assert.strictEqual(typeof d.local.active, 'boolean');
  assert.strictEqual(typeof d.local.songId, 'string');
  assert.strictEqual(typeof d.local.playing, 'boolean');
  assert.strictEqual(typeof d.local.positionMs, 'number');
  assert.strictEqual(typeof d.lastPollAt, 'number');
  assert.strictEqual(typeof d.lastHeartbeatAt, 'number');
  assert.strictEqual(typeof d.lastError, 'string');
  assert.strictEqual(typeof d.lastHeartbeatError, 'string');
  assert.strictEqual(d.lastHeartbeatError, '');
  assert.strictEqual(typeof d.pollMs, 'number');
  assert.strictEqual(typeof d.heartbeatMs, 'number');
  // 第二轮新增：房间类型与 IM 桥状态（非敏感骨架，未进房时 kind 为空）
  assert.strictEqual(d.kind, '');
  assert.ok(d.imStatus && typeof d.imStatus === 'object');
  assert.strictEqual(typeof d.imStatus.enabled, 'boolean');
  assert.strictEqual(typeof d.imStatus.available, 'boolean');
  assert.strictEqual(typeof d.imStatus.state, 'string');
  assert.strictEqual(typeof d.imStatus.mode, 'string');
  assert.strictEqual(d.imStatus.connected, false);
  assert.strictEqual(typeof d.imStatus.fallback, 'boolean');
  assert.strictEqual(typeof d.imStatus.reconnectAttempt, 'number');
  assert.strictEqual(typeof d.imStatus.lastError, 'string');
  assert.strictEqual(typeof d.imStatus.lastConnectedAt, 'number');
  assert.strictEqual(typeof d.imStatus.lastMessageAt, 'number');
  assert.strictEqual(typeof d.imStatus.lastSendAt, 'number');
  assert.strictEqual(typeof d.imStatus.kind, 'string');
  assert.strictEqual(typeof d.imStatus.at, 'number');
  // 本地播放推送 / 初始列表上报观测字段（双人房）
  assert.strictEqual(typeof d.initialListReported, 'boolean');
  assert.strictEqual(d.initialListReported, false);
  assert.strictEqual(typeof d.initialListAt, 'number');
  assert.strictEqual(typeof d.initialListError, 'string');
  assert.strictEqual(typeof d.lastPushAt, 'number');
  assert.strictEqual(typeof d.lastPushSongId, 'string');
  // 同步对面歌单 / 后台预缓存观测字段
  assert.strictEqual(typeof d.lastPrecacheAt, 'number');
  assert.strictEqual(d.lastPrecacheAt, 0);
  assert.strictEqual(d.lastPrecache, null);
  // 凭证零泄露：快照 / IM 状态里不得出现 token / accId 字段
  assert.strictEqual(d.imStatus.token, undefined);
  assert.strictEqual(d.imStatus.accId, undefined);
  assert.strictEqual(d.token, undefined);
  // 默认配置 listenTogether.enabled=false，没有人进过房间
  assert.strictEqual(d.enabled, false);
  assert.strictEqual(d.connected, false);
  assert.strictEqual(d.status, 'idle');
  assert.strictEqual(d.roomId, '');
});

test('一起听：POST create / join / leave / report 响应形状（未启用 / 未登录 / 无房间）', async () => {
  const create = await srv.request('/api/listen-together/create', { method: 'POST', body: {} });
  assert.strictEqual(create.status, 200);
  assert.strictEqual(create.json.ok, false);
  assert.strictEqual(create.json.code, 'ELT_DISABLED');
  assert.strictEqual(typeof create.json.error, 'string');

  const join = await srv.request('/api/listen-together/join', {
    method: 'POST',
    body: { link: 'https://st.music.163.com/listen-together/share/?roomId=R1&inviterId=900000001' },
  });
  assert.strictEqual(join.status, 200);
  assert.strictEqual(join.json.ok, false);
  assert.strictEqual(join.json.code, 'ELT_DISABLED');
  assert.strictEqual(typeof join.json.error, 'string');

  const leave = await srv.request('/api/listen-together/leave', { method: 'POST', body: {} });
  assert.strictEqual(leave.status, 200);
  assert.strictEqual(leave.json.ok, true);
  assert.strictEqual(leave.json.data.ok, true);
  assert.strictEqual(leave.json.data.ended, false);

  const report = await srv.request('/api/listen-together/report', {
    method: 'POST',
    body: { commandType: 'GOTO', songId: '111' },
  });
  assert.strictEqual(report.status, 200);
  assert.strictEqual(report.json.ok, false);
  assert.strictEqual(report.json.code, 'ELT_NO_ROOM');
  assert.strictEqual(typeof report.json.error, 'string');

  // 参数 schema 校验：非法 commandType → EINVAL
  const bad = await srv.request('/api/listen-together/report', { method: 'POST', body: { commandType: 'BOGUS' } });
  assert.strictEqual(bad.status, 200);
  assert.strictEqual(bad.json.ok, false);
  assert.strictEqual(bad.json.code, 'EINVAL');
  assert.match(bad.json.error, /commandType/);
});

test('一起听：POST /api/listen-together/push 响应形状（未启用 / 未进房 / 参数校验）', async () => {
  // push 与 report 同族：房间闸门在 enabled 之前，未进房一律 ELT_NO_ROOM（enabled 闸门在单测里覆盖）
  const off = await srv.request('/api/listen-together/push', { method: 'POST', body: {} });
  assert.strictEqual(off.status, 200);
  assert.strictEqual(off.json.ok, false);
  assert.strictEqual(off.json.code, 'ELT_NO_ROOM');
  assert.strictEqual(typeof off.json.error, 'string');

  // 启用但未进房同样 ELT_NO_ROOM；用 finally 还原默认，避免污染后续用例
  const on = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: true } } });
  assert.strictEqual(on.json.ok, true);
  try {
    const noRoom = await srv.request('/api/listen-together/push', { method: 'POST', body: { songId: '111' } });
    assert.strictEqual(noRoom.json.ok, false);
    assert.strictEqual(noRoom.json.code, 'ELT_NO_ROOM');
  } finally {
    const restored = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: false } } });
    assert.strictEqual(restored.json.config.listenTogether.enabled, false);
  }

  // 参数 schema：非法 playStatus → EINVAL（不进业务、不发上报）
  const bad = await srv.request('/api/listen-together/push', { method: 'POST', body: { playStatus: 'BOGUS' } });
  assert.strictEqual(bad.status, 200);
  assert.strictEqual(bad.json.ok, false);
  assert.strictEqual(bad.json.code, 'EINVAL');
  assert.match(bad.json.error, /playStatus/);
});

test('一起听：POST /api/listen-together/playlist/sync 响应形状（未进房 / 参数校验）与 op 自省', async () => {
  // 未进房 → ELT_NO_ROOM（房间闸门在 enabled 之前）
  const off = await srv.request('/api/listen-together/playlist/sync', { method: 'POST', body: {} });
  assert.strictEqual(off.status, 200);
  assert.strictEqual(off.json.ok, false);
  assert.strictEqual(off.json.code, 'ELT_NO_ROOM');
  const on = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: true } } });
  assert.strictEqual(on.json.ok, true);
  try {
    const noRoom = await srv.request('/api/listen-together/playlist/sync', { method: 'POST', body: { precache: false, limit: 3 } });
    assert.strictEqual(noRoom.json.ok, false);
    assert.strictEqual(noRoom.json.code, 'ELT_NO_ROOM');
  } finally {
    const restored = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: false } } });
    assert.strictEqual(restored.json.config.listenTogether.enabled, false);
  }
  // 参数 schema：limit 超界 / 非整数 → EINVAL，不进业务
  for (const body of [{ limit: 0 }, { limit: 999 }, { limit: 'abc' }]) {
    const bad = await srv.request('/api/listen-together/playlist/sync', { method: 'POST', body });
    assert.strictEqual(bad.status, 200);
    assert.strictEqual(bad.json.ok, false);
    assert.strictEqual(bad.json.code, 'EINVAL', JSON.stringify(body));
    assert.match(bad.json.error, /limit/);
  }
  const ops = await srv.request('/api/ops');
  const op = ops.json.ops.find((o) => o.name === 'lt.playlist.sync');
  assert.ok(op, '/api/ops 应包含 lt.playlist.sync');
  assert.ok(op.params && op.params.precache && op.params.limit);
  assert.strictEqual(op.params.limit.min, 1);
  assert.strictEqual(op.params.limit.max, 200);
});

test('一起听：GET /api/listen-together/events SSE 首帧带 state 快照', async () => {
  const first = await readFirstSseChunk('/api/listen-together/events');
  assert.match(first, /^event: state\ndata: /);
  const m = /^event: state\ndata: (.+)\n\n/s.exec(first);
  assert.ok(m, `首帧应为 state 事件，实际：${JSON.stringify(first.slice(0, 120))}`);
  const d = JSON.parse(m[1]);
  assert.strictEqual(typeof d.enabled, 'boolean');
  assert.strictEqual(typeof d.connected, 'boolean');
  assert.strictEqual(d.status, 'idle');
  assert.ok(d.local && typeof d.local === 'object');
  // 首帧仍为 state（契约兼容），并带本轮新增的 kind / imStatus
  assert.strictEqual(typeof d.kind, 'string');
  assert.ok(d.imStatus && typeof d.imStatus === 'object' && typeof d.imStatus.state === 'string');
});

test('一起听（第二轮）：多人房 / 聊天 / IM / 邀请 新路由在未启用或未进房时的响应形状', async () => {
  // 未启用（默认 listenTogether.enabled=false）：多人建房/加入 → ELT_DISABLED
  const mc = await srv.request('/api/listen-together/multi/create', { method: 'POST', body: {} });
  assert.strictEqual(mc.status, 200);
  assert.strictEqual(mc.json.ok, false);
  assert.strictEqual(mc.json.code, 'ELT_DISABLED');
  assert.strictEqual(typeof mc.json.error, 'string');

  const mj = await srv.request('/api/listen-together/multi/join', { method: 'POST', body: {} });
  assert.strictEqual(mj.status, 200);
  assert.strictEqual(mj.json.ok, false);
  assert.strictEqual(mj.json.code, 'ELT_DISABLED');

  // 未进房、无需联网的路由
  const ml = await srv.request('/api/listen-together/multi/leave', { method: 'POST', body: {} });
  assert.strictEqual(ml.json.ok, true);
  assert.strictEqual(ml.json.data.ok, true);
  assert.strictEqual(ml.json.data.ended, false);

  // P3-2：enabled=false 统一优先返回 ELT_DISABLED（不再落到 ELT_NO_ROOM / ELT_IM_DISABLED）
  for (const p of ['/api/listen-together/multi/status', '/api/listen-together/multi/queue', '/api/listen-together/chat/history', '/api/listen-together/match/status']) {
    const r = await srv.request(p);
    assert.strictEqual(r.status, 200, p);
    assert.strictEqual(r.json.ok, false, p);
    assert.strictEqual(r.json.code, 'ELT_DISABLED', p);
    assert.strictEqual(typeof r.json.error, 'string', p);
    assert.match(r.json.error, /listenTogether\.enabled/, p);
  }

  const op1 = await srv.request('/api/listen-together/multi/operate', { method: 'POST', body: { operate: 1, songId: '3460803535' } });
  assert.strictEqual(op1.json.ok, false);
  assert.strictEqual(op1.json.code, 'ELT_DISABLED');
  // schema 校验先于业务闸门：非法 operate → EINVAL（不发上游）
  const opBad = await srv.request('/api/listen-together/multi/operate', { method: 'POST', body: { operate: 6, songId: '123' } });
  assert.strictEqual(opBad.json.ok, false);
  assert.strictEqual(opBad.json.code, 'EINVAL');
  assert.match(opBad.json.error, /operate/);

  // chat/send：缺 text → EINVAL（schema）；有 text 但未启用 → ELT_DISABLED
  const csBad = await srv.request('/api/listen-together/chat/send', { method: 'POST', body: {} });
  assert.strictEqual(csBad.json.ok, false);
  assert.strictEqual(csBad.json.code, 'EINVAL');
  const cs = await srv.request('/api/listen-together/chat/send', { method: 'POST', body: { text: 'hello' } });
  assert.strictEqual(cs.json.ok, false);
  assert.strictEqual(cs.json.code, 'ELT_DISABLED');

  // im/status：未进房给出非敏感骨架
  const im = await srv.request('/api/listen-together/im/status');
  assert.strictEqual(im.status, 200);
  assert.strictEqual(im.json.ok, true);
  assert.strictEqual(typeof im.json.data.enabled, 'boolean');
  assert.strictEqual(typeof im.json.data.state, 'string');
  assert.strictEqual(im.json.data.connected, false);
  assert.strictEqual(im.json.data.token, undefined);
  assert.strictEqual(im.json.data.accId, undefined);

  // invite/send：未启用 → ELT_DISABLED（先于 uid 校验，不查登录态 / 不发私信）
  for (const uid of ['abc', '12345']) {
    const inv = await srv.request('/api/listen-together/invite/send', { method: 'POST', body: { uid } });
    assert.strictEqual(inv.json.ok, false, uid);
    assert.strictEqual(inv.json.code, 'ELT_DISABLED', uid);
  }
  // P3-1：invite/contacts 未启用 → ELT_DISABLED，且不调上游（loginStatus / msg_private）
  const ic = await srv.request('/api/listen-together/invite/contacts');
  assert.strictEqual(ic.status, 200);
  assert.strictEqual(ic.json.ok, false);
  assert.strictEqual(ic.json.code, 'ELT_DISABLED');
  assert.match(ic.json.error, /listenTogether\.enabled/);

  // 新 ops 已在 /api/ops 自省清单中
  const ops = await srv.request('/api/ops');
  assert.strictEqual(ops.json.ok, true);
  const names = new Set(ops.json.ops.map((o) => o.name));
  for (const n of ['lt.multi.create', 'lt.multi.join', 'lt.multi.leave', 'lt.multi.status', 'lt.multi.queue', 'lt.multi.operate',
    'lt.chat.history', 'lt.chat.send', 'lt.im.status', 'lt.invite.send', 'lt.invite.contacts', 'lt.push', 'lt.playlist.sync',
    'lt.match.start', 'lt.match.cancel', 'lt.match.status', 'lt.match.ack']) {
    assert.ok(names.has(n), `缺少 op：${n}`);
  }
  const opMatch = ops.json.ops.find((o) => o.name === 'lt.match.start');
  assert.ok(opMatch.params && opMatch.params.type && opMatch.params.type.min === 1 && opMatch.params.type.max === 2);
  for (const p of ['/api/listen-together/match/start', '/api/listen-together/match/cancel', '/api/listen-together/match/ack']) {
    const r = await srv.request(p, { method: 'POST', body: { roomId: 'R1' } });
    assert.strictEqual(r.status, 200, p);
    assert.strictEqual(r.json.ok, false, p);
    assert.strictEqual(r.json.code, 'ELT_DISABLED', p);
  }
  const opPush = ops.json.ops.find((o) => o.name === 'lt.push');
  assert.ok(opPush.params && opPush.params.songId && opPush.params.playStatus && opPush.params.playStatus.enum);
  assert.deepStrictEqual(opPush.params.playStatus.enum, ['PLAY', 'PAUSE']);
  const opChatSend = ops.json.ops.find((o) => o.name === 'lt.chat.send');
  assert.ok(opChatSend.params && opChatSend.params.text && opChatSend.params.text.required === true);
});

test('一起听（第二轮）：配置 listenTogether.im / multi 可写、默认 true、归一化为布尔', async () => {
  const before = (await srv.request('/api/config')).json.config.listenTogether;
  assert.ok(before && typeof before === 'object');
  assert.strictEqual(typeof before.enabled, 'boolean');
  assert.strictEqual(before.enabled, false, '默认 enabled=false');
  assert.strictEqual(typeof before.im, 'boolean');
  assert.strictEqual(typeof before.multi, 'boolean');
  assert.strictEqual(before.im, true);
  assert.strictEqual(before.multi, true);

  // 未启用时关闭 im/multi：enabled 优先 → ELT_DISABLED（P3-2：先 enabled，再 im/multi）
  const off0 = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: false, im: false, multi: false } } });
  assert.strictEqual(off0.status, 200);
  assert.strictEqual(off0.json.ok, true);
  assert.strictEqual(off0.json.config.listenTogether.enabled, false);
  const csOff = await srv.request('/api/listen-together/chat/send', { method: 'POST', body: { text: 'hi' } });
  assert.strictEqual(csOff.json.ok, false);
  assert.strictEqual(csOff.json.code, 'ELT_DISABLED');
  const msOff = await srv.request('/api/listen-together/multi/status');
  assert.strictEqual(msOff.json.ok, false);
  assert.strictEqual(msOff.json.code, 'ELT_DISABLED');

  // 启用后关闭 im / multi：chat/send|history → ELT_IM_DISABLED（不依赖是否进房），multi/status|queue → ELT_MULTI_DISABLED
  const off = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: true, im: false, multi: false } } });
  assert.strictEqual(off.status, 200);
  assert.strictEqual(off.json.ok, true);
  assert.strictEqual(off.json.config.listenTogether.enabled, true);
  assert.strictEqual(off.json.config.listenTogether.im, false);
  assert.strictEqual(off.json.config.listenTogether.multi, false);
  // 未传的 listenTogether 字段保持不变（pollMs 等不被抹掉）
  assert.strictEqual(off.json.config.listenTogether.pollMs, before.pollMs);
  const im = await srv.request('/api/listen-together/im/status');
  assert.strictEqual(im.json.ok, true);
  assert.strictEqual(im.json.data.enabled, false);
  assert.strictEqual(im.json.data.state, 'disabled');
  const cs = await srv.request('/api/listen-together/chat/send', { method: 'POST', body: { text: 'hi' } });
  assert.strictEqual(cs.json.ok, false);
  assert.strictEqual(cs.json.code, 'ELT_IM_DISABLED');
  const ch = await srv.request('/api/listen-together/chat/history');
  assert.strictEqual(ch.json.ok, false);
  assert.strictEqual(ch.json.code, 'ELT_IM_DISABLED');
  const ms = await srv.request('/api/listen-together/multi/status');
  assert.strictEqual(ms.json.ok, false);
  assert.strictEqual(ms.json.code, 'ELT_MULTI_DISABLED');
  const mq = await srv.request('/api/listen-together/multi/queue');
  assert.strictEqual(mq.json.ok, false);
  assert.strictEqual(mq.json.code, 'ELT_MULTI_DISABLED');

  // P4：字符串布尔语义一致性（'false'/'0'/'no' → false；'true'/'yes'/'on' → true；非法值忽略不写入）
  const strFalse = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: 'false', im: '0', multi: 'no' } } });
  assert.strictEqual(strFalse.json.ok, true);
  assert.strictEqual(strFalse.json.config.listenTogether.enabled, false);
  assert.strictEqual(strFalse.json.config.listenTogether.im, false);
  assert.strictEqual(strFalse.json.config.listenTogether.multi, false);
  const strTrue = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: 'true', im: ' yes ', multi: 'on' } } });
  assert.strictEqual(strTrue.json.ok, true);
  assert.strictEqual(strTrue.json.config.listenTogether.enabled, true);
  assert.strictEqual(strTrue.json.config.listenTogether.im, true);
  assert.strictEqual(strTrue.json.config.listenTogether.multi, true);
  const ignored = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: 'maybe', im: null, multi: {} } } });
  assert.strictEqual(ignored.json.ok, true);
  assert.strictEqual(ignored.json.config.listenTogether.enabled, true, '非法字符串应被忽略，保持原值');
  assert.strictEqual(ignored.json.config.listenTogether.im, true, 'null 应被忽略，保持原值');
  assert.strictEqual(ignored.json.config.listenTogether.multi, true, '对象应被忽略，保持原值');

  // 还原默认（enabled=false, im=true, multi=true）
  const restored = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: false, im: true, multi: true } } });
  assert.strictEqual(restored.json.ok, true);
  assert.strictEqual(restored.json.config.listenTogether.enabled, false);
  assert.strictEqual(restored.json.config.listenTogether.im, true);
  assert.strictEqual(restored.json.config.listenTogether.multi, true);
});

test('一起听（第二轮）：enabled=true 但未进房时各路由返回 ELT_NO_ROOM / EINVAL（P3-2 闸门顺序）', async () => {
  const on = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: true } } });
  assert.strictEqual(on.json.ok, true);
  assert.strictEqual(on.json.config.listenTogether.enabled, true);
  try {
    for (const p of ['/api/listen-together/multi/status', '/api/listen-together/multi/queue', '/api/listen-together/chat/history']) {
      const r = await srv.request(p);
      assert.strictEqual(r.json.ok, false, p);
      assert.strictEqual(r.json.code, 'ELT_NO_ROOM', p);
    }
    const op1 = await srv.request('/api/listen-together/multi/operate', { method: 'POST', body: { operate: 1, songId: '3460803535' } });
    assert.strictEqual(op1.json.ok, false);
    assert.strictEqual(op1.json.code, 'ELT_NO_ROOM');
    const cs = await srv.request('/api/listen-together/chat/send', { method: 'POST', body: { text: 'hello' } });
    assert.strictEqual(cs.json.ok, false);
    assert.strictEqual(cs.json.code, 'ELT_NO_ROOM');
    // invite/send：启用后 uid 非纯数字 → EINVAL；纯数字但未进房 → ELT_NO_ROOM（都不发私信）
    const invBad = await srv.request('/api/listen-together/invite/send', { method: 'POST', body: { uid: 'abc' } });
    assert.strictEqual(invBad.json.ok, false);
    assert.strictEqual(invBad.json.code, 'EINVAL');
    const invNone = await srv.request('/api/listen-together/invite/send', { method: 'POST', body: { uid: '12345' } });
    assert.strictEqual(invNone.json.ok, false);
    assert.strictEqual(invNone.json.code, 'ELT_NO_ROOM');
  } finally {
    const restored = await srv.request('/api/config', { method: 'POST', body: { listenTogether: { enabled: false } } });
    assert.strictEqual(restored.json.config.listenTogether.enabled, false);
  }
});

test('POST /api/accounts/logout：异步 handler 走 run + await，返回 ok:true 并清掉 cookie / activeUserId（A1）', async () => {
  // 独立临时根目录预置一个已激活账号：不和共享 srv 的账号缓存 / 用例顺序互相影响，也不碰真实 data/
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neteast-contract-logout-'));
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const cookie = 'MUSIC_U=contract-logout-cookie';
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({
    activeUserId: '10001',
    accounts: [{ userId: '10001', nickname: '测试账号', vipType: 0, cookie, addedAt: 1, lastUsed: 1 }],
  }, null, 2));
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ cookie }, null, 2));
  let child = null;
  try {
    // 共享 srv 占着默认端口，这里向系统要一个空闲端口（同一测试文件里第二个 server 实例）
    const freePort = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const p = probe.address().port;
        probe.close(() => resolve(p));
      });
    });
    child = await startServer({ env: { NETEASE_APP_ROOT: tmp }, start: { port: freePort } });

    // 前置：列表能看到预置账号，且当前已激活（sendOp 默认把 data 平铺到顶层）
    const list = await child.request('/api/accounts');
    assert.strictEqual(list.status, 200);
    assert.strictEqual(list.json.ok, true, `账号列表应可用，实际：${list.text.slice(0, 200)}`);
    assert.strictEqual(list.json.accounts.length, 1);
    assert.strictEqual(String(list.json.activeUserId), '10001');
    assert.strictEqual(list.json.hasCookie, true);

    const r = await child.request('/api/accounts/logout', { method: 'POST', body: {} });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.ok, true, `logout 应返回 ok:true，实际：${r.text.slice(0, 200)}`);
    assert.strictEqual(r.json.error, undefined, '不应出现 EASYNC 之类的错误');
    assert.strictEqual(r.json.data, null);

    // 磁盘：activeUserId 清空、当前 cookie 清空（账号记录仍保留，方便一键切回）
    const accDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf-8'));
    assert.strictEqual(accDisk.activeUserId, null);
    assert.strictEqual(accDisk.accounts.length, 1, '退出登录不应删账号记录');
    const cfgDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf-8'));
    assert.strictEqual(cfgDisk.cookie, '');

    // 退出后列表接口仍可用：登录态已刷新（activeUserId 为空、hasCookie=false）
    const after = await child.request('/api/accounts');
    assert.strictEqual(after.status, 200);
    assert.strictEqual(after.json.ok, true);
    assert.strictEqual(after.json.activeUserId, null);
    assert.strictEqual(after.json.hasCookie, false);
    assert.strictEqual(after.json.accounts.length, 1, '退出登录不应删账号记录');
  } finally {
    if (child) { try { await child.close(); } catch (e) { /* 忽略 */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
});
