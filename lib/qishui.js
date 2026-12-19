'use strict';
/**
 * 汽水音乐（字节跳动 / 抖音）客户端。
 *
 * 走的是**车机开放 SDK 的公开读接口**（Luna OpenSDK），不是 PC 网页版：
 *   PC 版 api.qishui.com/luna/pc/... 需要字节风控签名（X-Argus / X-Gorgon / x-helios…），
 *   免登录直接请求只会拿到 `Content-Length: 0` 的空响应。
 *   车机 SDK 的公开读只需要一个 `client_token`（`open.qishui.com/.../client/token/get/`，
 *   免登录、长期有效），用 `access-token` 头就能搜索、取详情、取歌词。
 *
 * 能力边界（实测，2026-12）：
 *   ✅ 搜索 / 详情 / 歌词（QRC 逐字）   —— 免登录可用
 *   ✅ 音频直链（H5 seo_track）         —— 免登录可用；`track_player.video_model` 里
 *      的 `video_list` 直接给出整曲 m4a 直链（medium / higher / highest 三档）。
 *      会员/付费曲未登录只下发 30~60s 试听片段（video_duration 明显短于曲目时长），
 *      `resolveAudio()` 会识别并抛 QISHUI_PREVIEW，绝不把片段当整曲下载，也不偷偷换源。
 *
 * 歌词是 QRC 格式（`[行起始ms,行时长]<字偏移,字时长,0>字…`），这里转成标准 LRC；
 * 需要逐字时可以 enhanced=true 生成 `<mm:ss.xx>` 行内时间（多数现代播放器支持）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const config = require('./config');
const logger = require('./logger');

const log = logger.child('qishui');

const UA = 'LunaOpenSDK/1.0.10';
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const PREFIX = '/api/luna/v1/platform';
const TOKEN_URL = `https://open.qishui.com${PREFIX}/client/token/get/`;
const API_BASE = `https://open.douyin.com${PREFIX}`;
/** H5 歌曲页接口：免签名，返回整曲（非会员曲）/试听（会员曲）的音频直链 */
const SEO_TRACK_URL = 'https://beta-luna.douyin.com/luna/h5/seo_track';
/** 抖音/汽水 passport 与 PC 账号接口 */
const PC_BASE = 'https://api.qishui.com';
const LUNA_BASE = 'https://beta-luna.douyin.com';
const PC_UA = 'LunaPC/3.0.0(290101097)';
const APP_UA = 'Luna/19.1.0 Android';
const PASSPORT = {
  aid: '386088', passport_jssdk_version: '2.4.13', passport_jssdk_type: 'normal',
  is_from_ttaccountsdk: '1', next: 'https://api.qishui.com',
  need_logo: 'false', need_short_url: 'false', is_frontier: 'true',
  is_new_login: '1', iid: '27960026095955',
};
/** 二维码 token → 生成二维码时拿到的 Cookie（轮询必须带上） */
const qrCookies = new Map();
function rememberQrCookie(token, cookie) {
  if (!token || !cookie) return;
  qrCookies.set(token, cookie);
  if (qrCookies.size > 50) qrCookies.delete(qrCookies.keys().next().value);
}
const TIMEOUT = Number(process.env.QISHUI_TIMEOUT) || 12000;
const STATE_FILE = path.join(config.ROOT, 'data', 'qishui.json');

// 车机 SDK 的公共参数（缺一个都可能被拒）
const COMMON = {
  aid: '765213', app_id: '765213', app_name: 'byte_autoservice_lite',
  version_code: '100010', version_name: '1.0.10', channel: 'bydSong',
  sdk_aid: '753999', caller_name: 'luna_open_sdk', sdk_version_code: '100000100',
  sdk_version_name: '0.0.1', sdk_channel: 'Test', vehicle_type: 'BYD',
  device_brand: 'BYD', device_type: 'BYD', device_platform: 'android',
  resolution: '1920x1080', os_version: '13', ac: 'wifi',
};

// ---------- 设备标识 / token（都落盘复用，减少被风控的概率） ----------
let state = null;
let tokenCache = { value: '', expireAt: 0 };

function randomDeviceId() {
  const n = BigInt('0x' + crypto.randomBytes(8).toString('hex')) % 9000000000000000000n + 1000000000000000000n;
  return n.toString();
}

