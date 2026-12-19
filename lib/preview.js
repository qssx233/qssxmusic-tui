'use strict';
/**
 * 试听会话（"后端出声"）：后端负责取链、流式代理、状态广播，声音由本机 ffplay 输出，
 * 浏览器 <audio> 不再出声，只作为遥控器（播放/暂停/进度/音量）。
 *
 * 为什么不在网页里放 `resolved.url` / 用 <audio>：
 *   - 网易 CDN 校验 Referer，直连经常 403；
 *   - 签名链接有有效期，页面放久了再点就废；
 *   - 用户要求「播放不走浏览器」，声音应由后端本机驱动声卡（ffplay）。
 * 由后端 `/api/preview/stream?sid=…` 代理（供 CLI/外部拉流用），并透传 Range。
 * 出声引擎见 lib/player.js（spawn ffplay -nodisp -autoexit）。
 *
 * 同时把播放状态推给 AMLL Player（lib/amll.js）：
 *   setMusic / setCover / setLyric / progress / paused / resumed，
 *   并接收 AMLL 的 command（暂停、恢复、seek、上一首、下一首）交给本地播放器执行。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const config = require('./config');
const store = require('./store');
const audioCache = require('./audio-cache');
const bili = require('./bili');
const biliLibrary = require('./bili-library');
const { fetchLyrics, localLyricFor } = require('./lyrics');
const ttml = require('./ttml');
const ttmlDb = require('./ttml-db');
const amll = require('./amll');
const dynamicCover = require('./dynamic-cover');
const player = require('./player');
const { resolveUrl, guessExt } = require('./downloader');
const logger = require('./logger');

const log = logger.child('preview');

// 会话最长存活（期间 URL 复用；过期后 stream 请求会重新解析）
const SESSION_TTL = 30 * 60 * 1000;
// 直链保守有效期：暂停超过这个时长再续播，先重新解析签名，避免 ffplay 拿废链接起播
const URL_TTL_MS = 10 * 60 * 1000;

/**
 * F7：给试听会话补上「逐字歌词」。
 * 优先级：本地同名 .ttml → 平台歌词里已有的逐字标签（汽水 QRC）→ AMLL TTML DB → 普通 LRC。
 * preview.lyricSource=netease-first 时只在平台没有歌词时才去 TTML DB 兜底。
 */
async function resolveWordLyric(song, localPath, lyrics, cfg) {
  const pv = cfg.preview || {};
  const ttmlFirst = pv.lyricSource !== 'netease-first';
  const candidates = [];
  if (song && song.id != null) {
    try {
      const rec = store.find(String(song.id));
      if (rec && rec.lrcRel) {
        const abs = store.absOf(rec.lrcRel);
        candidates.push(abs.replace(/\.lrc$/i, '.ttml'));
      }
      if (rec && rec.rel) candidates.push(store.absOf(rec.rel).replace(/\.[^.\\/]+$/, '.ttml'));
    } catch (e) { /* 库里没有记录就跳过 */ }
  }
  if (localPath) candidates.push(String(localPath).replace(/\.[^.\\/]+$/, '.ttml'));
  const local = ttml.readLocalTtml(candidates);
  let word = local;
  const wantRemote = ttmlFirst || !lyrics || !lyrics.lrc;
  if (!word && wantRemote && /^\d+$/.test(String(song && song.id))) {
    word = await ttmlDb.fetchFor(song.id, {
      mirrors: pv.ttmlMirrors,
      timeoutMs: pv.ttmlTimeoutMs,
    });
  }
  if (word) {
    const base = lyrics || {};
    const lrc = base.lrc || ttml.linesToLrc(word.lines);
    return {
      ...base,
      lrc,
      ttml: word.raw,
      ttmlLines: word.lines,
      ttmlSource: word.source,
      ttmlMirror: word.mirror || word.path || '',
      source: word.source || base.source || 'ttml',
    };
  }
  // 汽水 QRC 转换出的增强 LRC：<00:12.34>词<00:12.80>词 —— 已经是逐字时间，直接用
  if (lyrics && lyrics.lrc) {
    const enhanced = ttml.parseEnhancedLrc(lyrics.lrc);
    if (enhanced) return { ...lyrics, wordLines: enhanced.lines, wordSource: enhanced.source };
  }
  return lyrics;
}

class PreviewManager extends EventEmitter {
  constructor() {
    super();
    this.session = null;     // 单会话：{ sid, song, url, headers, level, source, durationMs, ... }
    this.positionMs = 0;
    this.playing = false;
    // 0~1，本机 ffplay 的实际音量（AMLL 那边改也会同步过来）。
    // 从配置恢复，重启后不会莫名回到 100% 和 AMLL 对不上。
    this.volume = 1;
    try {
      const saved = Number((config.load().preview || {}).volume);
      if (Number.isFinite(saved)) this.volume = Math.max(0, Math.min(1, saved));
    } catch (e) { /* 配置坏了就用默认 100% */ }
    this._volSaveTimer = null;   // 音量落盘防抖（拖滑块时别写几十次盘）
    this.pageClients = 0;    // 挂着 /api/preview/events 的页面数（0 = 没有能出声的地方）
    this.startedAt = Date.now();
    this.playedCount = 0;    // 本次进程实际起播的歌曲数（/about 用；不落盘）
    this.log = log;
    this._recoverTried = false;   // 每首歌只做一次「提前结束→续播」抢救
    this._retryAt = 0;            // 上次异常重试时间（30s 内不重复重试）
    this._prefetching = new Set(); // 正在预缓存的歌曲 id（切歌风暴时不重复下载）
    this._coverFetching = new Set(); // 正在抓动态封面的歌曲 id

    // AMLL 回传的指令 → 广播给网页（SSE）
    amll.on('command', (cmd) => this._onAmllCommand(cmd));
    // 重连成功后把当前会话整体重推（歌曲/封面/歌词/进度/播放状态）
    amll.on('ready', () => this._replayToAmll());
    // AMLL Player 自己广播的音量 / 暂停 / 进度 → 同步给页面
    amll.on('peer-volume', (v) => this._onPeerVolume(v));
    amll.on('peer-playing', (p) => this._onPeerPlaying(p));
    amll.on('peer-progress', (ms) => this._onPeerProgress(ms));

    // 本地播放器（ffplay）结束 / 报错 / 进度 → 同步状态给页面与 AMLL
    player.on('end', (info) => this._onPlayerEnd(info));
    player.on('error', (e) => this._onPlayerError(e));
    player.on('state', () => {
      // player 内部状态变化（进度/播放态）→ 同步到本会话，再广播给页面
      const ps = player.status();
      this.positionMs = ps.positionMs;
      this.playing = ps.playing;
      // 同步给 AMLL（否则 AMLL 的进度条不动）
      if (this.session) {
        try { amll.progress(this.positionMs); } catch (e) { /* 忽略 */ }
      }
      this.emit('state', this.status());
    });
  }

  /**
   * 有多少页面挂着 SSE。
   * 用独立计数而不是 listenerCount('command')：程序化调用也可能监听 command，
   * 那不算「有地方出声」，会误报。
   */
  clients() {
    return this.pageClients;
  }

  /** 同曲从头再播（队列里点当前这首）也算听了一首 */
  notePlayed() {
    this.playedCount++;
    return this.playedCount;
  }

