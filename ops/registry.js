'use strict';
/**
 * 操作注册表（ops/registry.js）—— WebUI 与 CLI/TUI 共用的「单一事实源」。
 *
 * 每个操作只在这里定义一次：参数 schema（供 HTTP 校验 / CLI 解析 / 帮助 / 补全 / 文档）
 * + 业务编排 run(ctx, params)。HTTP 路由与 CLI 命令都只是薄壳：
 *   取参 → registry.run(name, params) → 格式化输出。
 *
 * 统一返回约定：{ ok, data, error, code, hint }
 *   - op.run 可以返回任意数据（当作 data），也可以返回 { ok, data, error, code, hint } 自描述结果；
 *     后者会按字段原样透传，便于个别操作给出业务级失败（如「记录不存在」）。
 */
const SCHEMA_TYPES = new Set(['string', 'number', 'boolean', 'object', 'array', 'any']);

/** 校验并规整单个参数；返回 { ok, value } 或 { ok:false, error, field } */
function coerceField(name, spec, raw) {
  if (raw === undefined) {
    if (spec.required) return { ok: false, field: name, error: `缺少参数 ${name}${spec.desc ? `（${spec.desc}）` : ''}` };
    if (spec.default !== undefined) return { ok: true, value: typeof spec.default === 'function' ? spec.default() : spec.default };
    return { ok: true, value: undefined };
  }
  const type = spec.type || 'any';
  if (!SCHEMA_TYPES.has(type)) return { ok: false, field: name, error: `操作定义错误：未知参数类型 ${type}` };
  let v = raw;
  if (type === 'string') {
    if (typeof v === 'number' || typeof v === 'boolean') v = String(v);
    if (typeof v !== 'string') return { ok: false, field: name, error: `参数 ${name} 需要文本` };
    if (spec.trim !== false) v = v.trim();
    if (spec.maxLen != null && v.length > spec.maxLen) return { ok: false, field: name, error: `参数 ${name} 过长（最多 ${spec.maxLen} 字符）` };
    if (spec.nonEmpty && !v) return { ok: false, field: name, error: `参数 ${name} 不能为空` };
  } else if (type === 'number') {
    if (typeof v === 'string' && v.trim() !== '') v = Number(v);
    if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, field: name, error: `参数 ${name} 需要数字` };
    if (spec.integer && !Number.isInteger(v)) return { ok: false, field: name, error: `参数 ${name} 需要整数` };
    if (spec.min != null && v < spec.min) return { ok: false, field: name, error: `参数 ${name} 不能小于 ${spec.min}` };
    if (spec.max != null && v > spec.max) return { ok: false, field: name, error: `参数 ${name} 不能大于 ${spec.max}` };
  } else if (type === 'boolean') {
    if (v === 'true' || v === 1 || v === '1') v = true;
    else if (v === 'false' || v === 0 || v === '0') v = false;
    if (typeof v !== 'boolean') return { ok: false, field: name, error: `参数 ${name} 需要布尔值` };
  } else if (type === 'array') {
    if (!Array.isArray(v)) return { ok: false, field: name, error: `参数 ${name} 需要数组` };
    if (spec.minItems != null && v.length < spec.minItems) return { ok: false, field: name, error: `参数 ${name} 至少 ${spec.minItems} 项` };
  } else if (type === 'object') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, field: name, error: `参数 ${name} 需要对象` };
  }
  if (spec.enum && !spec.enum.includes(v)) {
    return { ok: false, field: name, error: `参数 ${name} 只能是 ${spec.enum.join(' / ')}（收到 ${JSON.stringify(raw)}）` };
  }
  return { ok: true, value: v };
}

/** 对象或点号字符串转成嵌套对象：{ 'ui.tui.clock': false } → { ui: { tui: { clock: false } } } */
function setNested(target, parts, value) {
  let node = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!node[parts[i]] || typeof node[parts[i]] !== 'object') node[parts[i]] = {};
    node = node[parts[i]];
  }
  node[parts[parts.length - 1]] = value;
}
function expandPatch(patch) {
  if (!patch || typeof patch !== 'object') return {};
  const out = {};
  const deepMerge = (dst, src) => {
    for (const [k, v] of Object.entries(src)) {
      if (v === undefined) continue;
      if (k.includes('.')) {
        const parts = k.split('.').map((x) => x.trim()).filter(Boolean);
        setNested(dst, parts, v);
      } else if (v && typeof v === 'object' && !Array.isArray(v) && dst[k] && typeof dst[k] === 'object' && !Array.isArray(dst[k])) {
        // 保留一层嵌套里的点号键展开（如 { ui: { 'tui.clock': false } }）
        deepMerge(dst[k], v);
      } else {
        dst[k] = v;
      }
    }
  };
  deepMerge(out, patch);
  return out;
}

