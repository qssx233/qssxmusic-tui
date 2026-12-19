'use strict';
/**
 * 多人房协议封装单测（tests/unit/listen-together-multi.test.js）
 * 全部用 mock 的 netease.callRaw + 注入的 checkToken provider，不发任何真实请求。
 * 覆盖：checkToken 注入、成功判据（success / failedCode / result）、错误码映射（488→ELT_EXPIRED、301/302→ELT_LOGIN）、
 *       快照归一化、队列解析、心跳秒数夹边、退出参数。
 */
const test = require('node:test');
const assert = require('node:assert');
const {
  MultiRoomClient, MULTI_URI, OPERATE, HEARTBEAT_MIN_SEC, HEARTBEAT_MAX_SEC,
  pickSnapshot, normalizeSnapshot, normalizeSongItem, normalizeMembers, normalizePermission,
  findKeyValueDeep, multiError, songOperateSucceeded, parseSongList,
} = require('../../lib/listen-together-multi');

/** 探针实测的多人房快照形状（docs/listen-together.md §11.2） */
function snapPayload(over = {}) {
  const info = {
    bizRelatedId: '0', creatorId: '111', firstUserId: '111', roomId: 'M_ROOM_1', chatRoomId: 'CHAT_ROOM_9',
    roomType: 'MULTI_MATCH_SONG', roomBizType: 1, roomStatus: 1, roomClosed: false,
    roomCreateTime: 1700000000000, ...(over.info || {}),
  };
  const agg = {
    onlineNums: 2, version: 7, currentSongBizId: 'BIZ_CUR', nextSongBizId: 'BIZ_NEXT',
    onlineUserInfos: [
      { userId: '111', nickname: '房主', avatarUrl: 'https://a/1.jpg' },
      { userId: '222', nickname: '客人', avatarUrl: '' },
    ],
    ...(over.agg || {}),
  };
  const play = {
    startTime: 1, playedTime: 5000, songDuration: 200000, waitSongCount: 2, playingSongZanCnt: 3, version: 2,
    playSong: { songId: 3460803535, songBizId: 'BIZ_CUR', songRcmdUid: '111' },
    nextSongs: [
      { songId: 1001, songBizId: 'BIZ_NEXT', title: '下一首', artistName: 'A' },
      { songInfo: { id: 1002, songBizId: 'BIZ_NEXT2', name: '再下一首', artists: [{ name: 'B' }], duration: 180000 }, bizId: 'BIZ_NEXT2' },
    ],
    ...(over.play || {}),
  };
  const snapshot = {
    roomId: info.roomId,
    multiRoomInfoDTO: info,
    multiLtRoomUserAgg: agg,
    roomPlaySongInfo: play,
    multiRoomPermission: { addSong: true, switchSong: true, topSong: false, specialOperate: false },
    ...(over.snapshot || {}),
  };
  return {
    code: 200,
    data: {
      existRoomId: '', failedType: 0, existRoomType: 0, multiRoomBizType: 1, success: true, failedMessage: '',
      multiLtRoomSnapshot: snapshot, ...(over.data || {}),
    },
  };
}

function makeClient(opts = {}) {
  const calls = [];
  const tokenCalls = [];
  const netease = {
    calls,
    async callRaw(uri, data, o) {
      calls.push({ uri, data, opts: o });
      const h = opts.handler;
      if (typeof h === 'function') {
        const r = await h(uri, data);
        if (r && r.__throw) { const e = new Error(r.message || 'boom'); e.status = r.status; e.body = r.body; throw e; }
        return r;
      }
      return { code: 200, data: {} };
    },
  };
  const client = new MultiRoomClient({
    netease,
    logger: { child: () => ({ info() {}, warn() {}, debug() {}, error() {} }) },
    getCheckToken: typeof opts.getCheckToken === 'function' ? opts.getCheckToken : async () => { tokenCalls.push(1); return 'TOK_' + tokenCalls.length; },
  });
  return { client, calls, tokenCalls };
}

