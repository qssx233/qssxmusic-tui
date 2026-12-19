'use strict';
/**
 * 私人FM推送单测（tests/unit/fm.test.js）
 *
 * 覆盖 lib/fm.js（FmPusher）的核心行为：
 *  - start()：拉一批入列（去重）+ 开启续推 + 关列表循环 + 从新推第一首起播；
 *  - ensure()：队列「还没播到的歌」不足阈值时自动补，补够即停；
 *  - 连续全是重复歌时停止本轮续推（不无限刷接口）；
 *  - 播到队尾（end）时补一批并接着播；
 *  - disable() 只关续推，队列不动；
 *  - 状态持久化：重启（新建实例）后续推开关恢复。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const ROOT = path.resolve(__dirname, '..', '..');
const { FmPusher } = require(path.join(ROOT, 'lib/fm'));

function makeSong(i) {
  return { id: `900000${i}`, name: `FM 曲 ${i}`, artistText: '歌手', artists: ['歌手'], duration: 200000 };
}

/** 假队列：只实现 FmPusher 用到的接口（add/upcomingCount/length/play/setLoop + change/end 事件） */
function makeQueue(items = []) {
  const q = new EventEmitter();
  q.items = items.map((s) => ({ uid: `${s.id}@1`, song: s }));
  q.index = -1;
  q.loop = true;
  q.length = () => q.items.length;
  q.upcomingCount = () => (q.index < 0 ? q.items.length : q.items.length - q.index - 1);
  q.add = (songs, opts = {}) => {
    const dedupe = !opts || opts.dedupe !== false;
    const seen = new Set(q.items.map((it) => String(it.song.id)));
    const fresh = songs.filter((s) => !(dedupe && seen.has(String(s.id))));
    // 与真实队列一致：没有新歌就不发 change（否则会触发多余的续推轮次）
    if (!fresh.length) return { added: 0, skipped: songs.length, total: q.items.length };
    const at = q.items.length;
    q.items.push(...fresh.map((s) => ({ uid: `${s.id}@2`, song: s })));
    q.emit('change');
    return { added: fresh.length, skipped: songs.length - fresh.length, total: q.items.length, at };
  };
  q.play = async (i) => { q.index = i; q.emit('change'); return { ok: true, index: i, total: q.items.length }; };
  q.setLoop = (v) => { q.loop = !!v; return { loop: q.loop }; };
  return q;
}

/**
 * 假数据源：默认无限新歌（每次调用给 3 首没推过的）；
 * 传 songsPool 则固定从池里按批给（用来模拟「FM 只会重复这几首」）。
 */
