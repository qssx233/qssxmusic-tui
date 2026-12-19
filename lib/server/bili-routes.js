'use strict';
/**
 * B 站音乐 HTTP 路由（lib/server/bili-routes.js）
 *
 * 覆盖 /api/bili/*：扫码登录、多账号切换、收藏夹、搜索/解析/下载任务、
 * 音乐库读取与删除、元数据匹配/封面代理/批量修改、B 站下载进度 SSE。
 * 从 server.js 拆出，依赖由 registerBiliRoutes(app, ctx) 注入（app/wrap/config/bili*）。
 */
const fs = require('fs');
const path = require('path');

/** @param {import('express').Express} app @param {object} ctx */
function registerBiliRoutes(app, ctx = {}) {
  const { wrap, config, bili, biliAccounts, biliMeta, biliLibrary, biliManager } = ctx;

  // ==================== B 站音乐 ====================
  // 扫码登录 / 多账号 / 收藏夹 / 音频下载 / 元数据匹配与批量修改

  // ---------- B 站登录状态 ----------
  app.get('/api/bili/login-status', wrap(async (req, res) => {
    const cfg = config.load();
    const list = biliAccounts.publicList();
    if (!cfg.bilibili.cookie) {
      return res.json({ ok: true, loggedIn: false, ...list });
    }
    const info = await bili.userInfo();
    if (info.loggedIn) biliAccounts.syncCurrent(info);
    res.json({ ok: true, ...info, ...biliAccounts.publicList() });
  }));

  // ---------- B 站扫码登录 ----------
  app.post('/api/bili/qr/generate', wrap(async (req, res) => {
    const qr = await bili.qrGenerate();
    res.json({ ok: true, ...qr });
  }));

  app.post('/api/bili/qr/check', wrap(async (req, res) => {
    const key = req.body && (req.body.qrcodeKey || req.body.qrcode_key);
    if (!key) return res.json({ ok: false, error: '缺少 qrcodeKey' });
    const r = await bili.qrPoll(key);
    if (r.status === 'success' && r.cookie) {
      config.save({ bilibili: { cookie: r.cookie } });
      const info = await bili.userInfo();
      if (info.loggedIn) {
        biliAccounts.upsert({
          mid: info.mid, name: info.uname, face: info.face, vip: info.vip, level: info.level, cookie: r.cookie,
        });
        biliAccounts.setActive(info.mid);
        r.account = { mid: info.mid, name: info.uname, face: info.face };
      }
      r.accounts = biliAccounts.publicList();
    }
    res.json({ ok: true, ...r });
  }));

  // ---------- B 站多账号 ----------
  app.get('/api/bili/accounts', wrap(async (req, res) => {
    const info = await bili.userInfo();
    if (info.loggedIn) biliAccounts.syncCurrent(info);
    res.json({ ok: true, ...biliAccounts.publicList(), current: info.loggedIn ? info : null });
  }));

  app.post('/api/bili/accounts/switch', wrap(async (req, res) => {
    const mid = req.body && req.body.mid;
    if (!mid) return res.json({ ok: false, error: '缺少 mid' });
    const r = biliAccounts.setActive(mid);
    if (!r.ok) return res.json(r);
    const info = await bili.userInfo();
    if (!info.loggedIn) return res.json({ ok: false, error: `切换失败：${info.error || 'cookie 已失效，请重新扫码'}` });
    res.json({ ok: true, account: { mid: info.mid, name: info.uname, face: info.face } });
  }));

  app.post('/api/bili/accounts/logout', (req, res) => {
    biliAccounts.logout();
    res.json({ ok: true });
  });

  app.delete('/api/bili/accounts/:mid', wrap(async (req, res) => {
    res.json(biliAccounts.remove(req.params.mid));
  }));

  // 手动粘贴 cookie（浏览器里复制整段即可）
  app.post('/api/bili/accounts/cookie', wrap(async (req, res) => {
    const cookie = String((req.body && req.body.cookie) || '').trim();
    if (!cookie) return res.json({ ok: false, error: 'cookie 不能为空' });
    config.save({ bilibili: { cookie: config.normalizeCookie(cookie) } });
    const info = await bili.userInfo();
    if (!info.loggedIn) return res.json({ ok: false, error: `cookie 无效：${info.error || '未登录'}` });
    biliAccounts.upsert({ mid: info.mid, name: info.uname, face: info.face, vip: info.vip, level: info.level, cookie: config.load().bilibili.cookie });
    biliAccounts.setActive(info.mid);
    res.json({ ok: true, account: { mid: info.mid, name: info.uname, face: info.face } });
  }));

  // ---------- B 站收藏夹 ----------
  app.get('/api/bili/favorites', wrap(async (req, res) => {
    const info = await bili.userInfo();
    if (!info.loggedIn) return res.json({ ok: false, error: '请先扫码登录 B 站账号' });
    biliAccounts.syncCurrent(info);
    const folders = await bili.favFolders(info.mid);
    res.json({ ok: true, folders, user: { mid: info.mid, uname: info.uname, face: info.face } });
  }));

  app.get('/api/bili/favorites/:mediaId', wrap(async (req, res) => {
    const pn = Number(req.query.pn) || 1;
    const ps = Math.min(40, Number(req.query.ps) || 20);
    const data = await bili.favList(req.params.mediaId, pn, ps);
    res.json({ ok: true, ...data, pn, ps });
  }));

  // ---------- B 站链接 / 搜索 ----------
  app.post('/api/bili/parse', wrap(async (req, res) => {
    const text = String((req.body && (req.body.url || req.body.text)) || '').trim();
    const { bvid } = await bili.parseVideoInput(text);
    const info = await bili.videoInfo(bvid);
    res.json({ ok: true, video: info });
  }));

  app.get('/api/bili/search', wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ ok: false, error: '请输入关键词' });
    const items = await bili.searchVideos(q, Number(req.query.page) || 1);
    res.json({ ok: true, items, keyword: q });
  }));

  // ---------- 下载 ----------
  app.post('/api/bili/download', wrap(async (req, res) => {
    const body = req.body || {};
    const raw = Array.isArray(body.items) ? body.items : [];
    const items = raw
      .map((it) => (typeof it === 'string' ? { bvid: it } : it))
      .filter((it) => it && it.bvid)
      .map((it) => ({
        bvid: it.bvid,
        cid: it.cid || 0,
        title: it.title || '',
        cover: it.cover || '',
        duration: it.duration || 0,
        upper: it.upper || '',
        favName: it.favName || body.favName || '',
      }));
    if (!items.length) return res.json({ ok: false, error: '没有要下载的视频' });
    const taskId = biliManager.createTask(items, {
      label: body.label || (items.length > 1 ? `B 站批量下载（${items.length}）` : 'B 站下载'),
      force: !!body.force,
      concurrency: body.concurrency,
      metaById: body.metaById || {},
      skipDownloaded: body.skipDownloaded,
      folderByFav: body.folderByFav,
    });
    res.json({ ok: true, taskId, total: items.length });
  }));

  app.get('/api/bili/tasks', (req, res) => res.json({ ok: true, tasks: biliManager.list() }));
  app.get('/api/bili/task/:id', (req, res) => {
    const t = biliManager.get(req.params.id);
    res.json({ ok: !!t, task: t });
  });
  app.post('/api/bili/task/:id/cancel', (req, res) => {
    res.json({ ok: true, cancelled: biliManager.cancel(req.params.id) });
  });

  // ---------- 下载库 / 元数据 ----------
  app.get('/api/bili/library', (req, res) => {
    const items = biliLibrary.publicList();
    res.json({ ok: true, items, stats: biliLibrary.stats(items), root: biliLibrary.rootDir(), config: config.load().bilibili });
  });

  app.get('/api/bili/library/:id/tags', wrap(async (req, res) => {
    const rec = biliLibrary.find(req.params.id);
    if (!rec) return res.json({ ok: false, error: '记录不存在' });
    const abs = biliLibrary.absOf(rec.fileRel);
    const tags = await biliMeta.readTags(abs);
    res.json({ ok: true, tags, record: rec });
  }));

  app.delete('/api/bili/library/:id', (req, res) => {
    const rec = biliLibrary.find(req.params.id);
    if (!rec) return res.json({ ok: false, error: '记录不存在' });
    const root = biliLibrary.rootDir();
    const abs = biliLibrary.absOf(rec.fileRel);
    let removedFile = false;
    if (abs && fs.existsSync(abs)) {
      try { fs.unlinkSync(abs); removedFile = true; } catch (e) { /* ignore */ }
    }
    const lrc = abs ? abs.replace(/\.mp3$/i, '.lrc') : '';
    if (lrc && fs.existsSync(lrc)) { try { fs.unlinkSync(lrc); } catch (e) { /* ignore */ } }
    biliLibrary.remove(rec.id);
    res.json({ ok: true, removedFile, root });
  });

  /** 搜索候选（指定「用哪首歌的元数据」） */
  app.get('/api/bili/meta/search', wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const bvid = String(req.query.bvid || '').trim();
    const rec = bvid ? biliLibrary.find(bvid) : null;
    let ctx;
    if (q) {
      // 用户主动搜歌：按搜索词本身打分，不再受 B 站标题影响
      ctx = biliMeta.parseTitle(q, '');
    } else if (rec) {
      ctx = biliMeta.parseTitle(rec.title, rec.upper);
      ctx.durationSec = rec.duration || 0;
    } else {
      return res.json({ ok: false, error: '请提供搜索词或 bvid' });
    }
    const { keyword, candidates } = await biliMeta.searchCandidates(ctx, 20);
    res.json({
      ok: true,
      keyword,
      parsed: { cleaned: ctx.cleaned, guessTitle: ctx.guessTitle, guessArtist: ctx.guessArtist },
      candidates,
    });
  }));

  /** 预览某首歌将写入的完整元数据（含歌词前几行） */
  app.get('/api/bili/meta/preview', wrap(async (req, res) => {
    const songId = req.query.songId;
    if (!songId) return res.json({ ok: false, error: '缺少 songId' });
    const meta = await biliMeta.buildMeta(songId, { mergeTranslation: config.load().mergeTranslation !== false });
    const lines = String(meta.lyric || '').split('\n').filter(Boolean);
    res.json({
      ok: true,
      meta: {
        songId: meta.songId, name: meta.name, artist: meta.artist, album: meta.album,
        albumArtist: meta.albumArtist, year: meta.year, track: meta.track, disc: meta.disc,
        genre: meta.genre, cover: meta.cover, lyricist: meta.lyricist, composer: meta.composer,
        duration: meta.duration, hasLyric: !!meta.lyric, lyricLines: lines.length,
        lyricPreview: lines.slice(0, 8).join('\n'),
      },
    });
  }));

  /** 图片代理：绕开 B 站封面防盗链（Referer 校验）与 http 混合内容限制。
   *  对 *.hdslb.com / *.bilibili.com 的图带上 B 站 Referer，其余图直接透传。
   *  仅允许 http/https，且限制 Content-Type 为图片，避免被当开放代理滥用。 */
  app.get('/api/bili/img-proxy', (req, res) => {
    let url = String(req.query.url || '');
    if (!/^https?:\/\//i.test(url)) return res.status(400).json({ ok: false, error: '无效的图片地址' });
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const isBili = host === 'bilibili.com' || host.endsWith('.bilibili.com') || host.endsWith('.hdslb.com');
    const lib = u.protocol === 'https:' ? https : http;
    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const headers = { 'User-Agent': UA };
    if (isBili) headers.Referer = 'https://www.bilibili.com/';
    const upstream = lib.get(url, { headers, timeout: 15000 }, (r) => {
      // 跟随一次重定向
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        r.resume();
        const next = new URL(r.headers.location, url).href;
        res.redirect(307, `/api/bili/img-proxy?url=${encodeURIComponent(next)}`);
        return;
      }
      if (r.statusCode !== 200) { r.resume(); return res.status(502).end(); }
      const ct = String(r.headers['content-type'] || '');
      if (!ct.startsWith('image/')) { r.resume(); return res.status(415).end(); }
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      if (r.headers['content-length']) res.setHeader('Content-Length', r.headers['content-length']);
      r.pipe(res);
    });
    upstream.on('error', () => { try { res.status(502).end(); } catch (e) { /* ignore */ } });
    upstream.setTimeout(15000, () => { upstream.destroy(); try { res.status(504).end(); } catch (e) { /* ignore */ } });
  });

  /** 读取一首歌可用的封面来源（网易云封面 + B 站视频封面 + 当前是否已有内嵌封面） */
  app.get('/api/bili/meta/cover', wrap(async (req, res) => {
    const id = String(req.query.id || '');
    const rec = biliLibrary.find(id);
    if (!rec) return res.json({ ok: false, error: '记录不存在' });
    const m = rec.meta || {};
    const abs = biliLibrary.absOf(rec.fileRel);
    const sources = [];
    if (m.videoCover) sources.push({ key: 'video', label: 'B 站视频封面', url: m.videoCover });
    // 仅当封面来自网易云（有 songId / source=netease）时，才把它当作独立来源；
    // 否则 m.cover 可能本身就是 B 站视频封面，避免与 video 来源重复
    const isNeteaseCover = m.source === 'netease' || !!m.songId;
    if (m.cover && isNeteaseCover && m.cover !== m.videoCover) sources.push({ key: 'netease', label: '网易云封面', url: m.cover });
    // 没有视频封面但记录里有原始 title，可现场去 B 站取最新封面
    if (!m.videoCover) {
      try {
        const info = await bili.videoInfo(rec.bvid || id);
        if (info && info.cover) sources.unshift({ key: 'video', label: 'B 站视频封面', url: info.cover });
      } catch (e) { /* ignore */ }
    }
    if (!sources.length) return res.json({ ok: true, id, sources: [], file: '', hasCover: false });
    res.json({ ok: true, id, sources, file: rec.fileRel || '', hasCover: true });
  }));

  /** 重写封面：可选「来源 + 1:1 裁剪」，也接受前端 canvas 裁剪后的 dataURL */
  app.post('/api/bili/meta/cover', wrap(async (req, res) => {
    const id = String((req.body && req.body.id) || '');
    const rec = biliLibrary.find(id);
    if (!rec) return res.json({ ok: false, error: '记录不存在' });
    const abs = biliLibrary.absOf(rec.fileRel);
    if (!abs || !fs.existsSync(abs)) return res.json({ ok: false, error: '音频文件不存在' });

    const coverUrl = (req.body && req.body.coverUrl) || '';
    const coverDataUrl = (req.body && req.body.coverDataUrl) || '';
    const crop = (req.body && req.body.crop) || null;
    if (!coverUrl && !coverDataUrl) return res.json({ ok: false, error: '缺少封面来源' });

    try {
      await biliMeta.writeCover(abs, { coverUrl, coverDataUrl, crop });
      const size = (() => { try { return fs.statSync(abs).size; } catch (e) { return rec.size; } })();
      const root = biliLibrary.rootDir();
      const relOf = (p) => (p ? path.relative(root, p).split(path.sep).join('/') : '');
      biliLibrary.upsert({
        ...rec,
        size,
        fileRel: relOf(abs) || rec.fileRel,
        meta: { ...(rec.meta || {}), coverEdited: true, pickedBy: (rec.meta && rec.meta.pickedBy) || 'manual' },
      });
      res.json({ ok: true, id, size });
    } catch (e) {
      res.json({ ok: false, error: e.message || '封面写入失败' });
    }
  }));

  /** 指定元数据：把选中歌曲的元数据写入 B 站文件（可批量） */
  app.post('/api/bili/meta/apply', wrap(async (req, res) => {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
    if (!items.length) return res.json({ ok: false, error: '没有要处理的歌曲' });
    const cfg = config.load();
    const results = [];
    for (const it of items) {
      const rec = biliLibrary.find(it.id);
      if (!rec) { results.push({ id: it.id, ok: false, error: '下载记录不存在' }); continue; }
      const abs = biliLibrary.absOf(rec.fileRel);
      if (!abs || !fs.existsSync(abs)) { results.push({ id: it.id, ok: false, error: '音频文件不存在' }); continue; }
      try {
        const meta = await biliMeta.buildMeta(it.songId, { mergeTranslation: cfg.mergeTranslation !== false });
        await biliMeta.writeAudio(abs, abs, meta, { bitrate: 0, coverUrl: meta.cover, lyric: meta.lyric || '' });
        if (meta.lyric) biliMeta.exportLrc(abs, meta, meta.lyric);
        // 按新标签重命名（连同 .lrc），配置里可关
        const rn = cfg.bilibili.renameOnMeta !== false ? biliMeta.renameForMeta(abs, meta) : { changed: false, to: abs };
        const finalAbs = rn.to || abs;
        const root = biliLibrary.rootDir();
        const relOf = (p) => (p ? path.relative(root, p).split(path.sep).join('/') : '');
        const lrcAbs = finalAbs.replace(/\.[^.]+$/, '.lrc');
        const size = fs.statSync(finalAbs).size;
        const updated = {
          ...rec,
          size,
          fileRel: relOf(finalAbs),
          lrcRel: fs.existsSync(lrcAbs) ? relOf(lrcAbs) : '',
          meta: {
            source: 'netease', songId: meta.songId, name: meta.name, artist: meta.artist,
            album: meta.album, albumArtist: meta.albumArtist, cover: meta.cover, year: meta.year,
            track: meta.track, disc: meta.disc, genre: meta.genre,
            lyricist: meta.lyricist, composer: meta.composer, hasLyric: !!meta.lyric,
            matchScore: 100, pickedBy: 'user',
          },
        };
        biliLibrary.upsert(updated);
        results.push({ id: it.id, ok: true, meta: updated.meta, renamed: rn.changed ? { from: rn.from, to: rn.to } : null });
      } catch (e) {
        results.push({ id: it.id, ok: false, error: e.message });
      }
    }
    res.json({ ok: true, results, failures: results.filter((r) => !r.ok).length });
  }));

  /** 批量修改元数据字段（作者 / 专辑 / 年份 / 曲目号 …） */
  app.post('/api/bili/meta/edit', wrap(async (req, res) => {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
    const fields = (req.body && req.body.fields) || {};
    const mode = req.body && req.body.mode === 'fill' ? 'fill' : 'overwrite';
    if (!ids.length) return res.json({ ok: false, error: '请先选择歌曲' });
    const allowed = ['title', 'artist', 'album', 'albumArtist', 'year', 'genre', 'track', 'disc'];
    const clean = {};
    for (const k of allowed) if (fields[k] !== undefined) clean[k] = String(fields[k]);
    if (!Object.keys(clean).length) return res.json({ ok: false, error: '没有填写要修改的字段' });

    const records = [];
    const missing = [];
    for (const id of ids) {
      const rec = biliLibrary.find(id);
      if (!rec) { missing.push({ id, error: '记录不存在' }); continue; }
      records.push({ ...rec, abs: biliLibrary.absOf(rec.fileRel) });
    }
    const results = await biliMeta.batchEdit(records, clean, mode, { rename: req.body.rename !== false });
    const root = biliLibrary.rootDir();
    const relOf = (abs) => (abs ? path.relative(root, abs).split(path.sep).join('/') : '');
    for (const r of results) {
      if (!r.ok) continue;
      const rec = biliLibrary.find(r.id);
      if (!rec) continue;
      // 重命名成功后路径变了，后续一律以新路径为准
      const abs = r.newAbs || biliLibrary.absOf(rec.fileRel);
      let size = rec.size;
      try { size = fs.statSync(abs).size; } catch (e) { /* ignore */ }
      const lrcAbs = abs ? abs.replace(/\.[^.]+$/, '.lrc') : '';
      const lrcRel = lrcAbs && fs.existsSync(lrcAbs) ? relOf(lrcAbs) : '';
      // 本次明确改过（含清空）的字段以文件标签为准，其余沿用原有记录
      const pick = (k, tagKey) => (Object.prototype.hasOwnProperty.call(clean, k) ? (r.tags[tagKey] || '') : ((rec.meta || {})[k] || ''));
      biliLibrary.upsert({
        ...rec,
        size,
        fileRel: relOf(abs) || rec.fileRel,
        lrcRel,
        meta: {
          ...(rec.meta || {}),
          name: r.tags.title || rec.meta.name,
          artist: pick('artist', 'artist'),
          album: pick('album', 'album'),
          albumArtist: pick('albumArtist', 'albumArtist'),
          year: pick('year', 'year'),
          genre: pick('genre', 'genre'),
          track: pick('track', 'track'),
          disc: pick('disc', 'disc'),
          lyricist: pick('lyricist', 'lyricist'),
          composer: pick('composer', 'composer'),
          source: 'manual',
          pickedBy: 'manual',
        },
      });
    }
    res.json({
      ok: true,
      results: [...results, ...missing.map((m) => ({ ...m, ok: false }))],
      failures: results.filter((r) => !r.ok).length + missing.length,
      root,
    });
  }));

  /** 自动重新匹配（对选中的歌重新跑一遍标题→搜索→写入） */
  app.post('/api/bili/meta/rematch', wrap(async (req, res) => {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
    if (!ids.length) return res.json({ ok: false, error: '请先选择歌曲' });
    const cfg = config.load();
    const results = [];
    for (const id of ids) {
      const rec = biliLibrary.find(id);
      if (!rec) { results.push({ id, ok: false, error: '记录不存在' }); continue; }
      const abs = biliLibrary.absOf(rec.fileRel);
      if (!abs || !fs.existsSync(abs)) { results.push({ id, ok: false, error: '音频文件不存在' }); continue; }
      try {
        const m = await biliMeta.autoMatch({ title: rec.title, uploader: rec.upper, durationSec: rec.duration });
        if (!m.matched || !m.best) {
          results.push({ id, ok: false, error: '没有找到足够可信的匹配（可手动搜索指定）', candidates: m.candidates.slice(0, 5) });
          continue;
        }
        const meta = await biliMeta.buildMeta(m.best.id, { mergeTranslation: cfg.mergeTranslation !== false });
        await biliMeta.writeAudio(abs, abs, meta, { bitrate: 0, coverUrl: meta.cover, lyric: meta.lyric || '' });
        if (meta.lyric) biliMeta.exportLrc(abs, meta, meta.lyric);
        const rn = cfg.bilibili.renameOnMeta !== false ? biliMeta.renameForMeta(abs, meta) : { changed: false, to: abs };
        const finalAbs = rn.to || abs;
        const root = biliLibrary.rootDir();
        const relOf = (p) => (p ? path.relative(root, p).split(path.sep).join('/') : '');
        const lrcAbs = finalAbs.replace(/\.[^.]+$/, '.lrc');
        const updated = {
          ...rec,
          size: (() => { try { return fs.statSync(finalAbs).size; } catch (e) { return rec.size; } })(),
          fileRel: relOf(finalAbs),
          lrcRel: fs.existsSync(lrcAbs) ? relOf(lrcAbs) : '',
          meta: {
            source: 'netease', songId: meta.songId, name: meta.name, artist: meta.artist,
            album: meta.album, albumArtist: meta.albumArtist, cover: meta.cover, year: meta.year,
            track: meta.track, disc: meta.disc, genre: meta.genre,
            lyricist: meta.lyricist, composer: meta.composer, hasLyric: !!meta.lyric,
            matchScore: m.best.score, pickedBy: 'auto',
          },
        };
        biliLibrary.upsert(updated);
        results.push({ id, ok: true, meta: updated.meta, renamed: rn.changed ? { from: rn.from, to: rn.to } : null });
      } catch (e) {
        results.push({ id, ok: false, error: e.message });
      }
    }
    res.json({ ok: true, results, failures: results.filter((r) => !r.ok).length });
  }));

  // ---------- B 站 SSE 进度 ----------
  app.get('/api/bili/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders && res.flushHeaders();

    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const events = ['task-start', 'task-progress', 'task-finished', 'item-start', 'item-progress', 'item-done', 'item-error', 'item-skip'];
    const handlers = {};
    events.forEach((ev) => {
      handlers[ev] = (data) => send(ev, data);
      biliManager.emitter.on(ev, handlers[ev]);
    });
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(ping);
      events.forEach((ev) => biliManager.emitter.off(ev, handlers[ev]));
    });
  });

}

module.exports = { registerBiliRoutes };
