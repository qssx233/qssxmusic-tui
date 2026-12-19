'use strict';
/**
 * 配置导出 / 导入 / 一键备份 ops（ops/config/backup.js）
 *   config.export  生成备份包（默认脱敏：不含 cookie / token）；save=true 时同时写到 data/backups/
 *   config.import  导入备份包（合并，不删除本机已有数据）
 *   backup.create  一键备份到 data/backups/backup-<时间>.json
 *   backup.list    已有备份列表
 */
const { define, s, b, obj } = require('../_helpers');

module.exports = [
  define('config.export', 'config', '导出配置与数据', {
    includeSecrets: b('true=包含明文凭证（cookie / token / 账号），请妥善保管；默认 false 脱敏', { default: false }),
    save: b('true=同时把备份写到 data/backups/（等同 backup.create）', { default: false }),
  }, (ctx, p) => {
    const bundle = ctx.backup.buildBundle({ includeSecrets: !!p.includeSecrets });
    const summary = ctx.backup.summaryOf(bundle);
    if (p.save) {
      const file = ctx.backup.createBackup({ includeSecrets: !!p.includeSecrets });
      return { bundle, summary, saved: file };
    }
    return { bundle, summary };
  }, { desc: '备份包含 config.json（凭证默认脱敏）+ library.json + subscriptions.json；格式 qssx-music-backup v1' }),

  define('config.import', 'config', '导入配置与数据', {
    bundle: obj('备份包对象（与 file 二选一）'),
    file: s('data/backups 下的备份文件名（与 bundle 二选一）'),
    withSecrets: b('true=允许写入备份包里的凭证（脱敏包里的空凭证不会覆盖本机已有凭证）；默认 true', { default: true }),
  }, (ctx, p) => {
    const ref = p.bundle || p.file || '';
    const r = ctx.backup.importBundle(ref, { withSecrets: p.withSecrets !== false });
    return r;
  }, { desc: '合并语义：配置按块合并、音乐库/订阅只补本机没有的条目；不会删除本机数据' }),

  define('backup.create', 'config', '一键备份', {
    includeSecrets: b('true=包含明文凭证；默认 false 脱敏', { default: false }),
  }, (ctx, p) => ctx.backup.createBackup({ includeSecrets: !!p.includeSecrets }),
  { desc: '把配置（默认脱敏）+ 音乐库索引 + 追更订阅写到 data/backups/backup-<时间>.json' }),

  define('backup.list', 'config', '备份列表', {}, (ctx) => ({ backups: ctx.backup.listBackups(), dir: ctx.backup.backupDir() })),
];
