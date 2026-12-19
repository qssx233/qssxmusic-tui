'use strict';
/**
 * 网易云本地下载器 —— 程序化调用入口（无界面、无浏览器也能用）
 *
 * 三种使用方式共用同一套核心模块：
 *   ① 双击 / node cli/index.js   → 带 CLI + 日志面板（走本文件导出的 API）
 *   ② node server.js            → 只起 HTTP 服务（旧行为）
 *   ③ require('…/index.js')     → 纯代码调用，不监听端口、不开窗口
 *
 * 快速上手：
 *   const nm = require('D:/P/projects/neteast music');
 *   const r  = await nm.search('晴天 周杰伦', { limit: 5 });
 *   const url = await nm.getUrl(r.songs[0]);                 // 只取直链
 *   const task = await nm.download(r.songs.slice(0, 2), {    // 下到 output/
 *     quality: 'lossless',
 *     onEvent: (ev, d) => console.log(ev, d.name || d.id),
 *   });
 *   console.log(task.results);                                // 每首的结果
 *
 * 需要 HTTP 接口时（比如给别的进程/网页用）：
 *   await nm.server.start({ port: 5273, quiet: true });
 *   // …用完后
 *   await nm.server.stop();
 */
const EventEmitter = require('events');

const config = require('./lib/config');
const logger = require('./lib/logger');
const netease = require('./lib/netease');
const platforms = require('./lib/platforms');
const qishui = require('./lib/qishui');
const downloader = require('./lib/downloader');
const store = require('./lib/store');
const errorlog = require('./lib/errorlog');
const ncm = require('./lib/ncm');
const bili = require('./lib/bili');
const biliLibrary = require('./lib/bili-library');
const multisource = require('./lib/multisource');
const unm = require('./lib/unm');
const accounts = require('./lib/accounts');
const cache = require('./lib/cache');
const preview = require('./lib/preview');
const queue = require('./lib/queue');
const audioCache = require('./lib/audio-cache');
const amll = require('./lib/amll');

const { TASK_EVENTS } = require('./transport/events');

/** 全局事件总线：默认下载器的所有进度事件都会在这里再发一次，方便统一监听 */
const events = new EventEmitter();
events.setMaxListeners(50);

const log = logger.child('api');

// ---------- 工具 ----------
/** 把「id / id 数组 / 歌曲对象 / 混在一起」统一成完整歌曲对象 */
async function toSongs(input) {
  const arr = Array.isArray(input) ? input : [input];
  const ids = [];
  const objs = [];
  for (const it of arr) {
    if (it === null || it === undefined) continue;
    if (typeof it === 'number' || typeof it === 'string') ids.push(String(it));
    else if (typeof it === 'object' && it.id !== undefined && it.id !== null) objs.push(it);
  }
  let fetched = [];
  if (ids.length) {
    const details = await callOpAsync('netease.songDetail', { ids });
    const got = new Set(details.map((s) => String(s.id)));
    const missing = ids.filter((id) => !got.has(String(id)));
    if (missing.length) log.warn(`这 ${missing.length} 个 id 没查到歌曲详情，已忽略：${missing.slice(0, 5).join(',')}`);
    fetched = details;
  }
  const out = [...objs, ...fetched];
  if (!out.length) throw new Error('没有可用的歌曲：请传歌曲 id 或 search() 返回的歌曲对象');
  return out;
}

// ---------- 搜索 / 详情 ----------
/** 网易云搜索。opts: { type=1(单曲)/10(专辑)/1000(歌单)/100(歌手), limit=30, offset=0 } */
async function search(keyword, opts = {}) {
  const kw = String(keyword || '').trim();
  if (!kw) throw new Error('搜索关键词不能为空');
  log.debug(`搜索「${kw}」type=${opts.type || 1}`);
  // 与 GET /api/search 共用 ops/search/query（含最近解析结果登记）
  const r = await appCtx.ops.run('search.query', {
    q: kw,
    type: Number(opts.type) || 1,
    limit: Number(opts.limit) || 30,
    offset: Number(opts.offset) || 0,
  });
  if (!r.ok) throw new Error(r.error || '搜索失败');
  return r.data;
}

