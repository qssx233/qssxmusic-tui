'use strict';
/**
 * 播放队列（CLI 的「播放列表」）。
 *
 * 之前 CLI 只能一首一首地 /play，没有列表概念：
 *   搜完专辑想连着听，得自己记住编号；播完一首也不会自动下一首。
 * 这个模块把「要播什么、按什么顺序播、现在播到哪」收拢到一处：
 *
 *   - 加入：整张专辑 / 整个歌单 / 搜索结果任意几首，都能一键入列
 *   - 模式：顺序（sequence）/ 倒序（reverse）/ 随机（shuffle，一轮不重复）
 *   - 切歌：next / prev，随机模式下 prev 沿着真实播放历史回退
 *   - 自动续播：本机 ffplay 播完一首，preview 会发 playEnded，这里接着播下一首
 *   - 持久化：data/queue.json，重启 CLI 队列还在（不会自动开播）
 *
 * 队列只存歌曲的「可播放字段」（id/名字/歌手/专辑/时长/封面），
 * 不存网易原始响应（_raw 很大），避免 queue.json 膨胀。
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const config = require('./config');
const preview = require('./preview');
const logger = require('./logger');

const log = logger.child('queue');

const MODES = { sequence: '顺序', reverse: '倒序', shuffle: '随机' };
const MODE_ALIAS = {
  sequence: 'sequence', seq: 'sequence', order: 'sequence', normal: 'sequence', 顺序: 'sequence',
  reverse: 'reverse', rev: 'reverse', desc: 'reverse', 倒序: 'reverse', 逆序: 'reverse',
  shuffle: 'shuffle', random: 'shuffle', rand: 'shuffle', 随机: 'shuffle',
};
// 队列容量：足以放下 1500 首的大歌单，留一点余量给多次 /qa 叠加
const MAX_ITEMS = 3000;
const FILE = path.join(config.DATA_DIR, 'queue.json');

/** 队列里够用就行的歌曲字段（能被 preview/resolveUrl 直接消费） */
function trimSong(s) {
  if (!s || s.id == null) return null;
  return {
    id: s.id,
    name: s.name || String(s.id),
    artists: Array.isArray(s.artists) ? s.artists.slice(0, 8) : [],
    artistText: s.artistText || (Array.isArray(s.artists) ? s.artists.join(' / ') : ''),
    albumId: s.albumId == null ? null : s.albumId,
    albumName: s.albumName || '',
    albumArtist: s.albumArtist || '',
    duration: Number(s.duration) || 0,
    cover: s.cover || '',
    _platform: s._platform || undefined,
    // B 站歌曲的身份：bvid + cid（cid 没有也能现取）
    bvid: s.bvid || undefined,
    cid: s.cid || undefined,
  };
}