// ---------- 纯函数 ----------

test('multi：pickSnapshot 兼容 multiLtRoomSnapshot / roomSnapshot / data.data 包装 / 摊平 data', () => {
  const a = snapPayload();
  assert.equal(pickSnapshot(a).roomId, 'M_ROOM_1');
  assert.equal(pickSnapshot({ code: 200, data: { roomSnapshot: { roomId: 'R2' } } }).roomId, 'R2');
  assert.equal(pickSnapshot({ code: 200, data: { data: { multiLtRoomSnapshot: { roomId: 'R3' } } } }).roomId, 'R3');
  assert.equal(pickSnapshot({ code: 200, data: { roomId: 'R4', multiRoomInfoDTO: { chatRoomId: 'C4' } } }).roomId, 'R4');
  assert.equal(pickSnapshot({ code: 200, data: {} }), null);
  assert.equal(pickSnapshot(null), null);
});

test('multi：normalizeSnapshot 提取房间/成员/播放/权限（roomId 缺失返回 null）', () => {
  const snap = normalizeSnapshot(pickSnapshot(snapPayload()));
  assert.equal(snap.roomId, 'M_ROOM_1');
  assert.equal(snap.chatRoomId, 'CHAT_ROOM_9');
  assert.equal(snap.roomType, 'MULTI_MATCH_SONG');
  assert.equal(snap.creatorId, '111');
  assert.equal(snap.onlineNums, 2);
  assert.equal(snap.members === undefined, true); // 成员挂在 onlineUserInfos
  assert.deepEqual(snap.onlineUserInfos.map((m) => m.userId), ['111', '222']);
  assert.equal(snap.currentSongBizId, 'BIZ_CUR');
  assert.equal(snap.nextSongBizId, 'BIZ_NEXT');
  assert.equal(snap.playingSong.songId, '3460803535');
  assert.equal(snap.playingSong.bizId, 'BIZ_CUR');
  assert.equal(snap.nextSongs.length, 2);
  assert.equal(snap.nextSongs[1].title, '再下一首');
  assert.equal(snap.nextSongs[1].artistName, 'B');
  assert.equal(snap.nextSongs[1].duration, 180000);
  assert.equal(snap.waitSongCount, 2);
  assert.equal(snap.playingSongZanCnt, 3);
  assert.deepEqual(snap.permission, { addSong: true, switchSong: true, topSong: false, specialOperate: false });
  assert.equal(snap.roomClosed, false);
  assert.equal(normalizeSnapshot({ multiRoomInfoDTO: {} }), null);
  assert.equal(normalizeSnapshot(null), null);
});

test('multi：normalizeSongItem / normalizeMembers / normalizePermission 边界', () => {
  assert.equal(normalizeSongItem(null), null);
  assert.equal(normalizeSongItem({}), null);
  assert.deepEqual(normalizeSongItem({ songId: 9, songBizId: 'B9' }), { songId: '9', bizId: 'B9', title: '', artistName: '' });
  assert.equal(normalizeMembers([{ uid: 5, nick: 'n' }, {}, null]).length, 1);
  assert.equal(normalizePermission(null), null);
  assert.equal(normalizePermission({}), null);
});

