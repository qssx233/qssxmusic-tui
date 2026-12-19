'use strict';
/**
 * 定时任务调度器（lib/scheduler.js）
 *
 * 一个每分钟醒一次的小调度器（定时器 unref，不阻止进程退出；状态持久化到 data/scheduler-state.json）：
 *   1. subs  订阅追更：按 config.subscriptions.intervalMin 检查收藏歌单 / 关注歌手的新曲目并自动下载
 *   2. cache 缓存清理：按 config.scheduler.cacheCleanMin 淘汰 data/cache/audio 超额部分，
 *            并清理 data/browser-profile 里过期的 Chromium 缓存与日志垃圾
 *   3. check 定时自检：按 config.scheduler.autoCheckMin 对音乐库跑一遍 song-sync（默认只体检不改）
 *
 * 每个任务同一时间只跑一份；上次运行时间与结果写盘，重启后不会重复触发。
 * 手动触发：ops scheduler.run（task = subs / cache / check / all）。
 */
const fs = require('fs');
const path = require('path');

const TASKS = ['subs', 'cache', 'check'];
const JUNK_FILE_RE = /^(SingletonLock|SingletonCookie|SingletonSocket|LOCK|LOG|LOG\.old|chrome_debug\.log|.*\.tmp|.*\.log)$/i;
const CACHE_SEG_RE = /^(Cache|Code Cache|GPUCache|ShaderCache|GrShaderCache|DawnCache|DawnGraphiteCache|DawnWebGPUCache|Crashpad)$/i;

