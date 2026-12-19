'use strict';
/**
 * WebUI 配色方案（网页端「换肤」）。
 *
 * 网页的样式全部走 Material 3 的设计令牌（`--md-primary` / `--md-surface-container` …），
 * 所以换配色 = 换一组变量，不用碰 style.css 里的任何一条规则：
 *   · `:root`（日间）与 `html[data-theme="dark"]`（深色）是内置的「Material 紫」两套默认值
 *   · 其它方案由这里算出来，前端用 `documentElement.style.setProperty()` 覆盖（内联样式优先级最高）
 *
 * 为什么只给「种子色」然后算：M3 一套完整配色有 30 多个令牌，手写 8 套 × 2 模式 = 500 多个色值，
 * 改一个就全得跟着调。这里每个方案每种模式只写 8 个种子（底色 / 卡片色 / 主色 / 副色 / 正文 /
 * 成功 / 警告 / 错误），其余按 M3 的明暗关系推出来（容器色 = 主色往背景里兑、outline = 正文往背景里兑…）。
 *
 * 配色取自 CLI 面板同一批预设（fish-theme-damin / catppuccin 一系），终端和网页看起来才像一套东西。
 */

/** 每个方案的种子色：bg 底色、surface 卡片、primary 主色、tertiary 副色、text 正文、success/warning/error */
const SCHEMES = [
  {
    // 内置：直接用 style.css 里的 :root / [data-theme=dark] 两套，不覆盖任何变量
    name: 'material',
    label: 'Material 紫',
    note: '默认（内置两套）',
    builtin: true,
  },
  {
    name: 'mocha',
    label: 'Damin Mocha',
    note: 'CLI 面板默认',
    light: { bg: '#eff1f5', surface: '#dce0e8', primary: '#7287bd', tertiary: '#cf7196', text: '#4c4f69', success: '#40a02b', warning: '#df8e1d', error: '#d20f39' },
    dark: { bg: '#1e1e2e', surface: '#313244', primary: '#98abcc', tertiary: '#e890b0', text: '#cdd6f4', success: '#a6e3a1', warning: '#f9e2af', error: '#f38ba8' },
  },
  {
    name: 'gruvbox',
    label: 'Gruvbox',
    note: '暖土色，护眼',
    light: { bg: '#fbf1c7', surface: '#ebdbb2', primary: '#458588', tertiary: '#b16286', text: '#3c3836', success: '#79740e', warning: '#b57614', error: '#cc241d' },
    dark: { bg: '#282828', surface: '#3c3836', primary: '#83a598', tertiary: '#d3869b', text: '#ebdbb2', success: '#b8bb26', warning: '#fabd2f', error: '#fb4934' },
  },
  {
    name: 'tokyonight',
    label: 'Tokyo Night',
    note: '深蓝 + 霓虹',
    light: { bg: '#e6e7ed', surface: '#d0d5e3', primary: '#2e7de9', tertiary: '#9854f1', text: '#3760bf', success: '#587539', warning: '#8c6c3e', error: '#f52a65' },
    dark: { bg: '#1a1b26', surface: '#292e42', primary: '#7aa2f7', tertiary: '#bb9af7', text: '#c0caf5', success: '#9ece6a', warning: '#e0af68', error: '#f7768e' },
  },
  {
    name: 'nord',
    label: 'Nord',
    note: '低饱和冷色',
    light: { bg: '#eceff4', surface: '#dfe3ec', primary: '#5e81ac', tertiary: '#a3709b', text: '#2e3440', success: '#6d8f5d', warning: '#c98a2a', error: '#bf616a' },
    dark: { bg: '#2e3440', surface: '#3b4252', primary: '#88c0d0', tertiary: '#b48ead', text: '#eceff4', success: '#a3be8c', warning: '#ebcb8b', error: '#bf616a' },
  },
  {
    name: 'dracula',
    label: 'Dracula',
    note: '高对比暗色',
    light: { bg: '#f7f7fb', surface: '#e6e6ef', primary: '#7b5bd6', tertiary: '#b5508c', text: '#282a36', success: '#2f9e44', warning: '#b8860b', error: '#d7263d' },
    dark: { bg: '#282a36', surface: '#44475a', primary: '#8be9fd', tertiary: '#bd93f9', text: '#f8f8f2', success: '#50fa7b', warning: '#ffb86c', error: '#ff5555' },
  },
  {
    name: 'rosepine',
    label: 'Rosé Pine',
    note: '玫瑰灰',
    light: { bg: '#faf4ed', surface: '#f2e9e1', primary: '#286983', tertiary: '#d7827e', text: '#575279', success: '#56949f', warning: '#ea9d34', error: '#b4637a' },
    dark: { bg: '#191724', surface: '#26233a', primary: '#9ccfd8', tertiary: '#ebbcba', text: '#e0def4', success: '#3e8f7a', warning: '#f6c177', error: '#eb6f92' },
  },
  {
    name: 'solarized',
    label: 'Solarized',
    note: '经典米黄 / 深青',
    light: { bg: '#fdf6e3', surface: '#eee8d5', primary: '#268bd2', tertiary: '#d33682', text: '#586e75', success: '#859900', warning: '#b58900', error: '#dc322f' },
    dark: { bg: '#002b36', surface: '#073642', primary: '#268bd2', tertiary: '#d33682', text: '#93a1a1', success: '#859900', warning: '#b58900', error: '#dc322f' },
  },
];