  status() {
    const s = this.session;
    const ps = player.status();
    return {
      active: !!s,
      sid: s ? s.sid : '',
      reqId: s ? (s.reqId || '') : '',
      playing: this.playing,
      positionMs: Math.round(this.positionMs),
      // _platform 透传给一起听等下游做「仅网易云歌曲才同步」的平台判定（汽水/B站/第三方没有网易 id）
      song: s ? { id: s.song.id, name: s.song.name, artist: s.song.artistText || '', album: s.song.albumName || '', _platform: s.song._platform || '' } : null,
      level: s ? s.level : '',
      source: s ? s.source : '',
      trial: !!(s && s.trial),
      trialEndMs: s ? (Number(s.trialEndMs) || 0) : 0,
      local: s ? !!s.localPath : false,
      localFrom: s ? (s.localFrom || '') : '',
      durationMs: s ? s.durationMs : 0,
      streamUrl: s ? s.streamUrl : '',
      volume: this.volume,
      playedCount: this.playedCount,
      clients: this.clients(),
      amll: amll.status(),
      player: ps,
    };
  }

  /**
   * 开始试听。
   * @param {object} song 归一化歌曲（id/name/artistText/albumName/duration/cover/artists）
   * @param {object} [opts] { quality, source }
   */
  async start(song, opts = {}) {
    if (!song) throw new Error('缺少歌曲信息');
    // B 站视频用 bvid 当身份：前端/CLI 可能只传 bvid，这里补齐统一 id
    const bvid = song.bvid || (String(song.id || '').startsWith('bili:') ? String(song.id).slice(5) : '');
    const isBili = !!bvid || song._platform === 'bilibili';
    if (isBili && bvid && song.id == null) song = { ...song, id: `bili:${bvid}` };
    if (!song.id) throw new Error('缺少歌曲信息');

    // 同一首再次播放 = 复用会话，不重复解析（省签名次数）
    // 但如果当前是暂停状态，必须真的把 ffplay 拉起来 —— 以前这里只把 playing 置 true，
    // 结果「暂停后再点播放」看着在播、却没声音（状态和出声进程脱节）。
    if (this.session && String(this.session.song.id) === String(song.id)) {
      this.session.pickedAt = Date.now();
      if (!player.isActive()) {
        // 走统一入口：会先按需续期直链，再按当前进度续播
        const r = await this.resume({ from: 'reuse' });
        if (!r.ok) this.log.warn(`续播失败：${r.error}`);
        this.log.info(`继续播放：${this.session.song.name}（复用会话）`);
      } else {
        this.playing = true;
      }
      this.emit('state', this.status());
      return this._payload();
    }

    const cfg = config.load();
    const quality = String(opts.quality || (cfg.preview && cfg.preview.quality) || 'exhigh');
    const source = String(opts.source || '');
    const t0 = Date.now();

    // 已下载过的歌：直接播本地文件，零延迟也不吃流量
    // （网易曲查 store，B 站曲查 bili-library）
    let localPath = '';
    let localFrom = '';      // store = 正式下载的成品；bili = B 站下载库；cache = 试听磁盘缓存
    if (isBili && bvid) {
      try {
        const rec = biliLibrary.list().find((x) => String(x.bvid) === String(bvid) && x.fileRel && biliLibrary.fileExists(x.fileRel));
        if (rec) { localPath = biliLibrary.absOf(rec.fileRel); localFrom = 'bili'; }
      } catch (e) { /* 忽略 */ }
    } else {
      try {
        const rec = store.find(String(song.id));
        const abs = rec && store.absOf(rec.rel);
        if (abs && fs.existsSync(abs)) { localPath = abs; localFrom = 'store'; }
      } catch (e) { /* 忽略 */ }
    }
    // 试听缓存命中：同样直接本地起播（音质不精确匹配也先用，省一次解析和流量）
    if (!localPath) {
      try {
        const hit = audioCache.lookup(song, quality);
        if (hit) { localPath = hit; localFrom = 'cache'; }
      } catch (e) { /* 缓存索引坏了不影响播放 */ }
    }

    let resolved = null;
    if (!localPath) {
      if (isBili) {
        // B 站：DASH 里取最高码率音频（无损/杜比/192K…），合流视频也能被 ffplay 抽出音轨
        let cid = song.cid;
        if (!cid) {
          const info = await bili.videoInfo(bvid);
          cid = info.cid;
          if (!Number(song.duration) && info.duration) song.duration = info.duration * 1000;
          if (!song.cover && info.cover) song.cover = info.cover;
        }
        const audio = await bili.playUrl(bvid, cid);
        resolved = {
          url: audio.url,
          source: 'bilibili',
          level: audio.qualityLabel || '音频',
          headers: audio.headers || {},
          ext: audio.ext || '',
        };
      } else {
        // 试听允许降级到官方试听片段（非黑胶 VIP 账号对 VIP 曲只能拿到 30s freeTrialInfo）：
        // 换源全部失败时先播片段，而不是抛「无可用音源」让一起听跟随把这首歌跳过。
        // 下载路径不传 allowTrial，仍然严格拒绝片段。
        resolved = await resolveUrl(song, source, quality, { allowTrial: true });
      }
      if (!resolved || !resolved.url) throw new Error('没有拿到可播放的链接');
    }

    // 歌词：B 站视频不一定就是那首歌，按标题去匹配网易云很容易「歌词对不上」，
    // 所以 B 站曲一律不配词；AMLL 那边会显式清空（见 _pushToAmll），
    // 否则它会一直留着上一首的歌词，切到 B 站后看起来就是「歌词不匹配」。
    //
    // 精确匹配：本地有这首歌**自己的** .lrc（store 记录的 lrcRel / 同名音频旁的 .lrc）就先用它 ——
    // 那可能已经被歌词校准 / 歌曲自检修过偏移或换过词，重新在线拉一份旧的只会把错的推给 AMLL。
    // 没有本地 .lrc 才在线取（且只认同源：非网易数字 id 不再去问网易，避免串到别的歌）。
    // 起播优先（切歌提速）：本地 .lrc 同步读（纯文件读取，微秒级）；
    // 在线 LRC / TTML 逐字歌词放到播放起来之后的后台任务里取（见 _loadLyricsAsync），
    // 取到再推给 AMLL 并刷新状态 —— 歌词接口慢/超时不再拖住 ffplay 起播。
    let lyrics = null;
    let lyricsFromLocal = false;
    if (!isBili) {
      try {
        const local = localLyricFor(song, localPath);
        if (local) {
          lyrics = local;
          lyricsFromLocal = true;
          this.log.info(`试听歌词：${song.name} · 本地 LRC 精确匹配（${local.file}）`);
        }
      } catch (e) { /* 没歌词也能听 */ }
    }

    const sid = crypto.randomBytes(9).toString('hex');
    const durationMs = Math.round(Number(song.duration) || 0);
    const trial = !!(resolved && resolved.trial);
    const trialEndMs = trial ? (Number(resolved.trialEndMs) || 30000) : 0;
    this.session = {
      sid, song, localPath, localFrom,
      // 链路号：试听会话也带上，日志/状态里能和下发它的请求对上
      reqId: String(opts.reqId || ''),
      // 起播来源：listen = 一起听跟随（试听片段播完时不能自动下一首，否则会被误当成「跳过这首歌」）
      origin: String(opts.origin || ''),
      url: resolved ? resolved.url : '',
      headers: (resolved && resolved.headers) || {},
      level: resolved ? resolved.level : 'local',
      source: resolved ? resolved.source : 'local',
      // trial = 官方仅返回试听片段（非黑胶 VIP）；trialEndMs 是片段时长
      trial,
      trialEndMs,
      ext: localPath ? path.extname(localPath) : ((resolved && resolved.ext) || guessExt(resolved.url, '', resolved.level)),
      lyrics,
      durationMs,
      streamUrl: `/api/preview/stream?sid=${sid}`,
      createdAt: Date.now(),
      pickedAt: Date.now(),
      resolvedAt: Date.now(),   // 直链签发时间（判断签名是否过期用）
      resolveMs: Date.now() - t0,
    };
    this.playedCount++;          // 新会话 = 真正起播了一首新歌
    // /restart 恢复：从指定进度起播（默认 0，不影响其它调用方）
    let startMs = Math.max(0, Math.round(Number(opts.positionMs) || 0));
    if (trial) {
      // 试听片段只有 trialEndMs 这么长：起播点超出片段长度时从头播（而不是 seek 到片段外秒结束）
      if (startMs >= trialEndMs - 1000) startMs = 0;
      startMs = Math.min(startMs, Math.max(0, trialEndMs - 1000));
      this.positionMs = startMs;
    } else {
      this.positionMs = durationMs ? Math.min(startMs, durationMs) : startMs;
    }
    this.playing = true;
    this._recoverTried = false;
    this._retryAt = 0;

    // 出声交给本地 ffplay（后端声卡），浏览器只做遥控器
    try {
      const track = {
        url: localPath || this.session.url,
        headers: this.session.headers,
        local: !!localPath,
        durationMs,
      };
      player.play(track, { startMs: this.positionMs, volume: this.volume });
    } catch (e) {
      this.log.warn(`本地播放器启动失败，回退到网页出声：${e.message}`);
    }

    // 后台缓存：把这次解析出的直链顺手存一份，下次同一首直接本地起播（失败不影响播放）
    if (!localPath && this.session.url) {
      audioCache.saveFromUrl(song, {
        level: this.session.level,
        url: this.session.url,
        headers: this.session.headers,
        ext: this.session.ext,
        keep: localPath ? [localPath] : [],
      }).catch(() => { /* 忽略 */ });
    }

    // 一边播这首，一边把队列里的下一首解析+下载好；切到它时 lookup 直接命中本地文件
    this._prefetchNext(quality, source, localPath);

    // 推给 AMLL Player
    this._pushToAmll();

    // 试听时顺手抓一份动态封面（config.dynamicCover.previewFetch）
    // 抓下来 AMLL 才有首帧可用，SPW 那边也能直接看到
    this._maybeFetchCover(song);

    // 歌词后台加载：在线 LRC → TTML 逐字（本地已命中 LRC 时只补逐字）；完成后只更新歌词，不动播放
    if (!isBili) this._loadLyricsAsync(song, localPath, cfg, sid, lyrics, lyricsFromLocal);

    const localNote = localFrom === 'store' ? '（本地文件）'
      : localFrom === 'bili' ? '（B站下载库）'
        : localFrom === 'cache' ? '（试听缓存）' : '';
    this.log.info(`试听开始：${song.name} · ${this.session.source}/${this.session.level}`
      + `${trial ? '（试听片段）' : ''}`
      + `${localNote} · 后端出声${player.isActive() ? '（ffplay）' : ''} · 解析 ${this.session.resolveMs}ms`);
    if (trial) {
      this.log.warn(`非黑胶 VIP：官方只返回 ${Math.round(trialEndMs / 1000)}s 试听片段，换源未匹配到整曲，先播试听片段（${song.name}）`);
    }
    this.emit('state', this.status());
    return this._payload();
  }

