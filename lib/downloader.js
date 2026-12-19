const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const netease = require('./netease');
const qishui = require('./qishui');
const { fetchLyrics } = require('./lyrics');
const unm = require('./unm');
const multisource = require('./multisource');
const config = require('./config');
const { getFFmpeg, getFFprobe } = require('./ffmpeg');
const store = require('./store');
const cache = require('./cache');
const net = require('./net');
const ttmlDb = require('./ttml-db');
const taskStore = require('./task-store');
const { TokenBucket, globalBucket } = require('./rate-limit');
const logger = require('./logger');
const flacTail = require('./flac-tail');
const songSync = require('./song-sync');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * 子进程闸门（ffprobe / ffmpeg）。
 *
 * 为什么需要：并发 6 时每首都会各起一次 ffprobe（+ 一次 ffmpeg 注入），
 * 峰值 12 个进程同时抢 CPU，ffmpeg 反而更慢、日志里出现注入超时；
 * 更要命的是带宽其实早跑满了，卡在进程上的是「收尾」阶段。
 * 这里把进程数压到物理核数的一半左右，让下载和收尾真正流水起来。
 */
const PROC_LIMIT = Math.max(2, Math.min(6, Math.floor(((os.cpus() || []).length || 4) / 2)));
let procActive = 0;
const procWaiters = [];

function procSlot() {
  if (procActive < PROC_LIMIT) { procActive++; return Promise.resolve(); }
  return new Promise((resolve) => procWaiters.push(resolve));
}

function procRelease() {
  const next = procWaiters.shift();
  if (next) next(); else procActive--;
}

/** 在闸门内执行一个会 spawn 子进程的任务 */
async function withProc(fn) {
  await procSlot();
  try { return await fn(); } finally { procRelease(); }
}

function sanitize(name) {
  return String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim() || 'untitled';
}

function fmt(template, song, index) {
  return String(template || '{artist} - {title}')
    .replace(/\{index\}/g, String(index).padStart(2, '0'))
    .replace(/\{title\}/g, sanitize(song.name))
    .replace(/\{artist\}/g, sanitize(song.artistText || (song.artists || []).join(',')))
    .replace(/\{album\}/g, sanitize(song.albumName))
    .replace(/\{id\}/g, String(song.id));
}

function guessExt(url, contentType, level) {
  const rawU = (url || '').toLowerCase();
  // 汽水（字节 CDN）：音频是 m4a（URL 只有 mime_type=audio_mp4，没有扩展名）
  if (/[?&]mime_type=audio_mp4/.test(rawU) || /douyinvod\.com/.test(rawU)) return '.m4a';
  const u = (url || '').split('?')[0].toLowerCase();
  if (u.endsWith('.flac')) return '.flac';
  if (u.endsWith('.m4a')) return '.m4a';
  if (u.endsWith('.mp3')) return '.mp3';
  if (u.endsWith('.wav')) return '.wav';
  if (u.endsWith('.ogg')) return '.ogg';
  if (contentType && contentType.includes('flac')) return '.flac';
  if (contentType && contentType.includes('mpeg')) return '.mp3';
  if (contentType && (contentType.includes('mp4') || contentType.includes('m4a'))) return '.m4a';
  // level 兜底
  if (level && ['lossless', 'hires', 'jymaster', 'sky', 'jyeffect'].includes(level)) return '.flac';
  return '.mp3';
}

/**
 * 下载入口：委托给 lib/net.js。
 * 传输层升级（keep-alive 连接池 / 大文件 Range 分片 / socket 空闲超时）都在 net.js 里，
 * 这里保持原签名不变，调用方（downloadOne、B 站等）无需改动。
 */
function downloadFile(url, dest, headers, onProgress, signal, opts = {}) {
  const cfg = config.load();
  const dl = cfg.download || {};
  // 配置热重载：每次起下载前刷新速率，0 = 不限速
  globalBucket.setRate(dl.maxKbps);
  const taskBucket = opts.taskBucket || new TokenBucket(dl.perTaskKbps);
  taskBucket.setRate(dl.perTaskKbps);
  return net.downloadFile(url, dest, headers, onProgress, signal, {
    segment: cfg.segment || {},
    idleMs: Number(cfg.downloadIdleMs) > 0 ? Number(cfg.downloadIdleMs) : undefined,
    rate: {
      buckets: [
        Number(dl.maxKbps) > 0 ? globalBucket : null,
        Number(dl.perTaskKbps) > 0 ? taskBucket : null,
      ],
    },
  });
}

/** 用 ffmpeg 注入完整元信息（标题/歌手/专辑/曲目号/光盘/年份/作词作曲/歌词/封面），原地替换 */
function injectMetadata(filePath, song, coverPath, lyrics) {
  return new Promise((resolve) => {
    const cfg = config.load();
    const kbps = Math.floor(Number(cfg.outputBitrate) || 0);
    const transcode = kbps > 0;
    if (!cfg.writeMetadata && !cfg.embedLyrics && !transcode) return resolve(filePath);
    // 转码时扩展名改为 .mp3；否则保留原扩展名
    // （临时文件必须带正确扩展名，ffmpeg 才能推断输出格式）
    const ext = path.extname(filePath);
    const outExt = transcode ? '.mp3' : ext;
    const outPath = transcode ? filePath.slice(0, -ext.length) + '.mp3' : filePath;
    const tmp = filePath.slice(0, -ext.length) + '.meta' + outExt;
    const args = ['-y', '-i', filePath];
    const hasCover = coverPath && fs.existsSync(coverPath);
    if (transcode) {
      // 统一压成指定码率的 MP3；封面单独作为附件图写入
      if (hasCover) args.push('-i', coverPath);
      args.push('-map', '0:a:0');
      if (hasCover) args.push('-map', '1:v:0');
      args.push('-c:a', 'libmp3lame', '-b:a', `${kbps}k`);
      if (hasCover) args.push('-c:v', 'copy', '-id3v2_version', '3',
        '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)',
        '-disposition:v:0', 'attached_pic');
    } else if (hasCover) {
      args.push('-i', coverPath, '-map', '0', '-map', '1', '-c', 'copy', '-id3v2_version', '3',
        '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)',
        '-disposition:v:0', 'attached_pic');
    } else {
      args.push('-c', 'copy');
    }

    const set = (k, v) => { if (v !== undefined && v !== null && String(v) !== '') args.push('-metadata', `${k}=${v}`); };
    set('title', song.name);
    set('artist', song.artistText || '');
    set('album', song.albumName || '');
    set('album_artist', song.albumArtist || song.artistText || '');
    if (song.alias) set('comment', song.alias);
    if (song.track) set('track', String(song.track));
    if (song.disc) set('disc', String(song.disc));
    if (song.publishYear) set('date', song.publishYear);
    if (song.genre) set('genre', song.genre);

    // 作词/作曲：优先用详情字段，没有则用从歌词解析出来的
    const lyricist = song.lyricist || (lyrics && lyrics.lyricist);
    const composer = song.composer || (lyrics && lyrics.composer);
    if (lyricist) set('lyricist', lyricist);
    if (composer) set('composer', composer);
    if (song.track) {
      set('TRACKNUMBER', String(song.track));
      set('DISCNUMBER', String(song.disc || '1'));
    }

    // 歌词：写进多个常见标签，兼容不同播放器
    const lrcText = (cfg.embedLyrics !== false && lyrics && lyrics.lrc) ? lyrics.lrc : '';
    if (lrcText) {
      set('lyric', lrcText);
      set('LYRICS', lrcText);
      set('UNSYNCEDLYRICS', lrcText);
    }
    args.push(tmp);

    const ff = spawn(getFFmpeg(), args, { stdio: 'ignore' });
    let done = false;
    // 超时按文件体积放宽：192kHz/24bit 的大 FLAC 单是 remux 就可能跑几十秒，
    // 写死 120s 会把正常任务砍断，留下半截临时文件。
    const baseMs = Number((config.load().timeouts || {}).remuxMs) || 120000;
    let TIMEOUT = baseMs;
    try {
      const mb = fs.statSync(filePath).size / (1024 * 1024);
      TIMEOUT = Math.min(600000, Math.max(baseMs, Math.round(mb * 4000)));
    } catch (e) { /* 读不到大小就用默认值 */ }
    // 只 kill，不在这里删文件：Windows 上进程句柄没释放时 unlink 会 EPERM，
    // 早期实现是 kill 后立刻 unlink 并把 done 置真，close 回调因此提前返回，
    // 删不掉的半截 .meta 文件就永久留在音乐目录里。
    const sweep = () => {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { /* 句柄仍占用，交给下一次 */ }
    };
    // ffmpeg 挂起时不能让整个下载 worker 永久卡住
    const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch (_) {} }, TIMEOUT);
    ff.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
          fs.renameSync(tmp, outPath);
          // 转码后原始 FLAC 不再需要，删掉，只留 .mp3
          if (transcode && outPath !== filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
        } else {
          sweep();
        }
      } catch (e) { sweep(); }
      resolve(transcode ? outPath : filePath);
      // 进程已退出，句柄这时一定释放了，再兜一次残留
      setTimeout(sweep, 2000);
    });
    ff.on('error', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sweep();
      resolve(filePath);
    });
  });
}

