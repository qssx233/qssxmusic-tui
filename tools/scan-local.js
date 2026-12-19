#!/usr/bin/env node
/**
 * 扫描本地音乐目录，用 ffprobe 提取每个音频文件的元信息。
 * 用法: node tools/scan-local.js "E:\\音乐" out.json
 * 输出: [{ rel, path, ext, title, artist, album, albumArtist, track, duration(秒) }]
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { FFPROBE } = require('../lib/ffmpeg');

const ROOT = process.argv[2];
const OUT = process.argv[3];
const AUDIO = new Set(['.mp3', '.flac', '.m4a', '.wav', '.ape', '.ogg', '.aac', '.opus', '.wma', '.wv', '.dsf', '.dff', '.aiff', '.aif', '.alac', '.mp4']);

function walk(dir, acc = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (AUDIO.has(path.extname(e.name).toLowerCase())) acc.push(p);
  }
  return acc;
}

function probe(file) {
  return new Promise((resolve) => {
    execFile(FFPROBE, [
      '-v', 'quiet', '-print_format', 'json',
      '-show_entries', 'format=duration:format_tags=title,artist,album,album_artist,track,date,disc',
      '-i', file,
    ], { maxBuffer: 8 * 1024 * 1024, timeout: 30000 }, (err, stdout) => {
      const base = {
        path: file,
        rel: path.relative(ROOT, file),
        ext: path.extname(file).toLowerCase(),
        title: '', artist: '', album: '', albumArtist: '', track: '', disc: '', date: '',
        duration: 0,
      };
      if (err || !stdout) return resolve({ ...base, error: err ? String(err.message).slice(0, 120) : 'no output' });
      try {
        const j = JSON.parse(stdout);
        const f = j.format || {};
        const t = f.tags || {};
        const pick = (...keys) => {
          for (const k of keys) {
            const found = Object.keys(t).find((x) => x.toLowerCase() === k);
            if (found && t[found]) return String(t[found]).trim();
          }
          return '';
        };
        resolve({
          ...base,
          title: pick('title'),
          artist: pick('artist'),
          album: pick('album'),
          albumArtist: pick('album_artist', 'albumartist'),
          track: pick('track'),
          disc: pick('disc', 'discnumber'),
          date: pick('date', 'year'),
          duration: Math.round((parseFloat(f.duration) || 0) * 1000) / 1000,
        });
      } catch (e) {
        resolve({ ...base, error: 'parse fail' });
      }
    });
  });
}

(async () => {
  const files = walk(ROOT);
  const TTY = !!process.stderr.isTTY;
  const bar = (d, t, w = 26) => {
    const pct = t ? Math.min(1, d / t) : 0;
    const f = Math.round(pct * w);
    return `\x1b[36m${'█'.repeat(f)}\x1b[90m${'░'.repeat(w - f)}\x1b[0m ${String(Math.round(pct * 100)).padStart(3)}%`;
  };
  console.error(`[scan] 发现 ${files.length} 个音频文件`);
  const t0 = Date.now();
  const results = new Array(files.length);
  let idx = 0, done = 0;
  // 非 TTY（被 CLI /jobs 管道接管）时也按节奏吐进度：每 20 个或每 2 秒一条，供估算剩余时间
  let lastReport = 0;
  const CONC = 12;
  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= files.length) return;
      results[i] = await probe(files[i]);
      done++;
      if (TTY) {
        const s = Math.round((Date.now() - t0) / 1000);
        process.stderr.write(`\r  ${bar(done, files.length)}  ${String(done).padStart(4)}/${files.length}  ${s}s\x1b[K`);
      } else {
        const now = Date.now();
        if (done % 20 === 0 || now - lastReport >= 2000 || done === files.length) {
          lastReport = now;
          console.error(`[scan] ${done}/${files.length}（${Math.round((now - t0) / 1000)}s）`);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));
  if (TTY) process.stderr.write('\r\x1b[K');
  fs.writeFileSync(OUT, JSON.stringify(results, null, 1), 'utf-8');
  const noAlbum = results.filter((r) => !r.album).length;
  const noTitle = results.filter((r) => !r.title).length;
  const errs = results.filter((r) => r.error).length;
  console.error(`[scan] 完成。无album标签:${noAlbum} 无title:${noTitle} 出错:${errs} -> ${OUT}`);
})();
