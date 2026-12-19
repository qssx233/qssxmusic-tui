'use strict';
/*
 * 页面业务脚本（public/js/core.js 基础层 + public/js/debug.js 调试面板 + 本文件业务逻辑）。
 * 加载顺序见 public/index.html：core.js → debug.js → app.js → bili.js。
 */
// ---------- 渲染列表 ----------
/**
 * 列表加载失败时的统一空态：带原因 + 「重试」按钮。
 * 原来多数调用点只弹一个 alert，关掉后列表永远停在「正在解析…」，
 * 用户只能重新点面包屑才能再试一次。
 */
function renderListError(title, detail, retry) {
  const list = $('resultList');
  if (!list) return;
  state.songs = [];
  state.selected.clear();
  updateSelCount();
  $('listActions').style.display = 'none';
  list.innerHTML =
    `<div class="empty"><div class="empty-icon">⚠</div>` +
    `<p>${esc(title || '加载失败')}</p>` +
    (detail ? `<p class="empty-sub">${esc(detail)}</p>` : '') +
    (retry ? `<button class="btn btn-outline" id="btnRetryList">重试</button>` : '') +
    `</div>`;
  const btn = $('btnRetryList');
  if (btn && retry) btn.addEventListener('click', retry);
}

function renderSongs(songs, title, meta, extra) {
  state.songs = songs || [];
  state.selected.clear();
  $('resultTitle').textContent = title || '搜索结果';
  $('resultMeta').textContent = meta || `共 ${state.songs.length} 首`;
  $('listActions').style.display = state.songs.length ? 'flex' : 'none';

  const list = $('resultList');
  if (!state.songs.length) {
    list.innerHTML = `<div class="empty"><div class="empty-icon">♬</div><p>没有找到内容</p><p class="empty-sub">换个关键词试试？</p></div>`;
    updateSelCount();
    return;
  }
  const headHtml = extra && extra.header ? extra.header : '';
  const footHtml = extra && extra.footer ? extra.footer : '';
  const songRowHtml = (s) => `
    <div class="song-item" data-id="${esc(s.id)}">
      <input type="checkbox" class="song-check" data-id="${esc(s.id)}">
      <img class="song-cover" src="${esc(s.cover || '')}" onerror="this.style.visibility='hidden'" alt="">
      <button class="song-play" data-play="${esc(s.id)}" title="试听（后端流式播放）" aria-label="试听">
        <svg viewBox="0 0 24 24" class="ic"><path d="M8 5v14l11-7z"/></svg>
      </button>
      <div class="song-info">
        <div class="song-name">${esc(s.name)}</div>
        <div class="song-meta">${esc(s.artistText || (s.artists || []).join(' / '))}${s.albumName ? ' · ' + esc(s.albumName) : ''}${state.source !== 'netease' && s._platformName ? `<span class="src-tag">${esc(s._platformName)}</span>` : ''}</div>
      </div>
      ${s._raw && s._raw.fee > 0 ? '<span class="fee-tag">付费</span>' : ''}
      <span class="song-dur">${fmtDur(s.duration)}</span>
    </div>`;
  // keyed 更新：同一批结果再次渲染时复用 DOM，勾选态与滚动位置不丢
  const keyed = !!(window.KeyedList && window.KeyedList.patch);
  if (keyed) {
    window.KeyedList.patch(list, state.songs, {
      key: (s) => String(s.id), render: songRowHtml, headerHtml: headHtml, footerHtml: footHtml,
    });
  } else {
    list.innerHTML = headHtml + state.songs.map(songRowHtml).join('');
  }

  // 勾选：支持「点整行」和「Shift 连选」，比逐个戳小方框快得多
  const boxes = Array.from(list.querySelectorAll('.song-check'));
  let anchor = -1;
  const setBox = (cb, val) => {
    if (!cb) return;
    cb.checked = val;
    const id = cb.dataset.id;
    if (val) state.selected.add(id); else state.selected.delete(id);
  };
  const applyPick = (cb, idx, val, shift) => {
    if (!cb) return;
    if (shift && anchor >= 0) {
      const [a, b] = [Math.min(anchor, idx), Math.max(anchor, idx)];
      for (let k = a; k <= b; k++) setBox(boxes[k], val);
    } else {
      setBox(cb, val);
    }
    anchor = idx;
    updateSelCount();
  };
  list.querySelectorAll('.song-item').forEach((row, idx) => {
    const cb = row.querySelector('.song-check');
    if (!cb) return;
    // 复用节点时 checked 可能是上次留下的，按当前选中集重新对齐
    cb.checked = state.selected.has(String(cb.dataset.id));
    // 小方框自己处理（点它时浏览器已经把 checked 翻转了）
    // 用 onclick 赋值：keyed 更新复用行节点时不会重复叠加处理器
    cb.onclick = (ev) => {
      ev.stopPropagation();
      applyPick(cb, idx, cb.checked, ev.shiftKey);
    };
    // 点行内空白处也切换勾选（按钮/链接/下拉/输入框除外）
    row.onclick = (ev) => {
      if (ev.target.closest('button, a, select, input, textarea')) return;
      applyPick(cb, idx, !cb.checked, ev.shiftKey);
    };
  });

  // 行内 ▶：试听（后端取链 + 流式代理，可同步 AMLL Player）
  list.querySelectorAll('.song-play').forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const song = state.songs.find((x) => String(x.id) === String(btn.dataset.play));
      if (!song) return;
      try {
        await pvToggle(song, btn);
      } catch (e) {
        alert('试听失败：' + (e.message || e));
      }
    };
  });

  // 列表顶部操作条（例如“查看该歌手全部专辑 / 一键下载全部歌曲”）
  if (extra && extra.header && extra.onHeader) {
    list.querySelectorAll('.list-head-actions .btn').forEach((btn) => {
      btn.onclick = (ev) => extra.onHeader(ev, btn);
    });
  }

  if (!keyed && extra && extra.footer) {
    list.insertAdjacentHTML('beforeend', extra.footer);
  }
  if (extra && extra.footer && extra.onFooter) {
    const btn = list.querySelector('.list-footer .btn');
    if (btn) btn.onclick = extra.onFooter;
  }
  updateSelCount();
  if (pv.song) markPlayingRow();
}

function renderCards(items, kind, title, meta, extra) {
  $('resultTitle').textContent = title;
  $('resultMeta').textContent = meta || `共 ${items.length} 个`;
  $('listActions').style.display = 'none';
  state.songs = [];
  const list = $('resultList');
  const selectable = !!(extra && extra.selectable);
  if (!items.length) {
    // 空列表也要保留顶部操作条：否则「只看正式专辑」筛空之后，
    // 用户既看不到列表，也点不到取消勾选（之前还会因为找不到计数元素直接 TypeError）
    const emptyHead = extra && extra.header ? extra.header : '';
    list.innerHTML = emptyHead +
      `<div class="empty"><div class="empty-icon">♬</div><p>没有找到内容</p>` +
      (extra && extra.emptyHint ? `<p class="empty-sub">${esc(extra.emptyHint)}</p>` : '') +
      `</div>`;
    if (emptyHead && extra && extra.onHeader) {
      list.querySelectorAll('.list-head-actions .btn').forEach((btn) => {
        btn.addEventListener('click', (ev) => extra.onHeader(ev, btn));
      });
    }
    if (extra && extra.onSelectChange) extra.onSelectChange(extra._selMap || new Map());
    return;
  }
  const cardHead = extra && extra.header ? extra.header : '';
  list.innerHTML = cardHead + items.map((it) => `
    <div class="card-item${selectable ? ' card-selectable' : ''}" data-id="${esc(it.id)}" data-kind="${kind}">
      ${selectable ? `<label class="card-check"><input type="checkbox" class="album-check" data-id="${esc(it.id)}" data-name="${esc(it.name)}"></label>` : ''}
      <img class="song-cover" src="${esc(it.cover || '')}" onerror="this.style.visibility='hidden'" alt="">
      <div class="song-info">
        <div class="song-name">${esc(it.name)}</div>
        <div class="song-meta">${kind === 'album' ? esc(it.artist) + (it.size ? ' · ' + esc(it.size) + ' 首' : '') + (it.kind === 'single' ? ' · 单曲' : it.kind === 'ep' ? ' · EP' : '') : kind === 'playlist' ? esc(it.creator) + ' · ' + esc(it.trackCount) + ' 首' : esc(it.name)}</div>
      </div>
      <span class="hint">查看 →</span>
    </div>`).join('');

  const selMap = extra && extra.onSelectChange ? (extra._selMap || new Map()) : null;
  if (selectable && extra._selMap) {
    // 重新渲染后，把之前选中的 id 状态回填到复选框
    list.querySelectorAll('.album-check').forEach((cb) => {
      if (extra._selMap.has(cb.dataset.id)) cb.checked = true;
    });
  }

  list.querySelectorAll('.card-item').forEach((el) => {
    // 复选框点击：只切换选中，不进入详情
    const cb = el.querySelector('.album-check');
    if (cb) {
      cb.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = cb.dataset.id;
        if (cb.checked) (extra._selMap || new Map()).set(id, cb.dataset.name || '');
        else (extra._selMap || new Map()).delete(id);
        if (extra.onSelectChange) extra.onSelectChange(extra._selMap || new Map());
      });
    }
    el.addEventListener('click', async () => {
      const id = el.dataset.id;
      const kind = el.dataset.kind;
      const name = el.querySelector('.song-name') && el.querySelector('.song-name').textContent || '';
      if (kind === 'album') await loadAlbum(id);
      else if (kind === 'playlist') await loadPlaylist(id);
      else if (kind === 'artist') await loadArtistTop(id, name);
    });
  });

  // 列表顶部操作条（专辑页的“一键下载”等）
  if (extra && extra.header && extra.onHeader) {
    list.querySelectorAll('.list-head-actions .btn').forEach((btn) => {
      btn.onclick = (ev) => extra.onHeader(ev, btn);
    });
  }

  if (extra && extra.footer) {
    list.insertAdjacentHTML('beforeend', extra.footer);
    if (extra.onFooter) {
      const btn = list.querySelector('.list-footer .btn');
      if (btn) btn.addEventListener('click', extra.onFooter);
    }
  }
}

function updateSelCount() {
  $('selCount').textContent = `已选 ${state.selected.size} 首`;
  $('btnDownload').disabled = state.selected.size === 0;
}

// ---------- 面包屑（上下级导航）----------
function navSearch(type) {
  return { label: '搜索', fn: () => doSearch(type || state.type) };
}
function navArtist(id, name) {
  return { label: `歌手：${name || id}`, fn: () => loadArtistTop(id, name) };
}
function navArtistAlbums(id, name) {
  return { label: '全部专辑', fn: () => loadArtistAlbums(id, name) };
}

function setNav(items) {
  state.nav = (items || []).filter(Boolean);
  renderNav();
}

function renderNav() {
  const bar = $('crumbBar');
  if (!bar) return;
  const items = state.nav || [];
  if (items.length <= 1) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }
  bar.style.display = 'flex';
  const parts = items.map((it, i) => {
    if (i === items.length - 1) return `<span class="crumb current">${esc(it.label)}</span>`;
    return `<button class="crumb-link" data-i="${i}">${esc(it.label)}</button>`;
  });
  bar.innerHTML = parts.join('<span class="crumb-sep">›</span>')
    + `<button class="crumb-back" id="btnCrumbBack" title="返回上一级">← 上一级</button>`;
  bar.querySelectorAll('.crumb-link').forEach((b) => {
    b.addEventListener('click', () => goCrumb(Number(b.dataset.i)));
  });
  const back = $('btnCrumbBack');
  if (back) back.addEventListener('click', () => goCrumb(items.length - 2));
}

function goCrumb(i) {
  const items = state.nav || [];
  if (i < 0 || i >= items.length - 1) return;
  const target = items[i];
  if (target && typeof target.fn === 'function') target.fn();
  // 目标页会自己重设 nav；这里先截断，避免返回时还能"前进"
  state.nav = items.slice(0, i + 1);
}

async function do24bitSearch(q) {
  $('resultList').innerHTML = `<div class="empty"><p>正在搜索 24bit 高解析音源…</p></div>`;
  const r = await api(`/api/24bit/search?q=${encodeURIComponent(q)}&page=1`);
  if (!r.ok) { alert('24bit 搜索失败: ' + (r.error || 'provider 未启用')); return; }
  const items = r.items || [];
  state.downloadContext = { kind: 'single', folder: '' };
  setNav([{ label: `24bit 搜索「${q}」` }]);
  $('resultTitle').textContent = `24bit：${q}`;
  $('resultMeta').textContent = `共 ${items.length} 首；选择后可继续使用现有下载流程`;
  $('listActions').style.display = 'none';
  $('resultList').innerHTML = items.map((it) => `<div class="result-item md-card" data-24id="${esc(it.id)}"><div class="result-main"><strong>${esc(it.name || '')}</strong><span>${esc(it.player || '')}${it.album ? ' · ' + esc(it.album) : ''}</span></div><button class="md-btn md-btn--tonal md-btn--sm btn24resolve">解析直链</button><span class="r24-status"></span></div>`).join('') || `<div class="empty"><p>没有找到结果</p></div>`;
  document.querySelectorAll('.btn24resolve').forEach((btn) => btn.addEventListener('click', async () => {
    const row = btn.closest('[data-24id]'); const it = items.find((x) => String(x.id) === row.dataset['24id']);
    btn.disabled = true; row.querySelector('.r24-status').textContent = '解析中…';
    try {
      const d = await api(`/api/24bit/resolve?id=${encodeURIComponent(it.id)}&quality=24bit-192&name=${encodeURIComponent(it.name || '')}&artist=${encodeURIComponent(it.player || '')}&album=${encodeURIComponent(it.album || '')}`);
      if (!d.ok) { row.querySelector('.r24-status').textContent = d.error || '解析失败'; return; }
      row.querySelector('.r24-status').textContent = `${d.data.format} · ${d.data.size} · 正在加入下载…`;
      const song = { id: it.id, name: it.name || '', duration: 0, artists: it.player ? [it.player] : [], albumName: it.album || '', _24bitUrl: d.data.url, _24bitQuality: d.data.quality || '24bit' };
      const task = await api('/api/download', { method: 'POST', body: JSON.stringify({ songs: [song], label: `24bit：${it.name || '歌曲'}` }) });
      if (!task.ok) { row.querySelector('.r24-status').textContent = '创建下载失败：' + (task.error || '未知错误'); return; }
      resetTaskState();
      row.querySelector('.r24-status').textContent = task.total ? `已开始下载 · ${d.data.format} · ${d.data.size}` : '文件已存在，跳过下载';
      addLog(`24bit 下载任务已创建：${it.name || '歌曲'}`, 'info', '24bit');
    } catch (e) { row.querySelector('.r24-status').textContent = e.message; } finally { btn.disabled = false; }
  }));
}


async function doSearch(type = state.type) {
  // 选了第三方平台就走平台搜索（只支持单曲）
  if (state.source && state.source !== 'netease') return doPlatformSearch();
  const q = $('searchInput').value.trim();
  if (!q) return;
  // 不再用「搜索中就 return」拦掉新请求：原来切换平台时正好有请求在飞，
  // 重搜会被直接吞掉，界面留在上一个平台的结果，下载却按新平台处理。
  const ticket = navTicket();
  state.searching = true;
  const btn = $('btnSearch');
  if (btn) { btn.disabled = true; }
  state.artist = null;
  $('resultList').innerHTML = `<div class="empty"><p>搜索中…</p></div>`;
  try {
    const r = await api(`/api/search?q=${encodeURIComponent(q)}&type=${type}&limit=40`);
    if (navStale(ticket)) return;   // 期间又发起了导航，这份结果已经过期
    if (!r.ok) {
      renderListError('搜索失败', r.error || '服务未响应', () => doSearch(type));
      return;
    }
    const d = r.data;
    state.downloadContext = { kind: 'single', folder: '' };
    setNav([{ label: `搜索「${q}」` }]);
    if (type === 1) renderSongs(d.songs, `「${q}」的搜索结果`, `共 ${d.total || d.songs.length} 首，勾选后下载`);
    else if (type === 10) renderCards(d.albums || [], 'album', `「${q}」的专辑`);
    else if (type === 1000) renderCards(d.playlists || [], 'playlist', `「${q}」的歌单`);
    else if (type === 100) renderCards(d.artists || [], 'artist', `「${q}」的歌手`);
  } finally {
    // 按钮必须无条件恢复：并发搜索时若只在「最新那次」恢复，
    // 被丢弃的那次一旦先返回就没人再解锁，搜索按钮会一直灰着
    state.searching = false;
    if (btn) btn.disabled = false;
  }
}

// ---------- 多平台搜索（QQ音乐 / 酷狗 / 酷我 / 咪咕） ----------
const PLATFORM_LABEL = {
  netease: '网易云音乐', qq: 'QQ音乐', kugou: '酷狗', kuwo: '酷我', qishui: '汽水音乐', migu: '咪咕',
  deezer: 'Deezer', audius: 'Audius',
};
const PLATFORM_TIP = {
  netease: '支持单曲、专辑、歌单和歌手搜索',
  qq: '仅单曲搜索 · 勾选后走换源链下载',
  kugou: '仅单曲搜索 · 勾选后走换源链下载',
  kuwo: '仅单曲搜索 · 勾选后走换源链下载',
  qishui: '汽水音乐 · 音频与逐字歌词均直连汽水（会员曲未登录仅试听片段，不会自动换源）',
  migu: '咪咕站内搜索已下线，可能不可用',
  deezer: 'Deezer 公开 API · 只搜元数据，下载走换源链（experimental）',
  audius: 'Audius 公开网关 · 只搜元数据，下载走换源链（experimental）',
};

/** 拉一次平台健康状态，给按钮打「暂不可用」标记 */
async function loadPlatforms() {
  const r = await api('/api/platforms', {}, 8000);
  if (r.ok) applyPlatformStatus(r.sources || []);
}

function applyPlatformStatus(sources) {
  state.platforms = sources || [];
  const byId = new Map(state.platforms.map((s) => [s.id, s]));
  document.querySelectorAll('.src-btn').forEach((btn) => {
    const s = byId.get(btn.dataset.src);
    if (!s) return;
    const bad = s.status === 'cooldown';
    btn.classList.toggle('degraded', bad);
    btn.title = bad
      ? `${s.name} 暂不可用：${s.reason || '连续请求失败'}（约 ${s.retryAfterSec}s 后恢复）`
      : (PLATFORM_TIP[s.id] || s.name);
  });
}

/** 切换搜索平台：联动 tabs 显隐、输入框占位、提示文案，并自动重搜 */
function setSource(id) {
  if (!PLATFORM_LABEL[id]) return;
  state.source = id;
  try { localStorage.setItem('nm.source', id); } catch (e) { /* 无痕模式忽略 */ }
  document.querySelectorAll('.src-btn').forEach((b) => {
    const on = b.dataset.src === id;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const isNetease = id === 'netease';
  const tabs = $('searchTabs');
  if (tabs) tabs.style.display = isNetease ? '' : 'none';
  const tip = $('sourceTip');
  if (tip) tip.textContent = PLATFORM_TIP[id] || '仅单曲搜索';
  const input = $('searchInput');
  if (input) {
    input.placeholder = isNetease
      ? '输入歌曲 / 专辑 / 歌单 / 歌手关键词'
      : `输入歌曲关键词，从 ${PLATFORM_LABEL[id]} 搜索`;
  }
  if (input && input.value.trim()) doSearch();
}

async function doPlatformSearch() {
  const q = $('searchInput').value.trim();
  if (!q) { $('searchInput').focus(); return; }
  const src = state.source;
  const label = PLATFORM_LABEL[src] || src;
  const ticket = navTicket();
  state.artist = null;
  $('resultTitle').textContent = `${label} 搜索结果`;
  $('resultMeta').textContent = '搜索中…';
  $('resultList').innerHTML = `<div class="empty"><p>正在从 ${esc(label)} 搜索「${esc(q)}」…</p></div>`;

  const r = await api(
    `/api/platform/search?source=${encodeURIComponent(src)}&q=${encodeURIComponent(q)}&limit=40`,
    {},
    25000,
  );
  if (navStale(ticket)) return;      // 平台已切换 / 又搜了别的词，丢弃过期结果
  if (r.sources) applyPlatformStatus(r.sources);

  if (!r.ok) {
    state.songs = [];
    state.selected.clear();
    updateSelCount();
    $('listActions').style.display = 'none';
    $('resultMeta').textContent = '';
    renderListError(`${label} 搜索失败`, r.error || '换一个平台试试，或稍后重试', () => doPlatformSearch());
    return;
  }

  const d = r.data || {};
  const items = d.items || [];
  state.downloadContext = { kind: 'single', folder: '' };
  setNav([{ label: `搜索「${q}」· ${d.sourceName || label}` }]);
  renderSongs(
    items,
    `「${q}」的搜索结果`,
    `来自 ${d.sourceName || label} · 共 ${d.total || items.length} 首 · 下载时走换源链匹配`,
  );
}

async function loadAlbum(id) {
  $('resultList').innerHTML = `<div class="empty"><p>正在解析专辑…</p></div>`;
  const ticket = navTicket();
  const r = await api(`/api/album?id=${encodeURIComponent(id)}`);
  if (navStale(ticket)) return;
  if (!r.ok) {
    renderListError('专辑解析失败', r.error, () => loadAlbum(id));
    return;
  }
  const d = r.data;
  // 整专辑下载：标记上下文为专辑，下载时建「专辑名」子文件夹（哪怕只有 1 首）
  state.downloadContext = { kind: 'album', folder: d.album.name };
  // 面包屑：从歌手页进来时保留「歌手 → 全部专辑」层级
  const base = state.artist
    ? [navSearch(), navArtist(state.artist.id, state.artist.name), navArtistAlbums(state.artist.id, state.artist.name)]
    : [navSearch()];
  setNav([...base, { label: `专辑：${d.album.name}` }]);
  renderSongs(d.songs, `专辑：${d.album.name}`, `${d.album.artist} · 共 ${d.songs.length} 首 · 下载后存入「${d.album.name}」文件夹`);
}

/** 歌手页：先展示热门前 30 首，再可进入全部专辑 / 全部歌曲 */
async function loadArtistTop(id, artistName) {
  state.artist = { id, name: artistName || '' };
  setNav([navSearch(), { label: `歌手：${artistName || id}` }]);
  $('resultList').innerHTML = `<div class="empty"><p>正在加载「${esc(artistName || '')}」的热门单曲…</p></div>`;
  const ticket = navTicket();
  const r = await api(`/api/artist/top?id=${encodeURIComponent(id)}&limit=30`);
  if (navStale(ticket)) return;
  if (!r.ok) {
    renderListError('歌手热门单曲加载失败', r.error, () => loadArtistTop(id, artistName));
    return;
  }
  state.downloadContext = { kind: 'single', folder: '' };
  renderSongs(r.data.songs, `歌手：${artistName || ''}`, `热门 ${r.data.songs.length} 首 · 按热度排序，勾选可下载`, {
    header: `<div class="list-head-actions">
      <button class="btn btn-outline" id="btnArtistAlbums">📀 全部专辑</button>
      <button class="btn btn-primary" id="btnArtistDownloadAll">⬇ 一键下载全部歌曲</button>
    </div>`,
    onHeader: (ev, btn) => {
      if (btn.id === 'btnArtistAlbums') loadArtistAlbums(id, artistName);
      else if (btn.id === 'btnArtistDownloadAll') downloadArtistAll(id, artistName, undefined, btn);
    },
  });
}

/**
 * 按钮忙碌态：连点「一键下载全部」以前会建出两个一样的任务（第二个还从 0 开始，
 * 日志里两条进度同时跑，很吓人）。请求期间禁用按钮并换文案，失败也一定恢复。
 */
async function withBusy(btn, label, fn) {
  if (btn && btn.disabled) return undefined;
  const old = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = label; }
  try {
    return await fn();
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = old; }
  }
}

/** 一次性下载该歌手全部歌曲（拉全量后直接建任务） */
async function downloadArtistAll(id, artistName, source, btn) {
  const name = artistName || '该歌手';
  if (!confirm(`将拉取「${name}」的全部歌曲（最多 300 首）并立即开始下载，确定？`)) return;
  await withBusy(btn, '准备中…', async () => {
    addLog(`正在拉取「${name}」的全部歌曲…`, 'info');
    const r = await api('/api/artist/download', { method: 'POST', body: JSON.stringify({ id, artistName: name, source }) });
    if (!r.ok) { addLog(`✗ 下载失败：${r.error}`, 'err'); alert('下载失败: ' + r.error); return; }
    resetTaskState();
    addLog(`任务已创建：${name} 全部歌曲 ${r.total} 首${r.truncated ? `（共 ${r.songTotal} 首，本次取前 ${r.total} 首）` : ''}`, 'info');
    if (window.matchMedia('(max-width: 720px)').matches) {
      addLog('提示：完成后点「📦 打包保存到手机」存进手机', 'info');
    }
  });
}

/** 一次性下载该歌手全部专辑（跳过歌曲数不足的专辑，每张专辑一个文件夹） */
async function downloadArtistAlbums(id, artistName, minTracks, source, onlyFull, btn) {
  const name = artistName || '该歌手';
  const min = Number(minTracks) || 5;
  if (!confirm(`将下载「${name}」所有「歌曲数 ≥ ${min}」的${onlyFull ? '正式' : ''}专辑（每张专辑单独文件夹），确定？\n歌曲多时准备阶段可能要十几秒。`)) return;
  await withBusy(btn, '准备中…', async () => {
    addLog(`正在准备「${name}」的专辑列表（筛选 ≥${min} 首${onlyFull ? '，仅正式专辑' : ''}）…`, 'info');
    const r = await api('/api/artist/albums/download', {
      method: 'POST',
      body: JSON.stringify({ id, artistName: name, minTracks: min, source, onlyFull: !!onlyFull }),
    });
    if (!r.ok) { addLog(`✗ 准备失败：${r.error}`, 'err'); alert('下载失败: ' + r.error); return; }
    resetTaskState();
    addLog(`任务已创建：${r.albums} 张专辑 / ${r.total} 首${r.skippedCount ? `（跳过 ${r.skippedCount} 张歌数不足的专辑）` : ''}`, 'info');
  });
}

