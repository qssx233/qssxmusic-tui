'use strict';
/** ops/listen-together/* —— 网易云「一起听」房间客户端（docs/listen-together.md §7） */
const { define, s, b, n } = require('../_helpers');
const { PLAY_TYPES } = require('../../lib/listen-together');
const { extractInvitesFromPrivateMessages } = require('../../lib/listen-together-invite');

// ---------- 私信邀请扫描（lt.invites.scan） ----------
/** 最多扫描几个最近联系人 / 每个联系人取最近多少条私信 */
const SCAN_CONTACT_LIMIT = 5;
const SCAN_HISTORY_LIMIT = 30;

/** 把任意拒绝值 / 错误转成安全文案：纯对象没有 message/msg/code 时回退「未知错误」，绝不产出 undefined */
function safeErrText(e) {
  if (e == null) return '未知错误';
  if (typeof e === 'string') return e.trim() || '未知错误';
  const raw = e && (e.message || e.msg || e.code);
  const text = raw == null ? '' : String(raw).trim();
  return text || '未知错误';
}

/** 从响应体里宽松取第一个数组（上游字段名可能随版本变化） */
function firstArray(body, keys) {
  if (!body || typeof body !== 'object') return [];
  if (Array.isArray(body)) return body;
  for (const k of keys) if (Array.isArray(body[k])) return body[k];
  if (body.data && typeof body.data === 'object') {
    if (Array.isArray(body.data)) return body.data;
    for (const k of keys) if (Array.isArray(body.data[k])) return body.data[k];
  }
  return [];
}

/** 从联系人条目里取对方 uid（纯数字串）；拿不到返回 '' */
function contactUidOf(c) {
  if (c == null) return '';
  if (typeof c === 'number' || typeof c === 'string') {
    const s = String(c).trim();
    return /^\d{1,24}$/.test(s) ? s : '';
  }
  if (typeof c !== 'object') return '';
  const cands = [
    c.userId, c.uid, c.peerUserId, c.peerUid, c.targetUserId, c.targetUid, c.fromUserId,
    c.user && c.user.userId, c.user && c.user.uid,
    c.id,   // 兜底：个别版本联系人条目只给数字 id
  ];
  for (const v of cands) {
    if (v == null) continue;
    const s = String(v).trim();
    if (/^\d{1,24}$/.test(s)) return s;
  }
  return '';
}

/**
 * 扫描私信里的一起听邀请：msg_private 取最近联系人（最多 5 个、跳过自己）→
 * 逐个 msg_private_history 取最近 30 条 → extractInvitesFromPrivateMessages 提取结构化邀请。
 * 只返回 kind/roomId/inviterUid/songId/time/source，不返回私信原文 / 昵称，不落盘；单个联系人失败只记 warning。
 */
async function scanPrivateInvites(ctx) {
  const netease = ctx.netease;
  if (!netease || typeof netease.call !== 'function') {
    return { ok: false, error: '当前运行环境没有可用的网易接口客户端', code: 'ELT_API' };
  }
  const lt = ctx.listenTogether;
  const snap = lt && typeof lt.snapshot === 'function' ? lt.snapshot() : null;
  if (snap && snap.enabled === false) {
    return { ok: false, error: '一起听已在设置里关闭（listenTogether.enabled）', code: 'ELT_DISABLED' };
  }

  // 本人 uid：跳过自己发出的邀请（游客/房主场景都可信；拿不到登录态直接报 ELT_LOGIN）
  let selfUid = '';
  try {
    const st = await netease.loginStatus();
    if (st && st.loggedIn && st.userId) selfUid = String(st.userId);
    else return { ok: false, error: (st && st.error) || '需要先登录网易云才能扫描私信邀请', code: 'ELT_LOGIN' };
  } catch (e) {
    return { ok: false, error: `查询登录状态失败：${safeErrText(e)}`, code: 'ELT_LOGIN' };
  }

  let contactsBody;
  try {
    contactsBody = await netease.call('msg_private', { offset: 0, limit: 30 });
  } catch (e) {
    return { ok: false, error: `读取私信联系人失败：${safeErrText(e)}`, code: 'ELT_API' };
  }
  if (contactsBody && contactsBody.code !== undefined && Number(contactsBody.code) !== 200) {
    const code = Number(contactsBody.code);
    const msg = contactsBody.msg || contactsBody.message || '';
    return {
      ok: false,
      error: `读取私信联系人失败(code=${code})${msg ? `：${msg}` : ''}`,
      code: code === 301 ? 'ELT_LOGIN' : 'ELT_API',
    };
  }

  const contacts = firstArray(contactsBody, ['msgs', 'contacts', 'users', 'list', 'records', 'data']);
  const uids = [];
  for (const c of contacts) {
    const uid = contactUidOf(c);
    if (!uid || uid === selfUid || uids.includes(uid)) continue;
    uids.push(uid);
    if (uids.length >= SCAN_CONTACT_LIMIT) break;
  }

  const warnings = [];
  const msgs = [];
  for (let i = 0; i < uids.length; i++) {
    try {
      const body = await netease.call('msg_private_history', { uid: uids[i], limit: SCAN_HISTORY_LIMIT, before: 0 });
      if (body && body.code !== undefined && Number(body.code) !== 200) {
        warnings.push(`第 ${i + 1} 个联系人的私信读取失败(code=${Number(body.code)})`);
        continue;
      }
      const arr = firstArray(body, ['msgs', 'records', 'list', 'history', 'data']);
      for (const m of arr) msgs.push(m);
    } catch (e) {
      warnings.push(`第 ${i + 1} 个联系人的私信读取失败：${safeErrText(e)}`);
    }
  }

  const now = Date.now();
  const invites = extractInvitesFromPrivateMessages(msgs, selfUid, now);
  return {
    ok: true,
    data: {
      invites,
      scannedContacts: uids.length,
      scannedMessages: msgs.length,
      scannedAt: now,
      ...(warnings.length ? { warnings } : {}),
    },
  };
}

