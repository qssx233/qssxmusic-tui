/**
 * B 站音乐前端逻辑（收藏夹 / 链接搜索 / 下载库 · 元数据）
 * 依赖 app.js 里的全局工具：api()、esc()、fmtDur()、fmtSize()
 */
'use strict';

const $b = (id) => document.getElementById(id);

const biliState = {
  tab: 'fav',
  loggedIn: false,
  account: null,
  // 收藏夹
  folders: [],
  folderKw: '',
  mediaId: 0,
  favTitle: '',
  favCount: 0,
  favItems: [],
  favSel: new Set(),
  favPn: 1,
  favHasMore: false,
  // 链接 / 搜索
  parseItems: [],
  parseSel: new Set(),
  searchItems: [],
  searchSel: new Set(),
  // 下载库
  libItems: [],
  libBvids: new Set(),
  libSel: new Set(),
  libKw: '',
  libFilter: 'all',
  libSort: 'recent',
  libLoading: false,
  // 元数据
  metaTargets: [],
  metaCandidates: [],
  metaSongId: null,
  metaCurrent: null,
  // 登录
  qrKey: null,
  qrTimer: null,
  qrGen: 0,
  // 队列
  queueTaskId: null,
  queueRunning: false,
  cancelling: false,
  queueCollapsed: false,
  queueRows: new Map(),
  failedItems: [],
  lastPayload: null,
  es: null,
  loadingFav: false,
  // 收藏夹分页请求代次：快速切换收藏夹时，慢的旧请求回来不能覆盖新夹的列表
  favGen: 0,
  // 封面
  coverId: null,
  coverSources: [],
  coverUrl: '',
  coverCrop: null, // {x,y,size} 相对原图比例
};

/* ============================ 通用 UI 小工具 ============================ */

function biliToast(msg, type = '') {
  if (!msg) return;
  let wrap = document.querySelector('.bili-toast-wrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'bili-toast-wrap';
    document.body.appendChild(wrap);
  }
  const el = document.createElement('div');
  el.className = `bili-toast ${type}`;
  el.textContent = String(msg);
  wrap.appendChild(el);
  // 最多同时 3 条，旧的先走
  while (wrap.children.length > 3) wrap.firstElementChild.remove();
  const ttl = type === 'err' ? 5200 : 2800;
  setTimeout(() => {
    el.style.transition = 'opacity .18s, transform .18s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 200);
  }, ttl);
}

/** 轻量确认框，替代原生 confirm（返回 Promise<boolean>） */
function biliConfirm(msg, opts = {}) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'bili-confirm-wrap';
    wrap.innerHTML = `
      <div class="bili-confirm" role="dialog" aria-modal="true">
        <p>${esc(msg)}</p>
        ${opts.hint ? `<div class="hint">${esc(opts.hint)}</div>` : ''}
        <div class="bili-confirm-actions">
          <button class="md-btn md-btn--text" data-act="no">${esc(opts.cancel || '取消')}</button>
          <button class="md-btn md-btn--filled ${opts.danger ? 'bili-btn-danger' : ''}" data-act="ok">${esc(opts.ok || '确定')}</button>
        </div>
      </div>`;
    const done = (v) => {
      document.removeEventListener('keydown', onKey, true);
      wrap.remove();
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
    };
    // 用捕获阶段 + stopPropagation，避免 Esc 连下面的对话框一起关掉
    document.addEventListener('keydown', onKey, true);
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap) return done(false);
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      done(btn.dataset.act === 'ok');
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(wrap);
    setTimeout(() => {
      const ok = wrap.querySelector('[data-act="ok"]');
      if (ok) ok.focus();
    }, 30);
  });
}

function biliChip(text, cls = '') {
  return `<span class="bili-st ${cls}">${esc(text)}</span>`;
}

function thumbHtml(url, alt = '') {
  if (!url) return '<div class="bili-thumb--ph"></div>';
  return `<img class="bili-thumb" src="${esc(url)}" alt="${esc(alt)}" referrerpolicy="no-referrer" loading="lazy" onerror="this.style.display='none'">`;
}

function fmtDate(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts * 1000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  } catch (e) { return ''; }
}

function biliSetBusy(id, busy, busyText) {
  const el = $b(id);
  if (!el) return;
  if (busy) {
    if (!el.dataset.raw) el.dataset.raw = el.innerHTML;
    el.disabled = true;
    if (busyText) el.textContent = busyText;
  } else {
    el.disabled = false;
    if (el.dataset.raw) { el.innerHTML = el.dataset.raw; delete el.dataset.raw; }
  }
}

/* ============================ 打开 / 标签 ============================ */

async function biliOpen() {
  $b('biliModal').style.display = 'flex';
  await biliRefreshAccount();
  if (biliState.tab === 'fav') await biliLoadFavorites();
  if (biliState.tab === 'lib') await biliLoadLib();
  if (biliState.tab === 'link') await biliEnsureLibIndex();
  biliConnectQueue();
  biliRestoreRunningTask();
}

function biliSwitchTab(tab) {
  biliState.tab = tab;
  document.querySelectorAll('#biliTabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  ['fav', 'link', 'lib'].forEach((t) => {
    const el = $b(`biliTab${t.charAt(0).toUpperCase() + t.slice(1)}`);
    if (el) el.classList.toggle('active', t === tab);
  });
  if (tab === 'fav') biliLoadFavorites();
  if (tab === 'lib') biliLoadLib();
  if (tab === 'link') biliEnsureLibIndex();
}

/* ============================ 账号 ============================ */

async function biliRefreshAccount() {
  const r = await api('/api/bili/login-status');
  const chip = $b('biliAccountChip');
  biliState.loggedIn = !!(r && r.loggedIn);
  biliState.account = biliState.loggedIn ? r : null;
  if (biliState.loggedIn) {
    chip.textContent = `B站：${r.uname}`;
    chip.title = `UID ${r.mid}${r.vip ? ' · 大会员' : ''} · 点击管理账号`;
  } else {
    chip.textContent = 'B站：未登录';
    chip.title = '点击扫码登录 / 切换账号';
  }
  return biliState.loggedIn;
}

async function biliOpenLogin() {
  $b('biliLoginModal').style.display = 'flex';
  await biliLoadAccounts();
  biliRefreshQr();
}

async function biliLoadAccounts() {
  const el = $b('biliAccountList');
  const r = await api('/api/bili/accounts');
  if (!r.ok) { el.innerHTML = `<div class="hint">${esc(r.error || '读取失败')}</div>`; return; }
  const list = r.accounts || [];
  if (!list.length) {
    el.innerHTML = '<div class="hint">还没有保存的账号，扫码登录后会出现在这里</div>';
    return;
  }
  el.innerHTML = list.map((a) => `
    <div class="bili-acc ${a.active ? 'active' : ''}" data-mid="${esc(a.mid)}">
      ${a.face ? `<img src="${esc(a.face)}" referrerpolicy="no-referrer" alt="">` : '<div class="bili-thumb--ph" style="width:36px;height:36px;border-radius:50%"></div>'}
      <div class="acc-main">
        <div class="acc-name">${esc(a.name)}${a.active ? biliChip('当前', 'bili-st--ok') : ''}</div>
        <div class="acc-sub">UID ${esc(a.mid)}${a.vip ? ' · 大会员' : ''}${a.level ? ' · LV' + esc(a.level) : ''}</div>
      </div>
      ${a.active ? '' : `<button class="md-btn md-btn--text md-btn--sm" data-act="switch" data-mid="${esc(a.mid)}">切换</button>`}
      <button class="icon-btn danger" data-act="del" data-mid="${esc(a.mid)}" title="删除该账号">🗑</button>
    </div>`).join('');

  el.querySelectorAll('[data-act="switch"]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const rr = await api('/api/bili/accounts/switch', { method: 'POST', body: JSON.stringify({ mid: btn.dataset.mid }) });
      btn.disabled = false;
      if (!rr.ok) { biliToast('切换失败：' + rr.error, 'err'); return; }
      await biliAfterAccountChange(`已切换到 ${rr.account.name}`);
      biliToast(`已切换到 ${rr.account.name}`, 'ok');
    });
  });
  el.querySelectorAll('[data-act="del"]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ok = await biliConfirm('从账号列表删除该账号？', { hint: '只删本地保存的 cookie，不影响 B 站账号本身；之后可重新扫码添加。', ok: '删除' });
      if (!ok) return;
      const rr = await api(`/api/bili/accounts/${encodeURIComponent(btn.dataset.mid)}`, { method: 'DELETE' });
      if (!rr.ok) { biliToast('删除失败：' + rr.error, 'err'); return; }
      await biliLoadAccounts();
      await biliRefreshAccount();
    });
  });
}

async function biliAfterAccountChange(msg) {
  await biliRefreshAccount();
  await biliLoadAccounts();
  await biliLoadFavorites(true);
  if (msg) $b('biliFavHint').textContent = msg;
}

async function biliRefreshQr() {
  const gen = ++biliState.qrGen;
  if (biliState.qrTimer) { clearInterval(biliState.qrTimer); biliState.qrTimer = null; }
  $b('biliQrBox').innerHTML = '<div class="empty"><p>正在生成二维码…</p></div>';
  $b('biliQrStatus').textContent = '';
  const r = await api('/api/bili/qr/generate', { method: 'POST', body: '{}' });
  if (gen !== biliState.qrGen) return;
  if (!r.ok) {
    $b('biliQrBox').innerHTML = `<div class="empty"><p>生成失败</p><p class="empty-sub">${esc(r.error)}</p></div>`;
    return;
  }
  biliState.qrKey = r.qrcodeKey;
  $b('biliQrBox').innerHTML = `<img src="${esc(r.qrimg)}" alt="B 站扫码登录">`;
  $b('biliQrStatus').textContent = '用 B 站 App 扫一扫，并在手机上确认登录';

  let tries = 0;
  biliState.qrTimer = setInterval(async () => {
    if (gen !== biliState.qrGen) { clearInterval(biliState.qrTimer); biliState.qrTimer = null; return; }
    if (!$b('biliLoginModal') || $b('biliLoginModal').style.display === 'none') {
      clearInterval(biliState.qrTimer); biliState.qrTimer = null; return;
    }
    if (++tries > 90) {
      clearInterval(biliState.qrTimer); biliState.qrTimer = null;
      $b('biliQrStatus').textContent = '二维码已过期，请点「刷新二维码」';
      return;
    }
    const chk = await api('/api/bili/qr/check', { method: 'POST', body: JSON.stringify({ qrcodeKey: r.qrcodeKey }) });
    if (!chk || !chk.ok) return;
    if (chk.status === 'success') {
      clearInterval(biliState.qrTimer); biliState.qrTimer = null;
      const who = chk.account && chk.account.name ? `（${esc(chk.account.name)}）` : '';
      $b('biliQrBox').innerHTML = `<div class="empty"><div class="empty-icon" style="color:var(--md-success)">✓</div><p>登录成功${who}</p><p class="empty-sub">cookie 已保存，账号已加入列表</p></div>`;
      $b('biliQrStatus').textContent = '';
      await biliAfterAccountChange('');
      biliToast(`登录成功${who}`, 'ok');
      setTimeout(() => { $b('biliLoginModal').style.display = 'none'; }, 900);
    } else if (chk.status === 'scanned') {
      $b('biliQrStatus').textContent = '已扫码，请在手机上点「确认登录」…';
    } else if (chk.status === 'expired') {
      clearInterval(biliState.qrTimer); biliState.qrTimer = null;
      $b('biliQrStatus').textContent = '二维码已过期，请点「刷新二维码」';
    }
  }, 2000);
}

