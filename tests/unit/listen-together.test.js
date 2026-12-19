'use strict';
/**
 * 一起听核心单测（tests/unit/listen-together.test.js）
 * 全部用 mock 的 netease.call / preview / config，不发任何真实请求。
 */
const test = require('node:test');
const assert = require('node:assert');
const { mock } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  createListenTogether, parseInviteLink, progressAt, extractPlayCommand, neteaseIdOf,
  MAX_HB_FAILURES, MEMBER_REFRESH_EVERY, QUEUE_DEBOUNCE_MS,
  PROGRESS_DEFAULT_MS, PROGRESS_MIN_MS, PROGRESS_MAX_MS,
  REMOTE_TYPES, PROGRESS_DRIFT_MS, FOLLOW_RETRY_MS, FOLLOW_RETRY_MAX,
} = require('../../lib/listen-together');
const { createRegistry } = require('../../ops/registry');
const accountsOps = require('../../ops/accounts/ops');
const { normalizeListenTogetherPatch } = require('../../ops/config/set');

function makeConfig(over = {}) {
  const base = { enabled: true, pollMs: 1000, heartbeatMs: 5000, compensateProgress: true, autoReport: true, persistRoom: true };
  return { load: () => ({ listenTogether: { ...base, ...over } }), DATA_DIR: '' };
}

function makePreview() {
  const pv = new EventEmitter();
  pv.calls = [];
  pv.status = () => ({ active: false });
  pv.play = (song, opts) => { pv.calls.push(['play', song && song.id, opts]); return Promise.resolve(); };
  pv.pause = (opts) => { pv.calls.push(['pause', opts]); return Promise.resolve(); };
  pv.resume = (opts) => { pv.calls.push(['resume', opts]); return Promise.resolve(); };
  pv.seek = (ms, opts) => { pv.calls.push(['seek', ms, opts]); };
  return pv;
}

function makeNetease(handlers = {}) {
  const calls = [];
  return {
    calls,
    call: (mod, query) => {
      calls.push([mod, query]);
      const h = handlers[mod];
      if (typeof h === 'function') return Promise.resolve(h(query));
      if (h) return Promise.resolve(h);
      return Promise.resolve({ code: 200, data: {} });
    },
    songDetail: (ids) => Promise.resolve(ids.map((id) => ({ id: String(id), name: 'S' + id, artists: [], duration: 200000 }))),
    loginStatus: () => Promise.resolve({ loggedIn: true, userId: '999' }),
  };
}

function makeLt(opts = {}) {
  const preview = opts.preview || makePreview();
  const netease = opts.netease || makeNetease();
  const config = opts.config || makeConfig();
  const logger = {
    logs: [],
    debugs: [],
    info() {},
    debug(...args) { logger.debugs.push(args.join(' ')); },
    warn(...args) { logger.logs.push(args.join(' ')); },
    child: () => logger,
  };
  const deps = { config, netease, preview, logger, persist: opts.persist === true };
  if (opts.dataDir) deps.dataDir = opts.dataDir;
  if (opts.queue) deps.queue = opts.queue;
  if (opts.multiClient) deps.multiClient = opts.multiClient;
  const lt = createListenTogether(deps);
  return { lt, preview, netease, config, logger };
}

function makeMutableConfig(initial = {}) {
  const cfg = { enabled: true, pollMs: 1000, heartbeatMs: 5000, compensateProgress: true, autoReport: true, persistRoom: false, ...initial };
  return { cfg, config: { load: () => ({ listenTogether: cfg }), DATA_DIR: '' } };
}

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-test-'));
}

function rmTmpDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
}

// ---------- 纯函数 ----------
test('parseInviteLink：长链', async () => {
  const r = await parseInviteLink('https://st.music.163.com/listen-together/share/?songId=123&roomId=R1&inviterId=900000001');
  assert.deepEqual(r, { roomId: 'R1', inviterId: '900000001', songId: '123' });
});

test('parseInviteLink：夹在分享文案里', async () => {
  const r = await parseInviteLink('来一起听这首歌 https://st.music.163.com/listen-together/share/?roomId=R2&inviterId=900000002 超好听');
  assert.equal(r.roomId, 'R2');
  assert.equal(r.inviterId, '900000002');
});

test('parseInviteLink：inviterUid 也认', async () => {
  const r = await parseInviteLink('https://st.music.163.com/listen-together/share/?roomId=R3&inviterUid=900000003');
  assert.equal(r.inviterId, '900000003');
});

test('parseInviteLink：短链用注入的 resolver 跟一次', async () => {
  const r = await parseInviteLink('http://163cn.tv/abc', {
    resolveShort: async () => 'https://st.music.163.com/listen-together/share/?roomId=R4&inviterId=900000004',
  });
  assert.equal(r.roomId, 'R4');
});

test('parseInviteLink：缺参数抛错', async () => {
  await assert.rejects(() => parseInviteLink('https://st.music.163.com/listen-together/share/?roomId=only'), /roomId \/ inviterId/);
});

test('parseInviteLink：短链跳转到的非白名单域名被拒绝', async () => {
  await assert.rejects(() => parseInviteLink('https://163cn.tv/abc', {
    resolveShort: async () => 'https://evil.com/listen-together/share/?roomId=R5&inviterId=900000005',
  }), (e) => e.code === 'ELT_INVITE' && e.reason === 'host');
});

test('parseInviteLink：多人邀请解析出 kind=multi，跟听 isFLT=true 抛 ELT_INVITE', async () => {
  const r = await parseInviteLink('https://st.music.163.com/listen-together/multishare/index.html?roomId=M1&inviterUid=900000006&isFLT=false');
  assert.deepEqual(r, { roomId: 'M1', inviterId: '900000006', songId: '', kind: 'multi' });
  await assert.rejects(() => parseInviteLink('https://st.music.163.com/listen-together/multishare/index.html?roomId=M1&inviterUid=900000006&isFLT=true'),
    (e) => e.code === 'ELT_INVITE' && e.reason === 'flt');
});

test('progressAt：PLAY 补偿流逝时间，PAUSE 不补', () => {
  const now = 1_000_000;
  const rec = now - 3000;
  assert.equal(progressAt({ progress: 10000, playStatus: 'PLAY' }, now, rec, true), 13000);
  assert.equal(progressAt({ progress: 10000, playStatus: 'PAUSE' }, now, rec, true), 10000);
  assert.equal(progressAt({ progress: 10000, playStatus: 'PLAY' }, now, rec, false), 10000);
});

test('extractPlayCommand：在嵌套容器里找带 commandType 的对象', () => {
  const cmd = extractPlayCommand({ data: { playCommand: { commandType: 'GOTO', serverSeq: 5 } } });
  assert.equal(cmd.commandType, 'GOTO');
  assert.equal(extractPlayCommand({}), null);
});

test('neteaseIdOf：只认纯数字网易 id', () => {
  assert.equal(neteaseIdOf({ id: 123 }), '123');
  assert.equal(neteaseIdOf({ id: 'bili:1' }), '');
  assert.equal(neteaseIdOf({ id: 5, _platform: 'qishui' }), '');
});

// ---------- 状态机 ----------
test('create：建房进入 hosting 并给出邀请链接', async () => {
  const netease = makeNetease({
    listentogether_room_create: { code: 200, data: { roomInfo: { roomId: 'ROOM1', creatorId: '999' } } },
  });
  const { lt } = makeLt({ netease });
  const r = await lt.create();
  assert.equal(lt.state, 'hosting');
  assert.equal(r.roomId, 'ROOM1');
  assert.match(r.inviteLink, /roomId=ROOM1/);
  lt.dispose();
});

test('create：已有房间默认不重建', async () => {
  const netease = makeNetease({
    listentogether_room_create: { code: 200, data: { roomInfo: { roomId: 'ROOM1', creatorId: '999' } } },
  });
  const { lt } = makeLt({ netease });
  await lt.create();
  const before = netease.calls.length;
  const r = await lt.create();
  assert.equal(r.existing, true);
  assert.equal(netease.calls.length, before);   // 没有再调一次 create
  lt.dispose();
});

test('join：接受邀请进入 joined', async () => {
  const netease = makeNetease({
    listentogether_room_check: { code: 200, data: { joinable: true } },
    listentogether_accept: { code: 200, data: { roomInfo: { creatorId: '888' } } },
  });
  const { lt } = makeLt({ netease });
  await lt.join({ link: 'https://st.music.163.com/listen-together/share/?roomId=RJ&inviterId=900000010' });
  assert.equal(lt.state, 'joined');
  assert.equal(lt.room.roomId, 'RJ');
  lt.dispose();
});

test('join：房间失效时抛 ELT_EXPIRED', async () => {
  const netease = makeNetease({
    listentogether_room_check: { code: 200, data: { joinable: false, copywriting: '房间已结束' } },
  });
  const { lt } = makeLt({ netease });
  await assert.rejects(() => lt.join({ roomId: 'RX', inviterId: 'UX' }), (e) => e.code === 'ELT_EXPIRED');
  lt.dispose();
});

test('leave：退房清空状态并停掉定时器', async () => {
  const netease = makeNetease({
    listentogether_room_create: { code: 200, data: { roomInfo: { roomId: 'ROOM1', creatorId: '999' } } },
    listentogether_end: { code: 200, data: {} },
  });
  const { lt } = makeLt({ netease });
  await lt.create();
  assert.ok(lt.pollTimer && lt.hbTimer);
  const r = await lt.leave();
  assert.equal(r.ended, true);
  assert.equal(lt.state, 'idle');
  assert.equal(lt.pollTimer, null);
  assert.equal(lt.hbTimer, null);
  lt.dispose();
});

// ---------- 轮询跟随 ----------
test('_applyRemote：旧 serverSeq 被丢弃', async () => {
  const { lt, preview } = makeLt();
  lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
  await lt._applyRemote({ commandType: 'GOTO', targetSongId: '111', serverSeq: 10, progress: 0, playStatus: 'PLAY' });
  assert.equal(lt.lastSeq, 10);
  preview.calls.length = 0;
  const acted = await lt._applyRemote({ commandType: 'GOTO', targetSongId: '222', serverSeq: 9, progress: 0, playStatus: 'PLAY' });
  assert.equal(acted, false);
  assert.equal(preview.calls.length, 0);   // 旧指令没有驱动播放器
  lt.dispose();
});

test('_applyRemote：GOTO 到别的歌 → preview.play 且进度已补偿', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: 999, name: 'old' } });
  const { lt } = makeLt({ preview });
  lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
  const now = Date.now();
  await lt._applyRemote({ commandType: 'GOTO', targetSongId: '111', serverSeq: 1, progress: 5000, playStatus: 'PLAY' });
  const play = preview.calls.find((c) => c[0] === 'play');
  assert.ok(play, '应当调用 preview.play');
  assert.equal(play[1], '111');
  assert.ok(play[2].positionMs >= 5000, 'PLAY 时进度应被补偿到 >= 5000');
  lt.dispose();
});

test('_applyRemote：PAUSE 不补偿进度', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: 111, name: 'x' } });
  const { lt } = makeLt({ preview });
  lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
  await lt._applyRemote({ commandType: 'PAUSE', targetSongId: '111', serverSeq: 1, progress: 7000, playStatus: 'PAUSE' });
  assert.equal(lt.remote.progress, 7000);
  assert.ok(preview.calls.some((c) => c[0] === 'pause'));
  lt.dispose();
});

test('_applyRemote：PROGRESS 只记录不驱动播放器', async () => {
  const { lt, preview } = makeLt();
  lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
  const acted = await lt._applyRemote({ commandType: 'PROGRESS', targetSongId: '111', serverSeq: 1, progress: 1000, playStatus: 'PLAY' });
  assert.equal(acted, false);
  assert.equal(preview.calls.length, 0);
  lt.dispose();
});

test('_poll：连续失败到上限判定房间失效', async () => {
  const netease = makeNetease({ listentogether_sync_playlist_get: () => ({ code: 500 }) });
  const { lt } = makeLt({ netease });
  lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
  for (let i = 0; i < 5; i++) await lt._poll();
  assert.equal(lt.state, 'expired');
  assert.equal(lt.pollTimer, null);
  // A6：非启动路径失效同样清掉本地房间残留，snapshot 不再暴露旧 roomId / inviteLink
  assert.equal(lt.room, null);
  assert.equal(lt.snapshot().roomId, '');
  assert.equal(lt.snapshot().inviteLink, '');
  assert.equal(lt.snapshot().connected, false);
  lt.dispose();
});

test('_poll：301 判定需要登录并失效', async () => {
  const netease = makeNetease({ listentogether_sync_playlist_get: () => ({ code: 301 }) });
  const { lt } = makeLt({ netease });
  lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
  await lt._poll();
  assert.equal(lt.state, 'expired');
  lt.dispose();
});

// ---------- 上报 ----------
test('_onPreviewState：切歌先补房间列表（当前曲在首位并锚定）再上报 GOTO', async () => {
  const netease = makeNetease();
  const { lt } = makeLt({ netease });
  lt.room = { roomId: 'R', role: 'host' }; lt.state = 'hosting';
  lt.lastLocal = { active: true, songId: '111', name: 'a', playing: true, positionMs: 0, at: Date.now() };
  lt._onPreviewState({ active: true, playing: true, positionMs: 0, song: { id: 222, name: 'b' } });
  await new Promise((r) => setTimeout(r, 10));
  const listIdx = netease.calls.findIndex((c) => c[0] === 'listentogether_sync_list_command');
  const gotoIdx = netease.calls.findIndex((c) => c[0] === 'listentogether_play_command' && c[1].commandType === 'GOTO');
  assert.ok(listIdx >= 0, '目标曲不在房间列表时应先补 REPLACE');
  assert.ok(gotoIdx >= 0, '列表补报后应上报 GOTO');
  assert.ok(listIdx < gotoIdx, 'REPLACE 必须先于 GOTO');
  assert.equal(netease.calls[listIdx][1].displayList, '222');
  const g = netease.calls[gotoIdx][1];
  assert.equal(g.targetSongId, '222');
  assert.equal(g.formerSongId, '111');
  lt.dispose();
});

test('_onPreviewState：抑制期内不上报（避免跟随回声）', async () => {
  const netease = makeNetease();
  const { lt } = makeLt({ netease });
  lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
  lt.suppressUntil = Date.now() + 60000;
  lt.lastLocal = { active: true, songId: '111', name: 'a', playing: true, positionMs: 0, at: Date.now() };
  lt._onPreviewState({ active: true, playing: true, positionMs: 0, song: { id: 222, name: 'b' } });
  assert.equal(netease.calls.filter((c) => c[0] === 'listentogether_play_command').length, 0);
  lt.dispose();
});

// ---------- 平台边界（仅网易云歌曲才同步） ----------
test('平台边界：preview.status().song 透传 _platform，纯数字汽水 id 不得同步（真实 status 形状）', async () => {
  const previewMod = require('../../lib/preview');
  const oldSession = previewMod.session;
  try {
    previewMod.session = {
      sid: 's1', song: { id: '123456', name: '汽水歌', _platform: 'qishui', artistText: 'a' },
      durationMs: 1000, source: 'qishui', level: 'standard', localPath: '',
    };
    const qishuiSt = previewMod.status();
    assert.equal(qishuiSt.song._platform, 'qishui', 'status().song 必须透传 _platform');
    assert.equal(neteaseIdOf(qishuiSt.song), '', '纯数字汽水 id 不能被当成网易 id');

    const preview = makePreview();
    let cur = { active: true, playing: true, positionMs: 1000, song: { id: '111', name: '网易歌', artist: '', _platform: 'netease' } };
    preview.status = () => cur;
    const netease = makeNetease();
    const { lt } = makeLt({ preview, netease });
    lt.room = { roomId: 'R', role: 'host' }; lt.state = 'hosting';
    lt._syncLastLocal();
    assert.equal(lt.lastLocal.songId, '111');

    // 本机切到汽水歌：平台判定失败 → 不报 GOTO
    cur = qishuiSt;
    assert.equal(lt._localSnapshot().songId, '');
    lt._onPreviewState(cur);
    assert.equal(netease.calls.filter((c) => c[0] === 'listentogether_play_command').length, 0);

    // 手动上报也拒绝（缺网易 id）
    const r = await lt.report({ commandType: 'GOTO' });
    assert.equal(r.code, 'ELT_NOT_NETEASE');
    assert.equal(netease.calls.filter((c) => c[0] === 'listentogether_play_command').length, 0);
    lt.dispose();
  } finally {
    previewMod.session = oldSession;
  }
});