/** 最近私信联系人（lt.invite.contacts）：只返回 uid + 昵称，供「邀请好友」选择；不返回私信内容 */
async function scanRecentContacts(ctx) {
  const netease = ctx.netease;
  if (!netease || typeof netease.call !== 'function') {
    return { ok: false, error: '当前运行环境没有可用的网易接口客户端', code: 'ELT_API' };
  }
  // 与 scanPrivateInvites / lt.create 一致的 enabled 闸门：未启用时不查登录态、不发任何私信请求
  const lt = ctx.listenTogether;
  const snap = lt && typeof lt.snapshot === 'function' ? lt.snapshot() : null;
  if (snap && snap.enabled === false) {
    return { ok: false, error: '一起听已在设置里关闭（listenTogether.enabled）', code: 'ELT_DISABLED' };
  }
  let selfUid = '';
  try {
    const st = await netease.loginStatus();
    if (st && st.loggedIn && st.userId) selfUid = String(st.userId);
  } catch (e) { /* 拿不到就不过滤自己 */ }
  let body;
  try {
    body = await netease.call('msg_private', { offset: 0, limit: 20 });
  } catch (e) {
    return { ok: false, error: `读取私信联系人失败：${safeErrText(e)}`, code: 'ELT_API' };
  }
  if (body && body.code !== undefined && Number(body.code) !== 200) {
    const code = Number(body.code);
    const msg = body.msg || body.message || '';
    return {
      ok: false,
      error: `读取私信联系人失败(code=${code})${msg ? `：${msg}` : ''}`,
      code: code === 301 ? 'ELT_LOGIN' : 'ELT_API',
    };
  }
  const arr = firstArray(body, ['msgs', 'contacts', 'users', 'list', 'records', 'data']);
  const contacts = [];
  const seen = new Set();
  for (const c of arr) {
    const uid = contactUidOf(c);
    if (!uid || uid === selfUid || seen.has(uid)) continue;
    seen.add(uid);
    const nickname = String((c && (c.nickname || c.nickName || (c.user && (c.user.nickname || c.user.nickName)) || c.name)) || '').slice(0, 40);
    contacts.push({ uid, nickname });
    if (contacts.length >= 10) break;
  }
  return { ok: true, data: { contacts, count: contacts.length } };
}

