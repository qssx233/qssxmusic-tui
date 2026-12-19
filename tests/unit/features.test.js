'use strict';
/**
 * 本轮新功能单元测试（tests/unit/features.test.js）
 * 覆盖：音乐库管理（重复检测 / 批量重命名 / 歌单导出）、配置备份与导入、
 * 订阅追更 + 定时调度器（缓存清理 / 浏览器 profile 垃圾 / song-sync 自检封装）、
 * 维护工具 ops（lrc-audit / lrc-fix 子进程任务）、/api/health 的磁盘与 AMLL 字段辅助逻辑。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neteast-feat-'));
process.env.NETEASE_APP_ROOT = tmp;
process.env.NETEASE_VAULT_BACKEND = 'aes';
process.env.NETEASE_CONFIG_NO_WATCH = '1';
process.env.APPDATA = path.join(tmp, 'appdata');

const OUT = path.join(tmp, 'output');
fs.mkdirSync(OUT, { recursive: true });
const config = require(path.join(ROOT, 'lib', 'config'));
config.save({ downloadDir: OUT, scheduler: { enabled: false } });
config.invalidateCache();

const store = require(path.join(ROOT, 'lib', 'store'));
const lt = require(path.join(ROOT, 'lib', 'library-tools'));
const backup = require(path.join(ROOT, 'lib', 'backup'));
const subscriptions = require(path.join(ROOT, 'lib', 'subscriptions'));
const schedulerKit = require(path.join(ROOT, 'lib', 'scheduler'));

function writeFile(rel, content) {
  const abs = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

test('重复检测：大小相同且 SHA-1 相同才归为一组', () => {
  writeFile('dup/a.mp3', Buffer.alloc(2048, 1));
  writeFile('dup/b.mp3', Buffer.alloc(2048, 1));
  writeFile('dup/c.mp3', Buffer.alloc(2048, 2));
  writeFile('dup/d.mp3', Buffer.alloc(1234, 3));
  for (const [id, rel] of [['1', 'dup/a.mp3'], ['2', 'dup/b.mp3'], ['3', 'dup/c.mp3'], ['4', 'dup/d.mp3']]) {
    store.upsert({ id, name: `s${id}`, artist: 'A', rel, size: 2048 });
  }
  const r = lt.findDuplicates({});
  assert.strictEqual(r.groupCount, 1);
  assert.strictEqual(r.groups[0].files.length, 2);
  assert.deepStrictEqual(r.groups[0].files.map((f) => f.rel).sort(), ['dup/a.mp3', 'dup/b.mp3']);
  assert.ok(r.wastedBytes >= 2048);
});

test('批量重命名：预览 → 执行，连带 .lrc / 动态封面 sidecar 与音乐库记录', () => {
  writeFile('ren/旧名字.mp3', Buffer.alloc(512, 5));
  writeFile('ren/旧名字.lrc', '[00:01.00]hi');
  writeFile('ren/旧名字.cover.mp4', Buffer.alloc(4096, 6));
  store.upsert({ id: 'ren-1', name: '晴天', artist: '周杰伦', album: '叶惠美', rel: 'ren/旧名字.mp3', lrcRel: 'ren/旧名字.lrc', dynRel: 'ren/旧名字.cover.mp4', size: 512 });
  const dry = lt.renameLibrary({ template: '{artist} - {title}', ids: ['ren-1'], apply: false });
  assert.strictEqual(dry.applied, false);
  assert.strictEqual(dry.ok, 1);
  assert.strictEqual(dry.items[0].to, 'ren/周杰伦 - 晴天.mp3');
  assert.ok(fs.existsSync(path.join(OUT, 'ren', '旧名字.mp3')), '预览不应改动文件');
  const done = lt.renameLibrary({ template: '{artist} - {title}', ids: ['ren-1'], apply: true });
  assert.strictEqual(done.renamed, 1);
  assert.ok(fs.existsSync(path.join(OUT, 'ren', '周杰伦 - 晴天.mp3')));
  assert.ok(fs.existsSync(path.join(OUT, 'ren', '周杰伦 - 晴天.lrc')));
  assert.ok(fs.existsSync(path.join(OUT, 'ren', '周杰伦 - 晴天.cover.mp4')));
  const rec = store.find('ren-1');
  assert.strictEqual(rec.rel, 'ren/周杰伦 - 晴天.mp3');
  assert.strictEqual(rec.lrcRel, 'ren/周杰伦 - 晴天.lrc');
  assert.strictEqual(rec.dynRel, 'ren/周杰伦 - 晴天.cover.mp4');
  // 再次预览应全部 unchanged
  const again = lt.planRename({ template: '{artist} - {title}', ids: ['ren-1'] });
  assert.strictEqual(again.unchanged, 1);
});

test('歌单导出：M3U（#EXTM3U / #EXTINF / 相对路径）与 PLS（[playlist] / FileN）', () => {
  const m3u = lt.exportPlaylist({ format: 'm3u', name: '测试歌单' });
  assert.strictEqual(m3u.ok, true);
  assert.ok(m3u.rel.startsWith('_playlists/') && m3u.rel.endsWith('.m3u'));
  const m3uText = fs.readFileSync(m3u.path, 'utf8');
  assert.ok(m3uText.startsWith('#EXTM3U'));
  assert.ok(m3uText.includes('#EXTINF:'));
  assert.ok(m3uText.includes('../dup/a.mp3') || m3uText.includes('../ren/'), '歌单里的路径应是相对歌单文件的相对路径');
  const pls = lt.exportPlaylist({ format: 'pls', name: '测试歌单' });
  const plsText = fs.readFileSync(pls.path, 'utf8');
  assert.ok(plsText.startsWith('[playlist]'));
  assert.ok(/NumberOfEntries=\d+/.test(plsText));
  assert.ok(/File1=\.\.\//.test(plsText));
  assert.ok(lt.listPlaylists().length >= 2);
});

test('备份：脱敏导出不含凭证；一键备份落盘；导入合并补缺且不覆盖本机凭证', () => {
  config.save({ cookie: 'MUSIC_U=keep-me; __csrf=x', quality: 'exhigh' });
  const masked = backup.buildBundle({ includeSecrets: false });
  assert.strictEqual(masked.format, backup.FORMAT);
  assert.strictEqual(masked.config.cookie, '');
  assert.ok(masked.config.dynamicCover && masked.config.dynamicCover.spotify.spDc === '');
  const secret = backup.buildBundle({ includeSecrets: true });
  assert.ok(secret.config.cookie.includes('keep-me'));
  const file = backup.createBackup({ includeSecrets: false });
  assert.ok(fs.existsSync(file.file));
  assert.ok(backup.listBackups().some((b) => b.name === path.basename(file.file)));

  // 导入：配置合并（quality 变为 lossless），脱敏包空 cookie 不覆盖本机 cookie
  const bundle = {
    format: backup.FORMAT, version: 1, includeSecrets: false,
    config: { quality: 'lossless', cookie: '' },
    library: { items: [{ id: 'imp-1', name: '导入曲', artist: 'B', rel: 'imp/x.mp3', size: 1 }] },
    subscriptions: { items: [{ key: 'playlist:777', type: 'playlist', targetId: '777', name: '导入订阅', knownIds: ['1', '2'] }] },
  };
  const r = backup.importBundle(bundle, { withSecrets: true });
  assert.strictEqual(r.config, true);
  assert.strictEqual(r.libraryAdded, 1);
  assert.strictEqual(r.subscriptionsAdded, 1);
  assert.strictEqual(config.load().quality, 'lossless');
  assert.ok(config.load().cookie.includes('keep-me'), '脱敏包里的空凭证不应覆盖本机 cookie');
  assert.ok(store.find('imp-1'));
  assert.ok(subscriptions.list().some((x) => x.key === 'playlist:777'));
  // 重复导入不重复添加
  const r2 = backup.importBundle(bundle, {});
  assert.strictEqual(r2.libraryAdded, 0);
  assert.strictEqual(r2.subscriptionsAdded, 0);
  assert.strictEqual(r2.librarySkipped, 1);
});

test('订阅追更 + 调度器：基线不入队、新曲目自动建下载任务；缓存清理与自检任务可运行', async () => {
  subscriptions._reset();
  subscriptions.remove('playlist:777');   // 清掉上一个用例导入的订阅，避免串场
  let playlistSongs = [{ id: 101, name: '旧歌', artistText: 'A' }, { id: 102, name: '旧歌2', artistText: 'A' }];
  const neteaseFake = {
    async playlist() { return { playlist: { id: 9, name: '测试歌单', cover: '' }, songs: playlistSongs }; },
    async artistSongs() { return []; },
  };
  const created = [];
  const managerFake = { createTask(songs, label) { created.push({ songs, label }); return `t${created.length}`; } };
  const add = await subscriptions.add({ netease: neteaseFake }, { type: 'playlist', targetId: '9', name: '' });
  assert.strictEqual(add.existed, false);
  assert.strictEqual(add.baseline, 2);
  assert.strictEqual(add.item.name, '测试歌单');
  // 没有新歌：不建任务
  const c1 = await subscriptions.check({ netease: neteaseFake, manager: managerFake }, { key: 'playlist:9' });
  assert.strictEqual(c1.newTotal, 0);
  assert.strictEqual(created.length, 0);
  // 新增两首：只把新的入队
  playlistSongs = [...playlistSongs, { id: 103, name: '新歌1', artistText: 'A' }, { id: 104, name: '新歌2', artistText: 'A' }];
  const c2 = await subscriptions.check({ netease: neteaseFake, manager: managerFake }, { key: 'playlist:9' });
  assert.strictEqual(c2.newTotal, 2);
  assert.strictEqual(created.length, 1);
  assert.deepStrictEqual(created[0].songs.map((s) => s.id), [103, 104]);

  // 调度器：浏览器 profile 垃圾清理 + 缓存 prune + 自检封装
  const profileRoot = path.join(tmp, 'data', 'browser-profile');
  const oldCache = path.join(profileRoot, 'spotify', 'Default', 'Cache', 'data_old');
  fs.mkdirSync(path.dirname(oldCache), { recursive: true });
  fs.writeFileSync(oldCache, 'x'.repeat(100));
  const oldT = new Date(Date.now() - 30 * 86400000);
  fs.utimesSync(oldCache, oldT, oldT);
  const important = path.join(profileRoot, 'spotify', 'Default', 'Cookies');
  fs.mkdirSync(path.dirname(important), { recursive: true });
  fs.writeFileSync(important, 'keep-cookies');
  fs.utimesSync(important, oldT, oldT);

  let syncCalled = null;
  const sched = schedulerKit.create({
    config, logger: { child: () => ({ info() {}, warn() {}, debug() {} }) },
    netease: neteaseFake, manager: managerFake, store,
    audioCache: { prune: () => ({ removed: 2, freed: 2048, songs: 1, maxMB: 2048 }) },
    subscriptions,
    songSync: { run: async (files, o) => { syncCalled = { files, o }; return { ok: true, total: files.length, done: files.length, counts: { ok: files.length }, tagFixed: 0, lrcFixed: 0 }; } },
  });
  sched._resetState();
  const cacheRes = await sched.runNow('cache');
  assert.strictEqual(cacheRes.ok, true);
  assert.strictEqual(cacheRes.audioCache.removed, 2);
  assert.ok(cacheRes.profileJunk.removed >= 1);
  assert.ok(!fs.existsSync(oldCache), '过期的 Chromium 缓存文件应被清掉');
  assert.ok(fs.existsSync(important), 'Cookie 等 profile 数据绝不能动');
  const subsRes = await sched.runNow('subs');
  assert.strictEqual(subsRes.ok, true);
  assert.strictEqual(subsRes.checked, 1);
  const checkRes = await sched.runNow('check');
  assert.strictEqual(checkRes.ok, true);
  assert.ok(syncCalled && syncCalled.files.length >= 1, '自检应拿到音乐库里在盘上的文件');
  assert.strictEqual(sched.status().state.lastCheckAt > 0, true);
});

test('队列切歌（CLI / 程序化）：queue.play / next / prev 走异步 op，不再报 EASYNC', async () => {
  const nm = require(path.join(ROOT, 'index.js'));
  try { nm.queue.clear({ stop: true }); } catch (e) { /* ignore */ }
  nm.queue.add([{ id: 'q1', name: '一', artistText: 'A' }, { id: 'q2', name: '二', artistText: 'A' }]);
  const prevLoop = nm.queue.snapshot().loop;
  nm.queue.setLoop(false);              // 队尾不绕回，才能测边界返回 no-more
  const pv = nm.ops.ctx.preview;
  const origPlay = pv.play;
  const played = [];
  pv.play = async (song) => { played.push(String(song.id)); return { ok: true }; };
  try {
    const r1 = await nm.queue.next();      // 还没播过（index -1）→ 第 1 首
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.index, 0);
    assert.strictEqual(r1.song.id, 'q1');
    const r2 = await nm.queue.next();
    assert.strictEqual(r2.index, 1);
    assert.strictEqual(r2.song.id, 'q2');
    // 队尾未开循环：返回边界而不是抛错
    const end = await nm.queue.next();
    assert.strictEqual(end.ok, false);
    assert.strictEqual(end.reason, 'no-more');
    const r3 = await nm.queue.prev();
    assert.strictEqual(r3.ok, true);
    assert.strictEqual(r3.index, 0);
    const rp = await nm.queue.play(1);
    assert.strictEqual(rp.index, 1);
    assert.strictEqual(rp.song.id, 'q2');
    assert.deepStrictEqual(played, ['q1', 'q2', 'q1', 'q2']);
  } finally {
    pv.play = origPlay;
    try { nm.queue.setLoop(!!prevLoop); nm.queue.clear({ stop: true }); } catch (e) { /* ignore */ }
  }
});

