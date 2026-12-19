'use strict';
/**
 * 前端基础层（public/js/core.js）
 *
 * 全局状态、导航代次（竞态防护）、背景图加载、统一 api() 请求封装、
 * 格式化工具（时长/体积/转义/时间戳）、toast 轻提示与输入法 Enter 判定。
 * 必须在 app.js 之前加载：后续脚本共享这些顶层声明（经典脚本全局词法环境）。
 */
const $ = (id) => document.getElementById(id);

// 局域网访问令牌：服务端 --host=0.0.0.0 时非回环请求需带 token。
// 从地址栏 ?token=… 读取后存入 sessionStorage，后续 API/SSE 请求自动附带，刷新不用重新粘贴。
const APP_TOKEN = (() => {
  try {
    const t = new URLSearchParams(location.search).get('token') || sessionStorage.getItem('appToken') || '';
    if (t) sessionStorage.setItem('appToken', t);
    return t;
  } catch (_) { return ''; }
})();
/** 给同源 URL 补 token 查询参数（SSE/EventSource 不能带自定义头，只能走 query） */
function apiUrl(url) {
  if (!APP_TOKEN || !url || /(?:^|[?&])token=/.test(url)) return url;
  return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(APP_TOKEN);
}
const state = {
  type: 1,
  // 当前搜索平台：netease（官方）/ qq / kugou / kuwo / migu
  source: 'netease',
  // 搜索进行中（防重复请求）
  searching: false,
  // 平台健康状态（来自 /api/platforms，用于给按钮标「暂不可用」）
  platforms: [],
  songs: [],        // 当前展示的歌曲列表（归一化对象）
  selected: new Set(),
  meta: '',
  // 当前下载上下文：'album' 下载时传专辑名建子文件夹；'single'/'playlist' 不建
  downloadContext: { kind: 'single', folder: '' },
  qrUnikey: null,
  qrTimer: null,
  // 本次任务已完成的文件（相对路径），供「打包到手机」用（= 最近一个完成的任务）
  taskFiles: [],
  // 下载任务卡片：taskId -> 卡片视图对象。一个任务一张卡，多个任务同时在跑也不会互相覆盖
  tasks: new Map(),
  // 当前进入的歌手（用于专辑/全部歌曲下钻）
  artist: null,
  // 面包屑（上下级导航）栈，每项 { label, fn }，最后一项是当前页
  nav: [],
};

/**
 * 导航/搜索代次（竞态防护）。
 * 慢请求先发、快请求后发时，慢的那个最后返回会把新界面覆盖成旧结果——
 * 看起来「平台已切到酷狗，列表却是网易云的歌」，下载时还会按错源取链。
 * 每次发起导航 +1，回来时发现代次变了就整段丢弃，界面只认最后一次操作。
 */
let navSeq = 0;
const navTicket = () => ++navSeq;
const navStale = (t) => t !== navSeq;

// ---------- 背景图（在线随机图 API，失败保留 CSS 渐变兜底）----------
// 顺序按实测速度排：dmoe.cc 国内直连常年超时，放最后。
// 每个源单独 5s 超时 —— 浏览器默认要等很久才触发 onerror，第一个源卡住就等于整条链卡住
// （以前就是 dmoe 挂在最前面，背景图经常干脆出不来，毛玻璃也就没东西可透）。
function loadBackground() {
  const bg = document.getElementById('bg');
  if (!bg) return;
  const urls = [
    'https://t.alcy.cc/moe',
    'https://www.loliapi.com/acg/',
    'https://img.paulzzh.com/touhou/random',
    'https://www.dmoe.cc/random.php',
  ];
  let i = 0;
  const tryNext = () => {
    if (i >= urls.length) return; // 全部失败，保留 CSS 渐变
    const u = urls[i++] + '?t=' + Date.now();
    const img = new Image();
    const timer = setTimeout(() => { img.onload = img.onerror = null; img.src = ''; tryNext(); }, 5000);
    img.onload = () => {
      clearTimeout(timer);
      bg.style.backgroundImage = `url("${u}")`;
    };
    img.onerror = () => { clearTimeout(timer); tryNext(); };
    img.src = u;
  };
  tryNext();
}

async function api(url, opts = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(apiUrl(url), {
      ...opts,
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(APP_TOKEN ? { 'X-App-Token': APP_TOKEN } : {}),
        ...(opts.headers || {}),
      },
    });
    // 后端异常（HTML / 空响应）时 res.json() 会抛错，这里统一转成 {ok:false}，
    // 避免约 30 处调用点全部产生未捕获 rejection、界面永久卡在「加载中…」
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('json')) {
      return { ok: false, error: `服务返回异常（HTTP ${res.status}）` };
    }
    const j = await res.json();
    // 后端现在会给每个失败响应补 stage / hint / reqId。
    // 这里把「建议」拼到 error 后面，所有现有的 alert / 日志提示因此自动变得可执行，
    // 不用去改三十多个调用点；原始文案留在 errorRaw，需要精确比对时用它。
    if (j && j.ok === false && j.hint) {
      j.errorRaw = j.error;
      j.error = `${j.error || '请求失败'}｜${j.hint}`;
    }
    return j;
  } catch (e) {
    if (e.name === 'AbortError') return { ok: false, error: '请求超时，请检查服务是否运行' };
    return { ok: false, error: e.message || '网络请求失败（请检查服务是否运行）' };
  } finally {
    clearTimeout(timer);
  }
}

// 全局兜底：任何遗漏的异步错误都在日志里可见，而不是只在控制台
window.addEventListener('unhandledrejection', (e) => {
  try {
    const box = $('taskLog');
    if (box) addLog(`✗ 未处理的错误：${(e.reason && e.reason.message) || e.reason || '未知'}`, 'err');
  } catch (_) { /* 忽略兜底逻辑自身的异常 */ }
});

/**
 * 输入法组词时的 Enter 是「候选上屏」，不是「提交」。
 * 不加这一道，用中文输入法搜歌时第一次回车会直接拿半截拼音去搜（或反复触发）。
 */
function isImeEnter(e) {
  return e.key === 'Enter' && (e.isComposing || e.keyCode === 229);
}

function fmtDur(ms) {
  if (!ms) return '--:--';
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
function fmtSize(n) {
  if (!n) return '-';
  if (n < 1024) return n + 'B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + 'KB';
  return (n / 1024 / 1024).toFixed(1) + 'MB';
}
function esc(s) {  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * 轻提示：替代 alert —— 不打断操作，2.2 秒自动消失。
 * alert 会阻塞输入框焦点，连续操作时很烦（尤其「下载选中」之后再点下一批）。
 */
function toast(msg, kind = '') {
  let host = $('toastHost');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toastHost';
    host.className = 'toast-host';
    document.body.appendChild(host);
  }
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ` toast--${kind}` : '');
  el.textContent = String(msg == null ? '' : msg);
  host.appendChild(el);
  while (host.children.length > 4) host.removeChild(host.firstChild);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  }, 2200);
}

/** HH:MM:SS，日志行前面带时间戳，排查时能对上后端 data/logs 里的记录 */
function hms(t = Date.now()) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
