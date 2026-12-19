'use strict';
/**
 * 后端日志 / 调试面板（public/js/debug.js）
 *
 * 读取 /api/logs 环形缓冲 + /api/logs/stream SSE 实时流，提供级别/模块/关键词筛选、
 * 级别切换、调试信息查看、复制与清空。依赖 core.js（$ / api / esc / hms / addLog 等全局）。
 * 必须在 app.js 之前加载；app.js 只保留普通日志写入与页面业务。
 */
// ---------- 🐞 后端日志 / 调试 ----------
/**
 * 直接读后端 logger 的环形缓冲（/api/logs）+ SSE 实时流（/api/logs/stream）。
 * 后端把 console.* 全部接管了，所以这里看到的是**全量**输出：
 * 启动信息、每个请求、每次换源、异常堆栈、崩溃日志，一条不漏。
 */
const dbg = {
  open: false,
  es: null,
  since: 0,            // 已收到的最大 id，断线重连/重开面板时用它续传
  entries: [],         // 本地留一份，供筛选/复制
  level: '',           // 最低级别筛选（''=全部）
  mod: '',
  q: '',
  follow: true,
  levelOfServer: 'info',
};

const DBG_RANK = { debug: 10, info: 20, warn: 30, error: 40 };

function dbgPass(e) {
  if (dbg.level === 'debug') {
    if (e.level !== 'debug') return false;
  } else if (dbg.level && (DBG_RANK[e.level] || 20) < (DBG_RANK[dbg.level] || 20)) {
    return false;
  }
  if (dbg.mod && e.mod !== dbg.mod) return false;
  if (dbg.q) {
    const q = dbg.q.toLowerCase();
    if (!e.msg.toLowerCase().includes(q) && !String(e.mod).toLowerCase().includes(q)) return false;
  }
  return true;
}

function dbgRowHtml(e) {
  return `<div class="dbg-row dbg-${e.level}" data-id="${e.id}">` +
    `<span class="dbg-time">${hms(e.t)}</span>` +
    `<span class="dbg-lv">${e.level}</span>` +
    `<span class="dbg-mod">${esc(e.mod || 'app')}</span>` +
    `<span class="dbg-msg">${esc(e.msg)}</span>` +
    `</div>`;
}

function dbgUpdateFoot() {
  const shown = dbg.entries.filter(dbgPass).length;
  const foot = $('dbgFoot');
  if (!foot) return;
  foot.textContent =
    `显示 ${shown} / 缓冲 ${dbg.entries.length} 条 · 后端级别 ${dbg.levelOfServer}` +
    (dbg.levelOfServer === 'info' ? '（想看每个请求细节就点「切到 debug」）' : '');
}

function dbgRenderAll() {
  const list = $('dbgList');
  if (!list) return;
  const rows = dbg.entries.filter(dbgPass);
  list.innerHTML = rows.length
    ? rows.map(dbgRowHtml).join('')
    : `<div class="dbg-empty">没有匹配的日志${dbg.level === 'debug' ? '（debug 级别下需要后端也切到 debug）' : ''}</div>`;
  dbgUpdateFoot();
  if (dbg.follow) list.scrollTop = list.scrollHeight;
}

function dbgAppend(e) {
  const list = $('dbgList');
  if (!list || !dbg.follow) return;
  if (list.querySelector('.dbg-empty')) list.innerHTML = '';
  list.insertAdjacentHTML('beforeend', dbgRowHtml(e));
  while (list.children.length > 1200) list.removeChild(list.firstChild);
  list.scrollTop = list.scrollHeight;
}

function dbgFillMods(modules) {
  const sel = $('dbgMod');
  if (!sel) return;
  const keep = sel.value;
  const opts = [`<option value="">全部模块</option>`]
    .concat((modules || []).map((m) => `<option value="${esc(m.mod)}">${esc(m.mod)}（${m.count}）</option>`));
  sel.innerHTML = opts.join('');
  sel.value = keep;
}

function dbgApplyServerLevel(lv, stats) {
  dbg.levelOfServer = lv || 'info';
  const badge = $('dbgLevelBadge');
  if (badge) {
    badge.textContent = dbg.levelOfServer;
    badge.className = `dbg-badge dbg-badge--${dbg.levelOfServer}`;
  }
  const btn = $('btnDbgLevel');
  if (btn) btn.textContent = dbg.levelOfServer === 'debug' ? '切回 info' : '切到 debug';
  if (stats) dbgFillMods(stats.modules);
}

