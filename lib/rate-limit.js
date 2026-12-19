'use strict';
/**
 * 下载限速（F1）：按字节的令牌桶。
 *
 * 为什么不用 sleep(bytes / rate)：
 *   - 定时器精度差，短等待会被合并，瞬时仍会冲过配额；
 *   - 分片/多任务共享配额时，各连接必须扣同一只桶，否则 3 个分片就把限速绕过去了。
 *
 * 设计：
 *   - TokenBucket 持有「字节/秒」速率与当前令牌；take(bytes) 不够时等待补足。
 *   - 全局桶（globalBucket）由 download.maxKbps 控制，所有歌曲、所有分片共享。
 *   - 任务桶由 download.perTaskKbps 控制，DownloadManager 每个任务发一只。
 *   - 配置热重载：每次下载前 setRate()，改配置不用重启；0 = 不限速。
 */
class TokenBucket {
  constructor(kbps = 0) {
    this.rate = 0;
    this.tokens = 0;
    this.last = Date.now();
    this.waiters = new Set();
    this.setRate(kbps);
  }

  /** kbps（千比特/秒）→ 字节/秒；0 / 非法 / 负数 = 关闭限速 */
  setRate(kbps) {
    const n = Number(kbps);
    const rate = Number.isFinite(n) && n > 0 ? Math.floor(n * 1024 / 8) : 0;
    if (rate === this.rate) return this.rate;
    this.rate = rate;
    this.tokens = Math.min(this.tokens, rate);
    this.last = Date.now();
    // 运行中把限速调低/调高/关掉，等待者都要立刻重新计算
    for (const wake of [...this.waiters]) wake();
    return this.rate;
  }

  _refill() {
    if (!this.rate) return;
    const now = Date.now();
    this.tokens = Math.min(this.rate, this.tokens + (now - this.last) / 1000 * this.rate);
    this.last = now;
  }

  /**
   * 取走 bytes 字节的配额；配额不足时等待（最长单次 1s，方便响应配置变化/取消）。
   * @param {number} bytes
   * @param {AbortSignal} [signal] 取消时抛「已取消」
   */
  async take(bytes, signal) {
    let remaining = Math.max(0, Math.floor(Number(bytes) || 0));
    while (remaining > 0) {
      if (signal && signal.aborted) throw new Error('已取消');
      this._refill();
      if (!this.rate) return;                    // 限速被关掉：剩余数据放行
      if (this.tokens > 0) {
        const used = Math.min(this.tokens, remaining);
        this.tokens -= used;
        remaining -= used;
      }
      if (remaining <= 0) return;
      const waitMs = Math.max(1, Math.min(1000, Math.ceil(remaining / this.rate * 1000)));
      await new Promise((resolve, reject) => {
        let timer = null;
        let wake = null;
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          if (wake) this.waiters.delete(wake);
          if (signal) signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => { cleanup(); reject(new Error('已取消')); };
        wake = () => { cleanup(); resolve(); };
        timer = setTimeout(wake, waitMs);
        this.waiters.add(wake);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }

  stats() {
    return { kbps: this.rate ? Math.round(this.rate * 8 / 1024) : 0, tokens: Math.floor(this.tokens), waiting: this.waiters.size };
  }
}

const globalBucket = new TokenBucket(0);

/** 依次/并发扣掉所有启用的桶；没有桶时直接返回，不产生额外 Promise 开销 */
function consume(buckets, bytes, signal) {
  const active = (buckets || []).filter((b) => b && b.rate > 0);
  if (!active.length) return Promise.resolve();
  return Promise.all(active.map((b) => b.take(bytes, signal))).then(() => undefined);
}

module.exports = { TokenBucket, globalBucket, consume };
