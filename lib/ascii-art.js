'use strict';
/**
 * 点阵图（ASCII / ANSI art）—— 把一张图片画进 cmd 里。
 *
 * 为什么用 ffmpeg 解码而不是装 sharp/jimp：
 *   项目本来就依赖系统 ffmpeg（下载、元数据都在用），
 *   一条 `-f rawvideo -pix_fmt rgb24 -` 就能把图缩好丢到 stdout，
 *   零新增依赖、零编译，Windows / macOS / Linux 行为一致。
 *
 * 两种渲染：
 *   color —— 半块字符 ▀：上半个像素做前景色、下半个做背景色，
 *            纵向分辨率翻倍，Windows Terminal / Win10+ 的 cmd 都支持 24-bit。
 *   mono  —— 灰度字符梯度（两行像素取均值），纯文本。
 *            TUI 面板按字符宽度截断，ANSI 会被切坏，所以面板里只能用这种。
 *
 * 生成结果按「文件 mtime + 尺寸」缓存在 data/ui-cache，启动不再重复解码。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const config = require('./config');
const { getFFmpeg, getFFprobe } = require('./ffmpeg');
const logger = require('./logger');
const { strWidth } = require('./cli/tui');

const log = logger.child('art');
const CACHE_DIR = path.join(config.DATA_DIR, 'ui-cache');
const RENDER_VERSION = 7;            // 改了渲染算法就 +1，让旧缓存失效
const RAMP = ' .:-=+*#%@';           // 由暗到亮
const ANSI_RE = /\x1b\[[0-9;]*m/g;

/** 配置默认值（data/config.json 的 ui 段） */
function settings() {
  const c = config.load();
  const ui = (c.ui && typeof c.ui === 'object') ? c.ui : {};
  return {
    image: String(ui.bannerImage || '').trim(),
    width: Math.max(16, Math.min(80, Number(ui.bannerWidth) || 40)),
    maxRows: Math.max(6, Math.min(30, Number(ui.bannerRows) || 18)),
    color: ui.bannerColor !== false,
    invert: ui.bannerInvert == null ? null : !!ui.bannerInvert,
    // 透明底：白底图只画角色本身，不铺白板（默认开）
    transparent: ui.bannerTransparent !== false,
    bgTol: Math.max(1, Math.min(40, Number(ui.bannerBgTol) || 8)),
  };
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim().slice(0, 200)));
      else resolve(stdout);
    });
  });
}

/** 图片原始尺寸（ffprobe）；失败返回 null，交给调用方兜底 */
async function probeSize(file) {
  try {
    const out = await run(getFFprobe(), [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'json', file,
    ], { encoding: 'utf8' });
    const d = JSON.parse(out);
    const s = (d.streams || [])[0] || {};
    if (s.width > 0 && s.height > 0) return { w: s.width, h: s.height };
  } catch (e) { /* 落到下面 */ }
  return null;
}

/** 按最大列宽 / 最大字符行数算目标像素尺寸（高度取偶数，半块字符才完整） */
function targetSize(imgW, imgH, maxW, maxRows) {
  const maxPixH = Math.max(8, maxRows * 2);
  let w = maxW;
  let h = Math.round(maxW * (imgH / imgW));
  if (h > maxPixH) {
    h = maxPixH;
    w = Math.round(maxPixH * (imgW / imgH));
  }
  h = Math.max(8, h - (h % 2));
  w = Math.max(12, Math.min(maxW, w));
  return { w, h };
}

/** 解码成 rgb24 原始像素 */
async function decode(file, w, h) {
  const buf = await run(getFFmpeg(), [
    '-v', 'error', '-i', file,
    '-vf', `scale=${w}:${h}:flags=lanczos`,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  if (!buf || buf.length < w * h * 3) throw new Error('ffmpeg 输出不完整');
  return buf;
}

/**
 * 超级采样解码：按 ss 倍分辨率解码，再做盒子下采样到目标尺寸。
 * 为什么要这样：
 *   ① 颜色取平均，比一次性缩到 1/3 尺寸更干净；
 *   ② 背景蒙版必须在高分辨率上算 —— 白底+白发的图，缩小后发丝边缘的
 *      墨线只剩半透明，蒙版会顺着渐变渗进头发里，表现就是「头发缺一块」。
 */
const SS = 3;   // 超级采样倍数

async function decodeSS(file, w, h) {
  const hw = w * SS;
  const hh = h * SS;
  const hi = await run(getFFmpeg(), [
    '-v', 'error', '-i', file,
    '-vf', `scale=${hw}:${hh}:flags=lanczos`,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ], { encoding: 'buffer', maxBuffer: 192 * 1024 * 1024 });
  if (!hi || hi.length < hw * hh * 3) throw new Error('ffmpeg 输出不完整');

  const out = Buffer.alloc(w * h * 3);
  const n = SS * SS;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          const i = (((y * SS + dy) * hw) + (x * SS + dx)) * 3;
          r += hi[i]; g += hi[i + 1]; b += hi[i + 2];
        }
      }
      const o = (y * w + x) * 3;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
    }
  }
  return { buf: out, hi, hw, hh };
}