  /**
   * 后台取歌词（不阻塞起播）。
   * hadLocalLrc=true 时已有本地精确 LRC：跳过在线 LRC，只补 TTML / 增强 LRC 逐字行。
   * 取完若会话已切走（sid 不同）直接丢弃；否则更新 session.lyrics 并把歌词推给 AMLL（不重推整份状态）。
   */
  async _loadLyricsAsync(song, localPath, cfg, sid, initialLyrics, hadLocalLrc) {
    let lyrics = initialLyrics || null;
    if (!hadLocalLrc) {
      try {
        lyrics = await fetchLyrics(song, { mergeTranslation: cfg.mergeTranslation !== false });
        if (lyrics && lyrics.lrc) this.log.info(`试听歌词：${song.name} · 在线（${lyrics.source || song._platform || 'netease'}）`);
      } catch (e) { /* 没歌词也能听 */ }
    }
    // F7：补逐词歌词。TTML 站挂了/超时都静默退回原来的 LRC，不影响播放。
    try {
      const withWord = await resolveWordLyric(song, localPath, lyrics, cfg);
      if (withWord) {
        lyrics = withWord;
        if (lyrics && lyrics.ttmlLines) this.log.info(`试听逐词歌词：${song.name} · ${lyrics.ttmlSource || 'ttml'}`);
      }
    } catch (e) { /* 逐词是锦上添花，失败保留原歌词 */ }
    const cur = this.session;
    if (!cur || cur.sid !== sid) return;   // 已经切到别的歌：丢弃旧结果
    cur.lyrics = lyrics;
    if (lyrics) {
      try { amll.setWordLyric(lyrics, { durationMs: cur.durationMs }); } catch (e) { /* AMLL 没连不影响 */ }
    }
    this.emit('state', this.status());
  }

  /**
   * 预缓存下一首：起播当前曲后立刻解析下一首并落盘。
   * 已有本地文件（下载库 / 缓存 / 正在播的）就跳过，避免重复下载。
   * 全程后台，失败只记 debug，不影响当前播放。
   */
  _prefetchNext(quality, source, keepPath) {
    const cfg = config.load();
    if (cfg.cache && cfg.cache.audio === false) return;
    let next = null;
    try {
      const queue = require('./queue');
      const idx = queue.peekNextIndex();
      if (idx >= 0) { const it = queue.list()[idx]; next = it && it.song; }
    } catch (e) { return; }
    if (!next || next.id == null) return;
    if (this.session && String(next.id) === String(this.session.song.id)) return;
    const key = String(next.id);
    if (this._prefetching.has(key)) return;
    if (audioCache.has(next)) return;      // 缓存里已经有一份
    try {
      const rec = store.find(key);
      const abs = rec && store.absOf(rec.rel);
      if (abs && fs.existsSync(abs)) return;
    } catch (e) { /* 忽略 */ }
    const bvid = next.bvid || (String(next.id || '').startsWith('bili:') ? String(next.id).slice(5) : '');
    if (bvid) {
      try {
        const rec = biliLibrary.list().find((x) => String(x.bvid) === String(bvid) && x.fileRel && biliLibrary.fileExists(x.fileRel));
        if (rec) return;
      } catch (e) { /* 忽略 */ }
    }

    this._prefetching.add(key);
    (async () => {
      let resolved = null;
      if (bvid) {
        let cid = next.cid;
        if (!cid) { const info = await bili.videoInfo(bvid); cid = info.cid; }
        const audio = await bili.playUrl(bvid, cid);
        resolved = { url: audio.url, headers: audio.headers || {}, level: audio.qualityLabel || '音频', ext: audio.ext || '' };
      } else {
        resolved = await resolveUrl(next, source, quality);
      }
      if (!resolved || !resolved.url) return;
      await audioCache.saveFromUrl(next, {
        level: resolved.level, url: resolved.url, headers: resolved.headers,
        ext: resolved.ext || guessExt(resolved.url, '', resolved.level),
        delayMs: 0,                       // 预取不排队，立刻下
        keep: keepPath ? [keepPath] : [],
      });
      this.log.debug(`下一首已预缓存：${next.name}`);
    })()
      .catch((e) => this.log.debug(`预缓存下一首失败（不影响播放）：${next.name} · ${e.message}`))
      .finally(() => this._prefetching.delete(key));
  }

