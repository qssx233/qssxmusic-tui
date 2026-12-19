#!/usr/bin/env node
/**
 * 外部元数据源接入：LRCLIB（歌词）/ MusicBrainz（发行信息）/ AcoustID（声纹识别）
 *
 * 用法:
 *   node tools/meta-sources.js "E:\音乐" --lyrics                     # 校/补歌词，dry-run
 *   node tools/meta-sources.js "E:\音乐" --lyrics --only-missing      # 只补没歌词的
 *   node tools/meta-sources.js "E:\音乐" --lyrics --apply             # 真写 .lrc
 *   node tools/meta-sources.js "E:\音乐" --tags --apply               # MusicBrainz 补年份/厂牌
 *   node tools/meta-sources.js "E:\音乐" --identify --limit=10        # 声纹识别（需 ACOUSTID_KEY + fpcalc）
 *
 * 通用参数: --limit=N 只处理前 N 个；--apply 才写文件；--out=xxx.json
 */
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { FFMPEG, FFPROBE } = require('../lib/ffmpeg');
const lrclib = require('../lib/providers/lrclib');
const mb = require('../lib/providers/musicbrainz');
const lyric = require('../lib/lyric');

const argv = process.argv.slice(2);
const ROOT = argv.find((a) => !a.startsWith('--')) || 'E:\\音乐';
const APPLY = argv.includes('--apply');
const ONLY_MISSING = argv.includes('--only-missing');
const LIMIT = Number((argv.find((a) => a.startsWith('--limit=')) || '').slice(8)) || 0;
const DO_LYRICS = argv.includes('--lyrics');
const DO_TAGS = argv.includes('--tags');
const DO_IDENTIFY = argv.includes('--identify');
const OUT = (argv.find((a) => a.startsWith('--out=')) || '').slice(6) || path.join(__dirname, '..', 'data', 'meta-sources-plan.json');
if (!DO_LYRICS && !DO_TAGS && !DO_IDENTIFY) {
  console.error('至少指定 --lyrics / --tags / --identify 之一');
  process.exit(1);
}

const AUDIO_RE = /\.(flac|mp3|m4a|wav|ape|ogg|aac|opus|wma|wv|dsf|dff|aiff?|alac|mp4)$/i;
const walk = (dir, acc = []) => {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!e.name.startsWith('._trash')) walk(p, acc); }
    else if (AUDIO_RE.test(e.name)) acc.push(p);
  }
  return acc;
};

// 标签缓存：优先扫过的那份
const meta = new Map();
const SCAN = path.join(__dirname, '..', 'data', 'scan-full-manual.json');
if (fs.existsSync(SCAN)) {
  for (const r of JSON.parse(fs.readFileSync(SCAN, 'utf8'))) {
    if (r && r.path) meta.set(r.path, { duration: r.duration || 0, title: r.title || '', artist: r.artist || '', album: r.album || '', albumArtist: r.albumArtist || '', date: r.date || '' });
  }
}
const probe = (f) => meta.get(f) || { duration: 0, title: '', artist: '', album: '', albumArtist: '', date: '' };