/**
 * 蒙版收尾：修两种低分辨率下的难看痕迹（都只在很小范围内动手）。
 *   ① 孤立的前景小块（<= maxIsland 格）：白底图里几根细发丝被挖断后会变成
 *      「浮在背景上的一小块」，看着像多画了一块 → 直接并回背景。
 *   ② 被前景完全包住的小洞（<= maxHole 格）：轮廓线内侧残留的背景点，
 *      看着像头发上缺了一块 → 填成前景。
 * 大面积的一律不动，避免把角色身上的白色误伤成洞。
 */
function cleanMask(mask, w, h, opts = {}) {
  const maxIsland = opts.maxIsland == null ? 2 : opts.maxIsland;
  const maxHole = opts.maxHole == null ? 3 : opts.maxHole;
  const walk = (seed, wantVal, limit) => {
    const comp = [];
    const seen = new Set([seed]);
    const st = [seed];
    let touchBorder = false;
    while (st.length) {
      const p = st.pop();
      comp.push(p);
      const x = p % w;
      const y = (p - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touchBorder = true;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const q of nb) {
        if (q < 0 || seen.has(q)) continue;
        if (mask[q] !== wantVal) continue;
        seen.add(q);
        st.push(q);
      }
      if (comp.length > limit) return { comp, touchBorder: true, tooBig: true };
    }
    return { comp, touchBorder, tooBig: false };
  };

  // ② 先补小洞（背景 = 1）
  const seenBg = new Set();
  for (let p = 0; p < mask.length; p++) {
    if (mask[p] !== 1 || seenBg.has(p)) continue;
    const r = walk(p, 1, maxHole);
    for (const q of r.comp) seenBg.add(q);
    if (!r.tooBig && !r.touchBorder) for (const q of r.comp) mask[q] = 0;
  }

  // ① 再去孤立前景小块（前景 = 0）
  const seenFg = new Set();
  for (let p = 0; p < mask.length; p++) {
    if (mask[p] !== 0 || seenFg.has(p)) continue;
    const r = walk(p, 0, maxIsland);
    for (const q of r.comp) seenFg.add(q);
    if (!r.tooBig && !r.touchBorder) for (const q of r.comp) mask[q] = 1;
  }
  return mask;
}

/**
 * 真彩色半块：每行 w 个 ▀，上像素当前景、下像素当背景。
 *
 * 透明底（默认开）：蒙版里标成背景的格子输出空格 / 单半个块，不再铺背景色，
 * 白底图放进终端就只剩角色本身，不会带一块白板。
 * 蒙版由 `buildBgMaskHi` 在高分辨率上算好再下采样（见 decodeSS 的注释）。
 */
