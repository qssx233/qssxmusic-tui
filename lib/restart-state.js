'use strict';
/**
 * /restart 前的播放进度快照。
 *
 * 只由「整个后端进程重启」这条路径写入：CLI 收到 /restart → capture() →
 * 停播放器/清 AMLL/释放端口 → 旧进程以 75 退出 → 启动脚本或 CLI 自己拉起
 * 新进程 → 新进程 restore() → 从原进度继续播（原本暂停就保持暂停）。
 *
 * 普通退出不写这个文件，所以正常启动不会莫名其妙自己放歌。
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'data', 'restart-playback.json');

function fmt(ms) {
  const s = Math.max(0, Math.round(Number(ms) || 0) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

function clear() {
  try { if (fs.existsSync(FILE)) fs.unlinkSync(FILE); } catch (e) { /* 忽略 */ }
}

/**
 * 在 cleanup()（停播放器）之前调用。
 * @returns {boolean} 是否真的记录了在播的歌
 */
function capture(api) {
  try {
    const st = api.preview.status();
    if (!st.active || !st.song || st.song.id == null) return false;

    // 播放器会话里的 song 最全（封面/时长/bvid 等），其次队列快照，最后才拼精简版
    let song = null;
    try {
      const session = require('./preview').session;
      if (session && String(session.song.id) === String(st.song.id)) song = session.song;
    } catch (e) { /* 忽略 */ }
    try {
      if (!song) {
        const snap = api.queue.snapshot();
        const item = snap.index >= 0 ? snap.items[snap.index] : null;
        if (item && String(item.song.id) === String(st.song.id)) song = item.song;
      }
    } catch (e) { /* 队列没起来就用下面的精简版 */ }
    if (!song) {
      song = {
        id: st.song.id,
        name: st.song.name,
        artistText: st.song.artist,
        albumName: st.song.album,
        duration: st.durationMs,
      };
    }

    const data = {
      version: 1,
      index: (() => { try { return api.queue.snapshot().index; } catch (e) { return -1; } })(),
      song,
      positionMs: Math.max(0, Math.round(st.positionMs || 0)),
      playing: !!st.playing,
      savedAt: Date.now(),
    };
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(data), 'utf8');
    return true;
  } catch (e) { return false; }
}

/**
 * 新进程启动后调用一次（异步）。无论成功与否都会删掉快照，避免反复续播。
 * @returns {Promise<object|null>}
 */
async function restore(api, log) {
  let d;
  try {
    if (!fs.existsSync(FILE)) return null;
    d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) { clear(); return null; }
  clear();

  if (!d || d.version !== 1 || !d.song || d.song.id == null) return null;
  const pos = Math.max(0, Math.round(Number(d.positionMs) || 0));
  const info = log || console;
  try {
    await api.preview.start(d.song, { positionMs: pos, origin: 'restart' });
    if (!d.playing) api.preview.pause();
    info.info(`已恢复重启前的播放进度：${d.song.name} · ${fmt(pos)}${d.playing ? '' : '（保持暂停）'}`);
    return { song: d.song, positionMs: pos, playing: !!d.playing };
  } catch (e) {
    info.warn(`恢复播放进度失败：${(e && e.message) || e}`);
    return null;
  }
}

module.exports = { capture, restore, clear, FILE };