test('multi：findKeyValueDeep / parseSongList / songOperateSucceeded', () => {
  assert.equal(findKeyValueDeep({ data: { a: [{ heartBeatDuration: 30 }] } }, 'heartBeatDuration'), 30);
  assert.equal(findKeyValueDeep({ data: {} }, 'heartBeatDuration'), undefined);
  const parsed = parseSongList({ code: 200, data: { data: { songLists: [{ songId: '1', songBizId: 'b1', songName: 'S1' }, { songInfo: { id: 2 } }], cursor: 'c2', hasMore: 1 } } });
  assert.deepEqual(parsed.items.map((x) => x.bizId), ['b1', '']);
  assert.equal(parsed.cursor, 'c2');
  assert.equal(parsed.hasMore, true);
  assert.deepEqual(parseSongList(null), { items: [], cursor: '', hasMore: false });
  // 严格操作（ADD/SWITCH）必须 failedCode === 0
  assert.equal(songOperateSucceeded(OPERATE.ADD, { data: { failedCode: 0 } }), true);
  assert.equal(songOperateSucceeded(OPERATE.ADD, { data: { failedCode: 1, result: true } }), false);
  assert.equal(songOperateSucceeded(OPERATE.ADD, { data: { result: true } }), false);
  assert.equal(songOperateSucceeded(OPERATE.SWITCH, { data: { failedCode: 2, result: true } }), false);
  // 宽松操作接受 failedCode === 0 或 result === true
  assert.equal(songOperateSucceeded(OPERATE.LIKE, { data: { failedCode: 0 } }), true);
  assert.equal(songOperateSucceeded(OPERATE.TOP, { data: { failedCode: 5, result: true } }), true);
  assert.equal(songOperateSucceeded(OPERATE.REMOVE, { data: { failedCode: 5, result: false } }), false);
  assert.equal(songOperateSucceeded(OPERATE.REMOVE, { data: {} }), false);
});

test('multi：multiError 错误码映射（488→ELT_EXPIRED，301/302→ELT_LOGIN，其余→ELT_API）', () => {
  assert.equal(multiError('x', { code: 488 }).code, 'ELT_EXPIRED');
  assert.equal(multiError('x', { code: 301 }).code, 'ELT_LOGIN');
  assert.equal(multiError('x', { code: 302 }).code, 'ELT_LOGIN');
  const api = multiError('x', { code: 200, data: { failedCode: 488 } });
  assert.equal(api.code, 'ELT_EXPIRED');
  assert.equal(api.failedCode, 488);
  const other = multiError('x', { code: 400, msg: 'bad' });
  assert.equal(other.code, 'ELT_API');
  assert.equal(other.upstreamCode, 400);
  assert.match(other.message, /code=400/);
});

// ---------- create ----------

test('multi.create：请求体带新鲜 checkToken 与 type/songId/groupIds/inviteUids，success=true 才成功', async () => {
  const { client, calls, tokenCalls } = makeClient({ handler: () => snapPayload() });
  const r = await client.create({ songId: '3460803535' });
  assert.equal(tokenCalls.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].uri, MULTI_URI.create);
  assert.equal(calls[0].uri, '/api/listen/together/multi/room/create');
  assert.deepEqual(calls[0].data, {
    type: 1, songId: '3460803535', groupIds: '[]', inviteUids: '[]', checkToken: 'TOK_1',
  });
  assert.equal(calls[0].opts.crypto, 'eapi');
  assert.equal(r.snapshot.roomId, 'M_ROOM_1');
  assert.equal(r.snapshot.chatRoomId, 'CHAT_ROOM_9');
});

test('multi.create：每次写操作都重新取 token（不缓存旧值）', async () => {
  let n = 0;
  const { client, calls } = makeClient({ handler: () => snapPayload(), getCheckToken: async () => `T${++n}` });
  await client.create({ songId: '1' });
  await client.create({ songId: '1' });
  assert.deepEqual(calls.map((c) => c.data.checkToken), ['T1', 'T2']);
});

test('multi.create：success !== true 判失败（不能只看 HTTP 200）', async () => {
  const { client } = makeClient({ handler: () => ({ code: 200, data: { success: false, failedMessage: '房间已存在', multiLtRoomSnapshot: snapPayload().data.multiLtRoomSnapshot } }) });
  await assert.rejects(() => client.create({ songId: '1' }), (e) => e.code === 'ELT_API' && /success=false/.test(e.message));
});

