'use strict';
/**
 * 下载后自检 —— 对 tools/song-sync.js 的调用封装。
 *
 * 为什么不直接 require：song-sync 是个纯 CLI 脚本（读 argv、顶层直接跑 IIFE），
 * 想把它变成模块得拆掉一半结构，风险远大于收益。这里走子进程 + `--jsonl`：
 * 判定逻辑一行不动，只在它原有的输出里加了一行一首的进度 JSON。
 *
 * 三条约定：
 *   · 只检「本次任务新增的文件」（--filelist），不扫整个目录 —— 否则下载一首歌要等全库体检
 *   · 默认 dry-run（只体检、不改文件）；apply=true 才动标签/歌词，它自己会先备份
 *   · **软失败**：超时、进程崩、输出解析不出来，都只写 debug 日志，绝不影响下载结果
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('./logger');

const SCRIPT = path.join(__dirname, '..', 'tools', 'song-sync.js');
const AUDIO_RE = /\.(flac|mp3|m4a|wav|ape|ogg|aac|opus|wma|wv|dsf|dff|aiff?|alac|mp4)$/i;

/** 取一组文件的公共父目录，作为 rel 的基准（缓存键靠它保持稳定） */
function commonRoot(files) {
  if (!files.length) return '';
  let parts = path.dirname(files[0]).split(path.sep);
  for (const f of files.slice(1)) {
    const d = path.dirname(f).split(path.sep);
    let i = 0;
    while (i < parts.length && i < d.length && parts[i] === d[i]) i++;
    parts = parts.slice(0, i);
  }
  return parts.join(path.sep) || path.sep;
}

/** 杀进程树：Windows 上 child.kill() 只杀外壳，ffprobe 可能变孤儿 */
function killTree(child) {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch (e) { /* 已经退出了 */ }
}

/**
 * 跑一次自检。
 * @param {string[]} files  要检的音频绝对路径
 * @param {object}   opts
 *   - root       rel 基准目录（不给就自动取公共父目录）
 *   - apply      真改标签/歌词（默认 false）
 *   - offline    不联网（默认 false）
 *   - timeoutMs  整体超时（默认 240s）
 *   - signal     AbortSignal（任务被取消时掐掉子进程，别让它在后台继续跑）
 *   - onStep     (step) => void，每检完一首回调一次
 *                step = { i, n, rel, verdict, cached }
 * @returns {Promise<{ok:boolean,total:number,done:number,counts:object,tagFixed:number,lrcFixed:number,error:string|null}>}
 */
function run(files, opts = {}) {
  const list = (files || []).filter((f) => f && AUDIO_RE.test(f));
  if (!list.length) return Promise.resolve({ ok: true, total: 0, done: 0, counts: {}, tagFixed: 0, lrcFixed: 0, error: null });

  const {
    apply = false, offline = false, timeoutMs = 240000, onStep = null, signal = null,
  } = opts;
  const root = opts.root || commonRoot(list);
  const listFile = path.join(os.tmpdir(), `song-sync-${process.pid}-${Date.now()}.json`);

  try {
    fs.writeFileSync(listFile, JSON.stringify(list), 'utf8');
  } catch (e) {
    return Promise.resolve({ ok: false, total: list.length, done: 0, counts: {}, tagFixed: 0, lrcFixed: 0, error: `写临时清单失败：${e.message}` });
  }

  const args = [
    SCRIPT,
    `--filelist=${listFile}`,
    `--root=${root}`,
    '--jsonl',
    // 别覆盖用户手动跑体检的报告（data/song-sync.json）
    `--json=${path.join(__dirname, '..', 'data', 'song-sync-last-download.json')}`,
  ];
  if (apply) args.push('--apply');
  if (offline) args.push('--offline');

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd: path.join(__dirname, '..'),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      try { fs.unlinkSync(listFile); } catch (_) {}
      return resolve({ ok: false, total: list.length, done: 0, counts: {}, tagFixed: 0, lrcFixed: 0, error: `启动自检失败：${e.message}` });
    }

    let total = list.length;
    let done = 0;
    let counts = {};
    let tagFixed = 0;
    let lrcFixed = 0;
    let stdoutBuf = '';
    let stderrTail = '';
    let settled = false;
    let timer = null;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch (e) { /* ignore */ } }
      try { fs.unlinkSync(listFile); } catch (e) { /* 临时文件删不掉不影响结果 */ }
      resolve({ ok: true, total, done, counts, tagFixed, lrcFixed, error: null, ...payload });
    };

    const onAbort = () => {
      killTree(child);
      finish({ ok: false, error: '任务已取消' });
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      killTree(child);
      finish({ ok: false, error: `自检超时（${Math.round(timeoutMs / 1000)}s，已检 ${done}/${total}）` });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line || line[0] !== '{') continue;   // 人类日志行直接跳过
        let msg;
        try { msg = JSON.parse(line); } catch (e) { continue; }
        if (msg.t === 'start') {
          total = Number(msg.n) || total;
        } else if (msg.t === 'song') {
          done = Number(msg.i) || done;
          if (onStep) {
            try { onStep({ i: msg.i, n: msg.n, rel: msg.rel, verdict: msg.verdict, cached: !!msg.cached }); } catch (e) { /* 回调异常不影响自检 */ }
          }
        } else if (msg.t === 'done') {
          counts = msg.counts || {};
          tagFixed = Number(msg.tagFixed) || 0;
          lrcFixed = Number(msg.lrcFixed) || 0;
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-800);
    });

    child.on('error', (e) => {
      finish({ ok: false, error: `自检进程异常：${e.message}` });
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        logger.child('verify').debug(`自检退出码 ${code}：${stderrTail.trim().split('\n').slice(-2).join(' | ')}`);
        return finish({ ok: false, error: `自检进程退出码 ${code}` });
      }
      finish({});
    });
  });
}

module.exports = { run, commonRoot };
