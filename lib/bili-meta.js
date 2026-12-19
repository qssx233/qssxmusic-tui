/**
 * B 站音频 → 元数据匹配 → MP3 标签写入
 *
 * 匹配思路参考 AprDeci/bili-music 的「元信息匹配」：
 *   视频标题 → 清洗（去掉【官方MV】【4K】等标签）→ 拆「歌名 / 歌手」
 *   → 到曲库搜索 → 按 标题相似度 + 歌手命中 + 时长接近 打分 → 取最高分
 * 与 bili-music 不同的是曲库用本程序已有的网易云接口，因此能顺带拿到
 * 封面、歌词、作词/作曲、专辑、曲目号等完整字段。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const netease = require('./netease');
const config = require('./config');
const { getFFmpeg, getFFprobe } = require('./ffmpeg');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// 出现在标题方括号里、属于「修饰」而不是歌名的词
const TAG_WORDS = /(官方|高清|超清|蓝光|4K|8K|2160P?|1080P?|720P?|480P?|MV|M\/V|PV|OP|ED|完整版|高音质|无损|Hi-?Res|Hires|24bit|24\/192|中日|中英|双语|字幕|歌词|附歌词|动态歌词|纯音乐|伴奏|翻唱|现场|演唱会|live|音源|合集|修复|重制|TV\s*size|full\s*size|试听|无损音质|音乐|搬运|转载|Official|Music\s*Video|Lyric\s*Video|Visualizer|Audio)/i;

function sanitize(name) {
  return String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim() || 'untitled';
}

function normText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[（(].*?[）)]/g, ' ')
    .replace(/[\s\-–—·・.，,、!！?？'"“”‘’~～@#$%^&*+=|/\\:;；<>《》「」『』【】\[\]()]/g, '');
}

function bigrams(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

/** 二元组 Dice 相似度（0~1），对中英文都友好 */
function dice(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return a === b ? 1 : 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return (2 * inter) / (A.size + B.size);
}

/** 去掉修饰标签，保留可能的歌名内容 */
function cleanTitle(raw) {
  let s = String(raw || '');
  // 话题标签（#xxx# / #xxx）
  s = s.replace(/#[^\s#]{1,30}#?/g, ' ');
  // 【官方MV】[4K] 这类直接丢；【歌名】则保留内容
  s = s.replace(/[【\[]([^】\]]{0,60})[】\]]/g, (m, inner) => (TAG_WORDS.test(inner) ? ' ' : ` ${inner} `));
  s = s.replace(/[（(]([^）)]{0,40})[）)]/g, (m, inner) => (TAG_WORDS.test(inner) ? ' ' : ` ${inner} `));
  // 「」『』《》 一般包着歌名，只去壳
  s = s.replace(/[「『《]([^」』》]{0,60})[」』》]/g, (m, inner) => ` ${inner} `);
  // 空格包着的斜杠 / 竖线当分隔符
  s = s.replace(/\s+[|｜/／]\s+/g, ' - ');
  s = s.replace(/\s+/g, ' ').trim();
  // 首尾残留的分隔符
  s = s.replace(/^[-–—:：\s]+|[-–—:：\s]+$/g, '');
  // 结尾残留的修饰词（不在括号里的情况）
  s = s.replace(/\s*[-–—]?\s*(官方\s*MV|MV|高音质|无损|完整版|超清|高清|1080P|4K|动态歌词|附歌词)\s*$/gi, '');
  return s.replace(/\s+/g, ' ').trim();
}

