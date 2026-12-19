'use strict';
/**
 * 一起听聊天 / 云信 IM 桥（lib/listen-together-im.js）—— docs/listen-together.md §12
 *
 * 职责：把「房间聊天 + 房间事件」封装成一个 EventEmitter：
 *   connect({kind, roomId, chatroomId}) → 取 IM 凭证（/api/middle/im/token-and-chatroom-addr/get，仅内存）
 *     → 懒加载 @yxim/nim-web-sdk（optionalDependencies）的 Chatroom 实例长连接
 *     → 不可用 / 连接失败 → 降级：多人房轮询 /multi/match/msg/history + HTTP /api/middle/im/chatroom/send 发送。
 *   send(text) → 优先 SDK sendText（带官方同款业务扩展 custom，已连接时），失败或未连接时走 HTTP chatroom/send（探针已验证 code=200）。
 *   close() → 断开长连接、清空凭证与定时器。
 *   status() → 非敏感状态快照（不含 accId / token）。
 *
 * 事件：
 *   'status'     状态变化（status() 的同一形状）
 *   'message'    文本消息 { kind:'text', sendUid, nickname, sendTime, msgId, clientMsgId, text }
 *   'members'    成员变更（serverExt.type === 30005）{ kind:'members', serverSeq, version, onlineNums, onlineUserInfos, currentSongBizId, nextSongBizId, sendTime }
 *   'play-event' 播放指令（20000 信封里的 commandType）{ kind:'play', commandType, playStatus, targetSongId, formerSongId, progress, serverSeq, clientSeq, sendTime }
 *
 * 安全约束：accId / token 只存在于实例私有字段 _creds 中；不写日志、不进 status()/快照/SSE/落盘，close() 时清空。
 *
 * 降级事实（第二轮真机探针）：本机 Node 24 对 wss://link*.yunxinfw.com:443 的 TLS 握手被重置，
 * SDK 自身没有吞掉 TLSSocket 的 error（表现为 uncaughtException），也来不及触发 onerror；
 * 因此在 getInstance 之前先用独立 tls 连接做可达性预检（自带 error 监听），握手失败直接降级，不把异常抛进进程。
 */
const { EventEmitter } = require('events');
const tls = require('tls');
const https = require('https');
const path = require('path');
const { multiError, MULTI_URI } = require('./listen-together-multi');

const NIM_APP_KEY = '3a6a3e48f6854dfa4e4464f3bdaec3b4';
const SDK_MODULE = '@yxim/nim-web-sdk/dist/SDK/NIM_Web_Chatroom_nodejs.js';
const TOKEN_URI = '/api/middle/im/token-and-chatroom-addr/get';
const SEND_URI = '/api/middle/im/chatroom/send';
/** 云信公开 LBS 配置（按一起听专用 appKey 解析聊天室接入地址，无需凭证） */
const LBS_URI = `https://lbs.netease.im/lbs/webconf.jsp?appkey=${NIM_APP_KEY}`;
/** 聊天文本上限（UTF-16 编码单元数，上游限制 100） */
const TEXT_MAX_LEN = 100;
/** 连接超时（用户可感知上限） */
const CONNECT_TIMEOUT_MS = 15000;
/** SDK 发送单次超时 */
const SDK_SEND_TIMEOUT_MS = 8000;
/** 断线 / 连接异常后的重连退避（ms）：1s → 2s → 5s → 10s → 30s → 60s 封顶 */
const RECONNECT_BACKOFF = [1000, 2000, 5000, 10000, 30000, 60000];
/** 多人房 HTTP 降级时聊天历史轮询间隔 */
const HISTORY_POLL_DEFAULT_MS = 3000;
/** 房间空闲（不再活跃）后多久断开长连接 */
const IDLE_CLOSE_MS = 30000;
/** 成员变更消息类型（custom 载荷 serverExt.type） */
const MEMBER_CHANGE_TYPE = 30005;

function eltError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  for (const k of Object.keys(extra)) if (extra[k] !== undefined) e[k] = extra[k];
  return e;
}

function strOf(v) { return v == null ? '' : String(v); }
function numOf(v, dflt = 0) { const n = Number(v); return Number.isFinite(n) ? n : dflt; }

/** 尝试 JSON.parse 字符串/对象（不是 JSON 就返回 null；纯文本不报错） */
function parseJsonMaybe(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return null;
  try { return JSON.parse(s); } catch (e) { return null; }
}

/** 归一化成员数组（IM 侧 onlineUserInfos 字段名与多人房快照略有差异） */
function normalizeImMembers(list) {
  if (!Array.isArray(list)) return [];
  return list.map((u) => ({
    userId: strOf(u && (u.userId != null ? u.userId : (u.uid != null ? u.uid : (u.id != null ? u.id : '')))),
    nickname: strOf(u && (u.nickname || u.nickName || u.nick || u.name || '')),
    avatarUrl: strOf(u && (u.avatarUrl || u.avatar || u.picUrl || u.headPic || '')),
  })).filter((m) => m.userId);
}

/** custom 消息里的成员变更 content（可能是 JSON 字符串或对象） */
function normalizeMembersContent(raw) {
  const c = parseJsonMaybe(raw) || (raw && typeof raw === 'object' ? raw : {});
  return {
    serverSeq: numOf(c.serverSeq, 0),
    version: numOf(c.version, 0),
    onlineNums: numOf(c.onlineNums, 0),
    onlineUserInfos: normalizeImMembers(c.onlineUserInfos || c.users || []),
    currentSongBizId: strOf(c.currentSongBizId),
    nextSongBizId: strOf(c.nextSongBizId),
  };
}

/** 播放事件指令（20000 信封里带 commandType 的对象） */
function normalizePlayCommand(cmd) {
  const c = cmd || {};
  return {
    commandType: strOf(c.commandType).toUpperCase(),
    playStatus: strOf(c.playStatus).toUpperCase(),
    targetSongId: strOf(c.targetSongId != null ? c.targetSongId : c.songId),
    formerSongId: strOf(c.formerSongId),
    progress: numOf(c.progress, 0),
    serverSeq: numOf(c.serverSeq, 0),
    clientSeq: numOf(c.clientSeq, 0),
  };
}