async function loadArtistAlbums(id, artistName) {
  state.artist = { id, name: artistName || '' };
  setNav([navSearch(), navArtist(id, artistName), { label: '全部专辑' }]);
  $('resultList').innerHTML = `<div class="empty"><p>正在加载歌手专辑…</p></div>`;
  const ticket = navTicket();
  const r = await api(`/api/artist/albums?id=${encodeURIComponent(id)}`);
  if (navStale(ticket)) return;
  if (!r.ok) {
    renderListError('歌手专辑加载失败', r.error, () => loadArtistAlbums(id, artistName));
    return;
  }
  const d = r.data;
  state.downloadContext = { kind: 'single', folder: '' };
  const albums = d.albums || [];
  const fullAlbums = albums.filter((a) => a.kind === 'full');
  const fullCount = (typeof d.fullCount === 'number') ? d.fullCount : fullAlbums.length;
  const meta = `共 ${albums.length} 张 · 其中正式专辑 ${fullCount} 张（单曲/EP 已标注） · 点专辑进入下载`;
  const vHint = `提示：V 家 / P 主作品常挂在「作者」名下（如洛天依唱的《恋爱理论》属阿良良木健），若这里找不到，可直接在上方搜索框搜专辑名`;
  const selectedAlbums = new Map(); // id -> 专辑名，多选下载用（跨「只看正式专辑」切换保留）

  const renderAlbums = (onlyFull) => {
    const list = onlyFull ? fullAlbums : albums;
    const selMap = selectedAlbums; // Map<id, name>
    renderCards(list, 'album', `${d.artist.name || artistName} 的专辑`, meta, {
      selectable: true,
      _selMap: selMap,
      header: `<div class="list-head-actions">
      <label class="dl-picker">下载源
        <select id="artistAlbumsSource" class="source-select source-select--sm">
          <option value="auto">自动匹配</option>
          <option value="netease">网易云</option>
          <option value="unm">UNM 换源</option>
          <option value="24bit">24bit 高解析</option>
          <option value="rezenonance">ReZenOnance 24bit</option>
          <option value="gdstudio">GD Studio 多音源</option>
          <option value="lxsource">洛雪音源</option>
        </select>
      </label>
      <label class="unm-min chk"><input type="checkbox" id="onlyFullAlbums" ${onlyFull ? 'checked' : ''}> 只看正式专辑</label>
      <button class="btn btn-outline btn-sm" id="btnAlbumsSelectAll">☑ 全选</button>
      <button class="btn btn-outline btn-sm" id="btnAlbumsClear">清空</button>
      <button class="btn btn-primary" id="btnAlbumsDownloadSel">⬇ 下载选中 <span id="albumsSelCount">0</span> 张</button>
      <button class="btn btn-outline" id="btnArtistDownloadAlbums">⬇ 一次性下载全部专辑</button>
      <label class="unm-min">只下 <input type="number" id="minTracksInput" value="5" min="1" max="50"> 首以上的专辑</label>
      <button class="btn btn-outline" id="btnArtistAll">📥 只载入全部歌曲</button>
    </div>`,
      onSelectChange: (m) => {
        const cnt = $('albumsSelCount');
        if (cnt) cnt.textContent = m.size;
        const dl = $('btnAlbumsDownloadSel');
        if (dl) dl.disabled = m.size === 0;
      },
      onHeader: (ev, btn) => {
        if (btn.id === 'btnArtistAll') loadArtistAll(id, artistName);
        else if (btn.id === 'btnArtistDownloadAlbums') {
          const v = Number(($('minTracksInput') || {}).value) || 5;
          const src = ($('artistAlbumsSource') || {}).value || 'auto';
          const onlyFull = ($('onlyFullAlbums') || {}).checked;
          downloadArtistAlbums(id, artistName, v, src, onlyFull, btn);
        } else if (btn.id === 'btnAlbumsSelectAll') {
          list.forEach((a) => selectedAlbums.set(String(a.id), a.name));
          renderAlbums(($('onlyFullAlbums') || {}).checked);
        } else if (btn.id === 'btnAlbumsClear') {
          selectedAlbums.clear();
          renderAlbums(($('onlyFullAlbums') || {}).checked);
        } else if (btn.id === 'btnAlbumsDownloadSel') {
          downloadSelectedAlbums(btn);
        }
      },
      footer: `<div class="list-footer"><span class="hint">${esc(vHint)}</span></div>`,
      emptyHint: onlyFull
        ? '这位歌手没有正式专辑（单曲 / EP 不算）；取消勾选「只看正式专辑」可以看全部'
        : '这位歌手名下没有查到专辑；V 家 / P 主作品常挂在「作者」名下，可直接搜索专辑名',
    });
    // 填充「一次性下载全部专辑」旁的下载源下拉框
    api('/api/sources').then((r) => {
      const sel = $('artistAlbumsSource');
      fillSourceOptions(sel, (r && r.sources) || []);
      rememberSourceSelect(sel, 'artistAlbums');
    }).catch(() => {});
    // 「只看正式专辑」切换
    const cb = $('onlyFullAlbums');
    if (cb) cb.addEventListener('change', () => renderAlbums(cb.checked));
    // 同步选中计数与按钮态（空列表时 header 仍会渲染，但这两行加保护更稳）
    const cntEl = $('albumsSelCount');
    if (cntEl) cntEl.textContent = selectedAlbums.size;
    const selBtn = $('btnAlbumsDownloadSel');
    if (selBtn) selBtn.disabled = selectedAlbums.size === 0;
  };

  // 下载当前勾选的专辑（每张专辑一个文件夹）
  const downloadSelectedAlbums = async (btn) => {
    if (!selectedAlbums.size) return;
    const ids = Array.from(selectedAlbums.keys());
    const src = ($('artistAlbumsSource') || {}).value || 'auto';
    await withBusy(btn, '准备中…', async () => {
      addLog(`正在准备 ${selectedAlbums.size} 张选中专辑…`, 'info');
      const r = await api('/api/albums/download', {
        method: 'POST',
        body: JSON.stringify({ ids, source: src }),
      });
      if (!r.ok) { addLog(`✗ 下载失败：${r.error}`, 'err'); alert('下载失败: ' + r.error); return; }
      resetTaskState();
      addLog(`任务已创建：${r.albums} 张专辑 / ${r.total} 首${r.skippedCount ? `（跳过 ${r.skippedCount} 张）` : ''}`, 'info');
      selectedAlbums.clear();
      renderAlbums(($('onlyFullAlbums') || {}).checked);
    });
  };

  renderAlbums(fullAlbums.length ? true : false);
}

/** 歌手全部歌曲（最多 300 首），载入后可直接全选下载 */
async function loadArtistAll(id, artistName) {
  state.artist = { id, name: artistName || '' };
  setNav([navSearch(), navArtist(id, artistName), { label: '全部歌曲' }]);
  $('resultList').innerHTML = `<div class="empty"><p>正在拉取「${esc(artistName || '')}」的全部歌曲，歌曲多时需要几秒…</p></div>`;
  const ticket = navTicket();
  const r = await api(`/api/artist/all?id=${encodeURIComponent(id)}&max=300`);
  if (navStale(ticket)) return;
  if (!r.ok) {
    renderListError('加载歌手全部歌曲失败', r.error, () => loadArtistAll(id, artistName));
    return;
  }
  const d = r.data;
  state.downloadContext = { kind: 'single', folder: '' };
  renderSongs(d.songs, `歌手：${artistName || ''} · 全部歌曲`,
    `共 ${d.total} 首，已载入前 ${d.songs.length} 首${d.truncated ? '（点「全选」可全部下载）' : ''}`);
}

async function loadPlaylist(id) {
  $('resultList').innerHTML = `<div class="empty"><p>正在解析歌单…</p></div>`;
  const ticket = navTicket();
  const r = await api(`/api/playlist?id=${encodeURIComponent(id)}`);
  if (navStale(ticket)) return;
  if (!r.ok) {
    renderListError('歌单解析失败', r.error, () => loadPlaylist(id));
    return;
  }
  const d = r.data;
  state.downloadContext = { kind: 'single', folder: '' };
  setNav([navSearch(), { label: `歌单：${d.playlist.name}` }]);
  renderSongs(d.songs, `歌单：${d.playlist.name}`, `${d.playlist.creator} · 共 ${d.songs.length} 首`);
}

async function resolveLink() {
  const raw = $('linkInput').value.trim();
  if (!raw) return;
  const parts = raw.split(/[\s,，;；]+/).filter(Boolean);

  // 多个链接：逐个解析后合并去重
  if (parts.length > 1) {
    $('resultList').innerHTML = `<div class="empty"><p>正在解析 ${parts.length} 个链接…</p></div>`;
    const all = [];
    const seen = new Set();
    let failed = 0;
    let albumName = '';
    for (const p of parts) {
      try {
        const r = await api('/api/resolve', { method: 'POST', body: JSON.stringify({ url: p }) });
        if (!r.ok) { failed++; continue; }
        if (!albumName && r.data && r.data.album) albumName = r.data.album.name;
        for (const s of (r.data.songs || [])) {
          if (seen.has(String(s.id))) continue;
          seen.add(String(s.id));
          all.push(s);
        }
      } catch (e) { failed++; }
    }
    state.downloadContext = { kind: 'single', folder: '' };
    state.artist = null;
    setNav([{ label: `批量解析 ${parts.length} 个链接` }]);
    renderSongs(all, `批量解析 ${parts.length} 个链接`, `共 ${all.length} 首${failed ? ` · ${failed} 个链接解析失败` : ''}${albumName ? ` · 含专辑「${albumName}」` : ''}`);
    return;
  }

  $('resultList').innerHTML = `<div class="empty"><p>正在解析链接…</p></div>`;
  const r = await api('/api/resolve', { method: 'POST', body: JSON.stringify({ url: parts[0] }) });
  if (!r.ok) {
    renderListError('解析失败', r.error, resolveLink);
    return;
  }
  const d = r.data;
  const label = (d.album && d.album.name) || (d.playlist && d.playlist.name) || (d.artist && d.artist.name) || '歌曲';
  state.downloadContext = (r.type === 'album' && d.album)
    ? { kind: 'album', folder: d.album.name }
    : { kind: 'single', folder: '' };
  state.artist = null;
  setNav([{ label: '链接解析' }, { label }]);
  renderSongs(d.songs || [], `解析结果：${label}`, `共 ${(d.songs || []).length} 首`);
}

// ---------- 下载 ----------
async function startDownload() {
  const ids = Array.from(state.selected);
  const songs = state.songs.filter((s) => ids.includes(String(s.id)));
  if (!songs.length) { toast('先勾选要下载的歌曲（点行或 Shift 连选）', 'err'); return; }
  const ctx = state.downloadContext;
  const subDir = ctx.kind === 'album' ? ctx.folder : '';
  const src = $('downloadSource') ? $('downloadSource').value : 'auto';
  const quality = $('downloadQuality') ? $('downloadQuality').value : '';
  const btn = $('btnDownload');
  if (btn && btn.disabled) return;   // 防重复提交
  if (btn) { btn.disabled = true; btn.dataset.label = btn.innerHTML; btn.innerHTML = '创建中…'; }
  let r;
  try {
    r = await api('/api/download', {
      method: 'POST',
      // album=1：专辑页整张下载 → 后端按「整专辑」策略顺带抓动态封面（见 lib/downloader.js wantCover）
      body: JSON.stringify({ songs, label: `下载 ${songs.length} 首`, subDir, source: src, quality, album: ctx.kind === 'album' }),
    });
  } finally {
    if (btn) { btn.disabled = false; if (btn.dataset.label) btn.innerHTML = btn.dataset.label; }
  }
  if (!r.ok) { toast('创建任务失败：' + (r.error || '服务未响应'), 'err'); return; }

  const skipped = r.skipped || [];
  // 全部命中已下载 → 不创建下载，只提示
  if (!r.total) {
    $('saveHint').style.display = 'none';
    $('queueSummary').textContent = `跳过 ${skipped.length} 首已下载`;
    addLog(`这 ${songs.length} 首都已在音乐库里，无需重复下载（要重下请到「📚 音乐库」点 ↻）`, 'info');
    return;
  }
  if (skipped.length) {
    addLog(`跳过 ${skipped.length} 首已下载，本次实际下载 ${r.total} 首`, 'info');
  }

  // 新任务：清掉「打包本次任务」的旧指针 + 上一次的保存提示（每个任务的进度由各自卡片维护）
  resetTaskState();
  const isMobile = window.matchMedia('(max-width: 720px)').matches;
  addLog(`任务已创建：${r.total} 首${subDir ? ' → 文件夹「' + subDir + '」' : ''}`, 'info');
  if (isMobile) addLog('提示：歌曲先下到电脑，完成后点「📦 打包保存到手机」存进手机', 'info');
}

/** 新建下载任务前调用：只清「打包本次任务」的指针和上一次的保存提示。
 *  进度各自记在任务卡片上，这里不能全局重置——否则后建的任务会把前一个任务的显示抹掉。 */
function resetTaskState() {
  state.taskFiles = [];
  $('saveHint').style.display = 'none';
}

// ---------- 下载任务卡片（一个任务一张，互不覆盖） ----------

/** 取或建某任务的卡片；t 可传 task-start/progress/finished 的 payload */
function ensureTaskCard(t) {
  const id = String((t && t.id) || '_default');
  let card = state.tasks.get(id);
  if (card) {
    if (t && t.label) card.label.textContent = t.label;
    return card;
  }
  const wrap = $('taskCards');
  if (!wrap) return null;
  const el = document.createElement('div');
  el.className = 'task-card';
  el.dataset.id = id;
  el.innerHTML = `<div class="task-card__head">
      <span class="task-card__label"></span>
      <span class="task-card__state">进行中</span>
      <button class="tc-resume" title="继续这个未完成任务（复用 .part 断点）" aria-label="继续任务" hidden>↻ 继续</button>
      <button class="tc-cancel" title="取消这个任务（已完成的文件会保留）" aria-label="取消任务">✕</button>
    </div>
    <div class="task-stages">
      <div class="task-stage" data-stage="dl">
        <span class="task-stage__tag">下载</span>
        <div class="md-progress"><div class="md-progress__bar" style="width:0%"></div></div>
      </div>
      <div class="task-stage task-stage--verify" data-stage="verify" hidden>
        <span class="task-stage__tag">自检</span>
        <div class="md-progress"><div class="md-progress__bar" style="width:0%"></div></div>
        <span class="task-stage__pct">0/0</span>
      </div>
    </div>
    <div class="task-card__meta"><span class="tc-count">0 / 0</span><span class="tc-eta"></span><span class="tc-pct">0%</span></div>
    <div class="song-slots"></div>`;
  wrap.appendChild(el);
  card = {
    id, el,
    label: el.querySelector('.task-card__label'),
    stateTag: el.querySelector('.task-card__state'),
    bar: el.querySelector('[data-stage="dl"] .md-progress__bar'),
    verifyRow: el.querySelector('[data-stage="verify"]'),
    verifyBar: el.querySelector('[data-stage="verify"] .md-progress__bar'),
    verifyPct: el.querySelector('[data-stage="verify"] .task-stage__pct'),
    count: el.querySelector('.tc-count'),
    pct: el.querySelector('.tc-pct'),
    eta: el.querySelector('.tc-eta'),
    resumeBtn: el.querySelector('.tc-resume'),
    slotsWrap: el.querySelector('.song-slots'),
    slots: [], files: [], status: 'running', resumable: false, total: 0, done: 0, failed: 0, bytes: 0,
  };
  if (card.resumeBtn) {
    card.resumeBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const btn = card.resumeBtn;
      btn.disabled = true;
      try {
        const r = await api(`/api/task/${encodeURIComponent(id)}/resume`, { method: 'POST' });
        if (!r.ok) { addLog('继续失败：' + (r.error || '服务未响应'), 'err'); btn.disabled = false; }
      } catch (e) { addLog('继续失败：' + (e.message || e), 'err'); btn.disabled = false; }
    });
  }
  const cancelBtn = el.querySelector('.tc-cancel');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (!confirm('取消这个下载任务？已经下载完成的文件会保留。')) return;
      const r = await api(`/api/task/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
      if (!r.ok) addLog('取消失败：' + (r.error || '服务未响应'), 'err');
    });
  }
  if (t && t.label) card.label.textContent = t.label;
  state.tasks.set(id, card);
  wrap.scrollTop = wrap.scrollHeight;
  updateQueueSummary();
  return card;
}

/** 刷新某张卡片的总体进度 */
function renderTaskProgress(card, t) {
  if (!card || !t) return;
  card.resumable = !!(t.resumable && t.status !== 'running');
  if (card.resumeBtn) {
    card.resumeBtn.hidden = !card.resumable;
    card.resumeBtn.disabled = false;
  }
  card.el.classList.toggle('interrupted', t.status === 'interrupted');
  card.total = Number(t.total) || 0;
  card.done = Number(t.done) || 0;
  card.failed = Number(t.failed) || 0;
  if (t.label) card.label.textContent = t.label;
  const finished = card.done + card.failed;
  const pct = card.total ? Math.min(100, Math.round(finished / card.total * 100)) : 0;
  card.bar.style.width = pct + '%';
  const rate = t.rateKbps || {};
  const limited = (Number(rate.global) || 0) > 0 || (Number(rate.perTask) || 0) > 0;
  card.count.textContent = `${finished} / ${card.total}${card.failed ? `（失败 ${card.failed}）` : ''}${limited ? ' · 限速中' : ''}`;
  card.pct.textContent = pct + '%';

  // 速度 / 剩余时间：让「还要等多久」不用自己心算
  if (card.eta) {
    const now = Date.now();
    const startAt = Number(t.startedAt) || card.startedAt || now;
    const endAt = Number(t.finishedAt) || now;
    const elapsed = Math.max(0.2, (endAt - startAt) / 1000);
    const mb = (card.bytes || 0) / 1048576;
    const speed = mb > 0 ? `${(mb / elapsed).toFixed(1)} MB/s` : '';
    const ended = t.status === 'finished' || t.status === 'cancelled';
    if (ended) {
      card.eta.textContent = `用时 ${fmtEta(elapsed)}${speed ? ` · ${speed}` : ''}`;
    } else if (finished > 0) {
      const left = Math.max(0, (elapsed / finished) * (card.total - finished));
      card.eta.textContent = `${speed ? speed + ' · ' : ''}剩余 ${fmtEta(left)}`;
    } else {
      card.eta.textContent = '准备中…';
    }
  }
  renderTaskVerify(card, t);
}

/** 自检阶段：第二根进度条。颜色由 .task-stage--verify 决定（tertiary），和下载条区分开 */
function renderTaskVerify(card, t) {
  if (!card || !card.verifyRow) return;
  const v = t && t.verify;
  if (!v) { card.verifyRow.hidden = true; return; }
  card.verifyRow.hidden = false;
  const total = Number(v.total) || 0;
  const done = Number(v.done) || 0;
  card.verifyBar.style.width = (total ? Math.min(100, Math.round(done / total * 100)) : 0) + '%';
  card.verifyRow.classList.toggle('is-failed', v.status === 'failed');
  card.verifyRow.classList.toggle('is-done', v.status === 'finished');
  card.verifyPct.textContent = verifySummary(v);
  card.verifyPct.title = v.error || '';
}

/** 自检结果的一句话摘要（进度条右边那一小格） */
function verifySummary(v) {
  if (!v) return '';
  if (v.status === 'running') return `${v.done || 0}/${v.total || 0}`;
  if (v.status === 'failed') return '未完成';
  const fixed = (Number(v.tagFixed) || 0) + (Number(v.lrcFixed) || 0);
  if (fixed) return `修 ${fixed}`;
  const counts = v.counts || {};
  const bad = Object.entries(counts)
    .filter(([k]) => k !== 'ok')
    .reduce((a, [, n]) => a + Number(n || 0), 0);
  return bad ? `${bad} 待看` : '全部正常';
}

function fmtEta(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m}m${r}s` : `${m}m`;
}

/** 按并发数为某任务建进度槽（每个槽一首歌的实时进度） */
function taskSlots(card, count) {
  if (!card || !card.slotsWrap) return [];
  const n = Math.max(1, Math.min(16, Number(count) || 4));
  while (card.slots.length < n) {
    const row = document.createElement('div');
    row.className = 'song-slot';
    row.innerHTML = `<div class="song-slot__name">空闲</div>
      <div class="md-progress"><div class="md-progress__bar" style="width:0%"></div></div>
      <div class="song-slot__text"></div>`;
    card.slotsWrap.appendChild(row);
    card.slots.push({
      row,
      name: row.querySelector('.song-slot__name'),
      bar: row.querySelector('.md-progress__bar'),
      text: row.querySelector('.song-slot__text'),
      id: null, active: false,
    });
  }
  return card.slots;
}

function taskAcquireSlot(card, id, name) {
  if (!card) return null;
  const slots = card.slots.length ? card.slots : taskSlots(card, 4);
  let s = slots.find((x) => !x.active);
  if (!s) s = slots.find((x) => !x.row.classList.contains('active')) || slots[0];
  if (!s) return null;
  s.id = String(id);
  s.active = true;
  s.row.className = 'song-slot active';
  s.name.textContent = name || '下载中…';
  s.bar.style.width = '0%';
  s.text.textContent = '0%';
  return s;
}

function taskReleaseSlot(card, id, ok, msg) {
  if (!card) return;
  const s = card.slots.find((x) => x.id === String(id) && x.active)
    || card.slots.find((x) => x.id === String(id));
  if (!s) return;
  s.active = false;
  s.row.className = 'song-slot ' + (ok === false ? 'error' : 'done');
  s.bar.style.width = ok === false ? '0%' : '100%';
  s.text.textContent = msg || (ok === false ? '失败' : '完成');
}

/** 任务结束后把并发槽清掉，卡片只留总体进度，免得侧栏越堆越长 */
function taskClearSlots(card) {
  if (!card) return;
  card.slots = [];
  if (card.slotsWrap) card.slotsWrap.innerHTML = '';
}

/** 事件路由：优先按 taskId 找卡片；老事件没 taskId 时按「哪个任务里有这首歌」兜底 */
function cardFor(d) {
  if (d && d.taskId && state.tasks.has(String(d.taskId))) return state.tasks.get(String(d.taskId));
  const list = Array.from(state.tasks.values());
  if (d && d.id != null) {
    const hit = list.find((c) => c.slots.some((s) => s.id === String(d.id) && s.active));
    if (hit) return hit;
  }
  const running = list.filter((c) => c.status === 'running');
  return running.length ? running[running.length - 1] : (list[list.length - 1] || null);
}

/** 队列概要：几个在跑、几个已完成 */
function updateQueueSummary() {
  const cards = Array.from(state.tasks.values());
  const running = cards.filter((c) => c.status === 'running').length;
  const done = cards.length - running;
  const sum = $('queueSummary');
  if (sum) {
    sum.textContent = !cards.length ? '准备就绪'
      : `${running ? running + ' 个任务进行中' : '队列空闲'}${done ? ` · 已完成 ${done}` : ''}`;
  }
  const clearBtn = $('btnClearDone');
  if (clearBtn) clearBtn.hidden = !done;
}

/** 清掉已完成/已取消的任务卡片 */
function clearDoneCards() {
  for (const [id, card] of state.tasks) {
    if (card.status === 'running' || card.resumable) continue;
    card.el.remove();
    state.tasks.delete(id);
  }
  updateQueueSummary();
}

/** 任务收尾：状态、进度、可打包文件 */
function finishTaskCard(card, t) {
  if (!card) return;
  const cancelled = t && t.status === 'cancelled';
  const verifying = !cancelled && t && t.verify && t.verify.status === 'running';
  card.status = cancelled ? 'cancelled' : 'finished';
  card.el.classList.toggle('cancelled', cancelled);
  card.el.classList.toggle('finished', !cancelled);
  card.el.classList.toggle('verifying', !!verifying);
  card.stateTag.textContent = (t && t.resumable) ? '可继续' : (cancelled ? '已取消' : (verifying ? '自检中' : '已完成'));
  const cancelBtn = card.el.querySelector('.tc-cancel');
  if (cancelBtn) cancelBtn.style.display = 'none';
  renderTaskProgress(card, t);
  taskClearSlots(card);
  const rels = ((t && t.results) || []).map((r) => r && r.rel).filter(Boolean);
  if (rels.length) card.files = Array.from(new Set(rels));
  // 每个完成的任务各自给一个打包按钮（多个任务先后完成时不用去猜「本次任务」是哪个）
  if (card.files.length && !card.el.querySelector('.tc-pack')) {
    const btn = document.createElement('button');
    btn.className = 'tc-pack';
    btn.textContent = '⬇ 打包';
    btn.addEventListener('click', () => packDownload(card.files, '音乐下载.zip', btn));
    card.el.querySelector('.task-card__meta').appendChild(btn);
  }
  // 「打包本次任务」跟最近完成的任务走，保持原有行为
  state.taskFiles = card.files.slice();
  $('saveHint').style.display = card.files.length ? 'block' : 'none';
  updateQueueSummary();
}

/** 页面刷新/断线重连后，从服务端把仍在跑的任务补回卡片 */
async function syncRunningTasks() {
  try {
    const r = await api('/api/tasks');
    const list = (r && r.tasks) || [];
    for (const t of list) {
      const card = ensureTaskCard(t);
      if (!card) continue;
      if (t.status === 'running') {
        card.status = 'running';
        // 自检阶段的卡片要说「自检中」，别一律「进行中」——下载早就跑完了
        const verifying = t.verify && t.verify.status === 'running';
        card.stateTag.textContent = verifying ? '自检中' : '进行中';
        card.el.classList.remove('finished', 'cancelled', 'interrupted');
        card.el.classList.toggle('verifying', !!verifying);
        renderTaskProgress(card, t);
        taskSlots(card, t.concurrency || 4);
      } else if (t.resumable) {
        // F2：上次没跑完的任务也补回来，带「继续」按钮
        card.status = 'finished';
        card.stateTag.textContent = t.status === 'interrupted' ? '已中断 · 可继续' : '可继续';
        card.el.classList.remove('running');
        card.el.classList.add('finished');
        renderTaskProgress(card, t);
      }
    }
    updateQueueSummary();
  } catch (e) { /* 拿不到任务列表不影响实时进度 */ }
}

const SOURCE_LABELS = {
  kugou: '酷狗音乐', kuwo: '酷我音乐', migu: '咪咕音乐', qq: 'QQ音乐',
  bodian: '波点音乐', bilibili: '哔哩哔哩', bilivideo: 'B站视频',
  ytdlp: 'YouTube', youtube: 'YouTube', youtubedl: 'YouTube DL',
  joox: 'JOOX', pyncmd: '网易云解锁', gdstudio: 'GD Studio 多音源',
  lxsource: '洛雪音源', rezenonance: 'ReZenOnance 24bit',
};

/** 从服务端读取可用第三方音源，填进「下载源」下拉框 */
async function loadDownloadSources() {
  const sel = $('downloadSource');
  if (!sel) return;
  try {
    const r = await api('/api/sources');
    const list = (r && r.sources) || [];
    fillSourceOptions(sel, list);
    rememberSourceSelect(sel, 'main');
    const hint = $('sourceHint');
    if (hint) hint.textContent = list.join(' / ');
  } catch (e) { /* 音源列表只是增强，加载失败不影响下载 */ }
}

/** 把服务端返回的音源列表填进指定下拉框（保留「自动匹配」等已有选项） */
function fillSourceOptions(sel, list) {
  if (!sel || !list || !list.length) return;
  const known = new Set(Array.from(sel.options).map((o) => o.value));
  list.filter((s) => s && s !== 'netease' && s !== '24bit' && !known.has(s)).forEach((s) => {
    const opt = document.createElement('option');
    opt.value = s;
    opt.textContent = SOURCE_LABELS[s] || s;
    sel.appendChild(opt);
  });
}

/** 下载源下拉的记忆：记住用户上次选择，刷新/重开不丢失 */
function rememberSourceSelect(sel, key) {
  if (!sel) return;
  // 恢复上次选择（若该选项仍存在）——每次都要做，因为下拉可能被重建
  try {
    const saved = localStorage.getItem('dlSource_' + key);
    if (saved) {
      const exists = Array.from(sel.options).some((o) => o.value === saved);
      if (exists) sel.value = saved;
    }
  } catch (e) { /* 隐私模式忽略 */ }
  // 变更时保存：同一个下拉被反复填充时（比如每次打开错误日志）不要叠加监听器
  if (sel.dataset.dlSourceKey === key) return;
  sel.dataset.dlSourceKey = key;
  sel.addEventListener('change', () => {
    try { localStorage.setItem('dlSource_' + key, sel.value); } catch (e) { /* ignore */ }
  });
}


function addLog(text, kind = 'ok', src = '') {
  const log = $('taskLog');
  const line = document.createElement('div');
  const lv = kind === 'err' ? ' err' : (kind === 'warn' ? ' warn' : (kind === 'bug' ? ' dbg' : ''));
  line.className = 'log-line' + lv;
  line.innerHTML = `<span class="log-time">${hms()}</span><span class="dot"></span><span class="txt">${esc(text)}${src ? ' <span class="src">[' + esc(src) + ']</span>' : ''}</span>`;
  log.appendChild(line);
  while (log.children.length > 200) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}

