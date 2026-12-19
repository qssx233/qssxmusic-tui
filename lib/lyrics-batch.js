'use strict';
/**
 * 批量补歌词（F8）：扫描音乐库，给缺词/词不对的曲目从多源取词并落盘。
 * 这是个后台任务管理器：start() 立刻返回 jobId，前端轮询状态；失败静默记录，不影响曲库。
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

function createManager(deps) {
  const jobs = new Map();
  const emitter = new EventEmitter();
  let seq = 0;

  function publicJob(j) {
    return {
      id: j.id, status: j.status, mode: j.mode, total: j.total, done: j.done,
      ok: j.ok, failed: j.failed, changed: j.changed, current: j.current,
      errors: j.errors.slice(0, 20), startedAt: j.startedAt, finishedAt: j.finishedAt,
      dryRun: !!j.dryRun,
    };
  }

  function emit(j, type) {
    emitter.emit(type || 'progress', publicJob(j));
  }

  function start(opts = {}) {
    const id = `lyrics_${Date.now()}_${++seq}`;
    const mode = opts.mode === 'all' ? 'all' : 'missing';
    const wanted = new Set((Array.isArray(opts.rels) ? opts.rels : []).map(String));
    let items = deps.store.list().map((it) => ({ ...it }));
    if (wanted.size) items = items.filter((it) => wanted.has(String(it.rel)) || wanted.has(String(it.id)));
    if (mode === 'missing') {
      items = items.filter((it) => {
        // 老记录可能没登记 lrcRel：按同名 .lrc 规则兜底判断，避免把已有歌词的曲目当成缺词
        const lrcRel = it.lrcRel || String(it.rel || '').replace(/\.[^.\\/]+$/, '.lrc');
        const abs = deps.store.absOf(lrcRel);
        return !abs || !fs.existsSync(abs);
      });
    }
    const limit = Math.max(0, Math.min(2000, Number(opts.limit) || 0));
    if (limit) items = items.slice(0, limit);
    const j = {
      id, status: 'running', mode, total: items.length, done: 0, ok: 0, failed: 0,
      changed: 0, current: '', errors: [], items, dryRun: !!opts.dryRun,
      apply: opts.apply !== false, embed: !!opts.embed,
      startedAt: Date.now(), finishedAt: 0, aborted: false,
    };
    jobs.set(id, j);
    // 只保留最近 20 个已结束任务，防止长时间运行后 jobs 无限增长
    if (jobs.size > 40) {
      for (const [jid, old] of jobs) {
        if (old.status !== 'running' && jobs.size > 20) jobs.delete(jid);
      }
    }
    setImmediate(() => run(j, opts).catch((e) => {
      j.status = 'failed';
      j.errors.push({ name: '', error: e.message });
      j.finishedAt = Date.now();
      emit(j, 'finished');
    }));
    return publicJob(j);
  }

  async function run(j, opts) {
    const cfg = deps.config.load().lyrics || {};
    const limit = Math.max(1, Math.min(12, Number(opts.concurrency) || Number(cfg.batchConcurrency) || 3));
    let cursor = 0;
    const worker = async () => {
      while (!j.aborted && cursor < j.items.length) {
        const item = j.items[cursor++];
        j.current = item.name || String(item.id || '');
        try {
          const song = {
            id: item.id, name: item.name,
            artistText: item.artist || '', albumName: item.album || '',
            duration: Number(item.duration) || 0,
            _platform: /^(qishui|qq|kugou|kuwo|migu|deezer|audius):/.exec(String(item.id)) ? String(item.id).split(':')[0] : 'netease',
          };
          const got = await deps.lyricsSources.fetchBest(song, {
            sources: cfg.sources, lrcApiBase: cfg.lrcApiBase, timeoutMs: cfg.timeoutMs,
            mergeTranslation: deps.config.load().mergeTranslation !== false,
          });
          if (!got || !got.lrc) {
            j.failed++;
            j.errors.push({ name: item.name, id: item.id, error: '所有歌词源均未命中' });
          } else {
            j.ok++;
            if (!j.dryRun) {
              const audioAbs = deps.store.absOf(item.rel);
              if (!audioAbs || !fs.existsSync(audioAbs)) throw new Error('音频文件不存在');
              const lrcAbs = audioAbs.replace(/\.[^.\\/]+$/, '.lrc');
              const info = {
                name: item.name || '', artist: item.artist || '', album: item.album || '',
              };
              fs.writeFileSync(lrcAbs, deps.downloader.buildLrcFile(info, got.lrc), 'utf8');
              const lrcRel = path.relative(deps.config.load().downloadDir, lrcAbs).replace(/\\/g, '/');
              if (lrcRel !== item.lrcRel) deps.store.upsert({ ...item, lrcRel, lyricSource: got.source || item.lyricSource || '' });
              j.changed++;
              if (j.embed && deps.config.load().embedLyrics !== false) {
                try { await deps.downloader.rewriteLyricTag(audioAbs, got.lrc); } catch (e) { /* 内嵌失败不影响 .lrc */ }
              }
            }
          }
        } catch (e) {
          j.failed++;
          j.errors.push({ name: item.name || '', id: item.id, error: (e && e.message) || String(e) });
        }
        j.done++;
        emit(j);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, Math.max(1, j.items.length)) }, worker));
    j.current = '';
    j.status = j.aborted ? 'cancelled' : 'finished';
    j.finishedAt = Date.now();
    emit(j, 'finished');
  }

  function status(id) {
    const j = jobs.get(String(id || ''));
    return j ? publicJob(j) : null;
  }

  function list() {
    return [...jobs.values()].map(publicJob);
  }

  function cancel(id) {
    const j = jobs.get(String(id || ''));
    if (!j || j.status !== 'running') return false;
    j.aborted = true;
    return true;
  }

  return { emitter, start, status, list, cancel };
}

module.exports = { createManager };