/** 在音频同目录导出 .lrc 歌词文件（带完整 ID3 头部信息） */
function exportLrcFile(audioPath, song, lyrics) {
  const cfg = config.load();
  if (cfg.exportLrc === false || !lyrics || !lyrics.lrc) return;
  try {
    const lrcPath = audioPath.replace(/\.[^.]+$/, '.lrc');
    fs.writeFileSync(lrcPath, buildLrcFile(
      { artist: song.artistText || '', name: song.name || '', album: song.albumName || '' },
      lyrics.lrc
    ), 'utf-8');
  } catch (e) { /* ignore */ }
}

/** 下载封面到临时文件 */
function downloadCover(url) {
  if (!url) return Promise.resolve(null);
  return new Promise((resolve) => {
    const tmp = path.join(require('os').tmpdir(), `ncm_cover_${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`);
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, {
      headers: { 'User-Agent': UA },
      // 复用连接池：一张封面 20~100KB，每次重开 TLS 反而比传输本身还贵
      agent: url.startsWith('https:') ? net.agents.https : net.agents.http,
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return resolve(null); }
      const f = fs.createWriteStream(tmp);
      res.pipe(f);
      f.on('finish', () => f.close(() => resolve(tmp)));
      f.on('error', () => { try { fs.unlinkSync(tmp); } catch (_) {} resolve(null); });
    });
    req.on('error', () => { try { fs.unlinkSync(tmp); } catch (_) {} resolve(null); });
    // destroy() 必须带 error，否则不会触发 req.on('error')，Promise 永不 settle → 下载任务永久挂起
    req.setTimeout(15000, () => req.destroy(new Error('封面下载超时')));
  });
}

/**
 * 音质等级：用于判断「更高音质重下时覆盖旧文件」。数字越大音质越高。
 * 无法识别的码率按 kb 近似归类；未知标记返回 0（视为无法比较）。
 */
function qualityRank(level) {
  const s = String(level || '').toLowerCase().trim();
  if (!s) return 0;
  if (/母带|至臻|master|mqa/.test(s)) return 5;
  if (/高解析|hires|hi-res|24bit-96|jyeffect/.test(s)) return 4;
  if (/无损|lossless|flac|16bit|cd/.test(s)) return 3;
  if (/标准|128k|128kbps/.test(s)) return 1;
  if (/极高|320k|320kbps/.test(s)) return 2;
  if (/^(standard|128k|128kbps|128)$/.test(s)) return 1;
  if (/^(exhigh|320k|320kbps|320)$/.test(s)) return 2;
  if (/^(lossless|flac|16bit|cd)$/.test(s)) return 3;
  if (/^(hires|hi-res|24bit-96|jyeffect)$/.test(s)) return 4;
  if (/^(24bit|24bit-192|jymaster|sky|master|mqa)$/.test(s)) return 5;
  const kb = Number((s.match(/(\d+)\s*k/) || [])[1] || 0);
  if (kb) return kb <= 160 ? 1 : kb <= 320 ? 2 : kb <= 1000 ? 3 : 4;
  return 0;
}

/** 本次任务的「目标音质」等级：24bit 源最高，其余按选择的音质算 */
function targetQualityRank(cfg, source) {
  if (source === '24bit') return 5;
  return qualityRank(cfg.quality);
}

/** 解析一首歌的最终下载 URL：官方优先（音质自动降级），UNM 兜底 */
function qualityChain(cfg) {
  const list = [];
  if (cfg.quality) list.push(cfg.quality);
  if (cfg.autoQualityFallback !== false) {
    for (const lv of ['exhigh', 'standard']) {
      if (!list.includes(lv)) list.push(lv);
    }
  }
  return list;
}

/**
 * source: auto（默认）/ netease / unm / 24bit / 具体第三方 provider
 * quality: 本次任务覆盖的全局音质，留空则用配置值
 * opts.allowTrial: 允许把官方「仅试听片段」（非黑胶 VIP 的 freeTrialInfo）当兜底结果返回。
 *   仅试听/一起听跟随用（播放 30s 片段也比直接跳过好）；下载默认 false，绝不把片段入库。
 */
async function resolveUrl(song, source = '', quality = '', opts = {}) {
  const base = config.load();
  const cfg = quality ? { ...base, quality } : base;
  const src = String(source || '').trim();
  const allowTrial = !!(opts && opts.allowTrial);
  // 24bit 直链有时效，不走 URL 缓存
  if (song && song._24bitUrl) return resolveUrlUncached(song, cfg, src || '24bit', { allowTrial });
  const rk = `resolve|${song.id}|${cfg.quality}|${unmCfgKey(cfg)}|${src}|${(song && song._platform) || 'netease'}|${allowTrial ? 'trial' : ''}`;
  return cache.url.get(rk, () => resolveUrlUncached(song, cfg, src, { allowTrial }));
}

/** 参与缓存 key 的 UNM 开关（配置变了要重新解析） */
function unmCfgKey(cfg) {
  const u = cfg.unm || {};
  const sources = Array.isArray(u.sources) ? u.sources.join(',') : String(u.sources || '');
  return [u.enabled !== false ? 1 : 0, u.officialDisabled ? 1 : 0, u.crossSource !== false ? 1 : 0, sources].join('|');
}

