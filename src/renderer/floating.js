/**
 * PowerDock 悬浮条逻辑 v3
 * - 多设备电量展示（图标 + 进度条 + 百分比），有线设备显示"有线"
 * - 贴边挂件：主进程状态机全权驱动（WM 拖拽钩子 + 光标轮询），
 *   渲染层只负责按 dock-state / dock-anim 切换形态与播放过渡，不做任何自行判定
 *   （渲染层物理坐标与主进程 DIP 坐标在混合 DPI 下结论相反，历史上互相打架）
 */
let docked = false;
let currentDevices = [];
let lowThreshold = 20;

const $ = (s) => document.querySelector(s);

// 输入探针：渲染层是否收到鼠标事件、命中元素与 app-region 计算（经 console 桥接进主进程调试日志）
(function bindInputProbe() {
  let lastMmLog = 0;
  document.addEventListener('mousemove', (e) => {
    const now = Date.now();
    if (now - lastMmLog >= 200) { lastMmLog = now; console.log('[float] mm', e.clientX, e.clientY, e.buttons); }
  }, true);
  document.addEventListener('mousedown', (e) => {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    let region = '?';
    try { region = getComputedStyle(el || document.body).webkitAppRegion; } catch (err) {}
    console.log('[float] DOWN', e.clientX, e.clientY, 'el=' + ((el && (el.id || el.className)) || 'null'), 'region=' + region);
  }, true);
  document.addEventListener('mouseup', (e) => console.log('[float] UP', e.clientX, e.clientY), true);
  document.addEventListener('mouseenter', () => console.log('[float] doc-enter'), true);
  document.addEventListener('mouseleave', () => console.log('[float] doc-leave'), true);
})();

// —— 药丸透明余量点击穿透 ——
// 药丸窗口按 Chromium 硬下限创建（58px 厚），可见电量条仅 10px 贴边，其余 ~48px 透明。
// 停靠态对透明余量开启穿透：点击与悬停全部落到下层应用（此前余量会吃掉屏幕边缘的点击）。
// forward:true 保持 mousemove 转发——穿透中仍能感知光标回到条上并立即恢复交互；
// 输入探针走 sendInputEvent（不经过 OS 命中测试），不受穿透影响。
const BAR_T = 10;   // 可见条厚度，与 floating.css #dock-fill 一致
const BAR_PAD = 4;  // 悬停命中区内侧容差（10px 手感太薄；与主进程 pillBarHitRect 一致）
let passActive = false;
function barRect(pad) {
  const edge = document.body.dataset.edge;
  if (!edge) return null;
  const W = document.documentElement.clientWidth, H = document.documentElement.clientHeight;
  const T = BAR_T + (pad || 0);
  if (edge === 'left') return { x: 0, y: 0, w: T, h: H };
  if (edge === 'right') return { x: W - T, y: 0, w: T, h: H };
  if (edge === 'top') return { x: 0, y: 0, w: W, h: T };
  return { x: 0, y: H - T, w: W, h: T }; // bottom
}
function inRect(r, x, y) {
  return !!r && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
}
function setPass(on) {
  if (on === passActive) return;
  passActive = on;
  try { window.powerdock.setClickThrough(on); } catch (e) { /* 桥不可用则维持旧行为 */ }
}
document.addEventListener('mousemove', (e) => {
  if (!docked) { setPass(false); return; }
  setPass(!inRect(barRect(0), e.clientX, e.clientY)); // 穿透判定只认可见条：余量彻底惰性
}, true);
document.addEventListener('mouseleave', () => { if (docked) setPass(true); }, true);

init();