async function biliSaveCookie() {
  const cookie = $b('biliCookieInput').value.trim();
  if (!cookie) return biliToast('请先粘贴 cookie', 'err');
  const r = await api('/api/bili/accounts/cookie', { method: 'POST', body: JSON.stringify({ cookie }) });
  if (!r.ok) return biliToast('保存失败：' + r.error, 'err');
  $b('biliCookieInput').value = '';
  await biliAfterAccountChange(`已保存账号 ${r.account.name}`);
  biliToast(`登录成功：${r.account.name}`, 'ok');
}

async function biliLogout() {
  const ok = await biliConfirm('退出当前 B 站账号？', { hint: '账号记录会保留在列表里，随时可以切回来。', ok: '退出' });
  if (!ok) return;
  await api('/api/bili/accounts/logout', { method: 'POST', body: '{}' });
  await biliAfterAccountChange('已退出登录');
  biliToast('已退出登录');
}

/* ============================ 收藏夹 ============================ */

/**
 * 收藏夹 / 搜索 / 下载库条目 → 播放器能吃的歌曲对象。
 * 约定 duration 统一毫秒（B 站接口给的是秒），id 用 bili: 前缀，
 * 后端 preview 见到 bvid 就走 B 站取流分支（已下载的会直接播本地文件）。
 */
function biliSongOf(it) {
  const m = it.meta || {};
  const cover = String(m.cover || it.cover || '').replace(/^http:\/\//i, 'https://');
  return {
    id: `bili:${it.bvid || it.id}`,
    bvid: it.bvid || it.id,
    cid: it.cid || undefined,
    _platform: 'bilibili',
    name: m.name || it.title || it.bvid || it.id,
    artists: [m.artist || it.upper].filter(Boolean),
    artistText: m.artist || it.upper || '',
    albumName: m.album || it.favName || 'B站',
    duration: Math.round((Number(it.duration) || 0) * 1000),
    // 后端/AMLL 要用原始地址（它们自己下载），本页播放条用代理地址绕开防盗链
    cover: cover || '',
    coverProxy: cover ? biliCoverProxyUrl(cover) : '',
  };
}

/** 点 ▶：同一首=暂停/继续，否则换歌（复用 app.js 的播放条与后端 ffplay） */
function biliPlayItem(it, btn) {
  if (typeof pvToggle !== 'function') { biliToast('播放器未就绪（app.js 未加载）', 'err'); return; }
  Promise.resolve(pvToggle(biliSongOf(it), btn))
    .catch((e) => biliToast(`试听失败：${(e && e.message) || e}`, 'err'));
}

async function biliLoadFavorites(force = false) {
  const hint = $b('biliFavHint');
  const foldersEl = $b('biliFavFolders');
  const layoutEl = $b('biliFavLayout');
  const emptyEl = $b('biliFavEmpty');
  if (!biliState.loggedIn) {
    hint.textContent = '未登录：登录后可以读取你的收藏夹并批量下载';
    layoutEl.style.display = 'none';
    emptyEl.style.display = 'flex';
    emptyEl.innerHTML = `
      <div class="bili-empty-illus"><svg class="ic"><use href="#i-bili"/></svg></div>
      <h3>登录后就能读取你的收藏夹</h3>
      <p>扫码登录 B 站账号，把收藏夹里的音乐视频一键下成 MP3，<br>自动匹配网易云元数据（封面 / 歌词 / 歌手 / 专辑）。</p>
      <button class="md-btn md-btn--filled" id="biliGoLogin"><svg class="ic"><use href="#i-qr"/></svg>扫码登录</button>
      <p class="hint">支持多账号切换；登录信息只保存在本机 <code>data/bili-accounts.json</code></p>
      <div class="bili-empty-alt">
        <span class="hint">不想登录？也可以</span>
        <button class="md-btn md-btn--text md-btn--sm" data-go="link" data-focus="biliLinkInput">粘贴视频链接下载</button>
        <button class="md-btn md-btn--text md-btn--sm" data-go="link" data-focus="biliSearchInput">搜索 B 站视频</button>
      </div>`;
    const btn = $b('biliGoLogin');
    if (btn) btn.addEventListener('click', biliOpenLogin);
    emptyEl.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => {
      biliSwitchTab(b.dataset.go);
      const target = b.dataset.focus && $b(b.dataset.focus);
      if (target) setTimeout(() => target.focus(), 60);
    }));
    $b('biliFavBulk').style.display = 'none';
    $b('biliFavListHead').textContent = '';
    biliState.favItems = [];
    biliState.favSel.clear();
    biliUpdateFavCount();
    return;
  }
  layoutEl.style.display = '';
  emptyEl.style.display = 'none';
  if (biliState.loadingFav) return;
  biliState.loadingFav = true;
  hint.textContent = '正在读取收藏夹…';
  const r = await api('/api/bili/favorites');
  biliState.loadingFav = false;
  if (!r.ok) {
    hint.textContent = r.error || '读取收藏夹失败';
    foldersEl.innerHTML = `<div class="bili-empty">${esc(r.error || '读取失败')}</div>`;
    return;
  }
  biliState.folders = r.folders || [];
  hint.textContent = `${r.user.uname} · 共 ${biliState.folders.length} 个收藏夹`;
  $b('biliFolderSearch').style.display = biliState.folders.length > 6 ? '' : 'none';
  if (!biliState.folders.length) {
    foldersEl.innerHTML = '<div class="bili-empty">这个账号还没有创建收藏夹</div>';
    return;
  }
  biliRenderFolders();

  // 默认选第一个（或之前选中的）
  const keep = biliState.folders.find((f) => Number(f.id) === Number(biliState.mediaId));
  const target = keep || biliState.folders[0];
  if (target) {
    biliState.mediaId = target.id;
    biliState.favTitle = target.title;
    biliState.favCount = target.count || 0;
    foldersEl.querySelectorAll('.bili-folder').forEach((x) => x.classList.toggle('active', String(x.dataset.id) === String(target.id)));
    await biliLoadFavPage(1, false);
  }
  if (force) { /* 强制刷新时上面已经重载 */ }
}

function biliRenderFolders() {
  const el = $b('biliFavFolders');
  const kw = (biliState.folderKw || '').trim().toLowerCase();
  const list = kw ? biliState.folders.filter((f) => String(f.title || '').toLowerCase().includes(kw)) : biliState.folders;
  if (!list.length) {
    el.innerHTML = `<div class="bili-empty">没有匹配「${esc(biliState.folderKw)}」的收藏夹</div>`;
    return;
  }
  el.innerHTML = list.map((f) => `
    <button class="bili-folder ${Number(f.id) === Number(biliState.mediaId) ? 'active' : ''}" data-id="${esc(f.id)}" data-title="${esc(f.title)}" data-count="${esc(f.count || 0)}" title="${esc(f.title)}">
      <span class="folder-name">${esc(f.title)}</span><span class="cnt">${esc(f.count || 0)}</span>
    </button>`).join('');
  el.querySelectorAll('.bili-folder').forEach((btn) => {
    btn.addEventListener('click', () => {
      el.querySelectorAll('.bili-folder').forEach((x) => x.classList.remove('active'));
      btn.classList.add('active');
      biliState.mediaId = btn.dataset.id;
      biliState.favTitle = btn.dataset.title;
      biliState.favCount = Number(btn.dataset.count) || 0;
      biliState.favSel.clear();
      biliLoadFavPage(1, false);
    });
  });
}

async function biliLoadFavPage(pn, append) {
  if (!biliState.mediaId) return;
  const gen = ++biliState.favGen;
  const listEl = $b('biliFavList');
  if (!append) {
    listEl.innerHTML = '<div class="hint">正在加载…</div>';
    biliState.favItems = [];
    biliState.favSel.clear();
  }
  const r = await api(`/api/bili/favorites/${encodeURIComponent(biliState.mediaId)}?pn=${pn}&ps=20`);
  // 期间切了收藏夹（或又翻了一页）：这份结果作废，否则会把新夹的列表换成旧夹的
  if (gen !== biliState.favGen) return;
  if (!r.ok) { listEl.innerHTML = `<div class="bili-empty">${esc(r.error)}</div>`; return; }
  biliState.favPn = pn;
  biliState.favHasMore = !!r.hasMore;
  const items = (r.items || []).map((x) => ({ ...x, favName: biliState.favTitle }));
  biliState.favItems = append ? biliState.favItems.concat(items) : items;
  biliRenderFavList();
  $b('btnBiliFavMore').style.display = biliState.favHasMore ? '' : 'none';
  $b('btnBiliFavMore').textContent = biliState.favHasMore ? '加载更多' : '';
  $b('biliFavBulk').style.display = biliState.favItems.length ? '' : 'none';
}

function biliRenderFavList() {
  const el = $b('biliFavList');
  const head = $b('biliFavListHead');
  if (!biliState.favItems.length) {
    el.innerHTML = '<div class="bili-empty">这个收藏夹是空的</div>';
    head.textContent = '';
    return;
  }
  const loaded = biliState.favItems.length;
  const total = biliState.favCount || loaded;
  head.innerHTML = `<span>${esc(biliState.favTitle)}</span><span>·</span><span>共 ${esc(total)} 个视频，已加载 ${loaded}${biliState.favHasMore ? '（还有更多）' : ''}</span>`;
  el.innerHTML = biliState.favItems.map((it) => `
    <div class="bili-item ${biliState.favSel.has(it.bvid) ? 'selected' : ''}" data-bvid="${esc(it.bvid)}">
      <input type="checkbox" class="bili-cb" ${biliState.favSel.has(it.bvid) ? 'checked' : ''}>
      ${thumbHtml(it.cover, it.title)}
      <div class="bili-item-main">
        <div class="bili-item-title">${esc(it.title)}${biliState.libBvids.has(it.bvid) ? biliChip('已在库', 'bili-st--ok') : ''}</div>
        <div class="bili-item-sub">${esc(it.upper || '未知 UP')} · ${fmtDur((it.duration || 0) * 1000)} · 播放 ${esc(it.play || 0)} · ${fmtDate(it.pubtime)}</div>
      </div>
      <div class="bili-item-ops">
        <button class="icon-btn" data-act="play" title="试听（本机后端出声）">▶</button>
        <button class="icon-btn" data-act="dl" title="单独下载">⬇</button>
      </div>
    </div>`).join('');

  el.querySelectorAll('.bili-item').forEach((row) => {
    const bvid = row.dataset.bvid;
    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const cb = row.querySelector('.bili-cb');
      if (e.target === cb) { biliToggleFav(bvid, cb.checked); return; }
      cb.checked = !cb.checked;
      biliToggleFav(bvid, cb.checked);
    });
    row.querySelector('[data-act="play"]').addEventListener('click', () => {
      const it = biliState.favItems.find((x) => x.bvid === bvid);
      if (it) biliPlayItem(it, row.querySelector('[data-act="play"]'));
    });
    row.querySelector('[data-act="dl"]').addEventListener('click', () => {
      const it = biliState.favItems.find((x) => x.bvid === bvid);
      if (it) biliDownloadItems([it], { label: `B站：${it.title}`, folderByFav: true });
    });
  });
  biliUpdateFavCount();
}

