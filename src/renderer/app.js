/**
 * PowerDock 主面板：设备列表 / 历史曲线（可悬停） / 使用统计 / 设置
 * 历史/使用数据量大，按需拉取（切换页签时 + 数据广播到达且页面可见时）
 */
const PALETTE = ['#6EE7A0', '#5AB8FF', '#7BDFF2', '#A3E635', '#F5D76E', '#FFB86B', '#FF6B6B', '#FF8FB1', '#F09CF0', '#B78BFF', '#CBD5E1'];

/** 设备排序：最低电量置顶（快没电的一眼看到），无电量/有线沉底，演示数据永远最后 */
function sortDevices(ds) {
  return [...ds].sort((a, b) => {
    const da = a.via === '演示数据' ? 1 : 0;
    const db = b.via === '演示数据' ? 1 : 0;
    if (da !== db) return da - db;
    const pa = (a.connected && !a.wired && typeof a.percent === 'number' && a.percent >= 0) ? a.percent : 9999;
    const pb = (b.connected && !b.wired && typeof b.percent === 'number' && b.percent >= 0) ? b.percent : 9999;
    return pa - pb;
  });
}
let state = null;
let history = {};
let usage = {};

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ---------- SVG 图标（线性风格，currentColor 随状态变色） ----------
const ICON_PATHS = {
  mouse: '<rect x="7" y="2.5" width="10" height="19" rx="5"/><line x1="12" y1="6.5" x2="12" y2="10.5"/>',
  keyboard: '<rect x="2.5" y="7" width="19" height="10" rx="2"/><line x1="6" y1="10.5" x2="6" y2="10.5"/><line x1="9.5" y1="10.5" x2="9.5" y2="10.5"/><line x1="13" y1="10.5" x2="13" y2="10.5"/><line x1="16.5" y1="10.5" x2="16.5" y2="10.5"/><line x1="7" y1="13.7" x2="17" y2="13.7"/>',
  headset: '<path d="M4.5 14.5v-2.5a7.5 7.5 0 0 1 15 0v2.5"/><rect x="3.5" y="14" width="4" height="6.5" rx="1.8"/><rect x="16.5" y="14" width="4" height="6.5" rx="1.8"/>',
  device: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/><circle cx="12" cy="12" r="2"/>',
};
const BOLT = '<svg class="bolt" viewBox="0 0 24 24"><path d="M13 2L4.5 13.5H11L9.5 22 19 10h-6.5L13 2z"/></svg>';