function makeDeps({ songsPool, queue, dir } = {}) {
  let calls = 0;
  let seq = 0;
  const netease = {
    async personalFm() {
      calls++;
      if (songsPool) {
        const idx = (calls - 1) * 3;
        return { songs: songsPool.slice(idx, idx + 3) };
      }
      return { songs: [makeSong(100000 + ++seq), makeSong(100000 + ++seq), makeSong(100000 + ++seq)] };
    },
  };
  return { netease, queue: queue || makeQueue(), config: { DATA_DIR: dir || fs.mkdtempSync(path.join(os.tmpdir(), 'fmtest-')) }, _calls: () => calls };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

test('start：入列去重 + 开续推 + 关列表循环 + 从新推第一首起播', async () => {
  const pool = Array.from({ length: 12 }, (_, i) => makeSong(i + 1));
  const deps = makeDeps({ songsPool: pool });
  const fm = new FmPusher(deps);
  const r = await fm.start({ play: true });
  assert.strictEqual(r.added, 3);
  assert.strictEqual(r.index, 0);
  assert.strictEqual(r.total, 3);
  assert.strictEqual(fm.isEnabled(), true);
  assert.strictEqual(deps.queue.index, 0);           // 起播的是新推的第一首
  assert.strictEqual(deps.queue.loop, false);        // FM 不绕回队首
  assert.ok(fm.status().totalPushed >= 3);
});

test('ensure：队列待播不足阈值自动补，补够即停', async () => {
  // 9 首歌，播到第 8 首（index=7）→ 待播 1 首 < 阈值 2
  const pool = Array.from({ length: 30 }, (_, i) => makeSong(i + 1));
  const q = makeQueue(pool.slice(0, 9));
  q.index = 7;
  // 数据源默认给无限新歌（固定池会撞上队列里已有的前 9 首）
  const deps = makeDeps({ queue: q });
  const fm = new FmPusher(deps);
  fm.enable();
  const before = q.length();
  q.emit('change');                                   // 切歌等任何队列变化
  await tick();
  assert.ok(q.length() > before, '应自动续推新歌');
  assert.ok(q.upcomingCount() >= 2, '补到阈值后应停');
  // 再触发一次：已够，不再拉
  const len = q.length();
  q.emit('change');
  await tick();
  assert.strictEqual(q.length(), len);
});

test('ensure：拉到的全是队列里已有的歌 → 本轮续推停止，不死循环', async () => {
  const same = [makeSong(1), makeSong(2), makeSong(3)];
  const q = makeQueue(same.slice());
  q.index = 2;                                        // 待播 0，但 FM 只会重复这 3 首
  const deps = makeDeps({ songsPool: same, queue: q });
  const fm = new FmPusher(deps);
  fm.enable();
  q.emit('change');
  await tick();
  await tick();
  assert.strictEqual(q.length(), 3, '全是重复不应入列');
  assert.ok(deps._calls() <= 4, '不应无限刷接口');
});

test('队尾（end）：补一批并接着播新推的第一首', async () => {
  const pool = Array.from({ length: 12 }, (_, i) => makeSong(i + 1));
  const q = makeQueue(pool.slice(0, 3));
  q.index = 2;                                        // 播到最后一首，loop 已关
  q.loop = false;
  const deps = makeDeps({ songsPool: pool, queue: q });
  const fm = new FmPusher(deps);
  fm.enable();
  q.emit('end', { reason: 'no-more' });
  await tick();
  assert.ok(q.length() > 3, '队尾应续推');
  assert.strictEqual(q.index, 3, '应接着播新推的第一首');
});

test('disable：只关续推，队列不动', async () => {
  const pool = Array.from({ length: 30 }, (_, i) => makeSong(i + 1));
  const q = makeQueue(pool.slice(0, 9));
  q.index = 8;                                        // 待播 0
  const deps = makeDeps({ songsPool: pool, queue: q });
  const fm = new FmPusher(deps);
  fm.enable();
  fm.disable();
  const len = q.length();
  q.emit('change');
  q.emit('end', { reason: 'no-more' });
  await tick();
  assert.strictEqual(fm.isEnabled(), false);
  assert.strictEqual(q.length(), len, '关闭后不应再推');
});

test('持久化：enabled 状态写盘，新实例恢复', async () => {
  const deps = makeDeps({});
  const fm = new FmPusher(deps);
  fm.enable();
  assert.ok(fs.existsSync(path.join(deps.config.DATA_DIR, 'fm.json')));
  const fm2 = new FmPusher(deps);
  assert.strictEqual(fm2.isEnabled(), true);
});

test('帮助与补全：/fm 在常用 /help、参数卡、Tab 补全里都有', () => {
  const catalog = require(path.join(ROOT, 'lib/cli/catalog'));
  // 常用 /help（HELP_GROUPS）里有 /fm 一行（不是只在 /help all 的「更多」里）
  assert.ok(catalog.HELP_GROUPS.some((g) => g.items.some((it) => it[0].startsWith('/fm'))));
  // 详情卡：带 add / status / off 子命令说明
  const doc = catalog.COMMAND_DOCS.fm;
  assert.ok(doc && /\/fm/.test(doc.usage));
  assert.ok(doc.opts.some((o) => o[0].startsWith('add')));
  assert.ok(doc.opts.some((o) => o[0].startsWith('off')));
  // 别名 + Tab 补全
  assert.strictEqual(catalog.COMMAND_ALIAS.pfm, 'fm');
  const meta = catalog.COMPLETION_META.find((m) => m.name === 'fm');
  assert.ok(meta && ['add', 'status', 'off'].every((x) => meta.subs.includes(x)));
});
