'use strict';
/**
 * 本地出声播放器（"真·后端播放"）。
 *
 * 声音不走浏览器 <audio>，而是由后端在本机 spawn 一个 ffplay 进程驱动声卡。
 * 浏览器（或 CLI）只做遥控器：播放 / 暂停 / 进度 / 音量 / 上一首 / 下一首。
 *
 * 为什么用 ffplay：
 *   - 机器自带 ffmpeg（System32），ffplay 天然支持本地文件与网络 URL，且能直接输出到默认扬声器；
 *   - 免去 speaker 这类需要 node-gyp 编译的原生模块（Windows + Node v22 无 MSVC 时几乎装不上）。
 *
 * 控制方式：不依赖 ffplay 的交互按键，而是把状态记录在内存，seek/音量/暂停都通过
 * 重启 ffplay（用 -ss 从指定位置起播）实现；对本地文件也可用 stdin 发命令（q/p/空格/方向键），
 * 但为跨「本地文件 / 网络流」统一，统一采用「记录状态 + 需要时重启进程」的策略。
 *
 * 进度同步：ffplay 不会主动报进度，这里用「起播时间 + 已播放时长」估算，播放/暂停时校正。
 */
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { getFFplay } = require('./ffmpeg');
const volumeBridge = require('./volume-bridge');
const logger = require('./logger');

const log = logger.child('player');

class LocalPlayer extends EventEmitter {
  constructor() {
    super();
    this.proc = null;          // 当前 ffplay 进程
    this.track = null;         // { url, headers, local, durationMs }
    this.playing = false;
    this.volume = 1;           // 0~1（ffplay 的 -volume 是 0~100，映射时 *100）
    this.positionMs = 0;       // 当前进度（估算）
    this.anchorMs = 0;         // 本次起播时的进度锚点
    this.anchorAt = 0;         // 本次起播的时间戳
    this.startSeq = 0;         // 起播序号，用于识别「旧进程退出」是否过期
    this.tickTimer = null;     // 进度广播定时器
    this._volTimer = null;     // 音量合并定时器（拖滑块时不反复重启）
    this._bridge = false;      // 当前 ffplay 是否走「会话音量」模式（此时 -volume 固定 100）
    // 音频输出驱动：'' = 让 SDL 自己选（Windows 上首选 wasapi），'directsound' = 回退档。
    // 蓝牙耳机切换 / 设备被独占时 wasapi 会打不开，ffplay 打一行 "audio open failed" 就
    // 以 code 0 退出 —— 上层看起来就是「歌 0 秒播完」，于是当成流截断反复续播（todo 第 17 条）。
    this._driver = '';
    this._deviceRetried = false;
  }