/** 跨平台搜索（qq / kugou / kuwo / migu / netease）。返回 { source, items, total } */
async function searchPlatform(source, keyword, opts = {}) {
  log.debug(`跨平台搜索 ${source}「${keyword}」`);
  // 与 GET /api/platform/search 共用 ops/search/platform
  const r = await appCtx.ops.run('search.platform', {
    source: String(source || 'netease'),
    q: String(keyword == null ? '' : keyword),
    ...(opts && opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts && opts.page !== undefined ? { page: opts.page } : {}),
    ...(opts && (opts.force || opts.refresh) ? { force: true } : {}),
  });
  if (!r.ok) {
    const err = new Error(r.error || '搜索失败');
    if (r.unavailable) err.unavailable = true;
    throw err;
  }
  return r.data;
}

/** 可用搜索平台列表 + 健康状态 */
function sources() {
  return platforms.list();
}

/** 歌曲详情（支持 id 数组，自动按 200 一批） */
function songDetail(ids) {
  const p = callOpAsync('netease.songDetail', { ids: Array.isArray(ids) ? ids : [ids] });
  return Array.isArray(ids) ? p : p.then((l) => l[0]);
}

const album = (id) => callOpAsync('netease.album', { id });
const playlist = (id) => callOpAsync('netease.playlist', { id });
const artistTop = (id, limit = 30) => callOpAsync('netease.artistTop', { id, limit });
const artistAlbums = (id, limit) => callOpAsync('netease.artistAlbums', { id, limit });
const artistAll = (id, max = 300) => callOpAsync('netease.artistAll', { id, max });
const userPlaylists = (uid, limit) => callOpAsync('netease.userPlaylists', { uid, limit });

/** 当前登录账号的 uid；没登录时给出可直接照做的提示 */
const currentUid = () => callOpAsync('netease.currentUid');

/** 我的歌单（不传 uid 就用当前登录账号） */
const myPlaylists = (uid) => callOpAsync('netease.myPlaylists', { uid });
/** 我喜欢的音乐 */
async function likedSongs(uid) {
  return callOpAsync('netease.likedSongs', { uid: uid || await currentUid() });
}
const dailySongs = () => callOpAsync('netease.dailySongs');
const personalFm = () => callOpAsync('fm.personalFm');

/**
 * 把 B 站收藏夹 / 搜索 / 下载库条目统一成「可入队、可试听」的歌曲对象。
 * 约定：duration 一律毫秒（B 站接口给的是秒）；id 用 bili: 前缀，避免和网易数字 id 撞车。
 */