/** 在任意嵌套对象里找第一个带 commandType 的对象（深度 ≤ 6；字符串值是 JSON 时也解开继续找） */
function findCommandObject(root) {
  if (!root || (typeof root !== 'object' && typeof root !== 'string')) return null;
  const seen = new Set();
  const walk = (o, depth) => {
    if (depth > 6) return null;
    if (typeof o === 'string') {
      const parsed = parseJsonMaybe(o);
      return parsed && typeof parsed === 'object' ? walk(parsed, depth + 1) : null;
    }
    if (!o || typeof o !== 'object' || seen.has(o)) return null;
    seen.add(o);
    if (!Array.isArray(o) && o.commandType !== undefined && o.commandType !== null && o.commandType !== '') return o;
    const vals = Array.isArray(o) ? o : Object.values(o);
    for (const v of vals) {
      if (v && (typeof v === 'object' || typeof v === 'string')) {
        const found = walk(v, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(root, 0);
}

/**
 * 云信聊天室消息 → 归一化结构（纯函数，可单测）。
 *   - 文本：msg_type_ === 0（文本在 msg_body_.text / msg_attach_）
 *   - 成员变更：custom JSON 的 serverExt.type === 30005（或顶层 type === 30005）
 *   - 播放事件：20000 信封 → 递归找 commandType
 * 返回 null（空消息）或 { kind: 'text' | 'members' | 'play' | 'unknown', sendUid, nickname, sendTime, msgId, clientMsgId, ... }
 */
function normalizeImMessage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fromUid = strOf(raw.from_id_ != null ? raw.from_id_ : (raw.from != null ? raw.from : (raw.fromId != null ? raw.fromId : raw.sendUid)));
  const ext = (raw.msg_setting_ && typeof raw.msg_setting_ === 'object' && raw.msg_setting_.ext_ && typeof raw.msg_setting_.ext_ === 'object')
    ? raw.msg_setting_.ext_ : {};
  const serverExt = (ext.serverExt && typeof ext.serverExt === 'object') ? ext.serverExt : {};
  const clientExt = (ext.clientExt && typeof ext.clientExt === 'object') ? ext.clientExt : {};
  const hlType = typeof raw.type === 'string' ? raw.type.toLowerCase() : '';
  const nickname = strOf(raw.from_nick_ || raw.fromNick || serverExt.nickname || serverExt.nick || (raw.from_nick != null ? raw.from_nick : ''));
  const sendTime = numOf(raw.timetag_ != null ? raw.timetag_ : (raw.timetag != null ? raw.timetag : (raw.time != null ? raw.time : raw.sendTime)), 0);
  const clientMsgId = strOf(clientExt.clientMsgId || raw.client_msg_id_ || raw.idClient || '');
  const msgId = strOf(raw.idServer || raw.msg_id_ || raw.client_msg_id_ || raw.idClient || clientMsgId);
  const msgTypeRaw = raw.msg_type_ !== undefined ? raw.msg_type_ : raw.msgType;
  const msgType = msgTypeRaw !== undefined && msgTypeRaw !== null && msgTypeRaw !== '' ? Number(msgTypeRaw) : NaN;
  const base = { sendUid: fromUid, nickname, sendTime, msgId, clientMsgId };

  // 0) SDK 高阶消息形状（@yxim/nim-web-sdk Chatroom onmsgs 回调）：
  //    { chatroomId, idClient, from, fromNick, time, type:'text'|'notification'|'custom', text, attach, custom, flow }
  if (hlType === 'text') {
    return { kind: 'text', ...base, text: strOf(raw.text) };
  }

  // 1) 文本消息（msg_type_ === 0）
  if (msgType === 0) {
    let text = '';
    const body = parseJsonMaybe(raw.msg_body_) || raw.msg_body_;
    if (body && typeof body === 'object') text = strOf(body.text || body.msg);
    else if (typeof raw.msg_body_ === 'string') text = raw.msg_body_;
    if (!text) {
      const attach = parseJsonMaybe(raw.msg_attach_);
      if (attach && typeof attach === 'object') text = strOf(attach.text || attach.msg);
      else if (typeof raw.msg_attach_ === 'string') text = raw.msg_attach_;
    }
    return { kind: 'text', ...base, text: strOf(text) };
  }

  // 2) custom / 附件载荷：成员变更 & 播放事件（兼容 SDK 高阶的 attach / custom / content）
  const candidates = [raw.msg_attach_, raw.msg_body_, raw.attach, raw.content, raw.custom].map(parseJsonMaybe).filter((x) => x && typeof x === 'object');
  for (const p of candidates) {
    const se = (p.serverExt && typeof p.serverExt === 'object') ? p.serverExt : {};
    const seType = se.type !== undefined ? Number(se.type) : NaN;
    const pType = p.type !== undefined ? Number(p.type) : NaN;
    if (seType === MEMBER_CHANGE_TYPE || pType === MEMBER_CHANGE_TYPE) {
      const content = parseJsonMaybe(p.content) || se.content || p.content || {};
      return { kind: 'members', ...base, ...normalizeMembersContent(content) };
    }
    const cmd = findCommandObject(p);
    if (cmd) return { kind: 'play', ...base, ...normalizePlayCommand(cmd) };
  }
  // 其他高阶文本类消息（非 notification/tip/robot）兜底
  if (hlType && typeof raw.text === 'string' && raw.text.trim() && !/^(notification|tip|robot)$/.test(hlType)) {
    return { kind: 'text', ...base, text: raw.text };
  }
  return {
    kind: 'unknown',
    ...base,
    msgType: Number.isFinite(msgType) ? msgType : null,
  };
}

/** 发送目标入参归一：`{ kind, roomId, chatroomId | chatRoomId }` → `{ kind, roomId, chatroomId }`；缺 roomId / chatroomId 返回 null */
function normalizeSendTarget(target) {
  if (!target || typeof target !== 'object') return null;
  const roomId = strOf(target.roomId).trim();
  const chatroomId = strOf(target.chatroomId != null ? target.chatroomId : target.chatRoomId).trim();
  if (!roomId || !chatroomId) return null;
  return { kind: target.kind === 'multi' ? 'multi' : 'friend', roomId, chatroomId };
}

/** 去重键：(sendUid, sendTime, msgId)，三者都空时返回 ''（不参与去重） */
function dedupeKey(m) {
  if (!m) return '';
  const uid = strOf(m.sendUid);
  const time = numOf(m.sendTime, 0);
  const id = strOf(m.msgId || m.clientMsgId);
  if (!uid && !time && !id) return '';
  return `${uid}|${time}|${id}`;
}

/**
 * 历史消息正文对象（真实形状 `imChatRoomMsgBody`）→ 文本。
 * 兼容：text / msg / content / mainStateText、富文本分段 msgRichText.contentTextList[].text、
 * 单独发送的官方表情 emoji（emojiName / name → `[名称]`）、嵌套一层 msgBody（对象或 JSON 字符串）。
 */
function extractHistoryText(body) {
  if (!body) return '';
  if (typeof body === 'string') {
    const parsed = parseJsonMaybe(body);
    return parsed && typeof parsed === 'object' ? extractHistoryText(parsed) : '';
  }
  if (typeof body !== 'object') return '';
  for (const v of [body.text, body.msg, body.content, body.mainStateText]) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  const rt = (body.msgRichText && typeof body.msgRichText === 'object') ? body.msgRichText : null;
  if (rt && Array.isArray(rt.contentTextList)) {
    const joined = rt.contentTextList.map((seg) => (seg && typeof seg === 'object' ? strOf(seg.text) : strOf(seg))).join('');
    if (joined.trim()) return joined;
  }
  const emoji = (body.emoji && typeof body.emoji === 'object') ? body.emoji : null;
  if (emoji) {
    const name = strOf(emoji.emojiName || emoji.name || '').trim();
    if (name) return `[${name}]`;
  }
  if (body.msgBody && body.msgBody !== body) {
    const nested = extractHistoryText(body.msgBody);
    if (nested) return nested;
  }
  return '';
}

/**
 * 历史记录（/multi/match/msg/history 的 records[i]）→ 归一化消息。
 * 真实形状（2026-12-19 探针拿到外层结构 + 上游可用实现核对）：
 *   { sendUid, sendTime, nickname, avatarUrl, msgType, imChatRoomMsgBody: { text, mainStateText?, msgRichText?, emoji? }, ... }
 * 同时保留云信原始消息包裹（msg_type_ / from_id_ / msg_body_）与扁平记录（fromUserId / msg / content / text）兼容。
 */
function normalizeHistoryRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  // 常见包裹：records[i].imChatRoomMsgBody（对象或 JSON 字符串）
  let body = rec.imChatRoomMsgBody || rec.imChatroomMsgBody || rec.imMsgBody || rec.msgBody || rec.message;
  if (typeof body === 'string') body = parseJsonMaybe(body);
  const msgRaw = rec.msg == null ? '' : rec.msg;
  const msgIsJson = typeof msgRaw === 'string' && msgRaw.trim().startsWith('{');
  if (msgIsJson) {
    const parsed = parseJsonMaybe(msgRaw);
    if (parsed && typeof parsed === 'object') body = parsed;
  }
  // 云信原始消息结构（msg_type_ / from_id_ / msg_body_ …）：文本为空时不提前返回，继续走真实历史形状提取
  if (body && typeof body === 'object') {
    const n = normalizeImMessage(body);
    if (n && n.kind !== 'unknown' && (n.kind !== 'text' || strOf(n.text).trim())) return n;
  }
  const bodyObj = (body && typeof body === 'object') ? body : {};
  const flatUid = strOf(rec.fromUserId != null ? rec.fromUserId
    : (rec.fromUid != null ? rec.fromUid
      : (rec.sendUid != null ? rec.sendUid
        : (rec.uid != null ? rec.uid
          : (rec.userId != null ? rec.userId
            : (bodyObj.sendUid != null ? bodyObj.sendUid : bodyObj.fromUserId))))));
  const sendTime = numOf(rec.sendTime != null ? rec.sendTime : (rec.timetag_ != null ? rec.timetag_ : (rec.createTime != null ? rec.createTime : rec.time)), 0);
  const msgId = strOf(rec.msgId || rec.idServer || rec.clientMsgId || rec.uuid || rec.id || bodyObj.msgId || bodyObj.idServer || '');
  const clientMsgId = strOf(rec.clientMsgId || rec.client_msg_id_ || bodyObj.clientMsgId || bodyObj.client_msg_id_ || '');
  const msgTypeRaw = (rec.msgType !== undefined && rec.msgType !== null && rec.msgType !== '') ? rec.msgType
    : ((rec.msg_type_ !== undefined && rec.msg_type_ !== null && rec.msg_type_ !== '') ? rec.msg_type_
      : ((bodyObj.msgType !== undefined && bodyObj.msgType !== null && bodyObj.msgType !== '') ? bodyObj.msgType : 0));
  const msgType = Number(msgTypeRaw);
  const bodyStr = (typeof body === 'string' && !msgIsJson) ? body.trim() : '';
  const text = strOf(extractHistoryText(bodyObj) || rec.content || rec.text || (msgIsJson ? '' : msgRaw) || bodyStr || '');
  const nickname = strOf(rec.nickname || rec.nickName || rec.fromNick || rec.from_nick_ || rec.fromNickname || bodyObj.nickname || bodyObj.from_nick_ || '');
  if (msgType !== 0 || !text) return null;
  return {
    kind: 'text',
    sendUid: flatUid,
    nickname,
    sendTime,
    msgId,
    clientMsgId,
    text,
  };
}

/**
 * 解析 /multi/match/msg/history 响应：records 可能倒序，统一按 sendTime 升序。
 * 真实响应外层：{ code:200, data:{ records:[...], page:{ cursor, more, size } } }（page 为对象，非平铺字段）。
 */
function parseHistoryResponse(body) {
  const d = (body && typeof body === 'object' && body.data && typeof body.data === 'object' && !Array.isArray(body.data)) ? body.data : {};
  const inner = (d.data && typeof d.data === 'object' && !Array.isArray(d.data)) ? d.data : {};
  const page = (d.page && typeof d.page === 'object' && !Array.isArray(d.page)) ? d.page
    : ((inner.page && typeof inner.page === 'object' && !Array.isArray(inner.page)) ? inner.page : {});
  const arr = [d.records, d.msgs, d.messages, d.list, inner.records, inner.msgs, inner.messages, inner.list,
    body && body.records, body && body.msgs, body && body.messages, body && body.list].find((x) => Array.isArray(x)) || [];
  const messages = arr.map(normalizeHistoryRecord).filter(Boolean);
  messages.sort((a, b) => (numOf(a.sendTime, 0) - numOf(b.sendTime, 0)));
  const cursor = strOf(d.cursor != null ? d.cursor
    : (inner.cursor != null ? inner.cursor
      : (d.nextCursor != null ? d.nextCursor
        : (inner.nextCursor != null ? inner.nextCursor
          : (page.cursor != null ? page.cursor : '')))));
  const hasMoreRaw = (d.hasMore !== undefined && d.hasMore !== null) ? d.hasMore
    : ((inner.hasMore !== undefined && inner.hasMore !== null) ? inner.hasMore
      : ((d.more !== undefined && d.more !== null) ? d.more
        : ((inner.more !== undefined && inner.more !== null) ? inner.more
          : ((page.more !== undefined && page.more !== null) ? page.more : false))));
  const totalRaw = d.total != null ? d.total : inner.total;
  return { messages, cursor, hasMore: !!hasMoreRaw, total: numOf(totalRaw, messages.length) };
}

/** 拉取多人房聊天历史（HTTP 轮询 / lt.chat.history 共用） */
async function fetchMultiChatHistory(opts = {}) {
  const netease = opts.netease;
  if (!netease || typeof netease.callRaw !== 'function') throw eltError('ELT_IM', '缺少 netease 适配器，无法读取聊天历史');
  const roomId = strOf(opts.roomId).trim();
  if (!roomId) throw eltError('EINVAL', '读取聊天历史缺少 roomId');
  const size = Math.max(1, Math.min(50, Number(opts.size) || 50));
  const page = { size, cursor: opts.cursor != null ? strOf(opts.cursor) : '' };
  let body;
  try {
    body = await netease.callRaw(MULTI_URI.msgHistory, { roomId, direction: 0, page: JSON.stringify(page) }, {
      crypto: 'eapi', timeout: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15000,
    });
  } catch (e) {
    const b = (e && e.body) || { code: e && e.status, msg: e && e.message };
    throw multiError('读取聊天历史失败', b);
  }
  if (!body || Number(body.code) !== 200) throw multiError('读取聊天历史失败', body);
  const parsed = parseHistoryResponse(body);
  return { ok: true, ...parsed };
}

/** HTTP 发送失败 → 错误码映射（405 过频 / 407 内容被拦 / 404·488 房间失效 / 301·302 登录失效） */
function chatSendError(body, original) {
  const code = Number(body && body.code);
  const upMsg = strOf((body && (body.msg || body.message)) || (original && original.message));
  let ecode = 'ELT_IM';
  let base = '发送聊天消息失败';
  if (code === 405) { ecode = 'ELT_CHAT_RATE'; base = '发送太频繁，请稍后再试（code=405）'; }
  else if (code === 407) { ecode = 'ELT_CHAT_BLOCKED'; base = '消息被内容审核拦截（code=407）'; }
  else if (code === 404 || code === 488) { ecode = 'ELT_CHAT_ROOM_GONE'; base = `聊天室已失效（code=${code}）`; }
  else if (code === 301 || code === 302) { ecode = 'ELT_LOGIN'; base = '需要登录（Cookie 失效）'; }
  return eltError(ecode, `${base}${upMsg ? `：${upMsg.slice(0, 120)}` : ''}`, Number.isFinite(code) && code ? { upstreamCode: code } : {});
}

/** HTTP 发送（eapi POST /api/middle/im/chatroom/send）：探针已验证双人 FRIEND 房返回 code=200 / data.result=true */
async function defaultHttpSend(netease, { chatroomId, roomId, kind, text }) {
  const ltType = kind === 'multi' ? 'MULTI_MATCH_SONG' : 'FRIEND';
  let body;
  try {
    body = await netease.callRaw(SEND_URI, {
      chatroomId: strOf(chatroomId),
      msgType: 0,
      clientExt: JSON.stringify({ bizType: 'listenTogether', ltType, roomId: strOf(roomId) }),
      msgBody: JSON.stringify({ msg: text, msgType: 0 }),
    }, { crypto: 'eapi', timeout: 15000 });
  } catch (e) {
    throw chatSendError((e && e.body) || { code: e && e.status, msg: e && e.message }, e);
  }
  if (!body || Number(body.code) !== 200) throw chatSendError(body);
  const d = (body.data && typeof body.data === 'object') ? body.data : {};
  if (d.result === false) throw eltError('ELT_CHAT_BLOCKED', '消息发送被上游拒绝（result=false）');
  return { ok: true, via: 'http' };
}

/**
 * 构造一起听聊天消息的业务扩展（SDK sendText 的 custom 字段 / 官方 HTTP 发送的 clientExt 同源）。
 * 2026-12-19 实测：官方 App 只渲染带 appName:'music' + clientExt.bizType:'listenTogether' 的聊天室消息；
 * 裸文本（不带 custom）对端官方 App 看不到（本机 SDK 能收到但官方端过滤掉）。
 * 字段形状对齐官方 HTTP chatroom/send 落库后的 custom：serverExt + appName + clientExt。
 */
function buildChatExt(o = {}) {
  const uid = strOf(o.userId);
  const clientMsgId = strOf(o.clientMsgId);
  const msgId = strOf(o.msgId || clientMsgId);
  return JSON.stringify({
    serverExt: {
      gender: numOf(o.gender, 0),
      avatarUrl: strOf(o.avatarUrl),
      nickname: strOf(o.nickname),
      msgId: /^\d+$/.test(msgId) ? Number(msgId) : msgId,
      userId: /^\d+$/.test(uid) ? Number(uid) : uid,
    },
    appName: 'music',
    clientExt: {
      bizType: 'listenTogether',
      ltType: o.ltType === 'MULTI_MATCH_SONG' ? 'MULTI_MATCH_SONG' : 'FRIEND',
      roomId: strOf(o.roomId),
      clientMsgId,
    },
  });
}

/** 取本人资料（昵称 / 头像 / 性别）：user_detail 模块，失败返回 null（由调用方兜底） */
async function defaultFetchProfile(netease, uid) {
  if (!netease || typeof netease.call !== 'function' || !/^\d+$/.test(strOf(uid))) return null;
  const body = await netease.call('user_detail', { uid: strOf(uid) });
  const p = body && (body.profile || (body.data && body.data.profile));
  if (!p || !p.userId) return null;
  return {
    userId: strOf(p.userId),
    nickname: strOf(p.nickname),
    avatarUrl: strOf(p.avatarUrl),
    gender: numOf(p.gender, 0),
  };
}

/** 拉 IM 凭证（token-and-chatroom-addr/get）：返回值只放在内存，不打印 */
async function defaultFetchToken(netease, { chatroomId }) {
  if (!netease || typeof netease.callRaw !== 'function') throw eltError('ELT_IM_TOKEN', '缺少 netease 适配器，无法获取 IM 凭证');
  let body;
  try {
    body = await netease.callRaw(TOKEN_URI, {
      bizName: 'music_listenTogether', roomId: strOf(chatroomId), appType: '6',
    }, { crypto: 'eapi', timeout: 15000 });
  } catch (e) {
    const b = (e && e.body) || { code: e && e.status, msg: e && e.message };
    const code = Number(b && b.code);
    if (code === 301 || code === 302) throw eltError('ELT_LOGIN', '获取 IM 凭证失败：需要登录（Cookie 失效）', { upstreamCode: code });
    throw eltError('ELT_IM_TOKEN', `获取 IM 凭证失败（code=${Number.isFinite(code) && code ? code : '?'}）`, { upstreamCode: code || undefined });
  }
  const d = (body && body.data) || {};
  if (!body || Number(body.code) !== 200 || !d.accId || !d.token) {
    const code = Number(body && body.code);
    if (code === 301 || code === 302) throw eltError('ELT_LOGIN', '获取 IM 凭证失败：需要登录（Cookie 失效）', { upstreamCode: code });
    throw eltError('ELT_IM_TOKEN', `获取 IM 凭证失败（code=${Number.isFinite(code) && code ? code : '?'}）`, { upstreamCode: code || undefined });
  }
  return {
    accId: strOf(d.accId),
    token: strOf(d.token),
    addr: Array.isArray(d.addr) ? d.addr.filter((a) => typeof a === 'string' && a) : [],
  };
}

/** 懒加载 SDK：Node 24 里 globalThis.navigator 是只读 getter，SDK 直接 require 会抛错，先尝试删除 */
function defaultLoadSdk(appRoot) {
  try { delete globalThis.navigator; } catch (e) { /* 删不掉就交给 SDK 自己回退 */ }
  const paths = [appRoot || path.resolve(__dirname, '..')];
  const p = require.resolve(SDK_MODULE, { paths });
  const mod = require(p);
  if (!mod || typeof mod.getInstance !== 'function') throw new Error('@yxim/nim-web-sdk 模块缺少 getInstance');
  return mod;
}

/** 地址 host:port 排序：chatwl* 优先（文档建议），其余保持原序 */
function orderAddrs(addrs) {
  const list = Array.isArray(addrs) ? addrs.filter((a) => typeof a === 'string' && /^[a-z0-9.-]+:\d{1,5}$/i.test(a.trim())) : [];
  return list.slice().sort((a, b) => (b.startsWith('chatwl') ? 1 : 0) - (a.startsWith('chatwl') ? 1 : 0));
}

/** 单个地址的 TLS 可达性探测（自带 error 监听，任何失败都只 resolve(false)，绝不抛出） */
function probeTlsAddr(addr, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const m = /^([a-z0-9.-]+):(\d{1,5})$/i.exec(strOf(addr).trim());
    if (!m) { resolve(false); return; }
    let done = false;
    let sock = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (sock) sock.destroy(); } catch (e) { /* 忽略 */ }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (timer.unref) timer.unref();
    try {
      sock = tls.connect({ host: m[1], port: Number(m[2]), servername: m[1] });
      sock.once('secureConnect', () => finish(true));
      sock.once('error', () => finish(false));
      sock.once('close', () => finish(false));
    } catch (e) {
      finish(false);
    }
  });
}

