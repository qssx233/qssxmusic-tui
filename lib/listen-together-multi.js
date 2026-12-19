'use strict';
/**
 * 多人一起听协议封装（lib/listen-together-multi.js）—— docs/listen-together.md §11
 *
 * 只做「协议 + 归一化 + 成功判据 + 错误码映射」：
 *   - 端点全部是 eapi POST /api/listen/together/multi/*，写操作（create / ack / exit / song/operate）
 *     在请求体里带**新鲜**的 checkToken（动态向 ac.dun.163yun.com 拉取，默认 netease.getCheckToken）；
 *   - 成功判据不能只看 HTTP 200（社区调研 + 第二轮探针）：
 *       create / join(ack) / exit：data.success === true；join 还要求返回快照 roomId === 请求 roomId；
 *       song/operate：ADD(1) / SWITCH(4) 要求 data.failedCode === 0；其余（2/3/5/7）接受 failedCode === 0 或 result === true；
 *   - 错误码映射：488 → ELT_EXPIRED；301/302 → ELT_LOGIN；其余 → ELT_API（带 failedCode / upstreamCode）；
 *   - 定时器 / 重试收敛 / 持久化由 lib/listen-together.js 统一编排，本模块不持有定时器、不落盘。
 *
 * 非目标：随机匹配的「结果推送」由官方 App 私有通道（IM 通知）下发，HTTP 侧无法直接拿到；
 *   本模块提供 /multi/match 开始 / 取消 + status/get 轮询，匹配成功进入房间后走既有房间流程。
 */
const { EventEmitter } = require('events');

/** 多人房端点（全部 eapi POST） */
const MULTI_URI = {
  create: '/api/listen/together/multi/room/create',
  ack: '/api/listen/together/multi/match/ack',
  status: '/api/listen/together/multi/match/status/get',
  heartbeat: '/api/listen/together/multi/match/heartbeat',
  exit: '/api/listen/together/multi/match/exit',
  match: '/api/listen/together/multi/match',
  matchCancel: '/api/listen/together/multi/match/cancel',
  waitList: '/api/listen/together/multi/match/wait/song/list',
  playedList: '/api/listen/together/multi/match/played/song/list',
  songOperate: '/api/listen/together/multi/match/song/operate',
  msgHistory: '/api/listen/together/multi/match/msg/history',
};

/** 歌曲操作码（/multi/match/song/operate 的 operate 字段） */
const OPERATE = { ADD: 1, TOP: 2, LIKE: 3, SWITCH: 4, HEART: 5, REMOVE: 7 };
const OPERATE_NAMES = { 1: 'ADD', 2: 'TOP', 3: 'LIKE', 4: 'SWITCH', 5: 'HEART', 7: 'REMOVE' };
/** 需要严格 failedCode === 0 的操作（推歌 / 切歌）；其余接受 failedCode === 0 或 result === true */
const STRICT_OPERATES = [OPERATE.ADD, OPERATE.SWITCH];

const EXIT_TYPES = ['NORMAL_END', 'CHANGE_ROOM'];
const ROOM_TYPES = { FRIEND_PRIVATE: 1, FRIEND_PUBLIC: 2 };
const HEARTBEAT_MIN_SEC = 5;
const HEARTBEAT_MAX_SEC = 120;
const HEARTBEAT_DEFAULT_SEC = 20;
const LOGIN_CODES = [301, 302];
const EXPIRED_CODES = [488];
const PERSIST_FIELDS = ['kind', 'roomId', 'inviterUid', 'inviterId', 'chatRoomId', 'role', 'roomType'];

function numOr(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}
function strOf(v) { return v == null ? '' : String(v); }

/** 生成带 code 的 Error */
function eltError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  for (const k of Object.keys(extra)) if (extra[k] !== undefined) e[k] = extra[k];
  return e;
}

