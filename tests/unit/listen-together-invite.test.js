'use strict';
/**
 * 一起听邀请解析单测（tests/unit/listen-together-invite.test.js）
 * 全部纯本地：classifyInvite / extractInvitesFromPrivateMessages 纯函数 + lt.invites.scan 用 mock netease。
 */
const test = require('node:test');
const assert = require('node:assert');
const {
  classifyInvite, extractInvitesFromPrivateMessages, extractUrlsFromText, normalizeTimeMs,
  MAX_INVITES, MAX_INVITE_AGE_MS, MAX_SCAN_DEPTH,
} = require('../../lib/listen-together-invite');
const { createRegistry } = require('../../ops/registry');
const ltOps = require('../../ops/listen-together/ops');

const DUO = 'https://st.music.163.com/listen-together/share/?songId=555&roomId=room_AbC-123&inviterId=123456789';
const MULTI = 'https://st.music.163.com/listen-together/multishare/index.html?roomId=roomM_1&inviterUid=123456789&isFLT=false';

// ---------- classifyInvite ----------
test('classifyInvite：双人网页长链（含分享文案 / music.163.com / inviterUid 别名 / 查询串片段）', () => {
  assert.deepStrictEqual(classifyInvite(DUO), {
    kind: 'duo', roomId: 'room_AbC-123', inviterUid: '123456789', songId: '555', source: 'web',
  });
  const inText = classifyInvite(`来一起听 ${DUO} 超好听`);
  assert.strictEqual(inText.kind, 'duo');
  assert.strictEqual(inText.roomId, 'room_AbC-123');
  const alt = classifyInvite('https://music.163.com/listen-together/share?roomId=R9&inviterUid=10001');
  assert.strictEqual(alt.kind, 'duo');
  assert.strictEqual(alt.inviterUid, '10001');
  assert.strictEqual(alt.songId, '', '缺 songId 时为空串');
  const frag = classifyInvite('?roomId=R7&inviterId=10002');
  assert.strictEqual(frag.kind, 'duo');
  assert.strictEqual(frag.roomId, 'R7');
  // &amp; 转义
  const amp = classifyInvite('https://st.music.163.com/listen-together/share/?roomId=R8&amp;inviterId=10003&amp;songId=42');
  assert.strictEqual(amp.inviterUid, '10003');
  assert.strictEqual(amp.songId, '42');
  // 非数字 songId 丢弃但不拒绝
  const badSong = classifyInvite('https://st.music.163.com/listen-together/share/?roomId=R8&inviterId=10003&songId=abc');
  assert.strictEqual(badSong.kind, 'duo');
  assert.strictEqual(badSong.songId, '');
});

test('classifyInvite：多人网页链（isFLT=false 接受；isFLT=true/1 拒绝）', () => {
  const r = classifyInvite(MULTI);
  assert.deepStrictEqual(r, { kind: 'multi', roomId: 'roomM_1', inviterUid: '123456789', songId: '', source: 'web' });
  // 不带 isFLT / 带 isFLT=false 都接受；isFLT 缺失视作多人邀请
  assert.strictEqual(classifyInvite('https://st.music.163.com/listen-together/multishare/index.html?roomId=roomM_1&inviterUid=10001').kind, 'multi');
  assert.strictEqual(classifyInvite('https://st.music.163.com/listen-together/multishare?roomId=roomM_1&inviterUid=10001').kind, 'multi');
  for (const bad of ['true', 'TRUE', '1', 'yes']) {
    const x = classifyInvite(`https://st.music.163.com/listen-together/multishare/index.html?roomId=roomM_1&inviterUid=10001&isFLT=${bad}`);
    assert.strictEqual(x.kind, 'invalid', `isFLT=${bad} 应拒绝`);
    assert.strictEqual(x.reason, 'flt');
  }
  // 双人链上带 isFLT=true 也拒绝（跟听业务）
  assert.strictEqual(classifyInvite(`${DUO}&isFLT=true`).reason, 'flt');
});

