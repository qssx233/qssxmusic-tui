'use strict';
/**
 * 云信 IM 桥 / 聊天消息单测（tests/unit/listen-together-im.test.js）
 * 注入 mock SDK / precheck / fetchToken / httpSend / fetchHistory，不发任何真实请求。
 * 覆盖：消息归一（文本 / 30005 成员变更 / 20000 播放指令）、去重键、历史解析、
 *       HTTP 发送 / 凭证接口参数、SDK 不可用或连接失败降级、历史轮询降级、断线退避重连、凭证零泄露。
 */
const test = require('node:test');
const assert = require('node:assert');
const {
  ListenTogetherIM, normalizeImMessage, normalizeSendTarget, extractHistoryText,
  normalizeHistoryRecord, parseHistoryResponse, fetchMultiChatHistory,
  dedupeKey, chatSendError, defaultHttpSend, defaultFetchToken, orderAddrs, probeTlsAddr,
  parseLbsAddrs, defaultFetchLbsAddrs, buildChatExt, defaultFetchProfile,
  NIM_APP_KEY, TOKEN_URI, SEND_URI, TEXT_MAX_LEN,
} = require('../../lib/listen-together-im');
const { MULTI_URI } = require('../../lib/listen-together-multi');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET_ACC = 'ACC_9f8e7d6c5b';
const SECRET_TOK = 'TOKEN_0123456789abcdef0123456789ab';

function makeFakeSdk(opts = {}) {
  const sdk = { instances: [], destroyed: 0 };
  sdk.getInstance = (o) => {
    const inst = {
      opts: o,
      disconnectCalls: 0,
      sendTextCalls: [],
      sendTextArgs: [],
      sendText(arg) {
        inst.sendTextCalls.push(arg.text);
        inst.sendTextArgs.push(arg);
        if (opts.sendText) return opts.sendText({ text: arg.text, custom: arg.custom, done: arg.done, inst });
        setImmediate(() => arg.done(null, { msg_type_: 0 }));
      },
      disconnect() { inst.disconnectCalls += 1; },
    };
    sdk.instances.push(inst);
    if (!opts.noAutoConnect) setImmediate(() => { if (typeof o.onconnect === 'function') o.onconnect(); });
    return inst;
  };
  sdk.onDestroy = () => { sdk.destroyed += 1; };
  return sdk;
}

function makeIm(over = {}) {
  const cfg = { im: true, multi: true, ...(over.cfg || {}) };
  const fetchTokenCalls = [];
  const httpSendCalls = [];
  const historyCalls = [];
  const sdk = over.sdk || makeFakeSdk();
  const deps = {
    config: { load: () => ({ listenTogether: cfg }) },
    logger: { child: () => ({ info() {}, warn() {}, debug() {}, error() {} }) },
    loadSdk: over.loadSdk || (async () => sdk),
    precheck: over.precheck || (async () => true),
    fetchToken: over.fetchToken || (async (a) => {
      fetchTokenCalls.push(a);
      return { accId: SECRET_ACC, token: SECRET_TOK, addr: ['link-b.example.com:443', 'chatwl-a.example.com:443'] };
    }),
    fetchLbs: over.fetchLbs || (async () => []),
    httpSend: over.httpSend || (async (a) => { httpSendCalls.push(a); return { ok: true, via: 'http' }; }),
    fetchHistory: over.fetchHistory || (async (a) => {
      historyCalls.push(a);
      return { ok: true, messages: [], cursor: '', hasMore: false, total: 0 };
    }),
    historyPollMs: over.historyPollMs || 60000,
    connectTimeoutMs: over.connectTimeoutMs || 500,
    precheckTimeoutMs: 200,
    reconnectBackoff: over.reconnectBackoff || [15, 15],
    idleMs: over.idleMs !== undefined ? over.idleMs : 60000,
    nickname: over.nickname || 'tester',
    ...(over.fetchProfile ? { fetchProfile: over.fetchProfile } : {}),
    ...(over.netease ? { netease: over.netease } : {}),
  };
  const im = new ListenTogetherIM(deps);
  return { im, sdk, fetchTokenCalls, httpSendCalls, historyCalls, cfg };
}

// ---------- 纯函数：消息归一 ----------

test('normalizeImMessage：文本消息（msg_type_===0）从 msg_body_ / msg_attach_ 取文本并归一发送者', () => {
  const m = normalizeImMessage({
    msg_type_: 0, from_id_: '222', from_nick_: '小红', timetag_: 1700000000123,
    idServer: 'srv-1', client_msg_id_: 'cli-1',
    msg_body_: JSON.stringify({ msg: '大家好', msgType: 0 }),
    msg_setting_: { ext_: { clientExt: { clientMsgId: 'ext-1' }, serverExt: { nickname: 'nick-ext' } } },
  });
  assert.equal(m.kind, 'text');
  assert.equal(m.text, '大家好');
  assert.equal(m.sendUid, '222');
  assert.equal(m.nickname, '小红');
  assert.equal(m.sendTime, 1700000000123);
  assert.equal(m.msgId, 'srv-1');
  assert.equal(m.clientMsgId, 'ext-1');

  // 文本在 msg_attach_；昵称来自 serverExt.nickname；idServer 缺失时 msgId 退回 client_msg_id_
  const m2 = normalizeImMessage({
    msg_type_: 0, from_id_: '333', timetag_: 5, client_msg_id_: 'c-2',
    msg_attach_: JSON.stringify({ text: 'hi' }),
    msg_setting_: { ext_: { serverExt: { nickname: 'ext-nick' } } },
  });
  assert.equal(m2.text, 'hi');
  assert.equal(m2.nickname, 'ext-nick');
  assert.equal(m2.msgId, 'c-2');
  assert.equal(m2.clientMsgId, 'c-2');

  // 纯字符串 msg_body_ 也认
  const m3 = normalizeImMessage({ msg_type_: 0, from_id_: '4', msg_body_: 'plain text' });
  assert.equal(m3.text, 'plain text');
  assert.equal(m3.sendTime, 0);
  assert.equal(m3.nickname, '');
});

test('normalizeImMessage：serverExt.type===30005 归一为 members（content 支持 JSON 字符串）', () => {
  const content = { serverSeq: 12, version: 8, onlineNums: 3, currentSongBizId: 'B1', nextSongBizId: 'B2', onlineUserInfos: [{ userId: '1', nickname: 'a' }, { uid: '2', nickname: 'b' }] };
  const m = normalizeImMessage({
    msg_type_: 100, from_id_: '111', timetag_: 99, idServer: 's-3',
    msg_attach_: JSON.stringify({ serverExt: { type: 30005 }, content: JSON.stringify(content) }),
  });
  assert.equal(m.kind, 'members');
  assert.equal(m.serverSeq, 12);
  assert.equal(m.version, 8);
  assert.equal(m.onlineNums, 3);
  assert.equal(m.currentSongBizId, 'B1');
  assert.equal(m.nextSongBizId, 'B2');
  assert.deepEqual(m.onlineUserInfos.map((u) => u.userId), ['1', '2']);
  // 顶层 type === 30005 也认
  const m2 = normalizeImMessage({ msg_type_: 100, msg_attach_: JSON.stringify({ type: 30005, content: { onlineNums: 1 } }) });
  assert.equal(m2.kind, 'members');
  assert.equal(m2.onlineNums, 1);
});

test('normalizeImMessage：20000 信封递归找 commandType 归一为 play', () => {
  const env = {
    serverExt: { type: 20000 },
    content: JSON.stringify({ playCommand: { commandType: 'goto', playStatus: 'play', targetSongId: 123, formerSongId: 456, progress: 5000, serverSeq: 3, clientSeq: 2 } }),
  };
  const m = normalizeImMessage({ msg_type_: 100, from_id_: '111', timetag_: 7, msg_attach_: JSON.stringify(env) });
  assert.equal(m.kind, 'play');
  assert.equal(m.commandType, 'GOTO');
  assert.equal(m.playStatus, 'PLAY');
  assert.equal(m.targetSongId, '123');
  assert.equal(m.formerSongId, '456');
  assert.equal(m.progress, 5000);
  assert.equal(m.serverSeq, 3);
  assert.equal(m.clientSeq, 2);
  assert.equal(m.sendUid, '111');
});