function dbgOpenStream() {
  dbgCloseStream();
  if (!window.EventSource) return;
  const es = new EventSource(apiUrl(`/api/logs/stream?since=${dbg.since}`));
  es.addEventListener('log', (ev) => {
    let e;
    try { e = JSON.parse(ev.data); } catch (err) { return; }
    if (!e || !e.id || e.id <= dbg.since) return;
    dbg.since = e.id;
    dbg.entries.push(e);
    if (dbg.entries.length > 3000) dbg.entries.shift();
    if (dbgPass(e)) dbgAppend(e);
    dbgUpdateFoot();
  });
  es.onerror = () => { /* EventSource 自己会重连，这里不打断 */ };
  dbg.es = es;
}

function dbgCloseStream() {
  if (dbg.es) { try { dbg.es.close(); } catch (e) { /* 忽略 */ } dbg.es = null; }
}

async function openDebug() {
  $('debugModal').style.display = 'flex';
  dbg.open = true;
  const list = $('dbgList');
  if (list) list.innerHTML = `<div class="dbg-empty">正在读取后端日志…</div>`;
  const r = await api('/api/logs?limit=400', {}, 12000);
  if (!r.ok) {
    if (list) list.innerHTML = `<div class="dbg-empty">读取失败：${esc(r.error || '未知错误')}</div>`;
    return;
  }
  dbg.entries = (r.logs || []).slice();
  dbg.since = Number(r.lastId) || 0;
  if (r.stats) dbgApplyServerLevel(r.stats.level, r.stats);
  dbgRenderAll();
  dbgOpenStream();
}

function closeDebug() {
  dbg.open = false;
  dbgCloseStream();
  $('debugModal').style.display = 'none';
}

async function dbgToggleLevel() {
  const next = dbg.levelOfServer === 'debug' ? 'info' : 'debug';
  const r = await api('/api/logs/level', { method: 'POST', body: JSON.stringify({ level: next }) }, 8000);
  if (!r.ok) { addLog(`切换日志级别失败：${r.error || ''}`, 'err', 'debug'); return; }
  dbgApplyServerLevel(r.level, r.stats);
  if (next === 'debug') addLog('后端日志级别 → debug：从现在起会记录每个请求与每次换源的细节', 'bug', 'debug');
  else addLog('后端日志级别 → info', 'info', 'debug');
}

async function dbgShowInfo() {
  const r = await api('/api/debug/info', {}, 12000);
  const list = $('dbgList');
  if (!list) return;
  if (!r.ok) { list.innerHTML = `<div class="dbg-empty">读取失败：${esc(r.error || '')}</div>`; return; }
  const text = JSON.stringify(r, null, 2);
  list.innerHTML =
    `<div class="dbg-row dbg-info dbg-sysinfo"><span class="dbg-time">${hms()}</span>` +
    `<span class="dbg-lv">sys</span><span class="dbg-mod">debug/info</span>` +
    `<span class="dbg-msg"><pre>${esc(text)}</pre></span></div>`;
  if (dbg.follow) list.scrollTop = 0;
  dbgUpdateFoot();
}

async function dbgCopy() {
  const rows = dbg.entries.filter(dbgPass);
  const text = rows.map((e) => `[${hms(e.t)}] ${e.level.toUpperCase()} [${e.mod}] ${e.msg}`).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    addLog(`已复制 ${rows.length} 条日志到剪贴板`, 'bug', 'debug');
  } catch (e) {
    // 非 https / 老浏览器没有 clipboard API：退化成可选中文本
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); addLog(`已复制 ${rows.length} 条日志`, 'bug', 'debug'); } catch (e2) { addLog('复制失败，请手动选中文本', 'err', 'debug'); }
    ta.remove();
  }
}

async function dbgClear() {
  const r = await api('/api/logs/clear', { method: 'POST', body: '{}' }, 8000);
  dbg.entries = [];
  dbg.since = r.ok && r.stats ? Number(r.stats.lastId) || dbg.since : dbg.since;
  const list = $('dbgList');
  if (list) list.innerHTML = `<div class="dbg-empty">缓冲已清空（磁盘上的 data/logs/*.log 不受影响）</div>`;
  dbgUpdateFoot();
}

async function dbgSample() {
  const r = await api('/api/logs/sample', { method: 'POST', body: '{}' }, 8000);
  if (!r.ok) addLog('写测试日志失败：' + (r.error || ''), 'err', 'debug');
}