  /**
   * 批量预缓存（一起听「同步房间歌单」后调用）：按顺序解析直链并落试听缓存。
   * 已有本地文件（下载库 / 试听缓存）或正在预取的歌跳过；串行逐首（避免并发刷接口被风控）。
   * @param {Array|object} songs
   * @param {{quality?:string, source?:string, limit?:number}} [opts]
   * @returns {Promise<{ok:boolean, total:number, cached:number, skipped:number, failed:number, items:Array<{id:string,name:string,status:string}>}>}
   */
  async precacheSongs(songs, opts = {}) {
    const list = (Array.isArray(songs) ? songs : [songs]).filter((s) => s && s.id != null);
    const out = { ok: true, total: list.length, cached: 0, skipped: 0, failed: 0, items: [] };
    const cfg = config.load();
    if (cfg.cache && cfg.cache.audio === false) return { ...out, ok: false, skipped: true, reason: 'cache-off' };
    const quality = String(opts.quality || (cfg.preview && cfg.preview.quality) || 'exhigh');
    const source = String(opts.source || '');
    const limit = Number(opts.limit) > 0 ? Math.min(list.length, Math.round(Number(opts.limit))) : list.length;
    for (const song of list.slice(0, limit)) {
      const key = String(song.id);
      const name = song.name || key;
      const done = (status) => out.items.push({ id: key, name, status });
      if (audioCache.has(song)) { out.skipped++; done('cached'); continue; }
      try {
        const rec = store.find(key);
        const abs = rec && store.absOf(rec.rel);
        if (abs && fs.existsSync(abs)) { out.skipped++; done('local'); continue; }
      } catch (e) { /* 忽略 */ }
      const bvid = song.bvid || (key.startsWith('bili:') ? key.slice(5) : '');
      if (bvid) {
        try {
          const rec = biliLibrary.list().find((x) => String(x.bvid) === String(bvid) && x.fileRel && biliLibrary.fileExists(x.fileRel));
          if (rec) { out.skipped++; done('local'); continue; }
        } catch (e) { /* 忽略 */ }
      }
      if (this._prefetching.has(key)) { out.skipped++; done('inflight'); continue; }
      this._prefetching.add(key);
      try {
        let resolved;
        if (bvid) {
          let cid = song.cid;
          if (!cid) { const info = await bili.videoInfo(bvid); cid = info.cid; }
          const audio = await bili.playUrl(bvid, cid);
          resolved = { url: audio.url, headers: audio.headers || {}, level: audio.qualityLabel || '音频', ext: audio.ext || '' };
        } else {
          resolved = await resolveUrl(song, source, quality);
        }
        if (!resolved || !resolved.url) throw new Error('没有拿到可播放的链接');
        await audioCache.saveFromUrl(song, {
          level: resolved.level, url: resolved.url, headers: resolved.headers || {},
          ext: resolved.ext || guessExt(resolved.url, '', resolved.level),
          delayMs: 0,
        });
        out.cached++; done('ok');
        this.log.debug(`预缓存完成：${name}`);
      } catch (e) {
        out.failed++; done('failed');
        this.log.debug(`预缓存失败（不影响队列）：${name} · ${(e && e.message) || e}`);
      } finally {
        this._prefetching.delete(key);
      }
    }
    return out;
  }

  /** 把当前会话完整推给 AMLL（首次开始 + 断线重连后都走这里） */
  _pushToAmll() {
    const s = this.session;
    if (!s) return;
    try {
      amll.resetTrackCache();
      amll.setMusic(s.song);
      this._pushAmllCover();
      // F7：有逐字时间就推 structured words，否则退回原来的 LRC 逐行
      amll.setWordLyric(s.lyrics, { durationMs: s.durationMs });
      // 没有歌词（B 站曲 / 纯音乐）也要显式发一次空歌词：
      // AMLL 是状态机，不推 setLyric 就会继续显示上一首的歌词，看起来像「歌词不匹配」
      if (!s.lyrics || !s.lyrics.lrc) amll.setLyric('', { durationMs: s.durationMs });
      amll.progress(this.positionMs);
      // 音量也一起推：重连/切歌后 AMLL 界面音量立刻对齐本机，不会停在旧值
      amll.volume(this.volume);
      if (this.playing) amll.resumed(); else amll.paused();
    } catch (e) { /* AMLL 没连不影响试听 */ }
  }

  /**
   * 封面推给 AMLL。
   *
   * AMLL 的 ws 协议 v2 里封面只有一个 `setCover` 字段（Uri 或 Data），**没有视频字段**。
   * 真正的动态封面交给插件（`amll extension/amll-dynamic-cover.js`）：
   * 它自己往播放器的大封面里塞一个 `<video>` 覆盖层，读的是下载器镜像到
   * `%APPDATA%` 下的那份 mp4（见 dynamicCover.amllMirror）。
   *
   * 所以这里只需要推静态封面 —— 那正是插件放不出视频时露出来的底图。
   * 早期版本还会抽一帧 JPEG 塞 base64 过去当「降级方案」，现在插件直接放视频，
   * 那张帧图被 `<video>` 盖住、根本看不见，纯属每次切歌白跑一次 ffmpeg，已删。
   */
  _pushAmllCover() {
    const s = this.session;
    if (!s) return;
    try {
      if (s.song.cover) amll.setCover(s.song.cover);
    } catch (e) { /* AMLL 没连不影响试听 */ }
  }

  /**
   * 切动态封面的版本（TUI `/cover pick apple|spotify`）。
   * 一个命令管三处：主文件（SPW 之类直接读目录的播放器）、AMLL 插件读的镜像副本、
   * 以及网页浮层（走 /api/cover-video，按 mtime 自动刷新）。
   */
  async setAmllCoverVersion(ver) {
    const v = String(ver || '').toLowerCase();
    if (!/^(apple|spotify)$/.test(v)) return { ok: false, error: '版本只能是 apple 或 spotify' };
    const s = this.session;
    if (!s) return { ok: false, error: '现在没有在试听的歌' };
    const vs = dynamicCover.versionsOf(s.song);
    if (!vs[v]) {
      const have = ['apple', 'spotify'].filter((k) => vs[k]);
      return { ok: false, error: `这首歌没有 ${v} 版动态封面${have.length ? `（现有 ${have.join(' / ')}）` : '（一首都没抓）'}` };
    }
    const switched = dynamicCover.linkPrimary(s.song, v);
    // 镜像那份要跟着重做，否则插件放的还是上一版（同卷硬链接、跨盘复制，代价很小）
    let mirrored = false;
    try { mirrored = !!dynamicCover.amllMirror(s.song).ok; } catch (e) { /* 没配镜像就算了 */ }
    this._pushAmllCover();
    return { ok: true, ver: v, switched, mirrored, amll: amll.status().connected };
  }

