'use strict';
/**
 * 非黑胶 VIP 曲的取链 / 试听片段兜底单测（tests/unit/preview-vip.test.js）
 *
 * 场景：本机账号不是黑胶 VIP，官方 song/url 对 VIP 曲只返回 freeTrialInfo 试听片段（trial=true）。
 *  - 下载路径：仍然严格拒绝试听片段（不能把 30s 片段入库）；
 *  - 试听 / 一起听跟随：换源全失败时允许降级返回试听片段（allowTrial），而不是抛错让这首歌被跳过；
 *  - 试听片段播完：按片段时长正常收尾，不当「流截断」重解析，origin=listen 时也不发 playEnded 触发队列切歌。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const config = require(path.join(ROOT, 'lib/config'));
const cache = require(path.join(ROOT, 'lib/cache'));
const netease = require(path.join(ROOT, 'lib/netease'));
const unm = require(path.join(ROOT, 'lib/unm'));
const multisource = require(path.join(ROOT, 'lib/multisource'));
const { resolveUrl } = require(path.join(ROOT, 'lib/downloader'));

function makeSong(id) {
  return { id, name: 'VIP 曲', artistText: 'Singer', artists: ['Singer'], duration: 240000, _platform: 'netease' };
}

/** 临时替换 config.load / netease.songUrl / unm.matchSong / multisource.fallback，返回还原函数 */
function withMocks({ songUrl, matchSong, fallback } = {}) {
  const orig = {
    load: config.load,
    songUrl: netease.songUrl,
    matchSong: unm.matchSong,
    fallback: multisource.fallback,
  };
  config.load = () => ({
    quality: 'standard',
    autoQualityFallback: true,
    unm: { enabled: true, crossSource: true, officialDisabled: false, sources: ['bodian'] },
    cache: { api: {} },
  });
  netease.songUrl = songUrl || (async () => ({ url: 'http://trial.example/30s.mp3', trial: true, trialEndMs: 30000, item: {} }));
  unm.matchSong = matchSong || (async () => null);
  multisource.fallback = fallback || (async () => null);
  cache.clearAll();
  return () => {
    config.load = orig.load;
    netease.songUrl = orig.songUrl;
    unm.matchSong = orig.matchSong;
    multisource.fallback = orig.fallback;
    cache.clearAll();
  };
}

test('resolveUrl：非 VIP 仅试听片段 → 下载默认拒绝，allowTrial 时返回试听片段兜底', async () => {
  const restore = withMocks();
  try {
    const song = makeSong('9100000000000000001');
    // 1) 下载路径（默认 allowTrial=false）：抛错并说明只有试听片段
    await assert.rejects(
      resolveUrl(song, '', 'standard'),
      (e) => /无可用音源/.test(e.message) && /仅试听片段/.test(e.message),
    );
    // 2) 试听路径（allowTrial=true）：换源全失败后返回官方试听片段
    const r = await resolveUrl(song, '', 'standard', { allowTrial: true });
    assert.strictEqual(r.trial, true);
    assert.strictEqual(r.source, 'netease');
    assert.strictEqual(r.url, 'http://trial.example/30s.mp3');
    assert.strictEqual(r.trialEndMs, 30000);
    assert.deepStrictEqual(r.attempts.map((a) => a.label), ['netease:standard', 'unm', 'cross']);
    // 3) 缓存按 allowTrial 隔离：试听缓存的 trial 结果不能被下载路径复用
    await assert.rejects(resolveUrl(song, '', 'standard'), /无可用音源/);
  } finally {
    restore();
  }
});

test('resolveUrl：trialEndMs 透传；缺字段按 30s 兜底', async () => {
  let restore = withMocks({ songUrl: async () => ({ url: 'http://trial.example/45s.mp3', trial: true, trialEndMs: 45000 }) });
  try {
    const r = await resolveUrl(makeSong('9100000000000000002'), '', 'standard', { allowTrial: true });
    assert.strictEqual(r.trialEndMs, 45000);
  } finally { restore(); }
  restore = withMocks({ songUrl: async () => ({ url: 'http://trial.example/x.mp3', trial: true }) });
  try {
    const r = await resolveUrl(makeSong('9100000000000000003'), '', 'standard', { allowTrial: true });
    assert.strictEqual(r.trialEndMs, 30000);
  } finally { restore(); }
});

