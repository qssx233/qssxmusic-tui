'use strict';
/**
 * AMLL Player 连接器（AMLL WebSocket Protocol V2 客户端）。
 *
 * 角色说明：AMLL Player 自己就是 WS **服务端**（默认 ws://127.0.0.1:11444），
 * 播放器/连接器作为客户端连上去，推送 `state` 更新（歌曲信息 / 封面 / 歌词 / 进度），
 * 并接收 `command`（暂停、恢复、seek、上一首/下一首）反向控制播放。
 *
 * 协议要点（PROTOCOL_V2.md）：
 *   连接后先发 {"type":"initialize"}
 *   状态：{"type":"state","value":{update:"setMusic"|"setCover"|"setLyric"|"progress"|"paused"|"resumed"|...}}
 *   心跳：{"type":"ping"} ↔ {"type":"pong"}
 *
 * 为什么连在后端而不是网页里：
 *   ① 手机/其它设备打开网页时，浏览器并不在 AMLL 那台机器上，直连 127.0.0.1:11444 会连不上；
 *   ② 后端常驻，网页刷新/关掉也不会掉线，AMLL 上的歌词不会闪回；
 *   ③ 用户只需要在设置里填一次地址（存在 data/config.json）。
 */
const { EventEmitter } = require('events');
const config = require('./config');
const logger = require('./logger');

const RETRY_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000];

// 1×1 全透明 PNG。协议里没有「清空封面」的字段，只能推一张全透明图把它顶掉
const BLANK_COVER_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAABAAAAAQBPJcTWAAAADElEQVR4nGNkYGAAAAAIAAI76MGHAAAAAElFTkSuQmCC';

