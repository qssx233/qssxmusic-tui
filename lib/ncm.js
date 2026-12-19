/**
 * NCM 解密模块 —— 把网易云音乐客户端下载的 .ncm 加密文件还原成 mp3/flac。
 *
 * 格式（社区公开逆向成果，纯本地解密，不联网、不绕过任何 DRM 服务端）：
 *   1. 文件头 magic: "ctenfdam" (8 bytes)
 *   2. 2 bytes gap，然后 4 bytes(LE) = key 数据长度
 *   3. key 数据每字节 ^= 0x64，AES-128-ECB 解密(coreKey)，去掉前 17 字节
 *      "neteasecloudmusic"，剩下 32 字节作为 RC4 的密钥
 *   4. 4 bytes(LE) = meta 数据长度，meta 数据每字节 ^= 0x63，
 *      形如 "163 key(Don't modify):BASE64"，取 base64 部分解码后
 *      AES-128-ECB 解密(metaKey)，去掉前 6 字节 "music:" 得到 JSON
 *   5. 4 bytes CRC + 2 bytes gap
 *   6. 音频数据：按 0x8000 字节分块，每块用 RC4(key) 解密
 *
 * 依据：NeteaseCloudMusicApi / ncm-converter 等开源项目公开的同一套算法。
 * 仅用于个人已有文件的格式转换，请尊重版权。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAGIC = Buffer.from('ctenfdam', 'ascii');
const CORE_KEY = Buffer.from('687a4852416d736f356b496e62617857', 'hex');
const META_KEY = Buffer.from('2331346c6a6b5f215c5d2630553c2728', 'hex');
const META_PREFIX = "163 key(Don't modify):";
const RC4_HEADER = 'neteasecloudmusic';
const CHUNK = 0x8000;

function aesEcbDecrypt(buffer, key) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(buffer), decipher.final()]);
}

/** 标准 RC4，返回 dec/enc 通用的转换函数 */
function rc4(key) {
  const S = Array.from({ length: 256 }, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + key[i % key.length]) & 0xff;
    [S[i], S[j]] = [S[j], S[i]];
  }
  let i = 0;
  j = 0;
  return (data) => {
    const out = Buffer.allocUnsafe(data.length);
    for (let n = 0; n < data.length; n++) {
      i = (i + 1) & 0xff;
      j = (j + S[i]) & 0xff;
      [S[i], S[j]] = [S[j], S[i]];
      out[n] = data[n] ^ S[(S[i] + S[j]) & 0xff];
    }
    return out;
  };
}

/** 读取并解密一个 .ncm 文件 → { meta, audio:Buffer, ext, name, artist, album } */
function decryptFile(inputPath) {
  const buf = fs.readFileSync(inputPath);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(MAGIC)) {
    throw new Error('不是有效的 NCM 文件（文件头不匹配）');
  }

  let off = 8;
  off += 2; // gap
  const keyLen = buf.readUInt32LE(off);
  off += 4;
  if (keyLen <= 0 || off + keyLen > buf.length) throw new Error('NCM 密钥数据损坏');
  const keyEnc = Buffer.from(buf.subarray(off, off + keyLen));
  for (let i = 0; i < keyEnc.length; i++) keyEnc[i] ^= 0x64;
  off += keyLen;

  let keyRaw;
  try {
    keyRaw = aesEcbDecrypt(keyEnc, CORE_KEY).toString('utf8');
  } catch (e) {
    throw new Error('NCM 密钥解密失败：' + e.message);
  }
  if (!keyRaw.startsWith(RC4_HEADER)) throw new Error('NCM 密钥格式异常');
  const rc4Key = Buffer.from(keyRaw.slice(RC4_HEADER.length), 'utf8');

  const metaLen = buf.readUInt32LE(off);
  off += 4;
  if (metaLen <= 0 || off + metaLen > buf.length) throw new Error('NCM 元数据损坏');
  const metaEnc = Buffer.from(buf.subarray(off, off + metaLen));
  for (let i = 0; i < metaEnc.length; i++) metaEnc[i] ^= 0x63;
  off += metaLen;

  let meta = {};
  try {
    let metaText = metaEnc.toString('utf8');
    if (metaText.startsWith(META_PREFIX)) metaText = metaText.slice(META_PREFIX.length);
    const b64 = Buffer.from(metaText, 'base64');
    const json = aesEcbDecrypt(b64, META_KEY).toString('utf8');
    meta = JSON.parse(json.replace(/^music:/, ''));
  } catch (e) {
    // 元数据解析失败不影响音频解密，继续
  }

  off += 4; // CRC
  off += 2; // gap

  const audioEnc = buf.subarray(off);
  const crypt = rc4(rc4Key);
  const audio = Buffer.allocUnsafe(audioEnc.length);
  for (let p = 0; p < audioEnc.length; p += CHUNK) {
    const piece = audioEnc.subarray(p, Math.min(p + CHUNK, audioEnc.length));
    crypt(piece).copy(audio, p);
  }

  const ext = detectExt(audio);
  return {
    meta,
    audio,
    ext,
    name: meta.songName || path.basename(inputPath, path.extname(inputPath)),
    artist: (meta.artist || []).join(' / '),
    album: meta.album || '',
  };
}