/** 从响应里找多人房快照（multiLtRoomSnapshot / roomSnapshot；兼容 data.data 包裹） */
function pickSnapshot(body) {
  if (!body || typeof body !== 'object') return null;
  const d = (body.data && typeof body.data === 'object' && !Array.isArray(body.data)) ? body.data : {};
  const inner = (d.data && typeof d.data === 'object' && !Array.isArray(d.data)) ? d.data : {};
  const cand = d.multiLtRoomSnapshot || d.roomSnapshot || inner.multiLtRoomSnapshot || inner.roomSnapshot || null;
  if (cand && typeof cand === 'object') return cand;
  // 有的响应直接把快照摊在 data 上（含 roomId + multiRoomInfoDTO）
  if (d.roomId && (d.multiRoomInfoDTO || d.multiRoomInfo || d.roomPlaySongInfo)) return d;
  if (inner.roomId && (inner.multiRoomInfoDTO || inner.multiRoomInfo || inner.roomPlaySongInfo)) return inner;
  return null;
}

/** 归一化歌曲（队列字段是 songBizId / bizId，不是 songId 之外的主键） */
function normalizeSongItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const info = (raw.songInfo && typeof raw.songInfo === 'object') ? raw.songInfo : raw;
  const songId = strOf(info.songId != null ? info.songId : (info.id != null ? info.id : info.resourceId));
  const bizId = strOf(
    (raw.bizId != null && raw.bizId !== '') ? raw.bizId
      : (info.songBizId != null ? info.songBizId : (info.bizId != null ? info.bizId : '')),
  );
  if (!songId && !bizId) return null;
  const rawArtist = info.artistName || info.artist || (info.artists && info.artists[0] && info.artists[0].name) || '';
  const artistName = Array.isArray(rawArtist)
    ? rawArtist.map((x) => (x && typeof x === 'object' ? strOf(x.name) : strOf(x))).filter(Boolean).join(' / ')
    : strOf(rawArtist);
  const out = {
    songId,
    bizId,
    title: strOf(info.title || info.name || info.songName || ''),
    artistName,
  };
  const duration = numOr(info.duration != null ? info.duration : info.songDuration, 0);
  if (duration > 0) out.duration = duration;
  return out;
}

/** 归一化成员（onlineUserInfos：不同上游字段名不一，做宽松兼容） */
function normalizeMembers(list) {
  if (!Array.isArray(list)) return [];
  return list.map((u) => ({
    userId: strOf(u && (u.userId != null ? u.userId : (u.uid != null ? u.uid : (u.id != null ? u.id : '')))),
    nickname: strOf(u && (u.nickname || u.nickName || u.nick || u.name || '')),
    avatarUrl: strOf(u && (u.avatarUrl || u.avatar || u.picUrl || u.headPic || '')),
  })).filter((m) => m.userId);
}

/** 归一化权限（multiRoomPermission：addSong / switchSong / topSong / specialOperate） */
function normalizePermission(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const k of ['addSong', 'switchSong', 'topSong', 'specialOperate']) {
    if (raw[k] !== undefined) out[k] = !!raw[k];
  }
  return Object.keys(out).length ? out : null;
}

/**
 * 归一化多人房快照（真机返回形状见 docs/listen-together.md §11.2 探针结果）。
 * 只提取 UI / 状态机需要的非敏感字段；没有 roomId 视为无快照。
 */
function normalizeSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const info = (raw.multiRoomInfoDTO && typeof raw.multiRoomInfoDTO === 'object') ? raw.multiRoomInfoDTO : {};
  const agg = (raw.multiLtRoomUserAgg && typeof raw.multiLtRoomUserAgg === 'object') ? raw.multiLtRoomUserAgg : {};
  const play = (raw.roomPlaySongInfo && typeof raw.roomPlaySongInfo === 'object') ? raw.roomPlaySongInfo : {};
  const roomId = strOf(raw.roomId || info.roomId || '');
  if (!roomId) return null;
  const playingSong = normalizeSongItem(play.playSong || raw.playSong || null);
  const nextSongs = (Array.isArray(play.nextSongs) ? play.nextSongs : []).map(normalizeSongItem).filter(Boolean);
  const onlineUserInfos = normalizeMembers(agg.onlineUserInfos || raw.onlineUserInfos || []);
  return {
    roomId,
    chatRoomId: strOf(info.chatRoomId || raw.chatRoomId || ''),
    roomType: strOf(info.roomType || raw.roomType || ''),
    roomBizType: numOr(info.roomBizType != null ? info.roomBizType : raw.roomBizType, 0),
    roomStatus: numOr(info.roomStatus != null ? info.roomStatus : raw.roomStatus, 0),
    roomClosed: info.roomClosed === true || raw.roomClosed === true,
    creatorId: strOf(info.creatorId != null ? info.creatorId : (raw.creatorId != null ? raw.creatorId : '')),
    firstUserId: strOf(info.firstUserId != null ? info.firstUserId : (raw.firstUserId != null ? raw.firstUserId : '')),
    roomCreateTime: numOr(info.roomCreateTime, 0),
    onlineNums: numOr(agg.onlineNums != null ? agg.onlineNums : raw.onlineNums, 0),
    userVersion: numOr(agg.version, 0),
    onlineUserInfos,
    currentSongBizId: strOf(agg.currentSongBizId != null ? agg.currentSongBizId : raw.currentSongBizId),
    nextSongBizId: strOf(agg.nextSongBizId != null ? agg.nextSongBizId : raw.nextSongBizId),
    nextText: strOf(agg.nextText || ''),
    playingSong,
    nextSongs,
    waitSongCount: numOr(play.waitSongCount != null ? play.waitSongCount : raw.waitSongCount, 0),
    playingSongZanCnt: numOr(play.playingSongZanCnt, 0),
    playStartTime: numOr(play.startTime, 0),
    playedTime: numOr(play.playedTime, 0),
    songDuration: numOr(play.songDuration, 0),
    playVersion: numOr(play.version, 0),
    permission: normalizePermission(raw.multiRoomPermission) || null,
  };
}