/** 去掉“歌词/宣传语”式的引号内容（B 站标题很常见） */
function stripQuoted(s) {
  return String(s || '')
    .replace(/[“"][^”"]{0,90}[”"]/g, ' ')
    .replace(/[‘'][^’']{0,90}[’']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 把清洗后的标题拆成候选关键词 + 可能的歌名/歌手 */
function parseTitle(rawTitle, uploader) {
  const cleaned = cleanTitle(rawTitle);
  // 先去掉引号里的歌词/口号，再做分隔符拆分（B 站标题常常是「歌名-歌手“歌词”」）
  const noQuote = stripQuoted(cleaned);
  const parts = noQuote.split(/\s*[-–—]\s*/).map((x) => x.trim()).filter(Boolean);
  const left = parts.length >= 2 ? parts[0] : '';
  const right = parts.length >= 2 ? parts.slice(1).join(' - ') : '';

  const stripParens = (s) => String(s || '').replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, ' ').trim();

  // 歌名可能在分隔符左侧（歌名 - 歌手），也可能在右侧（歌手 - 歌名），
  // 两边都作为候选标题，交给打分决定，避免靠长度猜错。
  const titleVariants = [];
  const pushT = (v) => {
    const t = String(v || '').replace(/\s+/g, ' ').trim();
    if (t && !titleVariants.includes(t)) titleVariants.push(t);
  };
  pushT(stripParens(left));
  pushT(stripParens(right));
  pushT(left);
  pushT(right);
  pushT(noQuote);

  const guessTitle = titleVariants[0] || noQuote;
  // 歌手：优先用另一侧，其次上传者（官方账号），都只作为加分线索
  let guessArtist = '';
  if (parts.length >= 2) {
    guessArtist = stripParens(left) === guessTitle ? stripParens(right) : stripParens(left);
  }
  const artistHint = guessArtist || stripQuoted(String(uploader || '').replace(/(官方|音乐|频道|Official|Music)/gi, '')).trim();

  const keywords = [];
  const push = (k) => {
    const v = String(k || '').replace(/\s+/g, ' ').trim();
    if (v && !keywords.includes(v)) keywords.push(v);
  };
  // 先搜最可能是歌名的短标题，再搜组合词，最后才搜整段（带歌词的标题命中率最低）
  push(stripParens(left));
  push(stripParens(right));
  if (guessArtist) push(`${guessTitle} ${guessArtist}`);
  push(noQuote);
  push(cleaned);

  return {
    raw: rawTitle, cleaned, noQuote, parts,
    titleVariants,
    guessTitle,
    guessArtist,
    artistHint,
    keywords: keywords.slice(0, 5),
  };
}

const VERSION_WORDS = /(女声|男声|童声|翻唱|cover|remix|伴奏|纯音乐|instrumental|karaoke|抖音|片段|铃声|DJ版|加速版|降速版|钢琴版|吉他版|原唱)/i;

/** 给一个候选歌曲打分（0~110） */
function scoreCandidate(song, ctx) {
  const name = normText(song.name);
  const artistNorm = normText((song.artists || []).join(' ') || song.artistText || '');

  const variants = (ctx.titleVariants && ctx.titleVariants.length)
    ? ctx.titleVariants
    : [ctx.guessTitle, ...(ctx.parts || []), ctx.cleaned].filter(Boolean);
  let tSim = 0;
  let exact = false;
  const titleNorms = [];
  for (const v of variants) {
    const nv = normText(v);
    if (!nv) continue;
    titleNorms.push(nv);
    tSim = Math.max(tSim, dice(name, nv));
    if (name && name === nv) exact = true;
  }

  // 歌手线索：候选歌手（含括号里的别名）是否出现在标题/上传者里，或与标题某一段重合
  const hay = normText(`${ctx.rawTitle} ${ctx.uploader || ''}`);
  const artistTokens = new Set();
  for (const a of (song.artists || [])) {
    const n = normText(a);
    if (n) artistTokens.add(n);
    String(a).split(/[()（）/&,，·、\s]+/).forEach((t) => { const x = normText(t); if (x) artistTokens.add(x); });
  }
  if (artistNorm) artistTokens.add(artistNorm);
  const artistHit = [...artistTokens].some((a) => a.length >= 2 && hay.includes(a));
  const artistVariant = [...artistTokens].some((a) => a.length >= 2 && titleNorms.some((v) => v === a || (v.length >= 2 && (v.includes(a) || a.includes(v)))));

  let durBonus = 0;
  const videoMs = Number(ctx.durationSec || 0) * 1000;
  if (videoMs && song.duration) {
    const diff = Math.abs(song.duration - videoMs) / 1000;
    if (diff <= 2) durBonus = 20;
    else if (diff <= 5) durBonus = 13;
    else if (diff <= 12) durBonus = 6;
    else if (diff > 45) durBonus = -12;
  }

  // 视频标题里没写「女声/翻唱/伴奏」时，带这些词的候选大概率是二次创作，压一压
  const versionPenalty = (VERSION_WORDS.test(song.name) && !VERSION_WORDS.test(`${ctx.rawTitle} ${ctx.uploader || ''}`)) ? 26 : 0;

  const score = Math.round(
    tSim * 55
    + (artistVariant ? 24 : artistHit ? 14 : 0)
    + durBonus
    + (exact ? 16 : 0)
    - versionPenalty,
  );
  return {
    score,
    titleSim: Math.round(tSim * 100) / 100,
    artistHit: artistVariant || artistHit,
    durationDiff: videoMs && song.duration ? Math.round(Math.abs(song.duration - videoMs) / 1000) : null,
    versionPenalty,
  };
}

function toCandidate(song, ctx) {
  const s = scoreCandidate(song, ctx);
  return {
    id: song.id,
    name: song.name,
    artist: song.artistText || (song.artists || []).join(' / '),
    album: song.albumName || '',
    duration: song.duration,
    cover: song.cover || '',
    score: s.score,
    titleSim: s.titleSim,
    artistHit: s.artistHit,
    durationDiff: s.durationDiff,
    // 前端展示用：验证歌词是否存在（详情接口会慢，点选时再取）
    year: song.publishYear || '',
  };
}

/**
 * 用网易云搜索候选（按打分排序）
 * @param {object} ctx {rawTitle, uploader, durationSec, parts, cleaned, guessTitle}
 */
async function searchCandidates(ctx, limit = 15) {
  const keywords = ctx.keywords && ctx.keywords.length
    ? ctx.keywords
    : parseTitle(ctx.rawTitle, ctx.uploader).keywords;
  const seen = new Map();
  const byContent = new Map();
  let usedKeyword = '';
  for (const kw of keywords.slice(0, 4)) {
    let r = null;
    try {
      r = await netease.search(kw, 1, limit);
    } catch (e) {
      continue;
    }
    const songs = (r && r.songs) || [];
    if (!songs.length) continue;
    usedKeyword = kw;
    for (const s of songs) {
      if (!seen.has(String(s.id))) seen.set(String(s.id), toCandidate(s, { ...ctx, keywords }));
      const c = seen.get(String(s.id));
      // 不同专辑/版本的同一首歌：只留分最高的那条（常见于精选集、重制版）
      const key = `${normText(c.name)}|${normText(c.artist)}`;
      const prev = byContent.get(key);
      if (!prev || c.score > prev.score) byContent.set(key, c);
    }
    // 只有拿到非常可信的结果（接近满分）才提前结束；
    // 否则继续搜后面的关键词 —— 「周杰伦 - 晴天」如果只搜「周杰伦」会先命中翻唱
    const best = Math.max(0, ...[...byContent.values()].map((c) => c.score));
    if (best >= 102) break;
  }
  const list = [...byContent.values()].sort((a, b) => {
    // 分数接近时优先「更早发行的专辑」（原版专辑通常比后来的精选集更准）
    if (Math.abs(b.score - a.score) > 3) return b.score - a.score;
    const ya = Number(a.year) || 9999;
    const yb = Number(b.year) || 9999;
    if (ya !== yb) return ya - yb;
    return b.score - a.score;
  });
  return { keyword: usedKeyword || keywords[0] || '', candidates: list };
}

/** 自动匹配：搜不到/分数不够就返回 matched:false，让用户手动指定 */
async function autoMatch({ title, uploader, durationSec, minScore = 52 }) {
  const ctx = parseTitle(title, uploader);
  ctx.durationSec = Number(durationSec) || 0;
  const { keyword, candidates } = await searchCandidates(ctx);
  const best = candidates[0] || null;
  return {
    parsed: {
      cleaned: ctx.cleaned,
      guessTitle: ctx.guessTitle,
      guessArtist: ctx.guessArtist,
      keyword,
    },
    matched: !!(best && best.score >= minScore),
    best,
    candidates: candidates.slice(0, 10),
  };
}

/** 下载封面到临时文件 */
function downloadCover(url) {
  if (!url) return Promise.resolve(null);
  return new Promise((resolve) => {
    const tmp = path.join(os.tmpdir(), `bili_cover_${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`);
    let lib;
    try {
      lib = String(url).startsWith('https:') ? https : http;
    } catch (e) { return resolve(null); }
    const req = lib.get(url, { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        downloadCover(new URL(res.headers.location, url).href).then(resolve);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); return resolve(null); }
      const f = fs.createWriteStream(tmp);
      res.pipe(f);
      f.on('finish', () => f.close(() => resolve(tmp)));
      f.on('error', () => { try { fs.unlinkSync(tmp); } catch (_) {} resolve(null); });
    });
    req.on('error', () => { try { fs.unlinkSync(tmp); } catch (_) {} resolve(null); });
    req.setTimeout(15000, () => req.destroy(new Error('封面下载超时')));
  });
}

/** 从网易云歌曲 id 组装完整元数据（含歌词/封面/作词作曲） */
async function buildMeta(songId, opts = {}) {
  const [detail] = await netease.songDetail(songId);
  if (!detail) throw new Error('没有找到这首歌的详情');
  let lyric = null;
  try {
    lyric = await netease.lyric(songId, { mergeTranslation: opts.mergeTranslation !== false });
  } catch (e) { lyric = null; }

  return {
    source: 'netease',
    songId: detail.id,
    name: opts.title || detail.name,
    artist: detail.artistText || '',
    album: detail.albumName || '',
    albumArtist: detail.albumArtist || detail.artistText || '',
    cover: detail.cover || '',
    duration: detail.duration || 0,
    track: detail.track || 0,
    disc: detail.disc || '',
    year: detail.publishYear || '',
    genre: detail.genre || '',
    lyricist: detail.lyricist || (lyric && lyric.lyricist) || '',
    composer: detail.composer || (lyric && lyric.composer) || '',
    lyric: (lyric && lyric.lrc) || '',
    lyricRaw: (lyric && lyric.raw) || '',
  };
}

// ---------- ffmpeg ----------

function runFfmpeg(args, timeout = 180000) {
  return new Promise((resolve, reject) => {
    const p = spawn(getFFmpeg(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => {
      err += d.toString();
      if (err.length > 6000) err = err.slice(-6000);
    });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { p.kill(); } catch (e) { /* ignore */ }
      reject(new Error('ffmpeg 处理超时'));
    }, timeout);
    const tail = () => err.split('\n').map((s) => s.trim()).filter(Boolean).slice(-3).join(' | ');
    p.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) return resolve(true);
      // 失败时把最后的 stderr 与输出路径一起带上，方便定位（路径过长 / 编码 / 磁盘问题）
      const outPath = args[args.length - 1] || '';
      console.warn(`[bili-meta] ffmpeg 失败 code=${code} out=${outPath}\n${err.slice(-1200)}`);
      reject(new Error(`ffmpeg 退出码 ${code}${err ? '：' + tail() : `（无错误输出，输出路径：${outPath}）`}`));
    });
    p.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(`无法调用 ffmpeg：${e.message}`));
    });
  });
}