  /**
   * 试听时后台抓动态封面（config.dynamicCover.previewFetch）。
   * 为什么值得抓：AMLL 插件直接读镜像的 mp4，抓下来就能动；
   * 顺便也让 SPW 之类播放器直接看到动态封面，不用等下载完。
   * 全程后台，失败只记 debug —— 抓封面慢了/挂了都不该拖住试听。
   */
  _maybeFetchCover(song) {
    let cfg;
    try { cfg = config.load().dynamicCover || {}; } catch (e) { return; }
    if (!cfg.previewFetch) return;
    if (!song || song.id == null) return;
    const key = String(song.id);
    if (this._coverFetching.has(key)) return;
    let has = false;
    try { has = dynamicCover.status(song).has; } catch (e) { /* 忽略 */ }
    if (has) {
      // 已有视频：把镜像补一遍（用户后来才打开 amllMirror 时，插件这边还是空的）
      if (cfg.amllMirror) {
        try { dynamicCover.amllMirror(song); } catch (e) { /* 忽略 */ }
      }
      return;
    }
    this._coverFetching.add(key);
    (async () => {
      const t0 = Date.now();
      const r = await dynamicCover.fetchFor(song, { both: cfg.both });
      if (r && r.ok && !r.skipped) {
        log.info(`动态封面已就绪（试听）：${song.name} · ${r.provider} · ${Date.now() - t0}ms`
          + (Array.isArray(r.both) ? ` · 两版 ${r.both.join('+')}` : ''));
      } else if (r && !r.ok) {
        log.debug(`试听抓动态封面失败：${song.name} · ${r.error}`);
      }
      // 抓到了就顺手重推一次封面，AMLL 立刻换成更清楚的那张
      if (this.session && String(this.session.song.id) === key) this._pushAmllCover();
    })()
      .catch((e) => log.debug(`试听抓动态封面异常：${e.message}`))
      .finally(() => this._coverFetching.delete(key));
  }

  _replayToAmll() {
    if (this.session) this._pushToAmll();
  }

  _payload() {
    const s = this.session;
    if (!s) return { ok: false };
    return {
      ok: true,
      sid: s.sid,
      reqId: s.reqId || '',
      streamUrl: s.streamUrl,
      directUrl: s.url,
      level: s.level,
      source: s.source,
      trial: !!s.trial,
      trialEndMs: Number(s.trialEndMs) || 0,
      local: !!s.localPath,
      playing: this.playing,
      durationMs: s.durationMs,
      resolveMs: s.resolveMs,
      song: {
        id: s.song.id, name: s.song.name,
        artist: s.song.artistText || '', album: s.song.albumName || '',
        cover: s.song.cover || '',
      },
      lyric: s.lyrics ? { lrc: s.lyrics.lrc || '', translated: s.lyrics.translated || '', source: s.lyrics.source || '' } : null,
    };
  }

  /**
   * 更新进度。
   * 出声在本机 ffplay，进度以 player 状态为准；这里主要承接 CLI/程序化调用上报，
   * 以及 player 状态广播时回填。网页已不再用 <audio> 上报（改为读后端状态）。
   */
  progress(positionMs, playing) {
    if (!this.session) return;
    const ps = player.status();
    // 优先信 player（真正的出声端）；player 没在播时用传入值
    if (ps.active) {
      this.positionMs = ps.positionMs;
      this.playing = ps.playing;
    } else {
      this.positionMs = Math.max(0, Number(positionMs) || 0);
      const wasPlaying = this.playing;
      this.playing = playing !== false;
      if (wasPlaying !== this.playing) {
        if (this.playing) amll.resumed(); else amll.paused();
      }
    }
    amll.progress(this.positionMs);
    this.emit('state', this.status());
  }

  /** 本地播放器自然播完 → 通知页面自动切下一首 */
  _onPlayerEnd(info) {
    const s = this.session;
    if (!s) return;
    const at = Math.max(0, Math.round(Number(info && info.positionMs) || Number(this.positionMs) || 0));
    const dur = Number(s.durationMs) || 0;
    const playedMs = Number(info && info.playedMs) || 0;

    // 声卡打不开：ffplay 只吐 "audio open failed"，然后以 **code 0** 退出。
    // 不单独识别的话会被当成「播完了」或「流被截断」，于是反复从 0s 续播，
    // 队列还会判「连续多首刚起播就结束」把自动续播停掉（todo 第 17 条就是这个）。
    // player 已经试过回退 directsound，还能走到这里说明两条驱动都不行。
    if (info && info.deviceError) {
      this.playing = false;
      this.log.error('音频输出设备打不开（ffplay: audio open failed）：'
        + '检查是不是有别的程序独占了声卡，或者换个默认输出设备再试');
      this.emit('state', this.status());
      return;
    }

    if (info && info.natural) {
      // 关键：ffplay 因为我们自己 kill 而退出时不会再发 end（见 player 的 startSeq），
      // 能走到这里的「自然结束」有两种：真的播完了，或者上游把流截断了（CDN 抽风）。
      // 后者如果当成播完，就会「歌播到一半突然跳到下一首」，所以按进度判一下。
      //
      // 「播过一段」是截断的前提：at=0 就结束说明根本没播起来（设备 / 文件 / 直链问题），
      // 当成截断会得到「从 0s 续播 → 又 0s 结束」的死循环。
      const playedEnough = at > 5000 || playedMs > 5000;
      const truncated = playedEnough && dur > 0 && (dur - at > 8000) && at < dur * 0.97;

      // 非黑胶 VIP 降级播放的试听片段：播到片段末尾是正常结束。
      // 不能当成「流被截断」去续播 / 重解析（片段就 30s，再解析还是同一段），
      // 也不能在一起来跟随（origin=listen）时发 playEnded 让队列自动下一首——
      // 那会被对端误判成「这首歌被跳过」。
      if (s.trial) {
        const lim = Number(s.trialEndMs) || 30000;
        const trialDone = playedEnough && (at >= lim - 1500 || playedMs >= lim - 1500);
        if (trialDone) {
          this.playing = false;
          this.log.info(`试听片段播完（${Math.round(Math.max(at, playedMs) / 1000)}s/${Math.round(lim / 1000)}s）：`
            + `${s.song.name} · 非黑胶 VIP 仅能播放试听片段`);
          if (s.origin !== 'listen') this.emit('command', { command: 'playEnded', origin: 'player', trial: true });
          this.emit('state', this.status());
          return;
        }
      }

      if (!playedEnough && !this._recoverTried) {
        this._recoverTried = true;
        this._recoverStartFail(at);
        return;
      }
      if (truncated && !this._recoverTried) {
        this._recoverTried = true;
        this.log.warn(`提前结束（${Math.round(at / 1000)}s/${Math.round(dur / 1000)}s），`
          + '判断是流被截断，尝试从原位续播');
        this._resumeAt(at, 'truncated');
        this.emit('state', this.status());
        return;
      }
      this.playing = false;
      this.emit('command', { command: 'playEnded', origin: 'player' });
    } else if (info && info.wasPlaying && info.early && info.code !== 0) {
      // 刚起播就异常退出：八成是直链签名过期 / 上游 403。
      // 自动重新解析一次再续播（每次 30 秒内只重试一次，避免死循环刷请求）
      this._retryAfterFail(info);
    }
    this.emit('state', this.status());
  }