/** 通过文件头魔数判断真实音频格式 */
function detectExt(buf) {
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'fLaC') return '.flac';
  if (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') return '.mp3';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return '.mp3';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return '.m4a';
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') return '.ogg';
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'RIFF') return '.wav';
  return '.mp3';
}

/**
 * 解密单个 .ncm 到目标目录。
 * @returns {Promise<{file:string,name:string,artist:string,album:string,ext:string,size:number}>}
 */
async function convertOne(inputPath, outDir, opts = {}) {
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const info = decryptFile(inputPath);
  const base = String(opts.template || '{artist} - {title}')
    .replace(/\{title\}/g, info.name)
    .replace(/\{artist\}/g, info.artist || '未知歌手')
    .replace(/\{album\}/g, info.album || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  let out = path.join(outDir, base + info.ext);
  if (!opts.overwrite) {
    let n = 1;
    while (fs.existsSync(out)) out = path.join(outDir, `${base} (${n++})${info.ext}`);
  }
  fs.writeFileSync(out, info.audio);
  return {
    file: out,
    rel: path.relative(outDir, out).replace(/\\/g, '/'),
    name: info.name, artist: info.artist, album: info.album,
    ext: info.ext, size: info.audio.length,
  };
}

/** 递归扫描目录下的 .ncm 文件 */
function scan(dir) {
  const out = [];
  const walk = (d) => {
    let names = [];
    try { names = fs.readdirSync(d); } catch (e) { return; }
    for (const n of names) {
      const full = path.join(d, n);
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      if (st.isDirectory()) walk(full);
      else if (/\.ncm$/i.test(n)) out.push({ path: full, name: n, size: st.size });
    }
  };
  walk(dir);
  return out.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
}

/** 自测：构造一个最小合法 NCM 样本再解回来，验证密钥/RC4 流程无误 */
function selfTest() {
  const songMeta = { songName: 'SELFTEST', artist: ['TEST'], album: 'T', musicId: 1 };
  const json = Buffer.from('music:' + JSON.stringify(songMeta), 'utf8');
  const metaCrypt = crypto.createCipheriv('aes-128-ecb', META_KEY, null);
  const metaB64 = Buffer.concat([metaCrypt.update(json), metaCrypt.final()]).toString('base64');
  const metaPlain = Buffer.from(META_PREFIX + metaB64, 'utf8');
  const metaXor = Buffer.from(metaPlain);
  for (let i = 0; i < metaXor.length; i++) metaXor[i] ^= 0x63;

  const rc4Key = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
  const keyPlain = Buffer.from(RC4_HEADER + rc4Key.toString('utf8'), 'utf8');
  const keyCrypt = crypto.createCipheriv('aes-128-ecb', CORE_KEY, null);
  const keyEnc = Buffer.concat([keyCrypt.update(keyPlain), keyCrypt.final()]);
  const keyXor = Buffer.from(keyEnc);
  for (let i = 0; i < keyXor.length; i++) keyXor[i] ^= 0x64;

  const rawAudio = Buffer.from('ID3' + '0'.repeat(200), 'ascii');
  const crypt = rc4(rc4Key);
  const audioEnc = crypt(rawAudio);

  const parts = [
    MAGIC,
    Buffer.from([0x00, 0x01]),
    Buffer.from(Uint32Array.from([keyXor.length]).buffer),
    keyXor,
    Buffer.from(Uint32Array.from([metaXor.length]).buffer),
    metaXor,
    Buffer.alloc(4),
    Buffer.from([0x00, 0x01]),
    audioEnc,
  ];
  const sample = Buffer.concat(parts);

  // 解密验证（复用 decryptFile 的内部逻辑，写成临时文件）
  const os = require('os');
  const tmp = path.join(os.tmpdir(), `ncm_selftest_${Date.now()}.ncm`);
  try {
    fs.writeFileSync(tmp, sample);
    const info = decryptFile(tmp);
    const audioOk = info.audio.equals(rawAudio);
    const metaOk = info.name === 'SELFTEST' && info.artist === 'TEST';
    if (!audioOk || !metaOk) throw new Error(`自测失败: audio=${audioOk} meta=${metaOk}`);
    return { ok: true, metaOk, audioOk, ext: info.ext, bytes: sample.length };
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) {}
  }
}

module.exports = { decryptFile, convertOne, scan, detectExt, selfTest, rc4 };