/** 带「存手机」按钮的日志行 */
function addSongLog(name, source, rel) {
  const log = $('taskLog');
  const line = document.createElement('div');
  line.className = 'log-line';
  const srcHtml = source ? ' <span class="src">[' + esc(source) + ']</span>' : '';
  const dlHtml = rel
    ? `<a class="song-dl" href="/api/file?name=${encodeURIComponent(rel)}" download title="保存到手机/电脑">⬇</a>`
    : '';
  line.innerHTML = `<span class="log-time">${hms()}</span><span class="dot"></span><span class="txt">✓ ${esc(name)}${srcHtml}</span>${dlHtml}`;
  log.appendChild(line);
  while (log.children.length > 200) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}

// ---------- 打包下载到手机 ----------
/** 通过 POST /api/pack 下载 ZIP 到手机 */
async function packDownload(files, zipName, triggerBtn) {
  const body = files && files.length
    ? { files, name: zipName || '音乐下载.zip' }
    : { all: true };
  // 只改调用方传进来的按钮。原来用 document.activeElement 猜按钮，
  // 焦点在输入框或 body 上时会把输入框内容/整页文字改成「打包中…」。
  const btn = triggerBtn || null;
  const old = btn && btn.textContent;
  if (btn) { btn.disabled = true; btn.textContent = '打包中…'; }
  try {
    const res = await fetch(apiUrl('/api/pack'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const j = await res.json();
      toast('打包失败：' + (j.error || '未知错误'), 'err');
      return;
    }
    if (!res.ok) {
      // 既不是 JSON 也不是压缩包（例如反代返回的 HTML 错误页）：别把它当 zip 存下来
      toast(`打包失败：服务返回 ${res.status}`, 'err');
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    // 服务端已带 Content-Disposition，这里再兜一层
    a.download = zipName || (files && files.length ? '音乐下载.zip' : '全部音乐.zip');
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) {
    toast('打包失败：' + (e.message || e), 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

// ---------- SSE 进度 ----------
function safeParse(data) {
  try { return JSON.parse(data); } catch (_) { return null; }
}

function connectEvents() {
  const es = new EventSource(apiUrl('/api/events'));
  const on = (name, fn) => es.addEventListener(name, (e) => {
    const d = safeParse(e.data);
    if (d) fn(d);
  });
  es.onerror = () => setDot($('healthDot'), 'warn', '进度连接中断，正在自动重连…');
  // 首次连接 / 断线重连后，把仍在跑的任务补回卡片（刷新页面也不会丢进度）
  es.onopen = () => { syncRunningTasks(); };
  on('task-start', (t) => {
    const card = ensureTaskCard(t);
    if (!card) return;
    card.status = 'running';
    card.stateTag.textContent = '进行中';
    card.el.classList.remove('finished', 'cancelled');
    renderTaskProgress(card, t);
    taskSlots(card, t.concurrency || 4);
    updateQueueSummary();
  });
  on('task-progress', (t) => {
    const card = ensureTaskCard(t);
    renderTaskProgress(card, t);
    updateQueueSummary();
  });
  // 下载后自检：单独一条进度（第二根条），不跟下载进度抢同一根
  on('task-verify', (t) => {
    const card = ensureTaskCard(t);
    if (!card) return;
    renderTaskVerify(card, t);
    const running = t.verify && t.verify.status === 'running';
    card.el.classList.toggle('verifying', !!running);
    if (running) card.stateTag.textContent = '自检中';
    updateQueueSummary();
  });
  on('song-start', (d) => {
    taskAcquireSlot(cardFor(d), d.id, d.name);
  });
  // 单曲进度是高频事件（6 并发 × 每 250ms 一条）。直接改 DOM 会让手机端明显掉帧，
  // 这里合并到下一帧统一渲染：同一首只保留最新一条，最多 60fps。
  const pendingProgress = new Map();
  let progressRaf = 0;
  const flushProgress = () => {
    progressRaf = 0;
    const list = Array.from(pendingProgress.values());
    pendingProgress.clear();
    for (const d of list) {
      const card = cardFor(d);
      if (!card) continue;
      const s = card.slots.find((x) => x.id === String(d.id) && x.active)
        || card.slots.find((x) => x.id === String(d.id));
      if (!s) continue;
      const total = Number(d.total) || 0;
      const got = Number(d.received) || 0;
      const pct = total ? Math.min(100, Math.round(got / total * 100)) : 0;
      s.bar.style.width = pct + '%';
      s.text.textContent = `${fmtSize(got)} / ${total ? fmtSize(total) : '?'} · ${pct}%`;
    }
  };
  on('song-progress', (d) => {
    pendingProgress.set(`${d.taskId || ''}|${d.id}`, d);
    if (progressRaf) return;
    progressRaf = (typeof requestAnimationFrame === 'function')
      ? requestAnimationFrame(flushProgress)
      : setTimeout(flushProgress, 60);
  });
  on('song-done', (d) => {
    const card = cardFor(d);
    if (d.rel && card) card.files.push(d.rel);
    if (card) card.bytes = (card.bytes || 0) + (Number(d.size) || 0);
    addSongLog(d.name, d.source, d.rel);
    taskReleaseSlot(card, d.id, true, `✓ ${d.name} 已写入`);
  });
  on('song-upgrade', (d) => {
    addLog(`↑ ${d.name} 音质升级：${d.from || '未知'} → ${d.to || '更高音质'}，已覆盖原文件`, 'info');
  });
  on('song-error', (d) => {
    addLog(`✗ ${d.name}: ${d.error}`, 'err');
    taskReleaseSlot(cardFor(d), d.id, false, `✗ ${d.name}：${d.error}`);
  });
  on('song-retry', (d) => {
    addLog(`↻ ${d.name} 第 ${d.attempt} 次重试：${d.error}`, 'err');
  });
  on('song-warn', (d) => {
    addLog(`⚠ ${d.name} 疑似错源：${d.reason}（可在音乐库里重下）`, 'err');
  });
  on('task-finished', (t) => {
    addLog(`任务完成：成功 ${t.done}，失败 ${t.failed || 0}${t.skipped && t.skipped.length ? `，跳过 ${t.skipped.length}` : ''}`, 'info');
    // 全部命中已下载（total 0）的任务不建卡片：建了也只是个空卡，噪音
    if (!state.tasks.has(String(t.id)) && !t.total) { updateQueueSummary(); return; }
    const card = ensureTaskCard(t);
    finishTaskCard(card, t);
    updateQueueSummary();
    loadFiles();
    if ($('libraryModal') && $('libraryModal').style.display === 'flex') loadLibrary();
    // 有成功下载的文件 → 提示保存到手机
    if (state.taskFiles.length) {
      $('saveHint').style.display = 'block';
      // 手机端：自动滚到保存按钮，省得用户找不到
      if (window.matchMedia('(max-width: 720px)').matches) {
        $('saveHint').scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  });
}

// ---------- 文件列表 ----------
async function loadFiles() {
  const r = await api('/api/files');
  const el = $('fileList');
  const files = (r && r.files) || [];
  if (!r.ok || !files.length) { el.innerHTML = `<div class="hint">${esc(r.error || '还没有文件')}</div>`; return; }
  el.innerHTML = files.slice(0, 60).map((f) => `
    <div class="file-item" title="${esc(f.name)}">
      <span class="fname">${esc(f.name)}</span>
      <span class="fsize">${fmtSize(f.size)}</span>
      <a class="file-dl" href="/api/file?name=${encodeURIComponent(f.name)}" download>下载</a>
    </div>`).join('')
    // 只渲染 60 个（首屏快），但必须说清楚还有更多，否则用户会以为文件丢了
    + (files.length > 60
      ? `<div class="hint">仅显示最近 60 个文件（共 ${files.length} 个）· 完整列表见「📚 音乐库」</div>`
      : '');
}

// ---------- 设置弹窗 ----------
let cfgCache = null;
async function openSettings() {
  $('settingsModal').style.display = 'flex';
  // 音源列表独立加载：即使配置请求失败，也不能让面板卡在「加载中」
  refreshLxLocal();
  const r = await api('/api/config');
  if (!r.ok || !r.config) {
    alert('读取配置失败：' + (r.error || '服务未响应，请确认主服务已启动'));
    return;
  }
  cfgCache = r;
  const c = r.config;
  // 配色方案：以服务端为准（本地点选时会立刻写服务端，正常两者一致）
  if (!webSchemeList) await loadWebSchemes();
  const savedScheme = (c.ui && c.ui.webTheme) || '';
  if (savedScheme && savedScheme !== webScheme) { webScheme = savedScheme; applyWebScheme(savedScheme); }
  renderSchemeGrid();
  // 玻璃强度：服务端为准（本地缓存只负责开屏不闪一下）
  const savedGlass = (c.ui && c.ui.glass) || '';
  if (savedGlass && GLASS_LEVELS.some((l) => l.id === savedGlass)) applyGlass(savedGlass);
  renderGlassGrid();
  // 服务端不再回传完整 cookie 明文：输入框永远留空，只显示是否已设置；留空=不改，输入新值才覆盖
  $('cfgCookie').value = '';
  $('cfgCookie').placeholder = c.hasCookie
    ? '已设置（已登录）· 留空不改，粘贴新 cookie 才覆盖'
    : 'MUSIC_U=xxxx; __csrf=xxxx; ...（未登录，可扫码或手动粘贴）';
  $('cfgQuality').value = c.quality || 'exhigh';
  $('cfgOutputBitrate').value = Number.isFinite(Number(c.outputBitrate)) ? Number(c.outputBitrate) : 0;
  $('cfgConcurrency').value = c.concurrency || 4;
  if ($('cfgAppPort')) $('cfgAppPort').value = Math.max(0, Math.min(65535, Number(c.appPort) || 0));
  // 默认目录留空（placeholder 里会显示它）；自定义目录要如实回显，
  // 原来用「路径里含 downloads 就清空」的判断会误伤 D:\downloads\music 这类目录
  const isDefaultDir = !c.downloadDir || (c.defaultDownloadDir && c.downloadDir === c.defaultDownloadDir);
  $('cfgDir').value = isDefaultDir ? '' : (c.downloadDir || '');
  $('cfgTemplate').value = c.filenameTemplate || '{artist} - {title}';
  $('cfgUnm').checked = c.unm.enabled !== false;
  // 未显式指定时留空，检测/请求都跟随下面的系统代理地址
  $('cfgUnmUrl').value = (c.unm && c.unm.urlCustomized && c.unm.url) ? c.unm.url : '';
  $('cfgUnmUrl').placeholder = `留空跟随代理：${(c.proxy && c.proxy.url) || 'http://127.0.0.1:8080'}`;
  $('cfgUnmHint').textContent = (c.unm && c.unm.urlCustomized)
    ? '自定义地址（改代理地址后这里不会自动跟随）'
    : `留空 = 跟随系统代理地址 ${(c.proxy && c.proxy.url) || ''}；点「检测连接」验证`;
  $('cfgMeta').checked = c.writeMetadata !== false;
  $('cfgEmbedLrc').checked = c.embedLyrics !== false;
  $('cfgExportLrc').checked = c.exportLrc !== false;
  $('cfgMergeTrans').checked = c.mergeTranslation !== false;
  $('cfgOverwrite').checked = !!c.overwrite;
  $('cfgSkipDownloaded').checked = c.skipDownloaded !== false;
  $('cfgAutoQuality').checked = c.autoQualityFallback !== false;
  $('cfgVerify').checked = c.verifyMatch !== false;
  $('cfgRetries').value = Number.isFinite(Number(c.retries)) ? Number(c.retries) : 2;
  const ss = c.songSync || {};
  if ($('cfgSyncAuto')) $('cfgSyncAuto').checked = ss.auto !== false;
  if ($('cfgSyncApply')) $('cfgSyncApply').checked = !!ss.apply;
  if ($('cfgSyncOffline')) $('cfgSyncOffline').checked = !!ss.offline;
  $('cfgSources').value = (c.unm.sources || []).join(',');
  if ($('cfgUnmProxyPort')) $('cfgUnmProxyPort').value = Math.max(1, Math.min(65535, Number((c.unm || {}).proxyPort) || 52100));
  $('cfgRealIP').value = c.realIP || '';
  $('cfgProxyEnabled').checked = !!(c.proxy && c.proxy.enabled);
  $('cfgProxyUrl').value = (c.proxy && c.proxy.url) || 'http://127.0.0.1:8080';
  if ($('cfgProxyForSource')) $('cfgProxyForSource').checked = !!(c.proxy && c.proxy.forSource);
  if ($('cfgProxySourceUrl')) $('cfgProxySourceUrl').value = (c.proxy && c.proxy.sourceUrl) || '';
  $('cfgDir').placeholder = c.downloadDir || '留空使用默认 output 目录';
  const c24 = c.twentyFourBit || {};
  if ($('cfg24bitEnabled')) $('cfg24bitEnabled').checked = c24.enabled === true;
  if ($('cfg24bitQuality')) $('cfg24bitQuality').value = c24.quality || '24bit-192';
  if ($('cfg24bitTimeout')) $('cfg24bitTimeout').value = c24.timeout || 15000;
  if ($('cfg24bitBaseUrl')) $('cfg24bitBaseUrl').value = c24.baseUrl || 'https://www.24bit.net';
  if ($('cfg24bitCookie')) $('cfg24bitCookie').value = c24.cookie || '';
  const rz = c.rezenonance || {};
  if ($('cfgRzEnabled')) $('cfgRzEnabled').checked = rz.enabled !== false;
  if ($('cfgRzBaseUrl')) $('cfgRzBaseUrl').value = rz.baseUrl || 'https://rezenonance.onrender.com';
  const gd = c.gdstudio || {};
  if ($('cfgGdEnabled')) $('cfgGdEnabled').checked = gd.enabled !== false;
  if ($('cfgGdBaseUrl')) $('cfgGdBaseUrl').value = gd.baseUrl || 'https://music-api.gdstudio.xyz';
  if ($('cfgGdSources')) $('cfgGdSources').value = (gd.sources || []).join(',');
  // 洛雪音源
  if ($('cfgLxEnabled')) {
    const lx = c.lxSource || {};
    $('cfgLxEnabled').checked = lx.enabled !== false;
    if ($('cfgLxSelectBest')) $('cfgLxSelectBest').checked = lx.selectBest !== false;
  }
  // 试听 / AMLL Player
  const pvCfg = c.preview || {};
  if ($('cfgPreviewEnabled')) $('cfgPreviewEnabled').checked = pvCfg.enabled !== false;
  if ($('cfgPreviewQuality')) $('cfgPreviewQuality').value = pvCfg.quality || 'exhigh';
  if ($('cfgLyricSource')) $('cfgLyricSource').value = pvCfg.lyricSource === 'netease-first' ? 'netease-first' : 'ttml-first';
  const amllCfg = pvCfg.amll || {};
  if ($('cfgAmllEnabled')) $('cfgAmllEnabled').checked = !!amllCfg.enabled;
  if ($('cfgAmllUrl')) $('cfgAmllUrl').value = amllCfg.url || 'ws://127.0.0.1:11444';
  if ($('cfgAmllPort')) $('cfgAmllPort').value = Math.max(0, Math.min(65535, Number(amllCfg.port) || 0));
  // 一起听（默认关闭；开启后才能建房 / 加入；间隔越界由服务端再夹一次）
  const ltCfg = c.listenTogether || {};
  if ($('cfgLtEnabled')) {
    $('cfgLtEnabled').checked = ltCfg.enabled === true;
    if ($('cfgLtAutoReport')) $('cfgLtAutoReport').checked = ltCfg.autoReport !== false;
    if ($('cfgLtCompensate')) $('cfgLtCompensate').checked = ltCfg.compensateProgress !== false;
    if ($('cfgLtPersist')) $('cfgLtPersist').checked = ltCfg.persistRoom !== false;
    if ($('cfgLtIm')) $('cfgLtIm').checked = ltCfg.im !== false;
    if ($('cfgLtMulti')) $('cfgLtMulti').checked = ltCfg.multi !== false;
    if ($('cfgLtPollMs')) $('cfgLtPollMs').value = Number.isFinite(Number(ltCfg.pollMs)) ? Number(ltCfg.pollMs) : 2000;
    if ($('cfgLtHeartbeatMs')) $('cfgLtHeartbeatMs').value = Number.isFinite(Number(ltCfg.heartbeatMs)) ? Number(ltCfg.heartbeatMs) : 20000;
    if ($('cfgLtProgressMs')) $('cfgLtProgressMs').value = (ltCfg.progressMs !== undefined && ltCfg.progressMs !== null && Number.isFinite(Number(ltCfg.progressMs))) ? Number(ltCfg.progressMs) : 15000;
  }
  // 动态封面（凭证只回显「已设置」状态，服务端不回传明文）
  const dyn = c.dynamicCover || {};
  if ($('cfgDynCover')) {
    $('cfgDynCover').checked = !!dyn.enabled;
    if ($('cfgDynAlbum')) $('cfgDynAlbum').checked = dyn.autoAlbum !== false;
    if ($('cfgDynProvider')) $('cfgDynProvider').value = dyn.provider || 'auto';
    if ($('cfgDynQuality')) $('cfgDynQuality').value = dyn.quality === 'std' ? 'std' : 'high';
    if ($('cfgDynBoth')) $('cfgDynBoth').checked = !!dyn.both;
    if ($('cfgDynPrefer')) $('cfgDynPrefer').value = dyn.prefer === 'spotify' ? 'spotify' : 'apple';
    if ($('cfgDynDedupe')) $('cfgDynDedupe').checked = dyn.dedupe !== false;
    if ($('cfgDynPreview')) $('cfgDynPreview').checked = !!dyn.previewFetch;
    if ($('cfgDynProxy')) $('cfgDynProxy').value = dyn.proxy || '';
    if ($('cfgDynSpDc')) { $('cfgDynSpDc').value = ''; $('cfgDynSpDc').placeholder = dyn.hasSpotify ? '已设置（留空不改，输入新值覆盖）' : '留空 = 不抓 Spotify'; }
    if ($('cfgDynApple')) { $('cfgDynApple').value = ''; $('cfgDynApple').placeholder = dyn.hasApple ? '已设置（留空不改，输入新值覆盖）' : 'eyJ…'; }
    if ($('cfgDynHint')) {
      $('cfgDynHint').textContent = dyn.hasSpotify || dyn.hasApple
        ? `凭证：${dyn.hasSpotify ? 'Spotify ✓ ' : ''}${dyn.hasApple ? 'Apple ✓' : ''} · 试听条那张封面有点动的时候点开看大图`
        : '没有凭证也能用：把视频放到音频旁边命名成「歌曲名.cover.mp4」，或在浮层里手动抓。';
    }
  }
  refreshAmllState();
}

async function saveSettings() {
  const saveBtn = $('btnSaveSettings');
  if (saveBtn && saveBtn.disabled) return;   // 连点两次会发两份配置，后一份可能把前一份的改动盖回去
  const restoreSave = () => { if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '保存设置'; } };
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '保存中…'; }
  const sources = $('cfgSources').value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
  const c24cookie = $('cfg24bitCookie') ? $('cfg24bitCookie').value.trim() : '';
  const cfgCookieVal = $('cfgCookie').value.trim();
  const ltPollRaw = Number($('cfgLtPollMs') ? $('cfgLtPollMs').value : 1000);
  const ltHbRaw = Number($('cfgLtHeartbeatMs') ? $('cfgLtHeartbeatMs').value : 20000);
  const ltPollMs = Math.max(1000, Math.min(60000, Math.round(Number.isFinite(ltPollRaw) && ltPollRaw > 0 ? ltPollRaw : 1000)));
  const ltHeartbeatMs = Math.max(5000, Math.min(120000, Math.round(Number.isFinite(ltHbRaw) && ltHbRaw > 0 ? ltHbRaw : 20000)));
  // 进度上报间隔：留空 = 默认 5000；0 = 关闭；其余夹到 5000 ~ 120000（服务端还会再夹一次）
  const ltProgressEl = $('cfgLtProgressMs');
  const ltProgressText = ltProgressEl ? String(ltProgressEl.value).trim() : '';
  const ltProgressRaw = Number(ltProgressText);
  const ltProgressMs = ltProgressText === ''
    ? 5000
    : (Number.isFinite(ltProgressRaw) && ltProgressRaw === 0
      ? 0
      : Math.max(5000, Math.min(120000, Math.round(Number.isFinite(ltProgressRaw) && ltProgressRaw > 0 ? ltProgressRaw : 5000))));
  const cfg = {
    // 留空不改：服务端拿不到明文，旧 cookie 由服务端保留；只有真的输入/粘贴了新值才覆盖
    ...(cfgCookieVal ? { cookie: cfgCookieVal } : {}),
    quality: $('cfgQuality').value,
    appPort: Math.max(0, Math.min(65535, Number($('cfgAppPort') ? $('cfgAppPort').value : 0) || 0)),
    outputBitrate: Math.max(0, Math.min(320, Number($('cfgOutputBitrate').value) || 0)),
    concurrency: Number($('cfgConcurrency').value) || 4,
    downloadDir: $('cfgDir').value.trim() || undefined,
    filenameTemplate: $('cfgTemplate').value.trim() || '{artist} - {title}',
    writeMetadata: $('cfgMeta').checked,
    embedLyrics: $('cfgEmbedLrc').checked,
    exportLrc: $('cfgExportLrc').checked,
    mergeTranslation: $('cfgMergeTrans').checked,
    overwrite: $('cfgOverwrite').checked,
    skipDownloaded: $('cfgSkipDownloaded').checked,
    autoQualityFallback: $('cfgAutoQuality').checked,
    verifyMatch: $('cfgVerify').checked,
    retries: Math.max(0, Math.min(5, Number($('cfgRetries').value) || 0)),
    // 下载后自检（只回显开关；判定逻辑在 tools/song-sync.js）
    songSync: {
      auto: !!($('cfgSyncAuto') && $('cfgSyncAuto').checked),
      apply: !!($('cfgSyncApply') && $('cfgSyncApply').checked),
      offline: !!($('cfgSyncOffline') && $('cfgSyncOffline').checked),
    },
    // 配色方案（点选时已经存过一次，这里再带一遍，保证「保存设置」也会把它写回去）
    ui: { webTheme: webScheme || 'material' },
    // 动态封面：凭证输入框留空 = 保持原值（服务端只收非空覆盖，空串会清掉，所以这里剔除空项）
    dynamicCover: (() => {
      const d = {
        enabled: !!($('cfgDynCover') && $('cfgDynCover').checked),
        autoAlbum: $('cfgDynAlbum') ? $('cfgDynAlbum').checked : true,
        provider: $('cfgDynProvider') ? $('cfgDynProvider').value : 'auto',
        quality: $('cfgDynQuality') ? $('cfgDynQuality').value : 'high',
        both: !!($('cfgDynBoth') && $('cfgDynBoth').checked),
        prefer: $('cfgDynPrefer') ? $('cfgDynPrefer').value : 'apple',
        dedupe: $('cfgDynDedupe') ? $('cfgDynDedupe').checked : true,
        previewFetch: !!($('cfgDynPreview') && $('cfgDynPreview').checked),
        proxy: ($('cfgDynProxy') ? $('cfgDynProxy').value.trim() : ''),
      };
      const spdc = $('cfgDynSpDc') ? $('cfgDynSpDc').value.trim() : '';
      if (spdc) d.spotify = { spDc: spdc };
      const apple = $('cfgDynApple') ? $('cfgDynApple').value.trim() : '';
      if (apple) d.apple = { developerToken: apple };
      return d;
    })(),
    realIP: $('cfgRealIP').value.trim(),
    proxy: { enabled: $('cfgProxyEnabled').checked, url: $('cfgProxyUrl').value.trim() || 'http://127.0.0.1:8080', forSource: $('cfgProxyForSource') ? $('cfgProxyForSource').checked : false, sourceUrl: ($('cfgProxySourceUrl') ? $('cfgProxySourceUrl').value.trim() : '') },
    unm: { enabled: $('cfgUnm').checked, sources, url: ($('cfgUnmUrl').value || '').trim() },
    twentyFourBit: {
      enabled: $('cfg24bitEnabled').checked,
      quality: $('cfg24bitQuality').value,
      timeout: Number($('cfg24bitTimeout').value) || 15000,
      baseUrl: ($('cfg24bitBaseUrl').value || 'https://www.24bit.net').trim(),
      ...(c24cookie && c24cookie !== '已设置' ? { cookie: c24cookie } : {}),
    },
    rezenonance: { enabled: $('cfgRzEnabled').checked, baseUrl: ($('cfgRzBaseUrl').value || 'https://rezenonance.onrender.com').trim(), timeout: 30000 },
    gdstudio: {
      enabled: $('cfgGdEnabled') ? $('cfgGdEnabled').checked : true,
      baseUrl: ($('cfgGdBaseUrl') ? $('cfgGdBaseUrl').value : 'https://music-api.gdstudio.xyz').trim() || 'https://music-api.gdstudio.xyz',
      sources: ($('cfgGdSources') ? $('cfgGdSources').value : 'netease,joox,bilibili').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean),
      timeout: 20000,
    },
    lxSource: {
      enabled: $('cfgLxEnabled') ? $('cfgLxEnabled').checked : true,
      selectBest: $('cfgLxSelectBest') ? $('cfgLxSelectBest').checked : true,
    },
    preview: {
      enabled: $('cfgPreviewEnabled') ? $('cfgPreviewEnabled').checked : true,
      quality: $('cfgPreviewQuality') ? $('cfgPreviewQuality').value : 'exhigh',
      lyricSource: $('cfgLyricSource') ? $('cfgLyricSource').value : 'ttml-first',
    },
    listenTogether: {
      enabled: !!($('cfgLtEnabled') && $('cfgLtEnabled').checked),
      autoReport: $('cfgLtAutoReport') ? $('cfgLtAutoReport').checked : true,
      compensateProgress: $('cfgLtCompensate') ? $('cfgLtCompensate').checked : true,
      persistRoom: $('cfgLtPersist') ? $('cfgLtPersist').checked : true,
      im: $('cfgLtIm') ? $('cfgLtIm').checked : true,
      multi: $('cfgLtMulti') ? $('cfgLtMulti').checked : true,
      pollMs: ltPollMs,
      heartbeatMs: ltHeartbeatMs,
      progressMs: ltProgressMs,
    },
  };
  const r = await api('/api/config', { method: 'POST', body: JSON.stringify(cfg) });
  if (!r.ok) { toast('保存失败：' + (r.error || '服务未响应'), 'err'); restoreSave(); return; }
  // AMLL 地址/开关单独走它的接口：保存后要立即建连或断开
  let amllError = '';
  if ($('cfgAmllEnabled')) {
    const ar = await api('/api/preview/amll', {
      method: 'POST',
      body: JSON.stringify({
        enabled: $('cfgAmllEnabled').checked,
        url: ($('cfgAmllUrl').value || '').trim(),
        port: Math.max(0, Math.min(65535, Number($('cfgAmllPort') ? $('cfgAmllPort').value : 0) || 0)),
      }),
    });
    if (!ar.ok) {
      // 配置确实存下去了，但 AMLL 这半边没生效：不能再弹绿色的「设置已保存」，
      // 否则用户以为连上了，回头发现播放器不同步又找不到原因。
      amllError = ar.error || '未知错误';
      addLog('AMLL 配置保存失败：' + amllError, 'err', 'amll');
    } else refreshAmllState();
  }
  $('settingsModal').style.display = 'none';
  checkLogin();
  ltLoad();   // 一起听开关 / 间隔可能刚改：立即刷新面板状态（关掉总开关会停掉定时器且不再发网络请求）
  restoreSave();
  toast(amllError ? `设置已保存，但 AMLL 没对上：${amllError}` : '设置已保存', amllError ? 'err' : 'ok');
}

// ---------- 扫码登录 ----------
async function openLogin() {
  $('loginModal').style.display = 'flex';
  await refreshQr();
}

state.qrGeneration = 0;
async function refreshQr() {
  // 用代次令牌防止「生成请求在途时连点刷新」产生孤儿定时器与 unikey 竞态
  const myGen = ++state.qrGeneration;
  if (state.qrTimer) { clearInterval(state.qrTimer); state.qrTimer = null; }
  $('qrBox').innerHTML = `<div class="empty"><div class="empty-icon">⏳</div><p>正在生成二维码…</p></div>`;
  $('qrStatus').textContent = '';
  const r = await api('/api/qr/generate', { method: 'POST', body: '{}' });
  if (myGen !== state.qrGeneration) return; // 已有更新的刷新请求，丢弃本次结果
  if (!r.ok) {
    $('qrBox').innerHTML = `<div class="empty"><p>生成失败</p><p class="empty-sub">${esc(r.error)}</p></div>`;
    return;
  }
  // await 之后再清一次，覆盖「两个请求同时通过首个检查」的情形
  if (state.qrTimer) { clearInterval(state.qrTimer); state.qrTimer = null; }
  const unikey = state.qrUnikey = r.unikey;
  $('qrBox').innerHTML = `<img src="${esc(r.qrimg)}" alt="扫码登录二维码" style="max-width:230px;max-height:230px;border-radius:8px">`;
  $('qrStatus').textContent = '请用网易云 App 扫码，并在手机上点「确认登录」';

  // 每 2 秒轮询状态
  let tries = 0;
  state.qrTimer = setInterval(async () => {
    if (myGen !== state.qrGeneration) { clearInterval(state.qrTimer); state.qrTimer = null; return; }
    if (!$('loginModal') || $('loginModal').style.display === 'none' || !unikey) {
      clearInterval(state.qrTimer); state.qrTimer = null; return;
    }
    if (++tries > 150) { clearInterval(state.qrTimer); state.qrTimer = null; $('qrStatus').textContent = '二维码已过期，请点「刷新二维码」'; return; }
    try {
      const chk = await api('/api/qr/check', { method: 'POST', body: JSON.stringify({ unikey }) });
      if (!chk.ok) return;
      if (chk.code === 803 && chk.success) {
        clearInterval(state.qrTimer); state.qrTimer = null;
        const who = chk.account && chk.account.nickname ? `（${esc(chk.account.nickname)}）` : '';
        $('qrBox').innerHTML = `<div class="empty"><div class="empty-icon" style="color:#21a675">✓</div><p>登录成功${who}！</p><p class="empty-sub">cookie 已保存，账号已加入列表</p></div>`;
        $('qrStatus').textContent = '';
        checkLogin();
        checkHealth();
        setTimeout(() => {
          $('loginModal').style.display = 'none';
          openAccounts();
        }, 1200);
      } else if (chk.code === 800) {
        clearInterval(state.qrTimer); state.qrTimer = null;
        $('qrStatus').textContent = '二维码已过期，请点「刷新二维码」';
      } else if (chk.code === 802) {
        $('qrStatus').textContent = '已扫码，请在手机上点「确认登录」…';
      }
    } catch (e) { /* 轮询继续 */ }
  }, 2000);
}

async function checkLogin() {
  const r = await api('/api/login-status');
  const badge = $('loginBadge');
  if (r.ok && r.loggedIn) {
    badge.textContent = `✓ 已登录：${r.nickname}`;
    badge.className = 'badge badge-ok';
    badge.title = `UID ${r.userId}${r.vipType ? ' · VIP' : ''}`;
  } else {
    badge.textContent = r.error ? '未登录（状态查询失败）' : '未登录（变灰歌曲走 UNM）';
    badge.className = 'badge badge-gray';
    badge.title = r.error || '点此扫码登录';
  }
}

// ---------- 主题（日间 / 深色）----------
function applyTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem('theme', t); } catch (e) { /* 隐私模式忽略 */ }
  const b = $('btnTheme');
  if (b) {
    b.textContent = t === 'dark' ? '☀️' : '🌙';
    b.title = t === 'dark' ? '切换到日间模式' : '切换到深色模式';
  }
  // 配色方案是按模式分开的两套令牌：切日间/深色要重新涂一遍（同一套方案，换明暗）
  applyWebScheme(webScheme);
  renderSchemeGrid();   // 色块用的是当前模式的令牌，跟着重画
}

/**
 * 浏览器地址栏 / 移动端状态栏配色。
 * 有配色方案时用它算出来的「卡片底」，没方案时退回内置的紫 / 深灰。
 */
function syncThemeColor() {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  const root = document.documentElement;
  const fallback = root.dataset.theme === 'dark' ? '#141317' : '#5B4BC4';
  if (!root.dataset.scheme) { meta.setAttribute('content', fallback); return; }
  const v = getComputedStyle(root).getPropertyValue('--md-surface-container').trim();
  meta.setAttribute('content', v || fallback);
}

// ---------- 配色方案（WebUI 换肤）----------
// 完整令牌表由 /api/web-themes 算好（生成算法只在 lib/web-themes.js 一处），
// 这里只负责「涂到 <html> 的内联样式上」——内联样式优先级最高，直接压过
// style.css 里 :root（日间）与 html[data-theme=dark]（深色）两套默认值。
// 服务端配置是唯一事实来源；localStorage 只缓存令牌，给 index.html 的开屏脚本用（避免先闪一下默认配色）。
let webScheme = '';            // 当前方案名（'' = 还没同步过）
let webSchemeList = null;      // /api/web-themes 返回的方案表
const WEB_SCHEME_CACHE = 'webSchemeTokens';

function currentMode() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

/** 令牌键集合（所有方案由同一个生成器产出，键完全一致） */
function allTokenKeys() {
  const any = (webSchemeList || []).find((s) => s.tokens && s.tokens.light);
  return any ? Object.keys(any.tokens.light) : [];
}

/**
 * 涂上某个方案的令牌。
 * name 为空或方案不存在 → 清掉内联令牌，回落到 CSS 的默认配色（Material 紫）。
 */
function applyWebScheme(name) {
  const root = document.documentElement;
  // 先全清：换回内置方案时，上一次铺的内联值必须撤掉，否则 CSS 默认值压不过它
  allTokenKeys().forEach((k) => root.style.removeProperty(k));

  const item = (webSchemeList || []).find((s) => s.name === name);
  const tokens = item && item.tokens ? item.tokens[currentMode()] : null;
  if (tokens) for (const k in tokens) root.style.setProperty(k, tokens[k]);
  root.dataset.scheme = item ? item.name : '';

  // 缓存给开屏脚本：整份（含日间/深色两套），这样切到深色再刷新也不会闪。
  // 方案表还没拉到时别动缓存 —— 否则「开局先 applyTheme('')」会把它清掉，
  // 万后面接口失败，下次刷新就白闪一下。内置方案（tokens=null）直接清掉缓存。
  if (webSchemeList) {
    try {
      if (tokens) localStorage.setItem(WEB_SCHEME_CACHE, JSON.stringify({ name: item.name, tokens: item.tokens }));
      else localStorage.removeItem(WEB_SCHEME_CACHE);
    } catch (e) { /* 隐私模式忽略 */ }
  }

  markSchemeSwatches();
  syncThemeColor();
}

function markSchemeSwatches() {
  const host = $('webSchemeGrid');
  if (!host) return;
  host.querySelectorAll('.scheme-swatch').forEach((b) => {
    const on = b.dataset.scheme === webScheme;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

/** 方案色块（用该方案当前模式的令牌取四个点：主色 / 卡片 / 副色 / 成功） */
function schemeDots(s) {
  const t = s.tokens ? s.tokens[currentMode()] : null;
  if (t) return [t['--md-primary'], t['--md-surface-container'], t['--md-tertiary'], t['--md-success']];
  const dark = currentMode() === 'dark';
  return [dark ? '#C5BBFF' : '#5B4BC4', dark ? '#211F26' : '#F1EDF8', dark ? '#FFB1CC' : '#9C4162', dark ? '#6DD58C' : '#1B6E3C'];
}

function renderSchemeGrid() {
  const host = $('webSchemeGrid');
  if (!host || !webSchemeList) return;
  host.innerHTML = webSchemeList.map((s) => `
    <button type="button" class="scheme-swatch" data-scheme="${esc(s.name)}"
            title="${esc(s.note ? `${s.label} · ${s.note}` : s.label)}">
      <span class="scheme-swatch__dots">${schemeDots(s).map((c) => `<i style="background:${esc(c)}"></i>`).join('')}</span>
      <span class="scheme-swatch__label">${esc(s.label)}</span>
      ${s.builtin ? '<span class="scheme-swatch__tag">内置</span>' : ''}
    </button>`).join('');
  markSchemeSwatches();
}

/** 切换方案：立即生效 + 直接存进服务端配置（配色属于显示偏好，不跟「保存设置」绑在一起） */
async function setWebScheme(name) {
  webScheme = name;
  applyWebScheme(name);
  renderSchemeGrid();      // 色块在深/浅模式下取色不同，切换后重画一次
  try {
    const r = await api('/api/config', { method: 'POST', body: JSON.stringify({ ui: { webTheme: name } }) });
    if (!r.ok) throw new Error(r.error || '服务未响应');
  } catch (e) {
    toast('配色已应用，但保存失败：' + (e.message || e), 'err');
  }
}

async function loadWebSchemes() {
  const r = await api('/api/web-themes');
  if (!r.ok || !r.schemes) return;
  webSchemeList = r.schemes;
  // 以服务端配置为准；本地只是缓存
  webScheme = webScheme || r.current || '';
  applyWebScheme(webScheme);
  renderSchemeGrid();
  // 玻璃强度顺路同步（服务端为准）。没这一步的话，清过缓存 / 首次访问会一直停在默认档，
  // 要打开一次设置才生效 —— 之前就是这个毛病。
  if (r.glass) applyGlass(r.glass);
  renderGlassGrid();
}

// ---------- 玻璃强度（四档，纯 CSS 变量驱动；偏好存服务端 ui.glass）----------
// 档位只改 <html data-glass>，面板底色/模糊半径全由 style.css 里的 --glass-* 变量算出来。
// 这样加档位 = 加一条 CSS 规则，不用回来改 JS。
const GLASS_LEVELS = [
  { id: 'solid', label: '实心', a: '96%', note: '关掉毛玻璃，最省性能' },
  { id: 'soft', label: '微透', a: '78%', note: '面板略有透明' },
  { id: 'standard', label: '标准', a: '62%', note: '默认' },
  { id: 'clear', label: '通透', a: '40%', note: '能看清背景图' },
];
let glassLevel = 'standard';
const GLASS_CACHE = 'glassLevel';

function applyGlass(id) {
  const lv = GLASS_LEVELS.find((l) => l.id === id) || GLASS_LEVELS[2];
  glassLevel = lv.id;
  document.documentElement.dataset.glass = lv.id;
  try { localStorage.setItem(GLASS_CACHE, lv.id); } catch (e) { /* 隐私模式忽略 */ }
  markGlassSwatches();
}

function markGlassSwatches() {
  const host = $('glassGrid');
  if (!host) return;
  host.querySelectorAll('.glass-swatch').forEach((b) => {
    const on = b.dataset.glass === glassLevel;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function renderGlassGrid() {
  const host = $('glassGrid');
  if (!host) return;
  host.innerHTML = GLASS_LEVELS.map((l) => `
    <button type="button" class="glass-swatch" data-glass="${esc(l.id)}" title="${esc(l.note)}"
            aria-pressed="false">
      <span class="glass-swatch__bar" style="--a:${esc(l.a)}"></span>
      <span>${esc(l.label)}</span>
    </button>`).join('');
  markGlassSwatches();
}

/** 切换档位：立即生效 + 写服务端（显示偏好，不跟「保存设置」绑在一起） */
async function setGlass(id) {
  applyGlass(id);
  try {
    const r = await api('/api/config', { method: 'POST', body: JSON.stringify({ ui: { glass: id } }) });
    if (!r.ok) throw new Error(r.error || '服务未响应');
  } catch (e) {
    toast('玻璃强度已应用，但保存失败：' + (e.message || e), 'err');
  }
}

function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem('theme'); } catch (e) { /* ignore */ }
  // 首次访问跟随系统设置
  if (!saved) saved = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  applyTheme(saved);
}

function toggleTheme() {
  const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  applyTheme(cur === 'dark' ? 'light' : 'dark');
}

// ---------- 服务健康状态（顶栏状态灯）----------
async function checkHealth() {
  const dot = $('healthDot');
  if (!dot) return;
  try {
    const r = await api('/api/health');
    if (!r.ok) throw new Error('服务异常');
    const parts = [];
    const u = r.unm || {};
    if (u.online) {
      parts.push(`UNM 已连接 ${u.url || ''}${u.latency ? `（${u.latency}ms）` : ''}`);
    } else {
      parts.push(`UNM 未连接（${u.hint || '变灰歌曲需要它'}）`);
    }
    parts.push(r.proxy.enabled ? (r.proxy.online ? '请求走代理' : '代理不可用，已自动直连') : '未启用代理');
    parts.push(r.ffmpeg.ok ? `ffmpeg 就绪 ${r.ffmpeg.version || ''}`.trim() : 'ffmpeg 未找到，元信息会缺失');
    if (r.running) parts.push(`${r.running} 个任务下载中`);
    parts.push('点击查看 UNM 检测详情');
    setDot(dot, !r.ffmpeg.ok ? 'bad' : (u.online ? 'ok' : 'warn'), parts.join(' · '));
  } catch (e) {
    setDot(dot, 'bad', '服务连接失败，请检查下载器是否在运行');
  }
}
function setDot(dot, level, title) {
  dot.className = 'status-dot clickable ' + level;
  dot.title = title;
}

// ---------- 歌词偏移校准 ----------
const LYRIC_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
let lyricState = { rel: '', data: null };

function msToStamp(ms) {
  const v = Math.max(0, Math.round(ms));
  const m = Math.floor(v / 60000);
  const s = Math.floor((v % 60000) / 1000);
  const cs = Math.floor((v % 1000) / 10);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function parseStampMs(line) {
  const m = String(line).match(LYRIC_TAG);
  if (!m) return null;
  const f = m[3];
  const ms = f ? (f.length === 1 ? Number(f) * 100 : f.length === 2 ? Number(f) * 10 : Number(f.slice(0, 3))) : 0;
  return Number(m[1]) * 60000 + Number(m[2]) * 1000 + ms;
}

function lyricShiftSec() {
  const v = Number($('lyricShift').value);
  return Number.isFinite(v) ? v : 0;
}

function renderLyricPanel() {
  const d = lyricState.data;
  if (!d) return;
  const s = d.stats || {};
  const shiftMs = Math.round(lyricShiftSec() * 1000);
  const dur = d.duration || 0;

  const chips = [];
  chips.push(`音频 ${dur ? msToStamp(dur * 1000) : '时长未知'}`);
  chips.push(`歌词 ${s.count || 0} 句`);
  if (s.first) chips.push(`首句 ${msToStamp(s.first.t + shiftMs)}`);
  if (s.last) {
    const lastMs = s.last.t + shiftMs;
    chips.push(`末句 ${msToStamp(lastMs)}`);
    if (dur) {
      const gap = dur * 1000 - lastMs;
      chips.push(gap >= 0 ? `距结尾 ${(gap / 1000).toFixed(1)}s` : `超出结尾 ${(-gap / 1000).toFixed(1)}s`);
    }
  }
  $('lyricInfo').innerHTML = chips.map((c) => `<span class="li-chip">${esc(c)}</span>`).join('');

  if (!d.hasLrc) {
    $('lyricPreview').textContent = '这首歌还没有歌词文件，点下面「重新拉取歌词」从网易获取。';
    $('lyricHint').textContent = '本地导入的文件没有歌曲 ID，无法重新拉取';
    return;
  }

  const lines = String(d.lrc).split('\n').filter((l) => l.trim());
  const withText = lines.filter((l) => {
    const t = parseStampMs(l);
    return t !== null && l.replace(LYRIC_TAG, '').trim();
  });
  const preview = [];
  // ≤5 行时全部显示，否则取前 3 + 后 2，避免 head/tail 重叠导致同一行打印两次
  const short = withText.length <= 5;
  const head = short ? withText : withText.slice(0, 3);
  const tail = short ? [] : withText.slice(-2);
  for (const l of head) {
    const t = parseStampMs(l) + shiftMs;
    preview.push(`${msToStamp(t)}  ${l.replace(LYRIC_TAG, '').trim()}`);
  }
  if (!short) preview.push('        …');
  for (const l of tail) {
    const t = parseStampMs(l) + shiftMs;
    preview.push(`${msToStamp(t)}  ${l.replace(LYRIC_TAG, '').trim()}`);
  }
  $('lyricPreview').textContent = preview.join('\n');

  const drop = s.dropped || {};
  const notes = [];
  if (shiftMs) notes.push(`当前预览已${shiftMs > 0 ? '延后' : '提前'} ${Math.abs(shiftMs / 1000)} 秒（未写入文件）`);
  if (drop.overflow) notes.push(`已自动丢弃 ${drop.overflow} 条超长时间戳（网易的 99 分钟广告行）`);
  if (drop.credits) notes.push(`已剥离 ${drop.credits} 条作词/版权署名行`);
  $('lyricHint').textContent = notes.join('；') || '正数让歌词延后（歌比词慢时用），负数让歌词提前';
}

async function loadLyricData(rel) {
  $('lyricPreview').textContent = '加载中…';
  const r = await api(`/api/lyric?rel=${encodeURIComponent(rel)}`);
  if (!r.ok) {
    $('lyricPreview').textContent = r.error || '加载失败';
    return;
  }
  lyricState = { rel: r.rel, data: r };
  $('lyricTitle').textContent = `🎤 ${r.song.name || '歌词校准'}`;
  $('btnLyricRefetch').disabled = !r.canRefetch;
  renderLyricPanel();
}

function openLyric(rel) {
  if (!rel) { alert('这条记录没有音频文件路径'); return; }
  lyricState = { rel, data: null };
  $('lyricShift').value = 0;
  $('lyricModal').style.display = 'flex';
  loadLyricData(rel);
}

async function applyLyricShift() {
  const deltaMs = Math.round(lyricShiftSec() * 1000);
  if (!deltaMs) { alert('偏移为 0，无需应用'); return; }
  const btn = $('btnLyricApply');
  btn.disabled = true;
  const r = await api('/api/lyric/apply', { method: 'POST', body: JSON.stringify({ rel: lyricState.rel, deltaMs }) });
  btn.disabled = false;
  if (!r.ok) { alert('应用失败: ' + r.error); return; }
  $('lyricShift').value = 0;
  await loadLyricData(lyricState.rel);
  if (r.embedded === false) alert('已更新 .lrc 文件；音频内嵌歌词未能写入（可能被播放器占用），播放器请优先读取同名 .lrc');
}

async function refetchLyric() {
  const btn = $('btnLyricRefetch');
  btn.disabled = true;
  const r = await api('/api/lyric/refetch', {
    method: 'POST',
    body: JSON.stringify({ rel: lyricState.rel, offsetMs: Math.round(lyricShiftSec() * 1000) }),
  });
  btn.disabled = false;
  if (!r.ok) { alert('重新拉取失败: ' + r.error); return; }
  $('lyricShift').value = 0;
  await loadLyricData(lyricState.rel);
}

// ---------- UNM 连接检测 ----------
function unmRow(level, name, tag, detail) {
  const icon = level === 'ok' ? '✓' : level === 'warn' ? '!' : '✕';
  return `<div class="unm-row ${level}">
    <span class="u-icon">${icon}</span>
    <div class="u-main">
      <div class="u-name">${esc(name)}</div>
      ${detail ? `<div class="u-detail">${esc(detail)}</div>` : ''}
    </div>
    <span class="u-tag">${esc(tag)}</span>
  </div>`;
}

function renderUnmReport(d) {
  const bad = !d.online;
  const warn = d.online && d.match && !d.match.ok;
  const level = bad ? 'bad' : (warn ? 'warn' : 'ok');
  const rows = [`<div class="unm-verdict ${level}"><span class="v-dot"></span><span>${esc(d.hint || '')}</span></div>`];

  const m = d.module || {};
  rows.push(unmRow(
    m.ok ? 'ok' : 'bad',
    'UNM 模块',
    m.ok ? '已加载' : '未加载',
    m.ok
      ? `${m.version ? 'v' + m.version + ' · ' : ''}${m.count} 个内置音源：${(m.sources || []).join(' / ')}`
      : (m.error || '未安装')
  ));

  const t = d.tcp || {};
  rows.push(unmRow(
    t.ok ? 'ok' : 'bad',
    '端口连通',
    t.ok ? `${t.ms} ms` : '不通',
    `${d.target.host}:${d.target.port}${t.error ? ' · ' + t.error : ''}`
  ));

  const h = d.http || {};
  rows.push(unmRow(
    h.ok ? 'ok' : 'bad',
    'HTTP 响应',
    h.ok ? `HTTP ${h.status}` : '无响应',
    h.ok
      ? `${h.ms} ms${h.server ? ' · ' + h.server : ''}${h.type ? ' · ' + h.type : ''}`
      : (h.error || '没有收到 HTTP 响应，地址可能不是 UNM 服务')
  ));

  if (d.match) {
    const p = d.probeSong;
    rows.push(unmRow(
      d.match.ok ? 'ok' : 'warn',
      '解锁实测',
      d.match.ok ? '成功' : '失败',
      d.match.ok
        ? `${d.match.source} · ${Math.round((d.match.br || 0) / 1000)}kbps · ${d.match.ms}ms`
        : (d.match.error || '') + (p ? `（测试曲：${p.name} - ${p.artist || ''}）` : '')
    ));
  } else {
    rows.push(unmRow('warn', '解锁实测', '未测', '点下方「实测解锁」真跑一次换源（较慢，5~20 秒）'));
  }

  rows.push(unmRow('ok', '检测耗时', `${d.elapsed} ms`, `地址来源：${d.target.from === 'unm.url' ? '设置里的 UNM 地址' : d.target.from === 'request' ? '本次输入' : '系统代理地址'}`));
  $('unmRows').innerHTML = rows.join('');
}

async function runUnmCheck(probe) {
  const rows = $('unmRows');
  const url = ($('unmUrlInput').value || '').trim();
  rows.innerHTML = `<div class="empty"><div class="empty-icon">⏳</div><p>${probe ? '正在实测解锁，可能要 5~20 秒…' : '正在检测…'}</p></div>`;
  const btn = $('btnUnmProbe');
  btn.disabled = true;
  const body = { probe: !!probe };
  if (url) body.url = url;
  // 实测优先用当前列表第一首，贴近真实使用
  if (probe && state.songs && state.songs.length) body.song = state.songs[0];
  let r;
  try {
    r = await api('/api/unm/check', { method: 'POST', body: JSON.stringify(body) });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  btn.disabled = false;
  if (!r.ok) {
    rows.innerHTML = `<div class="unm-verdict bad"><span class="v-dot"></span><span>${esc(r.error || '检测失败')}</span></div>`;
    return;
  }
  renderUnmReport(r);
  // 同步顶栏与对话框标题的状态灯
  const level = r.online ? 'ok' : 'warn';
  setDot($('healthDot'), level, r.hint || '');
  const headDot = $('unmHeadDot');
  if (headDot) setDot(headDot, level, r.hint || '');
}

async function openUnm(prefillUrl) {
  $('unmModal').style.display = 'flex';
  if (prefillUrl !== undefined && prefillUrl !== null && prefillUrl !== '') {
    $('unmUrlInput').value = prefillUrl;
  } else if (!$('unmUrlInput').value) {
    const r = await api('/api/config');
    const c = (r.ok && r.config) || {};
    // 跟配置走：自定义地址优先，否则用当前系统代理地址
    $('unmUrlInput').value = (c.unm && c.unm.url) || (c.proxy && c.proxy.url) || '';
  }
  runUnmCheck(false);
}

// ---------- 汽水音乐扫码登录 ----------
state.qsQrGeneration = 0;
state.qsQrTimer = null;

function closeQishuiLogin() {
  $('qishuiLoginModal').style.display = 'none';
  if (state.qsQrTimer) { clearInterval(state.qsQrTimer); state.qsQrTimer = null; }
}

async function openQishuiLogin() {
  $('qishuiLoginModal').style.display = 'flex';
  await refreshQishuiQr();
}

async function refreshQishuiQr() {
  const myGen = ++state.qsQrGeneration;
  if (state.qsQrTimer) { clearInterval(state.qsQrTimer); state.qsQrTimer = null; }
  $('qsQrBox').innerHTML = `<div class="empty"><div class="empty-icon">⏳</div><p>正在生成二维码…</p></div>`;
  $('qsQrStatus').textContent = '';
  let r;
  try {
    r = await api('/api/qishui/qr/generate', { method: 'POST', body: '{}' }, 20000);
  } catch (e) {
    r = { ok: false, error: (e && e.message) || String(e) };
  }
  if (myGen !== state.qsQrGeneration) return; // 已有更新的刷新请求，丢弃本次结果
  if (!r.ok) {
    $('qsQrBox').innerHTML = `<div class="empty"><p>生成失败</p><p class="empty-sub">${esc(r.error || '未知错误')}</p></div>`;
    return;
  }
  if (state.qsQrTimer) { clearInterval(state.qsQrTimer); state.qsQrTimer = null; }
  const token = r.token;
  $('qsQrBox').innerHTML = `<img src="${esc(r.qrcode)}" alt="汽水音乐登录二维码" style="max-width:230px;max-height:230px;border-radius:8px">`;
  $('qsQrStatus').textContent = `${r.copywriting || '请使用已登录的抖音 App 扫码验证'}（需在手机上点确认登录）`;

  let tries = 0;
  state.qsQrTimer = setInterval(async () => {
    if (myGen !== state.qsQrGeneration) { clearInterval(state.qsQrTimer); state.qsQrTimer = null; return; }
    if ($('qishuiLoginModal').style.display === 'none' || !token) {
      clearInterval(state.qsQrTimer); state.qsQrTimer = null; return;
    }
    if (++tries > 150) {
      clearInterval(state.qsQrTimer); state.qsQrTimer = null;
      $('qsQrStatus').textContent = '二维码已过期，请点「刷新二维码」'; return;
    }
    try {
      const chk = await api('/api/qishui/qr/check', { method: 'POST', body: JSON.stringify({ token }) });
      if (!chk.ok) {
        if (chk.error) $('qsQrStatus').textContent = chk.error;
        return;
      }
      const st = String(chk.status || '');
      if (st === 'confirmed') {
        clearInterval(state.qsQrTimer); state.qsQrTimer = null;
        if (!chk.profile) {
          $('qsQrStatus').textContent = chk.error || '登录成功但账号信息拉取失败，请刷新状态';
          return;
        }
        const who = chk.profile.nickname ? `（${esc(chk.profile.nickname)}）` : '';
        $('qsQrBox').innerHTML = `<div class="empty"><div class="empty-icon" style="color:#21a675">✓</div><p>登录成功${who}！</p><p class="empty-sub">登录态已保存到 data/qishui.json</p></div>`;
        $('qsQrStatus').textContent = '';
        addLog(`汽水音乐登录成功${chk.profile.nickname ? `：${chk.profile.nickname}` : ''}`, 'ok', 'qishui');
        checkQishuiLogin();
        setTimeout(() => { closeQishuiLogin(); }, 1200);
      } else if (st === 'scanned') {
        $('qsQrStatus').textContent = '已扫码，请在手机上点「确认登录」…';
      } else if (st === 'expired') {
        clearInterval(state.qsQrTimer); state.qsQrTimer = null;
        $('qsQrStatus').textContent = '二维码已过期，请点「刷新二维码」';
      }
    } catch (e) { /* 轮询继续 */ }
  }, 2000);
}

async function checkQishuiLogin() {
  const meta = $('qishuiAcctMeta');
  if (!meta) return;
  const badge = $('qishuiAcctBadge');
  const loginBtn = $('btnQishuiLogin');
  const logoutBtn = $('btnQishuiLogout');
  let r;
  try {
    r = await api('/api/qishui/login-status', {}, 10000);
  } catch (e) {
    r = { ok: false, error: (e && e.message) || String(e) };
  }
  if (r.ok && r.loggedIn) {
    meta.textContent = `已登录：${r.nickname || '汽水用户'}${r.douyinId ? ` · 抖音号 ${r.douyinId}` : ''}${r.isVip ? ' · VIP' : ''}`;
    if (badge) badge.textContent = '已登录';
    if (loginBtn) loginBtn.style.display = 'none';
    if (logoutBtn) logoutBtn.style.display = '';
  } else {
    meta.textContent = r.error ? `未登录（${r.error}）` : '未登录 · 会员曲未登录仅给试听片段时会报错，不会换源';
    if (badge) badge.textContent = '未登录';
    if (loginBtn) loginBtn.style.display = '';
    if (logoutBtn) logoutBtn.style.display = 'none';
  }
}

async function logoutQishui() {
  if (!confirm('退出汽水音乐登录？本机保存的 sessionid 会被清除，下载不受影响。')) return;
  const r = await api('/api/qishui/logout', { method: 'POST', body: '{}' });
  if (!r.ok) { alert('退出失败: ' + (r.error || '未知错误')); return; }
  addLog('已退出汽水音乐登录', 'info', 'qishui');
  checkQishuiLogin();
}

// ---------- 账号管理（多账号切换）----------
async function openAccounts() {
  $('accountModal').style.display = 'flex';
  await renderAccounts();
  checkQishuiLogin();
}

async function renderAccounts() {
  const el = $('accountList');
  el.innerHTML = '<div class="hint">加载中…</div>';
  const r = await api('/api/accounts');
  if (!r.ok) { el.innerHTML = `<div class="hint">${esc(r.error || '加载失败')}</div>`; return; }
  if (!r.accounts.length) {
    el.innerHTML = `<div class="empty" style="padding:26px 10px"><div class="empty-icon">👤</div><p>还没有登录账号</p><p class="empty-sub">点右下角「扫码登录新账号」添加</p></div>`;
    return;
  }
  el.innerHTML = r.accounts.map((a) => `
    <div class="acct-item ${a.active ? 'active' : ''}" data-id="${esc(a.userId)}">
      <div class="acct-avatar">${esc((a.nickname || '?').slice(0, 1))}</div>
      <div class="acct-info">
        <div class="acct-name">${esc(a.nickname)}${a.vipType ? ' <span class="acct-vip">VIP</span>' : ''}</div>
        <div class="acct-meta">UID ${esc(a.userId)}${a.active ? ' · 当前使用' : ''}</div>
      </div>
      <div class="acct-ops">
        ${a.active ? '' : '<button class="btn btn-mini" data-act="switch">切换</button>'}
        <button class="btn btn-mini danger" data-act="remove">删除</button>
      </div>
    </div>`).join('');

  el.querySelectorAll('.acct-item').forEach((row) => {
    const id = row.dataset.id;
    row.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.act;
        if (act === 'switch') {
          const old = btn.textContent;
          btn.disabled = true; btn.textContent = '切换中…';
          const r2 = await api('/api/accounts/switch', { method: 'POST', body: JSON.stringify({ userId: id }) });
          btn.disabled = false; btn.textContent = old;
          if (!r2.ok) { alert('切换失败: ' + r2.error); return; }
          await afterAccountChange(`已切换到：${r2.nickname}`);
        } else if (act === 'remove') {
          if (!confirm('删除这个账号？本机保存的 cookie 会一起删除。')) return;
          const r3 = await api(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
          if (!r3.ok) { alert('删除失败: ' + r3.error); return; }
          await afterAccountChange('账号已删除');
        }
      });
    });
  });
}

async function afterAccountChange(msg) {
  await checkLogin();
  await checkHealth();
  if ($('accountModal').style.display === 'flex') await renderAccounts();
  if (msg) addLog(msg, 'info');
}

async function logoutAccount() {
  if (!confirm('退出当前账号？下载记录和已下载文件不受影响。')) return;
  const r = await api('/api/accounts/logout', { method: 'POST', body: '{}' });
  if (!r.ok) { alert('退出失败: ' + r.error); return; }
  await afterAccountChange('已退出登录');
}

// ---------- 音乐库（已下载记录）----------
let libCache = [];
let lyricsBatchPoll = null;
let lyricsBatchRunningId = '';

function stopLyricsBatchPoll() {
  if (lyricsBatchPoll) { clearInterval(lyricsBatchPoll); lyricsBatchPoll = null; }
}

function renderLyricsBatch(job) {
  const st = $('libLyricsStatus');
  if (!st) return;
  const cancelBtn = $('btnLyricsBatchCancel');
  const startBtn = $('btnLyricsBatch');
  if (!job) {
    st.textContent = '批量补词：空闲';
    if (cancelBtn) cancelBtn.style.display = 'none';
    if (startBtn) startBtn.disabled = false;
    return;
  }
  if (job.status === 'running') {
    st.textContent = `补词中 ${job.done}/${job.total} · 成功 ${job.ok} · 失败 ${job.failed}${job.current ? ` · 当前：${job.current}` : ''}`;
    if (cancelBtn) cancelBtn.style.display = '';
    if (startBtn) startBtn.disabled = true;
    return;
  }
  const label = job.status === 'cancelled' ? '已取消' : (job.status === 'failed' ? '出错' : '已完成');
  st.textContent = `批量补词${label}：共 ${job.total} 首 · 成功 ${job.ok} · 失败 ${job.failed}${job.dryRun ? '（试运行，未写文件）' : ''}`;
  if (cancelBtn) cancelBtn.style.display = 'none';
  if (startBtn) startBtn.disabled = false;
}

async function refreshLyricsBatch() {
  const r = await api('/api/lyric/batch');
  if (!r || !r.ok) return;
  const jobs = (r.jobs || []).slice().sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  const running = jobs.find((j) => j.status === 'running');
  lyricsBatchRunningId = running ? running.id : '';
  renderLyricsBatch(running || jobs[0] || null);
  if (!running) { stopLyricsBatchPoll(); return; }
  if (lyricsBatchPoll) return;
  const jobId = running.id;
  lyricsBatchPoll = setInterval(async () => {
    if ($('libraryModal').style.display === 'none') { stopLyricsBatchPoll(); return; }
    const rr = await api(`/api/lyric/batch/${encodeURIComponent(jobId)}`);
    if (!rr || !rr.ok) { stopLyricsBatchPoll(); return; }
    renderLyricsBatch(rr.job);
    if (rr.job.status !== 'running') {
      stopLyricsBatchPoll();
      lyricsBatchRunningId = '';
      addLog(`批量补词${rr.job.status === 'cancelled' ? '已取消' : '已完成'}：成功 ${rr.job.ok} 首，失败 ${rr.job.failed} 首`, rr.job.failed ? 'err' : 'info', 'lyrics');
      loadLibrary();
    }
  }, 1000);
}

async function openLibrary() {
  $('libraryModal').style.display = 'flex';
  await loadLibrary();
  refreshLyricsBatch();
}

async function loadLibrary() {
  const r = await api('/api/history');
  const el = $('libList');
  if (!r.ok) { el.innerHTML = `<div class="hint">${esc(r.error || '加载失败')}</div>`; return; }
  libCache = r.items || [];
  const miss = Number(r.missing) || 0;
  // 库里记录数 ≠ 可见条数时要说清楚原因，不然看起来像「下载记录莫名少了一大半」
  const missHint = miss
    ? ` · 另有 ${miss} 条记录的文件不在该目录（被移动或删除？可在设置里把下载目录改回原位置）`
    : '';
  $('libStats').textContent = libCache.length
    ? `共 ${libCache.length} 首 · ${fmtSize(r.stats.size)} · ${r.stats.artists} 位歌手 · 目录：${r.downloadDir}${missHint}`
    : (miss
      ? `目录 ${r.downloadDir} 下没有可显示的文件；另有 ${miss} 条记录指向别处（多半是下载目录被改过）`
      : '');
  renderLibrary($('libSearch').value.trim());
}

function renderLibrary(q) {
  const el = $('libList');
  const kw = String(q || '').toLowerCase();
  const items = libCache.filter((it) => !kw || `${it.name} ${it.artist} ${it.album}`.toLowerCase().includes(kw));
  if (!items.length) {
    el.innerHTML = `<div class="hint">${libCache.length ? '没有匹配的记录' : '还没有下载记录，先下几首试试'}</div>`;
    return;
  }
  const libRowHtml = (it) => {
    const external = String(it.id).startsWith('file:');
    // 局域网令牌模式：下载链接也必须带 token，否则手机在新标签打开会 401
    const fileHref = it.rel ? apiUrl(`/api/file?name=${encodeURIComponent(it.rel)}`) : '';
    return `
    <div class="lib-item" data-id="${esc(it.id)}">
      <div class="lib-main">
        <div class="lib-name">${esc(it.name)}${it.suspect ? `<span class="tag tag-warn" title="${esc(it.warn || '')}">可疑</span>` : ''}</div>
        <div class="lib-meta">${esc(it.artist || '未知歌手')}${it.album ? ' · ' + esc(it.album) : ''} · ${fmtSize(it.size)} · ${esc(it.quality || it.source || '')}</div>
      </div>
      <div class="lib-ops">
        <button class="icon-btn" data-act="play" title="试听（本机后端出声）">▶</button>
        ${fileHref ? `<a class="icon-btn" href="${esc(fileHref)}" download title="保存到手机">⬇</a>` : ''}
        <button class="icon-btn" data-act="lrc" title="歌词校准（时间戳对不上）">🎤</button>
        ${external ? '' : '<button class="icon-btn" data-act="re" title="重新下载">↻</button>'}
        <button class="icon-btn danger" data-act="del" title="删除本地文件">🗑</button>
      </div>
    </div>`;
  };
  if (window.KeyedList && window.KeyedList.patch) {
    window.KeyedList.patch(el, items, { key: (it) => String(it.id), render: libRowHtml });
  } else {
    el.innerHTML = items.map(libRowHtml).join('');
  }

  el.querySelectorAll('.lib-item').forEach((row) => {
    const id = row.dataset.id;
    const item = libCache.find((x) => String(x.id) === String(id));
    row.querySelectorAll('button').forEach((btn) => {
      // onclick 赋值而不是 addEventListener：keyed 复用节点时不会叠加多个处理器
      btn.onclick = async () => {
        if (btn.dataset.act === 'play') {
          // 已下载：后端直接播本地文件（外部导入的 file: 记录同样能播，store 里能查到）
          pvToggle({
            id: item ? item.id : id,
            name: item ? item.name : id,
            artistText: (item && item.artist) || '',
            albumName: (item && item.album) || '',
            duration: (item && item.duration) || 0,
            cover: '',
          }, btn);
          return;
        }
        if (btn.dataset.act === 're') {
          btn.disabled = true;
          const r = await api('/api/history/redownload', { method: 'POST', body: JSON.stringify({ ids: [id] }) });
          btn.disabled = false;
          if (!r.ok) { alert('重下失败: ' + r.error); return; }
          resetTaskState();
          addLog(`重新下载：${item ? item.name : id}`, 'info');
        } else if (btn.dataset.act === 'lrc') {
          openLyric(item ? item.rel : '');
        } else if (btn.dataset.act === 'del') {
          if (!confirm(`删除《${item ? item.name : id}》的本地文件？此操作不可恢复。`)) return;
          const r = await api(`/api/history/${encodeURIComponent(id)}`, { method: 'DELETE' });
          if (!r.ok) { alert('删除失败: ' + r.error); return; }
          await loadLibrary();
          loadFiles();
        }
      };
    });
  });
}

// ---------- 错误日志（下载失败的歌）----------
let errCache = [];
async function openErrors() {
  $('errorsModal').style.display = 'flex';
  await loadErrors();
  // 首次打开时异步填充「重下音源」下拉框
  api('/api/sources').then((r) => {
    const sel = $('errSource');
    fillSourceOptions(sel, (r && r.sources) || []);
    rememberSourceSelect(sel, 'errRetry');
  }).catch(() => {});
}

async function loadErrors() {
  const r = await api('/api/errors');
  const el = $('errList');
  if (!r.ok) { el.innerHTML = `<div class="hint">${esc(r.error || '加载失败')}</div>`; return; }
  errCache = r.items || [];
  $('errStats').textContent = errCache.length ? `共 ${errCache.length} 条失败记录（历史保留，重下成功后自动移除）` : '';
  $('errToolbar').style.display = errCache.length ? '' : 'none';
  renderErrors($('errSearch').value.trim());
}

function renderErrors(q) {
  const el = $('errList');
  const kw = String(q || '').toLowerCase();
  const items = errCache.filter((it) => !kw || `${it.name} ${it.artist} ${it.error}`.toLowerCase().includes(kw));
  if (!items.length) {
    el.innerHTML = `<div class="hint">${errCache.length ? '没有匹配的记录' : '暂无下载失败的记录，去下载试试吧'}</div>`;
    return;
  }
  el.innerHTML = items.map((it) => `
    <div class="err-item" data-id="${esc(it.id)}">
      <input type="checkbox" class="err-check" data-id="${esc(it.id)}">
      <div class="err-main">
        <div class="err-name">${esc(it.name)}${it.count > 1 ? `<span class="tag tag-warn">×${it.count}</span>` : ''}</div>
        <div class="err-meta">${esc(it.artist || '未知歌手')}${it.album ? ' · ' + esc(it.album) : ''}${it.source ? ' · 来源 ' + esc(it.source) : ''}</div>
        <div class="err-reason">${esc(it.error || '')}</div>
      </div>
      <div class="err-time">${fmtTime(it.at)}</div>
      <div class="err-ops">
        <button class="icon-btn" data-act="re" title="单独重下（可换源）">↻</button>
        <button class="icon-btn danger" data-act="del" title="删除这条记录">🗑</button>
      </div>
    </div>`).join('');

  el.querySelectorAll('.err-item').forEach((row) => {
    const id = row.dataset.id;
    const cb = row.querySelector('.err-check');
    const btns = row.querySelectorAll('button');
    cb.addEventListener('change', updateErrSel);
    btns.forEach((btn) => {
      btn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const item = errCache.find((x) => String(x.id) === String(id));
        if (btn.dataset.act === 're') {
          btn.disabled = true;
          const src = $('errSource').value || '';
          const r = await api('/api/errors/redownload', { method: 'POST', body: JSON.stringify({ ids: [id], source: src }) });
          btn.disabled = false;
          if (!r.ok) { alert('重下失败: ' + r.error); return; }
          resetTaskState();
          addLog(`重新下载（换源）：${item ? item.name : id}`, 'info');
          await loadErrors();
        } else if (btn.dataset.act === 'del') {
          if (!confirm(`删除《${item ? item.name : id}》这条错误记录？`)) return;
          await api(`/api/errors/${encodeURIComponent(id)}`, { method: 'DELETE' });
          await loadErrors();
        }
      });
    });
  });
  updateErrSel();
}

function errSelectedIds() {
  return Array.from(document.querySelectorAll('#errList .err-check:checked')).map((cb) => cb.dataset.id);
}

function updateErrSel() {
  const n = errSelectedIds().length;
  $('errSelCount').textContent = `已选 ${n} 首`;
  $('btnErrRedownload').disabled = n === 0;
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---------- 我的音乐（歌单 / 喜欢 / 日推）----------
async function openMy() {
  const st = await api('/api/login-status');
  if (!st.ok || !st.loggedIn) {
    alert(st.error ? `登录状态异常：${st.error}` : '请先登录账号');
    openAccounts();
    return;
  }
  $('myTitle').textContent = `🎵 ${st.nickname} 的音乐`;
  $('myModal').style.display = 'flex';
  loadMyPlaylists();
}

async function loadMyPlaylists() {
  const box = $('myPlaylists');
  box.innerHTML = '<div class="hint">加载中…</div>';
  const r = await api('/api/me');
  if (!r.ok) { box.innerHTML = `<div class="hint">${esc(r.error || '加载失败')}</div>`; return; }
  const list = r.playlists || [];
  if (!list.length) { box.innerHTML = '<div class="hint">这个账号还没有歌单</div>'; return; }
  box.innerHTML = list.map((p) => `
    <div class="my-pl-item" data-id="${esc(p.id)}">
      <img src="${esc(p.cover || '')}" alt="" onerror="this.style.visibility='hidden'">
      <div style="flex:1;min-width:0">
        <div class="pl-name">${esc(p.name)}</div>
        <div class="pl-meta">${esc(p.creator || '')} · ${p.trackCount} 首${p.subscribed ? ' · 收藏' : ''}</div>
      </div>
      <span class="hint">打开 →</span>
    </div>`).join('');
  box.querySelectorAll('.my-pl-item').forEach((el) => {
    el.addEventListener('click', async () => {
      $('myModal').style.display = 'none';
      await loadPlaylist(el.dataset.id);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });
}

async function loadQuick(kind) {
  $('myModal').style.display = 'none';
  // 与其它内容加载函数一致：清理歌手上下文并重置面包屑
  state.artist = null;
  setNav([{ label: kind === 'liked' ? '我喜欢的音乐' : '每日推荐' }]);
  $('resultList').innerHTML = `<div class="empty"><p>正在加载${kind === 'liked' ? '我喜欢的音乐' : '每日推荐'}…</p></div>`;
  const r = await api(kind === 'liked' ? '/api/me/liked' : '/api/me/daily');
  if (!r.ok) {
    renderListError(kind === 'liked' ? '读取「我喜欢的音乐」失败' : '读取「每日推荐」失败', r.error, () => loadQuick(kind));
    return;
  }
  const songs = r.data.songs || [];
  state.downloadContext = { kind: 'single', folder: '' };
  renderSongs(songs, kind === 'liked' ? '❤️ 我喜欢的音乐' : '🌤️ 每日推荐',
    `共 ${songs.length} 首${kind === 'liked' && r.data.total > songs.length ? `（账号里共 ${r.data.total} 首）` : ''} · 勾选后下载`);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ---------- 私人FM推送（入列即播 + 队列自动续推）----------
async function fmQuick() {
  $('myModal').style.display = 'none';
  // 已开着 → 再点一次 = 关闭续推（队列里已有的歌不动）
  let st = null;
  try { st = await api('/api/fm/status'); } catch (e) { /* 状态拿不到就当关着 */ }
  if (st && st.ok && st.data && st.data.enabled) {
    if (confirm('私人FM自动续推已开启，要关闭吗？\n（队列里已有的歌不受影响）')) {
      const r = await api('/api/fm/stop', { method: 'POST' });
      addLog(r && r.ok ? '私人FM自动续推已关闭' : `关闭失败：${(r && r.error) || ''}`, 'info');
    }
    return;
  }
  const r = await api('/api/fm/start', { method: 'POST', body: JSON.stringify({ play: true }) }, 20000);
  if (!r.ok) { alert(`私人FM开台失败：${r.error || '未知错误'}`); return; }
  const d = r.data || {};
  const songs = d.songs || [];
  state.downloadContext = { kind: 'single', folder: '' };
  renderSongs(songs, '📻 私人FM',
    `已推 ${d.added || songs.length} 首入列并开始播放（后端出声）· 队列剩 2 首以内自动续推 · 再点一次可关闭 · 勾选后下载`);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ---------- 事件绑定 ----------
// ---------- NCM 解密 ----------
const ncmState = { files: [], selected: new Set() };

function openNcm() {
  $('ncmModal').style.display = 'flex';
  // 输出目录默认跟随当前下载目录
  if (!$('ncmOutDir').value) {
    api('/api/config').then((c) => { if (c && c.ok && c.config) $('ncmOutDir').value = c.config.downloadDir || ''; }).catch(() => {});
  }
}

function ncmLog(text, kind = 'ok') {
  const box = $('ncmLog');
  const el = document.createElement('div');
  el.className = 'ncm-log-item ' + (kind === 'err' ? 'err' : 'ok');
  el.textContent = text;
  box.appendChild(el);
  box.scrollTop = box.scrollHeight;
}

async function scanNcm() {
  const dir = $('ncmDir').value.trim();
  if (!dir) { alert('请填写 NCM 文件所在目录'); return; }
  const list = $('ncmList');
  list.innerHTML = '<div class="hint">扫描中…</div>';
  const r = await api('/api/ncm/scan?dir=' + encodeURIComponent(dir));
  if (!r.ok) { list.innerHTML = `<div class="hint">扫描失败：${esc(r.error || '')}</div>`; return; }
  ncmState.files = r.files || [];
  ncmState.selected = new Set(ncmState.files.map((f, i) => i));
  renderNcmList();
}

function renderNcmList() {
  const list = $('ncmList');
  if (!ncmState.files.length) {
    list.innerHTML = '<div class="hint">该目录下没有找到 .ncm 文件</div>';
    $('ncmCount').textContent = '共 0 个';
    return;
  }
  list.innerHTML = ncmState.files.map((f, i) => `
    <label class="ncm-item">
      <input type="checkbox" data-i="${i}" ${ncmState.selected.has(i) ? 'checked' : ''}>
      <span class="ncm-name">${esc(f.name)}</span>
      <span class="ncm-size">${fmtSize(f.size)}</span>
    </label>`).join('');
  list.querySelectorAll('input[type=checkbox]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const i = Number(cb.dataset.i);
      if (cb.checked) ncmState.selected.add(i); else ncmState.selected.delete(i);
      $('ncmCount').textContent = `已选 ${ncmState.selected.size} / ${ncmState.files.length}`;
    });
  });
  $('ncmCount').textContent = `已选 ${ncmState.selected.size} / ${ncmState.files.length}`;
}

async function convertNcm() {
  const idx = Array.from(ncmState.selected);
  if (!idx.length) { alert('请先勾选要解密的文件'); return; }
  const files = idx.map((i) => ncmState.files[i].path);
  const outDir = $('ncmOutDir').value.trim();
  const template = $('ncmTemplate').value.trim() || '{artist} - {title}';
  const overwrite = $('ncmOverwrite').checked;
  $('ncmLog').innerHTML = '';
  ncmLog(`开始解密 ${files.length} 个文件…`);
  const r = await api('/api/ncm/convert', {
    method: 'POST',
    body: JSON.stringify({ files, outDir, template, overwrite }),
  });
  if (!r.ok && !r.results) { ncmLog('解密失败：' + (r.error || ''), 'err'); return; }
  for (const item of (r.results || [])) {
    if (item.ok) ncmLog(`✓ ${item.name} → ${item.file} (${fmtSize(item.size)})`);
    else ncmLog(`✗ ${item.name}：${item.error}`, 'err');
  }
  ncmLog(`完成：成功 ${r.success || 0}，失败 ${r.failed || 0}`);
  if (r.success) loadFiles();
}

async function ncmSelftest() {
  $('ncmLog').innerHTML = '';
  ncmLog('正在自检 NCM 解密算法…');
  const r = await api('/api/ncm/selftest', { method: 'POST', body: JSON.stringify({}) });
  if (r.ok && r.test) {
    ncmLog(`✓ 自检通过：元数据 ${r.test.metaOk ? '正确' : '错误'}，音频流 ${r.test.audioOk ? '正确' : '错误'}，格式识别 ${r.test.ext}`);
  } else {
    ncmLog('✗ 自检失败：' + (r.error || ''), 'err');
  }
}

function bind() {
  $('btnSearch').addEventListener('click', () => {
    const q = $('searchInput').value.trim();
    if (!q) { $('searchInput').focus(); return; }
    doSearch();
  });
  $('searchInput').addEventListener('keydown', (e) => { if (isImeEnter(e)) return; if (e.key === 'Enter') $('btnSearch').click(); });

  // 搜索平台切换
  const switchEl = $('srcSwitch');
  if (switchEl) {
    switchEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.src-btn');
      if (!btn || btn.disabled) return;
      setSource(btn.dataset.src);
    });
  }
  loadPlatforms();

  // 🐞 后端日志面板
  const onEv = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
  onEv('btnOpenDebug', 'click', openDebug);
  onEv('btnCloseDebug', 'click', closeDebug);
  const dbgModalEl = $('debugModal');
  if (dbgModalEl) {
    dbgModalEl.querySelectorAll('[data-close="debugModal"]').forEach((el) => el.addEventListener('click', closeDebug));
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && dbg.open) closeDebug(); });
  onEv('dbgLevel', 'change', (e) => { dbg.level = e.target.value; dbgRenderAll(); });
  onEv('dbgMod', 'change', (e) => { dbg.mod = e.target.value; dbgRenderAll(); });
  onEv('dbgQ', 'input', (e) => { dbg.q = e.target.value.trim(); dbgRenderAll(); });
  onEv('dbgAuto', 'change', (e) => {
    dbg.follow = e.target.checked;
    if (dbg.follow) { const l = $('dbgList'); if (l) l.scrollTop = l.scrollHeight; }
  });
  onEv('btnDbgLevel', 'click', dbgToggleLevel);
  onEv('btnDbgInfo', 'click', dbgShowInfo);
  onEv('btnDbgSample', 'click', dbgSample);
  onEv('btnDbgCopy', 'click', dbgCopy);
  onEv('btnDbgClear', 'click', dbgClear);
  $('btnResolve').addEventListener('click', resolveLink);
  $('linkInput').addEventListener('keydown', (e) => { if (isImeEnter(e)) return; if (e.key === 'Enter') resolveLink(); });

  $('searchTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    state.type = Number(tab.dataset.type);
    if ($('searchInput').value.trim()) doSearch(state.type);
  });

  $('btnSelectAll').addEventListener('click', () => {
    state.songs.forEach((s) => state.selected.add(String(s.id)));
    document.querySelectorAll('.song-check').forEach((cb) => { cb.checked = true; });
    updateSelCount();
  });
  $('btnSelectNone').addEventListener('click', () => {
    state.selected.clear();
    document.querySelectorAll('.song-check').forEach((cb) => { cb.checked = false; });
    updateSelCount();
  });
  $('btnDownload').addEventListener('click', startDownload);

  // ---------- 全局快捷键 ----------
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    const tag = ((t && t.tagName) || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || !!(t && t.isContentEditable);
    const mod = e.ctrlKey || e.metaKey;

    // / 聚焦搜索框（光标已在输入框里时不抢）
    if (e.key === '/' && !typing && !mod) {
      e.preventDefault();
      const input = $('searchInput');
      input.focus();
      input.select();
      return;
    }
    // Ctrl/Cmd + Enter：下载选中
    if (mod && e.key === 'Enter') {
      const btn = $('btnDownload');
      if (btn && btn.offsetParent !== null) { e.preventDefault(); btn.click(); }
      return;
    }
    // Ctrl/Cmd + A：全选当前结果（输入框内保持浏览器默认行为）
    if (mod && (e.key === 'a' || e.key === 'A') && !typing) {
      const btn = $('btnSelectAll');
      if (btn && btn.offsetParent !== null && state.songs.length) { e.preventDefault(); btn.click(); }
      return;
    }
    // 空格：试听播放 / 暂停
    if (e.key === ' ' && !typing && pv.sid) {
      e.preventDefault();
      const btn = $('pbToggle');
      if (btn) btn.click();
      return;
    }
    // Esc：先关最上层弹窗，没有弹窗就清空选择
    if (e.key === 'Escape') {
      const wraps = Array.from(document.querySelectorAll('.md-dialog-wrap'))
        .filter((m) => m.style.display === 'flex');
      if (wraps.length) {
        const btn = wraps[wraps.length - 1].querySelector('.md-dialog__head .md-iconbtn');
        if (btn) { btn.click(); return; }
      }
      if (state.selected.size && $('btnSelectNone')) {
        $('btnSelectNone').click();
        toast('已清空选择');
      }
    }
  });

  $('loginBadge').addEventListener('click', openAccounts);
  $('btnTheme').addEventListener('click', toggleTheme);

  // 顶栏状态灯 → UNM 连接检测
  const dot = $('healthDot');
  dot.addEventListener('click', () => openUnm());
  dot.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openUnm(); }
  });
  $('btnCloseUnm').addEventListener('click', () => { $('unmModal').style.display = 'none'; });
  $('btnUnmRecheck').addEventListener('click', () => runUnmCheck(false));
  $('btnUnmProbe').addEventListener('click', () => runUnmCheck(true));
  $('unmUrlInput').addEventListener('keydown', (e) => { if (isImeEnter(e)) return; if (e.key === 'Enter') runUnmCheck(false); });
  $('btnUnmCheckFromCfg').addEventListener('click', () => {
    const url = ($('cfgUnmUrl').value || '').trim();
    openUnm(url);
  });

  // 歌词校准
  $('btnCloseLyric').addEventListener('click', () => { $('lyricModal').style.display = 'none'; });
  $('lyricShift').addEventListener('input', renderLyricPanel);
  $('btnLyricApply').addEventListener('click', applyLyricShift);
  $('btnLyricRefetch').addEventListener('click', refetchLyric);
  document.querySelectorAll('.lyric-shift [data-shift]').forEach((b) => {
    b.addEventListener('click', () => {
      const delta = Number(b.dataset.shift) / 1000;
      $('lyricShift').value = (Math.round((lyricShiftSec() + delta) * 10) / 10).toFixed(1);
      renderLyricPanel();
    });
  });
  $('btnLogin') && $('btnLogin').addEventListener('click', openLogin);
  $('btnCloseLogin').addEventListener('click', () => { $('loginModal').style.display = 'none'; if (state.qrTimer) { clearInterval(state.qrTimer); state.qrTimer = null; } });
  $('btnRefreshQr').addEventListener('click', refreshQr);

  // 账号管理
  $('btnCloseAccount').addEventListener('click', () => { $('accountModal').style.display = 'none'; });
  $('btnAddAccount').addEventListener('click', () => { $('accountModal').style.display = 'none'; openLogin(); });
  $('btnLogout').addEventListener('click', logoutAccount);
  // 汽水音乐扫码登录
  $('btnQishuiLogin').addEventListener('click', openQishuiLogin);
  $('btnQishuiLogout').addEventListener('click', logoutQishui);
  $('btnCloseQsLogin').addEventListener('click', closeQishuiLogin);
  $('btnQsRefreshQr').addEventListener('click', refreshQishuiQr);

  // 音乐库
  $('btnLibrary').addEventListener('click', openLibrary);
  $('btnCloseLibrary').addEventListener('click', () => { $('libraryModal').style.display = 'none'; stopLyricsBatchPoll(); });
  $('btnLyricsBatch').addEventListener('click', async () => {
    const btn = $('btnLyricsBatch');
    btn.disabled = true;
    const r = await api('/api/lyric/batch', { method: 'POST', body: JSON.stringify({ mode: 'missing' }) });
    if (!r.ok) {
      btn.disabled = false;
      addLog(`补词任务启动失败：${r.error || '未知错误'}`, 'err', 'lyrics');
      return;
    }
    renderLyricsBatch(r.job);
    if (!r.job || !r.job.total) {
      addLog('音乐库里没有缺歌词的曲目', 'info', 'lyrics');
      btn.disabled = false;
      return;
    }
    addLog(`批量补词开始：共 ${r.job.total} 首`, 'info', 'lyrics');
    refreshLyricsBatch();
  });
  $('btnLyricsBatchCancel').addEventListener('click', async () => {
    if (!lyricsBatchRunningId) return;
    await api(`/api/lyric/batch/${encodeURIComponent(lyricsBatchRunningId)}/cancel`, { method: 'POST', body: '{}' });
    refreshLyricsBatch();
  });
  $('btnLibRefresh').addEventListener('click', loadLibrary);
  $('btnLibPack').addEventListener('click', () => packDownload([], '全部音乐.zip', $('btnLibPack')));
  $('libSearch').addEventListener('input', () => renderLibrary($('libSearch').value.trim()));

  // 错误日志
  $('btnErrors').addEventListener('click', openErrors);
  $('btnCloseErrors').addEventListener('click', () => { $('errorsModal').style.display = 'none'; });
  $('btnErrClose2').addEventListener('click', () => { $('errorsModal').style.display = 'none'; });
  $('btnErrRefresh').addEventListener('click', loadErrors);
  $('errSearch').addEventListener('input', () => renderErrors($('errSearch').value.trim()));
  $('btnErrSelectAll').addEventListener('click', () => {
    document.querySelectorAll('#errList .err-check').forEach((cb) => { cb.checked = true; });
    updateErrSel();
  });
  $('btnErrSelectNone').addEventListener('click', () => {
    document.querySelectorAll('#errList .err-check').forEach((cb) => { cb.checked = false; });
    updateErrSel();
  });
  $('btnErrRedownload').addEventListener('click', async () => {
    const ids = errSelectedIds();
    if (!ids.length) return;
    const src = $('errSource').value || '';
    const btn = $('btnErrRedownload');
    btn.disabled = true;
    const r = await api('/api/errors/redownload', { method: 'POST', body: JSON.stringify({ ids, source: src }) });
    btn.disabled = false;
    if (!r.ok) { alert('重下失败: ' + r.error); return; }
    resetTaskState();
    addLog(`重新下载 ${r.total} 首${src ? `（换源：${src}）` : ''}`, 'info');
    await loadErrors();
  });
  $('btnErrClear').addEventListener('click', async () => {
    if (!confirm('清空全部错误日志？此操作不可恢复。')) return;
    const r = await api('/api/errors', { method: 'DELETE' });
    if (r.ok) await loadErrors();
  });

  // 我的音乐
  $('btnMy').addEventListener('click', openMy);
  $('btnCloseMy').addEventListener('click', () => { $('myModal').style.display = 'none'; });
  document.querySelectorAll('.my-quick-item').forEach((b) => {
    b.addEventListener('click', () => { if (b.dataset.quick === 'fm') fmQuick(); else loadQuick(b.dataset.quick); });
  });

  $('btnSettings').addEventListener('click', openSettings);
  $('btnCloseSettings').addEventListener('click', () => $('settingsModal').style.display = 'none');
  $('btnCancelSettings').addEventListener('click', () => $('settingsModal').style.display = 'none');
  $('btnSaveSettings').addEventListener('click', saveSettings);
  // 动态封面凭证：点一下就开本机浏览器，用户只做「登录」这一件事，抓完自动填回来
  if ($('btnDynLoginSpotify')) $('btnDynLoginSpotify').addEventListener('click', () => loginDynCredential('spotify'));
  if ($('btnDynLoginApple')) $('btnDynLoginApple').addEventListener('click', () => loginDynCredential('apple'));
  // 配色方案色块：点一下即生效并保存（网格是动态渲染的，用委托）
  if ($('webSchemeGrid')) $('webSchemeGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('.scheme-swatch');
    if (btn && btn.dataset.scheme) setWebScheme(btn.dataset.scheme);
  });
  // 玻璃强度：同样委托
  if ($('glassGrid')) $('glassGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('.glass-swatch');
    if (btn && btn.dataset.glass) setGlass(btn.dataset.glass);
  });
  // 设置弹窗：分层导航切换
  const settingsNav = document.querySelector('.settings-nav');
  if (settingsNav) settingsNav.addEventListener('click', (e) => {
    const btn = e.target.closest('.settings-nav__item');
    if (!btn) return;
    settingsNav.querySelectorAll('.settings-nav__item').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.settings-section').forEach((sec) => {
      sec.classList.toggle('active', sec.dataset.section === btn.dataset.section);
    });
  });
  $('btnRefreshFiles').addEventListener('click', loadFiles);

  // 洛雪音源管理
  if ($('btnLxRefreshRemote')) $('btnLxRefreshRemote').addEventListener('click', () => refreshLxRemote(true));
  // 手动导入脚本
  if ($('btnLxImport') && $('lxImportFile')) {
    $('btnLxImport').addEventListener('click', () => $('lxImportFile').click());
    $('lxImportFile').addEventListener('change', async (ev) => {
      const files = Array.from(ev.target.files || []);
      ev.target.value = ''; // 清空，允许重复选同一文件
      if (!files.length) return;
      let okCount = 0, failCount = 0;
      for (const f of files) {
        try {
          const content = await f.text();
          const r = await api('/api/lx-sources/import', {
            method: 'POST',
            body: JSON.stringify({ filename: f.name, content }),
          });
          if (r.ok) okCount++;
          else { failCount++; alert(`导入失败：${f.name}\n${r.error}`); }
        } catch (e) { failCount++; alert(`导入失败：${f.name}\n${e.message}`); }
      }
      if (okCount) alert(`成功导入 ${okCount} 个脚本`);
      refreshLxLocal();
    });
  }

  // 打包保存到手机
  $('btnPackAll').addEventListener('click', () => packDownload([], '全部音乐.zip', $('btnPackAll')));
  $('btnPackTask').addEventListener('click', () => {
    if (!state.taskFiles.length) { alert('本次任务还没有成功的文件'); return; }
    packDownload(state.taskFiles, '音乐下载.zip', $('btnPackTask'));
  });
  if ($('btnClearDone')) $('btnClearDone').addEventListener('click', clearDoneCards);

  // 手机访问
  $('btnMobile').addEventListener('click', openMobile);
  $('btnCloseMobile').addEventListener('click', () => $('mobileModal').style.display = 'none');
  $('btnRefreshNetwork').addEventListener('click', refreshNetwork);

  // NCM 解密
  $('btnNcm').addEventListener('click', openNcm);
  $('btnCloseNcm').addEventListener('click', () => $('ncmModal').style.display = 'none');
  $('btnNcmScan').addEventListener('click', scanNcm);
  $('btnNcmConvert').addEventListener('click', convertNcm);
  $('btnNcmSelftest').addEventListener('click', ncmSelftest);
  $('btnNcmAll').addEventListener('click', () => {
    ncmState.files.forEach((_, i) => ncmState.selected.add(i));
    renderNcmList();
  });
  $('btnNcmNone').addEventListener('click', () => { ncmState.selected.clear(); renderNcmList(); });
  // 回车扫描
  $('ncmDir') && $('ncmDir').addEventListener('keydown', (e) => { if (isImeEnter(e)) return; if (e.key === 'Enter') scanNcm(); });

  bindBottomNav();
}