test('平台边界：status 未带 _platform 时回退读 preview.session.song 的平台标记', () => {
  const preview = makePreview();
  preview.session = { song: { id: '654321', _platform: 'qishui' } };
  preview.status = () => ({ active: true, playing: true, positionMs: 100, song: { id: '654321', name: 'q' } });
  const { lt } = makeLt({ preview });
  assert.equal(lt._localSnapshot().songId, '');
  preview.session = { song: { id: '654321', _platform: 'netease' } };
  assert.equal(lt._localSnapshot().songId, '654321');
  lt.dispose();
});

// ---------- 持久化恢复 ----------
test('持久化：落盘为 expired 时不会复活，保持 idle 且清掉残留文件', async () => {
  const dir = makeTmpDir();
  const file = path.join(dir, 'listen-together.json');
  fs.writeFileSync(file, JSON.stringify({
    room: { roomId: 'R1', inviterId: 'U1', role: 'host' }, state: 'expired', lastSeq: 9,
  }));
  const netease = makeNetease();
  const { lt } = makeLt({ persist: true, dataDir: dir, netease });
  try {
    assert.equal(lt.state, 'idle');
    assert.equal(lt.room, null);
    assert.equal(lt.lastSeq, 0);
    assert.equal(fs.existsSync(file), false, 'expired 落盘文件应被清理');
    const r = await lt.resumePersisted();
    assert.equal(r.skipped, true);
    assert.equal(netease.calls.length, 0, '不会发任何网络请求');
    assert.equal(lt.snapshot().connected, false);
  } finally { lt.dispose(); rmTmpDir(dir); }
});

test('持久化：恢复有效房间 → room/check + 立即补一次心跳 + 启动定时器 + 还原 lastSeq 与 lastLocal 基线', async () => {
  const dir = makeTmpDir();
  const file = path.join(dir, 'listen-together.json');
  fs.writeFileSync(file, JSON.stringify({
    room: { roomId: 'R9', inviterId: 'U1', creatorId: 'U1', role: 'host' }, state: 'hosting', lastSeq: 42,
  }));
  const netease = makeNetease({
    listentogether_room_check: { code: 200, data: { joinable: true } },
    listentogether_heatbeat: { code: 200, data: {} },
  });
  const preview = makePreview();
  preview.status = () => ({
    active: true, playing: true, positionMs: 1234, durationMs: 1000,
    song: { id: 777, name: 'cur', _platform: 'netease' },
  });
  const { lt } = makeLt({ persist: true, dataDir: dir, netease, preview });
  try {
    assert.equal(lt.state, 'hosting');
    assert.equal(lt.room.roomId, 'R9');
    assert.equal(lt.lastSeq, 42);
    assert.equal(lt.lastLocal && lt.lastLocal.songId, '777', '恢复后应重建 lastLocal 基线');

    const r = await lt.resumePersisted();
    assert.equal(r.ok, true);
    assert.ok(netease.calls.some((c) => c[0] === 'listentogether_room_check' && c[1].roomId === 'R9'));
    const hb = netease.calls.filter((c) => c[0] === 'listentogether_heatbeat');
    assert.equal(hb.length, 1, '恢复成功应立刻补一次心跳');
    assert.equal(hb[0][1].songId, '777');
    assert.equal(hb[0][1].progress, 1234);
    assert.ok(lt.pollTimer && lt.hbTimer, '恢复后应启动轮询与心跳定时器');
    assert.equal(lt.snapshot().connected, true);
    assert.equal(lt.snapshot().status, 'hosting');
  } finally { lt.dispose(); rmTmpDir(dir); }
});

test('持久化：恢复时 room/check 判定失效 → expired、清残留、不启定时器', async () => {
  const dir = makeTmpDir();
  const file = path.join(dir, 'listen-together.json');
  fs.writeFileSync(file, JSON.stringify({
    room: { roomId: 'R8', inviterId: 'U1', role: 'joined' }, state: 'joined', lastSeq: 3,
  }));
  const netease = makeNetease({
    listentogether_room_check: { code: 200, data: { joinable: false, copywriting: '房间已结束' } },
  });
  const { lt } = makeLt({ persist: true, dataDir: dir, netease });
  try {
    const r = await lt.resumePersisted();
    assert.equal(r.expired, true);
    assert.equal(lt.state, 'expired');
    assert.equal(lt.snapshot().connected, false);
    assert.equal(lt.room, null);
    assert.equal(lt.pollTimer, null);
    assert.equal(lt.hbTimer, null);
    assert.equal(netease.calls.filter((c) => c[0] === 'listentogether_heatbeat').length, 0);
    assert.equal(fs.existsSync(file), false, '失效后落盘文件应被清理');
    assert.match(lt.lastError, /房间已结束/);
  } finally { lt.dispose(); rmTmpDir(dir); }
});

test('持久化：恢复时 enabled=false 不发网络请求', async () => {
  const dir = makeTmpDir();
  const file = path.join(dir, 'listen-together.json');
  fs.writeFileSync(file, JSON.stringify({
    room: { roomId: 'R6', inviterId: 'U1', role: 'host' }, state: 'hosting', lastSeq: 1,
  }));
  const { cfg, config } = makeMutableConfig({ enabled: false, persistRoom: true });
  const netease = makeNetease();
  const { lt } = makeLt({ persist: true, dataDir: dir, netease, config });
  try {
    const r = await lt.resumePersisted();
    assert.equal(r.skipped, true);
    assert.equal(netease.calls.length, 0);
    assert.equal(lt.pollTimer, null);
    assert.equal(lt.hbTimer, null);
    assert.equal(lt.room.roomId, 'R6');
    cfg.enabled = true;
    assert.ok(fs.existsSync(file));
  } finally { lt.dispose(); rmTmpDir(dir); }
});

test('持久化：处理远端指令后 lastSeq 及时落盘', async () => {
  const dir = makeTmpDir();
  const { lt } = makeLt({ persist: true, dataDir: dir });
  try {
    lt.room = { roomId: 'R7', inviterId: 'U1', role: 'guest' }; lt.state = 'joined';
    await lt._applyRemote({ commandType: 'PAUSE', targetSongId: '111', serverSeq: 7, progress: 100, playStatus: 'PAUSE' });
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'listen-together.json'), 'utf-8'));
    assert.equal(saved.lastSeq, 7);
    assert.equal(saved.room.roomId, 'R7');
    assert.equal(saved.state, 'joined');
  } finally { lt.dispose(); rmTmpDir(dir); }
});

// ---------- 状态机与跟随边界 ----------
test('expired：connected=false、清掉本地 room 残留，create 重建不再对旧房间补发 end', async () => {
  let created = 0;
  const netease = makeNetease({
    listentogether_room_create: () => {
      created += 1;
      return { code: 200, data: { roomInfo: { roomId: created === 1 ? 'ROOM1' : 'ROOM2', creatorId: '999' } } };
    },
    listentogether_end: { code: 200, data: {} },
  });
  const { lt } = makeLt({ netease });
  try {
    const r1 = await lt.create();
    assert.equal(r1.roomId, 'ROOM1');
    lt._expire('连续轮询失败，房间可能已失效');
    assert.equal(lt.state, 'expired');
    assert.equal(lt.snapshot().connected, false);
    assert.equal(lt.room, null, '失效态应清掉本地 room 残留');
    assert.equal(lt.snapshot().roomId, '', '失效快照不再暴露旧 roomId');
    assert.equal(lt.snapshot().inviteLink, '', '失效快照不再暴露旧 inviteLink');
    assert.equal(lt.pollTimer, null);
    const r2 = await lt.create({ force: true });
    assert.equal(lt.state, 'hosting');
    assert.equal(lt.snapshot().connected, true);
    assert.equal(r2.roomId, 'ROOM2');
    assert.equal(netease.calls.filter((c) => c[0] === 'listentogether_end' && c[1].roomId === 'ROOM1').length, 0,
      '已失效房间不应再发 end');
  } finally { lt.dispose(); }
});

test('心跳：连续 3 次失败判定 expired；成功会清零连续失败计数', async () => {
  let hbOk = false;
  const netease = makeNetease({
    listentogether_heatbeat: () => (hbOk ? { code: 200, data: {} } : { code: 500, msg: 'boom' }),
  });
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 1000, song: { id: 111, name: 'x', _platform: 'netease' } });
  const { lt } = makeLt({ netease, preview });
  try {
    lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
    const failOnce = async () => { try { await lt.heartbeat(); } catch (e) { lt._onHeartbeatFail(e); } };
    await failOnce(); await failOnce();
    assert.equal(lt.state, 'joined');
    assert.equal(lt.hbFailures, 2);
    hbOk = true;
    await lt.heartbeat();
    assert.equal(lt.hbFailures, 0, '心跳成功应清零连续失败计数');
    hbOk = false;
    await failOnce(); await failOnce();
    assert.equal(lt.state, 'joined');
    await failOnce();
    assert.equal(lt.hbFailures, MAX_HB_FAILURES);
    assert.equal(lt.state, 'expired');
    assert.equal(lt.snapshot().connected, false);
    assert.match(lt.lastError, /连续心跳失败/);
  } finally { lt.dispose(); }
});

test('_applyRemote：无 serverSeq 指令按内容去重，内容变化才再次应用', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: 222, name: 'cur', _platform: 'netease' } });
  const { lt } = makeLt({ preview });
  try {
    lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
    const plays = () => preview.calls.filter((c) => c[0] === 'play').length;
    const cmd = { commandType: 'GOTO', targetSongId: '111', progress: 5000, playStatus: 'PLAY' };
    assert.equal(await lt._applyRemote(cmd), true);
    assert.equal(plays(), 1);
    assert.equal(await lt._applyRemote({ ...cmd, serverSeq: 0 }), false, '同内容无 seq 指令应跳过');
    assert.equal(plays(), 1);
    assert.equal(await lt._applyRemote({ ...cmd, progress: 8000 }), true, '内容变了应再次应用');
    assert.equal(plays(), 2);
  } finally { lt.dispose(); }
});

test('_applyRemote：同曲 PLAY 先 seek 到补偿进度再 resume', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: false, positionMs: 1000, song: { id: 111, name: 'x', _platform: 'netease' } });
  const { lt } = makeLt({ preview });
  try {
    lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
    const ok = await lt._applyRemote({ commandType: 'PLAY', targetSongId: '111', serverSeq: 1, progress: 5000, playStatus: 'PLAY' });
    assert.equal(ok, true);
    const idxSeek = preview.calls.findIndex((c) => c[0] === 'seek');
    const idxResume = preview.calls.findIndex((c) => c[0] === 'resume');
    assert.ok(idxSeek >= 0 && idxResume >= 0, '应同时 seek 和 resume');
    assert.ok(idxResume > idxSeek, '应先 seek 再 resume');
    assert.ok(preview.calls[idxSeek][1] >= 5000, 'seek 目标应为补偿后的进度');
    assert.equal(preview.calls.filter((c) => c[0] === 'play').length, 0);
  } finally { lt.dispose(); }
});

test('_applyRemote：同曲 SEEK/GOTO 对方 PLAY 且本机暂停时 seek 后 resume；对方 PAUSE 不续播', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: false, positionMs: 1000, song: { id: 111, name: 'x', _platform: 'netease' } });
  const { lt } = makeLt({ preview });
  try {
    lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
    assert.equal(await lt._applyRemote({ commandType: 'SEEK', targetSongId: '111', serverSeq: 1, progress: 7000, playStatus: 'PLAY' }), true);
    assert.ok(preview.calls.some((c) => c[0] === 'seek' && c[1] >= 7000));
    assert.equal(preview.calls.filter((c) => c[0] === 'resume').length, 1);

    preview.calls.length = 0;
    assert.equal(await lt._applyRemote({ commandType: 'GOTO', targetSongId: '111', serverSeq: 2, progress: 9000, playStatus: 'PLAY' }), true);
    assert.ok(preview.calls.some((c) => c[0] === 'seek' && c[1] >= 9000));
    assert.equal(preview.calls.filter((c) => c[0] === 'resume').length, 1);

    preview.calls.length = 0;
    assert.equal(await lt._applyRemote({ commandType: 'SEEK', targetSongId: '111', serverSeq: 3, progress: 3000, playStatus: 'PAUSE' }), true);
    assert.ok(preview.calls.some((c) => c[0] === 'seek'));
    assert.equal(preview.calls.filter((c) => c[0] === 'resume').length, 0);
  } finally { lt.dispose(); }
});

test('enabled=false：运行期关闭后停定时器，不再轮询 / 心跳 / 自动上报 / 查询状态', async () => {
  const { cfg, config } = makeMutableConfig({ enabled: true });
  const netease = makeNetease({
    listentogether_room_create: { code: 200, data: { roomInfo: { roomId: 'R1', creatorId: '999' } } },
    listentogether_status: { code: 200, data: { inRoom: true, roomInfo: { roomUsers: [], chatRoomId: '' } } },
  });
  const { lt } = makeLt({ config, netease });
  try {
    await lt.create();
    assert.ok(lt.pollTimer && lt.hbTimer);
    cfg.enabled = false;
    const before = netease.calls.length;
    const st = await lt.status();
    assert.equal(lt.pollTimer, null);
    assert.equal(lt.hbTimer, null);
    assert.equal(st.connected, true, '关闭配置后保留房间状态');
    assert.equal(netease.calls.length, before, 'status 不应查 netease');

    lt._ensureTimers();
    assert.equal(lt.pollTimer, null, '关闭后不再新建定时器');

    lt.lastLocal = { active: true, songId: '111', name: 'a', playing: true, positionMs: 0, at: Date.now() };
    await lt._poll();
    await lt.heartbeat();
    lt._onPreviewState({ active: true, playing: true, positionMs: 0, song: { id: 222, name: 'b', _platform: 'netease' } });
    lt._heartbeatSoon();
    const r = await lt.report({ commandType: 'GOTO', songId: '111' });
    assert.equal(r.code, 'ELT_DISABLED');
    await new Promise((res) => setTimeout(res, 30));
    assert.equal(netease.calls.length, before, 'enabled=false 后不应产生任何网络请求');
    assert.equal(netease.calls.filter((c) => c[0] === 'listentogether_play_command').length, 0);
  } finally { lt.dispose(); }
});

// ---------- 成员周期刷新 ----------
test('_poll：每 15 次轮询刷新成员，成员变化 emit state', async () => {
  let statusCalls = 0;
  const netease = makeNetease({
    listentogether_sync_playlist_get: { code: 200, data: {} },
    listentogether_status: () => {
      statusCalls += 1;
      return {
        code: 200,
        data: { inRoom: true, roomInfo: { chatRoomId: 'C9', roomUsers: [{ userId: '1', nickname: 'A' }, { userId: '2', nickname: 'B' }] } },
      };
    },
  });
  const { lt } = makeLt({ netease });
  try {
    lt.room = { roomId: 'R', role: 'host', chatRoomId: 'C1' }; lt.state = 'hosting';
    lt.members = [{ userId: '1', nickname: 'A', avatarUrl: '' }];
    let emits = 0;
    lt.on('state', () => { emits += 1; });
    for (let i = 0; i < MEMBER_REFRESH_EVERY - 1; i++) await lt._poll();
    assert.equal(statusCalls, 0, '前 14 次轮询不刷新成员');
    assert.equal(emits, 0);
    await lt._poll();
    assert.equal(statusCalls, 1);
    assert.equal(lt.members.length, 2);
    assert.equal(lt.room.chatRoomId, 'C9');
    assert.ok(emits >= 1, '成员变化应 emit state');
  } finally { lt.dispose(); }
});

test('status()：刷新成员后有变化会 emit state', async () => {
  const netease = makeNetease({
    listentogether_status: { code: 200, data: { inRoom: true, roomInfo: { roomUsers: [{ userId: '7', nickname: 'Z' }] } } },
  });
  const { lt } = makeLt({ netease });
  try {
    lt.room = { roomId: 'R', role: 'joined' }; lt.state = 'joined';
    let emitted = null;
    lt.on('state', (s) => { emitted = s; });
    const st = await lt.status();
    assert.equal(st.connected, true);
    assert.deepEqual(st.members.map((m) => m.userId), ['7']);
    assert.ok(emitted && emitted.members.length === 1, 'status 更新成员后应 emit state');
  } finally { lt.dispose(); }
});

// ---------- 列表同步上报 ----------
test('reportList：REPLACE 载荷符合同步列表命令字段（字符串列表 + userId + version）', async () => {
  const netease = makeNetease();
  const { lt } = makeLt({ netease });
  try {
    lt.room = { roomId: 'RL', role: 'host' }; lt.state = 'hosting';
    const r = await lt.reportList('REPLACE', { displayList: ['111', '222', '333'], randomList: ['333', '111', '222'] });
    assert.equal(r.ok, true);
    const call = netease.calls.find((c) => c[0] === 'listentogether_sync_list_command');
    assert.ok(call, '应调用 listentogether_sync_list_command');
    assert.equal(call[1].roomId, 'RL');
    assert.equal(call[1].commandType, 'REPLACE');
    assert.equal(call[1].userId, '999');
    assert.equal(call[1].randomList, '333,111,222');
    assert.equal(call[1].displayList, '111,222,333');
    assert.ok(typeof call[1].version === 'number' && call[1].version > 0);
    assert.deepEqual(r.displayList, ['111', '222', '333']);
  } finally { lt.dispose(); }
});

