/* 工具箱（public/js/toolbox.js）
 * 维护工具（专辑整理 / 文件完整性 / 歌词体检与修复）、音乐库管理（重复检测 / 批量重命名 / 歌单导出）、
 * 订阅追更、配置备份导入导出、定时调度状态 —— 全部走 /api/maintenance/*、/api/library/*、/api/subscriptions*、
 * /api/scheduler/*、/api/config/export|import、/api/backup(s)。
 * 独立脚本，不改 app.js；只用 core.js 暴露的 api / apiUrl / esc / toast。
 */
(function () {
  'use strict';
  if (typeof document === 'undefined') return;
  const $ = (id) => document.getElementById(id);
  const TABS = [
    ['maint', '维护工具'],
    ['library', '音乐库管理'],
    ['subs', '订阅追更'],
    ['backup', '备份迁移'],
    ['sched', '定时调度'],
  ];

  function injectStyle() {
    if ($('tbStyle')) return;
    const st = document.createElement('style');
    st.id = 'tbStyle';
    st.textContent = `
.tb-tabs{display:flex;gap:6px;flex-wrap:wrap;padding:0 20px 12px;border-bottom:1px solid var(--md-outline-variant,#ccc4)}
.tb-tab{padding:6px 12px;border-radius:999px;border:1px solid var(--md-outline-variant,#ccc4);background:transparent;color:inherit;cursor:pointer;font-size:13px}
.tb-tab.active{background:var(--md-primary,#6750a4);color:#fff;border-color:transparent}
.tb-pane{display:none}.tb-pane.active{display:block}
.tb-box{border:1px solid var(--md-outline-variant,#ccc4);border-radius:12px;padding:12px 14px;margin-bottom:12px}
.tb-box h4{margin:0 0 8px;font-size:14px}
.tb-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px}
.tb-row input[type=text],.tb-row input[type=number],.tb-row select{min-width:120px;flex:1;padding:6px 8px;border-radius:8px;border:1px solid var(--md-outline-variant,#ccc4);background:transparent;color:inherit}
.tb-row label{font-size:13px;display:inline-flex;align-items:center;gap:4px}
.tb-out{white-space:pre-wrap;word-break:break-all;font-family:ui-monospace,Consolas,monospace;font-size:12px;max-height:260px;overflow:auto;background:rgba(127,127,127,.08);border-radius:8px;padding:8px 10px;margin-top:8px}
.tb-out:empty{display:none}
.tb-item{display:flex;justify-content:space-between;gap:8px;align-items:center;padding:6px 0;border-bottom:1px dashed var(--md-outline-variant,#ccc4);font-size:13px}
.tb-item:last-child{border-bottom:none}
.tb-muted{opacity:.7;font-size:12px}
.tb-ok{color:#1b8a3a}.tb-bad{color:#c0392b}
`;
    document.head.appendChild(st);
  }

  function buildDialog() {
    const wrap = document.createElement('div');
    wrap.className = 'md-dialog-wrap';
    wrap.id = 'toolboxModal';
    wrap.style.display = 'none';
    wrap.innerHTML = `
<div class="md-dialog md-dialog--wide" role="dialog" aria-modal="true" aria-label="工具箱">
  <div class="md-dialog__head">
    <div class="md-dialog__title"><svg class="ic"><use href="#i-folder"/></svg><h2>工具箱</h2></div>
    <button class="md-iconbtn md-iconbtn--sm" id="tbClose" aria-label="关闭"><svg class="ic"><use href="#i-close"/></svg></button>
  </div>
  <div class="tb-tabs" id="tbTabs">${TABS.map(([k, t], i) => `<button type="button" class="tb-tab${i === 0 ? ' active' : ''}" data-tb="${k}">${t}</button>`).join('')}</div>
  <div class="md-dialog__body">
    <!-- 维护工具 -->
    <div class="tb-pane active" data-pane="maint">
      <div class="tb-box">
        <h4>专辑整理 <span class="tb-muted">tools/album-organize · 把散装的歌手目录整理成「专辑文件夹 + 正确标签」</span></h4>
        <div class="tb-row"><input type="text" id="tbOrgDir" placeholder="待整理目录（如 周杰伦 的歌手文件夹，绝对路径或相对下载目录）"><input type="text" id="tbOrgArtist" placeholder="歌手名" style="max-width:150px"><input type="number" id="tbOrgArtistId" placeholder="歌手 id（可选）" style="max-width:130px"></div>
        <div class="tb-row">
          <label><input type="checkbox" id="tbOrgApply"> 真改（apply；不勾=只出方案）</label>
          <label><input type="checkbox" id="tbOrgKeepNames"> 不改文件名</label>
          <label><input type="checkbox" id="tbOrgNoTag"> 只移动</label>
          <label><input type="checkbox" id="tbOrgNoMove"> 只改标签</label>
          <label><input type="checkbox" id="tbOrgRefresh"> 重拉官方缓存</label>
          <button class="md-btn md-btn--tonal md-btn--sm" id="tbOrgRun">运行专辑整理</button>
        </div>
      </div>
      <div class="tb-box">
        <h4>文件完整性检测 <span class="tb-muted">tools/file-integrity · 抽样 / 整段解码，找损坏的音频</span></h4>
        <div class="tb-row"><input type="text" id="tbIntDir" placeholder="待检测目录"><label><input type="checkbox" id="tbIntDeep"> 整段解码（deep，慢）</label><button class="md-btn md-btn--tonal md-btn--sm" id="tbIntRun">开始检测</button></div>
      </div>
      <div class="tb-box">
        <h4>歌词体检 / 修复 <span class="tb-muted">tools/lrc-audit + lrc-fix · 体检只读；修复默认 dry-run，改前自动备份</span></h4>
        <div class="tb-row"><input type="text" id="tbLrcDir" placeholder="音乐目录（歌词体检用）"><button class="md-btn md-btn--tonal md-btn--sm" id="tbLrcAuditRun">歌词体检</button></div>
        <div class="tb-row"><input type="text" id="tbLrcPlan" placeholder="体检清单路径（留空 = data 下最新一份）"><select id="tbLrcOnly"><option value="all">全部问题</option><option value="bom">只去 BOM</option><option value="credits">只剥署名行</option><option value="promo">只剥广告行</option><option value="overflow">只丢越界行</option><option value="dup">只去重</option></select><label><input type="checkbox" id="tbLrcApply"> 真改（apply）</label><button class="md-btn md-btn--tonal md-btn--sm" id="tbLrcFixRun">按清单修复</button></div>
        <div class="tb-out" id="tbMaintOut"></div>
      </div>
    </div>

    <!-- 音乐库管理 -->
    <div class="tb-pane" data-pane="library">
      <div class="tb-box">
        <h4>重复文件检测 <span class="tb-muted">大小 + SHA-1；列出的同组文件内容完全相同</span></h4>
        <div class="tb-row"><button class="md-btn md-btn--tonal md-btn--sm" id="tbDupRun">检测重复文件</button></div>
      </div>
      <div class="tb-box">
        <h4>批量重命名 <span class="tb-muted">只改文件名不换目录；连带 .lrc 与动态封面；同步更新音乐库</span></h4>
        <div class="tb-row"><input type="text" id="tbRenTpl" placeholder="模板（默认取配置 filenameTemplate，如 {artist} - {title}）"><button class="md-btn md-btn--tonal md-btn--sm" id="tbRenPreview">预览方案</button><button class="md-btn md-btn--filled md-btn--sm" id="tbRenApply">执行重命名</button></div>
      </div>
      <div class="tb-box">
        <h4>导出歌单 <span class="tb-muted">写到 下载目录/_playlists/，路径为相对路径</span></h4>
        <div class="tb-row"><input type="text" id="tbPlName" placeholder="歌单文件名（留空自动按时间）"><button class="md-btn md-btn--tonal md-btn--sm" id="tbPlM3u">导出 M3U</button><button class="md-btn md-btn--tonal md-btn--sm" id="tbPlPls">导出 PLS</button><button class="md-btn md-btn--text md-btn--sm" id="tbPlList">查看已导出</button></div>
        <div class="tb-out" id="tbLibOut"></div>
      </div>
    </div>

    <!-- 订阅追更 -->
    <div class="tb-pane" data-pane="subs">
      <div class="tb-box">
        <h4>新增订阅 <span class="tb-muted">收藏歌单 / 关注歌手：定时检查新曲目并自动下载（间隔见 config.subscriptions）</span></h4>
        <div class="tb-row"><select id="tbSubType"><option value="playlist">歌单</option><option value="artist">歌手</option></select><input type="text" id="tbSubId" placeholder="歌单 id 或歌手 id"><input type="text" id="tbSubName" placeholder="备注名（可选）" style="max-width:160px"><button class="md-btn md-btn--filled md-btn--sm" id="tbSubAdd">订阅</button><button class="md-btn md-btn--tonal md-btn--sm" id="tbSubCheckAll">立即检查全部</button></div>
        <div id="tbSubList" class="tb-muted">加载中…</div>
        <div class="tb-out" id="tbSubOut"></div>
      </div>
    </div>

    <!-- 备份迁移 -->
    <div class="tb-pane" data-pane="backup">
      <div class="tb-box">
        <h4>一键备份 <span class="tb-muted">写到 data/backups/：config + 音乐库索引 + 订阅</span></h4>
        <div class="tb-row"><button class="md-btn md-btn--filled md-btn--sm" id="tbBkCreate">备份（脱敏）</button><button class="md-btn md-btn--tonal md-btn--sm" id="tbBkCreateSecret">备份（含凭证）</button><button class="md-btn md-btn--text md-btn--sm" id="tbBkDownload">下载脱敏配置包</button></div>
        <div class="tb-row"><label class="tb-muted">导入备份文件：</label><input type="file" id="tbBkFile" accept=".json,application/json"><label><input type="checkbox" id="tbBkSecrets" checked> 写入包内凭证</label><button class="md-btn md-btn--tonal md-btn--sm" id="tbBkImport">导入</button></div>
        <div id="tbBkList" class="tb-muted"></div>
        <div class="tb-out" id="tbBkOut"></div>
      </div>
    </div>

    <!-- 定时调度 -->
    <div class="tb-pane" data-pane="sched">
      <div class="tb-box">
        <h4>调度器与健康状态 <span class="tb-muted">订阅追更 / 缓存清理（data/cache/audio + data/browser-profile 垃圾）/ 定时自检</span></h4>
        <div class="tb-row"><button class="md-btn md-btn--filled md-btn--sm" id="tbSchedRunAll">全部立即运行</button><button class="md-btn md-btn--tonal md-btn--sm" id="tbSchedRunSubs">订阅追更</button><button class="md-btn md-btn--tonal md-btn--sm" id="tbSchedRunCache">缓存清理</button><button class="md-btn md-btn--tonal md-btn--sm" id="tbSchedRunCheck">定时自检（song-sync）</button><button class="md-btn md-btn--text md-btn--sm" id="tbSchedRefresh">刷新状态</button></div>
        <div class="tb-out" id="tbSchedOut"></div>
      </div>
    </div>
  </div>
  <div class="md-dialog__actions"><span class="tb-muted">快捷入口：设置 → 常规 / 高级 里也有对应开关</span><button class="md-btn md-btn--text" id="tbClose2">关闭</button></div>
</div>`;
    document.body.appendChild(wrap);
    bind();
    return wrap;
  }

  function injectButton() {
    if ($('btnToolbox')) return;
    const actions = document.querySelector('.md-topbar__actions');
    if (!actions) return;
    const btn = document.createElement('button');
    btn.className = 'md-iconbtn';
    btn.id = 'btnToolbox';
    btn.title = '工具箱：维护工具 / 音乐库管理 / 订阅追更 / 备份迁移 / 定时调度';
    btn.textContent = '🧰';
    const ref = $('btnSettings');
    actions.insertBefore(btn, ref || null);
  }

  let wrap = null;
  function open() {
    if (!wrap) wrap = buildDialog();
    wrap.style.display = 'flex';
    switchTab(activeTab);
  }
  function close() { if (wrap) wrap.style.display = 'none'; }
  let activeTab = 'maint';
  function switchTab(k) {
    activeTab = k;
    document.querySelectorAll('#tbTabs .tb-tab').forEach((b) => b.classList.toggle('active', b.dataset.tb === k));
    document.querySelectorAll('#toolboxModal .tb-pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === k));
    if (k === 'subs') loadSubs();
    if (k === 'backup') loadBackups();
    if (k === 'sched') refreshSched();
  }

  const pretty = (o) => { try { return JSON.stringify(o, null, 2); } catch (e) { return String(o); } };
  const out = (id, text, bad) => { const el = $(id); if (!el) return; el.textContent = text; el.style.color = bad ? '#c0392b' : ''; };
  const post = (url, body) => api(url, { method: 'POST', body: JSON.stringify(body || {}) }, 30000);

  // ---------- 维护任务：提交 + 轮询 ----------
  async function pollJob(jobId, outId) {
    for (let i = 0; i < 1800; i++) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 800));
      // eslint-disable-next-line no-await-in-loop
      const r = await api(`/api/maintenance/jobs/${encodeURIComponent(jobId)}`, {}, 15000);
      if (!r || !r.ok) { if (r && r.code === 'ENOENT') { out(outId, '任务记录不存在（服务可能重启过）', true); return; } continue; }
      const j = r.job;
      const head = `[${j.title}] ${j.status} · ${j.ms || 0}ms${j.error ? ` · ${j.error}` : ''}`;
      out(outId, `${head}\n${pretty(j.result || {})}\n${(j.stderr || j.stdout || '').slice(-1500)}`, j.status === 'error');
      if (j.status !== 'running') return;
    }
  }
  async function runMaint(url, body, outId) {
    out(outId, '提交任务…');
    const r = await post(url, body);
    if (!r || !r.ok) { out(outId, `失败：${(r && r.error) || '请求失败'}`, true); return; }
    const job = r.job || {};
    out(outId, `任务 ${job.id} 已启动（${job.title}），等待完成…`);
    if (job.id) await pollJob(job.id, outId);
  }

  function bind() {
    $('tbClose').addEventListener('click', close);
    $('tbClose2').addEventListener('click', close);
    $('toolboxModal').addEventListener('click', (e) => { if (e.target === $('toolboxModal')) close(); });
    document.querySelectorAll('#tbTabs .tb-tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tb)));

    // 维护工具
    $('tbOrgRun').addEventListener('click', () => {
      const p = { dir: $('tbOrgDir').value.trim(), apply: $('tbOrgApply').checked, keepNames: $('tbOrgKeepNames').checked, noTag: $('tbOrgNoTag').checked, noMove: $('tbOrgNoMove').checked, refresh: $('tbOrgRefresh').checked };
      const a = $('tbOrgArtist').value.trim(); const aid = Number($('tbOrgArtistId').value);
      if (a) p.artist = a;
      if (Number.isFinite(aid) && aid > 0) p.artistId = aid;
      if (!p.dir) { out('tbMaintOut', '先填待整理目录', true); return; }
      if (p.apply && !confirm('确认真正执行整理？会移动文件、改写标签并重命名（原文件有备份，但请确认目录正确）。')) return;
      runMaint('/api/maintenance/album-organize', p, 'tbMaintOut');
    });
    $('tbIntRun').addEventListener('click', () => {
      const p = { dir: $('tbIntDir').value.trim(), deep: $('tbIntDeep').checked };
      if (!p.dir) { out('tbMaintOut', '先填待检测目录', true); return; }
      runMaint('/api/maintenance/file-integrity', p, 'tbMaintOut');
    });
    $('tbLrcAuditRun').addEventListener('click', async () => {
      const dir = $('tbLrcDir').value.trim();
      if (!dir) { out('tbMaintOut', '先填音乐目录', true); return; }
      await runMaint('/api/maintenance/lrc-audit', { dir }, 'tbMaintOut');
      const m = /(data[\\/][^\s"]*lrc-plan[^\s"]*\.json|lrc-plan[^\s"]*\.json)/i.exec($('tbMaintOut').textContent || '');
      if (m && !$('tbLrcPlan').value.trim()) $('tbLrcPlan').value = '';
    });
    $('tbLrcFixRun').addEventListener('click', () => {
      const p = { apply: $('tbLrcApply').checked, only: $('tbLrcOnly').value || 'all' };
      const plan = $('tbLrcPlan').value.trim(); if (plan) p.plan = plan;
      if (p.apply && !confirm('确认真正改写歌词文件？原文件会先备份到 data/lrc-backup-<时间>/。')) return;
      runMaint('/api/maintenance/lrc-fix', p, 'tbMaintOut');
    });

    // 音乐库管理
    $('tbDupRun').addEventListener('click', async () => {
      out('tbLibOut', '扫描中（同大小文件要算 SHA-1，曲库大时稍等）…');
      const r = await api('/api/library/duplicates', {}, 120000);
      if (!r || !r.ok) { out('tbLibOut', `失败：${(r && r.error) || '请求失败'}`, true); return; }
      const lines = [`扫描 ${r.scanned} 个文件（其中 ${r.hashed} 个算了 SHA-1），发现 ${r.groupCount} 组重复，可回收约 ${r.wastedMB} MB`];
      (r.groups || []).forEach((g, i) => { lines.push(`\n#${i + 1}  ${g.count} 个 × ${g.sizeMB}MB  sha1=${String(g.sha1).slice(0, 12)}…`); g.files.forEach((f) => lines.push(`   - ${f.rel}  (${f.artist ? f.artist + ' · ' : ''}${f.name})`)); });
      out('tbLibOut', lines.join('\n'));
    });
    $('tbRenPreview').addEventListener('click', () => doRename(false));
    $('tbRenApply').addEventListener('click', () => { if (confirm('确认按模板重命名音乐库里的文件？连带改名 .lrc 与动态封面 sidecar。')) doRename(true); });
    async function doRename(apply) {
      out('tbLibOut', apply ? '重命名中…' : '生成方案中…');
      const p = { apply }; const tpl = $('tbRenTpl').value.trim(); if (tpl) p.template = tpl;
      const r = await post('/api/library/rename', p);
      if (!r || !r.ok) { out('tbLibOut', `失败：${(r && r.error) || '请求失败'}`, true); return; }
      const lines = [`模板：${r.template}　共 ${r.total} 首：可改 ${r.ok} · 已符合 ${r.unchanged} · 冲突 ${r.conflict} · 缺文件 ${r.missing}${r.applied ? ` · 实际改名 ${r.renamed}` : '（预览，未改动）'}`];
      (r.items || []).filter((x) => x.status !== 'unchanged').slice(0, 200).forEach((x) => lines.push(`  [${x.status}] ${x.from}  →  ${x.to}${x.reason ? `  （${x.reason}）` : ''}`));
      out('tbLibOut', lines.join('\n'));
    }
    $('tbPlM3u').addEventListener('click', () => doExport('m3u'));
    $('tbPlPls').addEventListener('click', () => doExport('pls'));
    async function doExport(format) {
      const p = { format }; const name = $('tbPlName').value.trim(); if (name) p.name = name;
      const r = await post('/api/library/export-playlist', p);
      if (!r || !r.ok) { out('tbLibOut', `失败：${(r && r.error) || '请求失败'}`, true); return; }
      out('tbLibOut', `已导出 ${format.toUpperCase()}：${r.count} 首 → ${r.rel}（${r.bytes} 字节）`);
    }
    $('tbPlList').addEventListener('click', async () => {
      const r = await api('/api/library/playlists', {}, 15000);
      if (!r || !r.ok) { out('tbLibOut', `失败：${(r && r.error) || '请求失败'}`, true); return; }
      const list = r.playlists || [];
      out('tbLibOut', list.length ? list.map((p) => `${p.name}　${p.format.toUpperCase()}　${fmtSize(p.size)}　${new Date(p.mtime).toLocaleString()}`).join('\n') : '还没有导出过歌单');
    });

    // 订阅追更
    $('tbSubAdd').addEventListener('click', async () => {
      const p = { type: $('tbSubType').value, targetId: $('tbSubId').value.trim() };
      const n = $('tbSubName').value.trim(); if (n) p.name = n;
      if (!p.targetId) { out('tbSubOut', '填歌单 id 或歌手 id', true); return; }
      out('tbSubOut', '拉取基线曲目中…');
      const r = await post('/api/subscriptions', p);
      if (!r || !r.ok) { out('tbSubOut', `失败：${(r && r.error) || '请求失败'}`, true); return; }
      out('tbSubOut', `${r.existed ? '已更新' : '已订阅'}：${r.item.name}（基线 ${r.baseline} 首，之后只下载新出现的曲目）`);
      $('tbSubId').value = ''; $('tbSubName').value = '';
      loadSubs();
    });
    $('tbSubCheckAll').addEventListener('click', () => doSubCheck(''));
    async function doSubCheck(key) {
      out('tbSubOut', '检查中…');
      const r = await post('/api/subscriptions/check', key ? { key } : {});
      if (!r || !r.ok) { out('tbSubOut', `失败：${(r && r.error) || '请求失败'}`, true); return; }
      const lines = [`检查 ${r.checked} 个订阅，共发现 ${r.newTotal} 首新歌`];
      (r.results || []).forEach((x) => lines.push(`  《${x.name}》 新歌 ${x.newCount} 首${x.taskId ? ` → 已建任务 ${x.taskId}` : ''}${x.error ? ` 错误：${x.error}` : ''}${x.baselineOnly ? ' （首次基线，未入队）' : ''}`));
      out('tbSubOut', lines.join('\n'));
      loadSubs();
    }
    async function loadSubs() {
      const box = $('tbSubList'); if (!box) return;
      const r = await api('/api/subscriptions', {}, 15000);
      if (!r || !r.ok) { box.innerHTML = `<span class="tb-bad">加载失败：${esc((r && r.error) || '')}</span>`; return; }
      const items = r.items || [];
      if (!items.length) { box.innerHTML = '还没有订阅：填一个歌单 id（网易云歌单链接里的 id 参数）或歌手 id 试试。'; return; }
      box.innerHTML = items.map((it) => `<div class="tb-item"><div><b>${esc(it.name)}</b> <span class="tb-muted">${it.type === 'artist' ? '歌手' : '歌单'} ${esc(it.targetId)} · 已知 ${it.knownCount} 首 · 累计新增 ${it.totalNew} · 入队 ${it.totalQueued}${it.lastCheckAt ? ` · 上次检查 ${new Date(it.lastCheckAt).toLocaleString()}` : ' · 尚未检查'}${it.lastError ? ` · <span class="tb-bad">${esc(it.lastError)}</span>` : ''}</span></div><div><button class="md-btn md-btn--text md-btn--sm" data-subs-check="${esc(it.key)}">检查</button><button class="md-btn md-btn--text md-btn--sm" data-subs-del="${esc(it.key)}">取消</button></div></div>`).join('');
      box.querySelectorAll('[data-subs-check]').forEach((b) => b.addEventListener('click', () => doSubCheck(b.dataset.subsCheck)));
      box.querySelectorAll('[data-subs-del]').forEach((b) => b.addEventListener('click', async () => {
        if (!confirm('取消这个订阅？')) return;
        const rr = await api(`/api/subscriptions/${encodeURIComponent(b.dataset.subsDel)}`, { method: 'DELETE' }, 15000);
        out('tbSubOut', rr && rr.ok ? '已取消订阅' : `取消失败：${(rr && rr.error) || ''}`, !(rr && rr.ok));
        loadSubs();
      }));
    }

    // 备份
    $('tbBkCreate').addEventListener('click', () => doBackup(false));
    $('tbBkCreateSecret').addEventListener('click', () => { if (!confirm('含凭证的备份包会把 cookie / token 明文写进 data/backups，请勿随意外传。继续？')) return; doBackup(true); });
    async function doBackup(includeSecrets) {
      out('tbBkOut', '生成中…');
      const r = await post('/api/backup', { includeSecrets });
      if (!r || !r.ok) { out('tbBkOut', `失败：${(r && r.error) || '请求失败'}`, true); return; }
      out('tbBkOut', `已备份 → ${r.rel}（${fmtSize(r.bytes)}）\n${pretty(r.summary || {})}`);
      loadBackups();
    }
    $('tbBkDownload').addEventListener('click', () => { window.location.href = apiUrl('/api/config/export?secrets=0'); });
    $('tbBkImport').addEventListener('click', async () => {
      const f = $('tbBkFile').files && $('tbBkFile').files[0];
      if (!f) { out('tbBkOut', '先选择一个备份 JSON 文件', true); return; }
      let bundle; try { bundle = JSON.parse(await f.text()); } catch (e) { out('tbBkOut', `文件不是合法 JSON：${e.message}`, true); return; }
      if (!confirm('确认导入？配置按块合并、音乐库/订阅只补缺，不会删除本机已有数据。')) return;
      out('tbBkOut', '导入中…');
      const r = await post('/api/config/import', { bundle, withSecrets: $('tbBkSecrets').checked });
      if (!r || !r.ok) { out('tbBkOut', `失败：${(r && r.error) || '请求失败'}`, true); return; }
      out('tbBkOut', `导入完成：配置${r.config ? '已合并' : '未变'} · 音乐库新增 ${r.libraryAdded} 首（跳过 ${r.librarySkipped}）· 订阅新增 ${r.subscriptionsAdded} · 账号新增 ${r.accountsAdded}/${r.biliAccountsAdded}${(r.warnings || []).length ? '\n' + r.warnings.join('\n') : ''}`);
    });
    async function loadBackups() {
      const box = $('tbBkList'); if (!box) return;
      const r = await api('/api/backups', {}, 15000);
      if (!r || !r.ok) { box.textContent = ''; return; }
      const list = r.backups || [];
      box.innerHTML = list.length ? list.map((b) => `<div class="tb-item"><span>${esc(b.name)} <span class="tb-muted">${fmtSize(b.size)} · ${new Date(b.mtime).toLocaleString()}${b.summary ? ` · 音乐库 ${b.summary.libraryCount} 首 · 订阅 ${b.summary.subscriptionCount}${b.summary.includeSecrets ? ' · 含凭证' : ''}` : ''}</span></span></div>`).join('') : '还没有备份文件（data/backups/ 为空）';
    }

    // 定时调度
    $('tbSchedRunAll').addEventListener('click', () => schedRun('all'));
    $('tbSchedRunSubs').addEventListener('click', () => schedRun('subs'));
    $('tbSchedRunCache').addEventListener('click', () => schedRun('cache'));
    $('tbSchedRunCheck').addEventListener('click', () => schedRun('check'));
    $('tbSchedRefresh').addEventListener('click', refreshSched);
    async function schedRun(task) {
      out('tbSchedOut', `运行 ${task} …（定时自检对整个音乐库跑 song-sync，可能要一会儿）`);
      const r = await post('/api/scheduler/run', { task });
      out('tbSchedOut', r && r.ok ? pretty(r) : `失败：${(r && r.error) || '请求失败'}`, !(r && r.ok));
      refreshSched(true);
    }
    async function refreshSched(keepOut) {
      const [s, h] = await Promise.all([api('/api/scheduler/status', {}, 15000), api('/api/health', {}, 20000)]);
      const lines = [];
      if (s && s.ok) {
        const c = s.config || {};
        lines.push(`调度器：${s.enabled ? '启用' : '已关闭'} · 心跳定时器 ${s.timerRunning ? '运行中' : '未启动'} · 正在跑：${(s.running || []).join(', ') || '无'}`);
        lines.push(`间隔：订阅追更 ${c.intervalMin || 0} 分钟 · 缓存清理 ${c.cacheCleanMin || 0} 分钟 · 定时自检 ${c.autoCheckMin || 0} 分钟 · profile 垃圾保留 ${c.profileJunkDays} 天`);
        const na = s.nextAt || {};
        lines.push(`下次：订阅 ${na.subs ? new Date(na.subs).toLocaleString() : '-'} · 清理 ${na.cache ? new Date(na.cache).toLocaleString() : '-'} · 自检 ${na.check ? new Date(na.check).toLocaleString() : '-'}`);
        const st = s.state || {};
        for (const [k, label] of [['lastSubsResult', '上次订阅检查'], ['lastCacheResult', '上次缓存清理'], ['lastCheckResult', '上次自检']]) {
          if (st[k]) lines.push(`${label}（${new Date(st[k].at).toLocaleString()}，${st[k].ms}ms）：${pretty(st[k])}`);
        }
      } else lines.push('调度器状态读取失败');
      if (h && h.ok) {
        const d = h.disk || {}; const a = h.amll || {}; const v = h.vault || {};
        lines.push(`磁盘（${d.path || ''}）：${d.ok ? `剩 ${d.freeGB} GB / 共 ${d.totalGB} GB（已用 ${d.usedPct}%）${d.low ? ' ⚠ ' + d.warn : ''}` : (d.error || '未知')}`);
        lines.push(`AMLL：${a.connected ? '已连接 ' + (a.url || '') : '未连接'}${a.lastError ? '（' + a.lastError + '）' : ''}`);
        lines.push(`凭证保护：${v.backendText || v.backend || '未知'}`);
      }
      if (!keepOut) out('tbSchedOut', lines.join('\n'));
    }
  }

  function boot() {
    injectStyle();
    injectButton();
    const btn = $('btnToolbox');
    if (btn) btn.addEventListener('click', open);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && wrap && wrap.style.display !== 'none') close(); });
    // 首次打开时才建对话框（减轻首屏）
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  // 供调试 / 其他脚本调用
  window.Toolbox = { open, close, switchTab };
})();
