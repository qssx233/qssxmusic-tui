/**
 * B 站音乐 API 客户端（只读接口 + 音频流地址）
 *
 * 接口用法参考：
 *   - voidning/bilibili_music（Electron：playurl / nav / 收藏夹）
 *   - AprDeci/bili-music（Flutter：扫码登录、收藏夹、元信息匹配）
 *   - kamiertop/videodown（Go：WBI 签名、passport 扫码、fav 分页）
 *
 * 只负责「拿数据」：登录、收藏夹、视频详情、音频流地址、搜索。
 * 下载与转码在 lib/bili-download.js，元数据在 lib/bili-meta.js。
 */
const crypto = require('crypto');
const QRCode = require('qrcode');
const config = require('./config');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

// WBI 打乱表（B 站前端公开算法）
const MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

// 扫码状态码
const QR_STATUS = {
  0: { status: 'success', message: '登录成功' },
  86101: { status: 'waiting', message: '等待扫码' },
  86090: { status: 'scanned', message: '已扫码，请在手机上确认' },
  86038: { status: 'expired', message: '二维码已过期' },
};

const COOKIE_ATTRS = /^(max-age|expires|path|domain|httponly|secure|samesite|priority|version|comment|partitioned)$/i;

let wbiCache = { imgKey: '', subKey: '', at: 0 };
let buvidCache = { b3: '', b4: '', at: 0 };

function cfg() {
  return config.load();
}

function biliCfg() {
  const c = cfg();
  return c.bilibili || {};
}

/** 解析 cookie 字符串为 Map（同名保留最后一个，丢弃属性项） */
function parseCookies(text) {
  const map = new Map();
  for (const piece of String(text || '').split(';')) {
    const seg = piece.trim();
    if (!seg) continue;
    const i = seg.indexOf('=');
    if (i <= 0) continue;
    const name = seg.slice(0, i).trim();
    const value = seg.slice(i + 1).trim();
    if (!name || COOKIE_ATTRS.test(name) || !value) continue;
    map.set(name, value);
  }
  return map;
}