function biliToggleFav(bvid, checked) {
  if (checked) biliState.favSel.add(bvid); else biliState.favSel.delete(bvid);
  const row = document.querySelector(`#biliFavList .bili-item[data-bvid="${CSS.escape(bvid)}"]`);
  if (row) row.classList.toggle('selected', checked);
  biliUpdateFavCount();
}

function biliUpdateFavCount() {
  const n = biliState.favSel.size;
  $b('biliFavCount').textContent = `已选 ${n} 首`;
  const all = biliState.favItems.length;
  const selAll = $b('biliFavSelAll');
  if (selAll) {
    selAll.checked = all > 0 && n >= all;
    selAll.indeterminate = n > 0 && n < all;
    selAll.disabled = all === 0;
  }
  $b('btnBiliFavDownload').disabled = n === 0;
  $b('btnBiliFavDownloadAll').disabled = all === 0;
  $b('btnBiliFavClearSel').style.display = n ? '' : 'none';
  $b('btnBiliFavLoadAll').style.display = biliState.favHasMore ? '' : 'none';
}

function biliFavSelectAll(checked) {
  biliState.favSel.clear();
  if (checked) biliState.favItems.forEach((x) => biliState.favSel.add(x.bvid));
  biliRenderFavList();
}

function biliFavClearSel() {
  biliState.favSel.clear();
  biliRenderFavList();
}

async function biliFavLoadAll() {
  if (!biliState.favHasMore) return biliState.favItems.length;
  biliSetBusy('btnBiliFavLoadAll', true, '加载中…');
  let guard = 0;
  while (biliState.favHasMore && guard < 30) {
    guard++;
    const before = biliState.favItems.length;
    await biliLoadFavPage(biliState.favPn + 1, true);
    if (biliState.favItems.length === before) break;
  }
  biliSetBusy('btnBiliFavLoadAll', false);
  return biliState.favItems.length;
}

async function biliFavDownloadAll() {
  if (!biliState.favItems.length) return biliToast('这个收藏夹还没有视频', 'err');
  if (biliState.favHasMore) {
    const ok = await biliConfirm(`这个收藏夹还有未加载的视频。`, { hint: '点「继续」会先把整个收藏夹加载完，再全部加入下载队列。', ok: '继续' });
    if (!ok) return;
    await biliFavLoadAll();
  }
  const items = biliState.favItems.slice();
  if (!items.length) return;
  if (items.length > 50) {
    const ok = await biliConfirm(`即将下载 ${items.length} 个视频。`, { hint: '已下载过的会自动跳过；任务可随时在底部队列取消。', ok: '开始下载' });
    if (!ok) return;
  }
  biliDownloadItems(items, { label: `收藏夹：${biliState.favTitle}`, folderByFav: true });
}

function biliDownloadFavSelected() {
  const items = biliState.favItems.filter((x) => biliState.favSel.has(x.bvid));
  if (!items.length) return biliToast('请先勾选要下载的视频', 'err');
  biliDownloadItems(items, { label: `收藏夹：${biliState.favTitle}`, folderByFav: true });
}

/* ============================ 链接 / 搜索 ============================ */

/** 缓存「已在库」的 bvid 集合，用于列表标记 */
async function biliEnsureLibIndex() {
  if (biliState.libItems.length) {
    biliState.libBvids = new Set(biliState.libItems.map((x) => x.bvid || x.id));
    return;
  }
  const r = await api('/api/bili/library');
  if (!r.ok) return;
  biliState.libItems = r.items || [];
  biliState.libBvids = new Set(biliState.libItems.map((x) => x.bvid || x.id));
}

async function biliParseLinks() {
  const raw = $b('biliLinkInput').value.trim();
  if (!raw) return biliToast('请先粘贴 B 站链接或 BV 号', 'err');
  const parts = raw.split(/[\s,，;；]+/).filter(Boolean);
  const listEl = $b('biliParseList');
  const errs = [];
  let added = 0;
  biliSetBusy('btnBiliParse', true, '解析中…');
  for (const part of parts) {
    listEl.innerHTML = `<div class="hint">正在解析 ${esc(part)} …</div>`;
    const r = await api('/api/bili/parse', { method: 'POST', body: JSON.stringify({ url: part }) });
    if (!r.ok) { errs.push(`${part}: ${r.error}`); continue; }
    const v = r.video;
    if (!biliState.parseItems.some((x) => x.bvid === v.bvid)) {
      biliState.parseItems.unshift({
        bvid: v.bvid, cid: v.cid, title: v.title, cover: v.cover,
        duration: v.duration, upper: v.owner && v.owner.name, favName: '', pages: v.pages,
      });
      added++;
    }
  }
  biliSetBusy('btnBiliParse', false);
  if (added) biliState.parseSel.clear();
  biliRenderParseList();
  if (errs.length) biliToast(`部分链接解析失败：\n${errs.join('\n')}`, 'err');
  if (!added && !errs.length) biliToast('这些链接都已经在列表里了');
}

function biliRenderParseList() {
  const el = $b('biliParseList');
  if (!biliState.parseItems.length) {
    el.innerHTML = '<div class="bili-empty">贴链接解析，或直接搜索 B 站视频<br><span class="hint">支持 BV 号 / av 号 / b23.tv 短链 / 完整 URL，可一次粘多条</span></div>';
  } else {
    el.innerHTML = biliState.parseItems.map((it) => `
      <div class="bili-item ${biliState.parseSel.has(it.bvid) ? 'selected' : ''}" data-bvid="${esc(it.bvid)}">
        <input type="checkbox" class="bili-cb" ${biliState.parseSel.has(it.bvid) ? 'checked' : ''}>
        ${thumbHtml(it.cover, it.title)}
        <div class="bili-item-main">
          <div class="bili-item-title">${esc(it.title)}${biliState.libBvids.has(it.bvid) ? biliChip('已在库', 'bili-st--ok') : ''}</div>
          <div class="bili-item-sub">${esc(it.upper || '')} · ${fmtDur((it.duration || 0) * 1000)}${it.pages && it.pages.length > 1 ? ' · ' + it.pages.length + 'P' : ''}</div>
        </div>
        <div class="bili-item-ops">
          <button class="icon-btn" data-act="dl" title="下载这首">⬇</button>
          <button class="icon-btn" data-act="meta" title="下载并指定元数据">🎯</button>
          <button class="icon-btn" data-act="rm" title="从列表移除">×</button>
        </div>
      </div>`).join('');

    el.querySelectorAll('.bili-item').forEach((row) => {
      const bvid = row.dataset.bvid;
      const it = biliState.parseItems.find((x) => x.bvid === bvid);
      row.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        const cb = row.querySelector('.bili-cb');
        if (e.target !== cb) cb.checked = !cb.checked;
        if (cb.checked) biliState.parseSel.add(bvid); else biliState.parseSel.delete(bvid);
        row.classList.toggle('selected', cb.checked);
        biliUpdateParseMeta();
      });
      row.querySelector('[data-act="dl"]').addEventListener('click', () => {
        if (it) biliDownloadItems([it], { label: `B站：${it.title}` });
      });
      row.querySelector('[data-act="meta"]').addEventListener('click', () => {
        if (it) biliDownloadWithMeta(it);
      });
      row.querySelector('[data-act="rm"]').addEventListener('click', () => {
        biliState.parseItems = biliState.parseItems.filter((x) => x.bvid !== bvid);
        biliState.parseSel.delete(bvid);
        biliRenderParseList();
      });
    });
  }
  biliUpdateParseMeta();
  biliUpdateParseSection();
}

/** 有搜索结果且没有解析结果时，把「解析结果」整块收起来，避免占一屏空位 */
function biliUpdateParseSection() {
  const show = biliState.parseItems.length > 0 || biliState.searchItems.length === 0;
  $b('biliParseSec').style.display = show ? '' : 'none';
}

function biliUpdateParseMeta() {
  const n = biliState.parseItems.length;
  const sel = biliState.parseSel.size;
  const inLib = biliState.parseItems.filter((x) => biliState.libBvids.has(x.bvid)).length;
  $b('biliParseMeta').textContent = n
    ? `已解析 ${n} 个${inLib ? `（${inLib} 个已在库）` : ''}${sel ? ` · 已选 ${sel}` : ''}`
    : '';
  $b('btnBiliParseDownload').style.display = n ? '' : 'none';
  $b('btnBiliParseSelAllBtn').style.display = n ? '' : 'none';
  $b('btnBiliParseClear').style.display = n ? '' : 'none';
  $b('btnBiliParseDownload').disabled = sel === 0;
  $b('btnBiliParseDownload').innerHTML = `<svg class="ic"><use href="#i-download"/></svg>下载选中${sel ? `（${sel}）` : ''}`;
}

async function biliSearchVideos() {
  const q = $b('biliSearchInput').value.trim();
  if (!q) return biliToast('请输入搜索关键词', 'err');
  const el = $b('biliSearchList');
  $b('biliSearchSec').style.display = '';
  el.innerHTML = '<div class="hint">搜索中…</div>';
  biliState.searchItems = [];
  biliUpdateParseSection();
  biliSetBusy('btnBiliSearch', true, '搜索中…');
  const r = await api(`/api/bili/search?q=${encodeURIComponent(q)}`);
  biliSetBusy('btnBiliSearch', false);
  if (!r.ok) { el.innerHTML = `<div class="bili-empty">${esc(r.error)}</div>`; return; }
  biliState.searchItems = r.items || [];
  biliState.searchSel.clear();
  biliState.searchMetaBase = biliState.searchItems.length ? `「${q}」共 ${biliState.searchItems.length} 个结果` : '';
  biliUpdateParseSection();
  if (!biliState.searchItems.length) { el.innerHTML = '<div class="bili-empty">没有搜到视频，换个关键词试试</div>'; return; }
  el.innerHTML = biliState.searchItems.map((it) => `
    <div class="bili-item" data-bvid="${esc(it.bvid)}">
      <input type="checkbox" class="bili-cb">
      ${thumbHtml(it.cover, it.title)}
      <div class="bili-item-main">
        <div class="bili-item-title">${esc(it.title)}${biliState.libBvids.has(it.bvid) ? biliChip('已在库', 'bili-st--ok') : ''}</div>
        <div class="bili-item-sub">${esc(it.upper)} · ${fmtDur((it.duration || 0) * 1000)} · 播放 ${esc(it.play)}</div>
      </div>
      <div class="bili-item-ops">
        <button class="icon-btn" data-act="dl" title="下载">⬇</button>
        <button class="icon-btn" data-act="meta" title="下载并指定元数据">🎯</button>
      </div>
    </div>`).join('');

  el.querySelectorAll('.bili-item').forEach((row) => {
    const bvid = row.dataset.bvid;
    const it = biliState.searchItems.find((x) => x.bvid === bvid);
    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const cb = row.querySelector('.bili-cb');
      // 点复选框本身时浏览器已切换，不要再翻回去
      if (e.target !== cb) cb.checked = !cb.checked;
      row.classList.toggle('selected', cb.checked);
      if (cb.checked) biliState.searchSel.add(bvid); else biliState.searchSel.delete(bvid);
      biliUpdateSearchMeta();
    });
    row.querySelector('[data-act="dl"]').addEventListener('click', () => {
      if (it) biliDownloadItems([it], { label: `B站：${it.title}` });
    });
    row.querySelector('[data-act="meta"]').addEventListener('click', () => {
      if (it) biliDownloadWithMeta(it);
    });
  });
  biliUpdateSearchMeta();
}

