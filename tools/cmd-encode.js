#!/usr/bin/env node
'use strict';
/**
 * .cmd 编码工具 —— 防止中文批处理被 cmd.exe 解析成乱码命令。
 *
 * 背景（2026-12-12 实际踩到的坑）：
 *   cmd.exe 在中文 Windows 下按代码页 936 读取批处理文件。
 *   如果 .cmd 存成 UTF-8 且用 LF 行尾，中文行会被错误解码，
 *   部分碎片还会被当成命令执行，报：
 *     'data"' 不是内部或外部命令
 *     '鎵ц'  不是内部或外部命令
 *   所以本项目所有 .cmd 统一约定：GBK(936) 编码 + CRLF 行尾 + 不写 chcp 65001。
 *
 * 用法：
 *   node tools/cmd-encode.js --check              检查根目录所有 .cmd 是否合规
 *   node tools/cmd-encode.js --check 停止服务.cmd  只检查一个
 *   node tools/cmd-encode.js 启动CLI版.cmd        把该文件（UTF-8）就地转成 GBK+CRLF
 *   node tools/cmd-encode.js 模板.utf8            转成同名 .cmd（去掉 .utf8 后缀）
 *   node tools/cmd-encode.js a.utf8 b.cmd         指定源与目标
 *
 * 安全阀：如果输入不是合法 UTF-8（含替换符），说明它已经是 GBK，会直接跳过，
 *        绝不会把好文件二次破坏。
 */
const fs = require('fs');
const path = require('path');
const iconv = require('iconv-lite');

const ROOT = path.resolve(__dirname, '..');
const GBK = 'gbk';

function normalize(text) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/^[ \t]*chcp[ \t]+65001[^\n]*\n/gim, '')
    .replace(/\n/g, '\r\n');
}

/** 判断一段 buffer 的编码状态 */
function inspect(buf) {
  const asUtf8 = buf.toString('utf8');
  const hasReplacement = asUtf8.includes('\uFFFD');
  const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
  const crlf = (buf.toString('latin1').match(/\r\n/g) || []).length;
  const lf = (buf.toString('latin1').match(/\n/g) || []).length;
  const onlyLf = lf > 0 && crlf === 0;
  const chcp = /chcp\s+65001/i.test(buf.toString('latin1'));
  // 纯 ASCII 文件与代码页无关，GBK/UTF-8 读都一样
  const pureAscii = !/[^\x00-\x7F]/.test(buf.toString('latin1'));
  return {
    ascii: pureAscii,
    utf8: !hasReplacement && !hasBom,
    hasBom,
    gbk: hasReplacement,
    lineEnding: onlyLf ? 'LF' : (crlf === lf ? 'CRLF' : 'MIXED'),
    chcp,
    bytes: buf.length,
  };
}

function checkOne(file) {
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
  if (!fs.existsSync(abs)) return { file, error: '不存在' };
  const info = inspect(fs.readFileSync(abs));
  const problems = [];
  if (info.hasBom) problems.push('有 UTF-8 BOM');
  if (info.utf8 && !info.hasBom && !info.ascii) problems.push('是 UTF-8（cmd 会按 936 读 → 中文乱码）');
  if (info.lineEnding === 'LF') problems.push('LF 行尾（批处理多行块/标签会错位）');
  if (info.lineEnding === 'MIXED') problems.push('行尾混用');
  if (info.chcp) problems.push('含 chcp 65001（GBK 文件下会反噬）');
  return { file, info, problems };
}

function convert(srcFile, dstFile) {
  const src = path.isAbsolute(srcFile) ? srcFile : path.join(ROOT, srcFile);
  let dst = dstFile;
  if (!dst) dst = /\.utf8$/i.test(srcFile) ? srcFile.replace(/\.utf8$/i, '') : srcFile;
  const dstAbs = path.isAbsolute(dst) ? dst : path.join(ROOT, dst);
  if (!fs.existsSync(src)) return console.error(`[SKIP] ${srcFile} 不存在`), 1;

  const raw = fs.readFileSync(src, 'utf8');
  if (raw.includes('\uFFFD')) {
    console.error(`[ABORT] ${srcFile} 不是合法 UTF-8（含替换符），看起来已经是 GBK —— 不处理`);
    return 1;
  }
  const text = normalize(raw);
  const enc = iconv.encode(text, GBK);
  const back = iconv.decode(enc, GBK);
  if (back !== text) {
    const a = Array.from(text), b = Array.from(back);
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    console.warn(`[WARN] ${path.basename(dstAbs)} 有 GBK 无法表示的字符（第 ${i} 个）：${JSON.stringify(a.slice(i, i + 8).join(''))}`);
  }
  fs.writeFileSync(dstAbs, enc);
  const info = inspect(enc);
  console.log(`[OK] ${path.basename(dstAbs)}: ${info.bytes}B / 行尾 ${info.lineEnding} / chcp ${info.chcp ? '有' : '无'}`);
  return 0;
}

// ---------- main ----------
const argv = process.argv.slice(2);
if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
  console.log([
    '用法：',
    '  node tools/cmd-encode.js --check [文件...]   检查编码/行尾是否合规',
    '  node tools/cmd-encode.js 源.utf8 [目标.cmd]   转成 GBK + CRLF',
    '  node tools/cmd-encode.js 现有.cmd             就地转（仅当它确实是 UTF-8）',
    '',
    '约定：所有 .cmd 必须是 GBK(936) 编码 + CRLF 行尾 + 不写 chcp 65001。',
  ].join('\n'));
  process.exit(0);
}

if (argv[0] === '--check') {
  const targets = argv.slice(1).length
    ? argv.slice(1)
    : fs.readdirSync(ROOT).filter((f) => /\.cmd$/i.test(f));
  let bad = 0;
  for (const f of targets) {
    const r = checkOne(f);
    if (r.error) { console.log(`[MISS] ${f}（${r.error}）`); bad++; continue; }
    if (!r.problems.length) {
      console.log(`[OK]   ${f}  ${r.info.bytes}B / ${r.info.lineEnding}`);
    } else {
      bad++;
      console.log(`[BAD]  ${f}  ${r.info.bytes}B / ${r.info.lineEnding} → ${r.problems.join('；')}`);
    }
  }
  console.log(bad ? `\n${bad} 个文件不合规，用 node tools/cmd-encode.js <文件> 修正。` : '\n全部合规。');
  process.exit(bad ? 1 : 0);
}

process.exit(convert(argv[0], argv[1]));
