#!/usr/bin/env node
/**
 * 歌曲自检 · 交互入口（给「歌曲自检.cmd」双击用）
 *
 * 与 album-check.js 同一套终端观感：圆角方框、彩色提示、目录与模式两连问、记住上次选择。
 * 真正的活由 tools/song-sync.js 干，这里只负责问清楚「查哪、怎么查」，完了把结果收成一张卡片。
 *
 * 用法:
 *   node tools/song-sync-cli.js                     # 交互（双击 cmd 的效果）
 *   node tools/song-sync-cli.js "E:\音乐"          # 带路径直接跑（拖文件夹到 cmd 上）
 *   node tools/song-sync-cli.js "E:\音乐" --apply  # 带模式直接跑
 *   node tools/song-sync-cli.js --ask               # 强制交互（管道里也能选）
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const tui = require('../lib/tui');

const {
  C, log, box, clip, pad, fmtDur, isDir, expandPath, subdirCount, countAudio,
  readJson, writeJson, pickFolder, makePrompter, WIDTH,
} = tui;

const ROOT_DIR = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const LAST_FILE = path.join(DATA_DIR, 'song-sync-last.json');
const MODE_FILE = path.join(DATA_DIR, 'song-sync-mode.json');
const RESULT_FILE = path.join(DATA_DIR, 'song-sync.json');
const DEFAULT_ROOT = 'E:\\音乐';

const argv = process.argv.slice(2);
const flags = argv.filter((a) => a.startsWith('--'));
const positional = argv.filter((a) => !a.startsWith('--'));
const WANT_ASK = flags.includes('--ask');
const FIXED_MODE = flags.includes('--apply') ? 'apply'
  : flags.includes('--tags-only') ? 'tags'
    : flags.includes('--lyrics-only') ? 'lyrics'
      : flags.includes('--offline') ? 'offline'
        : flags.includes('--fix-cover') ? 'coverfix'
          : flags.includes('--cover') ? 'cover' : '';

// 透传给 song-sync.js 的参数（去掉本入口自己的 --ask）
const PASS_FLAGS = flags.filter((f) => f !== '--ask');

// ---------- 模式 ----------
const MODES = [
  { id: 'check', label: '体检（只读）', hint: '标签+歌词都判，不写文件', args: [], intro: '只判定不改：看哪些标签/歌词对不上，出明细不落盘。' },
  { id: 'apply', label: '体检并修复', hint: '判错就改，先备份', args: ['--apply'], intro: '判错就修：标签用官方值覆盖、歌词换官方同步词，改前全部备份。' },
  { id: 'tags', label: '只查标签', hint: 'title/artist/album', args: ['--tags-only'], intro: '只看音频标签：空值、乱码、与官方冲突，顺带核对时长。' },
  { id: 'lyrics', label: '只查歌词', hint: 'LRC 对不对得上', args: ['--lyrics-only'], intro: '只看歌词：行级覆盖率 + 时间轴落点，对不上就换。' },
  { id: 'offline', label: '离线快检', hint: '不联网，最快', args: ['--offline'], intro: '不联网：只按文件名、目录结构、乱码与时间轴判定，几十秒出结果。' },
  { id: 'cover', label: '封面+元数据体检', hint: '官方封面 / track / 年份', args: ['--cover'], intro: '加查内嵌封面是不是官方那张，以及曲目号/光盘/年份/作词作曲对不对；只读不改。' },
  { id: 'coverfix', label: '封面修复', hint: '错封面写回官方图', args: ['--cover', '--fix-cover'], intro: '封面判错或缺失时下载官方封面写回去；旧封面先备份，校验通过才替换。' },
];
const modeById = (id) => MODES.find((m) => m.id === id) || MODES[0];

function candidates() {
  const list = [];
  const seen = new Set();
  const add = (p, note) => {
    if (!p) return;
    const abs = expandPath(p);
    const key = abs.toLowerCase();
    if (seen.has(key) || !isDir(abs)) return;
    seen.add(key);
    list.push({ path: abs, note });
  };
  add(readJson(LAST_FILE, 'root'), '上次用的');
  add(DEFAULT_ROOT, '默认');
  add(path.join(ROOT_DIR, 'output'), '下载器的 output');
  add(path.join(require('os').homedir(), 'Music'), '系统音乐库');
  return list;
}

async function chooseRoot(prompter) {
  const arg = String(positional[0] || '').trim();
  if (arg) return expandPath(arg);

  const fallback = expandPath(readJson(LAST_FILE, 'root') || DEFAULT_ROOT);
  if (!prompter) return fallback;

  const list = candidates();
  if (!list.length) list.push({ path: fallback, note: '默认' });

  log('');
  log(`${C.bold}选择要自检的音乐文件夹${C.reset}`);
  list.forEach((it, i) => {
    const extra = [it.note, `${subdirCount(it.path)} 个子文件夹`].filter(Boolean).join(' · ');
    log(`  ${C.cyan}${i + 1}${C.reset}) ${it.path}${C.gray}${extra ? '  ' + extra : ''}${C.reset}`);
  });
  log(`${C.gray}回车 = 第 1 项 · 也可粘贴/输入任意路径 · 输入 b 打开文件夹选择框${C.reset}`);

  for (;;) {
    const a = String(await prompter.ask('目录：') || '').trim();
    if (!a) return list[0].path;
    if (/^b$/i.test(a)) {
      const picked = pickFolder('选择要自检的音乐文件夹');
      if (picked && isDir(picked)) return picked;
      log(`${C.yellow}没选到有效目录，回退到 1) ${list[0].path}${C.reset}`);
      return list[0].path;
    }
    if (/^\d+$/.test(a)) {
      const i = Number(a) - 1;
      if (list[i]) return list[i].path;
      log(`\n${C.yellow}没有第 ${a} 项，重新选${C.reset}`);
      continue;
    }
    const p = expandPath(a);
    if (isDir(p)) return p;
    log(`\n${C.yellow}目录不存在：${p}${C.reset}`);
    log(`${C.gray}重新输入，或按 Ctrl+C 退出${C.reset}`);
  }
}

async function chooseMode(prompter, fallback) {
  const dftIdx = Math.max(0, MODES.findIndex((m) => m.id === fallback));
  log('');
  log(`${C.bold}这次想做什么${C.reset}`);
  MODES.forEach((m, i) => {
    const mark = i === dftIdx ? `${C.green}●${C.reset}` : `${C.gray}○${C.reset}`;
    log(`  ${mark} ${C.cyan}${i + 1}${C.reset}) ${pad(m.label, 12)}${C.gray}${m.hint}${C.reset}`);
  });
  log(`${C.gray}回车 = ${MODES[dftIdx].label}（选过会记住）${C.reset}`);

  for (;;) {
    const a = String(await prompter.ask('选择：') || '').trim();
    if (!a) return MODES[dftIdx];
    if (/^\d+$/.test(a)) {
      const i = Number(a) - 1;
      if (MODES[i]) return MODES[i];
      log(`${C.yellow}没有第 ${a} 项，重新选${C.reset}`);
      continue;
    }
    return MODES[dftIdx];
  }
}

/** 读 song-sync.json 收成结果卡 */
function summarize(jsonFile) {
  let plan = null;
  try { plan = JSON.parse(fs.readFileSync(jsonFile, 'utf8')); } catch (e) { return null; }
  const rows = plan.results || [];
  const cnt = {};
  for (const r of rows) cnt[r.verdict || 'unknown'] = (cnt[r.verdict || 'unknown'] || 0) + 1;
  const tagFixed = rows.filter((r) => r.tags && r.tags.written).length;
  const lrcFixed = rows.filter((r) => r.lrc && r.lrc.written).length;
  const coverBad = rows.filter((r) => r.meta && r.meta.cover && ['missing', 'wrong', 'unreadable', 'album_mismatch'].includes(r.meta.cover.status)).length;
  const coverSuspect = rows.filter((r) => r.meta && r.meta.cover && ['suspect', 'version_diff'].includes(r.meta.cover.status)).length;
  const metaBad = rows.filter((r) => r.meta && r.meta.problems && r.meta.problems.length).length;
  const coverFixed = rows.filter((r) => r.meta && r.meta.cover && r.meta.cover.fixed).length;
  // 专辑封面统一：多数票专辑张数 / 本轮已统一 / 仍待统一
  const albumMulti = new Set(rows.filter((r) => r.meta && r.meta.album && ['member', 'mismatch', 'missing'].includes(r.meta.album.verdict)).map((r) => r.meta.album.name)).size;
  const albumFixed = rows.filter((r) => r.meta && r.meta.cover && r.meta.cover.albumFixed).length;
  const albumPending = rows.filter((r) => r.meta && r.meta.album && ['mismatch', 'missing'].includes(r.meta.album.verdict) && !(r.meta.cover && r.meta.cover.fixed)).length;
  const metaIssue = (r) => r.meta && (r.meta.cover && ['missing', 'wrong', 'suspect', 'unreadable', 'version_diff', 'album_mismatch'].includes(r.meta.cover.status)
    || r.meta.problems && r.meta.problems.length);
  const problems = rows.filter((r) => (r.verdict && !['ok', 'cached'].includes(r.verdict)) || metaIssue(r)).slice(0, 8);
  return { plan, cnt, tagFixed, lrcFixed, coverBad, coverSuspect, metaBad, coverFixed, albumMulti, albumFixed, albumPending, problems, total: rows.length };
}

