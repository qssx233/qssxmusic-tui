'use strict';
/**
 * 下载传输层：keep-alive 连接池 + 可选分片并发 + 空闲超时 watchdog。
 *
 * 为什么单独抽出来（2026-12-12）：
 *   原来的 `downloader.js` 里是 `http.get` 一次性直连、用完即弃：
 *     - 每个请求都新建 TCP/TLS（对 CDN 是额外 1~3 个 RTT）
 *     - 单连接拉满，遇到 CDN 单连接限速（常见 2~6 MB/s）时多并发也没用
 *     - 只有 `req.setTimeout(30000)`，是「整请求」超时，body 卡住时无法及时切源
 *
 * 这里提供：
 *   1. 进程级 http/https Agent（keepAlive），所有下载/封面请求复用连接
 *   2. `downloadFile()`：先探测 `Accept-Ranges`，大文件自动多路 Range 并发，
 *      任一分片失败 → 自动整体回落到单流（绝不产出半截或错位文件）
 *   3. socket 空闲超时：连续 idleMs 没有数据就中止，让上层换源重试而不是干等
 *
 * 保守策略：分片只对「明确支持 Range 且体积超阈值」的文件启用，
 * 因为部分第三方音源（签名链接）对同一 URL 的请求次数敏感。
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const { consume } = require('./rate-limit');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// keepAlive 连接池：maxSockets 要 ≥ 并发分片数 × 并发歌曲数，否则会排队
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 16, keepAliveMsecs: 15000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 16, keepAliveMsecs: 15000 });

const DEFAULTS = {
  // 单文件超过该体积且支持 Range 才走分片（MB）
  thresholdMB: 16,
  // 分片数（1 = 关闭分片）
  parts: 3,
  // 单次 socket 空闲超时（毫秒）：超过没有任何数据就中止
  idleMs: 20000,
  // 连接建立超时
  connectMs: 10000,
  // 重定向上限
  maxRedirects: 5,
};

function isHttps(url) { return String(url).startsWith('https:'); }
function agentFor(url) { return isHttps(url) ? httpsAgent : httpAgent; }

/**
 * 发一个 GET 并处理重定向。
 * @returns {Promise<{res: http.IncomingMessage, finalUrl: string}>}
 */
function openGet(url, opts = {}) {
  const { headers = {}, signal, idleMs = DEFAULTS.idleMs, connectMs = DEFAULTS.connectMs } = opts;
  const maxRedirects = opts.maxRedirects == null ? DEFAULTS.maxRedirects : opts.maxRedirects;

  const run = (target, left) => new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('已取消'));
    const lib = isHttps(target) ? https : http;
    const req = lib.get(target, {
      headers: { 'User-Agent': UA, ...headers },
      agent: agentFor(target),
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        if (left <= 0) return reject(new Error('重定向过多'));
        let next;
        try { next = new URL(res.headers.location, target).href; } catch (e) { return reject(new Error('重定向地址无效')); }
        // 重定向后需要重新建连（跨域时 headers 也可能需要丢，这里保留调用方给的头）
        req.destroy();
        return resolve(run(next, left - 1));
      }
      // 数据面空闲超时：socket 静默超过 idleMs 直接断，避免 body 卡死
      res.setTimeout(idleMs, () => req.destroy(new Error(`下载停滞（${Math.round(idleMs / 1000)}s 无数据）`)));
      resolve({ res, finalUrl: target });
    });
    req.setTimeout(connectMs, () => req.destroy(new Error('连接超时')));
    req.on('error', (e) => reject(e.code === 'ECONNRESET' ? new Error('连接被重置') : e));
    if (signal) {
      const onAbort = () => req.destroy(new Error('已取消'));
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => signal.removeEventListener('abort', onAbort));
    }
  });

  return run(url, maxRedirects);
}

/**
 * 探测远端文件：体积、是否支持 Range、content-type。
 * 用 `Range: bytes=0-0` 而不是 HEAD——很多 CDN 的 HEAD 返回 405/无 content-length。
 */
async function probe(url, opts = {}) {
  const headers = { ...(opts.headers || {}), Range: 'bytes=0-0' };
  const { res, finalUrl } = await openGet(url, { ...opts, headers });
  const code = res.statusCode || 0;
  const contentType = res.headers['content-type'] || '';
  res.resume();

  const etag = String(res.headers.etag || res.headers['last-modified'] || '');
  if (code === 206) {
    const cr = String(res.headers['content-range'] || '');
    const total = Number((cr.match(/\/\s*(\d+)\s*$/) || [])[1]) || 0;
    return { size: total, ranges: total > 0, contentType, finalUrl, code, etag };
  }
  if (code === 200) {
    const total = parseInt(res.headers['content-length'], 10) || 0;
    return { size: total, ranges: false, contentType, finalUrl, code, etag };
  }
  throw new Error(`HTTP ${code}`);
}