/** 从任意响应体里找某个数值字段（heartBeatDuration 可能挂在 data / snapshot / 嵌套层） */
function findKeyValueDeep(obj, key, maxDepth = 6) {
  const seen = new Set();
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > maxDepth || seen.has(o)) return undefined;
    seen.add(o);
    if (o[key] !== undefined && o[key] !== null && o[key] !== '') return o[key];
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (v && typeof v === 'object') {
        const found = walk(v, depth + 1);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  return walk(obj, 0);
}

/** 业务码 → 统一错误（登录失效 / 房间失效 / 其它） */
function multiError(prefix, body, extra = {}) {
  const d = (body && typeof body === 'object' && body.data && typeof body.data === 'object') ? body.data : {};
  const code = Number(body && body.code);
  const failedCode = d.failedCode !== undefined && d.failedCode !== null ? Number(d.failedCode) : undefined;
  const upMsg = (body && (body.msg || body.message)) || d.failedMsg || d.failedMessage || d.message || '';
  const detail = [
    body && body.code !== undefined ? `code=${body.code}` : '',
    failedCode !== undefined && !Number.isNaN(failedCode) ? `failedCode=${failedCode}` : '',
    upMsg ? String(upMsg).slice(0, 160) : '',
  ].filter(Boolean).join('，');
  const err = new Error(`${prefix}${detail ? `（${detail}）` : ''}`);
  if (LOGIN_CODES.includes(code)) err.code = 'ELT_LOGIN';
  else if (EXPIRED_CODES.includes(code) || EXPIRED_CODES.includes(failedCode)) err.code = 'ELT_EXPIRED';
  else err.code = 'ELT_API';
  if (!Number.isNaN(code)) err.upstreamCode = code;
  if (failedCode !== undefined && !Number.isNaN(failedCode)) err.failedCode = failedCode;
  for (const k of Object.keys(extra)) if (extra[k] !== undefined) err[k] = extra[k];
  return err;
}

/** 歌曲操作是否成功（已通过基本 code 检查后） */
function songOperateSucceeded(operate, body) {
  const op = Number(operate);
  const d = (body && body.data && typeof body.data === 'object') ? body.data : {};
  const failedCode = d.failedCode !== undefined && d.failedCode !== null ? Number(d.failedCode) : null;
  if (failedCode === null || Number.isNaN(failedCode)) {
    // 没有 failedCode 字段：严格操作直接判失败；宽松操作看 result === true
    return !STRICT_OPERATES.includes(op) && d.result === true;
  }
  if (failedCode === 0) return true;
  if (EXPIRED_CODES.includes(failedCode)) return false;
  return !STRICT_OPERATES.includes(op) && d.result === true;
}

