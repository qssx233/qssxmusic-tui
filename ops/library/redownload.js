'use strict';
/**
 * ops/library/redownload —— 重新下载音乐库里的歌曲（强制覆盖）。
 * 库里记录有两种 id：网易歌曲 id（纯数字）、本地导入文件的 "file:相对路径"。
 * 本地记录没有网易 ID 时按「歌名 + 歌手」搜一次把 ID 找回来；找不到的进 unresolved。
 */
module.exports = {
  name: 'library.redownload',
  domain: 'library',
    cli: 'library',
  title: '音乐库重下',
  desc: '按音乐库记录创建强制重下任务（支持本地导入记录按名称反查）',
  params: { ids: { type: 'array', required: true, minItems: 1, desc: '记录 id 数组' } },
  async run(ctx, { ids }) {
    const { store, netease, manager, setLastResolved } = ctx;
    const numeric = [];
    const localRecords = [];
    for (const raw of ids) {
      const sid = String(raw);
      if (/^\d+$/.test(sid)) numeric.push(sid);
      else {
        const rec = store.find(sid);
        if (rec) localRecords.push(rec);
      }
    }
    const songs = [];
    for (let i = 0; i < numeric.length; i += 100) {
      const part = numeric.slice(i, i + 100);
      const detail = await netease.songDetail(part);
      songs.push(...detail);
    }
    // 本地导入 / 手动丢进 output 的文件没有网易 ID：按「歌名 + 歌手」搜一次把 ID 找回来
    const unresolved = [];
    for (const rec of localRecords) {
      const kw = [rec.name, rec.artist].filter(Boolean).join(' ').trim();
      if (!kw) { unresolved.push(rec.name || rec.id); continue; }
      try {
        const found = await netease.search(kw, 1, 5, 0);
        const list = (found && found.songs) || [];
        const norm = (x) => String(x || '').toLowerCase().replace(/[\s\-_()（）]/g, '');
        const hit = list.find((x) => norm(x.name) === norm(rec.name))
          || list.find((x) => norm(x.name).includes(norm(rec.name)))
          || list[0];
        if (hit) songs.push(hit);
        else unresolved.push(rec.name || rec.id);
      } catch (e) {
        unresolved.push(rec.name || rec.id);
      }
    }
    if (!songs.length) {
      return {
        ok: false,
        error: unresolved.length
          ? `这些文件在网易找不到对应歌曲：${unresolved.slice(0, 3).join('、')}${unresolved.length > 3 ? ' 等' : ''}`
          : '歌曲信息获取失败',
        data: { unresolved },
      };
    }
    if (typeof setLastResolved === 'function') setLastResolved({ key: 'history-redownload', songs });
    const taskId = manager.createTask(songs, `重下 ${songs.length} 首`, '', { force: true });
    return { ok: true, data: { taskId, total: songs.length, unresolved } };
  },
};