test('multi.create：songId 必须非 0 数字；type 只支持 1；不发请求', async () => {
  const { client, calls, tokenCalls } = makeClient({ handler: () => snapPayload() });
  await assert.rejects(() => client.create({ songId: '0' }), (e) => e.code === 'ELT_MULTI_NO_SONG');
  await assert.rejects(() => client.create({ songId: 'abc' }), (e) => e.code === 'ELT_MULTI_NO_SONG');
  await assert.rejects(() => client.create({}), (e) => e.code === 'ELT_MULTI_NO_SONG');
  await assert.rejects(() => client.create({ songId: '1', type: 2 }), (e) => e.code === 'EINVAL');
  assert.equal(calls.length, 0);
  assert.equal(tokenCalls.length, 0);
});

test('multi.create：响应没有快照 / 业务码非 200 → 失败并映射错误码', async () => {
  let h = () => ({ code: 200, data: { success: true } });
  const a = makeClient({ handler: () => h() });
  await assert.rejects(() => a.client.create({ songId: '1' }), (e) => e.code === 'ELT_API' && /快照/.test(e.message));
  const b = makeClient({ handler: () => ({ code: 488, msg: 'room expired' }) });
  await assert.rejects(() => b.client.create({ songId: '1' }), (e) => e.code === 'ELT_EXPIRED');
  const c = makeClient({ handler: () => ({ __throw: true, status: 301, body: { code: 301, msg: 'need login' } }) });
  await assert.rejects(() => c.client.create({ songId: '1' }), (e) => e.code === 'ELT_LOGIN');
});

test('multi.create：checkToken 获取失败抛 ELT_CHECKTOKEN 且不发业务请求（不静默）', async () => {
  const { client, calls } = makeClient({ getCheckToken: async () => { throw new Error('dun down'); } });
  await assert.rejects(() => client.create({ songId: '1' }), (e) => e.code === 'ELT_CHECKTOKEN' && /dun down/.test(e.message));
  assert.equal(calls.length, 0);
  const b = makeClient({ getCheckToken: async () => '   ' });
  await assert.rejects(() => b.client.create({ songId: '1' }), (e) => e.code === 'ELT_CHECKTOKEN');
});

// ---------- join(ack) ----------

test('multi.join：ack 请求带 roomId/inviterUid/agree/checkToken，且快照 roomId 必须与请求一致', async () => {
  const { client, calls } = makeClient({ handler: () => snapPayload() });
  const r = await client.join({ roomId: 'M_ROOM_1', inviterUid: '111' });
  assert.equal(calls[0].uri, MULTI_URI.ack);
  assert.deepEqual(calls[0].data, { roomId: 'M_ROOM_1', inviterUid: '111', agree: true, checkToken: 'TOK_1' });
  assert.equal(r.snapshot.roomId, 'M_ROOM_1');
  // 返回了别的房间 → 失败
  const m = makeClient({ handler: () => snapPayload({ info: { roomId: 'OTHER' }, snapshot: { roomId: 'OTHER' } }) });
  await assert.rejects(() => m.client.join({ roomId: 'M_ROOM_1', inviterUid: '111' }),
    (e) => e.roomIdMismatch === true && e.code === 'ELT_API');
  // success=false → 失败
  const s = makeClient({ handler: () => snapPayload({ data: { success: false } }) });
  await assert.rejects(() => s.client.join({ roomId: 'M_ROOM_1', inviterUid: '111' }), (e) => /success=false/.test(e.message));
  // inviterUid 非纯数字 / 缺 roomId → 本地拒绝
  await assert.rejects(() => client.join({ roomId: 'M_ROOM_1', inviterUid: 'U1' }), (e) => e.code === 'ELT_INVITE');
  await assert.rejects(() => client.join({ inviterUid: '111' }), (e) => e.code === 'EINVAL');
});

// ---------- status / heartbeat / exit ----------