async function resolveUrlUncached(song, cfg, source = '', opts = {}) {
  const allowTrial = !!(opts && opts.allowTrial);
  const attempts = [];
  const timed = async (label, fn) => {
    const t0 = Date.now();
    try {
      const r = await fn();
      attempts.push({ label, ms: Date.now() - t0, ok: !!(r && (r.url || (r.songs && r.songs.length))) });
      return r;
    } catch (e) {
      attempts.push({ label, ms: Date.now() - t0, ok: false, error: (e && e.message) || String(e) });
      throw e;
    }
  };
  if (song && song._24bitUrl) {
    return { url: song._24bitUrl, source: '24bit', level: song._24bitQuality || '24bit', headers: { Referer: 'https://www.24bit.net/' } };
  }
  const unmCfg = cfg.unm || {};
  const src = String(source || '').trim();
  const providerNames = multisource.sources();
  let official = null;
  let officialErr = null;
  let usedLevel = cfg.quality;
  // 第三方平台（QQ/酷狗/酷我/咪咕）搜来的歌：id 不是网易 id，
  // 跳过「官方网易云」和「UNM 匹配」（两者都以网易 id 为键），
  // 直接走统一的跨平台换源链，按「歌名 - 歌手」重新匹配。
  const foreign = !!(song && song._platform && song._platform !== 'netease');
  // 汽水歌曲：音频直接从汽水 H5 接口取直链（不换源）；会员曲只给试听片段时直接报错
  const isQishuiSong = !!(song && (song._platform === 'qishui' || /^qishui:/i.test(String(song.id || ''))));
  if (isQishuiSong && (!src || src === 'auto' || src === 'qishui')) {
    try {
      const r = await timed('qishui', () => qishui.resolveAudio(song.id, { quality: cfg.quality }));
      return {
        url: r.url, source: 'qishui', level: r.quality || 'highest',
        headers: r.headers, estMs: r.durationMs || 0, attempts,
      };
    } catch (e) {
      throw new Error(`汽水音乐无可用音频：${(e && e.message) || e}`);
    }
  }

  // 1) 官方网易云：自动模式，或用户显式指定 netease
  if (!foreign && (!src || src === 'netease') && (!unmCfg.officialDisabled || src === 'netease')) {
    for (const lv of qualityChain(cfg)) {
      try {
        const r = await timed(`netease:${lv}`, () => netease.songUrl(song.id, lv));
        if (r && r.url && !r.trial) {
          official = r; usedLevel = lv; break;
        }
        if (r && r.trial) {
          // 只拿到试听片段：换更低音质也不会解锁整曲，直接跳出交给 UNM 换源
          official = r; usedLevel = lv; break;
        }
        if (r && r.url) usedLevel = lv;
      } catch (e) { officialErr = e; }
    }
    if (official && official.url && !official.trial) {
      return { url: official.url, source: 'netease', level: usedLevel, headers: { Referer: 'https://music.163.com' }, attempts };
    }
  }

  // 2) 指定了单一音源：只走这个源，按「歌名 - 歌手」自动匹配；失败不偷偷换源
  if (src && src !== 'auto') {
    if (src === 'netease') {
      if (allowTrial && official && official.url && official.trial) {
        return trialResolved(official, usedLevel, attempts);
      }
      const reason = foreign
        ? '：这首歌来自第三方平台，没有网易云 id，请改用「自动」或具体换源'
        : (officialErr ? `：${officialErr.message}` : (official && official.trial ? '：仅试听片段' : ''));
      throw new Error(`网易云无可用链接${reason}`);
    }
    if (src === 'unm') {
      try {
        const r = await timed('unm', () => unm.matchSong(song));
        if (r && r.url) return buildResolved(r);
      } catch (e) { throw new Error(`UNM 未匹配到可用音源：${(e && e.message) || e}`); }
      throw new Error('UNM 未匹配到可用音源');
    }
    if (src === 'qishui') {
      throw new Error('汽水音乐源只支持从「汽水」平台搜索到的歌曲（其他平台的歌没有汽水 track_id）');
    }
    const isSelf = src === '24bit' || src === 'rezenonance' || src === 'gdstudio' || src === 'lxsource';
    if (isSelf || providerNames.includes(src)) {
      // quality 一起传下去：洛雪选源要按「本次所选音质」评选最高档（命令行 --quality 也生效）
      const override = { unm: { ...unmCfg, sources: [src] }, quality: cfg.quality };
      if (src === '24bit') override.twentyFourBit = { ...(cfg.twentyFourBit || {}), enabled: true };
      if (src === 'rezenonance') override.rezenonance = { ...(cfg.rezenonance || {}), enabled: true };
      if (src === 'gdstudio') override.gdstudio = { ...(cfg.gdstudio || {}), enabled: true };
      if (src === 'lxsource') override.lxSource = { ...(cfg.lxSource || {}), enabled: true };
      let r = null;
      try { r = await timed(`source:${src}`, () => multisource.fallback(song, override)); } catch (e) { officialErr = e; }
      if (r && r.url) {
        return { ...buildResolved(r), source: isSelf ? src : `cross:${r.source || src}`, attempts };
      }
      const why = officialErr ? `：${officialErr.message}` : '';
      const hint = src === 'pyncmd'
        ? '（该源依赖 GD Studio 第三方 API music.gdstudio.xyz，需 VPN；或在设置里勾选「换源请求也走系统代理」）'
        : (src === 'lxsource' ? '（洛雪音源未解出直链：可能所有脚本后端均无该曲，或在设置里换用其它音源脚本）' : '');
      throw new Error(`${src} 未匹配到可用音源${why}${hint}`);
    }
    throw new Error(`未知下载源：${src}`);
  }

  // 3) 自动模式：UNM 兜底（仅网易歌曲，UNM 的 match 以网易 id 为键）
  if (!foreign && unmCfg.enabled !== false) {
    try {
      const r = await timed('unm', () => unm.matchSong(song));
      if (r && r.url) return { ...buildResolved(r), attempts };
    } catch (e) { /* UNM 失败，继续走跨平台兜底 */ }
  }

  // 4) 自动模式：多音源跨平台兜底（酷狗/咪咕/酷我/QQ/B站/24bit）
  // 独立于 UNM 开关：关闭 UNM 只表示不走 UNM 模块，不应连带禁用内置跨平台音源。
  if (unmCfg.crossSource !== false) {
    try {
      const r = await timed('cross', () => multisource.fallback(song, { quality: cfg.quality }));
      if (r && r.url) return { ...buildResolved(r), source: `cross:${r.source}`, attempts };
    } catch (e) { /* 跨平台也失败，继续报错 */ }
  }

  // 试听兜底（仅 allowTrial）：官方只给试听片段且换源全失败时，返回 30s 试听片段而不是抛错。
  // 非黑胶 VIP 账号跟随一起听时，宁可先播试听片段，也不要把这首歌直接跳过。
  if (allowTrial && official && official.url && official.trial) {
    return trialResolved(official, usedLevel, attempts);
  }
  const reason = officialErr ? officialErr.message : (official && official.trial ? '仅试听片段' : '官方无可用链接');
  throw new Error(`无可用音源 (${reason}，UNM 与跨平台音源均未匹配到)`);
}

/** 官方试听片段兜底结果（freeTrialInfo）：带 trial/trialEndMs 标记，preview 据此按片段时长收尾 */
function trialResolved(official, level, attempts) {
  return {
    url: official.url,
    source: 'netease',
    level,
    headers: { Referer: 'https://music.163.com' },
    trial: true,
    trialEndMs: Number(official.trialEndMs) || 30000,
    attempts,
  };
}

/** 由 provider 返回的换源结果构造 downloader 所需的 resolved 结构（含 Referer） */
function buildResolved(r) {
  const headers = {};
  try {
    const host = new URL(r.url).hostname;
    if (host.includes('bilivideo') || host.includes('bilibili')) headers.Referer = 'https://www.bilibili.com/';
    if (host.includes('y.qq.com') || host.includes('qq.com')) headers.Referer = 'https://y.qq.com/';
    if (host.includes('kugou.com')) headers.Referer = 'https://www.kugou.com/';
  } catch (e) {}
  const level = r.quality || (r.br ? `${Math.round(r.br / 1000)}kbps` : 'unm');
  return { url: r.url, source: r.source, level, headers, estMs: r.estMs || 0 };
}

/** 用 ffprobe 读取文件真实时长/标题标签 */
/**
 * 检查文件头是否为已知音频格式，防止把 HTTP 200 返回的 HTML 风控/验证页
 * 当成音频入库（洛雪聚合源偶发：URL 以 .flac 结尾、内容却是百度 baidu_ssp_verify 页面）。
 * 只认常见音频 magic bytes；无法识别一律判为无效，避免假文件入库。
 */
function looksLikeAudio(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    const n = fs.readSync(fd, buf, 0, 16, 0);
    if (n < 4) return false;
    const head = buf.toString('latin1', 0, 12);
    if (head.startsWith('fLaC')) return true;                     // FLAC
    if (head.startsWith('ID3')) return true;                      // MP3 (ID3v2)
    if (buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0) return true;  // MP3 帧同步
    if (head.startsWith('OggS')) return true;                     // OGG
    if (head.startsWith('RIFF') || head.startsWith('FORM')) return true; // WAV / AIFF
    if (n >= 8 && buf.toString('latin1', 4, 8) === 'ftyp') return true;  // M4A/MP4
    if (head.startsWith('MAC ')) return true;                     // APE
    if (head.startsWith('wvpk') || head.startsWith('TTA1')) return true; // WavPack / TTA
    if (buf[0] === 0x30 && buf[1] === 0x26 && buf[2] === 0xB2 && buf[3] === 0x75) return true; // WMA/ASF
    return false; // 其它（含 HTML/JSON/纯文本）一律无效
  } catch (e) {
    return false;
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

function probeFile(filePath) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const ff = spawn(getFFprobe(), [
      '-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { try { ff.kill(); } catch (e) {} finish(null); }, 15000);
    if (ff.stdout) ff.stdout.on('data', (d) => { out += d; });
    ff.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return finish(null);
      try {
        const j = JSON.parse(out);
        const fmt = j.format || {};
        const streams = j.streams || [];
        const st = streams.find((s) => s.codec_type === 'audio') || streams[0] || {};
        finish({
          duration: Number(fmt.duration) || Number(st.duration) || 0,
          tags: fmt.tags || {},
          codec: st.codec_name || '',
          bitRate: Number(fmt.bit_rate) || Number(st.bit_rate) || 0,
          bitsPerSample: Number(st.bits_per_raw_sample) || Number(st.bits_per_sample) || 0,
          sampleRate: Number(st.sample_rate) || 0,
        });
      } catch (e) { finish(null); }
    });
    ff.on('error', () => { clearTimeout(timer); finish(null); });
  });
}

