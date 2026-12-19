'use strict';
/**
 * 核心单元测试（tests/unit/core.test.js）
 * 覆盖本次架构重构新增/修复的底层能力：TTLCache 代际、ops 注册表校验、
 * config 原子写与热路径缓存、errorlog 防抖原子写。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');

test('TTLCache.clear() 后在途 Promise 不再写回旧值（代际号）', async () => {
  const { TTLCache } = require(path.join(ROOT, 'lib/cache'));
  const c = new TTLCache({ max: 10, ttl: 60000 });
  let release;
  const p = c.get('k', () => new Promise((r) => { release = r; }));
  await new Promise((r) => setImmediate(r)); // 等 fn 在微任务里真正执行
  c.clear();
  release('old-value');
  const got = await p; // 旧请求本身仍拿到结果
  assert.strictEqual(got, 'old-value');
  assert.strictEqual(c.map.has('k'), false, 'clear 之后旧代际结果不应写回 map');
  assert.strictEqual(c.stats().size, 0);
  // 新请求正常写入
  await c.get('k2', async () => 'new');
  assert.strictEqual(c.map.get('k2').value, 'new');
});

test('ops 注册表：参数 schema 校验 / 统一结果 / runSync 拒绝异步操作', async () => {
  const { createRegistry } = require(path.join(ROOT, 'ops/registry'));
  const reg = createRegistry({ hello: 'world' });
  reg.define({
    name: 'demo.echo',
    params: { text: { type: 'string', required: true, nonEmpty: true }, n: { type: 'number', default: 2, min: 0 } },
    run(ctx, p) { return { ctx: ctx.hello, ...p }; },
  });
  reg.define({ name: 'demo.async', params: {}, async run() { return 1; } });

  const missing = await reg.run('demo.echo', {});
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(missing.code, 'EINVAL');
  const badType = await reg.run('demo.echo', { text: 'x', n: -1 });
  assert.strictEqual(badType.ok, false);
  assert.match(badType.error, /不能小于/);
  const ok = await reg.run('demo.echo', { text: ' hi ' });
  assert.deepStrictEqual(ok, { ok: true, data: { ctx: 'world', text: 'hi', n: 2 } });
  const unknown = await reg.run('nope', {});
  assert.strictEqual(unknown.code, 'OP_NOT_FOUND');
  const syncAsync = reg.runSync('demo.async', {});
  assert.strictEqual(syncAsync.ok, false);
  assert.strictEqual(syncAsync.code, 'EASYNC');
  assert.strictEqual(reg.list().length, 2);
});

test('config：save 原子写 + 立即读回新值 + 配置合法', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neteast-cfg-'));
  const script = `
    const config = require(${JSON.stringify(path.join(ROOT, 'lib/config.js'))});
    config.save({ concurrency: 4 }); // 首次落盘（还没有旧文件可备份）
    const r1 = config.save({ quality: 'lossless', cookie: 'MUSIC_U=abc' });
    if (r1.quality !== 'lossless') throw new Error('save 返回值未更新');
    if (config.load().quality !== 'lossless') throw new Error('load 未读到新值');
    const fs = require('fs');
    const raw = fs.readFileSync(config.CONFIG_PATH, 'utf8');
    const obj = JSON.parse(raw);
    if (obj.quality !== 'lossless') throw new Error('落盘内容不对');
    if (fs.existsSync(config.CONFIG_PATH + '.tmp')) throw new Error('残留 .tmp');
    if (!fs.existsSync(config.CONFIG_PATH + '.bak')) throw new Error('首次覆盖前应有 .bak 备份');
    // 再写一次：读取缓存立即反映，且文件仍合法
    config.save({ concurrency: 6 });
    if (config.load().concurrency !== 6) throw new Error('第二次 save 后 load 不对');
    console.log('CFG_OK');
  `;
  try {
    const r = spawnSync(process.execPath, ['-e', script], {
      cwd: ROOT, env: { ...process.env, NETEASE_APP_ROOT: tmp, NETEASE_CONFIG_NO_WATCH: '1' }, encoding: 'utf8', timeout: 15000,
    });
    assert.strictEqual(r.status, 0, `子进程失败：${r.stderr || r.stdout}`);
    assert.match(r.stdout, /CFG_OK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('errorlog：add 立即可读，防抖后原子落盘', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neteast-err-'));
  const script = `
    const errorlog = require(${JSON.stringify(path.join(ROOT, 'lib/errorlog.js'))});
    const path = require('path'); const fs = require('fs');
    errorlog.add({ id: 1, name: 'A', error: 'boom' });
    errorlog.add({ id: 2, name: 'B', error: 'bang' });
    if (errorlog.list().length !== 2) throw new Error('内存列表不对');
    const file = path.join(process.env.NETEASE_APP_ROOT, 'data', 'errorlog.json');
    // 防抖：刚 add 完不应立即同步写（除非 exit）；等 1s 后再看
    setTimeout(() => {
      try {
        const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (obj.items.length !== 2) throw new Error('落盘条目数不对');
        if (fs.existsSync(file + '.tmp')) throw new Error('残留 .tmp');
        errorlog.flush();
        console.log('ERR_OK');
      } catch (e) { console.error(e); process.exit(1); }
    }, 1100);
  `;
  try {
    const r = spawnSync(process.execPath, ['-e', script], {
      cwd: ROOT, env: { ...process.env, NETEASE_APP_ROOT: tmp }, encoding: 'utf8', timeout: 15000,
    });
    assert.strictEqual(r.status, 0, `子进程失败：${r.stderr || r.stdout}`);
    assert.match(r.stdout, /ERR_OK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('DownloadManager：reqId 透传到任务快照与事件（_emitTask）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neteast-dl-'));
  const script = `
    const { DownloadManager } = require(${JSON.stringify(path.join(ROOT, 'lib/downloader.js'))});
    const m = new DownloadManager();
    const seen = [];
    m.emitter.on('task-finished', (t) => { seen.push(t); });
    const id = m.createTask([], 't', '', { reqId: 'REQ-XYZ' });
    const t = m.get(id);
    if (t.reqId !== 'REQ-XYZ') throw new Error('任务快照缺少 reqId: ' + JSON.stringify(t.reqId));
    setTimeout(() => {
      if (!seen.length || seen[0].reqId !== 'REQ-XYZ') throw new Error('task-finished 事件缺少 reqId');
      if (typeof m._emitTask !== 'function') throw new Error('缺少 _emitTask');
      console.log('REQ_OK');
    }, 30);
  `;
  try {
    const r = spawnSync(process.execPath, ['-e', script], {
      cwd: ROOT, env: { ...process.env, NETEASE_APP_ROOT: tmp }, encoding: 'utf8', timeout: 15000,
    });
    assert.strictEqual(r.status, 0, `子进程失败：${r.stderr || r.stdout}`);
    assert.match(r.stdout, /REQ_OK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('logger：AsyncLocalStorage 链路上下文自动进入日志条目', () => {
  const logger = require(path.join(ROOT, 'lib/logger.js'));
  if (typeof logger.runWith !== 'function') throw new Error('logger.runWith 未导出');
  assert.deepStrictEqual(logger.currentContext(), {});
  const entry = logger.runWith({ reqId: 'R-42', songId: 'S-7', op: 'preview.play' }, () => {
    return logger.child('test').info('ctx-check');
  });
  // child().info() 返回 undefined；从缓冲里取最后一条核对字段
  const last = logger.recent({ limit: 1 })[0];
  assert.strictEqual(last.reqId, 'R-42');
  assert.strictEqual(last.songId, 'S-7');
  assert.strictEqual(last.op, 'preview.play');
  assert.match(last.msg, /ctx-check/);
  assert.deepStrictEqual(logger.currentContext(), {});
  const filtered = logger.recent({ reqId: 'R-42', limit: 10 });
  assert.ok(filtered.length >= 1 && filtered.every((e) => e.reqId === 'R-42'));
});

test('F7 TTML：逐词解析 + 增强 LRC 行内逐字 + 镜像回退', async () => {
  const ttml = require(path.join(ROOT, 'lib/ttml'));
  const ttmlDb = require(path.join(ROOT, 'lib/ttml-db'));
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:tickRate="1000">
<body><div><p begin="00:00:01.000" end="00:00:03.000"><span begin="00:00:01.000" end="00:00:01.500">你</span><span begin="00:00:01.500" end="00:00:03.000">好</span></p></div></body></tt>`;
  const parsed = ttml.parseTtml(xml);
  assert.strictEqual(parsed.lines.length, 1);
  assert.deepStrictEqual(parsed.lines[0].words.map((w) => w.word), ['你', '好']);
  assert.strictEqual(parsed.lines[0].words[1].startTime, 1500);
  assert.match(ttml.linesToLrc(parsed.lines), /^\[00:01\.00\]你好$/);

  const enhanced = ttml.parseEnhancedLrc('[00:12.34]<00:12.34>你<00:12.90>好');
  assert.strictEqual(enhanced.lines[0].words.length, 2);
  assert.strictEqual(enhanced.lines[0].words[0].startTime, 12340);

  const prevFetch = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async (url) => {
      calls++;
      if (calls < 3) throw new Error('mirror down');
      return { ok: true, text: async () => xml };
    };
    const r = await ttmlDb.fetchFor('12345', { timeoutMs: 400, mirrors: ['https://a/{id}', 'https://b/{id}', 'https://c/{id}'] });
    assert.ok(r && r.lines.length === 1);
    assert.strictEqual(calls, 3);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('F5 长尾平台搜索：Deezer / Audius 元数据归一化', async () => {
  const deezer = require(path.join(ROOT, 'lib/providers/search/deezer'));
  const audius = require(path.join(ROOT, 'lib/providers/search/audius'));
  const prevFetch = globalThis.fetch;
  const reply = (obj) => ({ status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(obj) });
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('api.deezer.com/search')) {
        return reply({ total: 1, data: [{ id: 42, title: 'Song', artist: { name: 'Artist' }, album: { id: 7, name: 'Album', cover_medium: 'https://img/c.jpg' }, duration: 123 }] });
      }
      if (u.includes('api.audius.co')) return reply({ data: ['https://audius.example'] });
      if (u.includes('/v1/tracks/search')) {
        return reply({ data: [{ id: 'trk1', title: 'Audius Song', user: { name: 'DJ' }, duration: 200, artwork: { '480x480': 'https://img/a.jpg' } }] });
      }
      throw new Error('unexpected url ' + u);
    };
    const dz = await deezer.search('song', { limit: 10 });
    assert.strictEqual(dz.items[0].id, 'deezer:42');
    assert.strictEqual(dz.items[0].name, 'Song');
    assert.strictEqual(dz.items[0].artistText, 'Artist');
    assert.strictEqual(dz.items[0].duration, 123000);
    assert.strictEqual(dz.items[0]._platform, 'deezer');
    assert.strictEqual(dz.items[0]._searchOnly, true);

    const au = await audius.search('song', { limit: 10 });
    assert.strictEqual(au.items[0].id, 'audius:trk1');
    assert.strictEqual(au.items[0].artistText, 'DJ');
    assert.strictEqual(au.items[0].duration, 200000);
    assert.strictEqual(au.items[0]._platform, 'audius');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('F2 任务快照持久化：重启标 interrupted，resume 只跑未处理的歌', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neteast-tasks-'));
  const script = `
    const path = require('path');
    const store = require(${JSON.stringify(path.join(ROOT, 'lib/task-store.js'))});
    const { DownloadManager, serializeTask } = require(${JSON.stringify(path.join(ROOT, 'lib/downloader.js'))});
    const net = require(${JSON.stringify(path.join(ROOT, 'lib/net.js'))});
    const fs = require('fs');
    // 1) .part 只有「同 URL + 同 ETag + 同体积 + 单流残件」才续
    const dest = path.join(process.env.NETEASE_APP_ROOT, 'a.mp3');
    fs.writeFileSync(dest + '.part', Buffer.alloc(300));
    fs.writeFileSync(dest + '.part.json', JSON.stringify({ url: 'https://x.test/a.mp3', etag: 'E1', size: 1000, mode: 'single' }));
    const info = { size: 1000, ranges: true, etag: 'E1' };
    if (net.resumableOffset(dest, 'https://x.test/a.mp3', info, { url: 'https://x.test/a.mp3', etag: 'E1', size: 1000, mode: 'single' }) !== 300) throw new Error('resume offset 不对');
    if (net.resumableOffset(dest, 'https://x.test/a.mp3', { ...info, etag: 'E2' }, { url: 'https://x.test/a.mp3', etag: 'E1', size: 1000, mode: 'single' }) !== 0) throw new Error('ETag 变了还应从头下');
    // 2) 任务落盘 → 重启标记 interrupted → resume 只留未处理的歌
    const m = new DownloadManager();
    m._run = async () => {}; // 不真的下载
    const songs = [{ id: 1, name: 'A' }, { id: 2, name: 'B' }];
    const id = m.createTask(songs, 't', '', {});
    const t = m.tasks.get(id);
    t.processedIds.push('1'); t.done = 1; t.status = 'interrupted';
    store.save(serializeTask(t));
    const m2 = new DownloadManager();
    const restored = m2.get(id);
    if (!restored || restored.status !== 'interrupted') throw new Error('重启未标记 interrupted: ' + JSON.stringify(restored && restored.status));
    if (!restored.resumable) throw new Error('restored task 不可续');
    m2._run = async () => {}; // 不真的下载
    if (!m2.resume(id)) throw new Error('resume 失败');
    const after = m2.get(id);
    const afterSongs = m2.tasks.get(id).songs;
    if (after.status !== 'running' || afterSongs.length !== 1 || String(afterSongs[0].id) !== '2') throw new Error('resume 队列不对: ' + JSON.stringify(afterSongs));
    console.log('TASK_OK');
  `;
  try {
    const r = spawnSync(process.execPath, ['-e', script], {
      cwd: ROOT, env: { ...process.env, NETEASE_APP_ROOT: tmp, NETEASE_CONFIG_NO_WATCH: '1' }, encoding: 'utf8', timeout: 15000,
    });
    assert.strictEqual(r.status, 0, `子进程失败：${r.stderr || r.stdout}`);
    assert.match(r.stdout, /TASK_OK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('汽水扫码登录：二维码解析、轮询带 Cookie、账号校验（mock fetch）', async () => {
  const q = require(path.join(ROOT, 'lib/qishui'));
  const oldFetch = global.fetch;
  const calls = [];
  try {
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body || '' });
      if (u.includes('/passport/web/get_qrcode/')) {
        return {
          ok: true, status: 200,
          headers: { getSetCookie: () => ['passport_csrf_token=abc; Path=/'] },
          json: async () => ({ data: { token: 'tk-1', qrcode: 'data:image/png;base64,AAA', copywriting: JSON.stringify({ desc: '请使用「抖音 APP」扫码验证' }), expire_time: 1797639999 } }),
        };
      }
      if (u.includes('/passport/web/check_qrconnect/')) {
        return {
          ok: true, status: 200,
          headers: { getSetCookie: () => [] },
          json: async () => ({ data: { status: 'scanned', error_code: 0 } }),
        };
      }
      if (u.includes('/luna/pc/me')) {
        return {
          ok: true, status: 200,
          headers: { getSetCookie: () => [] },
          text: async () => JSON.stringify({ status_code: 1000016, status_info: { status_msg: '登录状态已失效' } }),
        };
      }
      throw new Error(`unexpected fetch ${u}`);
    };
    const qr = await q.authQrcode();
    assert.strictEqual(qr.token, 'tk-1');
    assert.ok(qr.qrcode.startsWith('data:image/png'));
    assert.ok(qr.copywriting.includes('抖音'));
    assert.strictEqual(qr.scanApp, 'douyin');

    const chk = await q.authCheck('tk-1');
    assert.strictEqual(chk.status, 'scanned');
    const pollCall = calls.find((c) => c.url.includes('check_qrconnect'));
    assert.ok(pollCall.headers.cookie.includes('passport_csrf_token=abc'), '轮询必须带生成二维码时的 Cookie');
    assert.ok(pollCall.body.includes('token=tk-1'));
    assert.strictEqual(pollCall.method, 'POST');

    await assert.rejects(q.fetchMe('sessionid=bad'), (e) => e.code === 'QISHUI_AUTH');
  } finally {
    global.fetch = oldFetch;
  }
});

test('汽水直链解析：video_model 档位选择、试听片段识别与下载器直连路由', async () => {
  const q = require(path.join(ROOT, 'lib/qishui'));
  const vm = {
    status: 10, video_duration: 172.92, url_expire: 9999999999,
    video_list: [
      { main_url: 'https://v5-ex-luna.douyinvod.com/a?mime_type=audio_mp4', backup_url: 'https://b.local/x', video_meta: { quality: 'medium', bitrate: 65000, size: 1400000, vtype: 'm4a', codec_type: 'aac' } },
      { main_url: 'https://v5-ex-luna.douyinvod.com/b?mime_type=audio_mp4', video_meta: { quality: 'highest', bitrate: 257000, size: 5566000, vtype: 'm4a', codec_type: 'aac' } },
      { main_url: 'https://v5-ex-luna.douyinvod.com/c?mime_type=audio_mp4', video_meta: { quality: 'higher', bitrate: 129000, size: 2790000, vtype: 'm4a', codec_type: 'aac' } },
    ],
  };
  const parsed = q.parseVideoModel(JSON.stringify(vm));
  assert.strictEqual(parsed.list.length, 3);
  assert.strictEqual(parsed.list[0].backups.length, 1, 'backup_url 应被收进备份列表');
  assert.strictEqual(q.pickAudioVariant(parsed.list, 'standard').quality, 'medium');
  assert.strictEqual(q.pickAudioVariant(parsed.list, 'exhigh').quality, 'highest');
  assert.strictEqual(q.pickAudioVariant(parsed.list, 'lossless').quality, 'highest', '没有无损档时退到最高档');

  const oldFetch = global.fetch;
  const withSeo = (trackPatch, vmPatch) => async () => ({
    ok: true, status: 200,
    json: async () => ({
      seo_track: { track: { id: '1', name: 'T', duration: 172920, ...(trackPatch || {}) } },
      track_player: { video_model: JSON.stringify({ ...vm, ...(vmPatch || {}) }) },
    }),
  });
  try {
    global.fetch = withSeo({}, {});
    const r = await q.resolveAudio('1', { quality: 'exhigh' });
    assert.strictEqual(r.quality, 'highest');
    assert.ok(r.url.includes('douyinvod'));
    assert.ok(r.headers.Referer.includes('music.douyin.com'));
    assert.ok(r.durationMs >= 172000);

    global.fetch = withSeo({ duration: 313162 }, { video_duration: 60.001 });
    await assert.rejects(q.resolveAudio('2', { quality: 'exhigh' }), (e) => e.code === 'QISHUI_PREVIEW');
  } finally {
    global.fetch = oldFetch;
  }

  // 下载器路由：汽水歌只走汽水直链，失败不回落换源
  const { resolveUrl } = require(path.join(ROOT, 'lib/downloader'));
  const oldResolve = q.resolveAudio;
  try {
    q.resolveAudio = async () => ({
      url: 'https://v5-ex-luna.douyinvod.com/x?mime_type=audio_mp4',
      quality: 'highest', headers: { Referer: 'https://music.douyin.com/' }, durationMs: 172920,
    });
    const r = await resolveUrl({ id: '7000000000000000001', name: 'T', _platform: 'qishui', duration: 172920 }, '', 'exhigh');
    assert.strictEqual(r.source, 'qishui');
    assert.ok(r.url.includes('douyinvod'));

    q.resolveAudio = async () => { const e = new Error('汽水音乐仅返回试听片段'); e.code = 'QISHUI_PREVIEW'; throw e; };
    await assert.rejects(
      resolveUrl({ id: '7000000000000000002', name: 'T2', _platform: 'qishui', duration: 313162 }, '', 'exhigh'),
      /汽水音乐无可用音频：汽水音乐仅返回试听片段/
    );
  } finally {
    q.resolveAudio = oldResolve;
  }
});

test('F8 多源歌词聚合：择优规则（逐字 > 翻译 > 行数 > 同平台）与翻译合并', () => {
  const src = require(path.join(ROOT, 'lib/lyrics-sources'));
  const song = { id: '1', name: 'Song', artistText: 'Singer', _platform: 'netease' };
  const best = src.pickBest([
    { lrc: '[00:01.00]a\n[00:02.00]b', source: 'lrclib' },
    { lrc: '[00:01.00]a\n[00:02.00]b', source: 'netease', wordByWord: true },
    { lrc: '[00:01.00]only one line', source: 'qishui', translation: '翻译', roman: 'roma' },
  ], song);
  assert.strictEqual(best.source, 'netease', '逐字 + 同平台应胜出');
  const onlyOne = src.pickBest([
    { lrc: '[00:01.00]a', source: 'lrclib' },
    { lrc: '[00:01.00]b', source: 'qishui', translation: '译', roman: 'ro' },
  ], song);
  assert.strictEqual(onlyOne.source, 'qishui', '翻译 + 音译加权应高于单纯一行');

  const merged = src.mergeTranslation('[00:01.00]hello\n[00:02.00]world', '[00:01.00]你好\n[00:02.00]世界');
  assert.ok(merged.includes('[00:01.00]hello / 你好'));
  assert.ok(merged.includes('[00:02.00]world / 世界'));
  assert.strictEqual(src.mergeTranslation('', '[00:01.00]x'), '');
});

test('F8 批量补词：只处理缺词曲目，写 .lrc 并登记 lrcRel', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ncm-lyrics-'));
  fs.writeFileSync(path.join(tmp, 'a.mp3'), 'x');
  fs.writeFileSync(path.join(tmp, 'b.mp3'), 'x');
  fs.writeFileSync(path.join(tmp, 'b.lrc'), '[00:01.00]existing');

  const items = [
    { id: '1', name: 'A', artist: 'Singer', album: 'Album', rel: 'a.mp3', lrcRel: '' },
    { id: '2', name: 'B', artist: 'Singer', album: 'Album', rel: 'b.mp3', lrcRel: 'b.lrc' },
  ];
  const upserts = [];
  const store = {
    list: () => items.map((it) => ({ ...it })),
    absOf: (rel) => (rel ? path.join(tmp, rel) : ''),
    upsert: (rec) => upserts.push(rec),
  };
  const config = { load: () => ({ downloadDir: tmp, embedLyrics: false, mergeTranslation: true, lyrics: { batchConcurrency: 2 } }) };
  const downloader = { buildLrcFile: (info, body) => `[ti:${info.name}]\n${body}`, rewriteLyricTag: async () => true };
  const lyricsSources = {
    fetchBest: async (song) => (String(song.id) === '1' ? { lrc: '[00:01.00]hello', source: 'lrclib' } : null),
  };
  const { createManager } = require(path.join(ROOT, 'lib/lyrics-batch'));
  const mgr = createManager({ store, config, downloader, lyricsSources });
  const job0 = mgr.start({ mode: 'missing' });
  assert.strictEqual(job0.total, 1, '已有 .lrc 的曲目不应进入补词队列');

  let job = job0;
  for (let i = 0; i < 100 && job.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 20));
    job = mgr.status(job0.id);
  }
  assert.strictEqual(job.status, 'finished');
  assert.strictEqual(job.ok, 1);
  assert.strictEqual(job.failed, 0);
  assert.ok(fs.readFileSync(path.join(tmp, 'a.lrc'), 'utf8').includes('hello'));
  assert.strictEqual(upserts.length, 1);
  assert.strictEqual(upserts[0].lrcRel, 'a.lrc');
  assert.strictEqual(upserts[0].lyricSource, 'lrclib');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('F1 TokenBucket：按字节扣配额、0=不限速、取消可打断等待', async () => {
  const { TokenBucket } = require(path.join(ROOT, 'lib/rate-limit'));
  const b = new TokenBucket(1024); // 1024 kbps = 131072 B/s
  await b.take(4096);
  // 初始令牌为 0：take 必须等配额补足再扣，完成后余量应远小于一次 4096 字节的补充量
  assert.ok(b.tokens < 4096, `令牌未被扣减：${b.tokens}`);
  b.setRate(0);
  const t0 = Date.now();
  await b.take(10 * 1024 * 1024);
  assert.ok(Date.now() - t0 < 100, '关闭限速后不应再等待');

  const slow = new TokenBucket(1); // 1 kbps = 128 B/s
  const ac = new AbortController();
  const p = slow.take(1024, ac.signal);
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(p, /已取消/);
});

test('summarizeTaskTiming：换源尝试按源聚合且按平均耗时降序', () => {
  const { summarizeTaskTiming } = require(path.join(ROOT, 'lib/downloader.js'));
  const t = {
    results: [
      { timing: { resolveMs: 100, lyricFetchMs: 40, lyricWaitMs: 10, resolveAttempts: [
        { label: 'source:a', ms: 80, ok: true }, { label: 'source:b', ms: 300, ok: false, error: 'timeout' },
      ] } },
      { timing: { resolveMs: 200, lyricFetchMs: 60, lyricWaitMs: 20, resolveAttempts: [
        { label: 'source:a', ms: 120, ok: false },
      ] } },
    ],
  };
  const s = summarizeTaskTiming(t);
  assert.strictEqual(s.count, 2);
  assert.strictEqual(s.avg.resolveMs, 150);
  assert.strictEqual(s.avg.lyricFetchMs, 50);
  assert.strictEqual(s.avg.lyricWaitMs, 15);
  assert.deepStrictEqual(s.attempts.map((a) => a.label), ['source:b', 'source:a']);
  assert.strictEqual(s.attempts[1].ok, 1);
  assert.strictEqual(s.attempts[1].count, 2);
});

test('程序化入口导出 listenTogether 实例：CLI / 脚本可订阅房间聊天等事件', () => {
  const api = require(path.join(ROOT, 'index.js'));
  assert.ok(api.listenTogether, 'index.js 应导出 listenTogether');
  assert.strictEqual(typeof api.listenTogether.on, 'function');
  assert.strictEqual(typeof api.listenTogether.emit, 'function');
  const seen = [];
  const onChat = (m) => { if (m && m.kind === 'text') seen.push(m.text); };
  api.listenTogether.on('chat', onChat);
  try {
    // 与 CLI 的订阅方式一致：发一条对方消息应被进程内订阅者收到（WebUI 走 SSE chat 事件）
    api.listenTogether.emit('chat', { kind: 'text', sendUid: '888', nickname: '对方', text: '实时消息', own: false });
    assert.deepStrictEqual(seen, ['实时消息']);
  } finally {
    api.listenTogether.off('chat', onChat);
  }
});

// ---------- AMLL：纯音乐 / 没有歌词不显示歌词，直接显示封面大图 ----------

test('amll.isInstrumentalText：识别纯音乐占位词（简繁 / 括号 / 空白），不误伤真歌词', () => {
  const amll = require(path.join(ROOT, 'lib/amll.js'));
  const yes = [
    '纯音乐，请欣赏', '纯音乐,请欣赏', '纯音乐 请欣赏', '纯音乐请您欣赏', '纯音乐',
    '此歌曲为没有填词的纯音乐，请您欣赏', '该歌曲为纯音乐，请欣赏', '此歌曲为纯音乐，请欣赏',
    '（纯音乐，请欣赏）', '純音樂，請欣賞', '此歌曲為沒有填詞的純音樂，請您欣賞',
    '暂无歌词', '没有歌词', 'Instrumental', 'Instrumental Music', '  ',
  ];
  for (const t of yes) assert.strictEqual(amll.isInstrumentalText(t), true, `应识别为纯音乐占位：${t}`);
  const no = ['Sun', '纯音乐也可以很好听', 'Write my song', '请欣赏这首歌', '純音樂般的夜晚', '暂无'];
  for (const t of no) assert.strictEqual(amll.isInstrumentalText(t), false, `不应误判：${t}`);
});

test('amll.isInstrumentalLines：空数组 / 全是占位词 → 纯音乐；夹了真歌词就不算', () => {
  const amll = require(path.join(ROOT, 'lib/amll.js'));
  assert.strictEqual(amll.isInstrumentalLines([]), true);
  assert.strictEqual(amll.isInstrumentalLines(null), true);
  assert.strictEqual(amll.isInstrumentalLines(amll.lrcToStructured('[00:05.00]纯音乐，请欣赏')), true);
  assert.strictEqual(amll.isInstrumentalLines(amll.lrcToStructured('[00:00.00]纯音乐，请欣赏\n[00:05.00]纯音乐，请您欣赏')), true);
  assert.strictEqual(amll.isInstrumentalLines(amll.lrcToStructured('[00:01.00]Hello world\n[00:05.00]纯音乐，请欣赏')), false);
  assert.strictEqual(amll.isInstrumentalLines(amll.lrcToStructured('[00:01.00]Hello world')), false);
});

test('amll.setLyric：占位词推给 AMLL 前变成空行（AMLL 据此隐藏歌词视图）；真歌词原样推', () => {
  const amll = require(path.join(ROOT, 'lib/amll.js'));
  const sent = [];
  const origSend = amll._send;
  amll._send = (obj) => { sent.push(obj); return true; };
  try {
    amll.lastSent = {};
    amll.setLyric('[00:05.00]纯音乐，请欣赏');
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].type, 'state');
    assert.strictEqual(sent[0].value.update, 'setLyric');
    assert.deepStrictEqual(sent[0].value.lines, []);

    // 同一首重复推不重复发
    amll.setLyric('[00:05.00]纯音乐，请欣赏');
    assert.strictEqual(sent.length, 1);

    // 切到有歌词的歌：正常推 2 行
    amll.setLyric('[00:01.00]第一句\n[00:02.00]第二句');
    assert.strictEqual(sent.length, 2);
    assert.strictEqual(sent[1].value.lines.length, 2);
    assert.strictEqual(sent[1].value.lines[0].words[0].word, '第一句');

    // 再切回纯音乐：空行重新推出去
    amll.resetTrackCache();
    amll.setLyric('[00:05.00]此歌曲为没有填词的纯音乐，请您欣赏');
    assert.strictEqual(sent.length, 3);
    assert.deepStrictEqual(sent[2].value.lines, []);
  } finally {
    amll._send = origSend;
    amll.lastSent = {};
  }
});

test('amll.setLyricStructured / setWordLyric：逐词行里的纯音乐占位词同样变空行', () => {
  const amll = require(path.join(ROOT, 'lib/amll.js'));
  const sent = [];
  const origSend = amll._send;
  amll._send = (obj) => { sent.push(obj); return true; };
  try {
    amll.lastSent = {};
    amll.setLyricStructured([{ startTime: 5000, endTime: 9000, words: [{ startTime: 5000, endTime: 9000, word: '纯音乐，请欣赏' }] }]);
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(sent[0].value.lines, []);

    // 空歌词与刚推的占位空歌词去重，不重复发
    amll.setWordLyric(null);
    assert.strictEqual(sent.length, 1);

    amll.resetTrackCache();
    amll.setWordLyric({ lrc: '[00:05.00]纯音乐，请欣赏' });
    assert.strictEqual(sent.length, 2);
    assert.deepStrictEqual(sent[sent.length - 1].value.lines, []);
  } finally {
    amll._send = origSend;
    amll.lastSent = {};
  }
});

test('AMLL 动态封面插件：可被宿主 AsyncFunction 加载，含纯音乐守卫（hideLyricViewAtom）与开关', () => {
  const file = path.join(ROOT, 'amll extension', 'amll-dynamic-cover.js');
  const code = fs.readFileSync(file, 'utf8');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  assert.doesNotThrow(() => new AsyncFunction('extensionContext', code), '插件语法应能被 AMLL 的 AsyncFunction 加载');
  assert.match(code, /function InstrumentalLyricGuard/);
  assert.match(code, /h\(InstrumentalLyricGuard\)/);
  assert.match(code, /musicLyricLinesAtom/);
  assert.match(code, /hideLyricViewAtom/);
  assert.match(code, /instrumentalCover: true/);
});