test('multi.status：空参 POST；返回 active/status/snapshot/permission；roomClosed → active=false', async () => {
  const { client, calls } = makeClient({
    handler: () => ({ ...snapPayload(), data: { ...snapPayload().data, status: 'RECONNECT_SUCCESS' } }),
  });
  const r = await client.status();
  assert.equal(calls[0].uri, MULTI_URI.status);
  assert.deepEqual(calls[0].data, {});
  assert.equal(r.active, true);
  assert.equal(r.status, 'RECONNECT_SUCCESS');
  assert.equal(r.snapshot.roomId, 'M_ROOM_1');
  assert.deepEqual(r.permission, { addSong: true, switchSong: true, topSong: false, specialOperate: false });

  const closed = makeClient({ handler: () => snapPayload({ info: { roomClosed: true } }) });
  assert.equal((await closed.client.status()).active, false);
  const empty = makeClient({ handler: () => ({ code: 200, data: {} }) });
  const er = await empty.client.status();
  assert.equal(er.active, false);
  assert.equal(er.snapshot, null);
  const expired = makeClient({ handler: () => ({ __throw: true, status: 200, body: { code: 488 } }) });
  await assert.rejects(() => expired.client.status(), (e) => e.code === 'ELT_EXPIRED');
});

test('multi.heartbeat：POST {roomId}；heartBeatDuration 秒数夹到 5~120，缺失为 0', async () => {
  let sec = 30;
  const { client, calls } = makeClient({ handler: () => ({ code: 200, data: { heartBeatDuration: sec, multiLtRoomSnapshot: snapPayload().data.multiLtRoomSnapshot } }) });
  const r = await client.heartbeat('M_ROOM_1');
  assert.equal(calls[0].uri, MULTI_URI.heartbeat);
  assert.deepEqual(calls[0].data, { roomId: 'M_ROOM_1' });
  assert.equal(r.heartBeatDuration, 30);
  assert.equal(r.snapshot.roomId, 'M_ROOM_1');
  sec = 2;
  assert.equal((await client.heartbeat('M_ROOM_1')).heartBeatDuration, HEARTBEAT_MIN_SEC);
  sec = 999;
  assert.equal((await client.heartbeat('M_ROOM_1')).heartBeatDuration, HEARTBEAT_MAX_SEC);
  const noSec = makeClient({ handler: () => ({ code: 200, data: {} }) });
  assert.equal((await noSec.client.heartbeat('M_ROOM_1')).heartBeatDuration, 0);
  await assert.rejects(() => client.heartbeat(''), (e) => e.code === 'EINVAL');
  const exp = makeClient({ handler: () => ({ __throw: true, status: 488, body: { code: 488 } }) });
  await assert.rejects(() => exp.client.heartbeat('M'), (e) => e.code === 'ELT_EXPIRED');
});

test('multi.exit：带 checkToken 与 exitType；success=true 才成功；exitType 校验', async () => {
  const okBody = { code: 200, data: { success: true, roomType: 'MULTI_MATCH_SONG', userSubjectId: '111' } };
  const { client, calls } = makeClient({ handler: () => okBody });
  const r = await client.exit({ roomId: 'M_ROOM_1' });
  assert.equal(calls[0].uri, MULTI_URI.exit);
  assert.deepEqual(calls[0].data, { roomId: 'M_ROOM_1', exitType: 'NORMAL_END', checkToken: 'TOK_1' });
  assert.deepEqual(r, { ok: true, roomType: 'MULTI_MATCH_SONG', userSubjectId: '111' });
  await client.exit({ roomId: 'M_ROOM_1', exitType: 'change_room' });
  assert.equal(calls[1].data.exitType, 'CHANGE_ROOM');
  await assert.rejects(() => client.exit({ roomId: 'M_ROOM_1', exitType: 'WHATEVER' }), (e) => e.code === 'EINVAL');
  const s = makeClient({ handler: () => ({ code: 200, data: { success: false } }) });
  await assert.rejects(() => s.client.exit({ roomId: 'M' }), (e) => /success=false/.test(e.message));
  const exp = makeClient({ handler: () => ({ code: 488 }) });
  await assert.rejects(() => exp.client.exit({ roomId: 'M' }), (e) => e.code === 'ELT_EXPIRED');
});