test('维护工具 ops：lrc-audit 起子进程出清单，lrc-fix 默认 dry-run 不改文件', async () => {
  const appCtx = require(path.join(ROOT, 'app')).createApp();
  try { appCtx.scheduler.stop(); } catch (e) { /* ignore */ }
  const music = path.join(tmp, 'music-audit');
  fs.mkdirSync(music, { recursive: true });
  fs.writeFileSync(path.join(music, 'a.lrc'), '[00:01.00]hello\n[00:02.00]world\n');
  const r = await appCtx.ops.run('maintenance.lrcAudit', { dir: music });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  const id = r.data.job.id;
  let job = null;
  for (let i = 0; i < 100; i++) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((res) => setTimeout(res, 150));
    // eslint-disable-next-line no-await-in-loop
    const j = await appCtx.ops.run('maintenance.job', { id });
    if (j.ok && j.data.job.status !== 'running') { job = j.data.job; break; }
  }
  assert.ok(job, '任务应在超时内完成');
  assert.strictEqual(job.status, 'done', job.stderr);
  assert.strictEqual(job.result.lrcTotal, 1);
  assert.ok(fs.existsSync(job.result.planPath));
  const jobs = await appCtx.ops.run('maintenance.jobs', { limit: 5 });
  assert.ok(jobs.ok && jobs.data.jobs.length >= 1);
  const bad = await appCtx.ops.run('maintenance.lrcFix', { plan: 'C:/Windows/win.ini' });
  assert.strictEqual(bad.ok, false, '清单路径必须在 data 目录内');
});

test.after(() => {
  try { config.invalidateCache(); } catch (e) { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});
