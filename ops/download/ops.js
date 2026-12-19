'use strict';
/** ops/download/create —— 创建下载任务（不等待完成；事件订阅仍由调用方负责） */
const { define, s, n, b, arr, obj } = require('../_helpers');

module.exports = [
  define('download.create', 'download', '创建下载任务', {
    songs: arr('歌曲对象数组', { required: true, minItems: 1 }),
    label: s('任务名', { default: '程序化下载' }),
    subDir: s('输出子目录', { default: '' }),
    force: b('忽略已下载记录强制重下', { default: false }),
    source: s('指定音源', { default: '' }),
    quality: s('本次音质', { default: '' }),
    album: b('整专辑任务', { default: false }),
    cover: b('动态封面开关（仅显式 false 关闭）'),
    verify: b('下载后自检开关（仅显式 false 关闭）'),
    reqId: s('链路号', { default: '' }),
    manager: obj('自定义 DownloadManager（程序化调用用，HTTP 不传）'),
  }, (ctx, p) => {
    const manager = p.manager || ctx.manager;
    const taskId = manager.createTask(p.songs, p.label || '程序化下载', p.subDir || '', {
      force: !!p.force,
      source: p.source || '',
      quality: p.quality || '',
      album: !!p.album,
      cover: p.cover === false ? false : undefined,
      verify: p.verify === false ? false : undefined,
      reqId: p.reqId || '',
    });
    return { ok: true, data: { taskId, manager, snapshot: manager.get(taskId) } };
  }, { cli: 'download' }),
];