// ---------- 队列 ----------

test('multi.waitList / playedList：真实分页参数 { roomId, page } 与 songLists/page 解析（探针实测形状）', async () => {
  const realBody = {
    code: 200,
    data: {
      roomTagList: [],
      version: 1,
      page: { size: 20, cursor: '20', more: false },
      songLists: [
        {
          songInfo: {
            resourceId: 2668397359, resourceType: 1, bizId: 1412109129,
            title: '晴天', artistName: ['周杰伦'], coverUrl: 'http://p3.music.126.net/x.jpg',
            upCnt: 0, zanCnt: 0, redAndCollectCnt: 0, uped: false,
          },
          rcmdUid: 1000000002, userSubjectId: 1000000002, nickname: '甲', rcmdType: 1,
          status: 0, uped: false, liked: false, playing: null, playEnd: 0, addTime: 0, selfRcmd: true,
        },
      ],
    },
  };
  const { client, calls } = makeClient({ handler: () => realBody });
  const w = await client.waitList({ roomId: 'M_ROOM_1' });
  assert.equal(calls[0].uri, MULTI_URI.waitList);
  assert.deepEqual(calls[0].data, { roomId: 'M_ROOM_1', page: JSON.stringify({ size: 20, cursor: '' }) });
  assert.deepEqual(w.items[0], { songId: '2668397359', bizId: '1412109129', title: '晴天', artistName: '周杰伦' });
  assert.equal(w.cursor, '20');
  assert.equal(w.hasMore, false);

  // 已播列表：同一分页结构 + sort=2；cursor/size 透传到 page；旧形状（data.data.songLists）仍兼容
  await client.playedList({ roomId: 'M_ROOM_1', cursor: 'c1', size: 12 });
  assert.equal(calls[1].uri, MULTI_URI.playedList);
  assert.deepEqual(calls[1].data, { roomId: 'M_ROOM_1', sort: 2, page: JSON.stringify({ size: 12, cursor: 'c1' }) });
  const oldBody = { code: 200, data: { data: { songLists: [{ songId: 11, songBizId: 'B11', songName: '待播一', artistName: 'X' }], cursor: 'c1', hasMore: true } } };
  const old = makeClient({ handler: () => oldBody });
  const wo = await old.client.waitList({ roomId: 'M_ROOM_1' });
  assert.equal(wo.items[0].bizId, 'B11');
  assert.equal(wo.items[0].title, '待播一');
  assert.equal(wo.cursor, 'c1');
  assert.equal(wo.hasMore, true);

  const bad = makeClient({ handler: () => ({ code: 400, msg: 'param error' }) });
  await assert.rejects(() => bad.client.waitList({ roomId: 'M_ROOM_1' }), (e) => e.code === 'ELT_API' && e.upstreamCode === 400);
});

test('multi：parseSongList 解析真实 page.{cursor,more} 与 songInfo 字段（resourceId/bizId/artistName 数组）', () => {
  const r = parseSongList({
    code: 200,
    data: {
      songLists: [{ songInfo: { resourceId: 100, bizId: 200, title: 'T', artistName: ['A', 'B'] } }],
      page: { size: 20, cursor: 'next-20', more: true },
    },
  });
  assert.deepEqual(r.items, [{ songId: '100', bizId: '200', title: 'T', artistName: 'A / B' }]);
  assert.equal(r.cursor, 'next-20');
  assert.equal(r.hasMore, true);
});

// ---------- songOperate ----------

