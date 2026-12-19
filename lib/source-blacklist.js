'use strict';

/**
 * 「错源黑名单」：下载后被证实为错源（时长/歌名明显不符）的「歌 id -> 源」组合。
 *
 * 用途：重下 / 重试时跳过这些源，避免反复命中同一个错误版本。
 * 典型场景：bodian 对某首歌返回了错误歌手的同名曲（时长更长），
 * 片段预筛（只拦「比原曲短」）拦不住，下载后 verifyMatch 才发现时长不符。
 * 若不记录，重下时源优先级不变，会再次命中同一个错版。
 *
 * 持久化：落盘到 data/source-blacklist.json，重启后仍保留。
 * 但错源未必每次都错（音源匹配有波动），所以每条记录带时间戳，
 * 超过 TTL（默认 7 天）自动失效，避免永久误屏蔽。
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');

const FILE = path.join(config.DATA_DIR || path.join(__dirname, '..', 'data'), 'source-blacklist.json');
const TTL_MS = 7 * 24 * 3600 * 1000; // 7 天

// songId(String) -> Map(source -> timestamp)
let badSourceMap = new Map();
let loaded = false;

function load() {
  if (loaded) return;
  loaded = true;
  try {
    if (fs.existsSync(FILE)) {
      const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      // 兼容两种格式：{ "songId": { "source": ts } } 或 { "songId": ["source", ...] }
      const now = Date.now();
      for (const [songId, val] of Object.entries(raw || {})) {
        const m = new Map();
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          for (const [src, ts] of Object.entries(val)) {
            const t = Number(ts) || now;
            if (now - t < TTL_MS) m.set(String(src), t);
          }
        } else if (Array.isArray(val)) {
          for (const src of val) m.set(String(src), now);
        }
        if (m.size) badSourceMap.set(String(songId), m);
      }
    }
  } catch (e) {
    console.warn('[blacklist] 读取错源黑名单失败，忽略：', e.message);
  }
}

function persist() {
  try {
    const obj = {};
    for (const [songId, m] of badSourceMap) {
      obj[songId] = Object.fromEntries(m);
    }
    fs.writeFileSync(FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (e) {
    console.warn('[blacklist] 写入错源黑名单失败：', e.message);
  }
}

function blacklistSource(songId, source) {
  if (!songId || !source) return;
  load();
  const key = String(songId);
  if (!badSourceMap.has(key)) badSourceMap.set(key, new Map());
  badSourceMap.get(key).set(String(source), Date.now());
  persist();
}

function isBlacklisted(songId, source) {
  if (!songId || !source) return false;
  load();
  const m = badSourceMap.get(String(songId));
  if (!m) return false;
  const ts = m.get(String(source));
  if (!ts) return false;
  // 过期则清除
  if (Date.now() - ts >= TTL_MS) {
    m.delete(String(source));
    if (!m.size) badSourceMap.delete(String(songId));
    return false;
  }
  return true;
}

/** 取某首歌当前被拉黑的源列表（调试/日志用） */
function blacklistedSources(songId) {
  load();
  const m = badSourceMap.get(String(songId));
  return m ? Array.from(m.keys()) : [];
}

function clearBlacklist(songId) {
  load();
  if (songId == null) {
    badSourceMap.clear();
  } else {
    badSourceMap.delete(String(songId));
  }
  persist();
}

module.exports = { blacklistSource, isBlacklisted, blacklistedSources, clearBlacklist };
