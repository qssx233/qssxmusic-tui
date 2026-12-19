'use strict';
/** ops/files/list —— 列出下载目录里的音频文件（递归，含专辑子目录，按修改时间倒序） */
const fs = require('fs');
const path = require('path');

module.exports = {
  name: 'files.list',
  domain: 'files',
  title: '下载目录文件列表',
  desc: '递归扫描下载目录中的音频文件，按修改时间倒序返回',
  params: {},
  run(ctx) {
    const cfg = ctx.config.load();
    const isAudio = (n) => /\.(mp3|flac|m4a|wav|ogg|aac)$/i.test(n);
    try {
      const files = [];
      const walk = (dir, prefix) => {
        for (const n of fs.readdirSync(dir)) {
          const full = path.join(dir, n);
          const st = fs.statSync(full);
          if (st.isDirectory()) walk(full, prefix ? prefix + '/' + n : n);
          else if (isAudio(n)) files.push({ name: prefix ? prefix + '/' + n : n, size: st.size, mtime: st.mtimeMs });
        }
      };
      walk(cfg.downloadDir, '');
      files.sort((a, b) => b.mtime - a.mtime);
      return { ok: true, data: { files, dir: cfg.downloadDir } };
    } catch (e) {
      return { ok: false, error: e.message, data: { files: [], dir: cfg.downloadDir } };
    }
  },
};
