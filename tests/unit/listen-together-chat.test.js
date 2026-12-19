'use strict';
/**
 * 多人房 + 聊天 / IM 桥 / 私信邀请 集成单测（tests/unit/listen-together-chat.test.js）
 * 全离线：多人房客户端（deps.multiClient）与 IM 桥（deps.im）均为注入的假对象，netease 为 mock。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createListenTogether, MULTI_INVITE_BASE } = require('../../lib/listen-together');
const { createRegistry } = require('../../ops/registry');
const ltOps = require('../../ops/listen-together/ops');

const MULTI_LINK = `${MULTI_INVITE_BASE}?roomId=M2001&inviterUid=900000006&isFLT=false`;

function makeConfig(over = {}) {
  const base = {
    enabled: true, pollMs: 1000, heartbeatMs: 5000, compensateProgress: true,
    autoReport: true, persistRoom: true, im: true, multi: true,
  };
  return { load: () => ({ listenTogether: { ...base, ...over } }), DATA_DIR: '' };
}

function makePreview(statusObj) {
  const pv = new EventEmitter();
  pv.calls = [];
  let st = statusObj || { active: false };
  pv.status = () => st;
  pv.setStatus = (s) => { st = s; };
  pv.play = () => Promise.resolve();
  pv.pause = () => Promise.resolve();
  pv.resume = () => Promise.resolve();
  pv.seek = () => {};
  return pv;
}

function makeNetease(handlers = {}, rawHandler) {
  const calls = [];
  const rawCalls = [];
  const api = {
    calls,
    rawCalls,
    call: (mod, query) => {
      calls.push([mod, query]);
      const h = handlers[mod];
      if (typeof h === 'function') return Promise.resolve(h(query));
      if (h) return Promise.resolve(h);
      return Promise.resolve({ code: 200, data: {} });
    },
    callRaw: async (uri, data, opts) => {
      rawCalls.push([uri, data, opts]);
      if (rawHandler) return rawHandler(uri, data, opts);
      throw new Error(`unexpected callRaw ${uri}`);
    },
    songDetail: (ids) => Promise.resolve(ids.map((id) => ({ id: String(id), name: 'S' + id, artists: [], duration: 200000 }))),
    loginStatus: () => Promise.resolve({ loggedIn: true, userId: '999' }),
  };
  api.handlers = handlers;
  return api;
}

function makeSnap(over = {}) {
  return {
    roomId: 'M2001', chatRoomId: 'C9001', roomType: 'MULTI_MATCH_SONG', roomBizType: '', roomStatus: '', roomClosed: false,
    creatorId: '999', firstUserId: '999', roomCreateTime: 0,
    onlineNums: 1, userVersion: 1, onlineUserInfos: [{ userId: '999', nickname: 'me', avatarUrl: '' }],
    currentSongBizId: 'B1', nextSongBizId: 'B2', nextText: '',
    playingSong: { songId: '1001', bizId: 'B1', title: 'Now', artistName: 'A' },
    nextSongs: [{ songId: '1002', bizId: 'B2', title: 'Next', artistName: 'B' }],
    waitSongCount: 1, playingSongZanCnt: 0,
    playStartTime: 0, playedTime: 0, songDuration: 0, playVersion: 1, permission: null,
    ...over,
  };
}

function makeFakeMulti(over = {}) {
  const m = { calls: [] };
  const def = (name, fallback) => async (p) => {
    m.calls.push([name, p]);
    if (over[name]) return over[name](p);
    return fallback(p);
  };
  m.create = def('create', () => ({ raw: {}, snapshot: makeSnap() }));
  m.join = def('join', (p) => ({
    raw: {},
    snapshot: makeSnap({
      roomId: p.roomId, creatorId: '888', onlineNums: 2, userVersion: 1,
      onlineUserInfos: [{ userId: '888', nickname: 'host', avatarUrl: '' }, { userId: '999', nickname: 'me', avatarUrl: '' }],
    }),
  }));
  m.status = def('status', () => ({ active: true, snapshot: makeSnap(), status: 'RECONNECT_SUCCESS' }));
  m.heartbeat = def('heartbeat', () => ({ raw: {}, snapshot: makeSnap(), heartBeatDuration: 30 }));
  m.exit = def('exit', () => ({ raw: {}, success: true }));
  m.waitList = def('waitList', () => ({ items: [{ songId: '1002', bizId: 'B2', title: 'Next', artistName: 'B' }], cursor: '', hasMore: false }));
  m.playedList = def('playedList', () => ({ items: [{ songId: '1000', bizId: 'B0', title: 'Prev', artistName: 'C' }], cursor: '', hasMore: false }));
  m.songOperate = def('songOperate', (p) => ({ name: 'op', failedCode: 0, result: true, snapshot: makeSnap({ nextSongBizId: 'B' + (p.songId || '') }) }));
  m.byName = (name) => m.calls.filter((c) => c[0] === name).map((c) => c[1]);
  return m;
}

function makeFakeIm(opts = {}) {
  const im = new EventEmitter();
  im.connects = [];
  im.sends = [];
  im.sendTargets = [];
  im.closes = [];
  im.connectRes = opts.connectRes || { ok: true, status: { connected: true } };
  im.sendImpl = opts.send || null;
  im.statusObj = opts.status || {
    enabled: true, available: true, state: 'connected', mode: 'sdk', connected: true, fallback: false,
    reconnectAttempt: 0, lastError: '', lastConnectedAt: 1700000000000, lastMessageAt: 0, lastSendAt: 0, kind: 'multi', at: 1700000000000,
  };
  im.connect = (p) => { im.connects.push(p); return Promise.resolve(im.connectRes); };
  im.send = async (text, target) => {
    im.sends.push(text);
    im.sendTargets.push(target);
    if (im.sendImpl) return im.sendImpl(text, target);
    return { ok: true, via: 'sdk', text: String(text).trim(), at: 1700000001000 };
  };
  im.close = (reason) => { im.closes.push(reason); };
  im.status = () => im.statusObj;
  return im;
}

function makeHarness(opts = {}) {
  const preview = opts.preview || makePreview();
  const netease = opts.netease || makeNetease();
  const config = opts.config || makeConfig(opts.cfg);
  const multi = opts.multi || makeFakeMulti();
  const im = opts.im === null ? null : (opts.im || makeFakeIm());
  const logger = {
    logs: [], debugs: [],
    info() {},
    debug(...args) { logger.debugs.push(args.join(' ')); },
    warn(...args) { logger.logs.push(args.join(' ')); },
    child: () => logger,
  };
  const deps = {
    config, netease, preview, logger,
    persist: opts.persist === true,
    multiClient: multi,
  };
  if (opts.dataDir) deps.dataDir = opts.dataDir;
  if (opts.imDeps) deps.imDeps = opts.imDeps;
  if (im) deps.im = im;
  const lt = createListenTogether(deps);
  if (im && opts.bindIm !== false) lt._bindIm(im);
  return { lt, preview, netease, config, logger, multi, im };
}

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-chat-')); }
function rmDir(d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } }

function makeRegistry(ctx) {
  const reg = createRegistry(ctx);
  for (const def of ltOps) reg.define(def);
  return reg;
}

// ================= 多人房生命周期（ListenTogether 集成） =================

test('多人房 create：kind/房间字段/邀请链接/IM 连接参数/multi-state 事件', async () => {
  const h = makeHarness();
  try {
    const states = [];
    const multiStates = [];
    h.lt.on('state', (s) => states.push(s));
    h.lt.on('multi-state', (s) => multiStates.push(s));
    const out = await h.lt.create({ kind: 'multi', songId: '3460803535' });
    assert.equal(out.kind, 'multi');
    assert.equal(out.roomId, 'M2001');
    assert.equal(out.chatRoomId, 'C9001');
    assert.equal(out.role, 'host');
    assert.equal(out.inviterId, '999');
    assert.equal(out.status, 'hosting');
    assert.equal(out.imStatus.state, 'connected');
    assert.equal(out.imStatus.enabled, true);
    assert.equal(out.inviteLink, `${MULTI_INVITE_BASE}?roomId=M2001&inviterUid=999&isFLT=false`);
    // 多人房客户端收到的参数：type 默认 1，songId 字符串
    const created = h.multi.byName('create');
    assert.equal(created.length, 1);
    assert.deepEqual(created[0], { type: 1, songId: '3460803535', groupIds: '[]', inviteUids: '[]' });
    // IM 桥用 chatRoomId 建连
    assert.deepEqual(h.im.connects, [{ kind: 'multi', roomId: 'M2001', chatroomId: 'C9001' }]);
    // state 快照带 kind 与 imStatus；multi-state 是多人房视图
    assert.equal(states[states.length - 1].kind, 'multi');
    assert.equal(multiStates.length, 1);
    assert.equal(multiStates[0].kind, 'multi');
    assert.equal(multiStates[0].roomId, 'M2001');
    assert.equal(multiStates[0].role, 'host');
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }
});

test('多人房 create：缺歌 / 显式 0 / multi 关闭 均不发网络请求；本地试听中的网易云歌可作默认 songId', async () => {
  const h = makeHarness();
  try {
    await assert.rejects(() => h.lt.create({ kind: 'multi' }), (e) => e.code === 'ELT_MULTI_NO_SONG');
    await assert.rejects(() => h.lt.create({ kind: 'multi', songId: '0' }), (e) => e.code === 'ELT_MULTI_NO_SONG');
    assert.equal(h.multi.calls.length, 0);
    // 本地正在试听网易云歌曲 → 不传 songId 也能建
    h.preview.setStatus({ active: true, song: { id: '3460803535', name: 'N', artist: 'A', _platform: 'netease' } });
    const out = await h.lt.create({ kind: 'multi' });
    assert.equal(out.roomId, 'M2001');
    assert.equal(h.multi.byName('create')[0].songId, '3460803535');
    await h.lt.leave();
  } finally { h.lt.dispose(); }
  const h2 = makeHarness({ cfg: { multi: false } });
  try {
    await assert.rejects(() => h2.lt.create({ kind: 'multi', songId: '123' }), (e) => e.code === 'ELT_MULTI_DISABLED');
    assert.equal(h2.multi.calls.length, 0);
  } finally { h2.lt.dispose(); }
});

test('多人房 join：multishare 链接 → ack(agree:true)，creatorId≠自己 → guest；joinMulti 拒绝双人链接', async () => {
  const h = makeHarness();
  try {
    const out = await h.lt.join({ link: MULTI_LINK });
    assert.equal(out.kind, 'multi');
    assert.equal(out.roomId, 'M2001');
    assert.equal(out.role, 'guest');
    assert.equal(out.inviterId, '900000006');
    assert.equal(out.creatorId, '888');
    assert.equal(out.chatRoomId, 'C9001');
    assert.equal(out.members.length, 2);
    assert.deepEqual(h.multi.byName('join'), [{ roomId: 'M2001', inviterUid: '900000006', agree: true }]);
    // 已在同一多人房 → existing:true，不重复 ack
    const again = await h.lt.join({ link: MULTI_LINK });
    assert.equal(again.existing, true);
    assert.equal(h.multi.byName('join').length, 1);
    // joinMulti 传双人链接 → ELT_INVITE
    await assert.rejects(
      () => h.lt.joinMulti({ link: 'https://st.music.163.com/listen-together/share/?roomId=R1&inviterId=900000001' }),
      (e) => e.code === 'ELT_INVITE',
    );
    // 非纯数字 inviterUid → ELT_INVITE，不发请求
    await assert.rejects(() => h.lt.joinMulti({ roomId: 'M9', inviterUid: 'abc' }), (e) => e.code === 'ELT_INVITE');
    assert.equal(h.multi.byName('join').length, 1);
    // 退出会调 multi.exit(NORMAL_END) 并关闭 IM
    const left = await h.lt.leave();
    assert.deepEqual(left, { ok: true, ended: true, roomId: 'M2001', kind: 'multi' });
    assert.deepEqual(h.multi.byName('exit'), [{ roomId: 'M2001', exitType: 'NORMAL_END' }]);
    assert.deepEqual(h.im.closes, ['room-closed']);
  } finally { h.lt.dispose(); }
});

test('多人房 leave：exit 抛 ELT_EXPIRED 不算失败（无 warning），其他错误带 warning', async () => {
  const h = makeHarness({ multi: makeFakeMulti({ exit: () => { const e = new Error('gone'); e.code = 'ELT_EXPIRED'; throw e; } }) });
  try {
    await h.lt.create({ kind: 'multi', songId: '123' });
    const r = await h.lt.leave();
    assert.equal(r.ok, true);
    assert.equal(r.warning, undefined);
  } finally { h.lt.dispose(); }
  const h2 = makeHarness({ multi: makeFakeMulti({ exit: () => { throw new Error('boom'); } }) });
  try {
    await h2.lt.create({ kind: 'multi', songId: '123' });
    const r = await h2.lt.leave();
    assert.equal(r.ok, true);
    assert.match(r.warning, /boom/);
  } finally { h2.lt.dispose(); }
});

test('多人房 status：active 刷新快照并带 upstreamStatus；服务端无房间 / 488 → expired；需要登录 → ELT_LOGIN', async () => {
  const h = makeHarness({ multi: makeFakeMulti({ status: () => ({ active: true, snapshot: makeSnap({ onlineNums: 3, waitSongCount: 4 }), status: 'RECONNECT_SUCCESS' }) }) });
  try {
    await h.lt.create({ kind: 'multi', songId: '123' });
    const r = await h.lt.multiStatus();
    assert.equal(r.ok, true);
    assert.equal(r.data.upstreamStatus, 'RECONNECT_SUCCESS');
    assert.equal(r.data.onlineNums, 3);
    assert.equal(r.data.waitSongCount, 4);
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }

  const h2 = makeHarness({ multi: makeFakeMulti({ status: () => ({ active: false, snapshot: null }) }) });
  try {
    await h2.lt.create({ kind: 'multi', songId: '123' });
    const r = await h2.lt.multiStatus();
    assert.equal(r.ok, true);
    assert.equal(r.data.active, false);
    assert.equal(h2.lt.state, 'expired');
    assert.equal(h2.lt.snapshot().roomId, '');
    assert.equal(h2.lt.snapshot().inviteLink, '');
    // 已失效 → 后续 status 返回 ELT_EXPIRED
    const r2 = await h2.lt.multiStatus();
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'ELT_EXPIRED');
  } finally { h2.lt.dispose(); }

  const h3 = makeHarness({ multi: makeFakeMulti({ status: () => { const e = new Error('auth'); e.code = 'ELT_LOGIN'; throw e; } }) });
  try {
    await h3.lt.create({ kind: 'multi', songId: '123' });
    const r = await h3.lt.multiStatus();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ELT_LOGIN');
    assert.equal(h3.lt.state, 'expired');
    assert.match(h3.lt.lastError, /需要登录/);
  } finally { h3.lt.dispose(); }

  const h4 = makeHarness({ cfg: { multi: false } });
  try {
    const r = await h4.lt.multiStatus();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ELT_MULTI_DISABLED');
    const r2 = await h4.lt.multiQueue();
    assert.equal(r2.code, 'ELT_MULTI_DISABLED');
    const r3 = await h4.lt.multiOperate({ operate: 1, songId: '1' });
    assert.equal(r3.code, 'ELT_MULTI_DISABLED');
  } finally { h4.lt.dispose(); }
});

test('多人房 queue：wait/played 正常返回；wait 失败降级为快照 nextSongs 并给 warnings；488 → 失效', async () => {
  const h = makeHarness();
  try {
    await h.lt.create({ kind: 'multi', songId: '123' });
    const r = await h.lt.multiQueue();
    assert.equal(r.ok, true);
    assert.equal(r.data.source, 'wait/song/list');
    assert.deepEqual(r.data.wait.map((x) => x.songId), ['1002']);
    assert.deepEqual(r.data.played.map((x) => x.songId), ['1000']);
    assert.equal(r.data.current.songId, '1001');
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }

  const h2 = makeHarness({ multi: makeFakeMulti({
    waitList: () => { const e = new Error('code=400'); e.code = 'ELT_API'; throw e; },
    playedList: () => ({ items: [], cursor: '', hasMore: false }),
  }) });
  try {
    await h2.lt.create({ kind: 'multi', songId: '123' });
    const r = await h2.lt.multiQueue();
    assert.equal(r.ok, true);
    assert.equal(r.data.source, 'snapshot');
    // 降级用快照里的 nextSongs
    assert.deepEqual(r.data.wait.map((x) => x.songId), ['1002']);
    assert.equal(r.data.warnings.length, 1);
    assert.match(r.data.warnings[0], /待播列表读取失败/);
  } finally { await h2.lt.leave().catch(() => {}); h2.lt.dispose(); }

  const h3 = makeHarness({ multi: makeFakeMulti({
    waitList: () => { const e = new Error('expired'); e.code = 'ELT_EXPIRED'; throw e; },
  }) });
  try {
    await h3.lt.create({ kind: 'multi', songId: '123' });
    const r = await h3.lt.multiQueue();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ELT_EXPIRED');
    assert.equal(h3.lt.state, 'expired');
  } finally { h3.lt.dispose(); }
});

test('多人房 operate：推歌缺省用本地网易云歌并带 bizId 0；切歌要 songId 纯数字；操作被拒/失效/非法参数映射', async () => {
  const preview = makePreview({ active: true, song: { id: '3460803535', name: 'N', artist: 'A', _platform: 'netease' } });
  const h = makeHarness({ preview });
  try {
    await h.lt.create({ kind: 'multi', songId: '123' });
    const events = [];
    h.lt.on('multi-state', (v) => events.push(v));
    const r = await h.lt.multiOperate({ operate: 1 });
    assert.equal(r.ok, true);
    assert.equal(r.data.songId, '3460803535');
    assert.equal(r.data.bizId, '0');
    assert.equal(r.data.failedCode, 0);
    assert.deepEqual(h.multi.byName('songOperate')[0], { roomId: 'M2001', operate: 1, songId: '3460803535', bizId: '0' });
    assert.equal(events.length >= 1, true);
    // 非法 operate
    assert.equal((await h.lt.multiOperate({ operate: 6 })).code, 'EINVAL');
    // 切歌 songId 非数字
    assert.equal((await h.lt.multiOperate({ operate: 4, songId: 'abc', bizId: 'B1' })).code, 'EINVAL');
    // 移除/点赞 透传 bizId
    const rm = await h.lt.multiOperate({ operate: 7, songId: '1002', bizId: 'B2' });
    assert.equal(rm.ok, true);
    assert.deepEqual(h.multi.byName('songOperate')[1], { roomId: 'M2001', operate: 7, songId: '1002', bizId: 'B2' });
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }

  // 无本地歌且未传 songId → ELT_MULTI_NO_SONG（不发网络）
  const h2 = makeHarness();
  try {
    await h2.lt.create({ kind: 'multi', songId: '123' });
    const before = h2.multi.byName('songOperate').length;
    const r = await h2.lt.multiOperate({ operate: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ELT_MULTI_NO_SONG');
    assert.equal(h2.multi.byName('songOperate').length, before);
  } finally { await h2.lt.leave().catch(() => {}); h2.lt.dispose(); }

  // 上游拒绝（failedCode≠0）→ ELT_MULTI_OPERATE 带 failedCode
  const h3 = makeHarness({ multi: makeFakeMulti({
    songOperate: () => { const e = new Error('操作被拒'); e.code = 'ELT_MULTI_OPERATE'; e.failedCode = 1003; throw e; },
  }) });
  try {
    await h3.lt.create({ kind: 'multi', songId: '123' });
    const r = await h3.lt.multiOperate({ operate: 4, songId: '1002', bizId: 'B2' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ELT_MULTI_OPERATE');
    assert.equal(r.failedCode, 1003);
    assert.equal(h3.lt.state, 'hosting');
  } finally { await h3.lt.leave().catch(() => {}); h3.lt.dispose(); }

  // 操作时房间失效（488）→ 收敛 expired
  const h4 = makeHarness({ multi: makeFakeMulti({
    songOperate: () => { const e = new Error('gone'); e.code = 'ELT_EXPIRED'; throw e; },
  }) });
  try {
    await h4.lt.create({ kind: 'multi', songId: '123' });
    const r = await h4.lt.multiOperate({ operate: 3, songId: '1002', bizId: 'B2' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ELT_EXPIRED');
    assert.equal(h4.lt.state, 'expired');
  } finally { h4.lt.dispose(); }
});

test('多人房：report / reportList 拒绝并返回 ELT_MULTI_UNSUPPORTED；心跳走 multi.heartbeat 并按 heartBeatDuration 排期', async () => {
  const h = makeHarness();
  try {
    await h.lt.create({ kind: 'multi', songId: '123' });
    const rep = await h.lt.report();
    assert.equal(rep.ok, false);
    assert.equal(rep.code, 'ELT_MULTI_UNSUPPORTED');
    const repList = await h.lt.reportList('PLAY', { displayList: ['1', '2'] });
    assert.equal(repList.ok, false);
    assert.equal(repList.code, 'ELT_MULTI_UNSUPPORTED');
    // _enter 会补发一次去抖心跳；手动调一次 heartbeat 校验参数与返回
    const hb = await h.lt.heartbeat();
    assert.equal(hb.ok, true);
    assert.equal(hb.heartBeatDuration, 30);
    assert.deepEqual(h.multi.byName('heartbeat')[0], 'M2001');
    assert.equal(h.lt._multiHbSec, 30);
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }
});

test('多人房持久化：只落白名单非敏感字段；重启后恢复房间并校验 status/heartbeat/IM；multi 关闭则不恢复', async () => {
  const dir = tmpDir();
  try {
    const h = makeHarness({ persist: true, dataDir: dir });
    await h.lt.create({ kind: 'multi', songId: '123' });
    h.lt.dispose();
    const file = path.join(dir, 'listen-together.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.deepEqual(Object.keys(saved.room).sort(), [
      'chatRoomId', 'createdAt', 'creatorId', 'inviterId', 'inviterUid', 'kind', 'role', 'roomId', 'roomType',
    ].sort());
    assert.equal(saved.room.kind, 'multi');
    assert.equal(saved.room.roomId, 'M2001');
    assert.doesNotMatch(JSON.stringify(saved), /token|accId|secret|cookie/i);

    // 重启：新实例读回房间 → resumePersisted 走 multi.status + heartbeat + IM connect
    const h2 = makeHarness({ persist: true, dataDir: dir });
    try {
      assert.equal(h2.lt.room.kind, 'multi');
      assert.equal(h2.lt.room.roomId, 'M2001');
      assert.equal(h2.lt.room.inviterId, '999');
      const r = await h2.lt.resumePersisted();
      assert.equal(r.ok, true);
      assert.equal(r.restored, true);
      assert.equal(r.roomId, 'M2001');
      assert.equal(r.heartBeatDuration, 30);
      assert.equal(h2.multi.byName('status').length, 1);
      assert.equal(h2.multi.byName('heartbeat').length, 1);
      assert.deepEqual(h2.im.connects, [{ kind: 'multi', roomId: 'M2001', chatroomId: 'C9001' }]);
    } finally { h2.lt.dispose(); }

    // multi 关闭时：不恢复、不发请求
    const h3 = makeHarness({ persist: true, dataDir: dir, cfg: { multi: false } });
    try {
      const r = await h3.lt.resumePersisted();
      assert.equal(r.ok, false);
      assert.equal(r.skipped, true);
      assert.equal(r.reason, 'multi-disabled');
      assert.equal(h3.multi.calls.length, 0);
    } finally { h3.lt.dispose(); }

    // 服务端已不在房间 / 488 → 过期并清掉落盘
    const h4 = makeHarness({ persist: true, dataDir: dir, multi: makeFakeMulti({ status: () => ({ active: false, snapshot: null }) }) });
    try {
      const r = await h4.lt.resumePersisted();
      assert.equal(r.ok, false);
      assert.equal(r.expired, true);
      assert.equal(h4.lt.state, 'expired');
      assert.equal(fs.existsSync(file), false);
    } finally { h4.lt.dispose(); }
  } finally { rmDir(dir); }
});

test('snapshot 带 kind 与 imStatus；im 关闭时不建连、imStatus.state=disabled', async () => {
  // im 关闭：不注入 IM（与生产一致：_startImForRoom 直接跳过，_ensureIm 不会被调用）
  const h = makeHarness({ cfg: { im: false }, im: null });
  try {
    const s0 = h.lt.snapshot();
    assert.equal(s0.kind, '');
    assert.equal(s0.imStatus.enabled, false);
    assert.equal(s0.imStatus.state, 'disabled');
    assert.equal(s0.imStatus.connected, false);
    await h.lt.create({ kind: 'multi', songId: '123' });
    assert.equal(h.lt._im, null);
    const s1 = h.lt.snapshot();
    assert.equal(s1.kind, 'multi');
    assert.equal(s1.imStatus.kind, 'multi');
    assert.equal(s1.imStatus.enabled, false);
    assert.equal(s1.imStatus.state, 'disabled');
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }
});

// ================= 聊天 / IM 桥集成 =================

test('_bindIm：status → im-status/chat-status/state；members 更新多人成员；play-event 透传', async () => {
  const h = makeHarness();
  try {
    await h.lt.create({ kind: 'multi', songId: '123' });
    const ev = { im: [], chatSt: [], state: [], play: [] };
    h.lt.on('im-status', (s) => ev.im.push(s));
    h.lt.on('chat-status', (s) => ev.chatSt.push(s));
    h.lt.on('state', (s) => ev.state.push(s));
    h.lt.on('play-event', (s) => ev.play.push(s));
    h.im.statusObj = { ...h.im.statusObj, state: 'fallback', mode: 'http', connected: false, fallback: true, lastError: 'ELT_IM_SDK' };
    h.im.emit('status', h.im.statusObj);
    assert.equal(ev.im.length, 1);
    assert.equal(ev.im[0].state, 'fallback');
    assert.equal(ev.chatSt.length, 1);
    assert.deepEqual(Object.keys(ev.chatSt[0]).sort(), ['at', 'available', 'connected', 'enabled', 'fallback', 'lastError', 'mode', 'state']);
    assert.equal(ev.chatSt[0].fallback, true);
    assert.equal(ev.state[ev.state.length - 1].imStatus.state, 'fallback');
    // 成员变更（serverExt.type=30005 归一后的 members 事件）
    h.im.emit('members', {
      onlineNums: 3, version: 5, currentSongBizId: 'B9',
      onlineUserInfos: [{ userId: '999', nickname: 'me' }, { userId: '888', nickname: 'host' }, { userId: '777', nickname: 'x' }],
    });
    const s = h.lt.snapshot();
    assert.equal(s.members.length, 3);
    assert.equal(h.lt.multiView().onlineNums, 3);
    assert.equal(h.lt.multiView().currentSongBizId, 'B9');
    // 播放事件透传
    h.im.emit('play-event', { commandType: 'PLAY', songId: '1' });
    assert.deepEqual(ev.play, [{ commandType: 'PLAY', songId: '1' }]);
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }
});

test('chatSend：成功广播 chat（own=true）并进缓冲；失败保留错误码；im 关闭 / 不在房间', async () => {
  const h = makeHarness();
  try {
    await h.lt.create({ kind: 'multi', songId: '123' });
    const chats = [];
    h.lt.on('chat', (m) => chats.push(m));
    const r = await h.lt.chatSend({ text: '  hello  ' });
    assert.equal(r.ok, true);
    assert.equal(r.data.via, 'sdk');
    assert.equal(r.data.text, 'hello');
    assert.equal(typeof r.data.at, 'number');
    assert.deepEqual(h.im.sends, ['  hello  ']);
    assert.equal(chats.length, 1);
    assert.equal(chats[0].kind, 'text');
    assert.equal(chats[0].text, 'hello');
    assert.equal(chats[0].own, true);
    assert.equal(chats[0].sendUid, '999');
    assert.equal(h.lt.chatMessages.length, 1);
    // 失败（过频）→ 原样透传 code
    h.im.sendImpl = () => { const e = new Error('发送太频繁'); e.code = 'ELT_CHAT_RATE'; throw e; };
    const bad = await h.lt.chatSend({ text: 'again' });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'ELT_CHAT_RATE');
    assert.equal(chats.length, 1);
    // IM 自动降级 HTTP 发送成功并带 sdkError → data.fallback=true
    h.im.sendImpl = () => ({ ok: true, via: 'http', text: 'fallback', at: 1700000002000, sdkError: 'ELT_IM_SDK' });
    const fb = await h.lt.chatSend({ text: 'fallback' });
    assert.equal(fb.ok, true);
    assert.equal(fb.data.via, 'http');
    assert.equal(fb.data.fallback, true);
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }

  const h2 = makeHarness();
  try {
    const r = await h2.lt.chatSend({ text: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ELT_NO_ROOM');
    assert.equal((await h2.lt.chatHistory()).code, 'ELT_NO_ROOM');
  } finally { h2.lt.dispose(); }

  const h3 = makeHarness({ cfg: { im: false } });
  try {
    assert.equal((await h3.lt.chatSend({ text: 'x' })).code, 'ELT_IM_DISABLED');
    assert.equal((await h3.lt.chatHistory()).code, 'ELT_IM_DISABLED');
  } finally { h3.lt.dispose(); }
});

test('_onChatMessage：按 (sendUid,sendTime,text) 去重；own 按本人 uid 计算；空文本忽略', async () => {
  const h = makeHarness();
  try {
    await h.lt.create({ kind: 'multi', songId: '123' });
    const chats = [];
    h.lt.on('chat', (m) => chats.push(m));
    h.im.emit('message', { kind: 'text', msgId: 'm1', sendUid: '888', nickname: 'host', text: 'hi', sendTime: 1000 });
    h.im.emit('message', { kind: 'text', msgId: 'm1b', sendUid: '888', nickname: 'host', text: 'hi', sendTime: 1000 }); // 重复（不同 msgId 同内容同时刻）
    h.im.emit('message', { kind: 'text', msgId: 'm2', sendUid: '999', nickname: 'me', text: 'yo', sendTime: 2000 });
    h.im.emit('message', { kind: 'text', msgId: 'm3', sendUid: '888', nickname: 'host', text: '', sendTime: 3000 });
    h.im.emit('message', { kind: 'image', msgId: 'm4', sendUid: '888', text: 'x', sendTime: 4000 });
    assert.equal(chats.length, 2);
    assert.equal(chats[0].own, false);
    assert.equal(chats[0].id, 'm1');
    assert.equal(chats[1].own, true);
    assert.equal(chats[1].text, 'yo');
    assert.equal(h.lt.chatMessages.length, 2);
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }
});

test('_onChatMessage：SDK 高阶消息缺 nickname 时用房间成员表补齐（对面消息显示昵称）', async () => {
  const h = makeHarness();
  try {
    await h.lt.create({ kind: 'multi', songId: '123' });
    h.lt.members = [{ userId: '888', nickname: '对面的昵称' }, { userId: '999', nickname: 'me' }];
    const chats = [];
    h.lt.on('chat', (m) => chats.push(m));
    // 实测对面官方端经 SDK onmsgs 收到的文本没有 nickname（fromNick 为空）
    h.im.emit('message', { kind: 'text', msgId: 'n1', sendUid: '888', nickname: '', text: '你好', sendTime: 1000 });
    assert.equal(chats.length, 1);
    assert.equal(chats[0].nickname, '对面的昵称');
    assert.equal(chats[0].own, false);
    // 已有 nickname 的消息不被覆盖
    h.im.emit('message', { kind: 'text', msgId: 'n2', sendUid: '888', nickname: '自带昵称', text: 'hi', sendTime: 2000 });
    assert.equal(chats[1].nickname, '自带昵称');
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }
});

test('chatHistory（多人房）：走 msg/history eapi，按时间升序、标 own、合并去重进缓冲；非致命错误退回本机缓冲；488 → 过期', async () => {
  const body = {
    code: 200,
    data: {
      records: [
        { fromUserId: '999', nickname: 'me', msgType: 0, msg: 'hi from me', sendTime: 2000, msgId: 'm2' },
        { fromUserId: '888', nickname: 'host', msgType: 0, msg: 'hello', sendTime: 1000, msgId: 'm1' },
        { fromUserId: '888', nickname: 'host', msgType: 2, msg: '[img]', sendTime: 1500, msgId: 'm-img' },
      ],
      cursor: 'c2',
      hasMore: true,
    },
  };
  const netease = makeNetease({}, () => body);
  const h = makeHarness({ netease });
  try {
    await h.lt.create({ kind: 'multi', songId: '123' });
    const r = await h.lt.chatHistory({ limit: 20, cursor: 'c1' });
    assert.equal(r.ok, true);
    assert.equal(r.data.source, 'http');
    assert.equal(r.data.supported, true);
    assert.equal(r.data.cursor, 'c2');
    assert.equal(r.data.hasMore, true);
    assert.deepEqual(r.data.messages.map((m) => m.text), ['hello', 'hi from me']);
    assert.deepEqual(r.data.messages.map((m) => m.own), [false, true]);
    // 请求形状：eapi + roomId + direction:0 + page:{size,cursor}
    assert.equal(netease.rawCalls.length, 1);
    assert.equal(netease.rawCalls[0][0], '/api/listen/together/multi/match/msg/history');
    assert.deepEqual(netease.rawCalls[0][1], { roomId: 'M2001', direction: 0, page: JSON.stringify({ size: 20, cursor: 'c1' }) });
    assert.equal(netease.rawCalls[0][2].crypto, 'eapi');
    assert.equal(h.lt.chatMessages.length, 2);
    // 再拉一次同内容：缓冲去重（不重复累积）
    await h.lt.chatHistory({ limit: 20 });
    assert.equal(h.lt.chatMessages.length, 2);
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }

  // 非致命错误（500）→ ok:false，data 退回本机缓冲，房间仍有效
  const neteaseErr = makeNetease({}, () => { const e = new Error('bad gateway'); e.status = 500; e.body = { code: 500, msg: 'oops' }; throw e; });
  const h2 = makeHarness({ netease: neteaseErr });
  try {
    await h2.lt.create({ kind: 'multi', songId: '123' });
    h2.lt._onChatMessage({ kind: 'text', msgId: 'b1', sendUid: '888', nickname: 'host', text: 'buffered', sendTime: 1000 });
    const r = await h2.lt.chatHistory();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ELT_API');
    assert.equal(r.data.source, 'im-buffer');
    assert.equal(r.data.supported, false);
    assert.deepEqual(r.data.messages.map((m) => m.text), ['buffered']);
    assert.equal(h2.lt.state, 'hosting');
  } finally { await h2.lt.leave().catch(() => {}); h2.lt.dispose(); }

  // 488 → 房间失效
  const netease488 = makeNetease({}, () => { const e = new Error('gone'); e.status = 488; e.body = { code: 488 }; throw e; });
  const h3 = makeHarness({ netease: netease488 });
  try {
    await h3.lt.create({ kind: 'multi', songId: '123' });
    const r = await h3.lt.chatHistory();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ELT_EXPIRED');
    assert.equal(h3.lt.state, 'expired');
  } finally { h3.lt.dispose(); }
});

test('chatHistory（双人房）：不发 HTTP，返回 IM 缓冲（supported:false）', async () => {
  const netease = makeNetease({
    listentogether_room_create: () => ({
      code: 200,
      data: { roomInfo: { roomId: 'R1', chatRoomId: 'C1', creatorId: '999', roomUsers: [{ userId: '999', nickname: 'me' }] } },
    }),
  });
  const h = makeHarness({ netease });
  try {
    await h.lt.create();
    assert.equal(h.lt.snapshot().kind, 'friend');
    assert.deepEqual(h.im.connects, [{ kind: 'friend', roomId: 'R1', chatroomId: 'C1' }]);
    h.im.emit('message', { kind: 'text', msgId: 'f1', sendUid: '888', nickname: 'peer', text: 'hi', sendTime: 500 });
    const r = await h.lt.chatHistory({ limit: 10 });
    assert.equal(r.ok, true);
    assert.equal(r.data.source, 'im-buffer');
    assert.equal(r.data.supported, false);
    assert.equal(r.data.cursor, '');
    assert.equal(r.data.hasMore, false);
    assert.equal(r.data.messages.length, 1);
    assert.equal(r.data.messages[0].text, 'hi');
    assert.equal(netease.rawCalls.length, 0);
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }
});

// ================= 邀请好友（私信文本） =================

test('inviteSend：纯数字 uid 校验；多人房发 multishare 链接的私信文本；非 200 映射', async () => {
  const h = makeHarness();
  try {
    assert.equal((await h.lt.inviteSend({ uid: 'abc' })).code, 'EINVAL');
    assert.equal((await h.lt.inviteSend({ uid: '' })).code, 'EINVAL');
    assert.equal((await h.lt.inviteSend({ uid: '12345' })).code, 'ELT_NO_ROOM');
    await h.lt.create({ kind: 'multi', songId: '123' });
    const r = await h.lt.inviteSend({ uid: ' 12345 ' });
    assert.equal(r.ok, true);
    const send = h.netease.calls.filter((c) => c[0] === 'send_text');
    assert.equal(send.length, 1);
    assert.deepEqual(send[0][1], {
      user_ids: '12345',
      msg: `来和我一起听歌吧：${MULTI_INVITE_BASE}?roomId=M2001&inviterUid=999&isFLT=false`,
    });
    assert.equal(r.data.uid, '12345');
    assert.equal(r.data.kind, 'multi');
    assert.equal(r.data.link, `${MULTI_INVITE_BASE}?roomId=M2001&inviterUid=999&isFLT=false`);
    assert.equal(r.data.message, send[0][1].msg);
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }
});

test('inviteSend：多人房缺 inviterUid → ELT_NO_INVITE；send_text 非 200 → ELT_LOGIN / ELT_API；抛错 → ELT_API', async () => {
  // 缺 inviterUid：creatorId 为空且 loginStatus 拿不到 uid
  const netease = makeNetease({});
  netease.loginStatus = () => Promise.resolve({ loggedIn: true, userId: '' });
  const h = makeHarness({ netease, multi: makeFakeMulti({ create: () => ({ raw: {}, snapshot: makeSnap({ creatorId: '' }) }) }) });
  try {
    await h.lt.create({ kind: 'multi', songId: '123' });
    assert.equal(h.lt.room.inviterId, '');
    assert.equal((await h.lt.inviteSend({ uid: '12345' })).code, 'ELT_NO_INVITE');
    assert.equal(netease.calls.filter((c) => c[0] === 'send_text').length, 0);
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }

  let reply = { code: 301, msg: 'need login' };
  const netease2 = makeNetease({ send_text: () => reply });
  const h2 = makeHarness({ netease: netease2 });
  try {
    await h2.lt.create({ kind: 'multi', songId: '123' });
    const r1 = await h2.lt.inviteSend({ uid: '12345' });
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'ELT_LOGIN');
    assert.match(r1.error, /code=301/);
    reply = { code: 500, msg: 'server err' };
    const r2 = await h2.lt.inviteSend({ uid: '12345' });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'ELT_API');
    assert.match(r2.error, /server err/);
  } finally { await h2.lt.leave().catch(() => {}); h2.lt.dispose(); }

  const netease3 = makeNetease({ send_text: () => { throw new Error('network down'); } });
  const h3 = makeHarness({ netease: netease3 });
  try {
    await h3.lt.create({ kind: 'multi', songId: '123' });
    const r = await h3.lt.inviteSend({ uid: '12345' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ELT_API');
    assert.match(r.error, /发送私信失败：network down/);
  } finally { await h3.lt.leave().catch(() => {}); h3.lt.dispose(); }
});

test('inviteSend（双人房）：拼 share 链接（带 songId/roomId/inviterId），kind=friend', async () => {
  const netease = makeNetease({
    listentogether_room_create: () => ({
      code: 200,
      data: { roomInfo: { roomId: 'R1', chatRoomId: 'C1', creatorId: '999', roomUsers: [{ userId: '999', nickname: 'me' }] } },
    }),
  });
  const preview = makePreview({ active: true, song: { id: '555', name: 'S', artist: 'A', _platform: 'netease' } });
  const h = makeHarness({ netease, preview });
  try {
    await h.lt.create();
    const r = await h.lt.inviteSend({ uid: '12345' });
    assert.equal(r.ok, true);
    assert.equal(r.data.kind, 'friend');
    assert.equal(r.data.link, 'https://st.music.163.com/listen-together/share/?songId=555&roomId=R1&inviterId=999');
    const send = netease.calls.filter((c) => c[0] === 'send_text');
    assert.equal(send[0][1].msg, `来和我一起听歌吧：${r.data.link}`);
  } finally { await h.lt.leave().catch(() => {}); h.lt.dispose(); }
});

// ================= ops 接线（lt.multi.* / lt.chat.* / lt.im.status / lt.invite.send） =================

test('ops 接线：lt.multi.create/queue/operate/status/leave、lt.chat.send/history、lt.im.status、lt.invite.send', async () => {
  const h = makeHarness();
  const reg = makeRegistry({ listenTogether: h.lt, netease: h.netease, logger: h.logger });
  try {
    const created = await reg.run('lt.multi.create', { songId: '3460803535' });
    assert.equal(created.ok, true);
    assert.equal(created.data.kind, 'multi');
    assert.equal(created.data.roomId, 'M2001');

    const st = await reg.run('lt.multi.status', {});
    assert.equal(st.ok, true);
    assert.equal(st.data.kind, 'multi');
    assert.equal(st.data.roomId, 'M2001');

    const q = await reg.run('lt.multi.queue', {});
    assert.equal(q.ok, true);
    assert.equal(q.data.source, 'wait/song/list');
    assert.equal(q.data.wait.length, 1);

    const op = await reg.run('lt.multi.operate', { operate: 1, songId: '3460803535' });
    assert.equal(op.ok, true);
    assert.equal(op.data.operate, 1);
    assert.equal(op.data.bizId, '0');
    const badOp = await reg.run('lt.multi.operate', { operate: 6 });
    assert.equal(badOp.ok, false);
    assert.equal(badOp.code, 'EINVAL');

    const sent = await reg.run('lt.chat.send', { text: 'hello ops' });
    assert.equal(sent.ok, true);
    assert.equal(sent.data.text, 'hello ops');

    const hist = await reg.run('lt.chat.history', { limit: 5 });
    assert.equal(hist.ok, false); // mock netease 未提供 callRaw 响应 → 降级
    assert.equal(hist.data.source, 'im-buffer');

    const imSt = await reg.run('lt.im.status', {});
    assert.equal(imSt.ok, true);
    assert.equal(imSt.data.state, 'connected');

    const inv = await reg.run('lt.invite.send', { uid: '12345' });
    assert.equal(inv.ok, true);
    assert.equal(inv.data.kind, 'multi');

    const badInv = await reg.run('lt.invite.send', { uid: 'not-a-uid' });
    assert.equal(badInv.ok, false);
    assert.equal(badInv.code, 'EINVAL');

    const left = await reg.run('lt.multi.leave', {});
    assert.equal(left.ok, true);
    assert.equal(left.data.ended, true);
    assert.equal(left.data.kind, 'multi');

    const noRoom = await reg.run('lt.multi.status', {});
    assert.equal(noRoom.ok, false);
    assert.equal(noRoom.code, 'ELT_NO_ROOM');
  } finally { h.lt.dispose(); }
});

test('lt.invite.contacts：从最近私信联系人提取纯数字 uid（跳过自己/去重），不返回私信内容', async () => {
  const netease = makeNetease({
    msg_private: () => ({
      code: 200,
      msgs: [
        { userId: '999', nickname: 'me' },
        { userId: '888', nickname: 'host' },
        { userId: '888', nickname: 'dup' },
        { userId: 'abc', nickname: 'bad' },
        { user: { userId: '777', nickname: 'friend' } },
      ],
    }),
  });
  const h = makeHarness({ netease });
  const reg = makeRegistry({ listenTogether: h.lt, netease, logger: h.logger });
  try {
    const r = await reg.run('lt.invite.contacts', {});
    assert.equal(r.ok, true);
    assert.deepEqual(r.data, {
      contacts: [{ uid: '888', nickname: 'host' }, { uid: '777', nickname: 'friend' }],
      count: 2,
    });
    const pm = netease.calls.filter((c) => c[0] === 'msg_private');
    assert.deepEqual(pm[0][1], { offset: 0, limit: 20 });
  } finally { h.lt.dispose(); }
});

// ================= 修复轮：P1 恢复后聊天可用 / P3-1 禁用闸门 / P3-2 enabled 优先 =================

test('P1：resumePersisted 恢复双人房后建立聊天桥（kind=friend）；chatSend 把当前房间 target 传给 im.send', async () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'listen-together.json'), JSON.stringify({
      room: { roomId: 'R7', inviterId: 'U1', creatorId: 'U1', chatRoomId: 'C7', role: 'host' },
      state: 'hosting', lastSeq: 0,
    }));
    const netease = makeNetease({
      listentogether_room_check: { code: 200, data: { joinable: true } },
      listentogether_heatbeat: { code: 200, data: {} },
    });
    const h = makeHarness({ persist: true, dataDir: dir, netease });
    try {
      assert.equal(h.lt.room.roomId, 'R7');
      assert.equal(h.im.connects.length, 0, '恢复前不建桥');
      const r = await h.lt.resumePersisted();
      assert.equal(r.ok, true);
      assert.equal(r.restored, true);
      assert.deepEqual(h.im.connects, [{ kind: 'friend', roomId: 'R7', chatroomId: 'C7' }]);
      const sent = await h.lt.chatSend({ text: ' 恢复后发言 ' });
      assert.equal(sent.ok, true);
      assert.equal(sent.data.text, '恢复后发言');
      assert.deepEqual(h.im.sendTargets, [{ kind: 'friend', roomId: 'R7', chatroomId: 'C7' }]);
    } finally { h.lt.dispose(); }
  } finally { rmDir(dir); }
});

test('P1：resumePersisted 恢复双人房 + 真实 IM 桥凭证失败降级 → chatSend 经 HTTP 兜底成功（含 _target 被清空时用 room target）', async () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'listen-together.json'), JSON.stringify({
      room: { roomId: 'R9', inviterId: 'U1', creatorId: 'U1', chatRoomId: 'C9', role: 'host' },
      state: 'hosting', lastSeq: 0,
    }));
    const httpSendCalls = [];
    const fetchTokenCalls = [];
    const netease = makeNetease({
      listentogether_room_check: { code: 200, data: { joinable: true } },
      listentogether_heatbeat: { code: 200, data: {} },
    });
    // 不注入假 im（im:null 时 makeHarness 不塞 deps.im）→ _ensureIm 懒创建真实 ListenTogetherIM，依赖经 imDeps 注入 mock
    const h = makeHarness({
      persist: true, dataDir: dir, netease, im: null,
      imDeps: {
        fetchToken: async (a) => { fetchTokenCalls.push(a); throw new Error('token unavailable'); },
        loadSdk: async () => { throw new Error('no sdk'); },
        precheck: async () => true,
        fetchLbs: async () => [],
        httpSend: async (a) => { httpSendCalls.push(a); return { ok: true, via: 'http' }; },
        fetchHistory: async () => ({ ok: true, messages: [], cursor: '', hasMore: false, total: 0 }),
        historyPollMs: 60000,
        connectTimeoutMs: 50,
        reconnectBackoff: [15, 15],
        idleMs: 60000,
      },
    });
    try {
      assert.equal(h.lt._im, null, '恢复前尚未建桥');
      const r = await h.lt.resumePersisted();
      assert.equal(r.ok, true);
      assert.equal(r.restored, true);
      // 恢复后聊天桥已建立：connect() 在首次 await 之前同步写入 _target，并开始拉凭证
      assert.ok(h.lt._im, 'resumePersisted 应初始化聊天桥');
      assert.deepEqual(h.lt._im._target, { kind: 'friend', roomId: 'R9', chatroomId: 'C9' });
      assert.deepEqual(fetchTokenCalls[0], { kind: 'friend', roomId: 'R9', chatroomId: 'C9' });
      // 即使 IM 桥被关闭（_target 清空），chatSend 仍用当前 room 派生的 target 走 HTTP 兜底
      h.lt._im.close('test');
      assert.equal(h.lt._im._target, null);
      const sent = await h.lt.chatSend({ text: '  恢复后发言  ' });
      assert.equal(sent.ok, true);
      assert.equal(sent.data.via, 'http');
      assert.equal(sent.data.text, '恢复后发言');
      assert.deepEqual(httpSendCalls, [{ kind: 'friend', roomId: 'R9', chatroomId: 'C9', text: '恢复后发言' }]);
    } finally { h.lt.dispose(); }
  } finally { rmDir(dir); }
});

test('P3-2：listenTogether.enabled=false 时 multi/chat/invite 路由统一优先返回 ELT_DISABLED（不发请求，不看 im/multi 开关）', async () => {
  for (const cfg of [{ enabled: false }, { enabled: false, im: false, multi: false }]) {
    const netease = makeNetease({}, () => { throw new Error('should not callRaw'); });
    const h = makeHarness({ cfg, netease });
    const reg = makeRegistry({ listenTogether: h.lt, netease, logger: h.logger });
    try {
      const results = [
        await h.lt.multiStatus(),
        await h.lt.multiQueue({}),
        await h.lt.multiOperate({ operate: 1, songId: '3460803535' }),
        await h.lt.chatSend({ text: 'hi' }),
        await h.lt.chatHistory({}),
        await h.lt.inviteSend({ uid: '12345' }),
        await reg.run('lt.multi.status', {}),
        await reg.run('lt.multi.queue', {}),
        await reg.run('lt.multi.operate', { operate: 1, songId: '3460803535' }),
        await reg.run('lt.chat.send', { text: 'hi' }),
        await reg.run('lt.chat.history', {}),
        await reg.run('lt.invite.send', { uid: '12345' }),
      ];
      for (const r of results) {
        assert.equal(r.ok, false, JSON.stringify(r));
        assert.equal(r.code, 'ELT_DISABLED', JSON.stringify(r));
        assert.match(r.error, /listenTogether\.enabled/);
      }
      assert.equal(netease.calls.length, 0, 'enabled=false 不发任何上游调用');
      assert.equal(netease.rawCalls.length, 0);
      assert.equal(h.im.sends.length, 0);
      assert.equal(h.im.connects.length, 0);
      assert.equal(h.multi.calls.length, 0);
    } finally { h.lt.dispose(); }
  }

  // 优先级：enabled=true 时再判 im / multi 各自开关（保持既有语义）
  const p = makeHarness({ cfg: { enabled: true, im: false, multi: false } });
  try {
    assert.equal((await p.lt.chatSend({ text: 'x' })).code, 'ELT_IM_DISABLED');
    assert.equal((await p.lt.chatHistory({})).code, 'ELT_IM_DISABLED');
    assert.equal((await p.lt.multiStatus()).code, 'ELT_MULTI_DISABLED');
    assert.equal((await p.lt.multiQueue({})).code, 'ELT_MULTI_DISABLED');
    assert.equal((await p.lt.multiOperate({ operate: 1, songId: '1' })).code, 'ELT_MULTI_DISABLED');
    // inviteSend：enabled=true 后恢复原有校验顺序（uid 非法 → EINVAL；合法但无房 → ELT_NO_ROOM）
    assert.equal((await p.lt.inviteSend({ uid: 'abc' })).code, 'EINVAL');
    assert.equal((await p.lt.inviteSend({ uid: '12345' })).code, 'ELT_NO_ROOM');
  } finally { p.lt.dispose(); }
});

test('P3-1：lt.invite.contacts 未启用 → ELT_DISABLED 且不调 loginStatus / msg_private；拒绝值无 message 时文案无 undefined', async () => {
  // 未启用：直接闸门，不发任何上游请求
  {
    const netease = makeNetease({
      msg_private: () => { throw new Error('should not call msg_private'); },
    });
    let loginCalls = 0;
    const origLogin = netease.loginStatus;
    netease.loginStatus = () => { loginCalls += 1; return origLogin(); };
    const h = makeHarness({ cfg: { enabled: false }, netease });
    const reg = makeRegistry({ listenTogether: h.lt, netease, logger: h.logger });
    try {
      const r = await reg.run('lt.invite.contacts', {});
      assert.equal(r.ok, false);
      assert.equal(r.code, 'ELT_DISABLED');
      assert.match(r.error, /listenTogether\.enabled/);
      assert.equal(loginCalls, 0);
      assert.equal(netease.calls.length, 0);
    } finally { h.lt.dispose(); }
  }
  // 已启用但 msg_private 拒绝值为纯对象（无 message）→ 安全文案（含 code），不含 undefined
  {
    const netease = makeNetease({ msg_private: () => Promise.reject({ code: 'ECONNRESET' }) });
    const h = makeHarness({ cfg: { enabled: true }, netease });
    const reg = makeRegistry({ listenTogether: h.lt, netease, logger: h.logger });
    try {
      const r = await reg.run('lt.invite.contacts', {});
      assert.equal(r.ok, false);
      assert.equal(r.code, 'ELT_API');
      assert.match(r.error, /读取私信联系人失败/);
      assert.match(r.error, /ECONNRESET/);
      assert.doesNotMatch(r.error, /undefined/);
    } finally { h.lt.dispose(); }
  }
  // 拒绝值为空对象 {} → 回退「未知错误」
  {
    const netease = makeNetease({ msg_private: () => Promise.reject({}) });
    const h = makeHarness({ cfg: { enabled: true }, netease });
    const reg = makeRegistry({ listenTogether: h.lt, netease, logger: h.logger });
    try {
      const r = await reg.run('lt.invite.contacts', {});
      assert.equal(r.ok, false);
      assert.equal(r.code, 'ELT_API');
      assert.match(r.error, /未知错误/);
      assert.doesNotMatch(r.error, /undefined/);
    } finally { h.lt.dispose(); }
  }
});
