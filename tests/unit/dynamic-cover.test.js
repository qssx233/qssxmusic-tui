'use strict';
/**
 * 动态封面版本来源（tests/unit/dynamic-cover.test.js）
 *
 * 修的是：dynamicCover.both=false 只抓了主文件时，主文件若是 Spotify Canvas，
 * amllVersions 以前把它当 apple 返回，插件在 apple 模式下把竖屏 Canvas 糊进大封面。
 * 现在主文件来源记在 data/dynamic-cover-sources.json，amllVersions 据此给 apple:null。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neteast-dyncover-'));
process.env.NETEASE_APP_ROOT = tmp;
process.env.APPDATA = path.join(tmp, 'appdata');   // AMLL 镜像目录也重定向到临时目录

const dc = require(path.join(ROOT, 'lib', 'dynamic-cover'));

function makePrimary(id, bytes = 4096) {
  const song = { id, name: `song-${id}`, artistText: 'a' };
  const main = dc.targetOf(song, '');
  fs.mkdirSync(path.dirname(main), { recursive: true });
  fs.writeFileSync(main, Buffer.alloc(bytes, 7));
  return { song, main };
}

test('主文件来源记录：Spotify Canvas 单版 → active=spotify，amllVersions 的 apple 为 null、spotify 兜底主文件', () => {
  const { song, main } = makePrimary('dc-spotify');
  dc.recordSource(main, 'spotify');
  const vs = dc.versionsOf(song);
  assert.strictEqual(vs.active, 'spotify');
  assert.strictEqual(vs.detected, 'spotify');
  const r = dc.amllVersions(song);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.active, 'spotify');
  assert.strictEqual(r.apple, null, 'Spotify Canvas 不能冒充 Apple 大封面');
  assert.ok(r.spotify && r.spotify.path, '主文件应作为 spotify 版返回');
  assert.ok(r.primary && r.primary.path);
});

test('主文件来源记录：Apple 单版 → active=apple，amllVersions apple=主文件、spotify=null', () => {
  const { song, main } = makePrimary('dc-apple');
  dc.recordSource(main, 'apple');
  assert.strictEqual(dc.versionsOf(song).active, 'apple');
  const r = dc.amllVersions(song);
  assert.strictEqual(r.ok, true);
  assert.ok(r.apple && r.apple.path);
  assert.strictEqual(r.spotify, null);
});

test('没有来源记录（本地视频 / 直链 / 老文件）保持旧行为：主文件当 apple 兜底', () => {
  const { song } = makePrimary('dc-unknown');
  assert.strictEqual(dc.versionsOf(song).active, 'custom');
  const r = dc.amllVersions(song);
  assert.strictEqual(r.ok, true);
  assert.ok(r.apple && r.apple.path);
  assert.strictEqual(r.spotify, null);
});

test('来源记录随文件变化失效：文件被替换（大小 / mtime 变了）后不再按旧来源认版本', () => {
  const { song, main } = makePrimary('dc-stale', 4096);
  dc.recordSource(main, 'spotify');
  assert.strictEqual(dc.versionsOf(song).active, 'spotify');
  fs.writeFileSync(main, Buffer.alloc(8192, 9));
  assert.strictEqual(dc.versionsOf(song).active, 'custom');
  const r = dc.amllVersions(song);
  assert.ok(r.apple && r.apple.path, '来源不明时回退为 apple 兜底');
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ } });
