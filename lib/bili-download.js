/**
 * B 站音乐下载队列
 *
 * 单曲流程：
 *   解析 cid → WBI playurl 取音频流（FLAC/杜比 优先，其次 192K/132K/64K）
 *   → 下载到临时文件（多 CDN 自动容错 + 实时进度）
 *   → 自动元数据匹配（网易云搜索打分）→ 可选用户指定歌曲
 *   → ffmpeg 转 MP3 + 封面 + 歌词标签 + .lrc
 *   → 写库（data/bili-library.json）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const bili = require('./bili');
const biliMeta = require('./bili-meta');
const library = require('./bili-library');
const config = require('./config');

const UA = bili.UA;
const REFERER = bili.REFERER;

function safeName(name) {
  return String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim() || 'untitled';
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function extOf(audio) {
  if (audio.ext) return audio.ext;
  const u = String(audio.url || '').split('?')[0].toLowerCase();
  if (u.endsWith('.flac')) return '.flac';
  return '.m4a';
}

/** 多地址依次尝试，边下边报进度 */
async function fetchToFile(urls, dest, onProgress, signal) {
  const list = [...new Set((urls || []).filter(Boolean))];
  if (!list.length) throw new Error('没有可用的音频地址');
  const errors = [];
  for (const url of list) {
    if (signal && signal.aborted) throw new Error('已取消');
    let received = 0;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: REFERER },
        signal,
        redirect: 'follow',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length')) || 0;
      const file = fs.createWriteStream(dest);
      const readable = Readable.fromWeb(res.body);
      readable.on('data', (chunk) => {
        received += chunk.length;
        if (onProgress) onProgress(received, total);
      });
      await pipeline(readable, file);
      if (!received) throw new Error('空响应');
      return { size: received, host: new URL(url).host };
    } catch (e) {
      try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch (_) { /* ignore */ }
      if (signal && signal.aborted) throw new Error('已取消');
      errors.push(`${(() => { try { return new URL(url).host; } catch (_) { return url.slice(0, 30); } })()}: ${e.message}`);
    }
  }
  throw new Error(`所有音频节点都失败（${errors.join(' | ')}）`);
}

class BiliDownloadManager {
  constructor() {
    this.tasks = [];
    this.seq = 0;
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(50);
  }

  /**
   * @param {object[]} items [{bvid, cid?, title, cover, duration, upper, favName, page?}]
   * @param {object} opts {label, force, concurrency, metaById:{bvid:songId}, skipDownloaded}
   */
  createTask(items, opts = {}) {
    const cfg = config.load();
    const task = {
      id: `bili-${Date.now()}-${++this.seq}`,
      label: opts.label || 'B 站下载',
      total: items.length,
      done: 0,
      failed: 0,
      skipped: 0,
      concurrency: Math.max(1, Math.min(4, Number(opts.concurrency) || 2)),
      force: !!opts.force,
      items: items.map((it) => ({ ...it, status: 'pending', error: '', rel: '', progress: 0 })),
      metaById: opts.metaById || {},
      skipDownloaded: opts.skipDownloaded !== false,
      folderByFav: opts.folderByFav !== undefined ? !!opts.folderByFav : !!(cfg.bilibili && cfg.bilibili.folderByFav),
      status: 'running',
      cancelled: false,
      controller: new AbortController(),
      startedAt: Date.now(),
      finishedAt: 0,
    };
    this.tasks.unshift(task);
    if (this.tasks.length > 30) this.tasks.length = 30;

    this.emitter.emit('task-start', this.snapshot(task));
    this.run(task).catch((e) => {
      task.status = 'failed';
      task.error = e.message;
      this.emitter.emit('task-finished', this.snapshot(task));
    });
    return task.id;
  }

  snapshot(task) {
    return {
      id: task.id,
      label: task.label,
      total: task.total,
      done: task.done,
      failed: task.failed,
      skipped: task.skipped,
      concurrency: task.concurrency,
      status: task.status,
      cancelled: !!task.cancelled,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      items: task.items.map((it) => ({
        id: it.bvid,
        title: it.title,
        status: it.status,
        error: it.error,
        rel: it.rel,
        progress: it.progress,
        meta: it.metaRef || it.meta || null,
      })),
    };
  }

  list() {
    return this.tasks.map((t) => this.snapshot(t));
  }

  get(id) {
    const t = this.tasks.find((x) => x.id === id);
    return t ? this.snapshot(t) : null;
  }

  cancel(id) {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) return false;
    // 已经结束的任务不能再取消，否则前端会一直停在「正在取消」
    if (t.status !== 'running') return false;
    t.cancelled = true;
    if (t.controller) t.controller.abort();
    // 不在这里 emit task-finished：正在跑的 worker 会很快收敛，
    // 由 run() 统一发一次结束事件，避免前端收到两次「结束」而重复弹提示
    t.status = 'cancelled';
    return true;
  }

  progress(task) {
    this.emitter.emit('task-progress', this.snapshot(task));
  }

  async run(task) {
    const queue = task.items.slice();
    let index = 0;
    const worker = async () => {
      while (true) {
        if (task.cancelled) return;
        const i = index++;
        if (i >= queue.length) return;
        const item = queue[i];
        await this.processItem(task, item);
        task.done += item.status === 'done' ? 1 : 0;
        task.failed += item.status === 'failed' ? 1 : 0;
        task.skipped += item.status === 'skipped' ? 1 : 0;
        this.progress(task);
      }
    };
    await Promise.all(Array.from({ length: Math.min(task.concurrency, queue.length || 1) }, worker));
    if (!task.cancelled) {
      task.status = 'finished';
      task.finishedAt = Date.now();
    } else {
      task.status = 'cancelled';
      task.finishedAt = Date.now();
    }
    this.emitter.emit('task-finished', this.snapshot(task));
  }

  async processItem(task, item) {
    const cfg = config.load();
    const bcfg = cfg.bilibili || {};
    item.status = 'running';
    item.progress = 0;
    this.emitter.emit('item-start', { taskId: task.id, id: item.bvid, title: item.title });

    let tmp = '';
    try {
      // 1. 补齐视频信息 / cid
      let info = null;
      if (!item.cid) {
        info = await bili.videoInfo(item.bvid);
        item.cid = info.cid;
        if (!item.title) item.title = info.title;
        item.duration = item.duration || info.duration;
        item.cover = item.cover || info.cover;
        item.upper = item.upper || (info.owner && info.owner.name) || '';
      }

      // 2. 已下载过就跳过（可强制重下）
      if (task.skipDownloaded && !task.force) {
        const prev = library.list().find((x) => x.bvid === item.bvid && x.fileRel);
        if (prev && library.fileExists(prev.fileRel)) {
          item.status = 'skipped';
          item.rel = prev.fileRel;
          this.emitter.emit('item-skip', { taskId: task.id, id: item.bvid, title: item.title, rel: prev.fileRel });
          return;
        }
      }

      // 3. 音频流
      const audio = await bili.playUrl(item.bvid, item.cid);
      tmp = path.join(os.tmpdir(), `bili_${item.bvid}_${Date.now()}${extOf(audio)}`);
      const urls = [audio.url, ...(audio.backupUrls || [])];
      await fetchToFile(urls, tmp, (received, total) => {
        item.progress = total ? Math.min(100, Math.round((received / total) * 100)) : 0;
        this.emitter.emit('item-progress', {
          taskId: task.id, id: item.bvid, title: item.title, received, total,
        });
      }, task.controller ? task.controller.signal : undefined);

      // 4. 元数据：用户指定 > 自动匹配 > 标题猜测
      const parsed = biliMeta.parseTitle(item.title || (info && info.title) || '', item.upper);
      let meta = null;
      const overrideSong = task.metaById[item.bvid];
      if (overrideSong) {
        try {
          meta = await biliMeta.buildMeta(overrideSong, { mergeTranslation: cfg.mergeTranslation !== false });
          meta.matchScore = 100;
          meta.pickedBy = 'user';
        } catch (e) { meta = null; }
      }
      if (!meta && bcfg.autoMatch !== false) {
        try {
          const m = await biliMeta.autoMatch({
            title: item.title,
            uploader: item.upper,
            durationSec: item.duration,
          });
          if (m.matched && m.best) {
            meta = await biliMeta.buildMeta(m.best.id, { mergeTranslation: cfg.mergeTranslation !== false });
            meta.matchScore = m.best.score;
            meta.pickedBy = 'auto';
            meta.candidates = m.candidates.slice(0, 5);
          }
        } catch (e) { /* 匹配失败就用标题兜底 */ }
      }
      if (!meta) {
        meta = {
          source: 'bili',
          name: parsed.guessTitle || item.title || item.bvid,
          artist: parsed.guessArtist || item.upper || '',
          album: item.favName || 'B站收藏',
          albumArtist: parsed.guessArtist || item.upper || '',
          cover: item.cover || '',
          year: '',
          track: '',
          disc: '',
          lyric: '',
          pickedBy: 'none',
        };
      }

      // 5. 落盘目录：下载目录/B站/[收藏夹名]/
      const root = library.rootDir();
      const folder = task.folderByFav && item.favName ? safeName(item.favName) : '';
      const outDir = ensureDir(folder ? path.join(root, folder) : root);
      const base = safeName(`${meta.artist || parsed.guessArtist || item.upper || '未知歌手'} - ${meta.name || parsed.guessTitle || item.title}`);
      let outPath = path.join(outDir, `${base}.mp3`);
      // 同名不同视频：加 bvid 后缀避免互相覆盖
      if (fs.existsSync(outPath)) {
        const exist = library.list().find((x) => x.fileRel && library.absOf(x.fileRel) === outPath);
        if (exist && exist.bvid !== item.bvid) outPath = path.join(outDir, `${base} [${item.bvid}].mp3`);
      }

      // 6. 转 MP3 + 写标签 + 封面 + 歌词
      const bitrate = Number(bcfg.mp3Bitrate);
      await biliMeta.writeAudio(tmp, outPath, meta, {
        bitrate: bitrate > 0 ? bitrate : 320,
        coverUrl: meta.cover || item.cover,
        lyric: meta.lyric || '',
      });
      if (meta.lyric) biliMeta.exportLrc(outPath, meta, meta.lyric);

      // 7. 写库
      const rel = path.relative(root, outPath).split(path.sep).join('/');
      const rec = {
        id: item.bvid,
        bvid: item.bvid,
        cid: item.cid,
        title: item.title,
        upper: item.upper || '',
        favName: item.favName || '',
        duration: item.duration || 0,
        fileRel: rel,
        lrcRel: meta.lyric ? rel.replace(/\.mp3$/i, '.lrc') : '',
        size: (() => { try { return fs.statSync(outPath).size; } catch (e) { return 0; } })(),
        audioQuality: audio.qualityLabel || '',
        meta: {
          source: meta.source || 'bili',
          songId: meta.songId || null,
          name: meta.name || '',
          artist: meta.artist || '',
          album: meta.album || '',
          albumArtist: meta.albumArtist || '',
          cover: meta.cover || '',
          videoCover: item.cover || '',
          year: meta.year || '',
          track: meta.track || '',
          disc: meta.disc || '',
          genre: meta.genre || '',
          lyricist: meta.lyricist || '',
          composer: meta.composer || '',
          hasLyric: !!meta.lyric,
          matchScore: meta.matchScore || 0,
          pickedBy: meta.pickedBy || 'none',
        },
      };
      library.upsert(rec);

      item.status = 'done';
      item.rel = rel;
      item.metaRef = rec.meta;
      this.emitter.emit('item-done', {
        taskId: task.id,
        id: item.bvid,
        title: item.title,
        name: meta.name,
        artist: meta.artist,
        rel,
        size: rec.size,
        metaSource: rec.meta.source,
        matchScore: rec.meta.matchScore,
        hasLyric: rec.meta.hasLyric,
      });
    } catch (e) {
      // 用户主动取消导致的失败，不算「失败」，单独标记
      if (task.cancelled) {
        item.status = 'cancelled';
        item.error = '已取消';
        this.emitter.emit('item-error', { taskId: task.id, id: item.bvid, title: item.title, error: '已取消' });
      } else {
        item.status = 'failed';
        item.error = e.message;
        this.emitter.emit('item-error', { taskId: task.id, id: item.bvid, title: item.title, error: e.message });
      }
    } finally {
      try { if (tmp && fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    }
  }
}

module.exports = { BiliDownloadManager, fetchToFile };
