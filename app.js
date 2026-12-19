'use strict';
/**
 * 应用组装（app.js）—— config + services + ops + EventBus 的唯一装配点。
 *
 * server.js（HTTP）与 index.js（程序化 API / CLI）都通过这里拿到同一套服务与操作注册表，
 * 这样「网页点一下」和「CLI 敲一条」走的是同一份 ops 定义，不再各写一套校验/编排。
 *
 * 用法：
 *   const { createApp } = require('./app');
 *   const appCtx = createApp({ manager });        // 可注入已有 manager / biliManager
 *   const r = await appCtx.ops.run('config.set', { patch, mode: 'web' });
 */
const path = require('path');

function createApp(overrides = {}) {
  // 注意：这里延迟 require，确保 server.js / cli 在 require 本文件之前已设置 NETEASE_APP_ROOT
  const config = require('./lib/config');
  const logger = require('./lib/logger');
  const store = require('./lib/store');
  const errorlog = require('./lib/errorlog');
  const accounts = require('./lib/accounts');
  const netease = require('./lib/netease');
  const downloader = require('./lib/downloader');
  const preview = require('./lib/preview');
  const unm = require('./lib/unm');
  const dynamicCover = require('./lib/dynamic-cover');
  const webThemes = require('./lib/web-themes');
  const cache = require('./lib/cache');
  const bili = require('./lib/bili');
  const biliLibrary = require('./lib/bili-library');
  const { BiliDownloadManager } = require('./lib/bili-download');
  const platforms = require('./lib/platforms');
  const multisource = require('./lib/multisource');
  const amll = require('./lib/amll');
  const qishui = require('./lib/qishui');
  const audioCache = require('./lib/audio-cache');
  const lxManager = require('./lib/lx-manager');
  const unmProxy = require('./lib/unm-proxy');
  const queue = require('./lib/queue');
  const ncm = require('./lib/ncm');
  const fm = require('./lib/fm').getInstance({ netease, queue, config, logger });
  const listenTogether = require('./lib/listen-together').getInstance({ config, netease, preview, logger, queue });
  const maintenance = require('./lib/maintenance');
  const libraryTools = require('./lib/library-tools');
  const subscriptions = require('./lib/subscriptions');
  const backup = require('./lib/backup');
  const biliAccounts = require('./lib/bili-accounts');
  const biliMeta = require('./lib/bili-meta');
  const lyricsSources = require('./lib/lyrics-sources');
  const lyricsBatch = require('./lib/lyrics-batch').createManager({ store, config, downloader, lyricsSources });
  const { createEventBus } = require('./transport/events');
  const opsIndex = require('./ops');

  const manager = overrides.manager || new downloader.DownloadManager();
  const biliManager = overrides.biliManager || new BiliDownloadManager();
  // 定时调度器依赖 manager / netease / audioCache / store，等它们就绪后再装
  const scheduler = require('./lib/scheduler').create({ config, logger, netease, manager, audioCache, store, subscriptions });

  const services = {
    root: path.join(__dirname),
    config, logger, store, errorlog, accounts, netease, downloader, preview, unm, dynamicCover, webThemes, cache,
    bili, biliLibrary, biliAccounts, biliMeta, platforms, multisource, amll, qishui,
    audioCache, lxManager, unmProxy, queue, ncm, lyricsSources, lyricsBatch,
    listenTogether, fm, maintenance, libraryTools, subscriptions, scheduler, backup,
    manager, biliManager,
    // 最近一次解析结果（server.js 的 lastResolved 与 index.js 的 lastResolved）
    getLastResolved: typeof overrides.getLastResolved === 'function' ? overrides.getLastResolved : () => null,
    setLastResolved: typeof overrides.setLastResolved === 'function' ? overrides.setLastResolved : () => {},
  };

  // 统一事件总线：接入下载任务 / B 站任务 / 试听 / 日志四类事件源
  const eventBus = createEventBus();
  eventBus.attach({ manager, biliManager, preview, logger });
  services.bus = eventBus;

  // ops 注册表（上下文即 services，操作内用 ctx.xxx 取依赖）
  services.ops = opsIndex.registerAll(services);
  services.opsList = opsIndex.DEFS;

  // 启动恢复一起听房间：落盘有效则补一次心跳并启动轮询/心跳定时器；无房间 / 已失效 / 未启用不发网络请求
  if (typeof listenTogether.resumePersisted === 'function') {
    listenTogether.resumePersisted().catch((e) => logger.warn(`恢复一起听房间失败：${e.message}`));
  }

  // 启动定时调度器（订阅追更 / 缓存清理 / 定时自检）：定时器 unref，不阻止进程退出；config.scheduler.enabled=false 可关
  try { scheduler.start(); } catch (e) { logger.warn(`启动定时调度器失败：${e.message}`); }

  return services;
}

module.exports = { createApp };