function icon(type, cls) {
  const path = ICON_PATHS[type] || ICON_PATHS.device;
  return `<svg class="${cls || 'dc-svg'}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
}

// ---------- 启动 ----------
init();

async function init() {
  state = await window.powerdock.getState();
  renderAll();

  window.powerdock.onState((s) => {
    state = s;
    renderAll();
    // 数据广播到达时若正停在历史/统计页，静默刷新对应数据
    const page = document.body.dataset.page;
    if (page === 'history') refreshHistory();
    if (page === 'usage') refreshUsage();
  });

  // 标题栏
  $('#btn-min').onclick = () => window.powerdock.minimize();
  $('#btn-close').onclick = () => window.powerdock.closeWindow();
  $('#btn-rescan').onclick = () => { window.powerdock.rescan(); spinRescan(); };
  $('#btn-manage').onclick = () => switchPage('settings');

  // 页签
  $$('#tabbar button').forEach((b) => b.onclick = () => switchPage(b.dataset.page));

  // 历史图表悬停
  const cv = $('#history-canvas');
  cv.addEventListener('mousemove', (e) => { historyHover(e); });
  cv.addEventListener('mouseleave', () => { historyHover(null); });

  // 设置控件
  buildSwatches('#ui-swatches', 'uiAccent');
  buildSwatches('#float-swatches', 'floatAccent');
  $('#ui-custom').oninput = (e) => window.powerdock.setSettings({ uiAccent: e.target.value });
  $('#float-custom').oninput = (e) => window.powerdock.setSettings({ floatAccent: e.target.value });
  bindSeg('#seg-theme', 'uiTheme');
  bindSeg('#seg-scale', 'floatScale', Number);
  bindSeg('#seg-corner', 'floatCorner', (v) => { window.powerdock.floatCorner(v); return v; });
  bindToggle('t-follow', 'floatFollowUi');
  bindToggle('t-translucent', 'floatTranslucentBg');
  bindToggle('t-edgedock', 'edgeDock');
  bindToggle('t-showwired', 'showWired');
  bindToggle('t-notify', 'notifyEnabled');
  bindToggle('t-demo', 'demoMode');
  bindToggle('t-autostart', 'launchAtLogin');
  $('#th-range').oninput = (e) => {
    $('#th-val').textContent = e.target.value;
    window.powerdock.setSettings({ lowBatteryThreshold: Number(e.target.value) });
  };
  $('#btn-reset-appearance').onclick = () => {
    window.powerdock.setSettings({
      uiTheme: 'dark', uiAccent: '#6EE7A0', floatAccent: '#6EE7A0',
      floatFollowUi: false, floatTranslucentBg: false, floatScale: 100, floatCorner: 'none',
    });
  };
}

let rescanSpinTimer = null;
function spinRescan() {
  $('#btn-rescan').classList.add('spinning');
  clearTimeout(rescanSpinTimer);
  rescanSpinTimer = setTimeout(() => $('#btn-rescan').classList.remove('spinning'), 1500);
}

function switchPage(p) {
  document.body.dataset.page = p;
  $$('.page').forEach((el) => el.classList.toggle('hidden', el.id !== 'page-' + p));
  $$('#tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.page === p));
  $('#page-title').textContent = { devices: '设备电量', history: '电量历史', usage: '使用统计', settings: '设置' }[p];
  if (p === 'history') refreshHistory();
  if (p === 'usage') refreshUsage();
}

async function refreshHistory() {
  history = await window.powerdock.getHistory();
  if (document.body.dataset.page === 'history') drawHistory();
}
async function refreshUsage() {
  usage = await window.powerdock.getUsage();
  if (document.body.dataset.page === 'usage') drawUsage();
}

// ---------- 渲染 ----------
function renderAll() {
  renderAdaptation(state);
  renderDevices();
  renderSettingsControls();
  applyTheme();
}

function applyTheme() {
  const st = state.settings;
  document.body.dataset.theme = st.uiTheme;
  document.documentElement.style.setProperty('--accent', st.uiAccent);
}

function levelClass(percent, th) {
  if (percent <= th) return 'low';
  if (percent <= 50) return 'mid';
  return 'ok';
}

function renderDevices() {
  const list = $('#device-list');
  const ds = sortDevices(state.devices || []);
  list.innerHTML = ds.length ? '' :
    '<div class="note">未发现设备，请点击右上角「刷新」，或在设置中开启演示模式。</div>';
  const th = Number(state.settings.lowBatteryThreshold || 20);
  for (const d of ds) {
    const noBatt = !d.wired && d.connected && (typeof d.percent !== 'number' || d.percent < 0);
    const wired = !!d.wired || (!(typeof d.percent === 'number' && d.percent >= 0) && !noBatt);
    const charging = !!d.charging && !wired && !noBatt;
    const lvl = (!wired && !noBatt && d.connected) ? levelClass(d.percent, th) : '';
    let pctHtml;
    if (wired) pctHtml = '<span class="dc-pct-label">有线</span>';
    else if (noBatt) pctHtml = '<span class="dc-pct-label">未开放</span>';
    else pctHtml = `<span class="dc-pct ${lvl}">${d.percent < 0 ? '--' : d.percent}</span><span class="dc-pct-unit ${lvl}">%</span>${charging ? BOLT : ''}`;
    const fillW = wired ? 100 : (noBatt ? 0 : Math.max(0, Math.min(100, d.percent)));
    const card = document.createElement('div');
    card.className = 'device-card' + (charging ? ' charging' : '') + (lvl === 'low' ? ' is-low' : '');
    card.innerHTML = `
      <div class="dc-icon-chip ${lvl}">${icon(d.type)}</div>
      <div class="dc-main">
        <div class="dc-head">
          <div class="dc-name">${escapeHtml(d.name)}</div>
          <div class="dc-status ${d.connected ? '' : 'off'}">${d.connected ? escapeHtml(d.via || '') : '未连接'}</div>
        </div>
        <div class="dc-body">
          <div class="dc-pct-wrap">${d.connected ? pctHtml : '<span class="dc-pct-label">--</span>'}</div>
          <div class="dc-track"><div class="dc-fill ${lvl}" style="width:${d.connected ? fillW : 0}%;${wired ? 'opacity:.25' : ''}"></div></div>
        </div>
      </div>`;
    list.appendChild(card);
  }
}

function renderSettingsControls() {
  const st = state.settings;
  const map = {
    't-follow': st.floatFollowUi, 't-translucent': st.floatTranslucentBg,
    't-edgedock': !!st.edgeDock, 't-showwired': !!st.showWired,
    't-notify': st.notifyEnabled, 't-demo': st.demoMode, 't-autostart': st.launchAtLogin,
  };
  for (const [id, on] of Object.entries(map)) {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('on', !!on);
  }
  markSeg('#seg-theme', String(st.uiTheme));
  markSeg('#seg-scale', String(st.floatScale));
  markSeg('#seg-corner', String(st.floatCorner));
  $('#th-range').value = st.lowBatteryThreshold;
  $('#th-val').textContent = st.lowBatteryThreshold;
  $('#ui-custom').value = st.uiAccent;
  $('#float-custom').value = st.floatAccent;
  markSwatches('#ui-swatches', st.uiAccent);
  markSwatches('#float-swatches', st.floatAccent);
}

// ---------- 设置控件构建 ----------
function buildSwatches(sel, key) {
  const wrap = $(sel);
  wrap.innerHTML = '';
  for (const c of PALETTE) {
    const s = document.createElement('div');
    s.className = 'swatch';
    s.style.background = c;
    s.dataset.color = c;
    s.onclick = () => window.powerdock.setSettings({ [key]: c });
    wrap.appendChild(s);
  }
}
function markSwatches(sel, color) {
  $$(sel + ' .swatch').forEach((s) => s.classList.toggle('active', s.dataset.color.toLowerCase() === String(color).toLowerCase()));
}
function bindSeg(sel, key, transform = (v) => v) {
  $$(sel + ' button').forEach((b) => b.onclick = () => window.powerdock.setSettings({ [key]: transform(b.dataset.v) }));
}
function markSeg(sel, val) {
  $$(sel + ' button').forEach((b) => b.classList.toggle('active', b.dataset.v === val));
}
function bindToggle(id, key) {
  const el = document.getElementById(id);
  if (el) el.onclick = () => window.powerdock.setSettings({ [key]: !el.classList.contains('on') });
}

// ---------- canvas 高清化 ----------
function prepareCanvas(cv) {
  const dpr = window.devicePixelRatio || 1;
  const cssW = cv.clientWidth || cv.width;
  const cssH = cv.clientHeight || cv.height;
  if (cv.width !== Math.round(cssW * dpr) || cv.height !== Math.round(cssH * dpr)) {
    cv.width = Math.round(cssW * dpr);
    cv.height = Math.round(cssH * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, W: cssW, H: cssH };
}

// ---------- 历史曲线 ----------
let historySeries = [];   // 命中测试用：本帧绘制的各系列数据
let historyGeom = null;   // { padL, padT, plotW, plotH, now, span }

function drawHistory() {
  const cv = $('#history-canvas');
  const { ctx, W, H } = prepareCanvas(cv);
  const samples = history || {};
  const now = Date.now(), span = 24 * 3600 * 1000;
  const css = getComputedStyle(document.documentElement);
  const dim = css.getPropertyValue('--text-dim').trim() || '#888';
  const track = 'rgba(128,128,128,0.18)';
  const isLight = state.settings.uiTheme === 'light';

  ctx.clearRect(0, 0, W, H);
  const padL = 34, padB = 20, padT = 8;
  const plotW = W - padL - 8, plotH = H - padB - padT;
  historyGeom = { padL, padT, plotW, plotH, now, span };

  ctx.strokeStyle = track; ctx.fillStyle = dim; ctx.font = '10px sans-serif';
  for (let p = 0; p <= 100; p += 25) {
    const y = padT + plotH * (1 - p / 100);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - 8, y); ctx.stroke();
    ctx.fillText(p + '%', 2, y + 3);
  }
  for (let h = 24; h >= 0; h -= 8) {
    const t = now - h * 3600 * 1000;
    const x = padL + plotW * (1 - (now - t) / span);
    ctx.fillText(h === 0 ? '现在' : '-' + h + 'h', x - 8, H - 5);
  }

  // 各设备曲线
  historySeries = [];
  const legend = $('#history-legend');
  legend.innerHTML = '';
  let colorIdx = 0;
  for (const [id, pts] of Object.entries(samples)) {
    const recent = pts.filter(([t]) => now - t <= span);
    if (recent.length < 2) continue;
    const dev = state.devices.find((d) => d.id === id) || {};
    const name = dev.name || id;
    const color = PALETTE[colorIdx++ % PALETTE.length];
    const series = { id, name, color, pts: recent };
    historySeries.push(series);

    ctx.beginPath();
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    // 轻度平滑（二次贝塞尔）
    const xy = recent.map(([t, v]) => [padL + plotW * (1 - (now - t) / span), padT + plotH * (1 - v / 100)]);
    ctx.moveTo(xy[0][0], xy[0][1]);
    for (let i = 1; i < xy.length - 1; i++) {
      const mx = (xy[i][0] + xy[i + 1][0]) / 2, my = (xy[i][1] + xy[i + 1][1]) / 2;
      ctx.quadraticCurveTo(xy[i][0], xy[i][1], mx, my);
    }
    const lastP = xy[xy.length - 1];
    ctx.lineTo(lastP[0], lastP[1]);
    ctx.stroke();
    // 端点 + 当前值
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(lastP[0], lastP[1], 3, 0, 7);
    ctx.fill();

    legend.innerHTML += `<span class="li"><span class="sw" style="background:${color}"></span>${escapeHtml(name)}<b class="li-val">${recent[recent.length - 1][1]}%</b></span>`;
  }
  if (!historySeries.length) {
    ctx.fillStyle = isLight ? '#888' : '#666';
    ctx.font = '13px sans-serif';
    ctx.fillText('暂无历史数据 · 每 2 分钟自动采样一次', padL + 40, padT + plotH / 2);
  }

  // 预计续航（按最近 2 小时下降速率线性外推）
  const eta = $('#eta-list');
  eta.innerHTML = '';
  let etaRows = 0;
  for (const s of historySeries) {
    const recent = s.pts.filter(([t]) => now - t <= 2 * 3600 * 1000);
    if (recent.length < 3) continue;
    const first = recent[0], last = recent[recent.length - 1];
    const rate = (first[1] - last[1]) / ((last[0] - first[0]) / 3600000); // %/小时
    // 措辞中性：电量上升=充电中（物理事实）；下降给续航估计；持平=稳定。不断言协议里拿不到的充电状态。
    const dev = state.devices.find((d) => d.id === s.id) || {};
    if (dev.charging) {
      eta.innerHTML += `<div class="eta-row"><span>${escapeHtml(s.name)}</span><span>⚡ 充电中（${last[1]}%）</span></div>`;
      etaRows++;
      continue;
    }
    let txt = '电量稳定';
    if (rate > 0.2) {
      const hours = Math.round(last[1] / rate * 10) / 10;
      txt = `续航 · 约 ${hours >= 1 ? hours + ' 小时' : Math.round(hours * 60) + ' 分钟'}`;
    } else if (rate < -0.2) {
      txt = '充电中 ↑';
    }
    eta.innerHTML += `<div class="eta-row"><span>${escapeHtml(s.name)}</span><span>${txt}（${last[1]}%）</span></div>`;
    etaRows++;
  }
  if (!etaRows) eta.innerHTML = '<div class="hint">数据积累中 · 至少需要 3 个采样点</div>';
  historyHoverActive = null;
}

// ---------- 历史悬停十字线 ----------
let historyHoverActive = null;
function historyHover(e) {
  if (!historyGeom || !historySeries.length) return;
  const cv = $('#history-canvas');
  const { ctx } = prepareCanvas(cv);
  // 重绘基础层（保存/恢复重复利用 drawHistory 会重画图例；这里轻量重绘全部）
  drawHistoryStatic();
  if (!e) { historyHoverActive = null; return; }
  const rect = cv.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  const { padL, padT, plotW, plotH, now, span } = historyGeom;
  const t = now - (1 - (mx - padL) / plotW) * span;
  const css = getComputedStyle(document.documentElement);
  const dim = css.getPropertyValue('--text-dim').trim() || '#888';
  ctx.strokeStyle = 'rgba(128,128,128,0.45)';
  ctx.setLineDash([4, 4]);
  ctx.beginPath(); ctx.moveTo(mx, padT); ctx.lineTo(mx, padT + plotH); ctx.stroke();
  ctx.setLineDash([]);
  // 各系列最近采样点 + 气泡
  const lines = [`<b>${new Date(t).getHours().toString().padStart(2, '0')}:${new Date(t).getMinutes().toString().padStart(2, '0')}</b>`];
  for (const s of historySeries) {
    let best = null, bestD = Infinity;
    for (const [tt, v] of s.pts) {
      const d = Math.abs(tt - t);
      if (d < bestD) { bestD = d; best = [tt, v]; }
    }
    if (!best || bestD > 15 * 60 * 1000) continue;
    const x = padL + plotW * (1 - (now - best[0]) / span);
    const y = padT + plotH * (1 - best[1] / 100);
    ctx.fillStyle = s.color;
    ctx.beginPath(); ctx.arc(x, y, 3.5, 0, 7); ctx.fill();
    lines.push(`<span style="color:${s.color}">●</span> ${escapeHtml(s.name)} <b>${best[1]}%</b>`);
  }
  // 气泡
  const boxW = 150, lineH = 15, boxH = lines.length * lineH + 10;
  let bx = mx + 12; if (bx + boxW > cv.clientWidth - 4) bx = mx - boxW - 12;
  const by = padT + 4;
  ctx.fillStyle = 'rgba(10,14,13,0.92)';
  ctx.strokeStyle = 'rgba(255,255,255,0.14)';
  ctx.beginPath(); ctx.roundRect(bx, by, boxW, boxH, 7); ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#EAF2EE'; ctx.font = '11px sans-serif'; ctx.textBaseline = 'top';
  lines.forEach((ln, i) => {
    const sp = document.createElement('span'); sp.innerHTML = ln;
    ctx.fillStyle = i === 0 ? '#EAF2EE' : '#C8D4CE';
    ctx.fillText(sp.textContent, bx + 8, by + 5 + i * lineH);
  });
  ctx.textBaseline = 'alphabetic';
}

/** 不重绘图例的基础层重绘（悬停帧用） */
function drawHistoryStatic() {
  const legend = $('#history-legend');
  const keep = legend.innerHTML;
  drawHistory();
  legend.innerHTML = keep; // 悬停期间图例不重建，避免闪烁
}

// ---------- 使用统计 ----------
function drawUsage() {
  const { ctx, W, H } = prepareCanvas($('#usage-canvas'));
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue('--accent').trim() || '#6EE7A0';
  const dim = css.getPropertyValue('--text-dim').trim() || '#888';
  ctx.clearRect(0, 0, W, H);

  const days = [];
  for (let i = 6; i >= 0; i--) days.push(localDayKey(Date.now() - i * 86400000));
  const totals = days.map((k) => {
    const day = (usage || {})[k] || {};
    return Object.values(day).reduce((s, v) => s + (v.minutes || 0), 0);
  });
  const max = Math.max(60, ...totals);
  const padB = 22;
  const bw = W / days.length * 0.5;

  totals.forEach((v, i) => {
    const h = Math.max(2, (H - padB - 10) * v / max);
    const x = W / days.length * i + W / days.length * 0.25;
    const y = H - padB - h;
    const grad = ctx.createLinearGradient(0, y, 0, H - padB);
    grad.addColorStop(0, accent);
    grad.addColorStop(1, accent + '44');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(x, y, bw, h, 4);
    ctx.fill();
    ctx.fillStyle = dim;
    ctx.font = '10px sans-serif';
    const label = days[i].slice(5).replace('-', '/');
    ctx.fillText(label, x - 2, H - 8);
    if (v > 0) ctx.fillText(Math.round(v / 60 * 10) / 10 + 'h', x - 4, y - 4);
  });

  const rank = $('#usage-rank');
  const agg = {};
  for (const day of Object.values(usage || {})) {
    for (const [id, v] of Object.entries(day)) {
      agg[id] = agg[id] || { name: v.name, minutes: 0 };
      agg[id].minutes += v.minutes || 0;
    }
  }
  const rows = Object.values(agg).sort((a, b) => b.minutes - a.minutes).slice(0, 6);
  const maxM = Math.max(1, ...rows.map((r) => r.minutes));
  rank.innerHTML = rows.length
    ? rows.map((r) => `
      <div class="rank-row">
        <span>${escapeHtml(r.name)}</span>
        <span class="rank-bar"><span class="rank-fill" style="width:${Math.round(r.minutes / maxM * 100)}%"></span></span>
        <span>${fmtMinutes(r.minutes)}</span>
      </div>`).join('')
    : '<div class="hint">暂无数据 · 连接的设备会自动累计使用时长</div>';
}

// ---------- 工具 ----------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtMinutes(m) {
  if (m < 60) return Math.round(m) + ' 分钟';
  return Math.round(m / 60 * 10) / 10 + ' 小时';
}
/** 本地时区 YYYY-MM-DD（toISOString 是 UTC，+8 时区会把"今天"错位到早上 8 点） */
function localDayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function renderAdaptation(st) {
  if (!st.adaptation) return;
  const grid = document.getElementById('adaptation-grid');
  if (!grid) return;
  const names = [...st.adaptation.brandAdapted.map((b) => b.brand), ...st.adaptation.universal];
  grid.innerHTML = names.map((n) => `<span class="adp-chip">${escapeHtml(n)}</span>`).join('');
}
