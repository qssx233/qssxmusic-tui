'use strict';
/**
 * 契约测试公共夹具：用临时 NETEASE_APP_ROOT + 随机高位端口拉起真实 server.js 子进程，
 * 不读写用户 data/、output/（全部重定向到系统临时目录），测试结束销毁子进程与临时目录。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');

async function startServer(opts = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neteast-contract-'));
  const env = {
    ...process.env,
    NETEASE_APP_ROOT: tmpRoot,
    NODE_ENV: 'test',
    // 测试里不启动 TUI/浏览器；日志级别用 info 避免过多输出
    NETEASE_CONTRACT: '1',
    ...(opts.env || {}),
  };
  const code = `
    const s = require(${JSON.stringify(path.join(ROOT, 'server.js'))});
    s.start({ port: 0, host: '127.0.0.1', quiet: true, ...${JSON.stringify(opts.start || {})} })
      .then((r) => { process.stdout.write('__READY__' + JSON.stringify(r) + '\\n'); })
      .catch((e) => { console.error('__FAIL__' + (e && e.stack || e)); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', code], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`启动超时\nstdout:${out.slice(-800)}\nstderr:${err.slice(-800)}`)), 30000);
    child.stdout.on('data', (buf) => {
      out += buf.toString();
      const m = /__READY__(\{.*\})/.exec(out);
      if (m) { clearTimeout(timer); try { resolve(JSON.parse(m[1])); } catch (e) { reject(e); } }
    });
    child.stderr.on('data', (buf) => { err += buf.toString(); });
    child.once('exit', (code2) => { clearTimeout(timer); reject(new Error(`子进程提前退出 code=${code2}\n${err.slice(-1200)}`)); });
  });
  const base = `http://127.0.0.1:${ready.port}`;

  async function request(pathname, { method = 'GET', body, headers = {}, timeoutMs = 8000, raw = false } = {}) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(base + pathname, {
        method,
        headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ac.signal,
      });
      if (raw) return res;
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (e) { /* 非 JSON */ }
      return { status: res.status, json, text, headers: res.headers };
    } finally {
      clearTimeout(t);
    }
  }

  async function close() {
    try { child.kill(); } catch (e) { /* 忽略 */ }
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }

  return { base, port: ready.port, tmpRoot, request, close, child, getOutput: () => out, getErr: () => err };
}

module.exports = { startServer, ROOT };
