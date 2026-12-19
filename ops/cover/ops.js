'use strict';
/** ops/cover/* —— 动态封面（Apple / Spotify Canvas）与打包下载 */
const fs = require('fs');
const path = require('path');
const { define, s, n, b, arr, obj } = require('../_helpers');

module.exports = [
  define('cover.status', 'cover', '动态封面状态', {
    song: obj('歌曲对象（可选）', { default: {} }),
  }, (ctx, p) => ({ ok: true, data: ctx.dynamicCover.status(p.song) })),
  define('cover.report', 'cover', '动态封面可用性', {
    id: s('歌曲 id', { required: true }),
  }, (ctx, p) => ({ ok: true, data: ctx.dynamicCover.report({ id: p.id }) })),
  define('cover.fetch', 'cover', '拉取动态封面', {
    song: obj('歌曲对象', { required: true }),
    opts: obj('抓取选项', { default: {} }),
  }, async (ctx, p) => {
    const r = await ctx.dynamicCover.fetchFor(p.song, p.opts);
    return r && r.ok === false ? r : { ok: true, data: r };
  }),
  define('cover.fetchBoth', 'cover', '一次抓两版', {
    song: obj('歌曲对象', { required: true }),
    opts: obj('抓取选项', { default: {} }),
  }, async (ctx, p) => ({ ok: true, data: await ctx.dynamicCover.fetchBoth(p.song, p.opts) })),
  define('cover.switch', 'cover', '切换封面版本', {
    dir: s('封面目录', { required: true }),
    version: s('apple / spotify', { required: true, enum: ['apple', 'spotify'] }),
  }, (ctx, p) => ({ ok: true, data: ctx.dynamicCover.switchVersion(p.dir, p.version) })),
  define('cover.remove', 'cover', '删除动态封面', {
    args: arr('参数数组', { default: [] }),
  }, (ctx, p) => ({ ok: true, data: ctx.dynamicCover.remove(...p.args) })),
  define('cover.frame', 'cover', '抽取封面首帧', {
    song: obj('歌曲对象', { required: true }),
    version: s('apple / spotify', { default: '' }),
    opts: obj('抽帧选项', { default: {} }),
  }, async (ctx, p) => ({ ok: true, data: await ctx.dynamicCover.frameFor(p.song, p.version, p.opts) })),
  define('cover.stats', 'cover', '动态封面统计', {}, (ctx) => ({ ok: true, data: ctx.dynamicCover.stats() })),
  define('cover.amllSettings', 'cover', 'AMLL 动态封面设置', {
    patch: obj('要合并的设置', { default: {} }),
  }, (ctx, p) => {
    const base = ctx.dynamicCover.amllSettings(ctx.config.load());
    return { ok: true, data: ctx.dynamicCover.mergeAmllSettings(base, p.patch) };
  }),
  define('cover.view', 'cover', '动态封面前端视图', {
    id: s('歌曲 id', { required: true }),
  }, (ctx, p) => {
    const rep = ctx.dynamicCover.report({ id: p.id });
    return {
      ok: true,
      data: {
        has: rep.has,
        url: rep.has ? `/api/cover-video?id=${encodeURIComponent(p.id)}&v=${rep.mtime || 0}` : '',
        bytes: rep.bytes || 0, where: rep.where || '',
        apple: rep.apple, spotify: rep.spotify, fetching: rep.fetching,
        fail: rep.fail, canFetch: rep.canFetch, reason: rep.reason,
        ...ctx.dynamicCover.stats(),
      },
    };
  }),
  define('cover.login', 'cover', '抓取凭证登录', {
    kind: s('apple / spotify', { required: true, enum: ['apple', 'spotify'] }),
    opts: obj('浏览器登录选项', { default: {} }),
  }, async (ctx, p) => ({ ok: true, data: await ctx.dynamicCover.login(p.kind, p.opts) })),

  define('pack.create', 'pack', '打包选中文件', {
    files: arr('相对文件名数组', { default: [] }),
    name: s('zip 文件名', { default: '音乐下载.zip' }),
    all: b('打包下载目录全部音频', { default: false }),
  }, (ctx, p) => {
    const cfg = ctx.config.load();
    let names = p.files.slice();
    let zipName = p.name || '音乐下载.zip';
    if (p.all) {
      const collected = [];
      const walk = (d, prefix) => {
        for (const n of fs.readdirSync(d)) {
          const full = path.join(d, n);
          const st = fs.statSync(full);
          const rel = prefix ? prefix + '/' + n : n;
          if (st.isDirectory()) walk(full, rel);
          else if (/\.(mp3|flac|m4a|wav|ogg|aac|lrc)$/i.test(n)) collected.push(rel);
        }
      };
      walk(cfg.downloadDir, '');
      names = collected;
      zipName = '全部音乐.zip';
    }
    if (!names.length) return { ok: false, error: '没有可打包的文件' };
    const root = path.resolve(cfg.downloadDir);
    const entries = [];
    for (const raw of names) {
      let rel = String(raw);
      try { rel = decodeURIComponent(rel); } catch (e) { /* 原样 */ }
      const target = path.resolve(root, rel);
      if (target !== root && !target.startsWith(root + path.sep)) continue; // 穿越防护
      try { if (!fs.statSync(target).isFile()) continue; } catch (e) { continue; }
      entries.push({ file: target, name: path.basename(target) });
    }
    if (!entries.length) return { ok: false, error: '文件都不存在' };
    return { ok: true, data: { entries, zipName } };
  }, { desc: '返回 entries/zipName；HTTP 路由据此流式输出 zip' }),
];
