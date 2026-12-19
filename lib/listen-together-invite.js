'use strict';
/**
 * 一起听邀请解析（lib/listen-together-invite.js）—— 纯函数模块：不发网络请求、不写文件、不执行任何链接。
 *
 * 支持三类邀请：
 *  1. 双人邀请（网页长链）：https://st.music.163.com/listen-together/share/?songId=<歌曲>&roomId=<房间>&inviterId=<邀请人>
 *     （music.163.com 同路径也认；inviterUid 作为 inviterId 的别名兼容）
 *  2. 双人邀请（官方 App 深链）：orpheus://...listenTogether...?roomId=&inviterId=（只解析参数，绝不 open/跳转）
 *  3. 多人邀请（网页链）：https://st.music.163.com/listen-together/multishare/index.html?roomId=&inviterUid=&isFLT=false
 *     多人邀请（深链）：orpheus://nm/multiListenTogether/joinRoom?roomId=&inviterUid=
 *     —— isFLT=true 是「跟听」业务，直接拒绝（reason='flt'）。
 *
 * 严格校验：
 *  - 网页链只认 https + 域名白名单 st.music.163.com / music.163.com（拒绝子域伪装、userinfo、非 443 端口）；
 *  - 路径白名单：/listen-together/share、/listen-together/multishare(/index.html)；
 *  - roomId ^[A-Za-z0-9_-]{1,128}$、邀请人 ^\d{1,24}$；songId 非纯数字时丢弃（不因此拒绝邀请）；
 *  - 163cn.tv 短链需要联网跟 302，不在这里处理（见 lib/listen-together.js 的 parseInviteLink）。
 */
const DEEP_PREFIX = 'orpheus://';
/** 网页邀请链接允许的域名（严格相等，不做后缀匹配） */
const WEB_HOSTS = new Set(['st.music.163.com', 'music.163.com']);
const DUO_PATH = '/listen-together/share';
const MULTI_PATHS = new Set(['/listen-together/multishare', '/listen-together/multishare/index.html']);

const ROOM_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const INVITER_RE = /^\d{1,24}$/;
const SONG_ID_RE = /^\d{1,32}$/;
const UID_RE = /^\d{1,24}$/;

/** 私信扫描上限：返回条数 / 邀请最大年龄 / 输入与递归边界 */
const MAX_INVITES = 5;
const MAX_INVITE_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_MSGS = 500;
const MAX_SCAN_DEPTH = 8;
const MAX_SCAN_NODES = 600;
const MAX_SCAN_STRINGS = 80;
const MAX_STRING_LEN = 16000;
const MAX_CANDIDATES_PER_STRING = 10;
const MAX_TEXT_LEN = 50000;
/** 私信消息里可能藏邀请的字段（对象 / JSON 字符串 / 纯文本都行） */
const SCAN_FIELDS = ['msg', 'body', 'msgBody', 'nativeUrl', 'url1', 'url2', 'url'];

function invalid(reason, message) {
  return { kind: 'invalid', reason, message };
}

/** 从一段文本里提取候选链接（http/https/orpheus），按出现顺序去重；不做任何网络访问 */
function extractUrlsFromText(text) {
  const s = String(text == null ? '' : text).replace(/&amp;/gi, '&');
  const re = /(?:https?:\/\/|orpheus:\/\/)[^\s"'<>`，。！？、；;（）()[\]{}]+/gi;
  const out = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(s)) !== null) {
    const c = m[0].replace(/[.,;:!?]+$/, '');
    if (!c || seen.has(c)) continue;
    seen.add(c);
    out.push(c);
    if (out.length >= MAX_CANDIDATES_PER_STRING) break;
  }
  return out;
}