/** 顺序追加写配合位置写：分片模式下每片直接 pwrite 到预分配的文件里 */
async function writeChunk(fh, chunk, position) {
  let off = 0;
  while (off < chunk.length) {
    const { bytesWritten } = await fh.write(chunk, off, chunk.length - off, position + off);
    off += bytesWritten;
  }
}

// ---------- .part 续传元数据（F2）----------
// .part.json 记录这份残件属于哪个 URL / 哪个 ETag / 多大 / 是单流还是分片。
// 没有它就无法判断「上一次的 .part 和这次的源是不是同一份文件」，续错会产出坏音频。

function metaPath(dest) { return dest + '.part.json'; }

function readPartMeta(dest) {
  try {
    const p = metaPath(dest);
    if (!fs.existsSync(p)) return null;
    const m = JSON.parse(fs.readFileSync(p, 'utf8'));
    return m && typeof m === 'object' ? m : null;
  } catch (e) { return null; }
}

function writePartMeta(dest, meta) {
  try {
    const p = metaPath(dest);
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...meta, updatedAt: Date.now() }), 'utf8');
    fs.renameSync(tmp, p);
  } catch (e) { /* 元数据写失败只影响下次续传，不影响本次下载 */ }
}

function clearPartMeta(dest) {
  try { if (fs.existsSync(metaPath(dest))) fs.unlinkSync(metaPath(dest)); } catch (e) { /* 忽略 */ }
}

/** 对外：彻底丢弃残件（校验发现是 HTML/片段等坏数据时调用） */
function clearPart(dest) {
  try { if (fs.existsSync(dest + '.part')) fs.unlinkSync(dest + '.part'); } catch (e) { /* 忽略 */ }
  clearPartMeta(dest);
}

