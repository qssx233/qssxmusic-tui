'use strict';
/**
 * 凭证保险箱（tests/unit/secret-vault.test.js）
 *
 * 覆盖：config.json 敏感字段落盘加密 / 读取透明还原 / 未改动凭证复用旧密文 / 明文旧配置自动迁移；
 * 以及 DPAPI（Windows）与 AES 两种后端的加解密往返。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neteast-vault-'));
process.env.NETEASE_APP_ROOT = tmp;
process.env.NETEASE_VAULT_BACKEND = 'aes';     // 主流程测试走 AES（快、跨平台）
process.env.NETEASE_CONFIG_NO_WATCH = '1';

const cfgPath = path.join(tmp, 'data', 'config.json');
fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
const SECRET_COOKIE = 'MUSIC_U=super-secret-cookie-value; __csrf=abc';
const SECRET_SPDC = 'sp_dc_secret_value_123';
fs.writeFileSync(cfgPath, JSON.stringify({
  cookie: SECRET_COOKIE,
  quality: 'exhigh',
  bilibili: { cookie: 'SESSDATA=bili-secret' },
  dynamicCover: { spotify: { spDc: SECRET_SPDC }, apple: { developerToken: 'apple-dev-token' } },
}, null, 2));

const vault = require(path.join(ROOT, 'lib', 'secret-vault'));
const config = require(path.join(ROOT, 'lib', 'config'));

test('AES 后端：seal / unseal 往返，密文带 vault:v1: 前缀且不含明文', () => {
  vault._reset();
  assert.strictEqual(vault.backend(), 'aes');
  const token = vault.seal('hello-凭证');
  assert.ok(token.startsWith('vault:v1:'));
  assert.ok(!token.includes('hello'));
  assert.strictEqual(vault.unseal(token), 'hello-凭证');
  assert.strictEqual(vault.seal(''), '');
  assert.strictEqual(vault.unseal('not-sealed'), 'not-sealed');
  assert.ok(fs.existsSync(path.join(tmp, 'data', '.secret.key')));
});

test('config.load：明文旧配置自动迁移成密文，内存里仍拿到明文', () => {
  vault._reset();
  const c = config.load();
  assert.strictEqual(c.cookie, SECRET_COOKIE);
  assert.strictEqual(c.bilibili.cookie, 'SESSDATA=bili-secret');
  assert.strictEqual(c.dynamicCover.spotify.spDc, SECRET_SPDC);
  assert.strictEqual(c.dynamicCover.apple.developerToken, 'apple-dev-token');
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  for (const [label, v] of [['cookie', disk.cookie], ['bili', disk.bilibili.cookie], ['spDc', disk.dynamicCover.spotify.spDc], ['apple', disk.dynamicCover.apple.developerToken]]) {
    assert.ok(String(v).startsWith('vault:v1:'), `${label} 应已加密`);
  }
  const raw = fs.readFileSync(cfgPath, 'utf8');
  assert.ok(!raw.includes('super-secret-cookie-value'), '磁盘上不应残留明文 cookie');
  assert.ok(!raw.includes('sp_dc_secret_value_123'), '磁盘上不应残留明文 sp_dc');
});

test('config.save：未改凭证复用旧密文；改了的重新加密；明文内存值不受影响', () => {
  vault._reset();
  const before = config.load();
  const diskBefore = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  config.save({ quality: 'lossless' });
  const disk1 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.strictEqual(disk1.cookie, diskBefore.cookie, '未改动 cookie 的密文应原样复用');
  assert.strictEqual(disk1.quality, 'lossless');
  assert.strictEqual(config.load().cookie, before.cookie);

  config.save({ cookie: 'MUSIC_U=new-cookie-value' });
  const disk2 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.notStrictEqual(disk2.cookie, disk1.cookie);
  assert.ok(disk2.cookie.startsWith('vault:v1:'));
  assert.strictEqual(config.load().cookie, 'MUSIC_U=new-cookie-value');
  assert.strictEqual(config.load().bilibili.cookie, 'SESSDATA=bili-secret');
});

test('DPAPI 后端（仅 Windows）：加密往返正常，backend=dpapi', { skip: process.platform !== 'win32' }, () => {
  delete process.env.NETEASE_VAULT_BACKEND;
  vault._reset();
  const b = vault.backend();
  assert.strictEqual(b, 'dpapi');
  const token = vault.seal('dpapi-secret');
  assert.ok(token.startsWith('vault:v1:'));
  vault._reset();
  assert.strictEqual(vault.unseal(token), 'dpapi-secret');
  process.env.NETEASE_VAULT_BACKEND = 'aes';
  vault._reset();
});

test.after(() => {
  try { config.invalidateCache(); } catch (e) { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});