test('classifyInvite：orpheus 深链（双人 / 多人 / 只解析不执行）', () => {
  const duo = classifyInvite('orpheus://nm/listenTogether/joinRoom?roomId=roomDeep_1&inviterId=123456789&songId=88');
  assert.deepStrictEqual(duo, { kind: 'duo', roomId: 'roomDeep_1', inviterUid: '123456789', songId: '88', source: 'deep' });
  const multi = classifyInvite('orpheus://nm/multiListenTogether/joinRoom?roomId=roomMulti_1&inviterUid=123456789');
  assert.deepStrictEqual(multi, { kind: 'multi', roomId: 'roomMulti_1', inviterUid: '123456789', songId: '', source: 'deep' });
  const multiFlt = classifyInvite('orpheus://nm/multiListenTogether/joinRoom?roomId=roomMulti_1&inviterUid=123456789&isFLT=true');
  assert.strictEqual(multiFlt.reason, 'flt');
  const unknown = classifyInvite('orpheus://nm/song?id=123');
  assert.strictEqual(unknown.kind, 'invalid');
  assert.strictEqual(unknown.reason, 'deep_link');
  const noRoom = classifyInvite('orpheus://nm/listenTogether/joinRoom?inviterId=123456789');
  assert.strictEqual(noRoom.reason, 'room');
  assert.match(noRoom.message, /roomId \/ inviterId/);
});

test('classifyInvite：真实 type23 邀请卡的 orpheus 嵌套包装（open?url1= → open?url1= → joinRoom）', () => {
  const deep = 'orpheus://nm/multiListenTogether/joinRoom?roomId=roomWrap_1&inviterId=1000000002';
  const mid = `orpheus://open?url1=${encodeURIComponent(deep)}&url2=${encodeURIComponent('https://st.music.163.com/app-upgrade/index/index.html?type=1')}`;
  const outer = `orpheus://open?url1=${encodeURIComponent(mid)}&url2=${encodeURIComponent('https://st.music.163.com/app-upgrade/index/index.html?type=1')}`;
  assert.deepStrictEqual(classifyInvite(outer), {
    kind: 'multi', roomId: 'roomWrap_1', inviterUid: '1000000002', songId: '', source: 'deep',
  });
  // 包装层里只有非邀请链接 → 仍拒绝
  const decoy = `orpheus://open?url1=${encodeURIComponent('orpheus://nm/song?id=1')}&url2=${encodeURIComponent('https://st.music.163.com/app-upgrade/index/index.html')}`;
  assert.strictEqual(classifyInvite(decoy).reason, 'deep_link');
  // 包装层里嵌 isFLT=true 仍拒绝
  const fltDeep = 'orpheus://nm/multiListenTogether/joinRoom?roomId=roomWrap_1&inviterId=1000000002&isFLT=true';
  const fltMid = `orpheus://open?url1=${encodeURIComponent(fltDeep)}`;
  const fltOuter = `orpheus://open?url1=${encodeURIComponent(fltMid)}`;
  assert.strictEqual(classifyInvite(fltOuter).reason, 'flt');
});

