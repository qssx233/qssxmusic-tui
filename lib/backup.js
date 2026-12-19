'use strict';
/**
 * 配置导出 / 导入 / 一键备份（lib/backup.js）
 *
 * 备份包是一个 JSON（format: qssx-music-backup, version: 1），包含：
 *   - config.json（默认脱敏：cookie / token / sp_dc 等敏感字段清空；includeSecrets=true 时才带明文凭证）
 *   - library.json（音乐库索引，换机器后文件路径相对下载目录仍然有效）
 *   - subscriptions.json（追更订阅）
 *   - accounts / biliAccounts（仅 includeSecrets=true 时包含，含 cookie）
 *
 * 一键备份写到 data/backups/backup-<时间>.json；导入支持传备份包对象或 data/ 下的备份文件名。
 * 导入永远是「合并」：配置按块合并、音乐库补缺、订阅补缺，不会删除本机已有数据。
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const store = require('./store');
const vault = require('./secret-vault');
const subscriptions = require('./subscriptions');

const FORMAT = 'qssx-music-backup';
const VERSION = 1;

function dataDir() { return path.join(config.ROOT, 'data'); }
function backupDir() { return path.join(dataDir(), 'backups'); }
function pkgVersion() { try { return require('../package.json').version || ''; } catch (e) { return ''; } }

function clone(v) { return JSON.parse(JSON.stringify(v)); }
function getPath(obj, p) { return String(p).split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj); }
function setPath(obj, p, v) {
  const ks = String(p).split('.');
  let o = obj;
  for (let i = 0; i < ks.length - 1; i++) {
    if (!o[ks[i]] || typeof o[ks[i]] !== 'object') return false;
    o = o[ks[i]];
  }
  o[ks[ks.length - 1]] = v;
  return true;
}

function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}

/** 脱敏：把敏感字段清空（保留键，方便看出「这里本来有凭证」） */
function sanitizeConfig(cfg) {
  const out = clone(cfg || {});
  for (const p of vault.SENSITIVE_PATHS) {
    if (getPath(out, p) !== undefined) setPath(out, p, '');
  }
  return out;
}

/**
 * 生成备份包对象（不落盘）。
 * @param {{includeSecrets?:boolean}} [opts]
 */
function buildBundle(opts = {}) {
  const includeSecrets = !!opts.includeSecrets;
  const rawCfg = clone(config.load());
  // 内存里的配置已是明文；脱敏只针对导出包
  const cfg = includeSecrets ? rawCfg : sanitizeConfig(rawCfg);
  const lib = readJson(path.join(dataDir(), 'library.json'), { items: [] });
  const subRaw = readJson(subscriptions.FILE, { items: [] });
  const bundle = {
    format: FORMAT, version: VERSION, exportedAt: new Date().toISOString(), appVersion: pkgVersion(),
    includeSecrets, config: cfg,
    library: { items: Array.isArray(lib.items) ? lib.items : [] },
    subscriptions: { items: Array.isArray(subRaw.items) ? subRaw.items : [] },
  };
  if (includeSecrets) {
    const acc = readJson(path.join(dataDir(), 'accounts.json'), null);
    if (acc && Array.isArray(acc.accounts)) bundle.accounts = acc;
    const bacc = readJson(path.join(dataDir(), 'bili-accounts.json'), null);
    if (bacc && Array.isArray(bacc.accounts)) bundle.biliAccounts = bacc;
  }
  return bundle;
}

/** 一键备份：写 data/backups/backup-<时间>.json */
function createBackup(opts = {}) {
  const includeSecrets = !!opts.includeSecrets;
  const bundle = buildBundle({ includeSecrets });
  const dir = backupDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const file = path.join(dir, `backup-${ts}${includeSecrets ? '-with-secrets' : ''}.json`);
  const text = JSON.stringify(bundle, null, 1);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
  return {
    ok: true, file, rel: path.relative(config.ROOT, file).replace(/\\/g, '/'), bytes: Buffer.byteLength(text, 'utf8'),
    includeSecrets, exportedAt: bundle.exportedAt,
    summary: summaryOf(bundle),
  };
}

function summaryOf(b) {
  return {
    configKeys: Object.keys(b.config || {}).length,
    libraryCount: ((b.library && b.library.items) || []).length,
    subscriptionCount: ((b.subscriptions && b.subscriptions.items) || []).length,
    accounts: ((b.accounts && b.accounts.accounts) || []).length,
    biliAccounts: ((b.biliAccounts && b.biliAccounts.accounts) || []).length,
    includeSecrets: !!b.includeSecrets,
  };
}

function listBackups() {
  const dir = backupDir();
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => /^backup-.*\.json$/i.test(f)); } catch (e) { return []; }
  return names.map((f) => {
    const full = path.join(dir, f);
    let size = 0; let mtime = 0; let sum = null;
    try { const st = fs.statSync(full); size = st.size; mtime = st.mtimeMs; } catch (e) { /* ignore */ }
    try { sum = summaryOf(JSON.parse(fs.readFileSync(full, 'utf8'))); } catch (e) { sum = null; }
    return { name: f, rel: path.relative(config.ROOT, full).replace(/\\/g, '/'), size, mtime, summary: sum };
  }).sort((a, b) => b.mtime - a.mtime);
}

