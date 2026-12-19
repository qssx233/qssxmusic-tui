'use strict';
/**
 * 极简 ZIP 打包器（store 模式，不压缩）：音频本身已压缩，再压没意义还慢。
 * 纯 Node 实现，零依赖。支持中文文件名（UTF-8 flag），流式输出到 response，内存友好。
 */
const fs = require('fs');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crcUpdate(crc, buf) {
  let c = crc;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return c >>> 0;
}

/** 流式计算单个文件的 CRC32 和大小 */
function scanFile(filePath) {
  return new Promise((resolve, reject) => {
    let crc = 0xFFFFFFFF;
    let size = 0;
    const s = fs.createReadStream(filePath);
    s.on('data', (b) => { crc = crcUpdate(crc, b); size += b.length; });
    s.on('end', () => resolve({ crc: (crc ^ 0xFFFFFFFF) >>> 0, size }));
    s.on('error', reject);
  });
}

function dosTimeDate(d) {
  const time = ((d.getHours() & 0x1F) << 11) | ((d.getMinutes() & 0x3F) << 5) | ((d.getSeconds() / 2) | 0);
  const date = (((Math.max(d.getFullYear(), 1980) - 1980) & 0x7F) << 9) | (((d.getMonth() + 1) & 0x0F) << 5) | (d.getDate() & 0x1F);
  return { time: time & 0xFFFF, date: date & 0xFFFF };
}

/**
 * 把一个文件列表打包成 ZIP 写到输出流。
 * @param {Array<{file:string, name:string}>} entries 绝对路径 + 归档内名称
 * @param {Writable} out 输出流（如 res）
 */
async function packTo(entries, out) {
  // 自维护字节偏移，兼容各 Node 版本
  let written = 0;
  const write = (buf) => new Promise((resolve, reject) => {
    written += buf.length;
    if (out.write(buf)) return resolve();
    out.once('drain', resolve);
    out.once('error', reject);
  });

  const prepared = [];
  for (const e of entries) {
    const st = fs.statSync(e.file);
    if (!st.isFile()) continue;
    const { crc, size } = await scanFile(e.file);
    prepared.push({ ...e, crc, size, mtime: st.mtime, offset: 0 });
  }

  const enc = new TextEncoder();
  const central = [];

  for (const p of prepared) {
    const nameBuf = enc.encode(p.name.replace(/\\/g, '/'));
    const { time, date } = dosTimeDate(p.mtime);
    p.offset = written;

    // local file header (30 bytes + name)
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);          // version needed
    h.writeUInt16LE(0x0800, 6);      // UTF-8 filename flag
    h.writeUInt16LE(0, 8);           // method: store
    h.writeUInt16LE(time, 10);
    h.writeUInt16LE(date, 12);
    h.writeUInt32LE(p.crc, 14);
    h.writeUInt32LE(p.size, 18);
    h.writeUInt32LE(p.size, 22);
    h.writeUInt16LE(nameBuf.length, 26);
    h.writeUInt16LE(0, 28);
    await write(h);
    await write(Buffer.from(nameBuf));
    // 文件内容流式写入（带背压控制）
    await new Promise((resolve, reject) => {
      const s = fs.createReadStream(p.file);
      s.on('data', (chunk) => {
        written += chunk.length;
        if (!out.write(chunk)) { s.pause(); out.once('drain', () => s.resume()); }
      });
      s.on('end', resolve);
      s.on('error', reject);
    });

    central.push({ p, nameBuf, time, date });
  }

  // central directory
  const cdStart = written;
  let cdSize = 0;
  for (const { p, nameBuf, time, date } of central) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 4);          // version made by
    h.writeUInt16LE(20, 6);          // version needed
    h.writeUInt16LE(0x0800, 8);      // UTF-8
    h.writeUInt16LE(0, 10);          // store
    h.writeUInt16LE(time, 12);
    h.writeUInt16LE(date, 14);
    h.writeUInt32LE(p.crc, 16);
    h.writeUInt32LE(p.size, 20);
    h.writeUInt32LE(p.size, 24);
    h.writeUInt16LE(nameBuf.length, 28);
    h.writeUInt16LE(0, 30);
    h.writeUInt16LE(0, 32);
    h.writeUInt16LE(0, 34);
    h.writeUInt16LE(0, 36);
    h.writeUInt32LE(0, 38);
    h.writeUInt32LE(p.offset, 42);
    await write(h);
    await write(Buffer.from(nameBuf));
    cdSize += 46 + nameBuf.length;
  }

  // EOCD
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdStart, 16);
  eocd.writeUInt16LE(0, 20);
  await write(eocd);

  return { count: central.length, size: written };
}

module.exports = { packTo, scanFile, crcUpdate };