function tagArgs(meta, lyricText) {
  const args = [];
  const set = (k, v) => {
    if (v === undefined || v === null || String(v) === '') return;
    args.push('-metadata', `${k}=${v}`);
  };
  const meta2 = meta || {};
  set('title', meta2.name);
  set('artist', meta2.artist);
  set('album', meta2.album);
  set('album_artist', meta2.albumArtist || meta2.artist);
  if (meta2.track) set('track', String(meta2.track));
  if (meta2.disc) set('disc', String(meta2.disc));
  if (meta2.track) {
    set('TRACKNUMBER', String(meta2.track));
    set('DISCNUMBER', String(meta2.disc || '1'));
  }
  set('date', meta2.year);
  set('genre', meta2.genre);
  set('lyricist', meta2.lyricist);
  set('composer', meta2.composer);
  if (lyricText) {
    set('lyric', lyricText);
    set('LYRICS', lyricText);
    set('UNSYNCEDLYRICS', lyricText);
  }
  return args;
}

/**
 * 写入 / 重写标签
 * @param {string} input 输入音频
 * @param {string} output 输出路径（可与 input 相同，内部用临时文件）
 * @param {object} meta 元数据
 * @param {object} opts {bitrate, coverUrl, coverPath, lyric, forceTranscode}
 */