/** 用独立 tls 连接预检聊天室地址是否可达（并行探测，任一成功即视为可达） */
async function defaultPrecheck(addrs, timeoutMs = 4000) {
  const list = orderAddrs(addrs);
  if (!list.length) return false;
  const results = await Promise.all(list.map((a) => probeTlsAddr(a, timeoutMs)));
  return results.some(Boolean);
}

/**
 * 从 LBS 公开配置响应里提取候选地址：common.link / common['link.default']，
 * 过滤非法项、chatwl* 优先、去重。响应是 JSON 字符串或已解析对象都认。
 */
function parseLbsAddrs(body) {
  let obj = body;
  if (typeof body === 'string') {
    try { obj = JSON.parse(body); } catch (e) { return []; }
  }
  const common = (obj && typeof obj === 'object' && obj.common && typeof obj.common === 'object') ? obj.common : {};
  const raw = [];
  if (Array.isArray(common.link)) raw.push(...common.link);
  if (Array.isArray(common['link.default'])) raw.push(...common['link.default']);
  const out = [];
  for (const a of orderAddrs(raw)) if (!out.includes(a)) out.push(a);
  return out;
}

/**
 * 拉 LBS 公开配置拿聊天室候选地址（chatwl* / weblink* 等）。
 * 任何失败（网络 / 超时 / 非 200 / 坏 JSON）都 resolve([])，绝不抛出。
 */