test('reportList：非法类型 / autoReport=false / enabled=false 时不上报', async () => {
  const { cfg, config } = makeMutableConfig({ enabled: true, autoReport: true });
  const netease = makeNetease();
  const { lt } = makeLt({ config, netease });
  try {
    lt.room = { roomId: 'RL', role: 'host' }; lt.state = 'hosting';
    assert.equal((await lt.reportList('BOGUS')).code, 'EINVAL');
    cfg.autoReport = false;
    assert.equal((await lt.reportList('REPLACE', { displayList: ['1'] })).code, 'ELT_AUTOREPORT_OFF');
    cfg.autoReport = true; cfg.enabled = false;
    assert.equal((await lt.reportList('REPLACE', { displayList: ['1'] })).code, 'ELT_DISABLED');
    assert.equal(netease.calls.filter((c) => c[0] === 'listentogether_sync_list_command').length, 0);
  } finally { lt.dispose(); }
});

test('onQueueChange：队列内容变化报 REPLACE（过滤非网易云），仅模式变化报 PLAYMODE_CHANGE', async () => {
  const q = new EventEmitter();
  q.snap = { mode: 'sequence', items: [] };
  q.snapshot = () => q.snap;
  const netease = makeNetease();
  const { lt } = makeLt({ netease, queue: q });
  const listCalls = () => netease.calls.filter((c) => c[0] === 'listentogether_sync_list_command');
  try {
    lt.room = { roomId: 'RQ', role: 'host' }; lt.state = 'hosting';
    lt._syncQueueBaseline();          // 基线：空队列
    q.snap = {
      mode: 'sequence',
      items: [
        { song: { id: 111, name: 'n1', _platform: 'netease' } },
        { song: { id: '222', name: 'q', _platform: 'qishui' } },
        { song: { id: 'bili:1', name: 'b', _platform: 'bilibili' } },
        { song: { id: '333', name: 'n2' } },
      ],
    };
    const r1 = await lt.onQueueChange(q.snap);
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.displayList, ['111', '333']);
    assert.equal(listCalls().length, 1);
    assert.equal(listCalls()[0][1].displayList, '111,333');

    // 同内容再次触发（play/focus 也会 emit change）→ 不重复上报
    const rSame = await lt.onQueueChange(q.snap);
    assert.equal(rSame.skipped, true);
    assert.equal(listCalls().length, 1);

    // 仅模式变化 → PLAYMODE_CHANGE
    q.snap = { ...q.snap, mode: 'shuffle' };
    const r2 = await lt.onQueueChange(q.snap);
    assert.equal(r2.ok, true);
    assert.equal(listCalls().length, 2);
    assert.equal(listCalls()[1][1].commandType, 'PLAYMODE_CHANGE');
    assert.equal(listCalls()[1][1].displayList, '111,333');
    assert.deepEqual(listCalls()[1][1].randomList.split(',').slice().sort(), ['111', '333']);

    // 通过真实 queue 事件接线也会触发（A5：400ms 防抖后才上报）
    q.snap = { mode: 'sequence', items: [{ song: { id: 444, name: 'n3' } }] };
    q.emit('change', q.snap);
    await new Promise((res) => setTimeout(res, QUEUE_DEBOUNCE_MS + 100));
    assert.equal(listCalls().length, 3);
    assert.equal(listCalls()[2][1].displayList, '444');
  } finally { lt.dispose(); }
  // dispose 后队列事件不再触发上报（即使过了防抖窗口）
  q.snap = { mode: 'sequence', items: [{ song: { id: 555 } }] };
  q.emit('change', q.snap);
  await new Promise((res) => setTimeout(res, QUEUE_DEBOUNCE_MS + 100));
  assert.equal(listCalls().length, 3);
});

test('onQueueChange：无房间 / autoReport=false 时只更新基线不上报', async () => {
  const { cfg, config } = makeMutableConfig({ enabled: true, autoReport: true });
  const q = new EventEmitter();
  q.snap = { mode: 'sequence', items: [] };
  q.snapshot = () => q.snap;
  const netease = makeNetease();
  const { lt } = makeLt({ config, netease, queue: q });
  try {
    const snap = { mode: 'sequence', items: [{ song: { id: 111 } }] };
    assert.equal((await lt.onQueueChange(snap)).reason, 'no-room');
    lt.room = { roomId: 'RQ', role: 'host' }; lt.state = 'hosting';
    lt._syncQueueBaseline();
    cfg.autoReport = false;
    const r = await lt.onQueueChange(snap);
    assert.equal(r.reason, 'autoReport-off');
    assert.equal(netease.calls.filter((c) => c[0] === 'listentogether_sync_list_command').length, 0);
  } finally { lt.dispose(); }
});

// ---------- 账号切换 / 退出 / 删除前自动退房 ----------
function makeAccountsCtx(opts = {}) {
  const events = [];
  // 当前激活账号（默认 u1）：让 accounts.remove 能区分「删当前账号」与「删别的账号」（A2）
  let activeUserId = opts.activeUserId !== undefined ? opts.activeUserId : 'u1';
  const accounts = {
    find: (userId) => ({ userId, cookie: 'cookie-' + userId }),
    publicList: () => ({
      activeUserId,
      accounts: [{ userId: 'u1', cookie: 'cookie-u1' }, { userId: 'u2', cookie: 'cookie-u2' }],
    }),
    setActive: (userId) => { events.push('setActive:' + userId); activeUserId = userId; return { ok: true, account: { userId, nickname: 'n' } }; },
    logout: () => { events.push('logout'); activeUserId = null; return { ok: true }; },
    remove: (userId) => { events.push('remove:' + userId); return { ok: true, data: null }; },
  };
  const lt = {
    room: { roomId: 'R1' },
    state: 'hosting',
    snapshot: () => ({ connected: true, status: 'hosting', roomId: 'R1' }),
    leave: async () => { events.push('leave'); return { ok: true, ended: true }; },
  };
  const ctx = {
    accounts,
    listenTogether: lt,
    netease: { loginStatus: async () => ({ loggedIn: true, userId: 'u2', nickname: 'B', vipType: 0 }) },
    logger: { warn: (m) => events.push('warn:' + m) },
  };
  const reg = createRegistry(ctx);
  for (const def of accountsOps) {
    if (def && def.name && def.name.startsWith('accounts.')) reg.define(def);
  }
  return { ctx, events, accounts, lt, reg };
}

test('账号操作：switch / logout / remove 前若有活动一起听房间会先 leave', async () => {
  {
    const { events, reg } = makeAccountsCtx();
    const r = await reg.run('accounts.switch', { userId: 'u2' });
    assert.equal(r.ok, true);
    assert.deepEqual(events.slice(0, 2), ['leave', 'setActive:u2']);
  }
  {
    const { events, reg } = makeAccountsCtx();
    const r = await reg.run('accounts.logout', {});
    assert.equal(r.ok, true);
    assert.deepEqual(events, ['leave', 'logout']);
  }
  {
    // 删除的是当前激活账号 u2 → 先退房再删
    const { events, reg } = makeAccountsCtx({ activeUserId: 'u2' });
    const r = await reg.run('accounts.remove', { userId: 'u2' });
    assert.equal(r.ok, true);
    assert.deepEqual(events, ['leave', 'remove:u2']);
  }
});

test('A2：删除非当前激活账号不退房；删除当前激活账号才退房（含数字 / 字符串 userId 归一化）', async () => {
  {
    const { events, reg } = makeAccountsCtx({ activeUserId: 'u1' });
    const r = await reg.run('accounts.remove', { userId: 'u2' });
    assert.equal(r.ok, true);
    assert.deepEqual(events, ['remove:u2'], '删别的账号不应退出当前账号的一起听房间');
  }
  {
    const { events, reg } = makeAccountsCtx({ activeUserId: 10001 });
    const r = await reg.run('accounts.remove', { userId: '10001' });
    assert.equal(r.ok, true);
    assert.deepEqual(events, ['leave', 'remove:10001'], '数字型 activeUserId 与字符串入参应视为同一账号');
  }
});

test('账号操作：没有活动房间不退房；目标账号无效不先退房；leave 抛错不阻塞账号操作', async () => {
  {
    const { events, lt, reg } = makeAccountsCtx();
    lt.snapshot = () => ({ connected: false, status: 'idle' });
    const r = await reg.run('accounts.switch', { userId: 'u2' });
    assert.equal(r.ok, true);
    assert.deepEqual(events, ['setActive:u2']);
  }
  {
    const { events, accounts, reg } = makeAccountsCtx();
    accounts.find = () => null;
    const r = await reg.run('accounts.switch', { userId: 'nope' });
    assert.equal(r.ok, false);
    assert.deepEqual(events, [], '目标账号无效时不应先把当前房间退掉');
  }
  {
    const { events, lt, reg } = makeAccountsCtx();
    lt.leave = async () => { events.push('leave'); throw new Error('network down'); };
    const r = await reg.run('accounts.switch', { userId: 'u2' });
    assert.equal(r.ok, true, '退房失败不应阻塞切换账号');
    const iLeave = events.indexOf('leave');
    const iSet = events.indexOf('setActive:u2');
    assert.ok(iLeave >= 0 && iSet > iLeave, '应先尝试退房，再执行切换');
    assert.ok(events.some((e) => e.startsWith('warn:')), '退房失败应打 warn 日志');
  }
});

// ---------- A3：异步续跑的房间身份校验（恢复 / 轮询窗口内换房不误杀） ----------
test('A3：resumePersisted 等 room/check 期间 leave + create 换房 → 旧校验结果作废，不误杀新房间', async () => {
  for (const oldChk of [{ code: 200, data: { joinable: false, copywriting: '房间已结束' } }, { code: 301 }]) {
    const dir = makeTmpDir();
    const file = path.join(dir, 'listen-together.json');
    fs.writeFileSync(file, JSON.stringify({
      room: { roomId: 'OLD_R', inviterId: 'U1', creatorId: 'U1', role: 'host' }, state: 'hosting', lastSeq: 5,
    }));
    let releaseChk;
    const netease = makeNetease({
      listentogether_room_check: () => new Promise((res) => { releaseChk = res; }),
      listentogether_room_create: { code: 200, data: { roomInfo: { roomId: 'NEW_R', creatorId: '999' } } },
      listentogether_end: { code: 200, data: {} },
    });
    const { lt } = makeLt({ persist: true, dataDir: dir, netease });
    try {
      const p = lt.resumePersisted();                 // 卡在 room/check
      await lt.create({ force: true });               // 恢复窗口内用户退旧房 + 建新房
      assert.equal(lt.room.roomId, 'NEW_R');
      releaseChk(oldChk);
      const r = await p;
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'stale', '旧房间的恢复结果应判 stale');
      assert.equal(lt.state, 'hosting', '新房间不得被旧校验结果置为 expired');
      assert.equal(lt.room && lt.room.roomId, 'NEW_R');
      assert.equal(lt.snapshot().connected, true);
      assert.ok(lt.pollTimer && lt.hbTimer, '新房间定时器应保持运行');
    } finally { lt.dispose(); rmTmpDir(dir); }
  }
});

test('A3：resumePersisted 补心跳等待期间换房 → 旧心跳失败不算到新房间头上', async () => {
  const dir = makeTmpDir();
  const file = path.join(dir, 'listen-together.json');
  fs.writeFileSync(file, JSON.stringify({
    room: { roomId: 'OLD_H', inviterId: 'U1', creatorId: 'U1', role: 'host' }, state: 'hosting', lastSeq: 1,
  }));
  let releaseHb;
  const netease = makeNetease({
    listentogether_room_check: { code: 200, data: { joinable: true } },
    listentogether_heatbeat: () => new Promise((res, rej) => { releaseHb = { res, rej }; }),
    listentogether_room_create: { code: 200, data: { roomInfo: { roomId: 'NEW_H', creatorId: '999' } } },
    listentogether_end: { code: 200, data: {} },
  });
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 1000, song: { id: 777, name: 'cur', _platform: 'netease' } });
  const { lt } = makeLt({ persist: true, dataDir: dir, netease, preview });
  try {
    const p = lt.resumePersisted();
    await new Promise((res) => setTimeout(res, 20));   // 等 room/check 通过、进入补心跳等待
    assert.ok(releaseHb, '应已发出补心跳请求');
    await lt.create({ force: true });                 // 换房
    releaseHb.rej(new Error('network down'));         // 旧心跳失败
    const r = await p;
    assert.equal(r.reason, 'stale');
    assert.equal(lt.state, 'hosting');
    assert.equal(lt.room && lt.room.roomId, 'NEW_H');
    assert.equal(lt.hbFailures, 0, '旧房间的心跳失败不得计入新房间');
  } finally { lt.dispose(); rmTmpDir(dir); }
});

test('A3：旧轮询在等待期间换房 → 301 / 500 / playCommand 结果全部作废，不误杀也不驱动新房间', async () => {
  // 301：不得让新房间失效
  {
    let release;
    const netease = makeNetease({ listentogether_sync_playlist_get: () => new Promise((res) => { release = res; }) });
    const { lt } = makeLt({ netease });
    try {
      lt.room = { roomId: 'OLD', role: 'guest' }; lt.state = 'joined';
      const p = lt._poll();
      lt.room = { roomId: 'NEW', role: 'host' }; lt.state = 'hosting';
      release({ code: 301 });
      assert.equal(await p, false);
      assert.equal(lt.state, 'hosting', '旧轮询 301 不得让新房间失效');
      assert.equal(lt.room.roomId, 'NEW');
    } finally { lt.dispose(); }
  }
  // 500：不得计入新房间的连续失败次数
  {
    let release;
    const netease = makeNetease({ listentogether_sync_playlist_get: () => new Promise((res) => { release = res; }) });
    const { lt } = makeLt({ netease });
    try {
      lt.room = { roomId: 'OLD', role: 'guest' }; lt.state = 'joined';
      const p = lt._poll();
      lt.room = { roomId: 'NEW', role: 'host' }; lt.state = 'hosting';
      release({ code: 500 });
      assert.equal(await p, false);
      assert.equal(lt.failures, 0, '旧轮询失败不得计到新房间');
      assert.equal(lt.state, 'hosting');
      assert.equal(lt.lastError, '');
    } finally { lt.dispose(); }
  }
  // playCommand：不得驱动新房间的本机播放器，也不得写入新房间的 lastSeq
  {
    let release;
    const netease = makeNetease({ listentogether_sync_playlist_get: () => new Promise((res) => { release = res; }) });
    const preview = makePreview();
    preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: 222, name: 'cur', _platform: 'netease' } });
    const { lt } = makeLt({ netease, preview });
    try {
      lt.room = { roomId: 'OLD', role: 'host', creatorId: '999' }; lt.state = 'hosting';
      const p = lt._poll();
      lt.room = { roomId: 'NEW', role: 'host', creatorId: '999' }; lt.state = 'hosting';
      release({ code: 200, data: { playCommand: { commandType: 'GOTO', targetSongId: '555', serverSeq: 9, progress: 0, playStatus: 'PLAY', userId: 888 } } });
      assert.equal(await p, false);
      assert.equal(preview.calls.length, 0, '旧轮询里的指令不得驱动新房间播放器');
      assert.equal(lt.lastSeq, 0);
      assert.equal(lt.room.roomId, 'NEW');
    } finally { lt.dispose(); }
  }
  // 旧轮询 finally 不得清掉新轮询的 _polling 闸门
  {
    let releaseOld;
    let releaseNew;
    let n = 0;
    const netease = makeNetease({
      listentogether_sync_playlist_get: () => new Promise((res) => {
        n += 1;
        if (n === 1) releaseOld = res; else releaseNew = res;
      }),
    });
    const { lt } = makeLt({ netease });
    try {
      lt.room = { roomId: 'OLD', role: 'guest' }; lt.state = 'joined';
      const pOld = lt._poll();
      assert.equal(lt._polling, true);
      lt.room = { roomId: 'NEW', role: 'guest' }; lt.state = 'joined';
      lt._resetPollGate();          // leave / _enter 换房时会调用
      assert.equal(lt._polling, false);
      const pNew = lt._poll();
      assert.equal(lt._polling, true);
      releaseOld({ code: 200, data: {} });
      await pOld;
      assert.equal(lt._polling, true, '旧轮询结束不应清掉新轮询的 _polling');
      assert.equal(await lt._poll(), false, '新轮询进行中时不应重复发起');
      releaseNew({ code: 200, data: {} });
      await pNew;
      assert.equal(lt._polling, false);
    } finally { lt.dispose(); }
  }
});

