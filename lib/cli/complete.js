'use strict';
/**
 * Tab 补全引擎（fish 风格：浅色 ghost 提示 + 候选菜单 + Tab 循环）。
 *
 * 为什么自己写：
 *   1) 面板是**自绘**的（ANSI 转义 + readline 的 keypress），readline 自带的
 *      `completer` 只能给「终端自己画的那一行」用，这里插不进去。
 *   2) blessed / ink / inquirer 这些框架能省事，但违背项目「零 TUI 依赖」的原则
 *      （要装包、要担心 Windows 终端兼容和 pkg 打包）。
 *
 * 参考实现（都只抄交互设计，不引依赖）：
 *   - fish 的 autosuggestion：光标后直接跟一段浅色 ghost，Tab 接受，右键/End 补全
 *   - https://github.com/ItzArty/node-term —— completion(input, suggest) 回调 + ghost text
 *   - https://github.com/PedroLaRosa/tabsmith 、 inshellisense —— 内联灰字 + 候选下拉
 *   - readline 的 completer 约定（返回候选数组 + 被匹配的子串），函数签名保持类似
 *
 * 候选来源是 commands.js 的 COMPLETION_META + alias 表（同一份命令表），
 * 所以「能补全的名字」和「真能执行的名字」不会两头跑偏。
 *
 * 只做纯逻辑：不打印、不碰终端，方便单独 require 做自测。
 *   const { createCompleter } = require('./complete');
 *   const c = createCompleter({ meta, alias });
 *   c.suggest('/qm', 3);   // => { items: ['/qmode'], ghost: 'ode', ... }
 */