function biliSong(item) {
  if (!item || !item.bvid) throw new Error('缺少 bvid');
  const meta = item.meta || {};
  return {
    id: `bili:${item.bvid}`,
    bvid: item.bvid,
    cid: item.cid || undefined,
    _platform: 'bilibili',
    name: meta.name || item.title || item.bvid,
    artists: [meta.artist || item.upper].filter(Boolean),
    artistText: meta.artist || item.upper || '',
    albumName: meta.album || item.favName || 'B站',
    albumArtist: meta.albumArtist || item.upper || '',
    duration: Math.round((Number(item.duration) || 0) * 1000),
    // B 站图片接口常给 http，统一成 https（AMLL / 浏览器加载更稳）
    cover: String(meta.cover || item.cover || '').replace(/^http:\/\//i, 'https://'),
  };
}

/** 歌词（返回 { lrc, translated, romaji, lyricist, composer }） */
const getLyric = async (id, opts) => {
  const r = await appCtx.ops.run('lyric.get', { id: String(id), ...(opts || {}) });
  // 程序化入口保持旧语义：取不到歌词时返回 null（而不是抛错）
  if (!r.ok) return null;
  return r.data && r.data.lrc ? r.data : null;
};

// ---------- 直链 / 下载 ----------
/**
 * 解析可下载直链。
 * @param {object|string|number} songOrId 歌曲对象或 id
 * @param {{quality?:string, source?:string}} [opts] source 留空 = 自动换源链
 * @returns {Promise<{url:string, source:string, level:string, headers:object}>}
 */
async function getUrl(songOrId, opts = {}) {
  const song = (typeof songOrId === 'object' && songOrId && songOrId.id !== undefined)
    ? songOrId
    : (await toSongs([songOrId]))[0];
  const r = await callOpAsync('url.resolve', {
    song, quality: opts.quality || '', source: opts.source || '',
  });
  log.debug(`直链 ${song.name || song.id} → ${r.source} ${r.level}`);
  return r;
}

/** 默认下载器（带全局事件转发） */
const defaultManager = new downloader.DownloadManager();
for (const ev of TASK_EVENTS) {
  defaultManager.emitter.on(ev, (d) => {
    try { events.emit(ev, d); } catch (e) { /* 监听者自己的异常不影响下载 */ }
  });
}

// 应用装配（与 HTTP 服务共用同一份 ops 用例层）：程序化入口不再绕过配置校验
let lastResolved = { key: '', songs: [] };
const appCtx = require('./app').createApp({
  manager: defaultManager,
  getLastResolved: () => lastResolved,
  setLastResolved: (v) => { lastResolved = v; },
});

/**
 * 下载歌曲（默认等到任务结束才 resolve）。
 * @param {Array|object|string|number} input 歌曲对象/id，可混传
 * @param {object} [opts]
 *   quality      本次音质（standard/higher/exhigh/lossless/hires/jymaster…），留空用配置
 *   source       指定音源（netease/kuwo/kugou/qq/…），留空走自动换源链
 *   force        true = 忽略「已下载」记录，强制重下
 *   subDir       子文件夹名（整专辑下载时用专辑名）
 *   label        任务名（只影响日志/界面显示）
 *   wait         false = 立刻返回任务快照，不等待完成
 *   onEvent      (eventName, payload) => void，逐曲进度回调
 *   signal       AbortSignal，取消任务
 *   manager      自定义 DownloadManager（想隔离任务时用）
 * @returns {Promise<object>} 任务快照 { id, status, total, done, failed, results, errors, skipped }
 */
async function download(input, opts = {}) {
  const songs = await toSongs(input);
  const label = opts.label || '程序化下载';
  // 与 HTTP /api/download 共用 download.create op；自定义 manager 通过 op 参数注入
  const created = callSyncOp('download.create', {
    songs,
    label,
    subDir: opts.subDir || '',
    force: !!opts.force,
    source: opts.source || '',
    quality: opts.quality || '',
    album: !!opts.album,
    cover: opts.cover === false ? false : undefined,
    verify: opts.verify === false ? false : undefined,
    reqId: opts.reqId || '',
    manager: opts.manager,
  });
  const manager = created.manager;
  const taskId = created.taskId;
  log.info(`创建下载任务 ${taskId}：${songs.length} 首${opts.subDir ? ` → ${opts.subDir}/` : ''}`);

  if (opts.wait === false) return manager.get(taskId);

  return new Promise((resolve) => {
    const cleanups = [];
    const finish = () => {
      for (const fn of cleanups) fn();
      resolve(manager.get(taskId) || { id: taskId, status: 'finished' });
    };
    const onDone = (t) => { if (t && t.id === taskId) finish(); };
    const h = (t) => { if (t && t.id === taskId) finish(); };
    manager.emitter.on('task-finished', h);
    cleanups.push(() => manager.emitter.off('task-finished', h));

    if (typeof opts.onEvent === 'function') {
      for (const ev of TASK_EVENTS) {
        const fn = (d) => { try { opts.onEvent(ev, d); } catch (e) { /* 忽略回调异常 */ } };
        manager.emitter.on(ev, fn);
        cleanups.push(() => manager.emitter.off(ev, fn));
      }
    }
    if (opts.signal) {
      const onAbort = () => {
        manager.cancel(taskId);
        log.warn(`任务 ${taskId} 已被调用方取消`);
      };
      if (opts.signal.aborted) onAbort();
      else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => opts.signal.removeEventListener('abort', onAbort));
      }
    }
  });
}