function biliUpdateSearchMeta() {
  const n = biliState.searchItems.length;
  const sel = biliState.searchSel.size;
  $b('btnBiliSearchDownload').disabled = sel === 0;
  $b('btnBiliSearchDownload').innerHTML = `<svg class="ic"><use href="#i-download"/></svg>下载选中${sel ? `（${sel}）` : ''}`;
  const meta = $b('biliSearchMeta');
  if (meta) meta.textContent = n
    ? `${biliState.searchMetaBase || ''}${sel ? `　·　已选 ${sel}` : ''}`
    : '';
}

function biliParseSelectAllToggle() {
  const all = biliState.parseItems.length;
  const isAll = biliState.parseSel.size >= all;
  biliState.parseSel.clear();
  if (!isAll) biliState.parseItems.forEach((x) => biliState.parseSel.add(x.bvid));
  biliRenderParseList();
}

function biliSearchSelectAllToggle() {
  const all = biliState.searchItems.length;
  const isAll = biliState.searchSel.size >= all;
  biliState.searchSel.clear();
  if (!isAll) biliState.searchItems.forEach((x) => biliState.searchSel.add(x.bvid));
  document.querySelectorAll('#biliSearchList .bili-item').forEach((row) => {
    const on = biliState.searchSel.has(row.dataset.bvid);
    row.classList.toggle('selected', on);
    const cb = row.querySelector('.bili-cb');
    if (cb) cb.checked = on;
  });
  biliUpdateSearchMeta();
}

/* ============================ 下载 ============================ */

async function biliDownloadItems(items, extra = {}) {
  if (!items || !items.length) return;
  const payload = {
    items: items.map((it) => ({
      bvid: it.bvid, cid: it.cid || 0, title: it.title, cover: it.cover,
      duration: it.duration, upper: it.upper, favName: it.favName || extra.favName || '',
    })),
    label: extra.label || 'B 站下载',
    force: !!extra.force,
    folderByFav: extra.folderByFav !== undefined ? extra.folderByFav : true,
    metaById: extra.metaById || {},
  };
  biliState.lastPayload = payload;
  biliState.failedItems = [];
  // 先清空队列 UI，再发请求：任务往往几百毫秒就结束，
  // 如果等响应回来再清，会把刚通过 SSE 到达的进度行抹掉
  $b('biliQueue').style.display = '';
  $b('biliQueue').classList.remove('collapsed');
  biliState.queueCollapsed = false;
  $b('biliQueueTitle').textContent = `准备下载：${payload.label}`;
  $b('biliQueueSum').textContent = `0 / ${items.length}`;
  $b('biliQueueItems').innerHTML = '';
  $b('biliProgressFill').style.width = '0%';
  $b('btnBiliQueueRetry').style.display = 'none';
  biliState.queueRows.clear();

  const r = await api('/api/bili/download', { method: 'POST', body: JSON.stringify(payload) });
  if (!r.ok) { biliToast('创建任务失败：' + r.error, 'err'); return; }
  biliState.queueTaskId = r.taskId;
  $b('biliQueueTitle').textContent = `下载中：${payload.label}`;
}

/** 下载单首并预先记下要用的元数据歌曲 id */
async function biliDownloadWithMeta(item) {
  const songId = await biliAskMetaSong([item.bvid], item.title);
  if (!songId) return; // 用户取消
  biliDownloadItems([item], {
    label: `B站：${item.title}`,
    metaById: { [item.bvid]: songId },
  });
}

function biliRetryFailed() {
  const gone = biliState.failedItems.slice();
  if (!gone.length) return;
  const items = gone.map((x) => ({ bvid: x.id, title: x.title }));
  const anyCancel = gone.some((x) => x.cancel);
  biliDownloadItems(items, { label: anyCancel ? `继续下载 ${items.length} 个未完成项` : `重试 ${items.length} 个失败项` });
}

/* ============================ 下载库 ============================ */

async function biliLoadLib() {
  const el = $b('biliLibList');
  if (!el) return;
  if (biliState.libLoading) return;
  biliState.libLoading = true;
  const r = await api('/api/bili/library');
  biliState.libLoading = false;
  if (!r.ok) { el.innerHTML = `<div class="bili-empty">${esc(r.error || '读取失败')}</div>`; return; }
  biliState.libItems = r.items || [];
  biliState.libBvids = new Set(biliState.libItems.map((x) => x.bvid || x.id));
  // 选中项只保留仍然存在的记录
  const alive = new Set(biliState.libItems.map((x) => String(x.id)));
  [...biliState.libSel].forEach((id) => { if (!alive.has(String(id))) biliState.libSel.delete(id); });
  biliState.libStats = r.stats || {};
  biliState.libRoot = r.root || '';
  biliUpdateChips();
  biliRenderLibList();
}

function biliUpdateChips() {
  const base = biliState.libItems;
  const c = { all: base.length, matched: 0, manual: 0, none: 0, missing: 0 };
  base.forEach((it) => {
    const s = (it.meta || {}).source;
    if (s === 'netease') c.matched++;
    else if (s === 'manual') c.manual++;
    else c.none++;
    if (!it.exists) c.missing++;
  });
  const labels = { all: '全部', matched: '已匹配', manual: '手动改过', none: '未匹配', missing: '文件缺失' };
  document.querySelectorAll('#biliLibChips .bili-fchip').forEach((b) => {
    const k = b.dataset.filter;
    b.textContent = `${labels[k]} ${c[k] || 0}`;
    b.classList.toggle('active', k === biliState.libFilter);
  });
}

/** 当前筛选 + 排序后的下载库列表（渲染与全选都用它，避免两套逻辑不一致） */
function biliFilteredLib() {
  const kw = (biliState.libKw || '').trim().toLowerCase();
  const f = biliState.libFilter;
  const items = biliState.libItems.filter((it) => {
    const m = it.meta || {};
    if (f === 'matched' && m.source !== 'netease') return false;
    if (f === 'manual' && m.source !== 'manual') return false;
    if (f === 'none' && (m.source === 'netease' || m.source === 'manual')) return false;
    if (f === 'missing' && it.exists) return false;
    if (kw) {
      const hay = `${m.name || ''} ${m.artist || ''} ${m.album || ''} ${it.title || ''} ${it.upper || ''} ${it.favName || ''}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });
  const cmp = {
    recent: (a, b) => (b.updatedAt || b.at || 0) - (a.updatedAt || a.at || 0),
    name: (a, b) => String((a.meta && a.meta.name) || a.title || '').localeCompare(String((b.meta && b.meta.name) || b.title || ''), 'zh'),
    artist: (a, b) => String((a.meta && a.meta.artist) || '').localeCompare(String((b.meta && b.meta.artist) || ''), 'zh'),
    size: (a, b) => (b.size || 0) - (a.size || 0),
  }[biliState.libSort];
  return items.slice().sort(cmp || ((a, b) => 0));
}

function biliLibMatchInfo(it) {
  const m = it.meta || {};
  if (m.source === 'netease') {
    const score = m.matchScore ? `<span class="bili-score">${esc(m.matchScore)}分</span>` : '';
    return biliChip(m.pickedBy === 'user' ? '指定元数据' : '网易云匹配', 'bili-st--ok') + score + (m.hasLyric ? biliChip('含歌词') : '');
  }
  if (m.source === 'manual') return biliChip('手动编辑', 'bili-st--warn');
  return biliChip('未匹配', 'bili-st--none');
}

function biliRenderLibList() {
  const el = $b('biliLibList');
  const items = biliFilteredLib();
  const st = biliState.libStats || {};
  const sizeTxt = fmtSize((st.size || 0));
  $b('biliLibStats').textContent = biliState.libItems.length
    ? `显示 ${items.length} / 共 ${st.count || biliState.libItems.length} 首 · ${sizeTxt} · 已匹配 ${st.matched || 0} 首`
    : '';
  $b('biliLibStats').title = biliState.libRoot ? `目录：${biliState.libRoot}` : '';

  if (!items.length) {
    el.innerHTML = `<div class="bili-empty">${biliState.libItems.length
      ? '当前筛选条件下没有记录'
      : '还没有 B 站下载记录，先去收藏夹下几首'}</div>`;
    biliUpdateLibCount();
    return;
  }
  el.innerHTML = items.map((it) => {
    const m = it.meta || {};
    const name = m.name || it.title;
    const artist = m.artist || it.upper || '未知作者';
    const album = m.album || '';
    // 只有「已匹配/手动改过」的记录才额外显示原视频标题，避免和标题重复占三行
    const showOrig = (m.source === 'netease' || m.source === 'manual') && it.title && String(it.title).trim() !== String(name).trim();
    return `
    <div class="bili-item ${biliState.libSel.has(it.id) ? 'selected' : ''} ${it.exists ? '' : 'bili-item--missing'}" data-id="${esc(it.id)}">
      <input type="checkbox" class="bili-cb" ${biliState.libSel.has(it.id) ? 'checked' : ''}>
      <div class="bili-item-main">
        <div class="bili-item-title">${esc(name)} ${biliLibMatchInfo(it)}${it.exists ? '' : biliChip('文件缺失', 'bili-st--warn')}</div>
        <div class="bili-item-sub">${esc(artist)}${album ? ' · ' + esc(album) : ''}${m.year ? ' · ' + esc(m.year) : ''} · ${fmtSize(it.size || 0)}${it.audioQuality ? ' · 音频 ' + esc(it.audioQuality) : ''}</div>
        ${showOrig ? `<div class="bili-item-sub">原视频：${esc(it.title)}${it.upper ? ' · ' + esc(it.upper) : ''}</div>` : ''}
      </div>
      <div class="bili-item-ops">
        <button class="icon-btn" data-act="play" title="试听（已下载则直接播本地文件）">▶</button>
        <button class="icon-btn" data-act="meta" title="指定用哪首歌的元数据">🎯</button>
        <button class="icon-btn" data-act="rematch" title="重新自动匹配">↻</button>
        <button class="icon-btn" data-act="cover" title="更换/裁剪封面（1:1）">🖼</button>
        ${it.fileRel ? `<a class="icon-btn" href="/api/file?name=${encodeURIComponent(it.fileRel)}" download title="导出文件">⬇</a>` : ''}
        <button class="icon-btn danger" data-act="del" title="删除本地文件">🗑</button>
      </div>
    </div>`;
  }).join('');

  el.querySelectorAll('.bili-item').forEach((row) => {
    const id = row.dataset.id;
    row.addEventListener('click', (e) => {
      if (e.target.closest('button') || e.target.closest('a')) return;
      const cb = row.querySelector('.bili-cb');
      if (e.target !== cb) cb.checked = !cb.checked;
      if (cb.checked) biliState.libSel.add(id); else biliState.libSel.delete(id);
      row.classList.toggle('selected', cb.checked);
      biliUpdateLibCount();
    });
    row.querySelector('[data-act="play"]').addEventListener('click', () => {
      const it = biliState.libItems.find((x) => String(x.id) === String(id));
      if (it) biliPlayItem(it, row.querySelector('[data-act="play"]'));
    });
    row.querySelector('[data-act="meta"]').addEventListener('click', () => biliOpenMetaFor([id]));
    row.querySelector('[data-act="rematch"]').addEventListener('click', () => biliRematch([id]));
    row.querySelector('[data-act="cover"]').addEventListener('click', () => biliOpenCover(id));
    row.querySelector('[data-act="del"]').addEventListener('click', () => biliDeleteLib([id]));
  });
  biliUpdateLibCount();
}

function biliUpdateLibCount() {
  const items = biliFilteredLib();
  const n = biliState.libSel.size;
  $b('biliLibCount').textContent = `已选 ${n} 首`;
  $b('btnBiliEdit').disabled = n === 0;
  $b('btnBiliRematch').disabled = n === 0;
  $b('btnBiliLibDelete').disabled = n === 0;
  $b('btnBiliLibClearSel').style.display = n ? '' : 'none';
  const selAll = $b('biliLibSelAll');
  if (selAll) {
    const visibleSel = items.filter((it) => biliState.libSel.has(it.id)).length;
    selAll.checked = items.length > 0 && visibleSel === items.length;
    selAll.indeterminate = visibleSel > 0 && visibleSel < items.length;
    selAll.disabled = items.length === 0;
  }
}

function biliLibSelectAll(checked) {
  const items = biliFilteredLib();
  if (checked) items.forEach((it) => biliState.libSel.add(it.id));
  else items.forEach((it) => biliState.libSel.delete(it.id));
  biliRenderLibList();
}

async function biliDeleteLib(ids) {
  if (!ids.length) return;
  const ok = await biliConfirm(`删除 ${ids.length} 首歌的本地文件？`, { hint: '文件会从磁盘移除（不进回收站），可在 B 站重新下载。', ok: '删除', danger: true });
  if (!ok) return;
  const fails = [];
  await Promise.all(ids.map(async (id) => {
    const r = await api(`/api/bili/library/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!r.ok) fails.push(`${id}: ${r.error}`);
  }));
  ids.forEach((id) => biliState.libSel.delete(id));
  await biliLoadLib();
  if (fails.length) biliToast(`有 ${fails.length} 首删除失败：\n${fails.slice(0, 4).join('\n')}`, 'err');
  else biliToast(`已删除 ${ids.length} 首`, 'ok');
}