/** 当前请求应带的 Cookie：账号 cookie + buvid（提升风控通过率） */
function cookieHeader(extra) {
  const map = parseCookies(extra || '');
  const mine = parseCookies(biliCfg().cookie || '');
  for (const [k, v] of mine) map.set(k, v);
  if (buvidCache.b3 && !map.has('buvid3')) map.set('buvid3', buvidCache.b3);
  if (buvidCache.b4 && !map.has('buvid4')) map.set('buvid4', buvidCache.b4);
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function hasCookie() {
  return !!parseCookies(biliCfg().cookie || '').get('SESSDATA');
}

function cookieValue(name) {
  return parseCookies(biliCfg().cookie || '').get(name) || '';
}

/** 带超时的 JSON 请求，返回 { res, json }；网络层错误统一转成中文提示 */
async function httpJson(url, opts = {}) {
  const timeout = Number(opts.timeout) || 12000;
  let res;
  try {
    res = await fetch(url, {
      method: opts.method || 'GET',
      headers: {
        'User-Agent': UA,
        Referer: REFERER,
        Origin: 'https://www.bilibili.com',
        Accept: 'application/json, text/plain, */*',
        ...(opts.cookie ? { Cookie: opts.cookie } : {}),
        ...(opts.headers || {}),
      },
      body: opts.body,
      signal: AbortSignal.timeout(timeout),
      redirect: 'manual',
    });
  } catch (e) {
    const msg = String(e && e.message || e);
    if (/abort|timeout|timed out/i.test(msg)) throw new Error('B 站接口超时，请检查网络或代理');
    throw new Error(`B 站接口请求失败：${msg}`);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (e) {
    throw new Error(`B 站接口返回非 JSON（HTTP ${res.status}）`);
  }
  return { res, json: json || {} };
}

function checkCode(json, what) {
  const code = json && json.code;
  if (code === 0) return json;
  const map = {
    '-101': '未登录或 cookie 已失效',
    '-111': 'csrf 校验失败（cookie 缺少 bili_jct）',
    '-352': 'B 站风控拦截，请稍后再试或换网络',
    '-400': '请求参数错误',
    '-403': '访问权限不足',
    '-404': '内容不存在',
    11010: '内容不存在',
    62002: '稿件不可见',
  };
  const msg = map[String(code)] || (json && json.message) || `未知错误 ${code}`;
  throw new Error(`${what || 'B 站接口'}失败（${code}）：${msg}`);
}

/** 拿一次 buvid（游客指纹），24 小时缓存 */
async function ensureBuvid() {
  if (buvidCache.b3 && Date.now() - buvidCache.at < 24 * 3600 * 1000) return buvidCache;
  try {
    const { json } = await httpJson('https://api.bilibili.com/x/frontend/finger/spi');
    if (json && json.code === 0 && json.data) {
      buvidCache = { b3: json.data.b_3 || '', b4: json.data.b_4 || '', at: Date.now() };
    }
  } catch (e) { /* 拿不到就算了，不影响无风控场景 */ }
  return buvidCache;
}

/** 读取 nav 里的 WBI 密钥（12 小时缓存） */
async function getWbiKeys(force) {
  if (!force && wbiCache.imgKey && Date.now() - wbiCache.at < 12 * 3600 * 1000) return wbiCache;
  const { json } = await httpJson('https://api.bilibili.com/x/web-interface/nav', { cookie: cookieHeader() });
  const wbi = json && json.data && json.data.wbi_img;
  if (!wbi || !wbi.img_url || !wbi.sub_url) throw new Error('获取 WBI 密钥失败（nav 接口无 wbi_img）');
  const name = (u) => String(u).split('/').pop().split('.')[0];
  wbiCache = { imgKey: name(wbi.img_url), subKey: name(wbi.sub_url), at: Date.now() };
  return wbiCache;
}

/** 生成 mixin key（WBI 打乱表前 32 位） */
function mixinKey(imgKey, subKey) {
  const raw = String(imgKey) + String(subKey);
  return MIXIN_TAB.map((i) => raw[i] || '').join('').slice(0, 32);
}

/** 给参数加 wts + w_rid，返回可直接拼到 URL 的 query */
async function signQuery(params) {
  const keys = await getWbiKeys();
  const mix = mixinKey(keys.imgKey, keys.subKey);
  const all = { ...params, wts: String(Math.floor(Date.now() / 1000)) };
  const query = Object.keys(all)
    .sort()
    .map((k) => {
      const v = String(all[k] == null ? '' : all[k]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
    })
    .join('&');
  const w_rid = crypto.createHash('md5').update(query + mix).digest('hex');
  return `${query}&w_rid=${w_rid}`;
}

// ---------- 扫码登录 ----------

/** 申请二维码：返回 qrcode_key、跳转 URL、二维码图片 dataURL */
async function qrGenerate() {
  await ensureBuvid();
  const { json } = await httpJson(
    'https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header&go_url=https%3A%2F%2Fwww.bilibili.com%2F',
    { cookie: cookieHeader() },
  );
  checkCode(json, '获取二维码');
  const data = json.data || {};
  if (!data.qrcode_key || !data.url) throw new Error('二维码数据不完整');
  const qrimg = await QRCode.toDataURL(data.url, { margin: 1, width: 260, color: { dark: '#111111', light: '#ffffff' } });
  return { qrcodeKey: data.qrcode_key, url: data.url, qrimg };
}

/** 轮询扫码状态；扫码成功时返回 cookie（Set-Cookie 已拼好） */
async function qrPoll(qrcodeKey) {
  if (!qrcodeKey) throw new Error('缺少 qrcode_key');
  await ensureBuvid();
  const { res, json } = await httpJson(
    `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(qrcodeKey)}&source=main-fe-header`,
    { cookie: cookieHeader() },
  );
  checkCode(json, '轮询二维码');
  const data = json.data || {};
  const st = QR_STATUS[data.code] || { status: 'unknown', message: data.message || `状态码 ${data.code}` };

  let cookie = '';
  if (st.status === 'success') {
    // Node 22 的 fetch 支持 getSetCookie()；拿不到就退回原始头解析
    let list = [];
    try {
      list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    } catch (e) { list = []; }
    if (!list.length) {
      const raw = res.headers.get('set-cookie') || '';
      list = raw ? raw.split(/,(?=[^;,\s]+=)/) : [];
    }
    const map = parseCookies(list.join('; '));
    // 只保留登录相关字段，避免把 passport 的临时 cookie 存进来
    const keep = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'buvid3', 'buvid4'];
    const picked = [];
    for (const k of keep) if (map.get(k)) picked.push(`${k}=${map.get(k)}`);
    cookie = picked.length ? picked.join('; ') : '';
    if (!map.get('SESSDATA')) {
      throw new Error('登录成功但没拿到 SESSDATA，请重试或改用手动粘贴 cookie');
    }
  }

  return {
    status: st.status,
    message: st.message,
    code: data.code,
    cookie,
    refreshToken: data.refresh_token || '',
    timestamp: data.timestamp || 0,
    url: data.url || '',
  };
}

// ---------- 用户 / 账号 ----------

/** 当前 cookie 的账号信息；未登录返回 { loggedIn:false }（不抛错） */
async function userInfo(cookie) {
  const ck = cookie || cookieHeader();
  try {
    const { json } = await httpJson('https://api.bilibili.com/x/web-interface/nav', { cookie: ck });
    const d = json.data || {};
    if (json.code !== 0 || !d.isLogin) {
      return { loggedIn: false, error: json.code === -101 ? '未登录或 cookie 已失效' : (json.message || '未登录') };
    }
    return {
      loggedIn: true,
      mid: d.mid,
      uname: d.uname,
      face: d.face || '',
      level: (d.level_info && d.level_info.current_level) || 0,
      vip: !!d.vipStatus,
      vipLabel: d.vipStatus ? ((d.vip_label && d.vip_label.text) || '大会员') : '',
      coins: d.coins || 0,
      sign: d.sign || '',
    };
  } catch (e) {
    return { loggedIn: false, error: e.message };
  }
}

function midFromCookie(cookie) {
  const map = parseCookies(cookie || biliCfg().cookie || '');
  return map.get('DedeUserID') || '';
}

// ---------- 收藏夹 ----------

/** 我创建的收藏夹列表 */
async function favFolders(mid) {
  const upMid = mid || midFromCookie();
  if (!upMid) throw new Error('未登录，读不到收藏夹');
  await ensureBuvid();
  const { json } = await httpJson(
    `https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${encodeURIComponent(upMid)}&web_location=333.1387`,
    { cookie: cookieHeader() },
  );
  checkCode(json, '获取收藏夹');
  const list = (json.data && json.data.list) || [];
  return list.map((f) => ({
    id: f.id,
    fid: f.fid,
    title: f.title,
    count: f.media_count || 0,
    cover: f.cover || '',
    isDefault: !!f.attr && (Number(f.attr) & 1) === 1,
  }));
}

/** 收藏夹内容（分页） */
async function favList(mediaId, pn = 1, ps = 20) {
  if (!mediaId) throw new Error('缺少收藏夹 id');
  await ensureBuvid();
  // 收藏夹接口不需要 WBI 签名（与 videodown 的实现一致），多传参数反而容易被风控
  const q = new URLSearchParams({
    media_id: String(mediaId),
    pn: String(pn),
    ps: String(ps),
    keyword: '',
    order: 'mtime',
    type: '0',
    tid: '0',
    platform: 'web',
  }).toString();
  const { json } = await httpJson(`https://api.bilibili.com/x/v3/fav/resource/list?${q}`, { cookie: cookieHeader() });
  checkCode(json, '读取收藏夹内容');
  const d = json.data || {};
  const medias = (d.medias || []).filter((m) => m && m.bvid);
  return {
    info: d.info || null,
    hasMore: !!d.has_more,
    items: medias.map((m) => ({
      bvid: m.bvid,
      aid: m.id,
      title: m.title || '',
      cover: m.cover || '',
      intro: m.intro || '',
      duration: m.duration || 0, // 秒
      upper: (m.upper && m.upper.name) || '',
      upperMid: (m.upper && m.upper.mid) || 0,
      pubtime: m.pubtime || 0,
      play: (m.cnt_info && m.cnt_info.play) || 0,
      pages: m.page || 1,
    })),
  };
}

// ---------- 视频 / 音源 ----------

const BV_RE = /BV[0-9A-Za-z]{10}/;
const AV_RE = /\bav(\d+)\b/i;

/** 从链接 / 文本里提取 bvid（支持 BV 号、av 号、b23.tv 短链） */
async function parseVideoInput(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('请填写视频链接或 BV 号');
  const bv = raw.match(BV_RE);
  if (bv) return { bvid: bv[0] };
  const av = raw.match(AV_RE);
  if (av) {
    const info = await videoInfoByAid(Number(av[1]));
    return { bvid: info.bvid, aid: Number(av[1]) };
  }
  if (/^https?:\/\//i.test(raw)) {
    const short = raw.match(/^https?:\/\/(b23\.tv|bili2233\.cn)\/([A-Za-z0-9]+)/i);
    if (short) {
      try {
        const r = await fetch(raw, { redirect: 'follow', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) });
        const finalUrl = r.url || '';
        const m = finalUrl.match(BV_RE);
        if (m) return { bvid: m[0] };
      } catch (e) { /* 继续尝试直接请求 */ }
    }
    const m = raw.match(BV_RE);
    if (m) return { bvid: m[0] };
  }
  throw new Error('无法识别链接，请确认是 B 站视频地址或 BV 号');
}

async function videoInfoByAid(aid) {
  const { json } = await httpJson(`https://api.bilibili.com/x/web-interface/view?aid=${aid}`, { cookie: cookieHeader() });
  checkCode(json, '获取视频信息');
  return mapVideo(json.data || {});
}

function mapVideo(d) {
  return {
    bvid: d.bvid,
    aid: d.aid,
    cid: d.cid,
    title: d.title || '',
    cover: d.pic || '',
    duration: d.duration || 0,
    desc: d.desc || '',
    pubdate: d.pubdate || 0,
    owner: { mid: (d.owner && d.owner.mid) || 0, name: (d.owner && d.owner.name) || '', face: (d.owner && d.owner.face) || '' },
    pages: (d.pages || []).map((p) => ({ cid: p.cid, page: p.page, part: p.part, duration: p.duration })),
  };
}

/** 视频详情（含分 P） */
async function videoInfo(bvid) {
  if (!bvid) throw new Error('缺少 bvid');
  const { json } = await httpJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, { cookie: cookieHeader() });
  checkCode(json, '获取视频信息');
  return mapVideo(json.data || {});
}