test('normalizeImMessage：SDK 高阶消息形状（onmsgs 实收：from/fromNick/time/type/text/idClient）', () => {
  const m = normalizeImMessage({
    chatroomId: '1000000009', idClient: 'cli-1', from: '1000000002', fromNick: '甲', fromAvatar: ' ',
    fromClientType: 'Web', time: 1797647665887, type: 'text', text: '你好呀', resend: false, status: 'success', flow: 'in',
  });
  assert.deepEqual(m, {
    kind: 'text', sendUid: '1000000002', nickname: '甲', sendTime: 1797647665887,
    msgId: 'cli-1', clientMsgId: 'cli-1', text: '你好呀',
  });
  // notification（成员进出等）不当作文本消息
  const n = normalizeImMessage({
    chatroomId: 'C', idClient: 'n1', from: '1000000001', time: 1, type: 'notification', text: '',
    attach: { type: 'memberEnter', from: '1000000001' }, flow: 'in',
  });
  assert.equal(n.kind, 'unknown');
  assert.equal(n.sendUid, '1000000001');
  // 高阶 custom：custom / attach 里的 30005 成员变更与 20000 播放指令仍归一
  const members = normalizeImMessage({
    type: 'custom', from: '111', fromNick: '乙', time: 10, idClient: 'c1',
    custom: JSON.stringify({ serverExt: { type: 30005 }, content: JSON.stringify({ onlineNums: 2, version: 3, onlineUserInfos: [{ userId: '1' }] }) }),
  });
  assert.equal(members.kind, 'members');
  assert.equal(members.onlineNums, 2);
  assert.equal(members.version, 3);
  const play = normalizeImMessage({
    type: 'custom', from: '111', fromNick: '乙', time: 11, idClient: 'c2',
    attach: { content: JSON.stringify({ command: { commandType: 'GOTO', targetSongId: 9 } }) },
  });
  assert.equal(play.kind, 'play');
  assert.equal(play.commandType, 'GOTO');
  assert.equal(play.targetSongId, '9');
});

test('normalizeImMessage：未知类型返回 unknown，非对象返回 null', () => {
  const u = normalizeImMessage({ msg_type_: 5, from_id_: '7', timetag_: 1, msg_attach_: 'not-json' });
  assert.equal(u.kind, 'unknown');
  assert.equal(u.msgType, 5);
  assert.equal(normalizeImMessage(null), null);
  assert.equal(normalizeImMessage('x'), null);
});

test('dedupeKey：按 (sendUid, sendTime, msgId) 去重；全空返回空串', () => {
  assert.equal(dedupeKey({ sendUid: '1', sendTime: 10, msgId: 'm1' }), '1|10|m1');
  assert.equal(dedupeKey({ sendUid: '1', sendTime: 10, clientMsgId: 'c1' }), '1|10|c1');
  assert.equal(dedupeKey({}), '');
  assert.equal(dedupeKey({ sendUid: '1', sendTime: 10, msgId: 'm1' }), dedupeKey({ sendUid: '1', sendTime: 10, clientMsgId: 'm1' }));
  assert.equal(dedupeKey({ sendUid: '1', sendTime: 11, msgId: 'm1' }) !== dedupeKey({ sendUid: '1', sendTime: 10, msgId: 'm1' }), true);
});

test('normalizeHistoryRecord：imChatRoomMsgBody（对象 / JSON 字符串）与扁平记录兼容', () => {
  const nested = {
    imChatRoomMsgBody: JSON.stringify({ msg_type_: 0, from_id_: '222', from_nick_: '乙', timetag_: 2000, idServer: 's2', msg_body_: JSON.stringify({ msg: '来自历史' }) }),
  };
  const a = normalizeHistoryRecord(nested);
  assert.equal(a.kind, 'text');
  assert.equal(a.text, '来自历史');
  assert.equal(a.sendUid, '222');
  assert.equal(a.sendTime, 2000);
  assert.equal(a.msgId, 's2');
  const flat = normalizeHistoryRecord({ fromUserId: '333', sendTime: 1000, msgId: 'f1', msgType: 0, content: '扁平', nickname: '丙' });
  assert.equal(flat.text, '扁平');
  assert.equal(flat.sendUid, '333');
  assert.equal(flat.msgId, 'f1');
  assert.equal(flat.nickname, '丙');
  // 非文本 / 空记录丢弃
  assert.equal(normalizeHistoryRecord({ msgType: 100, content: 'x' }), null);
  assert.equal(normalizeHistoryRecord({}), null);
  assert.equal(normalizeHistoryRecord(null), null);
});

test('parseHistoryResponse：records 倒序也按 sendTime 升序，带 cursor/hasMore/total', () => {
  const body = {
    code: 200,
    data: {
      records: [
        { fromUserId: '2', sendTime: 3000, msgId: 'c', msgType: 0, msg: '第三' },
        { imChatRoomMsgBody: { msg_type_: 0, from_id_: '1', timetag_: 1000, idServer: 'a', msg_body_: { text: '第一' } } },
        { fromUserId: '1', sendTime: 2000, msgId: 'b', msgType: 0, msg: '第二' },
      ],
      cursor: 'cur-2', hasMore: true, total: 9,
    },
  };
  const r = parseHistoryResponse(body);
  assert.deepEqual(r.messages.map((m) => m.text), ['第一', '第二', '第三']);
  assert.equal(r.cursor, 'cur-2');
  assert.equal(r.hasMore, true);
  assert.equal(r.total, 9);
  assert.deepEqual(parseHistoryResponse({}), { messages: [], cursor: '', hasMore: false, total: 0 });
});

test('normalizeHistoryRecord：真实 msg/history 记录形状（sendUid/nickname/sendTime/msgType/imChatRoomMsgBody.text）', () => {
  // 真实形状（2026-12-19 探针拿到外层结构 + 上游可用实现核对；此处全为占位值）
  const real = {
    sendUid: '10001', sendTime: 1700000000123, nickname: '甲', avatarUrl: 'https://example.invalid/a.png',
    msgType: 0, msgId: 'srv-9', clientMsgId: 'cli-9',
    imChatRoomMsgBody: { text: '大家好' },
  };
  assert.deepEqual(normalizeHistoryRecord(real), {
    kind: 'text', sendUid: '10001', nickname: '甲', sendTime: 1700000000123, msgId: 'srv-9', clientMsgId: 'cli-9', text: '大家好',
  });
  // imChatRoomMsgBody 带 msgType:0 但没有 msg_body_：不能早退成空文本
  const withType = normalizeHistoryRecord({ sendUid: '10002', sendTime: 1700000000223, nickname: '乙', msgType: 0, imChatRoomMsgBody: { msgType: 0, text: '第二条' } });
  assert.equal(withType.text, '第二条');
  assert.equal(withType.sendUid, '10002');
  assert.equal(withType.nickname, '乙');
  // 富文本分段（文字 + 表情）拼接：msgRichText.contentTextList[].text
  const rich = normalizeHistoryRecord({ sendUid: '10001', sendTime: 1, msgType: 0, imChatRoomMsgBody: { msgRichText: { contentTextList: [{ text: '前' }, { text: '后' }] } } });
  assert.equal(rich.text, '前后');
  // 单独发送的官方表情：emoji.emojiName / name
  assert.equal(normalizeHistoryRecord({ sendUid: '10001', sendTime: 2, msgType: 0, imChatRoomMsgBody: { emoji: { emojiName: '微笑' } } }).text, '[微笑]');
  // mainStateText 兜底
  assert.equal(normalizeHistoryRecord({ sendUid: '10001', sendTime: 3, msgType: 0, imChatRoomMsgBody: { mainStateText: '正在听歌' } }).text, '正在听歌');
  // 非文本 msgType（互动 1 / 推歌 2 / 通知 3 …）丢弃；空文本丢弃
  for (const t of [1, 2, 3, 100]) {
    assert.equal(normalizeHistoryRecord({ sendUid: '10001', sendTime: 1, msgType: t, imChatRoomMsgBody: { text: '卡片' } }), null, `msgType=${t}`);
  }
  assert.equal(normalizeHistoryRecord({ sendUid: '10001', sendTime: 1, msgType: 0, imChatRoomMsgBody: { text: '   ' } }), null);
  assert.equal(normalizeHistoryRecord({ sendUid: '10001', sendTime: 1, msgType: 0, imChatRoomMsgBody: {} }), null);
  // extractHistoryText 纯函数：JSON 字符串正文 / 嵌套 msgBody
  assert.equal(extractHistoryText('{"msg":"嵌套"}'), '嵌套');
  assert.equal(extractHistoryText({ msgBody: { text: '里层' } }), '里层');
  assert.equal(extractHistoryText(null), '');
});

