'use strict';
/**
 * /fuck 命令纠错工具（lib/cli/correct.js）
 *
 * 编辑距离 / 近似词 / token 定位 / 「这个命令有哪些子命令和 --选项」的查询。
 * 纯逻辑，无终端输出；commands.js 的 fixCommandLine() 拿它拼改写规则。
 */
const {
  COMPLETION_META, QUALITY_LEVELS, DL_SOURCE_VALUES, LEVEL_VALUES,
} = require('./catalog');

/* ---------------- /fuck：输错命令自动改正（参考 thefuck 的「改写上一条」） ---------------- */

/** 编辑距离（Damerau：相邻换位算 1 步，`hlep`→`help` 是 1 而不是 2） */
function damerau(a, b) {
  const s = String(a || ''), t = String(b || '');
  const m = s.length, n = t.length;
  if (!m) return n;
  if (!n) return m;
  const d = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[m][n];
}

/**
 * 在一组候选词里找最像 input 的那个。
 * 返回 { word, dist, matches }；找不到返回 null。
 * - 长度 1 的候选不参与「长词少个字母」的匹配（否则 `qu` 会被认成别名 `q`）
 * - 前缀也算：`qu` 能认到 `quit`（2~3 个字母的缩写太常见了）
 */
function fuzzyWord(input, candidates, opts = {}) {
  const raw = String(input == null ? '' : input);
  const s = raw.toLowerCase();
  if (!s) return null;
  const pool = [...new Set((candidates || []).map((c) => String(c == null ? '' : c)).filter(Boolean))];
  // 中文 2 字短词常见是漏字/错字（「快睫」→「快捷键」），和长英文词一样放宽到 2 步
  const maxDist = opts.maxDist != null ? opts.maxDist : (s.length >= 6 || (/[^\x00-\x7f]/.test(s) && s.length >= 2) ? 2 : 1);
  const allowPrefix = opts.prefix !== false;
  let best = null;
  const tied = new Set();
  pool.forEach((cand, idx) => {
    const c = cand.toLowerCase();
    if (c === s) { best = { word: cand, dist: 0, matches: [cand], score: [-1, 0, 0, idx] }; tied.clear(); tied.add(cand); return; }
    if (best && best.dist === 0) return;          // 已经精确命中，不用再看别的
    let d = damerau(s, c);
    const isPrefix = allowPrefix && s.length >= 2 && c.startsWith(s) && (c.length - s.length) <= 3;
    let ok = d <= maxDist || isPrefix;
    if (c.length === 1 && s.length > 1) ok = false;   // 别名 q 不该把 qu 认走
    if (!ok) return;
    const score = [d, isPrefix ? 0 : 1, Math.abs(c.length - s.length), idx];
    const better = !best
      || score[0] < best.score[0]
      || (score[0] === best.score[0] && score[1] < best.score[1])
      || (score[0] === best.score[0] && score[1] === best.score[1] && score[2] < best.score[2])
      || (score[0] === best.score[0] && score[1] === best.score[1] && score[2] === best.score[2] && score[3] < best.score[3]);
    if (better) {
      best = { word: cand, dist: d, matches: [cand], score };
      tied.clear();
      tied.add(cand);
    } else if (best && score[0] === best.score[0] && score[1] === best.score[1] && score[2] === best.score[2]) {
      tied.add(cand);
    }
  });
  if (!best) return null;
  best.matches = [...tied];
  return best;
}

/** 扫描一行命令的 token 及其在原串里的位置（引号内整体算一个 token，并标记 quoted） */
function tokenSpans(line) {
  const s = String(line == null ? '' : line);
  const out = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    const start = i;
    let quote = '';
    let quoted = false;
    let val = '';
    while (i < s.length) {
      const ch = s[i];
      if (quote) {
        if (ch === quote) { quote = ''; i++; continue; }
        val += ch; i++; continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; quoted = true; i++; continue; }
      if (/\s/.test(ch)) break;
      val += ch; i++;
    }
    out.push({ raw: s.slice(start, i), text: val, start, end: i, quoted });
  }
  return out;
}

/** COMPLETION_META 里某条命令的选项定义（--limit= 这种拆掉等号） */
function flagSpecsOf(cmdName) {
  const meta = COMPLETION_META.find((m) => m.name === cmdName);
  const arr = (meta && Array.isArray(meta.flags)) ? meta.flags : [];
  return arr.map((f) => {
    if (typeof f === 'string') return { name: f.replace(/^--/, '').replace(/=$/, ''), values: null };
    if (!f || !f.flag) return null;
    const raw = String(f.flag).replace(/^--/, '');
    return { name: raw.replace(/=$/, ''), values: Array.isArray(f.values) ? f.values.map(String) : null };
  }).filter((x) => x && x.name);
}

function subsOfCmd(cmdName) {
  const meta = COMPLETION_META.find((m) => m.name === cmdName);
  let subs = meta ? meta.subs : null;
  if (typeof subs === 'function') { try { subs = subs(); } catch (e) { subs = []; } }
  return (Array.isArray(subs) ? subs : []).map(String);
}

/** 子命令位置上的「合法值」：通用子命令之外的几处嵌套取值 */
const SUBSEQ_RULES = {
  'loop': ['on', 'off'],
  'quote mode': ['auto', 'mix', 'custom'],
  'cover both': ['on', 'off'],
  'cover prefer': ['apple', 'spotify'],
  'cover pick': ['apple', 'spotify'],
  'cover quality': ['high', 'std'],
  'cover canvas': ['on', 'off'],
  'cover amll': ['mode', 'canvas', 'every', 'times', 'repeats', 'max', 'hide', 'lyric', 'reset', 'on', 'off', 'apple', 'spotify', 'both'],
  'cover amll mode': ['apple', 'spotify', 'both'],
  'cover amll canvas': ['on', 'off'],
  'cover amll hide': ['on', 'off'],
  'cover amll lyric': ['on', 'off'],
};

/** 选项取值白名单（打错拼写时改正） */
const FLAG_VALUE_RULES = {
  quality: QUALITY_LEVELS,
  source: DL_SOURCE_VALUES,
  level: LEVEL_VALUES,
  type: ['1', '10', '100', '1000'],
};


module.exports = {
  damerau, fuzzyWord, tokenSpans, flagSpecsOf, subsOfCmd, SUBSEQ_RULES, FLAG_VALUE_RULES,
};
