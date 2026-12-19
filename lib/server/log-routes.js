'use strict';
/**
 * 日志 / 调试 / 网页配色 HTTP 路由（lib/server/log-routes.js）
 *
 * 覆盖 /api/logs*（查询历史、SSE 实时流、清空、级别切换、样本）、/api/web-themes、
 * /api/debug/info（环境/路径/配置摘要，cookie 脱敏）。
 * 依赖由 registerLogRoutes(app, ctx) 注入。
 */
const pkg = require('../../package.json');

/** @param {import('express').Express} app @param {object} ctx */
function registerLogRoutes(app, ctx = {}) {
  const {
    wrap, config, logger, webThemes, platforms, store, errorlog, manager, cache,
    fs, path, publicDir, port, getLastResolved,
  } = ctx;
  const PORT = port; // /api/debug/info 里上报的监听端口

  // ---------- 日志 / 调试 ----------
  // 日志查询：GET /api/logs?since=<lastId>&level=warn&mod=netease&q=关键词&limit=300
  app.get('/api/logs', (req, res) => {
    const q = req.query;
    const logs = logger.recent({
      since: q.since,
      limit: q.limit,
      level: q.level,
      mod: q.mod,
      q: q.q,
    });
    const stats = logger.stats();
    res.json({ ok: true, logs, lastId: stats.lastId, stats });
  });

  // 日志实时流（SSE）：先补发 since 之后的缓冲，再推新增的
  app.get('/api/logs/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders && res.flushHeaders();

    const write = (event, data) => {
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) { /* 客户端已断 */ }
    };
    const since = Number(req.query.since) || 0;
    for (const e of logger.recent({ since, limit: 500 })) write('log', e);

    const unsub = logger.subscribe((e) => write('log', e));
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* 忽略 */ } }, 15000);
    req.on('close', () => { clearInterval(ping); unsub(); });
  });

  app.post('/api/logs/clear', (req, res) => {
    logger.child('debug').info('日志缓冲已被手动清空');
    logger.clear();
    res.json({ ok: true, stats: logger.stats() });
  });

  app.get('/api/logs/level', (req, res) => res.json({ ok: true, level: logger.currentLevel() }));

  // ---------- 网页配色方案 ----------
  // 返回每套方案在「日间 / 深色」两种模式下的完整 CSS 变量表，前端直接 setProperty 覆盖，
  // 不用在客户端重算颜色（算法只留在 lib/web-themes.js 一处）。
  // builtin = material：令牌由 style.css 的 :root / [data-theme=dark] 提供，tokens 为 null。
  // glass 顺路一起下发：它和配色同属「网页外观偏好」，前端启动时正好也在拉这个接口，
  // 免得为了一个档位再单独请求一次 /api/config（那是整份配置，含 cookie，没必要）。
  app.get('/api/web-themes', (req, res) => {
    const cfg = config.load();
    const current = webThemes.normalize(cfg.ui && cfg.ui.webTheme);
    res.json({
      ok: true,
      current,
      glass: (cfg.ui && cfg.ui.glass) || 'standard',
      schemes: webThemes.list().map((s) => ({
        ...s,
        tokens: { light: webThemes.tokens(s.name, 'light'), dark: webThemes.tokens(s.name, 'dark') },
      })),
    });
  });


  // 切日志级别：{ level: 'debug' }。切到 debug 后会开始记录每个请求、每次换源细节
  app.post('/api/logs/level', (req, res) => {
    const r = logger.setLevel(req.body && req.body.level);
    res.json({ ...r, stats: logger.stats() });
  });

  // 写几条各级别样本，用来验证「日志面板颜色/筛选/落盘」是否正常
  app.post('/api/logs/sample', (req, res) => {
    const l = logger.child('sample');
    l.debug('这是一条 debug 样本（只有级别=debug 时才进缓冲）');
    l.info('这是一条 info 样本');
    l.warn('这是一条 warn 样本（界面显示黄色）');
    l.error('这是一条 error 样本（界面显示红色，可展开）');
    res.json({ ok: true, level: logger.currentLevel() });
  });

  // 调试总览：版本/路径/运行时长/内存/缓存/各源健康/配置摘要（cookie 脱敏）
  app.get('/api/debug/info', wrap(async (req, res) => {
    const cfg = config.load();
    // pkg 在模块顶部静态加载（原 require('./package.json') 相对路径在拆分后会指错）
    const mask = (v) => {
      const s = String(v || '');
      if (!s) return '';
      return s.length <= 8 ? '***' : `${s.slice(0, 4)}…${s.slice(-4)}（${s.length} 字符）`;
    };
    const hasCookie = (c) => /MUSIC_U=/.test(String(c || '')) || /MUSIC_A=/.test(String(c || ''));
    res.json({
      ok: true,
      app: {
        name: pkg.name || 'netease-local-downloader',
        version: pkg.version || '—',
        port: PORT,
        uptimeSec: Math.round(process.uptime()),
        node: process.version,
        platform: `${process.platform}/${process.arch}`,
        memMB: Math.round(process.memoryUsage().rss / 1048576),
        pid: process.pid,
        appRoot: config.ROOT,
      },
      paths: {
        root: config.ROOT,
        data: path.join(config.ROOT, 'data'),
        logs: logger.logDir,
        public: publicDir,
        downloadDir: cfg.downloadDir,
        outputExists: fs.existsSync(cfg.downloadDir || ''),
      },
      logger: logger.stats(),
      config: {
        quality: cfg.quality,
        outputBitrate: cfg.outputBitrate,
        concurrency: cfg.concurrency,
        realIP: cfg.realIP || '(未设置)',
        cookie: hasCookie(cfg.cookie) ? `已配置 ${mask(cfg.cookie)}` : '未配置（匿名）',
        proxy: { enabled: !!(cfg.proxy && cfg.proxy.enabled), url: (cfg.proxy && cfg.proxy.url) || '' },
        unm: { enabled: cfg.unm && cfg.unm.enabled !== false, url: (cfg.unm && cfg.unm.url) || '', sources: (cfg.unm && cfg.unm.sources) || [] },
        crossSource: !(cfg.unm && cfg.unm.crossSource === false),
        log: { level: logger.currentLevel(), file: logger.stats().file.enabled, keepDays: logger.stats().file.keepDays },
      },
      data: {
        library: (() => { try { return store.list().length; } catch (e) { return -1; } })(),
        errors: (() => { try { return errorlog.stats().count; } catch (e) { return -1; } })(),
        tasks: (() => { try { return manager.list().length; } catch (e) { return -1; } })(),
        lastResolved: (() => { const lr = (getLastResolved && getLastResolved()) || { key: '', songs: [] }; return { key: lr.key, songs: (lr.songs || []).length }; })(),
        cache: cache.allStats(),
      },
      platforms: platforms.list(),
    });
  }));

}

module.exports = { registerLogRoutes };
