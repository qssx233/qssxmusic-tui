'use strict';
/**
 * TTML 逐词歌词（F7）：解析 AMLL TTML DB 的 .ttml，并生成 AMLL V2 structured lines。
 *
 * 不引第三方 XML 库：TTML 歌词文档结构很规整（<tt><body><div><p><span>…'),
 * 只需要 begin/end 与文本节点，用一个轻量的正则/扫描就够，避免为了几 KB 歌词加依赖。
 *
 * 同时支持「增强 LRC」行内逐字标签 `<00:12.34>词<00:12.80>词`（汽水 QRC 转换后就是这种），
 * 让本来就有逐字信息的歌词也能在 AMLL 上按字高亮。
 */
const fs = require('fs');

const DEFAULT_LINE_MS = 4200;

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

function decodeEntities(s) {
  return String(s || '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code) => {
      if (ENTITIES[code.toLowerCase()] !== undefined) return ENTITIES[code.toLowerCase()];
      if (code[0] !== '#') return all;
      const n = code[1] === 'x' || code[1] === 'X'
        ? parseInt(code.slice(2), 16)
        : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : all;
    });
}

/** TTML 时间：hh:mm:ss.sss / mm:ss.sss / 12.34s / 123t（按 tickRate） */
function parseTime(raw, tickRate = 1000) {
  const v = String(raw || '').trim();
  if (!v) return null;
  let m = v.match(/^(\d{1,3}):(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?$/);
  if (m) return ((+m[1]) * 3600000 + (+m[2]) * 60000 + (+m[3]) * 1000 + frac(m[4]));
  m = v.match(/^(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?$/);
  if (m) return ((+m[1]) * 60000 + (+m[2]) * 1000 + frac(m[3]));
  m = v.match(/^(\d+(?:\.\d+)?)s$/i);
  if (m) return Math.round(Number(m[1]) * 1000);
  m = v.match(/^(\d+(?:\.\d+)?)t$/i);
  if (m) return Math.round(Number(m[1]) / (tickRate || 1000) * 1000);
  m = v.match(/^(\d+(?:\.\d+)?)$/);
  if (m) return Math.round(Number(m[1]));   // 部分库直接写毫秒
  return null;
}

function frac(part) {
  if (!part) return 0;
  return Math.round(Number(String(part).padEnd(3, '0').slice(0, 3)));
}

function attrsOf(raw) {
  const out = {};
  const re = /([\w:.-]+)\s*=\s*["']([^"']*)["']/g;
  let m;
  while ((m = re.exec(raw || ''))) out[m[1]] = m[2];
  return out;
}

function pickTime(attrs, tickRate) {
  for (const k of ['begin', 'ttp:begin']) {
    if (attrs[k] !== undefined) return parseTime(attrs[k], tickRate);
  }
  return null;
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ''));
}

/** 解析一个 <p> 段落 → 一行 structured（含 words） */
function parseParagraph(raw, ctx) {
  const open = raw.match(/^<p\b([^>]*)>/i);
  if (!open) return null;
  const attrs = attrsOf(open[1]);
  let inner = raw.slice(open[0].length).replace(/<\/p\s*>\s*$/i, '');
  const start = pickTime(attrs, ctx.tickRate) ?? ctx.divStart ?? 0;
  const end = parseTime(attrs.end, ctx.tickRate);

  const words = [];
  const spanRe = /<(span|v)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
  let cursor = 0;
  const addPlain = (text) => {
    const t = stripTags(text).trim();
    if (t) words.push({ startTime: start, endTime: end || start + DEFAULT_LINE_MS, word: t, _plain: true });
  };
  let m;
  while ((m = spanRe.exec(inner))) {
    addPlain(inner.slice(cursor, m.index));
    const a = attrsOf(m[2]);
    const text = stripTags(m[3]).replace(/\s+/g, ' ').trim();
    if (text) {
      const ws = pickTime(a, ctx.tickRate) ?? start;
      const we = parseTime(a.end, ctx.tickRate) ?? end ?? 0;
      words.push({ startTime: ws, endTime: we, word: text });
    }
    cursor = m.index + m[0].length;
  }
  addPlain(inner.slice(cursor));
  if (!words.length) {
    const text = stripTags(inner).replace(/\s+/g, ' ').trim();
    if (!text) return null;
    words.push({ startTime: start, endTime: end || start + DEFAULT_LINE_MS, word: text, _plain: true });
  }
  // 有些 TTML 只给 span 的 begin，不给 end：用下一个词的 begin 补上
  for (let i = 0; i < words.length; i++) {
    if (!words[i].endTime || words[i].endTime <= words[i].startTime) {
      const next = words[i + 1];
      words[i].endTime = next && next.startTime > words[i].startTime
        ? next.startTime : words[i].startTime + 800;
    }
    delete words[i]._plain;
  }
  const lineEnd = end || words[words.length - 1].endTime || start + DEFAULT_LINE_MS;
  return {
    startTime: Math.min(start, words[0].startTime),
    endTime: Math.max(lineEnd, words[words.length - 1].endTime),
    words,
  };
}

