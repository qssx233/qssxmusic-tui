'use strict';
/** ops/library/remove —— 删除音乐库里的一首（音频 + 同名 lrc）并移出下载库 */
const fs = require('fs');
const path = require('path');

module.exports = {
  name: 'library.remove',
  domain: 'library',
    cli: 'library',
  title: '删除音乐库条目',
  desc: '删除记录对应的音频与歌词文件，并从下载库移除',
  params: { id: { type: 'string', required: true, nonEmpty: true, desc: '歌曲 id / 本地记录 id' } },
  run(ctx, { id }) {
    const it = ctx.store.find(id);
    if (!it) return { ok: false, error: '记录不存在' };
    const abs = ctx.store.absOf(it.rel);
    if (!abs) return { ok: false, error: '文件路径非法' };
    const removed = [];
    for (const p of [abs, it.lrcRel ? ctx.store.absOf(it.lrcRel) : null]) {
      if (!p) continue;
      try {
        if (fs.existsSync(p)) { fs.unlinkSync(p); removed.push(path.basename(p)); }
      } catch (e) { /* 忽略单个失败 */ }
    }
    ctx.store.remove(it.id);
    return { ok: true, data: { removed } };
  },
};