function validateParams(schema, params) {
  const src = params && typeof params === 'object' ? params : {};
  const out = {};
  for (const [name, spec] of Object.entries(schema || {})) {
    const r = coerceField(name, spec, src[name]);
    if (!r.ok) return r;
    if (r.value !== undefined) out[name] = r.value;
  }
  return { ok: true, value: out };
}

/** 注册表 */
function createRegistry(ctx) {
  const ops = new Map();

  function define(def) {
    if (!def || typeof def.name !== 'string' || !def.name) throw new Error('ops.define 需要 name');
    if (typeof def.run !== 'function') throw new Error(`操作 ${def.name} 缺少 run()`);
    if (ops.has(def.name)) throw new Error(`操作重复注册：${def.name}`);
    ops.set(def.name, {
      name: def.name,
      domain: def.domain || def.name.split('.')[0],
      title: def.title || '',
      desc: def.desc || '',
      params: def.params || {},
      run: def.run,
      cli: def.cli || null,
    });
    return def;
  }

  /** 仅描述、不执行 */
  function describe(name) {
    const op = ops.get(name);
    if (!op) return null;
    return { name: op.name, domain: op.domain, title: op.title, desc: op.desc, params: op.params, cli: op.cli };
  }

  function list() {
    return [...ops.values()].map((op) => ({ name: op.name, domain: op.domain, title: op.title, desc: op.desc }));
  }

  /**
   * 执行操作，永远返回 { ok, data?, error?, code?, hint? }，不向调用方抛异常。
   * @param {string} name @param {object} [params]
   */
  /**
   * 给操作打链路标记：显式传来的 reqId 优先，否则沿用 HTTP 请求上下文里的 reqId；
   * songId 也一并透传。这样业务 logger.child(...).info() 不必知道 reqId 的存在。
   */
  function withOpTrace(name, params, fn) {
    const log = ctx && ctx.logger;
    if (!log || !log.runWith) return fn();
    const current = typeof log.currentContext === 'function' ? log.currentContext() : {};
    const trace = {
      op: name,
      reqId: (params && params.reqId) || current.reqId || '',
      songId: (params && (params.songId || (params.song && params.song.id))) || current.songId || '',
    };
    return log.runWith(trace, fn);
  }

  async function run(name, params = {}) {
    const op = ops.get(name);
    if (!op) return { ok: false, error: `未知操作：${name}`, code: 'OP_NOT_FOUND' };
    const checked = validateParams(op.params, params);
    if (!checked.ok) return { ok: false, error: checked.error, code: 'EINVAL', hint: `参数 ${checked.field || ''} 不合法` };
    try {
      const result = await withOpTrace(name, params, () => op.run(ctx, checked.value));
      return normalizeResult(result);
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e), code: (e && e.code) || 'EOP', hint: e && e.hint };
    }
  }

  /** 同步版（仅用于纯同步操作，如 config.set；遇到异步操作直接报错） */
  function runSync(name, params = {}) {
    const op = ops.get(name);
    if (!op) return { ok: false, error: `未知操作：${name}`, code: 'OP_NOT_FOUND' };
    const checked = validateParams(op.params, params);
    if (!checked.ok) return { ok: false, error: checked.error, code: 'EINVAL', hint: `参数 ${checked.field || ''} 不合法` };
    try {
      const result = withOpTrace(name, params, () => op.run(ctx, checked.value));
      if (result && typeof result.then === 'function') {
        return { ok: false, error: `操作 ${name} 是异步的，请用 ops.run()`, code: 'EASYNC' };
      }
      return normalizeResult(result);
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e), code: (e && e.code) || 'EOP', hint: e && e.hint };
    }
  }

  return { define, run, runSync, describe, list, has: (n) => ops.has(n), ctx };
}

/** 统一结果形状：op 返回自描述对象则原样透传，否则包成 { ok:true, data } */
function normalizeResult(result) {
  if (result && typeof result === 'object' && typeof result.ok === 'boolean') return result;
  return { ok: true, data: result === undefined ? null : result };
}

module.exports = { createRegistry, validateParams, expandPatch, setNested };