/* ============================ 元数据：指定歌曲 ============================ */

function biliMetaTargetNames(ids) {
  return ids.map((id) => {
    const it = biliState.libItems.find((x) => String(x.id) === String(id));
    return it ? ((it.meta && it.meta.name) || it.title) : id;
  });
}

async function biliOpenMetaFor(ids, seedTitle) {
  biliState.metaTargets = ids.slice();
  biliState.metaSongId = null;
  biliState.metaCandidates = [];
  const it0 = biliState.libItems.find((x) => String(x.id) === String(ids[0]));
  biliState.metaCurrent = it0 && it0.meta && it0.meta.songId ? Number(it0.meta.songId) : null;
  $b('biliMetaModal').style.display = 'flex';
  const names = ids.map((id) => {
    const it = biliState.libItems.find((x) => String(x.id) === String(id));
    return it ? ((it.meta && it.meta.name) || it.title) : (seedTitle || id);
  });
  $b('biliMetaTarget').textContent = `将修改 ${ids.length} 首：${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}`;
  $b('biliMetaPreview').style.display = 'none';
  $b('btnBiliMetaApply').disabled = true;
  $b('btnBiliMetaApply').textContent = biliState.pickMode
    ? `用这首的元数据开始下载（${ids.length} 个）`
    : `写入选中歌曲的元数据（${ids.length} 首）`;
  $b('biliMetaUpdateHint').textContent = biliState.pickMode ? '选中后立即下载' : '';
  $b('biliMetaResults').innerHTML = '<div class="hint">正在用原视频标题自动匹配…</div>';

  const seed = it0
    ? ((it0.meta && it0.meta.name ? `${it0.meta.name} ${it0.meta.artist || ''}` : it0.title) || '').trim()
    : (seedTitle || '').trim();
  if (it0) await biliMetaSearch(it0.id, '');
  else if (seed) await biliMetaSearch('', seed);
  else $b('biliMetaResults').innerHTML = '<div class="hint">输入歌名搜索要写入的元数据</div>';
  if (seed) $b('biliMetaSearchInput').value = seed;
}

/** 只问“用哪首歌的元数据”，不下载（选择后回传给调用方） */
function biliAskMetaSong(ids, defaultTitle) {
  biliState.pickMode = true;
  return new Promise((resolve) => {
    biliState._askResolve = resolve;
    biliOpenMetaFor(ids, defaultTitle);
  });
}

async function biliMetaSearch(bvid, queryOverride) {
  const q = queryOverride !== undefined ? String(queryOverride).trim() : $b('biliMetaSearchInput').value.trim();
  const el = $b('biliMetaResults');
  el.innerHTML = '<div class="hint">搜索中…</div>';
  biliSetBusy('btnBiliMetaSearch', true, '搜索中…');
  const qs = bvid && !q ? `bvid=${encodeURIComponent(bvid)}` : `q=${encodeURIComponent(q)}`;
  const r = await api(`/api/bili/meta/search?${qs}`);
  biliSetBusy('btnBiliMetaSearch', false);
  if (!r.ok) { el.innerHTML = `<div class="bili-empty">${esc(r.error)}</div>`; return; }
  biliState.metaCandidates = r.candidates || [];
  if (!biliState.metaCandidates.length) {
    el.innerHTML = `<div class="bili-empty">没搜到匹配的歌曲<br><span class="hint">把关键词改短一点再试，比如只填歌名或歌手</span></div>`;
    const input = $b('biliMetaSearchInput');
    if (input) { input.focus(); input.select(); }
    return;
  }
  el.innerHTML = biliState.metaCandidates.map((c) => {
    const cur = biliState.metaCurrent && Number(biliState.metaCurrent) === Number(c.id);
    return `
    <div class="bili-item ${Number(biliState.metaSongId) === Number(c.id) ? 'selected' : ''}" data-song="${esc(c.id)}">
      ${thumbHtml(c.cover, c.name)}
      <div class="bili-item-main">
        <div class="bili-item-title">${esc(c.name)}${c.score ? `<span class="bili-score">${esc(c.score)}分</span>` : ''}${cur ? biliChip('当前', 'bili-st--ok') : ''}</div>
        <div class="bili-item-sub">${esc(c.artist)} · ${esc(c.album || '未知专辑')}${c.year ? ' · ' + esc(c.year) : ''} · ${fmtDur(c.duration || 0)}</div>
      </div>
      <div class="bili-item-ops">
        <button class="icon-btn" data-act="pick" title="选用这首歌的元数据">✓</button>
      </div>
    </div>`;
  }).join('');
  el.querySelectorAll('.bili-item').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('button') && e.target.closest('[data-act="pick"]') === null) return;
      biliPickMeta(Number(row.dataset.song));
    });
  });
  // 若之前选过同一首，保持选中态
  if (biliState.metaSongId) biliPickMeta(biliState.metaSongId, true);
}

async function biliPickMeta(songId, silent) {
  biliState.metaSongId = songId;
  document.querySelectorAll('#biliMetaResults .bili-item').forEach((row) => {
    row.classList.toggle('selected', Number(row.dataset.song) === Number(songId));
  });
  const pv = $b('biliMetaPreview');
  pv.style.display = '';
  pv.innerHTML = '<div class="hint">正在读取歌曲详情…</div>';
  const r = await api(`/api/bili/meta/preview?songId=${encodeURIComponent(songId)}`);
  if (!r.ok) { pv.innerHTML = `<div class="hint">${esc(r.error || '读取失败')}</div>`; return; }
  const m = r.meta;
  const row = (label, val) => `<div><span>${esc(label)}</span><b title="${esc(val || '')}">${esc(val || '—')}</b></div>`;
  pv.innerHTML = `
    <div class="bili-mp-head">
      ${m.cover ? `<img src="${esc(m.cover)}" referrerpolicy="no-referrer" alt="">` : '<div class="bili-thumb--ph" style="width:56px;height:56px"></div>'}
      <div style="min-width:0">
        <div class="bili-mp-title">${esc(m.name)}</div>
        <div class="bili-mp-sub">${esc(m.artist)} · ${esc(m.album || '未知专辑')}</div>
      </div>
    </div>
    <div class="bili-mp-grid">
      ${row('年份', m.year)}
      ${row('曲目', m.track)}
      ${row('流派', m.genre)}
      ${row('光盘', m.disc)}
      ${row('作词', m.lyricist)}
      ${row('作曲', m.composer)}
    </div>
    <div class="bili-mp-lyric">
      歌词：${m.hasLyric ? `${esc(m.lyricLines || 0)} 行，将内嵌进音频并导出 .lrc` : '这首没有歌词'}
      ${m.lyricPreview ? `<pre>${esc(m.lyricPreview)}</pre>` : ''}
    </div>`;
  const btn = $b('btnBiliMetaApply');
  btn.disabled = false;
  btn.textContent = biliState.pickMode
    ? `用「${m.name}」的元数据开始下载（${biliState.metaTargets.length} 个）`
    : `写入「${m.name}」的元数据（${biliState.metaTargets.length} 首）`;
  if (!silent) $b('biliMetaUpdateHint').textContent = biliState.pickMode ? '确认后立即开始下载' : '会覆盖这些歌现有的标签';
}

