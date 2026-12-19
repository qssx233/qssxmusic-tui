/**
 * 歌词规范化 / 清洗 / 偏移校准。
 *
 * 解决的问题（下载到的 .lrc 在播放器里"时间戳对不上"）：
 *  1. 网易偶尔在歌词尾部塞 [99:00.xx] 广告行，播放器会跳到 99 分钟，导致末尾乱序；
 *  2. 时间戳毫秒位数混用（2 位厘秒 / 3 位毫秒），部分播放器只认 2 位；
 *  3. 一行多个时间戳（[00:12.00][01:20.00]同一句），有的播放器只取第一个；
 *  4. "作词 : xxx / 制作人 : xxx" 这类元信息占着 00:00~00:02 的时间轴，一开场抢屏；
 *  5. [offset:+xxx] 标签各播放器支持不一，直接折算进时间戳更可靠；
 *  6. UNM 换源版本开头/结尾与官方版不同，需要整体平移做人工校准。
 */

// 匹配形如 [mm:ss]、[mm:ss.x]、[mm:ss.xx]、[mm:ss.xxx]、[mm:ss:xx]
const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
// LRC 头部标签
const META_TAG = /^\[(ti|ar|al|by|offset|re|ve|length)\s*:\s*(.*?)\]\s*$/i;

/** 把时间戳片段转成毫秒 */
function toMs(min, sec, frac) {
  const m = Number(min) || 0;
  const s = Number(sec) || 0;
  let ms = 0;
  if (frac !== undefined && frac !== null && frac !== '') {
    const f = String(frac);
    ms = f.length === 1 ? Number(f) * 100
      : f.length === 2 ? Number(f) * 10
        : Number(f.slice(0, 3));
  }
  return m * 60000 + s * 1000 + ms;
}

