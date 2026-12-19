/**
 * B 站多账号管理（data/bili-accounts.json）
 * 与网易云账号（lib/accounts.js）同一套思路：
 *  - 扫码登录后把 cookie 存进列表；
 *  - 切换账号 = 把该账号 cookie 写进 config.bilibili.cookie；
 *  - 退出登录只清当前 cookie，记录保留，方便一键切回。
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const vault = require('./secret-vault');

const DATA_DIR = path.join(config.ROOT, 'data');
const FILE = path.join(DATA_DIR, 'bili-accounts.json');

let cache = null;

function loadAll() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
    cache = raw && Array.isArray(raw.accounts) ? raw : { activeMid: null, accounts: [] };
  } catch (e) {
    cache = { activeMid: null, accounts: [] };
  }
  if (cache.activeMid === undefined) cache.activeMid = null;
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
    console.warn('[bili-accounts] 写入失败:', e.message);
  }
}

function currentCookie() {
  const b = config.load().bilibili || {};
  return b.cookie || '';
}

function publicList() {
  const data = loadAll();
  const ck = currentCookie();
  return {
    activeMid: data.activeMid,
    accounts: data.accounts.map((a) => ({
      mid: a.mid,
      name: a.name,
      face: a.face || '',
      vip: !!a.vip,
      level: a.level || 0,
      addedAt: a.addedAt,
      lastUsed: a.lastUsed || a.addedAt,
      active: String(a.mid) === String(data.activeMid) && !!ck,
      cookieLen: (a.cookie || '').length,
    })),
  };
}

function find(mid) {
  return loadAll().accounts.find((a) => String(a.mid) === String(mid)) || null;
}

/** 保存 / 更新一个账号 */
function upsert({ mid, name, face, vip, level, cookie }) {
  if (!mid || !cookie) return null;
  const data = loadAll();
  const clean = config.normalizeCookie(cookie);
  const idx = data.accounts.findIndex((a) => String(a.mid) === String(mid));
  const entry = {
    mid,
    name: name || (idx >= 0 ? data.accounts[idx].name : '') || `用户${mid}`,
    face: face || (idx >= 0 ? data.accounts[idx].face : '') || '',
    vip: !!vip,
    level: level || 0,
    cookie: clean,
    addedAt: idx >= 0 ? data.accounts[idx].addedAt : Date.now(),
    lastUsed: Date.now(),
  };
  if (idx >= 0) data.accounts.splice(idx, 1, entry);
  else data.accounts.unshift(entry);
  persist();
  return entry;
}

/** 切换账号：把 cookie 写进配置 */
function setActive(mid) {
  const acc = find(mid);
  if (!acc) return { ok: false, error: '账号不存在，请重新扫码登录' };
  if (!acc.cookie) return { ok: false, error: '该账号缺少 cookie，请重新扫码' };
  config.save({ bilibili: { cookie: acc.cookie } });
  const data = loadAll();
  data.activeMid = acc.mid;
  acc.lastUsed = Date.now();
  persist();
  return { ok: true, account: { mid: acc.mid, name: acc.name } };
}

function logout() {
  config.save({ bilibili: { cookie: '' } });
  const data = loadAll();
  data.activeMid = null;
  persist();
  return { ok: true };
}

function remove(mid) {
  const data = loadAll();
  const idx = data.accounts.findIndex((a) => String(a.mid) === String(mid));
  if (idx < 0) return { ok: false, error: '账号不存在' };
  const wasActive = String(data.accounts[idx].mid) === String(data.activeMid);
  data.accounts.splice(idx, 1);
  if (wasActive) {
    data.activeMid = null;
    config.save({ bilibili: { cookie: '' } });
  }
  persist();
  return { ok: true, wasActive };
}

/**
 * 当前配置里的 cookie 对应的账号，同步进列表（兼容手动粘贴 cookie 的情况）。
 * 需要传入已查到的账号信息（userInfo 的结果），避免这里再发一次请求。
 */
function syncCurrent(info) {
  if (!info || !info.loggedIn) return null;
  const data = loadAll();
  const ck = currentCookie();
  if (!ck) return null;
  const matched = data.accounts.find((a) => a.cookie === ck);
  if (matched) {
    let dirty = false;
    if (String(data.activeMid) !== String(matched.mid)) { data.activeMid = matched.mid; dirty = true; }
    if (info.uname && matched.name !== info.uname) { matched.name = info.uname; dirty = true; }
    if (info.face && matched.face !== info.face) { matched.face = info.face; dirty = true; }
    if (dirty) persist();
    return matched;
  }
  const entry = upsert({
    mid: info.mid,
    name: info.uname,
    face: info.face,
    vip: info.vip,
    level: info.level,
    cookie: ck,
  });
  if (entry) {
    data.activeMid = entry.mid;
    persist();
  }
  return entry;
}

module.exports = { publicList, find, upsert, setActive, logout, remove, syncCurrent, FILE };
