'use strict';
/**
 * 凭证保险箱（lib/secret-vault.js）
 *
 * 问题：cookie、B 站 cookie、Spotify sp_dc、Apple token 以前明文躺在 data/config.json 里，
 * 任何备份、压缩包、不小心分享出去的目录都等于把登录态一起送人了。
 *
 * 做法：敏感字段在落盘前统一加密，值写成 `vault:v1:<base64>`；读配置时在内存里透明还原，
 * 其余业务代码完全不用改（拿到的仍是明文）。
 *
 * 加密后端：
 *   - Windows 首选 DPAPI（ProtectedData，CurrentUser 作用域）：密钥由系统按当前用户托管，
 *     整个目录拷到别的电脑/别的账号下都解不开；不引入任何原生依赖，批量调用一次 PowerShell 完成。
 *   - DPAPI 不可用（非 Windows / 被策略禁用）时退回 AES-256-GCM：密钥在 data/.secret.key
 *     （随机 32 字节，权限尽量收紧到仅当前用户）。安全性弱于 DPAPI，但至少不是明文。
 *   - 环境变量 NETEASE_VAULT_BACKEND=aes 可强制走 AES（测试两种后端用）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = process.env.NETEASE_APP_ROOT ? path.resolve(process.env.NETEASE_APP_ROOT) : path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const KEY_FILE = path.join(DATA_DIR, '.secret.key');
const PREFIX = 'vault:v1:';

/** config.json 里需要加密的字段（点号路径） */
const SENSITIVE_PATHS = [
  'cookie',
  'bilibili.cookie',
  'twentyFourBit.token',
  'twentyFourBit.cookie',
  'dynamicCover.spotify.spDc',
  'dynamicCover.spotify.accessToken',
  'dynamicCover.apple.developerToken',
  'dynamicCover.apple.mediaUserToken',
  'qishui.token',
  'qishui.cookie',
];

let backendCache = '';
const plainCache = new Map();   // token → plaintext（解密结果缓存，避免重复拉起 PowerShell）
let lastError = '';

function forceAes() {
  return String(process.env.NETEASE_VAULT_BACKEND || '').toLowerCase() === 'aes';
}

function psPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const full = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(full) ? full : 'powershell.exe';
}

let _psEncoded = '';
function psEncoded() {
  if (_psEncoded) return _psEncoded;
  // 不用 JSON 传参：Windows PowerShell 5.1 的 ConvertFrom-Json 对数组会拆包 / 不拆包看情况，
  // 改成「一行一个 base64」的纯文本协议，最稳。
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Security',
    '$mode = $env:VAULT_MODE',
    '$raw = [Console]::In.ReadToEnd()',
    '$rows = $raw -split "`r?`n"',
    'foreach ($x in $rows) {',
    '  $t = $x.Trim()',
    '  if (-not $t) { continue }',
    '  $b = [Convert]::FromBase64String($t)',
    '  if ($mode -eq "enc") { $r = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser) }',
    '  else { $r = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser) }',
    '  [Console]::Out.WriteLine([Convert]::ToBase64String($r))',
    '}',
  ];
  _psEncoded = Buffer.from(lines.join('\n'), 'utf16le').toString('base64');
  return _psEncoded;
}

