'use strict';
/**
 * 服务就绪探测。
 *
 * 为什么需要它：
 *   `server.start()` 的 resolve 只代表 HTTP 已经 listen + UNM 代理已拉起，
 *   但浏览器如果在 listen 的瞬间就打开，页面首屏的 /api/health、/api/config
 *   可能刚好撞上「UNM 还在起 / 音乐库还在补录」的窗口期，出现一闪而过的报错。
 *   所以统一改成：轮询 /api/health 直到 { ok: true }，再等一个短暂的 settle 缓冲，
 *   然后才允许打开浏览器 / 提示用户可访问。
 *
 * 纯只读，不依赖任何业务模块，CLI、tools、外部脚本都能单独 require。
 */
const http = require('http');
const https = require('https');

/**
 * @param {string} url        服务根地址，如 http://localhost:5273
 * @param {object} [opts]
 * @param {number} [opts.timeout=20000]   总超时（毫秒）
 * @param {number} [opts.interval=400]    两次探测间隔
 * @param {number} [opts.settleMs=600]    探测通过后的缓冲等待（让后台初始化收尾）
 * @param {number} [opts.httpTimeout=2500] 单次请求超时
 * @param {(info:{attempts:number,lastError:string})=>void} [opts.onTick] 每次探测失败回调
 * @returns {Promise<{ok:true, health:object, attempts:number, ms:number}>}
 */
function waitForReady(url, opts = {}) {
  const timeout = Number(opts.timeout) || 20000;
  const interval = Number(opts.interval) || 400;
  const settleMs = opts.settleMs === undefined ? 600 : Number(opts.settleMs) || 0;
  const httpTimeout = Number(opts.httpTimeout) || 2500;
  const onTick = typeof opts.onTick === 'function' ? opts.onTick : null;

  const base = String(url || '').replace(/\/+$/, '');
  if (!base) return Promise.reject(new Error('url 不能为空'));

  const started = Date.now();
  const deadline = started + timeout;
  let attempts = 0;

  const probeOnce = () => new Promise((resolve, reject) => {
    let mod = http;
    let target = base + '/api/health';
    try {
      const u = new URL(target);
      mod = u.protocol === 'https:' ? https : http;
      target = u;
    } catch (e) {
      return reject(new Error(`url 格式不对：${base}`));
    }
    const req = mod.get(target, { timeout: httpTimeout }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { buf += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch (e) { /* 非 JSON 视为未就绪 */ }
        if (json && json.ok === true) return resolve(json);
        const why = json ? `health 未通过（${JSON.stringify(json).slice(0, 120)}）` : `health 非 JSON（HTTP ${res.statusCode}）`;
        reject(new Error(why));
      });
    });
    req.on('error', (e) => reject(new Error(e.code === 'ECONNREFUSED' ? '端口还没开始监听' : e.message)));
    req.on('timeout', () => { req.destroy(new Error('请求超时')); });
  });

  const main = async () => {
    for (;;) {
      attempts++;
      try {
        const health = await probeOnce();
        if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
        return { ok: true, health, attempts, ms: Date.now() - started };
      } catch (e) {
        const lastError = e.message;
        if (onTick) { try { onTick({ attempts, lastError }); } catch (err) { /* 忽略回调异常 */ } }
        if (Date.now() + interval > deadline) {
          throw new Error(`等待就绪超时（${timeout}ms，尝试 ${attempts} 次）：${lastError}`);
        }
        await new Promise((r) => setTimeout(r, interval));
      }
    }
  };

  return main();
}

module.exports = { waitForReady };
