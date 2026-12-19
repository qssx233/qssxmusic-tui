'use strict';
/* 最小 AMLL Player WS 服务端模拟器：验证后端连接器是否按 V2 协议发消息。
 * 只支持文本帧（够用：initialize / ping / pong / state / command）。 */
const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.WS_PORT || 11444);
const received = [];

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

function encodeText(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.from([0x81, len]); }
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

const server = http.createServer((req, res) => { res.writeHead(200); res.end('amll-mock'); });
const sockets = new Set();

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    '', '',
  ].join('\r\n'));
  console.log('[mock] client connected');
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));

  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let mask = null;
      if (masked) { mask = buf.slice(off, off + 4); off += 4; }
      const data = buf.slice(off, off + len);
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buf = buf.slice(need);

      if (opcode === 8) { console.log('[mock] client closed'); socket.end(); return; }
      if (opcode === 1) {
        const text = data.toString('utf8');
        let msg; try { msg = JSON.parse(text); } catch (e) { msg = { raw: text }; }
        received.push(msg);
        const v = msg.value || {};
        const tag = msg.type === 'state' ? `${v.update}${v.progress != null ? '=' + v.progress : ''}${v.musicName ? ' ' + v.musicName : ''}` : msg.type;
        console.log('[mock] recv:', tag);
        if (msg.type === 'initialize') socket.write(encodeText(JSON.stringify({ type: 'initialize' })));
        if (msg.type === 'ping') socket.write(encodeText(JSON.stringify({ type: 'pong' })));
        // 收到歌词后，模拟 AMLL 端用户操作：先暂停，再 seek —— 验证反向通道
        if (msg.type === 'state' && v.update === 'setLyric') {
          setTimeout(() => { socket.write(encodeText(JSON.stringify({ type: 'command', value: { command: 'pause' } }))); console.log('[mock] send command: pause'); }, 1200);
          setTimeout(() => { socket.write(encodeText(JSON.stringify({ type: 'command', value: { command: 'seekPlayProgress', progress: 42000 } }))); console.log('[mock] send command: seek 42000'); }, 2400);
        }
      }
    }
  });

  socket.on('error', () => {});
});

// 3 秒后模拟 AMLL 回传一条 seek 指令，验证反向通道
setTimeout(() => {
  const socks = [];
  server.getConnections(() => {});
  if (server._connections > 0) { /* 有连接 */ }
}, 3000);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock] AMLL WS mock listening on ws://127.0.0.1:${PORT}`);
});

process.on('message', () => {});
module.exports = { server, received };
