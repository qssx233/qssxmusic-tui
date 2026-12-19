'use strict';
/**
 * CLI 帮助 / 手册渲染（lib/cli/help-render.js）
 *
 * 把 catalog.js 的数据排版成终端文本：折行（优先按词/中文断）、两列表格对齐、
 * 页脚快捷键打包、单命令参数卡（/help <命令>）、/manual 的 Markdown 块渲染。
 * 纯函数（颜色通过 paint / theme 传入），不依赖 commands.js 的执行状态。
 */
const theme = require('./theme');
const { strWidth } = require('./tui');
const { COMMAND_ALIAS, COMMAND_DOCS } = require('./catalog');

/** 按显示宽度右补空格（和 commands.js 的 pad 同口径；独立小工具避免反向依赖） */
function padWidth(s, width) {
  const str = String(s == null ? '' : s);
  const w = strWidth(str);
  return w >= width ? str : str + ' '.repeat(width - w);
}

/**
 * 帮助说明的折行：按显示宽度来，但优先在空格 / 中文之间断，
 * 不把 `--limit=10`、`spotify-token` 这种英文词从中间劈开；单个词超宽才硬切。
 * 返回 [{ s, at }]，at 是该段在原文里的起始下标（后面按它上色）。
 */
function wrapHelpText(text, width) {
  const limit = Math.max(8, width);
  const toks = [];
  const re = /(\s+)|([\x21-\x7E]+)|([\s\S])/g;
  let m;
  while ((m = re.exec(text)) !== null) toks.push({ s: m[0], at: m.index, space: !!m[1] });
  // 标点不落单：收尾标点粘前一个词（行尾不会只剩一个「）」），开头括号粘后一个词
  const CLOSE = new Set(['）', '】', '》', '」', '』', '，', '。', '、', '；', '：', '！', '？', ')', ']', ',', '.', ';', ':', '!', '?']);
  const OPEN = new Set(['（', '【', '《', '「', '『', '(']);
  for (let i = 1; i < toks.length; i++) {
    if (!toks[i].space && CLOSE.has(toks[i].s) && !toks[i - 1].space) {
      toks[i - 1] = { s: toks[i - 1].s + toks[i].s, at: toks[i - 1].at, space: false };
      toks.splice(i, 1); i--;
    }
  }
  for (let i = 0; i < toks.length - 1; i++) {
    if (!toks[i].space && OPEN.has(toks[i].s) && !toks[i + 1].space) {
      toks[i] = { s: toks[i].s + toks[i + 1].s, at: toks[i].at, space: false };
      toks.splice(i + 1, 1);
    }
  }
  const rows = [];
  let cur = '', curAt = 0, curW = 0;
  const flush = (dropTrailSpace) => {
    const s = dropTrailSpace ? cur.replace(/ +$/, '') : cur;
    if (s) rows.push({ s, at: curAt });
    cur = ''; curW = 0;
  };
  for (const tok of toks) {
    if (tok.space) {
      if (!cur) continue; // 行首不留空格
      cur += ' ';
      curW += 1;
      continue;
    }
    const tw = strWidth(tok.s);
    if (curW + tw > limit && curW > 0) flush(true);
    if (tw > limit) {
      // 单个超长词：按字符硬切
      let idx = 0;
      for (const ch of tok.s) {
        const cw = strWidth(ch);
        if (curW + cw > limit && cur) flush(false);
        if (!cur) curAt = tok.at + idx;
        cur += ch; curW += cw; idx += ch.length;
      }
    } else {
      if (!cur) curAt = tok.at;
      cur += tok.s; curW += tw;
    }
  }
  flush(true);
  return rows;
}

/**
 * 帮助条目排成「用法列 + 说明列」：
 * 列宽在同一次 /help 里全局统一（组与组之间不左右跳）；
 * 说明超出列宽就折行、续行挂在说明列下面；终端太窄放不下两列时改成「用法一行、说明缩进一行」。
 * 说明里的括注（…）用暗色，扫一眼先看主句。
 */