test('classifyInvite：恶意 / 非白名单 URL 一律拒绝', () => {
  const cases = [
    ['https://evil.com/listen-together/share/?roomId=R1&inviterId=123', 'host'],
    ['https://st.music.163.com.evil.com/listen-together/share/?roomId=R1&inviterId=123', 'host'],
    ['https://st.music.163.com@evil.com/listen-together/share/?roomId=R1&inviterId=123', 'host'],
    ['https://evil.com/?u=https://st.music.163.com/listen-together/share/?roomId=R1&inviterId=123', 'host'],
    ['https://st.music.163.com:8443/listen-together/share/?roomId=R1&inviterId=123', 'host'],
    ['http://st.music.163.com/listen-together/share/?roomId=R1&inviterId=123', 'protocol'],
    ['https://user:pass@st.music.163.com/listen-together/share/?roomId=R1&inviterId=123', 'bad_url'],
    ['https://st.music.163.com/other/path?roomId=R1&inviterId=123', 'path'],
    ['https://st.music.163.com/listen-together/share/extra?roomId=R1&inviterId=123', 'path'],
    ['https://st.music.163.com/listen-together/share/?roomId=../etc&inviterId=123', 'room'],
    ['https://st.music.163.com/listen-together/share/?roomId=' + 'a'.repeat(129) + '&inviterId=123', 'room'],
    ['https://st.music.163.com/listen-together/share/?roomId=R1&inviterId=abc', 'inviter'],
    ['https://st.music.163.com/listen-together/share/?roomId=R1&inviterId=' + '1'.repeat(25), 'inviter'],
    ['https://st.music.163.com/listen-together/share/?roomId=R1&inviterId=123.45', 'inviter'],
    ['https://st.music.163.com/listen-together/share/?roomId=R1', 'inviter'],
    ['javascript:alert(1)//st.music.163.com/listen-together/share/?roomId=R1&inviterId=123', 'unrecognized'],
    ['', 'empty'],
    ['   ', 'empty'],
  ];
  for (const [input, reason] of cases) {
    const r = classifyInvite(input);
    assert.strictEqual(r.kind, 'invalid', `应拒绝: ${input}`);
    assert.strictEqual(r.reason, reason, `原因不对: ${input} → ${JSON.stringify(r)}`);
    assert.ok(r.message && typeof r.message === 'string');
  }
  // 缺少 inviterId 时沿用原有报错文案（roomId / inviterId 都要）
  assert.match(classifyInvite('https://st.music.163.com/listen-together/share/?roomId=R1').message, /roomId \/ inviterId/);
  // 缺 roomId
  assert.match(classifyInvite('https://st.music.163.com/listen-together/share/?inviterId=123').message, /roomId \/ inviterId/);
});

