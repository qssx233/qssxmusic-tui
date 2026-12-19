/**
 * ES module 入口（public/js/list-view.module.mjs）
 * 经典脚本里已挂好 window.KeyedList；这里只做具名导出，供后续 ES module 脚本 import。
 */
const impl = (typeof window !== 'undefined' && window.KeyedList) || {};
export const patch = impl.patch;
export default impl;
