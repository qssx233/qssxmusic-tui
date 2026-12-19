'use strict';
/**
 * /listen-together（/lt）CLI 命令单元测试：
 *   - 参数解析 → ops 映射（parseListenTogether）
 *   - 渲染函数（状态卡 / 房间 / 多人房 / 队列 / 聊天 / 邀请 / IM）
 *   - 通过 createCommands 的真实分发链路（stub 掉 index.js 的 ops）
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const { parseListenTogether, renderListenTogetherResult } = require(path.join(ROOT, 'lib/cli/listen-together.js'));
const catalog = require(path.join(ROOT, 'lib/cli/catalog.js'));

test('listen-together 参数解析：双人房 / 多人房 / 聊天 / 邀请 全子命令映射到正确 ops', () => {
  const P = (args, opts) => parseListenTogether(args, opts || {});
  assert.deepStrictEqual(P([]), { op: 'lt.status', params: {}, render: 'status' });
  assert.deepStrictEqual(P(['status']), { op: 'lt.status', params: {}, render: 'status' });
  assert.deepStrictEqual(P(['create'], { force: true }), { op: 'lt.create', params: { force: true }, render: 'room', action: 'create' });
  assert.deepStrictEqual(P(['create'], { force: 'false' }).params, { force: false });
  assert.deepStrictEqual(P(['join'], { link: 'https://st.music.163.com/listen-together/share/?roomId=r&inviterId=1' }).params,
    { link: 'https://st.music.163.com/listen-together/share/?roomId=r&inviterId=1' });
  assert.deepStrictEqual(P(['join'], { roomId: 'r', inviterId: '1' }).params, { roomId: 'r', inviterId: '1' });
  assert.strictEqual(P(['join'], { roomId: 'r', inviterUid: '1' }).params.inviterId, '1');
  assert.deepStrictEqual(P(['leave']), { op: 'lt.leave', params: {}, render: 'leave' });
  assert.deepStrictEqual(P(['report', 'goto'], { progress: '1200', playStatus: 'pause' }),
    { op: 'lt.report', params: { commandType: 'GOTO', progress: '1200', playStatus: 'PAUSE' }, render: 'report' });
  assert.deepStrictEqual(P(['scan']), { op: 'lt.invites.scan', params: {}, render: 'invites' });
  assert.deepStrictEqual(P(['multi'], {}), { op: 'lt.multi.status', params: {}, render: 'multi' });
  assert.deepStrictEqual(P(['multi', 'create'], { songId: '123', type: '2' }),
    { op: 'lt.multi.create', params: { songId: '123', type: 2 }, render: 'room', action: 'multi-create' });
  assert.deepStrictEqual(P(['multi', 'join'], { roomId: 'r', inviterUid: '9' }).params, { roomId: 'r', inviterUid: '9' });
  assert.deepStrictEqual(P(['multi', 'join'], { roomId: 'r', inviterId: '9' }).params, { roomId: 'r', inviterUid: '9' });
  assert.deepStrictEqual(P(['multi', 'leave']), { op: 'lt.multi.leave', params: {}, render: 'leave' });
  assert.deepStrictEqual(P(['multi', 'queue'], { cursor: 'c1' }), { op: 'lt.multi.queue', params: { cursor: 'c1' }, render: 'multi-queue' });
  assert.deepStrictEqual(P(['multi', 'operate', 'add']), { op: 'lt.multi.operate', params: { operate: 1 }, render: 'operate' });
  assert.deepStrictEqual(P(['multi', 'operate', 'switch', '456'], { bizId: '7' }).params, { operate: 4, songId: '456', bizId: '7' });
  assert.strictEqual(P(['multi', 'operate', 'rm']).params.operate, 7);
  assert.deepStrictEqual(P(['chat'], {}), { op: 'lt.chat.history', params: {}, render: 'chat-history' });
  assert.deepStrictEqual(P(['chat', 'send', '你好', '世界']), { op: 'lt.chat.send', params: { text: '你好 世界' }, render: 'chat-send' });
  assert.deepStrictEqual(P(['chat', 'history'], { limit: '10', cursor: 'x' }), { op: 'lt.chat.history', params: { limit: '10', cursor: 'x' }, render: 'chat-history' });
  assert.deepStrictEqual(P(['im']), { op: 'lt.im.status', params: {}, render: 'im' });
  assert.deepStrictEqual(P(['chat', 'status']), { op: 'lt.im.status', params: {}, render: 'im' });
  assert.deepStrictEqual(P(['invite']), { op: 'lt.invite.contacts', params: {}, render: 'contacts' });
  assert.deepStrictEqual(P(['invite', 'send'], { uid: '456' }), { op: 'lt.invite.send', params: { uid: '456' }, render: 'invite-send' });
  assert.strictEqual(P(['invite', '123']).op, 'lt.invite.send');
  // 手动推送本地播放：正式名 + 两个中文别名都映射到 lt.push，参数与 report 同构
  assert.deepStrictEqual(P(['push'], { songId: '123', progress: '5000', playStatus: 'pause' }),
    { op: 'lt.push', params: { songId: '123', progress: '5000', playStatus: 'PAUSE' }, render: 'push' });
  assert.deepStrictEqual(P(['推送']), { op: 'lt.push', params: {}, render: 'push' });
  assert.deepStrictEqual(P(['推给对面'], { songId: '456' }), { op: 'lt.push', params: { songId: '456' }, render: 'push' });
});

test('listen-together 参数解析：缺参 / 非法子命令给出用法错误而不是误发请求', () => {
  assert.match(parseListenTogether(['join'], {}).error, /用法：\/lt join/);
  assert.match(parseListenTogether(['multi', 'join'], { roomId: 'r' }).error, /inviterUid/);
  assert.match(parseListenTogether(['multi', 'operate', '9'], {}).error, /operate/);
  assert.match(parseListenTogether(['chat', 'send'], {}).error, /chat send/);
  assert.match(parseListenTogether(['invite', 'send'], {}).error, /uid/);
  assert.match(parseListenTogether(['wat'], {}).error, /未知子命令/);
  assert.match(parseListenTogether(['multi', 'wat'], {}).error, /未知子命令/);
});

test('listen-together 渲染：状态卡 / 房间 / 多人房 / 队列 / 聊天 / 邀请 / IM', () => {
  const now = Date.now();
  const status = renderListenTogetherResult('status', {
    enabled: true, connected: true, status: 'hosting', kind: 'friend', roomId: 'r1', chatRoomId: 'c1',
    inviterId: '100', creatorId: '100', role: 'host', members: [{ userId: '100', nickname: 'A' }, { userId: '200', nickname: 'B' }],
    inviteLink: 'https://st.music.163.com/listen-together/share/?roomId=r1&inviterId=100',
    local: { active: true, songId: '123', name: '晴天', playing: true, positionMs: 65000, durationMs: 269000 },
    remote: { commandType: 'GOTO', songId: '456', playStatus: 'PLAY', progress: 30000, serverSeq: 7, at: now - 5000 },
    imStatus: { state: 'fallback', mode: 'http', fallback: true }, lastError: 'x', lastHeartbeatError: 'hb',
    pollMs: 2000, heartbeatMs: 20000, progressMs: 15000, lastPollAt: now - 1000, lastHeartbeatAt: now - 2000, lastProgressAt: now - 3000,
    netease: { code: 200, inRoom: true },
  });
  const stText = status.join('\n');
  assert.match(stText, /房主（hosting）/);
  assert.match(stText, /双人房 · roomId=r1/);
  assert.match(stText, /A\(100\)/);
  assert.match(stText, /晴天/);
  assert.match(stText, /GOTO/);
  assert.match(stText, /降级 HTTP/);
  assert.match(stText, /心跳错误/);

  assert.match(renderListenTogetherResult('status', { enabled: false, status: 'idle', local: {} }).join('\n'), /listenTogether\.enabled=true/);

  const room = renderListenTogetherResult('room', { kind: 'multi', roomId: 'mr', role: 'host', inviteLink: 'https://x' }, { action: 'multi-create' }).join('\n');
  assert.match(room, /创建多人房成功/);
  assert.match(room, /roomId=mr/);
  assert.match(renderListenTogetherResult('room', { kind: 'friend', roomId: 'r', existing: true }, { action: 'join' }).join('\n'), /未重建/);

  assert.match(renderListenTogetherResult('leave', { ended: true, roomId: 'r1', kind: 'friend', warning: 'w' }).join('\n'), /已退出双人房房间/);
  assert.match(renderListenTogetherResult('leave', { ended: false }).join('\n'), /不在任何一起听房间/);

  assert.match(renderListenTogetherResult('report', { commandType: 'PAUSE', songId: '123', playStatus: 'PAUSE', progress: 61000, clientSeq: 3 }).join('\n'), /clientSeq=3/);

  const push = renderListenTogetherResult('push', {
    songId: '123', name: '晴天', playStatus: 'PLAY', progress: 65000,
    list: { commandType: 'REPLACE', displayList: ['123', '456'], version: now },
    play: { commandType: 'GOTO', clientSeq: 9 },
  }).join('\n');
  assert.match(push, /一起听 · 推送本地播放/);
  assert.match(push, /已推送：晴天/);
  assert.match(push, /PLAY/);
  assert.match(push, /123, 456/);
  assert.match(push, /GOTO · clientSeq=9/);
  // 无歌名时回退显示 songId；无 clientSeq 时不渲染指令行
  const pushMin = renderListenTogetherResult('push', { songId: '789', list: {} }).join('\n');
  assert.match(pushMin, /歌曲 789/);
  assert.doesNotMatch(pushMin, /指令：/);

  const invites = renderListenTogetherResult('invites', {
    scannedContacts: 2, scannedMessages: 10, scannedAt: now,
    invites: [
      { kind: 'duo', roomId: 'r1', inviterUid: '100', songId: '123', time: now, source: 'web' },
      { kind: 'multi', roomId: 'm1', inviterUid: '200', songId: '', time: now - 1000, source: 'deep' },
    ],
    warnings: ['单个联系人失败'],
  }).join('\n');
  assert.match(invites, /双人 · roomId=r1/);
  assert.match(invites, /\/lt join --roomId=r1 --inviterId=100/);
  assert.match(invites, /\/lt multi join --roomId=m1 --inviterUid=200/);
  assert.match(invites, /单个联系人失败/);

  const multi = renderListenTogetherResult('multi', {
    kind: 'multi', active: true, status: 'hosting', roomId: 'm1', chatRoomId: 'mc1', role: 'host',
    onlineNums: 2, members: [{ userId: '1', nickname: 'A' }], current: { songId: '123', title: '歌' },
    nextSongs: [{ songId: '456', title: '下一首' }], waitSongCount: 1, permission: { addSong: true, switchSong: false },
    heartBeatDuration: 30, inviteLink: 'https://x',
  }).join('\n');
  assert.match(multi, /有效 · 房主（hosting）/);
  assert.match(multi, /当前/);
  assert.match(multi, /推歌=开 · 切歌=关/);
  assert.match(multi, /30s/);
  assert.match(renderListenTogetherResult('multi', { kind: 'multi', active: false, status: 'expired', roomId: 'm1', lastError: '过期' }).join('\n'), /已失效/);

  const queue = renderListenTogetherResult('multi-queue', {
    current: { songId: '1', title: '当前曲' }, wait: [{ songId: '2', title: '待播 A', bizId: '9' }], played: [{ songId: '3', title: '已播 A' }],
    waitSongCount: 1, source: 'snapshot', warnings: ['待播列表读取失败'],
  }).join('\n');
  assert.match(queue, /当前曲/);
  assert.match(queue, /待播 A/);
  assert.match(queue, /已播 A/);
  assert.match(queue, /降级/);
  assert.match(queue, /待播列表读取失败/);

  assert.match(renderListenTogetherResult('operate', { operate: 4, name: 'SWITCH', songId: '9', bizId: '0' }).join('\n'), /切歌（SWITCH）/);

  const hist = renderListenTogetherResult('chat-history', {
    messages: [{ sendTime: now, nickname: 'A', text: 'hi', own: false }, { sendTime: now + 1, sendUid: '2', text: 'me', own: true }],
    source: 'im-buffer', supported: false, hasMore: false,
  }).join('\n');
  assert.match(hist, /A：hi/);
  assert.match(hist, /我：me/);
  assert.match(hist, /双人房上游无 HTTP 历史通道/);
  const histErr = renderListenTogetherResult('chat-history', { messages: [], source: 'im-buffer', supported: false }, { error: '读取失败', code: 'ELT_IM' }).join('\n');
  assert.match(histErr, /读取失败（ELT_IM）/);

  assert.match(renderListenTogetherResult('chat-send', { text: 'hello', via: 'http', fallback: true }).join('\n'), /已发送：hello（via http · IM SDK 失败已降级 HTTP）/);
  const im = renderListenTogetherResult('im', { enabled: true, available: false, state: 'fallback', mode: 'http', fallback: true, lastError: 'x' }).join('\n');
  assert.match(im, /未连通（SDK 已加载但尚未连上，仅 HTTP 兜底）/);
  assert.match(im, /fallback · 通道 http · 降级 HTTP/);
  assert.match(renderListenTogetherResult('invite-send', { uid: '1', kind: 'multi', link: 'https://l', message: '来和我一起听歌吧：https://l' }).join('\n'), /uid 1（多人房）/);
  assert.match(renderListenTogetherResult('contacts', { contacts: [{ uid: '1', nickname: 'A' }], count: 1 }).join('\n'), /A · uid=1/);
});

test('listen-together catalog：别名 / 帮助 / 补全元数据齐备', () => {
  assert.strictEqual(catalog.COMMAND_ALIAS.lt, 'listen-together');
  assert.strictEqual(catalog.COMMAND_ALIAS['listen-together'], 'listen-together');
  assert.ok(catalog.COMMAND_DOCS['listen-together']);
  assert.ok(catalog.COMPLETION_META.some((m) => m.name === 'listen-together'));
  assert.ok(catalog.HELP_GROUPS.some((g) => g.items.some((it) => it[0].startsWith('/listen-together'))));
  // push 命令：帮助组、参数卡、补全元数据都要能查到
  assert.ok(catalog.HELP_GROUPS.some((g) => g.items.some((it) => it[0] === '/lt push')));
  assert.ok(catalog.COMMAND_DOCS['listen-together'].subs.some((s) => s[0].startsWith('push [')));
  assert.ok(catalog.COMPLETION_META.find((m) => m.name === 'listen-together').subs.includes('push'));
  // syncpl（同步对面歌单）：帮助组、参数卡、补全元数据都要能查到
  assert.ok(catalog.HELP_GROUPS.some((g) => g.items.some((it) => it[0] === '/lt syncpl')));
  assert.ok(catalog.COMMAND_DOCS['listen-together'].subs.some((s) => s[0].startsWith('syncpl [')));
  assert.ok(catalog.COMPLETION_META.find((m) => m.name === 'listen-together').subs.includes('syncpl'));
});

test('listen-together syncpl：别名 / precache / limit 参数与渲染', () => {
  const P = (args, opts) => parseListenTogether(args, opts || {});
  assert.deepStrictEqual(P(['syncpl']), { op: 'lt.playlist.sync', params: {}, render: 'playlist-sync' });
  assert.deepStrictEqual(P(['sync-playlist'], { precache: 'false' }), { op: 'lt.playlist.sync', params: { precache: false }, render: 'playlist-sync' });
  assert.deepStrictEqual(P(['pull'], { precache: 'true', limit: '5' }), { op: 'lt.playlist.sync', params: { precache: true, limit: '5' }, render: 'playlist-sync' });
  assert.deepStrictEqual(P(['同步对面歌单']), { op: 'lt.playlist.sync', params: {}, render: 'playlist-sync' });
  assert.deepStrictEqual(P(['同步对面列表'], { precache: '0' }).params, { precache: false });

  const out = renderListenTogetherResult('playlist-sync', {
    roomId: 'R1', count: 2, playMode: 'RANDOM', mode: 'shuffle', index: 1,
    songs: [{ id: '111', name: '第一首' }, { id: '222', name: '第二首' }],
    precache: { started: true, total: 2 },
  }).join('\n');
  assert.match(out, /一起听 · 同步房间歌单/);
  assert.match(out, /2 首 · 房间模式 RANDOM · 本机 shuffle/);
  assert.match(out, /1\. 第一首 · 111/);
  assert.match(out, /2\. 第二首 {2}← 当前 · 222/);
  assert.match(out, /预缓存\s+后台进行中（2 首）/);
  assert.match(renderListenTogetherResult('playlist-sync', { count: 1, songs: [], precache: { started: false, total: 1 } }).join('\n'), /预缓存\s+已关闭/);
  // 超过 15 首时折叠
  const many = Array.from({ length: 17 }, (_, i) => ({ id: String(i + 1), name: 'S' + (i + 1) }));
  assert.match(renderListenTogetherResult('playlist-sync', { count: 17, songs: many, precache: { started: false } }).join('\n'), /还有 2 首/);
});

test('listen-together CLI 分发：子命令 → ops.run 参数与失败处理', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neteast-lt-cli-'));
  const oldRoot = process.env.NETEASE_APP_ROOT;
  process.env.NETEASE_APP_ROOT = tmp;
  const idx = require.resolve(path.join(ROOT, 'index.js'));
  const oldEntry = require.cache[idx];
  const calls = [];
  let nextResult = null;
  const fakeOps = {
    list: () => [],
    describe: () => null,
    run: async (name, params) => {
      calls.push([name, params]);
      if (nextResult) return nextResult;
      if (name === 'lt.status') return { ok: true, data: { enabled: true, status: 'idle', kind: '', connected: false, local: { active: false }, pollMs: 2000, heartbeatMs: 20000, progressMs: 15000 } };
      return { ok: true, data: { ok: true, ended: true, roomId: 'r', kind: 'friend' } };
    },
  };
  require.cache[idx] = { id: idx, filename: idx, loaded: true, exports: { ops: fakeOps, logger: { recent: () => [] } } };
  try {
    const { createCommands } = require(path.join(ROOT, 'lib/cli/commands.js'));
    const c = createCommands({});
    const lines = [
      ['/lt', 'lt.status', {}],
      ['/listen-together status', 'lt.status', {}],
      ['/lt create --force', 'lt.create', { force: true }],
      ['/lt join --roomId=abc --inviterId=123', 'lt.join', { roomId: 'abc', inviterId: '123' }],
      ['/lt join "https://st.music.163.com/listen-together/share/?roomId=a&inviterId=b"', 'lt.join', { link: 'https://st.music.163.com/listen-together/share/?roomId=a&inviterId=b' }],
      ['/lt leave', 'lt.leave', {}],
      ['/lt report goto --songId=123 --progress=5000 --playStatus=pause', 'lt.report', { commandType: 'GOTO', songId: '123', progress: '5000', playStatus: 'PAUSE' }],
      ['/lt push --songId=123 --progress=5000 --playStatus=pause', 'lt.push', { songId: '123', progress: '5000', playStatus: 'PAUSE' }],
      ['/lt 推给对面', 'lt.push', {}],
      ['/lt syncpl --precache=false --limit=5', 'lt.playlist.sync', { precache: false, limit: '5' }],
      ['/lt 同步对面歌单', 'lt.playlist.sync', {}],
      ['/lt scan', 'lt.invites.scan', {}],
      ['/lt multi create --songId=123 --type=2', 'lt.multi.create', { songId: '123', type: 2 }],
      ['/lt multi join --roomId=r --inviterUid=9', 'lt.multi.join', { roomId: 'r', inviterUid: '9' }],
      ['/lt multi leave', 'lt.multi.leave', {}],
      ['/lt multi status', 'lt.multi.status', {}],
      ['/lt multi queue --cursor=c1', 'lt.multi.queue', { cursor: 'c1' }],
      ['/lt multi operate switch --bizId=7', 'lt.multi.operate', { operate: 4, bizId: '7' }],
      ['/lt chat send 你好 世界', 'lt.chat.send', { text: '你好 世界' }],
      ['/lt chat history --limit=10', 'lt.chat.history', { limit: '10' }],
      ['/lt im', 'lt.im.status', {}],
      ['/lt invite send 456', 'lt.invite.send', { uid: '456' }],
      ['/lt invite contacts', 'lt.invite.contacts', {}],
    ];
    for (const [line, op, params] of lines) {
      calls.length = 0;
      nextResult = null;
      const r = await c.execute(line);
      assert.strictEqual(r.ok, true, `${line} 应成功：${r.error || ''}`);
      assert.deepStrictEqual(calls, [[op, params]], `${line} 应调用 ${op}`);
    }

    // 参数错误（缺参）不发任何 ops 请求
    calls.length = 0;
    let r = await c.execute('/lt multi operate 9');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(calls.length, 0);

    // ops 业务失败：错误信息带原因与错误码
    calls.length = 0;
    nextResult = { ok: false, error: '需要先登录网易云', code: 'ELT_LOGIN' };
    r = await c.execute('/lt create');
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /需要先登录网易云/);
    assert.match(r.error, /ELT_LOGIN/);

    // 聊天历史降级：ok:false 但带本机缓冲 data → 仍展示缓冲，不当作命令失败
    calls.length = 0;
    nextResult = { ok: false, error: '历史接口失败', code: 'ELT_IM', data: { messages: [{ sendTime: Date.now(), nickname: 'A', text: '缓冲消息', own: false }], source: 'im-buffer', supported: false } };
    r = await c.execute('/lt chat history');
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(calls, [['lt.chat.history', {}]]);

    // /help listen-together 参数卡可渲染（不执行命令）
    calls.length = 0;
    r = await c.execute('/help listen-together');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(calls.length, 0);
  } finally {
    if (oldEntry) require.cache[idx] = oldEntry; else delete require.cache[idx];
    if (oldRoot === undefined) delete process.env.NETEASE_APP_ROOT; else process.env.NETEASE_APP_ROOT = oldRoot;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* Windows 文件占用时忽略 */ }
  }
});