/**
 * 从 ops 统一返回里取出业务数据：{ ok:true, data } 取 data；
 * 自描述结果（op 直接 return { ok:true, index, song } 等，没有 data 字段）原样返回，保留 ok 供调用方判断。
 */
function unwrapOpData(r) {
  if (r && typeof r === 'object' && r.data !== undefined) return r.data;
  return r;
}

/** 调用同步 ops 并取出 data（失败抛错，供程序化 API 保持原有异常语义） */
function callSyncOp(name, params) {
  const r = appCtx.ops.runSync(name, params);
  if (!r.ok) throw new Error(r.error || `操作 ${name} 失败`);
  return unwrapOpData(r);
}

/** 调用 ops 并保留 {ok,error,...} 原始返回（给需要自己判断失败的调用方） */
function rawOp(name, params) {
  return appCtx.ops.runSync(name, params);
}

/** 异步版 rawOp：保留 {ok,error,...}，不把业务失败变成异常 */
function rawOpAsync(name, params) {
  return appCtx.ops.run(name, params);
}

/** 调用异步 ops 并取出 data（失败抛错，供程序化 API 保持原有异常语义） */
async function callOpAsync(name, params) {
  const r = await appCtx.ops.run(name, params);
  if (!r.ok) {
    const err = new Error(r.error || `操作 ${name} 失败`);
    err.code = r.code;
    if (r.unavailable) err.unavailable = true;
    throw err;
  }
  return unwrapOpData(r);
}

/**
 * 队列上一首 / 下一首（异步 op）。
 * 到队首/队尾且未开循环时 op 返回 { ok:false, reason:'no-more' }（不是错误，是正常边界）——
 * 原样把 { ok:false, reason } 交还调用方（CLI 据此提示「已经是最后一首」），其余失败才抛错。
 */
async function stepQueueOp(name, opts) {
  const r = await rawOpAsync(name, { opts: opts || {} });
  if (r && r.ok) return unwrapOpData(r);
  if (r && r.reason) return { ok: false, reason: r.reason };
  const err = new Error((r && r.error) || `操作 ${name} 失败`);
  if (r && r.code) err.code = r.code;
  throw err;
}

/** 任务查询/取消（走 ops/tasks/*） */
const tasks = {
  list: () => callSyncOp('tasks.list', {}).tasks,
  get: (id) => { const r = appCtx.ops.runSync('tasks.get', { id }); return r.ok ? (r.data && r.data.task) : null; },
  cancel: (id) => { const r = appCtx.ops.runSync('tasks.cancel', { id }); return !!(r.ok && r.data && r.data.cancelled); },
  resume: (id) => { const r = appCtx.ops.runSync('tasks.resume', { id }); return !!(r.ok && r.data && r.data.resumed); },
  manager: defaultManager,
};

// ---------- 音源 / 库 / 配置 ----------
const library = {
  list: () => callSyncOp('library.list', {}).items,
  find: (id) => callSyncOp('library.find', { id }),
  has: (id) => callSyncOp('library.has', { id }),
  remove: (id) => { const r = appCtx.ops.runSync('library.remove', { id }); return !!(r.ok && r.data); },
  stats: () => callSyncOp('library.stats', {}),
  importFromDisk: () => callSyncOp('library.importFromDisk', {}),
  relabel: (limit = 30) => callSyncOp('library.relabel', { limit }),
};

const errors = {
  list: () => callSyncOp('errors.list', {}).items,
  find: (id) => callSyncOp('errors.find', { id }),
  remove: (id) => {
    // 兼容旧返回：存在并删除成功 true，不存在 false
    const r = appCtx.ops.runSync('errors.remove', { id });
    return !!(r.ok && r.data && r.data.removed);
  },
  removeMany: (ids) => callSyncOp('errors.remove', { ids }).removed,
  clear: () => { appCtx.ops.runSync('errors.remove', { all: true }); },
  stats: () => callSyncOp('errors.stats', {}),
};