// ---------- 手机访问（局域网地址 + 二维码）----------
async function openMobile() {
  $('mobileModal').style.display = 'flex';
  await refreshNetwork();
}
async function refreshNetwork() {
  const urlEl = $('networkUrl');
  const qrEl = $('networkQr');
  urlEl.textContent = '正在获取局域网地址…';
  qrEl.innerHTML = '<div class="hint">正在生成二维码…</div>';
  const r = await api('/api/network');
  const q = await api('/api/network/qr');
  if (!r.ok || !r.url) {
    urlEl.textContent = '未检测到局域网 IP';
    qrEl.innerHTML = '<div class="hint">请检查网络连接</div>';
    return;
  }
  // 只允许 http(s) 链接，防止服务端返回 javascript: 协议被点击执行
  if (/^https?:\/\//i.test(r.url)) { urlEl.href = r.url; } else { urlEl.removeAttribute('href'); }
  urlEl.textContent = r.url;
  if (q.ok && q.qrimg) {
    qrEl.innerHTML = `<img src="${esc(q.qrimg)}" alt="扫码访问">`;
  } else {
    qrEl.innerHTML = `<div class="hint">二维码生成失败，请手动输入上方地址</div>`;
  }
  $('networkIps').textContent = (r.ips || []).length > 1 ? `检测到 ${r.ips.length} 个地址：${r.ips.join('、')}` : '';
}

// ---------- 洛雪音源管理 ----------
const LX_STATUS_LABEL = { available: '可用', partial: '部分可用', unavailable: '未通过' };
const LX_STATUS_BADGE = { available: 'lx-badge--ok', partial: 'lx-badge--partial', unavailable: 'lx-badge--fail' };

async function refreshLxLocal() {
  const el = $('lxLocalList');
  if (!el) return;
  el.innerHTML = `<div class="lx-empty">加载中…</div>`;
  let sources;
  try {
    const r = await api('/api/lx-sources/local');
    if (!r.ok) {
      el.innerHTML = `<div class="lx-empty">加载失败：${esc(r.error || '未知错误')}<br><button class="lx-btn" id="btnLxRetryLocal" type="button">重试</button></div>`;
      const btn = el.querySelector('#btnLxRetryLocal');
      if (btn) btn.addEventListener('click', refreshLxLocal);
      return;
    }
    sources = r.sources || [];
  } catch (e) {
    el.innerHTML = `<div class="lx-empty">加载失败：${esc(e.message || '未知错误')}<br><button class="lx-btn" id="btnLxRetryLocal" type="button">重试</button></div>`;
    const btn = el.querySelector('#btnLxRetryLocal');
    if (btn) btn.addEventListener('click', refreshLxLocal);
    return;
  }
  if (!sources.length) {
    el.innerHTML = `<div class="lx-empty">暂无已安装脚本</div>`;
    return;
  }
  // 先渲染本地列表（不依赖远程数据），远程可用性徽标异步补充，避免监测站慢导致「一直加载中」
  renderLxLocalList(el, sources, new Map());
  // 异步拉取监测站可用性，拿到后再局部刷新徽标
  api('/api/lx-sources/remote')
    .then((rr) => {
      // 列表可能已被后续操作刷新，避免用旧数据覆盖
      if (!el.isConnected) return;
      const remoteMap = new Map();
      (rr.sources || []).forEach((s) => { if (s.name) remoteMap.set(String(s.name).toLowerCase(), s.status); });
      renderLxLocalList(el, sources, remoteMap);
    })
    .catch(() => { /* 远程数据仅增强，失败不影响本地列表 */ });
}

/** 渲染本地已安装脚本列表（含可用性徽标 + 一键启用可用脚本） */
function renderLxLocalList(el, sources, remoteMap) {
  const activeNames = sources.filter((s) => remoteMap.get(String(s.name || '').toLowerCase()) === 'available').map((s) => s.name);
  const toolbar = activeNames.length
    ? `<div class="lx-toolbar"><button class="lx-btn" id="btnLxEnableActive">一键只启用可用脚本（${activeNames.length}）</button></div>`
    : '';

  el.innerHTML = toolbar + sources.map((s) => {
    const status = remoteMap.get(String(s.name || '').toLowerCase()) || '';
    let badgeHtml = '';
    if (status) {
      const badge = LX_STATUS_BADGE[status] || 'lx-badge--off';
      const label = LX_STATUS_LABEL[status] || status;
      badgeHtml = `<span class="lx-badge ${badge}" title="监测站检测结果">${esc(label)}</span>`;
    }
    return `
    <div class="lx-item">
      <div class="lx-item__row">
        <div class="lx-item__name">
          <label class="lx-switch">
            <input type="checkbox" data-lx-toggle="${esc(s.filename)}" ${s.enabled ? 'checked' : ''}> ${esc(s.name || s.filename)}
          </label>
          ${badgeHtml}
        </div>
        <div class="lx-item__actions">
          <button class="lx-btn" data-lx-test="${esc(s.filename)}">测试</button>
          <button class="lx-btn lx-btn--danger" data-lx-del="${esc(s.filename)}">删除</button>
        </div>
      </div>
      <div class="lx-item__meta">${esc(s.version || '')} · ${fmtSize(s.size)}</div>
    </div>`;
  }).join('');

  // 一键只启用可用脚本
  const btnActive = el.querySelector('#btnLxEnableActive');
  if (btnActive) {
    btnActive.addEventListener('click', async () => {
      if (!confirm('将只启用监测站标记为「可用」的脚本，其余全部禁用。继续？')) return;
      btnActive.disabled = true;
      let done = 0;
      for (const s of sources) {
        const want = remoteMap.get(String(s.name || '').toLowerCase()) === 'available';
        if (want === s.enabled) continue;
        await api('/api/lx-sources/toggle', { method: 'POST', body: JSON.stringify({ filename: s.filename, enabled: want }) });
        done++;
      }
      btnActive.disabled = false;
      alert(`已调整 ${done} 个脚本的启用状态`);
      refreshLxLocal();
    });
  }

  // 切换启用
  el.querySelectorAll('[data-lx-toggle]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      const filename = cb.dataset.lxToggle;
      const enabled = cb.checked;
      const r = await api('/api/lx-sources/toggle', { method: 'POST', body: JSON.stringify({ filename, enabled }) });
      if (!r.ok) { alert('切换失败: ' + r.error); cb.checked = !enabled; return; }
      // 局部刷新状态即可
    });
  });
  // 测试
  el.querySelectorAll('[data-lx-test]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const filename = btn.dataset.lxTest;
      btn.textContent = '测试中…';
      btn.disabled = true;
      const r = await api('/api/lx-sources/test', { method: 'POST', body: JSON.stringify({ filename }) });
      btn.disabled = false;
      btn.textContent = '测试';
      if (!r.ok) { alert('测试失败: ' + r.error); return; }
      const okSrc = Object.entries(r.sources || {}).filter(([, v]) => v.ok).map(([k]) => k);
      alert(`${r.name} 测试结果：\n${okSrc.length ? '✅ 可用源: ' + okSrc.join(', ') : '❌ 全部源均未解出直链'}`);
    });
  });
  // 删除
  el.querySelectorAll('[data-lx-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const filename = btn.dataset.lxDel;
      if (!confirm(`确认删除脚本 ${filename}？`)) return;
      const r = await api('/api/lx-sources/delete', { method: 'POST', body: JSON.stringify({ filename }) });
      if (!r.ok) { alert('删除失败: ' + r.error); return; }
      refreshLxLocal();
    });
  });
}