/** TTML 文本 → AMLL structured lines */
function parseTtml(text) {
  const raw = String(text || '');
  if (!/<tt\b|<p\b/i.test(raw)) throw new Error('不是 TTML 文本');
  const tickRate = Number((raw.match(/ttp:tickRate\s*=\s*["'](\d+)["']/i) || [])[1]) || 1000;
  const divStart = parseTime((raw.match(/<div\b[^>]*begin\s*=\s*["']([^"']+)["']/i) || [])[1], tickRate) || 0;
  const lines = [];
  const pRe = /<p\b[^>]*>[\s\S]*?<\/p\s*>/gi;
  let m;
  while ((m = pRe.exec(raw))) {
    const line = parseParagraph(m[0], { tickRate, divStart });
    if (line) lines.push(line);
  }
  if (!lines.length) throw new Error('TTML 里没有可解析的歌词行');
  lines.sort((a, b) => a.startTime - b.startTime);
  return { lines, raw, source: 'ttml' };
}

/** 增强 LRC 行内逐字标签 → structured lines（汽水 QRC enhanced 输出） */
function parseEnhancedLrc(text) {
  const lrc = String(text || '');
  if (!/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/.test(lrc)) return null;
  const lines = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const tags = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (!tags.length) continue;
    const rest = raw.replace(/\[[^\]]*\]/g, '');
    const marks = [...rest.matchAll(/<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g)];
    if (!marks.length) continue;
    const base = (+(tags[0][1])) * 60000 + (+(tags[0][2])) * 1000 + frac(tags[0][3]);
    const words = marks.map((mk, i) => {
      const from = i === 0 ? marks[0].index + marks[0][0].length : mk.index + mk[0].length;
      const to = i + 1 < marks.length ? marks[i + 1].index : rest.length;
      const word = rest.slice(from, to).replace(/<[^>]*>/g, '').trim();
      return {
        // 行内标签是绝对时间（汽水 QRC 转出来的就是绝对时间），不能再加行首偏移
        startTime: ((+mk[1])) * 60000 + ((+mk[2])) * 1000 + frac(mk[3]),
        endTime: 0,
        word,
      };

    }).filter((w) => w.word);
    if (!words.length) continue;
    for (let i = 0; i < words.length; i++) {
      words[i].endTime = words[i + 1] ? words[i + 1].startTime : words[i].startTime + 800;
    }
    lines.push({
      startTime: Math.min(base, words[0].startTime),
      endTime: words[words.length - 1].endTime,
      words,
    });
  }
  return lines.length ? { lines, raw: lrc, source: 'enhanced-lrc' } : null;
}

/** 从本地音频旁边的同名 .ttml 读取（与 localLyricFor 同规则：只认同名/登记的歌词） */
function readLocalTtml(candidates = []) {
  for (const abs of candidates) {
    if (!abs) continue;
    try {
      if (!fs.existsSync(abs)) continue;
      const text = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
      return { ...parseTtml(text), path: abs, source: 'local-ttml' };
    } catch (e) { /* 坏文件跳过，继续下一个候选 */ }
  }
  return null;
}

/** structured lines → 普通 LRC（给没有 TTML 消费能力的歌词面板用） */
function linesToLrc(lines) {
  const stamp = (ms) => {
    const m = Math.floor(Math.max(0, ms) / 60000);
    const s = Math.floor((Math.max(0, ms) % 60000) / 1000);
    const cs = Math.floor((Math.max(0, ms) % 1000) / 10);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  };
  return (lines || []).map((l) => `[${stamp(l.startTime)}]${(l.words || []).map((w) => w.word).join('')}`).join('\n');
}

module.exports = {
  parseTime, parseTtml, parseEnhancedLrc, readLocalTtml, linesToLrc, decodeEntities, DEFAULT_LINE_MS,
};