test('extractUrlsFromText：只取候选链接、去重、不上网', () => {
  const urls = extractUrlsFromText(`A ${DUO}。还有 orpheus://nm/listenTogether/joinRoom?roomId=R&inviterId=1 和 ${DUO}`);
  assert.strictEqual(urls.length, 2);
  assert.strictEqual(urls[0], DUO);
  assert.match(urls[1], /^orpheus:\/\//);
});

test('normalizeTimeMs：秒 / 毫秒 / 非法值', () => {
  assert.strictEqual(normalizeTimeMs(1766100000), 1766100000000);
  assert.strictEqual(normalizeTimeMs(1766100000000), 1766100000000);
  assert.strictEqual(normalizeTimeMs('1766100000'), 1766100000000);
  assert.strictEqual(normalizeTimeMs(0), 0);
  assert.strictEqual(normalizeTimeMs(-5), 0);
  assert.strictEqual(normalizeTimeMs('abc'), 0);
  assert.strictEqual(normalizeTimeMs(null), 0);
});

// ---------- 真实 type23 私信样本形状 ----------
// 用真实当前时间：lt.invites.scan 内部用 Date.now() 做过期过滤（>7 天丢弃），样本时间必须贴近现在
const NOW = Date.now();
const ROOM_43 = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';   // 约 43 位房间 id（与线上长度一致）

function type23Sample(over = {}) {
  return {
    id: 900001,
    fromUser: { userId: 222222222, nickname: '好友昵称' },
    toUser: { userId: 999, nickname: '我的昵称' },
    type: 23,
    time: NOW - 60 * 1000,
    msg: JSON.stringify({
      title: '邀请你一起听',
      nativeUrl: `orpheus://nm/listenTogether/joinRoom?roomId=${ROOM_43}&inviterId=222222222`,
      url1: `https://st.music.163.com/listen-together/share/?songId=778899&roomId=${ROOM_43}&inviterId=222222222`,
      url2: '',
    }),
    ...over,
  };
}

test('extractInvitesFromPrivateMessages：真实 type23 样本（JSON 字符串里的 nativeUrl + url1 去重合并 songId）', () => {
  const r = extractInvitesFromPrivateMessages([type23Sample()], '999', NOW);
  assert.strictEqual(r.length, 1);
  assert.deepStrictEqual(r[0], {
    kind: 'duo', roomId: ROOM_43, inviterUid: '222222222', songId: '778899', time: NOW - 60 * 1000, source: 'deep',
  });
  // 不返回任何私信原文 / 昵称
  const json = JSON.stringify(r);
  assert.ok(!json.includes('好友昵称') && !json.includes('邀请你一起听') && !json.includes('orpheus'));
});

test('extractInvitesFromPrivateMessages：type0 文本私信里的链接也认；type23 多人邀请识别为 multi', () => {
  const textMsg = { id: 1, fromUser: { userId: 222 }, type: 0, time: NOW - 1000, msg: `来一起听 ${DUO}` };
  const multiMsg = {
    id: 2, fromUser: { userId: 333 }, type: 23, time: NOW - 2000,
    msgBody: JSON.stringify({
      nativeUrl: 'orpheus://nm/multiListenTogether/joinRoom?roomId=multiRoom_9&inviterUid=333',
      url1: 'https://st.music.163.com/listen-together/multishare/index.html?roomId=multiRoom_9&inviterUid=333&isFLT=false',
    }),
  };
  const r = extractInvitesFromPrivateMessages([textMsg, multiMsg], '999', NOW);
  // 多人 deep + multi web 同 (kind,roomId,inviter) 去重为 1 条
  assert.strictEqual(r.length, 2);
  assert.strictEqual(r[0].kind, 'duo');
  assert.strictEqual(r[0].roomId, 'room_AbC-123');
  assert.strictEqual(r[0].songId, '555');
  assert.strictEqual(r[1].kind, 'multi');
  assert.strictEqual(r[1].roomId, 'multiRoom_9');
  assert.strictEqual(r[1].inviterUid, '333');
  assert.strictEqual(r[1].source, 'deep');
});

test('extractInvitesFromPrivateMessages：真实 type23 卡片 generalMsg.nativeUrl 嵌套包装可提取，自己发的不算', () => {
  const deep = 'orpheus://nm/multiListenTogether/joinRoom?roomId=roomCard_9&inviterId=222';
  const mid = `orpheus://open?url1=${encodeURIComponent(deep)}&url2=${encodeURIComponent('https://st.music.163.com/app-upgrade/index/index.html?type=1')}`;
  const outer = `orpheus://open?url1=${encodeURIComponent(mid)}&url2=${encodeURIComponent('https://st.music.163.com/app-upgrade/index/index.html?type=1')}`;
  const card = {
    fromUser: { userId: 222 }, toUser: { userId: 999 }, time: NOW - 1000,
    msg: JSON.stringify({ type: 23, msg: '邀请你一起听', generalMsg: { nativeUrl: outer }, pushMsg: outer }),
  };
  assert.deepStrictEqual(extractInvitesFromPrivateMessages([card], '999', NOW), [
    { kind: 'multi', roomId: 'roomCard_9', inviterUid: '222', songId: '', time: NOW - 1000, source: 'deep' },
  ]);
  assert.deepStrictEqual(extractInvitesFromPrivateMessages([card], '222', NOW), []);
});

test('extractInvitesFromPrivateMessages：跳过自己发的消息、跳过恶意链接', () => {
  const mine = type23Sample({ id: 11, fromUser: { userId: '999' } });
  const evil = { id: 12, fromUser: { userId: 444 }, time: NOW - 1000, msg: 'https://evil.com/listen-together/share/?roomId=R1&inviterId=444' };
  const flt = { id: 13, fromUser: { userId: 444 }, time: NOW - 1000, msg: 'https://st.music.163.com/listen-together/multishare/index.html?roomId=M9&inviterUid=444&isFLT=true' };
  assert.deepStrictEqual(extractInvitesFromPrivateMessages([mine, evil, flt], 999, NOW), []);
  // 数字 / 字符串 uid 归一化比较
  assert.deepStrictEqual(extractInvitesFromPrivateMessages([type23Sample({ fromUser: { userId: 999 } })], '999', NOW), []);
});

test('extractInvitesFromPrivateMessages：按 (kind, roomId, inviter) 去重，最多 5 条，时间倒序', () => {
  const msgs = [];
  for (let i = 1; i <= 8; i++) {
    msgs.push({
      id: i, fromUser: { userId: 1000 + i }, type: 0, time: NOW - i * 10000,
      msg: `https://st.music.163.com/listen-together/share/?roomId=room-${i}&inviterId=${1000 + i}`,
    });
  }
  // 与 room-8 重复的一条更早消息（旧 URL 形式）→ 去重后保留最新时间（NOW - 80000）
  msgs.push({ id: 99, fromUser: { userId: 1008 }, type: 0, time: NOW - 900000, msg: 'https://music.163.com/listen-together/share/?roomId=room-8&inviterId=1008' });
  const r = extractInvitesFromPrivateMessages(msgs, '999', NOW);
  assert.strictEqual(r.length, MAX_INVITES);
  assert.deepStrictEqual(r.map((x) => x.roomId), ['room-1', 'room-2', 'room-3', 'room-4', 'room-5']);
  for (let i = 1; i < r.length; i++) assert.ok(r[i - 1].time >= r[i].time, '应按时间倒序');
  const dup = r.find((x) => x.roomId === 'room-5');
  assert.strictEqual(dup.time, NOW - 50000);
  // 不去重时 room-8 也是新消息：验证去重后只出现一次（放宽取 10 条上限前先看长度上限）
  const rAll = extractInvitesFromPrivateMessages(msgs, '999'); // 不传 now：不做年龄过滤
  assert.strictEqual(rAll.length, 5);
  assert.strictEqual(rAll.filter((x) => x.roomId === 'room-8').length, 0, 'room-8 只排第 8 新，被截断在 5 条之外');
});

test('extractInvitesFromPrivateMessages：去重保留最新时间（数据乱序 / 秒级时间戳）', () => {
  const older = { fromUser: { userId: 222 }, msg: `https://st.music.163.com/listen-together/share/?roomId=dupRoom&inviterId=222`, time: Math.round((NOW - 200000) / 1000) }; // 秒
  const newer = { fromUser: { userId: 222 }, msg: `https://st.music.163.com/listen-together/share/?roomId=dupRoom&inviterId=222`, time: NOW - 1000 };
  const r = extractInvitesFromPrivateMessages([newer, older], '999', NOW);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].time, NOW - 1000);
});

