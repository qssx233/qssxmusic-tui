'use strict';
/**
 * CLI 配色（参考 fish-theme-damin）
 *
 * 出处：https://github.com/miniex/fish-theme-damin —— 一个「小而克制」的 fish 提示符主题：
 * 双色主调 #98ABCC / #E890B0、纯 dingbat 符号（✿ ❥）、不依赖 Nerd Font。
 * 这里把它的「预设配色表」（19 套里的 17 套固定十六进制色）搬过来给终端面板用：
 *
 *   - 默认 mocha：底色 #1e1e2e，正文 #cdd6f4，主色 #98ABCC，副色 #E890B0
 *   - config.ui.cliTheme 可以换（mocha/latte/gruvbox/tokyonight/nord/dracula/solarized/...）
 *   - 只用 24-bit 真彩 + 0m/1m/2m，不引入 Nerd Font 字形（Windows Terminal、conhost 都认）
 *
 * 字体建议（作者配套的 kitty 配置）：英文/数字 **D2Coding**，中文回退 **ChillRoundM**（寒蝉全圆体），
 * 字形兜底 Symbols Nerd Font Mono。CLI 自己只用 dingbat 与汉字，不装 Nerd Font 也不会出豆腐块。
 */
const config = require('../config');

const ESC = '\x1b[';
const RESET = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;

/** 调色板顺序与 damin 表一致：text blue mauve green pink peach red flamingo overlay1 surface0 maroon overlay0 yellow teal */
const KEYS = ['text', 'blue', 'mauve', 'green', 'pink', 'peach', 'red', 'flamingo',
  'overlay1', 'surface0', 'maroon', 'overlay0', 'yellow', 'teal'];

/**
 * 预设表：`dark|主色 副色|14 色|底色`（十六进制原样抄自 damin 的 _damin_palette_table）
 * 只收「固定十六进制」的 17 套；terminal-dark / terminal-light 依赖终端自己的 16 色，不适合作面板底色。
 */
const RAW = {
  mocha: 'dark|98abcc e890b0|cdd6f4 89b4fa cba6f7 a6e3a1 f5c2e7 fab387 f38ba8 f2cdcd 7f849c 313244 eba0ac 6c7086 f9e2af 94e2d5|1e1e2e',
  macchiato: 'dark|98abcc e890b0|cad3f5 8aadf4 c6a0f6 a6da95 f5bde6 f5a97f ed8796 f0c6c6 8087a2 363a4f ee99a0 6e738d eed49f 8bd5ca|24273a',
  frappe: 'dark|98abcc e890b0|c6d0f5 8caaee ca9ee6 a6d189 f4b8e4 ef9f76 e78284 eebebe 838ba7 414559 ea999c 737994 e5c890 81c8be|303446',
  latte: 'light|98abcc e890b0|4c4f69 1e66f5 8839ef 40a02b ea76cb fe640b d20f39 dd7878 8c8fa1 ccd0da e64553 9ca0b0 df8e1d 179299|eff1f5',
  gruvbox: 'dark|83a598 d3869b|ebdbb2 83a598 d3869b b8bb26 fb4934 fe8019 fb4934 e78a4e 928374 504945 ea6962 7c6f64 fabd2f 8ec07c|282828',
  'gruvbox-light': 'light|458588 b16286|3c3836 458588 b16286 98971a cc241d d65d0e cc241d af3a03 7c6f64 ebdbb2 9d0006 928374 d79921 689d6a|fbf1c7',
  tokyonight: 'dark|7aa2f7 bb9af7|c0caf5 7aa2f7 bb9af7 9ece6a f7768e ff9e64 f7768e e0af68 565f89 414868 ff757f 414868 e0af68 73daca|1a1b26',
  rosepine: 'dark|9ccfd8 ebbcba|e0def4 9ccfd8 c4a7e7 31748f ebbcba f6c177 eb6f92 ebbcba 6e6a86 26233a eb6f92 524f67 f6c177 9ccfd8|191724',
  nord: 'dark|88c0d0 b48ead|eceff4 81a1c1 b48ead a3be8c b48ead d08770 bf616a d08770 4c566a 3b4252 bf616a 4c566a ebcb8b 88c0d0|2e3440',
  dracula: 'dark|8be9fd bd93f9|f8f8f2 8be9fd bd93f9 50fa7b ff79c6 ffb86c ff5555 ffb86c 6272a4 44475a ff5555 6272a4 f1fa8c 8be9fd|282a36',
  solarized: 'dark|268bd2 d33682|839496 268bd2 6c71c4 859900 d33682 cb4b16 dc322f cb4b16 586e75 073642 dc322f 657b83 b58900 2aa198|002b36',
  'solarized-light': 'light|268bd2 d33682|657b83 268bd2 6c71c4 859900 d33682 cb4b16 dc322f cb4b16 93a1a1 eee8d5 dc322f 839496 b58900 2aa198|fdf6e3',
  base16: 'dark|7cafc2 ba8baf|d8d8d8 7cafc2 ba8baf a1b56c ba8baf dc9656 ab4642 dc9656 585858 282828 ab4642 585858 f7ca88 86c1b9|181818',
  'base16-light': 'light|7cafc2 ba8baf|383838 7cafc2 ba8baf a1b56c ba8baf dc9656 ab4642 dc9656 b8b8b8 e8e8e8 ab4642 b8b8b8 f7ca88 86c1b9|f8f8f8',
  zenburn: 'dark|8cd0d3 dca3a3|dcdccc 8cd0d3 dc8cc3 7f9f7f dca3a3 dfaf8f cc9393 dca3a3 7f9f7f 4f4f4f cc9393 606060 f0dfaf 93e0e3|3f3f3f',
  colorblind: 'dark|56b4e9 e69f00|eeeeee 0072b2 cc79a7 009e73 e69f00 e69f00 d55e00 e69f00 888888 3a3a3a d55e00 666666 f0e442 56b4e9|1a1a1a',
  'high-contrast': 'dark|87ceeb ff79c6|ffffff 87ceeb ff79c6 00ff88 ff5577 ffaa00 ff3344 ffaa00 999999 1a1a1a ff3344 666666 ffe600 00d4ff|000000',
};