function shuffleArray(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

class PlayQueue extends EventEmitter {
  constructor() {
    super();
    this.items = [];          // [{ uid, song, addedAt }]
    this.index = -1;          // 当前播放位置；-1 = 还没开始
    this.mode = 'sequence';
    this.loop = true;         // 播到队尾是否回到开头
    this.autoNext = true;     // 一首播完自动下一首
    this._seq = 0;
    this._bag = [];           // 随机模式：本轮还没播到的索引
    this._playedThisRound = new Set(); // 随机模式：本轮已经播过的索引（防止手动点播后再撞上）
    this._prevStack = [];     // 真实播放历史（prev 用）
    this._saveTimer = null;
    this._restoring = true;
    this._playedAt = 0;       // 本次起播时间（判断「秒结束」用）
    this._quickEnds = 0;      // 连续「刚播就结束」的次数
    this._autoPaused = false; // 连续失败后暂停自动续播，避免死循环刷日志
    // 真实累计已播时长（ms）。以前顶栏用「当前项之前的整曲时长 + 进度」，
    // 顺序播时看着没问题，但随机模式是乱跳的：跳到第 1097 首并不等于听过 1096 首，
    // 于是顶栏会显示一个根本不存在的时长（todo 第 10 条）。改成只认「真的放出来的时间」。
    this._playedMs = 0;
    this._lastPos = 0;        // 上一帧的播放位置（同一首内做差）
    this._lastAt = 0;         // 上一帧的墙钟时间（给增量上界）
    this._trackKey = '';      // 上一帧的曲目身份，用来判断「换歌了」

    // 本机 ffplay 自然播完 → preview 发 playEnded → 自动续播
    preview.on('command', (c) => this._onPreviewCommand(c));
    // 播放进度每秒一帧 → 顺手结算已播时长（暂停时位置不动，不会加）
    preview.on('state', (s) => this._noteState(s));
    this.load();
    process.once('exit', () => { try { this.flush(); } catch (e) { /* 忽略 */ } });
  }

  // ---------- 持久化 ----------
  load() {
    try {
      if (!fs.existsSync(FILE)) return this;
      const raw = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
      const items = [];
      for (const it of Array.isArray(raw.items) ? raw.items : []) {
        const song = trimSong(it && it.song);
        if (!song) continue;
        items.push({
          uid: (it && it.uid) || `${song.id}@${++this._seq}`,
          song,
          addedAt: (it && it.addedAt) || Date.now(),
        });
      }
      this.items = items.slice(0, MAX_ITEMS);
      const mode = MODE_ALIAS[raw.mode];
      if (mode) this.mode = mode;
      if (typeof raw.loop === 'boolean') this.loop = raw.loop;
      if (typeof raw.autoNext === 'boolean') this.autoNext = raw.autoNext;
      const idx = Number(raw.index);
      this.index = Number.isInteger(idx) && idx >= 0 && idx < this.items.length ? idx : -1;
      // 累计已播跟着队列一起恢复：否则重启 CLI 后顶栏会变成「已播 0:00 / 45:37」，
      // 明明听了一下午却像刚打开
      const played = Number(raw.playedMs);
      this._playedMs = Number.isFinite(played) && played > 0 ? played : 0;
      // uid 序号要接着最大的往下发，避免恢复后重名
      for (const it of this.items) {
        const n = Number(String(it.uid).split('@').pop());
        if (Number.isFinite(n) && n > this._seq) this._seq = n;
      }
      this._resetBag();
      log.debug(`已恢复播放列表：${this.items.length} 首 · ${this.mode}`);
    } catch (e) {
      log.warn(`读取播放列表失败（忽略）：${e.message}`);
    } finally {
      this._restoring = false;
    }
    return this;
  }

  flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    try {
      if (!fs.existsSync(config.DATA_DIR)) fs.mkdirSync(config.DATA_DIR, { recursive: true });
      const tmp = `${FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        version: 1,
        mode: this.mode,
        loop: this.loop,
        autoNext: this.autoNext,
        index: this.index,
        playedMs: Math.round(this._playedMs),
        items: this.items,
        savedAt: Date.now(),
      }, null, 2), 'utf-8');
      fs.renameSync(tmp, FILE);
    } catch (e) {
      log.warn(`保存播放列表失败：${e.message}`);
    }
  }

  _persist() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flush();
    }, 500);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  // ---------- 查询 ----------
  list() { return this.items.slice(); }

  length() { return this.items.length; }

  modeText(mode) { return MODES[mode || this.mode] || mode; }

  current() {
    return this.index >= 0 && this.items[this.index] ? this.items[this.index].song : null;
  }

  /** 完整快照（CLI 打印、程序化调用用） */
  snapshot() {
    return {
      mode: this.mode,
      modeText: this.modeText(),
      index: this.index,
      total: this.items.length,
      loop: this.loop,
      autoNext: this.autoNext,
      current: this.current(),
      items: this.items.slice(),
    };
  }

  /**
   * 队列总时长 / 真实累计已播（ms）。
   * playedMs 只统计「真的放出来的时间」（见 _noteState），跟队列位置无关：
   * 随机模式跳到第 1097 首时，已播仍然只是你实际听掉的那点时间。
   * totalMs 是整个队列的时长总和（队列长度），不是「剩余」。
   */
  timeInfo(positionMs) {
    let totalMs = 0;
    for (const it of this.items) totalMs += Number(it.song && it.song.duration) || 0;
    // 渲染时顺手结算一帧：两次 state 事件之间的零头也不算丢
    if (Number.isFinite(Number(positionMs))) {
      try {
        const st = preview.status();
        this._noteState({ song: st.song, playing: st.playing, positionMs });
      } catch (e) { /* 结算失败不影响显示 */ }
    }
    return { playedMs: Math.round(this._playedMs), totalMs };
  }

  /**
   * 结算一帧播放进度，累加到「真实已播」。
   *
   * 为什么不用「当前索引之前的时长和」：顺序播时它等于已播，随机播时它是假的。
   * 这里按位置增量累加，但增量用墙钟时间封顶 —— 拖动进度条 / 换直链从别处续播
   * 会一次跳几十秒，那不是「听过的」，不能算进已播。
   */
  _noteState(st) {
    if (!st || !st.song) { this._trackKey = ''; return; }
    const key = String(st.song.id);
    // 只在「放的就是队列当前这一首」时记账：/play 随手点的队列外歌曲不该算进队列已播
    const cur = this.current();
    if (!cur || String(cur.id) !== key) { this._trackKey = ''; return; }
    const pos = Math.max(0, Number(st.positionMs) || 0);
    const now = Date.now();
    if (key !== this._trackKey) {
      // 换歌：上一首的进度上一帧已经结算过，新的一首从当前位置起算
      this._trackKey = key;
      this._lastPos = pos;
      this._lastAt = now;
      return;
    }
    if (st.playing && pos > this._lastPos) {
      const wall = Math.max(0, now - this._lastAt);
      this._playedMs += Math.min(pos - this._lastPos, wall + 1500);
    }
    this._lastPos = pos;
    this._lastAt = now;
  }

  /** TUI 状态栏用的紧凑信息 */
  now() {
    return {
      mode: this.mode,
      modeText: this.modeText(),
      index: this.index,
      total: this.items.length,
      name: this.current() ? this.current().name : '',
      loop: this.loop,
    };
  }

  // ---------- 增删 ----------
  /**
   * 加入队列。
   * @param {Array|object} songs 歌曲或歌曲数组
   * @param {object} [opts]
   *   at       'end'（默认）| 'next'（插到当前之后）| 数字（0 基插入位置）
   *   dedupe   跳过已在队列里的同 id 歌曲
   * @returns {{added:number, skipped:number, total:number}}
   */
  add(songs, opts = {}) {
    const arr = (Array.isArray(songs) ? songs : [songs]).map(trimSong).filter(Boolean);
    if (!arr.length) return { added: 0, skipped: 0, total: this.items.length };

    const seen = new Set(this.items.map((it) => String(it.song.id)));
    const fresh = [];
    let skipped = 0;
    for (const song of arr) {
      const key = String(song.id);
      if (opts.dedupe && seen.has(key)) { skipped++; continue; }
      seen.add(key);
      fresh.push({ uid: `${key}@${++this._seq}`, song, addedAt: Date.now() });
    }
    if (!fresh.length) return { added: 0, skipped, total: this.items.length };

    let at = this.items.length;
    if (opts.at === 'next') at = this.index >= 0 ? this.index + 1 : 0;
    else if (typeof opts.at === 'number' && Number.isFinite(opts.at)) {
      at = Math.max(0, Math.min(this.items.length, Math.round(opts.at)));
    }
    this.items.splice(at, 0, ...fresh);
    // 插在当前项前面时，当前索引要跟着后移，否则「正在播的那首」会错位
    if (this.index >= 0 && at <= this.index) this.index += fresh.length;
    if (this.items.length > MAX_ITEMS) {
      this.items = this.items.slice(0, MAX_ITEMS);
      if (this.index >= this.items.length) this.index = this.items.length - 1;
    }

    this._resetBag();
    this._persist();
    this.emit('change', this.snapshot());
    log.info(`播放列表 +${fresh.length} 首${skipped ? `，跳过重复 ${skipped} 首` : ''} → 共 ${this.items.length} 首`);
    return { added: fresh.length, skipped, total: this.items.length, at };
  }

  /** 清空队列（默认不打断正在播放的声音） */
  clear(opts = {}) {
    const total = this.items.length;
    this.items = [];
    this.index = -1;
    this._bag = [];
    this._playedThisRound = new Set();
    this._prevStack = [];
    // 队列清空 = 换了一份要听的东西，累计已播从头算（否则新队列一进来就显示听了三小时）
    this._playedMs = 0;
    this._lastPos = 0;
    this._lastAt = 0;
    this._trackKey = '';
    if (opts.stop) {
      try { preview.stop(); } catch (e) { /* 忽略 */ }
    }
    this._persist();
    this.emit('change', this.snapshot());
    log.info(`播放列表已清空（${total} 首）${opts.stop ? '，并停止播放' : ''}`);
    return { removed: total, total: 0 };
  }

  /**
   * 移除第 i 首（0 基）。
   * 删除的是当前播放项时，索引指向原下一首（声音不打断），索引越界则回到末尾。
   */
  removeAt(i) {
    const at = Math.round(Number(i));
    if (!Number.isInteger(at) || at < 0 || at >= this.items.length) {
      throw new Error(`队列序号无效：${i}（共 ${this.items.length} 首）`);
    }
    const [gone] = this.items.splice(at, 1);
    if (this.index >= 0) {
      if (at < this.index) this.index--;
      else if (at === this.index) {
        // 移除当前：不切歌，索引停在「原下一首」的位置
        if (this.index >= this.items.length) this.index = this.items.length - 1;
        if (!this.items.length) this.index = -1;
      }
    }
    this._resetBag();
    this._persist();
    this.emit('change', this.snapshot());
    return { removed: gone };
  }

  /** 按 uid 移除（程序化调用方便） */
  remove(uid) {
    const at = this.items.findIndex((it) => String(it.uid) === String(uid));
    if (at < 0) throw new Error(`队列里没有 ${uid}`);
    return this.removeAt(at);
  }

  // ---------- 模式 ----------
  setMode(mode) {
    const m = MODE_ALIAS[String(mode || '').toLowerCase()] || MODE_ALIAS[mode];
    if (!m) throw new Error(`未知模式：${mode}（顺序 seq / 倒序 rev / 随机 shuffle）`);
    this.mode = m;
    this._resetBag();
    this._persist();
    this.emit('change', this.snapshot());
    log.info(`播放模式 → ${MODES[m]}`);
    return { mode: m, text: MODES[m] };
  }

  setLoop(on) {
    this.loop = !!on;
    this._persist();
    // 立刻广播一次：面板/网页的「循环」状态不用等下一次切歌才刷新
    this.emit('change', this.snapshot());
    return { loop: this.loop };
  }

  setAutoNext(on) {
    this.autoNext = !!on;
    this._persist();
    return { autoNext: this.autoNext };
  }

  /**
   * 重新洗一副牌。随机模式的目标不是「每首都随机」，而是「一轮把整个队列播完且不重复」：
   * 队列每次变动 / 切模式 / 手动点播时重洗，当前曲记为「本轮已播」，从剩余里抽。
   */
  _resetBag() {
    this._bag = [];
    this._playedThisRound = new Set();
    if (this.mode === 'shuffle' && this.items.length) {
      if (this.index >= 0) this._playedThisRound.add(this.index);
      this._bag = shuffleArray(this.items.map((_, i) => i).filter((i) => !this._playedThisRound.has(i)));
    }
  }

  /** 手动点播某首：从本轮牌堆里划掉，避免下一首又抽到它 */
  _markPlayed(i) {
    if (this.mode !== 'shuffle') return;
    if (i >= 0) this._playedThisRound.add(i);
    if (this._bag.length) this._bag = this._bag.filter((x) => x !== i);
  }

  // ---------- 播放 ----------
  /**
   * 只把「当前项」指针挪到第 i 首，不重新起播。
   * 场景：用户 /play 单曲时这首正好在队列里，把指针对齐，之后 /next 才接得顺。
   */
  focus(i) {
    const at = Math.round(Number(i));
    if (!Number.isInteger(at) || at < 0 || at >= this.items.length) return { ok: false };
    this.index = at;
    // 对齐指针（/play 单曲正好在队列里）不该打断随机模式本轮进度，划掉这首即可
    this._markPlayed(at);
    this._persist();
    this.emit('change', this.snapshot());
    return { ok: true, index: at };
  }

  /**
   * 播放第 i 首（0 基）。
   * 同一首重复点击时走 seek(0)，避免 preview 认为「已经在播」而不重启 ffplay。
   */
  async play(i) {
    if (!this.items.length) throw new Error('播放列表是空的：先 /qa 加入，或 /album <id> --add');
    let at = Number(i);
    if (!Number.isFinite(at)) at = this.index >= 0 ? this.index : 0;
    at = Math.max(0, Math.min(this.items.length - 1, Math.round(at)));
    const item = this.items[at];

    const prevIndex = this.index;
    this.index = at;
    this._markPlayed(at);
    if (prevIndex >= 0 && prevIndex !== at) {
      this._prevStack.push(prevIndex);
      if (this._prevStack.length > 200) this._prevStack.shift();
    }
    this._persist();
    this.emit('change', this.snapshot());

    try {
      const st = preview.status();
      const same = st.active && st.song && String(st.song.id) === String(item.song.id);
      if (same) {
        // 同一首：在播就从头再来，暂停就恢复
        preview.notePlayed();   // 从头再播也算本次听了一首
        preview.seek(0);
        if (!st.playing) await preview.resume({ from: 'queue' });
      } else {
        await preview.play(item.song, { origin: 'queue' });
      }
    } catch (e) {
      this.emit('error', e);
      throw e;
    }
    log.info(`▷ [${at + 1}/${this.items.length}] ${item.song.name} — ${item.song.artistText || ''}`);
    this._playedAt = Date.now();
    this._autoPaused = false;
    return { ok: true, index: at, total: this.items.length, song: item.song };
  }

  /**
   * 下一首 / 上一首。
   * @param {object} [opts] { dir: 1|-1, auto:boolean }
   */
  async step(opts = {}) {
    if (!this.items.length) throw new Error('播放列表是空的：先 /qa 加入，或 /album <id> --add');
    const dir = opts.dir === -1 ? -1 : 1;
    const target = dir > 0 ? this._nextIndex() : this._prevIndex();
    if (target < 0) {
      this.emit('end', { reason: 'no-more' });
      return { ok: false, reason: 'no-more' };
    }
    return this.play(target);
  }

  next(opts = {}) { return this.step({ ...opts, dir: 1 }); }
  prev(opts = {}) { return this.step({ ...opts, dir: -1 }); }

    /**
   * 还没播到的曲目数（私人FM续推用）。
   * 顺序 = 当前位置之后；倒序 = 当前位置之前；随机 = 本轮牌堆剩余；
   * 还没开始播（index < 0）时算整个队列。
   */
  upcomingCount() {
    const n = this.items.length;
    if (!n || this.index < 0) return n;
    if (this.mode === 'shuffle') return this._bag.length;
    if (this.mode === 'reverse') return this.index;
    return n - this.index - 1;
  }

  /** 只看下一首是谁，不动牌堆（预缓存用） */
  peekNextIndex() {
    const n = this.items.length;
    if (!n || this.index < 0) return -1;
    if (this.mode !== 'shuffle') {
      const i = this.index + (this.mode === 'reverse' ? -1 : 1);
      if (i >= 0 && i < n) return i;
      return this.loop ? (i < 0 ? n - 1 : 0) : -1;
    }
    for (let k = this._bag.length - 1; k >= 0; k--) {
      const i = this._bag[k];
      if (i >= 0 && i < n && i !== this.index && !this._playedThisRound.has(i)) return i;
    }
    return -1;   // 本轮已发完：等真正切歌时再开新一轮，预缓存不提前洗牌
  }

  _nextIndex() {
    const n = this.items.length;
    if (!n) return -1;
    if (this.index < 0) return this.mode === 'reverse' ? n - 1 : 0;

    if (this.mode === 'shuffle') {
      // 先发本轮剩下的牌；发完才开新一轮（新一轮 = 全队列重洗，当前曲算已播）
      while (this._bag.length) {
        const i = this._bag.pop();
        if (i >= 0 && i < n && i !== this.index && !this._playedThisRound.has(i)) return i;
      }
      if (!this.loop) return -1;
      this._playedThisRound = new Set(this.index >= 0 ? [this.index] : []);
      this._bag = shuffleArray(this.items.map((_, i) => i).filter((i) => !this._playedThisRound.has(i)));
      // 队列只有一首时洗完也是空牌堆：loop 开着就原地重播这首，不能报「最后一首」
      return this._bag.length ? this._bag.pop() : Math.max(0, this.index);
    }

    // 倒序模式 = 列表从后往前播，所以「下一首」是 index-1
    const i = this.index + (this.mode === 'reverse' ? -1 : 1);
    if (i >= 0 && i < n) return i;
    if (!this.loop) return -1;
    return i < 0 ? n - 1 : 0;
  }

  _prevIndex() {
    const n = this.items.length;
    if (!n) return -1;

    // 随机模式：沿着真实播放历史回退，比「随机倒着取」符合直觉
    if (this.mode === 'shuffle') {
      while (this._prevStack.length) {
        const i = this._prevStack.pop();
        if (i >= 0 && i < n && i !== this.index) {
          // 回退到已播过的曲子，把它放回本轮牌堆，避免 forward 又抽到别的造成混乱
          this._playedThisRound.delete(i);
          if (this._bag.length) this._bag.push(i);
          return i;
        }
      }
      return this.index >= 0 ? this.index : 0;
    }

    if (this.index < 0) return 0;
    const i = this.index + (this.mode === 'reverse' ? 1 : -1);
    if (i >= 0 && i < n) return i;
    if (!this.loop) return -1;
    return i < 0 ? n - 1 : 0;
  }

  /** preview 播完一首：自动接续下一首（网页端挂着的也可能会接，二者互不感知） */
  _onPreviewCommand(c) {
    if (!c || c.command !== 'playEnded') return;
    if (!this.autoNext || !this.items.length || this.index < 0) return;

    // 防死循环：一首歌刚起播就结束（取流失败 / 格式不支持 / 被立刻打断）时，
    // 单曲循环会陷入 0.5s 一轮的「播放→结束→再播放」，日志炸屏且毫无意义。
    const elapsed = Date.now() - (this._playedAt || 0);
    if (elapsed < 3000) this._quickEnds++;
    else this._quickEnds = 0;
    if (this._quickEnds >= 4) {
      if (!this._autoPaused) {
        this._autoPaused = true;
        log.warn('连续多首刚起播就结束（可能是取流失败），已暂停自动续播；/next 可手动继续');
      }
      return;
    }

    // 稍等一下：end 事件里 preview 的 session 还在收尾，立刻换歌偶尔会被旧状态覆盖
    setTimeout(() => {
      this.next({ auto: true }).catch((e) => {
        log.warn(`自动下一首失败：${e.message}`);
      });
    }, 120);
  }
}

module.exports = new PlayQueue();
module.exports.PlayQueue = PlayQueue;
module.exports.MODES = MODES;
module.exports.trimSong = trimSong;
