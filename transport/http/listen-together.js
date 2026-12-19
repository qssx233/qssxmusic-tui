'use strict';
/**
 * 一起听 HTTP 路由（transport/http/listen-together.js）
 * /api/listen-together/state|create|join|leave|report —— 编排在 ops/listen-together/ops.js；
 * SSE /api/listen-together/events 把房间状态实时推给页面（镜像 /api/preview/events）。
 */
function registerListenTogetherRoutes(app, ctx) {
  const { ops, listenTogether } = ctx;

  const sendOp = (res, r) => {
    if (!r.ok) return res.json({ ok: false, error: r.error, ...(r.code ? { code: r.code } : {}), ...(r.hint ? { hint: r.hint } : {}) });
    res.json({ ok: true, data: r.data });
  };

  app.get('/api/listen-together/state', async (req, res) => {
    const r = await ops.run('lt.status', {});
    sendOp(res, r);
  });

  app.post('/api/listen-together/create', async (req, res) => {
    const { force } = req.body || {};
    sendOp(res, await ops.run('lt.create', { force: !!force }));
  });

  app.post('/api/listen-together/join', async (req, res) => {
    const { link, roomId, inviterId } = req.body || {};
    sendOp(res, await ops.run('lt.join', { link, roomId, inviterId }));
  });

  app.post('/api/listen-together/leave', async (req, res) => {
    sendOp(res, await ops.run('lt.leave', {}));
  });

  app.post('/api/listen-together/report', async (req, res) => {
    const { commandType, songId, progress, playStatus } = req.body || {};
    sendOp(res, await ops.run('lt.report', { commandType, songId, progress, playStatus }));
  });

  // 把本机当前播放（列表 + GOTO）一次推送给对端（双人房）
  app.post('/api/listen-together/push', async (req, res) => {
    const { songId, progress, playStatus } = req.body || {};
    sendOp(res, await ops.run('lt.push', { songId, progress, playStatus }));
  });

  // 把房间播放列表同步到本机队列并预缓存歌曲（双人房）
  app.post('/api/listen-together/playlist/sync', async (req, res) => {
    const { precache, limit } = req.body || {};
    sendOp(res, await ops.run('lt.playlist.sync', { precache, limit }));
  });

  // 扫描私信里的一起听邀请（只返回结构化结果，不回传私信原文、不落盘）
  app.get('/api/listen-together/invitations', async (req, res) => {
    sendOp(res, await ops.run('lt.invites.scan', {}));
  });

  // ---------- 陌生人随机匹配（docs/listen-together.md §13.5） ----------
  app.post('/api/listen-together/match/start', async (req, res) => {
    const { songId, type } = req.body || {};
    sendOp(res, await ops.run('lt.match.start', { songId, type }));
  });

  app.post('/api/listen-together/match/cancel', async (req, res) => {
    sendOp(res, await ops.run('lt.match.cancel', {}));
  });

  app.get('/api/listen-together/match/status', async (req, res) => {
    sendOp(res, await ops.run('lt.match.status', {}));
  });

  app.post('/api/listen-together/match/ack', async (req, res) => {
    const { roomId } = req.body || {};
    sendOp(res, await ops.run('lt.match.ack', { roomId }));
  });

  // ---------- 多人房（docs/listen-together.md §11） ----------
  app.post('/api/listen-together/multi/create', async (req, res) => {
    const { songId, type, force } = req.body || {};
    sendOp(res, await ops.run('lt.multi.create', { songId, type, force: !!force }));
  });

  app.post('/api/listen-together/multi/join', async (req, res) => {
    const { link, roomId, inviterUid, inviterId } = req.body || {};
    sendOp(res, await ops.run('lt.multi.join', { link, roomId, inviterUid: inviterUid || inviterId }));
  });

  app.post('/api/listen-together/multi/leave', async (req, res) => {
    sendOp(res, await ops.run('lt.multi.leave', {}));
  });

  app.get('/api/listen-together/multi/status', async (req, res) => {
    sendOp(res, await ops.run('lt.multi.status', {}));
  });

  app.get('/api/listen-together/multi/queue', async (req, res) => {
    const cursor = req.query && req.query.cursor ? String(req.query.cursor) : undefined;
    sendOp(res, await ops.run('lt.multi.queue', { cursor }));
  });

  app.post('/api/listen-together/multi/operate', async (req, res) => {
    const { operate, songId, bizId } = req.body || {};
    sendOp(res, await ops.run('lt.multi.operate', { operate, songId, bizId }));
  });

  // ---------- 聊天 / IM 桥 / 私信文本邀请（docs/listen-together.md §12） ----------
  app.get('/api/listen-together/chat/history', async (req, res) => {
    const q = req.query || {};
    const limit = q.limit !== undefined && q.limit !== '' ? Number(q.limit) : undefined;
    const cursor = q.cursor ? String(q.cursor) : undefined;
    sendOp(res, await ops.run('lt.chat.history', { limit, cursor }));
  });

  app.post('/api/listen-together/chat/send', async (req, res) => {
    const { text } = req.body || {};
    sendOp(res, await ops.run('lt.chat.send', { text }));
  });

  app.get('/api/listen-together/im/status', async (req, res) => {
    sendOp(res, await ops.run('lt.im.status', {}));
  });

  app.post('/api/listen-together/invite/send', async (req, res) => {
    const { uid } = req.body || {};
    sendOp(res, await ops.run('lt.invite.send', { uid: uid != null ? String(uid) : uid }));
  });

  app.get('/api/listen-together/invite/contacts', async (req, res) => {
    sendOp(res, await ops.run('lt.invite.contacts', {}));
  });

  // SSE：房间状态（成员/当前同步歌/本机态/远端指令）实时推给页面；
  // 首帧仍为 state（契约兼容），其后追加命名事件 chat / chat-status / im-status / multi-state。
  app.get('/api/listen-together/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders && res.flushHeaders();

    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const handlers = {
      state: (s) => send('state', s),
      chat: (m) => send('chat', m),
      'chat-status': (s) => send('chat-status', s),
      'im-status': (s) => send('im-status', s),
      'multi-state': (s) => send('multi-state', s),
    };
    for (const ev of Object.keys(handlers)) listenTogether.on(ev, handlers[ev]);
    send('state', listenTogether.snapshot());
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(ping);
      for (const ev of Object.keys(handlers)) listenTogether.off(ev, handlers[ev]);
    });
  });
}

module.exports = { registerListenTogetherRoutes };
