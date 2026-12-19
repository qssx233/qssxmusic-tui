/**
 * 多账号管理（data/accounts.json）
 * 扫码可以登录多个网易云账号，cookie 分别保存；切换账号 = 把选中账号的 cookie 写进 config。
 * 退出登录只清空当前 cookie，账号记录仍保留，方便以后一键切回。
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const vault = require('./secret-vault');

const DATA_DIR = path.join(config.ROOT, 'data');
const FILE = path.join(DATA_DIR, 'accounts.json');

let cache = null;

function loadAll() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
    cache = raw && Array.isArray(raw.accounts) ? raw : { activeUserId: null, accounts: [] };
  } catch (e) {
    cache = { activeUserId: null, accounts: [] };
  }
  if (cache.activeUserId === undefined) cache.activeUserId = null;
  // cookie 落盘是 vault:v1:… 密文，内存里还原成明文；旧明文文件顺手迁移成密文
  let plain = 0;
  cache.accounts.forEach((a) => {
    if (vault.isSealed(a.cookie)) a.cookie = vault.unseal(a.cookie);
    else if (a.cookie) plain++;
  });
  if (plain > 0) persist();
  return cache;
}

function persist() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tokens = vault.sealMany(cache.accounts.map((a) => (a.cookie && !vault.isSealed(a.cookie) ? String(a.cookie) : '')));
    const out = { ...cache, accounts: cache.accounts.map((a, i) => (tokens[i] ? { ...a, cookie: tokens[i] } : a)) };
    fs.writeFileSync(FILE, JSON.stringify(out, null, 2), 'utf-8');
  } catch (e) {
    console.warn('[accounts] 写入失败:', e.message);
  }
}

/** 对外展示用（不含完整 cookie，只给长度/指纹） */
function publicList() {
  const data = loadAll();
  return {
    activeUserId: data.activeUserId,
    accounts: data.accounts.map((a) => ({
      userId: a.userId,
      nickname: a.nickname,
      vipType: a.vipType || 0,
      addedAt: a.addedAt,
      lastUsed: a.lastUsed || a.addedAt,
      active: String(a.userId) === String(data.activeUserId) && !!config.load().cookie,
      cookieLen: (a.cookie || '').length,
    })),
  };
}

function find(userId) {
  return loadAll().accounts.find((a) => String(a.userId) === String(userId)) || null;
}

/** 保存/更新一个账号（cookie 已规范化） */
function upsert({ userId, nickname, vipType, cookie }) {
  if (!userId || !cookie) return null;
  const data = loadAll();
  const clean = config.normalizeCookie(cookie);
  const idx = data.accounts.findIndex((a) => String(a.userId) === String(userId));
  const entry = {
    userId,
    nickname: nickname || (idx >= 0 ? data.accounts[idx].nickname : '') || `用户${userId}`,
    vipType: vipType || 0,
    cookie: clean,
    addedAt: idx >= 0 ? data.accounts[idx].addedAt : Date.now(),
    lastUsed: Date.now(),
  };
  if (idx >= 0) data.accounts.splice(idx, 1, entry);
  else data.accounts.unshift(entry);
  persist();
  return entry;
}

/** 切换账号：把 cookie 写进 config，并记录当前账号 */
function setActive(userId) {
  const acc = find(userId);
  if (!acc) return { ok: false, error: '账号不存在，请重新扫码登录' };
  if (!acc.cookie) return { ok: false, error: '该账号缺少 cookie，请重新扫码' };
  config.save({ cookie: acc.cookie });
  const data = loadAll();
  data.activeUserId = acc.userId;
  acc.lastUsed = Date.now();
  persist();
  return { ok: true, account: { userId: acc.userId, nickname: acc.nickname } };
}

/** 退出登录：只清当前 cookie，账号仍留在列表里可切回 */
function logout() {
  config.save({ cookie: '' });
  const data = loadAll();
  data.activeUserId = null;
  persist();
  return { ok: true };
}

/** 从账号列表里删除（若删的是当前账号，同时退出登录） */
function remove(userId) {
  const data = loadAll();
  const idx = data.accounts.findIndex((a) => String(a.userId) === String(userId));
  if (idx < 0) return { ok: false, error: '账号不存在' };
  const wasActive = String(data.accounts[idx].userId) === String(data.activeUserId);
  data.accounts.splice(idx, 1);
  if (wasActive) {
    data.activeUserId = null;
    config.save({ cookie: '' });
  }
  persist();
  return { ok: true, wasActive };
}

/**
 * 当前 config 里的 cookie 对应的账号，同步进账号列表（兼容老用户：之前只有一个 cookie）。
 * 只在账号列表为空时做一次迁移，避免每次请求都打网络。
 */
async function syncCurrentCookie() {
  const cfg = config.load();
  if (!cfg.cookie) return null;
  const data = loadAll();
  // 当前 cookie 是否已属于某个账号
  const matched = data.accounts.find((a) => a.cookie === cfg.cookie);
  if (matched) {
    if (String(data.activeUserId) !== String(matched.userId)) {
      data.activeUserId = matched.userId;
      matched.lastUsed = Date.now();
      persist();
    }
    return matched;
  }
  return null;
}

module.exports = { loadAll, publicList, find, upsert, setActive, logout, remove, syncCurrentCookie, FILE };
