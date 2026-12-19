'use strict';
/**
 * 跨平台「用默认浏览器打开 URL」。
 * 只用系统自带命令，不引第三方依赖：
 *   Windows: cmd /c start "" <url>
 *   macOS  : open <url>
 *   Linux  : xdg-open <url>
 */
const { spawn } = require('child_process');
const logger = require('./logger');

function openBrowser(url, opts = {}) {
  const log = logger.child('browser');
  if (!url) return false;
  const target = String(url);
  const platform = process.platform;

  let cmd;
  let args;
  if (platform === 'win32') {
    cmd = 'cmd';
    // 第一个空串是窗口标题占位，缺了它 start 会把 URL 当成标题
    args = ['/c', 'start', '', target];
  } else if (platform === 'darwin') {
    cmd = 'open';
    args = [target];
  } else {
    cmd = 'xdg-open';
    args = [target];
  }

  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', (e) => log.warn(`打开浏览器失败（${cmd}）：${e.message}`));
    child.unref();
    if (opts.silent !== true) log.info(`已在默认浏览器打开 ${target}`);
    return true;
  } catch (e) {
    log.warn(`打开浏览器失败：${e.message}`);
    return false;
  }
}

module.exports = { openBrowser };