/** 解析 wait/played 列表响应（社区没有公开成功样本，做宽松字段识别；解析不到就抛错让调用方降级快照） */
function parseSongList(body) {
  if (!body || typeof body !== 'object') return { items: [], cursor: '', hasMore: false };
  const d = (body.data && typeof body.data === 'object' && !Array.isArray(body.data)) ? body.data : {};
  const inner = (d.data && typeof d.data === 'object' && !Array.isArray(d.data)) ? d.data : {};
  const arr = [d.songLists, d.list, d.songs, d.records, d.items, inner.songLists, inner.list, inner.songs, inner.records, inner.items]
    .find((x) => Array.isArray(x)) || [];
  const items = arr.map(normalizeSongItem).filter(Boolean);
  // 真实 wait/played 响应：分页在 data.page = { size, cursor, more }（2026-12-19 双账号探针）
  const page = (d.page && typeof d.page === 'object' && !Array.isArray(d.page)) ? d.page
    : ((inner.page && typeof inner.page === 'object' && !Array.isArray(inner.page)) ? inner.page : {});
  const cursor = strOf(d.cursor != null ? d.cursor
    : (inner.cursor != null ? inner.cursor
      : (d.nextCursor != null ? d.nextCursor
        : (page.cursor != null ? page.cursor : ''))));
  const hasMoreRaw = (d.hasMore !== undefined && d.hasMore !== null) ? d.hasMore
    : ((inner.hasMore !== undefined && inner.hasMore !== null) ? inner.hasMore
      : ((d.more !== undefined && d.more !== null) ? d.more
        : ((inner.more !== undefined && inner.more !== null) ? inner.more
          : ((page.more !== undefined && page.more !== null) ? page.more : false))));
  return { items, cursor, hasMore: !!hasMoreRaw };
}

class MultiRoomClient extends EventEmitter {
  /**
   * @param {{netease:object, config?:object, logger?:object, getCheckToken?:Function, timeoutMs?:number}} deps
   */
  constructor(deps = {}) {
    super();
    this.deps = deps;
    this.log = (deps.logger && typeof deps.logger.child === 'function')
      ? deps.logger.child('lt-multi')
      : (deps.logger || console);
    this._timeoutMs = Number(deps.timeoutMs) > 0 ? Number(deps.timeoutMs) : 15000;
    this._tokenProvider = typeof deps.getCheckToken === 'function'
      ? deps.getCheckToken
      : (opts) => this._defaultCheckToken(opts);
  }

  async _defaultCheckToken(opts) {
    const n = this.deps.netease;
    if (!n || typeof n.getCheckToken !== 'function') {
      throw eltError('ELT_CHECKTOKEN', '当前 netease 适配器不支持动态 checkToken（缺少 getCheckToken）');
    }
    return n.getCheckToken(opts);
  }

  /** 每次写操作都取一次新鲜 checkToken（provider 自带短 TTL 缓存；失败直接抛错，不静默重试） */
  async _token() {
    let token = '';
    try {
      token = await this._tokenProvider();
    } catch (e) {
      if (e && e.code === 'ELT_CHECKTOKEN') throw e;
      throw eltError('ELT_CHECKTOKEN', `获取 checkToken 失败：${(e && e.message) || e}`);
    }
    token = strOf(token).trim();
    if (!token) throw eltError('ELT_CHECKTOKEN', '获取 checkToken 失败：返回为空');
    return token;
  }

  _call(uri, data) {
    // 不自动重试：写操作带了新鲜 token，重复发送可能产生重复副作用；由上层状态机决定是否收敛
    return this.deps.netease.callRaw(uri, data, { crypto: 'eapi', timeout: this._timeoutMs });
  }

  async _write(uri, data) {
    const checkToken = await this._token();
    return this._call(uri, { ...data, checkToken });
  }