test('parseHistoryResponse：真实外层 { code, data:{ records, page:{ cursor, more, size } } } 与分页游标', () => {
  const body = {
    code: 200,
    message: '',
    data: {
      artistAlreadySpeak: false, artistAvatarUrl: null, artistGroupOrpheus: null, artistTag: null,
      msgEntryTitle: null, msgEntryType: null, msgPageTitle: null, pinnedMessage: null,
      page: { cursor: 'cur-next', more: true, size: null },
      records: [
        { sendUid: '10002', sendTime: 1700000002000, nickname: '乙', avatarUrl: '', msgType: 0, imChatRoomMsgBody: { text: '第二条' } },
        { sendUid: '10001', sendTime: 1700000001000, nickname: '甲', avatarUrl: '', msgType: 0, imChatRoomMsgBody: { text: '第一条' } },
        { sendUid: '10001', sendTime: 1700000001500, nickname: '甲', avatarUrl: '', msgType: 2, imChatRoomMsgBody: { text: '推歌卡片' } },
      ],
    },
  };
  const r = parseHistoryResponse(body);
  assert.deepEqual(r.messages.map((m) => m.text), ['第一条', '第二条']);
  assert.deepEqual(r.messages.map((m) => m.sendUid), ['10001', '10002']);
  assert.deepEqual(r.messages.map((m) => m.nickname), ['甲', '乙']);
  assert.equal(r.cursor, 'cur-next');
  assert.equal(r.hasMore, true);
  assert.equal(r.total, 2);
  // 空 records + page.more=false
  assert.deepEqual(parseHistoryResponse({ code: 200, data: { records: [], page: { cursor: '', more: false, size: 20 } } }),
    { messages: [], cursor: '', hasMore: false, total: 0 });
  // 顶层平铺 cursor/hasMore 仍优先于 page（保留旧形状兼容）
  const flat = parseHistoryResponse({ code: 200, data: { records: [], cursor: 'c-flat', hasMore: true, page: { cursor: 'c-page', more: false } } });
  assert.equal(flat.cursor, 'c-flat');
  assert.equal(flat.hasMore, true);
});