const LABEL = {
  mocha: 'Damin Mocha', macchiato: 'Damin Macchiato', frappe: 'Damin Frappe', latte: 'Damin Latte',
  gruvbox: 'Damin Gruvbox', 'gruvbox-light': 'Damin Gruvbox Light', tokyonight: 'Damin Tokyo Night',
  rosepine: 'Damin Rose Pine', nord: 'Damin Nord', dracula: 'Damin Dracula',
  solarized: 'Damin Solarized', 'solarized-light': 'Damin Solarized Light',
  base16: 'Damin Base16', 'base16-light': 'Damin Base16 Light', zenburn: 'Damin Zenburn',
  colorblind: 'Damin Colorblind', 'high-contrast': 'Damin High Contrast',
};

const DEFAULT = 'mocha';
let cache = new Map();

/** '#98abcc' / '98abcc' → '\x1b[38;2;152;171;204m'（前景）或 '\x1b[48;…m'（背景） */
function ansiOf(hex, bg) {
  const h = String(hex || '').replace(/^#/, '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16) || 0;
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `${ESC}${bg ? 48 : 38};2;${r};${g};${b}m`;
}

/** 把一个预设解析成 { name, label, dark, accent, accent2, bg, colors, fg(), bgOf() } */
function build(name) {
  if (cache.has(name)) return cache.get(name);
  const row = RAW[name] || RAW[DEFAULT];
  const [mode, accents, cols, bgHex] = row.split('|');
  const accentsArr = accents.split(' ');
  const colsArr = cols.split(' ');
  const colors = {};
  KEYS.forEach((k, i) => { colors[k] = colsArr[i] || colors.text || 'cdd6f4'; });
  const hexOf = (k) => (k === 'accent' ? accentsArr[0] : k === 'accent2' ? accentsArr[1] : k === 'bg' ? bgHex : colors[k]);
  const fgCache = {};
  const bgCache = {};
  const t = {
    name,
    label: LABEL[name] || name,
    dark: mode !== 'light',
    accent: hexOf('accent'),
    accent2: hexOf('accent2'),
    bg: hexOf('bg'),
    colors,
    /** 前景色转义（传调色板名或 accent/accent2/bg） */
    fg(k) {
      if (!fgCache[k]) fgCache[k] = ansiOf(hexOf(k));
      return fgCache[k];
    },
    /** 背景色转义 */
    bgOf(k) {
      if (!bgCache[k]) bgCache[k] = ansiOf(hexOf(k), true);
      return bgCache[k];
    },
    /** 给一段文字上色并复位（单行用） */
    paint(k, text) { return `${this.fg(k)}${text}${RESET}`; },
  };
  cache.set(name, t);
  return t;
}

/** 当前预设名（读 config.ui.cliTheme，非法/读不到就 mocha） */
function currentName() {
  let v = '';
  try {
    const c = config.load();
    v = String((c && c.ui && c.ui.cliTheme) || '').trim().toLowerCase();
  } catch (e) { v = ''; }
  if (v && RAW[v]) return v;
  return DEFAULT;
}

/** 当前预设（已解析） */
function current() { return build(currentName()); }

module.exports = {
  list: () => Object.keys(RAW),
  has: (name) => !!RAW[String(name || '').toLowerCase()],
  get: (name) => build(RAW[String(name || '').toLowerCase()] ? String(name).toLowerCase() : DEFAULT),
  current,
  currentName,
  keys: KEYS,
  reset: RESET,
  bold: BOLD,
  dim: DIM,
  ansiOf,
  /** 主题里的 dingbat 符号（纯字形，不需要 Nerd Font） */
  symbols: { flower: '✿', heart: '❥', ok: '✔', fail: '✖', dot: '·', play: '▶', pause: '⏸' },
  /** 字体建议：英文/数字用 D2Coding（等宽，作者 kitty 配置同款），中文回退 ChillRoundM（寒蝉全圆体）。
   *  两个都装了之后，终端会按字形覆盖自动「拉丁走 D2Coding、汉字走 ChillRoundM」。 */
  font: {
    latin: 'D2Coding',
    cjk: 'ChillRoundM',
    cjkAlias: ['Chill Round M', 'ChillRound M', '寒蝉全圆体'],
    fallback: 'Symbols Nerd Font Mono',
    stack: '"D2Coding", "ChillRoundM", "Chill Round M", "寒蝉全圆体", ui-monospace, Consolas, monospace',
  },
  source: 'https://github.com/miniex/fish-theme-damin',
};