const DEFAULT = 'material';

/* ---------------- 颜色小工具（都是纯函数，方便单独测） ---------------- */
function hexToRgb(hex) {
  const h = String(hex || '').replace(/^#/, '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.padEnd(6, '0').slice(0, 6);
  const n = parseInt(full, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbToHex(r, g, b) {
  const p = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${p(r)}${p(g)}${p(b)}`;
}

/** a、b 之间插值：t=0 全 a，t=1 全 b */
function mix(a, b, t) {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  const k = Math.max(0, Math.min(1, Number(t) || 0));
  return rgbToHex(x.r + (y.r - x.r) * k, x.g + (y.g - x.g) * k, x.b + (y.b - x.b) * k);
}

/** 往白（amt>0）或黑（amt<0）方向压 */
function shade(c, amt) {
  return amt >= 0 ? mix(c, '#ffffff', amt) : mix(c, '#000000', -amt);
}

/** 相对亮度（WCAG 公式），用来决定「上面该写白字还是黑字」 */
function lum(c) {
  const { r, g, b } = hexToRgb(c);
  const f = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** 对比度（WCAG AA 的算法，1~21） */
function contrast(a, b) {
  const l1 = lum(a);
  const l2 = lum(b);
  const hi = l1 > l2 ? l1 : l2;
  const lo = l1 > l2 ? l2 : l1;
  return (hi + 0.05) / (lo + 0.05);
}

/** 这个底色上应该用深色还是浅色字：白字黑字都算一遍，挑更清楚的那个（别按亮度阈值猜，中色调会猜错） */
function onColor(c) {
  return contrast('#ffffff', c) >= contrast('#141219', c) ? '#ffffff' : '#141219';
}

/**
 * 把颜色往「能看清」的方向推，直到和这些底色都达到 min 对比度。
 * 暗色模式往白提、日间往黑压 —— 只动明度，色相不带跑偏。
 */
function ensureContrast(c, bgs, min, dark) {
  let out = c;
  for (let i = 0; i < 24; i++) {
    let worst = Infinity;
    for (const b of bgs) worst = Math.min(worst, contrast(out, b));
    if (worst >= min) break;
    out = shade(out, dark ? 0.05 : -0.05);
  }
  return out;
}

function rgba(c, alpha) {
  const { r, g, b } = hexToRgb(c);
  return `rgba(${r},${g},${b},${alpha})`;
}

/**
 * 由种子色推出一整套 M3 令牌。
 * @param {object} seed  { bg, surface, primary, tertiary, text, success, warning, error }
 * @param {'light'|'dark'} mode
 * @returns {Object<string,string>} 形如 { '--md-primary': '#…', … }
 */
function tokensOf(seed, mode) {
  const dark = mode === 'dark';
  const { bg, surface, text } = seed;

  // 卡片层次：暗色模式「high/highest 更亮」，日间「lowest 更白」——照 M3 的语义来
  const surfaceLowest = shade(bg, dark ? -0.12 : 0.1);
  const surfaceLow = shade(bg, dark ? 0.03 : -0.02);
  const surfaceHigh = shade(surface, dark ? 0.06 : -0.03);
  const surfaceHighest = shade(surface, dark ? 0.11 : -0.055);
  const surfaceDim = shade(bg, -0.08);
  const surfaceBright = shade(bg, 0.12);
  const surfaces = [bg, surfaceLowest, surfaceLow, surface, surfaceHigh, surfaceHighest];

  // 语义色：原样用种子，但保证「当文字用」时在每一种卡片底色上都看得清
  // （日间模式下的 #df8e1d 这种亮橙，直接放浅色卡片上只有 2.3，等于看不清）
  const primary = ensureContrast(seed.primary, surfaces, dark ? 3.2 : 3.4, dark);
  const tertiary = ensureContrast(seed.tertiary, surfaces, dark ? 3.2 : 3.0, dark);
  const success = ensureContrast(seed.success || mix(primary, '#2f9e44', 0.6), surfaces, 3.2, dark);
  const warning = ensureContrast(seed.warning || '#c98a2a', surfaces, 3.2, dark);
  const error = ensureContrast(seed.error || '#d7263d', surfaces, 3.4, dark);

  const onSurface = text;
  const onSurfaceVariant = ensureContrast(mix(text, bg, 0.3), surfaces, 3.4, dark);
  const outline = ensureContrast(mix(text, bg, 0.5), surfaces, 2.6, dark);
  const outlineVariant = mix(text, bg, 0.74);

  const primaryContainer = mix(primary, surface, dark ? 0.72 : 0.86);
  const onPrimaryContainer = mix(onColor(primaryContainer), primary, 0.3);
  const secondary = mix(primary, text, 0.42);
  const secondaryContainer = mix(secondary, surface, dark ? 0.72 : 0.86);
  const onSecondaryContainer = mix(onColor(secondaryContainer), secondary, 0.3);
  const tertiaryContainer = mix(tertiary, surface, dark ? 0.72 : 0.86);
  const onTertiaryContainer = mix(onColor(tertiaryContainer), tertiary, 0.3);
  const errorContainer = mix(error, surface, dark ? 0.68 : 0.84);
  const successContainer = mix(success, surface, dark ? 0.7 : 0.85);

  return {
    '--md-primary': primary,
    '--md-on-primary': onColor(primary),
    '--md-primary-container': primaryContainer,
    '--md-on-primary-container': onPrimaryContainer,

    '--md-secondary': secondary,
    '--md-on-secondary': onColor(secondary),
    '--md-secondary-container': secondaryContainer,
    '--md-on-secondary-container': onSecondaryContainer,

    '--md-tertiary': tertiary,
    '--md-on-tertiary': onColor(tertiary),
    '--md-tertiary-container': tertiaryContainer,
    '--md-on-tertiary-container': onTertiaryContainer,

    '--md-surface': bg,
    '--md-surface-dim': surfaceDim,
    '--md-surface-bright': surfaceBright,
    '--md-surface-container-lowest': surfaceLowest,
    '--md-surface-container-low': surfaceLow,
    '--md-surface-container': surface,
    '--md-surface-container-high': surfaceHigh,
    '--md-surface-container-highest': surfaceHighest,

    '--md-on-surface': onSurface,
    '--md-on-surface-variant': onSurfaceVariant,
    '--md-outline': outline,
    '--md-outline-variant': outlineVariant,
    '--md-inverse-surface': onSurface,
    '--md-inverse-on-surface': bg,

    '--md-error': error,
    '--md-error-container': errorContainer,
    '--md-on-error-container': mix(onColor(errorContainer), error, 0.3),
    '--md-success': success,
    '--md-success-container': successContainer,
    '--md-warning': warning,

    // 阴影的色调跟着方案的主色走（内置那套写死了紫色 rgba(27,17,89,…)）
    '--md-elev1': `0 1px 2px ${rgba(primary, 0.1)}, 0 1px 3px 1px ${rgba(primary, 0.06)}`,
    '--md-elev2': `0 2px 6px 2px ${rgba(primary, 0.1)}, 0 1px 2px ${rgba(primary, 0.1)}`,
    '--md-elev3': `0 8px 12px 3px ${rgba(primary, 0.12)}, 0 4px 8px ${rgba(primary, 0.1)}`,
  };
}

function byName(name) {
  const n = String(name || '').trim().toLowerCase();
  return SCHEMES.find((s) => s.name === n) || null;
}

/** 当前方案名（非法/读不到就默认 material） */
function normalize(name) {
  const s = byName(name);
  return s ? s.name : DEFAULT;
}

/** 某个方案在某个模式下的令牌表；内置方案返回 null（= 让 CSS 的默认值生效） */
function tokens(name, mode) {
  const s = byName(name);
  if (!s || s.builtin) return null;
  const seed = mode === 'dark' ? s.dark : s.light;
  return seed ? tokensOf(seed, mode) : null;
}

/** 给前端/命令用：方案列表（含两种模式的完整令牌） */
function catalog() {
  return SCHEMES.map((s) => ({
    name: s.name,
    label: s.label,
    note: s.note || '',
    builtin: !!s.builtin,
    // 内置方案的令牌由 CSS 提供，这里给一份「同色系」的参考值，方便前端统一处理预览色块
    seed: s.builtin ? { light: null, dark: null } : { light: s.light, dark: s.dark },
  }));
}

module.exports = {
  list: () => SCHEMES.map((s) => ({ name: s.name, label: s.label, note: s.note || '', builtin: !!s.builtin })),
  names: () => SCHEMES.map((s) => s.name),
  has: (name) => !!byName(name),
  normalize,
  tokens,
  catalog,
  tokensOf,
  DEFAULT,
  // 导出小工具，方便自测/别的模块复用
  _colors: { mix, shade, lum, onColor, hexToRgb, rgbToHex, rgba },
};
