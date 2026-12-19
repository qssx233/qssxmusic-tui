'use strict';
/**
 * 服务层纯工具函数：网络探测、ffmpeg 探测、局域网 IP 识别、异步路由包装。
 * 从 server.js 抽出，便于复用与测试，不改变行为。
 */
const os = require('os');
const net = require('net');
const dgram = require('dgram');
const { execFile } = require('child_process');
const { getFFmpeg } = require('./ffmpeg');
const logger = require('./logger');

/**
 * 常见错误的「人话提示」。错误响应里带上 hint，
 * 前端就不只是弹一行 code=-460，而是能告诉用户下一步该干什么。
 */
const ERROR_HINTS = [
  { re: /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed/i,
    hint: '网络层失败：目标服务没启动，或代理/PAC 不通。可点顶栏状态灯跑一次 UNM 检测。' },
  { re: /-460|网络环境存在风险|风控冷却/i,
    hint: '网易风控(-460)：官方接口已暂停/冷却，别反复重试（会加重风控）；稍等冷却结束，或改用「换源」链下载，并确认出口是国内家宽/手机网络。' },
  { re: /MUSIC_U|未登录|登录态|code=?\s*401/i,
    hint: '登录态可能失效：点右上角账号徽章重新扫码登录。' },
  { re: /ENOENT|no such file or directory/i,
    hint: '文件或目录不存在：检查下载目录、ffmpeg 路径是否被改过。' },
  { re: /ffmpeg|ffprobe/i,
    hint: 'ffmpeg 未就绪：确认程序目录 / tools/bin / 系统 PATH 里能找到它。' },
  { re: /timeout|超时|aborted/i,
    hint: '请求超时：上游接口慢或网络抖动，稍后重试或调大超时配置。' },
  { re: /\b(403|429|502|503|524)\b/,
    hint: '上游接口限流或拒绝：等一会儿再试，或换一个音源。' },
  { re: /未知搜索平台|未知下载源|缺少.*参数|请输入/i,
    hint: '参数问题：看前端是否传了空值，或这里不支持这个源。' },
];

/** 从异常里提取「消息 / 业务码 / 建议」，供 wrap 和调试面板共用 */
function describeError(e) {
  const message = (e && e.message) || String(e);
  const rawCode = e && (e.code !== undefined && e.code !== null ? e.code : (e.body && e.body.code));
  const code = rawCode === undefined || rawCode === null || rawCode === '' ? null : rawCode;
  const text = `${message} ${code === null ? '' : code}`;
  let hint = '';
  for (const h of ERROR_HINTS) {
    if (h.re.test(text)) { hint = h.hint; break; }
  }
  // 风控冷却错误（ELT_RISK_COOLDOWN）带剩余冷却时间：直接告诉用户还要等多久，避免上层/用户急着重试
  const retryAfterMs = e && Number(e.retryAfterMs);
  if (retryAfterMs > 0 && (/-460|网络环境存在风险|风控冷却/.test(text) || code === 'ELT_RISK_COOLDOWN')) {
    const sec = Math.ceil(retryAfterMs / 1000);
    const wait = sec >= 60 ? `${Math.floor(sec / 60)} 分 ${sec % 60} 秒` : `${sec} 秒`;
    hint = `网易风控(-460)冷却中，约 ${wait}后再试；冷却期间可改用「换源」链下载，不要反复重试。`;
  }
  return { message, code, hint };
}

/**
 * 异步路由统一错误处理（响应仍是 200 + {ok:false}，保持前端契约）。
 * 相比原来只回 {ok:false,error}，现在还带：stage（哪个接口挂的）、code、hint、reqId，
 * debug 级别下额外带 detail（堆栈），并统一写进日志缓冲。
 */