async function init() {
  const state = await window.powerdock.getState();
  applySettings(state.settings);
  render(state.devices || []);
  // 启动即同步停靠状态（主进程可能在渲染器注册监听前就已广播）
  docked = !!state.docked;
  document.body.dataset.edge = state.dockEdge || '';
  renderDock();
  setPass(docked); // 重建/reload 后恢复穿透基线（新窗口默认整窗可交互）

  window.powerdock.onState((s) => {
    applySettings(s.settings);
    render(s.devices || []);
  });

  window.powerdock.onDockState((s) => {
    docked = !!s.docked;
    document.body.dataset.edge = s.edge || '';
    renderDock();
    setPass(docked); // 展开即整窗交互；缩回落定时光标已在外，直接进穿透
  });

  // 贴边动画：窗口尺寸由主进程一次到位，流畅感全部由 CSS 过渡承担
  window.powerdock.onDockAnim((a) => {
    const body = document.body;
    if (a.phase === 'collapse') {
      body.classList.add('anim-collapse');
      setTimeout(() => body.classList.remove('anim-collapse'), 260);
    } else if (a.phase === 'expand-prep') {
      body.classList.add('anim-prep');
      setTimeout(() => body.classList.remove('anim-prep'), 260); // 兜底防卡透明
    } else if (a.phase === 'expand') {
      body.classList.remove('anim-prep');
      body.classList.add('anim-expand');
      setTimeout(() => body.classList.remove('anim-expand'), 320);
    }
  });

  // 自管拖拽：标题栏按下上报主进程，主进程轮询光标跟随；松手做贴边判定
  let dragActive = false;
  const head = document.getElementById('float-head');
  head.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    dragActive = true;
    window.powerdock.dragStart();
  }, true);
  document.addEventListener('mouseup', () => {
    if (!dragActive) return;
    dragActive = false;
    window.powerdock.dragEnd();
  }, true);

  // 悬停即时上报：药丸可见条上的 mouseenter/mousemove 直接 ping 主进程展开，
  // 消除 400ms 轮询检测迟滞（丝滑感的关键——实测展开最高延迟 0.6s 的主因）。
  // 命中门控：只认可见条（+4px 容差），透明余量悬停不再 ping——与主进程轮询命中区一致
  let lastPing = 0;
  const ping = (e) => {
    if (docked && !inRect(barRect(BAR_PAD), e ? e.clientX : -1, e ? e.clientY : -1)) return;
    const now = Date.now();
    if (now - lastPing < 120) return;
    lastPing = now;
    try { window.powerdock.hoverPing(); } catch (err) {}
  };
  document.getElementById('float-dock').addEventListener('mouseenter', ping);
  document.getElementById('float-dock').addEventListener('mousemove', ping);

  // 双击（悬浮条或药丸）→ 打开主面板
  const openPanel = () => window.powerdock.showMainPanel();
  document.getElementById('float-shell').addEventListener('dblclick', openPanel);
  document.getElementById('float-dock').addEventListener('dblclick', openPanel);
}

function applySettings(st = {}) {
  const accent = (st.floatFollowUi ? st.uiAccent : st.floatAccent) || '#6EE7A0';
  document.documentElement.style.setProperty('--f-accent', accent);
  document.body.classList.toggle('translucent', !!st.floatTranslucentBg);
  document.body.classList.toggle('light', st.uiTheme === 'light' && !!st.floatFollowUi);
  lowThreshold = Number(st.lowBatteryThreshold || 20);
  const scale = Number(st.floatScale || 100) / 100;
  // 整体缩放：CSS zoom 等比缩放全部 px 尺寸（主进程同步调整窗口大小）
  $('#float-shell').style.zoom = scale;
}

/** 设备排序：与主面板一致（最低电量置顶） */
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

function render(devices) {
  currentDevices = devices;
  const ds = sortDevices(devices.filter((d) => d.connected));
  const th = lowThreshold;
  $('#float-rows').innerHTML = ds.length
    ? ds.map((d) => {
        const wired = !!d.wired || !(typeof d.percent === 'number' && d.percent >= 0);
        const low = !wired && d.percent <= th;
        const pctHtml = wired
          ? '<span class="f-pct wired">有线</span>'
          : `<span class="f-pct ${low ? 'low' : ''}">${d.percent}%${d.charging ? ' ⚡' : ''}</span>`;
        const fill = wired ? '' : `<span class="f-fill ${low ? 'low' : ''}" style="width:${Math.min(100, d.percent)}%; display:block"></span>`;
        return `
        <div class="f-row">
          <span class="f-icon">${d.type === 'headset' ? '🎧' : d.type === 'mouse' ? '🖱' : d.type === 'keyboard' ? '⌨' : '📡'}</span>
          <span class="f-name" title="${escapeHtml(d.name)}">${escapeHtml(d.name)}</span>
          <span class="f-track">${fill || '<span class="f-fill wired-bar" style="width:100%; display:block; opacity:.35"></span>'}</span>
          ${pctHtml}
        </div>`;
      }).join('')
    : '<div class="f-row" style="justify-content:center; color:var(--f-dim); font-size:12px">未发现设备</div>';
  // 摘要
  const withPct = ds.filter((d) => typeof d.percent === 'number' && d.percent >= 0);
  $('#float-summary').textContent = withPct.length
    ? '最低 ' + Math.min(...withPct.map((d) => d.percent)) + '%' + (withPct.some((d) => d.charging) ? ' ⚡' : '')
    : (ds.length ? ds.length + ' 台设备' : '');
  renderDock();
}

function renderDock() {
  const ds = currentDevices.filter((d) => d.connected && typeof d.percent === 'number' && d.percent >= 0);
  document.body.classList.toggle('docked', docked);
  document.getElementById('float-dock').classList.toggle('charging', ds.some((d) => d.charging));
  const pctEl = document.getElementById('dock-pct');
  const dockEl = document.getElementById('float-dock');
  if (docked && pctEl) {
    if (ds.length) {
      const min = Math.min(...ds.map((d) => d.percent));
      pctEl.textContent = min + '%';
      const low = min <= lowThreshold; // 阈值与设置页一致（此前硬编码 20）
      pctEl.classList.toggle('low', low);
      dockEl.classList.toggle('low', low);
      document.documentElement.style.setProperty('--batt', min + '%');
    } else {
      pctEl.textContent = '●';
      pctEl.classList.remove('low');
      dockEl.classList.remove('low');
      document.documentElement.style.setProperty('--batt', '100%');
    }
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
