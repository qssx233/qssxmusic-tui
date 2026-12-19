'use strict';
/** ops/qishui/* —— 汽水音乐扫码登录（二维码 / 轮询 / 状态 / 退出） */
const { define, s } = require('../_helpers');

module.exports = [
  define('qishui.qrGenerate', 'qishui', '生成汽水登录二维码', {}, async (ctx) => {
    const data = await ctx.qishui.authQrcode();
    return { ok: true, data };
  }),
  define('qishui.qrCheck', 'qishui', '轮询汽水扫码状态', {
    token: s('二维码 token', { required: true, nonEmpty: true }),
  }, async (ctx, p) => {
    const data = await ctx.qishui.authCheck(p.token);
    return { ok: true, data };
  }),
  define('qishui.loginStatus', 'qishui', '汽水登录状态', {}, async (ctx) => {
    const data = await ctx.qishui.loginStatus();
    return { ok: true, data };
  }),
  define('qishui.logout', 'qishui', '退出汽水登录', {}, (ctx) => {
    const data = ctx.qishui.logout();
    return { ok: true, data };
  }),
];