// ---------- A4：账号切换后 _selfUserId 缓存失效 ----------
test('A4：leave / _enter 清空 _selfUserId 缓存，换账号后 reportList 使用新账号 userId', async () => {
  let curUid = '999';
  const netease = makeNetease({
    listentogether_room_create: { code: 200, data: { roomInfo: { roomId: 'ROOM1', creatorId: '999' } } },
    listentogether_end: { code: 200, data: {} },
  });
  netease.loginStatus = () => Promise.resolve({ loggedIn: true, userId: curUid });
  const { lt } = makeLt({ netease });
  try {
    await lt.create();
    assert.equal(lt._selfUserId, '999');
    await lt.leave();
    assert.equal(lt._selfUserId, '', 'leave 后旧账号 uid 缓存必须清空');
    curUid = '888';
    lt.room = { roomId: 'R2', role: 'host', creatorId: '888' }; lt.state = 'hosting';
    const r = await lt.reportList('REPLACE', { displayList: ['111'] });
    assert.equal(r.userId, '888', '换账号后 reportList 应使用新账号 userId');
    assert.equal(netease.calls.filter((c) => c[0] === 'listentogether_sync_list_command').pop()[1].userId, '888');

    // join 走 _enter：不得沿用旧账号缓存
    lt.room = null; lt.state = 'idle';
    curUid = '777';
    await lt.join({ roomId: 'RJ', inviterId: 'UJ' });
    assert.equal(lt._selfUserId, '', '_enter 应清空旧 uid 缓存');
    const r2 = await lt.reportList('REPLACE', { displayList: ['222'] });
    assert.equal(r2.userId, '777');
  } finally { lt.dispose(); }
});

// ---------- A5：列表上报 version 预占、防抖合并与串行 ----------
test('A5：reportList 发请求前同步预占 version，并发调用不重复且单调递增（失败也消耗版本）', async () => {
  const netease = makeNetease();
  const { lt } = makeLt({ netease });
  try {
    lt.room = { roomId: 'RV', role: 'host' }; lt.state = 'hosting';
    const [a, b, c] = await Promise.all([
      lt.reportList('REPLACE', { displayList: ['1'] }),
      lt.reportList('REPLACE', { displayList: ['2'] }),
      lt.reportList('REPLACE', { displayList: ['3'] }),
    ]);
    const sent = netease.calls.filter((x) => x[0] === 'listentogether_sync_list_command').map((x) => x[1].version);
    assert.equal(sent.length, 3);
    assert.equal(new Set(sent).size, 3, '同毫秒并发上报的 version 必须互不相同');
    assert.equal(new Set([a.version, b.version, c.version]).size, 3);
    assert.ok(sent[1] > sent[0] && sent[2] > sent[1], 'version 应单调递增');
  } finally { lt.dispose(); }

  const bad = makeNetease({ listentogether_sync_list_command: () => ({ code: 500 }) });
  const { lt: lt2 } = makeLt({ netease: bad });
  try {
    lt2.room = { roomId: 'RV', role: 'host' }; lt2.state = 'hosting';
    const f1 = await lt2.reportList('REPLACE', { displayList: ['1'] });
    const f2 = await lt2.reportList('REPLACE', { displayList: ['2'] });
    assert.equal(f1.ok, false);
    assert.equal(f2.ok, false);
    const vs = bad.calls.filter((x) => x[0] === 'listentogether_sync_list_command').map((x) => x[1].version);
    assert.ok(vs[1] > vs[0], '失败的请求同样消耗版本号，下一次 version 仍严格递增');
  } finally { lt2.dispose(); }
});

test('A5：onQueueChange 400ms 防抖合并连续变化（只报最终列表），上报串行执行', async () => {
  const q = new EventEmitter();
  q.snap = { mode: 'sequence', items: [] };
  q.snapshot = () => q.snap;
  let releaseFirst;
  let n = 0;
  const netease = makeNetease({
    listentogether_sync_list_command: () => {
      n += 1;
      if (n === 1) return new Promise((res) => { releaseFirst = () => res({ code: 200, data: {} }); });
      return { code: 200, data: {} };
    },
  });
  const { lt } = makeLt({ netease, queue: q });
  const listCalls = () => netease.calls.filter((c) => c[0] === 'listentogether_sync_list_command');
  try {
    lt.room = { roomId: 'RQ', role: 'host' }; lt.state = 'hosting';
    lt._syncQueueBaseline();   // 基线：[]
    const p1 = lt.onQueueChange({ mode: 'sequence', items: [{ song: { id: 111 } }] });
    const p2 = lt.onQueueChange({ mode: 'sequence', items: [{ song: { id: 222 } }] });
    const p3 = lt.onQueueChange({ mode: 'sequence', items: [{ song: { id: 333 } }] });
    await new Promise((res) => setTimeout(res, QUEUE_DEBOUNCE_MS - 120));
    assert.equal(listCalls().length, 0, '防抖窗口内不应上报');
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(listCalls().length, 1, '窗口内连续变化只上报一次');
    assert.equal(listCalls()[0][1].displayList, '333', '上报窗口内的最新列表');

    // 第一轮请求尚未返回：再来一次变化，第二轮必须等第一轮结束才开始（串行）
    const p4 = lt.onQueueChange({ mode: 'sequence', items: [{ song: { id: 444 } }] });
    await new Promise((res) => setTimeout(res, QUEUE_DEBOUNCE_MS + 100));
    assert.equal(listCalls().length, 1, '第一轮未结束时第二轮不得并发发出');
    releaseFirst();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    const r4 = await p4;
    assert.equal(r4.ok, true);
    assert.equal(listCalls().length, 2);
    assert.equal(listCalls()[1][1].displayList, '444');
    assert.ok(listCalls()[1][1].version > listCalls()[0][1].version, '串行上报 version 递增');
  } finally { lt.dispose(); }
});

// ---------- B1：没有网易云歌曲时跳过心跳 ----------
test('B1：没有网易云歌曲在播时跳过心跳（不发请求、不计失败、只记一次 debug），恢复播放后正常发送', async () => {
  const netease = makeNetease({ listentogether_heatbeat: { code: 200, data: {} } });
  const preview = makePreview();   // 默认 active:false
  const { lt, logger } = makeLt({ netease, preview });
  const hbCalls = () => netease.calls.filter((c) => c[0] === 'listentogether_heatbeat');
  try {
    lt.room = { roomId: 'RH', role: 'guest' }; lt.state = 'joined';
    const r1 = await lt.heartbeat();
    assert.equal(r1.ok, true);
    assert.equal(r1.skipped, true);
    assert.equal(r1.reason, 'no-song');
    assert.equal(hbCalls().length, 0, '空 songId 不应发心跳请求');
    assert.equal(lt.hbFailures, 0, '跳过心跳不计入连续失败');
    assert.equal(lt.state, 'joined');
    await lt.heartbeat();
    assert.equal(hbCalls().length, 0);
    assert.equal(logger.debugs.filter((m) => /跳过心跳/.test(m)).length, 1, '重复跳过只记一次 debug，不刷屏');

    // 播的是汽水歌（id 非空但不是网易云）：同样跳过
    preview.status = () => ({ active: true, playing: true, positionMs: 100, song: { id: '123456', name: 'q', _platform: 'qishui' } });
    const r2 = await lt.heartbeat();
    assert.equal(r2.reason, 'no-song');
    assert.equal(hbCalls().length, 0);

    // 恢复播放网易云歌曲：心跳恢复发送，载荷正常
    preview.status = () => ({ active: true, playing: true, positionMs: 500, song: { id: '777', name: 'n', _platform: 'netease' } });
    const r3 = await lt.heartbeat();
    assert.equal(r3.ok, true);
    assert.equal(r3.skipped, undefined);
    assert.equal(hbCalls().length, 1);
    assert.equal(hbCalls()[0][1].songId, '777');
    assert.equal(hbCalls()[0][1].progress, 500);
    assert.equal(hbCalls()[0][1].playStatus, 'PLAY');
  } finally { lt.dispose(); }
});

test('B1：resumePersisted 在没有网易云歌曲时跳过补心跳（不发请求）但仍恢复房间与定时器', async () => {
  const dir = makeTmpDir();
  const file = path.join(dir, 'listen-together.json');
  fs.writeFileSync(file, JSON.stringify({
    room: { roomId: 'RIDLE', inviterId: 'U1', creatorId: 'U1', role: 'host' }, state: 'hosting', lastSeq: 1,
  }));
  const netease = makeNetease({ listentogether_room_check: { code: 200, data: { joinable: true } } });
  const preview = makePreview();   // 没有网易云歌曲在播
  const { lt, logger } = makeLt({ persist: true, dataDir: dir, netease, preview });
  try {
    const r = await lt.resumePersisted();
    assert.equal(r.ok, true);
    assert.equal(r.restored, true);
    assert.equal(r.heartbeatSkipped, true);
    assert.equal(r.heartbeatSkipReason, 'no-song');
    assert.equal(netease.calls.filter((c) => c[0] === 'listentogether_heatbeat').length, 0, '补心跳同样遵守空 songId 跳过规则');
    assert.equal(lt.hbFailures, 0);
    assert.equal(lt.state, 'hosting');
    assert.ok(lt.pollTimer && lt.hbTimer, '仍应启动轮询与心跳定时器');
    assert.equal(logger.debugs.filter((m) => /跳过心跳/.test(m)).length, 1);
  } finally { lt.dispose(); rmTmpDir(dir); }
});

test('B1：有网易云歌曲时真实心跳失败（500 / 301）仍按连续 3 次判定失效', async () => {
  for (const failBody of [{ code: 500 }, { code: 301 }]) {
    const netease = makeNetease({ listentogether_heatbeat: () => failBody });
    const preview = makePreview();
    preview.status = () => ({ active: true, playing: true, positionMs: 1000, song: { id: 111, name: 'x', _platform: 'netease' } });
    const { lt } = makeLt({ netease, preview });
    try {
      lt.room = { roomId: 'RF', role: 'guest' }; lt.state = 'joined';
      for (let i = 0; i < MAX_HB_FAILURES; i++) {
        try { await lt.heartbeat(); } catch (e) { lt._onHeartbeatFail(e, lt.room); }
      }
      assert.equal(lt.state, 'expired', `code=${failBody.code} 连续 3 次应判定失效`);
      assert.equal(lt.hbFailures, MAX_HB_FAILURES);
      assert.match(lt.snapshot().lastHeartbeatError, /心跳失败/);
    } finally { lt.dispose(); }
  }
});

// ---------- 附带改进：lastHeartbeatError 独立字段 ----------
test('附带改进：lastHeartbeatError 独立记录心跳失败，轮询成功不清除，心跳成功才清除', async () => {
  let hbOk = false;
  const netease = makeNetease({
    listentogether_heatbeat: () => (hbOk ? { code: 200, data: {} } : { code: 500, msg: 'boom' }),
    listentogether_sync_playlist_get: { code: 200, data: {} },
  });
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 1000, song: { id: 111, name: 'x', _platform: 'netease' } });
  const { lt } = makeLt({ netease, preview });
  try {
    lt.room = { roomId: 'RE', role: 'guest' }; lt.state = 'joined';
    try { await lt.heartbeat(); } catch (e) { lt._onHeartbeatFail(e, lt.room); }
    assert.match(lt.snapshot().lastHeartbeatError, /心跳失败/);
    assert.match(lt.snapshot().lastError, /心跳失败/);

    // 轮询成功：lastError 被清掉，但 lastHeartbeatError 仍保留
    await lt._poll();
    assert.equal(lt.snapshot().lastError, '');
    assert.match(lt.snapshot().lastHeartbeatError, /心跳失败/, '轮询成功不得抹掉心跳失败痕迹');

    // 心跳成功后才清掉
    hbOk = true;
    await lt.heartbeat();
    assert.equal(lt.snapshot().lastHeartbeatError, '');
  } finally { lt.dispose(); }
});

// ---------- B2：自回显过滤 + 指纹落盘 ----------
test('B2：serverSeq:0 且 userId=自己 → 不跟随（房主 / 访客、数字与字符串 userId 归一化）', async () => {
  const makeActivePreview = () => {
    const preview = makePreview();
    preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: 222, name: 'cur', _platform: 'netease' } });
    return preview;
  };
  const echo = { commandType: 'PLAY', targetSongId: '555', serverSeq: 0, clientSeq: 0, userId: 999, progress: 0, playStatus: 'PLAY' };

  // 房主：_selfUserId 已缓存
  {
    const preview = makeActivePreview();
    const { lt, logger } = makeLt({ preview });
    try {
      lt.room = { roomId: 'RB1', role: 'host', creatorId: '999', inviterId: '999' }; lt.state = 'hosting';
      lt._selfUserId = '999';
      assert.equal(await lt._applyRemote(echo), false);
      assert.equal(preview.calls.filter((c) => c[0] === 'play').length, 0, '回显指令不得切歌');
      assert.equal(lt.lastSeq, 0);
      assert.equal(lt._lastAppliedSig, '', '被过滤的回显不写入去重指纹');
      assert.ok(logger.debugs.some((m) => /忽略服务端回显/.test(m)), '应记 debug 日志');
    } finally { lt.dispose(); }
  }
  // 房主：_selfUserId 为空 → 回退用 room.creatorId
  {
    const preview = makeActivePreview();
    const { lt } = makeLt({ preview });
    try {
      lt.room = { roomId: 'RB1b', role: 'host', creatorId: '999', inviterId: '999' }; lt.state = 'hosting';
      lt._selfUserId = '';
      assert.equal(await lt._applyRemote(echo), false);
      assert.equal(preview.calls.filter((c) => c[0] === 'play').length, 0);
    } finally { lt.dispose(); }
  }
  // 访客：_selfUserId 已缓存
  {
    const preview = makeActivePreview();
    const { lt } = makeLt({ preview });
    try {
      lt.room = { roomId: 'RB2', role: 'guest', creatorId: '888', inviterId: '888' }; lt.state = 'joined';
      lt._selfUserId = '999';
      assert.equal(await lt._applyRemote(echo), false);
      assert.equal(preview.calls.filter((c) => c[0] === 'play').length, 0);
    } finally { lt.dispose(); }
  }
  // 访客：_selfUserId 为空 → 不能用 room.creatorId（那是房主的 uid），应查 loginStatus 拿自己 uid
  {
    const preview = makeActivePreview();
    const netease = makeNetease();
    netease.loginStatus = () => Promise.resolve({ loggedIn: true, userId: '999' });
    const { lt } = makeLt({ preview, netease });
    try {
      lt.room = { roomId: 'RB2b', role: 'guest', creatorId: '888', inviterId: '888' }; lt.state = 'joined';
      lt._selfUserId = '';
      assert.equal(await lt._applyRemote(echo), false);
      assert.equal(lt._selfUserId, '999');
      assert.equal(preview.calls.filter((c) => c[0] === 'play').length, 0);
    } finally { lt.dispose(); }
  }
});

test('B2：serverSeq:0 且 userId=对方 → 正常跟随；同内容后续仍按指纹去重（不误杀真实远端指令）', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: 222, name: 'cur', _platform: 'netease' } });
  const { lt } = makeLt({ preview });
  try {
    lt.room = { roomId: 'RB3', role: 'guest', creatorId: '888', inviterId: '888' }; lt.state = 'joined';
    lt._selfUserId = '999';
    const cmd = { commandType: 'GOTO', targetSongId: '555', serverSeq: 0, clientSeq: 0, userId: 888, progress: 0, playStatus: 'PLAY' };
    assert.equal(await lt._applyRemote(cmd), true, '对方的指令不能被自回显过滤误杀');
    assert.equal(preview.calls.filter((c) => c[0] === 'play').length, 1);
    assert.equal(await lt._applyRemote({ ...cmd, clientSeq: 1 }), false, '同内容无 serverSeq 指令仍按指纹去重');
    assert.equal(preview.calls.filter((c) => c[0] === 'play').length, 1);
  } finally { lt.dispose(); }
});

