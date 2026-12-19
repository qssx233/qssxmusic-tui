'use strict';
/** ops/system/* —— NCM / 洛雪音源 / 24bit / UNM 代理 / 汽水 / 主题 / 引擎状态 */
const { define, s, n, b, arr, obj } = require('../_helpers');

module.exports = [
  // ---------- NCM 解密 ----------
  define('ncm.scan', 'ncm', '扫描 NCM 文件', {
    dir: s('要扫描的目录', { required: true }),
  }, (ctx, p) => ({ ok: true, data: { dir: p.dir, files: ctx.ncm.scan(p.dir) } })),
  define('ncm.convert', 'ncm', '批量转换 NCM', {
    files: arr('文件绝对路径数组', { required: true, minItems: 1 }),
    outDir: s('输出目录', { required: true }),
    template: s('文件名模板', { default: '' }),
    overwrite: b('覆盖已有文件', { default: false }),
  }, async (ctx, p) => {
    const results = [];
    for (const raw of p.files) {
      const file = String(raw);
      try {
        if (!require('fs').existsSync(file) || !/\.ncm$/i.test(file)) {
          results.push({ name: require('path').basename(file), ok: false, error: '文件不存在或不是 .ncm' });
          continue;
        }
        const r = await ctx.ncm.convertOne(file, p.outDir, { template: p.template, overwrite: p.overwrite });
        results.push({ name: r.name, ok: true, file: r.rel, ext: r.ext, size: r.size, artist: r.artist, album: r.album });
      } catch (e) {
        results.push({ name: require('path').basename(file), ok: false, error: e.message });
      }
    }
    return { ok: true, data: {
      results, success: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length,
    } };
  }),
  define('ncm.selftest', 'ncm', 'NCM 自检', {}, (ctx) => ({ ok: true, data: ctx.ncm.selfTest() })),

  // ---------- 洛雪音源 ----------
  define('lx.remote', 'lx', '拉取远程音源列表', {
    args: arr('参数数组', { default: [] }),
  }, (ctx, p) => ctx.lxManager.fetchSourceList(...p.args)),
  define('lx.local', 'lx', '本地音源列表', {
    args: arr('参数数组', { default: [] }),
  }, (ctx, p) => ({ ok: true, data: ctx.lxManager.listLocal(...p.args) })),
  define('lx.download', 'lx', '下载音源', {
    args: arr('参数数组', { default: [] }),
  }, (ctx, p) => ctx.lxManager.downloadSource(...p.args)),
  define('lx.import', 'lx', '导入音源', {
    args: arr('参数数组', { default: [] }),
  }, (ctx, p) => ctx.lxManager.importSource(...p.args)),
  define('lx.toggle', 'lx', '启用/停用音源', {
    args: arr('参数数组', { default: [] }),
  }, (ctx, p) => ctx.lxManager.setEnabled(...p.args)),
  define('lx.delete', 'lx', '删除音源', {
    args: arr('参数数组', { default: [] }),
  }, (ctx, p) => ctx.lxManager.deleteSource(...p.args)),
  define('lx.test', 'lx', '测试音源', {
    args: arr('参数数组', { default: [] }),
  }, (ctx, p) => ctx.lxManager.testSource(...p.args)),

  // ---------- 24bit.net ----------
  define('provider24.search', 'provider24', '24bit 搜索', {
    q: s('关键词', { required: true }), page: n('页码', { default: 1 }),
    force: b('忽略 enabled 开关', { default: false }),
  }, async (ctx, p) => {
    const cfg = ctx.config.load();
    if (cfg.twentyFourBit && cfg.twentyFourBit.enabled === false && !p.force) {
      return { ok: false, error: '24bit provider 未启用' };
    }
    const client = require('../../lib/providers/24bit').makeClient(cfg.twentyFourBit || {});
    return { ok: true, data: { source: '24bit', items: await client.search(p.q, p.page) } };
  }),
  define('provider24.resolve', 'provider24', '24bit 解析直链', {
    id: s('歌曲 id', { required: true }),
    name: s('歌名', { default: '' }), artist: s('歌手', { default: '' }), album: s('专辑', { default: '' }),
    quality: s('24bit-192 / 24bit-96 / 16bit', { default: '24bit-192' }),
  }, async (ctx, p) => {
    const c24 = ctx.config.load().twentyFourBit || {};
    if (!String(c24.cookie || '').trim()) {
      return { ok: false, error: '24bit 未配置登录 cookie：请在「设置 → 24bit」填入浏览器里的 cookie 后重试' };
    }
    const client = require('../../lib/providers/24bit').makeClient(c24);
    const data = await client.resolve({ id: p.id, name: p.name, player: p.artist, album: p.album }, p.quality);
    return { ok: true, data: { source: '24bit', data } };
  }),

  // ---------- 汽水音乐 ----------
  define('qishui.health', 'qishui', '汽水音乐健康检查', {}, async (ctx) => ({ ok: true, data: await ctx.qishui.health() })),

  // ---------- UNM 代理 ----------
  define('unm.status', 'engine', 'UNM 代理状态', {}, (ctx) => ({ ok: true, data: ctx.unmProxy.status() })),
  define('unm.start', 'engine', '启动 UNM 代理', {
    opts: obj('启动选项', { default: {} }),
  }, async (ctx, p) => {
    const st = await ctx.unmProxy.start(p.opts);
    return { ok: !!st.running, data: st, error: st.running ? undefined : (st.error || '启动失败') };
  }),
  define('unm.stop', 'engine', '停止 UNM 代理', {}, (ctx) => ({ ok: true, data: ctx.unmProxy.stop() })),
  define('engine.status', 'engine', '引擎状态', {}, (ctx) => {
    const cfg = ctx.config.load();
    return { ok: true, data: {
      system: ctx.logger.systemInfo(),
      library: ctx.store.stats(),
      running: ctx.manager.list().filter((t) => t.status === 'running').length,
      proxy: { enabled: !!cfg.proxy.enabled, url: cfg.proxy.url || '' },
      cookie: { has: !!cfg.cookie },
    } };
  }),
  define('theme.list', 'engine', '网页配色列表', {}, (ctx) => ({ ok: true, data: ctx.webThemes.list ? ctx.webThemes.list() : ctx.webThemes })),
];