test('multi: top-level multiRoomPermission 回填快照；真实 failedMsg 进入错误文案', async () => {
  const body = snapPayload({ snapshot: { multiRoomPermission: undefined }, data: {} });
  body.data.multiRoomPermission = { addSong: true, switchSong: false, topSong: true, specialOperate: false };
  const { client } = makeClient({ handler: () => body });
  const r = await client.create({ songId: '1' });
  assert.deepEqual(r.snapshot.permission, { addSong: true, switchSong: false, topSong: true, specialOperate: false });
  const st = await client.status();
  assert.deepEqual(st.snapshot.permission, { addSong: true, switchSong: false, topSong: true, specialOperate: false });
  assert.deepEqual(st.permission, { addSong: true, switchSong: false, topSong: true, specialOperate: false });
  // 真实 song/operate 拒绝：data.failedCode + data.failedMsg（不是 failedMessage）
  const rej = makeClient({ handler: () => ({ code: 200, data: { failedCode: 10006, failedMsg: '切换的是已播完的歌曲', result: false } }) });
  await assert.rejects(() => rej.client.songOperate({ roomId: 'M', operate: 4, songId: '1', bizId: 'B' }),
    (e) => e.code === 'ELT_MULTI_OPERATE' && e.failedCode === 10006 && /切换的是已播完的歌曲/.test(e.message));
});

test('multi.songOperate ADD：bizId 固定 0、songId 必须非 0 数字、failedCode === 0 才算成功', async () => {
  const body = { code: 200, data: { failedCode: 0, multiLtRoomSnapshot: snapPayload().data.multiLtRoomSnapshot } };
  const { client, calls } = makeClient({ handler: () => body });
  const r = await client.songOperate({ roomId: 'M_ROOM_1', operate: 1, songId: '1001' });
  assert.equal(calls[0].uri, MULTI_URI.songOperate);
  assert.deepEqual(calls[0].data, { roomId: 'M_ROOM_1', operate: 1, bizId: '0', songId: '1001', checkToken: 'TOK_1' });
  assert.equal(r.ok, true);
  assert.equal(r.name, 'ADD');
  assert.equal(r.failedCode, 0);
  assert.equal(r.snapshot.roomId, 'M_ROOM_1');
  await assert.rejects(() => client.songOperate({ roomId: 'M_ROOM_1', operate: 1 }),
    (e) => e.code === 'ELT_MULTI_NO_SONG');
  // ADD 被拒（failedCode != 0，即使 result=true 也不算成功）
  const rej = makeClient({ handler: () => ({ code: 200, data: { failedCode: 3, failedMessage: 'NOPE', result: true } }) });
  await assert.rejects(() => rej.client.songOperate({ roomId: 'M', operate: 1, songId: '2' }),
    (e) => e.code === 'ELT_MULTI_OPERATE' && e.failedCode === 3 && /被拒绝/.test(e.message));
});

test('multi.songOperate SWITCH/TOP/LIKE/REMOVE：严格/宽松成功判据与 488/301 映射', async () => {
  let handler = () => ({ code: 200, data: { failedCode: 0 } });
  const { client, calls } = makeClient({ handler: () => handler() });
  // SWITCH 严格：failedCode=1 + result=true 仍失败
  handler = () => ({ code: 200, data: { failedCode: 1, result: true } });
  await assert.rejects(() => client.songOperate({ roomId: 'M', operate: 4, songId: '2', bizId: 'B2' }),
    (e) => e.code === 'ELT_MULTI_OPERATE');
  assert.deepEqual(calls[0].data, { roomId: 'M', operate: 4, bizId: 'B2', songId: '2', checkToken: 'TOK_1' });
  // LIKE 宽松：failedCode=1 + result=true 成功
  handler = () => ({ code: 200, data: { failedCode: 1, result: true } });
  const like = await client.songOperate({ roomId: 'M', operate: 3, songId: '2', bizId: 'B2' });
  assert.equal(like.ok, true);
  assert.equal(like.name, 'LIKE');
  // REMOVE 宽松：failedCode=0 成功；未给 bizId 时传空串
  handler = () => ({ code: 200, data: { failedCode: 0 } });
  const rm = await client.songOperate({ roomId: 'M', operate: 7, songId: '2' });
  assert.equal(rm.ok, true);
  assert.equal(calls[2].data.bizId, '');
  assert.equal(calls[2].data.operate, 7);
  // failedCode 488 → ELT_EXPIRED；failedCode 301 → ELT_LOGIN
  handler = () => ({ code: 200, data: { failedCode: 488 } });
  await assert.rejects(() => client.songOperate({ roomId: 'M', operate: 7, songId: '2' }), (e) => e.code === 'ELT_EXPIRED');
  handler = () => ({ code: 200, data: { failedCode: 301 } });
  await assert.rejects(() => client.songOperate({ roomId: 'M', operate: 7, songId: '2' }), (e) => e.code === 'ELT_LOGIN');
  // 非法 operate
  await assert.rejects(() => client.songOperate({ roomId: 'M', operate: 6, songId: '2' }), (e) => e.code === 'EINVAL');
  await assert.rejects(() => client.songOperate({ roomId: 'M', operate: 3, songId: 'abc' }), (e) => e.code === 'EINVAL');
});