test('normalizeSendTarget：{kind, roomId, chatroomId|chatRoomId} 归一；缺 roomId/chatroomId 返回 null', () => {
  assert.deepEqual(normalizeSendTarget({ kind: 'multi', roomId: 'R1', chatroomId: 'C1' }), { kind: 'multi', roomId: 'R1', chatroomId: 'C1' });
  assert.deepEqual(normalizeSendTarget({ kind: 'friend', roomId: 'R1', chatRoomId: 'C1' }), { kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
  assert.deepEqual(normalizeSendTarget({ roomId: 'R1', chatroomId: 'C1' }), { kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
  assert.equal(normalizeSendTarget({ kind: 'multi', roomId: 'R1' }), null);
  assert.equal(normalizeSendTarget({ kind: 'multi', chatroomId: 'C1' }), null);
  assert.equal(normalizeSendTarget(null), null);
  assert.equal(normalizeSendTarget('R1'), null);
});

test('fetchMultiChatHistory：POST msg/history {roomId, direction:0, page:JSON({size,cursor})}，失败映射错误码', async () => {
  const calls = [];
  const netease = {
    async callRaw(uri, data, o) {
      calls.push({ uri, data, o });
      return { code: 200, data: { records: [{ fromUserId: '2', sendTime: 100, msgId: 'x', msgType: 0, msg: 'hello' }], cursor: '', hasMore: false } };
    },
  };
  const r = await fetchMultiChatHistory({ netease, roomId: 'R1', size: 500, cursor: 'c0' });
  assert.equal(calls[0].uri, MULTI_URI.msgHistory);
  assert.equal(calls[0].uri, '/api/listen/together/multi/match/msg/history');
  assert.equal(calls[0].data.roomId, 'R1');
  assert.equal(calls[0].data.direction, 0);
  assert.deepEqual(JSON.parse(calls[0].data.page), { size: 50, cursor: 'c0' });
  assert.equal(calls[0].o.crypto, 'eapi');
  assert.equal(r.ok, true);
  assert.equal(r.messages[0].text, 'hello');

  const bad = { async callRaw() { return { code: 488, msg: 'expired' }; } };
  await assert.rejects(() => fetchMultiChatHistory({ netease: bad, roomId: 'R1' }), (e) => e.code === 'ELT_EXPIRED');
  const login = { async callRaw() { const e = new Error('x'); e.status = 301; e.body = { code: 301 }; throw e; } };
  await assert.rejects(() => fetchMultiChatHistory({ netease: login, roomId: 'R1' }), (e) => e.code === 'ELT_LOGIN');
  await assert.rejects(() => fetchMultiChatHistory({ netease, roomId: '' }), (e) => e.code === 'EINVAL');
  await assert.rejects(() => fetchMultiChatHistory({}), (e) => e.code === 'ELT_IM');
});

test('chatSendError：405 过频 / 407 被拦 / 404·488 房间失效 / 301·302 登录 / 其它 ELT_IM', () => {
  assert.equal(chatSendError({ code: 405 }).code, 'ELT_CHAT_RATE');
  assert.equal(chatSendError({ code: 407 }).code, 'ELT_CHAT_BLOCKED');
  assert.equal(chatSendError({ code: 404 }).code, 'ELT_CHAT_ROOM_GONE');
  assert.equal(chatSendError({ code: 488 }).code, 'ELT_CHAT_ROOM_GONE');
  assert.equal(chatSendError({ code: 301 }).code, 'ELT_LOGIN');
  assert.equal(chatSendError({ code: 302 }).code, 'ELT_LOGIN');
  const other = chatSendError({ code: 500, msg: 'boom' });
  assert.equal(other.code, 'ELT_IM');
  assert.equal(other.upstreamCode, 500);
  assert.match(other.message, /boom/);
});

test('defaultHttpSend：eapi POST chatroom/send，ltType 按房间类型 FRIEND / MULTI_MATCH_SONG；405 抛 ELT_CHAT_RATE', async () => {
  const calls = [];
  const netease = { async callRaw(uri, data, o) { calls.push({ uri, data, o }); return { code: 200, data: { result: true, biz: { bizCallbackExt: 'null' } } }; } };
  const r = await defaultHttpSend(netease, { chatroomId: 'C1', roomId: 'R1', kind: 'friend', text: '你好' });
  assert.deepEqual(r, { ok: true, via: 'http' });
  assert.equal(calls[0].uri, SEND_URI);
  assert.equal(calls[0].uri, '/api/middle/im/chatroom/send');
  assert.equal(calls[0].o.crypto, 'eapi');
  assert.equal(calls[0].data.chatroomId, 'C1');
  assert.equal(calls[0].data.msgType, 0);
  assert.deepEqual(JSON.parse(calls[0].data.clientExt), { bizType: 'listenTogether', ltType: 'FRIEND', roomId: 'R1' });
  assert.deepEqual(JSON.parse(calls[0].data.msgBody), { msg: '你好', msgType: 0 });

  await defaultHttpSend(netease, { chatroomId: 'C2', roomId: 'R2', kind: 'multi', text: 'hi' });
  assert.deepEqual(JSON.parse(calls[1].data.clientExt), { bizType: 'listenTogether', ltType: 'MULTI_MATCH_SONG', roomId: 'R2' });

  const rejected = { async callRaw() { return { code: 200, data: { result: false } }; } };
  await assert.rejects(() => defaultHttpSend(rejected, { chatroomId: 'C', roomId: 'R', text: 'x' }), (e) => e.code === 'ELT_CHAT_BLOCKED');
  const rate = { async callRaw() { const e = new Error('http'); e.status = 405; e.body = { code: 405, msg: 'too fast' }; throw e; } };
  await assert.rejects(() => defaultHttpSend(rate, { chatroomId: 'C', roomId: 'R', text: 'x' }), (e) => e.code === 'ELT_CHAT_RATE' && e.upstreamCode === 405);
  const blocked = { async callRaw() { return { code: 407, msg: 'sensitive' }; } };
  await assert.rejects(() => defaultHttpSend(blocked, { chatroomId: 'C', roomId: 'R', text: 'x' }), (e) => e.code === 'ELT_CHAT_BLOCKED');
});

test('defaultFetchToken：POST token-and-chatroom-addr/get {bizName, roomId:chatroomId, appType:"6"}；错误消息不含凭证', async () => {
  const calls = [];
  const netease = { async callRaw(uri, data, o) { calls.push({ uri, data, o }); return { code: 200, data: { uid: '9', accId: SECRET_ACC, token: SECRET_TOK, addr: ['chatwl-a:443', 5, '', 'link-b:443'] } }; } };
  const r = await defaultFetchToken(netease, { chatroomId: 'CR-1' });
  assert.equal(calls[0].uri, TOKEN_URI);
  assert.deepEqual(calls[0].data, { bizName: 'music_listenTogether', roomId: 'CR-1', appType: '6' });
  assert.equal(calls[0].o.crypto, 'eapi');
  assert.deepEqual(r, { accId: SECRET_ACC, token: SECRET_TOK, addr: ['chatwl-a:443', 'link-b:443'] });

  const noCred = { async callRaw() { return { code: 200, data: { accId: '', token: '' } }; } };
  await assert.rejects(() => defaultFetchToken(noCred, { chatroomId: 'C' }), (e) => {
    assert.equal(e.code, 'ELT_IM_TOKEN');
    assert.equal(/ACC_|TOKEN_/.test(e.message), false);
    return true;
  });
  const login = { async callRaw() { return { code: 301, msg: 'need login', data: { token: SECRET_TOK } }; } };
  await assert.rejects(() => defaultFetchToken(login, { chatroomId: 'C' }), (e) => e.code === 'ELT_LOGIN' && !e.message.includes(SECRET_TOK));
  const boom = { async callRaw() { const e = new Error('net'); e.status = 500; e.body = { code: 500, msg: `bad token=${SECRET_TOK}` }; throw e; } };
  await assert.rejects(() => defaultFetchToken(boom, { chatroomId: 'C' }), (e) => {
    assert.equal(e.code, 'ELT_IM_TOKEN');
    assert.equal(e.message.includes(SECRET_TOK), false); // 不把上游 body 文本拼进错误消息
    return true;
  });
});

test('orderAddrs：chatwl* 优先且过滤非法项；probeTlsAddr 非法地址返回 false', async () => {
  assert.deepEqual(orderAddrs(['link-b.example.com:443', 'chatwl-a.example.com:443', 'bad addr', '', 5, 'chatwl-c:80']),
    ['chatwl-a.example.com:443', 'chatwl-c:80', 'link-b.example.com:443']);
  assert.deepEqual(orderAddrs(null), []);
  assert.equal(await probeTlsAddr('not-an-addr'), false);
  assert.equal(await probeTlsAddr(''), false);
});

// ---------- ListenTogetherIM：连接 / 降级 / 发送 / 重连 ----------

test('IM connect：成功连上 SDK → connected / mode=sdk；status 与事件不含 accId/token', async () => {
  const { im, sdk, fetchTokenCalls } = makeIm();
  const statuses = [];
  im.on('status', (s) => statuses.push(s));
  try {
    const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.ok, true);
    assert.equal(fetchTokenCalls.length, 1);
    assert.deepEqual(fetchTokenCalls[0], { kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(sdk.instances.length, 1);
    const o = sdk.instances[0].opts;
    assert.equal(o.appKey, NIM_APP_KEY);
    assert.equal(o.account, SECRET_ACC);
    assert.equal(o.token, SECRET_TOK);
    assert.equal(o.chatroomId, 'C1');
    assert.equal(o.chatroomNick, 'tester');
    assert.equal(o.chatroomAvatar, ' ');
    assert.equal(o.autoconnect, false);
    assert.equal(o.secure, true);
    assert.deepEqual(o.chatroomAddresses, ['chatwl-a.example.com:443', 'link-b.example.com:443']); // chatwl 优先
    const st = im.status();
    assert.equal(st.state, 'connected');
    assert.equal(st.mode, 'sdk');
    assert.equal(st.connected, true);
    assert.equal(st.available, true);
    assert.equal(st.fallback, false);
    assert.equal(st.kind, 'friend');
    // 凭证零泄露：status() / status 事件 / 序列化结果里都不能出现
    const json = JSON.stringify({ st, statuses });
    assert.equal(json.includes(SECRET_ACC), false);
    assert.equal(json.includes(SECRET_TOK), false);
    assert.equal(JSON.stringify(st).includes('token'), false);
    // 同目标重复 connect 返回 already，不重新取凭证
    const again = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(again.already, true);
    assert.equal(fetchTokenCalls.length, 1);
  } finally { im.close('test'); }
});

test('IM connect：im 开关关闭 → ELT_IM_DISABLED，不取凭证', async () => {
  const { im, fetchTokenCalls, cfg } = makeIm();
  cfg.im = false;
  const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'ELT_IM_DISABLED');
  assert.equal(im.status().state, 'disabled');
  assert.equal(fetchTokenCalls.length, 0);
  assert.equal(im.status().enabled, false);
});

test('IM 降级：SDK 缺失（loadSdk 抛错）→ fallback ELT_IM_SDK，HTTP 发送仍可用', async () => {
  const { im, httpSendCalls, historyCalls } = makeIm({ loadSdk: async () => { throw new Error("Cannot find module '@yxim/nim-web-sdk'"); } });
  const statuses = [];
  im.on('status', (s) => statuses.push(s));
  try {
    const r = await im.connect({ kind: 'multi', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.ok, false);
    assert.equal(r.fallback, true);
    assert.equal(r.code, 'ELT_IM_SDK');
    const st = im.status();
    assert.equal(st.state, 'fallback');
    assert.equal(st.mode, 'http');
    assert.equal(st.connected, false);
    assert.equal(st.available, false);
    assert.equal(st.fallback, true);
    assert.match(st.lastError, /SDK 不可用/);
    assert.equal(im._creds, null);
    assert.equal(JSON.stringify(statuses).includes(SECRET_TOK), false);
    // 降级后仍可发送（走 HTTP）
    const s = await im.send('降级也能发');
    assert.equal(s.ok, true);
    assert.equal(s.via, 'http');
    assert.equal(httpSendCalls.length, 1);
    assert.deepEqual(httpSendCalls[0], { kind: 'multi', roomId: 'R1', chatroomId: 'C1', text: '降级也能发' });
    // 多人房降级 → 启动历史轮询（立即拉一次）
    await sleep(25);
    assert.equal(historyCalls.length >= 1, true);
    assert.equal(historyCalls[0].roomId, 'R1');
  } finally { im.close('test'); }
});

test('IM 降级：TLS 预检失败（凭证与 LBS 地址均不可达）→ ELT_IM_UNREACHABLE，不调用 sdk.getInstance（避免未捕获 TLS 异常）', async () => {
  const { im, sdk, fetchTokenCalls } = makeIm({ precheck: async () => false });
  try {
    const r = await im.connect({ kind: 'multi', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.ok, false);
    assert.equal(r.fallback, true);
    assert.equal(r.code, 'ELT_IM_UNREACHABLE');
    assert.equal(im.status().state, 'fallback');
    assert.equal(im.status().mode, 'http');
    assert.equal(sdk.instances.length, 0);
    assert.equal(fetchTokenCalls.length, 1);
  } finally { im.close('test'); }
});

test('parseLbsAddrs：common.link / link.default 清洗、chatwl 优先、去重；非法输入返回 []', () => {
  const body = JSON.stringify({
    common: {
      link: ['weblink-bgp.netease.im:443', 'chatwl02.yunxinfw.com:443', 'chatwl02.yunxinfw.com:443', 'bad addr', 5, '', 'chatwl01.yunxinfw.com:443'],
      'link.default': ['weblink.netease.im:443', 'chatwl01.yunxinfw.com:443'],
    },
  });
  assert.deepEqual(parseLbsAddrs(body), [
    'chatwl02.yunxinfw.com:443', 'chatwl01.yunxinfw.com:443',
    'weblink-bgp.netease.im:443', 'weblink.netease.im:443',
  ]);
  assert.deepEqual(parseLbsAddrs({ common: { link: 'not-array' } }), []);
  assert.deepEqual(parseLbsAddrs('not-json'), []);
  assert.deepEqual(parseLbsAddrs(null), []);
});

test('IM connect：凭证接口返回的 link* 地址不可达 → 回退 LBS 的 chatwl 地址并连上 SDK', async () => {
  const precheckCalls = [];
  const fetchLbsCalls = [];
  const { im, sdk } = makeIm({
    fetchToken: async () => ({ accId: SECRET_ACC, token: SECRET_TOK, addr: ['link2-20.yunxinfw.com:443', 'link2-22.yunxinfw.com:9092'] }),
    fetchLbs: async () => { fetchLbsCalls.push(1); return ['weblink04.yunxinfw.com:443', 'chatwl02.yunxinfw.com:443', 'link2-20.yunxinfw.com:443']; },
    precheck: async (addrs) => { precheckCalls.push(addrs.slice()); return addrs.every((a) => a.startsWith('chatwl') || a.startsWith('weblink')); },
  });
  try {
    const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.ok, true);
    assert.equal(fetchLbsCalls.length, 1);
    assert.equal(precheckCalls.length, 2);
    assert.deepEqual(precheckCalls[0], ['link2-20.yunxinfw.com:443', 'link2-22.yunxinfw.com:9092']);
    assert.equal(sdk.instances.length, 1);
    assert.deepEqual(sdk.instances[0].opts.chatroomAddresses, ['chatwl02.yunxinfw.com:443', 'weblink04.yunxinfw.com:443']);
    assert.equal(im.status().state, 'connected');
    assert.equal(im.status().mode, 'sdk');
    assert.equal(JSON.stringify(im.status()).includes(SECRET_TOK), false);
  } finally { im.close('test'); }
});

test('IM connect：凭证地址可达时不请求 LBS；两者都不可达 → ELT_IM_UNREACHABLE（LBS 只请求一次）', async () => {
  const noLbs = makeIm({
    fetchToken: async () => ({ accId: SECRET_ACC, token: SECRET_TOK, addr: ['chatwl-a.example.com:443'] }),
    fetchLbs: async () => { throw new Error('should not fetch LBS'); },
  });
  try {
    const r = await noLbs.im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.ok, true);
  } finally { noLbs.im.close('test'); }

  let lbsCalls = 0;
  const bothFail = makeIm({
    fetchToken: async () => ({ accId: SECRET_ACC, token: SECRET_TOK, addr: ['link2-20.yunxinfw.com:443'] }),
    fetchLbs: async () => { lbsCalls += 1; return ['chatwl02.yunxinfw.com:443']; },
    precheck: async () => false,
  });
  try {
    const r = await bothFail.im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ELT_IM_UNREACHABLE');
    assert.equal(lbsCalls, 1);
    assert.equal(bothFail.sdk.instances.length, 0);
  } finally { bothFail.im.close('test'); }
});

test('IM 降级：凭证获取失败 → fallback（code 保留：ELT_IM_TOKEN / ELT_LOGIN）', async () => {
  let errCode = 'ELT_IM_TOKEN';
  const { im } = makeIm({
    fetchToken: async () => { const e = new Error('token err'); e.code = errCode; throw e; },
    loadSdk: async () => { throw new Error('should not load'); },
  });
  try {
    const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.fallback, true);
    assert.equal(r.code, 'ELT_IM_TOKEN');
    assert.equal(im.status().state, 'fallback');
    errCode = 'ELT_LOGIN';
    im.close('switch');
    const r2 = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r2.fallback, true);
    assert.equal(r2.code, 'ELT_LOGIN');
  } finally { im.close('test'); }
});

test('IM 降级：getInstance 回调 onerror（未连上）→ fallback ELT_IM_CONNECT', async () => {
  const sdk = {
    getInstance(o) {
      setImmediate(() => { if (typeof o.onerror === 'function') o.onerror({ code: 408, message: 'auth failed' }); });
      return { disconnect() {} };
    },
    onDestroy() {},
  };
  const { im } = makeIm({ sdk });
  try {
    const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.ok, false);
    assert.equal(r.fallback, true);
    assert.equal(r.code, 'ELT_IM_CONNECT');
    assert.match(im.status().lastError, /408/);
    assert.equal(im.status().state, 'fallback');
  } finally { im.close('test'); }
});

test('IM 降级：连接超时 → fallback ELT_IM_CONNECT，旧实例被 disconnect 且 sdk 被销毁', async () => {
  const sdk = makeFakeSdk({ noAutoConnect: true });
  const { im } = makeIm({ sdk, connectTimeoutMs: 30 });
  // 连接超时定时器 unref，测试里用 ref 定时器撑住事件循环，避免 node:test 误判「事件循环已空」把后续用例全取消
  const keep = setInterval(() => {}, 1000);
  try {
    const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.ok, false);
    assert.equal(r.fallback, true);
    assert.equal(r.code, 'ELT_IM_CONNECT');
    assert.equal(sdk.instances.length, 1);
    assert.equal(sdk.instances[0].disconnectCalls >= 1, true);
    assert.equal(sdk.destroyed, 1);
    assert.match(im.status().lastError, /超时/);
  } finally { clearInterval(keep); im.close('test'); }
});