class AmllBridge extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.url = '';
    this.enabled = false;
    this.state = 'idle';        // idle | connecting | open | closed | error
    this.lastError = '';
    this.retry = 0;
    this.retryTimer = null;
    this.pingTimer = null;
    this.closing = false;
    this._gen = 0;             // 连接代际：手动重连后，旧连接迟到的事件一律忽略
    this.lastSent = {};         // 去重：同一首歌重复 setMusic/setLyric 不重复发
    this.progressAt = 0;
    this.progressTimer = null;
    this.queuedProgress = null;
    this.peerVolume = null;     // AMLL 侧广播过来的音量（0~1），null = 还没收到
    this._volSent = -1;         // 我们最后发给 AMLL 的音量（去回声用）
    this._volEchoUntil = 0;
    // AMLL 的播放/暂停按钮点了以后**只发 command，不更新自己的图标**，
    // 必须等连接端回一个 paused/resumed state。回执发出来后 AMLL 会把 state
    // 广播给所有客户端（包括我们），这里用短窗口把「自己发的」挡掉，避免回环。
    this._playEchoValue = null;
    this._playEchoUntil = 0;
    this.log = logger.child('amll');
  }

  /**
   * 按 config.preview.amll.port 覆盖 url 里的端口（port 优先，其余部分照用）。
   * port > 0 且合法才覆盖；0 或非法则原样返回，保证旧配置行为不变。
   */
  _withPort(url) {
    if (!url) return url;
    let port = 0;
    try { port = Number(((config.load().preview || {}).amll || {}).port) || 0; } catch (e) { /* 配置坏了按不覆盖 */ }
    if (!(port > 0) || port > 65535) return url;
    // 只替换协议后、路径前的端口段；没有端口就补上。保留 path/query 原样。
    return String(url).replace(/^(wss?:\/\/[^/:]+)(?::\d+)?/i, `$1:${port}`);
  }

  /** 连接（幂等）。url 变了会先断开旧连接。 */
  connect(url, opts = {}) {
    const target = this._withPort(String(url || '').trim());
    if (!target) return { ok: false, error: 'AMLL 地址为空' };
    if (!/^wss?:\/\//i.test(target)) return { ok: false, error: '地址必须以 ws:// 或 wss:// 开头' };

    this.enabled = opts.enabled !== false;
    if (!this.enabled) { this.disconnect(); return { ok: true, state: 'idle', disabled: true }; }

    if (!opts.force && this.ws && this.url === target && this.state === 'open') {
      return { ok: true, state: this.state, reused: true };
    }
    this.url = target;
    this.closing = false;
    this.retry = 0;
    this._open();
    return { ok: true, state: this.state };
  }

  /**
   * 手动强制重连（CLI /amll reconnect、网页「立即重连」都走这里）。
   *
   * 和 connect() 的区别：即使当前已经连着、即使退避计时器还在跑，也一律作废重来。
   * 旧连接迟到的 open/close/message 用 _gen 挡掉，否则会把新连接的状态覆盖回去。
   */
  reconnect(opts = {}) {
    let cfg = {};
    try { cfg = ((config.load().preview || {}).amll) || {}; } catch (e) { /* 配置坏了也允许用现有地址重连 */ }
    const target = this._withPort(String(opts.url || this.url || cfg.url || '').trim());
    if (!target) return { ok: false, error: '没有 AMLL 地址：先在设置 → 试听里填写' };
    if (!/^wss?:\/\//i.test(target)) return { ok: false, error: '地址必须以 ws:// 或 wss:// 开头' };

    this._gen++;                      // 旧连接全部失效
    this.enabled = true;
    this.closing = true;              // 关闭旧 ws 时不触发自动退避
    if (this.ws) {
      try { this.ws.close(); } catch (e) { /* 忽略 */ }
      this.ws = null;
    }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.progressTimer) { clearTimeout(this.progressTimer); this.progressTimer = null; }
    this.queuedProgress = null;
    this._stopPing();
    this.state = 'closed';
    this.retry = 0;
    this.lastError = '';
    this.lastSent = {};
    this._volEchoUntil = 0;
    this._playEchoUntil = 0;
    this.closing = false;

    const r = this.connect(target, { enabled: true, force: true });
    if (!r.ok) return r;
    this.log.info(`手动重连 AMLL Player：${target}`);
    return { ok: true, state: 'connecting', url: target, forced: true };
  }

  _open() {
    this._cleanup(true);
    const gen = ++this._gen;
    if (typeof globalThis.WebSocket !== 'function') {
      this.state = 'error';
      this.lastError = '当前 Node 不支持 WebSocket（需要 Node 21+）';
      this.log.warn(this.lastError);
      return;
    }
    this.state = 'connecting';
    this.log.info(`连接 AMLL Player：${this.url}`);
    let ws;
    try {
      ws = new globalThis.WebSocket(this.url);
    } catch (e) {
      this.state = 'error';
      this.lastError = e.message;
      this.log.warn(`连接失败：${e.message}`);
      this._scheduleRetry();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (gen !== this._gen) return;          // 已经被手动重连取代
      this.state = 'open';
      this.retry = 0;
      this.lastError = '';
      this.log.info(`AMLL Player 已连接（${this.url}）`);
      // V2 握手
      this._send({ type: 'initialize' });
      this._startPing();
      this.emit('open');
      // 交给上层（preview）把当前播放状态整体重推一遍：
      // 只补元数据的话，AMLL 那边会有歌名却没有封面/歌词/进度。
      this.emit('ready');
    });

    ws.addEventListener('message', (ev) => {
      if (gen !== this._gen) return;
      const data = ev.data;
      if (typeof data !== 'string') return;   // 二进制通道（PCM/封面）不处理
      let msg;
      try { msg = JSON.parse(data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ping') { this._send({ type: 'pong' }); return; }
      if (msg.type === 'pong') return;
      if (msg.type === 'command' && msg.value) {
        this.log.debug(`AMLL 指令：${JSON.stringify(msg.value)}`);
        this.emit('command', msg.value);
        return;
      }
      if (msg.type === 'state' && msg.value) {
        // AMLL Player 自己也是「播放器」，它会把**自己的**播放状态广播出来
        // （volume / paused / resumed / progress）。
        // 以前这里直接 return 全部丢掉 —— 这就是「在 AMLL 里拖音量，我们这边毫无反应」的根因。
        this._onPeerState(msg.value);
        return;
      }
    });

    ws.addEventListener('error', () => {
      if (gen !== this._gen) return;
      // 原生 WebSocket 的 error 事件没有 message，细节靠 close
      if (this.state !== 'open') this.lastError = this.lastError || '连接出错';
    });

    ws.addEventListener('close', () => {
      if (gen !== this._gen) return;          // 旧连接的 close 不许改新连接状态
      const wasOpen = this.state === 'open';
      this.state = this.closing ? 'closed' : 'error';
      this._stopPing();
      this.ws = null;
      this.emit('close', { wasOpen });
      if (!wasOpen) this.lastError = this.lastError || '无法连接（AMLL Player 未启动？）';
      if (wasOpen) this.log.warn('AMLL Player 连接已断开');
      this._scheduleRetry(wasOpen);
    });
  }

  /**
   * 断线/连不上后的自动重连。
   *
   * 两种断开要分开看：
   * - **连上过又断了**（wasOpen=true）：几乎都是 AMLL Player 自己重启了 —— 装/更新动态封面插件
   *   就必须重启它。这时必须自动接回来，否则 ws 一直断，歌名/封面/歌词全不推，
   *   还得手动点一次「立即重连」。这类重连不受 autoReconnect 开关影响。
   * - **从没连上**（AMLL 本来就没开）：默认不后台反复重试，避免刷日志/握手；
   *   需要时把 data/config.json 的 preview.amll.autoReconnect 设为 true。
   */
  _scheduleRetry(wasOpen = false) {
    if (this.closing || !this.enabled) return;
    let autoReconnect = false;
    try { autoReconnect = ((config.load().preview || {}).amll || {}).autoReconnect === true; } catch (e) { /* 配置读取失败按默认关 */ }
    if (!autoReconnect && !wasOpen) return;
    if (this.retryTimer) return;
    const delay = RETRY_DELAYS[Math.min(this.retry, RETRY_DELAYS.length - 1)];
    this.retry++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.closing && this.enabled) this._open();
    }, delay);
    if (this.retryTimer.unref) this.retryTimer.unref();
  }

  _startPing() {
    this._stopPing();
    const ms = Number((config.load().timeouts || {}).amllPingMs) || 30000;
    this.pingTimer = setInterval(() => this._send({ type: 'ping' }), ms);
    if (this.pingTimer.unref) this.pingTimer.unref();
  }

  _stopPing() {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  _cleanup(silent) {
    this.closing = silent;
    if (this.ws) {
      try { this.ws.close(); } catch (e) { /* 忽略 */ }
      this.ws = null;
    }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this._stopPing();
    if (silent) this.closing = false;
    if (this.progressTimer) { clearTimeout(this.progressTimer); this.progressTimer = null; }
    this.queuedProgress = null;
  }

  disconnect(opts = {}) {
    this.closing = true;
    this.enabled = false;
    this._cleanup(false);
    this.state = 'closed';
    this.lastSent = {};
    if (!opts.quiet) this.log.info('已断开 AMLL Player');
  }

  /** 底层：发 JSON，未连接则静默丢弃（不报错，避免试听因 AMLL 没开而失败） */
  _send(obj) {
    if (!this.ws || this.state !== 'open') return false;
    try { this.ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  _sendState(value) {
    return this._send({ type: 'state', value });
  }

  /**
   * 发「控制指令」（协议里的 Command，控制端 → 播放器）。
   * 我们虽然是「状态推送端」，但要让 AMLL 那边的音量/暂停跟着变，
   * 必须走 command —— volume 的 state 是「播放器说自己是这个音量」，
   * 语义上不对（声音其实在网页那边出）。
   */
  sendCommand(cmd) {
    if (!cmd || !cmd.command) return false;
    const ok = this._send({ type: 'command', value: cmd });
    if (ok) this.log.debug(`→ AMLL 指令：${JSON.stringify(cmd)}`);
    return ok;
  }

  /**
   * 处理 AMLL Player 广播回来的状态。
   * 用户在 AMLL 界面拖音量 / 点暂停 / 拖进度，都会从这里进来。
   */
  _onPeerState(value) {
    const u = value && value.update;
    if (!u) return;

    if (u === 'volume') {
      const raw = Number(value.volume);
      if (!Number.isFinite(raw)) return;
      const v = Math.max(0, Math.min(1, raw));
      this.peerVolume = v;
      // 去回声：刚由我们发过去的音量被对端广播回来，不再反向通知页面，
      // 否则「页面 → AMLL → 页面」会互相顶，滑块一直抖。
      if (this._volEchoUntil > Date.now() && Math.abs(v - this._volSent) < 0.02) return;
      this.log.info(`AMLL 音量 → ${Math.round(v * 100)}%（同步给页面）`);
      this.emit('peer-volume', v);
      return;
    }

    if (u === 'paused' || u === 'resumed') {
      const playing = u === 'resumed';
      // 我们自己回执给 AMLL 的状态会被它广播回来，别当成用户又点了一次
      if (this._playEchoUntil > Date.now() && this._playEchoValue === playing) {
        this.log.debug(`AMLL 回执回声忽略：${u}`);
        return;
      }
      this.log.info(`AMLL ${playing ? '恢复播放' : '暂停'}（同步给页面）`);
      this.emit('peer-playing', playing);
      return;
    }

    if (u === 'progress') {
      const ms = Math.max(0, Math.round(Number(value.progress) || 0));
      this.emit('peer-progress', ms);
      return;
    }

    if (u === 'setMusic') {
      this.emit('peer-music', value);
    }
  }

  /**
   * 把播放状态回执给 AMLL：它的按钮点了只发 command，
   * 必须收到 paused/resumed state 才会把图标切到另一态，否则下次点还是同一个 command。
   * 这里带短窗口去重，避免 AMLL 把 state 广播回来又被当成用户操作。
   */
  confirmPlaying(playing) {
    const v = !!playing;
    this._playEchoValue = v;
    this._playEchoUntil = Date.now() + 900;
    return v ? this.resumed() : this.paused();
  }

  /**
   * 让 AMLL 那边把音量调到 v（0~1）。没连接时静默失败。
   * 必须走 state（update:'volume'）：AMLL 的 onBody 只处理 state，
   * command 会被直接 return —— 以前发 command 导致 AMLL 界面音量纹丝不动。
   */
  setVolume(v) {
    const val = Math.max(0, Math.min(1, Number(v)));
    if (!Number.isFinite(val)) return false;
    this._volSent = val;
    this._volEchoUntil = Date.now() + 900;
    this.peerVolume = val;
    return this.volume(val);
  }

  // ---------- 状态更新 ----------

  /** 歌曲元数据。duration 单位毫秒 */
  setMusic(song) {
    if (!song) return false;
    const key = `m|${song.id}|${song.name}|${song.duration || 0}`;
    if (this.lastSent.music === key) return true;
    const ok = this._sendState({
      update: 'setMusic',
      musicId: String(song.id || ''),
      musicName: String(song.name || ''),
      albumId: String(song.albumId || song.album || ''),
      albumName: String(song.albumName || song.album || ''),
      artists: (song.artists && song.artists.length
        ? song.artists.map((a, i) => ({ id: String(a.id || i), name: String(a.name || a) }))
        : [{ id: '0', name: String(song.artistText || '未知歌手') }]),
      duration: Math.round(Number(song.duration) || 0),
    });
    if (ok) this.lastSent.music = key;
    return ok;
  }

  /** 封面：优先给 URL（AMLL 自己下载），没有就跳过 */
  setCover(url) {
    if (!url) return false;
    const key = `c|${url}`;
    if (this.lastSent.cover === key) return true;
    const ok = this._sendState({ update: 'setCover', source: 'uri', url: String(url) });
    if (ok) this.lastSent.cover = key;
    return ok;
  }

  /**
   * 封面：直接把图片字节推过去（base64）。
   * 为什么要这条路径：动态封面是 mp4，协议里没有视频字段，只能退成「首帧静态图」；
   * 而这张图在本地磁盘上，AMLL 拿不到我们的路径，又不好保证它能访问到我们的 HTTP 端口，
   * 干脆塞进 `Data{image}` 一次推完（480px JPEG 约 40KB，base64 后 60KB 左右，本机 WS 无感）。
   * @param {Buffer} buf 图片字节
   * @param {string} [mime] 默认 image/jpeg
   */
  setCoverData(buf, mime = 'image/jpeg') {
    if (!buf || !buf.length) return false;
    const b64 = Buffer.isBuffer(buf) ? buf.toString('base64') : String(buf);
    const key = `d|${mime}|${hash(b64)}`;
    if (this.lastSent.cover === key) return true;
    const ok = this._sendState({
      update: 'setCover',
      source: 'data',
      image: { mimeType: mime, data: b64 },
    });
    if (ok) this.lastSent.cover = key;
    return ok;
  }

  /**
   * 歌词：把 LRC 文本转成 V2 的 structured 行。
   * 没有逐字时间，就把整行当一个 word —— AMLL 会按行高亮，显示效果正确。
   * 纯音乐 / 没有歌词（含「纯音乐，请欣赏」这类占位词）推空行：
   * AMLL 只在收到 0 行时才隐藏歌词视图、直接显示封面大图（hideLyricViewAtom = lines.length === 0）。
   */
  setLyric(lrcText, opts = {}) {
    let lines = lrcToStructured(lrcText, opts);
    if (isInstrumentalLines(lines)) lines = [];
    const key = lines.length
      ? `l|${lines.length}|${lines[0].startTime}|${hash(String(lrcText || ''))}`
      : 'l|0|0|empty';
    if (this.lastSent.lyric === key) return true;
    const ok = this._sendState({ update: 'setLyric', format: 'structured', lines });
    if (ok) this.lastSent.lyric = key;
    return ok;
  }

  /**
   * F7：直接推 structured 行（已带 words 的逐字时间）。
   * AMLL V2 的 setLyric 本来就接受 words[{startTime,endTime,word}]，逐字高亮由播放器负责。
   * 逐词行里如果只有纯音乐占位词，同样按空歌词推（见 setLyric）。
   */
  setLyricStructured(lines, opts = {}) {
    const arr = Array.isArray(lines) ? lines : [];
    if (isInstrumentalLines(arr)) return this.setLyric('', opts);
    const key = `ws|${arr.length}|${arr[0].startTime}|${hash(JSON.stringify(arr))}`;
    if (this.lastSent.lyric === key) return true;
    const ok = this._sendState({ update: 'setLyric', format: 'structured', lines: arr });
    if (ok) this.lastSent.lyric = key;
    return ok;
  }

  /**
   * 统一歌词推送入口：优先 TTML / 增强 LRC 的逐字行，否则退回普通 LRC 逐行。
   * @param {object} lyrics { lrc, wordLines?, ttmlLines?, source }
   */
  setWordLyric(lyrics, opts = {}) {
    const lines = (lyrics && (lyrics.wordLines || lyrics.ttmlLines)) || null;
    if (lines && lines.length) return this.setLyricStructured(lines, opts);
    return this.setLyric((lyrics && lyrics.lrc) || '', opts);
  }

  /** 进度：节流 500ms，最后一次一定发出 */
  progress(ms) {
    const value = Math.max(0, Math.round(Number(ms) || 0));
    const now = Date.now();
    if (now - this.progressAt >= 500) {
      this.progressAt = now;
      return this._sendState({ update: 'progress', progress: value });
    }
    this.queuedProgress = value;
    if (!this.progressTimer) {
      this.progressTimer = setTimeout(() => {
        this.progressTimer = null;
        const v = this.queuedProgress;
        this.queuedProgress = null;
        if (v != null) {
          this.progressAt = Date.now();
          this._sendState({ update: 'progress', progress: v });
        }
      }, 500);
      if (this.progressTimer.unref) this.progressTimer.unref();
    }
    return true;
  }

  paused() { return this._sendState({ update: 'paused' }); }
  resumed() { return this._sendState({ update: 'resumed' }); }
  volume(v) { return this._sendState({ update: 'volume', volume: Math.max(0, Math.min(1, Number(v) || 0)) }); }
  modeChanged(repeat = 'off', shuffle = false) {
    return this._sendState({ update: 'modeChanged', repeat, shuffle: !!shuffle });
  }

  /** 切歌时清掉去重缓存，让元数据/封面/歌词一定重发 */
  resetTrackCache() {
    this.lastSent.music = '';
    this.lastSent.cover = '';
    this.lastSent.lyric = '';
  }

  /**
   * 把 AMLL 那边的显示清空（关程序时用）。
   *
   * 协议 V2 没有「clear」这种指令，能做的是把状态都推成空：
   * 歌名/歌手/专辑清空、歌词推 0 行、封面换成 1×1 全透明图、进度归零、置为暂停。
   * 不做这一步的话，关掉本程序后 AMLL 会一直停在最后一首歌上，看着像还在跑。
   *
   * @param {object} [opts] { quiet } quiet=true 时不打日志（退出流程里用）
   */
  clear(opts = {}) {
    if (this.state !== 'open') return false;
    this.resetTrackCache();   // 去重键清掉，空状态才发得出去
    const ok = this._sendState({
      update: 'setMusic',
      musicId: '',
      musicName: '',
      albumId: '',
      albumName: '',
      artists: [],
      duration: 0,
    });
    this._sendState({
      update: 'setCover',
      source: 'data',
      image: { mimeType: 'image/png', data: BLANK_COVER_PNG },
    });
    this._sendState({ update: 'setLyric', format: 'structured', lines: [] });
    this._sendState({ update: 'progress', progress: 0 });
    this._sendState({ update: 'paused' });
    this.lastSent = { music: '', cover: '', lyric: '' };
    if (!opts.quiet) this.log.info('已清空 AMLL Player 的显示');
    return ok;
  }

  /**
   * 退出前的收尾：先清空显示，给 WebSocket 一点时间把帧发完，再断开连接。
   * 直接 exit 会让最后几条 state 丢在发送缓冲里，AMLL 那边就清不干净。
   */
  async shutdownClear(waitMs = 160) {
    if (this.state !== 'open') {
      this.disconnect();
      return false;
    }
    const ok = this.clear({ quiet: true });
    await new Promise((r) => {
      const t = setTimeout(r, waitMs);
      if (t.unref) t.unref();
    });
    this.disconnect();
    this.log.info('已清空 AMLL 显示并断开连接');
    return ok;
  }

  status() {
    return {
      enabled: this.enabled,
      url: this.url,
      state: this.state,
      connected: this.state === 'open',
      lastError: this.lastError,
      retry: this.retry,
      peerVolume: this.peerVolume,
    };
  }
}

// ---------- LRC -> structured ----------

/** 解析 [mm:ss.xx] / [mm:ss:xx] / [mm:ss] 行，返回 [{ time, text }]（按时间升序、去重） */
function parseLrc(lrcText) {
  const out = [];
  const seen = new Set();
  for (const raw of String(lrcText || '').split(/\r?\n/)) {
    const timeTags = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (!timeTags.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, '').trim();
    if (!text) continue;
    for (const m of timeTags) {
      const min = Number(m[1]) || 0;
      const sec = Number(m[2]) || 0;
      const frac = m[3] ? Number(String(m[3]).padEnd(3, '0').slice(0, 3)) : 0;
      const ms = min * 60000 + sec * 1000 + frac;
      const key = `${ms}|${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ time: ms, text });
    }
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

/**
 * LRC -> AMLL structured lines
 * @param {string} lrcText
 * @param {object} [opts] { durationMs }
 */
function lrcToStructured(lrcText, opts = {}) {
  const items = parseLrc(lrcText);
  if (!items.length) return [];
  const durationMs = Math.max(0, Number(opts.durationMs) || 0);
  const DEFAULT_LINE = 4200;   // 最后一行没有下一行时，按 4.2s 估

  const lines = [];
  for (let i = 0; i < items.length; i++) {
    const cur = items[i];
    const next = items[i + 1];
    let end = next ? next.time : Math.min(cur.time + DEFAULT_LINE, durationMs || cur.time + DEFAULT_LINE);
    if (end <= cur.time) end = cur.time + 800;

    // 同一时间戳多行（原词 + 翻译）：合并成一行，翻译放 translatedLyric
    const sameTime = [];
    let j = i;
    while (j < items.length && items[j].time === cur.time) { sameTime.push(items[j]); j++; }
    i = j - 1;

    const main = sameTime[0].text;
    const extra = sameTime.length > 1 ? sameTime.slice(1).map((x) => x.text).join(' / ') : '';
    // 有些源把翻译用 " / " 拼在同一行里
    const parts = main.split(/\s+\/\s+/);
    const text = parts[0];
    const translated = extra || (parts.length > 1 ? parts.slice(1).join(' / ') : '');

    lines.push({
      startTime: cur.time,
      endTime: end,
      // 无逐字时间：整行作为一个 word，AMLL 按行高亮
      words: [{ startTime: cur.time, endTime: end, word: text }],
      translatedLyric: translated || undefined,
      isBG: /^[（(【\[]/.test(text) && /[）)】\]]$/.test(text),
    });
  }
  return lines;
}

// ---------- 纯音乐 / 无歌词占位词 ----------

// 网易云对纯音乐不给空歌词，而是推一行占位提示（「纯音乐，请欣赏」/
// 「此歌曲为没有填词的纯音乐，请您欣赏」…）。直接推过去 AMLL 会把它当成 1 行真歌词，
// 歌词页满屏只剩这几个字；统一识别成「没有歌词」→ 推空行 → AMLL 隐藏歌词视图、
// 直接显示封面大图。插件（amll extension/amll-dynamic-cover.js）里有一份同样的识别做兜底。
const TRAD_TO_SIMP = { 純: '纯', 樂: '乐', 請: '请', 賞: '赏', 詞: '词', 為: '为', 沒: '没', 這: '这', 該: '该', 暫: '暂', 無: '无' };
const INSTRUMENTAL_TEXT_RE = /^(?:(?:此|该|本|这)?(?:首)?(?:歌曲?)?(?:为|是)?)?(?:没有填词的)?纯音乐(?:[，,。.、\s:：\-—~～]*(?:请|请您|敬请)?欣赏)?[。.！!~～]*$/;
const INSTRUMENTAL_TEXT_RE2 = /^(?:暂无歌词|没有歌词|无歌词|此歌曲没有歌词|该歌曲没有歌词|纯音乐无歌词|纯音乐没有歌词|instrumental(?:\s+music)?)[\s。.！!~～]*$/i;

/** 一行文本是不是「没歌词」：空白，或纯音乐占位词（简繁都认，括号 / 标点可带可不带） */
function isInstrumentalText(text) {
  let t = String(text || '').replace(/[純樂請賞詞為沒這該暫無]/g, (ch) => TRAD_TO_SIMP[ch] || ch).trim();
  t = t.replace(/^[（(【\[「『]+/, '').replace(/[）)】\]」』]+$/, '').trim();
  if (!t) return true;
  return INSTRUMENTAL_TEXT_RE.test(t) || INSTRUMENTAL_TEXT_RE2.test(t);
}

/**
 * 歌词行是否等于「没有歌词」：空数组，或者每一行都是空白 / 纯音乐占位词。
 * 只要夹了一行真歌词就返回 false（宁可照常显示，也不误藏）。
 */
function isInstrumentalLines(lines) {
  if (!Array.isArray(lines) || !lines.length) return true;
  for (const line of lines) {
    if (!line) continue;
    const text = Array.isArray(line.words)
      ? line.words.map((w) => (w && w.word) || '').join('')
      : String(line.word || line.text || '');
    if (!isInstrumentalText(text)) return false;
  }
  return true;
}

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h;
}

module.exports = new AmllBridge();
module.exports.lrcToStructured = lrcToStructured;
module.exports.parseLrc = parseLrc;
module.exports.isInstrumentalText = isInstrumentalText;
module.exports.isInstrumentalLines = isInstrumentalLines;