function renderColor(buf, w, h, opts = {}) {
  const mask = opts.mask || null;
  const lines = [];
  for (let y = 0; y < h; y += 2) {
    let line = '';
    let fg = null;
    let bg = null;
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const q = (y + 1 < h) ? p + w : -1;
      const tTop = mask ? mask[p] === 1 : false;
      const tBot = q < 0 ? true : (mask ? mask[q] === 1 : false);

      // 整格都是背景：清掉颜色，来个空格（终端自己的底色透出来）
      if (tTop && tBot) {
        if (fg !== null || bg !== null) { line += '\x1b[0m'; fg = null; bg = null; }
        line += ' ';
        continue;
      }

      const ci = p * 3;
      const cj = (q >= 0 ? q : p) * 3;
      const topCol = `${buf[ci]};${buf[ci + 1]};${buf[ci + 2]}`;
      const botCol = `${buf[cj]};${buf[cj + 1]};${buf[cj + 2]}`;

      // 只有下半有内容：用 ▄，底色让终端透出来
      if (tTop) {
        if (bg !== null) { line += '\x1b[49m'; bg = null; }
        if (fg !== botCol) { line += `\x1b[38;2;${botCol}m`; fg = botCol; }
        line += '▄';
        continue;
      }

      if (fg !== topCol) { line += `\x1b[38;2;${topCol}m`; fg = topCol; }
      if (tBot) {
        if (bg !== null) { line += '\x1b[49m'; bg = null; }
      } else if (bg !== botCol) {
        line += `\x1b[48;2;${botCol}m`;
        bg = botCol;
      }
      line += '▀';
    }
    // 行尾的透明格子（此时已无 SGR 生效）没必要占字节
    line = line.replace(/ +$/, '').replace(/(\x1b\[0m)+$/, '');
    lines.push(line ? `${line}\x1b[0m` : '');
  }
  return lines;
}

/**
 * 高分辨率背景蒙版 —— 透明底的关键。
 *
 * 做法：从四条边出发做 flood fill，只走「近白 且 几乎无边缘梯度」的像素，
 * 也就是被墨线挡住就停。白底 + 白发这种图，二者颜色几乎一样，
 * 单靠颜色阈值必然顺着发丝渗进去（头发缺一块）；把「边缘」当墙之后，
 * 轮廓线会把填充挡在头发外面。算完再按 SS×SS 下采样成输出格子的蒙版：
 * 只有绝大多数子像素都是背景时，那个半块字符才透明（半透明边缘保留下来，不会硬切）。
 *
 * @param {Buffer} hi 高分辨率 rgb24
 * @param {number} hw 高分辨率宽
 * @param {number} hh 高分辨率高
 * @param {object} opts { thr, edgeT, ratio, ss, w, h }
 */
function buildBgMaskHi(hi, hw, hh, opts = {}) {
  const ss = Math.max(1, Number(opts.ss) || SS);
  const ratio = Number.isFinite(Number(opts.ratio)) ? Number(opts.ratio) : 0.9;
  const edgeT = Math.max(0.005, Math.min(0.4, Number(opts.edgeT) || 0.03));
  const tol = Math.max(1, Math.min(40, Number(opts.tol) || 8));
  const w = Math.max(1, Math.round(hw / ss));
  const h = Math.max(1, Math.round(hh / ss));

  // 背景色不写死「白」：取四条边上像素的中位数。
  // 白底图通常就是 253 左右，米色/浅灰底也能自动适配。
  const bgc = (() => {
    const rs = [];
    const gs = [];
    const bs = [];
    for (let x = 0; x < hw; x++) {
      for (const y of [0, hh - 1]) {
        const i = (y * hw + x) * 3;
        rs.push(hi[i]); gs.push(hi[i + 1]); bs.push(hi[i + 2]);
      }
    }
    for (let y = 0; y < hh; y++) {
      for (const x of [0, hw - 1]) {
        const i = (y * hw + x) * 3;
        rs.push(hi[i]); gs.push(hi[i + 1]); bs.push(hi[i + 2]);
      }
    }
    const med = (a) => a.sort((m, n) => m - n)[Math.floor(a.length / 2)];
    return [med(rs), med(gs), med(bs)];
  })();

  // 亮度 + Sobel 梯度（边缘当墙，白底白发的图才不会顺着发丝渗进去）
  const lum = new Float32Array(hw * hh);
  const nearBg = new Uint8Array(hw * hh);
  for (let p = 0; p < hw * hh; p++) {
    const i = p * 3;
    lum[p] = hi[i] * 0.299 + hi[i + 1] * 0.587 + hi[i + 2] * 0.114;
    const d = Math.max(
      Math.abs(hi[i] - bgc[0]),
      Math.abs(hi[i + 1] - bgc[1]),
      Math.abs(hi[i + 2] - bgc[2]),
    );
    nearBg[p] = d <= tol ? 1 : 0;
  }
  const fillable = (p) => {
    if (!nearBg[p]) return false;
    const x = p % hw;
    const y = (p - x) / hw;
    const g = (xx, yy) => lum[Math.min(hh - 1, Math.max(0, yy)) * hw + Math.min(hw - 1, Math.max(0, xx))];
    const gx = (g(x + 1, y - 1) + 2 * g(x + 1, y) + g(x + 1, y + 1))
      - (g(x - 1, y - 1) + 2 * g(x - 1, y) + g(x - 1, y + 1));
    const gy = (g(x - 1, y + 1) + 2 * g(x, y + 1) + g(x + 1, y + 1))
      - (g(x - 1, y - 1) + 2 * g(x, y - 1) + g(x + 1, y - 1));
    return Math.sqrt(gx * gx + gy * gy) / (255 * 4) < edgeT;
  };

  const maskHi = new Uint8Array(hw * hh);
  const stack = [];
  for (let x = 0; x < hw; x++) {
    stack.push(x);
    stack.push((hh - 1) * hw + x);
  }
  for (let y = 0; y < hh; y++) {
    stack.push(y * hw);
    stack.push(y * hw + hw - 1);
  }
  while (stack.length) {
    const p = stack.pop();
    if (p < 0 || p >= hw * hh || maskHi[p] || !fillable(p)) continue;
    maskHi[p] = 1;
    const x = p % hw;
    if (x > 0) stack.push(p - 1);
    if (x < hw - 1) stack.push(p + 1);
    stack.push(p - hw);
    stack.push(p + hw);
  }

  // 下采样：子像素里背景占比够高才算透明
  const mask = new Uint8Array(w * h);
  const cell = ss * ss;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let n = 0;
      for (let dy = 0; dy < ss; dy++) {
        const yy = y * ss + dy;
        if (yy >= hh) { n += ss; continue; }
        for (let dx = 0; dx < ss; dx++) {
          const xx = x * ss + dx;
          if (xx >= hw) n++;
          else n += maskHi[yy * hw + xx];
        }
      }
      mask[y * w + x] = (n / cell) >= ratio ? 1 : 0;
    }
  }
  return mask;
}