/** 取第一个非空参数值（别名按顺序） */
function param(q, names) {
  for (const n of names) {
    const v = q.get(n);
    if (v != null && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}

/** 校验 roomId / 邀请人 / isFLT，生成结构化邀请；失败返回 { kind:'invalid', reason, message } */
function buildInvite(kind, source, q) {
  const fltRaw = q.get('isFLT');
  if (fltRaw != null) {
    const v = String(fltRaw).trim().toLowerCase();
    if (v !== '' && v !== 'false' && v !== '0') {
      return invalid('flt', '这是「跟听」链接（isFLT=true），不是一起听邀请，已拒绝');
    }
  }
  const missMsg = kind === 'multi'
    ? '邀请链接缺少 roomId / inviterUid（两个都要才能进房）'
    : '邀请链接缺少 roomId / inviterId（两个都要才能进房）';
  const roomId = param(q, ['roomId']);
  if (!roomId) return invalid('room', missMsg);
  if (!ROOM_ID_RE.test(roomId)) {
    return invalid('room', '邀请链接里的 roomId 不合法（只允许 1~128 位字母 / 数字 / 下划线 / 短横线）');
  }
  const inviterNames = kind === 'multi' ? ['inviterUid', 'inviterId'] : ['inviterId', 'inviterUid'];
  const inviterUid = param(q, inviterNames);
  if (!inviterUid) return invalid('inviter', missMsg);
  if (!INVITER_RE.test(inviterUid)) {
    return invalid('inviter', `邀请链接里的 ${inviterNames[0]} 不合法（应为 1~24 位数字）`);
  }
  const songRaw = param(q, ['songId']);
  const songId = SONG_ID_RE.test(songRaw) ? songRaw : '';
  return { kind, roomId, inviterUid, songId, source };
}

/** 解析 https 网页邀请链接 */
function parseWeb(candidate) {
  let u;
  try {
    u = new URL(candidate);
  } catch (e) {
    return invalid('bad_url', '邀请链接格式不对，请粘贴完整的分享链接');
  }
  if (u.protocol !== 'https:') {
    return invalid('protocol', '邀请链接必须是 https 地址（官方 App 的邀请深链除外）');
  }
  const host = u.hostname.toLowerCase();
  if (!WEB_HOSTS.has(host) || (u.port && u.port !== '443')) {
    return invalid('host', '邀请链接不是网易云音乐的一起听链接（域名不在白名单内）');
  }
  if (u.username || u.password) {
    return invalid('bad_url', '邀请链接格式不对（不应带用户名 / 密码）');
  }
  const p = u.pathname.replace(/\/+$/, '') || '/';
  let kind = '';
  if (p === DUO_PATH) kind = 'duo';
  else if (MULTI_PATHS.has(p)) kind = 'multi';
  if (!kind) return invalid('path', '不是一起听邀请链接（路径不对）');
  return buildInvite(kind, 'web', u.searchParams);
}

/** 解码可能被多层 percent-encode 的 orpheus 链接（URLSearchParams 已解一层，这里兜底再解） */
function decodeEncodedOrpheus(value) {
  let s = String(value == null ? '' : value).trim();
  for (let i = 0; i < 2; i++) {
    if (/^orpheus:\/\//i.test(s) || !/%3a%2f%2f/i.test(s)) break;
    try { s = decodeURIComponent(s); } catch (e) { break; }
  }
  return s;
}

/**
 * 解开官方邀请卡的 orpheus 包装层（2026-12-19 真实 type 23 私信卡）：
 *   orpheus://open?url1=<enc orpheus://open?url1=<enc orpheus://nm/multiListenTogether/joinRoom?roomId=…&inviterId=…>&url2=…>&url2=…
 * 递归取 url1/url2/url 等参数里的真实邀请深链；找不到返回 ''（不执行、不访问网络）。
 */
function unwrapOrpheusInvite(candidate, depth = 0, seen = new Set()) {
  if (depth > 5 || typeof candidate !== 'string') return '';
  const raw = candidate.trim().replace(/&amp;/gi, '&');
  if (!/^orpheus:\/\//i.test(raw)) return '';
  const rest = raw.slice(DEEP_PREFIX.length).split('#')[0];
  const qIdx = rest.indexOf('?');
  const head = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
  if (/listenTogether/i.test(head)) return raw;
  const qs = qIdx >= 0 ? rest.slice(qIdx + 1) : '';
  let q;
  try { q = new URLSearchParams(qs); } catch (e) { return ''; }
  for (const k of ['url1', 'url2', 'url', 'target', 'link']) {
    const v = q.get(k);
    if (!v) continue;
    const dec = decodeEncodedOrpheus(v);
    if (!dec || seen.has(dec)) continue;
    seen.add(dec);
    const found = unwrapOrpheusInvite(dec, depth + 1, seen);
    if (found) return found;
  }
  return '';
}

/** 解析 orpheus:// 邀请深链（只拆参数，绝不执行/打开；支持邀请卡的 open?url1= 嵌套包装） */
function parseDeep(candidate) {
  const target = unwrapOrpheusInvite(candidate);
  if (!target) return invalid('deep_link', '不认识的 orpheus 深链（不是一起听邀请）');
  const rest = target.slice(DEEP_PREFIX.length);
  const noHash = rest.split('#')[0];
  const qIdx = noHash.indexOf('?');
  const head = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
  const qs = qIdx >= 0 ? noHash.slice(qIdx + 1) : '';
  if (!head || !/listenTogether/i.test(head)) {
    return invalid('deep_link', '不认识的 orpheus 深链（不是一起听邀请）');
  }
  // multiListenTogether 里也含 listenTogether 子串，先判多人
  const kind = /multiListenTogether/i.test(head) ? 'multi' : 'duo';
  return buildInvite(kind, 'deep', new URLSearchParams(qs));
}

/**
 * 分类并解析一段邀请文本 / 链接 / 分享文案 / 查询串片段。
 * @param {string} text
 * @returns {{kind:'duo'|'multi', roomId:string, inviterUid:string, songId:string, source:'web'|'deep'}
 *          | {kind:'invalid', reason:string, message:string}}
 */
function classifyInvite(text) {
  let raw = String(text == null ? '' : text).trim();
  if (!raw) return invalid('empty', '邀请链接不能为空');
  if (raw.length > MAX_TEXT_LEN) raw = raw.slice(0, MAX_TEXT_LEN);
  raw = raw.replace(/&amp;/gi, '&');

  if (/^orpheus:\/\//i.test(raw)) {
    const cand = extractUrlsFromText(raw)[0] || raw;
    return parseDeep(cand);
  }

  const first = extractUrlsFromText(raw)[0];
  if (first) {
    if (/^orpheus:\/\//i.test(first)) return parseDeep(first);
    return parseWeb(first);
  }

  // 直接粘了查询串片段："roomId=xxx&inviterId=yyy" / "?roomId=xxx&inviterId=yyy"
  // 只接受纯 key=value 片段（不能夹带路径 / 协议 / 空白），避免把恶意文本误当查询串
  const frag = raw.replace(/^\?/, '');
  if (/^[A-Za-z0-9_]+=[^&\s#?/]*(\&[A-Za-z0-9_]+=[^&\s#?/]*)*$/.test(frag)
    && /(^|&)(roomId|inviterId|inviterUid|songId|isFLT)=/.test(frag)) {
    return buildInvite('duo', 'web', new URLSearchParams(frag));
  }
  return invalid('unrecognized', '没有在文本里找到一起听邀请链接');
}

/** 时间戳归一化到毫秒：< 1e11 视为秒；非法/非正返回 0 */
function normalizeTimeMs(v) {
  let n = NaN;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^\d{1,16}$/.test(v.trim())) n = Number(v.trim());
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n < 1e11) n *= 1000;   // 秒 → 毫秒（1e11 毫秒 ≈ 1973 年，毫秒级时间戳都大于它）
  return Math.round(n);
}

function timeOfMessage(m) {
  if (!m || typeof m !== 'object') return 0;
  for (const k of ['time', 'createTime', 'createTimeMs', 'sendTime', 'msgTime', 'timestamp', 'serverTime']) {
    const t = normalizeTimeMs(m[k]);
    if (t) return t;
  }
  return 0;
}

/** 取私信发送者 uid（宽松认几种常见字段）；拿不到返回 '' */
function senderOfMessage(m) {
  if (!m || typeof m !== 'object') return '';
  const str = (v) => (v == null ? '' : String(v).trim());
  for (const k of ['fromUserId', 'fromUid', 'from_id', 'senderId', 'senderUid']) {
    const s = str(m[k]);
    if (s) return s;
  }
  for (const k of ['fromUser', 'sender', 'from']) {
    const o = m[k];
    if (o && typeof o === 'object') {
      const s = str(o.userId != null ? o.userId : (o.uid != null ? o.uid : o.id));
      if (s) return s;
    } else if (o != null && (typeof o === 'string' || typeof o === 'number')) {
      const s = str(o);
      if (s) return s;
    }
  }
  return '';
}

/**
 * 从私信列表里提取一起听邀请（纯函数）。
 * 有界递归扫描每条消息的 msg / body / msgBody / nativeUrl / url1 / url2 / url（含 JSON 字符串解析），
 * 严格按 classifyInvite 校验；跳过自己发的消息；忽略早于 now - 7 天的邀请（now 有效时）；
 * 按 (kind, roomId, inviterUid) 去重，最多返回 5 条，按时间倒序。
 * 只返回结构化字段，不返回私信原文 / 昵称等任何原始内容。
 *
 * @param {Array<object>} msgs  私信历史条目数组
 * @param {string|number} [selfUid] 本人 uid（用于过滤自己发出的邀请）
 * @param {number} [now] 当前时间（毫秒）；有效时用于丢弃 >7 天的过期邀请并把未来时间戳夹到 now
 * @returns {Array<{kind:'duo'|'multi', roomId:string, inviterUid:string, songId:string, time:number, source:'web'|'deep'}>}
 */
function extractInvitesFromPrivateMessages(msgs, selfUid, now) {
  const list = Array.isArray(msgs) ? msgs.slice(0, MAX_MSGS) : [];
  const self = selfUid == null ? '' : String(selfUid).trim();
  const nowNum = Number(now);
  const hasNow = Number.isFinite(nowNum) && nowNum > 0;
  const found = [];

  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const sender = senderOfMessage(m);
    if (self && sender && sender === self) continue;   // 自己发出的邀请不算
    let time = timeOfMessage(m);
    if (hasNow) {
      if (time > 0 && time < nowNum - MAX_INVITE_AGE_MS) continue;   // 太旧的邀请（房间约 30 分钟就失效）
      if (time > nowNum) time = nowNum;                              // 未来时间戳按 now 记，避免排序被劫持
    }

    const hits = [];
    let nodes = 0;
    let strings = 0;
    const visit = (value, depth) => {
      if (nodes >= MAX_SCAN_NODES || depth > MAX_SCAN_DEPTH) return;
      nodes++;
      if (typeof value === 'string') {
        if (strings >= MAX_SCAN_STRINGS) return;
        strings++;
        const s = value.length > MAX_STRING_LEN ? value.slice(0, MAX_STRING_LEN) : value;
        const trimmed = s.trim();
        if (trimmed.length > 1 && (trimmed[0] === '{' || trimmed[0] === '[')) {
          try {
            const parsed = JSON.parse(trimmed);
            visit(parsed, depth + 1);
            return;
          } catch (e) { /* 不是合法 JSON：按普通文本继续找链接 */ }
        }
        for (const cand of extractUrlsFromText(trimmed)) {
          const r = classifyInvite(cand);
          if (r.kind === 'duo' || r.kind === 'multi') hits.push(r);
        }
        return;
      }
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length && i < 50; i++) visit(value[i], depth + 1);
        return;
      }
      if (value && typeof value === 'object') {
        for (const k of Object.keys(value)) visit(value[k], depth + 1);
      }
    };
    for (const f of SCAN_FIELDS) {
      if (m[f] !== undefined && m[f] !== null) visit(m[f], 0);
    }
    for (const h of hits) found.push({ ...h, time });
  }

  // 按 (kind, roomId, inviterUid) 去重：同一条邀请保留最新时间，songId 取非空值
  const map = new Map();
  for (const c of found) {
    const key = `${c.kind}|${c.roomId}|${c.inviterUid}`;
    const prev = map.get(key);
    if (!prev) { map.set(key, c); continue; }
    if (c.time > prev.time) prev.time = c.time;
    if (!prev.songId && c.songId) prev.songId = c.songId;
  }
  return [...map.values()]
    .sort((a, b) => b.time - a.time)
    .slice(0, MAX_INVITES)
    .map((c) => ({
      kind: c.kind,
      roomId: c.roomId,
      inviterUid: c.inviterUid,
      songId: c.songId || '',
      time: c.time,
      source: c.source,
    }));
}

module.exports = {
  classifyInvite,
  extractInvitesFromPrivateMessages,
  extractUrlsFromText,
  normalizeTimeMs,
  UID_RE,
  ROOM_ID_RE,
  INVITER_RE,
  WEB_HOSTS,
  MAX_INVITES,
  MAX_INVITE_AGE_MS,
  MAX_SCAN_DEPTH,
  MAX_SCAN_NODES,
  MAX_SCAN_STRINGS,
  MAX_STRING_LEN,
};
