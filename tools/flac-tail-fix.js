'use strict';
/**
 * 批量检测 / 无损修复 FLAC 尾部残帧。
 *
 * 用法：
 *   node tools/flac-tail-fix.js --check --list <清单.txt>     # 只检测，不改文件
 *   node tools/flac-tail-fix.js --list <清单.txt>             # 检测到坏的就修（原地原子替换）
 *   node tools/flac-tail-fix.js --dir "E:\音乐" [--check]      # 扫描目录下全部 .flac
 *   node tools/flac-tail-fix.js <单个文件…>                    # 处理指定文件
 *
 * 选项：
 *   --apply      真正写入（不加则等同 --check，只报告）
 *   --jobs N     并发（默认 3）
 *   --report <p> 报告路径（默认写到清单/目录旁边）
 *
 * 安全性：每个文件先写同目录 .fixtmp.flac，二次校验通过才原子替换；
 * 任何一步失败都保留原文件，不清空、不删除。
 */
const fs = require('fs');
const path = require('path');
const flacTail = require('../lib/flac-tail');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

/** 从「坏文件清单」里抽 `路径：xxx` 行 */
function fromList(file) {
  const txt = fs.readFileSync(file, 'utf8');
  const out = [];
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/路径[:：]\s*(.+?\.(?:flac|mp3|m4a|wav|ogg|aac))\s*$/i);
    if (m) out.push(m[1].trim());
  }
  return out;
}

function walk(dir, out) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.flac$/i.test(e.name)) out.push(full);
  }
  return out;
}

async function pool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

function fmtMB(n) { return (n / 1048576).toFixed(1) + 'MB'; }

(async () => {
  const checkOnly = !!arg('--check', false) || !arg('--apply', false);
  const jobs = Math.max(1, Math.min(8, Number(arg('--jobs', 3)) || 3));

  const listFile = arg('--list', '');
  const dir = arg('--dir', '');
  const plain = process.argv.slice(2).filter((a) => !a.startsWith('--') && /\.(flac)$/i.test(a) && fs.existsSync(a));

  let files = [];
  if (listFile && typeof listFile === 'string') files = fromList(listFile);
  else if (dir && typeof dir === 'string') files = walk(dir, []);
  else files = plain;

  files = Array.from(new Set(files.filter((f) => fs.existsSync(f))));
  if (!files.length) {
    console.log('没有找到要处理的文件');
    process.exit(0);
  }

  console.log(`待处理 ${files.length} 个文件 · 并发 ${jobs} · 模式 ${checkOnly ? '仅检测' : '检测并修复'}\n`);

  const res = { ok: 0, clean: 0, fail: 0, bytesSaved: 0 };
  const fails = [];
  let done = 0;
  const t0 = Date.now();

  await pool(files, jobs, async (file) => {
    done++;
    const s = await flacTail.scan(file);
    if (s.ok) {
      res.clean++;
      if (!checkOnly) return;
      console.log(`[${done}/${files.length}] ✓ 完好  ${path.basename(file)}`);
      return;
    }
    if (checkOnly) {
      res.fail++;
      fails.push({ file, reason: s.error });
      console.log(`[${done}/${files.length}] ✗ 尾部损坏  ${path.basename(file)}  ${s.error}`);
      return;
    }
    const fix = await flacTail.fix(file);
    if (fix.ok) {
      res.ok++;
      res.bytesSaved += (fix.before || 0) - (fix.after || 0);
      console.log(`[${done}/${files.length}] ✓ 已修复  ${path.basename(file)}  ${fmtMB(fix.before || 0)} → ${fmtMB(fix.after || 0)}`);
    } else {
      res.fail++;
      fails.push({ file, reason: fix.reason || '未知' });
      console.log(`[${done}/${files.length}] ✗ 修复失败（原文件未改动）  ${path.basename(file)}  ${fix.reason}`);
    }
  });

  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  const lines = [
    `FLAC 尾部修复报告  ${new Date().toLocaleString('zh-CN')}`,
    `模式：${checkOnly ? '仅检测（未改动任何文件）' : '检测并修复'}`,
    `共 ${files.length} 个文件，用时 ${sec}s`,
    `完好 ${res.clean} · 已修复 ${res.ok} · 失败 ${res.fail}`,
    checkOnly ? '' : `体积变化：${fmtMB(res.bytesSaved)}（去掉的尾部残片）`,
    '',
  ];
  if (fails.length) {
    lines.push('失败明细：');
    for (const f of fails) lines.push(`  ${f.file}\n    ${f.reason}`);
  }

  const outDir = (listFile && typeof listFile === 'string')
    ? path.dirname(listFile)
    : (dir && typeof dir === 'string' ? dir : path.dirname(files[0]));
  const reportPath = typeof arg('--report', '') === 'string' && arg('--report', '')
    ? arg('--report', '')
    : path.join(outDir, `flac尾部${checkOnly ? '检测' : '修复'}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.txt`);
  try {
    fs.writeFileSync(reportPath, lines.join('\n'), 'utf8');
    console.log(`\n报告：${reportPath}`);
  } catch (e) {
    console.log(`\n报告写入失败：${e.message}`);
  }

  console.log(`\n合计：完好 ${res.clean} · 已修复 ${res.ok} · 失败 ${res.fail} · 用时 ${sec}s`);
  process.exit(res.fail ? 1 : 0);
})();