async function writeAudio(input, output, meta, opts = {}) {
  if (!fs.existsSync(input)) throw new Error(`音频文件不存在：${input}`);
  const ext = path.extname(output) || '.mp3';
  const transcode = opts.forceTranscode || Number(opts.bitrate) > 0 || ext.toLowerCase() !== '.mp3';
  const bitrate = Number(opts.bitrate) || 320;

  let coverPath = opts.coverPath || null;
  let tmpCover = null;
  if (!coverPath && opts.coverUrl) {
    coverPath = await downloadCover(opts.coverUrl);
    tmpCover = coverPath;
  }
  const hasCover = !!(coverPath && fs.existsSync(coverPath));

  const tagPart = tagArgs(meta, opts.lyric);
  // 统一先写到系统临时目录（纯 ASCII 短路径），成功后再覆盖目标文件。
  // 这样即使目标路径怪（超长中文 / 引号 / 被占用），也不会把原文件改坏。
  const workOut = path.join(os.tmpdir(), `bili_tag_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`);

  const buildArgs = (copyMode) => {
    const args = ['-y', '-i', input];
    if (hasCover) args.push('-i', coverPath);
    if (!copyMode) {
      args.push('-map', '0:a:0');
      if (hasCover) args.push('-map', '1:v:0');
      args.push('-c:a', 'libmp3lame', '-b:a', `${bitrate}k`);
      if (hasCover) args.push('-c:v', 'copy');
    } else if (hasCover) {
      // 只换封面 / 改标签：音频流直接 copy
      args.push('-map', '0:a:0', '-map', '1:v:0', '-c:a', 'copy', '-c:v', 'copy');
    } else {
      args.push('-map', '0', '-c', 'copy');
    }
    if (opts.clearMeta) args.push('-map_metadata', '-1');
    args.push('-id3v2_version', '3');
    if (hasCover) {
      args.push('-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)', '-disposition:v:0', 'attached_pic');
    }
    args.push(...tagPart);
    args.push(workOut);
    return args;
  };

  try {
    const copyMode = !transcode;
    try {
      await runFfmpeg(buildArgs(copyMode));
    } catch (e) {
      // 某些 Windows 环境下对已有 MP3 做「同目录 copy + 改标签」会莫名失败（无 stderr，退出码 5），
      // 这里降级成重新编码一次，保证元数据一定能写进去。
      if (!copyMode) throw e;
      console.warn(`[bili-meta] copy 模式失败，改用重编码重试：${e.message}`);
      await runFfmpeg(buildArgs(false));
    }
    if (!fs.existsSync(workOut) || fs.statSync(workOut).size === 0) throw new Error('ffmpeg 没有生成有效文件');
    // 覆盖目标（copyFile 可跨盘，且不会因原文件被短暂占用而失败）
    if (fs.existsSync(output) && output !== input) fs.unlinkSync(output);
    fs.copyFileSync(workOut, output);
  } finally {
    try { if (fs.existsSync(workOut)) fs.unlinkSync(workOut); } catch (e) { /* ignore */ }
    if (tmpCover) { try { fs.unlinkSync(tmpCover); } catch (e) { /* ignore */ } }
  }
  return output;
}