test('IM send：参数校验（空 / 超 100 字 / 未连接）与 SDK/HTTP 路径、超长边界', async () => {
  const sdk = makeFakeSdk();
  const { im, httpSendCalls } = makeIm({ sdk });
  try {
    await assert.rejects(() => im.send('   '), (e) => e.code === 'EINVAL');
    await assert.rejects(() => im.send('x'.repeat(TEXT_MAX_LEN + 1)), (e) => e.code === 'ELT_CHAT_TOO_LONG');
    await assert.rejects(() => im.send('还没进房'), (e) => e.code === 'ELT_IM_NOT_CONNECTED');
    await im.connect({ kind: 'multi', roomId: 'R1', chatroomId: 'C1' });
    // 恰好 100 字：SDK 发送
    const s = await im.send('  ' + 'a'.repeat(TEXT_MAX_LEN) + '  ');
    assert.equal(s.ok, true);
    assert.equal(s.via, 'sdk');
    assert.equal(s.text.length, TEXT_MAX_LEN);
    assert.equal(sdk.instances[0].sendTextCalls[0].length, TEXT_MAX_LEN);
    assert.equal(httpSendCalls.length, 0);
  } finally { im.close('test'); }
});

test('IM send：SDK 发送失败自动改走 HTTP 兜底（via=http, 带 sdkError）；HTTP 错误原样抛出', async () => {
  const sdk = makeFakeSdk({ sendText: ({ done }) => setImmediate(() => done(new Error('sdk down'))) });
  const { im, httpSendCalls } = makeIm({ sdk });
  try {
    await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    const s = await im.send(' 兜底消息 ');
    assert.equal(s.ok, true);
    assert.equal(s.via, 'http');
    assert.equal(s.text, '兜底消息');
    assert.equal(httpSendCalls.length, 1);
    assert.equal(httpSendCalls[0].text, '兜底消息');
    assert.match(s.sdkError, /sdk down/);
  } finally { im.close('test'); }
  const rate = makeIm({ httpSend: async () => { const e = new Error('发送太频繁'); e.code = 'ELT_CHAT_RATE'; throw e; } });
  try {
    await rate.im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    rate.sdk.instances[0].sendText = undefined; // 强制走 HTTP
    await assert.rejects(() => rate.im.send('太快了'), (e) => e.code === 'ELT_CHAT_RATE');
  } finally { rate.im.close('test'); }
});