async function biliApplyMeta() {
  const songId = biliState.metaSongId;
  if (!songId) return biliToast('请先选一首歌', 'err');
  // 下载前「指定元数据」模式：只把选择回传给下载流程，不改库里的文件
  if (biliState.pickMode) {
    $b('biliMetaModal').style.display = 'none';
    biliState.pickMode = false;
    const resolve = biliState._askResolve;
    biliState._askResolve = null;
    if (resolve) resolve(songId);
    return;
  }
  const items = biliState.metaTargets.map((id) => ({ id, songId }));
  const btn = $b('btnBiliMetaApply');
  btn.disabled = true;
  btn.textContent = '写入中…';
  const r = await api('/api/bili/meta/apply', { method: 'POST', body: JSON.stringify({ items }) });
  btn.disabled = false;
  btn.textContent = '写入选中歌曲的元数据';
  if (!r.ok) { btn.disabled = false; return biliToast('写入失败：' + r.error, 'err'); }
  const fails = (r.results || []).filter((x) => !x.ok);
  const renamed = (r.results || []).filter((x) => x.ok && x.renamed).length;
  $b('biliMetaModal').style.display = 'none';
  const okCount = (r.results || []).filter((x) => x.ok).length;
  const head = `已写入 ${okCount} 首${renamed ? `，重命名 ${renamed} 个文件` : ''}`;
  biliToast(fails.length ? `${head}，${fails.length} 首失败：\n${fails.map((f) => f.error).join('\n')}` : head, fails.length ? 'err' : 'ok');
  await biliLoadLib();
}

function biliCancelPick() {
  biliState.pickMode = false;
  const resolve = biliState._askResolve;
  biliState._askResolve = null;
  if (resolve) resolve(null);
}

async function biliMetaAuto() {
  if (biliState.pickMode) { biliCancelPick(); $b('biliMetaModal').style.display = 'none'; return; }
  if (!biliState.metaTargets.length) return;
  $b('biliMetaModal').style.display = 'none';
  await biliRematch(biliState.metaTargets);
}

async function biliRematch(ids) {
  if (!ids.length) return;
  const ok = await biliConfirm(`对选中的 ${ids.length} 首重新自动匹配元数据？`, { hint: '会按视频标题重新搜索网易云并覆盖现有标签，匹配分低的会保留原标题兜底。', ok: '重新匹配' });
  if (!ok) return;
  biliToast(`正在重新匹配 ${ids.length} 首…`);
  const r = await api('/api/bili/meta/rematch', { method: 'POST', body: JSON.stringify({ ids }) });
  if (!r.ok) return biliToast('重新匹配失败：' + r.error, 'err');
  const okList = (r.results || []).filter((x) => x.ok);
  const bad = (r.results || []).filter((x) => !x.ok);
  const renamed = okList.filter((x) => x.renamed).length;
  const head = `已重新匹配 ${okList.length} 首${renamed ? `，重命名 ${renamed} 个文件` : ''}`;
  if (bad.length) {
    biliToast(`${head}，${bad.length} 首没匹配上：\n${bad.slice(0, 4).map((b) => `${b.id}: ${b.error}`).join('\n')}\n可点 🎯 手动指定`, 'err');
  } else {
    biliToast(head, 'ok');
  }
  await biliLoadLib();
}

/* ============================ 批量编辑 ============================ */

const EDIT_FIELDS = [
  ['title', 'Title'], ['artist', 'Artist'], ['album', 'Album'], ['albumArtist', 'AlbumArtist'],
  ['year', 'Year'], ['genre', 'Genre'], ['track', 'Track'], ['disc', 'Disc'],
];
const EDIT_LABELS = {
  title: '标题', artist: '作者', album: '专辑', albumArtist: '专辑作者',
  year: '年份', genre: '流派', track: '曲目号', disc: '光盘号',
};

async function biliOpenEdit() {
  const ids = [...biliState.libSel];
  if (!ids.length) return biliToast('请先勾选要修改的歌', 'err');
  biliState.editIds = ids;
  biliState.editFirst = {};
  $b('biliEditModal').style.display = 'flex';
  // 还没读到现有值之前先禁用「填入」，避免点了没反应
  $b('btnBiliEditFill').disabled = true;
  $b('biliEditTarget').textContent = `将修改 ${ids.length} 首：${biliMetaTargetNames(ids).slice(0, 3).join('、')}${ids.length > 3 ? ' 等' : ''}`;
  EDIT_FIELDS.forEach(([, k]) => { $b(`biliEdit${k}`).value = ''; });
  biliUpdateEditSummary();
  // 用第一首的现有值做占位提示
  const r = await api(`/api/bili/library/${encodeURIComponent(ids[0])}/tags`);
  if (r.ok && r.tags) {
    biliState.editFirst = r.tags;
    const t = r.tags;
    $b('biliEditTitle').placeholder = t.title || '留空 = 不修改';
    $b('biliEditArtist').placeholder = t.artist || '多个歌手用 / 分隔';
    $b('biliEditAlbum').placeholder = t.album || '留空 = 不修改';
    $b('biliEditAlbumArtist').placeholder = t.albumArtist || '留空 = 同作者';
    $b('biliEditYear').placeholder = t.year || '如 2018';
    $b('biliEditGenre').placeholder = t.genre || '如 Pop / 摇滚';
    $b('biliEditTrack').placeholder = t.track || '如 3';
    $b('biliEditDisc').placeholder = t.disc || '如 1';
    $b('btnBiliEditFill').disabled = false;
  } else {
    $b('btnBiliEditFill').disabled = true;
  }
}

function biliEditValues() {
  const fields = {};
  for (const [key, k] of EDIT_FIELDS) {
    const v = $b(`biliEdit${k}`).value.trim();
    if (!v) continue;
    // 输入单个 - 表示「清空该字段」（覆盖模式生效；只填空模式会忽略）
    fields[key] = v === '-' ? '' : v;
  }
  return fields;
}

function biliUpdateEditSummary() {
  const fields = biliEditValues();
  const keys = Object.keys(fields);
  const mode = (document.querySelector('input[name="biliEditMode"]:checked') || {}).value || 'overwrite';
  if (!keys.length) {
    $b('biliEditSummary').textContent = '还没有填写任何字段';
    return;
  }
  const parts = keys.map((k) => (fields[k] === '' ? `${EDIT_LABELS[k]}（清空）` : `${EDIT_LABELS[k]}=${fields[k]}`));
  let text = `将写入 ${keys.length} 个字段：${parts.join(' · ')}${mode === 'fill' ? '（只填空字段，已有值不改）' : ''}`;
  // 预览改完后文件名会变成什么（重命名开启 + 标题/作者可知时才显示）
  const rename = $b('biliEditRename') ? $b('biliEditRename').checked : false;
  if (rename) {
    const first = biliState.editFirst || {};
    const title = fields.title || first.title || '';
    const artist = fields.artist || first.artist || '';
    if (title || artist) {
      const safe = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').trim();
      const base = [artist, title].filter(Boolean).map(safe).join(' - ');
      text += `　→ 文件名：${base}.mp3`;
    }
  }
  $b('biliEditSummary').textContent = text;
}

function biliEditFillFirst() {
  const t = biliState.editFirst || {};
  const map = { Title: t.title, Artist: t.artist, Album: t.album, AlbumArtist: t.albumArtist, Year: t.year, Genre: t.genre, Track: t.track, Disc: t.disc };
  for (const [k, v] of Object.entries(map)) {
    if (v) $b(`biliEdit${k}`).value = v;
  }
  biliUpdateEditSummary();
  biliToast('已填入第一首的现有值，改完点「应用到选中歌曲」');
}

function biliEditReset() {
  EDIT_FIELDS.forEach(([, k]) => { $b(`biliEdit${k}`).value = ''; });
  biliUpdateEditSummary();
}

async function biliApplyEdit() {
  const ids = biliState.editIds || [];
  if (!ids.length) return;
  const fields = biliEditValues();
  if (!Object.keys(fields).length) return biliToast('至少填写一个字段', 'err');
  const mode = (document.querySelector('input[name="biliEditMode"]:checked') || {}).value || 'overwrite';
  const rename = $b('biliEditRename') ? $b('biliEditRename').checked : true;
  const btn = $b('btnBiliEditApply');
  btn.disabled = true;
  btn.textContent = '写入中…';
  const r = await api('/api/bili/meta/edit', { method: 'POST', body: JSON.stringify({ ids, fields, mode, rename }) });
  btn.disabled = false;
  btn.textContent = '应用到选中歌曲';
  if (!r.ok) return biliToast('修改失败：' + r.error, 'err');
  const okList = (r.results || []).filter((x) => x.ok);
  const fails = (r.results || []).filter((x) => !x.ok);
  const renamed = okList.filter((x) => x.renamed).length;
  const renameErr = okList.filter((x) => x.renameError).length;
  $b('biliEditModal').style.display = 'none';
  const parts = [`已修改 ${okList.length} 首`];
  if (renamed) parts.push(`重命名 ${renamed} 个文件`);
  if (renameErr) parts.push(`${renameErr} 个文件重命名失败（可能被播放器占用）`);
  biliToast(fails.length ? `${parts.join('，')}，${fails.length} 首失败：\n${fails.map((f) => f.error).join('\n')}` : parts.join('，'), fails.length ? 'err' : 'ok');
  await biliLoadLib();
}

/* ============================ 下载队列（SSE）============================ */

function biliConnectQueue() {
  if (biliState.es) return;
  const es = new EventSource(apiUrl('/api/bili/events'));
  biliState.es = es;
  const on = (name, fn) => es.addEventListener(name, (e) => {
    try { fn(JSON.parse(e.data)); } catch (_) { /* ignore */ }
  });

  on('task-start', (t) => {
    biliState.queueTaskId = t.id || biliState.queueTaskId;
    biliState.queueRunning = true;
    biliState.failedItems = [];
    $b('biliQueue').style.display = '';
    $b('biliQueue').classList.toggle('collapsed', biliState.queueCollapsed);
    $b('biliQueueTitle').textContent = `下载中：${t.label}`;
    $b('biliQueueSum').textContent = `0 / ${t.total}`;
    $b('biliProgressFill').style.width = '0%';
    $b('biliQueueItems').innerHTML = '';
    $b('btnBiliQueueRetry').style.display = 'none';
    $b('btnBiliQueueCancel').style.display = '';
    biliState.queueRows.clear();
  });
  on('task-progress', (t) => {
    const done = t.done + t.failed + t.skipped;
    $b('biliQueueSum').textContent = `${done} / ${t.total}（成功 ${t.done} · 失败 ${t.failed}${t.skipped ? ' · 跳过 ' + t.skipped : ''}）`;
    $b('biliProgressFill').style.width = (t.total ? Math.round(done / t.total * 100) : 0) + '%';
  });
  on('item-start', (d) => { biliUpsertQueueRow(d.id, d.title, '准备中', 0); });
  on('item-progress', (d) => {
    const pct = d.total ? Math.min(100, Math.round(d.received / d.total * 100)) : 0;
    biliUpsertQueueRow(d.id, d.title, `${fmtSize(d.received)}${d.total ? ' / ' + fmtSize(d.total) : ''} · ${pct}%`, pct);
  });
  on('item-done', (d) => {
    biliState.failedItems = biliState.failedItems.filter((x) => x.id !== d.id);
    biliUpsertQueueRow(d.id, d.title, `✓ ${d.name}${d.metaSource === 'netease' ? '（网易云元数据' + (d.matchScore ? ' ' + d.matchScore + '分' : '') + '）' : '（未匹配）'}${d.hasLyric ? ' +歌词' : ''}`, 100, 'is-ok');
    if (biliState.tab === 'lib') biliLoadLib();
  });
  on('item-error', (d) => {
    const isCancel = d.error === '已取消' || biliState.cancelling;
    // 取消掉的项也记下来，方便「重试未完成项」接着下
    if (!biliState.failedItems.some((x) => x.id === d.id)) {
      biliState.failedItems.push({ id: d.id, title: d.title, cancel: isCancel });
    }
    biliUpsertQueueRow(d.id, d.title, isCancel ? '⊘ 已取消' : `✗ ${d.error}`, 100, isCancel ? 'is-skip' : 'is-bad');
  });
  on('item-skip', (d) => { biliUpsertQueueRow(d.id, d.title, '↷ 已下载过，跳过', 100, 'is-skip'); });
  on('task-finished', (t) => {
    const allDone = (t.done + t.skipped) >= t.total;
    const cancelled = (t.status === 'cancelled' || !!t.cancelled) && !allDone;
    biliState.queueRunning = false;
    biliState.cancelling = false;
    $b('btnBiliQueueCancel').style.display = 'none';
    $b('biliQueueTitle').textContent = cancelled ? `已取消：${t.label}` : `完成：${t.label}`;
    $b('biliProgressFill').style.width = cancelled ? $b('biliProgressFill').style.width : '100%';
    $b('biliQueueSum').textContent = cancelled
      ? `已取消 · 完成 ${t.done}${t.skipped ? ` · 跳过 ${t.skipped}` : ''}`
      : `成功 ${t.done} · 失败 ${t.failed}${t.skipped ? ' · 跳过 ' + t.skipped : ''}`;
    $b('btnBiliQueueRetry').style.display = biliState.failedItems.length ? '' : 'none';
    if (biliState.failedItems.length) {
      const anyCancel = biliState.failedItems.some((x) => x.cancel);
      $b('btnBiliQueueRetry').textContent = anyCancel ? '继续下载未完成项' : '重试失败项';
    }
    if (biliState.tab === 'lib') biliLoadLib();
    if (cancelled) biliToast(`已取消，完成 ${t.done} 首`);
    else if (t.done && !t.failed) biliToast(`下载完成：${t.done} 首${t.skipped ? `，跳过 ${t.skipped}` : ''}`, 'ok');
  });
}