function defaultFetchLbsAddrs(opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 4000;
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    let req = null;
    const finish = (val) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { if (req) req.destroy(); } catch (e) { /* 忽略 */ }
      resolve(val);
    };
    timer = setTimeout(() => finish([]), timeoutMs + 500);
    if (timer.unref) timer.unref();
    try {
      req = https.get(LBS_URI, { timeout: timeoutMs }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (buf.length < 65536) buf += c; });
        res.on('end', () => finish(Number(res.statusCode) === 200 ? parseLbsAddrs(buf) : []));
        res.on('error', () => finish([]));
      });
      req.on('error', () => finish([]));
      req.on('timeout', () => { finish([]); });
    } catch (e) {
      finish([]);
    }
  });
}

class ListenTogetherIM extends EventEmitter {
  /**
   * @param {{config?:object, netease?:object, logger?:object, appRoot?:string,
   *          loadSdk?:Function, precheck?:Function, fetchToken?:Function,
   *          httpSend?:Function, fetchHistory?:Function,
   *          historyPollMs?:number, connectTimeoutMs?:number, precheckTimeoutMs?:number,
   *          reconnectBackoff?:number[], idleMs?:number, nickname?:string}} deps
   */
  constructor(deps = {}) {
    super();
    this.deps = deps;
    this.log = (deps.logger && typeof deps.logger.child === 'function')
      ? deps.logger.child('lt-im')
      : (deps.logger || console);
    this._loadSdk = typeof deps.loadSdk === 'function' ? deps.loadSdk : () => defaultLoadSdk(deps.appRoot);
    this._precheck = typeof deps.precheck === 'function' ? deps.precheck : (addrs) => defaultPrecheck(addrs, this._precheckTimeoutMs);
    this._fetchToken = typeof deps.fetchToken === 'function' ? deps.fetchToken : (args) => defaultFetchToken(this.deps.netease, args);
    this._fetchLbs = typeof deps.fetchLbs === 'function' ? deps.fetchLbs : () => defaultFetchLbsAddrs({ timeoutMs: this._precheckTimeoutMs });
    this._httpSend = typeof deps.httpSend === 'function' ? deps.httpSend : (args) => defaultHttpSend(this.deps.netease, args);
    this._fetchProfile = typeof deps.fetchProfile === 'function' ? deps.fetchProfile : (uid) => defaultFetchProfile(this.deps.netease, uid);
    this._fetchHistory = typeof deps.fetchHistory === 'function' ? deps.fetchHistory : (args) => fetchMultiChatHistory({ netease: this.deps.netease, ...args });
    this._historyPollMs = Number(deps.historyPollMs) > 0 ? Number(deps.historyPollMs) : HISTORY_POLL_DEFAULT_MS;
    this._connectTimeoutMs = Number(deps.connectTimeoutMs) > 0 ? Number(deps.connectTimeoutMs) : CONNECT_TIMEOUT_MS;
    this._precheckTimeoutMs = Number(deps.precheckTimeoutMs) > 0 ? Number(deps.precheckTimeoutMs) : 4000;
    this._backoff = Array.isArray(deps.reconnectBackoff) && deps.reconnectBackoff.length
      ? deps.reconnectBackoff.slice() : RECONNECT_BACKOFF.slice();
    this._idleMs = Number(deps.idleMs) >= 0 && deps.idleMs !== undefined ? Number(deps.idleMs) : IDLE_CLOSE_MS;
    this._nickname = strOf(deps.nickname || 'ListenTogether') || 'ListenTogether';

    // 状态（全部非敏感）
    this._generation = 0;
    this._state = 'idle';        // idle | disabled | connecting | connected | reconnecting | fallback | closed
    this._mode = 'idle';         // idle | sdk | http
    this._target = null;         // { kind, roomId, chatroomId }
    this._sdk = null;            // 已加载的 SDK 模块（可复用）
    this._inst = null;           // Chatroom 实例（私有）
    this._creds = null;          // { accId, token } —— 仅内存，绝不外泄
    this._profile = null;        // 本人资料缓存 { userId, nickname, avatarUrl, gender }（非敏感，进房期间复用）
    this._connected = false;
    this._available = false;     // SDK 是否可用（真正连上过）
    this._lastError = '';
    this._lastConnectedAt = 0;
    this._lastMessageAt = 0;
    this._lastSendAt = 0;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._connectTimer = null;
    this._historyTimer = null;
    this._historyBusy = false;
    this._historyHalted = false;  // 历史轮询遇到登录/房间失效后停住，不再自动续排
    this._idleTimer = null;
    this._seen = new Map();      // 去重：dedupeKey → 时间戳
    this._active = true;         // 房间是否活跃（setActive(false) 后 idle 计时断开）
  }

