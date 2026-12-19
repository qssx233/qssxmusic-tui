'use strict';

/**
 * 洛雪音源（lx-music）宿主运行时。
 *
 * 洛雪的自定义音源脚本运行在洛雪客户端的宿主环境里，通过 `globalThis.lx` 暴露
 * EVENT_NAMES / on / send / request / utils 等 API 与宿主交互。本模块在 Node 服务端
 * 模拟这套宿主环境，用 `vm` 加载音源 .js 脚本，从而把六音/星海/野花等现成音源脚本
 * 复用为下载器的换源兜底。
 *
 * 工作方式：
 *  1. 读取音源脚本文件（用户放入 data/lx-sources/*.js 或配置指定路径）。
 *  2. 在 vm 沙箱里执行脚本，注入 globalThis.lx 模拟对象。
 *  3. 拦截脚本发出的 inited 事件，拿到它支持的源（kw/kg/tx/wy/mg/local 等）。
 *  4. 之后通过向脚本的 request 事件发起 musicUrl 请求，解析歌曲直链。
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const crypto = require('crypto');
const { URL } = require('url');
const logger = require('../logger');

const hostLog = logger.child('lx-source');

// 脚本里可用的源 key（洛雪约定）：kw=酷我 kg=酷狗 tx=QQ wy=网易 mg=咪咕 local=本地
const SOURCE_KEYS = ['kw', 'kg', 'tx', 'wy', 'mg', 'local'];

/**
 * 洛雪音源宿主运行时实例。
 * 每个音源脚本对应一个实例（沙箱隔离，互不干扰）。
 */