/**
 * 单独重写音频封面（可裁剪为 1:1）。
 * @param {string} audio 音频绝对路径
 * @param {object} opts {
 *   coverUrl?: string    封面 URL（B 站/网易云）
 *   coverDataUrl?: string 前端 canvas 导出的 dataURL（jpg/png），优先于 coverUrl
 *   crop?: {x,y,size}    相对原图的比例坐标（0~1），size 为正方形边长；缺省则不裁剪、整图 1:1 居中裁剪
 * }
 * @returns {Promise<string>} 返回写好的音频路径
 */
async function writeCover(audio, opts = {}) {
  if (!audio || !fs.existsSync(audio)) throw new Error(`音频文件不存在：${audio}`);
  let srcPath = null;
  let tmpData = null;
  // 1. 拿到封面原图（dataURL 优先，其次 URL）
  if (opts.coverDataUrl) {
    const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(String(opts.coverDataUrl));
    if (!m) throw new Error('封面数据格式无效');
    tmpData = path.join(os.tmpdir(), `bili_crop_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`);
    fs.writeFileSync(tmpData, Buffer.from(m[2], 'base64'));
    srcPath = tmpData;
  } else if (opts.coverUrl) {
    srcPath = await downloadCover(opts.coverUrl);
  }
  if (!srcPath || !fs.existsSync(srcPath)) throw new Error('没有可用的封面来源');

  // 2. 裁剪（有 crop 参数就按正方形选区裁，否则整图中心裁成 1:1）
  let coverPath = srcPath;
  let tmpCrop = null;
  const crop = opts.crop;
  const doCrop = crop && Number(crop.size) > 0 && Number(crop.size) <= 1;
  if (doCrop) {
    tmpCrop = path.join(os.tmpdir(), `bili_crop_out_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.jpg`);
    const args = ['-y', '-i', srcPath];
    // 先统一缩放到 1000px 基准再按比例裁，保证 crop 坐标稳定且输出不过大
    args.push('-vf', `scale=1000:1000:force_original_aspect_ratio=increase,crop=1000:1000:${Math.round(Number(crop.x) * 1000)}:${Math.round(Number(crop.y) * 1000)}`);
    args.push('-frames:v', '1', '-q:v', '2', tmpCrop);
    await runFfmpeg(args, 60000);
    if (!fs.existsSync(tmpCrop) || fs.statSync(tmpCrop).size === 0) throw new Error('封面裁剪失败');
    coverPath = tmpCrop;
  }

  // 3. 复用 writeAudio 只换封面（音频流 copy，不重编码）
  try {
    await writeAudio(audio, audio, {}, { bitrate: 0, coverPath });
  } finally {
    if (tmpCrop) { try { fs.unlinkSync(tmpCrop); } catch (e) { /* ignore */ } }
    if (tmpData) { try { fs.unlinkSync(tmpData); } catch (e) { /* ignore */ } }
    if (srcPath && srcPath !== coverPath && srcPath !== tmpData) { try { fs.unlinkSync(srcPath); } catch (e) { /* ignore */ } }
  }
  return audio;
}

