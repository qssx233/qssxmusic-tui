/**
 * 定位 ffmpeg / ffprobe / ffplay 可执行文件（按需读取配置：改 tools.*Path 后热更新，不用重启）。
 * 有些启动方式（沙箱、精简 PATH、服务方式）里 PATH 不含 System32，
 * 直接 spawn('ffmpeg') 会失败。这里优先用绝对路径，找不到才回退到 PATH。
 *
 * 用法：getFFmpeg() / getFFprobe() / getFFplay()（每次按当前配置解析，配置变了自动重选）；
 * 兼容旧写法：FFMPEG / FFPROBE / FFPLAY 仍可读（getter，取的是当前解析结果）。
 */
const fs = require('fs');
const path = require('path');

function exists(p) {
  try { return !!p && fs.statSync(p).isFile(); } catch (e) { return false; }
}

let cached = { key: '', FFMPEG: 'ffmpeg', FFPROBE: 'ffprobe', FFPLAY: 'ffplay' };

// 最低要求版本：低于它的构建缺少本项目用到的滤镜/参数（如 -reconnect_at_eof、loudnorm 等）
const MIN_VERSION = '4.2';

/** 解析 `ffmpeg version 7.1-full_build-...` 这类首行文本 → [major, minor, patch] */
function parseVersion(text) {
  const s = String(text || '');
  // gyan.dev / 部分 nightly 构建的版本号是日期快照：`ffmpeg version 2025-12-24-git-...` → 视为最新构建
  if (/version\s+n?\d{4}-\d{2}-\d{2}/i.test(s)) return [9999, 0, 0];
  const m = /version\s+n?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(s) || /\b(\d+)\.(\d+)(?:\.(\d+))?\b/.exec(s);
  if (!m) return null;
  return [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0];
}

/** 版本是否满足最低要求（默认 4.2） */
function versionOk(text, min = MIN_VERSION) {
  const v = parseVersion(text);
  const r = parseVersion(`version ${min}`);
  if (!v || !r) return false;
  for (let i = 0; i < 3; i++) {
    if (v[i] > r[i]) return true;
    if (v[i] < r[i]) return false;
  }
  return true;
}

function rootDir() {
  return process.env.NETEASE_APP_ROOT ? path.resolve(process.env.NETEASE_APP_ROOT) : path.join(__dirname, '..');
}

function currentTools() {
  try { return require('./config').load().tools || {}; } catch (e) { return {}; }
}

function pick(envValue, name, configured) {
  const candidates = [];
  if (configured) candidates.push(configured);
  if (envValue) candidates.push(envValue);
  // 官方构建一键下载的落点：data/bin/（优先于系统 PATH 里的老版本）
  candidates.push(path.join(rootDir(), 'data', 'bin', process.platform === 'win32' ? `${name}.exe` : name));
  if (process.platform === 'win32') {
    candidates.push(
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', `${name}.exe`),
      path.join(process.env.LOCALAPPDATA || '', 'ffmpeg', 'bin', `${name}.exe`),
      `C:\\ffmpeg\\bin\\${name}.exe`,
      `C:\\Program Files\\ffmpeg\\bin\\${name}.exe`,
    );
  } else {
    candidates.push(`/usr/bin/${name}`, `/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`);
  }
  for (const c of candidates) if (exists(c)) return c;
  return name; // 交给 PATH
}

/** 按当前配置 + 环境变量解析三件套；配置未变时复用上次结果（不反复 statSync） */
function resolve(force = false) {
  const tools = currentTools();
  const key = [
    tools.ffmpegPath || '', tools.ffprobePath || '', tools.ffplayPath || '',
    process.env.FFMPEG_PATH || '', process.env.FFPROBE_PATH || '', process.env.FFPLAY_PATH || '',
  ].join('|');
  if (!force && key === cached.key) return cached;
  cached = {
    key,
    FFMPEG: pick(process.env.FFMPEG_PATH, 'ffmpeg', tools.ffmpegPath),
    FFPROBE: pick(process.env.FFPROBE_PATH, 'ffprobe', tools.ffprobePath),
    FFPLAY: pick(process.env.FFPLAY_PATH, 'ffplay', tools.ffplayPath),
  };
  return cached;
}

const getFFmpeg = () => resolve().FFMPEG;
const getFFprobe = () => resolve().FFPROBE;
const getFFplay = () => resolve().FFPLAY;

module.exports = { getFFmpeg, getFFprobe, getFFplay, resolve, exists, parseVersion, versionOk, MIN_VERSION };
// 兼容旧代码：读取时动态解析（不再是 require 时的一次性快照）
Object.defineProperties(module.exports, {
  FFMPEG: { enumerable: true, get: getFFmpeg },
  FFPROBE: { enumerable: true, get: getFFprobe },
  FFPLAY: { enumerable: true, get: getFFplay },
});