function helpItemLines(items, colW, budget, paint) {
  const indent = '    ';
  const inline = budget - strWidth(indent) - colW >= 30;
  const lines = [];
  for (const [usage, desc] of items) {
    const plain = String(desc || '');
    const mm = /[（(]/.exec(plain);
    const splitAt = mm && mm.index > 0 ? mm.index : plain.length;
    const paintDesc = (seg) => {
      const end = seg.at + seg.s.length;
      if (end <= splitAt) return paint('text', seg.s);
      if (seg.at >= splitAt) return paint('overlay1', seg.s);
      const cut = splitAt - seg.at;
      return paint('text', seg.s.slice(0, cut)) + paint('overlay1', seg.s.slice(cut));
    };
    if (inline) {
      const segs = wrapHelpText(plain, budget - strWidth(indent) - colW);
      const first = segs.shift() || { s: '', at: 0 };
      const left = strWidth(usage) >= colW ? `${usage}  ` : padWidth(usage, colW);
      lines.push(`${indent}${paint('blue', left)}${paintDesc(first)}`);
      for (const seg of segs) lines.push(`${indent}${' '.repeat(colW)}${paintDesc(seg)}`);
    } else {
      lines.push(`${indent}${paint('blue', usage)}`);
      if (!plain) continue;
      for (const seg of wrapHelpText(plain, Math.max(14, budget - 6))) lines.push(`      ${paintDesc(seg)}`);
    }
  }
  return lines;
}

/** 帮助页脚：快捷键按可用宽度打包成多行（窄终端不再直接丢掉一半） */
function helpFooterLines(label, parts, budget, paint) {
  const limit = Math.max(28, budget);
  const rows = [];
  let text = '';
  let w = 0;
  for (const part of parts) {
    const add = (text ? ' · ' : '') + part;
    const aw = strWidth(add);
    if (text && w + aw > limit) {
      rows.push(text);
      text = part;
      w = strWidth(part);
    } else {
      text += add;
      w += aw;
    }
  }
  if (text) rows.push(text);
  const lead = `  ${paint('accent', label)}  `;
  const hang = `  ${' '.repeat(strWidth(label))}  `;
  return rows.map((r, i) => `${i ? hang : lead}${paint('text', r)}`);
}


/* ---------------- TUI 手册（/manual，读 docs/tui-manual.md） ---------------- */
/** 去掉行内 Markdown 标记（**粗体**、`代码`），用于量宽 / 折行 */
function inlinePlain(text) {
  return String(text == null ? '' : text)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

/**
 * 行内样式：**粗体** → strong，`代码` → 蓝色；
 * 换行把标记拆到两行时残留的 ** / ` 直接去掉，不在面板里露出半截符号。
 */
function paintInline(text, paint, strong) {
  const s = String(text == null ? '' : text);
  const clean = (t) => t.replace(/\*\*|`/g, '');
  const re = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) out += paint('text', clean(s.slice(last, m.index)));
    out += m[1] !== undefined ? strong(m[1]) : paint('blue', clean(m[2]));
    last = m.index + m[0].length;
  }
  if (last < s.length) out += paint('text', clean(s.slice(last)));
  return out;
}

/** 把手册结构化块渲染成带样式的行（段落 / 小标题 / 列表 / 引用 / 代码块 / 两列表格） */
function renderManualBlocks(blocks, paint, strong, budget) {
  const lines = [];
  const wrapW = Math.max(18, budget - 4);
  const addWrapped = (text, firstPre, restPre, style) => {
    const segs = wrapHelpText(inlinePlain(text), wrapW).map((x) => x.s);
    segs.forEach((seg, i) => {
      lines.push(`${i === 0 ? firstPre : restPre}${style ? style(seg) : paintInline(seg, paint, strong)}`);
    });
  };
  for (const b of blocks || []) {
    if (!b) continue;
    if (b.type === 'h') {
      lines.push('');
      lines.push(`  ${paint('accent2', strong(b.text))}`);
    } else if (b.type === 'p') {
      addWrapped(b.text, '  ', '  ', null);
      lines.push('');
    } else if (b.type === 'quote') {
      addWrapped(b.text, `  ${paint('overlay1', '│ ')}`, `  ${paint('overlay1', '│ ')}`, (seg) => paint('overlay1', seg));
      lines.push('');
    } else if (b.type === 'ul') {
      for (const it of b.items || []) addWrapped(it, `  ${paint('accent2', '- ')}`, '    ', null);
      lines.push('');
    } else if (b.type === 'code') {
      for (const line of b.lines || []) {
        const txt = String(line).replace(/\t/g, '  ');
        if (!txt.trim()) { lines.push(''); continue; }
        const isComment = /^\s*#/.test(txt);
        lines.push(`  ${isComment ? paint('overlay1', txt) : paint('blue', txt)}`);
      }
      lines.push('');
    } else if (b.type === 'table') {
      const head = (b.head || []).map((cell) => inlinePlain(cell));
      if (head.length) lines.push(`  ${paint('overlay1', head.join(' · '))}`);
      const rows = (b.rows || []).map((r) => [
        inlinePlain((r && r[0]) || ''),
        (r || []).slice(1).map((x) => inlinePlain(x)).join(' · '),
      ]);
      if (rows.length) {
        const colW = Math.min(32, Math.max(12, ...rows.map((r) => strWidth(r[0]) + 2)));
        lines.push(...helpItemLines(rows, colW, budget, paint));
      }
      lines.push('');
    }
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * 单个命令的详细参数卡（/help <命令> 或 /命令 --help）。
 * 结构：标题（主名+别名+一句话） / 用法 / 说明 / 子命令 / 参数 / 示例 / 相关。
 */
function commandDocLines(name, paint, strong, budget) {
  const doc = COMMAND_DOCS[name];
  if (!doc) return null;
  const aliases = Object.keys(COMMAND_ALIAS).filter((a) => COMMAND_ALIAS[a] === name && a !== name);
  const lines = [];
  const title = `/${name}` + (aliases.length ? `（别名 ${aliases.map((a) => `/${a}`).join(' / ')}）` : '');
  lines.push(`  ${paint('accent', theme.symbols.flower || '✿')} ${paint('accent', strong(title))}`);
  lines.push('');
  lines.push(`  ${paint('accent2', '用法')}  ${paint('blue', doc.usage)}`);
  if (doc.desc) {
    const segs = wrapHelpText(doc.desc, Math.max(30, budget - 8));
    lines.push(`  ${paint('overlay1', '说明')}  ${paint('text', segs[0].s)}`);
    for (const seg of segs.slice(1)) lines.push(`        ${paint('text', seg.s)}`);
  }
  const subBudget = Math.max(34, budget - 2);
  if (doc.subs && doc.subs.length) {
    const w = Math.min(38, Math.max(14, doc.subs.reduce((m, it) => Math.max(m, strWidth(it[0])), 0) + 2));
    lines.push('');
    lines.push(`  ${paint('accent2', '子命令')}`);
    lines.push(...helpItemLines(doc.subs, w, subBudget, paint));
  }
  if (doc.opts && doc.opts.length) {
    const w = Math.min(38, Math.max(14, doc.opts.reduce((m, it) => Math.max(m, strWidth(it[0])), 0) + 2));
    lines.push('');
    lines.push(`  ${paint('accent2', '参数')}`);
    lines.push(...helpItemLines(doc.opts, w, subBudget, paint));
  }
  if (doc.eg && doc.eg.length) {
    lines.push('');
    lines.push(`  ${paint('accent2', '示例')}`);
    doc.eg.forEach((e, i) => lines.push(`    ${paint('blue', i === 0 ? `> ${e}` : `  ${e}`)}`));
  }
  if (doc.see) {
    lines.push('');
    lines.push(`  ${paint('overlay1', `相关：${doc.see}`)}`);
  }
  return lines;
}


module.exports = {
  wrapHelpText, helpItemLines, helpFooterLines,
  inlinePlain, paintInline, renderManualBlocks, commandDocLines,
};
