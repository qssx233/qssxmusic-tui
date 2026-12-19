'use strict';
/**
 * 前端长列表 keyed 更新（public/js/list-view.js）
 *
 * 旧写法每次搜索/筛选都 `list.innerHTML = items.map(...).join('')`：
 * 几百行 DOM 全量销毁重建，勾选状态、滚动位置、正在播放的高亮都会闪一下。
 * 这里按 key 复用已有节点：只新增/删除变化的那些，顺序用 insertBefore 调整。
 *
 * 同时作为 ES module 提供具名导出（public/js/list-view.module.js 会 re-export），
 * 现有 classic 脚本通过 window.KeyedList 取用它，逐步迁移时不破坏共享全局。
 */
(function (global) {
  const SLOT = 'data-kv-slot';
  const KEY = 'data-kv-key';

  function setSlot(container, name, html) {
    const want = html || '';
    let el = container.querySelector(`:scope > [${SLOT}="${name}"]`);
    if (!want) {
      if (el) el.remove();
      return null;
    }
    if (!el) {
      el = document.createElement('div');
      el.setAttribute(SLOT, name);
      container.prepend(el);
    }
    if (el.innerHTML !== want) el.innerHTML = want;
    return el;
  }

  function htmlToElement(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = String(html == null ? '' : html).trim();
    return tpl.content.firstElementChild;
  }

  function sameAttrs(el, fresh) {
    const a = [...el.attributes].filter((x) => x.name !== KEY).map((x) => `${x.name}=${x.value}`).sort().join('|');
    const b = [...fresh.attributes].map((x) => `${x.name}=${x.value}`).sort().join('|');
    return a === b;
  }

  /**
   * @param {Element} container 列表容器
   * @param {Array} items 数据
   * @param {object} opts { key(item,i), render(item,oldEl), headerHtml, footerHtml }
   * @returns {{added:number, reused:number, removed:number}}
   */
  function patch(container, items, opts = {}) {
    if (!container) return { added: 0, reused: 0, removed: 0 };
    const list = Array.isArray(items) ? items : [];
    const getKey = typeof opts.key === 'function' ? opts.key : (x, i) => String(i);
    const render = typeof opts.render === 'function' ? opts.render : (x) => String(x);
    const head = setSlot(container, 'head', opts.headerHtml || '');
    const foot = setSlot(container, 'foot', opts.footerHtml || '');

    const old = new Map();
    for (const el of container.children) {
      if (el instanceof Element && el.hasAttribute(KEY)) old.set(el.getAttribute(KEY), el);
    }
    const keys = new Set();
    let added = 0;
    let reused = 0;
    const rows = [];
    list.forEach((item, i) => {
      const key = String(getKey(item, i));
      keys.add(key);
      let el = old.get(key);
      const fresh = htmlToElement(render(item, el));
      if (!el || !fresh) {
        el = fresh || document.createElement('div');
        added++;
      } else {
        if (!sameAttrs(el, fresh)) {
          for (const attr of [...el.attributes]) if (attr.name !== KEY) el.removeAttribute(attr.name);
          for (const attr of fresh.attributes) el.setAttribute(attr.name, attr.value);
        }
        if (el.innerHTML !== fresh.innerHTML) el.innerHTML = fresh.innerHTML;
        reused++;
      }
      el.setAttribute(KEY, key);
      rows.push(el);
    });
    let removed = 0;
    for (const [key, el] of old) {
      if (!keys.has(key)) { el.remove(); removed++; }
    }
    // 只移动不在正确位置的节点，避免每次都 trigger 全部重排
    let cursor = head ? head.nextSibling : container.firstChild;
    for (const el of rows) {
      if (cursor !== el) container.insertBefore(el, cursor);
      else cursor = cursor.nextSibling;
    }
    return { added, reused, removed };
  }

  const api = { patch };
  global.KeyedList = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