module.exports = [
  define('lt.status', 'listen', '一起听状态', {}, async (ctx) => {
    const data = await ctx.listenTogether.status();
    return { ok: true, data };
  }, { cli: 'listen-together' }),

  define('lt.create', 'listen', '创建一起听房间', {
    force: b('已有房间时是否强制重建（默认返回现有房间）'),
  }, async (ctx, p) => {
    const data = await ctx.listenTogether.create({ force: !!p.force });
    return { ok: true, data };
  }, { cli: 'listen-together' }),

  define('lt.join', 'listen', '加入一起听房间', {
    link: s('邀请链接（长链 / 分享文案 / 163cn.tv 短链）'),
    roomId: s('房间 id（与 inviterId 一起用）'),
    inviterId: s('邀请人用户 id（与 roomId 一起用）'),
  }, async (ctx, p) => {
    const data = await ctx.listenTogether.join({ link: p.link, roomId: p.roomId, inviterId: p.inviterId });
    return { ok: true, data };
  }, { cli: 'listen-together' }),

  define('lt.leave', 'listen', '退出一起听房间', {}, async (ctx) => {
    const data = await ctx.listenTogether.leave();
    return { ok: true, data };
  }, { cli: 'listen-together' }),

  define('lt.report', 'listen', '上报播放指令', {
    commandType: s('指令类型', { enum: PLAY_TYPES, required: true }),
    songId: s('网易云歌曲 id（留空用当前播放曲）'),
    progress: n('进度（毫秒，留空用当前进度）'),
    playStatus: s('播放状态 PLAY / PAUSE（留空按当前状态）', { enum: ['PLAY', 'PAUSE'] }),
  }, async (ctx, p) => {
    const r = await ctx.listenTogether.report({
      commandType: p.commandType, songId: p.songId, progress: p.progress, playStatus: p.playStatus,
    });
    if (!r.ok) return { ok: false, error: r.error, code: r.code };
    return { ok: true, data: r.data };
  }, { cli: 'listen-together' }),

  define('lt.push', 'listen', '把本机当前播放推送给对端（双人房）', {
    songId: s('网易云歌曲 id（留空用当前播放曲）'),
    progress: n('进度（毫秒，留空用当前进度）'),
    playStatus: s('播放状态 PLAY / PAUSE（留空按当前状态）', { enum: ['PLAY', 'PAUSE'] }),
  }, async (ctx, p) => {
    const r = await ctx.listenTogether.pushLocalPlayback({
      songId: p.songId, progress: p.progress, playStatus: p.playStatus,
    });
    if (!r.ok) return { ok: false, error: r.error, code: r.code };
    return { ok: true, data: r.data };
  }, { cli: 'listen-together' }),

  define('lt.playlist.sync', 'listen', '同步房间播放列表到本机队列并预缓存歌曲（双人房）', {
    precache: b('是否后台预缓存队列歌曲（默认 true；false 关闭）'),
    limit: n('最多预缓存前多少首（留空 = 全部）', { integer: true, min: 1, max: 200 }),
  }, async (ctx, p) => {
    const params = {};
    if (p.precache !== undefined) params.precache = p.precache;
    if (p.limit !== undefined) params.limit = p.limit;
    const r = await ctx.listenTogether.syncRoomPlaylist(params);
    if (!r.ok) return { ok: false, error: r.error, code: r.code };
    return { ok: true, data: r.data };
  }, { cli: 'listen-together' }),

  define('lt.invites.scan', 'listen', '扫描私信里的一起听邀请', {}, async (ctx) => {
    return scanPrivateInvites(ctx);
  }, { cli: 'listen-together' }),

  // ---------- 多人房（docs/listen-together.md §11） ----------
  define('lt.multi.create', 'listen', '创建多人一起听房间', {
    songId: s('起始歌曲的网易云 id（留空用当前播放曲；必须是非 0 的数字 id）'),
    type: n('房间类型：1 私密好友房（默认，也是唯一支持的类型）', { integer: true, min: 1, max: 2 }),
    force: b('已有房间时是否强制重建（默认返回现有房间）'),
  }, async (ctx, p) => {
    const data = await ctx.listenTogether.create({ kind: 'multi', songId: p.songId, type: p.type, force: !!p.force });
    return { ok: true, data };
  }, { cli: 'listen-together' }),

  define('lt.multi.join', 'listen', '加入多人一起听房间', {
    link: s('多人房邀请链接（multishare 长链 / 分享文案 / 163cn.tv 短链）'),
    roomId: s('多人房 roomId（与 inviterUid 一起用）'),
    inviterUid: s('邀请人用户 id（与 roomId 一起用）'),
  }, async (ctx, p) => {
    const data = await ctx.listenTogether.joinMulti({ link: p.link, roomId: p.roomId, inviterUid: p.inviterUid });
    return { ok: true, data };
  }, { cli: 'listen-together' }),

  // ---------- 陌生人随机匹配（docs/listen-together.md §13.5） ----------
  define('lt.match.start', 'listen', '开始陌生人随机匹配', {
    songId: s('匹配用的网易云歌曲 id（留空用当前播放曲）'),
    type: n('匹配类型：2 陌生人房（默认）/ 1 好友房', { integer: true, min: 1, max: 2 }),
  }, async (ctx, p) => {
    const data = await ctx.listenTogether.startMatch({ songId: p.songId, type: p.type });
    return { ok: true, data };
  }, { cli: 'listen-together' }),

  define('lt.match.cancel', 'listen', '取消进行中的随机匹配', {}, async (ctx) => {
    const r = await ctx.listenTogether.cancelMatch();
    return r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error, code: r.code };
  }, { cli: 'listen-together' }),

  define('lt.match.status', 'listen', '随机匹配状态', {}, async (ctx) => {
    return ctx.listenTogether.matchStatus();
  }, { cli: 'listen-together' }),

  define('lt.match.ack', 'listen', '确认官方匹配通知（inviterUid=0）并进房', {
    roomId: s('匹配通知里的房间 roomId', { required: true }),
  }, async (ctx, p) => {
    const data = await ctx.listenTogether.acknowledgeMatch({ roomId: p.roomId });
    return { ok: true, data };
  }, { cli: 'listen-together' }),

  define('lt.multi.leave', 'listen', '离开多人一起听房间', {}, async (ctx) => {
    const data = await ctx.listenTogether.leave();
    return { ok: true, data };
  }, { cli: 'listen-together' }),

  define('lt.multi.status', 'listen', '多人一起听房间状态', {}, async (ctx) => {
    return ctx.listenTogether.multiStatus();
  }, { cli: 'listen-together' }),

  define('lt.multi.queue', 'listen', '多人一起听队列（待播 / 已播）', {
    cursor: s('待播列表翻页游标'),
  }, async (ctx, p) => ctx.listenTogether.multiQueue({ cursor: p.cursor }), { cli: 'listen-together' }),

  define('lt.multi.operate', 'listen', '多人房歌曲操作（推歌/置顶/点赞/切歌/红心/移除）', {
    operate: n('操作：1 推歌 / 2 置顶 / 3 点赞 / 4 切歌 / 5 红心 / 7 移除', { required: true, integer: true, enum: [1, 2, 3, 4, 5, 7] }),
    songId: s('网易云歌曲 id（推歌时留空用当前播放曲）'),
    bizId: s('队列歌曲的 songBizId（推歌固定 0，可留空）'),
  }, async (ctx, p) => {
    return ctx.listenTogether.multiOperate({ operate: p.operate, songId: p.songId, bizId: p.bizId });
  }, { cli: 'listen-together' }),

  // ---------- 聊天 / IM 桥 / 私信文本邀请（docs/listen-together.md §12） ----------
  define('lt.chat.history', 'listen', '房间聊天历史', {
    limit: n('返回条数（1~50，默认 50）', { integer: true, min: 1, max: 50 }),
    cursor: s('翻页游标（多人房 HTTP 历史用）'),
  }, async (ctx, p) => {
    return ctx.listenTogether.chatHistory({ limit: p.limit, cursor: p.cursor });
  }, { cli: 'listen-together' }),

  define('lt.chat.send', 'listen', '发送房间聊天消息', {
    text: s('消息文本（最多 100 字）', { required: true }),
  }, async (ctx, p) => {
    return ctx.listenTogether.chatSend({ text: p.text });
  }, { cli: 'listen-together' }),

  define('lt.im.status', 'listen', '聊天 IM 桥状态', {}, async (ctx) => {
    const data = typeof ctx.listenTogether.imStatus === 'function' ? ctx.listenTogether.imStatus() : null;
    return { ok: true, data };
  }, { cli: 'listen-together' }),

  define('lt.invite.send', 'listen', '发私信文本邀请好友（拼当前房间邀请链接）', {
    uid: s('对方用户 id（纯数字 uid）', { required: true }),
  }, async (ctx, p) => {
    return ctx.listenTogether.inviteSend({ uid: p.uid });
  }, { cli: 'listen-together' }),

  define('lt.invite.contacts', 'listen', '最近私信联系人（邀请好友用）', {}, async (ctx) => {
    return scanRecentContacts(ctx);
  }, { cli: 'listen-together' }),
];