  /** 创建私密好友房（type:1）。songId 必须是非 0 的网易云歌曲 id（否则上游 MULTI_SONG_NOT_SATISFIED） */
  async create(opts = {}) {
    const type = opts.type != null ? Number(opts.type) : ROOM_TYPES.FRIEND_PRIVATE;
    if (type !== ROOM_TYPES.FRIEND_PRIVATE) {
      throw eltError('EINVAL', '只支持创建私密好友房（type=1）；随机匹配 / 公开房不在支持范围内');
    }
    const songId = strOf(opts.songId).trim();
    if (!/^\d+$/.test(songId) || /^0+$/.test(songId)) {
      throw eltError('ELT_MULTI_NO_SONG', '创建多人房需要一首网易云歌曲（songId 必须是非 0 的数字 id）');
    }
    const toJsonList = (v) => {
      if (typeof v === 'string') return v;
      if (Array.isArray(v)) return JSON.stringify(v);
      return '[]';
    };
    let body;
    try {
      body = await this._write(MULTI_URI.create, {
        type,
        songId,
        groupIds: toJsonList(opts.groupIds),
        inviteUids: toJsonList(opts.inviteUids),
      });
    } catch (e) {
      if (e && e.code === 'ELT_CHECKTOKEN') throw e;
      // callRaw 抛错（HTTP 层 / 业务 reject）统一映射
      const err = multiError('创建多人房失败', (e && e.body) || { code: e && e.status, msg: e && e.message });
      throw err;
    }
    if (!body || Number(body.code) !== 200) throw multiError('创建多人房失败', body);
    const d = body.data || {};
    if (d.success !== true) throw multiError('创建多人房失败（success=false）', body);
    const snapshot = normalizeSnapshot(pickSnapshot(body));
    if (!snapshot) throw multiError('创建多人房失败（响应里没有房间快照）', body);
    if (!snapshot.permission) snapshot.permission = normalizePermission(d.multiRoomPermission) || null;
    return {
      snapshot,
      raw: body,
    };
  }

  /**
   * 开始陌生人随机匹配（/multi/match）：本机实测有效参数 { type:2, songId, checkToken }。
   * 返回开始时间与上游给的等待窗口（maxWaitTimeMills，默认 30s）；匹配结果不在 HTTP 响应里，
   * 由调用方轮询 status/get（若官方把用户直接拉进房间）或由收到通知的一方调 acknowledgeMatch。
   */
  async startMatch(opts = {}) {
    const type = opts.type != null ? Number(opts.type) : ROOM_TYPES.FRIEND_PUBLIC;
    if (![ROOM_TYPES.FRIEND_PRIVATE, ROOM_TYPES.FRIEND_PUBLIC].includes(type)) {
      throw eltError('EINVAL', '匹配类型只能是 1（好友房）或 2（陌生人房）');
    }
    const songId = strOf(opts.songId).trim();
    if (!/^\d+$/.test(songId) || /^0+$/.test(songId)) {
      throw eltError('ELT_MULTI_NO_SONG', '随机匹配需要一首网易云歌曲（songId 必须是非 0 的数字 id）');
    }
    let body;
    try {
      body = await this._write(MULTI_URI.match, { type, songId });
    } catch (e) {
      if (e && e.code === 'ELT_CHECKTOKEN') throw e;
      throw multiError('开始随机匹配失败', (e && e.body) || { code: e && e.status, msg: e && e.message });
    }
    if (!body || Number(body.code) !== 200) throw multiError('开始随机匹配失败', body);
    const d = body.data || {};
    const failedType = strOf(d.failedType);
    if (d.success !== true || failedType) {
      const e = multiError(`开始随机匹配失败（${failedType || 'success=false'}）`, body);
      e.code = failedType === 'MULTI_MATCH_ALREADY_IN_MATCH' ? 'ELT_MATCH_BUSY' : 'ELT_MATCH_FAILED';
      e.failedType = failedType;
      throw e;
    }
    return {
      startedAt: numOr(d.startMatchTimeMills, Date.now()),
      maxWaitMs: numOr(d.maxWaitTimeMills, 30000),
      existedRoomId: strOf(d.existedRoomId),
      existedRoomType: strOf(d.existedRoomType),
      raw: body,
    };
  }

  /** 取消随机匹配（/multi/match/cancel）：实测 code=200 / data.result=true */
  async cancelMatch() {
    let body;
    try {
      body = await this._write(MULTI_URI.matchCancel, {});
    } catch (e) {
      if (e && e.code === 'ELT_CHECKTOKEN') throw e;
      throw multiError('取消随机匹配失败', (e && e.body) || { code: e && e.status, msg: e && e.message });
    }
    if (!body || Number(body.code) !== 200) throw multiError('取消随机匹配失败', body);
    const d = body.data || {};
    if (d.result !== true && d.success !== true) throw multiError('取消随机匹配失败（result=false）', body);
    return { cancelled: true, raw: body };
  }