/**
 * 灰度字符：两行像素取平均亮度。
 * 直接按 0~255 映射，白底图在黑底终端里会糊成一整片 @，所以：
 *   ① 2%~98% 分位拉伸对比度；
 *   ② 整体偏亮（白底图）时自动反相，深色内容才看得见；
 *   ③ 叠加 Sobel 式边缘强度 —— 白发、白底这些低对比区域全靠轮廓线撑起可辨识度。
 */
function renderMono(buf, w, h, opts = {}) {
  const total = w * h;
  const G = new Float32Array(total);
  for (let p = 0; p < total; p++) {
    const i = p * 3;
    G[p] = buf[i] * 0.299 + buf[i + 1] * 0.587 + buf[i + 2] * 0.114;
  }
  const sorted = Array.from(G).sort((a, b) => a - b);
  let lo = sorted[Math.floor(total * 0.005)] || 0;
  let hi = sorted[Math.floor(total * 0.995)] || 255;
  // 高调图（白底 + 白发）的亮部差异只有几级，拉伸反而把噪点放大成一片 @，
  // 差值太小时就不拉，交给边缘图去表达轮廓。
  if (hi - lo < 48) { lo = 0; hi = 255; }
  const span = Math.max(1, hi - lo);
  const avg = sorted.reduce((s, v) => s + v, 0) / (total || 1);
  const invert = opts.invert == null ? avg > 150 : !!opts.invert;

  // 边缘强度（0~1）：线稿、头发边缘在灰度里很淡，提出来单独加权
  const E = new Float32Array(total);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const xl = x > 0 ? p - 1 : p;
      const xr = x < w - 1 ? p + 1 : p;
      const yu = y > 0 ? p - w : p;
      const yd = y < h - 1 ? p + w : p;
      const gx = G[xr] - G[xl];
      const gy = G[yd] - G[yu];
      E[p] = Math.min(1, Math.sqrt(gx * gx + gy * gy) / 70);
    }
  }

  const n = RAMP.length - 1;
  const lines = [];
  for (let y = 0; y < h; y += 2) {
    let line = '';
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const q = (y + 1 < h ? p + w : p);
      const lum = (((G[p] - lo) / span) + ((G[q] - lo) / span)) / 2;
      const L = Math.max(0, Math.min(1, lum));
      const raw = Math.max(E[p], E[q]);
      const edge = Math.max(0, raw - 0.18) / 0.82;   // 去掉白底细纹的底噪
      let v = invert ? 1 - L : L;
      v = Math.max(v, edge * 0.75);
      line += RAMP[Math.round(Math.max(0, Math.min(1, v)) * n)];
    }
    lines.push(line.replace(/\s+$/, ''));
  }
  return lines;
}

