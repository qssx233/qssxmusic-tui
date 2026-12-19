'use strict';

/**
 * 洛雪音源管理：从 AnhePlayer 音源监测站拉取音源列表、下载/启用/禁用/删除
 * 本地音源脚本，并提供「测试可用性」能力，配合前端音源管理面板使用。
 *
 * 数据来源：https://anhe-player.loc.cc/sources/（每 4 小时检测一次各音源可用性）
 * 本站点页面会列出音源名称/描述/平台检测结果，但脚本直链是带 id 的 .js 文件，
 * 需先抓取页面解析出「音源名 + 脚本下载链接 + 检测结果」。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const config = require('./config');
const lxSource = require('./providers/lx-source');

const SOURCES_URL = 'https://anhe-player.loc.cc/sources/';
const STATUS_JSON_URL = 'https://anhe-player.loc.cc/sources-status.json';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

/** 简单 HTTP GET，返回 string（跟随重定向） */
function httpGetString(url, { timeout = 20000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      method: 'GET', timeout, headers: { 'User-Agent': UA, ...headers },
    }, (res) => {
      // 处理重定向
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return resolve(httpGetString(next, { timeout, headers }));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('timeout', () => { req.destroy(new Error('request timeout')); });
    req.on('error', reject);
    req.end();
  });
}

/** 从监测站公开 JSON 接口解析音源列表（结构比 HTML 可靠得多） */
function normalizeSourceList(data) {
  const sources = (data && data.sources) || [];
  const summary = data && data.summary ? data.summary : null;
  return {
    summary,
    generatedAt: data && data.generatedAt,
    nextCheckAt: data && data.nextCheckAt,
    sources: sources.map((s) => {
      // 下载 URL：本地脚本用 /sources/<id>.js；remote 脚本 file 字段就是完整 URL
      let url;
      if (s.remote && s.file && /^https?:\/\//i.test(s.file)) {
        url = s.file;
      } else if (s.remote) {
        url = null; // 有 id 但无直链的 remote 先跳过
      } else {
        url = 'https://anhe-player.loc.cc/sources/' + s.id + '.js';
      }
      // 平台检测结果转成简洁结构
      const platforms = {};
      for (const p of (s.platforms || [])) {
        platforms[p.key] = {
          name: p.name || p.key,
          ok: !!p.ok,
          ms: p.ms || null,
          quality: p.quality || null,
          error: p.error || null,
        };
      }
      return {
        id: s.id,
        name: s.title || s.name,
        version: s.version || '',
        author: s.author || '',
        description: s.description || '',
        category: s.category || '',
        status: s.status, // available / partial / unavailable
        initOk: !!s.initOk,
        remote: !!s.remote,
        url,
        platforms,
      };
    }),
  };
}

/** 拉取站点音源列表（走公开 JSON 接口，带内存缓存 10 分钟） */
let listCache = { at: 0, data: null };
async function fetchSourceList(force = false) {
  if (!force && Date.now() - listCache.at < 10 * 60 * 1000 && listCache.data) return listCache.data;
  let txt;
  try {
    txt = await httpGetString(STATUS_JSON_URL, { timeout: 12000 });
  } catch (e) {
    // 拉取失败：若有旧缓存则兜底返回，避免前端「一直加载中」
    if (listCache.data) {
      console.warn('[lx-manager] 刷新监测站失败，返回旧缓存：', e.message);
      return listCache.data;
    }
    // 无缓存也失败：返回空列表而非抛异常，避免 [api error] 日志刷屏；
    // 前端收到 sources:[] 会正常显示「暂无音源」，本地脚本列表不受影响。
    console.warn('[lx-manager] 拉取音源监测站失败（无缓存）：', e.message);
    return { summary: null, generatedAt: null, nextCheckAt: null, sources: [], error: e.message };
  }
  let data;
  try {
    data = JSON.parse(txt);
  } catch (e) {
    if (listCache.data) return listCache.data;
    console.warn('[lx-manager] 解析音源监测站 JSON 失败（无缓存）：', e.message);
    return { summary: null, generatedAt: null, nextCheckAt: null, sources: [], error: e.message };
  }
  const normalized = normalizeSourceList(data);
  listCache = { at: Date.now(), data: normalized };
  return normalized;
}

