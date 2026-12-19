// @id cn.zhakou.amll-dynamic-cover
// @name Dynamic Cover
// @name:zh-CN 动态封面
// @version 1.5.0
// @description Play NetEase dynamic album covers (mp4) inside AMLL Player, plus a full-screen Spotify Canvas stage. Instrumental tracks (no lyrics) hide the lyric view and show the big cover instead. Tells you when a song has none, and can pull one on demand.
// @description:zh-CN 在 AMLL Player 里播放网易云动态封面（mp4），可切 Apple/Spotify 版本；Spotify Canvas 全屏舞台的出现频率和重复次数可调；纯音乐 / 没有歌词时直接显示封面大图；没封面会提示，也能一键手动拉取。
// @icon data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2064%2064'%3E%3Crect%20width='64'%20height='64'%20rx='16'%20fill='%23e0245e'/%3E%3Cpath%20d='M26%2020l18%2012-18%2012z'%20fill='%23fff'/%3E%3C/svg%3E

/*
 * AMLL Player 插件：动态封面 + Spotify Canvas 全屏舞台
 * ---------------------------------------------------------------------------
 * 为什么要有这个插件：AMLL 的 ws 协议 v2 里 StateUpdate 只有
 * SetMusic / SetCover / SetLyric / Progress / Volume / Paused / Resumed /
 * AudioData / ModeChanged，AlbumCover 也只能是 Uri{url} 或 Data{image}。
 * 也就是说**视频根本传不过去**。上一版只能退一步推「首帧」。
 *
 * 插件的做法：不碰协议，直接问下载器要视频。
 *   GET http://127.0.0.1:8088/api/cover-local-versions?id=<musicId>
 *     → { apple: {path,mtime}, spotify: {path,mtime}|null, primary: {...} }
 *       没有封面时是 { ok:true, none:true, reason, fetching, fail, canFetch }
 * apple 是 Apple Music 那版 1:1 动态封面，塞进播放器的大封面里；
 * spotify 是竖屏（也有 1:1）的 Canvas，偶尔全屏铺出来一次，播完就退场。
 * 这个 id 就是 WS 推送里 SetMusic 的 musicId，插件从 amllStates.musicIdAtom 读，
 * 所以「哪首在放」「放到第几秒」都不用猜，和歌词是同一份状态。
 *
 * 没有封面时（1.3.0 起）：
 *   · 服务端明确回 none → **停掉 3 秒轮询**，不再每首歌反复拿 404；
 *   · 角落给一条提示，带「拉取」按钮 → POST /api/cover-fetch {id}，
 *     下载器自己补歌名/歌手再抓，抓完自动装载。
 *   当然也可以什么都不点：静态封面照旧，不影响播放。
 *
 * 纯音乐 / 没有歌词（1.5.0 起）：
 *   · 空歌词或只有「纯音乐，请欣赏」这类占位词 → 不显示歌词，强制隐藏歌词视图，
 *     歌词页直接显示封面大图（hideLyricViewAtom = true，大封面 + 歌名 + 进度条）。
 *   · 有真歌词的歌一切照旧（AMLL 收到非空歌词自己会把歌词视图放回来）。
 *
 * 这个文件是**单文件插件**，不需要打包：AMLL 用 AsyncFunction 执行它，
 * 形参 extensionContext 就是插件上下文，window.React / window.Jotai 已经就位。
 */

"use strict";

const React = window.React;
const Jotai = window.Jotai;
const h = React.createElement;
const ctx = extensionContext;
const A = ctx.amllStates || {};

const STORE_KEY = "amll-dynamic-cover.cfg.v1";
const TAG = "[动态封面]";

// 下载器启动时会把实际监听端口写回这一行（只动带 @port-hint 标记这里）。
// 源码里保持 0；装好的那份由服务端维护，插件不用猜 config.appPort。
const DOWNLOADER_PORT_HINT = 0; // @port-hint

const DEFAULTS = {
  base: "http://127.0.0.1:8088", // 下载器地址；启动时自动探测，这里只是初始兜底
  mode: "both",                  // AMLL 显示哪版：both = Apple 大封面 + Spotify 全屏；apple = 仅 Apple；spotify = 仅 Spotify（直接当大封面）
  replaceCover: true,           // 把播放器里那张大封面换成动态视频（默认，主要功能）
  float: false,                 // 额外再浮一个小窗（默认关，别打扰）
  size: 176,                    // 浮窗边长（px），滚轮可调
  radius: 22,                   // 浮窗圆角
  opacity: 1,                   // 浮窗不透明度
  onlyLyric: false,             // 浮窗只在歌词页显示
  fallback: true,               // 没有动态封面时退回静态封面
  hintNoCover: true,            // 没有动态封面时在角落提示一句（带「拉取」按钮）
  instrumentalCover: true,      // 纯音乐 / 没有歌词时隐藏歌词视图，直接显示封面大图（含「纯音乐，请欣赏」这类占位词）
  hidden: false,                // 整个关掉
  x: -1,                        // 浮窗位置，-1 = 右下角
  y: -1,
  // ---- Spotify Canvas 全屏舞台 ----
  canvas: true,                 // 有 canvas 的歌，播放中随机全屏（不循环）
  canvasEverySec: 0,            // 出现频率：>0 = 每隔 N 秒一场；0 = 整首随机抽点
  canvasTimes: 2,               // 每首最多几场（1~20）
  canvasRepeats: 1,             // 每场连续重复播放几遍（1~10；1 = 播一遍就退）
  canvasMaxSec: 20,             // 单次上限（秒）：canvas 再长也不该一直占着屏幕（重复多遍时自动放宽到够播完）
  canvasHideCover: true,        // canvas 播放时藏起大封面，只留标题
  canvasOnlyLyric: false,       // 只在歌词页放（默认整首随机，不管在哪一页）
};

// 与下载器配置同步的字段：插件每 4 秒 GET /api/cover-amll，设置页改动也 POST 回去。
// 这样 CLI `/cover amll ...` 与插件设置页改的是同一份（下载器没起时退回本地 localStorage）。
const REMOTE_KEYS = [
  "mode", "canvas", "canvasEverySec", "canvasTimes",
  "canvasRepeats", "canvasMaxSec", "canvasHideCover", "canvasOnlyLyric",
];
const REMOTE_LIMITS = {
  canvasEverySec: [0, 600], canvasTimes: [1, 20], canvasRepeats: [1, 10], canvasMaxSec: [4, 180],
};
let remoteSkipUntil = 0;   // 刚在设置页改过：这段时间内别让轮询拿旧值把它盖回去

// ---------- 配置：全局一份 + 订阅 ----------
let cfg = loadCfg();
// 端口探测放在顶层直接跑，不等 extension-load —— 那个事件不一定赶在注册后触发，
// 漏掉的话 base 就一直停在旧端口，插件连 /api/cover-local 都不发。
// 下载器 /api/health 已加 CORS，普通 fetch 能直接拿到响应。
try {
  const found = await discoverBase(cfg.base);
  if (found && found !== baseUrl(cfg.base)) {
    cfg = { ...cfg, base: found };
    try { localStorage.setItem(STORE_KEY, JSON.stringify(cfg)); } catch (e) { /* 隐私模式就算了 */ }
    console.log(TAG, "自动找到下载器地址：", found);
  }
} catch (e) { /* 探测失败就用保存的地址，播的时候还会走兜底 */ }
const listeners = new Set();

function loadCfg() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return { ...DEFAULTS };
    const saved = JSON.parse(raw) || {};
    const out = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS)) {
      if (saved[k] !== undefined && typeof saved[k] === typeof DEFAULTS[k]) out[k] = saved[k];
    }
    return out;
  } catch (e) {
    return { ...DEFAULTS };
  }
}

function normMode(v, fallback) {
  const s = String(v == null ? "" : v).trim().toLowerCase();
  if (s === "apple" || s === "spotify" || s === "both") return s;
  return fallback === undefined ? "both" : fallback;
}

/** 当前用哪一版视频：apple/spotify 只用那一版；both 沿用「Apple 封面优先，其次 Spotify」 */
function pickCover(set, mode) {
  if (!set) return null;
  const m = normMode(mode);
  if (m === "apple") return set.apple || null;
  if (m === "spotify") return set.spotify || null;
  return set.apple || set.spotify;
}