function sameResource(url, metaUrl) {
  try {
    const a = new URL(url);
    const b = new URL(metaUrl);
    // 签名 URL 的 query 每次都变，只比较 origin + pathname
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch (e) { return String(url) === String(metaUrl); }
}

/** 可续传的起点字节数；0 = 从头下（源不支持 Range / 换源 / .part 来自分片） */
function resumableOffset(dest, url, info, meta) {
  if (!info || !info.ranges || !info.size) return 0;
  let size = 0;
  try { size = fs.statSync(dest + '.part').size; } catch (e) { return 0; }
  if (size <= 0 || size >= info.size) return 0;
  if (!meta || meta.mode !== 'single' || !sameResource(url, meta.url)) return 0;
  if (meta.size && Number(meta.size) !== Number(info.size)) return 0;
  if (meta.etag && info.etag && String(meta.etag) !== String(info.etag)) return 0;
  return size;
}

/**
 * 单流下载到 dest（先写 .part，完成后 rename）。
 * @returns {Promise<{contentType:string,total:number,resumed?:boolean,resumedFrom?:number}>}
 */
async function downloadSingle(url, dest, headers, onProgress, signal, opts = {}) {
  const wantFrom = Math.max(0, Number(opts.resumeFrom) || 0);
  const reqHeaders = wantFrom > 0 ? { ...headers, Range: `bytes=${wantFrom}-` } : headers;
  const { res } = await openGet(url, { headers: reqHeaders, signal, idleMs: opts.idleMs });
  const code = res.statusCode || 0;
  if (code !== 200 && code !== 206) {
    res.resume();
    throw new Error(`HTTP ${code}`);
  }
  const cr = String(res.headers['content-range'] || '');
  const crMatch = cr.match(/bytes\s+(\d+)-(\d*)\/(\d+|\*)/i);
  const from = code === 206 && crMatch ? Number(crMatch[1]) : 0;
  // 源忽略了 Range 或给了别的起点：按不带 Range 重来，绝不把残段当成完整文件
  if (code === 206 && wantFrom > 0 && from !== wantFrom) {
    res.resume();
    return downloadSingle(url, dest, headers, onProgress, signal, { ...opts, resumeFrom: 0 });
  }
  const offset = code === 206 ? from : 0;
  const contentLength = parseInt(res.headers['content-length'], 10) || 0;
  const total = (crMatch && Number(crMatch[3])) || (offset ? offset + contentLength : contentLength);
  const resumed = offset > 0;
  const tmp = dest + '.part';
  const file = fs.createWriteStream(tmp, { flags: resumed ? 'a' : 'w' });
  let received = offset;
  let lastAt = 0;
  let finished = false;
  writePartMeta(dest, { url, etag: String(res.headers.etag || res.headers['last-modified'] || ''), size: total, mode: 'single' });
  if (resumed && onProgress) onProgress(offset, total);

  return new Promise((resolve, reject) => {
    const fail = (e) => {
      if (finished) return;
      finished = true;
      try { res.destroy(); } catch (_) {}
      try { file.destroy(); } catch (_) {}
      reject(e);
    };
    // 手动写流而不是 res.pipe(file)：限速要 await 令牌后再放行下一块，
    // pipe 的 data 监听器链里没法可靠地串行等待（多连接会绕过配额）。
    res.on('data', (chunk) => {
      if (finished) return;
      received += chunk.length;
      if (onProgress) {
        const now = Date.now();
        if (now - lastAt >= 250 || (total && received >= total)) {
          lastAt = now;
          onProgress(received, total);
        }
      }
      res.pause();
      (async () => {
        await consume(opts.rate && opts.rate.buckets, chunk.length, signal);
        await new Promise((done, err) => file.write(chunk, (e) => (e ? err(e) : done())));
        if (!finished) res.resume();
      })().catch(fail);
    });
    res.on('end', () => { if (!finished) file.end(); });
    res.on('error', fail);
    file.on('error', fail);
    if (signal) {
      const onAbort = () => fail(new Error('已取消'));
      signal.addEventListener('abort', onAbort, { once: true });
      res.on('close', () => signal.removeEventListener('abort', onAbort));
    }
    file.on('finish', () => {
      if (finished) return;
      finished = true;
      file.close(() => {
        try {
          if (fs.existsSync(tmp)) fs.renameSync(tmp, dest);
          clearPartMeta(dest);
        } catch (e) { /* 忽略：上层会按 dest 不存在处理 */ }
        resolve({
          contentType: res.headers['content-type'] || '', total: received,
          ...(resumed ? { resumed: true, resumedFrom: offset } : {}),
        });
      });
    });
  });
}

/**
 * 分片并发下载：每片一个 Range 请求，按 offset 直接写进预分配文件。
 * 任一分片失败 → 抛错，调用方回落到单流。
 */
async function downloadRanged(url, dest, headers, size, parts, onProgress, signal, opts = {}) {
  const tmp = dest + '.part';
  const chunkSize = Math.ceil(size / parts);
  const buf = new Array(parts).fill(0);       // 每片已收字节
  let lastAt = 0;
  const emit = () => {
    if (!onProgress) return;
    const now = Date.now();
    const got = buf.reduce((a, b) => a + b, 0);
    if (now - lastAt >= 250 || got >= size) { lastAt = now; onProgress(got, size); }
  };

  const fh = await fs.promises.open(tmp, 'w');
  // 分片 .part 是「预分配的整文件大小」，无法从文件长度判断真实进度；
  // 记录 mode:'ranged'，下次续传时不从它继续（安全优先，宁可从头下）。
  writePartMeta(dest, { url, etag: '', size, mode: 'ranged' });
  try {
    await fh.truncate(size);   // 预分配，避免写时反复扩展
    // 内部取消：任一分片出错时中止其余分片，避免白耗流量
    const inner = new AbortController();
    const onOuterAbort = () => inner.abort();
    if (signal) {
      if (signal.aborted) throw new Error('已取消');
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }

    const job = async (i) => {
      const start = i * chunkSize;
      const end = Math.min(size - 1, start + chunkSize - 1);
      const { res } = await openGet(url, {
        headers: { ...headers, Range: `bytes=${start}-${end}` },
        signal: inner.signal,
        idleMs: opts.idleMs,
      });
      if ((res.statusCode || 0) !== 206) {
        res.resume();
        throw new Error(`分片 ${i + 1} 返回 ${res.statusCode}（该源不支持 Range）`);
      }
      let pos = start;
      await new Promise((resolve, reject) => {
        res.on('data', (chunk) => {
          const p = pos;
          pos += chunk.length;
          buf[i] += chunk.length;
          emit();
          // 暂停流直到「限速配额 + 写入」都完成，背压与限速共用这一段
          res.pause();
          (async () => {
            await consume(opts.rate && opts.rate.buckets, chunk.length, inner.signal);
            await writeChunk(fh, chunk, p);
            res.resume();
          })().catch(reject);
        });
        res.on('end', resolve);
        res.on('error', reject);
      });
    };

    try {
      await Promise.all(Array.from({ length: parts }, (_, i) => job(i)));
    } catch (e) {
      inner.abort();
      throw e;
    } finally {
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
  } finally {
    await fh.close().catch(() => {});
  }
  try { fs.renameSync(tmp, dest); clearPartMeta(dest); } catch (e) { /* 同上 */ }
  return { contentType: '', total: size, ranged: true, parts };
}

/**
 * 对外统一入口：自动选择单流 / 分片，失败回落。
 *
 * @param {string} url
 * @param {string} dest           目标文件（内部先用 .part）
 * @param {object} headers        额外请求头
 * @param {function} onProgress   (received, total)
 * @param {AbortSignal} signal
 * @param {object} opts           { segment: {enabled, thresholdMB, parts}, idleMs }
 * @returns {Promise<{contentType:string,total:number,ranged:boolean,parts:number}>}
 */
async function downloadFile(url, dest, headers = {}, onProgress, signal, opts = {}) {
  const seg = opts.segment || {};
  const enabled = seg.enabled !== false;
  const thresholdMB = Number(seg.thresholdMB) > 0 ? Number(seg.thresholdMB) : DEFAULTS.thresholdMB;
  const parts = Math.max(1, Math.min(8, Number(seg.parts) || DEFAULTS.parts));

  const cleanupPart = () => { clearPart(dest); };

  // F2：有 .part 才做一次小 Range 探测，确认「同一资源 + 同 ETag + 同体积」后续传。
  // 探测失败不拖垮下载，只是从头下；.part 会被下面的 'w' 覆盖。
  let info = null;
  let resumeFrom = 0;
  if (opts.resume !== false && fs.existsSync(dest + '.part')) {
    try {
      if (fs.statSync(dest + '.part').size <= 0) clearPartMeta(dest);
      else {
        info = await probe(url, { headers, signal, idleMs: opts.idleMs });
        resumeFrom = resumableOffset(dest, url, info, readPartMeta(dest));
      }
    } catch (e) {
      if (signal && signal.aborted) throw new Error('已取消');
      info = null;
    }
  }
  if (resumeFrom > 0) {
    // 续传一律走单流：分片 .part 是预分配的稀疏文件，无法可靠按长度续
    const r = await downloadSingle(url, dest, headers, onProgress, signal, { ...opts, resumeFrom });
    return { ...r, resumed: true, resumedFrom: resumeFrom };
  }

  if (!enabled || parts <= 1) return downloadSingle(url, dest, headers, onProgress, signal, { ...opts, resumeFrom: 0 });

  // 探测（1 个很小的 Range 请求）；探测本身失败就直接走单流，不让它拖垮下载
  if (!info) {
    try {
      info = await probe(url, { headers, signal, idleMs: opts.idleMs });
    } catch (e) {
      if (signal && signal.aborted) throw new Error('已取消');
      info = null;
    }
  }

  const sizeMB = info && info.size ? info.size / 1048576 : 0;
  if (!info || !info.ranges || sizeMB < thresholdMB) {
    return downloadSingle(url, dest, headers, onProgress, signal, { ...opts, resumeFrom: 0 });
  }

  const useParts = Math.min(parts, Math.max(2, Math.ceil(sizeMB / 8)));
  try {
    const r = await downloadRanged(url, dest, headers, info.size, useParts, onProgress, signal, opts);
    return { ...r, contentType: info.contentType };
  } catch (e) {
    if (signal && signal.aborted) { cleanupPart(); throw new Error('已取消'); }
    // 分片不可用（源不支持 / 连接数限制 / 网络抖动）：清干净后整体回落单流
    cleanupPart();
    if (onProgress) onProgress(0, info.size);
    const r = await downloadSingle(url, dest, headers, onProgress, signal, { ...opts, resumeFrom: 0 });
    return { ...r, ranged: false, parts: 1, segmentFallback: e.message };
  }
}

/** 连接池状态（/api/debug/info 用） */
function stats() {
  const pick = (a) => ({
    sockets: Object.keys(a.sockets).length,
    free: Object.keys(a.freeSockets).length,
    requests: Object.keys(a.requests).length,
    maxSockets: a.maxSockets,
  });
  return { http: pick(httpAgent), https: pick(httpsAgent) };
}

module.exports = {
  downloadFile, openGet, probe, stats, clearPart, resumableOffset, DEFAULTS,
  agents: { http: httpAgent, https: httpsAgent },
};