  /**
   * 确认匹配通知（/multi/match/ack），inviterUid 固定 '0'（官方「遇见陌生人」通知的形状）。
   * 当匹配结果由官方 App / IM 通知给出 roomId 时用这个方法进房。
   */
  async acknowledgeMatch(opts = {}) {
    const roomId = strOf(opts.roomId).trim();
    if (!roomId) throw eltError('EINVAL', '缺少匹配到的 roomId');
    let body;
    try {
      body = await this._write(MULTI_URI.ack, { roomId, inviterUid: '0', agree: true });
    } catch (e) {
      if (e && e.code === 'ELT_CHECKTOKEN') throw e;
      throw multiError('确认随机匹配失败', (e && e.body) || { code: e && e.status, msg: e && e.message });
    }
    if (!body || Number(body.code) !== 200) throw multiError('确认随机匹配失败', body);
    const d = body.data || {};
    if (d.success !== true) {
      const e = multiError(`确认随机匹配失败（${strOf(d.failedType) || 'success=false'}）`, body);
      e.failedType = strOf(d.failedType);
      throw e;
    }
    const snapshot = normalizeSnapshot(pickSnapshot(body));
    if (!snapshot) throw multiError('确认随机匹配失败（响应里没有房间快照）', body);
    if (String(snapshot.roomId) !== String(roomId)) {
      throw multiError('确认随机匹配失败（返回的房间与通知不一致）', body, { roomIdMismatch: true });
    }
    if (!snapshot.permission) snapshot.permission = normalizePermission(d.multiRoomPermission) || null;
    return { snapshot, raw: body };
  }

  /** 接受多人房邀请（/multi/match/ack）：成功后还要求快照 roomId === 请求 roomId */
  async join(opts = {}) {
    const roomId = strOf(opts.roomId).trim();
    const inviterUid = strOf(opts.inviterUid != null ? opts.inviterUid : opts.inviterId).trim();
    if (!roomId) throw eltError('EINVAL', '缺少多人房 roomId');
    if (!/^\d{1,24}$/.test(inviterUid)) throw eltError('ELT_INVITE', '多人房邀请需要纯数字的 inviterUid');
    let body;
    try {
      body = await this._write(MULTI_URI.ack, { roomId, inviterUid, agree: opts.agree !== false });
    } catch (e) {
      if (e && e.code === 'ELT_CHECKTOKEN') throw e;
      throw multiError('接受多人房邀请失败', (e && e.body) || { code: e && e.status, msg: e && e.message });
    }
    if (!body || Number(body.code) !== 200) throw multiError('接受多人房邀请失败', body);
    const d = body.data || {};
    if (d.success !== true) throw multiError('接受多人房邀请失败（success=false）', body);
    const snapshot = normalizeSnapshot(pickSnapshot(body));
    if (!snapshot) throw multiError('接受多人房邀请失败（响应里没有房间快照）', body);
    if (String(snapshot.roomId) !== String(roomId)) {
      throw multiError('接受多人房邀请失败（返回的房间与邀请不一致）', body, { roomIdMismatch: true });
    }
    if (!snapshot.permission) snapshot.permission = normalizePermission(d.multiRoomPermission) || null;
    return { snapshot, raw: body };
  }

  /**
   * 当前多人房状态（空参）。
   * 返回 { active, status, snapshot, permission }：active=false 表示服务端已无房间（调用方据此收敛为 expired）。
   */
  async status() {
    let body;
    try {
      body = await this._call(MULTI_URI.status, {});
    } catch (e) {
      // callRaw 抛错：把 status 当作业务码映射（callRaw 的 reject 统一是 {status, body}）
      const b = (e && e.body) || { code: e && e.status, msg: e && e.message };
      if (Number(b && b.code) === 200) {
        // callRaw 正常不会对 200 抛错；保守起见按业务错误处理
        throw multiError('查询多人房状态失败', b);
      }
      throw multiError('查询多人房状态失败', b);
    }
    if (!body) throw eltError('ELT_API', '查询多人房状态失败：无响应');
    if (Number(body.code) !== 200) throw multiError('查询多人房状态失败', body);
    const snapshot = normalizeSnapshot(pickSnapshot(body));
    const d = (body.data && typeof body.data === 'object') ? body.data : {};
    const perm = normalizePermission(d.multiRoomPermission)
      || normalizePermission((body.data && body.data.multiLtRoomSnapshot && body.data.multiLtRoomSnapshot.multiRoomPermission) || null);
    if (snapshot && !snapshot.permission) snapshot.permission = perm || null;
    const active = !!snapshot && snapshot.roomClosed !== true;
    return {
      active,
      status: strOf(d.status || ''),
      snapshot: snapshot || null,
      permission: perm,
    };
  }