/** 图片不可用时的兜底图案（纯 ASCII，任何代码页都不会乱码） */
function fallbackLines(color) {
  return [
    '       .-.       ',
    '      ( ♪ )      ',
    "       `-'       ",
    '  -------------  ',
    '   NETEASE ART   ',
    '  -------------  ',
  ];
}

function fileKey(file) {
  try {
    const st = fs.statSync(file);
    return crypto.createHash('md5').update(`${file}|${st.mtimeMs}|${st.size}`).digest('hex').slice(0, 12);
  } catch (e) {
    return '';
  }
}

function readCache(cacheFile) {
  try {
    return JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
  } catch (e) {
    return null;
  }
}

function writeCache(cacheFile, data) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(data), 'utf-8');
  } catch (e) { /* 缓存写不进去不影响显示 */ }
}

/**
 * 取点阵图。
 * @param {object} [opts] { color?:boolean, width?:number, maxRows?:number }
 * @returns {Promise<{lines:string[], width:number, height:number, color:boolean, source:string}>}
 */
async function getArt(opts = {}) {
  const cfg = settings();
  const color = opts.color == null ? cfg.color : !!opts.color;
  const wantW = Math.max(16, Math.min(80, Number(opts.width) || cfg.width));
  const maxRows = Math.max(6, Math.min(30, Number(opts.maxRows) || cfg.maxRows));
  const file = cfg.image;

  if (!file || !fs.existsSync(file)) {
    const lines = fallbackLines(color);
    return { lines, width: Math.max(...lines.map((l) => l.length)), height: lines.length, color, source: 'fallback' };
  }

  const key = fileKey(file);
  const invKey = cfg.invert == null ? 'a' : (cfg.invert ? 1 : 0);
  const transKey = cfg.transparent ? `t${cfg.bgTol}` : 'op';
  const cacheFile = key
    ? path.join(CACHE_DIR, `art-${key}-${wantW}x${maxRows}-${invKey}-${transKey}-v${RENDER_VERSION}.json`)
    : '';

  let data = cacheFile ? readCache(cacheFile) : null;
  if (!data || !Array.isArray(data.color) || !Array.isArray(data.mono)) {
    try {
      const size = (await probeSize(file)) || { w: 4, h: 3 };
      const { w, h } = targetSize(size.w, size.h, wantW, maxRows);
      const { buf, hi, hw, hh } = await decodeSS(file, w, h);
      const mask = cfg.transparent
        ? cleanMask(buildBgMaskHi(hi, hw, hh, { tol: cfg.bgTol, ss: SS }), w, h)
        : null;
      data = {
        w,
        h,
        color: renderColor(buf, w, h, { mask }),
        mono: renderMono(buf, w, h, { invert: cfg.invert }),
      };
      if (cacheFile) writeCache(cacheFile, data);
    } catch (e) {
      log.warn(`点阵图生成失败（用内置图案代替）：${e.message}`);
      const lines = fallbackLines(color);
      return { lines, width: Math.max(...lines.map((l) => l.length)), height: lines.length, color, source: 'fallback' };
    }
  }

  const lines = color ? data.color : data.mono;
  return { lines, width: data.w, height: data.h / 2, color, source: 'image' };
}

/** 去掉 ANSI 后的显示宽度（中文/emoji 按 2 列） */
function visibleWidth(str) {
  return strWidth(String(str || '').replace(ANSI_RE, ''));
}

/** 左右并排（neofetch 那种）：左列按可见宽度补空格，ANSI 不影响对齐 */
function mergeColumns(left, right, gap = 3) {
  const lw = left.reduce((m, l) => Math.max(m, visibleWidth(l)), 0);
  const n = Math.max(left.length, right.length);
  const out = [];
  for (let i = 0; i < n; i++) {
    const l = left[i] || '';
    const r = right[i] || '';
    if (!r) { out.push(l); continue; }
    out.push(l + ' '.repeat(Math.max(0, lw - visibleWidth(l) + gap)) + r);
  }
  return out;
}

module.exports = { getArt, visibleWidth, mergeColumns, settings, RAMP, buildBgMaskHi };