/**
 * 取音频流：DASH 里优先 FLAC / 杜比全景声，其次码率最高的 AAC。
 * 返回 { url, backupUrls, codec, bandwidth, mimeType, ext, qualityLabel, referer }
 */
async function playUrl(bvid, cid) {
  if (!bvid || !cid) throw new Error('缺少 bvid / cid');
  await ensureBuvid();
  const q = await signQuery({
    bvid,
    cid,
    fnval: '4048', // DASH + 全部特性
    fnver: '0',
    fourk: '1',
  });
  const { json } = await httpJson(`https://api.bilibili.com/x/player/wbi/playurl?${q}`, { cookie: cookieHeader() });
  checkCode(json, '获取音频流');
  const d = json.data || {};

  const pickFrom = (item, label) => {
    if (!item || !item.baseUrl && !item.base_url) return null;
    const url = item.baseUrl || item.base_url;
    const backup = (item.backupUrl || item.backup_url || []).filter(Boolean);
    const mime = item.mimeType || item.mime_type || '';
    return {
      url,
      backupUrls: backup,
      codec: item.codecs || '',
      bandwidth: item.bandwidth || 0,
      mimeType: mime,
      ext: /mp4|m4a|aac/i.test(mime) ? '.m4a' : (/flac/i.test(mime) ? '.flac' : '.m4a'),
      qualityLabel: label,
    };
  };

  const list = [];
  const dash = d.dash || {};
  if (dash.flac && dash.flac.audio) list.push(pickFrom(dash.flac.audio, 'FLAC 无损'));
  const dolby = dash.dolby && dash.dolby.audio;
  if (Array.isArray(dolby)) {
    for (const a of dolby) list.push(pickFrom(a, '杜比全景声'));
  } else if (dolby) {
    list.push(pickFrom(dolby, '杜比全景声'));
  }
  for (const a of dash.audio || []) list.push(pickFrom(a, a.id === 30280 ? '192K' : a.id === 30232 ? '132K' : '64K'));

  const audio = list.filter(Boolean).sort((a, b) => b.bandwidth - a.bandwidth)[0];
  if (audio) return { ...audio, referer: REFERER, headers: { 'User-Agent': UA, Referer: REFERER } };

  // 老接口 / 部分视频只有 durl（视频+音频合流），交给 ffmpeg 抽取音轨
  const durl = (d.durl || [])[0];
  if (durl && durl.url) {
    return {
      url: durl.url,
      backupUrls: durl.backup_url || [],
      codec: '',
      bandwidth: 0,
      mimeType: 'video/mp4',
      ext: '.mp4',
      qualityLabel: '合流（需抽音轨）',
      referer: REFERER,
      headers: { 'User-Agent': UA, Referer: REFERER },
    };
  }
  throw new Error('该视频没有可用音频流（可能是互动视频 / 付费课程 / 已下架）');
}

