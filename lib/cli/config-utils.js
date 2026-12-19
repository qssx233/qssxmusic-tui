'use strict';
/**
 * 配置键路径工具（lib/cli/config-utils.js）
 *
 * `/config get|set` 的点号路径解析、按 DEFAULTS 做类型/枚举/范围校验、嵌套写入与敏感字段脱敏。
 * 与 commands.js 解耦，方便单测；报错信息就是用户看到的提示。
 */
const theme = require('./theme');
const { QUALITY_LEVELS, LEVEL_VALUES, TUI_RULES } = require('./catalog');
const { damerau } = require('./correct');

/** 收集 DEFAULTS 里所有叶子路径（用于配置键纠错提示） */
function collectConfigPaths(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj || {})) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) collectConfigPaths(v, p, out);
    else out.push(p);
  }
  return out;
}

/** 沿 DEFAULTS 解析配置键（顶层或点号路径）：返回 { def, parts, path } 或 { error } */
function configPathInfo(defaults, dotted) {
  const raw = String(dotted == null ? '' : dotted).trim();
  const parts = raw.split('.').map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return { error: '配置键不能为空' };
  let node = defaults;
  let ok = true;
  for (const part of parts) {
    if (!node || typeof node !== 'object' || !(part in node)) { ok = false; break; }
    node = node[part];
  }
  if (!ok) {
    const joined = parts.join('.');
    const all = collectConfigPaths(defaults);
    const lj = joined.toLowerCase();
    const last = parts[parts.length - 1].toLowerCase();
    const maxD = last.length >= 6 ? 2 : 1;
    // 先找同段名的（编辑距离最近、层级最少的优先），再退回到整串相似的
    const near = all.find((x) => x.toLowerCase() === lj)
      || all.filter((x) => damerau(x.split('.').pop().toLowerCase(), last) <= maxD)
        .sort((a, b) => a.split('.').length - b.split('.').length)[0]
      || all.find((x) => damerau(x.toLowerCase(), lj) <= 2)
      || '';
    return { error: `未知配置键「${raw}」${near ? `（是想写 ${near}？）` : ''}` };
  }
  return { def: node, parts, path: parts.join('.') };
}

/** 按 DEFAULTS 的形状校验/转换一个配置值；不合法就抛错（带可读原因） */
function coerceConfigValue(path, def, val, rawItem) {
  const show = rawItem != null ? rawItem : `${path}=${val}`;
  if (Array.isArray(def)) throw new Error(`${path} 是一个列表配置，不能用单个值改（请改 data/config.json，或用专用命令）`);
  if (def && typeof def === 'object') throw new Error(`${path} 是一组配置，请写到更细的键（例：${path}.xxx，/config get ${path} 可看全部子项）`);
  if (typeof def === 'boolean') {
    if (val === 1 || val === 0) val = !!val;
    if (typeof val !== 'boolean') throw new Error(`${path} 只能是 true / false（收到「${show}」）`);
  } else if (typeof def === 'number') {
    if (typeof val !== 'number' || !Number.isFinite(val)) throw new Error(`${path} 需要数字（收到「${show}」）`);
  } else if (typeof def === 'string') {
    if (typeof val !== 'string') throw new Error(`${path} 需要文本（收到「${show}」）`);
  }
  // 枚举 / 范围校验
  if (path === 'quality' || path === 'preview.quality') {
    if (!QUALITY_LEVELS.includes(String(val))) throw new Error(`未知音质「${val}」（可选 ${QUALITY_LEVELS.join(' / ')}）`);
  } else if (path === 'log.level') {
    if (!LEVEL_VALUES.includes(String(val).toLowerCase())) throw new Error(`未知日志级别「${val}」（可选 ${LEVEL_VALUES.join(' / ')}）`);
    val = String(val).toLowerCase();
  } else if (path === 'ui.cliTheme') {
    const names = theme.list();
    if (!names.includes(String(val).toLowerCase())) throw new Error(`未知配色预设「${val}」（可选 ${names.join(' / ')}）`);
    val = String(val).toLowerCase();
  } else if (path === 'ui.webTheme') {
    const names = require('../web-themes').names();
    if (!names.includes(String(val))) throw new Error(`未知网页配色「${val}」（可选 ${names.join(' / ')}）`);
  } else if (path === 'ui.glass') {
    if (!['solid', 'soft', 'standard', 'clear'].includes(String(val))) throw new Error(`ui.glass 只能是 solid / soft / standard / clear`);
  } else if (path === 'appPort' || path === 'preview.amll.port') {
    if (!Number.isInteger(val) || val < 0 || val > 65535) throw new Error(`${path} 需是 0~65535 的整数（收到 ${val}）`);
  } else if (path === 'log.maxEntries') {
    if (!Number.isInteger(val) || val < 200 || val > 20000) throw new Error(`log.maxEntries 需是 200~20000 的整数（收到 ${val}）`);
  } else if (path.startsWith('ui.tui.')) {
    const rule = TUI_RULES[path.slice(7)];
    if (rule && rule.type === 'number') {
      if (!Number.isInteger(val) || val < rule.min || val > rule.max) throw new Error(`${path} 需是 ${rule.min}~${rule.max} 的整数（收到 ${val}）`);
    }
  }
  return val;
}

/** 把一个点号路径 patch 写进嵌套对象（如 ['ui','tui','clock'] → { ui: { tui: { clock } } }） */
function setNested(target, parts, value) {
  let node = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!node[parts[i]] || typeof node[parts[i]] !== 'object') node[parts[i]] = {};
    node = node[parts[i]];
  }
  node[parts[parts.length - 1]] = value;
}

/** 配置值脱敏：cookie/token/密钥类字段只显示 ***，不把登录态打进日志 */
function maskConfigValue(key, value) {
  if (/(cookie|token|spdc|secret|password|passwd)/i.test(String(key))) {
    return value ? '***（已设置）' : '';
  }
  if (Array.isArray(value)) return value.map((v, i) => maskConfigValue(i, v));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = maskConfigValue(k, v);
    return out;
  }
  return value;
}


module.exports = {
  collectConfigPaths, configPathInfo, coerceConfigValue, setNested, maskConfigValue,
};