function applyRemoteSettings(s) {
  if (!s || typeof s !== "object") return;
  const patch = {};
  for (const k of REMOTE_KEYS) {
    if (s[k] === undefined || s[k] === null) continue;
    let v;
    if (k === "mode") v = normMode(s[k], cfg.mode);
    else if (typeof DEFAULTS[k] === "boolean") v = !!s[k];
    else {
      v = Number(s[k]);
      if (!Number.isFinite(v)) continue;
      const lim = REMOTE_LIMITS[k] || [0, 999];
      v = clamp(Math.round(v), lim[0], lim[1]);
    }
    if (cfg[k] !== v) patch[k] = v;
  }
  if (Object.keys(patch).length) setCfg(patch, true, true);
}

function setCfg(patch, persist, fromRemote) {
  const next = { ...cfg, ...patch };
  let changed = false;
  for (const k of Object.keys(next)) if (next[k] !== cfg[k]) { changed = true; break; }
  cfg = next;
  if (persist !== false) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(cfg)); } catch (e) { /* 隐私模式就算了 */ }
  }
  if (!fromRemote) {
    const rp = {};
    for (const k of REMOTE_KEYS) if (patch[k] !== undefined) rp[k] = cfg[k];
    if (Object.keys(rp).length) {
      // 拖滑块时先护住本地值，别让正在进行的轮询把旧值盖回来；松手（persist）再推给下载器
      remoteSkipUntil = Date.now() + 1800;
      if (persist !== false) {
        postJson(`${baseUrl(cfg.base)}/api/cover-amll`, rp, 4000).catch(() => {});
      }
    }
  }
  if (changed) {
    for (const fn of listeners) {
      try { fn(); } catch (e) { /* 单个订阅炸了不影响别人 */ }
    }
  }
}

function useCfg() {
  return React.useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    () => cfg,
    () => cfg,
  );
}

// ---------- 小工具 ----------
function baseUrl(base) {
  return String(base || "").trim().replace(/\/+$/, "");
}

function videoUrl(base, id, stamp) {
  const s = `${baseUrl(base)}/api/cover-video?id=${encodeURIComponent(id)}`;
  return stamp ? `${s}&v=${stamp}` : s;
}

function clamp(v, lo, hi) {
  return Math.min(Math.max(v, lo), hi);
}

/**
 * amllStates 是宿主 react-full 的模块副本。atom 名字跟着版本变过，
 * 缺哪个就退到本地空 atom —— 插件不该因为少一个 atom 整个不加载。
 */
const FALLBACK_ATOMS = new Map();
function useAtomSafe(name, init) {
  let atom = A[name];
  if (!atom && typeof Jotai.atom === "function") {
    if (!FALLBACK_ATOMS.has(name)) FALLBACK_ATOMS.set(name, Jotai.atom(init));
    atom = FALLBACK_ATOMS.get(name);
  }
  // atom 在不在是启动时定的，条件调用的分支不会在渲染间跳来跳去
  return atom ? Jotai.useAtomValue(atom) : init;
}

/**
 * 端口改过之后不想让用户手填：启动时探一遍候选地址，谁回 /api/health 就用谁。
 * 顺序是「服务端写回的端口 → 上次保存的 → 8088（裸跑 server.js 的默认）→ 5273（老启动脚本写死的）」。
 * 每次最多 800ms，连不上的端口会立刻 connection refused，不会卡住插件加载。
 */
async function discoverBase(preferred) {
  const candidates = [];
  const push = (b) => {
    const u = baseUrl(b);
    if (u && candidates.indexOf(u) < 0) candidates.push(u);
  };
  if (DOWNLOADER_PORT_HINT > 0) push(`http://127.0.0.1:${DOWNLOADER_PORT_HINT}`);
  push(preferred);
  push("http://127.0.0.1:8088");
  push("http://127.0.0.1:5273");
  for (const u of candidates) {
    try {
      const r = await fetchJson(`${u}/api/health`, 800);
      if (r && (r.ok || r.port)) return u;
    } catch (e) { /* 换下一个 */ }
  }
  return "";
}

// ---------- 视频从哪来 ----------

/**
 * 问下载器要一个 JSON。
 *
 * 两个通道都得试，而且顺序有讲究：
 * - 普通 fetch 先试。下载器给了 `Access-Control-Allow-Origin: *`，WebView2 那边 CSP 是空的，
 *   这条路实测是通的。
 * - `ctx.http`（Tauri 的 http 插件）看着更"正规"，但它的 URL 作用域是 AMLL 自己配的，
 *   请求 127.0.0.1 会直接抛 `url not allowed on the configured scope` —— 所以只能当兜底。
 */