/** 引号开头就当自由文本，不做补全（关键词里可能有空格） */
const QUOTE_RE = /^["']/;

function isSpace(ch) {
  return ch === ' ' || ch === '\t';
}

/** 光标所在的「词」范围（按空白切；引号内的空格不特殊处理，补全不跨引号） */
function wordAt(line, cursor) {
  const s = String(line == null ? '' : line);
  const cur = Math.max(0, Math.min(s.length, Number(cursor) || 0));
  let start = cur;
  while (start > 0 && !isSpace(s[start - 1])) start--;
  let end = cur;
  while (end < s.length && !isSpace(s[end])) end++;
  return { start, end, word: s.slice(start, end) };
}

/** 最长公共前缀（大小写不敏感地比较，返回值按第一个候选的原样大小写） */
function commonPrefix(list) {
  if (!list || !list.length) return '';
  let p = String(list[0]);
  for (const raw of list.slice(1)) {
    const s = String(raw);
    let i = 0;
    while (i < p.length && i < s.length && p[i].toLowerCase() === s[i].toLowerCase()) i++;
    p = p.slice(0, i);
    if (!p) break;
  }
  return p;
}

function norm(x) {
  return String(x == null ? '' : x).toLowerCase();
}

/**
 * @param {object} spec
 *   meta  [{ name, desc, subs, flags }]
 *         subs  : 第一个参数位置的候选（字符串数组，或 () => 数组）
 *         flags : ['--add', '--play'] 或 [{ flag:'--limit=', values:['10','20'], desc:'条数' }]
 *   alias { s:'search', sa:'searchAlbum', ... }   与 commands.js 里的别名表同源
 */
function createCompleter(spec = {}) {
  const metaList = (Array.isArray(spec.meta) ? spec.meta : []).filter((m) => m && m.name);
  const aliasMap = spec.alias && typeof spec.alias === 'object' ? spec.alias : {};

  // ops schema 驱动：CLI 命令 → 参数名/枚举值自动进补全候选，
  // 新增 op 时不必再手改 COMPLETION_META（todo 62）。
  const opDescriptions = (() => {
    const fromSpec = spec.ops;
    if (fromSpec !== undefined) return Array.isArray(fromSpec) ? fromSpec : [];
    try {
      const api = require('../../index.js');
      return api.ops.list().map((o) => api.ops.describe(o.name));
    } catch (e) { return []; }
  })();
  const opsByCmd = new Map();
  for (const op of opDescriptions) {
    const cmds = op.cli ? (Array.isArray(op.cli) ? op.cli : [op.cli]) : [];
    for (const cmd of cmds) {
      const key = norm(cmd);
      if (!opsByCmd.has(key)) opsByCmd.set(key, []);
      opsByCmd.get(key).push(op);
    }
  }

  const byName = new Map();
  for (const m of metaList) byName.set(norm(m.name), m);

  // 别名 → 主名（键统一小写；'?'、'关于' 这种也照收）
  const aliasOf = new Map();
  for (const [k, v] of Object.entries(aliasMap)) aliasOf.set(norm(k), norm(v));

  /**
   * 命令名候选池：主名在前、别名在后。
   * text 不带 '/'，等确定「用户打字时带不带斜杠」后再统一加，避免 /s 和 s 两套表。
   */
  const namePool = [];
  const seen = new Set();
  for (const m of metaList) {
    const t = norm(m.name);
    if (seen.has(t)) continue;
    seen.add(t);
    namePool.push({ text: String(m.name), desc: m.desc || '', main: String(m.name) });
  }
  for (const [alias, canonical] of aliasOf) {
    if (alias === canonical || seen.has(alias)) continue;
    const m = byName.get(canonical);
    if (!m) continue;
    seen.add(alias);
    namePool.push({ text: alias, desc: m.desc || '', main: String(m.name) });
  }

  /** 别名/主名 → 主名（和 commands.js resolveName 同规则，但白名单换成 meta 表） */
  function resolveName(word) {
    const w = norm(word).replace(/^\//, '');
    if (!w) return null;
    if (aliasOf.has(w)) return aliasOf.get(w);
    return byName.has(w) ? w : null;
  }

  function flagsOf(m) {
    const own = (m.flags || []).map((f) => (typeof f === 'string' ? { flag: f } : f)).filter((f) => f && f.flag);
    // 同一个命令可能对应多个 op（如 /cover），全并进来，按 flag 去重
    const added = new Set(own.map((f) => norm(f.flag)));
    const fromOps = (opsByCmd.get(norm(m.name)) || []).flatMap((op) => (
      Object.entries(op.params || {}).map(([k, spec]) => ({
        flag: `--${k}=`,
        values: spec.enum ? spec.enum.map((x) => String(x)) : undefined,
        desc: `[${op.name}] ${spec.desc || k}`,
      }))
    )).filter((f) => {
      if (added.has(norm(f.flag))) return false;
      added.add(norm(f.flag));
      return true;
    });
    return [...own, ...fromOps];
  }

  function subsOf(m) {
    let subs = m.subs;
    if (typeof subs === 'function') {
      try { subs = subs(); } catch (e) { subs = []; }
    }
    return (Array.isArray(subs) ? subs : []).map((s) => (typeof s === 'string' ? { text: s, desc: '' } : s));
  }

  /** 参数位置的候选：--key=值 / --flag / 子命令 */
  function argItems(m, core, tokenIndex) {
    const flags = flagsOf(m);
    const eq = core.indexOf('=');
    // --quality=l… / --limit=1
    if (core.startsWith('-') && eq > 0) {
      const key = norm(core.slice(0, eq + 1));
      const f = flags.find((x) => norm(x.flag) === key);
      if (!f || !Array.isArray(f.values)) return [];
      const head = core.slice(0, eq + 1);
      return f.values.map((v) => ({ text: `${head}${v}`, desc: f.desc || '' }));
    }
    // --a… 只列选项名
    if (core.startsWith('-')) return flags.map((f) => ({ text: String(f.flag), desc: f.desc || '' }));
    // 子命令只在第一个参数位置给（第二个参数起多半是关键词，补全会碍事）
    const subs = tokenIndex === 1 ? subsOf(m) : [];
    // 参数位还空着的时候，把子命令和选项一起列出来 —— 不然 /dl 1,2 ▏按 Tab 一点反应都没有，
    // 用户得先猜到「--」才开始补选项
    if (!core) return [...subs, ...flags.map((f) => ({ text: String(f.flag), desc: f.desc || '' }))];
    return subs;
  }

  /**
   * 分析一行：光标处能补什么。
   * @returns {{start:number,end:number,core:string,items:string[],descs:object[],ghost:string,cmd:string|null,cmdDesc:string,quoted:boolean,atEnd:boolean}}
   */
  function suggest(line, cursor) {
    const s = String(line == null ? '' : line);
    const cur = Math.max(0, Math.min(s.length, Number(cursor) || 0));
    const w = wordAt(s, cur);
    // 用「光标左边那半截」算候选（光标停在词中间时，同 shell 的习惯：按已输入的前缀匹配，
    // 但替换仍然是整词 —— 不然会把右边的尾巴留着，变成 /qmodeev 这种）
    const raw = w.word.slice(0, cur - w.start);

    // 引号开头的词是关键词（可能带空格），不补全
    const quoted = QUOTE_RE.test(raw);
    const core = quoted ? raw.slice(1) : raw;

    const before = s.slice(0, w.start);
    const tokens = before.trim() ? before.trim().split(/\s+/) : [];
    const cmdName = tokens.length ? resolveName(tokens[0]) : null;

    let pool;
    let wantSlash = false;
    let cmdDesc = '';
    if (!tokens.length) {
      // 第一条命令：用户打了 '/' 就按带斜杠给（CLI 两种都认，但显示上要跟他打的一致）
      wantSlash = core.startsWith('/') || core === '';
      pool = namePool.map((it) => ({ ...it, text: wantSlash ? `/${it.text}` : it.text }));
    } else {
      const m = cmdName ? byName.get(cmdName) : null;
      // 子命令/选项本身没说明时，菜单右边退回显示「这条命令是干什么的」
      if (m) cmdDesc = m.desc || '';
      pool = m ? argItems(m, core, tokens.length) : [];
    }

    const want = norm(core);
    let matched = quoted ? [] : pool.filter((it) => {
      if (!want) return true;
      // 候选的斜杠形态跟用户打的一致（见上面 wantSlash），所以直接前缀比较就行
      return norm(it.text).startsWith(want);
    });

    // 命令名位置的两条「别帮倒忙」规则：
    //   1) 用户把主名写全了（/search）→ 只留它一个，Tab 直接接空格写参数，别再拿 /searchAlbum 烦他
    //   2) 用户写的是别名（/s 是 search 的别名，但同时还是 /sa /sc 的前缀）→
    //      把「补了等于没补」的别名剔掉，并把它对应的主名排到菜单第一（Tab Tab 就落在 /search）
    let preferText = '';
    if (!tokens.length && want) {
      const exact = matched.find((it) => it.text === core);
      if (exact) {
        const canon = exact.main || exact.text;
        if (canon === exact.text.replace(/^\//, '')) {
          matched = [exact];
        } else {
          preferText = wantSlash ? `/${canon}` : canon;
          const others = matched.filter((it) => it.text !== exact.text);
          if (others.length) matched = others;
        }
      }
    }

    // 排序：别名对应的主名第一，其次「刚好打全的」，再按「子命令在选项前 → 字母序」。
    // 不排序的话菜单里会先列主名再列别名，读起来毫无规律。
    const seenText = new Set();
    const uniq = [];
    for (const it of matched) {
      const key = it.text;
      if (seenText.has(key)) continue;
      seenText.add(key);
      uniq.push(it);
    }
    const rankOf = (it) => {
      if (preferText && it.text === preferText) return 0;
      if (norm(it.text) === want) return 1;
      // 参数位里子命令（seq/kugou/…）比选项（--add）更像是用户下一步要的东西
      return it.text.startsWith('-') ? 3 : 2;
    };
    uniq.sort((a, b) => {
      const ra = rankOf(a);
      const rb = rankOf(b);
      if (ra !== rb) return ra - rb;
      return norm(a.text) < norm(b.text) ? -1 : norm(a.text) > norm(b.text) ? 1 : 0;
    });
    const items = uniq.map((it) => it.text);
    const descs = uniq.map((it) => ({ text: it.text, desc: it.desc || '', main: it.main || it.text }));

    // ghost：只在光标贴行尾时给（fish 也是这个行为），并且等于「第一次 Tab 会补出来的东西」
    let ghost = '';
    const atEnd = cur >= s.length;
    if (atEnd && core && items.length) {
      if (items.length === 1) ghost = items[0].slice(core.length);
      else {
        const p = commonPrefix(items);
        if (p.length > core.length) ghost = p.slice(core.length);
      }
    }
    if (ghost && ghost === core) ghost = '';

    return { start: w.start, end: w.end, core, items, descs, ghost, cmd: cmdName, cmdDesc, quoted, atEnd };
  }

  /**
   * 把某个候选替换进输入行（TUI 循环、单候选接受都走它）。
   * @returns {{line:string, cursor:number}}
   */
  function apply(line, range, text) {
    const s = String(line == null ? '' : line);
    const start = Math.max(0, Math.min(s.length, range && range.start != null ? range.start : s.length));
    const end = Math.max(start, Math.min(s.length, range && range.end != null ? range.end : start));
    return { line: s.slice(0, start) + text + s.slice(end), cursor: start + String(text).length };
  }

  return { suggest, apply, resolveName, size: namePool.length };
}

module.exports = { createCompleter, wordAt, commonPrefix };
