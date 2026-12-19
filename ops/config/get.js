'use strict';
/**
 * ops/config/get —— 读取配置。
 * scope='full'（默认）：完整配置（程序化 API / CLI 用，调用方本机可信）。
 * scope='web'：网页端视图——cookie 只回显「是否已设置」（hasCookie），不回传明文；
 *              同时附上音质选项、UNM 音源列表、默认下载目录（原 /api/config 同一份结构）。
 */
const { DEFAULTS } = require('../../lib/config');

function webConfig(ctx) {
  const config = ctx.config;
  const dynamicCover = ctx.dynamicCover;
  const webThemes = ctx.webThemes;
  const unm = ctx.unm;
  const cfg = config.load();
  return {
    hasCookie: !!cfg.cookie,
    config: {
      // 旧字段保持存在但不再回传明文：前端输入框留空=不改，只有输入新值才覆盖
      cookie: '',
      hasCookie: !!cfg.cookie,
      realIP: cfg.realIP,
      appPort: cfg.appPort,
      quality: cfg.quality,
      outputBitrate: cfg.outputBitrate,
      concurrency: cfg.concurrency,
      downloadDir: cfg.downloadDir,
      filenameTemplate: cfg.filenameTemplate,
      proxy: cfg.proxy,
      unm: cfg.unm,
      writeMetadata: cfg.writeMetadata,
      embedLyrics: cfg.embedLyrics,
      exportLrc: cfg.exportLrc,
      mergeTranslation: cfg.mergeTranslation,
      overwrite: cfg.overwrite,
      skipDownloaded: cfg.skipDownloaded,
      autoQualityFallback: cfg.autoQualityFallback,
      retries: cfg.retries,
      verifyMatch: cfg.verifyMatch,
      twentyFourBit: {
        ...cfg.twentyFourBit,
        token: cfg.twentyFourBit && cfg.twentyFourBit.token ? '已设置' : '',
        cookie: cfg.twentyFourBit && cfg.twentyFourBit.cookie ? '已设置' : '',
      },
      rezenonance: cfg.rezenonance,
      gdstudio: cfg.gdstudio,
      preview: { ...(cfg.preview || {}), amll: { ...((cfg.preview || {}).amll || {}) } },
      listenTogether: { ...(cfg.listenTogether || {}) },
      segment: cfg.segment,
      prefetch: cfg.prefetch,
      downloadIdleMs: cfg.downloadIdleMs,
      // 网页端只暴露「换肤 + 玻璃强度」这两项 ui 配置（其余 ui.* 是 CLI 启动画面/终端配色）
      ui: {
        webTheme: (cfg.ui && cfg.ui.webTheme) || webThemes.DEFAULT,
        glass: (cfg.ui && cfg.ui.glass) || 'standard',
      },
      // 动态封面：cookie/token 只给「有没有配」，不回显明文
      dynamicCover: {
        enabled: !!(cfg.dynamicCover || {}).enabled,
        autoAlbum: (cfg.dynamicCover || {}).autoAlbum !== false,
        provider: (cfg.dynamicCover || {}).provider || 'auto',
        maxSeconds: (cfg.dynamicCover || {}).maxSeconds,
        size: (cfg.dynamicCover || {}).size,
        quality: (cfg.dynamicCover || {}).quality || 'high',
        dedupe: (cfg.dynamicCover || {}).dedupe !== false,
        both: !!(cfg.dynamicCover || {}).both,
        prefer: (cfg.dynamicCover || {}).prefer || 'apple',
        previewFetch: !!(cfg.dynamicCover || {}).previewFetch,
        amllMirror: (cfg.dynamicCover || {}).amllMirror !== false,
        amll: dynamicCover.amllSettings(),
        proxy: (cfg.dynamicCover || {}).proxy || '',
        dir: (cfg.dynamicCover || {}).dir || '',
        hasSpotify: !!((cfg.dynamicCover || {}).spotify || {}).spDc,
        hasApple: !!((cfg.dynamicCover || {}).apple || {}).developerToken,
        storefront: ((cfg.dynamicCover || {}).apple || {}).storefront || 'cn',
      },
      // 下载后自检：只回显开关，不带任何路径
      songSync: {
        auto: (cfg.songSync || {}).auto !== false,
        apply: !!(cfg.songSync || {}).apply,
        offline: !!(cfg.songSync || {}).offline,
        timeoutSec: Number((cfg.songSync || {}).timeoutSec) || 240,
      },
      bilibili: {
        mp3Bitrate: cfg.bilibili.mp3Bitrate,
        autoMatch: cfg.bilibili.autoMatch,
        downloadSubdir: cfg.bilibili.downloadSubdir,
        folderByFav: cfg.bilibili.folderByFav,
        useProxy: cfg.bilibili.useProxy,
        hasCookie: !!cfg.bilibili.cookie,
      },
    },
    qualityOptions: ['standard', 'exhigh', 'lossless', 'hires', 'jyeffect', 'jymaster', 'sky'],
    unmSources: typeof unm.availableSources === 'function' ? unm.availableSources() : [],
    defaultDownloadDir: config.DEFAULT_OUTPUT,
  };
}

module.exports = {
  name: 'config.get',
  domain: 'config',
    cli: 'config',
  title: '读取配置',
  desc: '读取完整配置（scope=full）或网页端脱敏视图（scope=web）',
  params: { scope: { type: 'string', enum: ['full', 'web'], default: 'full', desc: '视图' } },
  run(ctx, { scope }) {
    if (scope === 'web') return webConfig(ctx);
    return ctx.config.load();
  },
  webConfig,
  DEFAULTS,
};
