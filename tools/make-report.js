#!/usr/bin/env node
/**
 * 把 album-audit.js 的 JSON 结果渲染成可读的 HTML 报告。
 * 用法: node tools/make-report.js audit.json report.html [integrity.json]
 *      第三个参数是 file-integrity.js 的输出；不给就只出专辑核对部分。
 */
const fs = require('fs');
const path = require('path');

const IN = process.argv[2];
let OUT = process.argv[3];
const INTEG_PATH = process.argv[4];
const j = JSON.parse(fs.readFileSync(IN, 'utf8'));
// OUT 允许是目录（如 --out=E:\音乐\report）：自动在目录里生成 专辑核对报告-<指纹>.html，
// 以前直接 writeFileSync 目录会 EISDIR 失败（整轮 9 分钟的核对白跑）。
// 指纹取 audit 文件名末尾的目录指纹（album-audit-<日期>-<8位hex>.json），不同音乐目录共用输出目录也不会互相覆盖。
if (OUT && fs.existsSync(OUT) && fs.statSync(OUT).isDirectory()) {
  const m = /-([0-9a-f]{6,12})\.json$/i.exec(String(IN || ''));
  const tag = (m && m[1]) || path.basename(String(j.root || '').replace(/[\\/]+$/, '')) || '音乐库';
  OUT = path.join(OUT, `专辑核对报告-${tag}.html`);
} else if (OUT) {
  const outDir = path.dirname(OUT);
  if (outDir && !fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
}
const R = j.results || [];
const ROOT_LABEL = j.root || '音乐库';

let integ = null;
if (INTEG_PATH) {
  try { integ = JSON.parse(fs.readFileSync(INTEG_PATH, 'utf8')); } catch (e) { integ = null; }
}
const badFiles = (integ && Array.isArray(integ.badFiles)) ? integ.badFiles : [];
const badN = integ ? (integ.broken || 0) + (integ.short || 0) + (integ.unreadable || 0) : 0;
const warnN = integ ? (integ.warn || 0) : 0;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const byStatus = (s) => R.filter((r) => r.status === s);
const incomplete = byStatus('incomplete');
const durationOnly = byStatus('duration');
const collection = byStatus('collection');
const partial = byStatus('partial');
const suspect = byStatus('suspect');
const ok = byStatus('ok');

const sumMissing = incomplete.reduce((s, r) => s + (r.missing || []).length, 0);
const sumDur = R.reduce((s, r) => s + (r.durationIssues || []).length, 0);
const dupGroups = R.reduce((s, r) => s + (r.duplicates || []).length, 0);
const dupDirs = R.filter((r) => (r.duplicates || []).length).length;
const totalFiles = R.reduce((s, r) => s + r.localCount, 0);
const singleFiles = j.singleFiles || 0;
const scannedTotal = totalFiles + singleFiles;

function durCell(d) {
  const sign = d.diffSec > 0 ? '+' : '';
  const cls = d.level === 'bad' ? 'bad' : 'warn';
  return `<div class="dur ${cls}"><b>${esc(d.name)}</b> <span>官方 ${d.officialSec}s → 本地 ${d.localSec}s（${sign}${d.diffSec}s，${d.pct}%）</span></div>`;
}

/** 秒 → m:ss */
function ts(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const STATUS_LABEL = { broken: '损坏', short: '数据不全', unreadable: '读不出', warn: '可疑' };

function integRow(f) {
  const label = STATUS_LABEL[f.status] || f.status;
  const body = f.duration > 0
    ? `能播 ${ts(f.decoded)} / 全长 ${ts(f.duration)}${f.pct < 100 ? `（丢 ${ts(f.duration - f.decoded)}，完整度 ${f.pct}%）` : ''}`
    : '连时长都读不出来';
  const where = f.hitAt ? ` · 抽样命中：${esc(f.hitAt)}` : '';
  return `<div class="badrow">
  <div class="bn"><b>${esc(String(f.rel).split(/[\\/]/).pop())}</b> <span class="bt ${f.status}">${label}</span></div>
  <div class="bd">${body}${where}${f.errSample ? ` <span class="mono">${esc(f.errSample)}</span>` : ''}</div>
</div>`;
}

function integritySection() {
  if (!integ) return '<div class="empty">本次没做文件完整性检查（或结果文件缺失）。</div>';
  if (!badFiles.length) {
    const how = integ.mode === 'full' ? '整段解码' : '抽样解码';
    return `<div class="empty">全部 ${integ.total} 个音频文件（${how}）都没发现问题。</div>`;
  }
  const groups = new Map();
  for (const f of badFiles) {
    const rel = String(f.rel);
    // 相对路径里没目录层级，说明核对的就是这个目录本身
    const dir = /[\\/]/.test(rel) ? rel.replace(/[\\/][^\\/]+$/, '') : '（本目录）';
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(f);
  }
  return [...groups.entries()].map(([dir, list]) => `<details class="card" open>
  <summary><span class="name">${esc(dir)}</span><span class="count">${list.length} 个异常</span></summary>
  <div class="body">${list.map(integRow).join('')}</div>
</details>`).join('');
}

/** 顶部一句话结论：这次到底要不要动手 */
function verdictBar() {
  const parts = [];
  if (badN) parts.push(`${badN} 个文件损坏`);
  if (incomplete.length) parts.push(`${incomplete.length} 张专辑缺歌`);
  if (durationOnly.length) parts.push(`${durationOnly.length} 张只有时长对不上`);

  if (!parts.length) {
    return `<div class="verdict ok"><b>没有需要处理的问题。</b>共 ${scannedTotal} 个音频文件解码正常，${ok.length} 张专辑曲目齐全。</div>`;
  }
  const tip = badN
    ? '损坏的文件靠改标签修不回来，建议优先处理（清单见第一节，同目录还导出了一份 .txt）；缺歌可以重新下载补齐。'
    : '都是可以慢慢补的偏差，不影响播放。';
  return `<div class="verdict bad"><b>发现 ${parts.join('、')}。</b>${tip}</div>`;
}

function albumRow(r, opts = {}) {
  const miss = (r.missing || []).map((m) => `<li><em>${m.no}.</em> ${esc(m.name)} <span class="t">${m.durSec}s</span></li>`).join('');
  const extra = (r.extra || []).map((m) => `<li>${esc(m.name)} <span class="t">${Math.round(m.durSec)}s</span></li>`).join('');
  const dur = (r.durationIssues || []).map(durCell).join('');
  const dup = (r.duplicates || []).map((d) => `<div class="dup">${esc(d.name)}：${d.files.map((f) => `<span class="mono">${esc(f.file.split(/[\\/]/).pop())}</span> ${Math.round(f.durSec)}s`).join(' ⟷ ')}</div>`).join('');
  const tags = [];
  if (r.missing && r.missing.length) tags.push(`<span class="tag red">缺 ${r.missing.length}</span>`);
  if (r.extra && r.extra.length) tags.push(`<span class="tag yellow">多 ${r.extra.length}</span>`);
  if (r.durationIssues && r.durationIssues.length) tags.push(`<span class="tag orange">时长 ${r.durationIssues.length}</span>`);
  if (r.duplicates && r.duplicates.length) tags.push(`<span class="tag purple">重复 ${r.duplicates.length}</span>`);
  return `<details class="card" ${opts.open ? 'open' : ''}>
  <summary>
    <span class="name">${esc(r.group)}</span>
    <span class="meta">${esc(r.albumArtist || r.artist || '')} · ${esc((r.dirs || [])[0] || '')}</span>
    <span class="count">${r.localCount}/${r.officialCount || '?'}</span>
    ${tags.join('')}
  </summary>
  <div class="body">
    <div class="off">官方专辑：<b>${esc(r.albumName || '')}</b>${r.albumId ? ` <span class="mono">id ${r.albumId}</span>` : ''}</div>
    ${miss ? `<div class="sec"><h5>缺少曲目</h5><ul class="miss">${miss}</ul></div>` : ''}
    ${extra ? `<div class="sec"><h5>本地多出（官方专辑里没有）</h5><ul class="extra">${extra}</ul></div>` : ''}
    ${dur ? `<div class="sec"><h5>时长对不上</h5>${dur}</div>` : ''}
    ${dup ? `<div class="sec"><h5>重复文件</h5>${dup}</div>` : ''}
    ${r.note ? `<div class="note">${esc(r.note)}</div>` : ''}
  </div>
</details>`;
}

const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(ROOT_LABEL)} 专辑核对报告</title>
<style>
:root{--bg:#f6f6f4;--panel:#fff;--ink:#1c1c1a;--dim:#78766f;--line:#e4e2dc;--red:#c0392b;--orange:#b96a10;--yellow:#8a7a12;--green:#2f7a4f;--purple:#6b4f9e;--blue:#2a5d9e}
@media (prefers-color-scheme:dark){:root{--bg:#141414;--panel:#1d1d1c;--ink:#ecece8;--dim:#94918a;--line:#2e2e2b}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.65 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:1080px;margin:0 auto;padding:32px 20px 80px}
h1{font-size:24px;margin:0 0 6px}
.sub{color:var(--dim);font-size:13px;margin-bottom:24px}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:12px}
@media (max-width:720px){.stats{grid-template-columns:repeat(2,1fr)}}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 16px;position:relative;overflow:hidden}
.stat::after{content:'';position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--line)}
.stat.hot::after{background:var(--red)}
.stat.good::after{background:var(--green)}
.stat.warn::after{background:var(--orange)}
.stat b{display:block;font-size:26px;letter-spacing:-.5px;line-height:1.35}
.stat span{color:var(--dim);font-size:12px}
.verdict{margin:0 0 20px;padding:12px 16px;border-radius:10px;font-size:13.5px;line-height:1.75;color:var(--ink);background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--line)}
.verdict.ok{border-left-color:var(--green)}
.verdict.bad{border-left-color:var(--red)}
h2{font-size:16px;margin:34px 0 12px;padding:0 0 8px 10px;border-bottom:1px solid var(--line);border-left:3px solid var(--line);display:flex;align-items:center;gap:8px}
h2.alert{border-left-color:var(--red)}
h2.alert .n{color:var(--red)}
h2 .n{color:var(--dim);font-size:13px;font-weight:400}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;margin-bottom:8px;overflow:hidden}
.card summary{cursor:pointer;padding:12px 14px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;list-style:none}
.card summary::-webkit-details-marker{display:none}
.card summary::before{content:'▸';color:var(--dim);font-size:10px;transition:transform .15s ease;flex:none}
.card[open] summary::before{transform:rotate(90deg)}
.card summary:hover{background:rgba(128,128,128,.05)}
.name{font-weight:600}
.meta{color:var(--dim);font-size:12px;flex:1;min-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.count{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:var(--dim)}
.tag{font-size:11px;padding:1px 7px;border-radius:20px;border:1px solid currentColor}
.tag.red{color:var(--red)}.tag.orange{color:var(--orange)}.tag.yellow{color:var(--yellow)}.tag.purple{color:var(--purple)}
.body{padding:0 14px 14px;border-top:1px solid var(--line)}
.off{font-size:12px;color:var(--dim);padding:10px 0}
.sec{margin-top:6px}
h5{margin:10px 0 6px;font-size:12px;color:var(--dim);font-weight:600;letter-spacing:.03em}
ul{margin:0;padding-left:0;list-style:none;display:flex;flex-wrap:wrap;gap:6px}
li{background:rgba(128,128,128,.09);border-radius:6px;padding:3px 9px;font-size:13px}
ul.miss li{border-left:2px solid var(--red)}
ul.extra li{border-left:2px solid var(--yellow)}
li em{color:var(--dim);font-style:normal;font-family:ui-monospace,monospace;font-size:11px;margin-right:2px}
li .t,.dur span{color:var(--dim);font-size:11px;font-family:ui-monospace,monospace}
.dur{font-size:12.5px;padding:3px 0}
.dur.bad b{color:var(--red)}.dur.warn b{color:var(--orange)}
.dup{font-size:12.5px;padding:2px 0;color:var(--dim)}
.mono{font-family:ui-monospace,Consolas,monospace;font-size:11.5px}
.note{font-size:12px;color:var(--dim);margin-top:8px;padding:8px 10px;background:rgba(128,128,128,.07);border-radius:6px}
.badrow{padding:7px 0;border-bottom:1px dashed var(--line)}
.badrow:last-child{border-bottom:0}
.bn{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bn b{font-size:13px;font-weight:600}
.bt{font-size:11px;padding:0 6px;border-radius:10px;border:1px solid currentColor;white-space:nowrap}
.bt.broken{color:var(--red)}.bt.short{color:var(--orange)}.bt.warn{color:var(--yellow)}.bt.unreadable{color:var(--red)}
.bd{font-size:12px;color:var(--dim);margin-top:2px;line-height:1.7}
.bd .mono{display:inline-block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom;color:var(--red);opacity:.85}
.empty{color:var(--dim);font-size:13px;padding:10px 0}
@media print{
  body{background:#fff}
  .wrap{max-width:none;padding:0}
  .stat,.card{break-inside:avoid}
  h2{break-after:avoid}
  details>.body{display:block}
  .card summary::before{display:none}
}
footer{margin-top:40px;color:var(--dim);font-size:12px;border-top:1px solid var(--line);padding-top:16px}
</style></head><body><div class="wrap">
<h1>${esc(ROOT_LABEL)} · 专辑核对报告</h1>
<div class="sub">${j.scannedAt ? new Date(j.scannedAt).toLocaleString('zh-CN') : ''} · 对照网易云官方专辑曲目与时长 · 共扫描 ${scannedTotal} 首音频，其中 ${totalFiles} 首进入专辑比对、${singleFiles} 首为散放单曲${integ ? ` · 另做了解码完整性校验（${integ.mode === 'full' ? '整段' : '抽样'}）` : ''}</div>

${verdictBar()}

<div class="stats">
<div class="stat ${badN ? 'hot' : 'good'}"><b style="color:${badN ? 'var(--red)' : 'var(--green)'}">${badN}</b><span>文件损坏 / 读不出</span></div>
<div class="stat"><b>${R.length}</b><span>参与核对的专辑目录</span></div>
<div class="stat good"><b style="color:var(--green)">${ok.length}</b><span>完全对得上</span></div>
<div class="stat ${incomplete.length ? 'hot' : ''}"><b style="color:${incomplete.length ? 'var(--red)' : 'var(--ink)'}">${incomplete.length}</b><span>缺歌 / 曲目对不上</span></div>
<div class="stat ${durationOnly.length ? 'warn' : ''}"><b style="color:${durationOnly.length ? 'var(--orange)' : 'var(--ink)'}">${durationOnly.length}</b><span>只有时长问题</span></div>
<div class="stat"><b>${sumMissing}</b><span>合计缺失曲目</span></div>
<div class="stat"><b>${sumDur}</b><span>时长不符条数</span></div>
<div class="stat"><b style="color:var(--purple)">${dupGroups}</b><span>重复文件（散在 ${dupDirs} 个目录）</span></div>
<div class="stat"><b>${partial.length + collection.length + suspect.length}</b><span>散装 / 合集 / 待人工</span></div>
</div>

<h2 class="${badN ? 'alert' : ''}">一、文件损坏 <span class="n">${badN} 个损坏${warnN ? `，${warnN} 个可疑` : ''}${integ ? `（共检查 ${integ.total} 个文件）` : ''}</span></h2>
<div class="sub" style="margin-bottom:10px">只报告，不动文件。完整度是解码实测的结果——ffmpeg 实际解到第几秒就是第几秒，不是按文件大小估算的。${integ && integ.mode !== 'full' ? '本次为抽样检测（开头 / 中段 / 结尾各一段），命中后已对该文件整段复检。' : ''}</div>
${integritySection()}

<h2>二、缺歌或曲目对不上的专辑 <span class="n">${incomplete.length} 张，共缺 ${sumMissing} 首</span></h2>
${incomplete.length ? incomplete.map((r) => albumRow(r, { open: true })).join('') : '<div class="empty">没有</div>'}

<h2>三、只有时长对不上 <span class="n">${durationOnly.length} 张</span></h2>
${durationOnly.length ? durationOnly.map((r) => albumRow(r)).join('') : '<div class="empty">没有</div>'}

<h2>四、散装 / 合集目录 <span class="n">${partial.length + collection.length} 个，未做完整性判定</span></h2>
<div class="sub" style="margin-bottom:10px">这些目录要么只零散收了几首，要么里面混了多张专辑的歌，硬对比对只会产生误报，所以单独列出。</div>
${[...collection, ...partial].map((r) => albumRow(r)).join('') || '<div class="empty">没有</div>'}

<h2>五、匹配待人工确认 <span class="n">${suspect.length} 个</span></h2>
${suspect.length ? suspect.map((r) => albumRow(r, { open: true })).join('') : '<div class="empty">没有</div>'}

<footer>
判定口径：把本地目录按「专辑标签 + 顶级分类」归组，先锁定网易云官方专辑，再逐曲比对曲名与时长。<br>
时长"对不上"的阈值：差 &gt;10 秒或 &gt;6% 记黄色，差 &gt;60 秒或 &gt;25% 记红色。歌名做了繁简、全半角、罗马数字、feat. 合作者的归一化。<br>
散装目录（单曲、只收几首的 lo-fi 合辑）不计入缺失统计。<br>
文件损坏：用 ffmpeg 解码校验，出现解码报错即记为异常；"完整度"= 实际解出的秒数 ÷ 元数据标注的总时长。<b>只报告，不修改任何文件。</b>
</footer>
</div></body></html>`;

fs.writeFileSync(OUT, html, 'utf8');
console.log(`报告已生成: ${OUT}`);
console.log(JSON.stringify({
  目录数: R.length, 完整: ok.length, 缺歌: incomplete.length, 仅时长: durationOnly.length,
  缺失曲目总数: sumMissing, 时长问题: sumDur, 重复文件: dupGroups, 含重复目录: dupDirs,
  散收: partial.length, 合集: collection.length, 待人工: suspect.length,
  损坏文件: badN, 可疑文件: warnN,
}, null, 0));