const norm = lrclib.norm;
const bigrams = (s) => { const t = norm(s); const set = new Set(); for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2)); return set; };
const jac = (a, b) => { if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const plan = { root: ROOT, at: new Date().toISOString(), lyrics: [], tags: [], identify: [] };
const DIR = (argv.find((a) => a.startsWith('--dir=')) || '').slice(6);
const files = walk(DIR ? path.join(ROOT, DIR) : ROOT);
const target = LIMIT ? files.slice(0, LIMIT) : files;

(async () => {
  // ---------- 歌词 ----------
  if (DO_LYRICS) {
    console.log(`[LRCLIB] 检查 ${target.length} 首…`);
    let i = 0;
    for (const file of target) {
      i++;
      const t = probe(file);
      const lrcPath = file.replace(new RegExp(path.extname(file) + '$'), '.lrc');
      const has = fs.existsSync(lrcPath);
      if (has && ONLY_MISSING) continue;
      if (!t.title) continue;
      try {
        let rec = await lrclib.get({ trackName: t.title, artistName: t.artist, albumName: t.album, duration: t.duration });
        if (!rec) {
          const list = await lrclib.search({ track_name: t.title, artist_name: t.artist });
          rec = lrclib.pickBest(list, { title: t.title, artist: t.artist, duration: t.duration });
        }
        if (!rec) { plan.lyrics.push({ file: path.relative(ROOT, file), status: 'not_found' }); continue; }
        if (!rec.syncedLyrics) { plan.lyrics.push({ file: path.relative(ROOT, file), status: 'instrumental_or_plain', song: rec.trackName }); continue; }

        let status = 'new';
        let sim = null;
        if (has) {
          const local = fs.readFileSync(lrcPath, 'utf8').replace(/^\uFEFF/, '').replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, '');
          sim = +jac(bigrams(rec.syncedLyrics), bigrams(local)).toFixed(2);
          status = sim < 0.5 ? 'mismatch' : 'ok';
          if (status === 'ok') { plan.lyrics.push({ file: path.relative(ROOT, file), status: 'ok', sim }); continue; }
        }
        const entry = {
          file: path.relative(ROOT, file), lrc: path.relative(ROOT, lrcPath), status,
          sim, song: rec.trackName, artist: rec.artistName, album: rec.albumName, duration: rec.duration,
          synced: rec.syncedLyrics,
        };
        plan.lyrics.push(entry);

        if (APPLY) {
          const body = lyric.normalize(rec.syncedLyrics, { dropCredits: true, keepEmpty: true }).lrc;
          const head = [
            rec.trackName ? `[ti:${rec.trackName}]` : '',
            rec.artistName ? `[ar:${rec.artistName}]` : '',
            rec.albumName ? `[al:${rec.albumName}]` : '',
            '[by:LRCLIB]',
            '[offset:0]',
          ].filter(Boolean).join('\n');
          if (has) {
            const bak = lrcPath + '.bak-lrclib';
            fs.copyFileSync(lrcPath, bak);
          }
          fs.writeFileSync(lrcPath, `${head}\n${body}\n`, 'utf8');
          entry.written = true;
        }
      } catch (e) {
        plan.lyrics.push({ file: path.relative(ROOT, file), status: 'error', why: String(e.message).slice(0, 80) });
      }
      if (i % 20 === 0) console.log(`  ${i}/${target.length}`);
      await sleep(1200);      // LRCLIB 未注册客户端限流较严
    }
    const c = {};
    for (const r of plan.lyrics) c[r.status] = (c[r.status] || 0) + 1;
    console.log('歌词结果:', JSON.stringify(c));
  }

  // ---------- 发行信息 ----------
  if (DO_TAGS) {
    // 按「专辑 + 歌手」聚合，一张专辑只查一次
    const albums = new Map();
    for (const file of target) {
      const t = probe(file);
      if (!t.album || !t.artist) continue;
      const k = `${t.album}|${t.artist}`;
      if (!albums.has(k)) albums.set(k, []);
      albums.get(k).push(file);
    }
    console.log(`[MusicBrainz] 待查专辑 ${albums.size} 张…`);
    let n = 0;
    for (const [k, files2] of albums) {
      n++;
      const [album, artist] = k.split('|');
      try {
        const cands = await mb.searchRelease({ artist, release: album, limit: 5 });
        if (!cands.length) { plan.tags.push({ album, artist, status: 'not_found' }); continue; }
        const best = cands.sort((a, b) => (b.score || 0) - (a.score || 0))[0];
        const det = await mb.lookupRelease(best.id);
        const tags = mb.toTags(det);
        const entry = { album, artist, status: 'found', mbid: tags.mbid, officialAlbum: tags.album, date: tags.date, label: tags.label, country: tags.country, files: files2.length, filled: [] };

        if (APPLY) {
          for (const f of files2) {
            const t = probe(f);
            if (t.date) continue;                    // 已有年份不动
            const args = ['-y', '-i', f];
            if (/\.wav$/i.test(f)) args.push('-map', '0:a:0'); else args.push('-map', '0');
            args.push('-map_metadata', '0', '-c', 'copy');
            if (tags.date) args.push('-metadata', `date=${String(tags.date).slice(0, 4)}`);
            if (tags.label) args.push('-metadata', `label=${tags.label}`);
            const tmp = f + '.mb.tmp' + path.extname(f);
            args.push(tmp);
            try {
              execFileSync(FFMPEG, args, { timeout: 300000, stdio: 'ignore' });
              fs.renameSync(f, f + '.mb.bak');
              fs.renameSync(tmp, f);
              fs.unlinkSync(f + '.mb.bak');
              entry.filled.push(path.relative(ROOT, f));
            } catch (e) {
              try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
              try { if (fs.existsSync(f + '.mb.bak') && !fs.existsSync(f)) fs.renameSync(f + '.mb.bak', f); } catch (e2) { /* ignore */ }
            }
          }
        }
        plan.tags.push(entry);
      } catch (e) {
        plan.tags.push({ album, artist, status: 'error', why: String(e.message).slice(0, 80) });
      }
      if (n % 5 === 0) console.log(`  ${n}/${albums.size}`);
    }
    const c = {};
    for (const r of plan.tags) c[r.status] = (c[r.status] || 0) + 1;
    console.log('发行信息结果:', JSON.stringify(c));
  }

  // ---------- 声纹识别 ----------
  if (DO_IDENTIFY) {
    const acoustid = require('../lib/providers/acoustid');
    const key = process.env.ACOUSTID_KEY || '';
    console.log(`[AcoustID] 识别 ${target.length} 首（key ${key ? '已配置' : '缺失'}）…`);
    for (const file of target) {
      try {
        const r = await acoustid.identify(file, key);
        const top = r.hits[0];
        plan.identify.push({ file: path.relative(ROOT, file), duration: r.duration, top: top || null, hits: r.hits.slice(0, 3) });
      } catch (e) {
        plan.identify.push({ file: path.relative(ROOT, file), status: 'error', why: String(e.message).slice(0, 120) });
        if (/NO_KEY|NO_FPCALC/.test(e.code || '')) { console.log('  中止:', e.message); break; }
      }
    }
  }

  fs.writeFileSync(OUT, JSON.stringify(plan, null, 1), 'utf8');
  console.log(`\n方案: ${OUT}${APPLY ? '' : '（dry-run，未改动文件）'}`);
})();