const VERDICT_CN = {
  ok: '对得上', cached: '命中缓存', 'tags': '标签要改', 'lrc': '歌词要换', 'tags+lrc': '标签+歌词都要改',
  manual: '需人工', version_diff: '版本不同', unreadable: '读不出', lookup_error: '查询失败', write_error: '写入失败',
};

(async () => {
  const t0 = Date.now();
  const interactive = WANT_ASK || !!(process.stdin.isTTY && process.stdout.isTTY);
  const prompter = interactive ? makePrompter() : null;
  const hasPathArg = !!(positional[0] || '').trim();

  let root, mode;
  try {
    root = await chooseRoot(prompter);
    if (!hasPathArg && prompter && !FIXED_MODE) {
      mode = await chooseMode(prompter, modeById(readJson(MODE_FILE, 'mode') || 'check').id);
      writeJson(MODE_FILE, { mode: mode.id, at: Date.now() });
    } else {
      mode = modeById(FIXED_MODE || 'check');
    }
  } finally {
    if (prompter) prompter.close();     // 问完让出 stdin，后面 spawnSync 要用
  }

  if (!isDir(root)) {
    log(`\n${C.red}  ✗ 目录不存在：${root}${C.reset}`);
    process.exitCode = 1;
    return;
  }
  writeJson(LAST_FILE, { root, at: Date.now() });

  const total = countAudio(root);
  const withCover = flags.includes('--cover') || flags.includes('--fix-cover') || ['cover', 'coverfix'].includes(mode.id);
  const perSong = mode.id === 'offline' ? 0.02 : withCover ? 2.5 : 1.25;   // 封面模式要多一次网易搜索 + 下载官方封面
  const estMin = Math.max(1, Math.round(total * perSong / 60));
  const rootName = path.basename(root) || root;

  log('');
  log(box(`歌曲自检 · ${rootName}`, [
    ['目录', `${C.bold}${clip(root, WIDTH() - 10)}${C.reset}`],
    ['模式', `${C.bold}${mode.label}${C.reset}${C.gray} — ${mode.intro}${C.reset}`],
    ['规模', `${C.bold}${total}${C.reset} 首  ${C.gray}预计 ${mode.id === 'offline' ? '<1' : '约'} ${total ? estMin : 0} 分钟${C.reset}`],
    ['备份', `${C.gray}标签 data/tags-backup-song-sync-* · 歌词 data/song-sync-backup-*${C.reset}`],
    ['提示', `${C.gray}Ctrl+C 可随时中断；重跑会走缓存，只补没查过的${C.reset}`],
  ]));

  if (!total) {
    log(`\n${C.yellow}  这个目录下没找到音频文件，换个目录吧${C.reset}`);
    process.exitCode = 1;
    return;
  }

  log('');
  const args = [path.join(__dirname, 'song-sync.js'), root, ...mode.args];
  for (const f of PASS_FLAGS) if (!mode.args.includes(f)) args.push(f);
  const r = spawnSync(process.execPath, args, { stdio: 'inherit' });

  // ---------- 收尾 ----------
  const s = summarize(RESULT_FILE);
  const okCode = !r.error && r.status === 0;
  if (s) {
    const detail = Object.entries(s.cnt)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([k, v]) => `${VERDICT_CN[k] || k} ${v}`);
    const rows = [
      ['共检查', `${C.bold}${s.total}${C.reset} 首`],
      ['判定', detail.join('  ·  ') || '—'],
    ];
    if (s.tagFixed || s.lrcFixed) rows.push(['已修', `${C.green}标签 ${s.tagFixed} 首 · 歌词 ${s.lrcFixed} 个${C.reset}`]);
    if (withCover) {
      rows.push(['封面/元数据', `${C.yellow}封面异常 ${s.coverBad} · 待确认 ${s.coverSuspect} · 元数据异常 ${s.metaBad} · 已修 ${s.coverFixed}${C.reset}`]);
      if (s.albumMulti || s.albumFixed || s.albumPending) {
        rows.push(['专辑封面', `${C.yellow}多图专辑 ${s.albumMulti} 张 · 已按多数统一 ${s.albumFixed} 首 · 待统一 ${s.albumPending} 首${C.reset}`]);
      }
    }
    rows.push(['耗时', `${C.gray}${fmtDur(Date.now() - t0)}${C.reset}`]);
    rows.push(['明细', `${C.gray}${clip(RESULT_FILE, WIDTH() - 10)}${C.reset}`]);
    if (s.problems.length) {
      rows.push('---');
      rows.push('需要看的');
      for (const p of s.problems) {
        const coverWhy = p.meta && p.meta.cover && ['missing', 'wrong', 'suspect', 'unreadable', 'version_diff', 'album_mismatch'].includes(p.meta.cover.status)
          ? (p.meta.cover.status === 'album_mismatch'
            ? `封面与专辑多数不一致（${p.meta.album ? p.meta.album.share * 100 : '?'}% 曲目用另一张）`
            : `封面 ${p.meta.cover.status}${p.meta.cover.similarity !== null && p.meta.cover.similarity !== undefined ? ' ' + p.meta.cover.similarity : ''}`) : '';
        const why = (p.tags && p.tags.problems && p.tags.problems[0]) || (p.lrc && p.lrc.verdict)
          || (p.meta && p.meta.problems && p.meta.problems[0]) || coverWhy || p.verdict;
        const label = withCover && coverWhy && ['ok', 'cached'].includes(p.verdict) ? '封面/元数据' : (VERDICT_CN[p.verdict] || p.verdict);
        rows.push([label, `${C.gray}${clip(path.basename(p.rel || ''), 26)}  ${clip(String(why), 22)}${C.reset}`]);
      }
    }
    log('');
    log(box('自检结果', rows, okCode ? C.green : C.yellow));
  }

  log('');
  if (okCode) log(`${C.green}  ✓ 完成${C.reset}`);
  else log(`${C.red}  ✗ 执行失败${r.error ? '：' + r.error.message : `（退出码 ${r.status}）`}${C.reset}`);
  process.exitCode = okCode ? 0 : 1;
})();
