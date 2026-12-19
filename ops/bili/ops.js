'use strict';
/** ops/bili/* —— B 站音乐域用例（登录 / 收藏 / 搜索解析 / 下载 / 曲库） */
const { define, s, n, b, arr, obj } = require('../_helpers');

module.exports = [
  define('bili.loginStatus', 'bili', 'B 站登录状态', {}, async (ctx) => {
    const cfg = ctx.config.load();
    const list = ctx.biliAccounts.publicList();
    if (!cfg.bilibili || !cfg.bilibili.cookie) return { ok: true, data: { loggedIn: false, ...list } };
    const info = await ctx.bili.userInfo();
    if (info.loggedIn) ctx.biliAccounts.syncCurrent(info);
    return { ok: true, data: { ...info, ...ctx.biliAccounts.publicList() } };
  }),
  define('bili.qrGenerate', 'bili', 'B 站扫码二维码', {}, async (ctx) => ({ ok: true, data: await ctx.bili.qrGenerate() })),
  define('bili.qrCheck', 'bili', 'B 站扫码轮询', {
    key: s('qrcodeKey', { required: true }),
  }, async (ctx, p) => {
    const r = await ctx.bili.qrPoll(p.key);
    if (r.status === 'success' && r.cookie) {
      ctx.config.save({ bilibili: { cookie: r.cookie } });
      const info = await ctx.bili.userInfo();
      if (info.loggedIn) {
        ctx.biliAccounts.upsert({
          mid: info.mid, name: info.uname, face: info.face, vip: info.vip, level: info.level, cookie: r.cookie,
        });
        ctx.biliAccounts.setActive(info.mid);
        r.account = { mid: info.mid, name: info.uname, face: info.face };
      }
      r.accounts = ctx.biliAccounts.publicList();
    }
    return { ok: true, data: r };
  }),
  define('bili.accounts', 'bili', 'B 站账号列表', {}, async (ctx) => {
    const info = await ctx.bili.userInfo();
    if (info.loggedIn) ctx.biliAccounts.syncCurrent(info);
    return { ok: true, data: { ...ctx.biliAccounts.publicList(), current: info.loggedIn ? info : null } };
  }),
  define('bili.accountSwitch', 'bili', '切换 B 站账号', {
    mid: s('账号 mid', { required: true }),
  }, async (ctx, p) => {
    const r = ctx.biliAccounts.setActive(p.mid);
    if (!r.ok) return r;
    const info = await ctx.bili.userInfo();
    if (!info.loggedIn) return { ok: false, error: `切换失败：${info.error || 'cookie 已失效，请重新扫码'}` };
    return { ok: true, data: { account: { mid: info.mid, name: info.uname, face: info.face } } };
  }),
  define('bili.accountLogout', 'bili', 'B 站退出登录', {}, (ctx) => { ctx.biliAccounts.logout(); return { ok: true, data: null }; }),
  define('bili.accountRemove', 'bili', '删除 B 站账号', {
    mid: s('账号 mid', { required: true }),
  }, (ctx, p) => ctx.biliAccounts.remove(p.mid)),
  define('bili.favorites', 'bili', '收藏夹列表', {}, async (ctx) => ({ ok: true, data: await ctx.bili.favFolders() })),
  define('bili.favList', 'bili', '收藏夹视频', {
    folderId: s('收藏夹 id', { required: true }), page: n('页码', { default: 1 }),
  }, async (ctx, p) => ({ ok: true, data: await ctx.bili.favList(p.folderId, p.page) })),
  define('bili.search', 'bili', 'B 站搜索', {
    keyword: s('关键词', { required: true }), page: n('页码', { default: 1 }),
  }, async (ctx, p) => ({ ok: true, data: await ctx.bili.searchVideos(p.keyword, p.page) })),
  define('bili.parse', 'bili', '解析 B 站视频', {
    input: s('BV 号 / 链接', { required: true }),
  }, async (ctx, p) => ({ ok: true, data: await ctx.bili.parseVideoInput(p.input) })),
  define('bili.download', 'bili', '创建 B 站下载任务', {
    items: arr('视频条目', { required: true, minItems: 1 }),
    opts: obj('任务选项', { default: {} }),
  }, (ctx, p) => {
    const id = ctx.biliManager.createTask(p.items, p.opts);
    return { ok: true, data: { id, task: ctx.biliManager.get ? ctx.biliManager.get(id) : null } };
  }),
  define('bili.tasks', 'bili', 'B 站任务列表', {}, (ctx) => ({ ok: true, data: ctx.biliManager.list() })),
  define('bili.library', 'bili', 'B 站音乐库', {}, (ctx) => ({ ok: true, data: ctx.biliLibrary.publicList() })),
];