  _cfg() {
    try { return (this.deps.config.load().listenTogether) || {}; } catch (e) { return {}; }
  }
  _imEnabled() { return this._cfg().im !== false; }

  /** 本人资料（非敏感）：取一次缓存；拿不到就用 accId + 默认昵称兜底，绝不抛错 */
  async _ensureProfile(accId) {
    if (this._profile) return this._profile;
    const uid = strOf(accId || (this._creds && this._creds.accId) || '').trim();
    let p = null;
    try { p = await this._fetchProfile(uid); } catch (e) { p = null; }
    this._profile = {
      userId: strOf((p && p.userId) || uid),
      nickname: strOf((p && p.nickname) || this._nickname),
      avatarUrl: strOf(p && p.avatarUrl),
      gender: numOf(p && p.gender, 0),
    };
    return this._profile;
  }

  /** 对外状态快照（绝不含 accId / token / 地址） */
  status() {
    const t = this._target;
    return {
      enabled: this._imEnabled(),
      available: this._available,
      state: this._state,
      mode: this._mode,
      connected: this._connected,
      fallback: this._mode === 'http',
      reconnectAttempt: this._reconnectAttempt,
      lastError: this._lastError,
      lastConnectedAt: this._lastConnectedAt,
      lastMessageAt: this._lastMessageAt,
      lastSendAt: this._lastSendAt,
      kind: t ? t.kind : '',
      at: Date.now(),
    };
  }

  _emitStatus() {
    try { this.emit('status', this.status()); } catch (e) { /* 监听方异常不影响桥接状态机 */ }
  }

  _clearTimers() {
    if (this._connectTimer) { clearTimeout(this._connectTimer); this._connectTimer = null; }
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    if (this._historyTimer) { clearTimeout(this._historyTimer); this._historyTimer = null; }
  }

  _stopHistoryPolling() {
    if (this._historyTimer) { clearTimeout(this._historyTimer); this._historyTimer = null; }
  }

  _dropInst() {
    const inst = this._inst;
    this._inst = null;
    this._connected = false;
    if (inst && typeof inst.disconnect === 'function') {
      try { inst.disconnect(); } catch (e) { /* 忽略 */ }
    }
  }

  /**
   * 选聊天室接入地址：优先凭证接口返回的 addr[]（需 TLS 预检通过）；
   * 不可达或为空时，回退到 LBS 公开配置（chatwl* 优先）再预检。
   * 返回 { addrs, source:'token'|'lbs'|'', failed }；stale（房间已切换 / 关闭）返回 null。
   * failed=true 表示有候选地址但全部不可达；false 且 addrs 为空表示没有任何候选（交给 SDK 自己解析）。
   */
  async _resolveAddrs(gen, tokenAddrs) {
    const primary = orderAddrs(tokenAddrs);
    const reachable = async (list) => {
      try { return await this._precheck(list); } catch (e) { return false; }
    };
    if (primary.length && await reachable(primary)) {
      return gen === this._generation ? { addrs: primary, source: 'token', failed: false } : null;
    }
    if (gen !== this._generation) return null;
    let lbs = [];
    try { lbs = orderAddrs(await this._fetchLbs()); } catch (e) { lbs = []; }
    if (gen !== this._generation) return null;
    const extra = [];
    for (const a of lbs) if (!primary.includes(a) && !extra.includes(a)) extra.push(a);
    if (extra.length && await reachable(extra)) {
      return gen === this._generation ? { addrs: extra, source: 'lbs', failed: false } : null;
    }
    if (gen !== this._generation) return null;
    const hadCandidates = primary.length > 0 || extra.length > 0;
    return { addrs: [], source: '', failed: hadCandidates };
  }

