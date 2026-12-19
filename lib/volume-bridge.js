'use strict';
/**
 * 音量桥：让 ffplay 在**不重启进程**的前提下改音量。
 *
 * 背景：ffplay 的 `-volume` 只在启动时生效，运行时没有 IPC 通道。
 * 以前的做法是「改音量 = 从当前进度重启 ffplay」，重启期间会静音几百毫秒，
 * 拖音量滑块就是「卡一下、卡一下」。
 *
 * 这里的办法：ffplay 的 `-volume` 固定 100，改的是 **Windows 音频会话音量**
 * （ISimpleAudioVolume，按进程 PID 定位）。这是纯软件增益，立即生效、零中断，
 * 而且只影响我们自己的 ffplay，不动系统音量。
 *
 * 实现上用一个常驻 PowerShell 进程（tools/audio-volume.ps1）干脏活：
 * Node 写一行 `set <pid> <0~1>`，它调 COM 应用并回 `ok` / `miss`。
 * 失败（非 Windows / 权限 / COM 异常）就整体降级，调用方继续用「重启」那套老逻辑。
 *
 * 起播时会先把它设成 0（静音）再淡入 —— 否则新 ffplay 的会话是 100%，
 * 音量小的用户会被第一声「炸」一下。
 */
const { spawn } = require('child_process');
const path = require('path');
const logger = require('./logger');

const log = logger.child('volume');
const SCRIPT = path.join(__dirname, '..', 'tools', 'audio-volume.ps1');
const SUPPORTED = process.platform === 'win32' && process.env.VOLUME_BRIDGE !== '0';

let child = null;
let ready = false;
let bad = false;          // 启动失败过，不再重试
let starting = null;
let cur = 1;              // 桥认为「当前会话音量」
let rampTimer = null;     // 运行中渐变定时器
let rampTarget = 1;
let rampPid = 0;
let applyToken = 0;       // 起播应用音量的令牌（新一次应用/停止会让旧的作废）
let ackSeq = 0;           // 命令序号：回复带 seq，迟到的回复不会串到新命令上
let ackWaiters = new Map();  // seq -> { resolve, timer }

const clamp = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function write(line) {
  if (!ready || !child) return false;
  try {
    child.stdin.write(`${line}\n`);
    return true;
  } catch (e) {
    return false;
  }
}

function kill() {
  const c = child;
  child = null;
  ready = false;
  ackWaiters.forEach((w) => w.resolve(null));
  ackWaiters.clear();
  if (!c) return;
  try { c.stdin.end(); } catch (e) { /* 忽略 */ }
  try { c.kill(); } catch (e) { /* 忽略 */ }
}