class LxSourceRuntime {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.name = options.name || path.basename(filePath, '.js');
    this.timeout = Number(options.timeout) || 15000;
    this._ready = false;
    this._initedInfo = null;       // inited 事件上报的 { sources, openDevTools }
    this._requestHandlers = new Map(); // eventName -> handler（目前只有 'request'）
    this._initError = null;
    this._initPromise = null;
  }

  /**
   * 实现 globalThis.lx.request：不受 CORS 限制的 HTTP 请求。
   * 返回一个可调用以终止请求的函数（简化：返回 noop）。
   */
  _lxRequest(url, options, callback) {
    const opts = options || {};
    // 回调可能被「超时销毁 → error」「响应结束」「脚本自己 abort」多条路径触发，
    // 只能真正交付一次；脚本的 callback 又常写成 async，它里面的 throw 会变成
    // 全局 unhandledRejection（日志里 `[crash] 未处理 Promise 拒绝` 就是这么来的）。
    let settled = false;
    const finish = (err, resp, body) => {
      if (settled) return;
      settled = true;
      try {
        const ret = callback(err, resp, body);
        if (ret && typeof ret.then === 'function') {
          ret.then(null, (e) => hostLog.debug(`脚本回调里未处理的失败：${(e && e.message) || e}`));
        }
      } catch (e) {
        hostLog.debug(`脚本回调抛错：${(e && e.message) || e}`);
      }
    };
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      return finish(new Error('无效的请求 URL：' + String(url).slice(0, 80)), null, null);
    }
    const lib = u.protocol === 'https:' ? https : http;
    // 硬超时上限：聚合音源脚本单个后端常写 8~10s 超时，若后端已失效会串行拖慢
    // 整首歌解析（20 个后端 × 10s = 200s）。这里把单请求超时截断到 MAX_TIMEOUT，
    // 失效后端快速失败，让脚本尽快跳到下一个可用后端。
    const MAX_TIMEOUT = 6000;
    const rawTimeout = Number(opts.timeout) || this.timeout;
    const timeout = Math.min(rawTimeout, this.timeout ? Math.min(this.timeout, MAX_TIMEOUT) : MAX_TIMEOUT);
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: String(opts.method || 'GET').toUpperCase(),
      headers: opts.headers || {},
      timeout,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', (err) => finish(err, null, null));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        // 洛雪 request 的 resp.body 规范是「字符串」（UTF-8 解码后的文本），
        // 脚本据此做 JSON.parse / 直接当对象用。之前误传 Buffer，导致
        // 杰翔/星海等脚本 JSON.parse 失效、报 "chunk argument ... Object"。
        // 这里统一返回字符串；额外挂 bodyBuffer 保留原始字节供特殊脚本用。
        const bodyStr = buf.toString('utf8');
        const resp = {
          body: bodyStr,
          bodyBuffer: buf,
          statusCode: res.statusCode,
          headers: res.headers,
          statusMessage: res.statusMessage,
        };
        finish(null, resp, bodyStr);
      });
    });
    req.on('error', (err) => finish(err, null, null));
    req.on('timeout', () => { req.destroy(new Error('request timeout')); });

    // body / form / formData
    if (opts.body) {
      // 洛雪脚本的 body 可能是字符串、Buffer，也可能是对象（如
      // { source:'wy', musicId, quality }）。对象需序列化为 JSON，
      // 否则 Node 会抛 "chunk argument ... Object"。
      let body = opts.body;
      if (typeof body === 'object' && !Buffer.isBuffer(body)) {
        body = JSON.stringify(body);
        if (!(opts.headers || {})['Content-Type']) {
          req.setHeader('Content-Type', 'application/json');
        }
      }
      req.write(body);
    }
    else if (opts.form) {
      const body = typeof opts.form === 'string' ? opts.form : new URLSearchParams(opts.form).toString();
      if (!(opts.headers || {})['Content-Type']) req.setHeader('Content-Type', 'application/x-www-form-urlencoded');
      req.write(body);
    }
    req.end();
    return () => { try { req.destroy(); } catch (e) { /* ignore */ } };
  }

  /**
   * 实现 globalThis.lx.utils：buffer / crypto / zlib。
   * 六音等音源脚本大量依赖 aesEncrypt / md5 / rsaEncrypt / inflate 等。
   */
  _lxUtils() {
    return {
      buffer: {
        from: (...args) => Buffer.from(...args),
        bufToString: (buf, format) => Buffer.from(buf).toString(format),
      },
      crypto: {
        aesEncrypt: (buffer, mode, key, iv) => {
          // 洛雪规范：aesEncrypt(buffer, mode, key, iv)
          // mode 是完整的算法+模式字符串，如 'aes-128-ecb' / 'aes-128-cbc'。
          // key 是密钥，iv 是初始向量（ECB 模式可为空）。
          const buf = Buffer.from(buffer);
          const m = String(mode || 'aes-128-ecb');
          const k = Buffer.from(key || '');
          const v = iv != null && iv !== '' ? Buffer.from(iv) : null;
          const algo = m.includes('-') ? m : `aes-128-${m}`;
          const cipher = crypto.createCipheriv(algo, k, v);
          return Buffer.concat([cipher.update(buf), cipher.final()]);
        },
        md5: (str) => crypto.createHash('md5').update(String(str)).digest('hex'),
        randomBytes: (size) => crypto.randomBytes(size).toString('hex'),
        rsaEncrypt: (buffer, key) => {
          // 音源脚本的 RSA 主要用于加密登录参数；这里用 publicEncrypt 尽力实现。
          // key 形如 PEM 或 hex 模数；不匹配时抛错，让脚本自行降级。
          try {
            return crypto.publicEncrypt({ key: String(key), padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(buffer));
          } catch (e) {
            return crypto.publicEncrypt(String(key), Buffer.from(buffer));
          }
        },
      },
      zlib: {
        inflate: (buf) => new Promise((res, rej) => zlib.inflate(Buffer.from(buf), (e, r) => (e ? rej(e) : res(r)))),
        deflate: (buf) => new Promise((res, rej) => zlib.deflate(Buffer.from(buf), (e, r) => (e ? rej(e) : res(r)))),
      },
    };
  }

  /**
   * 在 vm 沙箱里加载并执行音源脚本，拦截 inited 拿到源列表。
   */
  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      let scriptText;
      try {
        scriptText = fs.readFileSync(this.filePath, 'utf8');
      } catch (e) {
        this._initError = `读取音源文件失败：${e.message}`;
        throw new Error(this._initError);
      }

      // 解析头部注释里的 @name/@version 等（可选，仅用于日志）
      const head = scriptText.match(/\/\*!?[\s\S]*?@name\s+([^\n*]+)[\s\S]*?\*\//) || [];
      this._meta = {
        name: (head[1] || this.name).trim(),
      };

      // 构造 globalThis.lx
      const self = this;
      const lx = {
        version: '2.0.0',
        env: 'desktop',
        currentScriptInfo: {
          name: this._meta.name,
          description: '',
          version: '',
          author: '',
          homepage: '',
          rawScript: scriptText,
        },
        EVENT_NAMES: {
          inited: 'inited',
          request: 'request',
          updateAlert: 'updateAlert',
        },
        // on：脚本注册事件回调（我们只关心 request）
        on: (eventName, handler) => {
          self._requestHandlers.set(eventName, handler);
        },
        // send：脚本主动上报（我们拦截 inited / updateAlert）
        send: (eventName, datas) => {
          if (eventName === 'inited') {
            self._initedInfo = datas || {};
            self._ready = true;
          } else if (eventName === 'updateAlert') {
            // 忽略更新提示
          }
        },
        request: (url, options, callback) => self._lxRequest(url, options, callback),
        utils: this._lxUtils(),
      };

      // 脚本自己的 console：统一打上 `lx:<脚本名>`，并把 log/info 降成 debug。
      // 音源脚本初始化时爱打印「后端数：20」「健康探测…」这类信息，info 级别下会刷屏；
      // 真正的后端失败走 warn（脚本里的 console.error 也算业务失败，不当成我们的红字错误）。
      const scriptLog = logger.child(`lx:${this._meta.name || path.basename(this.filePath, '.js')}`);
      const fmtArgs = (args) => args.map((a) => {
        if (a instanceof Error) return a.message;
        if (a && typeof a === 'object') { try { return JSON.stringify(a); } catch (e) { return String(a); } }
        return String(a);
      }).join(' ');
      const scriptConsole = {
        log: (...a) => scriptLog.debug(fmtArgs(a)),
        info: (...a) => scriptLog.debug(fmtArgs(a)),
        debug: (...a) => scriptLog.debug(fmtArgs(a)),
        table: (...a) => scriptLog.debug(fmtArgs(a)),
        group: () => {},
        groupEnd: () => {},
        trace: (...a) => scriptLog.debug(fmtArgs(a)),
        warn: (...a) => scriptLog.warn(fmtArgs(a)),
        error: (...a) => scriptLog.warn(fmtArgs(a)),
      };

      const sandbox = {
        globalThis: {}, // 脚本里 globalThis.lx 需要能拿到
        console: scriptConsole,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Promise,
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
        process: { env: process.env },
      };
      sandbox.globalThis.lx = lx;
      sandbox.lx = lx; // 兼容脚本直接写 lx.xxx

      // 等待脚本 send(inited)，最多等 15s
      const ctx = vm.createContext(sandbox);
      const initTimeout = new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('音源脚本初始化超时（15s 未发送 inited）')), 15000);
        t.unref && t.unref();
      });

      try {
        await Promise.race([
          new Promise((resolve, reject) => {
            try {
              vm.runInContext(scriptText, ctx, { filename: this.filePath, timeout: 15000 });
              resolve();
            } catch (e) {
              reject(e);
            }
          }),
          initTimeout,
        ]);
      } catch (e) {
        this._initError = `音源脚本执行失败：${e.message}`;
        throw new Error(this._initError);
      }

      if (!this._ready || !this._initedInfo || !this._initedInfo.sources) {
        this._initError = '音源脚本未正确发送 inited 事件（可能不兼容当前洛雪音源规范）';
        throw new Error(this._initError);
      }

      this._ctx = ctx;
      this._sandbox = sandbox;
      return this.sourcesInfo();
    })();
    return this._initPromise;
  }

  /** 返回脚本声明的源信息 { key: {name, actions, qualitys} } */
  sourcesInfo() {
    return this._initedInfo ? this._initedInfo.sources : {};
  }

  /** 列出脚本支持的可换源 key（排除 local） */
  availableSourceKeys() {
    return Object.keys(this.sourcesInfo()).filter((k) => k !== 'local');
  }

  /**
   * 返回某个源（如 'wy'）脚本声明的音质列表（如 ['128k','320k','flac','flac24bit','hires','master']）。
   * 脚本未声明时回退到默认列表。用于让调用方按高音质优先的顺序尝试。
   */
  qualitysFor(source) {
    const info = this.sourcesInfo()[source] || {};
    const qs = info.qualitys && Array.isArray(info.qualitys) && info.qualitys.length
      ? info.qualitys
      : ['128k', '320k', 'flac'];
    return qs;
  }

  /**
   * 向脚本发起 musicUrl 请求，解析歌曲直链。
   * @param {object} musicInfo 洛雪 musicInfo：{ songmid/songId/... , name, singer, ... }
   * @param {string} source 脚本源 key（如 kw/kg/tx/wy/mg）
   * @param {string} quality 音质：128k/320k/flac/flac24bit
   * @returns {Promise<string|null>} 直链 URL
   */
  async getMusicUrl(musicInfo, source, quality = 'flac') {
    const handler = this._requestHandlers.get('request');
    if (!handler) throw new Error(`音源脚本 ${this._meta.name} 未注册 request 事件`);
    const info = { type: quality, musicInfo };
    const result = await handler({ source, action: 'musicUrl', info });
    return (typeof result === 'string') ? result : null;
  }

  /** 向脚本发起 lyric 请求（local 源才支持，一般用不到） */
  async getLyric(musicInfo, source) {
    const handler = this._requestHandlers.get('request');
    if (!handler) return null;
    return handler({ source, action: 'lyric', info: { musicInfo } });
  }
}