function biliUpsertQueueRow(id, title, state, pct, cls) {
  let row = biliState.queueRows.get(id);
  const box = $b('biliQueueItems');
  if (!row) {
    row = document.createElement('div');
    row.className = 'bili-qrow';
    row.innerHTML = `<span class="qname"></span><span class="qbar"><i></i></span><span class="qstate"></span>`;
    row.querySelector('.qname').textContent = title || id;
    row.title = title || id;
    box.appendChild(row);
    biliState.queueRows.set(id, row);
  }
  row.classList.remove('is-ok', 'is-bad', 'is-skip');
  if (cls) row.classList.add(cls);
  row.querySelector('.qbar > i').style.width = `${Math.max(0, Math.min(100, pct || 0))}%`;
  row.querySelector('.qstate').textContent = state;
  box.scrollTop = box.scrollHeight;
}

async function biliCancelTask() {
  if (!biliState.queueTaskId || !biliState.queueRunning) return biliToast('当前没有正在下载的任务');
  const ok = await biliConfirm('取消当前下载任务？', { hint: '已经在下载的那一首会完成，其余不会开始。', ok: '取消任务' });
  if (!ok) return;
  const r = await api(`/api/bili/task/${encodeURIComponent(biliState.queueTaskId)}/cancel`, { method: 'POST', body: '{}' });
  if (!r.ok || !r.cancelled) return biliToast('取消失败（任务可能已经结束）', 'err');
  biliState.cancelling = true;
  $b('biliQueueTitle').textContent = '正在取消…';
  $b('btnBiliQueueCancel').style.display = 'none';
  biliToast('任务已取消');
}

async function biliRestoreRunningTask() {
  const r = await api('/api/bili/tasks');
  if (!r.ok) return;
  const running = (r.tasks || []).find((t) => t.status === 'running');
  if (!running) return;
  biliState.queueTaskId = running.id;
  biliState.queueRunning = true;
  $b('biliQueue').style.display = '';
  $b('biliQueue').classList.remove('collapsed');
  $b('biliQueueTitle').textContent = `下载中：${running.label}`;
  $b('btnBiliQueueCancel').style.display = '';
  $b('biliQueueItems').innerHTML = '';
  biliState.queueRows.clear();
  (running.items || []).forEach((it) => {
    const st = it.status === 'done' ? '✓ 完成' : it.status === 'failed' ? `✗ ${it.error}` : it.status === 'skipped' ? '↷ 跳过' : `${it.progress || 0}%`;
    const cls = it.status === 'done' ? 'is-ok' : it.status === 'failed' ? 'is-bad' : it.status === 'skipped' ? 'is-skip' : '';
    biliUpsertQueueRow(it.id, it.title, st, it.progress || (it.status === 'done' ? 100 : 0), cls);
  });
}

/* ============================ 事件绑定 ============================ */

function biliBind() {
  const on = (id, ev, fn) => {
    const el = $b(id);
    if (el) el.addEventListener(ev, fn);
  };

  on('btnBili', 'click', biliOpen);
  on('btnCloseBili', 'click', () => { $b('biliModal').style.display = 'none'; });
  on('biliAccountChip', 'click', biliOpenLogin);
  on('biliTabs', 'click', (e) => {
    const btn = e.target.closest('.tab');
    if (btn) biliSwitchTab(btn.dataset.tab);
  });

  // 收藏夹
  on('btnBiliFavRefresh', 'click', () => biliLoadFavorites(true));
  on('btnBiliFavMore', 'click', () => { if (biliState.favHasMore) biliLoadFavPage(biliState.favPn + 1, true); });
  on('btnBiliFavLoadAll', 'click', biliFavLoadAll);
  on('btnBiliFavDownloadAll', 'click', biliFavDownloadAll);
  on('biliFavSelAll', 'change', (e) => biliFavSelectAll(e.target.checked));
  on('btnBiliFavClearSel', 'click', biliFavClearSel);
  on('btnBiliFavDownload', 'click', biliDownloadFavSelected);
  on('biliFolderSearch', 'input', (e) => { biliState.folderKw = e.target.value; biliRenderFolders(); });

  // 链接 / 搜索
  on('btnBiliParse', 'click', biliParseLinks);
  on('biliLinkInput', 'keydown', (e) => { if (e.key === 'Enter') biliParseLinks(); });
  on('btnBiliSearch', 'click', biliSearchVideos);
  on('biliSearchInput', 'keydown', (e) => { if (e.key === 'Enter') biliSearchVideos(); });
  on('btnBiliParseSelAllBtn', 'click', biliParseSelectAllToggle);
  on('btnBiliParseClear', 'click', () => {
    biliState.parseItems = [];
    biliState.parseSel.clear();
    biliRenderParseList();
  });
  on('btnBiliParseDownload', 'click', () => {
    const items = biliState.parseItems.filter((x) => biliState.parseSel.has(x.bvid));
    if (!items.length) return biliToast('请先勾选要下载的视频', 'err');
    biliDownloadItems(items, { label: `B站：${items.length} 首` });
  });
  on('btnBiliSearchSelAll', 'click', biliSearchSelectAllToggle);
  on('btnBiliSearchDownload', 'click', () => {
    const items = biliState.searchItems.filter((x) => biliState.searchSel.has(x.bvid));
    if (!items.length) return biliToast('请先勾选要下载的视频', 'err');
    biliDownloadItems(items, { label: `B站搜索：${items.length} 首` });
  });

  // 下载库
  on('btnBiliLibRefresh', 'click', biliLoadLib);
  let libKwTimer = null;
  on('biliLibSearch', 'input', (e) => {
    biliState.libKw = e.target.value;
    clearTimeout(libKwTimer);
    libKwTimer = setTimeout(biliRenderLibList, 120);
  });
  on('biliLibChips', 'click', (e) => {
    const chip = e.target.closest('.bili-fchip');
    if (!chip) return;
    biliState.libFilter = chip.dataset.filter;
    biliUpdateChips();
    biliRenderLibList();
  });
  on('biliLibSort', 'change', (e) => { biliState.libSort = e.target.value; biliRenderLibList(); });
  on('biliLibSelAll', 'change', (e) => biliLibSelectAll(e.target.checked));
  on('btnBiliLibClearSel', 'click', () => {
    biliState.libSel.clear();
    biliRenderLibList();
  });
  on('btnBiliEdit', 'click', biliOpenEdit);
  on('btnBiliRematch', 'click', () => biliRematch([...biliState.libSel]));
  on('btnBiliLibDelete', 'click', () => biliDeleteLib([...biliState.libSel]));

  // 队列
  on('btnBiliQueueFold', 'click', () => {
    biliState.queueCollapsed = !biliState.queueCollapsed;
    $b('biliQueue').classList.toggle('collapsed', biliState.queueCollapsed);
  });
  on('btnBiliQueueCancel', 'click', biliCancelTask);
  on('btnBiliQueueRetry', 'click', biliRetryFailed);
  on('btnBiliQueueClose', 'click', () => {
    $b('biliQueue').style.display = 'none';
    $b('biliQueueItems').innerHTML = '';
    biliState.queueRows.clear();
    biliState.failedItems = [];
    $b('btnBiliQueueRetry').style.display = 'none';
  });

  // 登录
  on('btnCloseBiliLogin', 'click', () => {
    $b('biliLoginModal').style.display = 'none';
    if (biliState.qrTimer) { clearInterval(biliState.qrTimer); biliState.qrTimer = null; }
  });
  on('btnBiliQrRefresh', 'click', biliRefreshQr);
  on('btnBiliCookieSave', 'click', biliSaveCookie);
  on('btnBiliLogout', 'click', biliLogout);

  // 指定元数据
  on('btnCloseBiliMeta', 'click', () => {
    $b('biliMetaModal').style.display = 'none';
    biliCancelPick();
  });
  const metaScrim = document.querySelector('#biliMetaModal .md-scrim');
  if (metaScrim) metaScrim.addEventListener('click', biliCancelPick);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $b('biliMetaModal').style.display === 'flex') biliCancelPick();
  });
  on('btnBiliMetaSearch', 'click', () => biliMetaSearch(''));
  on('biliMetaSearchInput', 'keydown', (e) => { if (e.key === 'Enter') biliMetaSearch(''); });
  on('btnBiliMetaApply', 'click', biliApplyMeta);
  on('btnBiliMetaAuto', 'click', biliMetaAuto);

  // 批量编辑
  on('btnCloseBiliEdit', 'click', () => { $b('biliEditModal').style.display = 'none'; });
  on('btnBiliEditApply', 'click', biliApplyEdit);
  on('btnBiliEditFill', 'click', biliEditFillFirst);
  on('btnBiliEditReset', 'click', biliEditReset);
  EDIT_FIELDS.forEach(([, k]) => on(`biliEdit${k}`, 'input', biliUpdateEditSummary));
  document.querySelectorAll('input[name="biliEditMode"]').forEach((r) => r.addEventListener('change', biliUpdateEditSummary));
  on('biliEditRename', 'change', biliUpdateEditSummary);
  // 在编辑框里按 Enter 直接提交
  on('biliEditModal', 'keydown', (e) => {
    if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT' && e.target.type !== 'radio') {
      e.preventDefault();
      biliApplyEdit();
    }
  });

  // 封面（更换 / 裁剪）
  on('btnCloseBiliCover', 'click', biliCloseCover);
  on('btnBiliCoverReset', 'click', biliCoverReset);
  on('btnBiliCoverApply', 'click', biliCoverApply);

  biliUpdateLibCount();
}