  /** 播放中每 500ms 广播一次进度（否则 CLI/AMLL 的进度条不动） */
  _ensureTick() {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      if (this.playing && this.proc) {
        this.emit('state', this.status());
      }
    }, 500);
  }

  _clearTick() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  /** 当前估算进度（毫秒） */
  _now() {
    if (!this.playing) return this.positionMs;
    const elapsed = Date.now() - this.anchorAt;
    const dur = this.track && this.track.durationMs ? this.track.durationMs : 0;
    const p = this.anchorMs + elapsed;
    return dur ? Math.min(p, dur) : p;
  }

  /** 实际播的是本地文件还是网络流 */
  isActive() { return !!this.proc; }

  /**
   * 播放一首。
   * @param {object} track { url, headers, local, durationMs }
   * @param {object} [opts] { startMs, volume }
   */
  async play(track, opts = {}) {
    this.stop({ silent: true });
    this.track = track;
    this.volume = Number.isFinite(Number(opts.volume)) ? Math.max(0, Math.min(1, Number(opts.volume))) : this.volume;
    this.positionMs = Math.max(0, Number(opts.startMs) || 0);
    // 换歌时给回退逻辑一次新机会（用户可能刚插上耳机 / 关掉了独占设备的程序），
    // 但已经切到 directsound 就保持住，不再每次先去撞 wasapi。
    this._deviceRetried = false;
    this._spawn();
    return { ok: true };
  }

  _spawn() {
    const t = this.track;
    if (!t) return;
    const seq = ++this.startSeq;
    // 音量桥懒启动：第一次真正要出声时才拉起常驻 PowerShell（服务启动时不再预热）
    if (volumeBridge.supported && !volumeBridge.isReady()) volumeBridge.start().catch(() => {});
    // 音量桥可用时，ffplay 自己固定 100，实际音量交给 Windows 会话音量（可运行时平滑调整）
    const useBridge = volumeBridge.isReady();
    this._bridge = useBridge;
    const args = [
      '-nodisp',                 // 纯音频，不弹视频窗口
      '-autoexit',               // 播完自动退出
      '-loglevel', 'error',      // 只吐错误，避免刷日志
      '-volume', String(useBridge ? 100 : Math.round(this.volume * 100)),
      '-i', t.url,
    ];
    // 从指定位置起播
    if (this.positionMs > 500) {
      args.unshift('-ss', String(this.positionMs / 1000));
    }
    // 网络流带自定义 header（网易 CDN 需要 Referer，B 站还要 UA）
    // ffplay 的 -headers 只认一个值，多个 -headers 会互相覆盖，
    // 所以把所有头按 ffmpeg 约定用 CRLF 拼成一串。
    if (!t.local && t.headers && Object.keys(t.headers).length) {
      const hs = Object.entries(t.headers)
        .filter(([k]) => k.toLowerCase() !== 'range') // Range 交给 ffplay 自己处理
        .map(([k, v]) => `${k}: ${v}`);
      if (hs.length) args.unshift('-headers', hs.join('\r\n'));
    }
    // 网络流：让 ffmpeg 自己扛住抖动，别一断线就 EOF 退出。
    // 不加这些的话，CDN 偶发抽风时 ffplay 会「正常」退出（code 0），
    // 播完判定就会以为这首歌结束 → 突然跳到下一首。
    if (!t.local) {
      args.unshift(
        '-reconnect', '1',            // 断线重连
        '-reconnect_streamed', '1',   // 流式输入也重连
        '-reconnect_at_eof', '1',     // 读到 EOF 也重连一次（截断的流）
        '-reconnect_delay_max', '4',  // 重连最长等 4 秒
      );
    }

    let proc;
    try {
      // stderr 留一小段：ffplay 为什么退出（403/超时/解码错）只能从这里看出来
      const env = this._driver ? { ...process.env, SDL_AUDIODRIVER: this._driver } : process.env;
      proc = spawn(getFFplay(), args, { stdio: ['ignore', 'ignore', 'pipe'], env });
    } catch (e) {
      log.warn(`ffplay 启动失败：${e.message}`);
      this.emit('error', new Error(`ffplay 启动失败：${e.message}`));
      return;
    }

    let errTail = '';
    if (proc.stderr) {
      proc.stderr.on('data', (d) => {
        errTail = (errTail + d.toString()).slice(-800);
      });
    }

    this.proc = proc;
    this.playing = true;
    this.anchorMs = this.positionMs;
    this.anchorAt = Date.now();
    this.spawnedAt = Date.now();
    this._ensureTick();
    // 新进程的音频会话默认 100%，先压到静音再淡入当前音量
    if (useBridge) volumeBridge.apply(proc.pid, this.volume).catch(() => {});

    proc.on('error', (e) => {
      if (seq !== this.startSeq) return; // 已被新进程取代
      this.playing = false;
      log.warn(`ffplay 进程错误：${e.message}`);
      this.emit('error', e);
    });

    proc.on('exit', (code, signal) => {
      if (seq !== this.startSeq) return; // 过期进程（被 seek / 换歌主动 kill），忽略
      this.proc = null;
      const playedMs = Date.now() - this.spawnedAt;   // 这个进程活了多久
      this.positionMs = this._now();
      const ended = this.playing; // 还在播时退出 = 自然播完（或被打断）
      this.playing = false;
      this._clearTick();

      // 声卡打不开：ffplay 只吐一句 "audio open failed"，然后**以 code 0 退出**，
      // 从退出码完全看不出是失败。不识别它的话，上层会当成「这首歌播完了」或「流被截断」。
      // 只认这一句：文件不存在（"No such file or directory"）和格式不认（"Invalid data"）
      // 都会顺带打出 "Failed to open file"，用那句判会把坏文件误报成声卡问题。
      const deviceFail = /audio open failed/i.test(errTail) && code === 0 && playedMs < 5000;
      if (deviceFail && !this._deviceRetried && this._driver !== 'directsound') {
        // 回退到 directsound 再来一次：wasapi 在蓝牙切换 / 设备被独占时经常打不开，
        // 而 directsound 基本都能出声（延迟略高，总比没声音强）。
        this._deviceRetried = true;
        this._driver = 'directsound';
        log.warn('音频输出设备打不开（ffplay: audio open failed），已回退到 directsound 重试');
        this._spawn();
        return;
      }

      // code 0 + signal null = 正常结束（-autoexit 播完）
      const natural = (code === 0 && !signal) || ended === false;
      if (code === 0 || signal === 'SIGTERM' || signal === 'SIGINT') {
        // 正常退出 / 被我们 kill：不报错
      } else {
        log.warn(`ffplay 异常退出（code=${code}, signal=${signal}，存活 ${playedMs}ms）`
          + (errTail ? `：${errTail.trim().split('\n').pop()}` : ''));
      }
      // early = 刚起播就挂（多半是直链签名过期 / 网络断了），上层可据此重解析重试
      this.emit('end', {
        natural: natural && code === 0,
        code, signal,
        wasPlaying: ended,
        playedMs,
        early: playedMs < 4000,
        deviceError: deviceFail,
        positionMs: this.positionMs,
      });
      this.emit('state', this.status());
    });

    this.emit('state', this.status());
  }

  pause() {
    if (!this.proc || !this.playing) return { ok: true, unchanged: true };
    this._clearVolTimer();
    this.positionMs = this._now();
    this._kill();
    this.playing = false;
    this._clearTick();
    this.emit('state', this.status());
    return { ok: true, playing: false };
  }

  resume() {
    if (!this.track) return { ok: false, error: '没有正在播放的歌曲' };
    if (this.playing) return { ok: true, unchanged: true };
    this._spawn(); // 从当前进度继续
    return { ok: true, playing: true };
  }

  /** 跳转进度（毫秒）。播/暂停都支持；暂停时只改内存进度，播时重启进程。 */
  seek(ms) {
    if (!this.track) return { ok: false, error: '没有正在播放的歌曲' };
    const dur = this.track.durationMs || 0;
    let v = Math.max(0, Number(ms) || 0);
    if (dur) v = Math.min(v, dur);
    this.positionMs = v;
    this._clearVolTimer();
    if (this.playing) {
      this._kill();
      this._spawn();
    } else {
      this.anchorMs = v;
      this.emit('state', this.status());
    }
    return { ok: true, positionMs: v };
  }

  /**
   * 设置音量（0~1）。
   *
   * 优先走音量桥：ffplay 的 -volume 固定 100，改的是 Windows 会话音量 ——
   * 立即生效、不重启进程，拖滑块也不会「卡一下」。
   * 桥不可用时退回老办法：合并连续变化，等手停下来再重启一次 ffplay。
   */
  setVolume(v) {
    const val = Math.max(0, Math.min(1, Number(v) || 0));
    this.volume = val;
    if (volumeBridge.supported && !volumeBridge.isReady()) volumeBridge.start().catch(() => {});

    if (this.playing && this.proc) {
      // 桥可用且这个进程就是「桥模式」：直接渐变，零中断
      if (this._bridge && volumeBridge.isReady()) {
        this._clearVolTimer();
        volumeBridge.setVolume(this.proc.pid, val);
        this.emit('state', this.status());
        return { ok: true, volume: val, smooth: true };
      }
      // 桥刚就绪、但当前进程还是「-volume 固定值」模式：重启一次切到桥模式，之后就都平滑了
      if (!this._bridge && volumeBridge.isReady()) {
        this._clearVolTimer();
        this._applyVolumeNow();
        return { ok: true, volume: val };
      }
    }

    if (!this.playing || !this.proc) {
      this.emit('state', this.status());
      return { ok: true, volume: val };
    }
    // 无桥：真·防抖，每来一次就把计时器往后推，等手停下来才重启一次
    if (this._volTimer) clearTimeout(this._volTimer);
    this._volTimer = setTimeout(() => {
      this._volTimer = null;
      this._applyVolumeNow();
    }, 320);
    if (this._volTimer.unref) this._volTimer.unref();
    return { ok: true, volume: val, deferred: true };
  }

  /** 真正把音量写进 ffplay：从当前进度重启一次 */
  _applyVolumeNow() {
    if (!this.playing || !this.proc) return { ok: true, unchanged: true };
    this.positionMs = this._now();
    this._kill();
    this._spawn();
    return { ok: true };
  }

  _clearVolTimer() {
    if (this._volTimer) { clearTimeout(this._volTimer); this._volTimer = null; }
  }

  stop(opts = {}) {
    this._clearVolTimer();
    if (this.proc) {
      this.positionMs = this._now();
      this._kill();
    } else {
      this.positionMs = 0;
    }
    this.track = null;
    this.playing = false;
    this.startSeq++; // 使任何在途退出事件过期
    this._clearTick();
    if (!opts.silent) this.emit('state', this.status());
    return { ok: true };
  }

  _kill() {
    volumeBridge.cancelApply();
    const p = this.proc;
    this.startSeq++;   // 主动 kill = 作废旧进程，别让它的 exit 被当成「播完」
    if (!p) return;
    this.proc = null;
    try { p.kill(); } catch (e) { /* 忽略 */ }
  }

  /**
   * 只换音源地址（直链签名过期后重新解析的结果），不动进度与播放状态。
   * 正在播时会从当前进度无缝切到新地址。
   */
  updateTrack(patch = {}) {
    if (!this.track) return { ok: false, error: '没有正在播放的歌曲' };
    this.track = { ...this.track, ...patch };
    if (this.playing) {
      this.positionMs = this._now();
      this._kill();
      this._spawn();
    }
    return { ok: true };
  }

  status() {
    return {
      active: !!this.track,
      playing: this.playing,
      positionMs: Math.round(this._now()),
      volume: this.volume,
      local: this.track ? !!this.track.local : false,
    };
  }
}

module.exports = new LocalPlayer();
module.exports.LocalPlayer = LocalPlayer;