async function fetchJson(url, timeoutMs) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs || 3000) : null;
  const opts = ctrl ? { signal: ctrl.signal } : {};
  const attempts = [];
  if (typeof fetch === "function") attempts.push(() => fetch(url, opts));
  if (ctx.http && typeof ctx.http.fetch === "function") attempts.push(() => ctx.http.fetch(url, opts));
  try {
    for (const run of attempts) {
      try {
        const res = await run();
        if (!res || !res.ok) continue;
        return await res.json();
      } catch (e) { /* 换下一条通道 */ }
    }
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 发一个 JSON POST（抓封面用）。
 * 下载器那条路由带 OPTIONS 预检（Access-Control-Allow-* 都放开了），
 * 通道顺序和 GET 一样：普通 fetch 先试，ctx.http 兜底。
 * 失败也把服务端的 {ok:false,error} 原样带回来 —— 用户要看到「为什么没抓到」。
 */
async function postJson(url, body, timeoutMs) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs || 120000) : null;
  const opts = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
    ...(ctrl ? { signal: ctrl.signal } : {}),
  };
  const attempts = [];
  if (typeof fetch === "function") attempts.push(() => fetch(url, opts));
  if (ctx.http && typeof ctx.http.fetch === "function") attempts.push(() => ctx.http.fetch(url, opts));
  try {
    let lastErr = "";
    for (const run of attempts) {
      try {
        const res = await run();
        if (!res) continue;
        // 服务端的失败是 200 + ok:false（要保住错误原因），所以不能只看 res.ok
        try { return await res.json(); } catch (e) { lastErr = `返回不是 JSON（HTTP ${res.status}）`; }
      } catch (e) { lastErr = (e && e.message) || String(e); }
    }
    return { ok: false, error: lastErr || "下载器没响应" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 把服务端给的 { path, mtime } 变成 <video src> 能用的 URL。
 *
 * 首选本地文件：下载器把成品 mp4 镜像到了
 *   %APPDATA%\net.stevexmh.amllplayer\amll-dynamic-cover\<sha1(id)>.mp4 / .apple.mp4 / .spotify.mp4
 * 那个目录在 Tauri asset 协议的白名单（$APPDATA/**）里，convertFileSrc 一转就能播：
 * 不占内存、支持 Range、下载器关了也照放。
 * 兜底才是 HTTP 流（/api/cover-video）——端口改过、跨机、或者镜像没做成功时走这条。
 */
function makeSrcResolver(base, id) {
  const core = window.__TAURI__ && window.__TAURI__.core;
  const conv = core && typeof core.convertFileSrc === "function" ? core.convertFileSrc : null;
  return (item) => {
    if (!item) return null;
    let src = "";
    if (item.path && conv) {
      try { src = conv(item.path); } catch (e) { src = ""; }
    }
    if (!src) src = videoUrl(base, id, item.mtime);
    return { src, path: item.path || "", stamp: Number(item.mtime) || 0 };
  };
}

/**
 * 拿这一首的两版视频 + 「有没有 / 在不在抓 / 为什么没有」。
 * 新版服务端一次给齐（apple + spotify + none 状态）；老服务端只有 /api/cover-local。
 * @returns {Promise<{apple:object|null, spotify:object|null, api:number,
 *   none?:boolean, unknown?:boolean, reason?:string, fetching?:boolean,
 *   fail?:object|null, canFetch?:boolean}>}
 */
async function fetchCoverSet(base, id) {
  const to = makeSrcResolver(base, id);

  const v = await fetchJson(`${baseUrl(base)}/api/cover-local-versions?id=${encodeURIComponent(id)}`);
  if (v && v.ok) {
    // 新版服务端会显式给 apple:null（主文件其实是 Spotify Canvas 时，不能再拿 primary 冒充 Apple 封面）；
    // 只有老服务端完全不认识 apple 字段时才退回 primary。
    const apple = Object.prototype.hasOwnProperty.call(v, "apple") ? to(v.apple) : to(v.primary);
    const spotify = to(v.spotify);
    if (apple || spotify) return { apple, spotify, api: 2 };
    // 服务端明确说「没有」：把原因带回去，别再自己编一个 404 的视频地址
    return {
      apple: null, spotify: null, api: 2, none: true,
      reason: v.reason || "这首歌没有动态封面",
      fetching: !!v.fetching,
      fail: v.fail || null,
      canFetch: v.canFetch !== false,
    };
  }

  // 老服务端：只有主文件一版
  const one = await fetchJson(`${baseUrl(base)}/api/cover-local?id=${encodeURIComponent(id)}`);
  if (one && one.ok) return { apple: to(one), spotify: null, api: 1 };

  // 两个接口都没给东西：服务端没起（或老到没有这两个接口）。
  // 别退回 /api/cover-video 碰运气 —— 那只会在 <video> 上刷一串 404。
  return { apple: null, spotify: null, api: 0, unknown: true };
}

// ---------- 当前该播哪个视频 ----------
/**
 * 订阅「这一首有哪些视频」。
 *
 * 轮询节奏（1.3.0 起）：
 *   · 有封面      → 3 秒一次，只为盯 mtime（`/cover pick` 切版本、现抓之后立刻换上）
 *   · 正在抓      → 4 秒一次，等它出结果
 *   · 明确没有    → **停**。这首不会再变魔术，继续问纯属白烧请求；
 *                  用户点「拉取」或换歌时才重新开始（refresh()）
 *   · 连不上/老服务端 → 15 秒一次，别在服务没起时每 3 秒刷屏
 */
function useCoverSet() {
  const c = useCfg();
  const musicId = useAtomSafe("musicIdAtom", "");
  const [set, setSet] = React.useState({ apple: null, spotify: null, key: "", none: false, reason: "" });
  const [nonce, setNonce] = React.useState(0);   // 手动刷新（拉取完 / 点重试）
  const refresh = React.useCallback(() => setNonce((n) => n + 1), []);

  React.useEffect(() => {
    const canvasActive = c.canvas && normMode(c.mode) !== "apple"; // 仅 Apple 时不放 Spotify
    const need = !c.hidden && (c.replaceCover || canvasActive) && !!musicId;
    if (!need) {
      setSet((prev) => (prev.key ? { apple: null, spotify: null, key: "", none: false, reason: "" } : prev));
      return undefined;
    }
    let canceled = false;
    let timer = null;
    let lastKey = "";
    let grace = 1;                 // 「明确没有」之后还多问一次（12 秒后）：试听后台抓封面可能刚好在跑的半路
    const schedule = (ms) => {
      if (canceled) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(probe, ms);
    };
    const probe = () => {
      fetchCoverSet(c.base, musicId).then((r) => {
        if (canceled) return;
        const key = [
          musicId,
          r.apple ? `${r.apple.src}|${r.apple.stamp}` : "",
          r.spotify ? `${r.spotify.src}|${r.spotify.stamp}` : "",
          r.none ? "none" : "",
          r.fetching ? "fetching" : "",
          r.unknown ? "unknown" : "",
          r.reason || "",
        ].join("::");
        // 内容没变就别让 React 白白重渲染
        if (key !== lastKey) {
          lastKey = key;
          setSet({ ...r, key });
        }
        if (r.none && !r.fetching) {
          // 有定论了：顺手再问一次就停（`/cover preview on` 是在起播后才抓，别错过）
          if (grace-- > 0) { schedule(12000); return; }
          return;
        }
        if (r.fetching) { schedule(4000); return; }     // 正在抓，稍等
        schedule(r.unknown ? 15000 : 3000);
      }).catch(() => { schedule(15000); });
    };
    probe();
    return () => { canceled = true; if (timer) clearTimeout(timer); };
  }, [musicId, c.base, c.hidden, c.replaceCover, c.canvas, c.mode, nonce]);

  return { set, refresh };
}

/** Canvas 播放期间把注入大封面的 <video> 藏起来（只留标题），结束后恢复 */
let canvasPlaying = false;
function toggleCoverVideo(show) {
  canvasPlaying = !show;
  const list = document.querySelectorAll("video[data-amll-dc]");
  for (const v of list) {
    if (!show) {
      v.dataset.hiddenByCanvas = "1";
      v.style.opacity = "0";
      try { v.pause(); } catch (e) { /* ignore */ }
    } else if (v.dataset.hiddenByCanvas === "1") {
      delete v.dataset.hiddenByCanvas;
      v.style.opacity = "1";
      const p = v.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
  }
}

// ---------- 换掉播放器里那张大封面 ----------
/**
 * AMLL 的大封面是 `div[class*="coverInner"]`：background-image 铺图，
 * 外面套一层 `clip-path: path(...)` 画曲率圆角（Apple Music 那个招牌圆角）。
 *
 * 我们不动它的图，只在里面塞一个绝对定位的 <video>。父级已经有 clip-path，
 * 视频会被同一套曲率圆角裁掉，视觉上就是「封面自己在动」，不需要自己算圆角。
 *
 * 封面固定用 apple 那版（1:1 动态封面）。Spotify Canvas 是另一条路：它不进封面，
 * 而是由 CanvasStage 偶尔全屏铺一次（见下面）。
 *
 * 为什么要 MutationObserver + 定时器双保险：切歌、切路由、开歌词页时 React 会重建
 * 节点，注入的那个 video 会被一起带走；光靠 effect 依赖变化接不住。
 */
function CoverReplacer({ set }) {
  const c = useCfg();
  // 用哪版由 mode 决定：both = Apple 优先（没有 Apple 才用 Spotify）；
  // apple / spotify = 只用那一版，另一版彻底不显示（没这版就保持静态封面）
  const cover = pickCover(set, c.mode);
  const src = cover ? cover.src : "";
  const stamp = cover ? cover.stamp : 0;

  React.useEffect(() => {
    if (c.hidden || !c.replaceCover || !src) return undefined;
    let stopped = false;
    let host = null;
    let video = null;

    const makeVideo = () => {
      const v = document.createElement("video");
      v.dataset.amllDc = "1";
      v.muted = true;
      v.loop = true;
      v.autoplay = true;
      v.setAttribute("playsinline", "");
      Object.assign(v.style, {
        position: "absolute",
        inset: "0",
        width: "100%",
        height: "100%",
        objectFit: "cover",
        display: "block",
        pointerEvents: "none",
        opacity: "0",
        transition: "opacity .3s",
      });
      return v;
    };

    const attach = () => {
      if (stopped) return;
      // class 带 hash（Q2PpKa_coverInner 之类），只能按片段匹配
      const el = document.querySelector('[class*="coverInner"]');
      if (!el) return;
      if (el !== host) {
        host = el;
        if (getComputedStyle(host).position === "static") host.style.position = "relative";
        video = host.querySelector("video[data-amll-dc]");
        if (!video) {
          video = makeVideo();
          host.appendChild(video);
        }
      }
      if (!video) return;
      const key = `${src}|${stamp}`;
      if (video.dataset.key !== key) {
        // 路径没变、只是文件被重写了（`/cover pick` 切了版本）：
        // 改 src 字符串浏览器不会重新读盘，只能把这个 <video> 整个换掉
        if (video.dataset.src === src) {
          try { video.pause(); } catch (e) { /* ignore */ }
          video.remove();
          video = makeVideo();
          host.appendChild(video);
        }
        video.dataset.key = key;
        video.dataset.src = src;
        video.style.opacity = "0";
        video.onloadeddata = () => {
          if (!canvasPlaying && video.dataset.hiddenByCanvas !== "1") video.style.opacity = "1";
        };
        // 没有动态封面 / 服务没起：藏掉视频，让底下那张 background-image 露出来
        video.onerror = () => { video.style.opacity = "0"; };
        video.src = src;
      }
      // Canvas 正在全屏播放：别解码、别显示，只留标题（新挂的 video 也认这个标志）
      if (canvasPlaying || video.dataset.hiddenByCanvas === "1") {
        try { video.pause(); } catch (e) { /* ignore */ }
        video.style.opacity = "0";
        return;
      }
      const p = video.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    };

    attach();
    const mo = new MutationObserver(attach);
    mo.observe(document.body, { childList: true, subtree: true });
    const timer = setInterval(attach, 800);

    return () => {
      stopped = true;
      mo.disconnect();
      clearInterval(timer);
      if (video) {
        try { video.pause(); } catch (e) { /* ignore */ }
        if (video.parentElement) video.remove();
      }
      host = null;
      video = null;
    };
  }, [src, stamp, c.hidden, c.replaceCover, c.mode]);

  return null;
}

// ---------- 纯音乐：不显示歌词，直接显示封面大图 ----------
/**
 * 网易云等来源对纯音乐不给空歌词，而是塞一行占位词：「纯音乐，请欣赏」
 * 「此歌曲为没有填词的纯音乐，请您欣赏」…… AMLL 只认歌词行数，收到 >=1 行就当「有歌词」，
 * 歌词页满屏只剩这几个字，而不是封面大图。
 *
 * AMLL 自己的开关是 hideLyricViewAtom（react-full 导出，持久化在 localStorage）：
 *   true  → 歌词视图淡出，切成「大封面 + 歌名 / 歌手 + 进度条 + 控制按钮」（截图那样）
 *   false → 正常歌词视图
 * WS 推送空歌词（0 行）时 AMLL 会自己把它置 true；占位词不是空行，所以由这里识别成
 * 「没有歌词」并强制置 true。用户点「歌词」按钮想把它翻回来时也会被按回去——这首本来就没词可看。
 * 下一首有真歌词时不用我们恢复：AMLL 每次收到 setLyric 都会按行数重设这个开关。
 */
const TRAD_TO_SIMP = { 純: "纯", 樂: "乐", 請: "请", 賞: "赏", 詞: "词", 為: "为", 沒: "没", 這: "这", 該: "该", 暫: "暂", 無: "无" };
const INSTRUMENTAL_TEXT_RE = /^(?:(?:此|该|本|这)?(?:首)?(?:歌曲?)?(?:为|是)?)?(?:没有填词的)?纯音乐(?:[，,。.、\s:：\-—~～]*(?:请|请您|敬请)?欣赏)?[。.！!~～]*$/;
const INSTRUMENTAL_TEXT_RE2 = /^(?:暂无歌词|没有歌词|无歌词|此歌曲没有歌词|该歌曲没有歌词|纯音乐无歌词|纯音乐没有歌词|instrumental(?:\s+music)?)[\s。.！!~～]*$/i;

/** 一行歌词的纯文本（words 拼起来；兼容纯文本行） */
function lyricLineText(line) {
  if (!line) return "";
  if (Array.isArray(line.words) && line.words.length) {
    return line.words.map((w) => (w && w.word) || "").join("").trim();
  }
  return String(line.text || line.word || "").trim();
}

/** 这一行是不是「没歌词」：空白，或纯音乐占位词（简繁都认，括号 / 标点可带可不带） */
function isInstrumentalLineText(text) {
  let t = String(text || "").replace(/[純樂請賞詞為沒這該暫無]/g, (ch) => TRAD_TO_SIMP[ch] || ch).trim();
  t = t.replace(/^[（(【\[「『]+/, "").replace(/[）)】\]」』]+$/, "").trim();
  if (!t) return true;
  return INSTRUMENTAL_TEXT_RE.test(t) || INSTRUMENTAL_TEXT_RE2.test(t);
}

/**
 * 这组歌词算不算「没有歌词」：空数组，或者每一行都是空白 / 纯音乐占位词。
 * 只要夹了一行真歌词就返回 false（宁可照常显示，也不误藏）。
 * 非数组（老版 AMLL 没有 musicLyricLinesAtom）返回 false：什么都不动。
 */
function isInstrumentalLyric(lines) {
  if (!Array.isArray(lines)) return false;
  for (const line of lines) {
    if (!line) continue;
    if (!isInstrumentalLineText(lyricLineText(line))) return false;
  }
  return true;
}

function InstrumentalLyricGuard() {
  const c = useCfg();
  const musicId = useAtomSafe("musicIdAtom", "");
  const lines = useAtomSafe("musicLyricLinesAtom", null);
  const hide = useAtomSafe("hideLyricViewAtom", false);
  const hideAtom = A.hideLyricViewAtom;
  // atom 在不在是启动时定的，条件调用 useSetAtom 不会在渲染间跳分支
  const setHide = hideAtom && typeof Jotai.useSetAtom === "function" ? Jotai.useSetAtom(hideAtom) : null;
  const instrumental = !!musicId && c.instrumentalCover && !c.hidden && isInstrumentalLyric(lines);

  React.useEffect(() => {
    if (!instrumental || hide || !setHide) return;
    console.log(TAG, "没有歌词（纯音乐）：隐藏歌词视图，直接显示封面大图");
    setHide(true);
  }, [instrumental, hide, setHide]);

  return null;
}

// ---------- Spotify Canvas 全屏舞台 ----------
/**
 * Canvas 全屏舞台：每场只放一遍（不 loop），每场可连续重复 N 遍：
 *   1. 换歌时排时间点：
 *        · canvasEverySec = 0 → 按歌曲时长随机抽 1~canvasTimes 个点（12%~85%）
 *        · canvasEverySec > 0 → 首场在开头附近随机，之后每隔 N 秒一场，最多 canvasTimes 场
 *   2. 播到那个时间点 → 全屏铺出来；同时（可选）把大封面藏起来，只留歌名
 *   3. 播完一遍：还没到 canvasRepeats 遍就从 0 重播；到了 / 出错 / 超时 → 淡出并恢复
 *
 * 不做「一直循环」：Canvas 是短视频，整首歌循环播会晕，而且和 Apple 那版来回抢屏。
 * 拖动进度条跨过时间点也只放一次（plan.done 只能往前走）。
 * mode = apple 时 Spotify 全局不出现，这里自然没得放。
 */
function CanvasStage({ set }) {
  const c = useCfg();
  const musicId = useAtomSafe("musicIdAtom", "");
  const name = useAtomSafe("musicNameAtom", "");
  const artists = useAtomSafe("musicArtistsAtom", []);
  const cover = useAtomSafe("musicCoverAtom", "");
  const duration = useAtomSafe("musicDurationAtom", 0);
  const playing = useAtomSafe("musicPlayingAtom", false);
  const pos = useAtomSafe("musicPlayingPositionAtom", 0);
  const lyricOpen = useAtomSafe("isLyricPageOpenedAtom", true);

  const [phase, setPhase] = React.useState("idle"); // idle | in | out
  const planRef = React.useRef(null);
  const videoRef = React.useRef(null);
  const mode = normMode(c.mode);
  const canvasSrc = mode !== "apple" && set && set.spotify && set.spotify.src ? set.spotify.src : "";
  const artistText = Array.isArray(artists)
    ? artists.map((a) => (a && a.name) || "").filter(Boolean).join(" / ")
    : "";

  // ① 换歌 / 换 canvas / 改设置 → 重新排时间点
  React.useEffect(() => {
    planRef.current = null;
    setPhase("idle");
    if (!c.canvas || mode === "apple" || !musicId || !canvasSrc) return;
    if (c.canvasOnlyLyric && !lyricOpen) return;
    const dur = Number(duration) || 0;
    if (dur < 12000) return;                 // 太短的歌放过它，别一开口就抢屏
    const timesMax = clamp(Math.round(Number(c.canvasTimes) || 2), 1, 20);
    const everySec = clamp(Math.round(Number(c.canvasEverySec) || 0), 0, 600);
    const repeats = clamp(Math.round(Number(c.canvasRepeats) || 1), 1, 10);
    const lo = Math.max(3000, dur * 0.12);
    const hi = Math.max(lo + 4000, dur * 0.85);
    const at = [];
    if (everySec > 0) {
      // 固定间隔：首场落在开头附近（最多错开一个间隔），之后每 everySec 秒一场
      const step = Math.max(5, everySec) * 1000;
      const first = Math.round(lo + Math.random() * Math.min(step, Math.max(1000, hi - lo)));
      for (let t = first; t <= hi && at.length < timesMax; t += step) at.push(Math.round(t));
      if (!at.length) at.push(Math.round(Math.min(hi, first)));
    } else {
      // 整首随机：1 ~ timesMax 场（默认最多 2 场，和以前一样 1~2 次）
      const n = timesMax >= 2 ? 1 + Math.floor(Math.random() * timesMax) : 1;
      for (let i = 0; i < n; i++) at.push(Math.round(lo + Math.random() * Math.max(1000, hi - lo)));
      at.sort((a, b) => a - b);
      // 两场之间留点空：时间够就 15 秒，场次多到排不开就按可用跨度均分
      const gap = Math.max(4000, Math.min(15000, (hi - lo) / Math.max(1, n)));
      for (let i = 1; i < at.length; i++) {
        if (at[i] - at[i - 1] < gap) at[i] = Math.min(Math.round(hi), Math.round(at[i - 1] + gap));
      }
    }
    const uniq = Array.from(new Set(at)).filter((t) => t <= hi + 1).sort((a, b) => a - b);
    planRef.current = { id: musicId, at: uniq, done: 0 };
    console.log(TAG, `Canvas 计划：${musicId} @ ${uniq.map((x) => (x / 1000).toFixed(1) + "s").join(" / ")}`
      + `（每首最多 ${timesMax} 场 · ${everySec > 0 ? `每 ${everySec} 秒一场` : "整首随机"} · 每场 ${repeats} 遍）`);
  }, [musicId, canvasSrc, c.canvas, c.canvasTimes, c.canvasEverySec, c.canvasRepeats, c.canvasOnlyLyric, lyricOpen, duration, mode]);

  // ② 播放进度跨过时间点 → 开演
  React.useEffect(() => {
    if (!c.canvas || mode === "apple" || phase !== "idle" || !playing || !canvasSrc) return;
    const plan = planRef.current;
    if (!plan || plan.id !== musicId) return;
    const p = Number(pos) || 0;
    let fired = false;
    // 一次把跨过的点都吃掉：拖进度条到 90% 不该在关掉后立刻又弹一次
    while (plan.done < plan.at.length && p >= plan.at[plan.done]) {
      plan.done += 1;
      fired = true;
    }
    if (fired) setPhase("in");
  }, [pos, playing, phase, canvasSrc, musicId, c.canvas, mode]);

  // ③ 开演 → 连续播 repeats 遍；放完（或出错 / 超时）→ 淡出并恢复
  React.useEffect(() => {
    if (phase !== "in") return undefined;
    const v = videoRef.current;
    if (!v) return undefined;
    const repeats = clamp(Math.round(Number(c.canvasRepeats) || 1), 1, 10);
    v.muted = true;
    v.loop = false;
    try { v.currentTime = 0; } catch (e) { /* ignore */ }
    const p = v.play();
    if (p && typeof p.catch === "function") p.catch(() => {});

    let finished = false;
    let plays = 1;
    let guard = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (guard) clearTimeout(guard);
      setPhase("out");                         // 先淡出
      setTimeout(() => setPhase((cur) => (cur === "out" ? "idle" : cur)), 430);
    };
    // 单次上限：repeats=1 时就是 canvasMaxSec；要重复多遍时至少给够「时长 × 遍数」，
    // 否则默认 20 秒会把第 2、3 遍切在半路。
    const armGuard = () => {
      if (guard) clearTimeout(guard);
      if (finished) return;
      const maxMs = Math.max(4000, (Number(c.canvasMaxSec) || 20) * 1000);
      const clipMs = Number.isFinite(v.duration) && v.duration > 0 ? v.duration * 1000 : 0;
      const needMs = repeats > 1 && clipMs ? clipMs * repeats + 1200 : 0;
      guard = setTimeout(finish, Math.max(maxMs, needMs));
    };
    const onEnded = () => {
      if (finished) return;
      if (plays < repeats) {
        plays += 1;
        try { v.currentTime = 0; } catch (e) { /* ignore */ }
        const np = v.play();
        if (np && typeof np.catch === "function") np.catch(() => {});
        return;
      }
      finish();
    };
    v.addEventListener("ended", onEnded);
    v.addEventListener("error", finish);
    v.addEventListener("loadedmetadata", armGuard);
    armGuard();
    if (c.canvasHideCover) toggleCoverVideo(false);

    return () => {
      if (guard) clearTimeout(guard);
      v.removeEventListener("ended", onEnded);
      v.removeEventListener("error", finish);
      v.removeEventListener("loadedmetadata", armGuard);
      try { v.pause(); } catch (e) { /* ignore */ }
      // 恢复 Apple 动态封面（只对还被标记为藏着的那个动手）
      toggleCoverVideo(true);
    };
  }, [phase, c.canvasRepeats, c.canvasMaxSec, c.canvasHideCover]);

  // ④ 全局暂停 / 继续时，canvas 跟着走
  React.useEffect(() => {
    const v = videoRef.current;
    if (!v || phase === "idle") return;
    if (playing) {
      const p = v.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } else {
      try { v.pause(); } catch (e) { /* ignore */ }
    }
  }, [playing, phase]);

  if (phase === "idle") return null;
  const fade = phase === "out";

  return h("div", {
    style: {
      position: "fixed",
      inset: 0,
      zIndex: 2147483002,
      background: "#050506",
      opacity: fade ? 0 : 1,
      transition: "opacity .42s ease",
      overflow: "hidden",
      // 不挡鼠标：Canvas 只是「舞台背景」，播放器该怎么点还怎么点
      pointerEvents: "none",
    },
  }, [
    // 兜底背景：用 Apple 封面做一层模糊底（竖屏 Canvas 两边不会空着）
    cover ? h("img", {
      key: "bg",
      src: cover,
      alt: "",
      draggable: false,
      style: {
        position: "absolute",
        inset: "-4%",
        width: "108%",
        height: "108%",
        objectFit: "cover",
        filter: "blur(58px) saturate(1.12) brightness(.38)",
        transform: "scale(1.04)",
      },
    }) : null,
    h("div", {
      key: "dim",
      style: {
        position: "absolute",
        inset: 0,
        background: "radial-gradient(120% 90% at 50% 42%, rgba(0,0,0,.12), rgba(0,0,0,.74))",
      },
    }),
    h("video", {
      key: "v",
      ref: videoRef,
      src: canvasSrc,
      muted: true,
      autoPlay: true,
      playsInline: true,
      preload: "auto",
      style: {
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        objectFit: "contain",
        display: "block",
      },
    }),
    // 只保留标题：Canvas 播放时大封面被藏起来，屏幕角落只有歌名 / 歌手
    h("div", {
      key: "title",
      style: {
        position: "absolute",
        left: "max(28px, 6vw)",
        bottom: "max(28px, 8vh)",
        maxWidth: "72%",
        color: "#fff",
        textShadow: "0 2px 24px rgba(0,0,0,.8)",
      },
    }, [
      name ? h("div", {
        key: "n",
        style: { fontSize: "clamp(20px, 3vw, 40px)", fontWeight: 700, letterSpacing: ".3px", lineHeight: 1.15 },
      }, name) : null,
      artistText ? h("div", {
        key: "a",
        style: { marginTop: 8, fontSize: "clamp(12px, 1.25vw, 17px)", opacity: 0.78 },
      }, artistText) : null,
      h("div", {
        key: "tag",
        style: { marginTop: 10, fontSize: 11, letterSpacing: 2, opacity: 0.45 },
      }, "SPOTIFY CANVAS"),
    ]),
  ]);
}

// ---------- 没封面时的提示条 ----------
/**
 * 为什么要有：动态封面是「锦上添花」，可用户不知道这首歌本来就没有，
 * 只会觉得「插件坏了」。所以给一句人话 + 一个「拉取」按钮，点完就不用管了。
 *
 * ✕ 只对「这一首」生效，且只记在内存里 —— 下次启动还提示，别让人以为永久坏了。
 */
const dismissedHints = new Set();

function CoverHint({ set, refresh }) {
  const c = useCfg();
  const musicId = useAtomSafe("musicIdAtom", "");
  const name = useAtomSafe("musicNameAtom", "");
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState("");
  const [, bump] = React.useReducer((n) => n + 1, 0);

  // 换歌 → 清掉上一首留下的「抓取中 / 没抓到」
  React.useEffect(() => { setBusy(false); setMsg(""); }, [musicId]);

  if (!c.hintNoCover || c.hidden || !musicId) return null;
  if (!set || !set.none) return null;
  if (dismissedHints.has(String(musicId))) return null;

  const canFetch = set.canFetch !== false;
  const reason = set.reason || "这首歌没有动态封面";

  async function pull() {
    if (busy) return;
    setBusy(true);
    setMsg("抓取中…（搜歌 + 下载 + 转码，5~30 秒）");
    const r = await postJson(`${baseUrl(c.base)}/api/cover-fetch`, { id: musicId }, 180000);
    setBusy(false);
    if (r && r.ok) {
      dismissedHints.delete(String(musicId));
      setMsg(r.skipped ? "已经有封面，正在装载…" : "抓到了，正在装载…");
      refresh();                       // 重新探一次，镜像就绪后视频立刻换上
    } else {
      setMsg((r && r.error) || "没抓到（下载器没回话）");
    }
  }

  const smallBtn = (label, onClick, opts) => h("button", {
    onClick,
    disabled: busy || (opts && opts.disabled),
    title: (opts && opts.title) || label,
    style: {
      padding: "4px 9px", borderRadius: 7,
      border: "1px solid rgba(255,255,255,.22)",
      background: (opts && opts.primary) ? "rgba(224,36,94,.92)" : "rgba(255,255,255,.10)",
      color: "#fff", fontSize: 11, lineHeight: 1.5,
      cursor: busy ? "default" : "pointer",
      opacity: (opts && opts.disabled) ? 0.45 : 1,
      whiteSpace: "nowrap",
    },
  }, label);

  return h("div", {
    style: {
      position: "fixed",
      left: 18,
      bottom: 92,
      zIndex: 2147483001,
      maxWidth: 320,
      padding: "9px 11px",
      borderRadius: 12,
      background: "rgba(14,14,16,.82)",
      backdropFilter: "blur(14px)",
      boxShadow: "0 14px 34px rgba(0,0,0,.42), 0 0 0 1px rgba(255,255,255,.10) inset",
      color: "#fff",
      fontSize: 12,
      lineHeight: 1.55,
      pointerEvents: "auto",
    },
  }, [
    h("div", {
      key: "t",
      style: { display: "flex", alignItems: "center", gap: 7, marginBottom: 4 },
    }, [
      h("span", { key: "d", style: { fontSize: 13, opacity: 0.7 } }, "◎"),
      h("span", { key: "n", style: { fontWeight: 700, maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
        name ? `${name} 没有动态封面` : "这首歌没有动态封面"),
    ]),
    h("div", {
      key: "r",
      style: { fontSize: 11, opacity: 0.62, marginBottom: 7, wordBreak: "break-word" },
    }, busy ? msg : (msg || reason)),
    h("div", { key: "b", style: { display: "flex", gap: 6, alignItems: "center" } }, [
      smallBtn(busy ? "拉取中…" : "拉取动态封面", pull, {
        primary: true,
        disabled: !canFetch || busy,
        title: canFetch ? "让下载器去 Spotify / Apple 找一次" : "下载器还没有可用凭证",
      }),
      smallBtn("再查一次", () => { setMsg(""); refresh(); }, { title: "手动查一次盘上有没有（比如刚用 /cover 抓过）" }),
      smallBtn("✕", () => { dismissedHints.add(String(musicId)); bump(); }, { title: "这首别再提示了" }),
    ]),
  ]);
}

// ---------- 浮窗（可选，默认关） ----------
const btnStyle = {
  width: 22, height: 22, border: "none", borderRadius: 11,
  background: "rgba(0,0,0,.5)", color: "#fff", cursor: "pointer",
  fontSize: 12, lineHeight: "22px", padding: 0, backdropFilter: "blur(6px)",
};

function DynamicCover({ set }) {
  const c = useCfg();
  const cover = pickCover(set, c.mode);
  const src = cover ? cover.src : "";
  const stamp = cover ? cover.stamp : 0;
  const musicId = useAtomSafe("musicIdAtom", "");
  const musicName = useAtomSafe("musicNameAtom", "");
  const musicCover = useAtomSafe("musicCoverAtom", "");
  const lyricOpen = useAtomSafe("isLyricPageOpenedAtom", false);

  const [phase, setPhase] = React.useState("idle"); // idle | ok | fail
  const [nonce, setNonce] = React.useState(0);
  const [hover, setHover] = React.useState(false);
  const dragRef = React.useRef(null);

  // 换歌 / 换版本 → 重新加载，别把上一首的 fail 状态带过来
  React.useEffect(() => {
    setPhase("idle");
    setNonce((n) => n + 1);
  }, [src, stamp]);

  const visible = c.float && !c.hidden && !!musicId && (!c.onlyLyric || lyricOpen);

  // 位置：没拖过就贴在右下角（避开播放条）
  const style = {
    position: "fixed",
    zIndex: 2147483000,
    width: c.size,
    height: c.size,
    borderRadius: c.radius,
    overflow: "hidden",
    opacity: c.opacity,
    boxShadow: "0 18px 46px rgba(0,0,0,.46), 0 0 0 1px rgba(255,255,255,.12) inset",
    background: "rgba(12,12,14,.9)",
    cursor: dragRef.current ? "grabbing" : "grab",
    touchAction: "none",
    userSelect: "none",
    transition: "opacity .2s, width .12s, height .12s",
    display: visible ? "block" : "none",
  };
  if (c.x >= 0 && c.y >= 0) {
    style.left = c.x;
    style.top = c.y;
  } else {
    style.right = 24;
    style.bottom = 96;
  }

  function onPointerDown(e) {
    if (e.button !== 0) return;
    if (e.target && e.target.dataset && e.target.dataset.ctrl) return;
    const rect = e.currentTarget.getBoundingClientRect();
    dragRef.current = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    setHover(true);
  }

  function onPointerMove(e) {
    const d = dragRef.current;
    if (!d) return;
    const x = clamp(e.clientX - d.dx, 4, window.innerWidth - c.size - 4);
    const y = clamp(e.clientY - d.dy, 4, window.innerHeight - c.size - 4);
    setCfg({ x, y }, false); // 拖动时别疯狂写 localStorage
  }

  function onPointerUp() {
    if (!dragRef.current) return;
    dragRef.current = null;
    setCfg({ x: cfg.x, y: cfg.y }, true); // 松手才落盘
  }

  function onWheel(e) {
    // 滚轮改大小。Ctrl 才生效太反直觉了，直接改，夹在 96~480
    const next = clamp(c.size + (e.deltaY < 0 ? 16 : -16), 96, 480);
    if (next === c.size) return;
    e.preventDefault();
    const x = c.x >= 0 ? clamp(c.x, 4, window.innerWidth - next - 4) : -1;
    const y = c.y >= 0 ? clamp(c.y, 4, window.innerHeight - next - 4) : -1;
    setCfg({ size: next, x, y });
  }

  const media = [];
  if (visible) {
    if (src && phase !== "fail") {
      media.push(h("video", {
        key: `v-${musicId}-${stamp}-${nonce}`,
        src,
        "data-kind": cover && cover.path ? "file" : "http",
        autoPlay: true,
        loop: true,
        muted: true,
        playsInline: true,
        preload: "auto",
        onLoadedData: () => setPhase("ok"),
        onError: () => setPhase("fail"),
        ref: (el) => { if (el) el.muted = true; }, // React 的 muted 属性偶尔不生效，手动补一刀
        style: {
          width: "100%", height: "100%", objectFit: "cover", display: "block",
          opacity: phase === "ok" ? 1 : 0, transition: "opacity .25s",
        },
      }));
    }
    if (phase === "fail" && c.fallback && musicCover) {
      media.push(h("img", {
        key: `i-${musicId}`,
        src: musicCover,
        alt: "",
        draggable: false,
        style: { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", opacity: 0.9 },
      }));
    }
    // 根本没有视频（这首没封面）：直接铺静态图，别一直转圈让人以为在加载
    if (!src && c.fallback && musicCover) {
      media.push(h("img", {
        key: `i0-${musicId}`,
        src: musicCover,
        alt: "",
        draggable: false,
        style: { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", opacity: 0.92 },
      }));
    }
    // 还在加载：给个转圈，省得黑着让人以为坏了
    if (phase === "idle" && src) {
      media.push(h("div", {
        key: "spin",
        style: {
          position: "absolute", inset: 0, display: "grid", placeItems: "center",
          color: "rgba(255,255,255,.55)", fontSize: 12, letterSpacing: 1,
        },
      }, "…"));
    }
  }

  const controls = hover ? h("div", {
    style: {
      position: "absolute", top: 6, right: 6, display: "flex", gap: 4,
      zIndex: 3,
    },
  }, [
    h("button", {
      key: "retry",
      "data-ctrl": "1",
      title: "重新加载",
      onClick: () => { setPhase("idle"); setNonce((n) => n + 1); },
      style: btnStyle,
    }, "⟳"),
    h("button", {
      key: "close",
      "data-ctrl": "1",
      title: "关掉（可在 设置 → 动态封面 里重新打开）",
      onClick: () => setCfg({ hidden: true }),
      style: btnStyle,
    }, "✕"),
  ]) : null;

  const caption = hover && musicName ? h("div", {
    style: {
      position: "absolute", left: 0, right: 0, bottom: 0, padding: "18px 10px 8px",
      background: "linear-gradient(transparent, rgba(0,0,0,.72))",
      color: "#fff", fontSize: 11, lineHeight: 1.3,
      whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
      pointerEvents: "none",
    },
  }, musicName) : null;

  if (!visible) return null;

  return h("div", {
    style,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: onPointerUp,
    onWheel,
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => { if (!dragRef.current) setHover(false); },
    onDoubleClick: () => setCfg({ x: -1, y: -1 }),
    title: "拖动移动 · 滚轮缩放 · 双击回到右下角",
  }, [].concat(media, [controls, caption]));
}

// ---------- 设置页 ----------
function SettingsPage() {
  const c = useCfg();
  const [testMsg, setTestMsg] = React.useState("");
  const [testing, setTesting] = React.useState(false);
  // 手动拉取：设置页也能动手，不用特地回播放页找那条提示
  const curId = useAtomSafe("musicIdAtom", "");
  const curName = useAtomSafe("musicNameAtom", "");
  const [pullMsg, setPullMsg] = React.useState("");
  const [pulling, setPulling] = React.useState(false);

  async function pullCurrent() {
    if (pulling) return;
    if (!curId) { setPullMsg("现在没有在播放的歌：先在播放器里点一首"); return; }
    setPulling(true);
    setPullMsg("抓取中…（搜歌 + 下载 + 转码，5~30 秒）");
    const r = await postJson(`${baseUrl(c.base)}/api/cover-fetch`, { id: curId }, 180000);
    setPulling(false);
    if (r && r.ok) {
      setPullMsg(r.skipped
        ? "这首本来就有封面，插件会直接放"
        : `抓到了（${r.provider || "?"} · ${Math.round((r.bytes || 0) / 1024)}KB · ${Number(r.duration || 0).toFixed(1)}s），回播放页看封面`);
    } else {
      setPullMsg(`没抓到：${(r && r.error) || "下载器没回话"}`);
    }
  }

  async function testConn() {
    setTesting(true);
    setTestMsg("测试中…");
    const url = `${baseUrl(c.base)}/api/health`;
    const notes = [];
    let ok = false;
    try {
      // 顺序和 fetchJson 一致：普通 fetch 先来。
      // ctx.http 有 URL 作用域限制，请求 127.0.0.1 会直接抛 "url not allowed on the configured scope"。
      // 以前这里只走 ctx.http，于是服务明明在跑、测试却显示「连不上」——就是那个误报。
      if (typeof fetch === "function") {
        try {
          const res = await fetch(url, { cache: "no-store" });
          setTestMsg(res.ok ? `通了（HTTP ${res.status}）` : `能连上，但返回 HTTP ${res.status}`);
          ok = true;
        } catch (e) { notes.push(`fetch: ${e && e.message ? e.message : e}`); }
      }
      if (!ok && ctx.http && typeof ctx.http.fetch === "function") {
        try {
          const r = await ctx.http.fetch(url);
          setTestMsg(r.ok ? `通了（HTTP ${r.status}）` : `能连上，但返回 HTTP ${r.status}`);
          ok = true;
        } catch (e) { notes.push(`Tauri http: ${e && e.message ? e.message : e}`); }
      }
      if (!ok) {
        // 当前地址不通时顺手找一下真正的端口，找到了就直接改好，用户再点一次就行
        const found = await discoverBase(c.base);
        if (found && found !== baseUrl(c.base)) {
          setCfg({ base: found }, true);
          setTestMsg(`原地址不通；已自动找到下载器：${found}（再点一次测试确认）`);
        } else {
          setTestMsg(`连不上：${notes.join(" / ") || "服务没起或端口不对"}`);
        }
      }
    } finally {
      setTesting(false);
    }
  }

  const row = (label, tip, control) => h("div", { style: { marginBottom: 16 } }, [
    h("div", { key: "l", style: { fontSize: 13, fontWeight: 600, marginBottom: 6, color: "var(--gray-12)" } }, [
      label,
      tip ? h("span", { key: "t", style: { fontWeight: 400, marginLeft: 8, fontSize: 12, color: "var(--gray-9)" } }, tip) : null,
    ]),
    h("div", { key: "c" }, control),
  ]);

  const inputStyle = {
    width: "100%", maxWidth: 420, padding: "7px 10px", borderRadius: 8,
    border: "1px solid var(--gray-a6)", background: "var(--color-panel-solid)",
    color: "var(--gray-12)", fontSize: 13, outline: "none",
  };

  const check = (label, key, tip) => h("label", {
    style: { display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 13, marginBottom: 10 },
  }, [
    h("input", {
      key: "i", type: "checkbox", checked: !!c[key],
      onChange: (e) => setCfg({ [key]: e.target.checked }),
    }),
    h("span", { key: "s" }, label),
    tip ? h("span", { key: "t", style: { fontSize: 12, color: "var(--gray-9)" } }, tip) : null,
  ]);

  const slider = (label, key, min, max, step, fmt) => row(label,
    typeof fmt === "function" ? fmt(c[key]) : `${c[key]}${fmt || ""}`, h("input", {
    type: "range", min, max, step, value: c[key],
    style: { width: "100%", maxWidth: 420 },
    onChange: (e) => setCfg({ [key]: Number(e.target.value) }, false),
    onMouseUp: () => setCfg({ [key]: cfg[key] }),
    onTouchEnd: () => setCfg({ [key]: cfg[key] }),
  }));

  const divider = (title) => h("div", {
    key: `d-${title}`,
    style: {
      margin: "26px 0 14px", paddingTop: 14, borderTop: "1px solid var(--gray-a5)",
      fontSize: 13, fontWeight: 700, color: "var(--gray-12)", letterSpacing: ".3px",
    },
  }, title);

  return h("div", { style: { padding: "4px 4px 40px", maxWidth: 720 } }, [
    h("h2", { key: "h", style: { fontSize: 18, margin: "0 0 6px", color: "var(--gray-12)" } }, "动态封面"),
    h("p", { key: "p", style: { margin: "0 0 20px", fontSize: 13, lineHeight: 1.6, color: "var(--gray-10)" } },
      "AMLL 的 ws 协议只有 setCover（图片），视频传不过去。这个插件绕开协议，"
      + "直接向网易云下载器要 mp4：可按版本用 Apple Music（1:1）和 / 或 Spotify Canvas（竖屏）。"
      + "id 取自当前播放的 musicId，切歌自动跟着换。下面的版本 / Canvas 设置与下载器 "
      + "/cover amll 命令是同一份（每 4 秒同步一次）。"),

    check("替换播放器里的封面（动态封面）", "replaceCover", "主功能；关掉就退回原来的静态图"),
    check("纯音乐 / 没有歌词时不显示歌词，直接显示封面大图", "instrumentalCover", "「纯音乐，请欣赏」这类占位词也算没有歌词：歌词视图换成大封面 + 歌名 + 进度条"),
    check("另外浮一个小窗", "float", "默认关。开了可拖动、滚轮缩放、双击归位"),
    check("没有动态封面时提示一句", "hintNoCover", "角落出一条小提示，带「拉取」按钮；✕ 只对当前这首生效"),
    check("整个关掉插件", "hidden", "这个页面还能重新打开"),

    row("下载器地址", "改了 appPort 不用手填：启动时会探测，测试不通也会自动找", [
      h("div", { key: "r", style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" } }, [
        h("input", {
          key: "i", type: "text", value: c.base, style: inputStyle,
          placeholder: "http://127.0.0.1:8088",
          onChange: (e) => setCfg({ base: e.target.value }, false),
          onBlur: () => setCfg({ base: cfg.base }),
        }),
        h("button", {
          key: "b", onClick: testConn, disabled: testing,
          style: {
            padding: "7px 12px", borderRadius: 8, border: "1px solid var(--gray-a6)",
            background: "var(--gray-a3)", color: "var(--gray-12)", fontSize: 13, cursor: "pointer",
          },
        }, testing ? "测试中…" : "测试连接"),
      ]),
      testMsg ? h("div", { key: "m", style: { marginTop: 6, fontSize: 12, color: "var(--gray-10)" } }, testMsg) : null,
    ]),

    divider("手动拉取"),
    row("为当前播放的歌曲拉取", curName ? `正在放：${curName}` : "还没有在播放的歌", [
      h("div", { key: "r", style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" } }, [
        h("button", {
          key: "b", onClick: pullCurrent, disabled: pulling,
          style: {
            padding: "7px 12px", borderRadius: 8, border: "1px solid var(--gray-a6)",
            background: "var(--gray-a3)", color: "var(--gray-12)", fontSize: 13,
            cursor: pulling ? "default" : "pointer", opacity: pulling ? 0.6 : 1,
          },
        }, pulling ? "抓取中…" : "拉取动态封面"),
        h("span", { key: "t", style: { fontSize: 12, color: "var(--gray-9)" } },
          "下载器会自己补歌名/歌手再去搜；没有凭证时先去下载器登录 Spotify 或抓 Apple token"),
      ]),
      pullMsg ? h("div", { key: "m", style: { marginTop: 6, fontSize: 12, color: "var(--gray-10)" } }, pullMsg) : null,
    ]),

    divider("AMLL 显示版本"),
    row("用哪版动态封面", "下载器 /cover amll mode 改的也是这一项（每 4 秒同步）", h("select", {
      value: normMode(c.mode),
      onChange: (e) => setCfg({ mode: e.target.value }),
      style: { ...inputStyle, maxWidth: 360, cursor: "pointer" },
    }, [
      h("option", { key: "both", value: "both" }, "both · 混搭（Apple 大封面 + Spotify 全屏）"),
      h("option", { key: "apple", value: "apple" }, "仅 Apple（Spotify 不出现）"),
      h("option", { key: "spotify", value: "spotify" }, "仅 Spotify（视频直接当大封面）"),
    ])),

    divider("Spotify Canvas 全屏"),
    check("播放 Canvas", "canvas", "有 canvas 的歌，播放中全屏出现；出现频率和重复次数见下面"),
    slider("每首最多几场（出现频率）", "canvasTimes", 1, 20, 1, " 场"),
    slider("每隔几秒一场", "canvasEverySec", 0, 600, 5, (v) => v > 0 ? `每 ${v} 秒一场` : "整首随机"),
    slider("每场重复播放", "canvasRepeats", 1, 10, 1, " 遍"),
    slider("单次上限", "canvasMaxSec", 4, 180, 1, " 秒"),
    check("Canvas 播放时藏起动态封面", "canvasHideCover", "只留歌名；播完自动恢复大封面"),
    check("只在歌词页放 Canvas", "canvasOnlyLyric", "默认关：主界面也可以偶尔铺一次"),
    h("div", {
      key: "canvas-tip",
      style: { margin: "-4px 0 6px", fontSize: 12, lineHeight: 1.65, color: "var(--gray-9)" },
    }, "同一套也支持命令行：/cover amll canvas on|off · every N（0=随机）· times N · repeats N · max N · reset"),

    divider("浮窗"),
    slider("大小", "size", 96, 480, 8, " px"),
    slider("圆角", "radius", 0, 64, 2, " px"),
    slider("不透明度", "opacity", 0.2, 1, 0.05, ""),

    check("浮窗只在歌词页显示", "onlyLyric", "不开就一直在右下角待着"),
    check("浮窗没视频时显示静态封面", "fallback", "退一步，总比空着好"),

    row("浮窗位置", "拖歪了可以一键归位", h("button", {
      onClick: () => setCfg({ x: -1, y: -1 }),
      style: {
        padding: "7px 12px", borderRadius: 8, border: "1px solid var(--gray-a6)",
        background: "var(--gray-a3)", color: "var(--gray-12)", fontSize: 13, cursor: "pointer",
      },
    }, "回到右下角")),

    h("div", {
      key: "foot",
      style: { marginTop: 24, paddingTop: 16, borderTop: "1px solid var(--gray-a4)", fontSize: 12, lineHeight: 1.7, color: "var(--gray-9)" },
    }, [
      h("div", { key: "1" }, "· 两版一次拿：GET /api/cover-local-versions?id=<musicId>（没有封面时回 none + 原因，插件据此停掉轮询）"),
      h("div", { key: "2" }, "· 手动拉取：POST /api/cover-fetch {id}（下载器补歌名/歌手后去搜，5~30 秒）"),
      h("div", { key: "3" }, "· 本地文件：%APPDATA% 下镜像的 <sha1>.apple.mp4 / .spotify.mp4；兜底走 /api/cover-video 流"),
      h("div", { key: "4" }, "· 大封面是 div[class*=\"coverInner\"] 里塞的 <video>；Canvas 是整页 fixed 覆盖层，播完自动收"),
      h("div", { key: "5" }, "· 显示版本（both / 仅 Apple / 仅 Spotify）与 Canvas 频率/重复次数：本页改动与下载器 GET/POST /api/cover-amll 双向同步（4 秒）"),
      h("div", { key: "6" }, "· 命令行同一份：/cover amll mode apple|spotify|both · canvas on|off · every N · times N · repeats N · max N · reset"),
      h("div", { key: "7" }, "· 大封面/浮窗用哪版由「AMLL 显示版本」决定；/cover pick apple|spotify 只切磁盘主文件与镜像副本"),
      h("div", { key: "8" }, "· 插件文件：%APPDATA%\\net.stevexmh.amllplayer\\extensions\\amll-dynamic-cover.js"),
    ]),
  ]);
}

// ---------- 注册 ----------
function Root() {
  // 只在这里探一次两版视频，几个组件共用 —— 独立的轮询会把同一个请求发多遍
  const { set, refresh } = useCoverSet();
  const c = useCfg();
  // 每 4 秒向下载器同步 AMLL 设置（/cover amll … 改完最迟约 4 秒传到播放器；
  // 单独一条 /api/cover-amll，不依赖封面轮询 —— 没封面的歌停掉轮询时设置也照样能改）
  React.useEffect(() => {
    let stopped = false;
    let timer = null;
    const base = baseUrl(c.base);
    const tick = () => {
      if (stopped) return;
      const go = async () => {
        if (Date.now() < remoteSkipUntil) return;   // 刚在设置页改过，等 POST 落盘
        try {
          const r = await fetchJson(`${base}/api/cover-amll`, 2500);
          if (!stopped && r && r.ok && r.settings) applyRemoteSettings(r.settings);
        } catch (e) { /* 下载器没起 / 老版本：沿用本地设置 */ }
      };
      go().then(() => { if (!stopped) timer = setTimeout(tick, 4000); });
    };
    tick();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, [c.base]);
  return h(React.Fragment, null,
    h(InstrumentalLyricGuard),
    h(CoverReplacer, { set }),
    h(CanvasStage, { set }),
    h(DynamicCover, { set }),
    h(CoverHint, { set, refresh }));
}

try {
  ctx.registerComponent("context", Root);
  ctx.registerComponent("settings", SettingsPage);
  console.log(TAG, "已加载，接口版本", ctx.extensionApiNumber);
} catch (e) {
  console.error(TAG, "注册组件失败", e);
}

ctx.addEventListener("extension-load", () => {
  console.log(TAG, "extension-load", cfg);
});

ctx.addEventListener("extension-unload", () => {
  console.log(TAG, "extension-unload");
});