test('B2：重启后从落盘恢复 lastAppliedSig，重发的无 serverSeq 指令不再触发播放（其余指令不受影响）', async () => {
  const dir = makeTmpDir();
  const file = path.join(dir, 'listen-together.json');
  const cmd = { commandType: 'GOTO', targetSongId: '555', serverSeq: 0, clientSeq: 0, userId: 888, progress: 0, playStatus: 'PLAY' };
  const makeActivePreview = () => {
    const preview = makePreview();
    preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: 222, name: 'cur', _platform: 'netease' } });
    return preview;
  };
  try {
    // 第一次运行：应用对方指令，指纹随房间落盘
    {
      const preview = makeActivePreview();
      const { lt } = makeLt({ preview, persist: true, dataDir: dir });
      try {
        lt.room = { roomId: 'RB4', inviterId: '888', creatorId: '888', role: 'guest' }; lt.state = 'joined';
        lt._selfUserId = '999';
        assert.equal(await lt._applyRemote(cmd), true);
        assert.equal(preview.calls.filter((c) => c[0] === 'play').length, 1);
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        assert.equal(saved.lastAppliedSig, 'GOTO|555|0|PLAY', '指纹应随房间落盘');
      } finally { lt.dispose(); }
    }
    // 第二次运行（重启）：加载落盘指纹，服务端重发同内容指令 → 被指纹挡住
    {
      const preview = makeActivePreview();
      const { lt } = makeLt({ preview, persist: true, dataDir: dir });
      try {
        assert.equal(lt.room && lt.room.roomId, 'RB4');
        assert.equal(lt._lastAppliedSig, 'GOTO|555|0|PLAY', '重启后应恢复 lastAppliedSig');
        lt._selfUserId = '999';
        assert.equal(await lt._applyRemote({ ...cmd, clientSeq: 5 }), false, '重启后重发的同内容指令不应再次驱动播放');
        assert.equal(preview.calls.length, 0);
        // 不同内容的新指令照常应用
        assert.equal(await lt._applyRemote({ ...cmd, targetSongId: '666' }), true);
        assert.equal(preview.calls.filter((c) => c[0] === 'play').length, 1);
      } finally { lt.dispose(); }
    }
  } finally { rmTmpDir(dir); }
});

// ---------- PROGRESS 周期上报（假时钟：node:test mock.timers，不产生真实等待） ----------
function makePlayingPreview(init = {}) {
  const pv = makePreview();
  const st = {
    active: true,
    song: { id: '10001', name: '一起听测试曲', artist: '测试歌手', _platform: 'netease' },
    playing: true,
    positionMs: 1000,
    durationMs: 200000,
    ...init,
  };
  pv._st = st;
  pv.status = () => ({ ...st, song: { ...st.song } });
  pv.setState = (patch = {}) => {
    Object.assign(st, patch);
    if (patch.song) st.song = { ...st.song, ...patch.song };
    pv.emit('state', pv.status());
  };
  return pv;
}

const flushMicro = () => new Promise((r) => setImmediate(r));

async function withFakeClock(fn) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try { await fn(); } finally { mock.timers.reset(); }
}

function makeProgressNetease(handlers = {}) {
  return makeNetease({
    listentogether_room_create: { code: 200, data: { roomInfo: { roomId: 'RP1', creatorId: '999' } } },
    ...handlers,
  });
}

function progressCalls(netease) {
  return netease.calls.filter((c) => c[0] === 'listentogether_play_command' && c[1] && c[1].commandType === 'PROGRESS');
}

test('PROGRESS：按 progressMs 周期发送（默认 5000），payload 带房间/歌曲/当前进度/PLAY', async () => {
  await withFakeClock(async () => {
    const netease = makeProgressNetease();
    const preview = makePlayingPreview();
    const { lt } = makeLt({ preview, netease, config: makeConfig({ progressMs: PROGRESS_DEFAULT_MS, pollMs: 60000, heartbeatMs: 60000 }) });
    try {
      await lt.create();
      netease.calls.length = 0;
      assert.equal(lt.snapshot().progressMs, 5000);
      mock.timers.tick(4999);
      await flushMicro();
      assert.equal(progressCalls(netease).length, 0, '未到间隔不发');
      mock.timers.tick(1);
      await flushMicro();
      let pc = progressCalls(netease);
      assert.equal(pc.length, 1);
      assert.equal(pc[0][1].roomId, lt.room.roomId);
      assert.equal(pc[0][1].targetSongId, '10001');
      assert.equal(pc[0][1].progress, 1000);
      assert.equal(pc[0][1].playStatus, 'PLAY');
      assert.equal(pc[0][1].formerSongId, '');
      assert.equal(typeof pc[0][1].clientSeq, 'number');
      assert.ok(lt.lastProgressAt > 0);
      assert.equal(lt.snapshot().lastProgressAt, lt.lastProgressAt);
      // 下一周期：进度取最新值，clientSeq 递增
      preview._st.positionMs = 16000;
      mock.timers.tick(5000);
      await flushMicro();
      pc = progressCalls(netease);
      assert.equal(pc.length, 2);
      assert.equal(pc[1][1].progress, 16000);
      assert.ok(pc[1][1].clientSeq > pc[0][1].clientSeq);
    } finally { lt.dispose(); }
  });
});

test('PROGRESS：progressMs 归一化（缺省 5000 / 0 关闭 / 正数夹到 5000~120000）', () => {
  const cases = [
    [undefined, 5000], [15000, 15000], [0, 0], ['0', 0], [100, PROGRESS_MIN_MS],
    [4999, PROGRESS_MIN_MS], [5000, 5000], [999999, PROGRESS_MAX_MS],
    ['abc', 5000], [-5, PROGRESS_MIN_MS], ['20000', 20000], [null, 5000], ['', 5000],
  ];
  for (const [raw, want] of cases) {
    const over = raw === undefined ? {} : { progressMs: raw };
    const { lt } = makeLt({ config: makeConfig(over) });
    try {
      assert.equal(lt._progressMs(), want, `progressMs=${String(raw)}`);
      assert.equal(lt.snapshot().progressMs, want);
    } finally { lt.dispose(); }
  }
});

test('PROGRESS：config set 归一化 progressMs（0 保留关闭，正数夹边，非法/空值丢弃）', () => {
  assert.deepEqual(normalizeListenTogetherPatch({ progressMs: 0 }), { progressMs: 0 });
  assert.deepEqual(normalizeListenTogetherPatch({ progressMs: '0' }), { progressMs: 0 });
  assert.deepEqual(normalizeListenTogetherPatch({ progressMs: 100 }), { progressMs: 5000 });
  assert.deepEqual(normalizeListenTogetherPatch({ progressMs: 4999 }), { progressMs: 5000 });
  assert.deepEqual(normalizeListenTogetherPatch({ progressMs: 999999 }), { progressMs: 120000 });
  assert.deepEqual(normalizeListenTogetherPatch({ progressMs: 15000 }), { progressMs: 15000 });
  assert.deepEqual(normalizeListenTogetherPatch({ progressMs: -5 }), { progressMs: 5000 });
  assert.deepEqual(normalizeListenTogetherPatch({ progressMs: 'abc' }), {});
  assert.deepEqual(normalizeListenTogetherPatch({ progressMs: null }), {});
  assert.deepEqual(normalizeListenTogetherPatch({ progressMs: '' }), {});
});

test('config set 归一化：listenTogether 布尔字段语义一致（字符串 false/0/no/off → false；非法值忽略）', () => {
  assert.deepEqual(
    normalizeListenTogetherPatch({ enabled: 'false', im: 'false', multi: '0' }),
    { enabled: false, im: false, multi: false },
  );
  assert.deepEqual(
    normalizeListenTogetherPatch({ enabled: ' TRUE ', im: 'yes', multi: 'on', compensateProgress: '1' }),
    { enabled: true, im: true, multi: true, compensateProgress: true },
  );
  assert.deepEqual(
    normalizeListenTogetherPatch({ enabled: 0, im: 1, autoReport: 0 }),
    { enabled: false, im: true, autoReport: false },
  );
  assert.deepEqual(
    normalizeListenTogetherPatch({ autoReport: 'off', persistRoom: 'no', compensateProgress: '' }),
    { autoReport: false, persistRoom: false, compensateProgress: false },
  );
  // 非法值 / null / NaN / 对象直接忽略，不写入也不当成 true
  assert.deepEqual(normalizeListenTogetherPatch({ enabled: 'maybe', im: null, multi: {}, autoReport: NaN }), {});
  assert.deepEqual(normalizeListenTogetherPatch({}), {});
  assert.deepEqual(normalizeListenTogetherPatch(null), {});
  // 合法布尔原样保留（含 im:false / im:0 → false）
  assert.deepEqual(
    normalizeListenTogetherPatch({ enabled: true, im: false, multi: true }),
    { enabled: true, im: false, multi: true },
  );
  assert.deepEqual(normalizeListenTogetherPatch({ im: 0 }), { im: false });
});

test('PROGRESS：条件不满足不发（autoReport 关闭 / 暂停 / 非网易云歌曲 / 跟随窗口 / 运行期关闭 / progressMs=0）', async () => {
  await withFakeClock(async () => {
    // autoReport=false：根本不排表
    {
      const netease = makeProgressNetease();
      const { lt } = makeLt({ preview: makePlayingPreview(), netease, config: makeConfig({ progressMs: 15000, autoReport: false }) });
      try {
        await lt.create(); netease.calls.length = 0;
        assert.equal(lt.progressTimer, null);
        mock.timers.tick(60000); await flushMicro();
        assert.equal(progressCalls(netease).length, 0);
      } finally { lt.dispose(); }
    }
    // 暂停：到点自检不满足 → 停表不发
    {
      const netease = makeProgressNetease();
      const { lt } = makeLt({ preview: makePlayingPreview({ playing: false }), netease, config: makeConfig({ progressMs: 15000 }) });
      try {
        await lt.create(); netease.calls.length = 0;
        mock.timers.tick(15000); await flushMicro();
        assert.equal(progressCalls(netease).length, 0);
        assert.equal(lt.progressTimer, null, '暂停时不满足条件应停表');
        mock.timers.tick(60000); await flushMicro();
        assert.equal(progressCalls(netease).length, 0);
      } finally { lt.dispose(); }
    }
    // 非网易云歌曲（B 站）：songId 为空 → 不发
    {
      const netease = makeProgressNetease();
      const preview = makePlayingPreview({ song: { id: 'BV1xx411c7mD', name: 'b站视频', _platform: 'bilibili' } });
      const { lt } = makeLt({ preview, netease, config: makeConfig({ progressMs: 15000 }) });
      try {
        await lt.create(); netease.calls.length = 0;
        mock.timers.tick(15000); await flushMicro();
        assert.equal(progressCalls(netease).length, 0);
        assert.equal(lt.progressTimer, null);
      } finally { lt.dispose(); }
    }
    // 跟随窗口（suppressUntil）内不发；窗口结束后补发
    {
      const netease = makeProgressNetease();
      const { lt } = makeLt({ preview: makePlayingPreview(), netease, config: makeConfig({ progressMs: 15000, pollMs: 60000, heartbeatMs: 60000 }) });
      try {
        const t0 = Date.now();
        await lt.create(); netease.calls.length = 0;
        lt.suppressUntil = Date.now() + 20000;
        mock.timers.tick(15000); await flushMicro();
        assert.equal(progressCalls(netease).length, 0, '跟随窗口内不发');
        mock.timers.tick(4999); await flushMicro();
        assert.equal(progressCalls(netease).length, 0);
        mock.timers.tick(1); await flushMicro();
        assert.equal(progressCalls(netease).length, 1, '跟随窗口结束后补发');
        assert.equal(lt.lastProgressAt, t0 + 20000);
      } finally { lt.dispose(); }
    }
    // 运行期关掉 enabled：停表且不发
    {
      const netease = makeProgressNetease();
      const mc = makeMutableConfig({ progressMs: 15000, pollMs: 60000, heartbeatMs: 60000 });
      const { lt } = makeLt({ preview: makePlayingPreview(), netease, config: mc.config });
      try {
        await lt.create(); netease.calls.length = 0;
        mc.cfg.enabled = false;
        mock.timers.tick(15000); await flushMicro();
        assert.equal(progressCalls(netease).length, 0);
        assert.equal(lt.progressTimer, null);
        mock.timers.tick(45000); await flushMicro();
        assert.equal(progressCalls(netease).length, 0);
        assert.equal(lt.pollTimer, null);
      } finally { lt.dispose(); }
    }
    // progressMs=0：关闭，不排表
    {
      const netease = makeProgressNetease();
      const { lt } = makeLt({ preview: makePlayingPreview(), netease, config: makeConfig({ progressMs: 0 }) });
      try {
        await lt.create(); netease.calls.length = 0;
        assert.equal(lt.progressTimer, null);
        mock.timers.tick(120000); await flushMicro();
        assert.equal(progressCalls(netease).length, 0);
      } finally { lt.dispose(); }
    }
  });
});

test('PROGRESS：切歌 / 暂停 / SEEK / 离房 重置计时（从事件时刻重新按 progressMs 计）', async () => {
  await withFakeClock(async () => {
    const netease = makeProgressNetease();
    const preview = makePlayingPreview();
    const { lt } = makeLt({ preview, netease, config: makeConfig({ progressMs: 15000, pollMs: 60000, heartbeatMs: 60000 }) });
    try {
      await lt.create();
      netease.calls.length = 0;
      // 切歌
      mock.timers.tick(10000);
      await flushMicro();
      assert.equal(progressCalls(netease).length, 0);
      preview.setState({ song: { id: '20002' }, positionMs: 0 });
      await flushMicro();
      assert.ok(netease.calls.some((c) => c[0] === 'listentogether_play_command' && c[1].commandType === 'GOTO'));
      mock.timers.tick(14999);
      await flushMicro();
      assert.equal(progressCalls(netease).length, 0, '切歌后重新计时：14999ms 还不该发');
      mock.timers.tick(1);
      await flushMicro();
      let pc = progressCalls(netease);
      assert.equal(pc.length, 1);
      assert.equal(pc[0][1].targetSongId, '20002');
      // 暂停：清表，等多久都不发
      preview.setState({ playing: false, positionMs: 15000 });
      await flushMicro();
      assert.equal(lt.progressTimer, null);
      assert.ok(netease.calls.some((c) => c[0] === 'listentogether_play_command' && c[1].commandType === 'PAUSE'));
      mock.timers.tick(40000);
      await flushMicro();
      assert.equal(progressCalls(netease).length, 1, '暂停期间不发 PROGRESS');
      // 续播：重新计时
      preview.setState({ playing: true, positionMs: 15000 });
      await flushMicro();
      mock.timers.tick(14999);
      await flushMicro();
      assert.equal(progressCalls(netease).length, 1, '续播后重新计时');
      mock.timers.tick(1);
      await flushMicro();
      pc = progressCalls(netease);
      assert.equal(pc.length, 2);
      assert.equal(pc[1][1].progress, 15000);
      // SEEK：重置计时
      mock.timers.tick(5000);
      await flushMicro();
      preview.setState({ positionMs: 90000 });
      await flushMicro();
      assert.ok(netease.calls.some((c) => c[0] === 'listentogether_play_command' && c[1].commandType === 'SEEK'));
      const beforeSeek = progressCalls(netease).length;
      mock.timers.tick(14999);
      await flushMicro();
      assert.equal(progressCalls(netease).length, beforeSeek, 'SEEK 后重新计时');
      mock.timers.tick(1);
      await flushMicro();
      pc = progressCalls(netease);
      assert.equal(pc.length, beforeSeek + 1);
      assert.equal(pc[pc.length - 1][1].progress, 90000);
      // 离房：清表不再发
      mock.timers.tick(10000);
      await flushMicro();
      await lt.leave();
      await flushMicro();
      assert.equal(lt.progressTimer, null);
      const beforeLeave = progressCalls(netease).length;
      mock.timers.tick(60000);
      await flushMicro();
      assert.equal(progressCalls(netease).length, beforeLeave, '离房后不再发 PROGRESS');
    } finally { lt.dispose(); }
  });
});

test('PROGRESS：失败只记 warn、不累加 failures/hbFailures、不写 lastError，下一周期照常尝试', async () => {
  await withFakeClock(async () => {
    let mode = 'code';
    const netease = makeProgressNetease({
      listentogether_play_command: () => {
        if (mode === 'throw') throw new Error('网络抖动');
        if (mode === 'code') return { code: 500, msg: '上游错误' };
        return { code: 200, data: {} };
      },
    });
    const preview = makePlayingPreview();
    const { lt, logger } = makeLt({ preview, netease, config: makeConfig({ progressMs: 15000, pollMs: 60000, heartbeatMs: 60000 }) });
    try {
      await lt.create();
      // 业务码失败
      mock.timers.tick(15000);
      await flushMicro();
      assert.equal(progressCalls(netease).length, 1);
      assert.equal(lt.failures, 0);
      assert.equal(lt.hbFailures, 0);
      assert.equal(lt.lastError, '');
      assert.equal(lt.state, 'hosting');
      assert.ok(logger.logs.some((l) => /上报 PROGRESS 失败/.test(l)), '应记 warn');
      assert.equal(lt.lastProgressAt, 0);
      // 抛错失败：仍不计数，且下一周期照常排表
      mode = 'throw';
      mock.timers.tick(15000);
      await flushMicro();
      assert.equal(progressCalls(netease).length, 2);
      assert.equal(lt.failures, 0);
      assert.equal(lt.hbFailures, 0);
      assert.equal(lt.lastError, '');
      assert.equal(lt.state, 'hosting');
      assert.ok(logger.logs.some((l) => /网络抖动/.test(l)));
      assert.ok(lt.progressTimer, '失败后仍应排下一次');
      // 恢复后照常成功
      mode = 'ok';
      mock.timers.tick(15000);
      await flushMicro();
      assert.equal(progressCalls(netease).length, 3);
      assert.ok(lt.lastProgressAt > 0);
      assert.equal(lt.failures, 0);
      assert.equal(lt.hbFailures, 0);
    } finally { lt.dispose(); }
  });
});