function lrcHeader(meta) {
  return [
    `[ti:${meta.name || ''}]`,
    `[ar:${meta.artist || ''}]`,
    `[al:${meta.album || ''}]`,
    `[by:BilibiliMusic | Netease Meta]`,
    '[offset:0]',
  ].join('\n');
}

/** 导出 .lrc（有歌词才写） */
function exportLrc(audioPath, meta, lyricText) {
  const text = lyricText || (meta && meta.lyric) || '';
  if (!text) return '';
  const lrcPath = audioPath.replace(/\.[^.]+$/, '.lrc');
  try {
    fs.writeFileSync(lrcPath, `${lrcHeader(meta || {})}\n${text}\n`, 'utf-8');
    return lrcPath;
  } catch (e) {
    return '';
  }
}

/** 由标签推出的文件名主体（不含扩展名），与下载时的命名规则保持一致 */
function fileBaseName(meta) {
  const m = meta || {};
  const rawArtist = String(m.artist || '').trim();
  const rawTitle = String(m.name || '').trim();
  const artist = rawArtist ? sanitize(rawArtist) : '';
  const title = rawTitle ? sanitize(rawTitle) : '';
  if (artist && title) return `${artist} - ${title}`;
  return title || artist || '';
}

const NAME_MAX = 110;

function uniqueTarget(dir, base, ext, selfAbs) {
  const stem = base.length > NAME_MAX ? base.slice(0, NAME_MAX).trim() : base;
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  let p = path.join(dir, `${stem}${ext}`);
  if (same(p, selfAbs)) return p;
  let i = 2;
  while (fs.existsSync(p) && !same(p, selfAbs) && i <= 99) {
    p = path.join(dir, `${stem} (${i})${ext}`);
    i++;
  }
  return p;
}

/**
 * 按元数据把音频文件（连同同名 .lrc）重命名成「作者 - 标题.mp3」
 * 失败时不抛错，返回 changed:false（标签已经写进去了，不能让重命名拖垮整次操作）
 * @returns {{changed:boolean, from:string, to:string, lrcFrom:string, lrcTo:string, error:string}}
 */
function renameForMeta(audioAbs, meta) {
  const res = { changed: false, from: audioAbs, to: audioAbs, lrcFrom: '', lrcTo: '', error: '' };
  if (!audioAbs || !fs.existsSync(audioAbs)) return res;
  const base = fileBaseName(meta);
  if (!base) return res;
  const dir = path.dirname(audioAbs);
  const ext = path.extname(audioAbs) || '.mp3';
  const target = uniqueTarget(dir, base, ext, audioAbs);
  if (path.resolve(target).toLowerCase() === path.resolve(audioAbs).toLowerCase()) return res;
  try {
    fs.renameSync(audioAbs, target);
  } catch (e) {
    res.error = e.message;
    return res;
  }
  res.changed = true;
  res.to = target;
  const lrcOld = audioAbs.replace(/\.[^.]+$/, '.lrc');
  const lrcNew = target.replace(/\.[^.]+$/, '.lrc');
  if (fs.existsSync(lrcOld)) {
    try { fs.renameSync(lrcOld, lrcNew); res.lrcFrom = lrcOld; res.lrcTo = lrcNew; } catch (e) { /* ignore */ }
  }
  return res;
}

