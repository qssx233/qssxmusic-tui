'use strict';
/**
 * 音乐库管理工具 ops（ops/library/tools.js）
 *   library.duplicates     重复文件检测（大小 + SHA-1）
 *   library.rename         批量重命名（默认只出方案，apply=true 才执行）
 *   library.exportPlaylist 导出歌单（M3U / PLS）
 *   library.playlists      已导出的歌单列表
 */
const { define, s, b, arr } = require('../_helpers');

module.exports = [
  define('library.duplicates', 'library', '重复文件检测', {
    dir: s('额外扫描的目录（可选；默认只扫音乐库里还在盘上的文件）'),
  }, (ctx, p) => ctx.libraryTools.findDuplicates({ dir: p.dir || '' }),
  { desc: '先按文件大小分桶，同大小的再算 SHA-1；内容完全相同的归为一组，给出可回收空间' }),

  define('library.rename', 'library', '批量重命名', {
    template: s('文件名模板，可用 {index} {title} {artist} {album} {id}（默认取配置 filenameTemplate）'),
    ids: arr('只处理这些歌曲 id（省略 = 整个音乐库）'),
    apply: b('true=真改名（连带 .lrc 与动态封面 sidecar）；默认 false 只出方案', { default: false }),
  }, (ctx, p) => ctx.libraryTools.renameLibrary({ template: p.template || '', ids: p.ids || [], apply: !!p.apply }),
  { desc: '只改文件名不改目录；目标已存在或重名的标记为 conflict 并跳过；执行后同步更新 library.json' }),

  define('library.exportPlaylist', 'library', '导出歌单（M3U / PLS）', {
    format: s('m3u 或 pls（默认 m3u）', { default: 'm3u' }),
    name: s('歌单文件名（不含扩展名；默认按时间生成）'),
    ids: arr('只导出这些歌曲 id（省略 = 整个音乐库）'),
    out: s('自定义输出路径（必须位于下载目录内；省略 = 下载目录/_playlists/<name>.<ext>）'),
  }, (ctx, p) => ctx.libraryTools.exportPlaylist({ format: p.format, name: p.name || '', ids: p.ids || [], out: p.out || '' }),
  { desc: '路径写成相对歌单文件的相对路径；存放在 下载目录/_playlists/ 下' }),

  define('library.playlists', 'library', '已导出歌单列表', {}, (ctx) => ({ playlists: ctx.libraryTools.listPlaylists() })),
];