// ---------- 进房初始列表 / 本地播放推送（todo #5） ----------
test('create：进房主动上报 REPLACE 初始列表（队列 id），对端轮询才看得到指令', async () => {
  const q = new EventEmitter();
  q.snap = { mode: 'sequence', items: [{ song: { id: 111 } }, { song: { id: 222 } }] };
  q.snapshot = () => q.snap;
  const netease = makeNetease({
    listentogether_room_create: { code: 200, data: { roomInfo: { roomId: 'RINIT', creatorId: '999' } } },
  });
  const { lt } = makeLt({ netease, queue: q });
  try {
    await lt.create();
    await new Promise((r) => setTimeout(r, 10));
    const list = netease.calls.filter((c) => c[0] === 'listentogether_sync_list_command');
    assert.equal(list.length, 1, '进房应主动补一次初始列表');
    assert.equal(list[0][1].commandType, 'REPLACE');
    assert.equal(list[0][1].displayList, '111,222');
    assert.equal(lt.snapshot().initialListReported, true);
  } finally { lt.dispose(); }
});

test('初始列表：队列为空时拿当前网易云歌曲兜底；无歌跳过，首次播放再补报', async () => {
  const preview = makePreview();
  let cur = { active: false };
  preview.status = () => cur;
  const netease = makeNetease({
    listentogether_room_create: { code: 200, data: { roomInfo: { roomId: 'RINIT2', creatorId: '999' } } },
  });
  const { lt } = makeLt({ netease, preview });
  try {
    await lt.create();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(netease.calls.filter((c) => c[0] === 'listentogether_sync_list_command').length, 0, '没歌时不应发空列表');
    cur = { active: true, playing: true, positionMs: 0, song: { id: 777, name: 'cur', _platform: 'netease' } };
    lt._onPreviewState(cur);
    await new Promise((r) => setTimeout(r, 10));
    const list = netease.calls.filter((c) => c[0] === 'listentogether_sync_list_command');
    assert.equal(list.length, 1, '首次出现本地网易云歌曲时应补报');
    assert.equal(list[0][1].displayList, '777');
  } finally { lt.dispose(); }
});

test('pushLocalPlayback：强制 REPLACE + GOTO（带进度/播放态），autoReport 关闭也能手动推', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 3400, song: { id: 888, name: 'push', _platform: 'netease' } });
  const { cfg, config } = makeMutableConfig({ autoReport: false });
  const netease = makeNetease();
  const { lt } = makeLt({ netease, preview, config });
  try {
    lt.room = { roomId: 'RPUSH', role: 'host' }; lt.state = 'hosting';
    lt._syncLastLocal();
    const r = await lt.pushLocalPlayback();
    assert.equal(r.ok, true, r.error || '');
    assert.equal(r.data.songId, '888');
    assert.equal(r.data.progress, 3400);
    assert.equal(r.data.playStatus, 'PLAY');
    const list = netease.calls.filter((c) => c[0] === 'listentogether_sync_list_command');
    const play = netease.calls.filter((c) => c[0] === 'listentogether_play_command');
    assert.equal(list.length, 1, 'autoReport=false 时手动推送仍应强制补报列表');
    assert.equal(list[0][1].displayList, '888');
    assert.equal(play.length, 1);
    assert.equal(play[0][1].commandType, 'GOTO');
    assert.equal(play[0][1].targetSongId, '888');
    assert.equal(play[0][1].progress, 3400);
    assert.equal(lt.snapshot().lastPushSongId, '888');
  } finally { lt.dispose(); }
});

test('pushLocalPlayback：无房间 / 多人房 / 非网易云歌曲各自给出明确错误码', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: 'bili:1', name: 'b' } });
  const { cfg, config } = makeMutableConfig({ enabled: true, autoReport: true });
  const { lt } = makeLt({ preview, config });
  try {
    assert.equal((await lt.pushLocalPlayback()).code, 'ELT_NO_ROOM');
    lt.room = { roomId: 'RM', kind: 'multi', role: 'host' }; lt.state = 'hosting';
    assert.equal((await lt.pushLocalPlayback()).code, 'ELT_MULTI_UNSUPPORTED');
    lt.room = { roomId: 'RF', role: 'host' }; lt.state = 'hosting';
    assert.equal((await lt.pushLocalPlayback()).code, 'ELT_NOT_NETEASE');
    // enabled=false 时即使有合法网易云歌曲也拒绝（房间闸门之后、上报之前）
    preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: '123', name: 'a' } });
    cfg.enabled = false;
    assert.equal((await lt.pushLocalPlayback()).code, 'ELT_DISABLED');
  } finally { lt.dispose(); }
});

test('resumePersisted：恢复双人房后补报初始列表', async () => {
  const dir = makeTmpDir();
  const file = path.join(dir, 'listen-together.json');
  fs.writeFileSync(file, JSON.stringify({
    room: { roomId: 'RRESUME', inviterId: 'U1', creatorId: 'U1', role: 'host' }, state: 'hosting', lastSeq: 1,
  }));
  const q = new EventEmitter();
  q.snap = { mode: 'sequence', items: [{ song: { id: 999 } }] };
  q.snapshot = () => q.snap;
  const netease = makeNetease({ listentogether_room_check: { code: 200, data: { joinable: true } } });
  const { lt } = makeLt({ persist: true, dataDir: dir, netease, queue: q });
  try {
    const r = await lt.resumePersisted();
    assert.equal(r.ok, true);
    await new Promise((res) => setTimeout(res, 10));
    const list = netease.calls.filter((c) => c[0] === 'listentogether_sync_list_command');
    assert.equal(list.length, 1);
    assert.equal(list[0][1].displayList, '999');
  } finally { lt.dispose(); rmTmpDir(dir); }
});

// ---------- 房间列表锚点 / 业务拒绝 / 新成员补推（docs/listen-together.md §13.1） ----------
function makeRawNetease(handlers = {}) {
  const netease = makeNetease(handlers);
  netease.rawCalls = [];
  netease.callRaw = (uri, data, opts) => {
    netease.rawCalls.push({ uri, data, opts });
    const h = handlers.callRaw;
    if (typeof h === 'function') return Promise.resolve(h(uri, data, opts));
    return Promise.resolve({ code: 200, data: { result: true } });
  };
  return netease;
}

function makeQueue(mode, ids) {
  const q = new EventEmitter();
  q.snap = { mode, items: ids.map((id) => ({ song: { id, name: 'S' + id, _platform: 'netease' } })) };
  q.snapshot = () => q.snap;
  return q;
}

test('reportList（raw eapi）：playlistParam 带 playMode / 锚点 / 多方 version，当前曲转到首位', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 1000, song: { id: '21563094', name: 'Umbrella', _platform: 'netease' } });
  const q = makeQueue('shuffle', [3460803535, 29561031, 21563094]);
  const netease = makeRawNetease();
  const { lt } = makeLt({ preview, netease, queue: q });
  try {
    lt.room = { roomId: 'RAW1', role: 'host', creatorId: '999' }; lt.state = 'hosting';
    lt.roomPlaylist = { displayList: ['3460803535', '29561031', '21563094'], randomList: ['29561031', '21563094', '3460803535'], playMode: 'RANDOM', versions: { 999: 100, 888: 200 } };
    const r = await lt.reportList('REPLACE', { force: true });
    assert.equal(r.ok, true, r.error || '');
    assert.equal(netease.rawCalls.length, 1, '应走 raw eapi（callRaw），保留 NCM 模块会丢掉的字段');
    const call = netease.rawCalls[0];
    assert.equal(call.uri, '/api/listen/together/sync/list/command/report');
    assert.equal(call.opts.crypto, 'eapi');
    const param = JSON.parse(call.data.playlistParam);
    assert.equal(param.commandType, 'REPLACE');
    assert.equal(param.playMode, 'RANDOM');
    assert.equal(param.displayList[0], '21563094', '当前播放曲应转到 displayList 首位');
    assert.equal(param.anchorSongId, '21563094');
    assert.equal(param.anchorPosition, 0);
    assert.equal(param.randomList[0], '21563094', 'randomList 首位也应是当前曲');
    assert.deepEqual(param.displayList.slice().sort(), ['21563094', '29561031', '3460803535']);
    assert.deepEqual(param.randomList.slice().sort(), param.displayList.slice().sort());
    const selfVer = param.version.find((v) => String(v.userId) === '999');
    const otherVer = param.version.find((v) => String(v.userId) === '888');
    assert.ok(selfVer && selfVer.version > 100, '自己的 version 应递增');
    assert.ok(otherVer && otherVer.version === 200, '其他成员的 version 应原样带回');
    assert.equal(typeof param.clientSeq, 'number');
    assert.equal(call.data.clientSeq, param.clientSeq);
    // 相同内容再次上报（非 force）被指纹去重跳过
    const r2 = await lt.reportList('REPLACE');
    assert.equal(r2.ok, true);
    assert.equal(r2.skipped, true);
    assert.equal(netease.rawCalls.length, 1);
  } finally { lt.dispose(); }
});

test('reportList：code=200 但 data.result=false 是业务拒绝，按失败返回且不标记初始列表就绪', async () => {
  const netease = makeRawNetease({ callRaw: () => ({ code: 200, data: { result: false } }) });
  const { lt } = makeLt({ netease });
  try {
    lt.room = { roomId: 'RAW2', role: 'host', creatorId: '999' }; lt.state = 'hosting';
    const r = await lt.reportList('REPLACE', { displayList: ['111'] });
    assert.equal(r.ok, false);
    assert.match(r.error, /拒绝/);
    assert.equal(lt.snapshot().initialListReported, false, '被拒绝的 REPLACE 不能算初始列表已就绪');

    // 旧注入（无 callRaw）同样识别 data.result=false
    const legacy = makeNetease({ listentogether_sync_list_command: () => ({ code: 200, data: { result: false } }) });
    const { lt: lt2 } = makeLt({ netease: legacy });
    lt2.room = { roomId: 'RAW3', role: 'host', creatorId: '999' }; lt2.state = 'hosting';
    const r2 = await lt2.reportList('REPLACE', { displayList: ['111'] });
    assert.equal(r2.ok, false);
    assert.match(r2.error, /拒绝/);
    lt2.dispose();
  } finally { lt.dispose(); }
});

test('_reportPlay：code=200 但 data.result=false 是业务拒绝，返回 ok:false 并记 lastError', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: '111', name: 'a', _platform: 'netease' } });
  const netease = makeNetease({ listentogether_play_command: () => ({ code: 200, data: { result: false } }) });
  const { lt } = makeLt({ netease, preview });
  try {
    lt.room = { roomId: 'RAW4', role: 'host', creatorId: '999' }; lt.state = 'hosting';
    const r = await lt.report({ commandType: 'GOTO', songId: '111' });
    assert.equal(r.ok, false);
    assert.match(r.error, /拒绝/);
    assert.match(lt.lastError, /拒绝/);
  } finally { lt.dispose(); }
});

test('_onPreviewState：目标曲已在房间列表里 → 只发 GOTO，不重复 REPLACE', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: '222', name: 'b', _platform: 'netease' } });
  const q = makeQueue('sequence', [111, 222]);
  const netease = makeRawNetease();
  const { lt } = makeLt({ preview, netease, queue: q });
  try {
    lt.room = { roomId: 'R5', role: 'host', creatorId: '999' }; lt.state = 'hosting';
    lt._initialListDone = true;   // 进房时已报过初始列表
    lt.roomPlaylist = { displayList: ['111', '222'], randomList: ['111', '222'], playMode: 'ORDER_LOOP', versions: {} };
    lt.lastLocal = { active: true, songId: '111', name: 'a', playing: true, positionMs: 0, at: Date.now() };
    lt._onPreviewState(preview.status());
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(netease.rawCalls.length, 0, '已在列表里不应再报列表');
    const g = netease.calls.find((c) => c[0] === 'listentogether_play_command' && c[1].commandType === 'GOTO');
    assert.ok(g, '应直接上报 GOTO');
    assert.equal(g[1].targetSongId, '222');
    assert.equal(g[1].formerSongId, '111');
  } finally { lt.dispose(); }
});

test('房主检测到新成员加入 / 对方只报 PROGRESS：补推带锚点的 REPLACE + 同曲 GOTO（不覆盖手动推送字段）', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 12000, song: { id: '555', name: 'cur', _platform: 'netease' } });
  const q = makeQueue('sequence', [111, 555]);
  const netease = makeRawNetease();
  const { lt } = makeLt({ preview, netease, queue: q });
  try {
    lt.room = { roomId: 'R6', role: 'host', creatorId: '999', inviterId: '999' }; lt.state = 'hosting';
    lt._syncLastLocal();
    lt._applyNeteaseStatus({ code: 200, data: { roomInfo: { roomUsers: [{ userId: '999' }, { userId: '888' }] } } });
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(netease.rawCalls.length, 1, '新成员加入应补推一次 REPLACE');
    const param = JSON.parse(netease.rawCalls[0].data.playlistParam);
    assert.equal(param.anchorSongId, '555');
    assert.equal(param.anchorPosition, 0);
    assert.equal(param.displayList[0], '555', '当前曲应在列表首位');
    assert.equal(param.playMode, 'ORDER_LOOP');
    const g = netease.calls.find((c) => c[0] === 'listentogether_play_command' && c[1].commandType === 'GOTO');
    assert.ok(g, '补推应带同曲 GOTO');
    assert.equal(g[1].formerSongId, '555');
    assert.equal(g[1].targetSongId, '555');
    assert.equal(g[1].progress, 12000);
    assert.equal(g[1].playStatus, 'PLAY');
    assert.equal(lt.lastPushAt, 0, '自动补推不覆盖手动推送观测字段');
    assert.equal(lt.lastPushSongId, '');

    // 对方只在报自己的进度（PROGRESS）且是新 uid → 再补推一次
    netease.rawCalls.length = 0;
    netease.calls.length = 0;
    lt._notePeerSeen({ userId: '777', commandType: 'PROGRESS', targetSongId: '9999' });
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(netease.rawCalls.length, 1, '对方只报 PROGRESS 时应补推本机当前播放把对方拉齐');
    const g2 = netease.calls.find((c) => c[0] === 'listentogether_play_command' && c[1].commandType === 'GOTO');
    assert.ok(g2 && g2[1].targetSongId === '555');
  } finally { lt.dispose(); }
});

test('pushLocalPlayback：队列不含当前曲时，房间列表仍包含当前曲并锚定在首位', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 3400, song: { id: '888', name: 'push', _platform: 'netease' } });
  const q = makeQueue('shuffle', [111, 222]);
  const netease = makeRawNetease();
  const { lt } = makeLt({ preview, netease, queue: q });
  try {
    lt.room = { roomId: 'R7', role: 'host', creatorId: '999' }; lt.state = 'hosting';
    lt._syncLastLocal();
    const r = await lt.pushLocalPlayback();
    assert.equal(r.ok, true, r.error || '');
    const param = JSON.parse(netease.rawCalls[0].data.playlistParam);
    assert.equal(param.displayList[0], '888');
    assert.equal(param.anchorSongId, '888');
    assert.equal(param.anchorPosition, 0);
    assert.equal(param.playMode, 'RANDOM');
    assert.deepEqual(param.displayList.slice(1), ['111', '222']);
    const g = netease.calls.find((c) => c[0] === 'listentogether_play_command' && c[1].commandType === 'GOTO');
    assert.equal(g[1].formerSongId, '888');
    assert.equal(g[1].targetSongId, '888');
    assert.equal(g[1].progress, 3400);
    assert.ok(lt.lastPushAt > 0);
    assert.equal(lt.lastPushSongId, '888');
  } finally { lt.dispose(); }
});