test('extractInvitesFromPrivateMessages：now 有效时丢弃 >7 天的旧邀请、把未来时间戳夹到 now；无时间戳保留为 0', () => {
  const old = { fromUser: { userId: 222 }, time: NOW - MAX_INVITE_AGE_MS - 1000, msg: 'https://st.music.163.com/listen-together/share/?roomId=oldRoom&inviterId=222' };
  const future = { fromUser: { userId: 223 }, time: NOW + 3600000, msg: 'https://st.music.163.com/listen-together/share/?roomId=futureRoom&inviterId=223' };
  const noTime = { fromUser: { userId: 224 }, msg: 'https://st.music.163.com/listen-together/share/?roomId=noTimeRoom&inviterId=224' };
  const r = extractInvitesFromPrivateMessages([old, future, noTime], '999', NOW);
  assert.deepStrictEqual(r.map((x) => x.roomId), ['futureRoom', 'noTimeRoom']);
  assert.strictEqual(r[0].time, NOW);
  assert.strictEqual(r[1].time, 0);
  // 不传 now 时不做年龄过滤
  const r2 = extractInvitesFromPrivateMessages([old, future], '999');
  assert.strictEqual(r2.length, 2);
});

test('extractInvitesFromPrivateMessages：有界递归（深度上限 / 超长文本 / 畸形 JSON 不炸）', () => {
  // 深嵌套对象里的邀请：在扫描字段内、深度在限制内能找到
  const shallow = { fromUser: { userId: 222 }, time: NOW, body: { a: { b: { url: 'https://st.music.163.com/listen-together/share/?roomId=deepOk&inviterId=222' } } } };
  assert.strictEqual(extractInvitesFromPrivateMessages([shallow], '999', NOW)[0].roomId, 'deepOk');
  // 超过深度上限：找不到
  let nested = 'https://st.music.163.com/listen-together/share/?roomId=tooDeep&inviterId=222';
  for (let i = 0; i < MAX_SCAN_DEPTH + 3; i++) nested = { x: nested };
  const tooDeep = { fromUser: { userId: 222 }, time: NOW, msg: nested };
  assert.deepStrictEqual(extractInvitesFromPrivateMessages([tooDeep], '999', NOW), []);
  // 畸形 JSON 字符串（以 { 开头但解析失败）按文本处理，不抛错
  const broken = { fromUser: { userId: 222 }, time: NOW, msg: `{bad json https://st.music.163.com/listen-together/share/?roomId=brokenJson&inviterId=222` };
  assert.strictEqual(extractInvitesFromPrivateMessages([broken], '999', NOW)[0].roomId, 'brokenJson');
  // 非数组 / 垃圾输入
  assert.deepStrictEqual(extractInvitesFromPrivateMessages(null, '999', NOW), []);
  assert.deepStrictEqual(extractInvitesFromPrivateMessages([null, 1, 'x', {}], '999', NOW), []);
  // 超长文本不拖死：截断后仍不抛错
  const huge = { fromUser: { userId: 222 }, time: NOW, msg: 'x'.repeat(20000) + DUO };
  assert.deepStrictEqual(extractInvitesFromPrivateMessages([huge], '999', NOW), []);
});