function loadState() {
  if (state) return state;
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) || {}; } catch (e) { raw = {}; }
  const deviceId = /^\d{19}$/.test(String(raw.deviceId || '')) ? String(raw.deviceId) : randomDeviceId();
  const a = (raw.auth && typeof raw.auth === 'object') ? raw.auth : {};
  // token / auth.cookie 落盘是 vault:v1:… 密文（见 lib/secret-vault.js），读出时还原
  const vault = require('./secret-vault');
  const tokenPlain = vault.isSealed(raw.token) ? vault.unseal(raw.token) : (typeof raw.token === 'string' ? raw.token : '');
  const cookiePlain = vault.isSealed(a.cookie) ? vault.unseal(a.cookie) : String(a.cookie || '');
  state = {
    deviceId,
    token: tokenPlain,
    tokenExpireAt: Number(raw.tokenExpireAt) || 0,
    auth: cookiePlain ? {
      cookie: cookiePlain,
      userId: String(a.userId || ''),
      nickname: String(a.nickname || ''),
      douyinId: String(a.douyinId || ''),
      isVip: !!a.isVip,
      vipStage: String(a.vipStage || ''),
      savedAt: Number(a.savedAt) || 0,
    } : null,
  };
  const hadPlain = (typeof raw.token === 'string' && raw.token && !vault.isSealed(raw.token)) || (a.cookie && !vault.isSealed(a.cookie));
  if (state.deviceId !== raw.deviceId || hadPlain) saveState();
  return state;
}

function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const vault = require('./secret-vault');
    const out = {
      ...state,
      token: state.token ? vault.seal(state.token) : '',
      auth: state.auth ? { ...state.auth, cookie: state.auth.cookie ? vault.seal(state.auth.cookie) : '' } : null,
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(out, null, 2), 'utf-8');
  } catch (e) { log.warn(`保存汽水设备标识失败：${e.message}`); }
}

function queryString(deviceId) {
  return new URLSearchParams({
    ...COMMON,
    device_id: deviceId, did: deviceId, iid: deviceId,
    vehicle_id: `qishui-${deviceId}`,
    _timestamp: String(Math.floor(Date.now() / 1000)),
    _nonce: String(crypto.randomBytes(2).readUInt16BE()),
  }).toString();
}

async function httpJSON(url, { method = 'GET', body, token } = {}) {
  const headers = { 'user-agent': UA };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['access-token'] = token;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (e) {
    const why = e && e.name === 'TimeoutError' ? `请求超时(${TIMEOUT}ms)` : (e && e.message) || String(e);
    const err = new Error(`汽水音乐连接失败：${why}`);
    err.network = true;
    throw err;
  }
  const text = await res.text();
  if (!text) throw new Error(`汽水音乐返回空响应（HTTP ${res.status}）`);
  let json;
  try { json = JSON.parse(text); } catch (e) { throw new Error('汽水音乐返回的不是 JSON'); }
  if (json.err_no && Number(json.err_no) !== 0) {
    const err = new Error(`汽水音乐拒绝请求（err_no=${json.err_no}${json.err_msg ? `，${json.err_msg}` : ''}）`);
    err.upstreamCode = String(json.err_no);
    throw err;
  }
  if (res.status >= 400) throw new Error(`汽水音乐 HTTP ${res.status}`);
  return json;
}

/** 取 client_token（缓存；expires_time 是很远的未来，所以不必频繁换） */
async function token(force = false) {
  const st = loadState();
  const now = Date.now();
  if (!force && tokenCache.value && tokenCache.expireAt > now) return tokenCache.value;
  if (!force && st.token && st.tokenExpireAt > now) {
    tokenCache = { value: st.token, expireAt: st.tokenExpireAt };
    return st.token;
  }
  const json = await httpJSON(`${TOKEN_URL}?${queryString(st.deviceId)}`);
  const value = String(json.client_token || '');
  if (!value) throw new Error('汽水音乐没有返回 client_token');
  // expires_time 是秒级时间戳；缺省按 6 小时缓存
  const expSec = Number(json.expires_time) || 0;
  const expireAt = expSec > 1e9 ? expSec * 1000 : now + 6 * 3600 * 1000;
  tokenCache = { value, expireAt };
  st.token = value;
  st.tokenExpireAt = expireAt;
  saveState();
  return value;
}

/** 业务接口调用：自动带 token，token 失效（28001008）时刷新重试一次 */
async function call(apiPath, body, retry = true) {
  const st = loadState();
  const tk = await token();
  try {
    const json = await httpJSON(`${API_BASE}${apiPath}?${queryString(st.deviceId)}`, { method: 'POST', body, token: tk });
    return json.data || json;
  } catch (e) {
    if (retry && /^(28001003|28001007|28001008|10007)$/.test(String(e.upstreamCode || ''))) {
      log.info('汽水 client_token 失效，刷新重试');
      tokenCache = { value: '', expireAt: 0 };
      await token(true);
      return call(apiPath, body, false);
    }
    throw e;
  }
}