async function refreshLxRemote(force = false) {
  const el = $('lxRemoteList');
  const meta = $('lxRemoteMeta');
  if (!el) return;
  el.innerHTML = `<div class="lx-empty">拉取监测站音源列表…</div>`;
  const r = await api('/api/lx-sources/remote' + (force ? '?refresh=1' : ''));
  if (!r.ok) { el.innerHTML = `<div class="lx-empty">拉取失败：${esc(r.error)}</div>`; return; }
  if (meta) {
    const s = r.summary || {};
    const t = r.generatedAt ? new Date(r.generatedAt).toLocaleString('zh-CN') : '';
    meta.textContent = `共 ${r.count} 个音源 · 可用 ${s.available || 0} / 部分 ${s.partial || 0} / 未通过 ${s.unavailable || 0}${t ? ' · 检测于 ' + t : ''}`;
  }
  if (!r.sources || !r.sources.length) {
    el.innerHTML = `<div class="lx-empty">${r.error ? '监测站暂时不可达（' + esc(r.error) + '），稍后重试' : '没有音源数据'}</div>`;
    return;
  }
  // 排序：available 优先，其次 partial，最后 unavailable
  const order = { available: 0, partial: 1, unavailable: 2 };
  const sorted = [...r.sources].sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3));
  el.innerHTML = sorted.map((s) => {
    const plats = Object.entries(s.platforms || {}).map(([k, p]) => {
      const ok = p && p.ok;
      const label = ok ? k : `${k}✗`;
      return `<span class="lx-plat ${ok ? 'lx-plat--ok' : 'lx-plat--fail'}">${esc(label)}</span>`;
    }).join('');
    const badge = LX_STATUS_BADGE[s.status] || 'lx-badge--off';
    const label = LX_STATUS_LABEL[s.status] || s.status;
    const canDl = !!s.url;
    return `
      <div class="lx-item">
        <div class="lx-item__row">
          <div class="lx-item__name"><span class="lx-badge ${badge}">${esc(label)}</span>${esc(s.name)}</div>
          <div class="lx-item__actions">
            ${canDl ? `<button class="lx-btn" data-lx-dl="${esc(s.id)}">下载</button>` : ''}
          </div>
        </div>
        <div class="lx-item__meta">${esc(s.version || '')}${s.author ? ' · ' + esc(s.author) : ''}</div>
        ${s.description ? `<div class="lx-item__meta">${esc(s.description)}</div>` : ''}
        <div class="lx-plats">${plats}</div>
      </div>`;
  }).join('');

  // 下载
  el.querySelectorAll('[data-lx-dl]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.lxDl;
      const item = r.sources.find((s) => s.id === id);
      if (!item || !item.url) return;
      btn.textContent = '下载中…';
      btn.disabled = true;
      const filename = item.remote ? (item.name.replace(/[\\/:*?"<>|]/g, '_') + '.js') : (id + '.js');
      const rr = await api('/api/lx-sources/download', { method: 'POST', body: JSON.stringify({ url: item.url, filename }) });
      btn.disabled = false;
      btn.textContent = '下载';
      if (!rr.ok) { alert('下载失败: ' + rr.error); return; }
      alert('已安装：' + rr.filename);
      refreshLxLocal();
    });
  });
}