// ---------- ops：lt.invites.scan ----------
function makeScanCtx(over = {}) {
  const calls = [];
  const netease = {
    calls,
    loginStatus: () => Promise.resolve(over.login || { loggedIn: true, userId: '999' }),
    call: (mod, q) => {
      calls.push([mod, q]);
      const h = (over.handlers || {})[mod];
      if (typeof h === 'function') return Promise.resolve(h(q));
      if (h !== undefined) return Promise.resolve(h);
      return Promise.resolve({ code: 200 });
    },
  };
  const ctx = { netease, ...(over.ctx || {}) };
  const ops = createRegistry(ctx);
  for (const def of ltOps) ops.define(def);
  return { ops, calls, netease };
}

function contactList(uids) {
  return { code: 200, msgs: uids.map((u, i) => ({ userId: u, nickname: '联系人' + i, lastMsg: '保密原文' })) };
}

test('lt.invites.scan：只扫描最近 5 个联系人（跳过自己），只返回结构化邀请，不回传私信原文', async () => {
  const uids = [999, 1001, 1002, 1003, 1004, 1005, 1006, 1007];
  const history = (uid) => ({
    code: 200,
    msgs: uid === '1001' || uid === '1002' ? [type23Sample({
      fromUser: { userId: uid, nickname: '绝密昵称' },
      msg: JSON.stringify({
        nativeUrl: `orpheus://nm/listenTogether/joinRoom?roomId=roomFrom${uid}&inviterId=${uid}`,
        title: '绝密原文标题',
      }),
    })] : [{ id: 1, fromUser: { userId: uid }, time: NOW, msg: '普通聊天：绝密原文内容' }],
  });
  const { ops, calls } = makeScanCtx({
    handlers: { msg_private: contactList(uids), msg_private_history: (q) => history(q.uid) },
  });
  const r = await ops.run('lt.invites.scan', {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.scannedContacts, 5, '最多扫 5 个联系人（且跳过自己）');
  assert.ok(r.data.invites.length >= 1);
  const roomIds = r.data.invites.map((x) => x.roomId).sort();
  assert.deepStrictEqual(roomIds, ['roomFrom1001', 'roomFrom1002']);
  // 历史消息只查了前 5 个非本人联系人
  const histCalls = calls.filter(([m]) => m === 'msg_private_history');
  assert.deepStrictEqual(histCalls.map(([, q]) => q.uid), ['1001', '1002', '1003', '1004', '1005']);
  assert.deepStrictEqual(histCalls[0][1], { uid: '1001', limit: 30, before: 0 });
  assert.deepStrictEqual(calls[0], ['msg_private', { offset: 0, limit: 30 }]);
  // 返回结果不含私信原文 / 昵称
  const out = JSON.stringify(r);
  for (const secret of ['绝密昵称', '绝密原文标题', '绝密原文内容', '保密原文', '联系人0']) {
    assert.ok(!out.includes(secret), `不应回传原始内容: ${secret}`);
  }
  for (const it of r.data.invites) {
    assert.deepStrictEqual(Object.keys(it).sort(), ['inviterUid', 'kind', 'roomId', 'songId', 'source', 'time']);
  }
  assert.strictEqual(typeof r.data.scannedAt, 'number');
  assert.strictEqual(typeof r.data.scannedMessages, 'number');
});

test('lt.invites.scan：未启用 → ELT_DISABLED，不发任何请求', async () => {
  const { ops, calls } = makeScanCtx({ ctx: { listenTogether: { snapshot: () => ({ enabled: false }) } } });
  const r = await ops.run('lt.invites.scan', {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'ELT_DISABLED');
  assert.strictEqual(calls.length, 0);
});

test('lt.invites.scan：未登录 → ELT_LOGIN；msg_private 301 → ELT_LOGIN', async () => {
  const a = makeScanCtx({ login: { loggedIn: false, error: 'cookie 中缺少 MUSIC_U' } });
  const r1 = await a.ops.run('lt.invites.scan', {});
  assert.strictEqual(r1.ok, false);
  assert.strictEqual(r1.code, 'ELT_LOGIN');
  const b = makeScanCtx({ handlers: { msg_private: { code: 301, msg: '需要登录' } } });
  const r2 = await b.ops.run('lt.invites.scan', {});
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(r2.code, 'ELT_LOGIN');
  assert.match(r2.error, /301/);
});

test('lt.invites.scan：单个联系人历史失败只记 warning 并继续；容错 data/records 响应形状', async () => {
  const { ops } = makeScanCtx({
    handlers: {
      msg_private: { code: 200, data: { msgs: [{ id: 1001 }, { id: 1002 }, { id: '1003' }] } },
      msg_private_history: (q) => {
        if (q.uid === '1001') return { code: 500, msg: 'busy' };
        if (q.uid === '1002') return { code: 200, records: [type23Sample({ fromUser: { userId: 1002 } })] };
        return Promise.reject(new Error('connect ECONNRESET'));
      },
    },
  });
  const r = await ops.run('lt.invites.scan', {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.invites.length, 1);
  assert.strictEqual(r.data.warnings.length, 2);
  assert.ok(r.data.warnings.every((w) => typeof w === 'string' && !w.includes('保密')));
});

test('lt.invites.scan：空联系人 / 没有邀请时返回空列表', async () => {
  const { ops } = makeScanCtx({ handlers: { msg_private: { code: 200, msgs: [] } } });
  const r = await ops.run('lt.invites.scan', {});
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.data.invites, []);
  assert.strictEqual(r.data.scannedContacts, 0);
  assert.strictEqual(r.data.scannedMessages, 0);
});

// ---------- ops：lt.invite.contacts ----------
test('lt.invite.contacts：未启用 → ELT_DISABLED，不发任何请求（含 loginStatus / msg_private）', async () => {
  const { ops, netease } = makeScanCtx({ ctx: { listenTogether: { snapshot: () => ({ enabled: false }) } } });
  let loginCalls = 0;
  const orig = netease.loginStatus;
  netease.loginStatus = (...a) => { loginCalls += 1; return orig(...a); };
  const r = await ops.run('lt.invite.contacts', {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'ELT_DISABLED');
  assert.match(r.error, /listenTogether\.enabled/);
  assert.strictEqual(loginCalls, 0, '未启用时不应查询登录态');
  assert.strictEqual(netease.calls.length, 0, '未启用时不应调用 msg_private');
});

test('lt.invite.contacts：最近联系人只返回 uid 与昵称（跳过自己），不回传私信内容', async () => {
  const { ops, calls } = makeScanCtx({ handlers: { msg_private: contactList([999, 1001, 1002]) } });
  const r = await ops.run('lt.invite.contacts', {});
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.data.contacts, [
    { uid: '1001', nickname: '联系人1' },
    { uid: '1002', nickname: '联系人2' },
  ]);
  assert.strictEqual(r.data.count, 2);
  assert.deepStrictEqual(calls, [['msg_private', { offset: 0, limit: 20 }]]);
  assert.ok(!JSON.stringify(r).includes('保密原文'), '不应回传私信原文');
});

test('lt.invite.contacts / lt.invites.scan：上游拒绝值是无 message 的纯对象时文案不含 undefined', async () => {
  // invite.contacts：msg_private 拒绝 {} → 回退「未知错误」
  {
    const { ops } = makeScanCtx({ handlers: { msg_private: () => Promise.reject({}) } });
    const r = await ops.run('lt.invite.contacts', {});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'ELT_API');
    assert.match(r.error, /读取私信联系人失败：未知错误/);
    assert.ok(!r.error.includes('undefined'));
  }
  // invite.contacts：只有 code 的纯对象 → 用 code 作为文案
  {
    const { ops } = makeScanCtx({ handlers: { msg_private: () => Promise.reject({ code: 'ECONNRESET' }) } });
    const r = await ops.run('lt.invite.contacts', {});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'ELT_API');
    assert.match(r.error, /ECONNRESET/);
    assert.ok(!r.error.includes('undefined'));
  }
  // invites.scan：loginStatus 拒绝 {} → ELT_LOGIN 且文案无 undefined
  {
    const { ops } = makeScanCtx({ login: Promise.reject({}) });
    const r = await ops.run('lt.invites.scan', {});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'ELT_LOGIN');
    assert.match(r.error, /查询登录状态失败：未知错误/);
    assert.ok(!r.error.includes('undefined'));
  }
  // invites.scan：msg_private 拒绝 {} → ELT_API 且文案无 undefined
  {
    const { ops } = makeScanCtx({ handlers: { msg_private: () => Promise.reject({}) } });
    const r = await ops.run('lt.invites.scan', {});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'ELT_API');
    assert.match(r.error, /读取私信联系人失败：未知错误/);
    assert.ok(!r.error.includes('undefined'));
  }
  // invites.scan：msg_private_history 拒绝 {} → warning 回退「未知错误」，不含 undefined
  {
    const { ops } = makeScanCtx({
      handlers: { msg_private: contactList([1001, 1002]), msg_private_history: () => Promise.reject({}) },
    });
    const r = await ops.run('lt.invites.scan', {});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.data.warnings.length, 2);
    for (const w of r.data.warnings) {
      assert.ok(!w.includes('undefined'), w);
      assert.match(w, /未知错误/);
    }
  }
});