test('listen-together match：随机匹配子命令解析、渲染与 catalog', () => {
  const P = (args, opts) => parseListenTogether(args, opts || {});
  assert.deepStrictEqual(P(['match']), { op: 'lt.match.start', params: {}, render: 'match', action: 'match-start' });
  assert.deepStrictEqual(P(['match', 'start'], { songId: '123', type: '2' }),
    { op: 'lt.match.start', params: { songId: '123', type: 2 }, render: 'match', action: 'match-start' });
  assert.deepStrictEqual(P(['随机匹配']), { op: 'lt.match.start', params: {}, render: 'match', action: 'match-start' });
  assert.deepStrictEqual(P(['match', 'cancel']), { op: 'lt.match.cancel', params: {}, render: 'match', action: 'match-cancel' });
  assert.deepStrictEqual(P(['match', 'status']), { op: 'lt.match.status', params: {}, render: 'match', action: 'match-status' });
  assert.deepStrictEqual(P(['match', 'ack', 'ROOM_1']), { op: 'lt.match.ack', params: { roomId: 'ROOM_1' }, render: 'match', action: 'match-ack' });
  assert.deepStrictEqual(P(['match', 'ack'], { roomId: 'ROOM_2' }).params, { roomId: 'ROOM_2' });
  assert.match(P(['match', 'ack']).error, /roomId/);
  assert.match(P(['match', 'wat']).error, /用法：\/lt match/);

  const started = renderListenTogetherResult('match', { matching: true, songId: '123', maxWaitMs: 30000 }, { action: 'match-start' }).join('\n');
  assert.match(started, /一起听 · 陌生人随机匹配/);
  assert.match(started, /最多等待 30s/);
  assert.match(started, /123/);
  const status = renderListenTogetherResult('match', {
    matching: false, lastMatchResult: { ok: true, roomId: 'R9' },
  }, { action: 'match-status' }).join('\n');
  assert.match(status, /匹配中\s+否/);
  assert.match(status, /成功 · 房间 R9/);
  assert.match(catalog.COMMAND_DOCS['listen-together'].subs.join(' '), /match \[/);
  assert.ok(catalog.COMPLETION_META.find((x) => x.name === 'listen-together').subs.includes('match'));
});