  /** 心跳（{roomId}）：返回秒级 heartBeatDuration（夹到 5~120），并尽量解析最新快照 */
  async heartbeat(roomId) {
    const rid = strOf(roomId || '').trim();
    if (!rid) throw eltError('EINVAL', '心跳缺少 roomId');
    let body;
    try {
      body = await this._call(MULTI_URI.heartbeat, { roomId: rid });
    } catch (e) {
      throw multiError('多人房心跳失败', (e && e.body) || { code: e && e.status, msg: e && e.message });
    }
    if (!body || Number(body.code) !== 200) throw multiError('多人房心跳失败', body);
    const rawSec = findKeyValueDeep(body, 'heartBeatDuration');
    const sec = numOr(rawSec, 0);
    const heartBeatDuration = sec > 0 ? Math.max(HEARTBEAT_MIN_SEC, Math.min(HEARTBEAT_MAX_SEC, Math.round(sec))) : 0;
    const snapshot = normalizeSnapshot(pickSnapshot(body));
    return {
      heartBeatDuration,
      rawHeartBeatDuration: sec,
      snapshot,
      playSongInfo: (body.data && body.data.roomPlaySongInfo) || null,
    };
  }

  /** 离开多人房（exitType: NORMAL_END 正常结束 / CHANGE_ROOM 换房） */
  async exit(opts = {}) {
    const roomId = strOf(opts.roomId || '').trim();
    if (!roomId) throw eltError('EINVAL', '离开多人房缺少 roomId');
    const exitType = opts.exitType ? String(opts.exitType).toUpperCase() : 'NORMAL_END';
    if (!EXIT_TYPES.includes(exitType)) throw eltError('EINVAL', `exitType 只能是 ${EXIT_TYPES.join(' / ')}`);
    let body;
    try {
      body = await this._write(MULTI_URI.exit, { roomId, exitType });
    } catch (e) {
      if (e && e.code === 'ELT_CHECKTOKEN') throw e;
      throw multiError('退出多人房失败', (e && e.body) || { code: e && e.status, msg: e && e.message });
    }
    if (!body || Number(body.code) !== 200) throw multiError('退出多人房失败', body);
    const d = body.data || {};
    if (d.success !== true) throw multiError('退出多人房失败（success=false）', body);
    return { ok: true, roomType: strOf(d.roomType || ''), userSubjectId: strOf(d.userSubjectId || '') };
  }

  /**
   * 待播列表：真实请求体 `{ roomId, page: JSON.stringify({ size, cursor }) }`（2026-12-19 双账号探针，
   * 裸参 / 旧 cursor+size 会返回 code=400）；响应 data.{ songLists[], page:{ size, cursor, more } }。
   * 失败抛错由上层降级到快照的 roomPlaySongInfo（playingSong / nextSongs / waitSongCount）。
   */
  async waitList(opts = {}) {
    return this._songList(MULTI_URI.waitList, opts, '读取待播列表失败', {});
  }

  /** 已播列表：与待播同分页结构，额外带 `sort: 2`（playEnd 倒序，最新在前） */
  async playedList(opts = {}) {
    return this._songList(MULTI_URI.playedList, opts, '读取已播列表失败', { sort: 2 });
  }

  async _songList(uri, opts, prefix, extra = {}) {
    const roomId = strOf(opts.roomId || '').trim();
    if (!roomId) throw eltError('EINVAL', `${prefix}：缺少 roomId`);
    const sizeNum = Number(opts.size);
    const size = Number.isFinite(sizeNum) && sizeNum > 0 ? Math.max(1, Math.min(50, Math.round(sizeNum))) : 20;
    const cursor = opts.cursor != null ? strOf(opts.cursor) : '';
    const payload = { roomId, ...extra, page: JSON.stringify({ size, cursor }) };
    let body;
    try {
      body = await this._call(uri, payload);
    } catch (e) {
      const b = (e && e.body) || { code: e && e.status, msg: e && e.message };
      if (LOGIN_CODES.includes(Number(b && b.code))) throw multiError(prefix, b);
      if (EXPIRED_CODES.includes(Number(b && b.code))) throw multiError(prefix, b);
      throw multiError(prefix, b);
    }
    if (!body || Number(body.code) !== 200) throw multiError(prefix, body);
    const parsed = parseSongList(body);
    return { items: parsed.items, cursor: parsed.cursor, hasMore: parsed.hasMore };
  }