/** 毫秒 → [mm:ss.xx]（统一两位厘秒，兼容性最好） */
function toStamp(ms) {
  const v = Math.max(0, Math.round(ms / 10) * 10);
  const m = Math.floor(v / 60000);
  const s = Math.floor((v % 60000) / 1000);
  const cs = Math.floor((v % 1000) / 10);
  return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}]`;
}

/** 元信息行：作词/作曲/制作人/版权声明等，不属于歌词正文 */
const CREDIT_RE = /^\s*(?:中文|英文|日文|韩文)?(作词|作曲|填词|词|曲|编曲|制作人|监制|出品人?|发行公司|发行|混音|母带|录音师|录音|吉他|贝斯|鼓|钢琴|弦乐|和声|统筹|企划|策划|营销|宣传|设计|插画|配唱|人声|后期|文案|音乐监制|制作统筹|艺人统筹|版权运营)\s*[:：]/i;
/** 带括号的版权方行，如 "OP（原属词曲版权公司）：XXX" */
const CREDIT_BRACKET_RE = /^\s*(O[PS]|出品|发行|版权|录音|母带)\s*[（(][^）)]*[）)]\s*[:：]/i;
/** 开头的版权/声明类语句（不限冒号），仅在前 15 秒内判定，避免误伤正文 */
const CREDIT_LOOSE_RE = /(版权|授权|未经许可|不得翻唱|本作品|本歌曲|特别企划|版权公司)/;

/**
 * 署名行的通用特征：「标签 : 人名」，标签很短且含有制作类词。
 * 例："人声录音 : 张宇涵＠55TEC"、"弦乐录音监制 : 李朋"、"封面设计：加菲"、"音乐总监：陈伟伦"
 * 只在首尾区域启用，避免把正文里的"我说：..."误伤。
 */
const CREDIT_WORDS = /(制作|监制|总监|录音|混音|母带|编曲|作词|作曲|填词|词曲|出品|发行|统筹|企划|策划|营销|宣传|版权|授权|设计|插画|摄影|导演|制片|吉他|贝斯|钢琴|弦乐|管乐|和声|配唱|人声|后期|文案|美术|艺统|宣发|O[PS])/i;

/** 网易常见的尾部广告/推广行（即使时间戳正常也要丢） */
const PROMO_RE = /(本歌曲来自|网易音乐人|10亿现金激励|千亿流量扶持|合作：st\d+@|未经许可.*不得.*(翻唱|使用))/;

/** 判断一行文本是不是署名/声明，而不是歌词正文 */
function isCreditLine(content, atMs, totalMs) {
  if (CREDIT_RE.test(content) || CREDIT_BRACKET_RE.test(content)) return true;
  if (atMs < 15000 && CREDIT_LOOSE_RE.test(content)) return true;
  // 通用「标签 : 人名」特征（仅首尾 25 秒）
  const nearEdge = atMs <= 25000 || (totalMs > 60000 && atMs >= totalMs - 25000);
  if (nearEdge) {
    const m = content.match(/^(.{1,24}?)\s*[:：]\s*\S/);
    if (m && CREDIT_WORDS.test(m[1])) return true;
  }
  return false;
}

/**
 * 规范化一段 LRC。
 * @param {string} raw 原始歌词
 * @param {object} opts
 *   - offsetMs: 整体平移（正数=歌词延后，负数=提前）
 *   - dropCredits: 是否剥离作词/作曲等元信息行（默认 true）
 *   - maxMinutes: 超过这个分钟数的行直接丢弃（默认 60，用来干掉 [99:00] 广告）
 *   - keepEmpty: 是否保留空行（默认 true，空行用于清屏）
 * @returns {{lrc:string, lines:Array<{t:number,text:string}>, meta:object, offsetMs:number,
 *            credits:string[], dropped:{promo:number, credits:number, overflow:number, empty:number}}}
 */
function normalize(raw, opts = {}) {
  const offsetMs = Number(opts.offsetMs) || 0;
  const dropCredits = opts.dropCredits !== false;
  const maxMinutes = Number(opts.maxMinutes) || 60;
  const keepEmpty = opts.keepEmpty !== false;

  const text = String(raw || '').replace(/\r\n?/g, '\n');
  const meta = {};
  const credits = [];
  const dropped = { promo: 0, credits: 0, overflow: 0, empty: 0 };
  const rows = [];

  // 预扫描最大时间戳（判断"首尾区域"用，署名行通常只出现在开头/结尾）
  let totalMs = 0;
  let rawTextCount = 0;
  const scanRe = new RegExp(TIME_TAG.source, 'g');
  let sm;
  while ((sm = scanRe.exec(text)) !== null) {
    const v = toMs(sm[1], sm[2], sm[3]);
    if (v < maxMinutes * 60000 && v > totalMs) totalMs = v;
  }

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) { dropped.empty++; continue; }

    // 头部标签：收集，不进入正文
    const metaMatch = line.match(META_TAG);
    if (metaMatch) {
      meta[metaMatch[1].toLowerCase()] = metaMatch[2].trim();
      continue;
    }

    // 收集本行所有时间戳
    TIME_TAG.lastIndex = 0;
    const stamps = [];
    let m;
    while ((m = TIME_TAG.exec(line)) !== null) {
      stamps.push({ raw: m[0], ms: toMs(m[1], m[2], m[3]), at: m.index, end: m.index + m[0].length });
    }
    if (!stamps.length) {
      // 没有任何时间戳的纯文本行（多见于版权声明），当作注释丢弃
      if (isCreditLine(line, 0) || PROMO_RE.test(line)) { dropped.credits++; continue; }
      dropped.empty++;
      continue;
    }

    // 文本 = 最后一个时间戳之后的内容
    const last = stamps[stamps.length - 1];
    const content = line.slice(last.end).trim();

    // 99 分钟广告 / 超长行
    if (stamps.some((s) => s.ms >= maxMinutes * 60000)) { dropped.overflow++; continue; }
    if (content && PROMO_RE.test(content)) { dropped.promo++; continue; }

    // 元信息行：只记下来（供 ID3 使用），不塞进歌词正文
    if (content && isCreditLine(content, stamps[0].ms, totalMs)) {
      credits.push(content.replace(/\s*[:：]\s*/, ': ').trim());
      if (dropCredits) { dropped.credits++; continue; }
    }

    // 多时间戳行展开
    if (content) rawTextCount++;
    for (const s of stamps) {
      rows.push({ t: s.ms + offsetMs, text: content, order: rows.length });
    }
  }

  // 兜底：如果清理后一句正文都不剩（整首都是署名行），说明规则误伤，退回不剥离署名
  if (dropCredits && rawTextCount > 0 && rows.filter((r) => r.text).length === 0) {
    return normalize(raw, { ...opts, dropCredits: false });
  }

  // 按时间排序（稳定：同一时间保持原顺序）
  rows.sort((a, b) => (a.t - b.t) || (a.order - b.order));

  // 合并连续空行，去掉超过 30s 的空白间隔（有的歌词中间夹大段空时间戳）
  const outLines = [];
  let lastT = -1;
  for (const row of rows) {
    const t = Math.max(0, row.t);
    if (!row.text) {
      dropped.empty++;
      if (!keepEmpty) continue;
      // 连续空行只保留一个
      if (outLines.length && outLines[outLines.length - 1].text === '') continue;
      // 与上一行间隔过大的空时间戳意义不大
      if (lastT >= 0 && t - lastT > 30000) continue;
      outLines.push({ t, text: '' });
      lastT = t;
      continue;
    }
    outLines.push({ t, text: row.text });
    lastT = t;
  }

  const lrc = outLines.map((l) => `${toStamp(l.t)}${l.text}`).join('\n');
  return {
    lrc,
    lines: outLines,
    meta,
    offsetMs,
    credits,
    dropped,
    first: outLines.find((l) => l.text) || null,
    last: [...outLines].reverse().find((l) => l.text) || null,
  };
}

/** 只做整体平移（保留原有格式），用于对已存在的 .lrc 微调 */
function shiftLrc(raw, offsetMs) {
  return normalize(raw, { offsetMs, dropCredits: false, keepEmpty: true }).lrc;
}

/** 粗略统计：有几句、第一句/最后一句时间 */
function summary(raw) {
  const n = normalize(raw);
  return {
    count: n.lines.filter((l) => l.text).length,
    total: n.lines.length,
    first: n.first,
    last: n.last,
    credits: n.credits,
    dropped: n.dropped,
  };
}

module.exports = { normalize, shiftLrc, summary, toMs, toStamp };