const configApi = {
  get: () => callSyncOp('config.get', {}),
  /**
   * 局部更新配置并落盘，返回新配置。例：set({ quality:'lossless', concurrency:4 })
   * 走 ops/config/set（与网页 /api/config 同一套校验/归一化入口，不再直接 config.save 开后门）。
   */
  set: (patch) => {
    if (!patch || typeof patch !== 'object') throw new Error('config.set 需要一个对象');
    const r = appCtx.ops.runSync('config.set', { patch, mode: 'api' });
    if (!r.ok) throw new Error(r.error || '配置写入失败');
    log.info(`配置已更新：${Object.keys(patch).join(', ')}`);
    return config.load();
  },
  path: config.CONFIG_PATH,
  defaults: config.DEFAULTS,
  root: config.ROOT,
};

// ---------- HTTP 服务（按需加载，纯下载时不必拉起 express） ----------
const server = {
  _mod: null,
  load() {
    if (!this._mod) this._mod = require('./server.js');
    return this._mod;
  },
  /** @param {{port?:number, host?:string, quiet?:boolean}} [opts] */
  start: (opts) => server.load().start(opts),
  stop: () => (server._mod ? server._mod.stop() : Promise.resolve({ ok: true })),
  expressApp: () => server.load().app,
  port: () => (server._mod ? server._mod.currentPort() : 0),
};

// ---------- 日志 ----------
const loggerApi = {
  recent: (opts) => logger.recent(opts),
  stats: () => logger.stats(),
  setLevel: (lv) => logger.setLevel(lv),
  level: () => logger.currentLevel(),
  clear: () => logger.clear(),
  subscribe: (fn) => logger.subscribe(fn),
  child: (mod) => logger.child(mod),
  /** 把**本进程**的 console.* 也收进日志缓冲（库默认不动别人的 console，需要时显式开） */
  hookConsole: () => logger.hookConsole(),
  setConsoleMuted: (v) => logger.setConsoleMuted(v),
  log: (...a) => logger.child('api').info(a.join(' ')),
};

// ---------- 播放队列（CLI 播放列表）与试听磁盘缓存 ----------
const queueApi = {
  /** 队列快照：{ mode, modeText, index, total, loop, autoNext, current, items } */
  snapshot: () => callSyncOp('queue.snapshot', {}),
  list: () => callSyncOp('queue.list', {}),
  /** TUI 状态栏用的紧凑信息 */
  now: () => callSyncOp('queue.now', {}),
  /** 队列已播时长 / 总时长（ms）：{ playedMs, totalMs } */
  timeInfo: (positionMs) => callSyncOp('queue.timeInfo', { positionMs }),
  /**
   * 加入队列。
   * @param {Array|object} songs 歌曲或数组
   * @param {{at?:'end'|'next'|number, dedupe?:boolean}} [opts]
   */
  add: (songs, opts) => callSyncOp('queue.add', { songs, ...(opts || {}) }),
  /** 清空队列；opts.stop=true 时同时停止播放 */
  clear: (opts) => callSyncOp('queue.clear', { stop: !!(opts && opts.stop) }),
  removeAt: (i) => callSyncOp('queue.removeAt', { index: i }),
  remove: (uid) => callSyncOp('queue.remove', { uid }),
  /** 播放队列第 i 首（0 基）。queue.play / next / prev 会等解析与起播完成，是异步操作，必须走 ops.run() */
  play: (i) => callOpAsync('queue.play', { index: i }),
  /** 只移动「当前项」指针，不重新起播 */
  focus: (i) => callSyncOp('queue.focus', { index: i }),
  next: (opts) => stepQueueOp('queue.next', opts),
  prev: (opts) => stepQueueOp('queue.prev', opts),
  /** 播放模式：'sequence' | 'reverse' | 'shuffle'（也认 seq/rev/random/顺序/倒序/随机） */
  setMode: (m) => callSyncOp('queue.setMode', { mode: m }),
  setLoop: (v) => callSyncOp('queue.setLoop', { value: v }),
  setAutoNext: (v) => callSyncOp('queue.setAutoNext', { value: v }),
  /** 立即把队列写盘（默认 500ms 防抖，进程退出时也会自动写） */
  flush: () => callSyncOp('queue.flush', {}),
  /** 订阅 change（队列变化）/ error / end */
  on: (ev, fn) => queue.on(ev, fn),
  off: (ev, fn) => queue.off(ev, fn),
};

