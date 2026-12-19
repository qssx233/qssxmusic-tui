'use strict';
/**
 * 私人FM推送（lib/fm.js）
 *
 * 把网易云私人FM接进 CLI 播放队列，做成官方 App 那样的「无限电台」：
 *   - fm.start()：拉一批 FM 歌曲入列（去重），从新歌开始播，同时打开自动续推；
 *   - 自动续推：队列里「还没播到的歌」不足阈值时，自动再拉一批 FM 歌曲补到队尾；
 *     播到队尾（end 事件）也会立刻补一批并接着播，不会绕回队首（FM 模式顺手关掉列表循环）；
 *   - fm.stop()：只关自动续推，不动队列里已有的歌；
 *   - FM 每次只回约 3 首，且常和队列里已有的重复 → 入列走 dedupe，
 *     连续几批全是重复时停止本轮续推，等下一次切歌再试（避免死循环刷接口）。
 *
 * 状态（enabled / 累计推送数）持久化在 data/fm.json，重启 CLI 后续推仍在。
 * 队列监听挂在本模块（queue 的 change / end 事件），queue.js 本身不知道 FM 的存在。
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const logger = require('./logger');

const log = logger.child('fm');

// 还没播到的歌少于这个数就提前续推（提前一首的时长拉新歌，切歌时不用等）
const THRESHOLD = 2;
// 一次续推最多拉几批（每批约 3 首；FM 推荐池撞队列时不能无限拉）
const MAX_BATCHES = 3;
// 队列 end（播到队尾）后的续推：补完接着播新推的第一首
const STATE_FILE_NAME = 'fm.json';

class FmPusher extends EventEmitter {
  /**
   * @param {object} deps
   *   netease  {personalFm(): Promise<{songs:object[]}>}
   *   queue    播放队列（lib/queue.js：add/upcomingCount/length/play/setLoop/on）
   *   config   {DATA_DIR}
   */
  constructor({ netease, queue, config }) {
    super();
    this.netease = netease;
    this.queue = queue;
    this.config = config;
    this.state = { enabled: false, totalPushed: 0, lastPushAt: 0 };
    this._feeding = false;      // 续推互斥（change 事件会自己触发自己）
    this._feedSeq = 0;          // 打日志用的轮次号
    this._file = path.join(config.DATA_DIR, STATE_FILE_NAME);
    this._load();
    queue.on('change', () => { this.ensure().catch((e) => log.debug(`续推检查失败：${e.message}`)); });
    queue.on('end', () => { this._onQueueEnd().catch((e) => log.warn(`队尾续推失败：${e.message}`)); });
  }

  // ---------- 持久化 ----------
  _load() {
    try {
      if (!fs.existsSync(this._file)) return;
      const raw = JSON.parse(fs.readFileSync(this._file, 'utf-8'));
      if (typeof raw.enabled === 'boolean') this.state.enabled = raw.enabled;
      this.state.totalPushed = Number(raw.totalPushed) || 0;
      this.state.lastPushAt = Number(raw.lastPushAt) || 0;
    } catch (e) {
      log.warn(`读取 FM 状态失败（忽略）：${e.message}`);
    }
    if (this.state.enabled) log.info(`私人FM自动续推已恢复（累计推送 ${this.state.totalPushed} 首）`);
  }

  _save() {
    try {
      if (!fs.existsSync(this.config.DATA_DIR)) fs.mkdirSync(this.config.DATA_DIR, { recursive: true });
      const tmp = `${this._file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...this.state, savedAt: Date.now() }, null, 2), 'utf-8');
      fs.renameSync(tmp, this._file);
    } catch (e) {
      log.warn(`保存 FM 状态失败：${e.message}`);
    }
  }

  // ---------- 查询 ----------
  status() {
    return {
      enabled: this.state.enabled,
      threshold: THRESHOLD,
      upcoming: typeof this.queue.upcomingCount === 'function' ? this.queue.upcomingCount() : null,
      total: this.queue.length ? this.queue.length() : null,
      totalPushed: this.state.totalPushed,
      lastPushAt: this.state.lastPushAt,
      pushing: this._feeding,
    };
  }

  isEnabled() { return this.state.enabled; }

  // ---------- 开关 ----------
  /** 打开自动续推（不拉歌、不打断播放） */
  enable() {
    if (this.state.enabled) return { enabled: true };
    this.state.enabled = true;
    this._save();
    log.info('私人FM自动续推已开启');
    this.emit('change', this.status());
    return { enabled: true };
  }

  /** 关闭自动续推（队列里已有的歌不动） */
  disable() {
    if (!this.state.enabled) return { enabled: false };
    this.state.enabled = false;
    this._save();
    log.info('私人FM自动续推已关闭（队列不受影响）');
    this.emit('change', this.status());
    return { enabled: false };
  }

  /**
   * 一键开台：拉一批入列 + 打开续推 +（可选）从新推的第一首开始播。
   * @param {{play?:boolean}} [opts] play=true（默认）立即播新推的第一首
   * @returns {{enabled, songs, added, total, index, playing}}
   */
  async start(opts = {}) {
    const play = opts.play !== false;
    const before = this.queue.length ? this.queue.length() : 0;
    let last = null;
    let added = 0;
    for (let i = 0; i < MAX_BATCHES; i++) {
      last = await this.pushOnce();
      added += last.added;
      if (last.added >= 3) break;   // 一批就推满了，不用再拉
    }
    if (!added) {
      throw new Error('私人FM没有可推的新歌（拉到的都已在队列里，或推荐池为空）');
    }
    this.enable();
    // FM 是无限新歌流：列表循环开着会绕回队首重播旧歌，顺手关掉
    if (this.queue.loop && typeof this.queue.setLoop === 'function') {
      this.queue.setLoop(false);
      log.info('已关闭列表循环（私人FM只往前推新歌，不绕回队首）');
    }
    const index = last && Number.isFinite(last.at) ? last.at : before;
    let playing = null;
    if (play && typeof this.queue.play === 'function') {
      playing = await this.queue.play(index);
    }
    return { enabled: true, songs: last && last.songs ? last.songs : [], added, total: this.queue.length(), index, playing };
  }

  /**
   * 手动再推一批（不打断正在播的歌）。
   * 全是重复时返回 added=0，不视为错误（自动续推内部会重试）。
   */
  async push() {
    const r = await this.pushOnce();
    if (!r.added && this.state.enabled) {
      // 手动点推送却全是重复：多试两批，尽量给点新东西
      for (let i = 0; i < 2 && r.added === 0; i++) {
        const again = await this.pushOnce();
        if (again.added) return again;
      }
    }
    return r;
  }

  /** 拉一批 FM 歌曲入列（dedupe）。返回 queue.add 的结果 + 本批歌曲。 */
  async pushOnce() {
    const data = await this.netease.personalFm();
    const songs = data.songs || [];
    if (!songs.length) throw new Error('私人FM返回空列表');
    const r = this.queue.add(songs, { at: 'end', dedupe: true });
    if (r.added) {
      this.state.totalPushed += r.added;
      this.state.lastPushAt = Date.now();
      this._save();
      log.info(`📻 私人FM推送 +${r.added} 首（队列共 ${r.total} 首）`);
    }
    return { ...r, songs };
  }

  // ---------- 自动续推 ----------
  /**
   * 队列变化时检查：续推开着且「还没播到的歌」不足阈值 → 补到够。
   * add() 触发 change 又回到这里，靠 _feeding 互斥 + upcomingCount 达标退出。
   */
  async ensure() {
    if (!this.state.enabled || this._feeding) return;
    if (typeof this.queue.upcomingCount !== 'function') return;
    if (this.queue.upcomingCount() >= THRESHOLD) return;
    this._feeding = true;
    const seq = ++this._feedSeq;
    try {
      for (let i = 0; i < MAX_BATCHES; i++) {
        if (this.queue.upcomingCount() >= THRESHOLD) break;
        let r;
        try {
          r = await this.pushOnce();
        } catch (e) {
          log.warn(`私人FM续推失败（第 ${seq} 轮）：${e.message}`);
          return;
        }
        if (!r.added) {
          log.info(`私人FM本批全是队列里已有的歌，本轮续推到此为止（第 ${seq} 轮）`);
          return;
        }
      }
    } finally {
      this._feeding = false;
    }
  }

  /** 播到队尾（end，说明 loop 已关且没歌了）：补一批并接着播新推的第一首 */
  async _onQueueEnd() {
    if (!this.state.enabled) return;
    const r = await this.pushOnce();
    if (!r.added) {
      // 全是重复：再试一批，仍无新歌就如实停住
      const again = await this.pushOnce();
      if (!again.added) {
        log.warn('私人FM队尾续推没拿到新歌，播放停在队尾（/fm add 手动再推一批）');
        return;
      }
      r.added += again.added;
      r.at = again.at;
    }
    if (typeof this.queue.play === 'function' && Number.isFinite(r.at)) {
      await this.queue.play(r.at);
      log.info(`📻 私人FM队尾续推，接着播第 ${r.at + 1} 首`);
    }
  }
}

// ---------- 单例（进程内 CLI / WebUI / 程序化调用共用） ----------
let instance = null;

/** 取全局 FmPusher（依赖真实 netease/queue/config），首次调用时创建 */
function getInstance({ netease, queue, config } = {}) {
  if (!instance) {
    const deps = netease && queue && config
      ? { netease, queue, config }
      : {
        netease: require('./netease'),
        queue: require('./queue'),
        config: require('./config'),
      };
    instance = new FmPusher(deps);
  }
  return instance;
}

module.exports = { FmPusher, getInstance, THRESHOLD, MAX_BATCHES };