/** 用真实文件信息生成音质标签，如「FLAC 999kbps」「MP3 320kbps」「FLAC 高解析 2116kbps」 */
function actualQuality(probe, filePath, resolved, fallbackDurationMs) {
  const ext = path.extname(filePath || '').slice(1).toLowerCase();
  const codec = String((probe && probe.codec) || '').toLowerCase();
  const bits = Number((probe && probe.bitsPerSample) || 0);
  let br = Number((probe && probe.bitRate) || 0);
  // ffprobe 偶尔拿不到码率（VBR / 刚写完的文件被占用）：按文件大小 ÷ 时长估算，
  // 别退回「请求档位」——那会把 320k 的 mp3 标成 jymaster
  if (!br) {
    try {
      const size = fs.statSync(filePath).size;
      const dur = Number((probe && probe.duration) || 0) || Number(fallbackDurationMs || 0) / 1000;
      if (size && dur) br = Math.round((size * 8) / dur);
    } catch (e) { /* 忽略 */ }
  }
  const kbps = br ? Math.round(br / 1000) : 0;
  const lossless = /flac|alac|ape|pcm|wav/.test(codec) || /^(flac|wav|ape|alac)$/.test(ext);
  const kind = lossless ? 'FLAC'
    : (/mp3|mpeg/.test(codec) || ext === 'mp3') ? 'MP3'
      : (/aac|mp4|m4a/.test(codec) || /^(m4a|aac|mp4)$/.test(ext)) ? 'M4A'
        : String(ext || codec || '音频').toUpperCase();
  const parts = [kind];
  // 高解析（24bit 及以上）单独标出来：qualityRank 里它比普通无损高一档
  if (lossless && bits >= 24) parts.push('高解析');
  if (kbps) parts.push(`${kbps}kbps`);
  else if (resolved && resolved.level) parts.push(String(resolved.level));
  return parts.join(' ');
}