// ---------- 私人FM推送 ----------
const fmApi = {
  /** 一键开台：拉一批入列 + 开自动续推（play=false 不立即播） */
  start: (opts) => callOpAsync('fm.start', { play: !(opts && opts.play === false) }),
  /** 关闭自动续推（队列不动） */
  stop: () => callSyncOp('fm.stop', {}),
  /** 续推状态：{ enabled, threshold, upcoming, total, totalPushed, lastPushAt, pushing } */
  status: () => callSyncOp('fm.status', {}),
  /** 手动再推一批（不打断播放） */
  push: () => callOpAsync('fm.push', {}),
  /** 私人FM垃圾桶（不喜欢，短期内不再推） */
  trash: (id) => callOpAsync('fm.trash', { id, time: 25 }),
  /** 订阅续推开关变化 */
  on: (ev, fn) => appCtx.fm.on(ev, fn),
  off: (ev, fn) => appCtx.fm.off(ev, fn),
};

const audioCacheApi = {
  /** { enabled, dir, count, songs, size, maxMB, byLevel, counters, human, maxHuman } */
  stats: () => callSyncOp('audioCache.stats', {}),
  /** 清空全部试听缓存 */
  clear: () => callSyncOp('audioCache.clear', {}),
  /** 按容量上限淘汰最久未访问的文件 */
  prune: (opts) => callSyncOp('audioCache.prune', { opts: opts || {} }),
  remove: (songOrId) => callSyncOp('audioCache.remove', { song: songOrId }),
  /** 查某首歌是否已有缓存文件，返回绝对路径或 '' */
  lookup: (song, level) => callSyncOp('audioCache.lookup', { song, level }),
  dir: () => audioCache.dir(),
  settings: () => callSyncOp('audioCache.settings', {}),
};

