'use strict';
/**
 * 酷我音乐搜索（免登录）
 *
 * 接口：search.kuwo.cn/r.s?...&rformat=json
 * 注意：它返回的不是标准 JSON，而是 Python dict 风格的「单引号 + &nbsp;」文本，
 * 标准 JSON.parse 会直接炸。这里做三级解析：
 *   1) 原样 JSON.parse（有些节点确实返回合法 JSON）
 *   2) 清掉 &nbsp; 再 parse
 *   3) 单引号换双引号再 parse
 *   4) 都不行就按括号配对逐条抠 abslist 记录（最稳，不依赖引号风格）
 *
 * 新版 www.kuwo.cn/api/www/search 需要 kw_token cookie + csrf 头，实测 403，
 * 所以不用它。
 */
const { fetchText, cleanText, toMs, DESKTOP_UA } = require('./_http');

const API = 'http://search.kuwo.cn/r.s';

/** 把单引号风格文本解析成对象；失败返回 null */
function parsePseudo(txt) {
  const attempts = [
    txt,
    txt.replace(/&nbsp;/gi, ' '),
    txt.replace(/&nbsp;/gi, ' ').replace(/'/g, '"'),
  ];
  for (const t of attempts) {
    try { return JSON.parse(t); } catch (e) { /* 换下一种 */ }
  }
  return null;
}

/** 按括号配对从文本里抠出 abslist 数组里的每个顶层记录（字符串原样返回） */
function sliceAbslist(txt) {
  const m = /['"]abslist['"]\s*:\s*\[/i.exec(txt);
  if (!m) return [];
  const records = [];
  let buf = '';
  let depth = 0;
  let inStr = false;
  let quote = '';
  for (let i = m.index + m[0].length - 1; i < txt.length; i++) {
    const ch = txt[i];
    if (inStr) {
      buf += ch;
      if (ch === quote && txt[i - 1] !== '\\') inStr = false;
      continue;
    }
    if (ch === "'" || ch === '"') { inStr = true; quote = ch; buf += ch; continue; }
    if (ch === '{') {
      depth++;
      if (depth === 1) { buf = '{'; continue; }
    }
    if (ch === '}') {
      depth--;
      buf += ch;
      if (depth === 0) { records.push(buf); buf = ''; }
      continue;
    }
    if (depth > 0) { buf += ch; continue; }
    if (ch === ']') break;
  }
  return records;
}

/** 从一条记录里取字段（同时兼容单引号和双引号两种写法） */
function fieldOf(rec, name) {
  const m =
    new RegExp(`['"]${name}['"]\\s*:\\s*'([^']*)'`).exec(rec) ||
    new RegExp(`['"]${name}['"]\\s*:\\s*"([^"]*)"`).exec(rec);
  return m ? m[1] : '';
}

function pickCover(rec) {
  for (const key of ['web_albumpic_short', 'web_albumpic', 'PICPATH', 'web_artistpic_short']) {
    const v = fieldOf(rec, key);
    if (v && /^https?:\/\//i.test(v)) return v;
  }
  return '';
}

function mapRecord(rec) {
  const rid = fieldOf(rec, 'MUSICRID') || fieldOf(rec, 'DC_TARGETID');
  const numId = String(rid).replace(/^MUSIC_/i, '');
  const name = cleanText(fieldOf(rec, 'SONGNAME') || fieldOf(rec, 'NAME'));
  if (!numId || !name) return null;
  const singers = String(cleanText(fieldOf(rec, 'ARTIST')))
    .split(/[&、,/]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const pay = fieldOf(rec, 'PAY') || fieldOf(rec, 'fpay');
  return {    id: `kuwo:${numId}`,
    platform: 'kuwo',
    platformName: '酷我',
    name,
    artists: singers,
    artistText: singers.join(' / '),
    albumName: cleanText(fieldOf(rec, 'ALBUM')),
    albumId: fieldOf(rec, 'ALBUMID') || null,
    duration: toMs(fieldOf(rec, 'DURATION')),
    cover: pickCover(rec),
    _raw: { fee: String(pay).trim() === '1' ? 1 : 0 },
    _platform: 'kuwo',
    _platformName: '酷我',
    _platformRid: numId,
  };
}

async function search(keyword, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 60);
  const page = Math.max(Number(opts.page) || 1, 1);
  const url =
    `${API}?all=${encodeURIComponent(keyword)}&ft=music&itemset=web_2013&client=kt` +
    `&correct=1&vipver=1&pn=${(page - 1) * limit}&rn=${limit}&rformat=json&encoding=utf8`;

  const r = await fetchText(url, { headers: { 'User-Agent': DESKTOP_UA, Referer: 'http://www.kuwo.cn/' }, timeout: opts.timeout });
  const txt = String(r.text || '');
  if (!txt.trim()) throw new Error(`酷我搜索返回空响应(HTTP ${r.status})`);

  let items = [];
  let total = 0;
  const parsed = parsePseudo(txt);
  if (parsed && Array.isArray(parsed.abslist)) {
    total = Number(parsed.TOTAL) || parsed.abslist.length;
    items = parsed.abslist.map((o) => mapRecord(JSON.stringify(o))).filter(Boolean);
  } else {
    const recs = sliceAbslist(txt);
    if (!recs.length) throw new Error('酷我搜索响应解析失败（既不是 JSON 也没有 abslist）');
    const hit = /['"]TOTAL['"]\s*:\s*['"]?(\d+)/.exec(txt);
    total = hit ? Number(hit[1]) : recs.length;
    items = recs.map(mapRecord).filter(Boolean);
  }

  return { items, total, page, limit };
}

module.exports = { id: 'kuwo', name: '酷我', search, experimental: false };
