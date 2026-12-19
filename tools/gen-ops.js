#!/usr/bin/env node
'use strict';
/**
 * 从 ops 注册表的参数 schema 生成操作参考文档 docs/ops.md（元数据驱动文档）。
 *   node tools/gen-ops.js          重新生成并写入 docs/ops.md
 *   node tools/gen-ops.js --check  只校验 docs/ops.md 是否与注册表一致（过期退出码 1）
 *   npm run docs:ops
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'ops.md');
const CLI_OUT = path.join(ROOT, 'docs', 'ops-cli.md');
const API_OUT = path.join(ROOT, 'docs', 'api.md');
const API_START = '<!-- ops-schema:start -->';
const API_END = '<!-- ops-schema:end -->';

const TYPE_TEXT = { string: '文本', number: '数字', boolean: '布尔', object: '对象', array: '数组', any: '任意' };

function renderParams(params) {
  const entries = Object.entries(params || {});
  if (!entries.length) return ['无参数。', ''];
  const lines = ['| 参数 | 类型 | 必填 | 默认 | 约束 / 说明 |', '|---|---|---|---|---|'];
  for (const [name, spec] of entries) {
    const type = TYPE_TEXT[spec.type || 'any'] || spec.type || 'any';
    const req = spec.required ? '是' : '否';
    const def = spec.default === undefined ? '' : '`' + JSON.stringify(spec.default) + '`';
    const rules = [];
    if (spec.enum) rules.push(`可选值：${spec.enum.map((x) => `\`${x}\``).join(' / ')}`);
    if (spec.min != null) rules.push(`最小 ${spec.min}`);
    if (spec.max != null) rules.push(`最大 ${spec.max}`);
    if (spec.minItems != null) rules.push(`至少 ${spec.minItems} 项`);
    if (spec.nonEmpty) rules.push('不能为空');
    if (spec.maxLen != null) rules.push(`最多 ${spec.maxLen} 字符`);
    if (spec.integer) rules.push('整数');
    if (spec.desc) rules.push(spec.desc);
    lines.push(`| \`${name}\` | ${type} | ${req} | ${def || '—'} | ${rules.join('；') || '—'} |`);
  }
  lines.push('');
  return lines;
}

function renderOpsDoc(ctx) {
  const ops = ctx.ops.list().map((o) => ctx.ops.describe(o.name));
  const lines = [
    '# ops 操作参考（自动生成，请勿手改）',
    '',
    '> 由 `tools/gen-ops.js` 从 `ops/` 注册表的参数 schema 生成；',
    '> 修改操作定义后运行 `npm run docs:ops` 更新，`npm run doctor` 会检查是否过期。',
    '',
    `当前共 **${ops.length}** 个操作。返回统一为 \`{ ok, data, error, code, hint }\`：`,
    '`ok=true` 时业务数据在 `data`；失败时 `error` 为原因、`code` 为错误码（如 `EINVAL` / `OP_NOT_FOUND`）。',
    '',
    '## 一览',
    '',
    '| 操作 | 域 | 说明 | 对应 CLI 命令 |',
    '|---|---|---|---|',
  ];
  for (const op of ops) {
    const cli = op.cli ? (Array.isArray(op.cli) ? op.cli : [op.cli]).map((c) => `\`/${c}\``).join(' / ') : '—';
    lines.push(`| \`${op.name}\` | ${op.domain} | ${op.title}${op.desc ? `：${op.desc}` : ''} | ${cli} |`);
  }
  lines.push('');
  const domains = [...new Set(ops.map((o) => o.domain))];
  for (const d of domains) {
    lines.push(`## ${d}`, '');
    for (const op of ops.filter((o) => o.domain === d)) {
      lines.push(`### \`${op.name}\` — ${op.title}`, '');
      if (op.desc) lines.push(op.desc, '');
      const cli = op.cli ? (Array.isArray(op.cli) ? op.cli : [op.cli]).map((c) => `\`/${c}\``).join('、') : '';
      if (cli) lines.push(`对应 CLI 命令：${cli}`, '');
      lines.push(...renderParams(op.params));
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n') + '\n';
}

/** docs/ops-cli.md：CLI 命令 ↔ ops 参数对照（帮助/Tab 补全都读同一 schema） */
function renderOpsCliDoc(ctx) {
  const ops = ctx.ops.list().map((o) => ctx.ops.describe(o.name));
  const byCmd = new Map();
  for (const op of ops) {
    const cmds = op.cli ? (Array.isArray(op.cli) ? op.cli : [op.cli]) : [];
    for (const cmd of cmds) {
      if (!byCmd.has(cmd)) byCmd.set(cmd, []);
      byCmd.get(cmd).push(op);
    }
  }
  const lines = [
    '# CLI 参数与 ops schema 对照（自动生成，请勿手改）',
    '',
    '> 由 `tools/gen-ops.js` 从 ops 注册表生成。`/help <命令>` 的补充参数卡和 Tab 补全的选项，',
    '> 运行时也读这份 schema；新增参数只需改 `ops/`，无需三处手抄。',
    '',
    `当前 **${byCmd.size}** 条 CLI 命令关联了 **${ops.filter((o) => o.cli).length}** 个 op。`,
    '',
    '| CLI 命令 | ops 操作 | 参数 |',
    '|---|---|---|',
  ];
  for (const [cmd, list] of [...byCmd.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const names = list.map((o) => `\`${o.name}\``).join(' / ');
    const params = [...new Set(list.flatMap((o) => Object.keys(o.params || {})))].map((p) => `\`${p}\``).join(' ');
    lines.push(`| \`/${cmd}\` | ${names} | ${params || '—'} |`);
  }
  lines.push('', '## 参数明细', '');
  for (const [cmd, list] of [...byCmd.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`### \/${cmd}`, '');
    for (const op of list) {
      lines.push(`- \`${op.name}\` — ${op.title || op.desc}`, '');
      lines.push(...renderParams(op.params));
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n') + '\n';
}

/** docs/api.md 里的 ops 自省章节：只替换标记之间，手动内容不碰 */
function renderApiSection(ctx) {
  const ops = ctx.ops.list().map((o) => ctx.ops.describe(o.name));
  const lines = [
    API_START,
    '### ops 注册表参数（自动生成，请勿手改本节）',
    '',
    `共 **${ops.length}** 个操作。程序化调用：\`nm.ops.run(name, params)\`；HTTP 自省：\`GET /api/ops\`。`,
    '统一返回 `{ ok, data, error, code, hint }`；\`reqId\` 可从 params 显式传入，缺省沿用当前 HTTP 请求的 `X-Request-Id`。',
    '',
    '| 操作 | 域 | 参数 |',
    '|---|---|---|',
  ];
  for (const op of ops) {
    const ps = Object.entries(op.params || {}).map(([k, v]) => `\`${k}\`${v.required ? '*' : ''}`).join(' ') || '—';
    lines.push(`| \`${op.name}\` | ${op.domain} | ${ps} |`);
  }
  lines.push(API_END);
  return lines.join('\n');
}

function injectApiSection(text, section) {
  const i = text.indexOf(API_START);
  const j = text.indexOf(API_END);
  if (i >= 0 && j > i) return text.slice(0, i) + section + text.slice(j + API_END.length);
  return text.replace(/\s*$/, '') + '\n\n' + section + '\n';
}

if (require.main === module) {
  const { createApp } = require(path.join(ROOT, 'app.js'));
  const ctx = createApp();
  const text = renderOpsDoc(ctx);
  const cliText = renderOpsCliDoc(ctx);
  const apiSection = renderApiSection(ctx);
  const checkOnly = process.argv.includes('--check');
  if (checkOnly) {
    let cur = '';
    let curCli = '';
    let curApi = '';
    try { cur = fs.readFileSync(OUT, 'utf8'); } catch (e) { /* 不存在 */ }
    try { curCli = fs.readFileSync(CLI_OUT, 'utf8'); } catch (e) { /* 不存在 */ }
    try { curApi = fs.readFileSync(API_OUT, 'utf8'); } catch (e) { /* 不存在 */ }
    const bad = [];
    if (cur !== text) bad.push('docs/ops.md');
    if (curCli !== cliText) bad.push('docs/ops-cli.md');
    if (!curApi.includes(apiSection)) bad.push('docs/api.md 的 ops-schema 章节');
    if (bad.length) {
      console.error(`${bad.join('、')} 已过期，请运行 npm run docs:ops 重新生成`);
      process.exitCode = 1;
    } else {
      console.log('docs/ops.md、docs/ops-cli.md、docs/api.md 与 ops 注册表一致');
    }
  } else {
    fs.writeFileSync(OUT, text, 'utf8');
    fs.writeFileSync(CLI_OUT, cliText, 'utf8');
    if (fs.existsSync(API_OUT)) fs.writeFileSync(API_OUT, injectApiSection(fs.readFileSync(API_OUT, 'utf8'), apiSection), 'utf8');
    console.log(`已生成 ${path.relative(ROOT, OUT)}（${ctx.ops.list().length} 个操作）`);
    console.log(`已生成 ${path.relative(ROOT, CLI_OUT)} 并更新 ${path.relative(ROOT, API_OUT)}`);
  }
}

module.exports = { renderOpsDoc, renderOpsCliDoc, renderApiSection, injectApiSection, renderParams, OUT, CLI_OUT, API_OUT };