biliBind();

/* ============================ 封面：更换 / 1:1 裁剪 ============================ */

/** 封面图走本地代理，绕开 B 站防盗链（Referer 校验）与 http 混合内容拦截 */
function biliCoverProxyUrl(url) {
  if (!url) return url;
  // 已是本地代理或 dataURL 则原样返回
  if (url.startsWith('data:') || url.startsWith('/api/bili/img-proxy')) return url;
  return `/api/bili/img-proxy?url=${encodeURIComponent(url)}`;
}

async function biliOpenCover(id) {
  biliState.coverId = id;
  biliState.coverSources = [];
  biliState.coverUrl = '';
  biliState.coverCrop = null;
  $b('biliCoverTarget').textContent = '正在读取封面来源…';
  $b('biliCoverSrc').innerHTML = '<div class="hint">加载封面来源中…</div>';
  $b('biliCoverStageWrap').style.display = 'none';
  $b('btnBiliCoverApply').disabled = true;
  $b('btnBiliCoverReset').style.display = 'none';
  $b('biliCoverStatus').textContent = '';
  $b('biliCoverModal').style.display = 'flex';

  const r = await api(`/api/bili/meta/cover?id=${encodeURIComponent(id)}`);
  if (!r.ok) { $b('biliCoverTarget').textContent = r.error || '读取失败'; return; }
  biliState.coverSources = r.sources || [];
  const name = (biliState.libItems.find((x) => x.id === id) || {}).title || id;
  $b('biliCoverTarget').textContent = `${esc(name)}：选择封面来源，可拖动 / 滚轮裁剪成 1:1`;

  if (!biliState.coverSources.length) {
    $b('biliCoverSrc').innerHTML = '<div class="bili-empty">没有可用的封面来源（无网易云封面，且 B 站视频封面未取到）</div>';
    return;
  }
  $b('biliCoverSrc').innerHTML = biliState.coverSources.map((s, i) => `
    <div class="bili-cover-card ${i === 0 ? 'active' : ''}" data-key="${esc(s.key)}">
      <img src="${esc(biliCoverProxyUrl(s.url))}" referrerpolicy="no-referrer" alt="${esc(s.label)}" loading="lazy">
      <div class="bili-cover-card-label">${esc(s.label)}</div>
    </div>`).join('');
  $b('biliCoverSrc').querySelectorAll('.bili-cover-card').forEach((card) => {
    card.addEventListener('click', () => {
      $b('biliCoverSrc').querySelectorAll('.bili-cover-card').forEach((c) => c.classList.remove('active'));
      card.classList.add('active');
      const src = biliState.coverSources.find((s) => s.key === card.dataset.key);
      if (src) biliCoverLoad(src.url);
    });
  });
  // 默认加载第一个来源
  biliCoverLoad(biliState.coverSources[0].url);
}

function biliCloseCover() {
  $b('biliCoverModal').style.display = 'none';
  biliState.coverId = null;
  biliState.coverUrl = '';
  biliState.coverCrop = null;
  if ($b('biliCoverImg')) { $b('biliCoverImg').onload = null; }
}

/** 加载封面到裁剪舞台 */
function biliCoverLoad(url) {
  biliState.coverUrl = url;
  const stage = $b('biliCoverStage');
  const img = $b('biliCoverImg');
  const sel = $b('biliCoverSel');
  $b('biliCoverStageWrap').style.display = '';
  $b('biliCoverStatus').textContent = '加载图片…';
  $b('btnBiliCoverApply').disabled = true;

  img.onload = () => {
    biliCoverSetupStage();
    $b('biliCoverStatus').textContent = '';
    $b('btnBiliCoverApply').disabled = false;
  };
  img.onerror = () => {
    $b('biliCoverStatus').textContent = '图片加载失败（可能被防盗链拦截）';
    $b('btnBiliCoverApply').disabled = true;
  };
  img.src = biliCoverProxyUrl(url);
}

/** 初始化裁剪舞台：图片等比完整显示（contain，不裁边），选区默认取中心最大正方形 */
function biliCoverSetupStage() {
  const stage = $b('biliCoverStage');
  const img = $b('biliCoverImg');
  const sel = $b('biliCoverSel');
  const nw = img.naturalWidth || 1;
  const nh = img.naturalHeight || 1;
  // 舞台实际渲染尺寸（CSS 为 420px，响应式下可更小）
  const S = stage.clientWidth || 420;
  // contain：整图完整放入舞台，不裁边
  const scale = Math.min(S / nw, S / nh);
  const w = nw * scale;
  const h = nh * scale;
  img.style.width = `${w}px`;
  img.style.height = `${h}px`;
  img.style.left = `${(S - w) / 2}px`;
  img.style.top = `${(S - h) / 2}px`;
  // 选区：默认取整图中心的 80% 正方形（保证选区框可见、可拖可缩放），相对原图比例
  const side = Math.min(nw, nh) * 0.8;
  const cx = (nw - side) / 2;
  const cy = (nh - side) / 2;
  biliState.coverCrop = { x: cx / nw, y: cy / nh, size: side / Math.max(nw, nh) };
  biliState._coverStage = { nw, nh, scale, stage: S };
  biliCoverRenderSel();
  $b('btnBiliCoverReset').style.display = '';
}

/** 把相对原图比例的 crop 转成舞台像素坐标并渲染选区 */
function biliCoverRenderSel() {
  const s = biliState._coverStage;
  const crop = biliState.coverCrop;
  if (!s || !crop) return;
  const img = $b('biliCoverImg');
  const sel = $b('biliCoverSel');
  const imgW = img.offsetWidth;
  const imgH = img.offsetHeight;
  // crop.size 是相对 max(w,h) 的正方形边长比例 → 换算回像素
  const sidePx = crop.size * Math.max(s.nw, s.nh) * s.scale;
  const left = crop.x * s.nw * s.scale + parseFloat(img.style.left || 0);
  const top = crop.y * s.nh * s.scale + parseFloat(img.style.top || 0);
  sel.style.width = `${sidePx}px`;
  sel.style.height = `${sidePx}px`;
  sel.style.left = `${left}px`;
  sel.style.top = `${top}px`;
}

/** 裁剪舞台的鼠标 / 滚轮交互 */
function biliCoverInitDrag() {
  const stage = $b('biliCoverStage');
  const sel = $b('biliCoverSel');
  let dragging = false;
  let startX = 0, startY = 0, origLeft = 0, origTop = 0;

  stage.addEventListener('mousedown', (e) => {
    if (!biliState.coverCrop) return;
    dragging = true;
    startX = e.clientX; startY = e.clientY;
    origLeft = parseFloat(sel.style.left);
    origTop = parseFloat(sel.style.top);
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging || !biliState.coverCrop) return;
    const s = biliState._coverStage;
    const sidePx = parseFloat(sel.style.width);
    const imgW = $b('biliCoverImg').offsetWidth;
    const imgH = $b('biliCoverImg').offsetHeight;
    const imgLeft = parseFloat($b('biliCoverImg').style.left);
    const imgTop = parseFloat($b('biliCoverImg').style.top);
    let left = origLeft + (e.clientX - startX);
    let top = origTop + (e.clientY - startY);
    left = Math.max(imgLeft, Math.min(imgLeft + imgW - sidePx, left));
    top = Math.max(imgTop, Math.min(imgTop + imgH - sidePx, top));
    sel.style.left = `${left}px`;
    sel.style.top = `${top}px`;
    // 反推回相对比例
    biliState.coverCrop.x = (left - imgLeft) / (s.nw * s.scale);
    biliState.coverCrop.y = (top - imgTop) / (s.nh * s.scale);
  });
  window.addEventListener('mouseup', () => { dragging = false; });

  // 滚轮缩放（在舞台内）
  stage.addEventListener('wheel', (e) => {
    if (!biliState.coverCrop) return;
    e.preventDefault();
    const s = biliState._coverStage;
    const cur = biliState.coverCrop.size * Math.max(s.nw, s.nh); // 相对原图的边长
    const delta = e.deltaY > 0 ? -1 : 1;
    const next = Math.max(0.1, Math.min(Math.min(s.nw, s.nh), cur + delta * (Math.min(s.nw, s.nh) * 0.1)));
    biliState.coverCrop.size = next / Math.max(s.nw, s.nh);
    // 缩放后保持中心
    const sidePx = next * s.scale;
    const cx = parseFloat(sel.style.left) + parseFloat(sel.style.width) / 2;
    const cy = parseFloat(sel.style.top) + parseFloat(sel.style.height) / 2;
    biliCoverRenderSel();
    // 校正中心
    const imgLeft = parseFloat($b('biliCoverImg').style.left);
    const imgTop = parseFloat($b('biliCoverImg').style.top);
    const imgW = $b('biliCoverImg').offsetWidth;
    const imgH = $b('biliCoverImg').offsetHeight;
    let left = cx - sidePx / 2, top = cy - sidePx / 2;
    left = Math.max(imgLeft, Math.min(imgLeft + imgW - sidePx, left));
    top = Math.max(imgTop, Math.min(imgTop + imgH - sidePx, top));
    sel.style.left = `${left}px`; sel.style.top = `${top}px`;
    biliState.coverCrop.x = (left - imgLeft) / (s.nw * s.scale);
    biliState.coverCrop.y = (top - imgTop) / (s.nh * s.scale);
  }, { passive: false });
}

function biliCoverReset() {
  if (!biliState._coverStage) return;
  const s = biliState._coverStage;
  const side = Math.min(s.nw, s.nh) * 0.8;
  biliState.coverCrop = { x: (s.nw - side) / 2 / s.nw, y: (s.nh - side) / 2 / s.nh, size: side / Math.max(s.nw, s.nh) };
  biliCoverRenderSel();
}

async function biliCoverApply() {
  if (!biliState.coverId || !biliState.coverUrl) return;
  const btn = $b('btnBiliCoverApply');
  btn.disabled = true;
  btn.textContent = '写入中…';
  const payload = { id: biliState.coverId, coverUrl: biliState.coverUrl };
  if (biliState.coverCrop) payload.crop = { x: +biliState.coverCrop.x.toFixed(4), y: +biliState.coverCrop.y.toFixed(4), size: +biliState.coverCrop.size.toFixed(4) };
  const r = await api('/api/bili/meta/cover', { method: 'POST', body: JSON.stringify(payload) });
  btn.disabled = false;
  btn.textContent = '写入封面';
  if (!r.ok) return biliToast('封面写入失败：' + r.error, 'err');
  biliCloseCover();
  biliToast('封面已更新', 'ok');
  await biliLoadLib();
}

// 初始化裁剪交互（只需一次）
biliCoverInitDrag();