/** 一次 PowerShell 批量处理多个 Buffer（enc = 明文字节 → 密文字节；dec 反之） */
function dpapiBatch(mode, bufs) {
  if (!bufs.length) return [];
  const input = `${bufs.map((b) => Buffer.from(b).toString('base64')).join('\n')}\n`;
  const r = spawnSync(psPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', psEncoded()], {
    input,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
    env: { ...process.env, VAULT_MODE: mode },
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`DPAPI 调用失败（exit ${r.status}）：${String(r.stderr || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)}`);
  const list = String(r.stdout || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (list.length !== bufs.length) throw new Error(`DPAPI 返回数量不符（${list.length}/${bufs.length}）`);
  return list.map((x) => Buffer.from(x, 'base64'));
}

function aesKey(create) {
  try {
    const k = fs.readFileSync(KEY_FILE);
    if (k.length === 32) return k;
  } catch (e) { /* 还没有密钥 */ }
  if (!create) throw new Error('缺少本地密钥文件');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const k = crypto.randomBytes(32);
  fs.writeFileSync(KEY_FILE, k, { mode: 0o600 });
  try { fs.chmodSync(KEY_FILE, 0o600); } catch (e) { /* Windows 上尽力而为 */ }
  return k;
}

function aesEncrypt(plainBuf) {
  const key = aesKey(true);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plainBuf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

function aesDecrypt(blob) {
  const key = aesKey(false);
  if (!blob || blob.length < 12 + 16) throw new Error('密文长度不对');
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(12, 28);
  const ct = blob.subarray(28);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

const MODE_FILE = path.join(DATA_DIR, '.vault-mode');   // 记住上次探测到的后端，省掉每次启动的 PowerShell 探测

function readModeHint() {
  try {
    const t = String(fs.readFileSync(MODE_FILE, 'utf8') || '').trim();
    if (t === 'dpapi' || t === 'aes') return t;
  } catch (e) { /* 首次运行还没有 */ }
  return '';
}

function writeModeHint(b) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(MODE_FILE, b, 'utf8');
  } catch (e) { /* 写不了就每次重新探测 */ }
}

/** 当前加密后端：'dpapi' | 'aes' */
function backend() {
  if (backendCache) return backendCache;
  if (forceAes() || process.platform !== 'win32') { backendCache = 'aes'; return backendCache; }
  const hint = readModeHint();
  if (hint) { backendCache = hint; return backendCache; }
  try {
    // 只做一次加密探测：能成功 Protect 就说明 DPAPI 可用（解密同理）
    const probe = Buffer.from('netease-vault-probe', 'utf8');
    const enc = dpapiBatch('enc', [probe])[0];
    if (enc && enc.length > 16) { backendCache = 'dpapi'; writeModeHint('dpapi'); return backendCache; }
  } catch (e) {
    lastError = e.message || String(e);
  }
  backendCache = 'aes';
  writeModeHint('aes');
  return backendCache;
}

function isSealed(v) {
  return typeof v === 'string' && v.startsWith(PREFIX);
}

/** 批量加密：明文数组 → `vault:v1:…` 数组（空串保持空串） */
function sealMany(plains) {
  const list = Array.isArray(plains) ? plains : [plains];
  const out = new Array(list.length).fill('');
  const idx = [];
  const bufs = [];
  list.forEach((p, i) => {
    if (typeof p !== 'string' || p === '') return;
    idx.push(i);
    bufs.push(Buffer.from(p, 'utf8'));
  });
  if (!bufs.length) return out;
  const b = backend();
  let enc;
  if (b === 'dpapi') enc = dpapiBatch('enc', bufs);
  else enc = bufs.map((x) => aesEncrypt(x));
  idx.forEach((i, k) => {
    const token = PREFIX + enc[k].toString('base64');
    out[i] = token;
    if (plainCache.size > 500) plainCache.clear();
    plainCache.set(token, list[i]);
  });
  return out;
}

function seal(plain) {
  return sealMany([plain])[0];
}

/** 批量解密：接受 `vault:v1:…` / 明文 / 空值；解不开的返回 ''（不抛错，配置还能读） */
function unsealMany(tokens) {
  const list = Array.isArray(tokens) ? tokens : [tokens];
  const out = new Array(list.length).fill('');
  const todo = [];
  list.forEach((t, i) => {
    if (typeof t !== 'string' || t === '') return;
    if (!isSealed(t)) { out[i] = t; return; }
    if (plainCache.has(t)) { out[i] = plainCache.get(t); return; }
    todo.push({ i, t });
  });
  if (!todo.length) return out;
  const blobs = [];
  const okIdx = [];
  todo.forEach(({ i, t }) => {
    try { blobs.push(Buffer.from(t.slice(PREFIX.length), 'base64')); okIdx.push(i); } catch (e) { /* 损坏的密文按空处理 */ }
  });
  if (!blobs.length) return out;
  const b = backend();
  try {
    const dec = b === 'dpapi' ? dpapiBatch('dec', blobs) : blobs.map((x) => aesDecrypt(x));
    dec.forEach((buf, k) => {
      const i = okIdx[k];
      const t = list[i];
      const plain = buf.toString('utf8');
      if (plainCache.size > 500) plainCache.clear();
      plainCache.set(t, plain);
      out[i] = plain;
    });
  } catch (e) {
    // DPAPI 可能换了机器/账号，AES 可能换了密钥：逐个再试一次，其它后端兜底
    lastError = e.message || String(e);
    for (let k = 0; k < blobs.length; k++) {
      try {
        const buf = b === 'dpapi' ? aesDecrypt(blobs[k]) : dpapiBatch('dec', [blobs[k]])[0];
        out[okIdx[k]] = buf.toString('utf8');
      } catch (e2) { /* 确实解不开：留空，下次登录重新写入 */ }
    }
  }
  return out;
}

function unseal(token) {
  return unsealMany([token])[0];
}

/** 保险箱状态（给 /api/health、状态卡、doctor 用） */
function status() {
  const b = backend();
  return {
    backend: b,                                   // dpapi（系统凭据保护）| aes（本地密钥）
    backendText: b === 'dpapi' ? 'Windows DPAPI（当前用户）' : 'AES-256-GCM（data/.secret.key）',
    protected: true,
    fields: SENSITIVE_PATHS.slice(),
    lastError: lastError || '',
  };
}

module.exports = {
  PREFIX, SENSITIVE_PATHS, isSealed, seal, unseal, sealMany, unsealMany, backend, status,
  _reset: () => { backendCache = ''; lastError = ''; plainCache.clear(); },
};