// ---------- 试听 / AMLL Player ----------
const previewApi = {
  /** 开始试听：返回 { sid, streamUrl, directUrl, level, source, local, durationMs, lyric } */
  start: (song, opts) => callOpAsync('preview.start', { song, ...(opts || {}) }),
  /** 播放一首歌（CLI/程序调用）：解析 + 本机 ffplay 出声（有页面时同步 UI） */
  play: (song, opts) => callOpAsync('preview.play', { song, ...(opts || {}) }),
  stop: () => callSyncOp('preview.stop', {}),
  status: () => callSyncOp('preview.status', {}),
  /** 紧凑快照：{ active, name, playing, positionMs, durationMs, volume, clients, amll } */
  now: () => preview.now(),
  pause: (opts) => rawOp('preview.pause', {}),
  resume: (opts) => rawOpAsync('preview.resume', {}),
  /** 播放/暂停切换 */
  toggle: (opts) => rawOpAsync('preview.toggle', {}),
  /** 跳转进度（毫秒） */
  seek: (ms, opts) => callOpAsync('preview.seek', { positionMs: ms }),
  /** 音量 0~1（同时同步给 AMLL Player） */
  setVolume: (v, opts) => callOpAsync('preview.volume', { volume: v }),
  /** 进度同步（若已连 AMLL，会同时推给它） */
  progress: (positionMs, playing = true) => callSyncOp('preview.progress', { positionMs, playing }),
  /** 同曲从头再播时手动记一次（队列里重复点当前曲） */
  notePlayed: () => callSyncOp('preview.notePlayed', {}),
  /**
   * 切当前试听这首的动态封面版本（apple / spotify）：
   * 主文件重新指过去，AMLL 的首帧也跟着换。
   * 这个之前漏在包装对象外面了 —— CLI 的 /cover pick 一直调不到。
   */
  setAmllCoverVersion: (ver) => callSyncOp('preview.setAmllCoverVersion', { version: ver }),
  /** AMLL：手动重连 / 发一条测试状态 */
  reconnectAmll: (opts) => callSyncOp('preview.reconnectAmll', { opts: opts || {} }),
  testAmll: () => callSyncOp('preview.testAmll', {}),
  /** 取上游音频流描述（含 Range 处理），一般直接把 streamUrl 交给播放器即可 */
  openStream: (range) => callSyncOp('preview.openStream', { range }),
  /** 订阅试听状态/指令：state（每秒）/command（远端控制） */
  on: (ev, fn) => preview.on(ev, fn),
  off: (ev, fn) => preview.off(ev, fn),
  /** AMLL Player 连接器（AMLL WebSocket Protocol V2） */
  amll: {
    status: () => callSyncOp('amll.status', {}),
    connect: (url, opts) => callSyncOp('amll.connect', { url, opts: opts || {} }),
    /** 强制断开并重连（旧连接/退避计时器全部作废） */
    reconnect: (opts) => callSyncOp('amll.reconnect', { opts: opts || {} }),
    disconnect: (opts) => callSyncOp('amll.disconnect', { opts: opts || {} }),
    setMusic: (s) => amll.setMusic(s),
    setCover: (url) => amll.setCover(url),
    setLyric: (lrc, opts) => amll.setLyric(lrc, opts),
    progress: (ms) => amll.progress(ms),
    paused: () => amll.paused(),
    resumed: () => amll.resumed(),
    /** 让 AMLL 那边调音量（0~1）。没连接时返回 false */
    setVolume: (v) => amll.setVolume(v),
    /** 把 AMLL 的显示清空（歌名/歌词/封面/进度都推空 + 暂停） */
    clear: (opts) => callSyncOp('amll.clear', { opts: opts || {} }),
    /** 退出前收尾：清空显示 → 等帧发完 → 断开 */
    shutdownClear: (waitMs) => amll.shutdownClear(waitMs),
    /** 发任意控制指令：pause/resume/forwardSong/backwardSong/setVolume/seekPlayProgress… */
    sendCommand: (cmd) => amll.sendCommand(cmd),
    /** LRC → AMLL structured lines（自己拼协议时可用） */
    lrcToStructured: (lrc, opts) => amll.lrcToStructured(lrc, opts),
    on: (ev, fn) => amll.on(ev, fn),
    off: (ev, fn) => amll.off(ev, fn),
  },
};

module.exports = {
  // 搜索与详情
  search, searchPlatform, sources, songDetail,
  album, playlist, artistTop, artistAlbums, artistAll, userPlaylists, myPlaylists, dailySongs, personalFm, likedSongs, getLyric,
  biliSong,
  // 直链与下载
  getUrl, download, tasks, events,
  // 试听（后端取链 + 本机 ffplay 出声）、播放队列与缓存
  preview: previewApi,
  queue: queueApi,
  fm: fmApi,
  audioCache: audioCacheApi,
  // 一起听（双人房 / 多人房）：CLI 等进程内调用方订阅 chat / state / chat-status / play-event / multi-state
  listenTogether: appCtx.listenTogether,
  // 动态封面（Apple Music 动态专辑图 / Spotify Canvas）
  dynamicCover: require('./lib/dynamic-cover'),
  // 数据与配置
  library, errors, config: configApi,
  // 底层模块（需要更细粒度时直接用）
  netease, qishui, platforms, downloader, multisource, unm, ncm, bili, biliLibrary, accounts, cache, store, logger: loggerApi,
  // HTTP 服务
  server,
  // ops 用例层（与 WebUI 共用同一套操作定义；registry.run(name, params)）
  ops: appCtx.ops,
  // 原始 logger（给 CLI 用）
  _logger: logger,
};