test('IM send：无 _target 时用入参 target 走 HTTP 兜底；无目标仍 ELT_IM_NOT_CONNECTED；im=false 仍 ELT_IM_DISABLED 且不发请求', async () => {
  const { im, httpSendCalls } = makeIm({});
  try {
    // 没有任何连接目标 + 没有入参 → ELT_IM_NOT_CONNECTED
    await assert.rejects(() => im.send('hi'), (e) => e.code === 'ELT_IM_NOT_CONNECTED');
    // 入参 target 缺 roomId / chatroomId → 仍视为无目标
    await assert.rejects(() => im.send('hi', { kind: 'friend', roomId: 'R1' }), (e) => e.code === 'ELT_IM_NOT_CONNECTED');
    await assert.rejects(() => im.send('hi', { kind: 'friend', chatroomId: 'C1' }), (e) => e.code === 'ELT_IM_NOT_CONNECTED');
    assert.equal(httpSendCalls.length, 0);

    // 入参 target（当前房间派生）→ HTTP 发送成功；chatRoomId 别名也接受；kind 非 multi 归一为 friend
    const r = await im.send('  hello  ', { kind: 'multi', roomId: 'R1', chatRoomId: 'C1' });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'http');
    assert.equal(r.text, 'hello');
    assert.deepEqual(httpSendCalls[0], { kind: 'multi', roomId: 'R1', chatroomId: 'C1', text: 'hello' });
    const r2 = await im.send('yo', { kind: 'bogus', roomId: 'R2', chatroomId: 'C2' });
    assert.equal(r2.via, 'http');
    assert.deepEqual(httpSendCalls[1], { kind: 'friend', roomId: 'R2', chatroomId: 'C2', text: 'yo' });
  } finally { im.close('test'); }

  // im=false：即使传了 target 也先抛 ELT_IM_DISABLED，不发任何请求
  const off = makeIm({ cfg: { im: false } });
  await assert.rejects(() => off.im.send('hi', { kind: 'friend', roomId: 'R1', chatroomId: 'C1' }), (e) => e.code === 'ELT_IM_DISABLED');
  assert.equal(off.httpSendCalls.length, 0);
});

test('IM 消息分发：文本 / 成员变更 / 播放事件 + 按 (sendUid,sendTime,msgId) 去重', async () => {
  const { im, sdk } = makeIm();
  const got = { message: [], members: [], play: [] };
  im.on('message', (m) => got.message.push(m));
  im.on('members', (m) => got.members.push(m));
  im.on('play-event', (m) => got.play.push(m));
  try {
    await im.connect({ kind: 'multi', roomId: 'R1', chatroomId: 'C1' });
    const onmsgs = sdk.instances[0].opts.onmsgs;
    const textRaw = { msg_type_: 0, from_id_: '222', from_nick_: '乙', timetag_: 1000, idServer: 's1', msg_body_: JSON.stringify({ msg: '消息一' }) };
    onmsgs([textRaw, { ...textRaw }]); // 同批重复
    onmsgs(textRaw);                   // 下一批重复
    onmsgs({ msg_type_: 100, from_id_: '1', timetag_: 1001, idServer: 's2', msg_attach_: JSON.stringify({ serverExt: { type: 30005 }, content: JSON.stringify({ onlineNums: 2, version: 3, onlineUserInfos: [{ userId: '1' }] }) }) });
    onmsgs({ msg_type_: 100, from_id_: '1', timetag_: 1002, idServer: 's3', msg_attach_: JSON.stringify({ serverExt: { type: 20000 }, content: JSON.stringify({ command: { commandType: 'GOTO', targetSongId: 9 } }) }) });
    onmsgs({ msg_type_: 100, from_id_: '1', timetag_: 1003, idServer: 's4', msg_attach_: 'garbage' }); // unknown 不分发
    assert.equal(got.message.length, 1);
    assert.equal(got.message[0].text, '消息一');
    assert.equal(got.message[0].sendUid, '222');
    assert.equal(got.members.length, 1);
    assert.equal(got.members[0].onlineNums, 2);
    assert.equal(got.play.length, 1);
    assert.equal(got.play[0].commandType, 'GOTO');
    assert.equal(got.play[0].targetSongId, '9');
    // SDK 高阶消息（真实 onmsgs 形状）也能分发
    onmsgs({ chatroomId: 'C1', idClient: 'hl-1', from: '333', fromNick: '丙', time: 2000, type: 'text', text: '高阶消息', flow: 'in' });
    assert.equal(got.message.length, 2);
    assert.equal(got.message[1].text, '高阶消息');
    assert.equal(got.message[1].sendUid, '333');
    assert.equal(got.message[1].nickname, '丙');
    assert.equal(im.status().lastMessageAt > 0, true);
  } finally { im.close('test'); }
});

