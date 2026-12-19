'use strict';
/**
 * 「一起听」CLI 命令的解析与渲染（lib/cli/listen-together.js）
 *
 * 纯函数：不碰网络 / 文件 / logger，方便单测。
 *   parseListenTogether(args, opts) → { op, params, render, action } 或 { error }
 *   renderListenTogetherResult(kind, data, meta) → 终端文本行数组（commands.js 整块输出）
 *
 * 所有操作都走 ops 注册表（ops/listen-together/ops.js 的 lt.*），
 * 与网页 / HTTP 共用同一套参数校验与错误码。
 */
const { strWidth } = require('./tui');

const OPERATE_MAP = {
  1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 7: 7,
  add: 1, push: 1, 推歌: 1,
  top: 2, 置顶: 2,
  like: 3, 点赞: 3,
  switch: 4, next: 4, 切歌: 4,
  heart: 5, 红心: 5,
  remove: 7, rm: 7, del: 7, 移除: 7,
};
const OPERATE_LABEL = { 1: '推歌', 2: '置顶', 3: '点赞', 4: '切歌', 5: '红心', 7: '移除' };

const TRUE_RE = /^(1|true|yes|on|开)$/i;

function norm(x) {
  return String(x == null ? '' : x).trim().toLowerCase();
}

function strOpt(opts, ...keys) {
  for (const k of keys) {
    const v = opts && opts[k];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function hasOpt(opts, k) {
  return !!(opts && Object.prototype.hasOwnProperty.call(opts, k) && opts[k] !== undefined);
}

function forceParams(opts) {
  if (!hasOpt(opts, 'force')) return {};
  return { force: opts.force === true || TRUE_RE.test(String(opts.force).trim()) };
}

function parseMatch(rest, opts) {
  const sub = norm(rest[0] || 'start');
  const tail = rest.slice(1);
  if (['start', 'begin', 'go', '开始', '匹配', '随机匹配', '自动匹配'].includes(sub)) {
    const params = {};
    const songId = strOpt(opts, 'songId');
    if (songId) params.songId = songId;
    if (hasOpt(opts, 'type')) params.type = /^\d+$/.test(String(opts.type).trim()) ? Number(opts.type) : opts.type;
    return { op: 'lt.match.start', params, render: 'match', action: 'match-start' };
  }
  if (['cancel', 'stop', '取消', '取消匹配'].includes(sub)) {
    return { op: 'lt.match.cancel', params: {}, render: 'match', action: 'match-cancel' };
  }
  if (['status', 'st', 'show', '状态'].includes(sub)) {
    return { op: 'lt.match.status', params: {}, render: 'match', action: 'match-status' };
  }
  if (['ack', 'confirm', '确认', '确认匹配'].includes(sub)) {
    const roomId = strOpt(opts, 'roomId') || tail.join(' ').trim();
    if (!roomId) return { error: '用法：/lt match ack <roomId>（官方匹配通知里的房间号）' };
    return { op: 'lt.match.ack', params: { roomId }, render: 'match', action: 'match-ack' };
  }
  return { error: '用法：/lt match [start|cancel|status|ack <roomId>]' };
}

function parseMulti(rest, opts) {
  const sub = norm(rest[0] || 'status');
  const tail = rest.slice(1);
  if (['status', 'st', 'show', '状态'].includes(sub)) {
    return { op: 'lt.multi.status', params: {}, render: 'multi' };
  }
  if (['create', 'new', '建房', '创建'].includes(sub)) {
    const params = {};
    const songId = strOpt(opts, 'songId');
    if (songId) params.songId = songId;
    const type = strOpt(opts, 'type', 'roomType');
    if (type) params.type = /^\d+$/.test(type) ? Number(type) : type;
    Object.assign(params, forceParams(opts));
    return { op: 'lt.multi.create', params, render: 'room', action: 'multi-create' };
  }
  if (['join', 'accept', '进房', '加入'].includes(sub)) {
    const link = strOpt(opts, 'link') || tail.join(' ').trim();
    const roomId = strOpt(opts, 'roomId');
    const inviterUid = strOpt(opts, 'inviterUid', 'inviterId');
    const params = {};
    if (link) params.link = link;
    if (roomId) params.roomId = roomId;
    if (inviterUid) params.inviterUid = inviterUid;
    if (!link && (!roomId || !inviterUid)) {
      return { error: '用法：/lt multi join <多人邀请链接>，或 /lt multi join --roomId=… --inviterUid=…' };
    }
    return { op: 'lt.multi.join', params, render: 'room', action: 'multi-join' };
  }
  if (['leave', 'exit', '退房', '退出', '离开'].includes(sub)) {
    return { op: 'lt.multi.leave', params: {}, render: 'leave' };
  }
  if (['queue', 'q', 'list', '队列'].includes(sub)) {
    const params = {};
    const cursor = strOpt(opts, 'cursor');
    if (cursor) params.cursor = cursor;
    return { op: 'lt.multi.queue', params, render: 'multi-queue' };
  }
  if (['operate', 'op', '操作'].includes(sub)) {
    const arg = norm(tail[0] || strOpt(opts, 'operate'));
    const code = OPERATE_MAP[arg];
    if (!code) {
      return { error: '用法：/lt multi operate <1-7|add|top|like|switch|heart|remove> [--songId=] [--bizId=]' };
    }
    const params = { operate: code };
    const songId = strOpt(opts, 'songId') || (tail[1] && /^\d+$/.test(tail[1]) ? tail[1] : '');
    if (songId) params.songId = songId;
    const bizId = strOpt(opts, 'bizId');
    if (bizId) params.bizId = bizId;
    return { op: 'lt.multi.operate', params, render: 'operate' };
  }
  return { error: `未知子命令「multi ${rest[0] || ''}」（可用：create | join | leave | status | queue | operate）` };
}

function parseChat(rest, opts) {
  const sub = norm(rest[0] || 'history');
  const tail = rest.slice(1);
  if (['send', 'say', '发', '发送'].includes(sub)) {
    const text = tail.join(' ').trim() || strOpt(opts, 'text');
    if (!text) return { error: '用法：/lt chat send <文本>（最多 100 字）' };
    return { op: 'lt.chat.send', params: { text }, render: 'chat-send' };
  }
  if (['history', 'log', 'list', '记录', '历史'].includes(sub)) {
    const params = {};
    if (hasOpt(opts, 'limit')) params.limit = opts.limit;
    const cursor = strOpt(opts, 'cursor');
    if (cursor) params.cursor = cursor;
    return { op: 'lt.chat.history', params, render: 'chat-history' };
  }
  if (['status', 'st', 'im', '状态'].includes(sub)) {
    return { op: 'lt.im.status', params: {}, render: 'im' };
  }
  return { error: `未知子命令「chat ${rest[0] || ''}」（可用：send | history | status）` };
}

function parseInvite(rest, opts) {
  const sub = norm(rest[0] || 'contacts');
  const tail = rest.slice(1);
  if (['send', '发', '发送'].includes(sub) || /^\d+$/.test(sub)) {
    const uid = /^\d+$/.test(sub) ? sub : (tail[0] || strOpt(opts, 'uid') || '').trim();
    if (!uid) return { error: '用法：/lt invite send <好友 uid>' };
    return { op: 'lt.invite.send', params: { uid }, render: 'invite-send' };
  }
  if (['contacts', 'contact', 'list', '联系人', '最近'].includes(sub)) {
    return { op: 'lt.invite.contacts', params: {}, render: 'contacts' };
  }
  return { error: `未知子命令「invite ${rest[0] || ''}」（可用：send <uid> | contacts）` };
}

/**
 * 解析 `/listen-together [子命令...] [--选项=值]`。
 * 返回 { op, params, render, action? } 或 { error }（error 由调用方按用法错误提示）。
 */
function parseListenTogether(args = [], opts = {}) {
  const tokens = (Array.isArray(args) ? args : []).map((x) => String(x));
  const head = norm(tokens[0] || '');
  const rest = tokens.slice(1);

  if (!head || ['status', 'st', 'show', 'info', '状态'].includes(head)) {
    return { op: 'lt.status', params: {}, render: 'status' };
  }
  if (['create', 'new', 'host', '建房', '创建'].includes(head)) {
    return { op: 'lt.create', params: forceParams(opts), render: 'room', action: 'create' };
  }
  if (['join', 'accept', '进房', '加入'].includes(head)) {
    const link = strOpt(opts, 'link') || rest.join(' ').trim();
    const roomId = strOpt(opts, 'roomId');
    const inviterId = strOpt(opts, 'inviterId', 'inviterUid');
    const params = {};
    if (link) params.link = link;
    if (roomId) params.roomId = roomId;
    if (inviterId) params.inviterId = inviterId;
    if (!link && !roomId) {
      return { error: '用法：/lt join <邀请链接|分享文案>，或 /lt join --roomId=… --inviterId=…' };
    }
    return { op: 'lt.join', params, render: 'room', action: 'join' };
  }
  if (['leave', 'exit', 'quit', '退房', '退出', '结束'].includes(head)) {
    return { op: 'lt.leave', params: {}, render: 'leave' };
  }
  if (['report', '上报'].includes(head)) {
    const params = {};
    const commandType = String(rest[0] || strOpt(opts, 'commandType') || '').trim().toUpperCase();
    if (commandType) params.commandType = commandType;
    const songId = strOpt(opts, 'songId');
    if (songId) params.songId = songId;
    if (hasOpt(opts, 'progress')) params.progress = opts.progress;
    const playStatus = strOpt(opts, 'playStatus');
    if (playStatus) params.playStatus = playStatus.toUpperCase();
    return { op: 'lt.report', params, render: 'report' };
  }
  if (['push', '推送', '推给对面'].includes(head)) {
    const params = {};
    const songId = strOpt(opts, 'songId');
    if (songId) params.songId = songId;
    if (hasOpt(opts, 'progress')) params.progress = opts.progress;
    const playStatus = strOpt(opts, 'playStatus');
    if (playStatus) params.playStatus = playStatus.toUpperCase();
    return { op: 'lt.push', params, render: 'push' };
  }
  if (['syncpl', 'sync-playlist', 'syncplaylist', 'pull', '同步歌单', '同步列表', '同步对面歌单', '同步对面列表'].includes(head)) {
    const params = {};
    if (hasOpt(opts, 'precache')) params.precache = opts.precache === true || TRUE_RE.test(String(opts.precache).trim());
    if (hasOpt(opts, 'limit')) params.limit = opts.limit;
    return { op: 'lt.playlist.sync', params, render: 'playlist-sync' };
  }
  if (['scan', 'invites', 'scan-invites', '私信', '扫描'].includes(head)) {
    return { op: 'lt.invites.scan', params: {}, render: 'invites' };
  }
  if (['multi', 'multi-room', '多人', '多人房'].includes(head)) return parseMulti(rest, opts);
  if (['match', 'random', '随机匹配', '自动匹配'].includes(head)) return parseMatch(rest, opts);
  if (['chat', '聊天'].includes(head)) return parseChat(rest, opts);
  if (['im', 'im-status'].includes(head)) {
    const sub = norm(rest[0] || 'status');
    if (!['status', 'st', 'show', '状态'].includes(sub)) return { error: '用法：/lt im [status]' };
    return { op: 'lt.im.status', params: {}, render: 'im' };
  }
  if (['invite', '邀请'].includes(head)) return parseInvite(rest, opts);

  return {
    error: `未知子命令「${tokens[0]}」（可用：status | create | join | leave | report | push | syncpl | match | scan | multi | chat | im | invite；/help listen-together 看详情）`,
  };
}

// ---------- 渲染 ----------

function pad(s, width) {
  const str = String(s == null ? '' : s);
  const w = strWidth(str);
  return w >= width ? str : str + ' '.repeat(width - w);
}

function section(title) {
  const head = `── ${title} `;
  return head + '─'.repeat(Math.max(6, 36 - strWidth(head)));
}

function kv(rows, k, v, extra) {
  rows.push(`  ${pad(k, 10)}${v}${extra ? `   ${extra}` : ''}`);
}

function fmtDur(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function fmtAgo(ts, now = Date.now()) {
  if (!ts) return '—';
  const d = now - Number(ts);
  if (d < 0) return '刚刚';
  if (d < 60000) return `${Math.max(0, Math.round(d / 1000))} 秒前`;
  if (d < 3600000) return `${Math.round(d / 60000)} 分钟前`;
  return `${Math.round(d / 3600000)} 小时前`;
}

function fmtDateTime(ts) {
  if (!ts) return '—';
  const d = new Date(Number(ts) || 0);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtClock(ts) {
  if (!ts) return '--:--';
  const d = new Date(Number(ts) || 0);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function memberText(m) {
  if (!m) return '?';
  const uid = m.userId || m.uid || '';
  const nick = m.nickname || m.nickName || '';
  return nick && uid ? `${nick}(${uid})` : (nick || uid || '?');
}

function songText(song) {
  if (!song) return '';
  const title = song.title || song.name || '未知曲目';
  const artist = song.artistName || song.artist || '';
  const id = song.songId || song.id || '';
  const biz = song.bizId || '';
  return `${title}${artist ? ` — ${artist}` : ''}${id ? ` (#${id})` : ''}${biz && String(biz) !== '0' ? ` [biz ${biz}]` : ''}`;
}

function roleText(role) {
  if (role === 'host') return '房主';
  if (role === 'guest') return '成员';
  return role || '—';
}

function kindText(kind) {
  if (kind === 'multi') return '多人房';
  if (kind === 'friend') return '双人房';
  return '';
}

function stateText(status) {
  return ({ idle: '空闲（未进房）', hosting: '房主（hosting）', joined: '成员（joined）', expired: '已失效（expired）' })[status]
    || status || '—';
}

function renderStatus(d = {}) {
  const rows = [section('一起听')];
  kv(rows, '启用', d.enabled ? '开' : '关', d.enabled ? '' : '（/config set listenTogether.enabled=true 开启）');
  kv(rows, '状态', `${stateText(d.status)}${d.connected ? ' · 已连接' : ''}`);
  if (d.roomId || d.kind) {
    kv(rows, '房间', `${kindText(d.kind) || '—'} · roomId=${d.roomId || '—'}${d.chatRoomId ? ` · chatRoomId=${d.chatRoomId}` : ''}`);
    kv(rows, '身份', `${roleText(d.role)}${d.inviterId ? ` · inviterId=${d.inviterId}` : ''}${d.creatorId ? ` · creatorId=${d.creatorId}` : ''}`);
    if (Array.isArray(d.members)) {
      kv(rows, '成员', `${d.members.length} 人${d.members.length ? `：${d.members.map(memberText).join(' · ')}` : ''}`);
    }
    if (d.inviteLink) kv(rows, '邀请链接', d.inviteLink);
  }
  const local = d.local || {};
  kv(rows, '本机播放', local.active
    ? `${local.playing ? '▶' : '⏸'} ${local.name || '未知曲目'}${local.songId ? `（网易云 id ${local.songId}）` : '（非网易云曲，无法跟随/上报）'} ${fmtDur(local.positionMs)}${local.durationMs ? `/${fmtDur(local.durationMs)}` : ''}`
    : '空闲');
  if (d.status && d.status !== 'idle') {
    kv(rows, '心跳/轮询', `每 ${Math.round((Number(d.heartbeatMs) || 0) / 1000)}s 心跳（最近 ${fmtAgo(d.lastHeartbeatAt)}） · 每 ${Math.round((Number(d.pollMs) || 0) / 1000)}s 轮询（最近 ${fmtAgo(d.lastPollAt)}）`);
    kv(rows, '进度上报', d.progressMs ? `每 ${Math.round(Number(d.progressMs) / 1000)}s（最近 ${fmtAgo(d.lastProgressAt)}）` : '已关闭（listenTogether.progressMs=0）');
    if (d.remote) {
      kv(rows, '远端指令', `${d.remote.commandType}${d.remote.songId ? ` · 歌曲 ${d.remote.songId}` : ''} · ${d.remote.playStatus} · ${fmtDur(d.remote.progress)} · ${fmtAgo(d.remote.at)}${d.remote.serverSeq ? ` · seq=${d.remote.serverSeq}` : ''}`);
    }
    const im = d.imStatus || {};
    kv(rows, 'IM 桥', `${im.state || '—'}${im.mode && im.mode !== 'idle' ? ` · ${im.mode}` : ''}${im.fallback ? ' · 降级 HTTP' : ''}${im.lastError ? ` · ${im.lastError}` : ''}`);
  }
  if (d.lastError) kv(rows, '最近错误', String(d.lastError));
  if (d.lastHeartbeatError) kv(rows, '心跳错误', String(d.lastHeartbeatError));
  const ne = d.netease;
  if (ne && (ne.error || ne.code)) {
    kv(rows, '服务端核对', ne.error
      ? `失败：${ne.error}`
      : `code=${ne.code}${ne.inRoom !== undefined ? ` · inRoom=${ne.inRoom}` : ''}${ne.status ? ` · ${ne.status}` : ''}`);
  }
  if (d.kind === 'multi' && d.status && d.status !== 'idle' && d.status !== 'expired') {
    rows.push('  多人房：/lt multi status 看队列与成员 · /lt multi queue · /lt multi operate <add|top|like|switch|heart|remove>');
  }
  rows.push('  子命令：/lt create | join <链接> | leave | report | scan | multi | chat | invite（/help listen-together 看全部）');
  return rows;
}

function renderRoom(data = {}, action = '') {
  const rows = [section('一起听')];
  const multi = data.kind === 'multi' || String(action).startsWith('multi');
  const label = multi ? '多人房' : '双人房';
  const act = String(action).includes('join') ? '加入' : '创建';
  kv(rows, '结果', data.existing ? `已在${label}里（未重建；要重建加 --force）` : `${act}${label}成功`);
  kv(rows, '房间', `roomId=${data.roomId || '—'}${data.chatRoomId ? ` · chatRoomId=${data.chatRoomId}` : ''}`);
  kv(rows, '身份', `${roleText(data.role)}${data.inviterId ? ` · inviterId=${data.inviterId}` : ''}${data.creatorId ? ` · creatorId=${data.creatorId}` : ''}`);
  if (Array.isArray(data.members)) {
    kv(rows, '成员', `${data.members.length} 人${data.members.length ? `：${data.members.map(memberText).join(' · ')}` : ''}`);
  }
  if (data.inviteLink) kv(rows, '邀请链接', data.inviteLink);
  if (data.warning) kv(rows, '注意', data.warning);
  if (multi) {
    rows.push('  后续：/lt multi status 看状态与成员 · /lt multi queue 看队列 · /lt invite send <uid> 私信邀请 · /lt leave 退房');
  } else {
    rows.push('  后续：/lt status 看状态 · /lt invite send <uid> 私信邀请 · /lt chat send <文本> 发消息 · /lt leave 退房');
  }
  return rows;
}

function renderLeave(data = {}) {
  const rows = [section('一起听')];
  if (!data.ended) {
    rows.push('  当前不在任何一起听房间里');
    return rows;
  }
  kv(rows, '结果', `已退出${kindText(data.kind) || ''}房间`);
  if (data.roomId) kv(rows, '房间', `roomId=${data.roomId}`);
  if (data.warning) kv(rows, '注意', data.warning);
  return rows;
}

function renderReport(data = {}) {
  return [
    section('一起听'),
    `  已上报 ${data.commandType || '—'}：歌曲 ${data.songId || '—'} · ${data.playStatus || '—'} · 进度 ${fmtDur(data.progress)}${data.clientSeq != null ? ` · clientSeq=${data.clientSeq}` : ''}`,
  ];
}

function renderPush(data = {}) {
  const rows = [section('一起听 · 推送本地播放')];
  rows.push(`  已推送：${data.name || ('歌曲 ' + (data.songId || '—'))}`);
  rows.push(`  状态：${data.playStatus || '—'} · 进度 ${fmtDur(data.progress)} · 列表 ${(data.list && data.list.displayList || []).join(', ') || '—'}`);
  if (data.play && data.play.clientSeq != null) rows.push(`  指令：GOTO · clientSeq=${data.play.clientSeq}`);
  return rows;
}

function renderPlaylistSync(data = {}) {
  const rows = [section('一起听 · 同步房间歌单')];
  const songs = Array.isArray(data.songs) ? data.songs : [];
  kv(rows, '歌单', `${data.count || songs.length || 0} 首 · 房间模式 ${data.playMode || '—'}${data.mode ? ` · 本机 ${data.mode}` : ''}`);
  songs.slice(0, 15).forEach((s, i) => {
    rows.push(`    ${String(i + 1).padStart(2, ' ')}. ${s.name || '—'}${i === data.index ? '  ← 当前' : ''} · ${s.id}`);
  });
  if (songs.length > 15) rows.push(`    … 还有 ${songs.length - 15} 首`);
  if (data.precache && data.precache.started) kv(rows, '预缓存', `后台进行中（${data.precache.total || 0} 首）`);
  else if (data.precache) kv(rows, '预缓存', '已关闭');
  return rows;
}

function renderMatch(data = {}, meta = {}) {
  const rows = [section('一起听 · 陌生人随机匹配')];
  const action = meta.action || '';
  if (action === 'match-start') {
    kv(rows, '结果', `已开始匹配 · 最多等待 ${Math.round((Number(data.maxWaitMs) || 30000) / 1000)}s`);
    kv(rows, '歌曲', data.songId || '—');
    rows.push('  提示：每秒检查一次房间状态；匹配成功会自动进房（/lt match status 看进度）');
  } else if (action === 'match-cancel') {
    kv(rows, '结果', '已取消随机匹配');
  } else {
    kv(rows, '匹配中', data.matching ? '是' : '否');
    if (data.match) {
      kv(rows, '歌曲', data.match.songId || '—');
      const left = Math.max(0, Math.round(((Number(data.match.deadline) || 0) - Date.now()) / 1000));
      kv(rows, '剩余', `${left}s`);
    }
    const last = data.lastMatchResult;
    if (last) kv(rows, '上次结果', last.ok ? `成功 · 房间 ${last.roomId || '—'}` : `${last.code || '失败'} · ${last.error || ''}`);
    if (!data.matching) rows.push('  开始：/lt match start [--songId=…] · 取消：/lt match cancel · 收到官方匹配通知：/lt match ack <roomId>');
  }
  return rows;
}

function renderInvites(data = {}) {
  const rows = [section('一起听 · 私信邀请')];
  const invites = Array.isArray(data.invites) ? data.invites : [];
  kv(rows, '扫描', `联系人 ${data.scannedContacts || 0} 个 · 私信 ${data.scannedMessages || 0} 条 · 近 7 天有效邀请 ${invites.length} 条`);
  if (!invites.length) {
    rows.push('  没有找到有效的一起听邀请（只返回结构化结果，不回传私信原文）');
  }
  invites.forEach((it, i) => {
    const kind = it.kind === 'multi' ? '多人' : '双人';
    rows.push(`  [${i + 1}] ${kind} · roomId=${it.roomId} · inviter=${it.inviterUid}${it.songId ? ` · songId=${it.songId}` : ''} · ${fmtDateTime(it.time)} · 来源 ${it.source === 'deep' ? '深链' : '网页'}`);
    rows.push(it.kind === 'multi'
      ? `      进房：/lt multi join --roomId=${it.roomId} --inviterUid=${it.inviterUid}`
      : `      进房：/lt join --roomId=${it.roomId} --inviterId=${it.inviterUid}`);
  });
  for (const w of (Array.isArray(data.warnings) ? data.warnings : [])) rows.push(`  注意：${w}`);
  return rows;
}

function renderMultiStatus(d = {}) {
  const rows = [section('一起听 · 多人房')];
  if (!d.active && d.status === 'expired') {
    kv(rows, '状态', `已失效（expired）${d.roomId ? ` · roomId=${d.roomId}` : ''}`);
    if (d.lastError) kv(rows, '原因', d.lastError);
    rows.push('  重新建房：/lt multi create [--songId=]');
    return rows;
  }
  kv(rows, '状态', `${d.active ? '有效' : '未激活'} · ${stateText(d.status)}${d.upstreamStatus ? ` · 上游 ${d.upstreamStatus}` : ''}`);
  kv(rows, '房间', `roomId=${d.roomId || '—'}${d.chatRoomId ? ` · chatRoomId=${d.chatRoomId}` : ''}${d.roomType ? ` · type=${d.roomType}` : ''}`);
  kv(rows, '身份', `${roleText(d.role)}${d.inviterId ? ` · inviterId=${d.inviterId}` : ''}${d.creatorId ? ` · creatorId=${d.creatorId}` : ''}`);
  const members = Array.isArray(d.members) ? d.members : [];
  kv(rows, '在线', `${d.onlineNums != null ? d.onlineNums : members.length} 人${members.length ? `：${members.map(memberText).join(' · ')}` : ''}`);
  kv(rows, '当前', d.current ? songText(d.current) : '—');
  const next = Array.isArray(d.nextSongs) ? d.nextSongs : [];
  kv(rows, '待播', `${d.waitSongCount != null ? d.waitSongCount : next.length} 首${next.length ? `（前 ${Math.min(next.length, 3)}：${next.slice(0, 3).map(songText).join(' / ')}）` : ''}`);
  if (d.permission && typeof d.permission === 'object') {
    const perm = Object.entries(d.permission).map(([k, v]) => `${({ addSong: '推歌', switchSong: '切歌', topSong: '置顶', specialOperate: '特殊操作' })[k] || k}=${v ? '开' : '关'}`).join(' · ');
    if (perm) kv(rows, '权限', perm);
  }
  if (d.heartBeatDuration) kv(rows, '心跳', `${d.heartBeatDuration}s（服务端下发）`);
  if (d.inviteLink) kv(rows, '邀请链接', d.inviteLink);
  if (d.lastError) kv(rows, '最近错误', String(d.lastError));
  rows.push('  操作：/lt multi queue 看队列 · /lt multi operate <add|top|like|switch|heart|remove>');
  return rows;
}

function renderMultiQueue(d = {}) {
  const rows = [section('一起听 · 多人房队列')];
  kv(rows, '当前', d.current ? songText(d.current) : '—');
  const wait = Array.isArray(d.wait) ? d.wait : [];
  const played = Array.isArray(d.played) ? d.played : [];
  kv(rows, '待播', `${d.waitSongCount != null ? d.waitSongCount : wait.length} 首${wait.length ? `（列表 ${wait.length} 条）` : ''}`);
  wait.slice(0, 15).forEach((s, i) => rows.push(`    ${String(i + 1).padStart(2, ' ')}. ${songText(s)}`));
  if (wait.length > 15) rows.push(`    … 还有 ${wait.length - 15} 条`);
  if (!wait.length) rows.push('    （暂无待播歌曲）');
  kv(rows, '已播', `${played.length} 条`);
  played.slice(-10).forEach((s, i) => rows.push(`    ${String(i + 1).padStart(2, ' ')}. ${songText(s)}`));
  kv(rows, '来源', d.source === 'snapshot' ? '房间状态快照（列表接口不可用，已降级）' : '待播 / 已播列表接口');
  for (const w of (Array.isArray(d.warnings) ? d.warnings : [])) rows.push(`  注意：${w}`);
  return rows;
}

function renderOperate(data = {}) {
  const label = OPERATE_LABEL[data.operate] || data.name || '操作';
  return [
    section('一起听 · 多人房'),
    `  已执行：${label}${data.name ? `（${data.name}）` : ''}${data.songId ? ` · 歌曲 ${data.songId}` : ''}${data.bizId ? ` · bizId=${data.bizId}` : ''}`,
  ];
}

function renderChatHistory(data = {}, meta = {}) {
  const rows = [section('一起听 · 聊天记录')];
  const msgs = Array.isArray(data.messages) ? data.messages : [];
  const source = data.source === 'http'
    ? '多人房 HTTP 历史'
    : (data.supported ? '本机缓冲' : '本机 IM 缓冲（双人房上游无 HTTP 历史通道）');
  kv(rows, '记录', `${msgs.length} 条${data.hasMore ? ' · 还有更多' : ''} · 来源 ${source}`);
  if (!msgs.length) rows.push('  暂无聊天消息（/lt chat send <文本> 发一条）');
  for (const m of msgs) {
    const who = m.own ? '我' : (m.nickname || m.sendUid || '对方');
    const text = String(m.text == null ? '' : m.text).replace(/\r?\n/g, ' ⏎ ');
    rows.push(`  [${fmtClock(m.sendTime)}] ${who}：${text}`);
  }
  if (data.hasMore && data.cursor) rows.push(`  翻页：/lt chat history --cursor=${data.cursor}`);
  if (meta.code) rows.push(`  说明：${meta.error || '读取失败'}（${meta.code}）`);
  return rows;
}

function renderChatSend(data = {}) {
  return [
    section('一起听 · 聊天'),
    `  已发送：${data.text || ''}（via ${data.via || '—'}${data.fallback ? ' · IM SDK 失败已降级 HTTP' : ''}）`,
  ];
}

function renderImStatus(d = {}) {
  const rows = [section('一起听 · IM 桥')];
  kv(rows, '开关', d.enabled ? '开' : '关（listenTogether.im）');
  kv(rows, 'SDK', d.available ? '已连通（SDK 可用）' : '未连通（SDK 已加载但尚未连上，仅 HTTP 兜底）');
  kv(rows, '状态', `${d.state || '—'}${d.mode && d.mode !== 'idle' ? ` · 通道 ${d.mode}` : ''}${d.connected ? ' · 已连接' : ''}${d.fallback ? ' · 降级 HTTP' : ''}`);
  if (d.reconnectAttempt) kv(rows, '重连', `第 ${d.reconnectAttempt} 次`);
  if (d.lastConnectedAt) kv(rows, '最近连接', `${fmtAgo(d.lastConnectedAt)}（${fmtDateTime(d.lastConnectedAt)}）`);
  if (d.lastMessageAt) kv(rows, '最近消息', `${fmtAgo(d.lastMessageAt)}（${fmtDateTime(d.lastMessageAt)}）`);
  if (d.lastSendAt) kv(rows, '最近发送', `${fmtAgo(d.lastSendAt)}（${fmtDateTime(d.lastSendAt)}）`);
  if (d.lastError) kv(rows, '最近错误', String(d.lastError));
  return rows;
}

function renderInviteSend(data = {}) {
  const rows = [section('一起听 · 私信邀请')];
  kv(rows, '已发送', `→ uid ${data.uid || '—'}（${kindText(data.kind) || data.kind || '—'}）`);
  if (data.link) kv(rows, '链接', data.link);
  if (data.message) kv(rows, '内容', data.message);
  return rows;
}

function renderContacts(data = {}) {
  const rows = [section('一起听 · 最近联系人')];
  const contacts = Array.isArray(data.contacts) ? data.contacts : [];
  kv(rows, '联系人', `${contacts.length} 位`);
  contacts.forEach((c, i) => rows.push(`  [${i + 1}] ${c.nickname || '（无昵称）'} · uid=${c.uid}`));
  if (!contacts.length) rows.push('  没有最近私信联系人');
  rows.push('  发邀请：/lt invite send <uid>（只发文本链接，不发邀请卡）');
  return rows;
}

/**
 * 把 ops 返回的 data 渲染成块状输出行。
 * @param {string} kind parseListenTogether 返回的 render
 * @param {object} data ops 结果的 data
 * @param {object} [meta] { action, error, code }
 */
function renderListenTogetherResult(kind, data, meta = {}) {
  const d = data && typeof data === 'object' ? data : {};
  switch (kind) {
    case 'status': return renderStatus(d);
    case 'room': return renderRoom(d, meta.action || '');
    case 'leave': return renderLeave(d);
    case 'report': return renderReport(d);
    case 'push': return renderPush(d);
    case 'playlist-sync': return renderPlaylistSync(d);
    case 'match': return renderMatch(d, meta);
    case 'invites': return renderInvites(d);
    case 'multi': return renderMultiStatus(d);
    case 'multi-queue': return renderMultiQueue(d);
    case 'operate': return renderOperate(d);
    case 'chat-history': return renderChatHistory(d, meta);
    case 'chat-send': return renderChatSend(d);
    case 'im': return renderImStatus(d);
    case 'invite-send': return renderInviteSend(d);
    case 'contacts': return renderContacts(d);
    default: return [section('一起听'), `  ${JSON.stringify(d)}`];
  }
}

module.exports = {
  parseListenTogether,
  renderListenTogetherResult,
  OPERATE_MAP,
  OPERATE_LABEL,
};