/** 列出本地已安装的音源脚本（含启用状态） */
function listLocal() {
  const cfg = config.load();
  const lxCfg = cfg.lxSource || {};
  const dirs = (lxCfg.paths || []).filter(Boolean);
  const enabled = new Set((lxCfg.enabledSources || []).map((n) => path.basename(String(n))));
  const disabled = new Set((lxCfg.disabledSources || []).map((n) => path.basename(String(n))));
  const result = [];
  for (const d of dirs) {
    const abs = path.resolve(d);
    let st;
    try { st = fs.statSync(abs); } catch (e) { continue; }
    if (!st.isDirectory()) continue;
    for (const f of fs.readdirSync(abs)) {
      if (!f.endsWith('.js')) continue;
      const p = path.join(abs, f);
      let meta = {};
      try {
        const txt = fs.readFileSync(p, 'utf8').slice(0, 2000);
        const nm = txt.match(/@name\s+([^\n*]+)/);
        const ver = txt.match(/@version\s+([^\n*]+)/);
        meta = { name: nm ? nm[1].trim() : f, version: ver ? ver[1].trim() : '' };
      } catch (e) { /* ignore */ }
      // 启用判定：disabled 优先，其次 enabled 白名单（空则默认启用）
      let enabledState = true;
      if (disabled.has(f)) enabledState = false;
      else if (enabled.size && !enabled.has(f)) enabledState = false;
      result.push({
        filename: f,
        name: meta.name,
        version: meta.version,
        size: fs.statSync(p).size,
        enabled: enabledState,
        enabledByList: enabled.size > 0 && enabled.has(f),
      });
    }
  }
  return result;
}