// ---------- 底部导航（手机端）----------
function bindBottomNav() {
  const nav = $('bottomNav');
  if (!nav) return;
  nav.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      nav.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const t = btn.dataset.target;
      if (t === 'settings') { openSettings(); return; }
      if (t === 'library') { openLibrary(); return; }
      // 「搜索」= 回到页面最顶。原来滚到 .search-block，顶栏（主题 / 账号 / B站 / 日志 / 手机 / 设置）
      // 就留在视口上方回不来了 —— 手机上顶栏不吸顶，这是唯一能把它叫回来的入口。
      if (t === 'top') { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
      const el = t === 'queue' ? document.querySelector('.side-section') : null;
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
}

// ================= 试听（后端本地出声 + 网页遥控 + AMLL Player 同步） =================
// 声音由后端在本机 spawn ffplay 驱动声卡，浏览器 <audio> 不再出声，
// 只作为遥控器：点 ▶ 发命令给后端，进度/音量由后端 SSE 回传驱动 UI。
const pv = {
  sid: '',
  song: null,
  playing: false,
  loading: false,
  durationMs: 0,
  // 进度估算：后端回传的锚点 + 本地经过时间（避免每帧都问后端）
  anchorMs: 0,
  anchorAt: 0,
  sse: null,
  amllConnected: false,
  volume: 1,          // 0~1
  muted: false,
  volTimer: null,
  tickTimer: null,
  lastPlaySongAt: 0,   // 最近一次「后端/队列开始播下一首」的时间（防重复切歌）
};

/** 音量持久化（localStorage）+ 更新滑块与图标 */
function pvApplyVolume(v, opts = {}) {
  const raw = Number(v);
  const val = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : pv.volume;
  pv.volume = val;
  const slider = $('pbVol');
  if (slider) slider.value = String(Math.round(val * 100));
  const up = $('pbIconVolUp');
  const mute = $('pbIconVolMute');
  if (up) up.style.display = pv.muted || val === 0 ? 'none' : '';
  if (mute) mute.style.display = pv.muted || val === 0 ? '' : 'none';
  if (!opts.silent) {
    try { localStorage.setItem('previewVolume', JSON.stringify({ v: val, muted: !!pv.muted })); } catch (e) { /* 忽略 */ }
  }
}

/** 把页面音量同步给后端（后端调 ffplay + 转给 AMLL Player）。防抖 250ms */
function pvPushVolume() {
  if (pv.volTimer) clearTimeout(pv.volTimer);
  pv.volTimer = setTimeout(() => {
    pv.volTimer = null;
    api('/api/preview/control', {
      method: 'POST',
      body: JSON.stringify({ action: 'volume', volume: pv.muted ? 0 : pv.volume }),
    }).catch(() => {});
  }, 250);
}

function pvLoadVolume() {
  try {
    const saved = JSON.parse(localStorage.getItem('previewVolume') || 'null');
    if (saved && Number.isFinite(Number(saved.v))) {
      pv.muted = !!saved.muted;
      pvApplyVolume(Number(saved.v), { silent: true });
      return;
    }
  } catch (e) { /* 忽略 */ }
  pvApplyVolume(1, { silent: true });
}

function setPbIcon(playing) {
  const on = !!playing;
  const play = $('pbIconPlay');
  const pause = $('pbIconPause');
  if (play) play.style.display = on ? 'none' : '';
  if (pause) pause.style.display = on ? '' : 'none';
  const btn = $('pbToggle');
  if (btn) btn.setAttribute('aria-label', on ? '暂停' : '播放');
}

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/** 当前估算进度（毫秒） */
function pvNow() {
  if (!pv.playing) return pv.anchorMs;
  const elapsed = Date.now() - pv.anchorAt;
  const dur = pv.durationMs || 0;
  const p = pv.anchorMs + elapsed;
  return dur ? Math.min(p, dur) : p;
}

/** 用后端回传的进度刷新播放条 UI */
function pvRender() {
  const ms = pvNow();
  $('pbCur').textContent = fmtClock(ms / 1000);
  const dur = pv.durationMs || 0;
  if (dur > 0) {
    $('pbSeek').value = String(Math.round((ms / dur) * 1000));
    $('pbDur').textContent = fmtClock(dur / 1000);
  }
}

/** 每 500ms 本地推进一次进度显示（不打扰后端） */
function pvStartTick() {
  if (pv.tickTimer) clearInterval(pv.tickTimer);
  pv.tickTimer = setInterval(() => {
    if (pv.sid) pvRender();
    else { clearInterval(pv.tickTimer); pv.tickTimer = null; }
  }, 500);
}

function pvStopTick() {
  if (pv.tickTimer) { clearInterval(pv.tickTimer); pv.tickTimer = null; }
}

/** 同步后端回传的播放态到本地锚点 */
function pvSyncState(s) {
  if (!s) return;
  if (Number.isFinite(Number(s.positionMs))) {
    pv.anchorMs = Number(s.positionMs);
    pv.anchorAt = Date.now();
  }
  pv.playing = !!s.playing;
  // 每次都刷图标：以前只在「变化时」刷，一旦有一次漏掉，按钮就会和真实状态错位
  setPbIcon(pv.playing);
  pvRender();
  if (s.song) markPlayingRow();
}

/** 发控制命令给后端（后端驱动 ffplay 出声） */
function pvControl(action, extra = {}) {
  if (!pv.sid) return Promise.resolve();
  return api('/api/preview/control', {
    method: 'POST',
    body: JSON.stringify({ action, ...extra }),
  }).catch(() => {});
}

/** 点行内 ▶：同一首 = 暂停/恢复；不同首 = 换歌 */
async function pvToggle(song, btn) {
  if (pv.song && String(pv.song.id) === String(song.id) && pv.sid) {
    // 后端出声：切换播放/暂停
    const r = await api('/api/preview/control', {
      method: 'POST',
      body: JSON.stringify({ action: pv.playing ? 'pause' : 'resume' }),
    }).catch(() => null);
    if (r && r.ok) {
      pv.playing = r.data && r.data.playing !== undefined ? r.data.playing : !pv.playing;
      pv.anchorMs = pvNow();
      pv.anchorAt = Date.now();
      setPbIcon(pv.playing);
      markPlayingRow();
      return;
    }
    // 恢复失败（会话过期 / 直链失效）：退回「重新起播」，别让按钮点了没反应
    if (!pv.playing) await pvPlay(song, btn);
    return;
  }
  await pvPlay(song, btn);
}

async function pvPlay(song, btn) {
  // 记住当前播放条内容：解析失败时要还原
  const prev = pv.song && pv.sid ? {
    name: $('pbName').textContent,
    artist: $('pbArtist').textContent,
    cover: $('pbCover').src,
    visibility: $('pbCover').style.visibility,
    badge: $('pbBadge').textContent,
  } : null;
  pv.loading = true;
  if (btn) { btn.classList.add('loading'); }
  $('pbBadge').textContent = '解析中';

  try {
    const r = await api('/api/preview/start', { method: 'POST', body: JSON.stringify({ song }) }, 20000);
    if (!r.ok) throw new Error(r.error || '后端未返回播放信息');
    const d = r.data;
    pv.sid = d.sid;
    pv.song = song;
    pv.durationMs = d.durationMs || 0;
    pv.playing = d.playing !== false;
    pv.anchorMs = 0;
    pv.anchorAt = Date.now();
    // 后端已在本地出声，这里只更新 UI
    $('previewBar').style.display = 'flex';
    document.body.classList.add('previewing');
    $('pbName').textContent = song.name || '—';
    $('pbArtist').textContent = song.artistText || (song.artists || []).join(' / ') || '—';
    $('pbCover').src = song.coverProxy || song.cover || '';
    $('pbCover').style.visibility = (song.coverProxy || song.cover) ? 'visible' : 'hidden';
    // 有动态封面就把这张静态图换成循环视频（异步，回来时若已换歌会自动丢弃）
    loadDynCover(song);
    $('pbBadge').textContent = (d.level === 'local' ? '本地' : (d.level || '').toUpperCase()) + ' · 后端出声';
    $('pbDur').textContent = fmtClock((d.durationMs || 0) / 1000);
    $('pbCur').textContent = '0:00';
    $('pbSeek').value = '0';
    setPbIcon(true);
    pvStartTick();
    addLog(`试听：${song.name} · ${d.source}/${d.level}${d.local ? '（本地）' : ''} · 后端出声 · 解析 ${d.resolveMs}ms`);
    if (d.lyric && d.lyric.lrc) addLog('歌词已同步到 AMLL Player（若已连接）');
  } catch (e) {
    const msg = e && e.message ? e.message : String(e || '未知错误');
    if (prev) {
      $('pbName').textContent = prev.name;
      $('pbArtist').textContent = prev.artist;
      $('pbCover').src = prev.cover;
      $('pbCover').style.visibility = prev.visibility || 'visible';
      $('pbBadge').textContent = prev.badge || '';
    } else {
      pvStop({ silent: true });
    }
    toast(`试听不了「${song.name || '这首歌'}」：${msg}`, 'err');
    addLog(`试听失败：${song.name} — ${msg}`, 'err', 'preview');
  } finally {
    pv.loading = false;
    if (btn) btn.classList.remove('loading');
    markPlayingRow();
  }
}

/** 高亮当前正在播的那一行 */
function markPlayingRow() {
  document.querySelectorAll('.song-play').forEach((b) => {
    const on = pv.song && String(b.dataset.play) === String(pv.song.id) && pv.playing;
    b.classList.toggle('playing', !!on);
    b.innerHTML = on
      ? '<svg viewBox="0 0 24 24" class="ic"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>'
      : '<svg viewBox="0 0 24 24" class="ic"><path d="M8 5v14l11-7z"/></svg>';
  });
}

/** 在「当前结果列表」里切歌 */
async function pvNext(dir = 1, auto = false) {
  const list = state.songs || [];
  if (!list.length) return;
  const curId = pv.song && String(pv.song.id);
  let idx = list.findIndex((s) => String(s.id) === curId);
  if (idx < 0) idx = 0;
  let next = idx + dir;
  if (next < 0) next = list.length - 1;
  if (next >= list.length) {
    if (!auto) next = 0; else { pvStop(); return; }
  }
  await pvPlay(list[next]);
}

function pvStop(opts = {}) {
  if (!opts.silent) api('/api/preview/stop', { method: 'POST' }).catch(() => {});
  // 动态封面跟着试听一起收：视频不停会在后台白转
  dynCover.id = '';
  dynCover.url = '';
  showDynCover(false);
  closeCoverStage();
  pv.sid = '';
  pv.song = null;
  pv.playing = false;
  pv.anchorMs = 0;
  pvStopTick();
  $('previewBar').style.display = 'none';
  const badge = $('pbBadge');
  if (badge) badge.textContent = '';
  document.body.classList.remove('previewing');
  markPlayingRow();
}

/** AMLL 徽标 */
function pvSetAmllBadge(connected) {
  pv.amllConnected = !!connected;
  const el = $('pbAmll');
  if (!el) return;
  el.classList.toggle('on', pv.amllConnected);
  el.textContent = pv.amllConnected ? 'AMLL 已连接' : 'AMLL';
}

/** SSE：后端状态 / 指令 → 驱动本页遥控 UI */
function pvConnectEvents() {
  if (pv.sse) return;
  try {
    const es = new EventSource(apiUrl('/api/preview/events'));
    pv.sse = es;
    es.addEventListener('command', (ev) => {
      let c;
      try { c = JSON.parse(ev.data); } catch (e) { return; }
      const cmd = c && c.command;
      const from = (c && c.origin) || 'amll';
      const fromLabel = from === 'cli' ? 'CLI' : (from === 'player' ? '后端' : (from === 'queue' ? '队列' : (from === 'listen' ? '一起听' : 'AMLL')));

      // CLI /play：后端已解析并出声，这里同步 UI
      if (cmd === 'playSong') {
        pv.lastPlaySongAt = Date.now();   // 记一下：证明「下一首」已经由后端/队列接手
        if (c.song) {
          Promise.resolve(pvPlay(c.song)).catch(() => {});
          addLog(`${fromLabel} 播放：${(c.song && c.song.name) || ''}`, 'info', from);
        }
        return;
      }
      // 后端自然播完 → 自动下一首
      if (cmd === 'playEnded') {
        // 暂停状态下收到「播完」是误报（曾经出现：暂停把 ffplay 杀掉，退出被当成播完，
        // 结果播放条直接消失、按钮也没了）。这种情况下不下发切歌。
        if (!pv.playing) return;
        // 关键：播放列表（队列）在跑时，后端会自己接下一首并发 playSong。
        // 如果这里也切一次，就会「连切两首」——听起来像歌播到一半突然跳过。
        // 所以等一会儿：这期间收到后端 playSong 就让后端做主。
        const endedAt = Date.now();
        setTimeout(() => {
          if (pv.lastPlaySongAt && pv.lastPlaySongAt > endedAt) return;  // 后端已接手
          pvNext(1, true);
        }, 700);
        return;
      }
      if (cmd === 'pause') { pv.playing = false; pv.anchorMs = pvNow(); setPbIcon(false); markPlayingRow(); }
      else if (cmd === 'resume') { pv.playing = true; pv.anchorAt = Date.now(); setPbIcon(true); markPlayingRow(); }
      else if (cmd === 'seekPlayProgress') {
        pv.anchorMs = Math.max(0, Number(c.progress) || 0);
        pv.anchorAt = Date.now();
        pvRender();
      } else if (cmd === 'setVolume') {
        pv.muted = false;
        pvApplyVolume(Number(c.volume), { silent: true });
      } else if (cmd === 'forwardSong') pvNext(1);
      else if (cmd === 'backwardSong') pvNext(-1);
      if (cmd !== 'playSong' && cmd !== 'playEnded') addLog(`${fromLabel} 指令：${cmd}`, 'info', from);
    });
    es.addEventListener('state', (ev) => {
      let s;
      try { s = JSON.parse(ev.data); } catch (e) { return; }
      if (s && s.amll) pvSetAmllBadge(s.amll.connected);
      // 后端出声：进度/播放态以 state 为准（本地定时器只做插值，state 到达时校准）
      if (s && s.active) pvSyncState(s);
      else if (s && !s.active && pv.sid) { pvStop({ silent: true }); }
      // 音量同步到滑块（正在拖滑块时不覆盖）
      if (s && Number.isFinite(Number(s.volume))) {
        const want = Number(s.volume);
        const cur = pv.muted ? 0 : pv.volume;
        if (!pv.volTimer && Math.abs(want - cur) > 0.01) pvApplyVolume(want, { silent: true });
      }
    });
    es.onerror = () => { /* EventSource 自动重连 */ };
  } catch (e) { /* 忽略 */ }
}

/** 设置页：读取 / 刷新 AMLL 连接状态 */
async function refreshAmllState() {
  try {
    const r = await api('/api/preview/amll');
    if (!r.ok) return;
    const st = (r.data && r.data.status) || {};
    const el = $('amllState');
    if (!el) return;
    const map = { open: '已连接', connecting: '连接中…', error: '连不上（AMLL Player 没开？）', idle: '未连接', closed: '已断开' };
    el.textContent = (st.enabled ? (map[st.state] || st.state) : '未启用') + (st.url ? ` · ${st.url}` : '') + (st.lastError && st.state !== 'open' ? ` · ${st.lastError}` : '');
    pvSetAmllBadge(!!st.connected);
  } catch (e) { /* 忽略 */ }
}

// ---------- 动态封面（Apple Music 动态专辑图 / Spotify Canvas） ----------
const dynCover = { id: '', url: '', reason: '' };

/** 问后端这首歌有没有动态封面：有就把播放条那张静态图换成循环视频 */
async function loadDynCover(song) {
  dynCover.id = '';
  dynCover.url = '';
  dynCover.reason = '';
  showDynCover(false);
  const pbImg = $('pbCover');
  if (pbImg) pbImg.title = '点开看大图 / 抓取动态封面';
  if (!song || song.id == null) return;
  let r = null;
  try { r = await api(`/api/dynamic-cover?id=${encodeURIComponent(song.id)}`); } catch (e) { return; }
  // 这个请求是异步的，回来时可能已经换歌了 —— 别把上一首的视频贴到这一首上
  if (!pv.song || String(pv.song.id) !== String(song.id)) return;
  if (!r || !r.ok || !r.has || !r.url) {
    // 没封面不是错误，但要说清「为什么没有」（上次抓取失败 / 没凭证 / 真的没有）
    dynCover.reason = (r && r.reason) || '';
    if (pbImg && dynCover.reason) pbImg.title = `${dynCover.reason} · 点开可以手动抓取`;
    return;
  }
  dynCover.id = String(song.id);
  dynCover.url = r.url;
  showDynCover(true);
}

function showDynCover(on) {
  const img = $('pbCover');
  const vid = $('pbCoverVid');
  if (!img || !vid) return;
  if (on && dynCover.url) {
    if (vid.getAttribute('src') !== dynCover.url) vid.setAttribute('src', dynCover.url);
    vid.style.display = '';
    img.style.display = 'none';
    const p = vid.play();
    if (p && p.catch) p.catch(() => { /* 自动播放被拦：留第一帧也不难看 */ });
  } else {
    vid.style.display = 'none';
    try { vid.pause(); } catch (e) { /* ignore */ }
    img.style.display = '';
  }
}

function openCoverStage() {
  const stage = $('coverStage');
  if (!stage) return;
  const song = pv.song;
  stage.style.display = 'flex';
  document.body.classList.add('cover-open');
  $('coverStageName').textContent = song ? (song.name || '—') : '—';
  $('coverStageArtist').textContent = song
    ? (song.artistText || (song.artists || []).join(' / ') || '')
    : '';
  const has = !!dynCover.url;
  const v = $('coverStageVid');
  $('coverStageVid').style.display = has ? '' : 'none';
  $('coverStageImg').style.display = has ? 'none' : '';
  $('coverStageEmpty').style.display = has ? 'none' : '';
  const sub = $('coverStageSub');
  if (sub) {
    sub.textContent = has ? '' : (dynCover.reason
      || '需要 Spotify / Apple 凭证，或用 /cover url 塞现成链接');
  }
  if (has) {
    if (v.getAttribute('src') !== dynCover.url) v.setAttribute('src', dynCover.url);
    const p = v.play();
    if (p && p.catch) p.catch(() => {});
  } else {
    const img = $('coverStageImg');
    img.src = (song && (song.coverProxy || song.cover)) || $('pbCover').src || '';
  }
}

function closeCoverStage() {
  const stage = $('coverStage');
  if (!stage || stage.style.display === 'none') return;
  stage.style.display = 'none';
  document.body.classList.remove('cover-open');
  const v = $('coverStageVid');
  if (v) { try { v.pause(); } catch (e) { /* ignore */ } }
}

/** 浮层里点「抓取动态封面」：搜歌 + 下载 + 转码，几秒钟起步，按钮转圈等 */
async function fetchDynCoverForStage() {
  const song = pv.song;
  const btn = $('coverStageFetch');
  if (!song) { toast('先在列表里点一首歌试听', 'warn'); return; }
  if (btn) { btn.disabled = true; btn.textContent = '抓取中…'; }
  try {
    const r = await api('/api/dynamic-cover/fetch', {
      method: 'POST',
      body: JSON.stringify({ song }),
    }, 120000);
    if (!r.ok) throw new Error(r.error || '抓取失败');
    dynCover.id = String(song.id);
    dynCover.url = r.url;
    showDynCover(true);
    openCoverStage();
    toast('动态封面已就绪', 'ok');
    addLog(`动态封面：${song.name}（${r.provider} · ${Math.round((r.bytes || 0) / 1024)}KB · ${(r.duration || 0).toFixed(1)}s）`, 'ok', 'cover');
  } catch (e) {
    const msg = (e && e.message) || String(e);
    toast(`抓不到动态封面：${msg}`, 'warn');
    const sub = $('coverStageSub');
    if (sub) sub.textContent = msg;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '抓取动态封面'; }
  }
}

