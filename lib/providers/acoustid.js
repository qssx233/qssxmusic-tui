'use strict';
/**
 * AcoustID 声纹识别（https://acoustid.org · GitHub: acoustid/chromaprint）
 *
 * 这是「这首歌到底是不是这首歌」最硬的证据：对音频本身算指纹，拿指纹反查录音。
 * 与标签无关，标签乱码、配错歌、文件名瞎写都拦不住它。
 *
 * 依赖：
 *   1. chromaprint 的 fpcalc 可执行文件（Windows 从 chromaprint 发布包取 fpcalc.exe）
 *   2. AcoustID API Key（免费注册：https://acoustid.org/new-application）
 *      —— 通过环境变量 ACOUSTID_KEY 或 data/config.json 的 acoustid.key 提供
 *
 * 用法要点：fpcalc -json <file> → {duration, fingerprint}，再 GET api.acoustid.org/v2/lookup。
 */
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { URL } = require('url');

const API = 'https://api.acoustid.org/v2/lookup';
const UA = 'neteast-music-local/1.0';

class AcoustIdError extends Error {
  constructor(message, code = 'ACOUSTID_ERROR', details = {}) {
    super(message); this.name = 'AcoustIdError'; this.code = code; this.details = details;
  }
}

/** 找 fpcalc：环境变量 → PATH → 项目 tools/bin 目录 */
function findFpcalc() {
  const cands = [
    process.env.FPCALC_PATH,
    path.join(__dirname, '..', '..', 'tools', 'bin', process.platform === 'win32' ? 'fpcalc.exe' : 'fpcalc'),
    'fpcalc',
  ].filter(Boolean);
  for (const c of cands) {
    if (c === 'fpcalc') continue;
    try { if (fs.existsSync(c)) return c; } catch (e) { /* ignore */ }
  }
  return 'fpcalc'; // 交给 PATH，失败时由调用方给出安装提示
}

function fingerprint(file, timeout = 120000) {
  const bin = findFpcalc();
  return new Promise((resolve, reject) => {
    execFile(bin, ['-json', file], { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        const hint = /ENOENT/.test(String(err.message))
          ? '找不到 fpcalc，请安装 chromaprint 并把 fpcalc 放进 tools/bin 或设置 FPCALC_PATH'
          : String(err.message).slice(0, 120);
        return reject(new AcoustIdError(hint, 'NO_FPCALC'));
      }
      try {
        const j = JSON.parse(stdout);
        if (!j.fingerprint) return reject(new AcoustIdError('fpcalc 未返回指纹', 'BAD_FINGERPRINT'));
        resolve({ duration: Math.round(j.duration || 0), fingerprint: j.fingerprint });
      } catch (e) {
        reject(new AcoustIdError('fpcalc 输出无法解析', 'BAD_OUTPUT'));
      }
    });
  });
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, timeout: 20000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(text);
          if (j.status !== 'ok') return reject(new AcoustIdError(j.error && j.error.message || 'API 返回失败', 'REMOTE_ERROR', j));
          resolve(j);
        } catch (e) { reject(new AcoustIdError(`响应不是 JSON（HTTP ${res.statusCode}）`, 'BAD_RESPONSE')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', (e) => reject(new AcoustIdError(e.message, 'NETWORK_ERROR')));
  });
}

/** 用指纹查录音，返回按得分排序的候选（含 MusicBrainz recording id），无 key 直接报错 */
async function lookup({ duration, fingerprint: fp }, key) {
  if (!key) throw new AcoustIdError('缺少 AcoustID API Key（设置 ACOUSTID_KEY 环境变量）', 'NO_KEY');
  const u = new URL(API);
  u.searchParams.set('client', key);
  u.searchParams.set('meta', 'recordings releasegroups compress');
  u.searchParams.set('duration', String(Math.round(duration)));
  u.searchParams.set('fingerprint', fp);
  const j = await httpGet(u.href);
  const results = (j.results || []).sort((a, b) => (b.score || 0) - (a.score || 0));
  return results.map((r) => {
    const rec = (r.recordings || [])[0] || {};
    const artists = (rec.artists || []).map((a) => a.name).filter(Boolean);
    return {
      score: r.score,
      recordingId: rec.id,
      title: rec.title || '',
      artist: artists.join(' / '),
      releasegroup: ((r.releasegroups || [])[0] || {}).title || '',
      mbScore: rec.score,
    };
  });
}

/** 一步到位：指纹 + 查询 */
async function identify(file, key) {
  const f = await fingerprint(file);
  const hits = await lookup(f, key);
  return { file, duration: f.duration, hits };
}

module.exports = { fingerprint, lookup, identify, findFpcalc, AcoustIdError };
