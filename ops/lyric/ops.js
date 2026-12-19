'use strict';
/** ops/lyric/* —— 歌词查看 / 偏移回写 / 重新拉取（Web 歌词面板与 CLI 共用） */
const fs = require('fs');
const path = require('path');
const lyricKit = require('../../lib/lyric');
const ttml = require('../../lib/ttml');
const ttmlDb = require('../../lib/ttml-db');
const { define, s, n, b, findLibItem, lrcAbsOf } = require('../_helpers');

function fail(error) { return { ok: false, error }; }

module.exports = [
  define('lyric.get', 'lyric', '查看歌词', {
    id: s('歌曲 id（在线取词）'),
    rel: s('音乐库相对路径（本地歌词优先）'),
    platform: s('平台：netease / qishui', { default: 'netease' }),
    offsetMs: n('在线歌词偏移量（毫秒）', { default: 0 }),
    mergeTranslation: b('合并翻译行', { default: true }),
  }, async (ctx, p) => {
    const id = String(p.id || '');
    const rel = String(p.rel || '');
    const platform = String(p.platform || 'netease').toLowerCase();

    if (!rel && /^\d+$/.test(id)) {
      if (platform === 'qishui') {
        const ly = await ctx.qishui.lyric(id);
        if (!ly || !ly.lrc) return fail('汽水音乐没有这首歌的歌词');
        let song = { id, name: '', artist: '', album: '' };
        let duration = 0;
        try {
          const d = await ctx.qishui.detail(id);
          song = { id, name: d.name, artist: d.artistText, album: d.albumName };
          duration = d.duration || 0;
        } catch (e) { /* 详情拿不到不影响看歌词 */ }
        return { ok: true, data: {
          rel: '', lrcRel: '', hasLrc: true, lrc: ly.lrc, stats: lyricKit.summary(ly.lrc),
          duration, song, canRefetch: false, online: true, source: 'qishui',
        } };
      }
      const cfg = ctx.config.load();
      const ly = await ctx.netease.lyric(id, {
        offsetMs: Number(p.offsetMs) || 0,
        mergeTranslation: p.mergeTranslation ? cfg.mergeTranslation !== false : false,
      });
      if (!ly || !ly.lrc) return fail('网易没有返回歌词（可能是纯音乐）');
      let song = { id: Number(id), name: '', artist: '', album: '' };
      let duration = 0;
      try {
        const d = await ctx.netease.songDetail([id]);
        if (d && d[0]) {
          song = { id: d[0].id, name: d[0].name, artist: d[0].artistText, album: d[0].albumName };
          duration = d[0].duration || 0;
        }
      } catch (e) { /* 详情拿不到不影响看歌词 */ }
      return { ok: true, data: {
        rel: '', lrcRel: '', hasLrc: true, lrc: ly.lrc, stats: lyricKit.summary(ly.lrc),
        duration, song, canRefetch: true, online: true,
      } };
    }

    const item = findLibItem(ctx, rel);
    if (!item) return fail(rel ? '音乐库里找不到该记录' : '缺少 rel 或 id 参数');
    const audioAbs = ctx.store.absOf(item.rel);
    if (!audioAbs || !fs.existsSync(audioAbs)) return fail('音频文件不存在');
    const { lrcRel, abs: lrcAbs } = lrcAbsOf(ctx, item);
    const raw = lrcAbs && fs.existsSync(lrcAbs) ? fs.readFileSync(lrcAbs, 'utf-8') : '';
    const probe = await ctx.downloader.probeFile(audioAbs);
    return { ok: true, data: {
      rel: item.rel, lrcRel, hasLrc: !!raw, lrc: raw, stats: lyricKit.summary(raw),
      duration: (probe && probe.duration) || 0,
      song: { id: item.id, name: item.name, artist: item.artist, album: item.album },
      canRefetch: /^\d+$/.test(String(item.id)),
    } };
  }, { cli: 'lyric' }),

  define('lyric.apply', 'lyric', '平移歌词并回写', {
    rel: s('音乐库相对路径', { required: true }),
    deltaMs: n('偏移量（正数=歌词延后）', { default: 0 }),
    text: s('直接写入的歌词文本（留空则按 deltaMs 平移现有歌词）'),
  }, async (ctx, p) => {
    const item = findLibItem(ctx, p.rel);
    if (!item) return fail('音乐库里找不到该记录');
    const { lrcRel, abs: lrcAbs } = lrcAbsOf(ctx, item);
    if (!lrcAbs) return fail('歌词路径非法');
    let body;
    let info = { name: item.name, artist: item.artist, album: item.album };
    if (p.text && typeof p.text === 'string' && p.text.trim()) {
      const parsed = lyricKit.normalize(p.text);
      body = parsed.lrc;
      info = { ...info, name: info.name || parsed.meta.ti, artist: info.artist || parsed.meta.ar, album: info.album || parsed.meta.al };
    } else {
      const raw = fs.existsSync(lrcAbs) ? fs.readFileSync(lrcAbs, 'utf-8') : '';
      if (!raw) return fail('没有歌词可调整，请先「重新拉取」');
      const parsed = lyricKit.normalize(raw, { offsetMs: Number(p.deltaMs) || 0 });
      body = parsed.lrc;
      info = { ...info, name: info.name || parsed.meta.ti, artist: info.artist || parsed.meta.ar, album: info.album || parsed.meta.al };
    }
    fs.writeFileSync(lrcAbs, ctx.downloader.buildLrcFile(info, body), 'utf-8');
    const audioAbs = ctx.store.absOf(item.rel);
    let embedded = false;
    if (audioAbs && fs.existsSync(audioAbs) && ctx.config.load().embedLyrics !== false) {
      embedded = await ctx.downloader.rewriteLyricTag(audioAbs, body);
    }
    if (item.lrcRel !== lrcRel) ctx.store.upsert({ ...item, lrcRel });
    return { ok: true, data: { lrc: body, stats: lyricKit.summary(body), embedded, lrcRel } };
  }, { cli: 'lyric' }),

  define('lyric.refetch', 'lyric', '重新拉取歌词', {
    rel: s('音乐库相对路径', { required: true }),
    offsetMs: n('偏移量', { default: 0 }),
  }, async (ctx, p) => {
    const item = findLibItem(ctx, p.rel);
    if (!item) return fail('音乐库里找不到该记录');
    if (!/^\d+$/.test(String(item.id))) return fail('本地导入的文件没有歌曲 ID，无法从网易重新拉取');
    const cfg = ctx.config.load();
    const ly = await ctx.netease.lyric(item.id, {
      offsetMs: Number(p.offsetMs) || 0,
      mergeTranslation: cfg.mergeTranslation !== false,
    });
    if (!ly || !ly.lrc) return fail('网易没有返回歌词（可能是纯音乐）');
    const { lrcRel, abs: lrcAbs } = lrcAbsOf(ctx, item);
    fs.writeFileSync(lrcAbs, ctx.downloader.buildLrcFile(item, ly.lrc), 'utf-8');
    const audioAbs = ctx.store.absOf(item.rel);
    let embedded = false;
    if (audioAbs && fs.existsSync(audioAbs) && cfg.embedLyrics !== false) {
      embedded = await ctx.downloader.rewriteLyricTag(audioAbs, ly.lrc);
    }
    if (item.lrcRel !== lrcRel) ctx.store.upsert({ ...item, lrcRel });
    return { ok: true, data: { lrc: ly.lrc, stats: lyricKit.summary(ly.lrc), embedded, lrcRel } };
  }, { cli: 'lyric' }),

  define('lyric.ttml', 'lyric', '获取逐词歌词（TTML）', {
    id: s('网易云数字 id（在线取词）'),
    rel: s('音乐库相对路径（本地同名 .ttml 优先）'),
    save: b('把结果写成同名 .ttml 文件', { default: false }),
  }, async (ctx, p) => {
    const item = p.rel ? findLibItem(ctx, p.rel) : null;
    const candidates = [];
    if (item) {
      const { abs: lrcAbs } = lrcAbsOf(ctx, item);
      if (lrcAbs) candidates.push(String(lrcAbs).replace(/\.lrc$/i, '.ttml'));
      const audioAbs = ctx.store.absOf(item.rel);
      if (audioAbs) candidates.push(String(audioAbs).replace(/\.[^.\\/]+$/, '.ttml'));
    }
    let found = ttml.readLocalTtml(candidates);
    const cfg = ctx.config.load();
    const pv = cfg.preview || {};
    const id = String(p.id || (item && item.id) || '');
    if (!found && /^\d+$/.test(id)) {
      found = await ttmlDb.fetchFor(id, { mirrors: pv.ttmlMirrors, timeoutMs: pv.ttmlTimeoutMs });
    }
    if (!found) return fail('没有找到逐词歌词（本地 .ttml 与 AMLL TTML DB 都未命中）');
    let ttmlRel = '';
    if (p.save && item) {
      const { abs: lrcAbs } = lrcAbsOf(ctx, item);
      const target = lrcAbs ? String(lrcAbs).replace(/\.lrc$/i, '.ttml') : '';
      if (target) {
        fs.writeFileSync(target, found.raw, 'utf8');
        ttmlRel = path.relative(ctx.config.load().downloadDir, target).replace(/\\/g, '/');
      }
    }
    return { ok: true, data: {
      ttml: found.raw, lines: found.lines, source: found.source,
      mirror: found.mirror || found.path || '', lrc: ttml.linesToLrc(found.lines), ttmlRel,
    } };
  }),
];