test('parseRoomPlaylist：宽松解析 displayList{changed,result} / version / playMode，并合并进房间列表', async () => {
  const { parseRoomPlaylist } = require('../../lib/listen-together');
  const pl = parseRoomPlaylist({
    displayList: { changed: true, result: ['111', '222'] },
    randomList: null,
    playMode: 'RANDOM',
    replace: true,
    version: [{ userId: '999', version: 123 }, { userId: 888, version: 200 }],
  });
  assert.deepEqual(pl.displayList, ['111', '222']);
  assert.equal(pl.randomList, null);
  assert.equal(pl.playMode, 'RANDOM');
  assert.deepEqual(pl.versions, { 999: 123, 888: 200 });

  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: '333', name: 'x', _platform: 'netease' } });
  const netease = makeRawNetease({ listentogether_sync_playlist_get: () => ({ code: 200, data: { playCommand: null, playlist: { displayList: { changed: true, result: ['111', '222'] }, playMode: 'RANDOM', replace: true, version: [{ userId: '888', version: 200 }] } } }) });
  const { lt } = makeLt({ preview, netease });
  try {
    lt.room = { roomId: 'R8', role: 'host', creatorId: '999' }; lt.state = 'hosting';
    await lt._poll();
    assert.deepEqual(lt.roomPlaylist.displayList, ['111', '222']);
    assert.equal(lt.roomPlaylist.playMode, 'RANDOM');
    assert.equal(lt.roomPlaylist.versions['888'], 200);
    // 轮询结果里只有空列表且 replace=false 时不清掉已知列表
    lt._applyRoomPlaylist({ displayList: [], randomList: [], playMode: '', versions: {}, replace: false });
    assert.deepEqual(lt.roomPlaylist.displayList, ['111', '222']);
  } finally { lt.dispose(); }
});

// ---------- 远端切歌 / PROGRESS 纠偏 / IM 实时事件 / 同步对面歌单 ----------
test('常量与默认值：REMOTE_TYPES 含 NEXT/PREVIOUS；默认 pollMs=1000、progressMs=5000', () => {
  assert.ok(REMOTE_TYPES.includes('NEXT') && REMOTE_TYPES.includes('PREVIOUS'));
  assert.equal(PROGRESS_DRIFT_MS, 8000);
  const { lt } = makeLt({ config: { load: () => ({ listenTogether: { enabled: true } }), DATA_DIR: '' } });
  try {
    assert.equal(lt._pollMs(), 1000);
    assert.equal(lt._progressMs(), PROGRESS_DEFAULT_MS);
    assert.equal(lt._progressMs(), 5000);
  } finally { lt.dispose(); }
});

function makePlayPreview(initial = {}) {
  const st = { active: true, playing: true, positionMs: 0, song: { id: '111', name: 'a', _platform: 'netease' }, ...initial };
  const pv = makePreview();
  pv._st = st;
  pv.status = () => ({ ...st });
  return pv;
}

test('_resolveRemoteSwitchTarget：指令带数字 target 优先；否则按房间列表 / 本机队列找下一首上一首（首尾环绕）', () => {
  const preview = makePlayPreview();
  const q = makeQueue('sequence', [111, 222, 333]);
  q.list = () => q.snap.items;
  const { lt } = makeLt({ preview, queue: q });
  try {
    lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
    lt.roomPlaylist = { displayList: ['111', '222', '333'], randomList: [], playMode: 'ORDER_LOOP', versions: {} };
    assert.equal(lt._resolveRemoteSwitchTarget('NEXT', '999', '111'), '999');
    assert.equal(lt._resolveRemoteSwitchTarget('NEXT', '', '111'), '222');
    assert.equal(lt._resolveRemoteSwitchTarget('PREVIOUS', '', '111'), '333');
    assert.equal(lt._resolveRemoteSwitchTarget('NEXT', '', '333'), '111');
    assert.equal(lt._resolveRemoteSwitchTarget('PREVIOUS', '', '222'), '111');
    // 当前曲不在列表：NEXT 取第一首，PREVIOUS 也取第一首（at<0 → 0）
    assert.equal(lt._resolveRemoteSwitchTarget('NEXT', '', '777'), '111');
    assert.equal(lt._resolveRemoteSwitchTarget('PREVIOUS', '', '777'), '111');
    // 房间列表为空时退回本机队列
    lt.roomPlaylist = { displayList: [], randomList: [], playMode: '', versions: {} };
    assert.equal(lt._resolveRemoteSwitchTarget('NEXT', '', '111'), '222');
    // 两边都没有：返回空串
    const { lt: bare } = makeLt({ preview });
    bare.room = { roomId: 'R2', role: 'guest' }; bare.state = 'joined';
    assert.equal(bare._resolveRemoteSwitchTarget('NEXT', '', '111'), '');
    bare.dispose();
  } finally { lt.dispose(); }
});

test('_applyRemote：NEXT / PREVIOUS 从房间列表切歌、从头播放，并把本机队列指针 focus 到目标曲', async () => {
  const preview = makePlayPreview({ song: { id: '111', name: 'a', _platform: 'netease' } });
  const q = makeQueue('sequence', [111, 222, 333]);
  q.index = 0;
  q.list = () => q.snap.items;
  q.focus = (i) => { q.index = i; };
  q.snapshot = () => ({ mode: q.snap.mode, index: q.index, items: q.snap.items });
  const { lt } = makeLt({ preview, queue: q });
  try {
    lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
    lt.roomPlaylist = { displayList: ['111', '222', '333'], randomList: [], playMode: 'ORDER_LOOP', versions: {} };
    const ok1 = await lt._applyRemote({ commandType: 'NEXT', serverSeq: 1, progress: 5000, playStatus: 'PLAY', userId: '888' });
    assert.equal(ok1, true);
    let play = preview.calls.find((c) => c[0] === 'play');
    assert.ok(play, 'NEXT 应切到下一首');
    assert.equal(play[1], '222');
    assert.equal(play[2].positionMs, 0, 'NEXT 从头播放（不补偿 progress）');
    assert.equal(play[2].origin, 'listen');
    assert.equal(q.index, 1, '本机队列指针应指向 222');
    assert.match(lt.snapshot().lastRemote?.commandType || lt.remote.commandType, /NEXT/);

    // 当前曲变成 222 → NEXT 再切 333
    preview._st.song = { id: '222', name: 'b', _platform: 'netease' };
    preview.calls.length = 0;
    assert.equal(await lt._applyRemote({ commandType: 'NEXT', serverSeq: 2, progress: 0, playStatus: 'PLAY', userId: '888' }), true);
    assert.equal(preview.calls.find((c) => c[0] === 'play')[1], '333');
    assert.equal(q.index, 2);

    // PREVIOUS 回 222；指令自带 targetSongId 时直接用
    preview._st.song = { id: '333', name: 'c', _platform: 'netease' };
    preview.calls.length = 0;
    assert.equal(await lt._applyRemote({ commandType: 'PREVIOUS', serverSeq: 3, progress: 0, playStatus: 'PLAY', userId: '888' }), true);
    assert.equal(preview.calls.find((c) => c[0] === 'play')[1], '222');
    preview._st.song = { id: '222', name: 'b', _platform: 'netease' };
    preview.calls.length = 0;
    assert.equal(await lt._applyRemote({ commandType: 'NEXT', targetSongId: '333', serverSeq: 4, progress: 0, playStatus: 'PLAY', userId: '888' }), true);
    assert.equal(preview.calls.find((c) => c[0] === 'play')[1], '333');
    assert.equal(q.index, 2);
  } finally { lt.dispose(); }
});

test('_applyRemote：官方别名 SKIP_NEXT / PREV / SKIP_PREVIOUS / PLAYING 归一；找不到目标曲只 warn 不驱动', async () => {
  const preview = makePlayPreview();
  const q = makeQueue('sequence', [111, 222]);
  q.list = () => q.snap.items;
  q.snapshot = () => ({ mode: q.snap.mode, index: 0, items: q.snap.items });
  const { lt, logger } = makeLt({ preview, queue: q });
  try {
    lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
    lt.roomPlaylist = { displayList: ['111', '222'], randomList: [], playMode: 'ORDER_LOOP', versions: {} };
    assert.equal(await lt._applyRemote({ commandType: 'SKIP_NEXT', serverSeq: 1, playStatus: 'PLAY', userId: '888' }), true);
    assert.equal(preview.calls.find((c) => c[0] === 'play')[1], '222');
    preview._st.song = { id: '222', name: 'b', _platform: 'netease' };
    preview.calls.length = 0;
    assert.equal(await lt._applyRemote({ commandType: 'PREV', serverSeq: 2, playStatus: 'PLAY', userId: '888' }), true);
    assert.equal(preview.calls.find((c) => c[0] === 'play')[1], '111');
    preview.calls.length = 0;
    // PLAYING 别名 → PLAY（同曲 seek + resume）
    preview._st.song = { id: '111', name: 'a', _platform: 'netease' };
    preview._st.playing = false;
    preview.calls.length = 0;
    assert.equal(await lt._applyRemote({ commandType: 'PLAYING', targetSongId: '111', serverSeq: 3, progress: 3000, playStatus: 'PLAY', userId: '888' }), true);
    assert.ok(preview.calls.some((c) => c[0] === 'seek' && c[1] === 3000));
    assert.ok(preview.calls.some((c) => c[0] === 'resume'));
    // 房间列表与本机队列都空 → 无可切目标，返回 false 且不播
    preview.calls.length = 0;
    lt.roomPlaylist = { displayList: [], randomList: [], playMode: '', versions: {} };
    lt._queue = null;
    assert.equal(await lt._applyRemote({ commandType: 'NEXT', serverSeq: 4, playStatus: 'PLAY', userId: '888' }), false);
    assert.equal(preview.calls.length, 0);
    assert.ok(logger.logs.some((l) => /NEXT 找不到可切换/.test(l)));
  } finally { lt.dispose(); }
});

test('_applyRemote：PROGRESS 纠偏（同曲对方暂停→暂停 / 对方续播→seek+resume / 进度差>8s→seek / 差小或无偏差不动 / 不同曲不切）', async () => {
  const preview = makePlayPreview({ playing: true, positionMs: 10000, song: { id: '111', name: 'a', _platform: 'netease' } });
  const { lt, logger } = makeLt({ preview });
  const infos = [];
  logger.info = (...a) => infos.push(a.join(' '));
  try {
    lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
    // 不同曲：只记录不切歌
    assert.equal(await lt._applyRemote({ commandType: 'PROGRESS', targetSongId: '222', serverSeq: 1, progress: 5000, playStatus: 'PLAY', userId: '888' }), false);
    assert.equal(preview.calls.length, 0);
    // 同曲双方都在播、进度差 500 < 8000：不驱动
    assert.equal(await lt._applyRemote({ commandType: 'PROGRESS', targetSongId: '111', serverSeq: 2, progress: 10500, playStatus: 'PLAY', userId: '888' }), false);
    assert.equal(preview.calls.length, 0);
    // 同曲双方都在播、进度差 > 8000：只 seek 对齐
    assert.equal(await lt._applyRemote({ commandType: 'PROGRESS', targetSongId: '111', serverSeq: 3, progress: 30000, playStatus: 'PLAY', userId: '888' }), true);
    assert.deepEqual(preview.calls.filter((c) => c[0] === 'seek').map((c) => c[1]), [30000]);
    assert.ok(!preview.calls.some((c) => c[0] === 'resume'), '本来就在播，不重复 resume');
    // 对方暂停、本机在播：暂停
    preview.calls.length = 0;
    assert.equal(await lt._applyRemote({ commandType: 'PROGRESS', targetSongId: '111', serverSeq: 4, progress: 12000, playStatus: 'PAUSE', userId: '888' }), true);
    assert.equal(preview.calls.filter((c) => c[0] === 'pause').length, 1);
    assert.ok(infos.some((l) => /PROGRESS（纠偏暂停）/.test(l)));
    // 对方在播、本机暂停：seek + resume
    preview.calls.length = 0;
    preview._st.playing = false;
    preview._st.positionMs = 12000;
    assert.equal(await lt._applyRemote({ commandType: 'PROGRESS', targetSongId: '111', serverSeq: 5, progress: 15000, playStatus: 'PLAY', userId: '888' }), true);
    assert.deepEqual(preview.calls.map((c) => c[0]), ['seek', 'resume']);
    assert.equal(preview.calls[0][1], 15000);
    assert.ok(infos.some((l) => /PROGRESS（纠偏续播）/.test(l)));
  } finally { lt.dispose(); }
});

test('_onImPlayEvent：带 serverSeq 的 IM 播放事件实时走 _applyRemote；无 seq / 多人房 / 非数字发送者 / 自身回显 / 未进房忽略', async () => {
  const preview = makePlayPreview({ playing: true, positionMs: 2000, song: { id: '111', name: 'a', _platform: 'netease' } });
  const { lt } = makeLt({ preview });
  try {
    // 未进房
    assert.equal(await lt._onImPlayEvent({ commandType: 'PAUSE', sendUid: '888', serverSeq: 1, targetSongId: '111', playStatus: 'PAUSE' }), false);
    lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
    // 无 serverSeq：交给轮询
    assert.equal(await lt._onImPlayEvent({ commandType: 'PAUSE', sendUid: '888', serverSeq: 0, targetSongId: '111' }), false);
    // 非数字发送者 / 缺 commandType
    assert.equal(await lt._onImPlayEvent({ commandType: 'PAUSE', sendUid: 'ACC_x', serverSeq: 2, targetSongId: '111' }), false);
    assert.equal(await lt._onImPlayEvent({ sendUid: '888', serverSeq: 3 }), false);
    // 自身回显（loginStatus 返回 999）被丢弃
    assert.equal(await lt._onImPlayEvent({ commandType: 'PAUSE', sendUid: '999', serverSeq: 4, targetSongId: '111', playStatus: 'PAUSE' }), false);
    assert.equal(preview.calls.length, 0);
    // 对方实时 PAUSE：立即暂停
    assert.equal(await lt._onImPlayEvent({ commandType: 'PAUSE', sendUid: '888', serverSeq: 5, targetSongId: '111', playStatus: 'PAUSE' }), true);
    assert.equal(preview.calls.filter((c) => c[0] === 'pause').length, 1);
    // 多人房忽略
    lt.room = { roomId: 'M', role: 'guest', kind: 'multi' }; lt.state = 'joined';
    preview.calls.length = 0;
    assert.equal(await lt._onImPlayEvent({ commandType: 'PAUSE', sendUid: '888', serverSeq: 6, targetSongId: '111', playStatus: 'PAUSE' }), false);
    assert.equal(preview.calls.length, 0);
  } finally { lt.dispose(); }
});

function makeSyncQueue(mode, ids = []) {
  const q = new EventEmitter();
  q.mode = mode || 'sequence';
  q.items = ids.map((id) => ({ song: { id, name: 'S' + id } }));
  q.index = 0;
  q.cleared = 0;
  q.added = [];
  q.modes = [];
  q.clear = () => { q.cleared += 1; q.items = []; q.index = 0; };
  q.add = (songs, opts = {}) => {
    for (const s of songs) {
      if (opts.dedupe && q.items.some((it) => String(it.song.id) === String(s.id))) continue;
      q.items.push({ song: s });
    }
    q.added.push(songs);
  };
  q.setMode = (m) => { q.modes.push(m); q.mode = m; };
  q.focus = (i) => { q.index = i; };
  q.list = () => q.items;
  q.snapshot = () => ({ mode: q.mode, index: q.index, total: q.items.length, items: q.items.map((it) => ({ uid: 'u' + it.song.id, song: it.song })) });
  return q;
}

test('syncRoomPlaylist：拉房间列表 → 重建本机队列（按房间模式映射 / 当前曲定位）→ 后台预缓存并记录 lastPrecache', async () => {
  const preview = makePlayPreview({ song: { id: '222', name: 'b', _platform: 'netease' } });
  preview.precacheCalls = [];
  preview.precacheSongs = (songs, opts) => {
    preview.precacheCalls.push({ ids: songs.map((s) => String(s.id)), opts });
    return Promise.resolve({ ok: true, total: songs.length, cached: 2, skipped: 1, failed: 0, items: [] });
  };
  const q = makeSyncQueue('sequence', [999]);
  const netease = makeNetease({
    listentogether_sync_playlist_get: () => ({
      code: 200,
      data: {
        playCommand: null,
        playlist: { displayList: { changed: true, result: ['111', '222', '222', '333'] }, playMode: 'RANDOM', replace: true, version: [{ userId: '888', version: 5 }] },
      },
    }),
  });
  const { lt } = makeLt({ preview, netease, queue: q });
  try {
    lt.room = { roomId: 'RS', role: 'guest' }; lt.state = 'joined';
    const r = await lt.syncRoomPlaylist();
    assert.equal(r.ok, true, r.error || '');
    assert.equal(r.data.roomId, 'RS');
    assert.equal(r.data.count, 3);
    assert.deepEqual(r.data.displayList, ['111', '222', '333']);
    assert.equal(r.data.playMode, 'RANDOM');
    assert.equal(r.data.mode, 'shuffle');
    assert.equal(r.data.index, 1, '当前播放曲 222 在列表第 2 位');
    assert.deepEqual(r.data.songs.map((s) => s.id), ['111', '222', '333']);
    assert.equal(q.cleared, 1);
    assert.equal(q.added.length, 1);
    assert.equal(q.added[0].length, 3);
    assert.equal(q.mode, 'shuffle');
    assert.equal(q.index, 1);
    assert.deepEqual(r.data.precache, { started: true, total: 3 });
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(preview.precacheCalls.length, 1);
    assert.deepEqual(preview.precacheCalls[0].ids, ['111', '222', '333']);
    assert.ok(lt.lastPrecacheAt > 0);
    assert.equal(lt.lastPrecache.cached, 2);
    assert.equal(lt.snapshot().lastPrecache.cached, 2);
    assert.deepEqual(lt.roomPlaylist.displayList, ['111', '222', '333']);
  } finally { lt.dispose(); }
});