/** 开本机浏览器抓凭证：用户只需在弹出的窗口里登录，成功后自动回填 */
async function loginDynCredential(kind) {
  const btn = $(kind === 'spotify' ? 'btnDynLoginSpotify' : 'btnDynLoginApple');
  const input = $(kind === 'spotify' ? 'cfgDynSpDc' : 'cfgDynApple');
  if (!btn) return;
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = kind === 'spotify' ? '等待登录…' : '等待播放…';
  toast(kind === 'spotify'
    ? '已打开浏览器：登录 Spotify 就行，登录成功后窗口会自己关'
    : '已打开 music.apple.com：随便播一首歌，抓到 token 就自动关', 'info');
  addLog(`动态封面：开始抓 ${kind} 凭证（只需在浏览器里登录/播放）`, 'info', 'cover');
  try {
    const r = await api('/api/dynamic-cover/login', { method: 'POST', body: JSON.stringify({ kind }) }, 400000);
    if (!r.ok) throw new Error(r.error || '没抓到凭证');
    if (input) {
      input.value = '';
      input.placeholder = '已自动抓取（留空不改）';
    }
    toast(kind === 'spotify' ? 'Spotify 凭证已抓到，现在能抓 Canvas 了' : 'Apple token 已抓到', 'ok');
    addLog(`动态封面：${kind} 凭证已保存（${((r.ms || 0) / 1000).toFixed(1)}s）`, 'ok', 'cover');
    await openSettings();   // 重新读配置，把「已设置」提示刷新出来
  } catch (e) {
    const msg = (e && e.message) || String(e);
    toast(`没抓到：${msg}`, 'warn');
    addLog(`动态封面：抓 ${kind} 凭证失败 — ${msg}`, 'err', 'cover');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

// ---------- 一起听（把本机播放器拉进房间，和好友同步听同一首）----------
const lt = {
  state: null, sse: null, open: false, invites: null, invitesBusy: false, invitesErr: '',
  multi: null, queue: null, queueBusy: false, imStatus: null, chatStatus: null,
  chat: { roomKey: '', messages: [], loading: false, busy: false, contacts: null, contactsBusy: false },
};

/** 当前房间唯一键（未在房 / 已失效为空串）；用于切换房间时重置聊天与多人房队列视图 */
function ltRoomKeyOf(s) {
  return s && s.connected && s.roomId ? `${s.kind || 'friend'}:${s.roomId}` : '';
}

function ltConnectEvents() {
  if (lt.sse) return;
  try {
    const es = new EventSource(apiUrl('/api/listen-together/events'));
    lt.sse = es;
    const on = (name, fn) => es.addEventListener(name, (ev) => {
      let d; try { d = JSON.parse(ev.data); } catch (e) { return; }
      fn(d);
    });
    // 首帧 state（契约兼容）+ 命名事件 chat / chat-status / im-status / multi-state
    on('state', (s) => { lt.state = s; ltOnState(s); ltRender(); });
    on('chat', (m) => { if (m && m.kind === 'text' && m.text && ltChatPush(m)) ltRenderChat(); });
    on('chat-status', (st) => { lt.chatStatus = st || {}; ltRenderChatStatus(); });
    on('im-status', (st) => { lt.imStatus = st || {}; ltRenderChatStatus(); });
    on('multi-state', (v) => {
      if (!v || v.kind !== 'multi') return;
      const prevBiz = lt.multi && lt.multi.currentSongBizId;
      lt.multi = v;
      ltRender();
      const s = lt.state || {};
      if (s.connected && s.kind === 'multi') {
        if (!lt.queue) ltLoadQueue();
        else if (prevBiz && prevBiz !== v.currentSongBizId) ltLoadQueue();
      }
    });
    es.onerror = () => { /* EventSource 自动重连 */ };
  } catch (e) { /* 忽略 */ }
}

/** state 变化时的房间级副作用：切房重置聊天/队列并按需拉一次多人房视图与聊天历史 */
function ltOnState(s) {
  const key = ltRoomKeyOf(s);
  if (key !== lt.chat.roomKey) {
    lt.chat.roomKey = key;
    lt.chat.messages = [];
    lt.chat.contacts = null;
    lt.queue = null;
    const ci = $('ltInviteContactsList'); if (ci) { ci.textContent = ''; ci.style.display = 'none'; }
    if (key) {
      ltLoadChat();
      if (s.kind === 'multi') ltLoadMulti();
    }
  }
  if (!key) { lt.multi = null; lt.queue = null; }
  else if (s.kind === 'multi' && !lt.multi) ltLoadMulti();
  if (key && s.imStatus && !lt.imStatus && !lt.chatStatus) lt.imStatus = s.imStatus;
  const mh = $('ltMatchHint');
  if (mh) {
    if (s.match && s.match.active) {
      const left = Math.max(0, Math.round(((Number(s.match.deadline) || 0) - Date.now()) / 1000));
      mh.textContent = `匹配中 · 剩余 ${left}s`;
    } else if (s.lastMatchResult) {
      mh.textContent = s.lastMatchResult.ok
        ? `上次匹配成功 · 房间 ${s.lastMatchResult.roomId || '—'}`
        : `上次匹配：${s.lastMatchResult.error || s.lastMatchResult.code || '失败'}`;
    } else {
      mh.textContent = '最多等待 30s；结果由官方推送，HTTP 侧只能观察是否已进房';
    }
  }
  ltRenderChat();
  ltRenderChatStatus();
}

async function ltLoad() {
  try {
    const r = await api('/api/listen-together/state');
    if (r && r.ok) { lt.state = r.data; ltOnState(r.data); ltRender(); }
  } catch (e) { /* 忽略 */ }
}

function ltToggle() {
  lt.open = !lt.open;
  const panel = $('ltPanel');
  if (panel) panel.style.display = lt.open ? '' : 'none';
  if (lt.open) ltLoad();
}

function ltRender() {
  const s = lt.state || {};
  const panel = $('ltPanel');
  if (panel && !lt.open) panel.style.display = 'none';
  const dot = $('ltDot');
  const title = $('ltTitle');
  const idle = $('ltIdle');
  const room = $('ltRoom');
  const hint = $('ltHint');
  const pbLt = $('pbLt');
  const createBtn = $('ltCreate');
  const invitesBox = $('ltInvitesBox');
  if (pbLt) pbLt.classList.toggle('on', !!s.connected);

  if (!s.enabled) {
    if (dot) dot.className = 'lt-dot';
    if (title) title.textContent = '一起听';
    if (idle) idle.style.display = '';
    if (room) room.style.display = 'none';
    if (invitesBox) invitesBox.style.display = 'none';
    if (createBtn) createBtn.textContent = '创建房间';
    if (hint) hint.textContent = '一起听已在设置里关闭：打开「设置 → 一起听」启用后，才能建房 / 加入。';
    ltRenderChatStatus();
    return;
  }

  if (!s.connected) {
    if (dot) dot.className = 'lt-dot';
    if (title) title.textContent = '一起听';
    if (idle) idle.style.display = '';
    if (room) room.style.display = 'none';
    if (invitesBox) invitesBox.style.display = '';
    ltRenderInvites();
    ltRenderChatStatus();
    const expired = s.status === 'expired';
    if (hint) hint.textContent = (expired || s.lastError)
      ? `房间已失效：${s.lastError || '房间已过期或被结束'}`
      : '把本机播放器拉进一个「一起听」房间，和好友同步听同一首歌。';
    if (createBtn) createBtn.textContent = expired ? '重新创建' : '创建房间';
    return;
  }

  const kind = s.kind === 'multi' ? 'multi' : 'friend';
  if (createBtn) createBtn.textContent = '创建房间';
  if (dot) dot.className = 'lt-dot ' + (s.status === 'expired' ? 'expired' : 'on');
  if (title) {
    title.textContent = kind === 'multi'
      ? `一起听 · 多人房 · ${s.status === 'hosting' ? '房主' : '已加入'}`
      : (s.status === 'hosting' ? '一起听 · 房主' : '一起听 · 已加入');
  }
  if (idle) idle.style.display = 'none';
  if (room) room.style.display = '';

  // 房间类型标签（双人房 / 多人房）
  const kindEl = $('ltKind');
  if (kindEl) {
    kindEl.textContent = '';
    const badge = document.createElement('span');
    badge.className = 'lt-badge';
    badge.textContent = kind === 'multi' ? '多人房' : '双人房';
    kindEl.appendChild(badge);
    const mv = kind === 'multi' ? (lt.multi || {}) : {};
    let sub;
    if (kind === 'multi') {
      const online = mv.onlineNums != null ? mv.onlineNums : (Array.isArray(s.members) ? s.members.length : 0);
      sub = `私密好友房 · 在线 ${online} 人${mv.role === 'host' || s.status === 'hosting' ? ' · 你是房主' : ''}`;
    } else {
      sub = s.status === 'hosting' ? '房主（把邀请链接发给好友，对方加入后即可同步）' : '已加入（跟随房间同步切歌 / 播放状态）';
    }
    kindEl.appendChild(document.createTextNode(sub));
  }

  // 成员头像
  const members = $('ltMembers');
  if (members) {
    const list = Array.isArray(s.members) ? s.members : [];
    members.innerHTML = list.length ? '' : '<span class="lt-sub">只有自己（对方还没进来）</span>';
    list.forEach((m) => {
      const wrap = document.createElement('span');
      wrap.className = 'lt-member';
      const img = document.createElement('img');
      img.className = 'lt-avatar';
      if (m.avatarUrl) img.src = m.avatarUrl;
      img.alt = '';
      img.onerror = () => { img.style.visibility = 'hidden'; };
      const nm = document.createElement('span');
      nm.textContent = m.nickname || m.userId || '';
      wrap.appendChild(img); wrap.appendChild(nm);
      members.appendChild(wrap);
    });
  }

  // 当前同步歌
  const now = $('ltNow');
  if (now) {
    const rem = s.remote || null;
    const loc = s.local || {};
    let html = '';
    if (kind === 'multi') {
      const mv = lt.multi || {};
      const cur = (lt.queue && lt.queue.current) || mv.current || null;
      if (cur && (cur.songId || cur.title)) {
        html += `<div>房间同步：<b>${esc(ltSongLabel(cur))}</b></div>`;
      } else {
        html += '<div class="lt-sub">房间还没有正在同步的歌，点下方「推歌」或让好友推一首。</div>';
      }
    } else if (rem && rem.songId) {
      html += `<div>房间同步：<b>${esc(loc.name || ('歌曲 ' + rem.songId))}</b></div>`;
      html += `<div class="lt-sub">${rem.playStatus === 'PLAY' ? '播放中' : '已暂停'} · ${fmtClock((rem.progress || 0) / 1000)}</div>`;
    } else if (loc.active && loc.songId) {
      html += `<div>本机在播：<b>${esc(loc.name || ('歌曲 ' + loc.songId))}</b></div>`;
      html += `<div class="lt-sub">${loc.playing ? '播放中' : '已暂停'} · ${fmtClock((loc.positionMs || 0) / 1000)}</div>`;
    } else {
      html += '<div class="lt-sub">还没有可同步的网易云歌曲，先在列表里点一首试听。</div>';
    }
    if (s.lastError) html += `<div class="lt-err">${esc(s.lastError)}</div>`;
    now.innerHTML = html;
  }

  // 本地播放推送（仅双人房）：先补报列表再 GOTO，解决「对方看不到指令」
  const pushRow = $('ltPushRow');
  if (pushRow) pushRow.style.display = kind === 'friend' ? '' : 'none';

  // 邀请链接（房主建房后才拿得到 inviterId）
  const inviteRow = $('ltInviteRow');
  const inviteInput = $('ltInviteLink');
  if (inviteRow && inviteInput) {
    if (s.inviteLink) { inviteRow.style.display = ''; inviteInput.value = s.inviteLink; }
    else inviteRow.style.display = 'none';
  }
  const inviteFriend = $('ltInviteFriend');
  if (inviteFriend) inviteFriend.style.display = s.inviteLink ? '' : 'none';

  // 多人房队列 / 歌曲操作（仅多人房）
  ltRenderMulti();
  // 房间聊天（双人房 / 多人房都显示）
  ltRenderChat();
  ltRenderChatStatus();
}

function esc(x) {
  return String(x == null ? '' : x).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

async function ltCreate() {
  const btn = $('ltCreate'); if (btn) btn.disabled = true;
  const force = !!(lt.state && lt.state.status === 'expired');
  try {
    const r = await api('/api/listen-together/create', { method: 'POST', body: JSON.stringify(force ? { force: true } : {}) });
    if (r && r.ok) {
      lt.state = r.data; ltOnState(r.data); ltRender();
      addLog(r.data.existing ? '已在一起听房间里' : `${force ? '已重新创建' : '已创建'}一起听房间：${r.data.roomId}`, 'ok', 'listen');
      if (r.data.warning) toast(r.data.warning, 'warn');
      if (r.data.inviteLink) ltCopyLink();
    } else {
      toast((r && r.error) || '创建房间失败', 'err');
    }
  } finally { if (btn) btn.disabled = false; }
}

/** 创建多人一起听房间（私密好友房）：起始歌曲取本机正在播放的网易云歌曲 */
async function ltCreateMulti() {
  const btn = $('ltCreateMulti'); if (btn) btn.disabled = true;
  const s0 = lt.state || {};
  const force = !!(s0.status === 'expired' || (s0.connected && s0.kind === 'multi'));
  try {
    const r = await api('/api/listen-together/multi/create', { method: 'POST', body: JSON.stringify(force ? { force: true } : {}) });
    if (r && r.ok) {
      lt.state = r.data; ltOnState(r.data); ltRender();
      addLog(r.data.existing ? '已在多人一起听房间里' : `已创建多人一起听房间：${r.data.roomId}`, 'ok', 'listen');
      if (r.data.warning) toast(r.data.warning, 'warn');
      if (r.data.inviteLink) ltCopyLink();
    } else {
      toast((r && r.error) || '创建多人房失败', 'err');
    }
  } finally { if (btn) btn.disabled = false; }
}

/** 把本机当前播放推给对端（双人房）：补报列表 + GOTO，避免对端收不到指令 */
async function ltPush() {
  const btn = $('ltPush'); if (btn) btn.disabled = true;
  try {
    const r = await api('/api/listen-together/push', { method: 'POST', body: '{}' });
    if (r && r.ok) {
      const d = r.data || {};
      toast(`已推送：${d.name || ('歌曲 ' + (d.songId || '—'))}${d.playStatus === 'PAUSE' ? '（已暂停）' : ''}`, 'ok');
      addLog(`一起听：已把本机播放推给对端（${d.songId || '—'} · ${d.playStatus || '—'}）`, 'ok', 'listen');
    } else {
      toast((r && r.error) || '推送本地播放失败', 'err');
    }
  } finally { if (btn) btn.disabled = false; }
}

/** 把房间（对面）播放列表同步到本机队列，并后台预缓存队列歌曲（双人房） */
async function ltSyncPlaylist() {
  const btn = $('ltSyncPlaylist'); if (btn) btn.disabled = true;
  try {
    const r = await api('/api/listen-together/playlist/sync', { method: 'POST', body: '{}' });
    if (r && r.ok) {
      const d = r.data || {};
      toast(`已同步对面歌单：${d.count || 0} 首${d.precache && d.precache.started ? '，后台预缓存中' : ''}`, 'ok');
      addLog(`一起听：已同步房间歌单 ${d.count || 0} 首（${d.mode || '—'}）${d.precache && d.precache.started ? ' · 预缓存中' : ''}`, 'ok', 'listen');
    } else {
      toast((r && r.error) || '同步对面歌单失败', 'err');
    }
  } finally { if (btn) btn.disabled = false; }
}

/** 陌生人随机匹配：开始 / 取消 / 进度提示（结果由 SSE state 的 match 字段实时刷新） */
async function ltMatchStart() {
  const btn = $('ltMatchStart'); if (btn) btn.disabled = true;
  try {
    const r = await api('/api/listen-together/match/start', { method: 'POST', body: '{}' });
    if (r && r.ok) {
      const d = r.data || {};
      toast(`已开始随机匹配：最多等待 ${Math.round((d.maxWaitMs || 30000) / 1000)}s`, 'ok');
      addLog(`一起听：随机匹配已开始 · 歌曲 ${d.songId || '—'} · ${Math.round((d.maxWaitMs || 30000) / 1000)}s`, 'ok', 'listen');
    } else {
      toast((r && r.error) || '开始随机匹配失败', 'err');
    }
  } finally { if (btn) btn.disabled = false; }
}

async function ltMatchCancel() {
  const btn = $('ltMatchCancel'); if (btn) btn.disabled = true;
  try {
    const r = await api('/api/listen-together/match/cancel', { method: 'POST', body: '{}' });
    if (r && r.ok) { toast('已取消随机匹配', 'ok'); addLog('一起听：随机匹配已取消', 'info', 'listen'); }
    else toast((r && r.error) || '取消随机匹配失败', 'err');
  } finally { if (btn) btn.disabled = false; }
}

async function ltJoin() {
  const input = $('ltLink');
  const link = (input && input.value || '').trim();
  if (!link) { toast('先粘贴好友发来的邀请链接', 'err'); return; }
  const btn = $('ltJoin'); if (btn) btn.disabled = true;
  try {
    const r = await api('/api/listen-together/join', { method: 'POST', body: JSON.stringify({ link }) });
    if (r && r.ok) {
      lt.state = r.data; ltOnState(r.data); ltRender();
      addLog(`已加入一起听房间：${r.data.roomId}`, 'ok', 'listen');
    } else {
      toast((r && r.error) || '加入房间失败', 'err');
    }
  } finally { if (btn) btn.disabled = false; }
}

/** 点多人房邀请条目：直接调 /multi/join（roomId + inviterUid），成功后与 ltJoin 同一渲染路径 */
async function ltJoinMultiInvite(inv) {
  const roomId = String((inv && inv.roomId) || '');
  const inviterUid = String((inv && inv.inviterUid) || '');
  if (!roomId || !/^\d{1,24}$/.test(inviterUid)) { toast('这条多人房邀请缺少房间号或邀请人 uid', 'err'); return; }
  const btn = $('ltJoin'); if (btn) btn.disabled = true;
  try {
    const r = await api('/api/listen-together/multi/join', { method: 'POST', body: JSON.stringify({ roomId, inviterUid }) });
    if (r && r.ok) {
      lt.state = r.data; ltOnState(r.data); ltRender();
      addLog(`已加入多人一起听房间：${r.data.roomId}`, 'ok', 'listen');
    } else {
      toast((r && r.error) || '加入多人房失败', 'err');
    }
  } finally { if (btn) btn.disabled = false; }
}

async function ltLeave() {
  const btn = $('ltLeave'); if (btn) btn.disabled = true;
  try {
    const r = await api('/api/listen-together/leave', { method: 'POST', body: JSON.stringify({}) });
    addLog('已退出一起听房间', 'info', 'listen');
    if (r && r.data && r.data.warning) toast(r.data.warning, 'warn');
    await ltLoad();
  } finally { if (btn) btn.disabled = false; }
}

async function ltCopyLink() {
  const input = $('ltInviteLink');
  const link = (input && input.value) || (lt.state && lt.state.inviteLink) || '';
  if (!link) { toast('还没有邀请链接', 'err'); return; }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(link);
    else { input.focus(); input.select(); document.execCommand('copy'); }
    toast('邀请链接已复制，发给好友即可一起听', 'ok');
  } catch (e) {
    toast('复制失败，请手动选择链接复制', 'warn');
  }
}

// ---------- 私信邀请（只渲染结构化结果；全部用 textContent，不拼 HTML）----------
function ltShortRoom(roomId) {
  const s = String(roomId || '');
  return s.length > 10 ? `${s.slice(0, 10)}…` : s;
}

/** 把扫描到的双人邀请还原成官方网页长链（交给现有 ltJoin 流程） */
function ltInviteLinkOf(inv) {
  const q = new URLSearchParams();
  if (inv && inv.songId) q.set('songId', String(inv.songId));
  q.set('roomId', String((inv && inv.roomId) || ''));
  q.set('inviterId', String((inv && inv.inviterUid) || ''));
  return `https://st.music.163.com/listen-together/share/?${q.toString()}`;
}

function ltRenderInvites() {
  const s = lt.state || {};
  const box = $('ltInvitesBox');
  const list = $('ltInvitesList');
  const btn = $('ltScanInvites');
  if (btn) {
    btn.disabled = !!lt.invitesBusy;
    btn.textContent = lt.invitesBusy ? '扫描中…' : '扫描私信';
  }
  if (!box || !list) return;
  if (!s.enabled) { box.style.display = 'none'; return; }
  box.style.display = '';
  list.textContent = '';
  const addMsg = (text, cls) => {
    const div = document.createElement('div');
    div.className = cls || 'lt-invites__msg';
    div.textContent = text;
    list.appendChild(div);
  };
  if (lt.invitesErr) addMsg(lt.invitesErr, 'lt-err');
  if (lt.invitesBusy && !Array.isArray(lt.invites)) { addMsg('正在读取最近联系人的私信邀请…'); return; }
  if (!Array.isArray(lt.invites)) {
    addMsg('点「扫描私信」查找最近联系人发来的邀请（只读，不保存私信原文）');
    return;
  }
  if (!lt.invites.length) {
    if (!lt.invitesErr) addMsg('最近私信里没找到一起听邀请（只扫描最近 5 个联系人、近 7 天的私信）');
    return;
  }
  lt.invites.forEach((inv) => {
    if (!inv || !inv.roomId) return;
    const when = inv.time ? fmtTime(inv.time) : '';
    if (inv.kind === 'multi') {
      // 多人房邀请：可点击直接加入（/multi/join：roomId + inviterUid）
      const mb = document.createElement('button');
      mb.type = 'button';
      mb.className = 'lt-invite-item';
      mb.title = '点击加入多人一起听房间';
      mb.textContent = `多人房邀请 · 房间 ${ltShortRoom(inv.roomId)} · 邀请人 ${inv.inviterUid || ''}${when ? ` · ${when}` : ''} · 点击加入`;
      mb.addEventListener('click', () => ltJoinMultiInvite(inv));
      list.appendChild(mb);
      return;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lt-invite-item';
    b.title = '点击填入邀请链接并加入';
    b.textContent = `双人房邀请 · 房间 ${ltShortRoom(inv.roomId)} · 邀请人 ${inv.inviterUid || ''}${when ? ` · ${when}` : ''}`;
    b.addEventListener('click', () => {
      const input = $('ltLink');
      if (input) input.value = ltInviteLinkOf(inv);
      ltJoin();
    });
    list.appendChild(b);
  });
}

async function ltScanInvites() {
  if (lt.invitesBusy) return;
  lt.invitesBusy = true;
  lt.invitesErr = '';
  ltRenderInvites();
  try {
    const r = await api('/api/listen-together/invitations', {}, 30000);
    if (r && r.ok) {
      const d = r.data || {};
      lt.invites = Array.isArray(d.invites) ? d.invites : [];
      if (Array.isArray(d.warnings) && d.warnings.length) toast(d.warnings[0], 'warn');
      addLog(`私信邀请扫描完成：扫描 ${Number(d.scannedContacts) || 0} 个联系人 / ${Number(d.scannedMessages) || 0} 条私信，找到 ${lt.invites.length} 条邀请`, 'info', 'listen');
    } else {
      lt.invitesErr = (r && r.error) || '扫描私信失败';
      toast(lt.invitesErr, 'err');
    }
  } catch (e) {
    lt.invitesErr = (e && e.message) || '扫描私信失败';
    toast(lt.invitesErr, 'err');
  } finally {
    lt.invitesBusy = false;
    ltRenderInvites();
  }
}

// ---------- 多人房队列 / 歌曲操作 ----------
function ltSongLabel(it) {
  if (!it) return '';
  const title = it.title || (it.songId ? `歌曲 ${it.songId}` : '未知歌曲');
  return it.artistName ? `${title} - ${it.artistName}` : title;
}

/** 多人房视图：优先 /multi/status 结果（lt.multi），队列优先 /multi/queue（lt.queue）；不阻塞主渲染 */
async function ltLoadMulti() {
  try {
    const r = await api('/api/listen-together/multi/status');
    if (r && r.ok && r.data && r.data.kind === 'multi') { lt.multi = r.data; ltRender(); ltRenderMulti(); }
  } catch (e) { /* 忽略：multi-state 事件会补 */ }
  ltLoadQueue();
}

/** 多人房队列（待播 / 已播）；接口失败时由服务端降级为快照，这里只负责展示 */
async function ltLoadQueue() {
  if (lt.queueBusy) return;
  const s = lt.state || {};
  if (!s.connected || s.kind !== 'multi') return;
  lt.queueBusy = true;
  try {
    const r = await api('/api/listen-together/multi/queue');
    if (r && r.ok && r.data) { lt.queue = r.data; }
    else if (r && (r.code === 'ELT_EXPIRED' || r.code === 'ELT_NO_ROOM' || r.code === 'ELT_LOGIN')) { ltLoad(); }
    ltRenderMulti();
  } catch (e) { ltRenderMulti(); }
  finally { lt.queueBusy = false; }
}

function ltRenderMulti() {
  const box = $('ltMultiBox');
  if (!box) return;
  const s = lt.state || {};
  if (!s.connected || s.kind !== 'multi') { box.style.display = 'none'; return; }
  box.style.display = '';
  const q = lt.queue || {};
  const mv = lt.multi || {};
  const nowEl = $('ltMultiNow');
  if (nowEl) {
    nowEl.textContent = '';
    const cur = q.current || mv.current || null;
    if (cur && (cur.songId || cur.title)) {
      nowEl.appendChild(document.createTextNode('正在播放：'));
      const b = document.createElement('b'); b.textContent = ltSongLabel(cur); nowEl.appendChild(b);
    } else {
      nowEl.appendChild(document.createTextNode('还没有正在播放的歌'));
    }
    const extra = [];
    if (mv.waitSongCount != null) extra.push(`待播 ${mv.waitSongCount} 首`);
    if (mv.playingSongZanCnt != null) extra.push(`点赞 ${mv.playingSongZanCnt}`);
    if (mv.onlineNums != null) extra.push(`在线 ${mv.onlineNums} 人`);
    if (extra.length) nowEl.appendChild(document.createTextNode(` · ${extra.join(' · ')}`));
    if (q.source === 'snapshot') nowEl.appendChild(document.createTextNode('（队列接口暂不可用，显示房间快照）'));
  }
  const waitItems = Array.isArray(q.wait) ? q.wait : (Array.isArray(mv.nextSongs) ? mv.nextSongs : []);
  const playedItems = Array.isArray(q.played) ? q.played : [];
  ltRenderSongList($('ltMultiWait'), waitItems, '待播列表是空的，点「推歌」把本机正在播放的网易云歌曲加进来', true);
  ltRenderSongList($('ltMultiPlayed'), playedItems, '还没有已播记录', false);
}

function ltRenderSongList(el, items, emptyText, withOps) {
  if (!el) return;
  el.textContent = '';
  if (!items.length) {
    const d = document.createElement('div'); d.className = 'lt-multi__msg'; d.textContent = emptyText; el.appendChild(d);
    return;
  }
  items.forEach((it) => {
    if (!it) return;
    const row = document.createElement('div'); row.className = 'lt-multi__item';
    const t = document.createElement('span'); t.className = 'lt-multi__title';
    t.textContent = ltSongLabel(it); t.title = t.textContent;
    row.appendChild(t);
    if (withOps) {
      const mk = (label, title, operate) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'lt-multi__act'; b.textContent = label; b.title = title;
        b.addEventListener('click', () => ltMultiOperate(operate, it));
        return b;
      };
      row.appendChild(mk('切歌', '把这首歌切为当前播放', 4));
      row.appendChild(mk('点赞', '给这首歌点赞', 3));
      row.appendChild(mk('置顶', '把这首歌置顶', 2));
      row.appendChild(mk('移除', '把这首歌从待播移除', 7));
    }
    el.appendChild(row);
  });
}

async function ltMultiOperate(operate, item) {
  const s = lt.state || {};
  if (!s.connected || s.kind !== 'multi') return;
  const body = { operate };
  if (item) {
    if (item.songId !== undefined && item.songId !== null && item.songId !== '') body.songId = String(item.songId);
    if (item.bizId !== undefined && item.bizId !== null && item.bizId !== '') body.bizId = String(item.bizId);
  }
  try {
    const r = await api('/api/listen-together/multi/operate', { method: 'POST', body: JSON.stringify(body) });
    if (r && r.ok) {
      const d = r.data || {};
      addLog(`多人房操作成功：${d.name || operate}`, 'ok', 'listen');
      ltLoadQueue();
    } else {
      toast((r && r.error) || '操作失败', 'err');
      if (r && (r.code === 'ELT_EXPIRED' || r.code === 'ELT_LOGIN')) ltLoad();
    }
  } catch (e) { toast(`操作失败：${(e && e.message) || e}`, 'err'); }
}

// ---------- 房间聊天（双人房 / 多人房共用；全部 createElement / textContent）----------
function ltChatPush(m) {
  if (!m || m.kind !== 'text' || typeof m.text !== 'string' || !m.text) return false;
  const arr = lt.chat.messages;
  const id = m.id ? String(m.id) : '';
  const t = Number(m.sendTime) || 0;
  const dup = arr.some((x) => {
    if (id && x.id && String(x.id) === id) return true;
    // HTTP 发送的本机占位（own-<at>）与随后回显/历史里的同一条消息：同发送者 + 同文本 + 60s 内视为同一条
    if ((x.own || m.own) && x.text === m.text && String(x.sendUid || '') === String(m.sendUid || '')
      && Math.abs((Number(x.sendTime) || 0) - t) < 60000) return true;
    return false;
  });
  if (dup) return false;
  arr.push(m);
  arr.sort((a, b) => (Number(a.sendTime) || 0) - (Number(b.sendTime) || 0));
  if (arr.length > 200) arr.splice(0, arr.length - 200);
  return true;
}

function ltRenderChat() {
  const list = $('ltChatList');
  if (!list) return;
  const s = lt.state || {};
  list.textContent = '';
  if (!s.enabled || !s.connected) return;
  const msgs = lt.chat.messages;
  if (!msgs.length) {
    const d = document.createElement('div'); d.className = 'lt-chat__empty';
    d.textContent = lt.chat.loading ? '正在读取聊天记录…' : '还没有聊天消息，说点什么吧（最多 100 字）';
    list.appendChild(d);
    return;
  }
  msgs.forEach((m) => {
    const row = document.createElement('div');
    row.className = 'lt-chat__msg' + (m.own ? ' lt-chat__msg--own' : '');
    const who = document.createElement('span'); who.className = 'lt-chat__who';
    const uid = String(m.sendUid || '');
    who.textContent = m.own ? '我' : (m.nickname || (uid ? `用户 ${uid.slice(0, 6)}…` : '对方'));
    row.appendChild(who);
    row.appendChild(document.createTextNode(String(m.text || '')));
    const t = Number(m.sendTime) || 0;
    if (t > 0) {
      const tm = document.createElement('span'); tm.className = 'lt-chat__time'; tm.textContent = fmtClock(t / 1000);
      row.appendChild(tm);
    }
    list.appendChild(row);
  });
  list.scrollTop = list.scrollHeight;
}

function ltRenderChatStatus() {
  const el = $('ltChatStatus');
  if (!el) return;
  const s = lt.state || {};
  if (!s.enabled) { el.textContent = '已关闭'; el.className = 'lt-chat__status warn'; return; }
  if (!s.connected) { el.textContent = '未连接'; el.className = 'lt-chat__status'; return; }
  const st = lt.chatStatus || lt.imStatus || s.imStatus || {};
  if (st.enabled === false) { el.textContent = '聊天已关闭（设置 → 一起听）'; el.className = 'lt-chat__status warn'; return; }
  const stateLabel = { connected: '已连接', connecting: '连接中…', reconnecting: '重连中…', fallback: '降级模式', disabled: '已关闭', idle: '未连接' };
  let text = stateLabel[st.state] || st.state || '未连接';
  if (st.state === 'connected') text = `已连接 · ${st.mode === 'sdk' ? 'IM 长连接' : 'HTTP'}`;
  else if (st.state === 'fallback' || st.fallback) {
    text = (s.kind === 'multi') ? '降级模式 · 历史轮询 + HTTP 发送' : '降级模式 · HTTP 发送';
  } else if (st.state === 'reconnecting') {
    text = `重连中…（第 ${Number(st.reconnectAttempt) || 1} 次）` + (s.kind === 'multi' ? ' · 历史轮询兜底' : '');
  }
  el.textContent = text;
  el.className = 'lt-chat__status' + (st.state === 'connected' ? ' on' : ((st.state === 'fallback' || st.state === 'disabled') ? ' warn' : ''));
}

async function ltLoadChat() {
  const s = lt.state || {};
  if (!s.connected) return;
  const key = ltRoomKeyOf(s);
  lt.chat.loading = true;
  ltRenderChat();
  try {
    const r = await api('/api/listen-together/chat/history?limit=50');
    if (ltRoomKeyOf(lt.state || {}) !== key) return;
    const msgs = (r && r.data && Array.isArray(r.data.messages)) ? r.data.messages : [];
    msgs.forEach((m) => ltChatPush(m));
  } catch (e) { /* 忽略：聊天历史失败不阻塞房间 */ }
  finally {
    if (ltRoomKeyOf(lt.state || {}) === key) { lt.chat.loading = false; ltRenderChat(); }
  }
}

async function ltChatSend() {
  const input = $('ltChatInput');
  const text = ((input && input.value) || '').trim();
  if (!text) { toast('先输入聊天内容', 'err'); return; }
  if (text.length > 100) { toast('消息最多 100 字', 'err'); return; }
  if (lt.chat.busy) return;
  lt.chat.busy = true;
  const btn = $('ltChatSend'); if (btn) btn.disabled = true;
  try {
    const r = await api('/api/listen-together/chat/send', { method: 'POST', body: JSON.stringify({ text }) });
    if (r && r.ok) {
      // 成功才清空输入框；失败保留草稿
      if (input) input.value = '';
      const d = r.data || {};
      addLog(`聊天已发送（${d.via === 'sdk' ? 'IM 长连接' : 'HTTP'}）`, 'ok', 'listen');
      if (d.via !== 'sdk' && (lt.state || {}).kind === 'multi') ltLoadChat(); // HTTP 发送无回显：读历史对账
    } else {
      toast(((r && r.error) || '发送失败') + '（草稿已保留）', 'err');
    }
  } catch (e) {
    toast(`发送失败（草稿已保留）：${(e && e.message) || e}`, 'err');
  } finally { lt.chat.busy = false; if (btn) btn.disabled = false; }
}

// ---------- 邀请好友：拼当前房间邀请长链 → 私信文本发给指定 uid ----------
async function ltInviteSend() {
  const input = $('ltInviteUid');
  const uid = ((input && input.value) || '').trim();
  if (!/^\d{1,24}$/.test(uid)) { toast('请输入纯数字的好友 uid（可点「最近联系人」选）', 'err'); return; }
  const btn = $('ltInviteSend'); if (btn) btn.disabled = true;
  try {
    const r = await api('/api/listen-together/invite/send', { method: 'POST', body: JSON.stringify({ uid }) });
    if (r && r.ok) {
      const d = r.data || {};
      toast(`已把${d.kind === 'multi' ? '多人房' : ''}邀请链接发给 uid ${d.uid || uid}`, 'ok');
      addLog(`已发送一起听邀请（私信文本）→ uid ${d.uid || uid}`, 'ok', 'listen');
    } else {
      toast((r && r.error) || '发送邀请失败', 'err');
    }
  } finally { if (btn) btn.disabled = false; }
}

async function ltLoadContacts() {
  if (lt.chat.contactsBusy) return;
  const listEl = $('ltInviteContactsList');
  lt.chat.contactsBusy = true;
  if (listEl) {
    listEl.textContent = '';
    listEl.style.display = '';
    const d = document.createElement('div'); d.className = 'lt-invites__msg'; d.textContent = '正在读取最近联系人…';
    listEl.appendChild(d);
  }
  try {
    const r = await api('/api/listen-together/invite/contacts', {}, 20000);
    if (r && r.ok && r.data && Array.isArray(r.data.contacts)) {
      lt.chat.contacts = r.data.contacts;
    } else {
      lt.chat.contacts = null;
      toast((r && r.error) || '读取最近联系人失败', 'err');
    }
  } catch (e) {
    lt.chat.contacts = null;
    toast('读取最近联系人失败', 'err');
  } finally {
    lt.chat.contactsBusy = false;
    ltRenderContacts();
  }
}

function ltRenderContacts() {
  const listEl = $('ltInviteContactsList');
  if (!listEl) return;
  listEl.textContent = '';
  listEl.style.display = '';
  const contacts = Array.isArray(lt.chat.contacts) ? lt.chat.contacts : null;
  if (!contacts) { listEl.style.display = 'none'; return; }
  if (!contacts.length) {
    const d = document.createElement('div'); d.className = 'lt-invites__msg'; d.textContent = '最近没有可邀请的私信联系人';
    listEl.appendChild(d);
    return;
  }
  contacts.forEach((c) => {
    if (!c || !c.uid) return;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'lt-invite-item';
    b.textContent = `${c.nickname || '（无昵称）'} · uid ${c.uid}`;
    b.title = '点击填入好友 uid，再点「邀请好友」发送邀请链接';
    b.addEventListener('click', () => {
      const input = $('ltInviteUid');
      if (input) { input.value = String(c.uid); input.focus(); }
      listEl.style.display = 'none';
    });
    listEl.appendChild(b);
  });
}

function bindListenTogether() {
  const bind = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
  bind('pbLt', ltToggle);
  bind('ltClose', () => { lt.open = false; const p = $('ltPanel'); if (p) p.style.display = 'none'; });
  bind('ltCreate', ltCreate);
  bind('ltCreateMulti', ltCreateMulti);
  bind('ltJoin', ltJoin);
  bind('ltLeave', ltLeave);
  bind('ltPush', ltPush);
  bind('ltSyncPlaylist', ltSyncPlaylist);
  bind('ltMatchStart', ltMatchStart);
  bind('ltMatchCancel', ltMatchCancel);
  bind('ltCopy', ltCopyLink);
  bind('ltScanInvites', ltScanInvites);
  bind('ltMultiAdd', () => ltMultiOperate(1, null));
  bind('ltMultiRefresh', ltLoadQueue);
  bind('ltChatSend', ltChatSend);
  bind('ltInviteSend', ltInviteSend);
  bind('ltInviteContacts', ltLoadContacts);
  const linkInput = $('ltLink');
  if (linkInput) linkInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') ltJoin(); });
  const chatInput = $('ltChatInput');
  if (chatInput) chatInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) ltChatSend(); });
  const uidInput = $('ltInviteUid');
  if (uidInput) uidInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') ltInviteSend(); });
  ltConnectEvents();
  ltLoad();
}

