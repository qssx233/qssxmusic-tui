'use strict';
/**
 * ops 用例层统一注册（ops/index.js）
 *
 * 所有操作的定义文件都在这里登记一次；新增操作只需新建 ops/<域>/<动作>.js 并加入 DEFS。
 * 参数 schema 是 HTTP 校验、CLI 解析、帮助/补全/文档的共同来源。
 */
const { createRegistry } = require('./registry');

const DEFS = [
  // 配置
  require('./config/get'),
  require('./config/set'),
  ...require('./config/backup'),
  // 音乐库
  require('./library/list'),
  require('./library/remove'),
  require('./library/redownload'),
  // 错误日志
  require('./errors/list'),
  require('./errors/remove'),
  require('./errors/redownload'),
  // 下载任务
  require('./tasks/create'),
  ...require('./tasks/list'),
  // 试听
  ...require('./preview/control'),
  // 搜索 / 平台 / 专辑 / 歌单 / 链接解析
  require('./search/query'),
  ...require('./search/platforms'),
  ...require('./netease/album'),
  require('./netease/resolve'),
  // 文件 / 音源 / 缓存
  require('./files/list'),
  require('./sources/list'),
  ...require('./cache/stats'),
  // 曲目详情 / 歌词 / 直链 / 下载 / 队列
  ...require('./netease/extra'),
  ...require('./lyric/ops'),
  ...require('./lyric/batch'),
  // 汽水音乐登录
  ...require('./qishui/ops'),
  ...require('./url/ops'),
  ...require('./download/ops'),
  ...require('./queue/ops'),
  // 试听扩展 / AMLL / 动态封面 / 打包
  ...require('./preview/extra'),
  ...require('./cover/ops'),
  // 库 / 错误 / 试听缓存补充
  ...require('./library/extra'),
  // 音乐库管理工具：重复检测 / 批量重命名 / 歌单导出
  ...require('./library/tools'),
  ...require('./errors/extra'),
  ...require('./audio-cache/ops'),
  // 账号 / 扫码 / 系统能力
  ...require('./accounts/ops'),
  ...require('./system/ops'),
  ...require('./bili/ops'),
  // 一起听房间客户端
  ...require('./listen-together/ops'),
  // 私人FM推送（一键开台 / 自动续推）
  ...require('./fm/ops'),
  // 维护工具（专辑整理 / 文件完整性 / 歌词体检与修复）
  ...require('./maintenance/ops'),
  // 订阅追更 + 定时任务调度
  ...require('./scheduler/ops'),
];

function registerAll(ctx) {
  const registry = createRegistry(ctx);
  for (const def of DEFS) {
    if (Array.isArray(def)) for (const d of def) registry.define(d);
    else registry.define(def);
  }
  return registry;
}

module.exports = { registerAll, DEFS };