test('resolveUrl：显式 netease 源同样遵守 allowTrial 开关', async () => {
  const restore = withMocks();
  try {
    const song = makeSong('9100000000000000004');
    await assert.rejects(resolveUrl(song, 'netease', 'standard'), /网易云无可用链接：仅试听片段/);
    const r = await resolveUrl(song, 'netease', 'standard', { allowTrial: true });
    assert.strictEqual(r.trial, true);
    assert.strictEqual(r.source, 'netease');
  } finally { restore(); }
});

test('resolveUrl：换源成功时不走试听兜底（trial 为假）', async () => {
  const restore = withMocks({
    matchSong: async () => ({ url: 'http://full.example/song.mp3', source: 'bodian', br: 999000, size: 30000000 }),
  });
  try {
    const r = await resolveUrl(makeSong('9100000000000000005'), '', 'standard');
    assert.strictEqual(r.url, 'http://full.example/song.mp3');
    assert.strictEqual(r.source, 'bodian');
    assert.ok(!r.trial);
  } finally { restore(); }
});

test('preview：试听片段播完按片段时长收尾；origin=listen 不发 playEnded（不触发队列切歌）', () => {
  const preview = require(path.join(ROOT, 'lib/preview'));
  const makeSession = (over = {}) => ({
    sid: 's-trial', song: { id: '9100000000000000009', name: 'VIP 曲' }, url: 'http://trial.example/30s.mp3',
    headers: {}, level: 'standard', source: 'netease', trial: true, trialEndMs: 30000,
    origin: 'listen', durationMs: 240000, localPath: '', localFrom: '', lyrics: null,
    streamUrl: '', createdAt: Date.now(), resolvedAt: Date.now(), ...over,
  });
  const origResumeAt = preview._resumeAt;
  const origRecover = preview._recoverStartFail;
  const resumeCalls = [];
  const recoverCalls = [];
  preview._resumeAt = (...args) => { resumeCalls.push(args); };
  preview._recoverStartFail = (...args) => { recoverCalls.push(args); };
  const cmds = [];
  const onCmd = (c) => { if (c && c.command) cmds.push(c); };
  preview.on('command', onCmd);
  try {
    // 1) 一起听跟随（origin=listen）播完 30s 片段：不续播、不 playEnded
    preview.session = makeSession();
    preview.playing = true;
    preview._recoverTried = false;
    preview._onPlayerEnd({ natural: true, positionMs: 30000, playedMs: 30000 });
    assert.strictEqual(preview.playing, false);
    assert.strictEqual(resumeCalls.length, 0, '试听片段播完不应触发 truncated 续播');
    assert.strictEqual(recoverCalls.length, 0);
    assert.ok(!cmds.some((c) => c.command === 'playEnded'), 'origin=listen 不应发 playEnded');

    // 2) 队列 / 手动试听（origin=queue）：正常发 playEnded（带 trial 标记）交给队列续播
    cmds.length = 0;
    preview.session = makeSession({ origin: 'queue' });
    preview.playing = true;
    preview._recoverTried = false;
    preview._onPlayerEnd({ natural: true, positionMs: 30000, playedMs: 30000 });
    const ended = cmds.filter((c) => c.command === 'playEnded');
    assert.strictEqual(ended.length, 1);
    assert.strictEqual(ended[0].trial, true);

    // 3) 0s 就结束（起播失败）不能被当成「片段播完」吞掉，仍走 _recoverStartFail 自愈
    cmds.length = 0;
    preview.session = makeSession();
    preview.playing = true;
    preview._recoverTried = false;
    preview._onPlayerEnd({ natural: true, positionMs: 0, playedMs: 0 });
    assert.strictEqual(recoverCalls.length, 1, '0s 结束应走起播失败自愈');
    assert.ok(!cmds.some((c) => c.command === 'playEnded'));

    // 4) 试听片段会话：seek 上限是片段时长（不是整曲时长）
    preview.session = makeSession();
    preview.positionMs = 0;
    preview.seek(120000, { from: 'web' });
    assert.strictEqual(preview.positionMs, 30000);
    preview.seek(12000, { from: 'web' });
    assert.strictEqual(preview.positionMs, 12000);
  } finally {
    preview.off('command', onCmd);
    preview._resumeAt = origResumeAt;
    preview._recoverStartFail = origRecover;
    preview.session = null;
  }
});