test('syncRoomPlaylist：limit 限制预缓存首数；precache=false 关闭预缓存；ORDER_LOOP 映射 sequence 并改回队列模式', async () => {
  const preview = makePlayPreview({ song: { id: '999', name: 'cur', _platform: 'netease' } });
  preview.precacheCalls = [];
  preview.precacheSongs = (songs) => { preview.precacheCalls.push(songs.map((s) => String(s.id))); return Promise.resolve({ ok: true, total: songs.length, cached: songs.length, skipped: 0, failed: 0 }); };
  const netease = makeNetease({
    listentogether_sync_playlist_get: () => ({ code: 200, data: { playlist: { displayList: ['111', '222', '333'], playMode: 'ORDER_LOOP' } } }),
  });
  const q = makeSyncQueue('shuffle', []);
  const { lt } = makeLt({ preview, netease, queue: q });
  try {
    lt.room = { roomId: 'RS2', role: 'guest' }; lt.state = 'joined';
    // limit=2：只预缓存前 2 首；当前曲不在列表 → index 0
    const r = await lt.syncRoomPlaylist({ limit: 2 });
    assert.equal(r.ok, true, r.error || '');
    assert.equal(r.data.index, 0);
    assert.equal(r.data.mode, 'sequence');
    assert.equal(q.mode, 'sequence');
    assert.deepEqual(r.data.precache, { started: true, total: 2 });
    await new Promise((res) => setTimeout(res, 20));
    assert.deepEqual(preview.precacheCalls[0], ['111', '222']);
    // precache=false：不调用 precacheSongs
    preview.precacheCalls.length = 0;
    const r2 = await lt.syncRoomPlaylist({ precache: false });
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.data.precache, { started: false, total: 3 });
    await new Promise((res) => setTimeout(res, 10));
    assert.equal(preview.precacheCalls.length, 0);
    // 无 precacheSongs 方法（旧 preview 注入）→ 不启动、不报错
    const pv3 = makePlayPreview();
    const { lt: lt3 } = makeLt({ preview: pv3, netease, queue: makeSyncQueue('sequence') });
    lt3.room = { roomId: 'RS3', role: 'guest' }; lt3.state = 'joined';
    const r3 = await lt3.syncRoomPlaylist();
    assert.equal(r3.ok, true);
    assert.deepEqual(r3.data.precache, { started: false, total: 3 });
    lt3.dispose();
  } finally { lt.dispose(); }
});

test('syncRoomPlaylist：错误分支（无房间 / 失效 / 关闭 / 多人房 / 无队列 / 接口异常 / 登录 / 空列表 / 详情全空 / 换房 stale）', async () => {
  const preview = makePlayPreview();
  // 无房间
  const { lt: a } = makeLt({ preview });
  assert.equal((await a.syncRoomPlaylist()).code, 'ELT_NO_ROOM');
  a.dispose();
  // 失效 / 关闭 / 多人房 / 无队列
  const { lt: b } = makeLt({ preview });
  b.room = { roomId: 'R', role: 'guest' }; b.state = 'expired';
  assert.equal((await b.syncRoomPlaylist()).code, 'ELT_EXPIRED');
  b.state = 'joined';
  const { lt: off } = makeLt({ preview, config: makeConfig({ enabled: false }) });
  off.room = { roomId: 'R', role: 'guest' }; off.state = 'joined';
  assert.equal((await off.syncRoomPlaylist()).code, 'ELT_DISABLED');
  off.dispose();
  b.room = { roomId: 'M', role: 'guest', kind: 'multi' };
  assert.equal((await b.syncRoomPlaylist()).code, 'ELT_MULTI_UNSUPPORTED');
  b.room = { roomId: 'R', role: 'guest' };
  assert.equal((await b.syncRoomPlaylist()).code, 'ELT_NO_QUEUE');
  b.dispose();

  // 接口抛错 / code!=200（301 → ELT_LOGIN）
  const throwNetease = makeNetease({ listentogether_sync_playlist_get: () => { throw new Error('net down'); } });
  const { lt: c } = makeLt({ preview, netease: throwNetease, queue: makeSyncQueue() });
  c.room = { roomId: 'R', role: 'guest' }; c.state = 'joined';
  const rc = await c.syncRoomPlaylist();
  assert.equal(rc.ok, false); assert.equal(rc.code, 'ELT_API'); assert.match(rc.error, /net down/);
  c.dispose();
  const loginNetease = makeNetease({ listentogether_sync_playlist_get: () => ({ code: 301 }) });
  const { lt: d } = makeLt({ preview, netease: loginNetease, queue: makeSyncQueue() });
  d.room = { roomId: 'R', role: 'guest' }; d.state = 'joined';
  assert.equal((await d.syncRoomPlaylist()).code, 'ELT_LOGIN');
  d.dispose();
  const errNetease = makeNetease({ listentogether_sync_playlist_get: () => ({ code: 500 }) });
  const { lt: e } = makeLt({ preview, netease: errNetease, queue: makeSyncQueue() });
  e.room = { roomId: 'R', role: 'guest' }; e.state = 'joined';
  const re = await e.syncRoomPlaylist();
  assert.equal(re.code, 'ELT_API'); assert.match(re.error, /code=500/);
  e.dispose();

  // 空列表（含房间列表为空且 roomPlaylist 也空）
  const emptyNetease = makeNetease({ listentogether_sync_playlist_get: () => ({ code: 200, data: { playlist: { displayList: [], playMode: '' } } }) });
  const { lt: f } = makeLt({ preview, netease: emptyNetease, queue: makeSyncQueue() });
  f.room = { roomId: 'R', role: 'guest' }; f.state = 'joined';
  const rf = await f.syncRoomPlaylist();
  assert.equal(rf.code, 'ELT_EMPTY_PLAYLIST');
  f.dispose();

  // 歌曲详情全查不到
  const okNetease = makeNetease({ listentogether_sync_playlist_get: () => ({ code: 200, data: { playlist: { displayList: ['111'], playMode: 'ORDER_LOOP' } } }) });
  okNetease.songDetail = () => Promise.resolve([]);
  const { lt: g } = makeLt({ preview, netease: okNetease, queue: makeSyncQueue() });
  g.room = { roomId: 'R', role: 'guest' }; g.state = 'joined';
  const rg = await g.syncRoomPlaylist();
  assert.equal(rg.ok, false); assert.equal(rg.code, 'ELT_API');
  g.dispose();

  // 拉列表期间换房 → stale
  const slowNetease = makeNetease({
    listentogether_sync_playlist_get: () => { g2.room = { roomId: 'OTHER', role: 'guest' }; return { code: 200, data: { playlist: { displayList: ['111'], playMode: 'ORDER_LOOP' } } }; },
  });
  const { lt: g2 } = makeLt({ preview, netease: slowNetease, queue: makeSyncQueue() });
  g2.room = { roomId: 'R', role: 'guest' }; g2.state = 'joined';
  const rs = await g2.syncRoomPlaylist();
  assert.equal(rs.ok, false); assert.equal(rs.code, 'ELT_STALE'); assert.equal(rs.skipped, true);
  g2.dispose();
});

test('_applyRemote：跟随失败（如非 VIP 取链失败）后借 PROGRESS 退避重试，不永久跳过该曲', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: 111, name: 'old' } });
  let fail = true;
  preview.play = (song, opts) => {
    preview.calls.push(['play', song && song.id, opts]);
    if (String(song && song.id) === '222' && fail) {
      return Promise.reject(new Error('无可用音源 (仅试听片段，UNM 与跨平台音源均未匹配到)'));
    }
    return Promise.resolve();
  };
  const { lt, logger } = makeLt({ preview });
  lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';

  // 1) GOTO 222 失败：记下失败曲目与次数（serverSeq 已消费，不会再收到同一条 GOTO）
  const ok1 = await lt._applyRemote({ commandType: 'GOTO', targetSongId: '222', serverSeq: 1, progress: 0, playStatus: 'PLAY' });
  assert.equal(ok1, false);
  assert.equal(lt._followFail.songId, '222');
  assert.equal(lt._followFail.attempts, 1);
  assert.equal(lt._followFail.roomId, 'R');
  assert.ok(logger.logs.some((l) => /跟随房间指令 GOTO 失败/.test(l) && /第 1 次/.test(l)));

  // 2) 冷却窗口内到达的 PROGRESS：不重试、不驱动播放器
  preview.calls.length = 0;
  assert.equal(await lt._applyRemote({ commandType: 'PROGRESS', targetSongId: '222', serverSeq: 2, progress: 5000, playStatus: 'PLAY' }), false);
  assert.equal(preview.calls.length, 0);

  // 3) 冷却过后仍失败：重试一次并累加次数
  lt._followFail.at = Date.now() - FOLLOW_RETRY_MS - 10;
  assert.equal(await lt._applyRemote({ commandType: 'PROGRESS', targetSongId: '222', serverSeq: 3, progress: 6000, playStatus: 'PLAY' }), false);
  assert.equal(lt._followFail.attempts, 2);
  assert.ok(preview.calls.some((c) => c[0] === 'play' && c[1] === '222'));

  // 4) 达到重试上限：不再重试
  lt._followFail.attempts = FOLLOW_RETRY_MAX;
  lt._followFail.at = Date.now() - FOLLOW_RETRY_MS - 10;
  preview.calls.length = 0;
  assert.equal(await lt._applyRemote({ commandType: 'PROGRESS', targetSongId: '222', serverSeq: 4, progress: 7000, playStatus: 'PLAY' }), false);
  assert.equal(preview.calls.length, 0, '达到上限后不应再试');

  // 5) 换源恢复后重试成功：起播并从补偿进度续上，清掉失败记录
  lt._followFail.attempts = 2;
  lt._followFail.at = Date.now() - FOLLOW_RETRY_MS - 10;
  fail = false;
  preview.calls.length = 0;
  const ok5 = await lt._applyRemote({ commandType: 'PROGRESS', targetSongId: '222', serverSeq: 5, progress: 8000, playStatus: 'PLAY' });
  assert.equal(ok5, true);
  assert.equal(lt._followFail, null);
  const play = preview.calls.find((c) => c[0] === 'play');
  assert.ok(play, '重试成功应调用 preview.play');
  assert.equal(play[1], '222');
  assert.ok(play[2].positionMs >= 8000, '重试起播应带补偿后的进度');
  lt.dispose();
});

test('_applyRemote：换房 / 退房后清掉跟随失败记录', async () => {
  const preview = makePreview();
  preview.status = () => ({ active: true, playing: true, positionMs: 0, song: { id: 111, name: 'old' } });
  preview.play = () => Promise.reject(new Error('无可用音源'));
  const { lt } = makeLt({ preview });
  lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
  await lt._applyRemote({ commandType: 'GOTO', targetSongId: '222', serverSeq: 1, progress: 0, playStatus: 'PLAY' });
  assert.ok(lt._followFail);
  await lt.leave();
  assert.equal(lt._followFail, null);
  lt.dispose();
});


test('_onPreviewState：试听片段播完（trial 且 playing:false）不报 PAUSE 回房间', () => {
  const preview = makePreview();
  const { lt } = makeLt({ preview });
  lt.room = { roomId: 'R', role: 'guest' }; lt.state = 'joined';
  const reports = [];
  lt._reportPlay = (type, info) => { reports.push([type, info]); return Promise.resolve({ ok: true }); };
  lt.lastLocal = { active: true, songId: '222', name: 'VIP', playing: true, positionMs: 20000, at: Date.now() - 1000 };
  lt._onPreviewState({ active: true, playing: false, positionMs: 30000, song: { id: '222', name: 'VIP' }, trial: true });
  assert.equal(reports.length, 0, '试听片段播完不是用户暂停，不应上报 PAUSE');
  assert.equal(lt.lastLocal.playing, false);
  // 普通暂停（非 trial）仍然正常上报
  lt.lastLocal = { active: true, songId: '222', name: 'VIP', playing: true, positionMs: 20000, at: Date.now() - 1000 };
  lt._onPreviewState({ active: true, playing: false, positionMs: 30000, song: { id: '222', name: 'VIP' }, trial: false });
  assert.equal(reports.length, 1);
  assert.equal(reports[0][0], 'PAUSE');
  lt.dispose();
});

test('随机匹配：startMatch 开始 + 轮询 status/get 拿快照自动进房；matchStatus 可见结果', async () => {
  const snap = { roomId: 'MATCH_R', creatorId: '999', chatRoomId: 'C1', onlineUserInfos: [], roomPlaySongInfo: {}, roomClosed: false };
  const calls = [];
  const multi = {
    startMatch: async (o) => { calls.push(['start', o]); return { startedAt: Date.now() - 1000, maxWaitMs: 30000, existedRoomId: '' }; },
    status: async () => { calls.push(['status']); return { active: true, snapshot: snap }; },
    cancelMatch: async () => ({ cancelled: true }),
    acknowledgeMatch: async () => ({ snapshot: snap }),
  };
  const { lt } = makeLt({ multiClient: multi });
  try {
    const r = await lt.startMatch({ songId: '111' });
    assert.equal(r.ok, true);
    assert.equal(r.data.matching, true);
    assert.equal(lt.match.active, true);
    assert.deepEqual(calls[0], ['start', { songId: '111', type: 2 }]);
    // 跳过定时器，直接跑一次轮询（真正的定时器每 1s 调同一个方法）
    const gen = lt._matchGen;
    assert.equal(await lt._pollMatchOnce(gen), true);
    assert.equal(lt.match, null);
    assert.equal(lt.lastMatchResult.ok, true);
    assert.equal(lt.lastMatchResult.roomId, 'MATCH_R');
    assert.equal(lt.room.roomId, 'MATCH_R');
    assert.equal(lt.room.kind, 'multi');
    const st = lt.matchStatus();
    assert.equal(st.data.matching, false);
    assert.equal(st.data.lastMatchResult.roomId, 'MATCH_R');
    assert.ok(lt.snapshot().match === null);
  } finally { lt.dispose(); }
});

test('随机匹配：cancelMatch 取消；acknowledgeMatch 用 inviterUid=0 确认官方通知；超时收敛 ELT_MATCH_TIMEOUT', async () => {
  let active = true;
  const snap = { roomId: 'ACK_R', creatorId: '999', chatRoomId: 'C2', onlineUserInfos: [], roomPlaySongInfo: {}, roomClosed: false };
  const acks = [];
  const multi = {
    startMatch: async () => ({ startedAt: Date.now(), maxWaitMs: 30000, existedRoomId: '' }),
    status: async () => ({ active: false, snapshot: null }),
    cancelMatch: async () => { active = false; return { cancelled: true }; },
    acknowledgeMatch: async (o) => { acks.push(o); return { snapshot: snap }; },
  };
  const { lt } = makeLt({ multiClient: multi });
  try {
    await lt.startMatch({ songId: '222' });
    const c = await lt.cancelMatch();
    assert.equal(c.ok, true);
    assert.equal(lt.match, null);
    assert.equal(lt.lastMatchResult.code, 'ELT_MATCH_CANCELLED');
    assert.equal(active, false);
    const idle = await lt.cancelMatch();
    assert.equal(idle.ok, false); assert.equal(idle.code, 'ELT_MATCH_IDLE');

    const info = await lt.acknowledgeMatch({ roomId: 'ACK_R' });
    assert.equal(info.roomId, 'ACK_R');
    assert.deepEqual(acks, [{ roomId: 'ACK_R' }]);
    assert.equal(lt.room.roomId, 'ACK_R');
  } finally { lt.dispose(); }

  // 超时：把 deadline 拨到过去，轮询一次即收敛
  const multi2 = {
    startMatch: async () => ({ startedAt: Date.now() - 40000, maxWaitMs: 30000, existedRoomId: '' }),
    status: async () => ({ active: false, snapshot: null }),
  };
  const { lt: t } = makeLt({ multiClient: multi2 });
  try {
    await t.startMatch({ songId: '333' });
    assert.equal(await t._pollMatchOnce(t._matchGen), false);
    assert.equal(t.match, null);
    assert.equal(t.lastMatchResult.code, 'ELT_MATCH_TIMEOUT');
  } finally { t.dispose(); }
});
