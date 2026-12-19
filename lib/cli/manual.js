'use strict';
/**
 * TUI 手册读取 / 解析（纯逻辑、零依赖，可单独 require 自测）。
 *
 * 手册原文只有一份：docs/tui-manual.md（Markdown 子集）。
 * 这里负责按「章（##）」切开，并把每章解析成结构化块供 /manual 渲染：
 *   { type:'p'     , text }                  段落
 *   { type:'h'     , text }                  小标题（###）
 *   { type:'ul'    , items:[text…] }         无序列表（- …）
 *   { type:'quote' , text }                  引用（> …；每章第一段引用同时当目录摘要 brief）
 *   { type:'code'  , lines:[…] }             代码块（``` 围住）
 *   { type:'table' , head:[…], rows:[[…]] }  表格（Markdown 管道表；渲染侧按两列处理）
 *
 * 章节标题前可写 <!-- id:start --> 指定稳定 id（Markdown 预览里是隐藏注释）；
 * 没写就回退成 secN。文件按 mtime+size 缓存，改了手册不用重启程序。
 */
const fs = require('fs');
const path = require('path');

const ROOT = require('../config').ROOT;
const MANUAL_REL = 'docs/tui-manual.md';

function manualFile(root) {
  return path.join(root || ROOT, MANUAL_REL);
}

/** 拆一行管道表：| a | b | → ['a','b'] */
function splitTableRow(row) {
  let s = String(row || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((x) => x.trim());
}

/** 表格分隔行：|---|---| / | :--- | ---: | */
function isTableSeparator(row) {
  return /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(String(row || '').trim());
}

/**
 * 解析整本手册。
 * @returns {{ title:string, intro:object[], sections:Array<{id:string,index:number,title:string,brief:string,blocks:object[]}> }}
 */
function parseManual(text) {
  const src = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  const doc = { title: 'TUI 手册', intro: [], sections: [] };
  let blocks = doc.intro;
  let pendingId = '';
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    // 代码块（围栏里的内容原样保留，不做任何 Markdown 解析）
    if (/^```/.test(trimmed)) {
      const code = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        code.push(lines[i].replace(/\s+$/, ''));
        i++;
      }
      if (i < lines.length) i++;   // 跳过收尾围栏
      blocks.push({ type: 'code', lines: code });
      continue;
    }
    if (!trimmed) { i++; continue; }

    const idm = /^<!--\s*id:([\w-]+)\s*-->$/.exec(trimmed);
    if (idm) { pendingId = idm[1]; i++; continue; }

    if (/^#\s+/.test(trimmed) && !/^##/.test(trimmed)) {
      if (!doc.sections.length) doc.title = trimmed.replace(/^#\s+/, '').trim();
      i++;
      continue;
    }

    if (/^##\s+/.test(trimmed)) {
      const title = trimmed.replace(/^##\s+/, '').trim();
      blocks = [];
      doc.sections.push({
        id: pendingId || `sec${doc.sections.length + 1}`,
        index: doc.sections.length + 1,
        title,
        brief: '',
        blocks,
      });
      pendingId = '';
      i++;
      continue;
    }

    if (/^###\s+/.test(trimmed)) {
      blocks.push({ type: 'h', text: trimmed.replace(/^###\s+/, '').trim() });
      i++;
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const parts = [trimmed.replace(/^>\s?/, '')];
      i++;
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        parts.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      const textAll = parts.join(' ').trim();
      const sec = doc.sections[doc.sections.length - 1];
      if (sec && blocks === sec.blocks && !sec.brief) sec.brief = textAll;
      blocks.push({ type: 'quote', text: textAll });
      continue;
    }

    if (/^\|/.test(trimmed)) {
      const rows = [];
      while (i < lines.length && /^\|/.test(lines[i].trim())) {
        const row = lines[i].trim();
        if (!isTableSeparator(row)) rows.push(splitTableRow(row));
        i++;
      }
      if (rows.length) blocks.push({ type: 'table', head: rows[0], rows: rows.slice(1) });
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*]\s+/, ''));
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // 段落：连续非空、非特殊起始的行合并成一段
    const parts = [trimmed];
    i++;
    while (i < lines.length) {
      const t = lines[i].trim();
      if (!t || /^(```|#{1,3}\s|>\s?|\||[-*]\s|<!--)/.test(t)) break;
      parts.push(t);
      i++;
    }
    blocks.push({ type: 'p', text: parts.join(' ') });
  }
  return doc;
}

let cache = { key: '', result: null };

/**
 * 读并解析手册（按 mtime+size 缓存）。
 * @returns {{ ok:boolean, path:string, doc?:object, error?:string }}
 */
function loadManual(root) {
  const file = manualFile(root);
  let st;
  try { st = fs.statSync(file); } catch (e) {
    return { ok: false, path: file, error: e.code === 'ENOENT' ? '文件不存在' : (e.message || String(e)) };
  }
  const key = `${file}|${st.mtimeMs}|${st.size}`;
  if (cache.key === key && cache.result) return cache.result;
  try {
    const text = fs.readFileSync(file, 'utf-8');
    const result = { ok: true, path: file, doc: parseManual(text) };
    cache = { key, result };
    return result;
  } catch (e) {
    return { ok: false, path: file, error: e.message || String(e) };
  }
}

module.exports = { manualFile, loadManual, parseManual, splitTableRow, isTableSeparator, MANUAL_REL };