  /**
   * 起播失败（0 秒就结束）的自愈，只做一次。
   *
   * 本地文件根本没有「上游截断」这回事：0 秒结束只可能是文件放不出来
   * （缓存写坏 / 下载库里的文件被挪走 / 格式 ffplay 认不出）。
   * 这时删掉试听缓存、清掉 localPath，改走在线直链；网络流则重解析一次。
   */
  _recoverStartFail(at) {
    const s = this.session;
    if (!s) return;
    if (s.localPath) {
      const bad = s.localPath;
      const from = s.localFrom || '';
      s.localPath = '';
      s.localFrom = '';
      if (from === 'cache') {
        // 试听缓存是我们自己写的临时文件，坏了直接删，下次重新缓存
        try {
          fs.unlinkSync(bad);
          this.log.warn(`缓存文件放不出来（0s/${Math.round((Number(s.durationMs) || 0) / 1000)}s），`
            + `已删除并改走在线：${path.basename(bad)}`);
        } catch (e) {
          this.log.warn(`缓存文件放不出来，删除失败（${e.message}），本次改走在线：${path.basename(bad)}`);
        }
      } else {
        // 下载目录 / B 站下载库是用户的文件，只提示，绝不替用户删
        this.log.warn(`${from === 'bili' ? 'B 站下载库' : '下载目录'}里的文件放不出来，`
          + `本次改走在线直链：${path.basename(bad)}`);
      }
      this._resumeAt(0, 'bad-local', { skipCache: true });
      return;
    }
    // 网络流：重新解析一次直链，从原位再来
    this.log.warn(`起播失败（0s/${Math.round((Number(s.durationMs) || 0) / 1000)}s），重新解析直链后重试`);
    this._resumeAt(at, 'start-fail', { skipCache: true });
  }

  /** 播放异常退出后的自愈：换新直链，按原来的进度接着播 */
  _retryAfterFail(info) {
    const now = Date.now();
    if (this._retryAt && now - this._retryAt < 30000) return;
    this._retryAt = now;
    const at = Math.max(0, Number(this.positionMs) || Number(info && info.positionMs) || 0);
    this.log.warn(`播放中断（存活 ${info.playedMs}ms），尝试重新解析直链后从 ${Math.round(at / 1000)}s 续播`);
    this._resumeAt(at, 'failed');
  }

  /**
   * 从指定进度续播（顺带换一条新直链）。
   * 「歌播到一半突然跳下一首」「暂停回来没声」都走这里救回来。
   * 本地文件（下载好的 / 试听缓存）不需要换链，直接按进度重开即可。
   */
  _resumeAt(at, reason, opts = {}) {
    this.playing = true;
    const s = this.session;
    const localReady = !!(s && s.localPath && fs.existsSync(s.localPath));
    const prep = localReady ? Promise.resolve(true) : this._refreshUrl(opts);
    prep
      .then((ok) => {
        if (!this.session) return;
        if (!ok) throw new Error('没有拿到新链接');
        player.seek(at);
        player.resume();
        this.log.info(`已从 ${Math.round(at / 1000)}s 续播（${reason}${localReady ? '，本地文件' : '，已换新直链'}）`);
        this.emit('state', this.status());
      })
      .catch((e) => {
        this.playing = false;
        this.log.error(`续播失败：${(e && e.message) || e}`);
        this.emit('state', this.status());
      });
  }

  _onPlayerError(e) {
    if (!this.session) return;
    this.playing = false;
    this.log.warn(`本地播放出错：${e && e.message ? e.message : e}`);
    this.emit('state', this.status());
  }