function bindPreview() {
  const bind = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
  bind('pbToggle', () => {
    if (!pv.sid) { toast('还没有可播放的歌，点列表里的 ▶ 试听', 'err'); return; }
    const wantPause = pv.playing;
    pvControl(wantPause ? 'pause' : 'resume').then((r) => {
      if (r && r.ok) {
        pv.playing = r.data && r.data.playing !== undefined ? r.data.playing : !pv.playing;
        pv.anchorMs = pvNow();
        pv.anchorAt = Date.now();
        setPbIcon(pv.playing);
        markPlayingRow();
        return;
      }
      // 恢复失败（会话失效 / 直链过期 / ffplay 起不来）：整首重新起播一次
      if (!wantPause && pv.song) {
        toast('恢复失败，正在重新起播…', 'warn');
        pvPlay(pv.song).catch(() => {});
      } else if (!wantPause) {
        toast((r && r.error) || '恢复失败了，请重新点歌', 'err');
      }
    });
  });
  bind('pbClose', () => pvStop());
  bind('pbNext', () => pvNext(1));
  bind('pbPrev', () => pvNext(-1));
  // 点封面（静态图或动图都算）→ 大图浮层；没有动态封面时浮层里给「抓取」按钮
  bind('pbCover', openCoverStage);
  bind('pbCoverVid', openCoverStage);
  bind('coverStageFetch', fetchDynCoverForStage);
  const stage = $('coverStage');
  if (stage) {
    stage.addEventListener('click', (e) => {
      // 点视频/按钮之外的任何地方都关掉（和对话框的习惯一致）
      if (e.target === stage || e.target.classList.contains('cover-stage__tip')) closeCoverStage();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeCoverStage();
  });

  // 音量：滑块 + 静音；改动同步给后端 → ffplay + AMLL Player
  pvLoadVolume();
  const volSlider = $('pbVol');
  if (volSlider) {
    volSlider.addEventListener('input', () => {
      pv.muted = false;
      pvApplyVolume(Number(volSlider.value) / 100, { silent: true });
      pvPushVolume();
    });
    volSlider.addEventListener('change', () => pvPushVolume());
  }
  bind('pbMute', () => {
    pv.muted = !pv.muted;
    pvApplyVolume(pv.volume);
    pvPushVolume();
  });
  bind('btnAmllTest', async () => {
    const r = await api('/api/preview/amll/test', { method: 'POST' });
    if (r.ok) addLog('已向 AMLL Player 发送一条测试状态', 'ok', 'amll');
    else addLog('AMLL 测试失败：' + r.error, 'err', 'amll');
    refreshAmllState();
  });
  bind('btnAmllReconnect', async () => {
    const url = ($('cfgAmllUrl') && $('cfgAmllUrl').value || '').trim();
    const r = await api('/api/preview/amll/reconnect', {
      method: 'POST',
      body: JSON.stringify(url ? { url } : {}),
    });
    if (r.ok) addLog(`AMLL 已开始重连：${r.data.url}`, 'ok', 'amll');
    else addLog('AMLL 重连失败：' + r.error, 'err', 'amll');
    setTimeout(refreshAmllState, 1200);
  });
  const seek = $('pbSeek');
  if (seek) {
    seek.addEventListener('input', () => {
      const dur = pv.durationMs || 0;
      if (dur) $('pbCur').textContent = fmtClock((Number(seek.value) / 1000) * dur / 1000);
    });
    seek.addEventListener('change', () => {
      const dur = pv.durationMs || 0;
      if (!dur) return;
      const ms = (Number(seek.value) / 1000) * dur;
      pv.anchorMs = ms;
      pv.anchorAt = Date.now();
      pvRender();
      pvControl('seek', { positionMs: Math.round(ms) });
    });
  }
  pvConnectEvents();
  refreshAmllState();
}

// ---------- 启动 ----------
initTheme();
// 配色方案：先按 localStorage 缓存涂一遍（开屏脚本已经涂了），再拉服务端配置校准
loadWebSchemes();
bind();
bindPreview();
bindListenTogether();
connectEvents();
// 恢复上次用的搜索平台（跨刷新记住，不用每次重新点）
try {
  const lastSrc = localStorage.getItem('nm.source');
  if (lastSrc && PLATFORM_LABEL[lastSrc]) setSource(lastSrc);
} catch (e) { /* 忽略 */ }
checkLogin();
checkQishuiLogin();
checkHealth();
loadFiles();
loadBackground();
loadDownloadSources();
refreshLxLocal();
setInterval(checkHealth, 30000);