/** 下载某个音源脚本到本地目录 */
async function downloadSource(scriptUrl, filename) {
  const cfg = config.load();
  const lxCfg = cfg.lxSource || {};
  const dir = path.resolve((lxCfg.paths && lxCfg.paths[0]) || 'data/lx-sources');
  fs.mkdirSync(dir, { recursive: true });
  if (!filename || !/\.js$/.test(filename)) filename = path.basename(new URL(scriptUrl).pathname);
  // 安全：文件名只保留安全字符，防止路径穿越
  filename = filename.replace(/[\\/:*?"<>|]/g, '_');
  const content = await httpGetString(scriptUrl, { timeout: 30000 });
  if (!content || content.length < 200) throw new Error('下载的脚本内容过短，可能不是有效音源');
  const dest = path.join(dir, filename);
  fs.writeFileSync(dest, content, 'utf8');
  return { filename, path: dest, size: content.length };
}

/** 手动导入一个本地 .js 音源脚本（content 为文本内容，filename 为文件名） */
function importSource(filename, content) {
  const cfg = config.load();
  const lxCfg = cfg.lxSource || {};
  const dir = path.resolve((lxCfg.paths && lxCfg.paths[0]) || 'data/lx-sources');
  fs.mkdirSync(dir, { recursive: true });
  let fn = path.basename(String(filename || ''));
  if (!fn || !/\.js$/.test(fn)) fn = 'imported-' + Date.now() + '.js';
  // 安全：文件名只保留安全字符，防止路径穿越
  fn = fn.replace(/[\\/:*?"<>|]/g, '_');
  const text = String(content || '');
  if (text.length < 100) throw new Error('导入的脚本内容过短，可能不是有效音源');
  const dest = path.join(dir, fn);
  fs.writeFileSync(dest, text, 'utf8');
  // 导入后默认启用：从黑名单移除（若白名单非空则加入）
  const enabledSources = (lxCfg.enabledSources || []).map((n) => path.basename(String(n)));
  const disabledSources = (lxCfg.disabledSources || []).filter((n) => path.basename(String(n)) !== fn);
  if (enabledSources.length && !enabledSources.includes(fn)) enabledSources.push(fn);
  config.save({ lxSource: { ...lxCfg, enabledSources, disabledSources } });
  resetRuntimeCache();
  return { filename: fn, path: dest, size: text.length };
}

/** 设置脚本启用状态（enabledSources 白名单 + disabledSources 黑名单） */
function setEnabled(filename, enabled) {
  const cfg = config.load();
  const lxCfg = { ...(cfg.lxSource || {}) };
  const fn = path.basename(String(filename));
  let enabledSources = (lxCfg.enabledSources || []).map((n) => path.basename(String(n)));
  let disabledSources = (lxCfg.disabledSources || []).map((n) => path.basename(String(n)));

  if (enabled) {
    // 启用：从黑名单移除；若存在白名单则加入
    disabledSources = disabledSources.filter((n) => n !== fn);
    if (enabledSources.length) {
      if (!enabledSources.includes(fn)) enabledSources.push(fn);
    }
  } else {
    // 禁用：加入黑名单，从白名单移除
    if (!disabledSources.includes(fn)) disabledSources.push(fn);
    enabledSources = enabledSources.filter((n) => n !== fn);
  }
  config.save({ lxSource: { ...lxCfg, enabledSources, disabledSources } });
  // 让 multisource 下次下载时重新加载
  resetRuntimeCache();
  return { filename: fn, enabled };
}

/** 删除本地脚本 */
function deleteSource(filename) {
  const cfg = config.load();
  const lxCfg = cfg.lxSource || {};
  const dir = path.resolve((lxCfg.paths && lxCfg.paths[0]) || 'data/lx-sources');
  const fn = path.basename(String(filename));
  const p = path.join(dir, fn);
  if (!fs.existsSync(p)) throw new Error('脚本不存在：' + fn);
  fs.unlinkSync(p);
  // 同步从配置白/黑名单清理
  const enabledSources = (lxCfg.enabledSources || []).filter((n) => path.basename(String(n)) !== fn);
  const disabledSources = (lxCfg.disabledSources || []).filter((n) => path.basename(String(n)) !== fn);
  config.save({ lxSource: { ...lxCfg, enabledSources, disabledSources } });
  resetRuntimeCache();
  return { filename: fn, deleted: true };
}

/** 测试单个本地脚本：加载它，并对一首测试歌请求 wy 源直链 */
async function testSource(filename) {
  const cfg = config.load();
  const lxCfg = cfg.lxSource || {};
  const dir = path.resolve((lxCfg.paths && lxCfg.paths[0]) || 'data/lx-sources');
  const p = path.join(dir, path.basename(String(filename)));
  if (!fs.existsSync(p)) throw new Error('脚本不存在：' + filename);
  const rt = new lxSource.LxSourceRuntime(p, { timeout: 10000 });
  await rt.init();
  const sources = rt.availableSourceKeys();
  // 用一首常见的歌测网易云源（海阔天空 id=347230，版权稳定）
  const testSongs = [
    { id: '347230', name: '海阔天空', singer: 'Beyond' },
    { id: '29763524', name: '起风了', singer: '买辣椒也用券' },
  ];
  const results = {};
  for (const key of sources) {
    if (key === 'local') continue;
    results[key] = { qualitys: rt.qualitysFor(key), ok: false, url: null };
    for (const t of testSongs) {
      // 与 fallbackLxSource 保持一致：id/hash/songmid 三字段都填网易云 id
      const mi = { id: t.id, hash: t.id, songmid: t.id, name: t.name, singer: t.singer, album: '' };
      for (const q of (rt.qualitysFor(key) || ['flac']).slice(0, 3)) {
        try {
          const url = await rt.getMusicUrl(mi, key, q);
          if (url && /^https?:\/\//i.test(url)) {
            results[key] = { ...results[key], ok: true, url: url.slice(0, 80), song: t.name, quality: q };
            break;
          }
        } catch (e) { /* 试下一档/下一首 */ }
      }
      if (results[key].ok) break;
    }
  }
  return { filename: path.basename(p), name: rt._meta.name, sources: results };
}

// multisource.js 里缓存的运行时，配置变更后需失效重载
function resetRuntimeCache() {
  try {
    const ms = require('./multisource');
    if (typeof ms.invalidateLxRuntimes === 'function') ms.invalidateLxRuntimes();
  } catch (e) { /* ignore */ }
}

module.exports = {
  fetchSourceList,
  listLocal,
  downloadSource,
  importSource,
  setEnabled,
  deleteSource,
  testSource,
  SOURCES_URL,
};