  /**
   * 连接房间聊天：取凭证 → 懒加载 SDK → 选可达地址（凭证 addr → LBS 兜底）→ getInstance。
   * 任何一步失败都降级为 HTTP 兜底（多人房开始历史轮询），不向调用方抛异常。
   * @returns {Promise<{ok:boolean, fallback?:boolean, already?:boolean, code?:string, error?:string, status?:object}>}
   */
  async connect(params = {}) {
    const kind = params.kind === 'multi' ? 'multi' : 'friend';
    const roomId = strOf(params.roomId).trim();
    const chatroomId = strOf(params.chatroomId).trim();
    if (!roomId || !chatroomId) {
      return { ok: false, code: 'EINVAL', error: '连接聊天需要 roomId 与 chatroomId' };
    }
    if (!this._imEnabled()) {
      this._state = 'disabled';
      this._mode = 'idle';
      this._lastError = '房间聊天已在设置里关闭（listenTogether.im）';
      this._emitStatus();
      return { ok: false, code: 'ELT_IM_DISABLED', error: this._lastError, status: this.status() };
    }
    const t = this._target;
    if (t && t.kind === kind && t.roomId === roomId && t.chatroomId === chatroomId
      && (this._connected || this._state === 'connecting' || this._state === 'fallback' || this._state === 'reconnecting')) {
      if (this._state === 'fallback' && !this._reconnectTimer) this._scheduleReconnect(this._generation);
      return { ok: this._connected, already: true, fallback: this._mode === 'http', status: this.status() };
    }
    // 换目标：作废旧连接（不触发旧目标的自动重连）
    this.close('switch');
    const gen = (this._generation = this._generation + 1);
    this._target = { kind, roomId, chatroomId };
    this._active = true;
    this._state = 'connecting';
    this._mode = 'idle';
    this._available = false;
    this._connected = false;
    this._lastError = '';
    this._reconnectAttempt = 0;
    this._historyHalted = false;
    this._seen.clear();
    this._emitStatus();

    const stale = () => gen !== this._generation || !this._target;
    const fallback = (code, message) => {
      if (stale()) return { ok: false, stale: true, status: this.status() };
      this._lastError = message || '聊天长连接不可用，已降级为 HTTP 兜底';
      this._mode = 'http';
      this._state = 'fallback';
      this._available = false;
      this._connected = false;
      this._creds = null;
      if (this._sdk) {
        const sdk = this._sdk;
        this._sdk = null;
        try { if (typeof sdk.onDestroy === 'function') sdk.onDestroy(); } catch (e) { /* 忽略 */ }
      }
      this._startHistoryPolling(gen);
      // 降级后按退避间隔自动重试长连接（网络恢复无需退房重进；切房/关闭后由 _generation 作废旧重试）
      this._scheduleReconnect(gen);
      this._emitStatus();
      return { ok: false, fallback: true, code: code || 'ELT_IM_FALLBACK', error: this._lastError, status: this.status() };
    };

    // 1) IM 凭证（仅内存）
    let creds;
    try {
      creds = await this._fetchToken({ kind, roomId, chatroomId });
    } catch (e) {
      return fallback((e && e.code) || 'ELT_IM_TOKEN', `获取 IM 凭证失败，已降级为 HTTP 兜底：${(e && e.message) || e}`);
    }
    if (stale()) return { ok: false, stale: true, status: this.status() };
    if (!creds || !creds.accId || !creds.token) {
      return fallback('ELT_IM_TOKEN', 'IM 凭证不完整，已降级为 HTTP 兜底');
    }
    this._creds = { accId: strOf(creds.accId), token: strOf(creds.token) };
    // 0) 本人资料（昵称 / 头像 / 性别）：聊天室昵称与消息 serverExt 都用它；失败不阻塞连接
    await this._ensureProfile(this._creds.accId);
    if (stale()) return { ok: false, stale: true, status: this.status() };

    // 2) 懒加载 SDK（缺失 / 加载失败 → 降级）
    if (!this._sdk) {
      try {
        this._sdk = await this._loadSdk();
      } catch (e) {
        this._sdk = null;
        if (stale()) return { ok: false, stale: true, status: this.status() };
        return fallback('ELT_IM_SDK', `云信 IM SDK 不可用（可 npm install 安装可选依赖 @yxim/nim-web-sdk），已降级为 HTTP 兜底：${(e && e.message) || e}`);
      }
    }
    if (stale()) return { ok: false, stale: true, status: this.status() };
    if (!this._sdk || typeof this._sdk.getInstance !== 'function') {
      return fallback('ELT_IM_SDK', '云信 IM SDK 缺少 getInstance，已降级为 HTTP 兜底');
    }

    // 3) 选可达地址：凭证接口返回的 addr[] 优先；本机到 link*.yunxinfw.com 被重置时回退 LBS 公共配置
    const picked = await this._resolveAddrs(gen, creds.addr);
    if (stale()) return { ok: false, stale: true, status: this.status() };
    if (!picked) return { ok: false, stale: true, status: this.status() };
    if (picked.source === 'lbs') {
      this.log.info('凭证接口返回的聊天室地址不可达，已改用 LBS 公共配置地址（chatwl 优先）');
    }
    if (picked.failed) return fallback('ELT_IM_UNREACHABLE', '聊天室长连接地址 TLS 不可达，已降级为 HTTP 兜底');
    const addrs = picked.addrs;

    // 4) 建立聊天室长连接（15s 超时；失败 → 降级）
    const ok = await this._connectSdk(gen, addrs);
    if (stale()) return { ok: false, stale: true, status: this.status() };
    if (ok) return { ok: true, status: this.status() };
    return fallback('ELT_IM_CONNECT', this._lastError || '聊天室长连接失败，已降级为 HTTP 兜底');
  }

  /** 调 SDK getInstance 并等待 onconnect（最长 connectTimeoutMs） */
  _connectSdk(gen, addrs) {
    return new Promise((resolve) => {
      const t = this._target;
      const creds = this._creds;
      const sdk = this._sdk;
      if (!t || !creds || !sdk || gen !== this._generation) { resolve(false); return; }
      let done = false;
      let inst = null;
      const finish = (ok) => {
        if (done) return;
        done = true;
        if (this._connectTimer) { clearTimeout(this._connectTimer); this._connectTimer = null; }
        resolve(ok);
      };
      const isCurrent = () => gen === this._generation && !!this._target;
      const live = () => !done && isCurrent();
      this._connectTimer = setTimeout(() => {
        this._connectTimer = null;
        if (done) return;
        this._lastError = '连接聊天室超时（15s）';
        if (inst) {
          try { if (typeof inst.disconnect === 'function') inst.disconnect(); } catch (e) { /* 忽略 */ }
          if (this._inst === inst) this._inst = null;
        }
        finish(false);
      }, this._connectTimeoutMs);
      if (this._connectTimer.unref) this._connectTimer.unref();

      const onConnect = () => {
        if (!live()) return;
        this._inst = inst;
        this._connected = true;
        this._available = true;
        this._mode = 'sdk';
        this._state = 'connected';
        this._lastError = '';
        this._lastConnectedAt = Date.now();
        this._reconnectAttempt = 0;
        this._stopHistoryPolling();
        this._emitStatus();
        finish(true);
      };
      const onDrop = (reason, ev) => {
        if (!isCurrent()) return;
        const wasConnected = this._connected;
        this._connected = false;
        this._lastError = reason;
        if (!wasConnected) {
          // 还没连上就失败（如握手被拒 / 认证失败）→ 释放实例，按失败返回，由 connect() 降级
          if (inst && typeof inst.disconnect === 'function') {
            try { inst.disconnect(); } catch (e) { /* 忽略 */ }
          }
          if (inst && this._inst === inst) this._inst = null;
          finish(false);
          return;
        }
        // 已连上后掉线：SDK 若会自行重连先等它（onwillreconnect）；最终 ondisconnect → 我们的退避重连
        if (ev && ev.willReconnect) {
          this._state = 'reconnecting';
          this._emitStatus();
          return;
        }
        this._state = 'reconnecting';
        this._mode = 'http';
        this._emitStatus();
        this._dropInst();
        this._startHistoryPolling(gen);
        this._scheduleReconnect(gen);
      };

      const callbacks = {
        onconnect: () => {
          if (gen !== this._generation) return;
          if (done && this._inst !== inst) return; // 已被丢弃的旧实例迟到回调：不复活
          this._onSdkConnectAgain(gen);
          onConnect();
        },
        onerror: (e) => {
          this.log.warn(`IM 长连接错误（忽略并等待重连/降级）：code=${e && e.code}`);
          if (gen !== this._generation) return;
          if (!this._connected && !done) {
            this._lastError = `聊天室长连接错误（code=${e && e.code}）`;
            if (inst && typeof inst.disconnect === 'function') {
              try { inst.disconnect(); } catch (err) { /* 忽略 */ }
            }
            if (inst && this._inst === inst) this._inst = null;
            finish(false);
          }
        },
        ondisconnect: (e) => {
          if (gen !== this._generation) return;
          onDrop(`聊天室长连接已断开${e && e.code ? `（code=${e.code}）` : ''}`, { willReconnect: false });
        },
        onkicked: (e) => {
          if (gen !== this._generation) return;
          onDrop(`聊天室长连接被踢下线${e && e.code ? `（code=${e.code}）` : ''}`, { willReconnect: false });
        },
        onwillreconnect: (e) => {
          if (gen !== this._generation) return;
          if (this._connected) {
            this._connected = false;
            this._state = 'reconnecting';
            this._lastError = `聊天室长连接断开，等待重连（第 ${(e && (e.retryCount != null ? e.retryCount : e.retry)) || '?'} 次）`;
            this._emitStatus();
            if (this._target && this._target.kind === 'multi') this._startHistoryPolling(gen);
          }
        },
        onmsgs: (msgs) => {
          if (gen !== this._generation) return;
          this._onSdkMsgs(msgs);
        },
      };
      try {
        inst = sdk.getInstance({
          appKey: NIM_APP_KEY,
          account: creds.accId,
          token: creds.token,
          chatroomId: t.chatroomId,
          chatroomNick: (this._profile && this._profile.nickname) || this._nickname,
          chatroomAvatar: (this._profile && this._profile.avatarUrl) || ' ',
          chatroomAddresses: addrs.slice(),
          autoconnect: false,
          secure: true,
          ...callbacks,
        });
        this._inst = inst;
        if (!inst) { this._lastError = '聊天室长连接初始化失败（getInstance 返回空）'; finish(false); }
      } catch (e) {
        this._lastError = `聊天室长连接初始化失败：${(e && e.message) || e}`;
        finish(false);
      }
    });
  }

