'use strict';
/**
 * 网易云「一起听」房间客户端（docs/listen-together.md §7 的最小闭环）
 *
 * 定位：把本机播放器（lib/preview.js + ffplay）当成房间里的一个普通客户端 ——
 *   建房 / 接受邀请进房 → 心跳保活（20s）→ 轮询 sync/playlist/get（2s）跟随对方
 *   当前歌与播放状态（进度按流逝时间补偿）→ 本机切歌/暂停/拖进度上报给房间 → 退房。
 *
 * 上游没有「发出邀请」接口，所以只能：建房后把分享链接给好友，或粘贴好友发来的
 * 邀请链接进房（长链直接解析，163cn.tv 短链跟一次 302）。
 *
 * 账号即身份：一起听身份 = 当前激活账号（lib/accounts.js 写入 config.cookie）；
 * 一个账号同一时间只能在一个房间，join 到别的房间前会先退掉旧的。
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { classifyInvite, extractUrlsFromText } = require('./listen-together-invite');

/** 分享长链（邀请凭据是 roomId + inviterId 一对值） */
const INVITE_BASE = 'https://st.music.163.com/listen-together/share/';
/** 多人房邀请长链（多人房凭据是 roomId + inviterUid；isFLT=false 表示不跟听） */
const MULTI_INVITE_BASE = 'https://st.music.163.com/listen-together/multishare/index.html';
/** 多人房心跳默认秒数（心跳返回 heartBeatDuration 前使用；范围 5~120 秒） */
const MULTI_HB_DEFAULT_SEC = 20;
const MULTI_HB_MIN_SEC = 5;
const MULTI_HB_MAX_SEC = 120;
/** 本机聊天消息缓冲上限（双人房没有 HTTP 历史接口，只能回放内存里的最近消息） */
const CHAT_BUFFER_MAX = 200;
/** 文本消息上限（UTF-16 编码单元数，与上游一致） */
const CHAT_TEXT_MAX = 100;
/** 播放指令类型（上报用；PROGRESS 只做记录与偏离纠偏，不跟着每 2s 抖进度条） */
const PLAY_TYPES = ['GOTO', 'PLAY', 'PAUSE', 'SEEK', 'PROGRESS'];
/** 远端可跟随的指令类型（含官方 App 的切歌指令 NEXT / PREVIOUS） */
const REMOTE_TYPES = ['GOTO', 'PLAY', 'PAUSE', 'SEEK', 'PROGRESS', 'NEXT', 'PREVIOUS'];
/** 远端指令别名（官方 / 老版本客户端可能用 PLAYING / PREV） */
const REMOTE_ALIASES = { PLAYING: 'PLAY', PREV: 'PREVIOUS', SKIP_NEXT: 'NEXT', SKIP_PREVIOUS: 'PREVIOUS' };
/** PROGRESS 纠偏阈值：同曲都在播时进度差超过 8s 才 seek 对齐（避免每 2s 抖一次） */
const PROGRESS_DRIFT_MS = 8000;
/**
 * 跟随失败后的重试（非黑胶 VIP 曲取链失败 / 换源临时不可用）：
 * 对方周期 PROGRESS 到来时按退避重试，最多 FOLLOW_RETRY_MAX 次，
 * 避免一次失败就把这首歌永久跳过（serverSeq 已消费，不会再收到同一条 GOTO）。
 */
const FOLLOW_RETRY_MS = 4000;
const FOLLOW_RETRY_MAX = 3;
/** 连续轮询失败多少次判定房间失效 */
const MAX_FAILURES = 5;
/** 连续心跳失败多少次判定房间失效（docs §7.5：连续失败要收敛成失效，不能一直重试） */
const MAX_HB_FAILURES = 3;
/** 每 N 次轮询刷新一次成员列表 / chatRoomId（轮询 2s 时约 30s 一次） */
const MEMBER_REFRESH_EVERY = 15;
/** 队列列表上报指令类型（listentogether_sync_list_command） */
const LIST_TYPES = ['REPLACE', 'PLAYMODE_CHANGE'];
/** 队列变化上报防抖（毫秒）：合并短时间内的连续 change，只报最终列表 */
const QUEUE_DEBOUNCE_MS = 400;
/** PROGRESS 周期上报（文档无规范频率，自定策略）：默认 5s，范围 5s~120s，0 = 关闭（两边进度对齐更快） */
const PROGRESS_DEFAULT_MS = 5000;
const PROGRESS_MIN_MS = 5000;
const PROGRESS_MAX_MS = 120000;

/** 只有网易云歌曲（纯数字 id）能进房间同步；B 站 / 汽水 / 第三方平台没有网易 id */
function neteaseIdOf(song) {
  if (!song) return '';
  const id = song.id != null ? String(song.id) : '';
  if (!/^\d+$/.test(id)) return '';
  if (song._platform && song._platform !== 'netease') return '';
  return id;
}

/** 短链跟一次 302 拿真正的分享长链 */
async function resolveShortLink(url) {
  if (typeof fetch !== 'function') {
    const e = new Error('当前 Node 没有 fetch，无法解析短链，请直接粘贴长链');
    e.code = 'ELT_SHORT_LINK';
    throw e;
  }
  const res = await fetch(url, { redirect: 'manual' });
  const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : '';
  if (!loc) {
    const e = new Error('短链没有返回跳转地址（链接可能已失效），请让对方在官方 App 里重新分享');
    e.code = 'ELT_SHORT_LINK';
    throw e;
  }
  return loc;
}

/** 允许跟 302 的短链域名（只认 163cn.tv 本身，防止被当成任意 URL 抓取器） */
const SHORT_LINK_HOST_RE = /^(?:www\.)?163cn\.tv$/i;

/**
 * 解析邀请链接 / 分享文案，取出 (roomId, inviterId)。
 * 校验与分类全部交给 lib/listen-together-invite.js 的 classifyInvite（严格域名/路径/参数白名单）：
 *  - 双人邀请（网页长链 / orpheus 深链 / 查询串片段）→ { roomId, inviterId, songId }
 *  - 多人邀请（multishare 长链 / 深链）→ { roomId, inviterId, songId, kind: 'multi' }（inviterId = inviterUid）
 *  - 无效 / isFLT 跟听链接 / 恶意 URL → 抛 ELT_INVITE（带 reason）
 *  - 163cn.tv 短链：仍用注入式 resolveShort 跟一次 302，跳转后的目标同样走 classifyInvite 校验
 */
async function parseInviteLink(text, opts = {}) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('邀请链接不能为空');

  const firstUrl = extractUrlsFromText(raw)[0] || '';
  if (firstUrl) {
    let u = null;
    try { u = new URL(firstUrl); } catch (e) { u = null; }
    if (u && SHORT_LINK_HOST_RE.test(u.hostname) && (u.protocol === 'https:' || u.protocol === 'http:')) {
      if (opts._resolved) {
        const err = new Error('短链跳转后仍不是一起听长链，请直接粘贴分享长链');
        err.code = 'ELT_INVITE';
        throw err;
      }
      const resolve = typeof opts.resolveShort === 'function' ? opts.resolveShort : resolveShortLink;
      const long = await resolve(u.toString());
      return parseInviteLink(long, { ...opts, _resolved: true });
    }
  }

  const r = classifyInvite(raw);
  if (r.kind === 'duo') {
    return { roomId: r.roomId, inviterId: r.inviterUid, songId: r.songId || '' };
  }
  if (r.kind === 'multi') {
    return { roomId: r.roomId, inviterId: r.inviterUid, songId: r.songId || '', kind: 'multi' };
  }
  const err = new Error(r.message || '邀请链接无效');
  err.code = 'ELT_INVITE';
  err.reason = r.reason || 'invalid';
  throw err;
}

/**
 * 进度补偿：playCommand.progress 是「对方发指令那一刻」的快照，
 * PLAY 时按流逝时间往前补，否则对方播了一分钟本机看起来就慢一分钟（PAUSE 不补）。
 */
function progressAt(cmd, now = Date.now(), receivedAt = now, compensate = true) {
  const base = Math.max(0, Number(cmd && cmd.progress) || 0);
  const playing = String((cmd && cmd.playStatus) || '').toUpperCase() === 'PLAY';
  if (!compensate || !playing) return base;
  return base + Math.max(0, now - receivedAt);
}

/**
 * sync/playlist/get 只返回**对方**的播放指令（单人房 data 为 {}）。
 * 字段位置没有权威文档，这里宽松地在几层常见容器里找带 commandType 的对象。
 */