/** B 站视频搜索（音乐区优先交给用户自己判断） */
async function searchVideos(keyword, page = 1) {
  if (!keyword) throw new Error('请输入关键词');
  await ensureBuvid();
  const q = await signQuery({ search_type: 'video', keyword, page, page_size: 20 });
  const { json } = await httpJson(`https://api.bilibili.com/x/web-interface/wbi/search/type?${q}`, { cookie: cookieHeader() });
  checkCode(json, '搜索视频');
  const d = json.data || {};
  const list = (d.result || []).filter((v) => v && v.bvid);
  return list.map((v) => ({
    bvid: v.bvid,
    title: String(v.title || '').replace(/<[^>]+>/g, ''),
    cover: String(v.pic || '').replace(/^\/\//, 'https://'),
    duration: parseDuration(v.duration),
    upper: v.author || '',
    play: v.play || 0,
    pubdate: v.pubdate || 0,
    pages: 1,
  }));
}

function parseDuration(v) {
  if (typeof v === 'number') return v;
  const parts = String(v || '').split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** 收藏夹视频批量补齐 cid（下载时需要），并发 3 */
async function fillCid(items, concurrency = 3) {
  const out = [];
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const idx = i++;
      const it = items[idx];
      try {
        const info = await videoInfo(it.bvid);
        out[idx] = { ...it, cid: info.cid, pages: info.pages, duration: it.duration || info.duration };
      } catch (e) {
        out[idx] = { ...it, cid: 0, error: e.message };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length || 1) }, worker));
  return out;
}

module.exports = {
  qrGenerate, qrPoll, userInfo, favFolders, favList, videoInfo, playUrl,
  searchVideos, parseVideoInput, fillCid, hasCookie, cookieValue, cookieHeader,
  parseCookies, ensureBuvid, UA, REFERER,
};