/** 用 ffprobe 读现有标签（批量编辑前先取当前值，实现「只填空字段」） */
function readTags(file) {
  return new Promise((resolve) => {
    if (!file || !fs.existsSync(file)) return resolve({});
    const p = spawn(getFFprobe(), ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    p.stdout.on('data', (d) => { buf += d.toString(); });
    p.on('close', () => {
      try {
        const j = JSON.parse(buf || '{}');
        const tags = (j.format && j.format.tags) || {};
        const lower = {};
        for (const [k, v] of Object.entries(tags)) lower[k.toLowerCase()] = v;
        resolve({
          title: lower.title || '',
          artist: lower.artist || '',
          album: lower.album || '',
          albumArtist: lower.album_artist || lower.albumartist || '',
          year: lower.date || lower.year || '',
          track: lower.track || lower.tracknumber || '',
          disc: lower.disc || lower.discnumber || '',
          genre: lower.genre || '',
          lyricist: lower.lyricist || '',
          composer: lower.composer || '',
          lyric: lower.lyric || lower.lyrics || lower.unsyncedlyrics || '',
        });
      } catch (e) {
        resolve({});
      }
    });
    p.on('error', () => resolve({}));
  });
}

/**
 * 批量修改元数据字段
 * @param {object[]} records bili-library 记录（需含 fileRel）
 * @param {object} fields {title, artist, album, albumArtist, year, genre, track, disc}
 * @param {string} mode 'overwrite' | 'fill'（只填空字段）
 */
async function batchEdit(records, fields, mode = 'overwrite', opts = {}) {
  const rename = opts.rename !== false;
  const out = [];
  for (const rec of records) {
    try {
      if (!rec.abs) throw new Error('文件路径无效');
      if (!fs.existsSync(rec.abs)) throw new Error('文件不存在');
      const cur = await readTags(rec.abs);
      const merged = { ...cur };
      for (const [k, v] of Object.entries(fields || {})) {
        if (v === undefined || v === null) continue;
        if (String(v) === '') {
          // 覆盖模式下允许「清空」某字段（fill 模式下空值视为不修改）
          if (mode === 'overwrite') delete merged[k];
          continue;
        }
        if (mode === 'fill' && cur[k]) continue;
        merged[k] = v;
      }
      const meta = {
        name: merged.title || '',
        artist: merged.artist || '',
        album: merged.album || '',
        albumArtist: merged.albumArtist || merged.artist || '',
        year: merged.year || '',
        genre: merged.genre || '',
        track: merged.track || '',
        disc: merged.disc || '',
        lyricist: merged.lyricist || '',
        composer: merged.composer || '',
      };
      await writeAudio(rec.abs, rec.abs, meta, {
        lyric: merged.lyric || '',
        bitrate: 0,
        // 覆盖模式先清空原有标签，否则被删掉的字段会从输入文件里原样复制回来
        clearMeta: mode === 'overwrite',
      });
      const tags = await readTags(rec.abs);
      // 同步同名 .lrc 的头信息（[ti:][ar:][al:），避免歌词文件与标签不一致
      if (rec.lrcRel && merged.lyric) exportLrc(rec.abs, { ...meta, lyric: merged.lyric }, merged.lyric);
      // 最后按新标签重命名文件（连同 .lrc），此时标签与歌词都已落盘
      const renamed = rename ? renameForMeta(rec.abs, meta) : { changed: false, to: rec.abs, error: '' };
      out.push({
        id: rec.id,
        ok: true,
        tags,
        newAbs: renamed.to,
        renamed: renamed.changed ? { from: renamed.from, to: renamed.to } : null,
        renameError: renamed.error || '',
      });
    } catch (e) {
      out.push({ id: rec.id, ok: false, error: e.message });
    }
  }
  return out;
}

module.exports = {
  cleanTitle, parseTitle, scoreCandidate, searchCandidates, autoMatch,
  buildMeta, writeAudio, exportLrc, readTags, batchEdit, downloadCover, sanitize,
  fileBaseName, renameForMeta, writeCover,
};