function create(deps = {}) {
  const { config, logger, netease, manager, audioCache, store } = deps;
  const subscriptions = deps.subscriptions || require('./subscriptions');
  const songSync = deps.songSync || require('./song-sync');
  const log = (logger || console).child ? (logger || console).child('sched') : (logger || console);
  const dataDir = () => path.join(config.ROOT, 'data');
  const stateFile = () => path.join(dataDir(), 'scheduler-state.json');

  let timer = null;
  const running = { subs: null, cache: null, check: null };
  let state = null;

  function loadState() {
    if (state) return state;
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8')) || {};
      state = raw && typeof raw === 'object' ? raw : {};
    } catch (e) { state = {}; }
    for (const k of TASKS) if (!state[`last${k[0].toUpperCase()}${k.slice(1)}At`]) state[`last${k[0].toUpperCase()}${k.slice(1)}At`] = 0;
    return state;
  }

  function persist() {
    try {
      const d = dataDir();
      if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
      const tmp = `${stateFile()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, stateFile());
    } catch (e) { log.debug(`调度状态写入失败：${e.message || e}`); }
  }

  function settings() {
    const c = config.load();
    const s = c.scheduler || {};
    const sub = c.subscriptions || {};
    const num = (v, def, min) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return def;
      return Math.max(min, Math.round(n));
    };
    return {
      enabled: s.enabled !== false,
      tickSec: num(s.tickSec, 60, 15),
      subsEnabled: sub.enabled !== false,
      subsMs: sub.enabled === false ? 0 : num(sub.intervalMin, 360, 15) * 60000,
      cacheMs: s.cacheCleanMin === 0 ? 0 : num(s.cacheCleanMin, 180, 15) * 60000,
      checkMs: s.autoCheckMin === 0 ? 0 : num(s.autoCheckMin, 720, 30) * 60000,
      profileJunkDays: num(s.profileJunkDays, 7, 0),
      checkTimeoutMs: num(s.checkTimeoutMin, 15, 1) * 60000,
    };
  }

  const atKey = (task) => `last${task[0].toUpperCase()}${task.slice(1)}At`;
  const resKey = (task) => `last${task[0].toUpperCase()}${task.slice(1)}Result`;

  // ---------- 缓存 / 浏览器 profile 清理 ----------
  function cleanProfileJunk(days) {
    const root = path.join(dataDir(), 'browser-profile');
    const out = { dir: root, removed: 0, freed: 0, scanned: 0, exists: fs.existsSync(root) };
    if (!out.exists) return out;
    const cutoff = Date.now() - days * 86400000;
    const walk = (dir, depth) => {
      if (depth > 8) return;
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const ent of ents) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) { walk(full, depth + 1); continue; }
        out.scanned++;
        const rel = path.relative(root, full).replace(/\\/g, '/');
        const parts = rel.split('/');
        const inCacheDir = parts.some((seg) => CACHE_SEG_RE.test(seg));
        const junkName = JUNK_FILE_RE.test(ent.name);
        if (!junkName && !inCacheDir) continue;
        let st;
        try { st = fs.statSync(full); } catch (e) { continue; }
        if (st.mtimeMs > cutoff) continue;
        try {
          fs.unlinkSync(full);
          out.removed++;
          out.freed += st.size;
        } catch (e) { /* 正在被浏览器占用就跳过 */ }
      }
    };
    walk(root, 0);
    return out;
  }

  async function runSubs() {
    const items = subscriptions.list();
    if (!items.length) return { skipped: true, reason: '还没有订阅' };
    const r = await subscriptions.check({ netease, manager });
    return {
      checked: r.checked, newTotal: r.newTotal,
      results: (r.results || []).map((x) => ({ key: x.key, name: x.name, newCount: x.newCount, taskId: x.taskId || '', error: x.error || '' })),
    };
  }

  async function runCache() {
    const st = settings();
    let prune = null;
    try {
      prune = audioCache && typeof audioCache.prune === 'function' ? audioCache.prune() : { skipped: true };
    } catch (e) { prune = { error: e.message || String(e) }; }
    let profile = null;
    try { profile = cleanProfileJunk(st.profileJunkDays); } catch (e) { profile = { error: e.message || String(e) }; }
    return {
      audioCache: prune ? { removed: prune.removed || 0, freed: prune.freed || 0, songs: prune.songs || 0, maxMB: prune.maxMB || Math.round((prune.maxBytes || 0) / 1048576) } : null,
      profileJunk: profile ? { removed: profile.removed || 0, freed: profile.freed || 0, scanned: profile.scanned || 0 } : null,
    };
  }

  async function runCheck() {
    const st = settings();
    const files = store.list()
      .filter((it) => it && it.rel && store.fileExists(it.rel))
      .map((it) => store.absOf(it.rel))
      .filter(Boolean);
    if (!files.length) return { skipped: true, reason: '音乐库为空' };
    const c = config.load();
    const ss = c.songSync || {};
    const r = await songSync.run(files, {
      root: path.resolve(c.downloadDir),
      apply: !!ss.apply,
      offline: !!ss.offline,
      timeoutMs: st.checkTimeoutMs,
    });
    return {
      total: r.total, done: r.done, counts: r.counts || {}, tagFixed: r.tagFixed || 0, lrcFixed: r.lrcFixed || 0,
      error: r.error || '',
    };
  }

  const RUNNERS = { subs: runSubs, cache: runCache, check: runCheck };

  /** 运行一个任务（同名任务并发调用会复用同一个 Promise）；永不抛错，失败写进结果 */
  function runTask(task) {
    if (!RUNNERS[task]) return Promise.resolve({ ok: false, error: `未知任务：${task}` });
    if (running[task]) return running[task];
    loadState();
    const t0 = Date.now();
    log.info(`定时任务开始：${task}`);
    running[task] = (async () => {
      let result;
      let error = '';
      try {
        result = await RUNNERS[task]();
      } catch (e) {
        error = e.message || String(e);
        result = { error };
      }
      const ms = Date.now() - t0;
      state[atKey(task)] = Date.now();
      state[resKey(task)] = { at: Date.now(), ms, ...(result || {}) };
      persist();
      log[error ? 'warn' : 'info'](`定时任务结束：${task}（${ms}ms）${error ? `失败：${error}` : ''}`);
      return { ok: !error, task, ms, ...(result || {}), ...(error ? { error } : {}) };
    })().finally(() => { running[task] = null; });
    return running[task];
  }

  function tick() {
    const st = settings();
    if (!st.enabled) return null;
    const now = Date.now();
    const fired = [];
    if (st.subsMs && now - (state[atKey('subs')] || 0) >= st.subsMs && subscriptions.list().length) {
      fired.push('subs');
      runTask('subs');
    }
    if (st.cacheMs && now - (state[atKey('cache')] || 0) >= st.cacheMs) {
      fired.push('cache');
      runTask('cache');
    }
    if (st.checkMs && now - (state[atKey('check')] || 0) >= st.checkMs) {
      fired.push('check');
      runTask('check');
    }
    return fired;
  }

  /** 启动定时器（幂等）；首次启动把各任务的上次时间记为现在，间隔到了才第一次跑 */
  function start() {
    loadState();
    const st = settings();
    if (!st.enabled || timer) return false;
    let dirty = false;
    const now = Date.now();
    for (const k of TASKS) if (!state[atKey(k)]) { state[atKey(k)] = now; dirty = true; }
    if (dirty) persist();
    timer = setInterval(tick, st.tickSec * 1000);
    if (timer.unref) timer.unref();
    log.info(`定时调度已启动：订阅追更 ${st.subsEnabled ? `${Math.round(st.subsMs / 60000)} 分钟` : '关闭'} · 缓存清理 ${st.cacheMs ? `${Math.round(st.cacheMs / 60000)} 分钟` : '关闭'} · 定时自检 ${st.checkMs ? `${Math.round(st.checkMs / 60000)} 分钟` : '关闭'}`);
    return true;
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function status() {
    loadState();
    const st = settings();
    const nextOf = (ms, key) => (ms ? (state[atKey(key)] || 0) + ms : 0);
    return {
      enabled: st.enabled, timerRunning: !!timer,
      subscriptions: { count: subscriptions.list().length, stats: subscriptions.stats() },
      config: {
        subscriptions: (config.load().subscriptions) || {},
        intervalMin: Math.round(st.subsMs / 60000), cacheCleanMin: Math.round(st.cacheMs / 60000),
        autoCheckMin: Math.round(st.checkMs / 60000), profileJunkDays: st.profileJunkDays,
      },
      running: TASKS.filter((k) => !!running[k]),
      nextAt: {
        subs: nextOf(st.subsMs, 'subs'), cache: nextOf(st.cacheMs, 'cache'), check: nextOf(st.checkMs, 'check'),
      },
      state,
    };
  }

  /** 手动触发：task = 'subs' | 'cache' | 'check' | 'all' */
  async function runNow(task) {
    const t = String(task || 'all').toLowerCase();
    if (t === 'all') {
      const results = {};
      for (const k of TASKS) {
        // eslint-disable-next-line no-await-in-loop
        results[k] = await runTask(k);
      }
      return { ok: true, results, at: Date.now() };
    }
    if (!RUNNERS[t]) return { ok: false, error: 'task 只能是 subs / cache / check / all', code: 'EINVAL' };
    return await runTask(t);
  }

  return { start, stop, tick, runTask, runNow, status, cleanProfileJunk, settings, _resetState: () => { state = null; } };
}

module.exports = { create, TASKS };