  /**
   * 取上游音频流（透传 Range）。
   * 返回 { res, contentType, status, headers }，由路由层直接 pipe 给浏览器。
   */
  async openStream(rangeHeader) {
    const s = this.session;
    if (!s) throw new Error('没有正在试听的歌曲');

    // 本地文件：走 fs 流，自己实现 206
    if (s.localPath) {
      const stat = fs.statSync(s.localPath);
      const total = stat.size;
      const mime = mimeOf(s.localPath);
      if (!rangeHeader) {
        return {
          kind: 'file', path: s.localPath, status: 200, mime,
          headers: { 'Content-Length': total, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' },
        };
      }
      const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
      let start = m && m[1] ? Number(m[1]) : 0;
      let end = m && m[2] ? Number(m[2]) : total - 1;
      if (Number.isNaN(start) || start < 0) start = 0;
      if (Number.isNaN(end) || end >= total) end = total - 1;
      if (start > end) { start = 0; end = total - 1; }
      return {
        kind: 'file', path: s.localPath, status: 206, mime,
        start, end,
        headers: {
          'Content-Length': end - start + 1,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        },
      };
    }

    // 远程：透传给源站（网易 CDN 等需要 Referer，headers 在会话里）
    const headers = { ...(s.headers || {}) };
    if (rangeHeader) headers.Range = rangeHeader;
    let up = await netOpen(s.url, headers);
    // 签名过期/403：重新解析一次再试
    if (up.res.statusCode === 403 || up.res.statusCode === 401 || up.res.statusCode === 404) {
      up.res.resume();
      this.log.warn(`音频链接失效（HTTP ${up.res.statusCode}），重新解析`);
      const fresh = await resolveUrl(s.song, s.source === 'local' ? '' : s.source, s.level, { allowTrial: true });
      if (fresh && fresh.url) {
        s.url = fresh.url;
        s.headers = fresh.headers || {};
        const h2 = { ...s.headers };
        if (rangeHeader) h2.Range = rangeHeader;
        up = await netOpen(s.url, h2);
      }
    }
    const res = up.res;
    const pass = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];
    const outHeaders = { 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
    for (const k of pass) if (res.headers[k]) outHeaders[k] = res.headers[k];
    return {
      kind: 'remote', upstream: res, status: res.statusCode === 206 ? 206 : 200,
      mime: res.headers['content-type'] || mimeOf(s.ext),
      headers: outHeaders,
    };
  }

  // ---------- 播放入口（网页 / CLI 共用） ----------

  /**
   * 播放指定歌曲（CLI、程序化调用用）。
   * 出声在本机 ffplay（start 里已起），页面存在时广播 playSong 让它同步 UI。
   */
  async play(song, opts = {}) {
    const data = await this.start(song, opts);
    const clients = this.clients();
    if (clients > 0) {
      this.emit('command', { command: 'playSong', song, origin: opts.origin || 'cli' });
    }
    return { ...data, clients };
  }

  /**
   * 会话里的直链是否「放久了」。
   * 网易 CDN 的签名链接通常几十分钟到几小时就失效，B 站 DASH 也有时效；
   * 暂停很久再点播放，直接拿旧地址起 ffplay 会秒退。这里留个保守阈值。
   */
  _urlStale() {
    const s = this.session;
    if (!s || s.localPath) return false;
    const ttl = Number((config.load().preview || {}).urlTtlMs) || URL_TTL_MS;
    return Date.now() - (s.resolvedAt || s.createdAt || 0) > ttl;
  }

  /**
   * 重新解析当前会话的直链（签名过期 / 播放失败重试用）。
   * 成功返回 true，并把结果写回会话与本机播放器。
   */
  async _refreshUrl(opts = {}) {
    const s = this.session;
    if (!s || s.localPath) return false;
    try {
      // 试听缓存里有同曲音频的话，直接换成本地文件，最稳。
      // 例外：刚判定「缓存文件放不出来」时会带 skipCache，否则删掉的文件被重新命中，
      // 就又回到那个 0 秒结束的死循环里。
      const hit = opts.skipCache ? '' : audioCache.lookup(s.song, s.level);
      if (hit) {
        s.localPath = hit;
        s.localFrom = 'cache';
        s.url = '';
        s.headers = {};
        s.resolvedAt = Date.now();
        player.updateTrack({ url: hit, headers: {}, local: true, durationMs: s.durationMs });
        this.log.info(`直链续期：改用试听缓存 ${path.basename(hit)}`);
        return true;
      }

      let url = '';
      let headers = {};
      let level = s.level;
      if (s.source === 'bilibili') {
        const bvid = s.song.bvid || String(s.song.id || '').replace(/^bili:/, '');
        const audio = await bili.playUrl(bvid, s.song.cid);
        url = audio.url;
        headers = audio.headers || {};
        level = audio.qualityLabel || level;
      } else {
        const fresh = await resolveUrl(s.song, s.source === 'local' ? '' : s.source, s.level, { allowTrial: true });
        if (fresh && fresh.url) {
          url = fresh.url; headers = fresh.headers || {}; level = fresh.level || level;
          s.trial = !!fresh.trial;
          s.trialEndMs = fresh.trial ? (Number(fresh.trialEndMs) || 30000) : 0;
        }
      }
      if (!url) return false;
      s.url = url;
      s.headers = headers;
      s.level = level;
      s.resolvedAt = Date.now();
      player.updateTrack({ url, headers, local: false, durationMs: s.durationMs });
      this.log.info(`直链已重新解析：${s.song.name} · ${s.source}/${level}`);
      return true;
    } catch (e) {
      this.log.warn(`直链重新解析失败：${e.message}`);
      return false;
    }
  }

  pause(opts = {}) {
    if (!this.session) return { ok: false, error: '没有正在试听的歌曲（先用 /play 起一首）' };
    if (!this.playing) return { ok: true, unchanged: true, playing: false };
    this.playing = false;
    // 出声由本地 ffplay 负责：暂停即停进程（记录进度）
    player.pause();
    // 一定要回执给 AMLL：它的按钮只发 command，自己不改图标；
    // 不回执就会出现「暂停生效了但按钮还显示播放，再点还是暂停」。
    // confirmPlaying 带回声窗口，AMLL 把 state 广播回来时不会再触发一次暂停。
    try { amll.confirmPlaying(false); } catch (e) { /* 忽略 */ }
    if (opts.from !== 'web') this.emit('command', { command: 'pause', origin: opts.from || 'cli' });
    this.emit('state', this.status());
    return { ok: true, playing: false };
  }

  async resume(opts = {}) {
    if (!this.session) return { ok: false, error: '没有正在试听的歌曲（先用 /play 起一首）' };
    if (this.playing && player.isActive()) return { ok: true, unchanged: true, playing: true };
    const s = this.session;
    // 暂停很久再播：直链签名多半过期了，先换新地址，否则 ffplay 一起播就秒退
    if (!player.isActive() && this._urlStale()) await this._refreshUrl();

    // 兜底：播放器手里的音源丢了（异常退出 / 被 stop 过一半）就按会话补回来
    if (!player.track) {
      const url = s.localPath || s.url;
      if (url) player.track = { url, headers: s.headers || {}, local: !!s.localPath, durationMs: s.durationMs };
    }
    // 用会话进度校准播放器，避免两边各记各的（以前会出现「显示 1:20 实际从 0:30 起」）
    // 试听片段已经播完（进度停在片段末尾）时，再点播放从头重播片段，而不是在末尾秒退
    if (s.trial) {
      const lim = Number(s.trialEndMs) || 30000;
      if (Math.max(0, Math.round(Number(this.positionMs) || 0)) >= lim - 500) this.positionMs = 0;
    }
    const at = Math.max(0, Math.round(Number(this.positionMs) || 0));
    player.positionMs = at;
    player.anchorMs = at;

    const r = player.resume();
    if (!r || r.ok === false) {
      this.playing = false;
      if (opts.from !== 'amll') { try { amll.paused(); } catch (e) { /* 忽略 */ } }
      this.emit('state', this.status());
      return { ok: false, error: (r && r.error) || '本地播放器起不来（ffplay 不可用？）' };
    }

    this.playing = true;
    // 同暂停：必须回执，AMLL 的播放按钮才会从「播放」翻成「暂停」
    try { amll.confirmPlaying(true); } catch (e) { /* 忽略 */ }
    if (opts.from !== 'web') this.emit('command', { command: 'resume', origin: opts.from || 'cli' });
    this.emit('state', this.status());
    return { ok: true, playing: true };
  }

  /** 播放/暂停切换；返回切换后的状态（Promise） */
  toggle(opts = {}) {
    if (!this.session) return Promise.resolve({ ok: false, error: '没有正在试听的歌曲（先用 /play 起一首）' });
    return this.playing ? Promise.resolve(this.pause(opts)) : this.resume(opts);
  }

  /** 跳转进度（毫秒） */
  seek(ms, opts = {}) {
    if (!this.session) return { ok: false, error: '没有正在试听的歌曲' };
    const v = Math.max(0, Math.round(Number(ms) || 0));
    // 试听片段会话的进度上限是片段时长（不是整曲时长），否则 seek 到片段外会秒结束
    const dur = this.session.trial ? (Number(this.session.trialEndMs) || 30000) : (Number(this.session.durationMs) || 0);
    this.positionMs = dur ? Math.min(v, dur) : v;
    player.seek(this.positionMs);
    try { amll.progress(this.positionMs); } catch (e) { /* 忽略 */ }
    if (opts.from !== 'web') {
      this.emit('command', { command: 'seekPlayProgress', progress: this.positionMs, origin: opts.from || 'cli' });
    }
    this.emit('state', this.status());
    return { ok: true, positionMs: this.positionMs };
  }

  /** 音量落盘（防抖）：重启后恢复到本进程的音量，和 AMLL 保持一致 */
  _saveVolume() {
    if (this._volSaveTimer) clearTimeout(this._volSaveTimer);
    this._volSaveTimer = setTimeout(() => {
      this._volSaveTimer = null;
      try {
        const cfg = config.load();
        config.save({ preview: { volume: this.volume } });
      } catch (e) { /* 写盘失败不影响播放 */ }
    }, 400);
    if (this._volSaveTimer.unref) this._volSaveTimer.unref();
  }

  /**
   * 设置音量（0~1）。
   * 声音在本机 ffplay 出，所以直接调 player；同时让 AMLL 那边跟着变。
   * from='web' 表示页面自己调的（不要再广播回去，否则滑块会回弹）。
   */
  setVolume(v, opts = {}) {
    const raw = Number(v);
    if (!Number.isFinite(raw)) return { ok: false, error: '音量必须是 0~1 的数字' };
    const val = Math.max(0, Math.min(1, raw));
    this.volume = val;
    player.setVolume(val);
    this._saveVolume();
    // 用 state 而不是 command：AMLL 的 onBody 只处理 state，command 会被直接丢弃，
    // 所以以前推过去的音量 AMLL 界面根本没变 —— 这就是重启后两边音量对不上的根因。
    try { amll.volume(val); } catch (e) { /* 忽略 */ }
    if (opts.from !== 'web') this.emit('command', { command: 'setVolume', volume: val, origin: opts.from || 'cli' });
    this.emit('state', this.status());
    return { ok: true, volume: val };
  }

  /** CLI / 状态栏用的紧凑快照 */
  now() {
    const s = this.session;
    return {
      active: !!s,
      name: s ? s.song.name : '',
      artist: s ? (s.song.artistText || '') : '',
      playing: this.playing,
      positionMs: Math.round(this.positionMs),
      durationMs: s ? s.durationMs : 0,
      volume: Math.round(this.volume * 100),
      level: s ? s.level : '',
      source: s ? s.source : '',
      localFrom: s ? (s.localFrom || '') : '',
      playedCount: this.playedCount,
      clients: this.clients(),
      amll: amll.status(),
    };
  }

  // ---------- AMLL 对端状态 → 页面 / 本地播放器 ----------
  _onPeerVolume(v) {
    const val = Math.max(0, Math.min(1, Number(v)));
    if (!Number.isFinite(val)) return;
    this.volume = val;
    player.setVolume(val);
    this._saveVolume();
    this.emit('command', { command: 'setVolume', volume: val, origin: 'amll' });
    this.emit('state', this.status());
  }

  _onPeerPlaying(playing) {
    if (!this.session) return;
    // 走统一入口：暂停久了直链会过期，resume 内部会先续期再起播；
    // 顺带保证 playing 状态与 ffplay 进程永远一致（以前这里各改各的，会出现
    // 「状态显示在播、实际没声」或者反过来「有声但按钮是暂停」）
    const p = playing ? this.resume({ from: 'amll' }) : this.pause({ from: 'amll' });
    Promise.resolve(p).catch((e) => this.log.warn(`AMLL 播放状态同步失败：${(e && e.message) || e}`));
  }

  _onPeerProgress(ms) {
    if (!this.session) return;
    // 差得太少就是回声（我们刚发过去的进度），不折腾
    if (Math.abs(ms - this.positionMs) < 1500) return;
    this.positionMs = ms;
    player.seek(ms);
    this.emit('command', { command: 'seekPlayProgress', progress: ms, origin: 'amll' });
    this.emit('state', this.status());
  }

  stop() {
    if (this.session) this.log.info(`试听结束：${this.session.song.name}`);
    this.session = null;
    this.positionMs = 0;
    this.playing = false;
    player.stop({ silent: true });
    try { amll.paused(); } catch (e) { /* 忽略 */ }
    this.emit('state', this.status());
    return { ok: true };
  }

  // ---------- AMLL 指令 → 本地播放器 / 页面 ----------
  _onAmllCommand(cmd) {
    const c = cmd && cmd.command;
    if (!c) return;
    // 暂停/继续统一走 pause()/resume()：这样「在 AMLL 里暂停很久再点播放」
    // 也会先续期直链，不会拿过期签名去起 ffplay（起了就秒退，表现为点了没反应）
    if (c === 'pause' || c === 'resume') {
      const p = c === 'pause' ? this.pause({ from: 'amll' }) : this.resume({ from: 'amll' });
      Promise.resolve(p).catch((e) => this.log.warn(`AMLL 指令 ${c} 执行失败：${(e && e.message) || e}`));
      return; // pause/resume 内部已经广播 command + state，别再重复发
    }
    if (c === 'seekPlayProgress') {
      this.positionMs = Math.max(0, Number(cmd.progress) || 0);
      player.seek(this.positionMs);
    }
    else if (c === 'setVolume') {
      const v = Math.max(0, Math.min(1, Number(cmd.volume)));
      if (Number.isFinite(v)) {
        this.volume = v;
        player.setVolume(v);
        this._saveVolume();
        // AMLL 发的是 state volume（它自己滑块已经动了），这里回一条 state 确认，
        // 让其它客户端也对齐；不要再发 command —— AMLL 的 onBody 不处理 command。
        try { amll.volume(v); } catch (e) { /* 忽略 */ }
      }
    }
    else if (c === 'forwardSong' || c === 'backwardSong') {
      // AMLL 的上一首/下一首：本地队列才是真正的播放列表，切完再把新歌推给 AMLL
      const queue = require('./queue');
      const p = c === 'forwardSong' ? queue.next({ from: 'amll' }) : queue.prev({ from: 'amll' });
      Promise.resolve(p).catch((e) => this.log.warn(`AMLL 切歌失败：${(e && e.message) || e}`));
      this.emit('command', cmd);
      return;
    }
    else if (c === 'setRepeatMode' || c === 'setShuffleMode') {
      const queue = require('./queue');
      try {
        if (c === 'setRepeatMode') queue.setLoop(String(cmd.mode || 'off') !== 'off');
        if (c === 'setShuffleMode') queue.setMode(cmd.enabled ? 'shuffle' : 'sequence');
        const snap = queue.snapshot();
        amll.modeChanged(snap.loop ? 'all' : 'off', snap.mode === 'shuffle');
      } catch (e) { /* 忽略 */ }
      this.emit('command', cmd);
      return;
    }
    // 广播给页面同步 UI（播放条/滑块）
    this.emit('command', cmd);
    this.emit('state', this.status());
  }

  /** 手动强制重连 AMLL；连上后自动把当前曲目/封面/歌词/进度整体重推 */
  reconnectAmll(opts = {}) {
    const r = amll.reconnect(opts);
    if (r.ok && amll.status().connected) {
      try { this._replayToAmll(); } catch (e) { /* 忽略 */ }
    }
    return { ...r, status: amll.status() };
  }

  /**
   * 手动把当前曲目整份重推给 AMLL。
   * 以前有 session 时只返回一句「已重发」却没真发 —— 现在确实重推
   * （元数据/封面/歌词/进度/音量/播放态），AMLL 那边显示被清空/错乱时用它救回来。
   */
  testAmll() {
    if (!this.session) {
      amll.setMusic({ id: 'test-0', name: 'AMLL 连接测试', artistText: 'Netease Downloader', albumName: 'Preview', duration: 30000 });
      amll.progress(0);
      amll.resumed();
      return { ok: true, note: '已发送测试元数据（无歌词/封面）' };
    }
    if (!amll.status().connected) return { ok: false, note: 'AMLL 未连接（/amll reconnect 先连上）' };
    this._pushToAmll();
    return { ok: true, note: `已重发当前曲目：${this.session.song.name}` };
  }
}

function mimeOf(p) {
  const ext = String(p || '').toLowerCase();
  if (ext.includes('.flac')) return 'audio/flac';
  if (ext.includes('.m4a') || ext.includes('.aac')) return 'audio/mp4';
  if (ext.includes('.wav')) return 'audio/wav';
  if (ext.includes('.ogg') || ext.includes('.opus')) return 'audio/ogg';
  return 'audio/mpeg';
}

async function netOpen(url, headers) {
  return require('./net').openGet(url, { headers, idleMs: 30000 });
}

module.exports = new PreviewManager();
module.exports.PreviewManager = PreviewManager;
