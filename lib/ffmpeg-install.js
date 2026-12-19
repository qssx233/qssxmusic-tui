'use strict';
/**
 * ffmpeg 依赖自举（lib/ffmpeg-install.js）
 *
 * 官方构建一键下载到 data/bin/（lib/ffmpeg.js 的 resolve() 会优先用它）。
 * 触发方式：node tools/doctor.js --install-ffmpeg（或 npm run doctor:install-ffmpeg）。
 *
 * 下载源（按顺序尝试，可用环境变量 FFMPEG_DOWNLOAD_URL 覆盖）：
 *   1. https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip      （ffmpeg.org 官方推荐的 Windows 构建）
 *   2. https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip
 * 解包用系统自带的 tar（Windows 10 1803+ / macOS / Linux 的 bsdtar 都能解 zip）；
 * Windows 上失败再退回 PowerShell Expand-Archive。
 *
 * 安全：只从上面白名单地址下载；压缩包先落到 data/bin/_download/，解包后只挑
 * ffmpeg(.exe) / ffprobe(.exe) / ffplay(.exe) 复制到 data/bin/，其余删除。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { spawnSync } = require('child_process');

const MIN_SUPPORTED_PLATFORM = ['win32', 'darwin', 'linux'];
const SOURCES = {
  win32: [
    { name: 'gyan.dev（官方推荐）', url: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' },
    { name: 'BtbN GitHub', url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip' },
  ],
  linux: [
    { name: 'BtbN GitHub (linux64)', url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz' },
  ],
  darwin: [],
};

function rootDir() {
  return process.env.NETEASE_APP_ROOT ? path.resolve(process.env.NETEASE_APP_ROOT) : path.join(__dirname, '..');
}
function binDir() { return path.join(rootDir(), 'data', 'bin'); }

/** 跟随 301/302/303/307/308 重定向下载到 dest（最多 8 跳） */
function download(url, dest, { onProgress, timeoutMs = 60000, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('重定向次数过多'));
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error(`下载地址不合法：${url}`)); }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(u, { timeout: timeoutMs, headers: { 'User-Agent': 'qssx-music-tool/ffmpeg-install' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, u).toString();
        return download(next, dest, { onProgress, timeoutMs, redirects: redirects + 1 }).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}：${url}`)); }
      const total = Number(res.headers['content-length']) || 0;
      let got = 0;
      const out = fs.createWriteStream(dest);
      let lastTick = 0;
      res.on('data', (chunk) => {
        got += chunk.length;
        const now = Date.now();
        if (onProgress && now - lastTick > 1000) {
          lastTick = now;
          try { onProgress({ got, total, pct: total ? Math.round((got / total) * 1000) / 10 : 0 }); } catch (e) { /* 忽略 */ }
        }
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve({ bytes: got, url })));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(new Error('下载超时')); });
    req.on('error', reject);
  });
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: opts.timeoutMs || 600000, windowsHide: true });
  return { ok: r.status === 0, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}

function findBins(dir, out = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const ent of ents) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) findBins(full, out);
    else if (/^(ffmpeg|ffprobe|ffplay)(\.exe)?$/i.test(ent.name)) out.push(full);
  }
  return out;
}

function extractZip(zipFile, destDir, log) {
  fs.mkdirSync(destDir, { recursive: true });
  // 1) 系统 tar（Windows 10 1803+ 自带 bsdtar；macOS/Linux 的 tar 也认 zip）
  let r = run('tar', ['-xf', zipFile, '-C', destDir]);
  if (r.ok) return true;
  log(`tar 解包失败（${String(r.stderr || '').trim().slice(0, 120)}），尝试其他方式…`);
  if (process.platform === 'win32') {
    r = run('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`]);
    if (r.ok) return true;
  } else {
    r = run('unzip', ['-o', '-q', zipFile, '-d', destDir]);
    if (r.ok) return true;
  }
  return false;
}

/**
 * 下载并安装官方 ffmpeg 构建到 data/bin/。
 * @param {{url?:string, log?:Function, onProgress?:Function}} [opts]
 */
async function installFfmpeg(opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  if (!MIN_SUPPORTED_PLATFORM.includes(process.platform)) return { ok: false, error: `当前平台 ${process.platform} 不支持一键安装，请手动安装 ffmpeg 后配置 tools.ffmpegPath` };
  const custom = String(opts.url || process.env.FFMPEG_DOWNLOAD_URL || '').trim();
  const sources = custom ? [{ name: '自定义地址', url: custom }] : (SOURCES[process.platform] || []);
  if (!sources.length) return { ok: false, error: '当前平台没有预置的官方构建下载源，请用包管理器安装 ffmpeg（如 brew install ffmpeg）' };

  const dir = binDir();
  const dlDir = path.join(dir, '_download');
  const tmpDir = path.join(dlDir, 'extract');
  fs.mkdirSync(dlDir, { recursive: true });
  const errors = [];
  for (const src of sources) {
    try {
      log(`正在下载 ffmpeg（${src.name}）…`);
      const zipFile = path.join(dlDir, path.basename(new URL(src.url).pathname) || 'ffmpeg.zip');
      try { if (fs.existsSync(zipFile)) fs.unlinkSync(zipFile); } catch (e) { /* ignore */ }
      const dl = await download(src.url, zipFile, { onProgress: opts.onProgress, timeoutMs: 120000 });
      log(`下载完成：${(dl.bytes / 1048576).toFixed(1)} MB，开始解包…`);
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
      if (!extractZip(zipFile, tmpDir, log)) throw new Error('解包失败（tar / Expand-Archive / unzip 都不可用）');
      const found = findBins(tmpDir);
      const wanted = process.platform === 'win32' ? ['ffmpeg.exe', 'ffprobe.exe', 'ffplay.exe'] : ['ffmpeg', 'ffprobe', 'ffplay'];
      const installed = [];
      for (const name of wanted) {
        const hit = found.find((f) => path.basename(f).toLowerCase() === name.toLowerCase());
        if (!hit) continue;
        const dst = path.join(dir, name);
        try { if (fs.existsSync(dst)) fs.unlinkSync(dst); } catch (e) { /* ignore */ }
        fs.copyFileSync(hit, dst);
        if (process.platform !== 'win32') { try { fs.chmodSync(dst, 0o755); } catch (e) { /* ignore */ } }
        installed.push(name);
      }
      try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
      if (!installed.includes(wanted[0])) throw new Error('压缩包里没找到 ffmpeg 可执行文件');
      // 校验版本
      const ffmpeg = require('./ffmpeg');
      ffmpeg.resolve(true);
      const bin = path.join(dir, wanted[0]);
      const vr = run(bin, ['-version'], { timeoutMs: 10000 });
      const verLine = String(vr.stdout || '').split('\n')[0].trim();
      const okVer = vr.ok && ffmpeg.versionOk(verLine);
      return {
        ok: true, binDir: dir, installed, version: verLine, versionOk: okVer,
        minVersion: ffmpeg.MIN_VERSION, source: src.name,
      };
    } catch (e) {
      errors.push(`${src.name}：${e.message || e}`);
      log(`下载源失败：${e.message || e}`);
    }
  }
  try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  return { ok: false, error: `所有下载源都失败：${errors.join(' / ')}`, binDir: dir };
}

module.exports = { installFfmpeg, SOURCES, binDir, download, findBins, extractZip };