  _onSdkConnectAgain(gen) {
    if (gen !== this._generation || !this._target) return;
    if (this._state !== 'connected') {
      this._connected = true;
      this._available = true;
      this._state = 'connected';
      this._mode = 'sdk';
      this._lastError = '';
      this._lastConnectedAt = Date.now();
      this._reconnectAttempt = 0;
      this._stopHistoryPolling();
      this._emitStatus();
    }
  }

  /** 断线后的退避重连：1s → 2s → 5s → 10s → 30s → 60s（封顶），每次重取凭证再连 */
  _scheduleReconnect(gen) {
    if (gen !== this._generation || !this._target || this._historyHalted) return;
    if (this._reconnectTimer) return;
    const idx = Math.min(this._reconnectAttempt, this._backoff.length - 1);
    const delay = Math.max(0, Number(this._backoff[idx]) || 1000);
    this._reconnectAttempt += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._reconnectAttemptNow(gen).catch(() => {});
    }, delay);
    if (this._reconnectTimer.unref) this._reconnectTimer.unref();
  }

  async _reconnectAttemptNow(gen) {
    if (gen !== this._generation || !this._target || this._historyHalted) return;
    const t = this._target;
    let ok = false;
    try {
      if (!this._imEnabled()) { this.close('disabled'); return; }
      const creds = await this._fetchToken({ kind: t.kind, roomId: t.roomId, chatroomId: t.chatroomId });
      if (gen !== this._generation || !this._target) return;
      if (!creds || !creds.accId || !creds.token) throw new Error('IM 凭证不完整');
      this._creds = { accId: strOf(creds.accId), token: strOf(creds.token) };
      if (!this._sdk) this._sdk = await this._loadSdk();
      if (gen !== this._generation || !this._target) return;
      const picked = await this._resolveAddrs(gen, creds.addr);
      if (gen !== this._generation || !this._target) return;
      if (picked && !picked.failed) {
        if (picked.source === 'lbs') this.log.info('凭证接口返回的聊天室地址不可达，重连改用 LBS 公共配置地址');
        ok = await this._connectSdk(gen, picked.addrs);
      } else if (picked && picked.failed) {
        this._lastError = '聊天室长连接地址 TLS 不可达，仍为 HTTP 兜底';
      }
    } catch (e) {
      if (gen !== this._generation) return;
      if (!this._historyHalted) this._lastError = (e && e.message) || String(e);
    }
    if (gen !== this._generation || !this._target) return;
    if (!ok) {
      this._dropInst();
      this._creds = null;
      if (this._historyHalted) return;
      // 降级态发起的重试失败后保持 fallback；已连上后掉线的重连失败保持 reconnecting
      if (this._state !== 'fallback') this._state = 'reconnecting';
      this._mode = 'http';
      this._emitStatus();
      if (!this._historyTimer && !this._historyHalted && t.kind === 'multi') this._startHistoryPolling(gen);
      this._scheduleReconnect(gen);
    }
  }

  /** SDK onmsgs → 归一化 → 去重 → 分发事件 */
  _onSdkMsgs(msgs) {
    const arr = Array.isArray(msgs) ? msgs : [msgs];
    for (const raw of arr) {
      const m = normalizeImMessage(raw);
      if (m) this._dispatchNormalized(m);
    }
  }

  _remember(key) {
    if (!key) return true;
    if (this._seen.has(key)) return false;
    this._seen.set(key, Date.now());
    if (this._seen.size > 1000) {
      let n = 0;
      for (const k of this._seen.keys()) {
        this._seen.delete(k);
        if (++n >= 300) break;
      }
    }
    return true;
  }

  _dispatchNormalized(m) {
    if (!m) return;
    const key = dedupeKey(m);
    if (!this._remember(key)) return;
    this._lastMessageAt = Date.now();
    if (m.kind === 'text') this.emit('message', m);
    else if (m.kind === 'members') this.emit('members', m);
    else if (m.kind === 'play') this.emit('play-event', m);
  }

  // ---------- 降级：多人房 chat 历史轮询 ----------
  _startHistoryPolling(gen) {
    const t = this._target;
    if (gen !== this._generation || !t || t.kind !== 'multi' || !this._imEnabled()) return;
    if (this._historyHalted) return;
    this._stopHistoryPolling();
    const tick = async () => {
      this._historyTimer = null;
      if (gen !== this._generation || !this._target) return;
      if (!this._connected) {
        try { await this._pollHistoryOnce(gen); } catch (e) { /* 轮询失败留给下一次 */ }
      }
      if (gen !== this._generation || !this._target) return;
      if (this._connected || this._historyHalted) return;   // SDK 已连上 / 已失效：停止轮询（重连后会重新启动）
      this._scheduleHistoryTick(gen);
    };
    const run = () => { tick().catch(() => {}); };
    // 立即拉一次（异步 0ms），之后按 historyPollMs 串行排下一次
    this._historyTimer = setTimeout(run, 0);
    if (this._historyTimer.unref) this._historyTimer.unref();
  }

  _scheduleHistoryTick(gen) {
    if (gen !== this._generation || !this._target || this._historyTimer || this._historyHalted) return;
    this._historyTimer = setTimeout(() => {
      this._historyTimer = null;
      if (gen !== this._generation || !this._target) return;
      if (!this._connected && !this._historyHalted) {
        this._pollHistoryOnce(gen).catch(() => {}).then(() => { if (!this._historyHalted) this._scheduleHistoryTick(gen); });
      }
    }, this._historyPollMs);
    if (this._historyTimer.unref) this._historyTimer.unref();
  }

  async _pollHistoryOnce(gen) {
    if (this._historyBusy) return;
    const t = this._target;
    if (gen !== this._generation || !t || t.kind !== 'multi') return;
    this._historyBusy = true;
    try {
      const r = await this._fetchHistory({ roomId: t.roomId, size: 50, cursor: '' });
      if (gen !== this._generation || !this._target) return;
      const list = (r && Array.isArray(r.messages)) ? r.messages : [];
      for (const m of list) {
        if (gen !== this._generation) return;
        this._dispatchNormalized(m);
      }
    } catch (e) {
      if (gen !== this._generation) return;
      this._lastError = (e && e.message) || '读取聊天历史失败';
      if (e && (e.code === 'ELT_LOGIN' || e.code === 'ELT_EXPIRED')) {
        // 登录失效 / 房间失效：停住轮询（不再续排）并广播（上游状态机由 ListenTogether 统一收敛）
        this._historyHalted = true;
        this._stopHistoryPolling();
        if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
      }
    } finally {
      this._historyBusy = false;
    }
  }

  // ---------- 发送 ----------
  /**
   * 发送文本消息：先本地校验（非空、≤ 100 UTF-16 单位）→ SDK sendText（已连接且连接目标一致时）→ 失败或未连接 → HTTP chatroom/send。
   * 目标选择：优先用第二参数传入的当前房间 target（`{ kind, roomId, chatroomId }`，ListenTogether.chatSend 从当前 room 派生，
   * 用于 IM 桥尚未建连 / 已关闭 / 后台连接中的场景）；未传时退回 IM 桥记录的连接目标（`_target`，connect() 首次 await 前同步写入）。
   * 两者都没有才抛 ELT_IM_NOT_CONNECTED。im=false 时仍最先抛 ELT_IM_DISABLED（不发任何请求）。
   * 失败抛 Error（带 code）：EINVAL / ELT_CHAT_TOO_LONG / ELT_IM_DISABLED / ELT_IM_NOT_CONNECTED / ELT_CHAT_RATE / ELT_CHAT_BLOCKED / ELT_CHAT_ROOM_GONE / ELT_LOGIN / ELT_IM。
   */
  async send(text, target) {
    if (!this._imEnabled()) throw eltError('ELT_IM_DISABLED', '房间聊天已在设置里关闭（listenTogether.im）');
    const raw = strOf(text);
    const trimmed = raw.trim();
    if (!trimmed) throw eltError('EINVAL', '消息不能为空');
    if (trimmed.length > TEXT_MAX_LEN) throw eltError('ELT_CHAT_TOO_LONG', `消息过长（最多 ${TEXT_MAX_LEN} 字，当前 ${trimmed.length} 字）`);
    const t = normalizeSendTarget(target) || this._target;
    if (!t) throw eltError('ELT_IM_NOT_CONNECTED', '还没有进入一起听房间，无法发送聊天消息');
    const gen = this._generation;
    let sdkErr = '';
    const sameTarget = !!this._target && this._target.kind === t.kind
      && this._target.roomId === t.roomId && this._target.chatroomId === t.chatroomId;

    // 1) SDK 发送（仅已连接且连接目标与本次发送目标一致时；目标不一致说明 SDK 连接属于别的房间，直接走 HTTP）
    if (sameTarget && this._connected && this._mode === 'sdk' && this._inst && typeof this._inst.sendText === 'function') {
      if (!this._profile) await this._ensureProfile(this._creds && this._creds.accId);
      if (gen !== this._generation) throw eltError('ELT_IM', '连接状态已变化，消息未发送');
      // 带官方同款业务扩展：否则消息能进聊天室，但官方 App 的聊天面板不显示（2026-12-19 实测）
      const clientMsgId = `lt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const prof = this._profile || {};
      const ext = buildChatExt({
        userId: prof.userId || (this._creds && this._creds.accId) || '',
        nickname: prof.nickname || this._nickname,
        avatarUrl: prof.avatarUrl || '',
        gender: prof.gender || 0,
        ltType: t.kind === 'multi' ? 'MULTI_MATCH_SONG' : 'FRIEND',
        roomId: t.roomId,
        clientMsgId,
      });
      const r = await this._sdkSend(this._inst, trimmed, { ext });
      if (gen === this._generation && r && r.ok) {
        this._lastSendAt = Date.now();
        return { ok: true, via: 'sdk', text: trimmed, at: this._lastSendAt, clientMsgId };
      }
      if (gen !== this._generation) throw eltError('ELT_IM', '连接状态已变化，消息未发送');
      sdkErr = (r && r.err) || 'sdk-send-failed';
      this.log.warn(`IM SDK 发送失败，改用 HTTP 兜底：${sdkErr}`);
    }

    // 2) HTTP 发送（双人 FRIEND 房探针已验证 code=200）
    let r;
    try {
      r = await this._httpSend({ kind: t.kind, roomId: t.roomId, chatroomId: t.chatroomId, text: trimmed });
    } catch (e) {
      if (e && e.code) throw e;
      throw eltError('ELT_IM', `发送聊天消息失败：${(e && e.message) || e}`);
    }
    if (gen !== this._generation) throw eltError('ELT_IM', '连接状态已变化，消息未发送');
    this._lastSendAt = Date.now();
    return { ok: true, via: 'http', text: trimmed, at: this._lastSendAt, ...(sdkErr ? { sdkError: sdkErr } : {}) };
  }

  /** SDK sendText 单次发送（8s 超时），永不 reject；opts.ext 作为 custom 字段带上业务扩展 */
  _sdkSend(inst, text, opts = {}) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve({ ok: false, err: 'timeout' });
      }, SDK_SEND_TIMEOUT_MS);
      if (timer.unref) timer.unref();
      try {
        const payload = {
          text,
          done: (err) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (err) resolve({ ok: false, err: strOf((err && (err.message || err.code)) || err).slice(0, 160) });
            else resolve({ ok: true });
          },
        };
        if (opts.ext) payload.custom = opts.ext;
        inst.sendText(payload);
      } catch (e) {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve({ ok: false, err: strOf((e && e.message) || e).slice(0, 160) });
        }
      }
    });
  }

  // ---------- 生命周期 ----------
  /** 房间活跃度：false 后 idleMs（默认 30s）内无重新激活则自动断开 */
  setActive(active) {
    this._active = !!active;
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    if (!this._active && this._target && this._idleMs >= 0) {
      this._idleTimer = setTimeout(() => {
        this._idleTimer = null;
        if (!this._active) this.close('idle');
      }, this._idleMs);
      if (this._idleTimer.unref) this._idleTimer.unref();
    }
  }

  /** 关闭连接并清空凭证 / 目标 / 定时器（幂等） */
  close(reason = '') {
    this._generation += 1;
    this._clearTimers();
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    this._dropInst();
    this._sdk = null;
    this._creds = null;       // 凭证只存在于内存，断开即清空
    this._profile = null;
    this._target = null;
    this._connected = false;
    this._available = false;
    this._mode = 'idle';
    this._reconnectAttempt = 0;
    this._seen.clear();
    this._historyBusy = false;
    this._historyHalted = false;
    this._active = true;
    const prev = this._state;
    this._state = this._imEnabled() ? 'idle' : 'disabled';
    this._lastError = '';
    if (prev !== 'idle' || reason) this._emitStatus();
  }
}

module.exports = {
  ListenTogetherIM,
  normalizeImMessage,
  normalizeSendTarget,
  extractHistoryText,
  normalizeHistoryRecord,
  parseHistoryResponse,
  fetchMultiChatHistory,
  dedupeKey,
  chatSendError,
  defaultHttpSend,
  buildChatExt,
  defaultFetchProfile,
  defaultFetchToken,
  defaultLoadSdk,
  defaultPrecheck,
  defaultFetchLbsAddrs,
  parseLbsAddrs,
  probeTlsAddr,
  orderAddrs,
  eltError,
  NIM_APP_KEY,
  SDK_MODULE,
  TOKEN_URI,
  SEND_URI,
  TEXT_MAX_LEN,
  CONNECT_TIMEOUT_MS,
  SDK_SEND_TIMEOUT_MS,
  RECONNECT_BACKOFF,
  HISTORY_POLL_DEFAULT_MS,
  IDLE_CLOSE_MS,
  MEMBER_CHANGE_TYPE,
};