function fmtMs(ms) {
  const s = Math.round((ms || 0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_.·、,，。!！?？'"“”‘’()（）\[\]【】/\\]/g, '');
}

/**
 * 错源校验：UNM 换源常把同名不同曲/翻唱匹配进来。
 * 用真实文件时长和标题跟目标歌曲比对，明显不符就标记为可疑（不自动删，交给用户决定）。
 */
function verifyMatch(song, probe) {
  if (!probe) return null;
  const realMs = probe.duration * 1000;
  const targetMs = song.duration || 0;
  const tags = probe.tags || {};
  const realTitle = tags.title || tags.TITLE || '';
  const nameN = normTitle(song.name);
  const realN = normTitle(realTitle);
  const titleOk = (!nameN || !realN) ? true : (realN.includes(nameN) || nameN.includes(realN));

  if (targetMs && realMs) {
    const diff = Math.abs(realMs - targetMs);
    const tol = Math.max(20000, targetMs * 0.15);
    if (diff > tol) {
      return { suspect: true, reason: `时长不符（原曲 ${fmtMs(targetMs)} / 实际 ${fmtMs(realMs)}）` };
    }
  }
  if (!titleOk && (!targetMs || Math.abs(realMs - targetMs) > 8000)) {
    return { suspect: true, reason: `歌名不符（文件标题：${realTitle || '空'}）` };
  }
  return null;
}

/** 复用音乐库里已有的文件（音质已经最好时用，避免白下几十 MB 还记成失败） */
function reuseOldPayload(song, old, oldAbs, note) {
  return {
    id: song.id,
    name: song.name || old.name || '',
    file: oldAbs,
    rel: old.rel,
    lrcRel: old.lrcRel || '',
    size: old.size || 0,
    source: old.source || '',
    quality: old.quality || '',
    artist: song.artistText || old.artist || '',
    album: song.albumName || old.album || '',
    duration: song.duration || old.duration || 0,
    hasLrc: !!(old.lrcRel || old.hasLrc),
    suspect: false,
    warn: note,
    reused: true,
  };
}

/** 下载单曲。subDir：子文件夹名（专辑名），为空则直接放根目录 */
async function downloadOne(song, index, emitter, signal, subDir = '', opts = {}) {
  const cfg = config.load();
  // 单曲事件都带上 taskId：前端据此把进度归到对应任务卡片。
  // 多个任务并发时（先建一个任务、没跑完又建一个），不能只靠 songId 认领，否则会串台/覆盖。
  const taskId = opts.taskId || '';
  const reqId = opts.reqId || '';
  const emit = (name, payload) => emitter.emit(name, { taskId, ...(reqId ? { reqId } : {}), ...payload });
  const dir = subDir ? path.join(cfg.downloadDir, sanitize(subDir)) : cfg.downloadDir;
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  // 阶段计时：排查「为什么慢」时不用再猜是取链慢还是下载慢
  const timing = { startAt: Date.now() };
  const tResolve = Date.now();
  const resolved = await resolveUrl(song, opts.source, opts.quality);
  timing.resolveMs = Date.now() - tResolve;
  if (Array.isArray(resolved.attempts) && resolved.attempts.length) timing.resolveAttempts = resolved.attempts;
  // 升级下载的兜底：源能给的音质并不比本地高时，直接复用旧文件（别重复下载、更别记成失败）
  const storedOld = song._upgrade ? store.find(song.id) : null;
  if (storedOld) {
    const haveRank = qualityRank(storedOld.quality);
    const gotRank = qualityRank(resolved.level);
    const storedAbs = store.absOf(storedOld.rel);
    if (haveRank > 0 && gotRank > 0 && gotRank <= haveRank && storedAbs && fs.existsSync(storedAbs)) {
      const note = `已是最优音质（${storedOld.quality || '未知'}），保留原文件未重新下载`;
      const payload = reuseOldPayload(song, storedOld, storedAbs, note);
      emit('song-warn', { id: song.id, name: payload.name, reason: note });
      emit('song-done', payload);
      return payload;
    }
  }
  // 下载前预判：换源返回的体积/码率估算出的时长明显短于原曲 -> 是试听片段，直接放弃
  if (resolved.estMs && song.duration && resolved.estMs < song.duration * 0.6) {
    // 清掉该歌的 URL 缓存，让重试时重新换源，而不是反复拿到同一个片段源
    cache.url.clearPrefix(`resolve|${song.id}|`);
    throw new Error(`音源只返回片段（约 ${fmtMs(resolved.estMs)} / ${fmtMs(song.duration)}，来源 ${resolved.source}），已跳过`);
  }
  const base = fmt(cfg.filenameTemplate, song, index);
  let ext = guessExt(resolved.url, null, resolved.level);

  let finalPath = path.join(dir, sanitize(base) + ext);
  const old = song._upgrade ? store.find(song.id) : null;
  const oldAbs = old && store.absOf(old.rel);
  const upgrading = !!(oldAbs && fs.existsSync(oldAbs));
  if (upgrading) {
    // 音质升级先下到同目录的临时文件，确认真的更好才替换旧文件。
    //（旧实现是「先删旧文件再下载」，一旦下载失败/源只有更差的音质，用户原来那首就没了）
    const oldBase = oldAbs.slice(0, -path.extname(oldAbs).length);
    finalPath = `${oldBase}.upgrade${ext}`;
    emit('song-upgrade', { id: song.id, name: song.name, from: old.quality || '', to: resolved.level });
  } else if (!cfg.overwrite && !opts.force && fs.existsSync(finalPath)) {
    // 避免覆盖，加后缀
    let n = 1;
    while (fs.existsSync(path.join(dir, `${sanitize(base)} (${n})${ext}`))) n++;
    finalPath = path.join(dir, `${sanitize(base)} (${n})${ext}`);
  }

  emit('song-start', { id: song.id, name: song.name, index, source: resolved.source, level: resolved.level });

  // 歌词与封面：和音频下载**并行**取。原来是在下载完之后串行请求，
  // 每首要白等 200~800ms（歌词 API + 封面图各一次往返）。
  const outBitrate = Math.floor(Number(cfg.outputBitrate) || 0);
  const wantMeta = !!(cfg.writeMetadata || cfg.embedLyrics || outBitrate > 0);
  const wantLyric = !!(cfg.writeMetadata || cfg.embedLyrics || cfg.exportLrc !== false);
  const tLyric0 = Date.now();
  const lyricP = wantLyric
    ? fetchLyrics(song, { mergeTranslation: cfg.mergeTranslation !== false })
      .then((r) => { timing.lyricFetchMs = Date.now() - tLyric0; return r; })
      .catch(() => { timing.lyricFetchMs = Date.now() - tLyric0; return null; })
    : Promise.resolve(null);
  const coverP = (wantMeta && song.cover) ? downloadCover(song.cover).catch(() => null) : Promise.resolve(null);

  const tDown = Date.now();
  const result = await downloadFile(
    resolved.url,
    finalPath,
    resolved.headers,
    (recv, total) => emit('song-progress', { id: song.id, received: recv, total }),
    signal,
    { taskBucket: opts.taskBucket }
  ).catch((e) => {
    // F2：失败时**保留** .part 与元数据，下一次重试/任务继续可以从断点接着下。
    // 只有「确认是坏数据」（下面的 HTML/片段校验）才调用 net.clearPart() 丢弃残件。
    throw e;
  });
  timing.downloadMs = Date.now() - tDown;
  timing.ranged = !!result.ranged;
  timing.parts = result.parts || 1;
  timing.resumedFrom = result.resumedFrom || 0;
  if (result.resumed) logger.child('download').info(`断点续传：${song.name} · 从 ${result.resumedFrom} 字节继续`);
  if (result.segmentFallback) {
    logger.child('download').debug(`分片回落到单流：${song.name} · ${result.segmentFallback}`);
  }

  // 如果扩展名猜错（比如拿到的是 m4a 却命名 mp3），尝试按 content-type 修正
  const realExt = guessExt(resolved.url, result.contentType, resolved.level);
  if (realExt !== ext) {
    const newPath = finalPath.slice(0, -ext.length) + realExt;
    try { fs.renameSync(finalPath, newPath); finalPath = newPath; ext = realExt; } catch (e) {}
  }

  // 错源校验必须在写入我们自己的元信息之前做：
  // 写入后 title 一定等于目标歌名，按标题比对就永远“正确”了。
  // probe 同时用来算「真实音质」（库里 quality 字段要靠它，别拿请求档位冒充实际音质）
  // 刚下完的文件偶尔会被占用/缓存，ffprobe 第一次可能读不出来，隔一下再试一次
  const tProbe = Date.now();
  let probe = await withProc(() => probeFile(finalPath));
  if (!probe) {
    await new Promise((r) => setTimeout(r, 400));
    probe = await withProc(() => probeFile(finalPath));
  }
  timing.probeMs = Date.now() - tProbe;

  // 内容真实性校验：部分音源（尤其洛雪聚合源）会返回 HTTP 200 的 HTML 风控/验证页，
  // URL 以 .flac 结尾时 guessExt 会把它存成 .flac，probe 也解析不出时长（duration=0），
  // 导致片段校验和错源校验都被跳过、假文件被当成成功下载入库。这里双重校验：
  // 1) 文件头 magic bytes 必须是已知音频格式；2) ffprobe 必须能解析出有效时长。
  if (!looksLikeAudio(finalPath) || !probe || !probe.duration) {
    try { fs.unlinkSync(finalPath); } catch (e) { /* ignore */ }
    net.clearPart(finalPath);   // 这份残件是验证页/坏数据，不能留给下次续传
    // 清掉该歌的 URL 缓存 + 记录错源黑名单，让重试换源而非反复命中同一个验证页源
    cache.url.clearPrefix(`resolve|${song.id}|`);
    const srcName = String(resolved.source || '').replace(/^cross:/, '');
    if (srcName && srcName !== 'netease') unm.blacklistSource(song.id, srcName);
    throw new Error(`音源返回的不是有效音频（可能是风控验证页/损坏文件，来源 ${resolved.source}），已删除并换源`);
  }

  // 片段兜底：真下下来才发现只有几十秒（试听/广告片段），删掉并报错，别留假成品
  if (probe && probe.duration && song.duration && probe.duration * 1000 < song.duration * 0.6) {
    try { fs.unlinkSync(finalPath); } catch (e) { /* ignore */ }
    net.clearPart(finalPath);   // 片段源留下的残件也不能续
    // 清掉该歌的 URL 缓存：这个源已被证实是片段，重试时应当换源而非复用同一坏链接
    cache.url.clearPrefix(`resolve|${song.id}|`);
    throw new Error(`音源只返回片段（${fmtMs(probe.duration * 1000)} / ${fmtMs(song.duration)}，来源 ${resolved.source}），已删除`);
  }

  // 以下载后的真实音质为准（不信「请求的音质档位」：jymaster 也可能只给到 999kbps 的 flac）
  const actualLabel = actualQuality(probe, finalPath, resolved, song.duration);
  if (upgrading) {
    const newRank = qualityRank(actualLabel);
    const oldRank = qualityRank(old.quality);
    if (newRank > 0 && oldRank > 0 && newRank <= oldRank) {
      // 下到的并不比原来好：删掉临时文件，旧文件原封不动留着
      try { fs.unlinkSync(finalPath); } catch (e) { /* ignore */ }
      net.clearPart(finalPath);
      const note = `已是最优音质（${old.quality || '未知'}），保留原文件未替换`;
      const payload = reuseOldPayload(song, old, oldAbs, note);
      emit('song-warn', { id: song.id, name: payload.name, reason: note });
      emit('song-done', payload);
      return payload;
    }
    // 确实更好：这时候才删旧音频 + 旧 .lrc，把临时文件改成正式文件名
    try { fs.unlinkSync(oldAbs); } catch (e) { /* ignore */ }
    const oldLrcAbs = old.lrcRel ? store.absOf(old.lrcRel) : null;
    if (oldLrcAbs && oldLrcAbs !== oldAbs) { try { fs.unlinkSync(oldLrcAbs); } catch (e) { /* ignore */ } }
    const upgradedPath = oldAbs.slice(0, -path.extname(oldAbs).length) + ext;
    try { fs.renameSync(finalPath, upgradedPath); finalPath = upgradedPath; } catch (e) { /* 换名失败就沿用临时名 */ }
  }

  // 歌词/封面在下载期间已经并行取好了，这里只是收口（不再是串行等待）
  const tLyricWait = Date.now();
  const lyrics = await lyricP;
  timing.lyricWaitMs = Date.now() - tLyricWait;
  const cover = await coverP;
  const tInject = Date.now();
  if (wantMeta) {
    const injectedPath = await withProc(() => injectMetadata(finalPath, song, cover, lyrics));
    if (injectedPath && injectedPath !== finalPath) finalPath = injectedPath;
  }
  timing.injectMs = Date.now() - tInject;
  if (cover) { try { fs.unlinkSync(cover); } catch (e) {} }

  // FLAC 尾部残帧清理：波点/洛雪这类第三方源的 FLAC 末尾常挂几十字节残片，
  // 音频本身完整（STREAMINFO 的 MD5 对得上），但 ffmpeg / 车载 / DJ 软件会在结尾报
  // `invalid sync code`，看起来像文件坏了。只在检测到问题时重封装，属无损整理；
  // 修复失败也不影响这次下载（文件照常入库）。
  if (/\.flac$/i.test(finalPath)) {
    const tTail = Date.now();
    const tail = await withProc(() => flacTail.cleanIfNeeded(finalPath));
    timing.tailFixMs = Date.now() - tTail;
    if (tail && tail.touched) {
      logger.child('download').info(
        `已清理尾部残帧：${path.basename(finalPath)}（${tail.before} → ${tail.after} 字节）`,
      );
    } else if (tail && tail.reason && !['ok', 'not-flac', 'missing'].includes(tail.reason)) {
      logger.child('download').warn(`尾部残帧未修复：${path.basename(finalPath)} — ${tail.reason}`);
    }
  }

  // 导出独立 .lrc 文件
  if (cfg.exportLrc !== false) exportLrcFile(finalPath, song, lyrics);

  // F7：可选把 AMLL TTML DB 的逐词歌词同名落盘（默认关，避免每首多等一次网络）
  if (cfg.preview && cfg.preview.exportTtml && /^\d+$/.test(String(song.id))) {
    try {
      const tw = await ttmlDb.fetchFor(song.id, {
        mirrors: cfg.preview.ttmlMirrors,
        timeoutMs: cfg.preview.ttmlTimeoutMs,
      });
      if (tw) {
        const ttmlPath = finalPath.replace(/\.[^.\\/]+$/, '.ttml');
        fs.writeFileSync(ttmlPath, tw.raw, 'utf8');
        logger.child('download').debug(`逐词歌词已落盘：${path.basename(ttmlPath)}`);
      }
    } catch (e) { /* 取词失败不影响下载 */ }
  }

  // 相对 downloadDir 的路径，供前端「存到手机」下载使用
  const rel = path.relative(cfg.downloadDir, finalPath).replace(/\\/g, '/');
  const lrcPath = finalPath.replace(/\.[^.]+$/, '') + '.lrc';
  const lrcRel = (cfg.exportLrc !== false && fs.existsSync(lrcPath))
    ? path.relative(cfg.downloadDir, lrcPath).replace(/\\/g, '/') : '';

  // 错源校验：时长/标题明显不符时标记可疑
  let suspect = false;
  let warn = '';
  if (cfg.verifyMatch !== false) {
    // 复用元信息注入之前取得的 probe：写入后 title 变成目标歌名，标题比对会失效
    const verdict = verifyMatch(song, probe);
    if (verdict && verdict.suspect) {
      suspect = true;
      warn = verdict.reason;
      // 把「歌 + 源」记入错源黑名单：这个源对本曲返回的是错版（时长/歌名不符），
      // 重下/重试时 unm.matchSong 会跳过它，改试下一个源，不再反复命中同一错误版本。
      const srcName = String(resolved.source || '').replace(/^cross:/, '');
      if (srcName) unm.blacklistSource(song.id, srcName);
      emit('song-warn', { id: song.id, name: song.name, reason: warn });
    }
  }

  const payload = {
    id: song.id, name: song.name, file: finalPath, rel, lrcRel,
    size: (() => { try { return fs.statSync(finalPath).size; } catch (_) { return result.total; } })(),
    source: resolved.source, quality: actualLabel, level: resolved.level,
    artist: song.artistText || '', album: song.albumName || '', duration: song.duration || 0,
    hasLrc: !!(lyrics && lyrics.lrc),
    // 歌词来自哪家（汽水歌用汽水词，便于在库里核对）
    lyricSource: (lyrics && (lyrics.source || (song._platform === 'netease' ? 'netease' : ''))) || '',
    ...(reqId ? { reqId } : {}),
    suspect, warn,
    timing: { ...timing, totalMs: Date.now() - timing.startAt },
  };
  emit('song-done', payload);
  return payload;
}

/** 「音质」字段只写了请求档位/码率的老记录（jymaster、exhigh、999kbps、MP3 jymaster…），
 *  和文件实际内容经常对不上，会让「要不要升级音质」判断失准。这里按真实文件重算一次。 */
const BARE_QUALITY = /^(jymaster|jyeffect|hires|lossless|exhigh|standard|sky|24bit(?:-\d+)?|\d+\s*kbps)$/i;
const LEVEL_IN_LABEL = /(^|\s)(jymaster|jyeffect|hires|lossless|exhigh|standard|sky|24bit(?:-\d+)?)(\s|$)/i;

function isCoarseQuality(q) {
  return !q || BARE_QUALITY.test(q) || LEVEL_IN_LABEL.test(q);
}

async function relabelLibrary(limit = 150) {
  let fixed = 0;
  let checked = 0;
  for (const it of store.list()) {
    if (checked >= limit) break;
    const quality = String(it.quality || '').trim();
    if (!isCoarseQuality(quality)) continue;
    const abs = store.absOf(it.rel);
    if (!abs || !fs.existsSync(abs)) continue;
    checked++;
    const probe = await withProc(() => probeFile(abs));
    if (!probe) continue;
    const label = actualQuality(probe, abs, { level: quality }, it.duration);
    if (!label || label === quality) continue;
    store.upsert({ ...it, quality: label });
    fixed++;
  }
  return fixed;
}

/** 同一个 song.id 的下载串行化：多任务并发时避免两个写流同时写同一个 .part 文件互相踩坏 */
const SONG_LOCKS = new Map();
async function withSongLock(id, fn) {
  const key = String(id);
  const prev = SONG_LOCKS.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  const tail = prev.catch(() => {}).then(() => mine);
  SONG_LOCKS.set(key, tail);
  try {
    await prev.catch(() => {});
    return await fn();
  } finally {
    release();
    tail.then(() => { if (SONG_LOCKS.get(key) === tail) SONG_LOCKS.delete(key); });
  }
}

/**
 * F2：任务快照的持久化形状。只写可 JSON 化的字段，运行时对象（abortController、
 * rateLimiter、emitter）一律不落盘；song 里的 _raw 只是普通对象，保留给换源链用。
 */
function serializeTask(t) {
  return {
    id: t.id, label: t.label, songs: t.songs || [], subDir: t.subDir || '',
    total: t.total || 0, done: t.done || 0, failed: t.failed || 0,
    results: (t.results || []).slice(0, 500), errors: (t.errors || []).slice(0, 500),
    skipped: t.skipped || [], duplicates: t.duplicates || 0,
    force: !!t.force, source: t.source || '', quality: t.quality || '',
    album: !!t.album, noCover: !!t.noCover, noVerify: !!t.noVerify,
    covers: t.covers || 0, verify: t.verify || null, reqId: t.reqId || '',
    status: t.status || 'running', startedAt: t.startedAt || Date.now(),
    finishedAt: t.finishedAt || 0, interruptedAt: t.interruptedAt || 0,
    processedIds: t.processedIds || [], rateKbps: t.rateKbps || { global: 0, perTask: 0 },
    concurrency: t.concurrency || 0,
  };
}

/**
 * 批量下载任务。返回 taskId，进度通过 emitter 推送。
 */
class DownloadManager {
  constructor() {
    this.emitter = new EventEmitter();
    this.tasks = new Map();
    this.counter = 0;
    // 上次没跑完的任务改标 interrupted，留在列表里等用户点「继续」
    taskStore.markInterruptedOnStartup();
    for (const rec of taskStore.loadAll()) {
      const task = { ...rec, abortController: new AbortController() };
      this.tasks.set(task.id, task);
    }
  }

  /** 持久化当前快照（进度事件走防抖，状态切换立即写） */
  _persist(task, immediate = false) {
    const rec = serializeTask(task);
    if (immediate) taskStore.save(rec);
    else taskStore.saveDebounced(rec);
  }

  /**
   * songs: 归一化歌曲数组；subDir: 子文件夹名（整专辑下载时传专辑名）
   * opts.force: 忽略「已下载」记录，强制重下
   * opts.source: 指定下载源；空 = 自动源链
   * opts.quality: 本次音质；空 = 全局设置
   * 已下载歌曲若本次目标音质更高，则不跳过，下载后直接覆盖原文件。
   */
  createTask(songs, label = '批量下载', subDir = '', opts = {}) {
    const cfg = config.load();
    const force = !!opts.force;
    const source = String(opts.source || '').trim();
    const quality = String(opts.quality || '').trim();
    const effectiveCfg = quality ? { ...cfg, quality } : cfg;
    const skipEnabled = cfg.skipDownloaded !== false && !force;

    const seen = new Set();
    const queue = [];
    const skipped = [];
    let duplicates = 0;

    for (const s of songs || []) {
      const key = String(s.id);
      if (seen.has(key)) { duplicates++; continue; }
      seen.add(key);
      const exists = store.has(key);
      let item = s;
      if (exists) {
        const old = store.find(key);
        const want = targetQualityRank(effectiveCfg, source);
        const have = qualityRank(old && old.quality);
        if (want > have && !force) {
          // 音质升级：不跳过，downloadOne 会先下到临时文件、确认更好再替换
          item = { ...s, _upgrade: true };
        } else if (skipEnabled) {
          skipped.push({ id: s.id, name: s.name, reason: '已下载' });
          continue;
        }
      }
      queue.push(item);
    }

    const taskId = `task_${Date.now()}_${++this.counter}`;
    const task = {
      id: taskId, label, songs: queue, subDir, total: queue.length,
      done: 0, failed: 0, results: [], errors: [],
      skipped, duplicates, force, source, quality,
      // album：整专辑下载（专辑页 / 歌手下全部专辑 / CLI --album）。
      // 这类任务即使没开 dynamicCover.enabled 也会去抓动态封面（详见 _run 里的 wantCover）。
      album: !!opts.album,
      // 显式关掉动态封面（CLI --no-cover / 前端 extra），优先级高于 enabled 与 autoAlbum
      noCover: opts.cover === false,
      // 显式关掉下载后自检（CLI --no-verify / 前端 extra），优先级高于 songSync.auto
      noVerify: opts.verify === false,
      covers: 0,
      // 下载后自检的进度（null = 没跑过）。前端第二根进度条读这个。
      verify: null,
      // 发起该任务的 HTTP 请求号（server 中间件 req.id）：日志/事件可据此串联链路
      reqId: String(opts.reqId || ''),
      // F2：已处理（成功或失败）的歌曲 id，续传时用来算剩余队列
      processedIds: [],
      status: 'running', startedAt: Date.now(),
      abortController: new AbortController(),
    };
    this.tasks.set(taskId, task);
    this._persist(task, true);

    if (!queue.length) {
      // 全部命中已下载记录：直接结束，前端提示“跳过 N 首”
      task.status = 'finished';
      task.finishedAt = Date.now();
      this._persist(task, true);
      setTimeout(() => this._emitTask(task, 'task-finished', this.publicTask(task)), 0);
      return taskId;
    }

    this._run(task);
    return taskId;
  }

  async _run(task) {
    const cfg = config.load();
    // F1：每个任务一只独立配额桶；全局桶在 downloadFile() 里按配置热重载
    const taskBucket = new TokenBucket((cfg.download || {}).perTaskKbps);
    task.rateKbps = {
      global: Number((cfg.download || {}).maxKbps) || 0,
      perTask: Number((cfg.download || {}).perTaskKbps) || 0,
    };
    // 默认并发 6（原来 4）：4 个 worker 里经常有 1~2 个卡在 ffprobe/ffmpeg 子进程上，
    // 带宽其实是闲着的；提到 6 能把瀑布流补满，同时仍在 CDN 的宽松范围内。
    const concurrency = Math.max(1, Math.min(16, Number(cfg.concurrency) || 6));
    task.concurrency = concurrency;
    // 取链预取：解析 URL（官方降级链 / UNM 换源）是延迟大头，单首 0.3~8s。
    // 提前给队首几首并发解析，worker 轮到自己时 URL 往往已经就绪（cache.url 自带单飞）。
    const prefetch = Math.max(0, Math.min(16,
      Number.isFinite(Number(cfg.prefetch)) ? Number(cfg.prefetch) : concurrency));
    const maxRetries = Math.max(0, Math.min(5, Number.isFinite(Number(cfg.retries)) ? Number(cfg.retries) : 2));
    // 动态封面要不要顺手抓：单曲批量看 enabled；整专辑看 autoAlbum（默认开）。
    // provider 设成 none 表示「别抓」，这时候连开关都不看。
    const dcCfg = cfg.dynamicCover || {};
    const wantCover = !task.noCover && dcCfg.provider !== 'none'
      && !!(dcCfg.enabled || (task.album && dcCfg.autoAlbum !== false));
    if (wantCover) logger.child('download').info(`本任务会顺带抓动态封面（${task.album ? '整专辑' : '按设置'}）`);
    // 抓封面的 promise 都挂这儿：任务结束时等一下（最多 45s），不然「任务完成」先报出来、
    // 封面还在后台偷偷抓，前端看到的数字永远对不上
    const coverJobs = [];
    const queue = [];
    // 给每首歌编号（沿用原始顺序，跳过的不占进度）
    // 单曲可带 _subDir（批量下多张专辑时，每首落到各自专辑文件夹）
    task.songs.forEach((s, i) => queue.push({ song: s, index: i + 1, subDir: s._subDir || task.subDir }));
    this._emitTask(task, 'task-start', this.publicTask(task));

    // 取链预取（滑动窗口）：每从队首取走一首，就把接下来几首的解析也提前发起。
    // cache.url 自带单飞，重复调用不会真的重复请求；关闭时 prefetch=0 直接返回。
    const warm = () => {
      if (!prefetch || task.status !== 'running') return;
      const n = Math.min(prefetch, queue.length);
      for (let i = 0; i < n; i++) {
        const s = queue[i] && queue[i].song;
        if (s) Promise.resolve().then(() => resolveUrl(s, task.source, task.quality)).catch(() => {});
      }
    };
    warm();

    const runSong = async (song, index, subDir) => {
      // 同一首歌可能同时也被另一个任务下载（多任务并发）：进来时如果库里已经有了，
      // 说明刚才那个任务已经下好了，直接复用，别再下一遍（否则会出现「同一首多个副本」或写坏文件）
      if (!task.force && !song._upgrade) {
        const old = store.find(song.id);
        const oldAbs = old && store.absOf(old.rel);
        if (old && oldAbs && fs.existsSync(oldAbs)) {
          const note = '同一首歌已在另一任务中完成，直接复用';
          const payload = reuseOldPayload(song, old, oldAbs, note);
          this._emitTask(task, 'song-warn', { taskId: task.id, id: song.id, name: payload.name, reason: note });
          this._emitTask(task, 'song-done', { taskId: task.id, ...payload });
          return payload;
        }
      }
      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (task.status !== 'running') break;
        try {
          return await downloadOne(song, index, this.emitter, task.abortController.signal, subDir, {
            force: task.force, source: task.source, quality: task.quality, taskId: task.id, reqId: task.reqId,
            taskBucket,
          });
        } catch (e) {
          lastErr = e;
          if (task.status !== 'running' || attempt === maxRetries) break;
          this._emitTask(task, 'song-retry', { taskId: task.id, id: song.id, name: song.name, attempt: attempt + 1, error: e.message });
          await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        }
      }
      throw lastErr || new Error('已取消');
    };

    const worker = async () => {
      while (queue.length && task.status === 'running') {
        const item = queue.shift();
        warm();
        const { song, index, subDir } = item;
        try {
          // 同一个 song.id 串行下载：两个任务同时下同一首会写同一个 .part 文件，互相踩坏
          const r = await withSongLock(song.id, () => runSong(song, index, subDir));
          task.results.push(r);
          task.done++;
          task.processedIds.push(String(song.id));
          store.upsert({
            id: song.id, name: song.name, artist: song.artistText, album: song.albumName,
            rel: r.rel, lrcRel: r.lrcRel, size: r.size, source: r.source,
            quality: r.quality, duration: song.duration, suspect: r.suspect, warn: r.warn,
            lyricSource: r.lyricSource,
          });
          // 动态封面：入库之后顺手补一张（要 cookie/token，抓不到只记 debug 日志，
          // 绝不影响这次下载的成败 —— 动态封面本来就是锦上添花）
          if (wantCover) {
            try {
              const job = require('./dynamic-cover').fetchFor({
                id: song.id, name: song.name,
                artistText: song.artistText || '', albumName: song.albumName || '',
                duration: song.duration || 0,
              }).then((cr) => {
                if (cr && cr.ok && !cr.skipped) {
                  task.covers = (task.covers || 0) + 1;
                  this._emitTask(task, 'song-cover', { taskId: task.id, id: song.id, name: song.name, provider: cr.provider, bytes: cr.bytes });
                }
              }).catch(() => {});
              coverJobs.push(job);
            } catch (e) { /* 模块加载失败也不管 */ }
          }
        } catch (e) {
          // 任务被取消导致的提前退出不算失败
          if (task.status !== 'running') continue;
          task.failed++;
          task.processedIds.push(String(song.id));
          task.errors.push({ id: song.id, name: song.name, error: e.message });
          this._emitTask(task, 'song-error', {
            taskId: task.id,
            id: song.id, name: song.name, error: e.message,
            artist: song.artistText || '', album: song.albumName || '',
            source: task.source || '', duration: song.duration || 0,
          });
        }
        this._emitTask(task, 'task-progress', this.publicTask(task));
        this._persist(task);   // 防抖写盘：崩溃时最多丢 500ms 内的进度
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));

    // 等封面收尾（最多 45s）：抓不到的本来就会静默失败，这里只为了让 covers 计数准确
    if (coverJobs.length) {
      const tCover = Date.now();
      await Promise.race([
        Promise.allSettled(coverJobs),
        new Promise((r) => setTimeout(r, 45000)),
      ]);
      logger.child('download').info(`动态封面：${task.covers || 0}/${coverJobs.length} 首已就绪（${((Date.now() - tCover) / 1000).toFixed(1)}s）`);
    }

    // ===== 下载后自检（todo 第 3 条）=====
    // 只检这次真正落盘的文件：跳过的不检（库里本来就有）、复用的不检（文件没动过）。
    // 软失败：自检超时/进程崩/取消，都只写日志，不改变「下载完成」这个结论。
    const ssCfg = cfg.songSync || {};
    const verifyFiles = task.results.map((r) => r && r.file).filter(Boolean);
    const wantVerify = !task.noVerify && ssCfg.auto !== false
      && task.status === 'running' && verifyFiles.length > 0;
    if (wantVerify) {
      task.verify = { total: verifyFiles.length, done: 0, status: 'running', counts: null, error: null };
      this._emitTask(task, 'task-verify', this.publicTask(task));
      const tVerify = Date.now();
      const vr = await songSync.run(verifyFiles, {
        apply: ssCfg.apply === true,
        offline: ssCfg.offline === true,
        timeoutMs: Math.max(30, Number(ssCfg.timeoutSec) || 240) * 1000,
        signal: task.abortController.signal,
        onStep: (s) => {
          if (!task.verify) return;
          task.verify.done = Number(s.i) || task.verify.done;
          task.verify.last = s.rel;
          this._emitTask(task, 'task-verify', this.publicTask(task));
        },
      });
      task.verify = {
        ...task.verify,
        status: vr.ok ? 'finished' : 'failed',
        done: vr.ok ? task.verify.total : (vr.done || task.verify.done),
        counts: vr.counts || {},
        tagFixed: vr.tagFixed || 0,
        lrcFixed: vr.lrcFixed || 0,
        error: vr.error || null,
      };
      this._emitTask(task, 'task-verify', this.publicTask(task));
      const brief = Object.entries(vr.counts || {}).map(([k, v]) => `${k} ${v}`).join(' / ');
      logger.child('verify').info(
        `下载后自检：${task.verify.done}/${task.verify.total} 首 · 用时 ${((Date.now() - tVerify) / 1000).toFixed(1)}s`
        + (vr.ok ? ` · ${brief || '全部正常'}` : ` · 失败：${vr.error}`)
        + (vr.tagFixed || vr.lrcFixed ? ` · 已修 标签 ${vr.tagFixed} 首 / 歌词 ${vr.lrcFixed} 个` : ''),
      );
    }

    if (task.status === 'running') task.status = 'finished';
    task.finishedAt = Date.now();
    this._persist(task, true);
    // 任务级统计：排查「为什么这批慢」时先看这行（平均速度、各阶段占比）
    try {
      const secs = Math.max(0.1, (task.finishedAt - task.startedAt) / 1000);
      const bytes = task.results.reduce((a, r) => a + (Number(r.size) || 0), 0);
      const ts = summarizeTaskTiming(task);
      const a = ts.avg;
      logger.child('download').info(
        `任务完成 ${task.done}/${task.total}（失败 ${task.failed}）· 用时 ${secs.toFixed(1)}s`
        + ` · ${(bytes / 1048576 / secs).toFixed(2)} MB/s · 并发 ${concurrency}`
        + (ts.count ? ` · 单首均 取链 ${a.resolveMs}ms / 下载 ${a.downloadMs}ms / 校验 ${a.probeMs}ms / 注入 ${a.injectMs}ms`
          + ` / 歌词拉取 ${a.lyricFetchMs}ms / 歌词等待 ${a.lyricWaitMs}ms` : '')
        + (ts.ranged ? ` · 分片 ${ts.ranged} 首` : '')
        + (ts.attempts.length ? ` · 换源耗时：${ts.attempts.slice(0, 3)
          .map((x) => `${x.label} ${x.avgMs}ms(${x.ok}/${x.count})`).join(' > ')}` : ''),
      );
    } catch (e) { /* 统计失败不影响任务 */ }
    this._emitTask(task, 'task-finished', this.publicTask(task));
  }

  /** 统一发事件：自动带上任务的 reqId（链路追踪），原有字段不动 */
  _emitTask(task, event, data) {
    const reqId = task && task.reqId;
    this.emitter.emit(event, { ...(reqId ? { reqId } : {}), ...(data || {}) });
  }

  publicTask(t) {
    return {
      id: t.id, label: t.label, total: t.total, done: t.done, failed: t.failed,
      reqId: t.reqId || '',
      concurrency: t.concurrency || 0, status: t.status, results: t.results, errors: t.errors,
      subDir: t.subDir || '',
      skipped: t.skipped, duplicates: t.duplicates, force: t.force,
      source: t.source || '', quality: t.quality || '',
      // 下载限速快照（kbps）：前端据此显示「限速中」
      rateKbps: t.rateKbps || { global: 0, perTask: 0 },
      // 整专辑任务 + 已抓到多少张动态封面（前端卡片可以显示「🎞 6/12」）
      album: !!t.album, covers: t.covers || 0,
      // 下载后自检进度：{ total, done, status: 'running'|'finished'|'failed', counts, tagFixed, lrcFixed, error }
      verify: t.verify || null,
      startedAt: t.startedAt, finishedAt: t.finishedAt, interruptedAt: t.interruptedAt || 0,
      // F2：运行结束但还有没处理的歌，允许「继续未完成的任务」
      resumable: (t.status !== 'running')
        && (t.songs || []).some((s) => !(t.processedIds || []).includes(String(s.id))),
    };
  }

  get(taskId) {
    const t = this.tasks.get(taskId);
    return t ? this.publicTask(t) : null;
  }

  list() {
    return Array.from(this.tasks.values()).map((t) => this.publicTask(t));
  }

  cancel(taskId) {
    const t = this.tasks.get(taskId);
    if (t && t.status === 'running') {
      t.status = 'cancelled';
      t.finishedAt = Date.now();
      t.abortController.abort();
      this._persist(t, true);
      return true;
    }
    return false;
  }

  /**
   * F2：从落盘快照继续一个未完成任务。
   * 只跑没处理过的歌；已入库的歌在 worker 里还会被 store 再挡一次（双保险）。
   */
  resume(taskId) {
    const t = this.tasks.get(taskId);
    if (!t || t.status === 'running') return false;
    const rec = serializeTask(t);
    const done = new Set(rec.processedIds || []);
    const remaining = (rec.songs || []).filter((s) => !done.has(String(s.id)));
    if (!remaining.length) return false;
    const resumed = {
      ...rec,
      songs: remaining,
      processedIds: [...done],
      status: 'running',
      finishedAt: 0,
      interruptedAt: 0,
      abortController: new AbortController(),
    };
    this.tasks.set(taskId, resumed);
    this._persist(resumed, true);
    this._emitTask(resumed, 'task-start', this.publicTask(resumed));
    this._run(resumed).catch((e) => {
      logger.child('download').warn(`续传任务异常：${taskId} · ${e.message}`);
      resumed.status = 'interrupted';
      this._persist(resumed, true);
    });
    return true;
  }

  remove(taskId) {
    const t = this.tasks.get(taskId);
    if (t && t.status === 'running') return false;
    this.tasks.delete(taskId);
    taskStore.remove(taskId);
    return true;
  }
}

/** 只改歌词标签，不动音频流（用于歌词偏移校准后回写） */
function rewriteLyricTag(filePath, lrcText) {
  return new Promise((resolve) => {
    const ext = path.extname(filePath);
    const tmp = filePath.slice(0, -ext.length) + '.lrctag' + ext;
    const args = ['-y', '-i', filePath, '-map', '0', '-c', 'copy', '-id3v2_version', '3',
      '-metadata', `lyric=${lrcText}`,
      '-metadata', `LYRICS=${lrcText}`,
      '-metadata', `UNSYNCEDLYRICS=${lrcText}`,
      tmp];
    const ff = spawn(getFFmpeg(), args, { stdio: 'ignore' });
    let done = false;
    const abort = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ff.kill(); } catch (_) {}
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
      resolve(false);
    };
    const timer = setTimeout(abort, 120000);
    ff.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) fs.renameSync(tmp, filePath);
        else if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch (e) { /* ignore */ }
      resolve(code === 0);
    });
    ff.on('error', abort);
  });
}