function wrap(fn, opts = {}) {
  return (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
    const info = describeError(e);
    const stage = opts.stage || (req && req.route && req.route.path
      ? `${req.method} ${req.route.path}`
      : `${(req && req.method) || '?'} ${(req && (req.originalUrl || req.url)) || '?'}`);
    const reqId = (req && req.id) || '';
    const detail = e && e.stack ? String(e.stack) : '';

    logger.child('api').error(
      `${stage} 失败：${info.message}` +
      `${info.code === null ? '' : ` (code=${info.code})`}` +
      `${reqId ? ` reqId=${reqId}` : ''}` +
      `${detail ? `\n${detail}` : ''}`,
    );

    if (res.headersSent) return undefined;
    res.status(200).json({
      ok: false,
      error: info.message,
      stage,
      ...(info.code === null ? {} : { code: info.code }),
      ...(info.hint ? { hint: info.hint } : {}),
      ...(reqId ? { reqId } : {}),
      ...(logger.currentLevel() === 'debug' && detail ? { detail } : {}),
    });
    return undefined;
  });
}

/** TCP 端口连通性探测 */
function checkPort(host, port, timeout = 900) {
  return new Promise((resolve) => {
    let done = false;
    const sock = new net.Socket();
    const finish = (v) => { if (done) return; done = true; sock.destroy(); resolve(v); };
    sock.setTimeout(timeout);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    try { sock.connect(port, host); } catch (e) { finish(false); }
  });
}

/** 收集本机所有 IPv4（排除回环） */
function listIPv4() {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(ifaces)) {
    for (const it of ifaces[name] || []) {
      if (it.family === 'IPv4' && !it.internal && ips.indexOf(it.address) < 0) ips.push(it.address);
    }
  }
  return ips;
}

/** 用 UDP "连一下"外网地址，让系统选出真正的出口网卡（不发包，仅查路由表） */
function detectLanIP() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ip) => { if (!done) { done = true; resolve(ip || null); } };
    const timer = setTimeout(() => { try { sock.close(); } catch (e) {} finish(null); }, 800);
    let sock;
    try {
      sock = dgram.createSocket('udp4');
      sock.once('error', () => { clearTimeout(timer); try { sock.close(); } catch (e) {} finish(null); });
      sock.connect(53, '8.8.8.8', () => {
        const ip = sock.address().address;
        clearTimeout(timer);
        try { sock.close(); } catch (e) {}
        finish(ip && ip !== '0.0.0.0' && !ip.startsWith('127.') ? ip : null);
      });
    } catch (e) {
      clearTimeout(timer);
      finish(null);
    }
  });
}

/** 综合选出最可能是真实局域网的 IP：UDP 出口优先，其次启发式过滤虚拟网卡 */
async function bestLanIP() {
  const ips = listIPv4();
  const real = await detectLanIP();
  if (real && ips.indexOf(real) >= 0) return real;
  const virtual = (ip) => /\.1$/.test(ip) || /^172\./.test(ip) || /^169\.254\./.test(ip);
  const candidates = ips.filter((ip) => !virtual(ip));
  return candidates.find((ip) => /^192\.168\./.test(ip)) || candidates[0] || ips[0] || null;
}

let ffmpegCache = { at: 0, ok: false, version: '' };
/** ffmpeg 版本探测（5 分钟缓存） */
function probeFfmpeg() {
  if (Date.now() - ffmpegCache.at < 5 * 60 * 1000) return Promise.resolve(ffmpegCache);
  return new Promise((resolve) => {
    execFile(getFFmpeg(), ['-version'], { timeout: 5000 }, (err, stdout) => {
      const first = String(stdout || '').split(/\r?\n/)[0] || '';
      ffmpegCache = { at: Date.now(), ok: !err, version: (first.match(/ffmpeg version (\S+)/i) || [])[1] || (err ? '' : first.slice(0, 40)) };
      resolve(ffmpegCache);
    });
  });
}

module.exports = { wrap, describeError, ERROR_HINTS, checkPort, listIPv4, detectLanIP, bestLanIP, probeFfmpeg };