/**
 * 加载指定目录下所有 .js 音源脚本，返回可用的运行时实例数组。
 * @param {string|string[]} dirsOrFiles 目录或文件路径（可多个）
 */
async function loadRuntimes(paths, options = {}) {
  const list = Array.isArray(paths) ? paths : (paths ? [paths] : []);
  const files = [];
  for (const p of list) {
    if (!p) continue;
    const abs = path.resolve(p);
    let st;
    try { st = fs.statSync(abs); } catch (e) { continue; }
    if (st.isDirectory()) {
      for (const f of fs.readdirSync(abs)) {
        if (f.endsWith('.js')) files.push(path.join(abs, f));
      }
    } else if (st.isFile() && abs.endsWith('.js')) {
      files.push(abs);
    }
  }

  // 关键：**执行之前**就按白/黑名单过滤。
  // 以前是先 init 全部脚本、再过滤返回列表 —— 被禁用的脚本照样在沙箱里跑起来：
  // 自带的后端健康探测、更新检查、联网请求全都会发生，日志里就会出现
  // 「[聚合音源] 健康探测…当前自动启用: suyinKuwo, …」这种“我明明只勾了一个”的怪事。
  const filtered = typeof options.filter === 'function'
    ? files.filter((f) => {
      try { return options.filter(f, path.basename(f)) !== false; } catch (e) { return true; }
    })
    : files;

  const runtimes = [];
  for (const f of filtered) {
    const rt = new LxSourceRuntime(f, options);
    try {
      await rt.init();
      runtimes.push(rt);
    } catch (e) {
      console.warn(`[lx-source] 跳过不可用的音源 ${path.basename(f)}：${e.message}`);
    }
  }
  return runtimes;
}

module.exports = { LxSourceRuntime, loadRuntimes, SOURCE_KEYS };