function extractPlayCommand(data) {
  const seen = new Set();
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 5 || seen.has(o)) return null;
    seen.add(o);
    if (o.commandType) return o;
    for (const k of ['playCommand', 'commandInfo', 'command', 'data', 'info']) {
      const v = o[k];
      if (v && typeof v === 'object') {
        const found = walk(v, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(data, 0);
}

/** 本机队列 mode → 房间协议 playMode（官方枚举：ORDER_LOOP / RANDOM / SINGLE_LOOP） */
function wirePlayModeOf(mode) {
  return String(mode || '').toLowerCase() === 'shuffle' ? 'RANDOM' : 'ORDER_LOOP';
}

/**
 * 上游「业务拒绝」：HTTP/code 200 但 data.result === false（或 data.success === false）。
 * 列表 REPLACE 被拒时队列根本没写进房间，指令被拒时对端也看不到——不能当成成功。
 */
function isRejectedBody(body) {
  const d = body && body.data;
  if (!d || typeof d !== 'object') return false;
  return d.result === false || d.success === false;
}

/**
 * 宽松解析 sync/playlist/get 返回里的 playlist：
 * displayList 可能是数组，也可能是 { changed, result: [] }；randomList 同理；version 是 [{ userId, version }]。
 */
function parseRoomPlaylist(pl) {
  if (!pl || typeof pl !== 'object') return null;
  const ids = (v) => {
    const arr = Array.isArray(v) ? v : (v && Array.isArray(v.result) ? v.result : null);
    return arr ? arr.map(String).filter((x, i, a) => /^\d+$/.test(x) && a.indexOf(x) === i) : null;
  };
  const versions = {};
  if (Array.isArray(pl.version)) {
    for (const v of pl.version) {
      if (v && v.userId != null && Number.isFinite(Number(v.version))) versions[String(v.userId)] = Number(v.version);
    }
  }
  return {
    displayList: ids(pl.displayList),
    randomList: ids(pl.randomList),
    playMode: typeof pl.playMode === 'string' ? pl.playMode : '',
    versions,
    replace: pl.replace === true || pl.replaced === true,
  };
}

class ListenTogether extends EventEmitter {
  /**
   * @param {{config?:object, netease?:object, preview?:object, logger?:object,
   *          persist?:boolean, dataDir?:string, resolveShort?:Function}} deps
   */
  constructor(deps = {}) {
    super();
    this.deps = deps;
    this.log = (deps.logger && typeof deps.logger.child === 'function')
      ? deps.logger.child('listen')
      : (deps.logger || console);

    this.room = null;        // { roomId, inviterId, creatorId, chatRoomId, role, createdAt }
    this.state = 'idle';     // idle / hosting / joined / expired
    this.members = [];
    this.remote = null;      // 最近一条对方指令（补偿后的进度）
    this.lastSeq = 0;        // 已处理的最大 serverSeq：用它判新旧，不要用两端本地时间
    this.clientSeq = 0;      // 上报用的自增序号
    this.failures = 0;
    this.hbFailures = 0;     // 连续心跳失败次数（成功清零）
    this.lastPollAt = 0;
    this.lastHeartbeatAt = 0;
    this.lastError = '';
    this.lastHeartbeatError = ''; // 最近一次心跳失败信息（独立于 lastError：不被轮询成功清掉，心跳成功才清）
    this.lastLocal = null;   // 上一次看到的本机播放态（判「切歌 / 播停 / 拖进度」）
    this.lastSeekReportAt = 0;
    this.suppressUntil = 0;  // 正在跟随对方指令：期间不要把本机变化又报回房间
    this.pollTimer = null;
    this.hbTimer = null;
    this.progressTimer = null; // PROGRESS 周期上报定时器（setTimeout 链，可被切歌/暂停/SEEK 重置）
    this._progressGen = 0;     // 计时代际：重置/停止时递增，在途 tick 收尾时不再排下一次
    this.lastProgressAt = 0;   // 上一次 PROGRESS 上报成功的时间（仅观测用）
    this._hbDebounce = null;
    this._hbSkipLogged = false; // 「无网易云歌曲跳过心跳」只记一次 debug 日志
    this._polling = false;
    this._pollGen = 0;       // 轮询代际令牌：leave / _enter 递增，旧轮询收尾时不误清新一轮的 _polling
    this._pollCount = 0;     // 成功/尝试轮询计数（每 MEMBER_REFRESH_EVERY 次刷新成员）
    this._lastAppliedSig = ''; // 上一条已应用指令的内容指纹（无 serverSeq 时做内容级去重；随房间落盘）
    this._songCache = new Map();
    this._selfUserId = '';
    this._lastListVersion = 0;
    this._queue = null;
    this._queueHandler = null;
    this._lastQueueSig = null;
    this._lastQueueMode = null;
    this._queueDebounce = null;      // onQueueChange 防抖定时器
    this._pendingQueueSnap = null;   // 防抖窗口内最新的队列快照
    this._queueWaiters = [];         // 等待本次防抖 flush 的 resolve 列表
    this._queueReportChain = Promise.resolve(); // 列表上报串行链
    this._initialListDone = false;   // 本次进房是否已成功上报过初始列表（双人房）
    this._initialListAttempted = false; // 本次进房是否已尝试过（失败不自动反复重试，手动推送可强制）
    this._initialListAt = 0;         // 最近一次初始列表上报成功时间
    this._initialListError = '';     // 最近一次初始列表上报失败原因
    this._initialListInFlight = null; // 初始列表上报进行中的 promise（并发去重）
    this.lastPushAt = 0;             // 最近一次手动推送当前播放的时间
    this.lastPushSongId = '';        // 最近一次手动推送的网易云歌曲 id
    this.lastPrecacheAt = 0;         // 最近一次房间歌单预缓存完成时间
    this.lastPrecache = null;        // 最近一次预缓存结果 { ok, total, cached, skipped, failed }
    this._followFail = null;         // 最近一次跟随失败：{ songId, at, attempts }（PROGRESS 时退避重试）
    this.match = null;               // 随机匹配中：{ active, songId, startedAt, deadline, maxWaitMs }
    this.lastMatchResult = null;     // 最近一次匹配结果 { ok, code?, error?, roomId?, at }
    this._matchTimer = null;
    this._matchGen = 0;
    // ---- 房间列表锚点 / 业务拒绝 / 新成员补推（docs/listen-together.md §13.1） ----
    this.roomPlaylist = null;        // 最近一次看到/上报的房间列表：{ displayList, randomList, playMode, versions }
    this._lastRoomListSig = '';      // 最近一次成功上报的房间列表指纹（REPLACE 去重）
    this._listInFlight = null;       // 相同指纹的 REPLACE 正在发送：{ sig, promise }（并发去重）
    this._knownPeerIds = new Set();  // 已见过的其他成员 uid（房主用于新成员加入时补推当前播放）
    this._pushSoonTimer = null;      // 新成员加入 / 对方只报进度时的补推防抖定时器
    this._shuffleCache = null;       // 随机模式下的房间 randomList 缓存：{ key, order }（同一组 id 保持稳定顺序）

    // ---- 多人房（room.kind === 'multi'）与聊天 / IM 桥 ----
    this.multiSnapshot = null;       // 最近一次归一化的多人房快照（lib/listen-together-multi.js normalizeSnapshot）
    this._multiClient = deps.multiClient || null;   // 可注入（测试）；默认懒创建 MultiRoomClient
    this.multiTimer = null;          // 多人房状态轮询定时器
    this._multiHbTimer = null;       // 多人房心跳定时器（按 heartBeatDuration 秒动态排期）
    this._multiHbSec = 0;            // 服务端下发的 heartBeatDuration（秒）；0 = 未拿到，用配置默认
    this._multiPolling = false;
    this._im = deps.im || null;      // IM 桥实例（可注入）；默认懒创建 ListenTogetherIM
    this.chatMessages = [];          // 聊天消息环形缓冲（双人房历史回放 / 多人房历史合并去重）
    this._lastChatSendAt = 0;

    this.persist = deps.persist !== false;
    this.dataDir = deps.dataDir || (deps.config && deps.config.DATA_DIR) || '';
    if (this.persist) this._loadPersisted();
    if (deps.queue) this.attachQueue(deps.queue);

    this._onPreviewState = this._onPreviewState.bind(this);
    if (deps.preview && typeof deps.preview.on === 'function') deps.preview.on('state', this._onPreviewState);
  }

  // ---------- 配置 ----------
  _cfg() {
    try { return (this.deps.config.load().listenTogether) || {}; } catch (e) { return {}; }
  }
  _pollMs() { return Math.max(1000, Number(this._cfg().pollMs) || 1000); }
  _hbMs() { return Math.max(5000, Number(this._cfg().heartbeatMs) || 20000); }
  /** PROGRESS 周期（毫秒）：0 = 关闭；缺省/非法用默认 5000；正数夹到 5000~120000 */
  _progressMs() {
    const raw = this._cfg().progressMs;
    if (raw === undefined || raw === null || raw === '') return PROGRESS_DEFAULT_MS;
    const n = Number(raw);
    if (!Number.isFinite(n)) return PROGRESS_DEFAULT_MS;
    if (n === 0) return 0;
    return Math.max(PROGRESS_MIN_MS, Math.min(PROGRESS_MAX_MS, Math.round(n)));
  }

  _assertEnabled() {
    if (this._cfg().enabled !== true) {
      const err = new Error('一起听已在设置里关闭（listenTogether.enabled）');
      err.code = 'ELT_DISABLED';
      throw err;
    }
  }
  /** 不抛错的 enabled 闸门：已启用返回 null，否则返回统一的 ELT_DISABLED 结果（multi/chat/invite 路由优先判它，再判 im/multi 开关） */
  _disabledResult() {
    if (this._cfg().enabled === true) return null;
    return { ok: false, error: '一起听已在设置里关闭（listenTogether.enabled）', code: 'ELT_DISABLED' };
  }
  /** 当前房间类型：'friend'（双人，默认）| 'multi'（多人）；无房间返回 '' */
  _roomKind() {
    return this.room ? (this.room.kind === 'multi' ? 'multi' : 'friend') : '';
  }
  _assertMultiEnabled() {
    if (this._cfg().multi === false) {
      const err = new Error('多人房已在设置里关闭（listenTogether.multi）');
      err.code = 'ELT_MULTI_DISABLED';
      throw err;
    }
  }
  _assertImEnabled() {
    if (this._cfg().im === false) {
      const err = new Error('房间聊天已在设置里关闭（listenTogether.im）');
      err.code = 'ELT_IM_DISABLED';
      throw err;
    }
  }

  // ---------- 本机播放态 ----------
  _localSnapshot() {
    let st = null;
    try { st = this.deps.preview && this.deps.preview.status ? this.deps.preview.status() : null; } catch (e) { /* 忽略 */ }
    if (!st || !st.active) return { active: false, song: null, songId: '', name: '', playing: false, positionMs: 0, durationMs: 0 };
    const song = st.song || {};
    // 兼容未透传 _platform 的旧 status 形状：同 id 时回退读 preview 内部 session.song 的平台标记
    let platform = song._platform || '';
    if (!platform) {
      try {
        const sessSong = this.deps.preview && this.deps.preview.session && this.deps.preview.session.song;
        if (sessSong && String(sessSong.id) === String(song.id)) platform = sessSong._platform || '';
      } catch (e) { /* 忽略 */ }
    }
    const viewSong = { id: song.id, name: song.name || '', artist: song.artist || '', ...(platform ? { _platform: platform } : {}) };
    return {
      active: true,
      song: viewSong,
      songId: neteaseIdOf(viewSong),
      name: song.name || '',
      playing: !!st.playing,
      positionMs: Math.max(0, Math.round(Number(st.positionMs) || 0)),
      durationMs: Number(st.durationMs) || 0,
    };
  }

  _viewOf(s) {
    const song = (s && s.song) || null;
    return {
      active: !!(s && s.active),
      songId: neteaseIdOf(song),
      name: (song && song.name) || '',
      playing: !!(s && s.playing),
      positionMs: Math.max(0, Math.round(Number(s && s.positionMs) || 0)),
    };
  }

  _syncLastLocal(s) {
    const st = s || null;
    this.lastLocal = { ...(st ? this._viewOf(st) : this._localSnapshot()), at: Date.now() };
  }

  // ---------- 对外快照 ----------
  /** 多人房邀请长链：{MULTI_INVITE_BASE}?roomId=&inviterUid=&isFLT=false */
  multiInviteLink() {
    const r = this.room;
    if (!r || r.kind !== 'multi') return '';
    const q = new URLSearchParams();
    q.set('roomId', r.roomId);
    if (r.inviterId) q.set('inviterUid', r.inviterId);
    q.set('isFLT', 'false');
    return `${MULTI_INVITE_BASE}?${q.toString()}`;
  }

  inviteLink() {
    const r = this.room;
    if (!r) return '';
    if (r.kind === 'multi') return this.multiInviteLink();
    const q = new URLSearchParams();
    const songId = this._localSnapshot().songId;
    if (songId) q.set('songId', songId);
    q.set('roomId', r.roomId);
    if (r.inviterId) q.set('inviterId', r.inviterId);
    return `${INVITE_BASE}?${q.toString()}`;
  }

  /** 聊天 / IM 桥的当前状态（非敏感；无 IM 实例时给出默认骨架） */
  _imStatus() {
    if (this._im) return this._im.status();
    const enabled = this._cfg().im !== false;
    return {
      enabled,
      available: false,
      state: enabled ? 'idle' : 'disabled',
      mode: 'idle',
      connected: false,
      fallback: false,
      reconnectAttempt: 0,
      lastError: '',
      lastConnectedAt: 0,
      lastMessageAt: 0,
      lastSendAt: 0,
      kind: this._roomKind(),
      at: Date.now(),
    };
  }

  snapshot() {
    const cfg = this._cfg();
    const r = this.room;
    return {
      enabled: cfg.enabled === true,
      connected: !!r && this.state !== 'expired',
      status: this.state,
      kind: r ? this._roomKind() : '',
      roomId: r ? r.roomId : '',
      inviterId: r ? (r.inviterId || '') : '',
      creatorId: r ? (r.creatorId || '') : '',
      role: r ? (r.role || '') : '',
      chatRoomId: r ? (r.chatRoomId || '') : '',
      inviteLink: r ? this.inviteLink() : '',
      members: this.members,
      remote: this.remote,
      local: this._localSnapshot(),
      imStatus: this._imStatus(),
      lastPollAt: this.lastPollAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastError: this.lastError,
      lastHeartbeatError: this.lastHeartbeatError,
      pollMs: this._pollMs(),
      heartbeatMs: this._hbMs(),
      progressMs: this._progressMs(),
      lastProgressAt: this.lastProgressAt,
      initialListReported: !!this._initialListDone,
      initialListAt: this._initialListAt,
      initialListError: this._initialListError,
      lastPushAt: this.lastPushAt || 0,
      lastPushSongId: this.lastPushSongId || '',
      lastPrecacheAt: this.lastPrecacheAt || 0,
      lastPrecache: this.lastPrecache || null,
      match: this.match ? { ...this.match } : null,
      lastMatchResult: this.lastMatchResult ? { ...this.lastMatchResult } : null,
    };
  }

  /** 广播 state；多人房同时在 state 之后广播 multi-state（供 SSE 订阅） */
  _emitState() {
    this.emit('state', this.snapshot());
    if (this._roomKind() === 'multi') this.emit('multi-state', this.multiView());
  }

  _roomInfo(extra = {}) {
    return { ...this.snapshot(), ...extra };
  }

  // ---------- 建房 / 进房 / 退房 ----------
  async create(opts = {}) {
    this._assertEnabled();
    if (opts.kind === 'multi') return this._createMulti(opts);
    if (this.room && this.state !== 'expired') {
      // 一个账号同时只有一个房间：已有房间时默认不顶掉（上游语义也是「再建会返回旧房间」）
      if (!opts.force) return this._roomInfo({ existing: true });
      await this.leave();
    }
    // 失效态已在 _expire() 里清掉 this.room（A6），这里不会再对旧房间补发 end
    const body = await this.deps.netease.call('listentogether_room_create', {});
    const d = (body && body.data) || {};
    const info = d.roomInfo || {};
    const roomId = info.roomId || d.roomId;
    if (!body || body.code !== 200 || !roomId) {
      throw this._apiError('创建房间失败', body);
    }
    const selfId = await this._selfId(info.creatorId || d.creatorId);
    this.room = {
      roomId: String(roomId),
      inviterId: String(selfId || ''),
      creatorId: String(selfId || ''),
      chatRoomId: String(info.chatRoomId || d.chatRoomId || ''),
      role: 'host',
      createdAt: Date.now(),
    };
    this.members = this._normalizeMembers(info.roomUsers || info.users || d.roomUsers);
    this._enter('hosting');
    // _enter() 会清空 _selfUserId（账号可能已切换）；这里用本次 create 拿到的自己 uid 回填缓存
    if (selfId) this._selfUserId = String(selfId);
    const out = this._roomInfo();
    if (!out.inviterId) out.warning = '没拿到自己的用户 id，邀请链接里的 inviterId 为空（重新登录后再建一次）';
    return out;
  }

  async join(opts = {}) {
    this._assertEnabled();
    let roomId = opts.roomId ? String(opts.roomId).trim() : '';
    let inviterId = opts.inviterId ? String(opts.inviterId).trim() : '';
    let kind = opts.kind === 'multi' ? 'multi' : '';
    if (opts.link) {
      const parsed = await parseInviteLink(opts.link, { resolveShort: this.deps.resolveShort });
      roomId = parsed.roomId;
      inviterId = parsed.inviterId;
      if (parsed.kind === 'multi') kind = 'multi';
    }
    if (!roomId || !inviterId) {
      const err = new Error('需要邀请链接（link），或同时提供 roomId 与 inviterId');
      err.code = 'ELT_INVITE';
      throw err;
    }
    if (kind === 'multi') return this._joinMulti({ roomId, inviterUid: inviterId });
    if (this.room && this.room.roomId !== roomId) await this.leave();

    // 先查一遍房间状态：失效时直接给出上游文案，别让用户以为是自己链接错了
    try {
      const chk = await this.deps.netease.call('listentogether_room_check', { roomId });
      const cd = (chk && chk.data) || {};
      if (chk && chk.code === 200 && cd.joinable === false) {
        const err = new Error(cd.copywriting || '一起听房间已失效');
        err.code = 'ELT_EXPIRED';
        throw err;
      }
    } catch (e) {
      if (e.code === 'ELT_EXPIRED') throw e;
      this.log.warn(`房间状态查询失败（继续尝试接受邀请）：${e.message}`);
    }

    const body = await this.deps.netease.call('listentogether_accept', { roomId, inviterId });
    if (!body || body.code !== 200) throw this._apiError('接受邀请失败', body);
    const d = body.data || {};
    const info = d.roomInfo || d;
    this.room = {
      roomId,
      inviterId,
      creatorId: String(info.creatorId || inviterId),
      chatRoomId: String(info.chatRoomId || ''),
      role: 'guest',
      createdAt: Date.now(),
    };
    this.members = this._normalizeMembers(info.roomUsers || info.users || d.roomUsers);
    this._enter('joined');
    return this._roomInfo();
  }

  // ---------- 多人房（room.kind === 'multi'）：生命周期委托 lib/listen-together-multi.js ----------
  /** 懒创建多人房协议客户端（测试可经 deps.multiClient 注入） */
  _multi() {
    if (!this._multiClient) {
      if (this.deps.multiClient) { this._multiClient = this.deps.multiClient; return this._multiClient; }
      const { MultiRoomClient } = require('./listen-together-multi');
      this._multiClient = new MultiRoomClient({
        netease: this.deps.netease,
        config: this.deps.config,
        logger: this.log,
        getCheckToken: this.deps.getCheckToken,
      });
    }
    return this._multiClient;
  }

  async _createMulti(opts = {}) {
    this._assertMultiEnabled();
    if (this.room && this.state !== 'expired') {
      if (!opts.force) return this._roomInfo({ existing: true });
      await this.leave();
    }
    const local = this._localSnapshot();
    const songId = String(opts.songId != null && opts.songId !== '' ? opts.songId : (local.songId || '')).trim();
    if (!/^\d+$/.test(songId) || /^0+$/.test(songId)) {
      const err = new Error('创建多人房需要一首网易云歌曲（songId 不能为空 / 0）：先在列表里点一首试听，或显式传 songId');
      err.code = 'ELT_MULTI_NO_SONG';
      throw err;
    }
    const type = opts.type != null && opts.type !== '' ? Number(opts.type) : 1;
    const res = await this._multi().create({
      type,
      songId,
      groupIds: opts.groupIds != null ? opts.groupIds : '[]',
      inviteUids: opts.inviteUids != null ? opts.inviteUids : '[]',
    });
    const snap = res.snapshot;
    const selfId = await this._selfId(snap.creatorId || '');
    this.room = {
      kind: 'multi',
      roomId: String(snap.roomId),
      inviterId: String(selfId || snap.creatorId || ''),
      creatorId: String(selfId || snap.creatorId || ''),
      chatRoomId: String(snap.chatRoomId || ''),
      roomType: String(snap.roomType || ''),
      role: 'host',
      createdAt: Date.now(),
    };
    this.multiSnapshot = snap;
    this.members = Array.isArray(snap.onlineUserInfos) ? snap.onlineUserInfos : [];
    this._enter('hosting');
    // _enter() 会清空 _selfUserId；回填本次拿到的自己 uid
    if (selfId) this._selfUserId = String(selfId);
    const out = this._roomInfo();
    if (!out.inviterId) out.warning = '没拿到自己的用户 id，多人邀请链接里的 inviterUid 为空（重新登录后再建一次）';
    return out;
  }

  /** 接受多人房邀请：{ link } 或 { roomId, inviterUid/inviterId } */
  // ---------- 陌生人随机匹配（/multi/match，docs/listen-together.md §13.5） ----------
  /** 清掉匹配定时器与进行中状态（保留 lastMatchResult 供 UI 展示） */
  _clearMatch() {
    this._matchGen += 1;
    if (this._matchTimer) { clearTimeout(this._matchTimer); this._matchTimer = null; }
    if (this.match) this.match = null;
  }

  /** 匹配成功后把服务端快照直接 adopt 成本机多人房（不需要 inviterUid） */
  async _adoptMatchedRoom(snap) {
    const selfId = await this._selfId(snap.creatorId || '');
    this.room = {
      kind: 'multi',
      roomId: String(snap.roomId),
      inviterId: String(snap.inviterId || snap.creatorId || '0'),
      creatorId: String(snap.creatorId || '0'),
      chatRoomId: String(snap.chatRoomId || ''),
      roomType: String(snap.roomType || ''),
      role: selfId && String(selfId) === String(snap.creatorId) ? 'host' : 'guest',
      createdAt: Date.now(),
    };
    this.multiSnapshot = snap;
    this.members = Array.isArray(snap.onlineUserInfos) ? snap.onlineUserInfos : [];
    if (selfId) this._selfUserId = String(selfId);
    this._enter('joined');
    return this._roomInfo();
  }

  /** 定时轮询 status/get：匹配成功后服务端会给房间快照；到期未出现则报超时 */
  _scheduleMatchPoll(gen) {
    if (this._matchTimer) { clearTimeout(this._matchTimer); this._matchTimer = null; }
    if (!this.match || !this.match.active || gen !== this._matchGen) return;
    const delay = Math.min(1000, Math.max(200, this.match.deadline - Date.now()));
    this._matchTimer = setTimeout(() => {
      this._matchTimer = null;
      this._pollMatchOnce(gen).catch((e) => this.log.warn(`随机匹配轮询失败：${(e && e.message) || e}`));
    }, delay);
    if (this._matchTimer.unref) this._matchTimer.unref();
  }

  async _pollMatchOnce(gen) {
    if (gen !== this._matchGen || !this.match || !this.match.active) return false;
    if (Date.now() >= this.match.deadline) {
      const waited = this.match.maxWaitMs;
      this._clearMatch();
      this.lastMatchResult = { ok: false, code: 'ELT_MATCH_TIMEOUT', error: `随机匹配超时（${Math.round(waited / 1000)}s 内未匹配到房间）`, at: Date.now() };
      this._emitState();
      return false;
    }
    let res;
    try {
      res = await this._multi().status();
    } catch (e) {
      if (e && (e.code === 'ELT_LOGIN' || e.code === 'ELT_EXPIRED')) {
        this._clearMatch();
        this.lastMatchResult = { ok: false, code: e.code, error: e.message, at: Date.now() };
        this._emitState();
      }
      return false;
    }
    if (gen !== this._matchGen || !this.match || !this.match.active) return false;
    if (res && res.active && res.snapshot) {
      const snap = res.snapshot;
      this._clearMatch();
      this.lastMatchResult = { ok: true, roomId: String(snap.roomId), at: Date.now() };
      await this._adoptMatchedRoom(snap);
      this.log.info(`随机匹配成功：房间 ${snap.roomId}`);
      this._emitState();
      return true;
    }
    this._scheduleMatchPoll(gen);
    return false;
  }

  /**
   * 开始陌生人随机匹配：/multi/match { type:2, songId, checkToken }（实测有效参数）。
   * 成功后在 maxWaitMs（上游给 30s）内每秒轮询 status/get，拿到房间快照即进房。
   * 注意：官方「遇见陌生人」的完整匹配通知走私有 IM 通道，HTTP 侧只能观察「是否已进房」；
   * 若官方要求确认，需在收到通知后用 acknowledgeMatch({ roomId }) 调 /multi/match/ack（inviterUid='0'）。
   */
  async startMatch(params = {}) {
    this._assertEnabled();
    this._assertMultiEnabled();
    if (this.match && this.match.active) {
      const e = new Error('已经有进行中的随机匹配，先取消或等匹配结束');
      e.code = 'ELT_MATCH_BUSY';
      throw e;
    }
    if (this.room && this.state !== 'expired') {
      const e = new Error('当前已在房间里，先退房再开始随机匹配');
      e.code = 'ELT_MATCH_BUSY';
      throw e;
    }
    const local = this._localSnapshot();
    const songId = String(params.songId != null && params.songId !== '' ? params.songId : (local.songId || '')).trim();
    if (!/^\d+$/.test(songId) || /^0+$/.test(songId)) {
      const e = new Error('随机匹配需要一首网易云歌曲：先试听一首，或显式传 songId');
      e.code = 'ELT_MULTI_NO_SONG';
      throw e;
    }
    const res = await this._multi().startMatch({ songId, type: params.type != null ? Number(params.type) : 2 });
    const gen = ++this._matchGen;
    this.match = {
      active: true, songId,
      startedAt: res.startedAt, maxWaitMs: res.maxWaitMs,
      deadline: res.startedAt + res.maxWaitMs,
    };
    this.lastMatchResult = null;
    this.log.info(`已开始随机匹配：歌曲 ${songId} · 等待最多 ${Math.round(res.maxWaitMs / 1000)}s`);
    this._emitState();
    this._scheduleMatchPoll(gen);
    return {
      ok: true,
      data: {
        matching: true, songId, startedAt: res.startedAt, maxWaitMs: res.maxWaitMs,
        existedRoomId: res.existedRoomId || '',
      },
    };
  }

  /** 取消进行中的随机匹配 */
  async cancelMatch() {
    this._assertEnabled();
    this._assertMultiEnabled();
    if (!this.match || !this.match.active) {
      return { ok: false, code: 'ELT_MATCH_IDLE', error: '当前没有进行中的随机匹配' };
    }
    await this._multi().cancelMatch();
    this._clearMatch();
    this.lastMatchResult = { ok: false, code: 'ELT_MATCH_CANCELLED', error: '已取消随机匹配', at: Date.now() };
    this.log.info('随机匹配已取消');
    this._emitState();
    return { ok: true, data: { cancelled: true } };
  }

  /** 收到官方匹配通知（带 roomId）时确认进房：/multi/match/ack { inviterUid:'0' } */
  async acknowledgeMatch(params = {}) {
    this._assertEnabled();
    this._assertMultiEnabled();
    if (this.room && this.state !== 'expired') {
      const e = new Error('当前已在房间里，先退房再确认匹配');
      e.code = 'ELT_MATCH_BUSY';
      throw e;
    }
    const res = await this._multi().acknowledgeMatch({ roomId: params.roomId });
    this._clearMatch();
    this.lastMatchResult = { ok: true, roomId: String(res.snapshot.roomId), at: Date.now() };
    const info = await this._adoptMatchedRoom(res.snapshot);
    this.log.info(`随机匹配已确认：房间 ${res.snapshot.roomId}`);
    this._emitState();
    return info;
  }

  /** 随机匹配状态（UI / CLI 轮询用） */
  matchStatus() {
    if (this._cfg().enabled !== true) {
      return { ok: false, error: '一起听已在设置里关闭（listenTogether.enabled）', code: 'ELT_DISABLED' };
    }
    return {
      ok: true,
      data: {
        matching: !!(this.match && this.match.active),
        match: this.match ? { ...this.match } : null,
        lastMatchResult: this.lastMatchResult ? { ...this.lastMatchResult } : null,
      },
    };
  }

  async joinMulti(opts = {}) {
    this._assertEnabled();
    this._assertMultiEnabled();
    let roomId = opts.roomId ? String(opts.roomId).trim() : '';
    let inviterUid = opts.inviterUid != null && opts.inviterUid !== ''
      ? String(opts.inviterUid).trim()
      : (opts.inviterId ? String(opts.inviterId).trim() : '');
    if (opts.link) {
      const parsed = await parseInviteLink(opts.link, { resolveShort: this.deps.resolveShort });
      if (!parsed.kind) {
        const err = new Error('这是双人一起听邀请，请用「加入双人房」（lt.join）');
        err.code = 'ELT_INVITE';
        throw err;
      }
      roomId = parsed.roomId;
      inviterUid = parsed.inviterId;
    }
    if (!roomId || !inviterUid) {
      const err = new Error('需要多人房邀请链接（link），或同时提供 roomId 与 inviterUid');
      err.code = 'ELT_INVITE';
      throw err;
    }
    return this._joinMulti({ roomId, inviterUid });
  }

  async _joinMulti({ roomId, inviterUid }) {
    const rid = String(roomId || '').trim();
    const inviter = String(inviterUid || '').trim();
    if (!rid) {
      const err = new Error('缺少多人房 roomId');
      err.code = 'ELT_INVITE';
      throw err;
    }
    if (!/^\d{1,24}$/.test(inviter)) {
      const err = new Error('多人房邀请缺少纯数字的 inviterUid（让对方重新分享邀请链接）');
      err.code = 'ELT_INVITE';
      throw err;
    }
    if (this.room && (this.room.roomId !== rid || this.room.kind !== 'multi')) await this.leave();
    else if (this.room && this.room.roomId === rid && this.room.kind === 'multi' && this.state !== 'expired') {
      return this._roomInfo({ existing: true });
    }
    const res = await this._multi().join({ roomId: rid, inviterUid: inviter, agree: true });
    const snap = res.snapshot;
    const selfId = await this._selfId();
    const isHost = !!selfId && String(selfId) === String(snap.creatorId || '');
    this.room = {
      kind: 'multi',
      roomId: rid,
      inviterId: inviter,
      creatorId: String(snap.creatorId || inviter),
      chatRoomId: String(snap.chatRoomId || ''),
      roomType: String(snap.roomType || ''),
      role: isHost ? 'host' : 'guest',
      createdAt: Date.now(),
    };
    this.multiSnapshot = snap;
    this.members = Array.isArray(snap.onlineUserInfos) ? snap.onlineUserInfos : [];
    this._enter('joined');
    if (selfId) this._selfUserId = String(selfId);
    return this._roomInfo();
  }

  async leave() {
    const room = this.room;
    const kind = room ? (room.kind === 'multi' ? 'multi' : 'friend') : '';
    this._stopTimers();
    this._resetPollGate();   // 正在等待的旧轮询回来后会按房间身份判定 stale，不再动状态
    this.room = null;
    this.state = 'idle';
    this.members = [];
    this.remote = null;
    this.lastSeq = 0;
    this.lastLocal = null;
    this.lastError = '';
    this.lastHeartbeatError = '';
    this.failures = 0;
    this.hbFailures = 0;
    this.lastProgressAt = 0;
    this._pollCount = 0;
    this._lastAppliedSig = '';
    this._initialListDone = false;
    this._initialListAttempted = false;
    this._initialListAt = 0;
    this._initialListError = '';
    this._initialListInFlight = null;
    this.lastPushAt = 0;
    this.lastPushSongId = '';
    this._followFail = null;
    this._clearMatch();
    this.roomPlaylist = null;
    this._lastRoomListSig = '';
    this._listInFlight = null;
    this._knownPeerIds = new Set();
    this._shuffleCache = null;
    if (this._pushSoonTimer) { clearTimeout(this._pushSoonTimer); this._pushSoonTimer = null; }
    this._selfUserId = '';    // 账号可能即将切换：旧的本人 uid 缓存作废
    this._hbSkipLogged = false;
    this.multiSnapshot = null;
    this._multiHbSec = 0;
    this._multiPolling = false;
    this.chatMessages = [];
    this._lastChatSendAt = 0;
    this._clearPersisted();
    this._closeIm();
    this._emitState();
    if (!room) return { ok: true, ended: false };
    let warning = '';
    if (kind === 'multi') {
      try {
        await this._multi().exit({ roomId: room.roomId, exitType: 'NORMAL_END' });
      } catch (e) {
        // 房间已失效 / 已不在房间：本机已退出，不算失败；其余告警
        if (!e || (e.code !== 'ELT_EXPIRED' && e.code !== 'ELT_NO_ROOM')) warning = (e && e.message) || String(e);
      }
    } else {
      try {
        const body = await this.deps.netease.call('listentogether_end', { roomId: room.roomId });
        if (!body || body.code !== 200) warning = `结束房间返回 code=${body && body.code}`;
      } catch (e) {
        warning = e.message;
      }
    }
    if (warning) this.log.warn(`结束一起听房间失败（本机已退出）：${warning}`);
    this.log.info('已退出一起听房间');
    return { ok: true, ended: true, roomId: room.roomId, kind, ...(warning ? { warning } : {}) };
  }

  /** 用 listentogether_status 的返回刷新成员 / chatRoomId / creatorId；有变化时落盘并广播 state */
  _applyNeteaseStatus(body) {
    const d = (body && body.data) || {};
    const info = d.roomInfo || null;
    let changed = false;
    const applyUsers = (users) => {
      if (!users.length) return;
      if (JSON.stringify(users) !== JSON.stringify(this.members)) {
        this.members = users;
        changed = true;
      }
      // 新成员加入（房主）：补推当前播放，让对方跟上当前歌曲与位置（官方端「房主检测到好友加入发同曲 GOTO」）
      this._noteMembersJoined(users);
    };
    if (info && this.room) {
      applyUsers(this._normalizeMembers(info.roomUsers || info.users));
      if (info.chatRoomId && String(info.chatRoomId) !== String(this.room.chatRoomId || '')) {
        this.room.chatRoomId = String(info.chatRoomId);
        changed = true;
      }
      if (info.creatorId && String(info.creatorId) !== String(this.room.creatorId || '')) {
        this.room.creatorId = String(info.creatorId);
        changed = true;
      }
    } else {
      applyUsers(this._normalizeMembers(d.roomUsers || d.users));
    }
    if (changed) {
      this._savePersisted();
      this._emitState();
    }
    return changed;
  }

  /** 本地状态 + 网易侧 status 快照（best-effort，查不到不影响本机状态；多人房走 /multi/match/status/get） */
  async status() {
    const enabled = this._cfg().enabled === true;
    const room = this.room;
    if (room && this.state !== 'expired') {
      if (enabled) this._ensureTimers();
      else this._stopTimers();   // 运行期关掉 enabled：保留房间态但不再产生网络请求
    }
    let netease = null;
    if (room && this.state !== 'expired' && enabled && this._roomKind() === 'multi') {
      try {
        const res = await this._multi().status();
        if (!this._isCurrentRoom(room)) return { ...this.snapshot(), netease };
        netease = { code: 200, inRoom: !!res.active, status: res.status || '' };
        if (!res.active || !res.snapshot) {
          this._expire('服务端显示已不在多人房里', { room });
        } else {
          this.lastPollAt = Date.now();
          this._applyMultiSnapshot(res.snapshot);
        }
      } catch (e) {
        netease = { error: e.message, ...(e.code ? { code: e.code } : {}) };
        if (!this._isCurrentRoom(room)) return { ...this.snapshot(), netease };
        if (e.code === 'ELT_EXPIRED') this._expire('多人房已失效', { room });
        else if (e.code === 'ELT_LOGIN') this._expire('需要登录（Cookie 失效）', { room });
      }
      return { ...this.snapshot(), netease };
    }
    if (room && this.state !== 'expired' && enabled) {
      try {
        const body = await this.deps.netease.call('listentogether_status', {});
        // 等待期间已退房 / 换房：旧状态的查询结果作废，不能作用到新房间
        if (!this._isCurrentRoom(room)) return { ...this.snapshot(), netease };
        const d = (body && body.data) || {};
        netease = { code: body && body.code, inRoom: !!d.inRoom };
        if (body && body.code === 200 && d.inRoom === false) this._expire('服务端显示已不在房间里', { room });
        else this._applyNeteaseStatus(body);
      } catch (e) {
        netease = { error: e.message };
      }
    }
    return { ...this.snapshot(), netease };
  }

  _enter(state) {
    this.state = state;
    this.lastSeq = 0;
    this.failures = 0;
    this.hbFailures = 0;
    this.lastError = '';
    this.lastHeartbeatError = '';
    this.remote = null;
    this._pollCount = 0;
    this._lastAppliedSig = '';
    this._selfUserId = '';    // 账号可能已切换：旧的本人 uid 缓存作废（create 会在 _enter 后回填本次的 uid）
    this._hbSkipLogged = false;
    this.lastProgressAt = 0;
    this._initialListDone = false;
    this._initialListAttempted = false;
    this._initialListAt = 0;
    this._initialListError = '';
    this._initialListInFlight = null;
    this.lastPushAt = 0;         // 最近一次手动推送当前播放的时间
    this.lastPushSongId = '';    // 最近一次手动推送的网易云歌曲 id
    this.roomPlaylist = null;
    this._lastRoomListSig = '';
    this._listInFlight = null;
    this._knownPeerIds = new Set();
    this._shuffleCache = null;
    if (this._pushSoonTimer) { clearTimeout(this._pushSoonTimer); this._pushSoonTimer = null; }
    this._resetPollGate();
    this._syncLastLocal();
    this._syncQueueBaseline();
    this._reportInitialList('entry').catch((e) => this.log.warn(`进房上报初始播放列表失败：${e.message}`));
    this._savePersisted();
    this._ensureTimers();
    this._resetProgressTimer();   // 进房（含换房）：PROGRESS 计时从 0 开始（多人房内部会直接跳过）
    this._heartbeatSoon();
    this._startImForRoom();   // 双人房 / 多人房都建立聊天桥（IM 长连接，不可用时降级 HTTP + 历史轮询）
    this.log.info(`一起听房间已就绪（${this._roomKind() === 'multi' ? '多人房 · ' : ''}${state === 'hosting' ? '房主' : '已加入'}）：${this.room.roomId}`);
    this._emitState();
  }

  // ---------- 房间身份校验（异步续跑用） ----------
  /** 等待期间 this.room 是否仍是同一个 room 对象且房间仍有效（未 leave / 未换房 / 未过期） */
  _isCurrentRoom(room) {
    return !!room && this.room === room
      && String(this.room.roomId || '') === String(room.roomId || '')
      && this.state !== 'idle' && this.state !== 'expired';
  }

  /** this.room 是否仍是同一个 room 对象（_expire 的身份守卫：只允许作用于同一房间） */
  _isSameRoom(room) {
    return !!room && this.room === room
      && String(this.room.roomId || '') === String(room.roomId || '');
  }

  /** 重置轮询闸门：leave / _enter 换房时让旧轮询的 finally 不再清掉新一轮的 _polling */
  _resetPollGate() {
    this._pollGen = (this._pollGen || 0) + 1;
    this._polling = false;
  }

  // ---------- 心跳 ----------
  async heartbeat() {
    if (!this.room || this.state === 'expired') return { ok: false, error: '还没有加入一起听房间' };
    if (this._cfg().enabled !== true) {
      return { ok: false, disabled: true, error: '一起听已在设置里关闭（listenTogether.enabled）' };
    }
    const room = this.room;
    if (this._roomKind() === 'multi') return this._multiHeartbeat(room);
    const local = this._localSnapshot();
    if (!local.songId) {
      // B1：上游 heartbeat 要求 songId 非空（空串会返回 code=400 参数错误），连续 3 次 400 会把
      // 实际仍有效的房间误判失效。本机没有网易云歌曲（停播 / 汽水 / B 站）时跳过心跳、不计失败；
      // 恢复播放或切歌后由 _heartbeatSoon() 补发。只记一次 debug 日志。
      if (!this._hbSkipLogged) {
        this._hbSkipLogged = true;
        if (typeof this.log.debug === 'function') {
          this.log.debug('当前没有网易云歌曲在播：跳过心跳（上游要求 songId 非空；恢复播放后会补发）');
        }
      }
      return { ok: true, skipped: true, reason: 'no-song' };
    }
    this._hbSkipLogged = false;
    const body = await this.deps.netease.call('listentogether_heatbeat', {
      roomId: room.roomId,
      songId: local.songId,
      playStatus: local.playing ? 'PLAY' : 'PAUSE',
      progress: local.positionMs,
    });
    // 等待期间已退房 / 换房：旧心跳的成功/失败都不作用到新房间
    if (!this._isCurrentRoom(room)) return { ok: false, skipped: true, reason: 'stale' };
    if (!body || body.code !== 200) throw this._apiError('心跳失败', body);
    this.lastHeartbeatAt = Date.now();
    this.hbFailures = 0;
    this.lastHeartbeatError = '';   // 心跳恢复正常才清掉上次心跳失败信息（轮询成功不会清它）
    return { ok: true, at: this.lastHeartbeatAt };
  }

  /**
   * 多人房心跳（POST /multi/match/heartbeat {roomId}）：
   *  - 房间失效 488 → 直接收敛 expired；登录失效 301/302 → expired；其它错误抛出，由 _onHeartbeatFail 计数收敛；
   *  - 响应里的 heartBeatDuration（秒）决定下一次心跳间隔（夹到 5~120 秒）。
   */
  async _multiHeartbeat(room) {
    let res;
    try {
      res = await this._multi().heartbeat(room.roomId);
    } catch (e) {
      if (!this._isCurrentRoom(room)) return { ok: false, skipped: true, reason: 'stale' };
      if (e && e.code === 'ELT_EXPIRED') {
        this._expire('多人房已失效', { room });
        return { ok: false, expired: true, error: this.lastError };
      }
      if (e && e.code === 'ELT_LOGIN') {
        this._expire('需要登录（Cookie 失效）', { room });
        return { ok: false, expired: true, error: this.lastError };
      }
      throw e;
    }
    if (!this._isCurrentRoom(room)) return { ok: false, skipped: true, reason: 'stale' };
    if (res.snapshot) this._applyMultiSnapshot(res.snapshot);
    const sec = Number(res.heartBeatDuration) || 0;
    if (sec > 0) {
      const clamped = Math.max(MULTI_HB_MIN_SEC, Math.min(MULTI_HB_MAX_SEC, Math.round(sec)));
      const changed = clamped !== this._multiHbSec;
      this._multiHbSec = clamped;
      if (changed && this._multiHbTimer && this.room === room) this._scheduleMultiHb(room, clamped);
    }
    this.lastHeartbeatAt = Date.now();
    this.hbFailures = 0;
    this.lastHeartbeatError = '';
    return { ok: true, at: this.lastHeartbeatAt, heartBeatDuration: this._multiHbSec || 0 };
  }

  /** 一次心跳失败：连续 N 次收敛为 expired（与轮询失败上限分开计数） */
  _onHeartbeatFail(e, room) {
    const msg = (e && e.message) || String(e || '未知错误');
    if (room && !this._isSameRoom(room)) return;   // 旧房间的心跳失败不要算到新房间头上
    if (this.state === 'expired' || !this.room) return;
    if (this._cfg().enabled !== true) { this._stopTimers(); return; }
    this.hbFailures += 1;
    this.lastError = msg;
    this.lastHeartbeatError = msg;   // 独立字段：轮询成功清 lastError 时不会抹掉心跳失败痕迹
    this.log.warn(`一起听心跳失败（${this.hbFailures}/${MAX_HB_FAILURES}）：${msg}`);
    if (this.hbFailures >= MAX_HB_FAILURES) this._expire('连续心跳失败，房间可能已失效', room ? { room } : {});
  }

  /** 换歌时补一次心跳（社区约定），1s 内合并 */
  _heartbeatSoon() {
    if (!this.room || this.state === 'expired' || this._cfg().enabled !== true || this._hbDebounce) return;
    const room = this.room;
    this._hbDebounce = setTimeout(() => {
      this._hbDebounce = null;
      if (this.room !== room || !this.room || this.state === 'expired' || this._cfg().enabled !== true) return;
      this.heartbeat().catch((e) => this._onHeartbeatFail(e, room));
    }, 1000);
    if (this._hbDebounce.unref) this._hbDebounce.unref();
  }

  // ---------- 定时器 ----------
  _ensureTimers() {
    if (!this.room || this.state === 'expired' || this._cfg().enabled !== true) return;
    const room = this.room;
    if ((room.kind === 'multi')) {
      this._ensureMultiTimers(room);
      return;
    }
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (this.room !== room) return;
        if (this._cfg().enabled !== true) { this._stopTimers(); return; }
        this._poll().catch(() => {});
      }, this._pollMs());
      if (this.pollTimer.unref) this.pollTimer.unref();
    }
    if (!this.hbTimer) {
      this.hbTimer = setInterval(() => {
        if (this.room !== room) return;
        if (this._cfg().enabled !== true) { this._stopTimers(); return; }
        this.heartbeat().catch((e) => this._onHeartbeatFail(e, room));
      }, this._hbMs());
      if (this.hbTimer.unref) this.hbTimer.unref();
    }
    this._ensureProgressTimer();
  }

  /** 多人房定时器：状态轮询（pollMs）+ 按 heartBeatDuration 动态排期的心跳 */
  _ensureMultiTimers(room) {
    if (!this.multiTimer) {
      this.multiTimer = setInterval(() => {
        if (this.room !== room) return;
        if (this._cfg().enabled !== true) { this._stopTimers(); return; }
        this._multiPoll().catch(() => {});
      }, this._pollMs());
      if (this.multiTimer.unref) this.multiTimer.unref();
    }
    if (!this._multiHbTimer) {
      const sec = this._multiHbSec > 0 ? this._multiHbSec : Math.max(MULTI_HB_MIN_SEC, Math.min(MULTI_HB_MAX_SEC, Math.round(this._hbMs() / 1000)));
      this._scheduleMultiHb(room, sec);
    }
  }

  /** 排下一次多人房心跳（单次 setTimeout 链：心跳返回新的 heartBeatDuration 时会重排） */
  _scheduleMultiHb(room, sec) {
    if (this._multiHbTimer) { clearTimeout(this._multiHbTimer); this._multiHbTimer = null; }
    if (!room || this.room !== room || this.state === 'expired') return;
    const ms = Math.max(MULTI_HB_MIN_SEC, Math.min(MULTI_HB_MAX_SEC, Math.round(Number(sec) || MULTI_HB_DEFAULT_SEC))) * 1000;
    this._multiHbTimer = setTimeout(() => {
      this._multiHbTimer = null;
      if (this.room !== room) return;
      if (this._cfg().enabled !== true) { this._stopTimers(); return; }
      this.heartbeat()
        .catch((e) => this._onHeartbeatFail(e, room))
        .then(() => {
          if (this.room !== room || this.state === 'expired' || this._cfg().enabled !== true) return;
          if (this._multiHbTimer) return;   // 心跳返回新间隔时已重排
          this._scheduleMultiHb(room, this._multiHbSec > 0 ? this._multiHbSec : Math.max(MULTI_HB_MIN_SEC, Math.min(MULTI_HB_MAX_SEC, Math.round(this._hbMs() / 1000))));
        });
    }, ms);
    if (this._multiHbTimer.unref) this._multiHbTimer.unref();
  }

  _stopTimers() {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; }
    if (this.multiTimer) { clearInterval(this.multiTimer); this.multiTimer = null; }
    if (this._multiHbTimer) { clearTimeout(this._multiHbTimer); this._multiHbTimer = null; }
    if (this._hbDebounce) { clearTimeout(this._hbDebounce); this._hbDebounce = null; }
    if (this._pushSoonTimer) { clearTimeout(this._pushSoonTimer); this._pushSoonTimer = null; }
    this._clearProgressTimer();
  }

  // ---------- PROGRESS 周期上报（本机播放中定时告诉房间「我还在放、放到哪了」） ----------
  /** 停止 PROGRESS 计时并作废在途 tick 的续排（不改变 failures/hbFailures） */
  _clearProgressTimer() {
    if (this.progressTimer) { clearTimeout(this.progressTimer); this.progressTimer = null; }
    this._progressGen = (this._progressGen || 0) + 1;
  }

  /** 排下一次 PROGRESS tick；代际或房间已变化时放弃 */
  _scheduleProgress(room, gen, delay) {
    if (this._progressGen !== gen || this.room !== room) return;
    if (this.progressTimer) { clearTimeout(this.progressTimer); this.progressTimer = null; }
    const ms = Math.max(1, Math.round(Number(delay) || 0));
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      if (this._progressGen !== gen || this.room !== room) return;
      this._progressTick(room, gen).catch(() => {});
    }, ms);
    if (this.progressTimer.unref) this.progressTimer.unref();
  }

  /** 重置 PROGRESS 计时：清掉旧表，条件允许时从 0 重新计时（切歌/续播/SEEK/跟随结束/_enter） */
  _resetProgressTimer() {
    this._clearProgressTimer();
    if (!this.room || this.state === 'idle' || this.state === 'expired') return;
    if (this._roomKind() === 'multi') return;   // 多人房没有 PROGRESS 上报（用 /multi/match/song/operate）
    const cfg = this._cfg();
    if (cfg.enabled !== true || cfg.autoReport === false) return;
    const ms = this._progressMs();
    if (!ms) return;
    this._scheduleProgress(this.room, this._progressGen, ms);
  }

  /** 已有 PROGRESS 计时则不动；没有且条件允许（正在播放网易云歌曲）则启动（_ensureTimers 用） */
  _ensureProgressTimer() {
    if (this.progressTimer) return;
    if (!this.room || this.state === 'idle' || this.state === 'expired') return;
    if (this._roomKind() === 'multi') return;
    const cfg = this._cfg();
    if (cfg.enabled !== true || cfg.autoReport === false) return;
    const ms = this._progressMs();
    if (!ms) return;
    const local = this._localSnapshot();
    if (!local.playing || !local.songId) return;
    this._scheduleProgress(this.room, this._progressGen, ms);
  }

  /**
   * 一次 PROGRESS tick：
   *  - 条件：enabled && 在房 && autoReport && 本机在播网易云歌曲 && 不在跟随窗口（suppressUntil）；
   *  - 失败只记 warn（_reportPlay quiet），不累加 failures / hbFailures，不把房间判失效；
   *  - 暂停 / 非网易云歌曲：停表，等切歌/续播事件触发 _resetProgressTimer 重新计时；
   *  - 跟随窗口内：把下一次推迟到窗口结束（不重置节奏）。
   */
  async _progressTick(room, gen) {
    if (this._progressGen !== gen || this.room !== room || !this.room) return;
    if (this.state === 'idle' || this.state === 'expired') return;
    const cfg = this._cfg();
    if (cfg.enabled !== true || cfg.autoReport === false) { this._clearProgressTimer(); return; }
    const ms = this._progressMs();
    if (!ms) { this._clearProgressTimer(); return; }
    const now = Date.now();
    if (now < this.suppressUntil) {
      this._scheduleProgress(room, gen, Math.min(ms, Math.max(1, this.suppressUntil - now)));
      return;
    }
    const local = this._localSnapshot();
    if (!local.playing || !local.songId) { this._clearProgressTimer(); return; }
    let r = null;
    try {
      r = await this._reportPlay('PROGRESS', {
        targetSongId: local.songId,
        progress: local.positionMs,
        playStatus: 'PLAY',
      }, { quiet: true });
    } catch (e) {
      this.log.warn(`周期上报 PROGRESS 失败：${(e && e.message) || e}`);
    }
    if (this._progressGen !== gen || this.room !== room) return;
    if (r && r.ok) this.lastProgressAt = Date.now();
    this._scheduleProgress(room, gen, this._progressMs() || ms);
  }

  /** 进程退出 / 测试用：停掉定时器并摘掉 preview / queue 监听 */
  dispose() {
    this._stopTimers();
    this._clearMatch();
    this._closeIm();
    if (this._queueDebounce) { clearTimeout(this._queueDebounce); this._queueDebounce = null; }
    this._pendingQueueSnap = null;
    const waiters = this._queueWaiters;
    this._queueWaiters = [];
    for (const w of waiters) { try { w({ ok: false, skipped: true, reason: 'disposed' }); } catch (e) { /* 忽略 */ } }
    if (this.deps.preview && typeof this.deps.preview.off === 'function') {
      this.deps.preview.off('state', this._onPreviewState);
    }
    this._detachQueue();
    this.removeAllListeners();
  }

  /**
   * 房间失效：停定时器、清本地房间残留、清落盘文件（失效态绝不落盘，否则重启会被「复活」）。
   * opts.room：异步路径（恢复校验 / 轮询 / 成员刷新 / 心跳）必须传入发起时的 room 对象；
   *            等待期间已退房或换了新房间时直接忽略（返回 false），避免旧房间的失败误杀新房间。
   */
  _expire(reason, opts = {}) {
    if (opts.room && !this._isSameRoom(opts.room)) return false;
    this._stopTimers();
    if (this.state !== 'expired') {
      const prevRoomId = this.room ? this.room.roomId : '';
      this.state = 'expired';
      this.lastError = reason;
      // 失效态一律清掉本地房间残留（A6）：snapshot 不再暴露旧 roomId / inviteLink / members，
      // create() 也不会再对已失效的旧房间补发 end。
      this.room = null;
      this.members = [];
      this.remote = null;
      this.multiSnapshot = null;
      this._multiHbSec = 0;
      this.chatMessages = [];
      this._selfUserId = '';
      this._initialListDone = false;
      this._initialListAttempted = false;
      this._initialListAt = 0;
      this._initialListError = '';
      this._initialListInFlight = null;
      this.lastPushAt = 0;
      this.lastPushSongId = '';
      this.lastPrecacheAt = 0;
      this.lastPrecache = null;
      this._followFail = null;
      this._clearMatch();
      this.roomPlaylist = null;
      this._lastRoomListSig = '';
      this._listInFlight = null;
      this._knownPeerIds = new Set();
      this._shuffleCache = null;
      this._hbSkipLogged = false;
      this.log.warn(`一起听房间失效${prevRoomId ? `（${prevRoomId}）` : ''}：${reason}`);
      this._clearPersisted();
      this._closeIm();
      this._emitState();
    } else {
      this._clearPersisted();
      this._closeIm();
    }
    return true;
  }

  /**
   * 启动恢复（app.js 装配后调用）：
   * 落盘房间未失效时先 room/check 校验 → 有效则立刻补一次心跳并启动轮询/心跳定时器；
   * 无效（joinable=false / 301）则转 expired 并清理落盘与本地残留；enabled=false 时不发任何网络请求。
   * 每次 await 之后都校验房间身份（room 引用 / roomId / state）：等待期间用户已 leave / create(force) / join
   * 换房时旧结果直接作废（stale），不会误杀新房间。
   */
  async resumePersisted() {
    if (!this.room || this.state === 'idle' || this.state === 'expired') {
      return { ok: false, skipped: true, reason: 'no-room' };
    }
    const room = this.room;
    const roomId = room.roomId;
    this._syncLastLocal();
    this._syncQueueBaseline();
    if (this._cfg().enabled !== true) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    if (room.kind === 'multi') return this._resumeMulti(room);
    const stale = () => ({ ok: false, skipped: true, reason: 'stale' });
    try {
      const chk = await this.deps.netease.call('listentogether_room_check', { roomId });
      if (!this._isCurrentRoom(room)) return stale();
      const d = (chk && chk.data) || {};
      if (chk && chk.code === 301) {
        this._expire('需要登录（Cookie 失效）', { room });
        return { ok: false, expired: true, error: this.lastError };
      }
      if (chk && chk.code === 200 && (d.joinable === false || String(d.status || '').toUpperCase() === 'EXPIRED')) {
        this._expire(d.copywriting || '一起听房间已失效', { room });
        return { ok: false, expired: true, error: this.lastError };
      }
    } catch (e) {
      if (!this._isCurrentRoom(room)) return stale();
      // 查询本身失败（网络抖动）不直接判失效：按有效处理，让后续心跳/轮询连续失败再收敛
      this.log.warn(`恢复一起听房间校验失败（先按有效处理）：${e.message}`);
    }
    if (!this._isCurrentRoom(room)) return stale();
    // 校验通过（或网络抖动）：立刻补一次心跳（失败计入连续心跳失败次数；本机没有网易云歌曲时跳过不发请求），再启动定时器
    let hb = null;
    try {
      hb = await this.heartbeat();
      if (!this._isCurrentRoom(room)) return stale();
    } catch (e) {
      // 先看是否因本次失败转 expired（_expire 会清掉 room，此后 _isCurrentRoom 恒为 false）
      if (this._isSameRoom(room)) this._onHeartbeatFail(e, room);
      if (this.state === 'expired') return { ok: false, expired: true, error: this.lastError };
      if (!this._isCurrentRoom(room)) return stale();
    }
    if (hb && hb.disabled) return { ok: false, skipped: true, reason: 'disabled' };
    this._ensureTimers();
    this._startImForRoom();   // 与 _enter / _resumeMulti 对齐：恢复双人房后同样建立聊天桥（_target 在 connect 首次 await 前同步就绪，未连上也可走 HTTP 兜底）
    this._reportInitialList('resume').catch((e) => this.log.warn(`恢复房间后补报初始列表失败：${e.message}`));
    this.emit('state', this.snapshot());
    return {
      ok: true, restored: true, roomId: room.roomId,
      ...(hb && hb.skipped ? { heartbeatSkipped: true, heartbeatSkipReason: hb.reason } : {}),
    };
  }

  /**
   * 多人房启动恢复：/multi/match/status/get 校验 → 有效则刷快照 + 立刻补一次心跳 + 启动轮询/心跳定时器 + 连聊天桥；
   * 服务端已无房间 / 488 → expired；301/302 → expired（需要登录）；网络抖动按有效处理，让后续心跳/轮询连续失败再收敛。
   */
  async _resumeMulti(room) {
    if (this._cfg().multi === false) return { ok: false, skipped: true, reason: 'multi-disabled' };
    const stale = () => ({ ok: false, skipped: true, reason: 'stale' });
    let res;
    try {
      res = await this._multi().status();
    } catch (e) {
      if (!this._isCurrentRoom(room)) return stale();
      if (e && e.code === 'ELT_EXPIRED') {
        this._expire('多人房已失效', { room });
        return { ok: false, expired: true, error: this.lastError };
      }
      if (e && e.code === 'ELT_LOGIN') {
        this._expire('需要登录（Cookie 失效）', { room });
        return { ok: false, expired: true, error: this.lastError };
      }
      this.log.warn(`恢复多人房状态校验失败（先按有效处理）：${(e && e.message) || e}`);
      if (!this._isCurrentRoom(room)) return stale();
      this._ensureTimers();
      this._startImForRoom();
      this._emitState();
      return { ok: true, restored: true, roomId: room.roomId };
    }
    if (!this._isCurrentRoom(room)) return stale();
    if (!res.active || !res.snapshot || String(res.snapshot.roomId) !== String(room.roomId)) {
      this._expire('服务端显示已不在多人房里', { room });
      return { ok: false, expired: true, error: this.lastError };
    }
    this.lastPollAt = Date.now();
    this._applyMultiSnapshot(res.snapshot);
    let hb = null;
    try {
      hb = await this.heartbeat();
      if (!this._isCurrentRoom(room)) return stale();
    } catch (e) {
      if (this._isSameRoom(room)) this._onHeartbeatFail(e, room);
      if (this.state === 'expired') return { ok: false, expired: true, error: this.lastError };
      if (!this._isCurrentRoom(room)) return stale();
    }
    if (hb && hb.disabled) return { ok: false, skipped: true, reason: 'disabled' };
    this._ensureTimers();
    this._startImForRoom();
    this._emitState();
    return {
      ok: true, restored: true, roomId: room.roomId,
      ...(hb && hb.heartBeatDuration ? { heartBeatDuration: hb.heartBeatDuration } : {}),
    };
  }

  // ---------- 轮询跟随 ----------
  async _poll() {
    if (!this.room || this.state === 'expired' || this._polling) return false;
    if (this._cfg().enabled !== true) { this._stopTimers(); return false; }
    if (this._roomKind() === 'multi') return this._multiPoll();
    const room = this.room;
    const roomId = room.roomId;
    const gen = (this._pollGen = (this._pollGen || 0) + 1);
    this._polling = true;
    this._pollCount += 1;
    const stale = () => !this._isCurrentRoom(room);   // 等待期间已退房 / 换房：本次轮询结果作废
    try {
      const body = await this.deps.netease.call('listentogether_sync_playlist_get', { roomId });
      if (stale()) return false;
      if (!body) throw new Error('轮询无响应');
      if (body.code === 301) { this._expire('需要登录（Cookie 失效）', { room }); return false; }
      if (body.code !== 200) throw new Error(`轮询失败(code=${body.code})`);
      this.failures = 0;
      this.lastPollAt = Date.now();
      if (this.lastError && !/^需要登录/.test(this.lastError)) this.lastError = '';
      // 每 N 次轮询刷新一次成员列表 / chatRoomId（listentogether_status），有变化时 emit('state')
      if (this._pollCount % MEMBER_REFRESH_EVERY === 0) {
        await this._refreshRoomMembers(room);
        if (stale()) return false;
      }
      // 房间列表（含多方 version / playMode）：上报 REPLACE 时要带回其他成员的版本，并据此判断
      // 当前曲是否已在房间列表里（不在就先补列表再 GOTO）
      const pl = parseRoomPlaylist(body.data && body.data.playlist);
      if (pl) this._applyRoomPlaylist(pl);
      const cmd = extractPlayCommand(body.data);
      if (!cmd) return false;               // 单人房恒为 {}
      this._notePeerSeen(cmd);
      return await this._applyRemote(cmd);
    } catch (e) {
      if (stale()) return false;            // 旧房间的失败不要算到新房间头上（不计 failures / 不 expire）
      this.failures += 1;
      this.lastError = e.message;
      this.log.warn(`一起听轮询失败（${this.failures}/${MAX_FAILURES}）：${e.message}`);
      if (this.failures >= MAX_FAILURES) this._expire('连续轮询失败，房间可能已失效', { room });
      return false;
    } finally {
      if (this._pollGen === gen) this._polling = false;
    }
  }

  /** 轮询期间的成员刷新（best-effort；inRoom=false 视为房间失效）。room：发起本次刷新的房间对象 */
  async _refreshRoomMembers(room) {
    const expected = room || this.room;
    if (!expected || !this._isCurrentRoom(expected)) return false;
    try {
      const body = await this.deps.netease.call('listentogether_status', {});
      if (!this._isCurrentRoom(expected)) return false;   // 等待期间已换房：旧状态作废
      const d = (body && body.data) || {};
      if (body && body.code === 200 && d.inRoom === false) {
        this._expire('服务端显示已不在房间里', { room: expected });
        return false;
      }
      return this._applyNeteaseStatus(body);
    } catch (e) {
      this.log.warn(`刷新一起听成员失败（忽略）：${e.message}`);
      return false;
    }
  }

  // ---------- 多人房状态轮询 / 快照应用 / 队列 / 歌曲操作 ----------
  /** 一次多人房状态轮询（/multi/match/status/get）：刷新快照/成员，服务端无房间 → expired，连续失败 → expired */
  async _multiPoll() {
    if (!this.room || this.state === 'expired' || this._roomKind() !== 'multi' || this._multiPolling) return false;
    if (this._cfg().enabled !== true) { this._stopTimers(); return false; }
    const room = this.room;
    this._multiPolling = true;
    try {
      const res = await this._multi().status();
      if (!this._isCurrentRoom(room)) return false;
      this.lastPollAt = Date.now();
      if (!res.active || !res.snapshot) {
        this._expire('服务端显示已不在多人房里', { room });
        return false;
      }
      this.failures = 0;
      if (this.lastError && !/^需要登录/.test(this.lastError)) this.lastError = '';
      this._applyMultiSnapshot(res.snapshot);
      return true;
    } catch (e) {
      if (!this._isCurrentRoom(room)) return false;
      if (e && e.code === 'ELT_EXPIRED') { this._expire('多人房已失效', { room }); return false; }
      if (e && e.code === 'ELT_LOGIN') { this._expire('需要登录（Cookie 失效）', { room }); return false; }
      this.failures += 1;
      this.lastError = (e && e.message) || String(e);
      this.log.warn(`多人房状态轮询失败（${this.failures}/${MAX_FAILURES}）：${this.lastError}`);
      if (this.failures >= MAX_FAILURES) this._expire('连续轮询失败，多人房可能已失效', { room });
      return false;
    } finally {
      this._multiPolling = false;
    }
  }

  /** 把归一化多人房快照应用到当前房间（成员 / chatRoomId / 队列信息），有变化时落盘并广播 state；始终广播 multi-state */
  _applyMultiSnapshot(snap) {
    if (!snap || !this.room || this._roomKind() !== 'multi') return false;
    if (snap.roomId && String(snap.roomId) !== String(this.room.roomId)) return false;
    let changed = false;
    this.multiSnapshot = snap;
    if (snap.chatRoomId && String(snap.chatRoomId) !== String(this.room.chatRoomId || '')) {
      this.room.chatRoomId = String(snap.chatRoomId);
      changed = true;
    }
    if (snap.roomType && !this.room.roomType) {
      this.room.roomType = snap.roomType;
      changed = true;
    }
    const members = Array.isArray(snap.onlineUserInfos) ? snap.onlineUserInfos : [];
    if (members.length && JSON.stringify(members) !== JSON.stringify(this.members)) {
      this.members = members;
      changed = true;
    }
    if (changed) {
      this._savePersisted();
      this._emitState();
    } else {
      this.emit('multi-state', this.multiView());
    }
    return changed;
  }

  /** 多人房视图（SSE multi-state / lt.multi.status 共用；全部非敏感字段） */
  multiView() {
    const r = this.room;
    if (!r || r.kind !== 'multi') return null;
    const snap = this.multiSnapshot || {};
    return {
      kind: 'multi',
      status: this.state,
      active: this.state !== 'expired',
      roomId: r.roomId,
      chatRoomId: r.chatRoomId || snap.chatRoomId || '',
      roomType: r.roomType || snap.roomType || '',
      inviterId: r.inviterId || '',
      creatorId: r.creatorId || '',
      role: r.role || '',
      onlineNums: snap.onlineNums != null ? snap.onlineNums : this.members.length,
      members: this.members,
      currentSongBizId: snap.currentSongBizId || '',
      nextSongBizId: snap.nextSongBizId || '',
      current: snap.playingSong || null,
      nextSongs: Array.isArray(snap.nextSongs) ? snap.nextSongs : [],
      waitSongCount: snap.waitSongCount != null ? snap.waitSongCount : 0,
      playingSongZanCnt: snap.playingSongZanCnt != null ? snap.playingSongZanCnt : 0,
      permission: snap.permission || null,
      heartBeatDuration: this._multiHbSec || 0,
      inviteLink: this.inviteLink(),
      lastError: this.lastError || '',
      at: Date.now(),
    };
  }

  /** lt.multi.status：刷新多人房状态并返回视图（服务端无房间 → 收敛 expired 并返回 active:false） */
  async multiStatus() {
    const off = this._disabledResult();
    if (off) return off;
    if (this._cfg().multi === false) return { ok: false, error: '多人房已在设置里关闭（listenTogether.multi）', code: 'ELT_MULTI_DISABLED' };
    if (!this.room || this._roomKind() !== 'multi' || this.state === 'expired') {
      return { ok: false, error: this.state === 'expired' ? (this.lastError || '多人房已失效') : '当前不在多人房里', code: this.state === 'expired' ? 'ELT_EXPIRED' : 'ELT_NO_ROOM' };
    }
    const room = this.room;
    try {
      const res = await this._multi().status();
      if (!this._isCurrentRoom(room)) {
        return { ok: true, data: { ...(this.multiView() || { kind: 'multi', active: false }), active: false, stale: true } };
      }
      if (!res.active || !res.snapshot) {
        this._expire('服务端显示已不在多人房里', { room });
        return { ok: true, data: { kind: 'multi', active: false, status: this.state, roomId: room.roomId, lastError: this.lastError } };
      }
      this.lastPollAt = Date.now();
      this._applyMultiSnapshot(res.snapshot);
      return { ok: true, data: { ...this.multiView(), upstreamStatus: res.status || '' } };
    } catch (e) {
      if (e && e.code === 'ELT_EXPIRED') {
        if (this._isRoomActive(room)) this._expire('多人房已失效', { room });
        return { ok: true, data: { kind: 'multi', active: false, status: this.state, roomId: room.roomId, lastError: this.lastError } };
      }
      if (e && e.code === 'ELT_LOGIN') {
        if (this._isSameRoom(room)) this._expire('需要登录（Cookie 失效）', { room });
        return { ok: false, error: this.lastError || e.message, code: 'ELT_LOGIN' };
      }
      return { ok: false, error: (e && e.message) || '查询多人房状态失败', code: (e && e.code) || 'ELT_API' };
    }
  }

  _isRoomActive(room) { return !!room && this.room === room && this.state !== 'expired'; }

  /**
   * lt.multi.queue：待播 / 已播队列视图。
   * waitList + playedList（请求体 { roomId, page: JSON({ size, cursor }) }，played 带 sort:2）：
   * 失败不抛错，降级用状态快照里的 roomPlaySongInfo（playingSong / nextSongs / waitSongCount）并在 warnings 里说明。
   */
  async multiQueue(opts = {}) {
    const off = this._disabledResult();
    if (off) return off;
    if (this._cfg().multi === false) return { ok: false, error: '多人房已在设置里关闭（listenTogether.multi）', code: 'ELT_MULTI_DISABLED' };
    if (!this.room || this._roomKind() !== 'multi' || this.state === 'expired') {
      return { ok: false, error: this.state === 'expired' ? (this.lastError || '多人房已失效') : '当前不在多人房里', code: this.state === 'expired' ? 'ELT_EXPIRED' : 'ELT_NO_ROOM' };
    }
    const room = this.room;
    const warnings = [];
    let wait = null;
    let played = null;
    const fatal = (e) => {
      if (e && e.code === 'ELT_EXPIRED') { if (this._isSameRoom(room)) this._expire('多人房已失效', { room }); return true; }
      if (e && e.code === 'ELT_LOGIN') { if (this._isSameRoom(room)) this._expire('需要登录（Cookie 失效）', { room }); return true; }
      return false;
    };
    try {
      wait = await this._multi().waitList({ roomId: room.roomId, cursor: opts.cursor || '' });
    } catch (e) {
      if (fatal(e)) return { ok: false, error: this.lastError || (e && e.message) || '多人房已失效', code: e.code };
      warnings.push(`待播列表读取失败（降级为房间快照）：${(e && e.message) || e}`);
    }
    if (!this._isCurrentRoom(room)) return { ok: false, error: '房间已变化', code: 'ELT_STALE' };
    try {
      played = await this._multi().playedList({ roomId: room.roomId, cursor: '' });
    } catch (e) {
      if (fatal(e)) return { ok: false, error: this.lastError || (e && e.message) || '多人房已失效', code: e.code };
      warnings.push(`已播列表读取失败（降级为房间快照）：${(e && e.message) || e}`);
    }
    if (!this._isCurrentRoom(room)) return { ok: false, error: '房间已变化', code: 'ELT_STALE' };
    const snap = this.multiSnapshot || {};
    const snapNext = Array.isArray(snap.nextSongs) ? snap.nextSongs : [];
    const waitItems = (wait && wait.items && wait.items.length) ? wait.items : snapNext;
    const playedItems = (played && played.items) || [];
    return {
      ok: true,
      data: {
        kind: 'multi',
        roomId: room.roomId,
        current: snap.playingSong || null,
        wait: waitItems,
        played: playedItems,
        waitSongCount: snap.waitSongCount != null ? snap.waitSongCount : waitItems.length,
        source: (wait && wait.items && wait.items.length) ? 'wait/song/list' : 'snapshot',
        ...(warnings.length ? { warnings } : {}),
        at: Date.now(),
      },
    };
  }

  /**
   * lt.multi.operate：1 推歌 / 2 置顶 / 3 点赞 / 4 切歌 / 5 红心 / 7 移除。
   * 推歌（1）缺省用本机当前网易云歌曲；成功后刷新快照并广播 multi-state。
   */
  async multiOperate(params = {}) {
    const off = this._disabledResult();
    if (off) return off;
    if (this._cfg().multi === false) return { ok: false, error: '多人房已在设置里关闭（listenTogether.multi）', code: 'ELT_MULTI_DISABLED' };
    if (!this.room || this._roomKind() !== 'multi' || this.state === 'expired') {
      return { ok: false, error: this.state === 'expired' ? (this.lastError || '多人房已失效') : '当前不在多人房里', code: this.state === 'expired' ? 'ELT_EXPIRED' : 'ELT_NO_ROOM' };
    }
    const room = this.room;
    const operate = Number(params.operate);
    if (![1, 2, 3, 4, 5, 7].includes(operate)) {
      return { ok: false, error: 'operate 只能是 1 推歌 / 2 置顶 / 3 点赞 / 4 切歌 / 5 红心 / 7 移除', code: 'EINVAL' };
    }
    let songId = params.songId != null && params.songId !== '' ? String(params.songId).trim() : '';
    let bizId = params.bizId != null && params.bizId !== '' ? String(params.bizId).trim() : '';
    if (operate === 1) {
      if (!songId) songId = this._localSnapshot().songId || '';
      if (!/^\d+$/.test(songId) || /^0+$/.test(songId)) {
        return { ok: false, error: '推歌需要一首网易云歌曲：先在列表里点一首试听，或显式传 songId（纯数字 id）', code: 'ELT_MULTI_NO_SONG' };
      }
      if (!bizId) bizId = '0';   // 加歌时 bizId 固定 '0'
    } else if (songId && !/^\d+$/.test(songId)) {
      return { ok: false, error: 'songId 不合法（应为纯数字网易云歌曲 id）', code: 'EINVAL' };
    }
    try {
      const res = await this._multi().songOperate({ roomId: room.roomId, operate, songId, bizId: bizId || '0' });
      if (!this._isCurrentRoom(room)) return { ok: false, error: '房间已变化', code: 'ELT_STALE' };
      if (res.snapshot) this._applyMultiSnapshot(res.snapshot);
      else this.emit('multi-state', this.multiView());
      return {
        ok: true,
        data: {
          operate, name: res.name, songId, bizId: bizId || '0',
          failedCode: res.failedCode == null ? null : res.failedCode,
          result: res.result === undefined ? null : res.result,
          at: Date.now(),
        },
      };
    } catch (e) {
      if (e && e.code === 'ELT_EXPIRED') {
        if (this._isSameRoom(room)) this._expire('多人房已失效', { room });
      } else if (e && e.code === 'ELT_LOGIN') {
        if (this._isSameRoom(room)) this._expire('需要登录（Cookie 失效）', { room });
      }
      return {
        ok: false,
        error: (e && e.message) || '歌曲操作失败',
        code: (e && e.code) || 'ELT_API',
        ...(e && e.failedCode !== undefined ? { failedCode: e.failedCode } : {}),
      };
    }
  }

  /** 本人 uid 候选（字符串）：_selfUserId 缓存优先；房主还可用 room.creatorId / inviterId；都没有则查一次 loginStatus */
  async _selfUid() {
    if (this._selfUserId) return String(this._selfUserId);
    const r = this.room;
    if (r && r.role === 'host') {
      const own = r.creatorId || r.inviterId;
      if (own) return String(own);
    }
    // 访客（joined）不能用 room.creatorId：那是房主（对方）的 uid，会误杀真实远端指令
    return this._selfId();
  }

  /** 跟随对方一条播放指令；返回是否真的驱动了本机播放器 */
  async _applyRemote(raw) {
    if (!this.room || this.state === 'expired') return false;
    const room = this.room;
    const cmd = raw || {};

    // B2 自回显过滤：上报列表（sync/list_command）后，服务端会在 sync/playlist/get 里持续下发
    // serverSeq:0、userId=上报者本人的合成 playCommand（PLAY displayList[0] progress:0）。
    // 它不是对方操作，跟随会劫持本机播放（切到队列首曲），必须丢弃并记 debug。
    const sender = cmd.userId != null ? String(cmd.userId).trim()
      : (cmd.sendUid != null ? String(cmd.sendUid).trim() : '');
    if (/^\d+$/.test(sender)) {
      const selfUid = await this._selfUid();
      if (!this._isCurrentRoom(room)) return false;   // 等待期间已换房：旧指令作废
      if (selfUid && sender === String(selfUid)) {
        if (typeof this.log.debug === 'function') {
          this.log.debug(`忽略服务端回显的本机指令（userId=${sender}，${cmd.commandType || ''}）`);
        }
        return false;
      }
    }

    const seq = Number(cmd.serverSeq) || 0;
    const rawType = String(cmd.commandType || '').toUpperCase();
    const commandType = REMOTE_ALIASES[rawType] || rawType;
    let targetSongId = String(cmd.targetSongId || cmd.songId || '');
    const playStatus = String(cmd.playStatus || (commandType === 'PAUSE' ? 'PAUSE' : 'PLAY')).toUpperCase();
    const rawProgress = Math.max(0, Number(cmd.progress) || 0);
    const sig = `${rawType}|${targetSongId}|${rawProgress}|${playStatus}`;

    if (seq) {
      if (seq <= this.lastSeq) return false;        // 旧指令直接丢
      this.lastSeq = seq;
      this._lastAppliedSig = sig;
      this._savePersisted();                        // lastSeq + 指纹及时落盘
    } else {
      // 上游偶尔不给 serverSeq（或为 0）：用「指令内容指纹」与上一条已应用指令比对去重
      // 指纹随房间落盘：重启恢复后不回放过期指纹指令（B2）
      if (sig === this._lastAppliedSig) return false;
      this._lastAppliedSig = sig;
      this._savePersisted();
    }

    const receivedAt = Date.now();
    const progress = Math.round(progressAt(
      { progress: cmd.progress, playStatus },
      receivedAt, receivedAt, this._cfg().compensateProgress !== false,
    ));
    this.remote = { commandType, songId: targetSongId, playStatus, progress, serverSeq: seq, at: receivedAt };

    // 只跟随可识别的远端指令（GOTO/PLAY/PAUSE/SEEK/PROGRESS + 官方切歌 NEXT/PREVIOUS）
    if (!REMOTE_TYPES.includes(commandType)) return false;
    const preview = this.deps.preview;
    if (!preview) return false;

    // NEXT / PREVIOUS：优先用指令里带的 targetSongId；没有就从房间列表 / 本机队列推算下一首 / 上一首
    if (commandType === 'NEXT' || commandType === 'PREVIOUS') {
      const resolved = this._resolveRemoteSwitchTarget(commandType, targetSongId, cmd.formerSongId || this._localSnapshot().songId);
      if (resolved) targetSongId = resolved;
      if (!/^\d+$/.test(targetSongId)) {
        this.log.warn(`房间指令 ${commandType} 找不到可切换的下一首 / 上一首，已忽略`);
        return false;
      }
    }
    if (!/^\d+$/.test(targetSongId)) {
      this.log.warn(`房间指令 ${commandType} 缺少可用的网易云歌曲 id，已忽略`);
      return false;
    }
    const cur = this._localSnapshot();
    const sameSong = cur.songId === targetSongId;

    // PROGRESS：对方周期上报的进度 / 播放态。不再完全忽略——只做「明显偏离」纠偏（同曲）：
    //   - 对方在播、本机暂停 → 先 seek 再续播（对方续播后只发了 PROGRESS 也能跟上，不再干等下一次 PLAY）
    //   - 对方暂停、本机在播 → 暂停
    //   - 两边都在播且进度差 > PROGRESS_DRIFT_MS → seek 对齐
    //   - 其余情况只记录，不跟着每 2s 抖进度条；不同曲的 PROGRESS 不切歌（切歌交给 GOTO/PLAY/NEXT）
    if (commandType === 'PROGRESS') {
      if (!sameSong) {
        // 之前跟随这首失败过（典型：非黑胶 VIP 曲官方只给试听片段、换源又临时失败）：
        // 同一条 GOTO 的 serverSeq 已消费不会重发，借对方周期 PROGRESS 退避重试，
        // 成功就接上，避免这首歌被永久「跳过」。
        const ff = this._followFail;
        if (playStatus === 'PLAY' && ff && ff.roomId === room.roomId && ff.songId === targetSongId
          && ff.attempts < FOLLOW_RETRY_MAX && receivedAt - ff.at >= FOLLOW_RETRY_MS) {
          this.suppressUntil = receivedAt + 60000;
          try {
            if (!(await this._playRemoteSong(targetSongId, progress, room))) return false;
            this._followFail = null;
            this.log.info(`跟随房间指令 PROGRESS（重试成功）：歌曲 ${targetSongId} @ ${Math.round(progress / 1000)}s`
              + `（第 ${ff.attempts + 1} 次，serverSeq=${seq || '-'}）`);
            return true;
          } catch (e) {
            if (!this._isCurrentRoom(room)) return false;
            ff.at = Date.now();
            ff.attempts += 1;
            this.lastError = e.message;
            this.log.warn(`跟随房间指令 PROGRESS 重试失败（第 ${ff.attempts} 次）：${e.message}`);
            return false;
          } finally {
            if (this._isCurrentRoom(room)) {
              this.suppressUntil = Date.now() + 1500;
              this._syncLastLocal();
              this._resetProgressTimer();
              this.emit('state', this.snapshot());
            }
          }
        }
        return false;
      }
      const wantResume = playStatus === 'PLAY' && !cur.playing;
      const wantPause = playStatus === 'PAUSE' && cur.playing;
      const wantSeek = playStatus === 'PLAY' && cur.playing && Math.abs(cur.positionMs - progress) > PROGRESS_DRIFT_MS;
      if (!wantResume && !wantPause && !wantSeek) return false;
      this.suppressUntil = receivedAt + 60000;
      try {
        if (wantPause) {
          await preview.pause({ from: 'listen' });
        } else {
          preview.seek(progress, { from: 'listen' });
          if (wantResume) await preview.resume({ from: 'listen' });
        }
        if (!this._isCurrentRoom(room)) return false;
        const what = wantPause ? '暂停' : (wantResume ? '续播' : '进度');
        this.log.info(`跟随房间指令 PROGRESS（纠偏${what}）：歌曲 ${targetSongId} @ ${Math.round(progress / 1000)}s`
          + `（${playStatus}，serverSeq=${seq || '-'}）`);
        return true;
      } catch (e) {
        if (!this._isCurrentRoom(room)) return false;
        this.lastError = e.message;
        this.log.warn(`跟随房间指令 PROGRESS 失败：${e.message}`);
        return false;
      } finally {
        if (this._isCurrentRoom(room)) {
          this.suppressUntil = Date.now() + 1500;
          this._syncLastLocal();
          this._resetProgressTimer();
          this.emit('state', this.snapshot());
        }
      }
    }

    // NEXT / PREVIOUS 从头播放目标曲
    const effProgress = (commandType === 'NEXT' || commandType === 'PREVIOUS') ? 0 : progress;

    // 跟随期间本机状态变化不要再报回房间（否则两边互相驱动）
    this.suppressUntil = receivedAt + 60000;
    try {
      if (commandType === 'PAUSE') {
        await preview.pause({ from: 'listen' });
      } else if (commandType === 'PLAY') {
        if (sameSong) {
          // 同曲 PLAY：先 seek 到补偿后的进度再续播（本机可能暂停在旧位置）
          preview.seek(effProgress, { from: 'listen' });
          await preview.resume({ from: 'listen' });
        } else if (!(await this._playRemoteSong(targetSongId, effProgress, room))) {
          return false;   // 等待期间已换房：旧指令作废
        }
      } else if (sameSong) {
        // GOTO / SEEK / NEXT / PREVIOUS 同一首：seek 到补偿后的进度；对方处于播放态而本机暂停时顺手续播
        preview.seek(effProgress, { from: 'listen' });
        if (playStatus === 'PLAY' && !cur.playing) await preview.resume({ from: 'listen' });
      } else if (!(await this._playRemoteSong(targetSongId, effProgress, room))) {
        return false;
      }
      if (!this._isCurrentRoom(room)) return false;
      this._followFail = null;   // 跟随成功：清掉失败重试记录
      this.log.info(`跟随房间指令 ${commandType}：歌曲 ${targetSongId} @ ${Math.round(effProgress / 1000)}s`
        + `（${playStatus}，serverSeq=${seq || '-'}）`);
      return true;
    } catch (e) {
      if (!this._isCurrentRoom(room)) return false;
      const prev = this._followFail;
      const attempts = (prev && prev.roomId === room.roomId && prev.songId === targetSongId ? prev.attempts : 0) + 1;
      this._followFail = { roomId: room.roomId, songId: targetSongId, at: Date.now(), attempts };
      this.lastError = e.message;
      this.log.warn(`跟随房间指令 ${commandType} 失败：${e.message}`
        + `（歌曲 ${targetSongId}，第 ${attempts} 次；对方后续 PROGRESS 会退避重试）`);
      return false;
    } finally {
      if (this._isCurrentRoom(room)) {
        this.suppressUntil = Date.now() + 1500;
        this._syncLastLocal();
        this._resetProgressTimer();   // 跟随结束：PROGRESS 计时重新开始（跟随窗口内不发）
        this.emit('state', this.snapshot());
      }
    }
  }

  /**
   * NEXT / PREVIOUS 的目标曲：指令自带数字 targetSongId 优先；否则在房间列表（displayList，
   * 空则退回本机队列）里按 fromSongId 找下一首 / 上一首（首尾环绕）。
   */
  _resolveRemoteSwitchTarget(commandType, targetSongId, fromSongId) {
    const given = String(targetSongId || '');
    if (/^\d+$/.test(given)) return given;
    const rp = this.roomPlaylist;
    const list = (rp && Array.isArray(rp.displayList) && rp.displayList.length)
      ? rp.displayList
      : this._queueIds(this._currentQueueSnap());
    if (!list.length) return '';
    const from = String(fromSongId || this._localSnapshot().songId || '');
    const at = list.indexOf(from);
    const n = list.length;
    if (commandType === 'PREVIOUS') {
      const i = at < 0 ? 0 : (at - 1 + n) % n;
      return String(list[i] || '');
    }
    const i = at < 0 ? 0 : (at + 1) % n;
    return String(list[i] || '');
  }

  async _playRemoteSong(id, positionMs, expectedRoom) {
    const key = String(id);
    let song = this._songCache.get(key);
    if (!song) {
      const list = await this.deps.netease.songDetail([key]);
      // 等待歌曲详情期间已退房 / 换房：旧指令不再驱动新房间的本机播放器
      if (expectedRoom && !this._isCurrentRoom(expectedRoom)) return false;
      song = list && list[0];
      if (!song) throw new Error(`歌曲 ${key} 查不到详情`);
      if (this._songCache.size > 50) this._songCache.clear();
      this._songCache.set(key, song);
    }
    await this.deps.preview.play(song, {
      positionMs: Math.max(0, Math.round(Number(positionMs) || 0)),
      origin: 'listen',
    });
    // 目标曲在本机队列里：把队列指针挪过去（不重新起播），之后 /next /prev 才接得顺
    try {
      const q = this._queue;
      if (q && typeof q.list === 'function' && typeof q.focus === 'function') {
        const items = q.list();
        const idx = items.findIndex((it) => it && it.song && String(it.song.id) === key);
        const snap = typeof q.snapshot === 'function' ? q.snapshot() : null;
        if (idx >= 0 && (!snap || snap.index !== idx)) q.focus(idx);
      }
    } catch (e) { /* 对齐队列指针失败不影响播放 */ }
    return true;
  }

  // ---------- 房间列表锚点 / 新成员补推 ----------
  /** 合并 sync/playlist/get 返回的房间列表；服务端明确 replace 或给出非空列表时才覆盖，避免空结果清掉已知列表 */
  _applyRoomPlaylist(pl) {
    if (!pl) return false;
    const cur = this.roomPlaylist || { displayList: [], randomList: [], playMode: '', versions: {} };
    const next = {
      displayList: cur.displayList.slice(),
      randomList: cur.randomList.slice(),
      playMode: cur.playMode || '',
      versions: { ...(cur.versions || {}) },
    };
    let changed = false;
    if (pl.versions && Object.keys(pl.versions).length) Object.assign(next.versions, pl.versions);
    if (Array.isArray(pl.displayList) && (pl.displayList.length || pl.replace)) {
      if (pl.displayList.join(',') !== next.displayList.join(',')) changed = true;
      next.displayList = pl.displayList.slice();
    }
    if (Array.isArray(pl.randomList) && (pl.randomList.length || pl.replace)) {
      if (pl.randomList.join(',') !== next.randomList.join(',')) changed = true;
      next.randomList = pl.randomList.slice();
    }
    if (pl.playMode && String(pl.playMode).toUpperCase() !== String(next.playMode).toUpperCase()) {
      next.playMode = pl.playMode;
      changed = true;
    }
    this.roomPlaylist = next;
    // 房间列表被对方改过：我们上次上报的指纹作废，下一次列表上报不再被「内容相同」跳过
    if (changed) this._lastRoomListSig = '';
    return changed;
  }

  /** 同步取本人 uid（房主可用 creatorId / inviterId 兜底；访客没有缓存时返回空） */
  _selfUidSync() {
    if (this._selfUserId) return String(this._selfUserId);
    const r = this.room;
    if (r && r.role === 'host') return String(r.creatorId || r.inviterId || '');
    return '';
  }

  /** 当前本机队列的播放模式（sequence / reverse / shuffle） */
  _queueMode() {
    const snap = this._currentQueueSnap();
    return String((snap && snap.mode) || 'sequence');
  }

  /**
   * 计算要上报给房间的列表方案：
   *  - 队列里的网易云 id（当前曲不在队列里时补到最前）；
   *  - 当前曲转到 displayList 首位并作为 anchorSongId / anchorPosition=0：
   *    官方端在 REPLACE 后会按锚点（或列表首项）定位当前曲，不锚定就会从列表里挑别的歌播；
   *  - shuffle 模式 randomList 首位同样是当前曲，其余沿用上次顺序（新歌追加洗牌），保持稳定；
   *  - playMode 映射为协议枚举（RANDOM / ORDER_LOOP）。
   */
  _roomListPlan(songId, snapshot) {
    const snap = snapshot || this._currentQueueSnap();
    const queueIds = this._queueIds(snap);
    const mode = String((snap && snap.mode) || 'sequence');
    const cur = String(songId != null && songId !== '' ? songId : (this._localSnapshot().songId || ''));
    let displayList = queueIds.slice();
    if (cur && displayList.includes(cur)) {
      const i = displayList.indexOf(cur);
      displayList = [...displayList.slice(i), ...displayList.slice(0, i)];   // 当前曲转到首位
    } else if (cur) {
      displayList.unshift(cur);
    }
    if (!displayList.length) return null;
    const anchorSongId = cur && displayList.includes(cur) ? cur : displayList[0];
    const anchorPosition = displayList.indexOf(anchorSongId);
    const playMode = wirePlayModeOf(mode);
    let randomList;
    if (playMode === 'RANDOM') {
      // 同一组 id 的随机顺序保持稳定（缓存）：并发 / 连续上报得到同一个 randomList，官方端不会每次重排后跳到别的歌
      const key = displayList.slice().sort().join(',');
      if (!this._shuffleCache || this._shuffleCache.key !== key) {
        const prev = (this.roomPlaylist && Array.isArray(this.roomPlaylist.randomList)) ? this.roomPlaylist.randomList : [];
        const kept = prev.filter((id) => displayList.includes(id));
        const missing = displayList.filter((id) => !kept.includes(id));
        this._shuffleCache = { key, order: [...kept, ...this._randomListFor(missing, 'shuffle')] };
      }
      const rest = this._shuffleCache.order.filter((id) => id !== anchorSongId);
      randomList = [anchorSongId, ...rest];
    } else {
      randomList = displayList.slice();
    }
    return { displayList, randomList, anchorSongId, anchorPosition, playMode, mode };
  }

  /** 当前曲是否还没进房间列表（或房间播放模式和本机队列不一致）：需要先补一次 REPLACE 再 GOTO */
  _roomListNeedsSync(songId) {
    const plan = this._roomListPlan(songId);
    if (!plan) return false;
    const rp = this.roomPlaylist;
    if (!rp) return true;
    if (!Array.isArray(rp.displayList) || !rp.displayList.includes(plan.anchorSongId)) return true;
    if (rp.playMode && String(rp.playMode).toUpperCase() !== String(plan.playMode).toUpperCase()) return true;
    return false;
  }

  /** 成员列表里出现新的其他成员（房主）：补推当前播放，让对方跟上当前歌曲与位置 */
  _noteMembersJoined(users) {
    if (!Array.isArray(users) || !users.length) return;
    if (!this.room || this.state === 'idle' || this.state === 'expired' || this._roomKind() === 'multi') return;
    const self = this._selfUidSync();
    for (const u of users) {
      const id = String((u && u.userId) || '');
      if (!/^\d+$/.test(id) || (self && id === self)) continue;
      if (this._knownPeerIds.has(id)) continue;
      this._knownPeerIds.add(id);
      if (this.room.role !== 'host' || !this._localSnapshot().songId) continue;
      this.log.info(`检测到房间新成员 ${id}，补推本机当前播放`);
      this._pushHostStateSoon('peer-join');
    }
  }

  /** 轮询到非本人指令：记下对方 uid；若对方只是报自己的进度（PROGRESS）而房主在播，补推一次把对方拉齐 */
  _notePeerSeen(cmd) {
    const sender = cmd && cmd.userId != null ? String(cmd.userId).trim() : '';
    if (!/^\d+$/.test(sender)) return;
    const self = this._selfUidSync();
    if (self && sender === self) return;
    if (this._knownPeerIds.has(sender)) return;
    this._knownPeerIds.add(sender);
    const type = String((cmd && cmd.commandType) || '').toUpperCase();
    if (type === 'PROGRESS' || !type) this._pushHostStateSoon('peer-seen');
  }

  /** 防抖补推（仅房主 / 双人房 / 自动上报开启 / 本机有网易云歌曲在播） */
  _pushHostStateSoon(reason) {
    if (!this.room || this.state === 'idle' || this.state === 'expired') return;
    if (this.room.role !== 'host' || this._roomKind() === 'multi') return;
    const cfg = this._cfg();
    if (cfg.enabled !== true || cfg.autoReport === false) return;
    if (!this._localSnapshot().songId) return;
    if (this._pushSoonTimer) return;
    const room = this.room;
    this._pushSoonTimer = setTimeout(() => {
      this._pushSoonTimer = null;
      if (this.room !== room || this.state === 'expired') return;
      this._pushHostState(reason).catch((e) => this.log.warn(`房主补推当前播放失败：${(e && e.message) || e}`));
    }, 250);
    if (this._pushSoonTimer.unref) this._pushSoonTimer.unref();
  }

  // ---------- 本机操作上报 ----------
  /** opts.quiet：失败时只记 warn，不写 lastError（周期 PROGRESS 用：一次网络抖动不该在房间 UI 冒红字） */
  _reportPlay(commandType, info = {}, opts = {}) {
    if (!this.room) return Promise.resolve({ ok: false, error: '还没有加入一起听房间', code: 'ELT_NO_ROOM' });
    if (this.state === 'expired') {
      return Promise.resolve({ ok: false, error: this.lastError || '一起听房间已失效', code: 'ELT_EXPIRED' });
    }
    if (this._cfg().enabled !== true) {
      return Promise.resolve({ ok: false, error: '一起听已在设置里关闭（listenTogether.enabled）', code: 'ELT_DISABLED' });
    }
    const payload = {
      roomId: this.room.roomId,
      commandType,
      progress: Math.max(0, Math.round(Number(info.progress) || 0)),
      playStatus: info.playStatus || 'PLAY',
      formerSongId: info.formerSongId != null ? String(info.formerSongId) : '',
      targetSongId: info.targetSongId != null ? String(info.targetSongId) : '',
      clientSeq: ++this.clientSeq,
    };
    return this.deps.netease.call('listentogether_play_command', payload)
      .then((body) => {
        if (!body || body.code !== 200) throw this._apiError('上报播放指令失败', body);
        // code=200 但 data.result=false：服务端拒绝了这条指令（对端看不到），不能当成功
        if (isRejectedBody(body)) throw new Error(`上报 ${commandType} 被服务端拒绝（data.result=false）`);
        if (commandType !== 'PROGRESS') {
          this.log.info(`上报 ${commandType}：歌曲 ${payload.targetSongId} @ ${Math.round(payload.progress / 1000)}s（${payload.playStatus}）`);
        }
        return { ok: true, ...payload };
      })
      .catch((e) => {
        if (!opts.quiet) this.lastError = e.message;
        this.log.warn(`上报 ${commandType} 失败：${e.message}`);
        return { ok: false, error: e.message };
      });
  }

  /** 手动上报（ops lt.report）：参数校验后走同一条上报通道 */
  async report(params = {}) {
    if (!this.room) return { ok: false, error: '还没有加入一起听房间', code: 'ELT_NO_ROOM' };
    if (this.state === 'expired') return { ok: false, error: this.lastError || '一起听房间已失效', code: 'ELT_EXPIRED' };
    if (this._cfg().enabled !== true) {
      return { ok: false, error: '一起听已在设置里关闭（listenTogether.enabled）', code: 'ELT_DISABLED' };
    }
    if (this._roomKind() === 'multi') {
      return { ok: false, error: '多人房不支持播放指令上报：请用 lt.multi.operate（推歌 / 切歌 / 点赞 / 移除）', code: 'ELT_MULTI_UNSUPPORTED' };
    }
    const commandType = String(params.commandType || '').toUpperCase();
    if (!PLAY_TYPES.includes(commandType)) {
      return { ok: false, error: `commandType 只能是 ${PLAY_TYPES.join(' / ')}`, code: 'EINVAL' };
    }
    const local = this._localSnapshot();
    const songId = params.songId ? String(params.songId) : local.songId;
    if (!/^\d+$/.test(songId)) {
      return { ok: false, error: '缺少网易云歌曲 id（songId）：当前播的不是网易云歌曲', code: 'ELT_NOT_NETEASE' };
    }
    const playStatus = params.playStatus ? String(params.playStatus).toUpperCase() : (local.playing ? 'PLAY' : 'PAUSE');
    const progress = params.progress != null ? Number(params.progress) : local.positionMs;
    const r = await this._reportPlay(commandType, {
      targetSongId: songId, formerSongId: local.songId === songId ? '' : local.songId,
      progress, playStatus,
    });
    if (!r.ok) return { ok: false, error: r.error };
    this._heartbeatSoon();
    return { ok: true, data: { commandType, songId, playStatus, progress: r.progress, clientSeq: r.clientSeq } };
  }

  /**
   * 本机播放态变化 → 上报（切歌 GOTO / 播放 PLAY / 暂停 PAUSE / 拖进度 SEEK）。
   * preview 每 500ms 广播一次 state，所以只在「真的变了」时上报。
   */
  _onPreviewState(s) {
    const now = Date.now();
    if (!s) return;
    // 多人房没有本机播放指令上报通道（GOTO/PLAY/PAUSE/SEEK 走 /multi/match/song/operate），只更新本机基线
    if (this._roomKind() === 'multi') {
      if (!this.room || this.state === 'idle' || this.state === 'expired') { this._syncLastLocal(s); return; }
      const cur = this._viewOf(s);
      this.lastLocal = { ...cur, at: now };
      return;
    }
    const cfg = this._cfg();
    if (!this.room || this.state === 'idle' || this.state === 'expired'
      || cfg.enabled !== true || cfg.autoReport === false || now < this.suppressUntil) {
      this._syncLastLocal(s);
      return;
    }
    const cur = this._viewOf(s);
    const prev = this.lastLocal;
    this.lastLocal = { ...cur, at: now };
    // 非黑胶 VIP 降级播放的试听片段播完：本地停下不是用户按了暂停，
    // 不能报 PAUSE 回房间（否则对面官方端也会被暂停）；只更新基线并停 PROGRESS 计时
    if (s.trial && !cur.playing && prev && prev.playing && prev.songId === cur.songId) {
      this._clearProgressTimer();
      return;
    }
    if (!cur.active || !cur.songId) {   // 停止播放 / 非网易云歌曲：PROGRESS 停表，等切歌/续播重启
      this._clearProgressTimer();
      return;
    }
    // 进房时本机没在播（或队列为空）导致初始列表没报成：首次出现网易云歌曲时补报一次（B1）。
    this._reportInitialList('play').catch((e) => this.log.warn(`补报初始列表失败：${e.message}`));
    if (!prev) return;

    if (prev.songId !== cur.songId) {
      // 切歌：上报 + 立刻补一次心跳（社区约定：每首歌开始时发一次）+ 重置 PROGRESS 计时。
      // 当前曲不在房间列表里（或房间播放模式和本机不一致）时，先补一次带锚点的 REPLACE 再 GOTO：
      // 官方端只认列表里的歌，直接 GOTO 一首不在列表里的歌会被忽略，对端就继续播别的歌。
      const room = this.room;
      const info = {
        formerSongId: prev.songId || cur.songId, targetSongId: cur.songId,
        progress: cur.positionMs, playStatus: cur.playing ? 'PLAY' : 'PAUSE',
      };
      if (this._roomListNeedsSync(cur.songId)) {
        this.reportList('REPLACE', { songId: cur.songId })
          .then((r) => {
            if (!r || r.ok === false) {
              this.log.warn(`切歌前补报房间列表失败（仍尝试 GOTO）：${(r && r.error) || '未知错误'}`);
            }
            if (!this._isCurrentRoom(room)) return null;
            return this._reportPlay('GOTO', info);
          })
          .catch((e) => this.log.warn(`切歌上报失败：${(e && e.message) || e}`));
      } else {
        this._reportPlay('GOTO', info);
      }
      this._heartbeatSoon();
      if (cur.playing) this._resetProgressTimer(); else this._clearProgressTimer();
      return;
    }
    if (prev.playing !== cur.playing) {
      this._reportPlay(cur.playing ? 'PLAY' : 'PAUSE', {
        targetSongId: cur.songId, progress: cur.positionMs,
        playStatus: cur.playing ? 'PLAY' : 'PAUSE',
      });
      if (cur.playing) this._resetProgressTimer(); else this._clearProgressTimer();   // 暂停清表 / 续播重新计时
      return;
    }
    if (!cur.playing) return;
    // 拖进度：与「上次状态 + 流逝时间」差太多才算 SEEK（2.5s 冷却，避免抖动刷接口）
    const expected = prev.positionMs + (now - prev.at);
    if (Math.abs(cur.positionMs - expected) > 4000 && now - this.lastSeekReportAt > 2500) {
      this.lastSeekReportAt = now;
      this._reportPlay('SEEK', {
        targetSongId: cur.songId, progress: cur.positionMs, playStatus: 'PLAY',
      });
      this._resetProgressTimer();   // SEEK 后重新计时
    }
  }

  // ---------- 队列列表同步上报（仅上报，不读远端列表回本机） ----------
  attachQueue(queue) {
    if (!queue || typeof queue.on !== 'function') return;
    if (this._queue === queue) return;
    this._detachQueue();
    this._queue = queue;
    this._queueHandler = (snap) => {
      this.onQueueChange(snap).catch((e) => this.log.warn(`上报队列变化失败：${e.message}`));
    };
    queue.on('change', this._queueHandler);
    this._syncQueueBaseline();
  }

  _detachQueue() {
    if (this._queue && typeof this._queue.off === 'function' && this._queueHandler) {
      this._queue.off('change', this._queueHandler);
    }
    this._queue = null;
    this._queueHandler = null;
  }

  /** 队列快照里只保留网易云歌曲 id（汽水 / B 站 / 第三方会被 neteaseIdOf 过滤掉） */
  _queueIds(snap) {
    const items = (snap && Array.isArray(snap.items)) ? snap.items : [];
    return items.map((it) => neteaseIdOf(it && it.song)).filter(Boolean);
  }

  _currentQueueSnap() {
    try {
      if (this._queue && typeof this._queue.snapshot === 'function') return this._queue.snapshot();
    } catch (e) { /* 忽略 */ }
    return null;
  }

  _syncQueueBaseline(snap) {
    const s = snap || this._currentQueueSnap();
    if (!s) { this._lastQueueSig = null; this._lastQueueMode = null; return; }
    this._lastQueueSig = this._queueIds(s).join(',');
    this._lastQueueMode = String(s.mode || 'sequence');
  }

  _randomListFor(ids, mode) {
    if (mode !== 'shuffle' || ids.length < 2) return ids.slice();
    const out = ids.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  /**
   * 进房 / 首次本机播放 / 手动推送前补报初始列表。
   *
   * 双账号实测（docs/listen-together.md §12.6）：房间没有任何 sync_list_command 时，
   * sync/playlist/get 对双方都返回 {}，即使 play_command/report 返回 result:true 对端也看不到。
   * 所以必须在房间生命周期里主动 REPLACE 一次列表，让房间有 playlist 上下文。
   *
   * - 队列为空时用当前网易云歌曲 id 兜底（没有本地歌就跳过，等下次播放再试）；
   * - 一次进房默认只自动尝试一次（失败不每 500ms 重试），手动推送 force=true 可强制重报；
   * - 与 onQueueChange 共用 reportList（同一 version 序列），不重复 baseline。
   */
  _reportInitialList(reason = 'entry', opts = {}) {
    const room = this.room;
    const force = opts.force === true;
    if (!room || this.state === 'expired') {
      return Promise.resolve({ ok: false, skipped: true, reason: 'no-room' });
    }
    if (this._isCurrentRoom !== undefined && !this._isCurrentRoom(room)) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'stale' });
    }
    if (this._roomKind() === 'multi') {
      return Promise.resolve({ ok: false, skipped: true, reason: 'multi' });
    }
    const cfg = this._cfg();
    if (cfg.enabled !== true) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'disabled' });
    }
    if (cfg.autoReport === false && !force) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'autoReport-off' });
    }
    if (this._initialListDone && !force) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'done' });
    }
    if (this._initialListAttempted && !force) {
      if (this._initialListInFlight) return this._initialListInFlight;
      return Promise.resolve({ ok: false, skipped: true, reason: 'attempted' });
    }
    if (this._initialListInFlight && !force) return this._initialListInFlight;

    const local = this._localSnapshot();
    const plan = this._roomListPlan(local.songId);
    if (!plan) {
      this._initialListError = '';
      return Promise.resolve({ ok: false, skipped: true, reason: 'no-song' });
    }
    const task = this.reportList('REPLACE', {
      songId: local.songId,
      force,
    }).then((r) => {
      if (!this._isCurrentRoom(room)) return { ...r, skipped: true, reason: 'stale' };
      this._initialListAttempted = true;
      if (r.ok) {
        this._initialListDone = true;
        this._initialListAt = Date.now();
        this._initialListError = '';
        this._emitState();
      } else {
        this._initialListError = r.error || '';
      }
      return r;
    }).catch((e) => {
      if (!this._isCurrentRoom(room)) return { ok: false, skipped: true, reason: 'stale' };
      this._initialListAttempted = true;
      this._initialListError = (e && e.message) || String(e);
      return { ok: false, error: this._initialListError };
    });
    this._initialListInFlight = task;
    const settle = () => { if (this._initialListInFlight === task) this._initialListInFlight = null; };
    task.then(settle, settle);
    return task;
  }

  /**
   * 手动把「本机当前播放」推给对端：强制补报列表（当前曲在首位并锚定）+ 同曲 GOTO（带进度与播放状态）+ 补一次心跳。
   * 只支持网易云歌曲（房间协议只认数字 songId）；多人房用 lt.multi.operate 推歌。
   */
  async pushLocalPlayback(params = {}) {
    return this._pushHostState('manual', params);
  }

  /**
   * 把房间当前播放列表（sync/playlist/get 的 playlist）同步到本机队列，并在后台预缓存队列歌曲。
   *  - 只支持双人房（多人房队列由房间快照维护）；
   *  - 顺序按 displayList（去重）；playMode RANDOM → shuffle，其余 → sequence；
   *  - 当前项：本机正在播的歌在列表里就指向它，否则指向第一首（房间列表锚点）；
   *  - 同步后刷新队列上报基线，清空/加入触发的 change 事件不会把同一份列表再 REPLACE 回房间；
   *  - 预缓存默认开启（params.precache=false 关闭，params.limit 限制首数），后台串行进行不阻塞返回。
   */
  async syncRoomPlaylist(params = {}) {
    if (!this.room) return { ok: false, error: '还没有加入一起听房间', code: 'ELT_NO_ROOM' };
    if (this.state === 'expired') return { ok: false, error: this.lastError || '一起听房间已失效', code: 'ELT_EXPIRED' };
    if (this._cfg().enabled !== true) {
      return { ok: false, error: '一起听已在设置里关闭（listenTogether.enabled）', code: 'ELT_DISABLED' };
    }
    if (this._roomKind() === 'multi') {
      return { ok: false, error: '多人房歌单请用 /lt multi queue 查看（本指令仅支持双人房）', code: 'ELT_MULTI_UNSUPPORTED' };
    }
    const queue = this._queue;
    if (!queue || typeof queue.clear !== 'function' || typeof queue.add !== 'function') {
      return { ok: false, error: '本机播放队列不可用', code: 'ELT_NO_QUEUE' };
    }
    const room = this.room;
    let body;
    try {
      body = await this.deps.netease.call('listentogether_sync_playlist_get', { roomId: room.roomId });
    } catch (e) {
      return { ok: false, error: `读取房间播放列表失败：${(e && e.message) || e}`, code: 'ELT_API' };
    }
    if (!this._isCurrentRoom(room)) return { ok: false, skipped: true, reason: 'stale', code: 'ELT_STALE' };
    if (!body || body.code !== 200) {
      const code = body && Number(body.code);
      return {
        ok: false,
        error: `读取房间播放列表失败${Number.isFinite(code) && code ? `(code=${code})` : ''}`,
        code: code === 301 || code === 302 ? 'ELT_LOGIN' : 'ELT_API',
      };
    }
    const pl = parseRoomPlaylist(body.data && body.data.playlist);
    if (pl) this._applyRoomPlaylist(pl);
    const source = (pl && Array.isArray(pl.displayList) && pl.displayList.length)
      ? pl.displayList
      : ((this.roomPlaylist && Array.isArray(this.roomPlaylist.displayList)) ? this.roomPlaylist.displayList : []);
    const ids = [];
    for (const id of source) {
      const s = String(id);
      if (/^\d+$/.test(s) && !ids.includes(s)) ids.push(s);
    }
    if (!ids.length) {
      return { ok: false, error: '房间播放列表还是空的（对方还没有上报过列表）', code: 'ELT_EMPTY_PLAYLIST' };
    }
    let details;
    try {
      details = await this.deps.netease.songDetail(ids);
    } catch (e) {
      return { ok: false, error: `查询房间歌单歌曲详情失败：${(e && e.message) || e}`, code: 'ELT_API' };
    }
    if (!this._isCurrentRoom(room)) return { ok: false, skipped: true, reason: 'stale', code: 'ELT_STALE' };
    const byId = new Map((Array.isArray(details) ? details : []).map((s) => [String(s && s.id), s]));
    const songs = ids.map((id) => byId.get(id)).filter(Boolean);
    if (!songs.length) return { ok: false, error: '房间播放列表里的歌曲详情都查不到', code: 'ELT_API' };

    const roomMode = String((pl && pl.playMode) || (this.roomPlaylist && this.roomPlaylist.playMode) || '').toUpperCase();
    const localMode = roomMode === 'RANDOM' ? 'shuffle' : 'sequence';
    const prevMode = queue.mode;
    queue.clear();
    queue.add(songs, { dedupe: true });
    if (prevMode !== localMode && typeof queue.setMode === 'function') queue.setMode(localMode);
    const snap0 = queue.snapshot();
    const items = Array.isArray(snap0.items) ? snap0.items : [];
    const curId = this._localSnapshot().songId;
    let index = curId ? items.findIndex((it) => it && it.song && String(it.song.id) === curId) : -1;
    if (index < 0) index = 0;
    if (items.length && typeof queue.focus === 'function') queue.focus(index);
    this._syncQueueBaseline(queue.snapshot());

    let precache = { started: false, total: songs.length };
    if (params.precache !== false && this.deps.preview && typeof this.deps.preview.precacheSongs === 'function') {
      const limit = Number(params.limit) > 0 ? Math.min(songs.length, Math.round(Number(params.limit))) : songs.length;
      precache = { started: true, total: limit };
      Promise.resolve()
        .then(() => this.deps.preview.precacheSongs(songs.slice(0, limit)))
        .then((r) => {
          this.lastPrecacheAt = Date.now();
          this.lastPrecache = r || null;
          if (this._isCurrentRoom(room)) this._emitState();
          this.log.info(`房间歌单预缓存完成：成功 ${(r && r.cached) || 0} · 跳过 ${(r && r.skipped) || 0} · 失败 ${(r && r.failed) || 0}`);
        })
        .catch((e) => this.log.warn(`房间歌单预缓存失败（不影响队列）：${(e && e.message) || e}`));
    }
    this._emitState();
    return {
      ok: true,
      data: {
        roomId: room.roomId,
        count: items.length,
        displayList: ids,
        playMode: roomMode || wirePlayModeOf(localMode),
        mode: localMode,
        index,
        songs: items.map((it) => ({ id: String(it.song.id), name: it.song.name || '' })),
        precache,
      },
    };
  }

  /**
   * 把本机当前播放状态推给房间（手动推送 / 房主检测到新成员加入 / 对方只在报自己的进度时补推）。
   * reason: 'manual'（写 lastPushAt/lastPushSongId）| 'peer-join' | 'peer-seen'（自动补推，不覆盖手动推送观测字段）
   */
  async _pushHostState(reason = 'manual', params = {}) {
    if (!this.room) return { ok: false, error: '还没有加入一起听房间', code: 'ELT_NO_ROOM' };
    if (this.state === 'expired') return { ok: false, error: this.lastError || '一起听房间已失效', code: 'ELT_EXPIRED' };
    if (this._cfg().enabled !== true) {
      return { ok: false, error: '一起听已在设置里关闭（listenTogether.enabled）', code: 'ELT_DISABLED' };
    }
    if (this._roomKind() === 'multi') {
      return { ok: false, error: '多人房请用 lt.multi.operate add 推歌', code: 'ELT_MULTI_UNSUPPORTED' };
    }
    const room = this.room;
    const local = this._localSnapshot();
    const songId = String(params.songId != null && params.songId !== '' ? params.songId : (local.songId || '')).trim();
    if (!/^\d+$/.test(songId)) {
      return { ok: false, error: '当前播的不是网易云歌曲，无法推送到官方一起听房间', code: 'ELT_NOT_NETEASE' };
    }
    const playStatus = params.playStatus ? String(params.playStatus).toUpperCase() : (local.playing ? 'PLAY' : 'PAUSE');
    const progress = params.progress != null ? Number(params.progress) : local.positionMs;
    // 列表必须包含当前曲并把它锚定在首位：对端（官方 App）只会播房间列表里的歌
    const list = await this.reportList('REPLACE', { force: true, songId });
    if (!this._isCurrentRoom(room)) return { ok: false, skipped: true, reason: 'stale' };
    if (!list.ok) return { ok: false, error: list.error || '补报播放列表失败' };
    // 同曲 GOTO（former == target）：让对端跳到当前曲的当前进度并保持播放态
    const play = await this._reportPlay('GOTO', {
      formerSongId: songId, targetSongId: songId, progress, playStatus,
    });
    if (!this._isCurrentRoom(room)) return { ok: false, skipped: true, reason: 'stale' };
    if (!play.ok) return { ok: false, error: play.error };
    const now = Date.now();
    if (reason === 'manual') {
      this.lastPushAt = now;
      this.lastPushSongId = songId;
    }
    this._heartbeatSoon();
    this._emitState();
    if (reason !== 'manual') this.log.info(`已补推本机当前播放（${reason}）：${local.name || songId} @ ${Math.round(progress / 1000)}s`);
    return {
      ok: true,
      data: {
        songId, name: local.name || '', playStatus, progress,
        list: {
          commandType: 'REPLACE', displayList: list.displayList, randomList: list.randomList,
          anchorSongId: list.anchorSongId, anchorPosition: list.anchorPosition, playMode: list.playMode,
          version: list.version,
        },
        play: { commandType: 'GOTO', clientSeq: play.clientSeq },
        at: now,
      },
    };
  }

  /**
   * 队列变化入口（A5）：QUEUE_DEBOUNCE_MS（400ms）防抖合并短时间内的连续 change（只报最终列表），
   * 并串行化上报（上一轮请求结束才开始下一轮）。返回的 Promise 在本次变化处理完后 resolve。
   */
  onQueueChange(snap) {
    if (!this.room || this.state === 'expired' || !snap) return Promise.resolve({ ok: false, skipped: true, reason: 'no-room' });
    if (this._roomKind() === 'multi') return Promise.resolve({ ok: false, skipped: true, reason: 'multi' });   // 多人房队列由房间快照维护，不上报本机队列
    this._pendingQueueSnap = snap;
    return new Promise((resolve) => {
      this._queueWaiters.push(resolve);
      if (this._queueDebounce) clearTimeout(this._queueDebounce);
      this._queueDebounce = setTimeout(() => {
        this._queueDebounce = null;
        this._flushQueueChange();
      }, QUEUE_DEBOUNCE_MS);
      // 有等待者时必须保持事件循环存活：unref 会让「await onQueueChange()」在空闲进程里永远挂起。
    });
  }

  /** 防抖窗口结束：取窗口内最新快照，串行接在上一轮上报之后执行，并把结果回给等待者 */
  _flushQueueChange() {
    const snap = this._pendingQueueSnap;
    const waiters = this._queueWaiters;
    this._pendingQueueSnap = null;
    this._queueWaiters = [];
    const run = () => this._processQueueChange(snap);
    const p = this._queueReportChain.then(run, run);
    this._queueReportChain = p.then(() => {}, () => {});
    const settle = (res) => { for (const w of waiters) { try { w(res); } catch (e) { /* 忽略 */ } } };
    p.then(settle, (e) => settle({ ok: false, error: e && e.message ? e.message : String(e) }));
  }

  /**
   * 处理一次队列快照：列表内容（网易云 id 序列）变了报 REPLACE；仅播放模式变了报 PLAYMODE_CHANGE。
   * 只上报——上游没有「读远端列表应用到本机队列」的可靠接口，不臆造回写逻辑。
   */
  async _processQueueChange(snap) {
    if (!this.room || this.state === 'expired' || !snap) return { ok: false, skipped: true, reason: 'no-room' };
    if (this._roomKind() === 'multi') return { ok: false, skipped: true, reason: 'multi' };
    const ids = this._queueIds(snap);
    const sig = ids.join(',');
    const mode = String(snap.mode || 'sequence');
    const prevSig = this._lastQueueSig;
    const prevMode = this._lastQueueMode;
    this._lastQueueSig = sig;
    this._lastQueueMode = mode;
    if (prevSig == null) return { ok: false, skipped: true, reason: 'baseline' };
    const cfg = this._cfg();
    if (cfg.enabled !== true || cfg.autoReport === false) {
      return { ok: false, skipped: true, reason: cfg.enabled !== true ? 'disabled' : 'autoReport-off' };
    }
    if (sig !== prevSig) {
      // 列表内容变了：让 reportList 统一算方案（当前曲转到首位并锚定、playMode 随附）
      return this.reportList('REPLACE', { snapshot: snap });
    }
    if (mode !== prevMode) {
      return this.reportList('PLAYMODE_CHANGE', { snapshot: snap });
    }
    return { ok: false, skipped: true, reason: 'unchanged' };
  }

  /**
   * 上报房间列表（sync/list/command/report）。
   *
   * 载荷要点（docs/listen-together.md §13.1）：
   *  - 直接走 raw eapi 把完整 playlistParam 交给上游，保留 NCM 模块会丢掉的字段：
   *    playMode（RANDOM / ORDER_LOOP）、anchorSongId / anchorPosition（当前曲在列表里的锚点）、
   *    多方 version 数组（自己的 version 递增、其他成员的版本原样带回）；
   *  - 当前播放曲转到 displayList 首位并作为锚点：官方端收到 REPLACE 后按锚点 / 列表首项定位当前曲，
   *    不锚定就会从列表里挑别的歌播（「对面播放的跟本地不同」）；
   *  - 相同内容的 REPLACE 只发一次（指纹去重；并发同指纹共用同一个在途请求）；
   *  - code=200 但 data.result=false 是业务拒绝（列表没写进房间）→ 按失败返回，不标记初始列表就绪；
   *  - 兼容旧注入（单测 mock 没有 callRaw）：退回 NCM 模块 listentogether_sync_list_command。
   */
  reportList(commandType, opts = {}) {
    if (!this.room) return Promise.resolve({ ok: false, error: '还没有加入一起听房间', code: 'ELT_NO_ROOM' });
    if (this.state === 'expired') return Promise.resolve({ ok: false, error: this.lastError || '一起听房间已失效', code: 'ELT_EXPIRED' });
    if (this._cfg().enabled !== true) {
      return Promise.resolve({ ok: false, error: '一起听已在设置里关闭（listenTogether.enabled）', code: 'ELT_DISABLED' });
    }
    if (this._roomKind() === 'multi') {
      return Promise.resolve({ ok: false, error: '多人房不支持列表上报：请用 lt.multi.operate 操作房间队列', code: 'ELT_MULTI_UNSUPPORTED' });
    }
    if (this._cfg().autoReport === false && opts.force !== true) {
      return Promise.resolve({ ok: false, error: '自动上报已关闭（listenTogether.autoReport）', code: 'ELT_AUTOREPORT_OFF' });
    }
    const type = String(commandType || '').toUpperCase();
    if (!LIST_TYPES.includes(type)) {
      return Promise.resolve({ ok: false, error: `commandType 只能是 ${LIST_TYPES.join(' / ')}`, code: 'EINVAL' });
    }

    let plan;
    if (Array.isArray(opts.displayList)) {
      // 调用方显式给了列表（旧接口 / 测试）：保持原顺序，仅补锚点与播放模式
      const displayList = opts.displayList.map(String).filter((id) => /^\d+$/.test(id));
      if (!displayList.length) return Promise.resolve({ ok: false, skipped: true, reason: 'no-song' });
      const randomList = Array.isArray(opts.randomList)
        ? opts.randomList.map(String).filter((id) => /^\d+$/.test(id))
        : displayList.slice();
      const cur = String(opts.songId != null && opts.songId !== '' ? opts.songId : (this._localSnapshot().songId || ''));
      const anchorSongId = opts.anchorSongId != null && opts.anchorSongId !== ''
        ? String(opts.anchorSongId)
        : (cur && displayList.includes(cur) ? cur : (displayList[0] || ''));
      const posRaw = opts.anchorPosition != null && opts.anchorPosition !== '' ? Number(opts.anchorPosition) : NaN;
      const anchorPosition = Number.isInteger(posRaw) ? posRaw : (anchorSongId ? displayList.indexOf(anchorSongId) : -1);
      plan = {
        displayList, randomList, anchorSongId, anchorPosition,
        playMode: String(opts.playMode || wirePlayModeOf(this._queueMode())),
      };
    } else {
      plan = this._roomListPlan(opts.songId, opts.snapshot);
      if (!plan) return Promise.resolve({ ok: false, skipped: true, reason: 'no-song' });
    }

    const sig = [type, plan.displayList.join(','), plan.randomList.join(','), plan.anchorSongId, plan.anchorPosition, plan.playMode].join('|');
    if (!opts.force && type === 'REPLACE' && sig === this._lastRoomListSig) {
      return Promise.resolve({
        ok: true, skipped: true, reason: 'unchanged', commandType: type,
        displayList: plan.displayList, randomList: plan.randomList,
        anchorSongId: plan.anchorSongId, anchorPosition: plan.anchorPosition, playMode: plan.playMode,
      });
    }
    // 并发同指纹的 REPLACE（如首次播放时 _reportInitialList 与切歌补列表同时触发）共用一次请求
    if (!opts.force && type === 'REPLACE' && this._listInFlight && this._listInFlight.sig === sig) {
      return this._listInFlight.promise;
    }

    const run = this._sendListReport(type, plan, sig, opts);
    if (!opts.force && type === 'REPLACE') {
      this._listInFlight = { sig, promise: run };
      const settle = () => { if (this._listInFlight && this._listInFlight.promise === run) this._listInFlight = null; };
      run.then(settle, settle);
    }
    return run;
  }

  /** reportList 的实际发送部分（版本号同步预占、raw eapi / 旧模块兜底、业务拒绝判定、状态回写） */
  async _sendListReport(type, plan, sig, opts = {}) {
    const room = this.room;
    // A5：发请求前同步预占版本号（同毫秒并发也不会拿到重复 version）；失败也消耗版本，保证单调递增
    let version = Math.max(Date.now(), (this._lastListVersion || 0) + 1);
    this._lastListVersion = version;
    try {
      const userId = opts.userId || await this._selfId();
      if (!this._isCurrentRoom(room)) return { ok: false, skipped: true, reason: 'stale' };
      // 多方 version：自己递增，其他成员的版本从最近一次 sync/playlist/get 原样带回（只带自己时对端列表不会变）
      const versions = {};
      const known = (this.roomPlaylist && this.roomPlaylist.versions) || {};
      for (const [uid, v] of Object.entries(known)) {
        if (/^\d+$/.test(uid) && Number(v) > 0) versions[uid] = Number(v);
      }
      // 服务端记的自己的 version 比预占值还大时继续递增，保证严格大于已记录版本
      if (userId && Number(known[String(userId)]) >= version) version = Number(known[String(userId)]) + 1;
      if (version > this._lastListVersion) this._lastListVersion = version;
      if (userId) versions[String(userId)] = version;
      const versionArr = Object.entries(versions).map(([uid, v]) => ({ userId: uid, version: v }));
      if (!versionArr.length) versionArr.push({ userId: String(userId || ''), version });
      const clientSeq = ++this.clientSeq;
      const anchorPosition = Number.isInteger(plan.anchorPosition) ? plan.anchorPosition : -1;
      const param = {
        commandType: type,
        version: versionArr,
        anchorSongId: plan.anchorSongId || '',
        anchorPosition,
        randomList: plan.randomList,
        displayList: plan.displayList,
        playMode: plan.playMode,
        clientSeq,
      };
      const netease = this.deps.netease;
      const body = typeof netease.callRaw === 'function'
        ? await netease.callRaw('/api/listen/together/sync/list/command/report', {
          roomId: room.roomId, playlistParam: JSON.stringify(param), clientSeq,
        }, { crypto: 'eapi' })
        : await netease.call('listentogether_sync_list_command', {
          roomId: room.roomId,
          commandType: type,
          userId,
          version,
          randomList: plan.randomList.join(','),
          displayList: plan.displayList.join(','),
        });
      if (!this._isCurrentRoom(room)) return { ok: false, skipped: true, reason: 'stale' };
      if (!body || body.code !== 200) throw this._apiError('上报播放列表失败', body);
      if (isRejectedBody(body)) throw new Error('上报播放列表被服务端拒绝（data.result=false，房间仍是旧列表）');
      this._applyRoomPlaylist({
        displayList: plan.displayList, randomList: plan.randomList,
        playMode: plan.playMode, versions, replace: true,
      });
      this._lastRoomListSig = sig;
      // 任何一次成功的 REPLACE 都算「初始列表已就绪」，避免进房后队列变化已报过、首次播放又重复报一次。
      if (type === 'REPLACE' && this._roomKind() !== 'multi') {
        this._initialListDone = true;
        this._initialListAttempted = true;
        this._initialListAt = Date.now();
        this._initialListError = '';
      }
      this.log.info(`上报房间列表 ${type}：${plan.displayList.length} 首 · 锚点 ${plan.anchorSongId || '-'}@${anchorPosition} · 模式 ${plan.playMode}`);
      return {
        ok: true, commandType: type, displayList: plan.displayList, randomList: plan.randomList,
        anchorSongId: plan.anchorSongId, anchorPosition, playMode: plan.playMode,
        userId, version, clientSeq,
      };
    } catch (e) {
      if (!this._isCurrentRoom(room)) return { ok: false, skipped: true, reason: 'stale' };
      this.lastError = e.message;
      this.log.warn(`上报播放列表 ${type} 失败：${e.message}`);
      return { ok: false, error: e.message };
    }
  }

  // ---------- 聊天 / IM 桥（lib/listen-together-im.js） ----------
  _ensureIm() {
    if (this._im) return this._im;
    const { ListenTogetherIM } = require('./listen-together-im');
    const im = new ListenTogetherIM({
      netease: this.deps.netease,
      config: this.deps.config,
      logger: this.deps.logger,
      appRoot: this.deps.appRoot,
      ...(this.deps.imDeps || {}),
    });
    this._bindIm(im);
    this._im = im;
    return im;
  }

  _bindIm(im) {
    im.on('status', (st) => {
      this.emit('im-status', st);
      this.emit('chat-status', {
        enabled: !!st.enabled,
        available: !!st.available,
        state: st.state,
        mode: st.mode,
        connected: !!st.connected,
        fallback: !!st.fallback,
        lastError: st.lastError || '',
        at: st.at || Date.now(),
      });
      this.emit('state', this.snapshot());
    });
    im.on('message', (m) => this._onChatMessage(m));
    im.on('members', (ev) => this._applyImMembers(ev));
    im.on('play-event', (ev) => {
      this.emit('play-event', ev);
      this._onImPlayEvent(ev).catch((e) => {
        if (typeof this.log.debug === 'function') this.log.debug(`处理 IM 播放事件失败：${(e && e.message) || e}`);
      });
    });
  }

  /**
   * IM 聊天室收到的播放事件（20000 信封里的 commandType）：带 serverSeq 时直接走 _applyRemote，
   * 不等下一次轮询（实时跟随对方切歌 / 暂停 / 续播）。无 serverSeq 的事件交给轮询按指纹去重后应用，
   * 避免同一条指令在 IM 与轮询两条通道各执行一次。
   */
  async _onImPlayEvent(ev) {
    if (!ev || !ev.commandType) return false;
    if (!this.room || this.state === 'idle' || this.state === 'expired' || this._roomKind() === 'multi') return false;
    const seq = Number(ev.serverSeq) || 0;
    if (!(seq > 0)) return false;
    const sender = ev.sendUid != null ? String(ev.sendUid) : (ev.userId != null ? String(ev.userId) : '');
    if (!/^\d+$/.test(sender)) return false;
    return this._applyRemote({ ...ev, userId: sender });
  }

  _startImForRoom() {
    const r = this.room;
    if (!r) return;
    if (this._cfg().im === false) return;
    if (!r.chatRoomId) return;
    let im;
    try { im = this._ensureIm(); } catch (e) { this.log.warn(`聊天桥初始化失败（忽略）：${(e && e.message) || e}`); return; }
    try {
      const p = im.connect({ kind: r.kind === 'multi' ? 'multi' : 'friend', roomId: r.roomId, chatroomId: r.chatRoomId });
      if (p && typeof p.then === 'function') {
        p.then((res) => {
          if (this.room !== r) return;
          if (res && res.ok === false && res.code !== 'ELT_IM_DISABLED' && typeof this.log.debug === 'function') {
            this.log.debug(`聊天桥未建立长连接（已走 HTTP 兜底）：${res.code || ''}`);
          }
        }).catch((e) => { this.log.warn(`聊天桥连接异常（已走 HTTP 兜底）：${(e && e.message) || e}`); });
      }
    } catch (e) {
      this.log.warn(`聊天桥连接异常（已走 HTTP 兜底）：${(e && e.message) || e}`);
    }
  }

  _closeIm() {
    const im = this._im;
    if (!im) return;
    try { if (typeof im.close === 'function') im.close('room-closed'); } catch (e) { /* 忽略 */ }
  }

  /** lt.im.status：当前 IM 桥状态（非敏感） */
  imStatus() { return this._imStatus(); }

  /** 成员变更（IM custom 消息 serverExt.type === 30005）→ 刷新多人房成员/在线数 */
  _applyImMembers(ev) {
    if (!ev || !this.room || this._roomKind() !== 'multi') return;
    const snap = this.multiSnapshot || {};
    let changed = false;
    if (Array.isArray(ev.onlineUserInfos) && ev.onlineUserInfos.length && JSON.stringify(ev.onlineUserInfos) !== JSON.stringify(this.members)) {
      this.members = ev.onlineUserInfos;
      changed = true;
    }
    if (Number(ev.onlineNums) > 0 && Number(snap.onlineNums) !== Number(ev.onlineNums)) { snap.onlineNums = Number(ev.onlineNums); changed = true; }
    if (Number(ev.version) > 0 && Number(snap.userVersion) !== Number(ev.version)) { snap.userVersion = Number(ev.version); changed = true; }
    if (ev.currentSongBizId && String(snap.currentSongBizId || '') !== String(ev.currentSongBizId)) { snap.currentSongBizId = String(ev.currentSongBizId); changed = true; }
    if (ev.nextSongBizId && String(snap.nextSongBizId || '') !== String(ev.nextSongBizId)) { snap.nextSongBizId = String(ev.nextSongBizId); changed = true; }
    this.multiSnapshot = snap;
    if (changed) this._emitState();
  }

  _pushChat(msg) {
    if (!msg) return false;
    const key = `${msg.sendUid || ''}|${Number(msg.sendTime) || 0}|${msg.text || ''}`;
    if (this.chatMessages.some((x) => `${x.sendUid || ''}|${Number(x.sendTime) || 0}|${x.text || ''}` === key)) return false;
    this.chatMessages.push(msg);
    if (this.chatMessages.length > CHAT_BUFFER_MAX) this.chatMessages.splice(0, this.chatMessages.length - CHAT_BUFFER_MAX);
    return true;
  }

  _mergeChat(list) {
    const out = [];
    const seen = new Set();
    for (const m of (Array.isArray(list) ? list : [])) {
      if (!m) continue;
      const key = `${m.sendUid || ''}|${Number(m.sendTime) || 0}|${m.text || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(m);
    }
    out.sort((x, y) => (Number(x.sendTime) || 0) - (Number(y.sendTime) || 0));
    return out.slice(-CHAT_BUFFER_MAX);
  }

  _viewChat(m) {
    const room = this.room;
    const selfUid = this._selfUserId || (room && room.role === 'host' ? (room.creatorId || room.inviterId || '') : '');
    return {
      kind: 'text',
      id: m.id || m.msgId || '',
      sendUid: m.sendUid || '',
      nickname: m.nickname || '',
      text: m.text || '',
      sendTime: Number(m.sendTime) || 0,
      own: !!m.own || (!!selfUid && String(m.sendUid || '') === String(selfUid)),
    };
  }

  /** IM 桥收到的文本消息 → 缓冲去重 → 广播 chat */
  _onChatMessage(m) {
    if (!m || m.kind !== 'text') return;
    const room = this.room;
    if (!room || this.state === 'expired') return;
    const selfUid = this._selfUserId || (room.role === 'host' ? (room.creatorId || room.inviterId || '') : '');
    const msg = {
      kind: 'text',
      id: String(m.msgId || m.clientMsgId || ''),
      sendUid: String(m.sendUid || ''),
      nickname: String(m.nickname || ''),
      text: String(m.text || ''),
      sendTime: Number(m.sendTime) || Date.now(),
      own: !!selfUid && String(m.sendUid || '') === String(selfUid),
    };
    if (!msg.text) return;
    // SDK 高阶消息不带 nickname（实测对面官方端消息 nickname 为空）：用房间成员表补上，
    // 否则 CLI / WebUI 只能显示「用户 1000000001…」
    if (!msg.nickname && Array.isArray(this.members)) {
      const mem = this.members.find((x) => x && String(x.userId || '') === msg.sendUid);
      if (mem && mem.nickname) msg.nickname = String(mem.nickname);
    }
    if (!this._pushChat(msg)) return;
    this.emit('chat', this._viewChat(msg));
  }

  /** lt.chat.send：自由文本（≤100 UTF-16 单位），优先 SDK sendText，否则 HTTP chatroom/send */
  async chatSend(params = {}) {
    const off = this._disabledResult();
    if (off) return off;
    if (this._cfg().im === false) return { ok: false, error: '房间聊天已在设置里关闭（listenTogether.im）', code: 'ELT_IM_DISABLED' };
    const room = this.room;
    if (!room || this.state === 'expired') {
      return {
        ok: false,
        error: this.state === 'expired' ? (this.lastError || '一起听房间已失效') : '还没有加入一起听房间',
        code: this.state === 'expired' ? 'ELT_EXPIRED' : 'ELT_NO_ROOM',
      };
    }
    const text = String(params.text == null ? '' : params.text);
    let im;
    try { im = this._ensureIm(); } catch (e) { return { ok: false, error: (e && e.message) || '聊天桥不可用', code: 'ELT_IM' }; }
    try {
      // 当前房间派生的发送目标：IM 桥尚未建连 / 连接中 / 已关闭时仍可走 HTTP 兜底（不必依赖 _target）
      const target = { kind: room.kind === 'multi' ? 'multi' : 'friend', roomId: room.roomId, chatroomId: room.chatRoomId };
      const r = await im.send(text, target);
      if (!this._isCurrentRoom(room)) return { ok: false, error: '房间已变化，消息可能未发送', code: 'ELT_STALE' };
      const at = (r && r.at) || Date.now();
      let selfUid = this._selfUserId;
      if (!selfUid) { try { selfUid = await this._selfId(); } catch (e) { selfUid = ''; } }
      if (!selfUid && room.role === 'host') selfUid = room.creatorId || room.inviterId || '';
      const msg = {
        kind: 'text',
        id: `own-${at}`,
        sendUid: String(selfUid || ''),
        nickname: '',
        text: (r && r.text) || text.trim(),
        sendTime: at,
        own: true,
      };
      // 上游发送无可靠回显：本机发出去的消息直接进缓冲并广播 chat（前端以 SSE chat 为唯一渲染来源）
      if (this._pushChat(msg)) this.emit('chat', this._viewChat(msg));
      this._lastChatSendAt = at;
      return {
        ok: true,
        data: {
          text: msg.text,
          via: (r && r.via) || 'http',
          at,
          ...(r && r.sdkError ? { fallback: true } : {}),
        },
      };
    } catch (e) {
      return { ok: false, error: (e && e.message) || '发送聊天消息失败', code: (e && e.code) || 'ELT_IM' };
    }
  }

  /**
   * lt.chat.history：聊天历史。
   *  - 多人房：HTTP /multi/match/msg/history（direction:0, page:{size,cursor}），并合并进本机缓冲；
   *    失败时退回本机缓冲（已监听/轮询到的消息）并在 code 里说明；
   *  - 双人房：上游没有 HTTP 历史通道，返回 IM 长连接缓存（source:'im-buffer', supported:false）。
   */
  async chatHistory(params = {}) {
    const off = this._disabledResult();
    if (off) return off;
    if (this._cfg().im === false) return { ok: false, error: '房间聊天已在设置里关闭（listenTogether.im）', code: 'ELT_IM_DISABLED' };
    const room = this.room;
    if (!room || this.state === 'expired') {
      return {
        ok: false,
        error: this.state === 'expired' ? (this.lastError || '一起听房间已失效') : '还没有加入一起听房间',
        code: this.state === 'expired' ? 'ELT_EXPIRED' : 'ELT_NO_ROOM',
      };
    }
    const limit = Math.max(1, Math.min(50, Number(params.limit) || 50));
    const cursor = params.cursor != null ? String(params.cursor) : '';
    if (room.kind === 'multi') {
      const { fetchMultiChatHistory } = require('./listen-together-im');
      try {
        const r = await fetchMultiChatHistory({ netease: this.deps.netease, roomId: room.roomId, size: limit, cursor });
        if (!this._isCurrentRoom(room)) return { ok: false, error: '房间已变化', code: 'ELT_STALE' };
        const incoming = r.messages.map((m) => this._viewChat({
          id: m.msgId || m.clientMsgId || '',
          sendUid: m.sendUid,
          nickname: m.nickname,
          text: m.text,
          sendTime: m.sendTime,
          own: false,
        }));
        this.chatMessages = this._mergeChat([...this.chatMessages, ...incoming]);
        return {
          ok: true,
          data: { messages: incoming.slice(-limit), cursor: r.cursor || '', hasMore: !!r.hasMore, source: 'http', supported: true },
        };
      } catch (e) {
        if (e && e.code === 'ELT_LOGIN') { if (this._isSameRoom(room)) this._expire('需要登录（Cookie 失效）', { room }); }
        else if (e && e.code === 'ELT_EXPIRED') { if (this._isSameRoom(room)) this._expire('多人房已失效', { room }); }
        const local = this.chatMessages.slice(-limit).map((m) => this._viewChat(m));
        return {
          ok: false,
          error: (e && e.message) || '读取聊天历史失败',
          code: (e && e.code) || 'ELT_IM',
          data: { messages: local, cursor: '', hasMore: false, source: 'im-buffer', supported: false },
        };
      }
    }
    const msgs = this.chatMessages.slice(-limit).map((m) => this._viewChat(m));
    return { ok: true, data: { messages: msgs, cursor: '', hasMore: false, source: 'im-buffer', supported: false } };
  }

  /**
   * 邀请好友：拼当前房间邀请长链，经私信文本（NCMAPI send_text → /api/msg/private/send）发给指定 uid。
   * 多人房拼 multishare 链接；不发邀请卡（非目标）。
   */
  async inviteSend(params = {}) {
    const off = this._disabledResult();
    if (off) return off;
    const uid = String(params.uid == null ? '' : params.uid).trim();
    if (!/^\d{1,24}$/.test(uid)) return { ok: false, error: '需要对方的用户 id（纯数字 uid）', code: 'EINVAL' };
    const room = this.room;
    if (!room || this.state === 'expired') return { ok: false, error: '还没有加入一起听房间', code: 'ELT_NO_ROOM' };
    if (room.kind === 'multi' && this._cfg().multi === false) return { ok: false, error: '多人房已在设置里关闭（listenTogether.multi）', code: 'ELT_MULTI_DISABLED' };
    if (room.kind === 'multi' && !room.inviterId) {
      return { ok: false, error: '邀请链接缺少 inviterUid（没拿到自己的用户 id，重新登录后再试）', code: 'ELT_NO_INVITE' };
    }
    const link = room.kind === 'multi' ? this.multiInviteLink() : this.inviteLink();
    if (!link) return { ok: false, error: '还没有可发送的邀请链接', code: 'ELT_NO_INVITE' };
    const msg = `来和我一起听歌吧：${link}`;
    let body;
    try {
      body = await this.deps.netease.call('send_text', { user_ids: uid, msg });
    } catch (e) {
      return { ok: false, error: `发送私信失败：${(e && e.message) || e}`, code: 'ELT_API' };
    }
    if (!body || Number(body.code) !== 200) {
      const code = Number(body && body.code);
      const up = body && (body.msg || body.message);
      return {
        ok: false,
        error: `发送私信失败${code ? `(code=${code})` : ''}${up ? `：${up}` : ''}`,
        code: code === 301 || code === 302 ? 'ELT_LOGIN' : 'ELT_API',
      };
    }
    return { ok: true, data: { uid, message: msg, link, kind: room.kind === 'multi' ? 'multi' : 'friend' } };
  }

  // ---------- 工具 ----------
  _normalizeMembers(list) {
    if (!Array.isArray(list)) return [];
    return list.map((u) => ({
      userId: String((u && (u.userId || u.id || u.uid)) || ''),
      nickname: (u && (u.nickname || u.nickName || u.name)) || '',
      avatarUrl: (u && (u.avatarUrl || u.avatar || u.picUrl)) || '',
    })).filter((m) => m.userId);
  }

  async _selfId(fallback) {
    if (fallback) return String(fallback);
    if (this._selfUserId) return this._selfUserId;
    try {
      const st = await this.deps.netease.loginStatus();
      if (st && st.userId) this._selfUserId = String(st.userId);
    } catch (e) { /* 拿不到就留空，链接里 inviterId 缺失时给出提示 */ }
    return this._selfUserId;
  }

  _apiError(prefix, body) {
    const code = body ? body.code : '';
    const msg = body ? (body.msg || body.message || '') : '';
    const err = new Error(`${prefix}${code ? `(code=${code})` : ''}${msg ? `：${msg}` : ''}`);
    if (code === 301) err.code = 'ELT_LOGIN';
    else err.code = 'ELT_API';
    return err;
  }

  // ---------- 房间信息落盘（重启后能接着心跳） ----------
  _file() { return this.dataDir ? path.join(this.dataDir, 'listen-together.json') : ''; }

  _savePersisted() {
    if (!this.persist || this._cfg().persistRoom === false) return;
    if (this.state === 'expired') return;   // 失效态不落盘
    const file = this._file();
    if (!file || !this.room) return;
    // 多人房只落非敏感字段（kind / roomId / inviterUid / chatRoomId / state 等）；IM 凭证永远不落盘
    const roomOut = this.room.kind === 'multi'
      ? {
        kind: 'multi',
        roomId: this.room.roomId,
        inviterUid: this.room.inviterId || '',
        inviterId: this.room.inviterId || '',
        creatorId: this.room.creatorId || '',
        chatRoomId: this.room.chatRoomId || '',
        roomType: this.room.roomType || '',
        role: this.room.role || '',
        createdAt: this.room.createdAt || 0,
      }
      : this.room;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({
        room: roomOut, state: this.state, lastSeq: this.lastSeq,
        // B2：内容指纹一并落盘，重启后服务端重发的同内容（无 serverSeq / serverSeq:0）指令不会再次触发播放
        lastAppliedSig: this._lastAppliedSig,
        updatedAt: Date.now(),
      }, null, 2), 'utf-8');
    } catch (e) {
      this.log.warn(`一起听房间信息落盘失败：${e.message}`);
    }
  }

  _loadPersisted() {
    if (this._cfg().persistRoom === false) return;
    const file = this._file();
    if (!file) return;
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (!d || !d.room || !d.room.roomId) return;
      if (d.state === 'expired') {
        // 失效态绝不复活：清掉残留文件，保持 idle（启动后不会做任何网络请求）
        this._clearPersisted();
        return;
      }
      if (d.room.kind === 'multi') {
        // 只接受白名单字段（防止手工改文件带入多余/敏感字段）
        const inviter = String(d.room.inviterUid || d.room.inviterId || '');
        this.room = {
          kind: 'multi',
          roomId: String(d.room.roomId),
          inviterId: inviter,
          creatorId: String(d.room.creatorId || inviter),
          chatRoomId: String(d.room.chatRoomId || ''),
          roomType: String(d.room.roomType || ''),
          role: d.room.role === 'host' ? 'host' : 'guest',
          createdAt: Number(d.room.createdAt) || 0,
        };
      } else {
        this.room = d.room;
      }
      this.state = d.state === 'hosting' ? 'hosting' : 'joined';
      this.lastSeq = Number(d.lastSeq) || 0;
      this._lastAppliedSig = typeof d.lastAppliedSig === 'string' ? d.lastAppliedSig : '';
      // 重建 lastLocal 基线，避免恢复后第一次 preview state 被误判成切歌 / 拖进度
      this._syncLastLocal();
    } catch (e) { /* 没有文件 / 文件坏了都当没进过房间 */ }
  }

  _clearPersisted() {
    if (!this.persist) return;
    const file = this._file();
    if (!file) return;
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (e) { /* 忽略 */ }
  }
}

let instance = null;

/** 进程内单例（app.js 装配时注入真实依赖） */
function getInstance(deps) {
  if (!instance) {
    const d = deps || {};
    instance = new ListenTogether({
      config: d.config || require('./config'),
      netease: d.netease || require('./netease'),
      preview: d.preview || require('./preview'),
      logger: d.logger || require('./logger'),
      resolveShort: d.resolveShort,
      queue: d.queue,
    });
  }
  return instance;
}

function createListenTogether(deps) { return new ListenTogether(deps); }

module.exports = {
  ListenTogether,
  createListenTogether,
  getInstance,
  parseInviteLink,
  resolveShortLink,
  progressAt,
  extractPlayCommand,
  parseRoomPlaylist,
  wirePlayModeOf,
  isRejectedBody,
  neteaseIdOf,
  PLAY_TYPES,
  REMOTE_TYPES,
  PROGRESS_DRIFT_MS,
  FOLLOW_RETRY_MS,
  FOLLOW_RETRY_MAX,
  LIST_TYPES,
  INVITE_BASE,
  MULTI_INVITE_BASE,
  MULTI_HB_DEFAULT_SEC,
  MULTI_HB_MIN_SEC,
  MULTI_HB_MAX_SEC,
  CHAT_BUFFER_MAX,
  CHAT_TEXT_MAX,
  MAX_FAILURES,
  MAX_HB_FAILURES,
  MEMBER_REFRESH_EVERY,
  QUEUE_DEBOUNCE_MS,
  PROGRESS_DEFAULT_MS,
  PROGRESS_MIN_MS,
  PROGRESS_MAX_MS,
};