  /** 歌曲操作：1 推歌 / 2 置顶 / 3 点赞 / 4 切歌 / 5 红心 / 7 移除 */
  async songOperate(opts = {}) {
    const roomId = strOf(opts.roomId || '').trim();
    if (!roomId) throw eltError('EINVAL', '歌曲操作缺少 roomId');
    const operate = Number(opts.operate);
    if (!Object.values(OPERATE).includes(operate)) {
      throw eltError('EINVAL', 'operate 只能是 1 推歌 / 2 置顶 / 3 点赞 / 4 切歌 / 5 红心 / 7 移除');
    }
    const name = OPERATE_NAMES[operate];
    const songId = strOf(opts.songId).trim();
    if (operate === OPERATE.ADD) {
      if (!/^\d+$/.test(songId) || /^0+$/.test(songId)) {
        throw eltError('ELT_MULTI_NO_SONG', '推歌需要非 0 的网易云歌曲 id（songId）');
      }
    } else if (songId && !/^\d+$/.test(songId)) {
      throw eltError('EINVAL', 'songId 不合法（应为纯数字网易云歌曲 id）');
    }
    // 队列主键是 songBizId / bizId：加歌时固定 '0'；其余操作没给就传空串交由上游按当前歌处理
    const bizId = opts.bizId !== undefined && opts.bizId !== null && opts.bizId !== ''
      ? strOf(opts.bizId)
      : (operate === OPERATE.ADD ? '0' : '');
    const payload = { roomId, operate, bizId };
    if (songId) payload.songId = songId;
    let body;
    try {
      body = await this._write(MULTI_URI.songOperate, payload);
    } catch (e) {
      if (e && e.code === 'ELT_CHECKTOKEN') throw e;
      throw multiError(`歌曲操作 ${name} 失败`, (e && e.body) || { code: e && e.status, msg: e && e.message });
    }
    if (!body || Number(body.code) !== 200) throw multiError(`歌曲操作 ${name} 失败`, body);
    const d = (body.data && typeof body.data === 'object') ? body.data : {};
    const failedCode = d.failedCode !== undefined && d.failedCode !== null ? Number(d.failedCode) : null;
    if (failedCode !== null && EXPIRED_CODES.includes(failedCode)) {
      throw multiError(`歌曲操作 ${name} 失败（房间已失效）`, body);
    }
    if (LOGIN_CODES.includes(Number(d.failedCode))) {
      throw eltError('ELT_LOGIN', `歌曲操作 ${name} 失败（需要登录）`, { failedCode });
    }
    if (!songOperateSucceeded(operate, body)) {
      const err = multiError(`歌曲操作 ${name} 被拒绝`, body, { failedCode: failedCode === null ? undefined : failedCode });
      err.code = 'ELT_MULTI_OPERATE';
      // 失败码 488 仍按房间失效处理（优先级高于操作被拒）
      if (failedCode !== null && EXPIRED_CODES.includes(failedCode)) err.code = 'ELT_EXPIRED';
      throw err;
    }
    const snapshot = normalizeSnapshot(pickSnapshot(body));
    return {
      ok: true,
      operate,
      name,
      songId,
      bizId: bizId || '0',
      failedCode,
      result: d.result,
      snapshot,
    };
  }
}

module.exports = {
  MultiRoomClient,
  MULTI_URI,
  OPERATE,
  OPERATE_NAMES,
  STRICT_OPERATES,
  EXIT_TYPES,
  ROOM_TYPES,
  HEARTBEAT_MIN_SEC,
  HEARTBEAT_MAX_SEC,
  HEARTBEAT_DEFAULT_SEC,
  LOGIN_CODES,
  EXPIRED_CODES,
  PERSIST_FIELDS,
  pickSnapshot,
  normalizeSnapshot,
  normalizeMembers,
  normalizeSongItem,
  normalizePermission,
  findKeyValueDeep,
  multiError,
  songOperateSucceeded,
  parseSongList,
};
