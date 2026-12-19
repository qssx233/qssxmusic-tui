'use strict';
/**
 * 第三方平台搜索接口的共用 HTTP 工具。
 *
 * 只做三件事：带超时、统一 UA、把响应文本/JSON 取回来。
 * 不走系统代理（这些平台都是国内的，走代理反而更慢更容易被风控），
 * 需要代理的换源链在 multisource.js 里另有处理。
 */

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 12; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Mobile Safari/537.36';

const DEFAULT_TIMEOUT = 9000;

/** 发请求并返回 { status, text, contentType }；网络层错误统一包成可读 message */
async function fetchText(url, opts = {}) {
  const { timeout = DEFAULT_TIMEOUT, headers = {}, method = 'GET', body, ua = DESKTOP_UA } = opts;
  let res;
  try {
    res = await fetch(url, {
      method,
      body,
      headers: { 'User-Agent': ua, Accept: '*/*', ...headers },
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    const why = e && e.name === 'TimeoutError' ? `请求超时(${timeout}ms)` : (e && e.message) || String(e);
    const err = new Error(why);
    err.network = true;
    throw err;
  }
  const text = await res.text();
  return { status: res.status, text, contentType: res.headers.get('content-type') || '' };
}

/** 取 JSON；自动剥掉 JSONP 包装（callback(...) / cb({...});） */
async function fetchJson(url, opts = {}) {
  const r = await fetchText(url, opts);
  const raw = String(r.text || '').trim();
  const jsonText = raw.replace(/^[\w$.]+\s*\(/, '').replace(/\)\s*;?\s*$/, '');
  try {
    return { json: JSON.parse(jsonText), status: r.status, contentType: r.contentType, raw };
  } catch (e) {
    const err = new Error(`响应不是合法 JSON（HTTP ${r.status}，${raw.length}B）`);
    err.notJson = true;
    err.raw = raw.slice(0, 200);
    throw err;
  }
}

/** HTML 实体 + &nbsp; 清理，平台返回的歌名/歌手里经常夹着这些 */
function cleanText(s) {
  return String(s == null ? '' : s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** 秒 -> 毫秒（有些平台返回秒，有些返回毫秒，统一按阈值判断） */
function toMs(v) {
  const n = Number(v) || 0;
  if (!n) return 0;
  return n < 100000 ? Math.round(n * 1000) : Math.round(n);
}

module.exports = { fetchText, fetchJson, cleanText, toMs, DESKTOP_UA, MOBILE_UA, DEFAULT_TIMEOUT };
