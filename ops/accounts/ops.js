'use strict';
/** ops/accounts/* —— 网易云多账号与扫码登录 */
const { define, s } = require('../_helpers');

async function ensureMigrated(ctx) {
  await ctx.accounts.syncCurrentCookie();
  const data = ctx.accounts.publicList();
  if (data.accounts && data.accounts.length) return data;
  const cfg = ctx.config.load();
  if (!cfg.cookie) return data;
  const st = await ctx.netease.loginStatus();
  if (st.loggedIn) {
    ctx.accounts.upsert({ userId: st.userId, nickname: st.nickname, vipType: st.vipType, cookie: cfg.cookie });
    await ctx.accounts.syncCurrentCookie();
  }
  return ctx.accounts.publicList();
}

/**
 * 切换 / 退出 / 删除账号前，若一起听有活动房间先退房（best-effort）。
 * 退房失败只告警，不阻塞账号操作：身份即将变化，旧房间保活已没有意义。
 */
async function leaveListenTogether(ctx, action) {
  const lt = ctx.listenTogether;
  if (!lt || typeof lt.leave !== 'function') return;
  let active = false;
  try {
    if (typeof lt.snapshot === 'function') {
      const s = lt.snapshot();
      active = !!(s && s.connected === true);
    } else {
      active = !!(lt.room && lt.state !== 'expired');
    }
  } catch (e) {
    active = !!(lt.room && lt.state !== 'expired');
  }
  if (!active) return;
  const log = ctx.logger || console;
  try {
    const r = await lt.leave();
    if (r && r.warning && typeof log.warn === 'function') {
      log.warn(`一起听房间已退出，但结束远端房间有告警（${action}继续）：${r.warning}`);
    }
  } catch (e) {
    if (typeof log.warn === 'function') {
      log.warn(`一起听退房失败（已忽略，继续${action}）：${e && e.message ? e.message : e}`);
    }
  }
}

/**
 * 被删除的账号是否就是当前激活账号（只有删当前账号才需要退房；删别的账号不影响当前账号的一起听房间）。
 * 优先看 accounts.publicList().activeUserId；旧数据还没回填 activeUserId 时回退比较账号 cookie 与当前 config.cookie。
 */
function isActiveAccount(ctx, userId) {
  try {
    if (ctx.accounts && typeof ctx.accounts.publicList === 'function') {
      const pub = ctx.accounts.publicList();
      if (pub && pub.activeUserId != null && String(pub.activeUserId) !== '') {
        return String(pub.activeUserId) === String(userId);
      }
    }
  } catch (e) { /* 判定失败走下面的兜底 */ }
  try {
    const acc = typeof ctx.accounts.find === 'function' ? ctx.accounts.find(userId) : null;
    const cur = ctx.config && typeof ctx.config.load === 'function' ? ctx.config.load() : null;
    if (acc && acc.cookie && cur && cur.cookie) return String(acc.cookie) === String(cur.cookie);
  } catch (e) { /* 忽略 */ }
  return false;
}

module.exports = [
  define('accounts.list', 'accounts', '账号列表', {}, async (ctx) => {
    const data = await ensureMigrated(ctx);
    return { ok: true, data: { ...data, hasCookie: !!ctx.config.load().cookie } };
  }),
  define('accounts.switch', 'accounts', '切换账号', {
    userId: s('账号 userId', { required: true }),
  }, async (ctx, p) => {
    // 先校验目标账号存在，避免「目标无效却先把当前一起听房间退了」
    if (typeof ctx.accounts.find === 'function') {
      const acc = ctx.accounts.find(p.userId);
      if (!acc) return { ok: false, error: '账号不存在，请重新扫码登录' };
      if (!acc.cookie) return { ok: false, error: '该账号缺少 cookie，请重新扫码' };
    }
    await leaveListenTogether(ctx, '切换账号');
    const r = ctx.accounts.setActive(p.userId);
    if (!r.ok) return r;
    const st = await ctx.netease.loginStatus();
    if (!st.loggedIn) return { ok: false, error: `切换失败：${st.error || '该账号 cookie 已失效，请重新扫码'}` };
    return { ok: true, data: { nickname: st.nickname, userId: st.userId, vipType: st.vipType } };
  }),
  define('accounts.logout', 'accounts', '退出登录', {}, async (ctx) => {
    await leaveListenTogether(ctx, '退出登录');
    ctx.accounts.logout();
    return { ok: true, data: null };
  }),
  define('accounts.remove', 'accounts', '删除账号', {
    userId: s('账号 userId', { required: true }),
  }, async (ctx, p) => {
    if (typeof ctx.accounts.find === 'function' && !ctx.accounts.find(p.userId)) {
      return { ok: false, error: '账号不存在' };
    }
    // 只有删的是当前激活账号才需要退房：删别的账号时当前账号仍在线，一起听房间应继续保留
    if (isActiveAccount(ctx, p.userId)) await leaveListenTogether(ctx, '删除账号');
    return ctx.accounts.remove(p.userId);
  }),
  define('qr.generate', 'accounts', '生成登录二维码', {}, async (ctx) => {
    const { unikey } = await ctx.netease.qrKey();
    const qr = await ctx.netease.qrCreate(unikey);
    return { ok: true, data: { unikey, qrimg: qr.qrimg, qrurl: qr.qrurl } };
  }),
  define('qr.check', 'accounts', '轮询扫码状态', {
    unikey: s('二维码 unikey', { required: true }),
  }, async (ctx, p) => {
    const result = await ctx.netease.qrCheck(p.unikey);
    if (result.success && result.cookie) {
      try {
        const st = await ctx.netease.loginStatus(result.cookie);
        if (st.loggedIn) {
          ctx.accounts.upsert({ userId: st.userId, nickname: st.nickname, vipType: st.vipType, cookie: result.cookie });
          ctx.accounts.setActive(st.userId);
          result.account = { userId: st.userId, nickname: st.nickname };
        }
      } catch (e) { /* 登记失败不影响登录本身 */ }
    }
    return { ok: true, data: result };
  }),
];
