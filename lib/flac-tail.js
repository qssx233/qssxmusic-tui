'use strict';
/**
 * FLAC 尾部残帧检测 / 无损修复。
 *
 * 背景：波点、洛雪这类第三方源给的 FLAC 是搬运重封装的，音频帧其实完整，
 * 但文件末尾常挂几十字节的残片。严格解码器（ffmpeg / 车载 / DJ 软件）会在
 * 结尾报 `invalid sync code | invalid frame header`，日志里看着像文件坏了。
 *
 * 实测结论（`STREAMINFO` 里声明的全曲 MD5 与重封装后解码出的 PCM 校验和一致）：
 * 这类文件**没有丢音频**，重封装一遍即可干净，属于无损整理。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { getFFmpeg } = require('./ffmpeg');

const TIMEOUT_MS = 180000;

/** 跑一次 ffmpeg，返回 { code, stderr }（不因非 0 退出码抛错：修坏文件时它本来就会报错） */
function run(args, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve) => {
    let err = '';
    let done = false;
    const p = spawn(getFFmpeg(), args, { windowsHide: true });
    const finish = (code) => {
      if (done) return;
      done = true;
      resolve({ code, stderr: err.trim() });
    };
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* 忽略 */ } finish(-1); }, timeoutMs);
    p.stderr.on('data', (d) => { if (err.length < 4000) err += d.toString(); });
    p.on('error', (e) => { clearTimeout(timer); err += e.message; finish(-1); });
    p.on('close', (code) => { clearTimeout(timer); finish(code); });
  });
}

/** 解码出错的特征串（排除无关告警） */
const BAD = /invalid sync code|invalid frame header|decode_frame\(\) failed|Decoding error|Error while decoding|partial file|unexpected end of file/i;

/**
 * 检测一个文件能否完整解码。
 * @returns {Promise<{ok:boolean, error:string, ms:number}>}
 */
async function scan(file) {
  const t0 = Date.now();
  const { stderr } = await run(['-v', 'error', '-nostdin', '-i', file, '-f', 'null', '-']);
  const bad = stderr.split(/\r?\n/).find((l) => BAD.test(l)) || '';
  return {
    ok: !bad,
    error: bad.replace(/^\[[^\]]*\]\s*/, '').trim(),
    ms: Date.now() - t0,
  };
}

/**
 * 无损重封装：丢掉尾部残片，保留封面与全部标签。
 * 先写同目录 `.fixtmp.flac`，校验通过才原子替换原文件；任何一步失败都不动原文件。
 * @returns {Promise<{ok:boolean, reason?:string, before?:number, after?:number}>}
 */
async function fix(file) {
  const ext = path.extname(file);
  const tmp = file.slice(0, -ext.length) + '.fixtmp' + (ext || '.flac');
  const cleanTmp = () => { try { fs.unlinkSync(tmp); } catch (e) { /* 忽略 */ } };
  cleanTmp();

  const before = (() => { try { return fs.statSync(file).size; } catch (e) { return 0; } })();
  // ffmpeg 读源时会打印同样的解码错误（它必须解到那里），所以不看退出码，只看产物
  await run(['-v', 'error', '-nostdin', '-i', file, '-map', '0', '-c:v', 'copy', '-c:a', 'flac',
    '-compression_level', '8', '-y', tmp]);

  if (!fs.existsSync(tmp)) return { ok: false, reason: '重封装没有产出文件', before };

  const check = await scan(tmp);
  if (!check.ok) { cleanTmp(); return { ok: false, reason: `修复后仍损坏：${check.error}` , before }; }

  try {
    fs.renameSync(tmp, file);   // 同目录 rename，原子替换
  } catch (e) {
    // 有些盘（实测 E: 上的某些目录）会拒绝「覆盖已存在的目标文件」并抛 EPERM，
    // 但允许改名到不存在的名字。改成：原文件先挪成 .old → 新文件放回原名 → 删 .old，
    // 全程两次 rename 都不覆盖已存在文件；中途失败则把原文件还原。
    if (['EPERM', 'EACCES', 'EEXIST'].includes(e.code)) {
      const bak = file + '.old-tmp';
      try { try { fs.unlinkSync(bak); } catch (e0) { /* 上次残留，忽略 */ } fs.renameSync(file, bak); }
      catch (e1) { cleanTmp(); return { ok: false, reason: `替换失败：${e1.message}`, before }; }
      try {
        fs.renameSync(tmp, file);
        try { fs.unlinkSync(bak); } catch (e2) { /* 删不掉就留着，不影响播放 */ }
      } catch (e1) {
        try { fs.renameSync(bak, file); } catch (e3) { /* 尽力还原 */ }
        cleanTmp();
        return { ok: false, reason: `替换失败：${e1.message}`, before };
      }
    } else {
      cleanTmp();
      return { ok: false, reason: `替换失败：${e.message}`, before };
    }
  }
  const after = (() => { try { return fs.statSync(file).size; } catch (e) { return 0; } })();
  return { ok: true, before, after };
}

/**
 * 下载后调用：FLAC 且尾部有残帧才修，正常文件只花一次解码时间。
 * 非 FLAC / 文件不存在 / 修复失败 → 原样返回，绝不影响下载主流程。
 */
async function cleanIfNeeded(file) {
  try {
    if (!file || !/\.flac$/i.test(file)) return { touched: false, reason: 'not-flac' };
    if (!fs.existsSync(file)) return { touched: false, reason: 'missing' };
    const s = await scan(file);
    if (s.ok) return { touched: false, reason: 'ok' };
    const r = await fix(file);
    return { ...r, touched: r.ok, before: r.before, scanError: s.error };
  } catch (e) {
    return { touched: false, reason: e.message };
  }
}

module.exports = { scan, fix, cleanIfNeeded };