test('IM 重连：已连上后 ondisconnect → reconnecting + 历史轮询兜底 → 退避重连成功后恢复 connected', async () => {
  const sdk = makeFakeSdk();
  const { im, fetchTokenCalls, historyCalls } = makeIm({ sdk, reconnectBackoff: [10, 20], historyPollMs: 60000 });
  const states = [];
  im.on('status', (s) => states.push(s.state));
  try {
    await im.connect({ kind: 'multi', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(im.status().state, 'connected');
    const first = sdk.instances[0];
    // 模拟掉线
    first.opts.ondisconnect({ code: 503 });
    assert.equal(im.status().state, 'reconnecting');
    assert.equal(im.status().mode, 'http');
    assert.equal(im.status().connected, false);
    assert.equal(first.disconnectCalls >= 1, true);
    assert.equal(im.status().reconnectAttempt, 1);
    // 等待退避（10ms）后的重连：重新取凭证 + 新建实例并 onconnect
    await sleep(80);
    assert.equal(fetchTokenCalls.length >= 2, true);
    assert.equal(sdk.instances.length >= 2, true);
    assert.equal(im.status().state, 'connected');
    assert.equal(im.status().mode, 'sdk');
    assert.equal(im.status().reconnectAttempt, 0);
    assert.equal(historyCalls.length >= 1, true); // 掉线期间历史轮询兜底跑过
    assert.equal(states.includes('reconnecting'), true);
    // onkicked 也会触发重连
    sdk.instances[sdk.instances.length - 1].opts.onkicked({ code: 1 });
    assert.equal(im.status().state, 'reconnecting');
  } finally { im.close('test'); }
});

test('IM 降级自动重试：connect 降级后按退避重试 connect()，网络恢复自动恢复 connected，close 后停止', async () => {
  let failConnect = true;
  const sdk = {
    instances: [],
    getInstance(o) {
      const inst = { opts: o, disconnectCalls: 0, disconnect() { inst.disconnectCalls += 1; } };
      this.instances.push(inst);
      if (failConnect) setImmediate(() => o.onerror && o.onerror({ code: 500 }));
      else setImmediate(() => o.onconnect && o.onconnect());
      return inst;
    },
    onDestroy() {},
  };
  const { im, fetchTokenCalls } = makeIm({ sdk, reconnectBackoff: [10, 10], historyPollMs: 60000 });
  const states = [];
  im.on('status', (s) => states.push(s.state));
  try {
    const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.fallback, true);
    assert.equal(im.status().state, 'fallback');
    assert.equal(im.status().reconnectAttempt, 1);
    // 降级态自动重试：每次失败仍保持 fallback（不是 reconnecting），attempt 递增
    await sleep(60);
    assert.equal(fetchTokenCalls.length >= 3, true);
    assert.equal(sdk.instances.length >= 3, true);
    assert.equal(im.status().state, 'fallback');
    assert.equal(im.status().mode, 'http');
    assert.equal(im.status().connected, false);
    assert.equal(im.status().reconnectAttempt >= 3, true);
    // 网络恢复：无需再次 connect，重试成功后回到 connected / sdk
    failConnect = false;
    await sleep(60);
    assert.equal(im.status().state, 'connected');
    assert.equal(im.status().mode, 'sdk');
    assert.equal(im.status().connected, true);
    assert.equal(im.status().available, true);
    assert.equal(im.status().reconnectAttempt, 0);
    // 同目标再次 connect 仍早退 already
    const again = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(again.already, true);
    assert.equal(again.ok, true);
    assert.equal(states.includes('fallback'), true);
    assert.equal(states.includes('connected'), true);
  } finally { im.close('test'); }
  const tokensAfterClose = fetchTokenCalls.length;
  await sleep(50);
  assert.equal(fetchTokenCalls.length, tokensAfterClose);
});

test('IM 降级自动重试：TLS 预检不可用降级 → 网络恢复后重试改用可达地址连上；期间 send 走 HTTP', async () => {
  let reachable = false;
  const sdk = makeFakeSdk();
  const { im, httpSendCalls, fetchTokenCalls } = makeIm({
    sdk,
    reconnectBackoff: [10, 10],
    precheck: async (addrs) => reachable && addrs.includes('chatwl02.yunxinfw.com:443'),
    fetchLbs: async () => ['chatwl02.yunxinfw.com:443'],
  });
  try {
    const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.fallback, true);
    assert.equal(r.code, 'ELT_IM_UNREACHABLE');
    assert.equal(im.status().state, 'fallback');
    assert.equal(sdk.instances.length, 0);
    const sent = await im.send('降级期消息');
    assert.equal(sent.via, 'http');
    assert.equal(httpSendCalls.length, 1);
    reachable = true;
    await sleep(60);
    assert.equal(im.status().state, 'connected');
    assert.equal(im.status().mode, 'sdk');
    assert.equal(fetchTokenCalls.length >= 2, true);
    assert.equal(sdk.instances.length, 1);
    assert.deepEqual(sdk.instances[0].opts.chatroomAddresses, ['chatwl02.yunxinfw.com:443']);
    const sent2 = await im.send('恢复后走 SDK');
    assert.equal(sent2.via, 'sdk');
    assert.equal(httpSendCalls.length, 1);
  } finally { im.close('test'); }
});

test('IM 降级自动重试：切换房间 / close 后旧 generation 的重试作废，不影响新目标', async () => {
  const sdk = makeFakeSdk();
  const { im, fetchTokenCalls } = makeIm({ sdk, reconnectBackoff: [15], historyPollMs: 60000 });
  try {
    im._precheck = async () => false;
    const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.fallback, true);
    assert.equal(im.status().reconnectAttempt, 1);
    // 旧目标处于 fallback：立刻切换到新目标
    im._precheck = async () => true;
    const r2 = await im.connect({ kind: 'multi', roomId: 'R2', chatroomId: 'C2' });
    assert.equal(r2.ok, true);
    assert.equal(im.status().state, 'connected');
    const tokensAtSwitch = fetchTokenCalls.length;
    const instancesAtSwitch = sdk.instances.length;
    await sleep(60);
    // 旧 R1 的重试不应再取凭证 / 建实例；新目标仍保持 connected
    assert.equal(fetchTokenCalls.length, tokensAtSwitch);
    assert.equal(sdk.instances.length, instancesAtSwitch);
    assert.equal(im.status().state, 'connected');
    assert.equal(im.status().kind, 'multi');
    assert.equal(sdk.instances[0].opts.chatroomId, 'C2');
  } finally { im.close('test'); }
});

test('IM 重连：已连上后掉线，重连持续失败保持 reconnecting 且 reconnectAttempt 递增', async () => {
  const sdk = makeFakeSdk();
  const { im } = makeIm({ sdk, reconnectBackoff: [8], historyPollMs: 60000 });
  try {
    const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.ok, true);
    im._precheck = async () => false; // 之后的预检全部失败 → 重连一直失败
    sdk.instances[0].opts.ondisconnect({ code: 1 });
    await sleep(60);
    assert.equal(im.status().state, 'reconnecting');
    assert.equal(im.status().mode, 'http');
    assert.equal(im.status().reconnectAttempt >= 2, true);
  } finally { im.close('test'); }
});

test('IM 降级轮询：多人房历史轮询只分发一次重复消息；ELT_EXPIRED 后停止轮询', async () => {
  let n = 0;
  const msg = { kind: 'text', sendUid: '222', nickname: '乙', sendTime: 5000, msgId: 'h1', clientMsgId: '', text: '历史消息' };
  let failCode = '';
  const { im, historyCalls } = makeIm({
    loadSdk: async () => { throw new Error('no sdk'); },
    historyPollMs: 12,
    fetchHistory: async (a) => {
      n += 1;
      if (failCode) { const e = new Error('expired'); e.code = failCode; throw e; }
      return { ok: true, messages: [msg], cursor: '', hasMore: false, total: 1 };
    },
  });
  const got = [];
  im.on('message', (m) => got.push(m));
  try {
    await im.connect({ kind: 'multi', roomId: 'R1', chatroomId: 'C1' });
    await sleep(70);
    assert.equal(im.status().state, 'fallback');
    assert.equal(got.length, 1); // 多轮轮询同一消息只分发一次
    assert.equal(n >= 2, true);
    failCode = 'ELT_EXPIRED';
    await sleep(60);
    const stoppedAt = n;
    await sleep(50);
    assert.equal(n, stoppedAt); // 房间失效后停止轮询
    assert.equal(im.status().lastError.includes('expired'), true);
  } finally { im.close('test'); }
});

test('IM 降级轮询：双人房不启动历史轮询（上游没有 HTTP 历史通道）', async () => {
  const { im, historyCalls } = makeIm({ loadSdk: async () => { throw new Error('no sdk'); }, historyPollMs: 10 });
  try {
    const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.fallback, true);
    await sleep(50);
    assert.equal(historyCalls.length, 0);
    assert.equal(im.status().state, 'fallback');
  } finally { im.close('test'); }
});

test('IM close：断开实例、清空凭证与目标；空闲 30s（idleMs）自动关闭', async () => {
  const sdk = makeFakeSdk();
  const { im } = makeIm({ sdk, idleMs: 20 });
  await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
  assert.notEqual(im._creds, null);
  // 空闲自动关闭
  im.setActive(false);
  await sleep(50);
  assert.equal(im.status().state, 'idle');
  assert.equal(im._creds, null);
  assert.equal(im._target, null);
  assert.equal(sdk.instances[0].disconnectCalls >= 1, true);
  // 重新连上再手动 close
  im.setActive(true);
  await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
  assert.equal(im.status().connected, true);
  assert.notEqual(im._creds, null);
  im.close('leave');
  assert.equal(im._creds, null);
  assert.equal(im._sdk, null);
  assert.equal(im._target, null);
  assert.equal(im.status().state, 'idle');
  assert.equal(im.status().connected, false);
  // close 幂等
  im.close('again');
  assert.equal(im.status().state, 'idle');
});

test('IM connect：连接途中被 close（换目标）→ 旧回调 stale 不污染新状态', async () => {
  let releaseToken;
  const gate = new Promise((r) => { releaseToken = r; });
  let first = true;
  const sdk = makeFakeSdk();
  const { im, fetchTokenCalls } = makeIm({
    sdk,
    fetchToken: async (a) => {
      fetchTokenCalls.push(a);
      if (first) { first = false; await gate; }
      return { accId: SECRET_ACC, token: SECRET_TOK, addr: ['chatwl-a.example.com:443'] };
    },
  });
  try {
    const p1 = im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    await sleep(5);
    const p2 = im.connect({ kind: 'multi', roomId: 'R2', chatroomId: 'C2' });
    releaseToken();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.stale, true);
    assert.equal(r2.ok, true);
    assert.equal(im.status().kind, 'multi');
    assert.equal(im.status().state, 'connected');
    assert.equal(sdk.instances.length, 1); // 只为新目标建了实例
    assert.equal(sdk.instances[0].opts.chatroomId, 'C2');
  } finally { im.close('test'); }
});

