'use strict';
/**
 * 终端进度条渲染（lib/cli/progress.js）
 *
 * 为什么单拆一个模块：
 *   TUI 实时任务区（lib/cli/tui.js）、/jobs 任务卡、/tasks 列表都要画进度条。
 *   以前只有 /jobs 里随手写的 `█…░` 两段色，这里统一成一套「现代」样式：
 *     - 1/8 格精度（▏▎▍▌▋▊▉█）—— 62% 不会四舍五入成 60% 那样一格一跳
 *     - 填充段真彩渐变（23 套终端主题各自的调色板，不写死颜色）
 *     - 流光扫过高亮（进行中动画；完成时静止）
 *     - 0% 时轨道上有脉冲点；未知总量（ratio=null）显示来回滑动的 indeterminate 条
 *
 * 只用真彩 + 块字符（U+258F…U+2588、░），不依赖 Nerd Font；宽度恰为 width 列，
 * 可直接放进 TUI 的框架行（strWidth 已忽略 ANSI 序列）。
 */
const themeMod = require('./theme');

// 第 n/8 格填充：index = round(frac * 8)，8 视为整格、0 为空
const PARTIAL = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];
const TRACK = '░';
const RESET = '\x1b[0m';

/** 从当前主题取十六进制颜色（支持调色板名 / accent / accent2 / bg） */
function colorHex(theme, key) {
  if (!theme) return '98abcc';
  if (key === 'accent') return theme.accent;
  if (key === 'accent2') return theme.accent2;
  if (key === 'bg') return theme.bg;
  return (theme.colors && theme.colors[key]) || theme.accent || '98abcc';
}