/** 拼接 .lrc 文件内容（头部信息 + 正文） */
function buildLrcFile(info, body) {
  const header = [
    `[ar:${info.artist || ''}]`,
    `[ti:${info.name || ''}]`,
    `[al:${info.album || ''}]`,
    `[by:${info.by || 'NeteaseDownloader'}]`,
    '[offset:0]',
  ];
  return `${header.join('\n')}\n${body || ''}`;
}

/**
 * 汇总任务耗时：把每首歌的 timing.resolveAttempts 按音源聚合，
 * 给出「哪个源最慢 / 成功率多少」，供任务完成日志与 /jobs 详情共用。
 */
function summarizeTaskTiming(task) {
  const results = (task && task.results) || [];
  const timed = results.filter((r) => r && r.timing);
  const avg = (k) => (timed.length
    ? Math.round(timed.reduce((a, r) => a + (Number(r.timing[k]) || 0), 0) / timed.length)
    : 0);
  const byLabel = new Map();
  for (const r of timed) {
    for (const a of (Array.isArray(r.timing.resolveAttempts) ? r.timing.resolveAttempts : [])) {
      const label = String((a && a.label) || 'unknown');
      const cur = byLabel.get(label) || { label, count: 0, ok: 0, ms: 0, error: '' };
      cur.count++;
      cur.ok += a.ok ? 1 : 0;
      cur.ms += Number(a.ms) || 0;
      if (!a.ok && a.error && !cur.error) cur.error = String(a.error).slice(0, 80);
      byLabel.set(label, cur);
    }
  }
  const attempts = [...byLabel.values()]
    .map((a) => ({ ...a, avgMs: Math.round(a.ms / a.count) }))
    .sort((a, b) => b.avgMs - a.avgMs);
  return {
    count: timed.length,
    avg: {
      resolveMs: avg('resolveMs'), downloadMs: avg('downloadMs'), probeMs: avg('probeMs'),
      injectMs: avg('injectMs'), tailFixMs: avg('tailFixMs'), totalMs: avg('totalMs'),
      lyricFetchMs: avg('lyricFetchMs'), lyricWaitMs: avg('lyricWaitMs'),
    },
    attempts,
    ranged: timed.filter((r) => r.timing.ranged).length,
  };
}

module.exports = {
  DownloadManager, serializeTask, summarizeTaskTiming, sanitize, fmt, resolveUrl, downloadOne,
  probeFile, rewriteLyricTag, buildLrcFile, relabelLibrary, actualQuality, guessExt,
};