// ---------- 扫码登录（抖音 App 扫码 → sessionid 落盘） ----------

function setCookiesOf(res) {
  try {
    if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
    const single = res.headers.get('set-cookie');
    return single ? [single] : [];
  } catch (e) { return []; }
}

function publicAuth(a) {
  if (!a || !a.cookie) return { loggedIn: false };
  return {
    loggedIn: true, userId: a.userId || '', nickname: a.nickname || '',
    douyinId: a.douyinId || '', isVip: !!a.isVip, vipStage: a.vipStage || '',
    savedAt: a.savedAt || 0,
  };
}

/** 当前保存的登录 Cookie（没登录返回 ''）；请求时单独传，别把 Cookie 带到 CDN 下载上 */
function authCookie() {
  const a = loadState().auth;
  return (a && a.cookie) ? a.cookie : '';
}

function authErrorMessage(data) {
  return String((data && (data.description || data.desc_url || data.message || data.err_msg || data.status_msg)) || '');
}

/** 生成登录二维码：返回 dataURL（data:image/png;base64,...）与轮询 token */
async function authQrcode() {
  const qs = new URLSearchParams({
    passport_jssdk_version: PASSPORT.passport_jssdk_version,
    passport_jssdk_type: PASSPORT.passport_jssdk_type,
    is_from_ttaccountsdk: PASSPORT.is_from_ttaccountsdk,
    aid: PASSPORT.aid, next: PASSPORT.next,
    need_logo: PASSPORT.need_logo, need_short_url: PASSPORT.need_short_url,
    is_new_login: PASSPORT.is_new_login,
  });
  let res;
  try {
    res = await fetch(`${PC_BASE}/passport/web/get_qrcode/?${qs.toString()}`, {
      headers: { 'user-agent': WEB_UA, accept: 'application/json, text/plain, */*', referer: 'https://www.douyin.com/' },
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (e) {
    const why = e && e.name === 'TimeoutError' ? `请求超时(${TIMEOUT}ms)` : (e && e.message) || String(e);
    throw new Error(`汽水登录二维码连接失败：${why}`);
  }
  if (!res.ok) throw new Error(`汽水登录二维码 HTTP ${res.status}`);
  let json;
  try { json = await res.json(); } catch (e) { throw new Error('汽水登录二维码返回的不是 JSON'); }
  const data = (json && json.data && typeof json.data === 'object') ? json.data : (json || {});
  const token = String(data.token || '');
  const qrcode = String(data.qrcode || '');
  if (!token || !qrcode) throw new Error(`汽水登录接口没有返回二维码${authErrorMessage(data) ? `：${authErrorMessage(data)}` : ''}`);
  const cookie = setCookiesOf(res).map((c) => String(c).split(';')[0].trim()).filter(Boolean).join('; ');
  rememberQrCookie(token, cookie);
  let copy = '';
  try {
    const c = JSON.parse(String(data.copywriting || '{}'));
    copy = String(c.desc || c.title || '').replace(/\[[^\]]*\]/g, '');
  } catch (e) { /* 文案解析失败用默认 */ }
  const exp = Number(data.expire_time) || 0;
  return {
    token, qrcode,
    qrcodeIndexUrl: String(data.qrcode_index_url || ''),
    expireAt: exp ? (exp > 1e12 ? exp : exp * 1000) : 0,
    copywriting: copy || '请使用已登录的抖音 App 扫码验证',
    scanApp: /抖音/.test(copy) ? 'douyin' : '',
  };
}

/** 账号信息（校验登录态）；无效 cookie 会抛错 */
async function fetchMe(cookie) {
  if (!cookie) throw new Error('还没有登录汽水音乐');
  let res;
  try {
    res = await fetch(`${PC_BASE}/luna/pc/me?aid=${PASSPORT.aid}`, {
      headers: { 'user-agent': PC_UA, accept: 'application/json, text/plain, */*', cookie },
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (e) {
    const why = e && e.name === 'TimeoutError' ? `请求超时(${TIMEOUT}ms)` : (e && e.message) || String(e);
    throw new Error(`汽水账号接口连接失败：${why}`);
  }
  const text = await res.text();
  if (!text) throw new Error(`汽水账号接口返回空响应（HTTP ${res.status}）`);
  let json;
  try { json = JSON.parse(text); } catch (e) { throw new Error('汽水账号接口返回的不是 JSON'); }
  const code = Number(json.status_code || (json.status_info && json.status_info.status_code) || 0);
  if (code) {
    const msg = (json.status_info && json.status_info.status_msg) || json.message || authErrorMessage(json) || `status_code=${code}`;
    const err = new Error(`汽水登录态无效：${msg}`);
    err.code = 'QISHUI_AUTH';
    err.upstreamCode = String(code);
    throw err;
  }
  const raw = json.data || json;
  const info = raw.my_info || raw.user || raw;
  return {
    userId: String(info.id || info.uid || ''), nickname: String(info.nickname || info.name || ''),
    douyinId: String(info.douyin_id || info.unique_id || ''),
    isVip: !!(info.is_vip || info.isVip || info.vip_type),
    vipStage: String(info.vip_stage || ''), raw,
  };
}

/** 轮询扫码状态：status = new / scanned / confirmed / expired；确认后保存 sessionid 并拉账号信息 */
async function authCheck(token) {
  const tk = String(token || '').trim();
  if (!tk) throw new Error('缺少二维码 token');
  const qs = new URLSearchParams({
    passport_jssdk_version: PASSPORT.passport_jssdk_version,
    passport_jssdk_type: PASSPORT.passport_jssdk_type,
    is_from_ttaccountsdk: PASSPORT.is_from_ttaccountsdk,
    aid: PASSPORT.aid, iid: PASSPORT.iid,
    need_logo: PASSPORT.need_logo, need_short_url: PASSPORT.need_short_url,
    is_frontier: PASSPORT.is_frontier, token: tk,
    is_new_login: PASSPORT.is_new_login, next: PASSPORT.next,
  });
  const body = new URLSearchParams({
    need_logo: PASSPORT.need_logo, need_short_url: PASSPORT.need_short_url,
    is_frontier: PASSPORT.is_frontier, token: tk,
    is_new_login: PASSPORT.is_new_login, next: PASSPORT.next,
  }).toString();
  const cookie = qrCookies.get(tk) || '';
  let res;
  try {
    res = await fetch(`${PC_BASE}/passport/web/check_qrconnect/?${qs.toString()}`, {
      method: 'POST',
      headers: {
        'user-agent': WEB_UA, 'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json, text/plain, */*', referer: 'https://www.douyin.com/',
        ...(cookie ? { cookie } : {}),
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (e) {
    const why = e && e.name === 'TimeoutError' ? `请求超时(${TIMEOUT}ms)` : (e && e.message) || String(e);
    throw new Error(`汽水扫码状态连接失败：${why}`);
  }
  let json;
  try { json = await res.json(); } catch (e) { throw new Error('汽水扫码状态返回的不是 JSON'); }
  const data = (json && json.data && typeof json.data === 'object') ? json.data : (json || {});
  let status = String(data.status || '').toLowerCase();
  if (!status) {
    const ec = Number(data.error_code || 0);
    status = ec === 0 ? 'new' : 'unknown';
  }
  if (status === 'confirmed') {
    let sessionid = '';
    for (const c of setCookiesOf(res)) {
      const m = String(c).match(/(?:^|[;,]\s*)sessionid=([^;,\s]+)/i);
      if (m) sessionid = m[1];
    }
    if (!sessionid) return { status: 'confirmed', error: '上游已确认登录但没有返回 sessionid' };
    const cookieHeader = `sessionid=${sessionid};`;
    let info = null;
    try { info = await fetchMe(cookieHeader); } catch (e) { log.warn(`汽水登录后拉账号信息失败：${e.message}`); }
    const st = loadState();
    st.auth = {
      cookie: cookieHeader,
      userId: info ? info.userId : '', nickname: info ? info.nickname : '',
      douyinId: info ? info.douyinId : '', isVip: !!(info && info.isVip),
      vipStage: info ? info.vipStage : '', savedAt: Date.now(),
    };
    saveState();
    qrCookies.delete(tk);
    return { status: 'confirmed', profile: publicAuth(st.auth) };
  }
  if (status === 'expired') qrCookies.delete(tk);
  return { status };
}

/** 登录状态（会联网校验 cookie；过期返回 loggedIn:false 并带 error） */
async function loginStatus() {
  const a = loadState().auth;
  if (!a || !a.cookie) return { loggedIn: false };
  try {
    const info = await fetchMe(a.cookie);
    a.userId = info.userId || a.userId;
    a.nickname = info.nickname || a.nickname;
    a.douyinId = info.douyinId || a.douyinId;
    a.isVip = !!info.isVip;
    a.vipStage = info.vipStage || a.vipStage;
    saveState();
    return publicAuth(a);
  } catch (e) {
    return { loggedIn: false, error: (e && e.message) || String(e), expired: e && e.code === 'QISHUI_AUTH' };
  }
}

function logout() {
  const st = loadState();
  st.auth = null;
  saveState();
  return { loggedIn: false };
}

/**
 * 登录态下的 App 播放信息接口（未登录/签名不合法会被上游拒绝，失败时静默回退 H5）。
 * @returns {Promise<{videoModel: string|object}>}
 */
async function mediaPlayer(id, cookie) {
  const tid = String(id || '').trim().replace(/^qishui:/i, '');
  if (!/^\d+$/.test(tid)) throw new Error('汽水音乐 id 不合法');
  const res = await fetch(`${LUNA_BASE}/luna/media-player`, {
    method: 'POST',
    headers: {
      'user-agent': APP_UA, 'content-type': 'application/json; charset=utf-8',
      accept: 'application/json, text/plain, */*', ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({
      media_id: tid, media_type: 'track', queue_type: '',
      enable_refresh_api: false, enable_dash: true,
    }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const text = await res.text();
  if (!text) throw new Error(`汽水播放接口返回空响应（HTTP ${res.status}）`);
  let json;
  try { json = JSON.parse(text); } catch (e) { throw new Error('汽水播放接口返回的不是 JSON'); }
  const code = Number(json.status_code || (json.status_info && json.status_info.status_code) || 0);
  if (code) {
    const msg = (json.status_info && json.status_info.status_msg) || json.message || `status_code=${code}`;
    const err = new Error(msg);
    err.upstreamCode = String(code);
    throw err;
  }
  const d = json.data || json;
  const infos = Array.isArray(d.player_infos) ? d.player_infos : [];
  const hit = infos.find((p) => p && (String(p.media_id || '') === tid || p.video_model || p.video_model_string)) || infos[0] || {};
  const rawVm = hit.video_model || hit.video_model_string || hit.videoModel || (hit.player_info && hit.player_info.video_model);
  if (!rawVm) throw new Error('汽水播放接口未返回 video_model');
  return { videoModel: rawVm };
}

// ---------- 字段归一 ----------

/** 封面：urls[0] + uri + ~c5_375x375.jpg（模板为空时用默认尺寸后缀） */
function coverUrl(cover) {
  if (!cover) return '';
  const uri = String(cover.uri || '');
  if (/^https?:\/\//i.test(uri)) return uri;
  const base = (Array.isArray(cover.urls) && cover.urls[0]) || '';
  if (!base || !uri) return '';
  if (base.includes('{') || (cover.template && cover.template.includes('{'))) {
    const tpl = String(cover.template || '');
    if (tpl) return (base + tpl).replace('{uri}', uri);
  }
  return base + uri + '~c5_375x375.jpg';
}

function normalizeTrack(track, withDetail = false) {
  const base = track.base_info || {};
  const related = track.related_info || {};
  const display = track.display_info || {};
  const artists = (related.artist_links || [])
    .map((a, i) => ({ id: String(a.id || i), name: String(a.name || a.simple_display_name || '') }))
    .filter((a) => a.name);
  const album = related.album_link || {};
  const item = {
    id: String(base.id || ''),
    name: String(base.name || ''),
    subName: String(base.sub_name || ''),
    artistText: artists.map((a) => a.name).join(' / '),
    artists,
    albumId: String(album.id || ''),
    albumName: String(album.name || ''),
    duration: Number(base.duration_ms) || 0,
    cover: coverUrl(display.cover_url),
    _platform: 'qishui',
    _platformName: '汽水音乐',
  };
  if (withDetail) {
    const lyricInfo = (display.lyric_info || {});
    const entity = lyricInfo.lyric_entity || {};
    item._raw = {
      qrc: String(entity.content || ''),
      lyricLang: String(entity.lang || ''),
      hasAudio: !!Object.keys(track.player_info || {}).length,
    };
  }
  return item;
}

// ---------- 音频直链（H5 seo_track → video_model.video_list） ----------

/** 汽水音质档位 → 排序权重（medium < higher < highest < lossless < hi_res/immersive） */
const AUDIO_TIER_RANK = { medium: 1, higher: 2, highest: 3, lossless: 4, hi_res: 5, hires: 5, immersive: 5 };

/** 把项目音质档位（standard / exhigh / lossless / hires…）映射成汽水目标档位权重 */
function targetTierRank(quality) {
  const q = String(quality || '').toLowerCase();
  if (/标准|^(standard|128k|128|medium)$/.test(q)) return 1;
  if (/无损|lossless|flac|16bit|cd/.test(q)) return 4;
  if (/高解析|hires|hi-res|24bit|master|jymaster|sky|jyeffect|母带|至臻/.test(q)) return 5;
  // exhigh / 320k / 未指定：汽水最高给到 highest（约 256k AAC），直接取它
  return 3;
}

/** 从 video_list 中按目标档位选最优可用音频（不超过目标档，缺档时退到最接近的） */
function pickAudioVariant(variants, quality) {
  const list = (Array.isArray(variants) ? variants : []).filter((v) => v && v.url);
  if (!list.length) return null;
  const target = targetTierRank(quality);
  const rankOf = (v) => AUDIO_TIER_RANK[String(v.quality || '').toLowerCase()] || 0;
  const sorted = list.slice().sort((a, b) => rankOf(b) - rankOf(a) || (b.bitrate || 0) - (a.bitrate || 0));
  const fit = sorted.find((v) => rankOf(v) && rankOf(v) <= target);
  if (fit) return fit;
  // 目标很低的（如 standard 但只有 higher/highest）或档位名未知：取最低一档
  return sorted[sorted.length - 1];
}

/** 解析 video_model（接口里是 JSON 字符串，也兼容已解析对象） */
function parseVideoModel(raw) {
  let vm = raw;
  if (typeof raw === 'string') {
    try { vm = JSON.parse(raw); } catch (e) { return null; }
  }
  if (!vm || typeof vm !== 'object') return null;
  const videoList = Array.isArray(vm.video_list) ? vm.video_list : [];
  const list = videoList.map((v) => {
    const meta = (v && v.video_meta) || {};
    const backups = [];
    if (typeof v.backup_url === 'string' && v.backup_url) backups.push(v.backup_url);
    else if (Array.isArray(v.backup_url)) backups.push(...v.backup_url);
    if (Array.isArray(v.backup_url_list)) backups.push(...v.backup_url_list);
    const urls = [v.main_url, ...backups].filter((u) => typeof u === 'string' && /^https?:\/\//.test(u));
    return {
      quality: String(meta.quality || ''),
      bitrate: Number(meta.real_bitrate || meta.bitrate) || 0,
      size: Number(meta.size) || 0,
      codec: String(meta.codec_type || ''),
      format: String(meta.vtype || ''),
      sampleRate: Number(meta.audio_sample_rate) || 0,
      url: urls[0] || '',
      backups: urls.slice(1),
    };
  }).filter((v) => v.url);
  return {
    status: Number(vm.status) || 0,
    videoDuration: Number(vm.video_duration) || 0,
    expireAt: Number(vm.url_expire) || 0,
    mediaType: String(vm.media_type || ''),
    list,
  };
}

/** 取 H5 歌曲页详情（含 track 元数据与 track_player）；已登录时带上 Cookie（部分曲目权限不同） */
async function seoTrack(id, cookie = '') {
  const tid = String(id || '').trim().replace(/^qishui:/i, '');
  if (!/^\d+$/.test(tid)) throw new Error('汽水音乐 id 不合法');
  let res;
  try {
    res = await fetch(`${SEO_TRACK_URL}?track_id=${encodeURIComponent(tid)}`, {
      headers: {
        'user-agent': WEB_UA, accept: 'application/json, text/plain, */*', referer: 'https://music.douyin.com/',
        ...(cookie ? { cookie } : {}),
      },
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (e) {
    const why = e && e.name === 'TimeoutError' ? `请求超时(${TIMEOUT}ms)` : (e && e.message) || String(e);
    throw new Error(`汽水音乐音频页连接失败：${why}`);
  }
  if (!res.ok) throw new Error(`汽水音乐音频页 HTTP ${res.status}`);
  let json;
  try { json = await res.json(); } catch (e) { throw new Error('汽水音乐音频页返回的不是 JSON'); }
  const track = json && json.seo_track && json.seo_track.track;
  if (!track) throw new Error('汽水音乐没有返回这首歌的音频页信息');
  return { track, trackPlayer: json.track_player || {} };
}

/**
 * 解析汽水音频直链。
 * @param {string} id 汽水 track_id（可带 qishui: 前缀）
 * @param {object} [opts] { quality }
 * @returns {Promise<{url,backups,quality,bitrate,size,format,codec,durationMs,trackDurationMs,expireAt,headers}>}
 * 会员/付费曲未登录只返回试听片段：抛 err.code='QISHUI_PREVIEW'，调用方不得当整曲下载。
 */
async function resolveAudio(id, opts = {}) {
  const cookie = authCookie();
  let track = null;
  const candidates = [];
  let h5Err = null;
  try {
    const h5 = await seoTrack(id, cookie);
    track = h5.track;
    const vm = parseVideoModel(h5.trackPlayer.video_model);
    if (vm && vm.list.length) candidates.push(vm);
  } catch (e) {
    h5Err = e;
    if (!cookie) throw e;
  }
  // 已登录：再试 App 播放接口（/luna/media-player），拿到整曲流时优先于 H5 试听片段
  if (cookie) {
    try {
      const mp = await mediaPlayer(id, cookie);
      const vm = parseVideoModel(mp && mp.videoModel);
      if (vm && vm.list.length) candidates.push(vm);
    } catch (e) {
      log.debug(`汽水 media-player 不可用，回退 H5：${e.message}`);
    }
  }
  if (!candidates.length) throw h5Err || new Error('汽水音乐未返回可用音频流（可能无版权或已下架）');

  const trackDur = Number(track && track.duration) || 0;      // 曲目声明时长（ms）
  const durOf = (vm) => (vm.videoDuration ? Math.round(vm.videoDuration * 1000) : 0);
  const previewErr = (streamMs) => {
    const err = new Error(`汽水音乐仅返回试听片段（${Math.round(streamMs / 1000)}s / 全长 ${Math.round(trackDur / 1000)}s），${cookie ? '当前账号未获得完整版播放权限' : '未登录无法下载完整版'}`);
    err.code = 'QISHUI_PREVIEW';
    err.preview = true;
    return err;
  };
  // 优先选非试听候选；都短就是会员曲试听，明确报错
  const full = candidates.find((vm) => {
    const d = durOf(vm);
    return d && (!trackDur || d >= trackDur * 0.8);
  });
  const vm = full || candidates[0];
  const streamDur = durOf(vm);
  if (trackDur && streamDur && streamDur < trackDur * 0.8) throw previewErr(streamDur);

  const v = pickAudioVariant(vm.list, opts.quality);
  if (!v) throw new Error('汽水音乐未返回可用音频流');
  const estMs = v.size && v.bitrate ? Math.round((v.size * 8 / v.bitrate) * 1000) : 0;
  const actualMs = streamDur || estMs;
  if (trackDur && actualMs && actualMs < trackDur * 0.8) throw previewErr(actualMs);

  return {
    url: v.url,
    backups: v.backups,
    quality: v.quality || 'highest',
    bitrate: v.bitrate,
    size: v.size,
    format: v.format || 'm4a',
    codec: v.codec,
    durationMs: actualMs,
    trackDurationMs: trackDur,
    expireAt: vm.expireAt || 0,
    headers: { 'User-Agent': WEB_UA, Referer: 'https://music.douyin.com/' },
    trackName: String(track.name || ''),
  };
}

// ---------- 对外接口 ----------

/**
 * 搜索单曲。
 * @param {string} keyword
 * @param {object} [opts] { limit, page }
 * @returns {Promise<{ items: object[], total: number, hasMore: boolean }>}
 */
async function search(keyword, opts = {}) {
  const q = String(keyword || '').trim();
  if (!q) throw new Error('请输入搜索关键词');
  const limit = Math.max(1, Math.min(60, Number(opts.limit) || 10));
  const page = Math.max(1, Number(opts.page) || 1);
  const want = Math.min(limit * page, 60);

  const items = [];
  let cursor = '0';
  let hasMore = false;
  // 单次最多 20 条，按 cursor 向前翻到够数为止（最多 3 次请求）
  for (let round = 0; round < 3 && items.length < want; round++) {
    const searchId = crypto.randomUUID();
    const data = await call('/search/', {
      q,
      cursor: String(cursor),
      search_id: searchId,
      from_search_id: searchId,
      search_method: 'input',
      search_type: 'track',
      search_scene: 'normal',
      scene_name: 'search',
      ab_param: '',
      last_viewed_media: {},
      common_params: {},
    });
    const groups = Array.isArray(data.result_groups) ? data.result_groups : [];
    const group = groups.find((g) => g.id === 'tracks') || groups[0] || { data: [] };
    const tracks = (group.data || []).map((x) => (x && x.entity ? x.entity.track : null)).filter(Boolean);
    tracks.forEach((t) => {
      const item = normalizeTrack(t);
      if (item.id && !items.some((x) => x.id === item.id)) items.push(item);
    });
    hasMore = group.has_more === true;
    const next = String(group.next_cursor || '');
    if (!hasMore || !tracks.length || !next || next === cursor) break;
    cursor = next;
  }

  const start = (page - 1) * limit;
  return { items: items.slice(start, start + limit), total: items.length, hasMore };
}

/** 单曲详情（含歌词 QRC 与「是否有音频直链」） */
async function detail(id) {
  const tid = String(id || '').trim();
  if (!/^\d+$/.test(tid)) throw new Error('汽水音乐 id 不合法');
  const data = await call('/media/mget/', {
    media_list: [{ id: tid, type: 'track' }],
    card_context: {},
  });
  const list = Array.isArray(data.media_list) ? data.media_list : [];
  const hit = list.find((m) => m && (String(m.media_id || '') === tid || m.track_entity));
  const track = hit && (hit.track_entity || hit.track);
  if (!track) throw new Error('汽水音乐没有返回这首歌的详情');
  return normalizeTrack(track, true);
}

/**
 * 歌词。返回 { lrc, qrc, source, hasAudio }
 * @param {string} id
 * @param {object} [opts] { enhanced } 逐字增强 LRC
 */
async function lyric(id, opts = {}) {
  const d = await detail(id);
  const qrc = (d._raw && d._raw.qrc) || '';
  if (!qrc) throw new Error('这首歌在汽水音乐没有歌词');
  const lrc = qrcToLrc(qrc, { enhanced: !!opts.enhanced });
  return {
    lrc,
    qrc,
    source: 'qishui',
    lang: (d._raw && d._raw.lyricLang) || '',
    hasAudio: !!(d._raw && d._raw.hasAudio),
    translated: '',
    romaji: '',
    lyricist: '',
    composer: '',
  };
}

// ---------- QRC → LRC ----------

function stamp(ms, cs = true) {
  const total = Math.max(0, Math.round(Number(ms) || 0));
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const frac = total % 1000;
  const tail = cs ? String(Math.floor(frac / 10)).padStart(2, '0') : String(frac).padStart(3, '0');
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${tail}`;
}

/**
 * QRC（汽水逐字歌词）→ LRC。
 * QRC 行形如：`[22280,3990]<0,310,0>都<2960,260,0>是<…>`
 *   - `[起始ms,行时长]`          ← 整行
 *   - `<字偏移ms,字时长,0>字`     ← 每个字（偏移相对行起点）
 *
 * enhanced=true 时输出 `[00:22.28]<00:22.28>都<00:25.24>是…`（行内逐字，AMLL/洛雪等支持）。
 */
function qrcToLrc(qrc, opts = {}) {
  const lines = [];
  for (const raw of String(qrc || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^\[(\d+),(\d+)\](.*)$/.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const body = m[3] || '';

    // 每个 `<偏移,时长,0>` 后面紧跟的字/词（直到下一个标签）
    const words = [];
    let text = '';
    const re = /<(\d+),(\d+),\d+>([^<]*)/g;
    let wm;
    while ((wm = re.exec(body)) !== null) {
      const piece = wm[3] || '';
      words.push({ offset: Number(wm[1]), text: piece });
      text += piece;
    }

    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) continue;

    if (opts.enhanced && words.length) {
      const base = words[0].offset;
      let out = `[${stamp(start)}]`;
      for (const w of words) {
        if (!w.text) continue;
        out += `<${stamp(start + w.offset - base)}>${w.text}`;
      }
      lines.push({ start, text: out });
    } else {
      lines.push({ start, text: `[${stamp(start)}]${clean}` });
    }
  }

  lines.sort((a, b) => a.start - b.start);
  const seen = new Set();
  return lines
    .filter((l) => {
      if (seen.has(l.start)) return false;
      seen.add(l.start);
      return true;
    })
    .map((l) => l.text)
    .join('\n');
}

/** 健康检查（给 /api/qishui/health 用） */
async function health() {
  try {
    await token();
    const r = await search('晴天', { limit: 1 });
    const auth = publicAuth(loadState().auth);
    return {
      ok: true, items: r.items.length, deviceId: loadState().deviceId.slice(0, 4) + '***',
      loggedIn: !!auth.loggedIn, nickname: auth.nickname || '', isVip: !!auth.isVip,
    };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

module.exports = {
  id: 'qishui', name: '汽水音乐', search, detail, lyric, qrcToLrc, health, coverUrl,
  resolveAudio, seoTrack, parseVideoModel, pickAudioVariant,
  authQrcode, authCheck, loginStatus, logout, fetchMe, mediaPlayer,
};