function parseHex(hex) {
  const h = String(hex || '').replace(/^#/, '');
  const s = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(s, 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** 多段渐变（stops 为十六进制颜色数组），t∈[0,1] → [r,g,b] */
function sampleGradient(stops, t) {
  const cols = stops.map(parseHex);
  if (cols.length === 1) return cols[0];
  const x = Math.max(0, Math.min(1, t)) * (cols.length - 1);
  const i = Math.min(cols.length - 2, Math.floor(x));
  const f = x - i;
  const a = cols[i];
  const b = cols[i + 1];
  return [
    Math.round(a[0] + (b[0] - a[0]) * f),
    Math.round(a[1] + (b[1] - a[1]) * f),
    Math.round(a[2] + (b[2] - a[2]) * f),
  ];
}

function fg(rgb) { return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`; }

/** 向白色提亮（流光高光） */
function brighten(rgb, k) {
  if (k <= 0) return rgb;
  return [
    Math.round(rgb[0] + (255 - rgb[0]) * k),
    Math.round(rgb[1] + (255 - rgb[1]) * k),
    Math.round(rgb[2] + (255 - rgb[2]) * k),
  ];
}

/** 预设配色对（按主题调色板名）：download 蓝紫粉 / job 青绿 / neutral 主副色 */
const PALETTES = {
  download: ['accent', 'mauve', 'accent2'],
  job: ['teal', 'blue', 'green'],
  neutral: ['accent', 'accent2'],
};

/**
 * 画一条宽度恰为 width 的进度条（带 ANSI 真彩）。
 *
 * @param {number|null} ratio 0~1；null = 总量未知（indeterminate，来回滑动）
 * @param {number} width      总列数（≥2）
 * @param {object} [opts]
 *   theme   主题对象（默认 theme.current()）
 *   time    Date.now()（动画相位；同一帧内传同一个值保证多行同步）
 *   animate 是否动画（默认 true）
 *   palette 'download' | 'job' | 'neutral'（默认 download），也可直接给 stops 数组
 *   reset   收尾复位序列（放在带底色的 TUI 行里时传「底色+正文色」，避免 0m 把行底色清掉）
 * @returns {string} 宽 width 列的字符串（含 ANSI）
 */
function renderBar(ratio, width, opts = {}) {
  const w = Math.max(2, Math.floor(Number(width) || 20));
  const theme = opts.theme || themeMod.current();
  const reset = opts.reset !== undefined ? opts.reset : RESET;
  const animate = opts.animate !== false;
  const time = Number.isFinite(opts.time) ? opts.time : Date.now();
  const stopsRaw = Array.isArray(opts.stops) ? opts.stops : (PALETTES[opts.palette] || PALETTES.download);
  const stops = stopsRaw.map((k) => colorHex(theme, k));
  const trackAnsi = theme.fg('overlay0');
  const dimTrack = theme.fg('overlay1');

  // 流光位置：每 1.6s 从左扫到右（带一点负偏移，进出更自然）
  const phase = animate ? ((time % 1600) / 1600) : -1;
  const sweep = phase >= 0 ? -2 + phase * (w + 4) : -99;

  const out = [];
  if (ratio === null || ratio === undefined || !Number.isFinite(Number(ratio))) {
    // ---- 未知总量：一段 25% 宽的光条来回滑 ----
    const seg = Math.max(2, Math.round(w * 0.28));
    const span = w + seg;
    const pos = animate ? Math.floor((time / 18) % span) : Math.floor((w - seg) / 2);
    const start = pos - seg;
    for (let i = 0; i < w; i++) {
      if (i >= start && i < start + seg) {
        const t = seg > 1 ? (i - start) / (seg - 1) : 1;
        out.push(fg(sampleGradient(stops, t)) + '█');
      } else {
        out.push(trackAnsi + TRACK);
      }
    }
    return out.join('') + reset;
  }

  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  const cells = r * w;
  let full = Math.floor(cells);
  let fracIdx = Math.round((cells - full) * 8);
  if (fracIdx >= 8) { full += 1; fracIdx = 0; }
  full = Math.min(w, full);
  const part = fracIdx > 0 && full < w ? PARTIAL[fracIdx] : '';
  const filledW = full + (part ? 1 : 0);
  const trackN = Math.max(0, w - filledW);

  // 填充：按横向位置取渐变，进行中就叠一道向右扫的流光（完成态静止）
  for (let i = 0; i < full; i++) {
    const t = w > 1 ? i / (w - 1) : 0;
    let rgb = sampleGradient(stops, t);
    if (phase >= 0) {
      const boost = Math.max(0, 1 - Math.abs(i - sweep) / 2.4) * 0.5;
      rgb = brighten(rgb, boost);
    }
    out.push(fg(rgb) + '█');
  }
  if (part) {
    const t = w > 1 ? full / (w - 1) : 0;
    let rgb = sampleGradient(stops, t);
    if (phase >= 0) {
      const boost = Math.max(0, 1 - Math.abs(full - sweep) / 2.4) * 0.5;
      rgb = brighten(rgb, boost);
    }
    out.push(fg(rgb) + part);
  }
  // 轨道：默认暗灰 ░；0% 且开动画时跑一个脉冲点（告诉用户「在跑，不是卡住」）
  let pulse = -1;
  if (r <= 0 && phase >= 0) {
    pulse = Math.floor(phase * (w + 1)) % (w + 1);
    if (pulse >= w) pulse = -1;
  }
  if (trackN > 0) {
    if (pulse >= 0 && pulse < trackN) {
      const head = sampleGradient(stops, 1);
      out.push(fg(head) + '▌');
      if (trackN > 1) out.push(trackAnsi + TRACK.repeat(trackN - 1));
    } else if (r >= 1) {
      out.push(trackAnsi + TRACK.repeat(trackN));
    } else {
      out.push(dimTrack + TRACK.repeat(trackN));
    }
  }
  return out.join('') + reset;
}

/** 粗略剩余时间（和 /jobs 同口径的人话） */
function fmtEta(ms) {
  if (ms == null || !Number.isFinite(ms)) return '';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return '不到 5 秒';
  if (s < 60) return `约 ${s} 秒`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return r >= 5 ? `约 ${m} 分 ${r} 秒` : `约 ${m} 分钟`;
  const h = Math.floor(m / 60);
  return `约 ${h} 小时 ${m % 60} 分`;
}

/** 每秒进度（首/分）→ 人话 */
function fmtRate(perMin) {
  if (perMin == null || !Number.isFinite(perMin) || perMin <= 0) return '';
  if (perMin >= 100) return `${Math.round(perMin)} 首/分`;
  return `${perMin.toFixed(1)} 首/分`;
}

module.exports = { renderBar, fmtEta, fmtRate, PALETTES, PARTIAL, TRACK };
