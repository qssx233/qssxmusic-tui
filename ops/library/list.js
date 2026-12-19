'use strict';
/** ops/library/list —— 音乐库（本地下载库）列表：过滤掉文件已被手动删除的记录 */
const fs = require('fs');
const path = require('path');

function existsRel(root, rel) {
  if (!rel) return false;
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) return false;
  try { return fs.statSync(abs).isFile(); } catch (e) { return false; }
}

module.exports = {
  name: 'library.list',
  domain: 'library',
    cli: 'library',
  title: '音乐库列表',
  desc: '列出音乐库中文件仍存在的条目，并附缺失数与统计',
  params: { downloadDir: { type: 'string', desc: '覆盖下载目录（默认读配置）' } },
  run(ctx, { downloadDir }) {
    const cfg = ctx.config.load();
    const dir = downloadDir || cfg.downloadDir;
    const root = path.resolve(dir);
    const all = ctx.store.list();
    const items = all.filter((it) => existsRel(root, it.rel));
    return {
      ok: true,
      data: {
        items,
        missing: all.length - items.length,
        total: all.length,
        stats: ctx.store.stats(items),
        downloadDir: dir,
      },
    };
  },
};