test('multi.match：startMatch 用实测参数 { type:2, songId, checkToken }；failedType 映射 ELT_MATCH_BUSY', async () => {
  const { client, calls, tokenCalls } = makeClient({
    handler: (uri) => {
      if (uri === MULTI_URI.match) {
        return { code: 200, data: { success: true, startMatchTimeMills: 1700000000000, maxWaitTimeMills: 30000, failedType: '', existedRoomId: null } };
      }
      return { code: 200, data: {} };
    },
  });
  const r = await client.startMatch({ songId: '18861490', type: 2 });
  assert.strictEqual(calls[0].uri, MULTI_URI.match);
  assert.deepStrictEqual(calls[0].data, { type: 2, songId: '18861490', checkToken: 'TOK_1' });
  assert.strictEqual(tokenCalls.length, 1);
  assert.strictEqual(r.startedAt, 1700000000000);
  assert.strictEqual(r.maxWaitMs, 30000);
  const noSong = makeClient({ handler: () => ({ code: 200, data: { success: true } }) });
  await assert.rejects(noSong.client.startMatch({ songId: '0' }), (e) => e.code === 'ELT_MULTI_NO_SONG');
  await assert.rejects(noSong.client.startMatch({}), (e) => e.code === 'ELT_MULTI_NO_SONG');

  const busy = makeClient({ handler: () => ({ code: 200, data: { success: false, failedType: 'MULTI_MATCH_ALREADY_IN_MATCH' } }) });
  await assert.rejects(busy.client.startMatch({ songId: '18861490' }), (e) => e.code === 'ELT_MATCH_BUSY' && e.failedType === 'MULTI_MATCH_ALREADY_IN_MATCH');
});

test('multi.match：cancelMatch 用 checkToken 且 result=true；acknowledgeMatch 用 inviterUid=0 且校验快照 roomId', async () => {
  const { client, calls } = makeClient({
    handler: (uri) => {
      if (uri === MULTI_URI.matchCancel) return { code: 200, data: { result: true } };
      if (uri === MULTI_URI.ack) return snapPayload();
      return { code: 200, data: {} };
    },
  });
  const cancel = await client.cancelMatch();
  assert.strictEqual(cancel.cancelled, true);
  assert.strictEqual(calls[0].uri, MULTI_URI.matchCancel);
  assert.strictEqual(calls[0].data.checkToken, 'TOK_1');

  const res = await client.acknowledgeMatch({ roomId: 'M_ROOM_1' });
  assert.strictEqual(res.snapshot.roomId, 'M_ROOM_1');
  assert.deepStrictEqual(calls[1].data, { roomId: 'M_ROOM_1', inviterUid: '0', agree: true, checkToken: 'TOK_2' });
  await assert.rejects(client.acknowledgeMatch({ roomId: 'OTHER' }), (e) => e.roomIdMismatch === true);
  await assert.rejects(client.acknowledgeMatch({ roomId: '' }), (e) => e.code === 'EINVAL');
});