/** 发一条命令并按序号等回复（ok/miss/数字/err） */
function sendRaw(kind, pid, level) {
  if (!ready || !child) return Promise.resolve(null);
  const id = ++ackSeq;
  const cmd = kind === 'set'
    ? `set ${id} ${pid} ${Number(level).toFixed(3)}`
    : `get ${id} ${pid}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      ackWaiters.delete(id);
      resolve(null);
    }, 1500);
    if (timer.unref) timer.unref();
    ackWaiters.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        ackWaiters.delete(id);
        resolve(v);
      },
    });
    if (!write(cmd)) {
      clearTimeout(timer);
      ackWaiters.delete(id);
      resolve(null);
    }
  });
}

/** 发一条 set 并等回复；会话还没建立时返回 false */
async function sendSet(pid, level) {
  return (await sendRaw('set', pid, level)) === true;
}

/** 读会话当前音量（调试/测试用） */
async function probe(pid) {
  const r = await sendRaw('get', pid);
  return typeof r === 'number' ? r : -1;
}

/** 启动常驻 PowerShell（幂等；失败一次就不再试） */
function start() {
  if (!SUPPORTED || bad) return Promise.resolve(false);
  if (ready) return Promise.resolve(true);
  if (starting) return starting;

  starting = new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      ready = ok;
      if (!ok) bad = true;
      resolve(ok);
    };
    try {
      child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch (e) {
      log.debug(`音量桥启动失败：${e.message}`);
      return finish(false);
    }

    // 首次要 Add-Type 编译 C#，慢一点；8 秒还起不来就放弃
    const timer = setTimeout(() => {
      log.debug('音量桥启动超时，回到重启方案');
      kill();
      finish(false);
    }, 8000);
    if (timer.unref) timer.unref();

    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line === 'ready') {
          clearTimeout(timer);
          log.debug('音量桥就绪（改音量不再重启 ffplay）');
          finish(true);
          continue;
        }
        // 回复格式：<payload>|<seq>
        const bar = line.lastIndexOf('|');
        if (bar < 0) continue;
        const payload = line.slice(0, bar).trim();
        const id = Number(line.slice(bar + 1));
        const w = ackWaiters.get(id);
        if (!w) continue;                 // 迟到/超时的回复，丢掉
        if (payload === 'ok') w.resolve(true);
        else if (payload === 'miss') w.resolve(false);
        else if (/^-?\d+(\.\d+)?$/.test(payload)) w.resolve(Number(payload));
        else {
          log.debug(`音量桥：${payload.slice(0, 120)}`);
          w.resolve(null);
        }
      }
    });
    child.on('error', (e) => {
      log.debug(`音量桥进程错误：${e.message}`);
      finish(false);
    });
    child.on('exit', () => {
      child = null;
      ready = false;
      if (!settled) finish(false);
    });
    child.stdin.on('error', () => { /* 管道断了交给 exit 处理 */ });
  }).finally(() => { starting = null; });

  return starting;
}

/** 预热：不阻塞调用方 */
function warmup() {
  start().catch(() => {});
}

/**
 * 起播后应用音量。
 * ffplay 刚 spawn 时音频会话还没建好（此时设会 miss），所以先反复试「设 0」，
 * 一旦会话出现就把它压到静音，再 200ms 淡入到目标音量 —— 不会在第一声炸一下。
 */
async function apply(pid, level) {
  if (!ready || !pid) return;
  const token = ++applyToken;
  const target = clamp(level);
  if (rampTimer) { clearTimeout(rampTimer); rampTimer = null; }

  // 1. 等会话出现（最多 6 秒），出现即静音
  let live = false;
  for (let i = 0; i < 120; i++) {
    if (token !== applyToken) return;
    live = await sendSet(pid, 0);
    if (live) break;
    await sleep(50);
  }
  if (!live || token !== applyToken) return;
  cur = 0;

  // 2. 淡入（约 180ms），避免突兀
  const steps = 10;
  for (let i = 1; i <= steps; i++) {
    if (token !== applyToken) return;
    const v = target * (i / steps);
    await sendSet(pid, v);
    cur = v;
    await sleep(18);
  }
  cur = target;
}

/** 运行中改音量：16ms 一步渐变，听感平滑；连续拖动只追最后一个目标 */
function setVolume(pid, level) {
  if (!ready || !pid) return false;
  rampPid = pid;
  rampTarget = clamp(level);
  if (!rampTimer) rampStep();
  return true;
}

function rampStep() {
  const diff = rampTarget - cur;
  if (Math.abs(diff) < 0.008) {
    cur = rampTarget;
    sendSet(rampPid, cur);
    rampTimer = null;
    return;
  }
  cur += diff * 0.3;
  sendSet(rampPid, cur);
  rampTimer = setTimeout(rampStep, 16);
  if (rampTimer.unref) rampTimer.unref();
}

/** 进程要停了：别再往旧 PID 上刷音量 */
function cancelApply() {
  applyToken++;
  if (rampTimer) { clearTimeout(rampTimer); rampTimer = null; }
}

function shutdown() {
  cancelApply();
  kill();
}

process.once('exit', shutdown);

module.exports = {
  supported: SUPPORTED,
  isReady: () => ready,
  start,
  warmup,
  apply,
  setVolume,
  probe,
  cancelApply,
  shutdown,
};