// ---------- 聊天业务扩展（对面官方 App 可见）与本人资料 ----------

test('buildChatExt：serverExt / appName / clientExt 形状对齐官方落库 custom；数字字段转 number', () => {
  const ext = JSON.parse(buildChatExt({
    userId: '1000000002', nickname: '测试用户', avatarUrl: 'http://p3.music.126.net/a.jpg', gender: 1,
    ltType: 'FRIEND', roomId: 'R1', clientMsgId: 'lt-1-abc',
  }));
  assert.deepEqual(ext, {
    serverExt: {
      gender: 1, avatarUrl: 'http://p3.music.126.net/a.jpg', nickname: '测试用户',
      msgId: 'lt-1-abc', userId: 1000000002,
    },
    appName: 'music',
    clientExt: { bizType: 'listenTogether', ltType: 'FRIEND', roomId: 'R1', clientMsgId: 'lt-1-abc' },
  });
  // 缺省值 + 非数字 userId 保持字符串 + msgId 数字串转数字 + 多人房 ltType
  const e2 = JSON.parse(buildChatExt({ userId: 'ACC_x', msgId: '12345', ltType: 'MULTI_MATCH_SONG', roomId: 'R2', clientMsgId: 'c2' }));
  assert.equal(e2.serverExt.gender, 0);
  assert.equal(e2.serverExt.avatarUrl, '');
  assert.equal(e2.serverExt.nickname, '');
  assert.equal(e2.serverExt.userId, 'ACC_x');
  assert.equal(e2.serverExt.msgId, 12345);
  assert.equal(e2.clientExt.ltType, 'MULTI_MATCH_SONG');
  // 空参数也不抛，ltType 兜底 FRIEND
  const e3 = JSON.parse(buildChatExt());
  assert.equal(e3.appName, 'music');
  assert.equal(e3.clientExt.bizType, 'listenTogether');
  assert.equal(e3.clientExt.ltType, 'FRIEND');
  assert.equal(e3.serverExt.userId, '');
});

test('defaultFetchProfile：user_detail 取 profile（顶层 / data.profile）；非数字 uid / 无 netease / 无 profile 返回 null', async () => {
  const calls = [];
  const netease = {
    async call(mod, q) {
      calls.push([mod, q]);
      if (q.uid === '111') return { profile: { userId: 111, nickname: '甲', avatarUrl: 'http://a/1.jpg', gender: 1 } };
      if (q.uid === '222') return { data: { profile: { userId: '222', nickname: '乙', avatarUrl: '', gender: 0 } } };
      return { code: 200, data: {} };
    },
  };
  assert.deepEqual(await defaultFetchProfile(netease, '111'), { userId: '111', nickname: '甲', avatarUrl: 'http://a/1.jpg', gender: 1 });
  assert.deepEqual(await defaultFetchProfile(netease, '222'), { userId: '222', nickname: '乙', avatarUrl: '', gender: 0 });
  assert.equal(await defaultFetchProfile(netease, '333'), null);
  assert.equal(await defaultFetchProfile(netease, 'ACC_x'), null);
  assert.equal(await defaultFetchProfile(null, '111'), null);
  assert.deepEqual(calls.map((c) => c[0]), ['user_detail', 'user_detail', 'user_detail']);
});

test('IM send：SDK sendText 带官方同款业务扩展 custom（真实昵称/头像/性别），并作为 chatroomNick/Avatar 建连', async () => {
  const sdk = makeFakeSdk();
  const fetchProfileCalls = [];
  const { im, httpSendCalls } = makeIm({
    sdk,
    fetchProfile: async (uid) => {
      fetchProfileCalls.push(uid);
      return { userId: uid, nickname: '测试用户', avatarUrl: 'http://p3.music.126.net/av.jpg', gender: 1 };
    },
  });
  try {
    await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(fetchProfileCalls.length, 1);
    assert.equal(fetchProfileCalls[0], SECRET_ACC);
    assert.equal(sdk.instances[0].opts.chatroomNick, '测试用户');
    assert.equal(sdk.instances[0].opts.chatroomAvatar, 'http://p3.music.126.net/av.jpg');
    const r = await im.send('  hello~ ');
    assert.equal(r.ok, true);
    assert.equal(r.via, 'sdk');
    assert.match(r.clientMsgId, /^lt-\d+-[a-z0-9]+$/);
    assert.equal(sdk.instances[0].sendTextArgs.length, 1);
    const arg = sdk.instances[0].sendTextArgs[0];
    assert.equal(arg.text, 'hello~');
    assert.equal(typeof arg.custom, 'string');
    const ext = JSON.parse(arg.custom);
    assert.equal(ext.appName, 'music');
    assert.equal(ext.clientExt.bizType, 'listenTogether');
    assert.equal(ext.clientExt.ltType, 'FRIEND');
    assert.equal(ext.clientExt.roomId, 'R1');
    assert.equal(ext.clientExt.clientMsgId, r.clientMsgId);
    assert.equal(ext.serverExt.userId, SECRET_ACC);
    assert.equal(ext.serverExt.nickname, '测试用户');
    assert.equal(ext.serverExt.avatarUrl, 'http://p3.music.126.net/av.jpg');
    assert.equal(ext.serverExt.gender, 1);
    assert.equal(httpSendCalls.length, 0);
    // 资料只取一次（缓存）
    await im.send('第二条');
    assert.equal(fetchProfileCalls.length, 1);
  } finally { im.close('test'); }
  // 多人房：ltType = MULTI_MATCH_SONG
  const multi = makeIm({ fetchProfile: async (uid) => ({ userId: uid, nickname: '多', avatarUrl: '', gender: 0 }) });
  try {
    await multi.im.connect({ kind: 'multi', roomId: 'R9', chatroomId: 'C9' });
    await multi.im.send('hi');
    assert.equal(JSON.parse(multi.sdk.instances[0].sendTextArgs[0].custom).clientExt.ltType, 'MULTI_MATCH_SONG');
  } finally { multi.im.close('test'); }
});

test('IM send：资料获取失败 → 昵称兜底、空头像，仍带 custom 发出', async () => {
  const sdk = makeFakeSdk();
  const { im } = makeIm({ sdk, fetchProfile: async () => { throw new Error('profile down'); } });
  try {
    const r = await im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.ok, true);
    assert.equal(sdk.instances[0].opts.chatroomNick, 'tester');
    assert.equal(sdk.instances[0].opts.chatroomAvatar, ' ');
    const s = await im.send('还能发');
    assert.equal(s.via, 'sdk');
    const ext = JSON.parse(sdk.instances[0].sendTextArgs[0].custom);
    assert.equal(ext.serverExt.nickname, 'tester');
    assert.equal(ext.serverExt.avatarUrl, '');
    assert.equal(ext.serverExt.gender, 0);
    assert.equal(ext.serverExt.userId, SECRET_ACC);
  } finally { im.close('test'); }
  // 未注入 fetchProfile 且无 netease（老调用方）：不抛错，照常兜底
  const bare = makeIm({});
  try {
    const r = await bare.im.connect({ kind: 'friend', roomId: 'R1', chatroomId: 'C1' });
    assert.equal(r.ok, true);
    assert.equal(bare.sdk.instances[0].opts.chatroomNick, 'tester');
    const s = await bare.im.send('bare');
    assert.equal(s.via, 'sdk');
    assert.equal(JSON.parse(bare.sdk.instances[0].sendTextArgs[0].custom).appName, 'music');
  } finally { bare.im.close('test'); }
});