function loadBundleFromRef(ref) {
  if (ref && typeof ref === 'object') return ref;
  const name = String(ref || '').trim();
  if (!name) throw Object.assign(new Error('缺少备份包（bundle 对象或 data/backups 下的文件名）'), { code: 'EINVAL' });
  // 文件名可以只写 basename（data/backups 下），也可以写 backup.list 返回的 data/backups/xxx.json 相对路径
  const candidates = path.isAbsolute(name)
    ? [path.normalize(name)]
    : [path.join(backupDir(), name), path.join(dataDir(), name), path.join(config.ROOT, name)];
  const abs = candidates.find((p) => fs.existsSync(p)) || candidates[0];
  const root = path.resolve(dataDir());
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Object.assign(new Error('备份文件必须位于 data 目录内'), { code: 'EINVAL' });
  if (!fs.existsSync(abs)) throw Object.assign(new Error(`备份文件不存在：${abs}`), { code: 'ENOENT' });
  try { return JSON.parse(fs.readFileSync(abs, 'utf8')); } catch (e) { throw Object.assign(new Error(`备份文件不是合法 JSON：${e.message}`), { code: 'EINVAL' }); }
}

/**
 * 导入备份包（合并，不删除本机已有数据）。
 * @param {object|string} ref 备份包对象，或 data/backups 下的文件名
 * @param {{withSecrets?:boolean}} [opts] withSecrets=false 时忽略包内凭证（即使包含明文也不写入）
 */
function importBundle(ref, opts = {}) {
  const b = loadBundleFromRef(ref);
  if (!b || b.format !== FORMAT) throw Object.assign(new Error('不是本程序的备份包（format 不匹配）'), { code: 'EINVAL' });
  if (Number(b.version) > VERSION) throw Object.assign(new Error(`备份包版本 ${b.version} 高于当前支持的 ${VERSION}`), { code: 'EINVAL' });
  const withSecrets = opts.withSecrets !== false;
  const out = { ok: true, config: false, libraryAdded: 0, librarySkipped: 0, subscriptionsAdded: 0, accountsAdded: 0, biliAccountsAdded: 0, warnings: [] };

  // 1) 配置：只收 DEFAULTS 里认识的顶层键；空凭证不覆盖（脱敏导出包导入时保留本机凭证）
  if (b.config && typeof b.config === 'object') {
    const patch = {};
    for (const k of Object.keys(config.DEFAULTS)) {
      if (b.config[k] === undefined) continue;
      patch[k] = clone(b.config[k]);
    }
    for (const p of vault.SENSITIVE_PATHS) {
      const v = getPath(patch, p);
      if (v === undefined) continue;
      if (!withSecrets || !String(v || '').trim()) {
        // 删除该敏感键：config.save 按块合并时不会覆盖本机已有凭证
        const ks = p.split('.');
        let o = patch;
        let ok = true;
        for (let i = 0; i < ks.length - 1; i++) { if (!o || typeof o[ks[i]] !== 'object') { ok = false; break; } o = o[ks[i]]; }
        if (ok && o) delete o[ks[ks.length - 1]];
      }
    }
    config.save(patch);
    out.config = true;
  }

  // 2) 音乐库：只补本机没有的 id
  const items = (b.library && Array.isArray(b.library.items)) ? b.library.items : [];
  for (const it of items) {
    if (!it || it.id == null || !it.rel) continue;
    if (store.find(it.id)) { out.librarySkipped++; continue; }
    store.upsert(it);
    out.libraryAdded++;
  }
  if (out.libraryAdded) store.flush();

  // 3) 订阅：按 key 补缺
  const subs = (b.subscriptions && Array.isArray(b.subscriptions.items)) ? b.subscriptions.items : [];
  out.subscriptionsAdded = subscriptions.importItems(subs);

  // 4) 账号（仅带凭证的备份包、且 withSecrets）
  if (withSecrets && b.accounts && Array.isArray(b.accounts.accounts) && b.accounts.accounts.length) {
    try {
      const accounts = require('./accounts');
      for (const a of b.accounts.accounts) {
        if (!a || !a.userId || !a.cookie) continue;
        if (accounts.find(a.userId)) continue;
        accounts.upsert({ userId: a.userId, nickname: a.nickname, vipType: a.vipType, cookie: a.cookie });
        out.accountsAdded++;
      }
    } catch (e) { out.warnings.push(`账号导入失败：${e.message || e}`); }
  }
  if (withSecrets && b.biliAccounts && Array.isArray(b.biliAccounts.accounts) && b.biliAccounts.accounts.length) {
    try {
      const bacc = require('./bili-accounts');
      for (const a of b.biliAccounts.accounts) {
        if (!a || !a.mid || !a.cookie) continue;
        if (bacc.find(a.mid)) continue;
        bacc.upsert({ mid: a.mid, name: a.name, face: a.face, vip: a.vip, level: a.level, cookie: a.cookie });
        out.biliAccountsAdded++;
      }
    } catch (e) { out.warnings.push(`B 站账号导入失败：${e.message || e}`); }
  }
  return out;
}

module.exports = { FORMAT, VERSION, buildBundle, createBackup, listBackups, importBundle, sanitizeConfig, summaryOf, backupDir };
