/**
 * PowerDock 主进程
 *
 * 窗口体系：
 *  - 主面板 mainWindow（无边框 + 自定义标题栏）
 *  - 悬浮条 floatWindow（透明置顶，同一窗口承载完整形态与贴边药丸两种形态）
 *
 * 贴边挂件 v3 —— 判定架构：
 *  1. 主路径（Windows）：hookWindowMessage 捕获 WM_ENTERSIZEMOVE / WM_EXITSIZEMOVE。
 *     这是系统 modal 拖拽循环的精确起点/终点，"松手"不再是猜测。
 *     拖拽开始时记录 光标-窗口原点 偏移（差值与单位无关），结束时用 光标-偏移 推算真实落点，
 *     完全绕开 getBounds 在真实拖拽后的歪斜问题。
 *  2. 兜底路径：轮询（400ms），仅在钩子不可用时参与松手判定。
 *  3. 停靠态光标触碰展开（±12px）、展开态鼠标移开缩回（±24px × 2 轮 + 1.2s 驻留）。
 *
 * 坐标系纪律（本机实测标定，v3 最核心的修复）：
 *  - 本机上 getBounds/setBounds/getCursorScreenPoint 返回【物理像素】，
 *    而 screen.getAllDisplays/workArea/getDisplayNearestPoint 是【DIP 逻辑坐标】
 *    （主屏 2560 物理 = 2048 DIP）。混用两者是一代贴边 bug（"只贴右边"）的真正根源。
 *  - 启动时用 WM_MOVE lParam 实测标定窗口 API 的单位（coordMode），此后所有贴边几何
 *    都在窗口单位系内进行：显示器布局按标定结果换算成窗口单位（refreshLayout）。
 *  - 钉屏：拖动不允许跨真实显示器边界（跨屏 DPI 切换会渲染撕裂 + 坐标错乱）。
 */
const { app, BrowserWindow, ipcMain, Tray, Menu, Notification, screen, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const Store = require('./store');
const { BatteryService } = require('./batteryService');
const { adaptationList } = require('./deviceProtocols');

const IS_SMOKE = process.argv.includes('--smoke');
const IS_WIN = process.platform === 'win32';

// GPU 合成：禁用硬件加速会让所有窗口走软件合成路径，实测该路径下窗口表面/输入路由
// 在程序化移动后反复失联（详见交接文档与调试记录）。默认启用 GPU；
// 若个别机器 GPU 异常崩溃，可设 PDOCK_SW_RENDER=1 回退软件渲染。
if (process.env.PDOCK_SW_RENDER === '1') {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
}
app.commandLine.appendSwitch('no-sandbox');
// 关键修复：Windows 上 Chromium 的遮挡检测会让被其他窗口覆盖的【透明窗口】停止合成
// （表面 alpha=0 → 整窗隐形 + 点击穿透）。悬浮窗贴边后经常处于被遮挡位置，
// 实测"贴边挂件隐形/点不动"即此因（此前被误诊为混合 DPI 边界渲染失败）。
// CalculateNativeWinOcclusion 是该行为的标准禁用开关。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
// 关键修复 2（真正的病灶）：混合 DPI 下 Chromium 在副屏用主屏缩放系数绘制窗口内容，
// 可见位置与窗口逻辑位置分离（窗口在主屏右缘、内容画到副屏中部；GetWindowRect 与
// 截图完全对不上——实测反复复现）。force-device-scale-factor=1 让所有显示器统一 1x，
// DWM 自行做位图缩放：内容位置永远正确，高 DPI 屏上略有柔化（电量挂件可接受）。
app.commandLine.appendSwitch('force-device-scale-factor', '1');

// ---------- 持久化 ----------
// 数据目录：优先 exe 同级 data/（便携规范、避开杀软对 AppData 的拦截），不可写则回落 AppData
function resolveDataDir() {
  try {
    // 便携版：electron-builder 每次运行先解压到临时目录，exe 同级=临时目录（数据会丢），
    // 必须用 PORTABLE_EXECUTABLE_DIR（exe 实际所在文件夹）才能跨次持久
    const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
    if (portableDir) {
      const dir = path.join(portableDir, 'data');
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    }
    const exeDir = path.dirname(app.getPath('exe'));
    if (!exeDir.toLowerCase().includes('windowsapps')) {
      const dir = path.join(exeDir, 'data');
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    }
  } catch (e) { /* fall through */ }
  return app.getPath('userData');
}
const DATA_DIR = resolveDataDir();
const settingsStore = new Store(path.join(DATA_DIR, 'settings.json'), {
  uiTheme: 'dark',
  uiAccent: '#6EE7A0',
  floatAccent: '#6EE7A0',
  floatFollowUi: false,
  floatTranslucentBg: false,
  floatScale: 100,
  floatCorner: 'none',
  edgeDock: false,            // 默认关：避免用户不理解"贴边缩成药丸"的行为，设置页可开启
  lowBatteryThreshold: 20,
  notifyEnabled: true,
  demoMode: true,
  showWired: true,
  launchAtLogin: false,
  floatBounds: null,          // {x,y,w,h,expandW,expandH,docked,dockEdge,displayId} —— 窗口单位
});
const historyStore = new Store(path.join(DATA_DIR, 'history.json'), { samples: {} });
const usageStore = new Store(path.join(DATA_DIR, 'usage.json'), { days: {} });

// ---------- 调试日志 ----------
// 默认完全静默；PDOCK_DEBUG=1 时才写 DATA_DIR/debug.log（异步追加，不阻塞）
const DEBUG = process.env.PDOCK_DEBUG === '1';
function debugLog(msg) {
  if (!DEBUG) return;
  try {
    fs.appendFile(path.join(DATA_DIR, 'debug.log'),
      new Date().toISOString() + ' ' + msg + '\n', () => {});
  } catch (e) { /* 日志失败必须不影响主流程 */ }
}

// ---------- 首次运行 DPI 自适应 ----------
// force-scale-1 后控件 1:1 显示，高分屏（4K/150%）上会过小。首次运行读注册表 AppliedDPI，
// 把悬浮条缩放与窗口默认尺寸整体乘 uiZoom（已运行过的机器不动——尊重用户已调好的设置）
let uiZoom = 1;
function detectUiZoom() {
  return new Promise((resolve) => {
    if (!IS_WIN) return resolve(1);
    try {
      require('child_process').exec(
        'reg query "HKCU\\Control Panel\\Desktop\\WindowMetrics" /v AppliedDPI',
        { windowsHide: true },
        (err, stdout) => {
          const m = stdout && String(stdout).match(/AppliedDPI\s+REG_DWORD\s+0x([0-9a-f]+)/i);
          resolve(m ? clamp(parseInt(m[1], 16) / 96, 1, 2.5) : 1);
        });
    } catch (e) { resolve(1); }
  });
}
function applyFirstRunZoom() {
  const fb = settingsStore.get('floatBounds');
  if (settingsStore.get('uiZoomApplied') || fb) return; // 老用户/已初始化：不动
  const z = uiZoom;
  settingsStore.patch({
    uiZoomApplied: true,
    floatScale: Math.min(200, Math.round(100 * z)),
    floatBounds: {
      x: 900, y: 300,
      w: Math.round(340 * z), h: Math.round(150 * z),
      expandW: Math.round(340 * z), expandH: Math.round(150 * z),
      docked: false, dockEdge: null,
    },
  });
  debugLog('compat: first-run zoom ' + z);
}

// ---------- 服务 ----------
const battery = new BatteryService(DATA_DIR);

// ---------- 窗口 ----------
let mainWindow = null;
let floatWindow = null;
let tray = null;
let quitting = false;
let floatCreatedDisplayId = null; // 悬浮窗创建时所在的显示器
let pendingFloatInit = null;      // 重建时的初始形态 {docked, edge}——本机实测：窗口内容只在
                                  // "创建位置"渲染正确，任何大幅移动后表面与 HWND 脱钩
                                  // （内容留在原地/画错屏幕）。因此每次落定都在最终位置重建。

const notified = {}; // 设备id -> 已通知低电量

function getIcon() {
  for (const p of ['build/icon_v2.png', 'build/icon_v2.ico', 'build/icon.png', 'build/icon.ico']) {
    const full = path.join(app.getAppPath(), p);
    if (fs.existsSync(full)) return full;
  }
  return undefined;
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: Math.round(460 * uiZoom),
    height: Math.round(780 * uiZoom),
    minWidth: Math.round(400 * uiZoom),
    minHeight: Math.round(600 * uiZoom),
    frame: false,
    backgroundColor: '#00000000',
    transparent: true,
    resizable: true,
    show: false,
    icon: getIcon(),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
}

function showMainPanel() {
  if (!mainWindow || mainWindow.isDestroyed()) createMainWindow();
  else { mainWindow.show(); mainWindow.focus(); }
}

// ============ 坐标系与显示器布局（窗口单位） ============
// 实测结论（本机多轮验证，勿轻信文档想当然）：
//   getBounds/setBounds/getCursorScreenPoint 返回【物理像素】（与 Win32 GetWindowRect 逐一吻合），
//   而 screen.getAllDisplays/workArea/getDisplayNearestPoint 是【DIP 逻辑坐标】（主屏 2560 物理 = 2048 DIP）。
//   混用两者是历代贴边 bug（"只贴右边"、钉屏误判）的真正根源。
// coordMode：
//   'physical' —— 窗口 API 为物理像素，显示器 DIP 布局换算成物理布局后参与计算（本机默认）
//   'dip'      —— 窗口 API 与 screen API 同为 DIP（其他机器如遇异常可用 PDOCK_COORD=dip 切换）
let coordMode = process.env.PDOCK_COORD === 'dip' ? 'dip' : 'physical';
let layoutUnits = []; // [{id, scaleFactor, bounds, workArea}] —— 一律为窗口单位

function refreshLayout() {
  const primaryScale = screen.getPrimaryDisplay().scaleFactor || 1;
  layoutUnits = screen.getAllDisplays().map((d) => {
    const sf = d.scaleFactor || primaryScale;
    if (coordMode === 'dip') {
      return { id: d.id, scaleFactor: sf, bounds: { ...d.bounds }, workArea: { ...d.workArea } };
    }
    // 全局 DIP→物理：原点按主屏 scale（Electron 跨屏换算按主屏 scale 的实测行为），
    // 尺寸按各自显示器的 scale
    return {
      id: d.id,
      scaleFactor: sf,
      bounds: {
        x: Math.round(d.bounds.x * primaryScale),
        y: Math.round(d.bounds.y * primaryScale),
        width: Math.round(d.bounds.width * sf),
        height: Math.round(d.bounds.height * sf),
      },
      workArea: {
        x: Math.round(d.workArea.x * primaryScale),
        y: Math.round(d.workArea.y * primaryScale),
        width: Math.round(d.workArea.width * sf),
        height: Math.round(d.workArea.height * sf),
      },
    };
  });
  debugLog('layout: mode=' + coordMode + ' displays=' + JSON.stringify(layoutUnits));
}

/** 窗口单位点 → 所在显示器（先含再近） */
function displayForPoint(pt) {
  let best = null, bestD = Infinity;
  for (const d of layoutUnits) {
    const b = d.workArea;
    const nx = clamp(pt.x, b.x, b.x + b.width);
    const ny = clamp(pt.y, b.y, b.y + b.height);
    const dist = (nx - pt.x) * (nx - pt.x) + (ny - pt.y) * (ny - pt.y);
    if (dist < bestD) { bestD = dist; best = d; }
  }
  return best;
}

function waForPoint(pt) {
  const d = displayForPoint(pt);
  return d ? { display: d, wa: d.workArea, sf: d.scaleFactor } : null;
}

/**
 * 单位自检：窗口创建后做一次 setBounds→getBounds 往返校验并记录快照，
 * 便于从日志确认窗口单位假设（physical）未被环境改变。不做自动切换——
 * 隐藏窗口期 WM_MOVE 采样会被节流污染（已实测），自动标定不可靠。
 */
function verifyCoordAssumption() {
  try {
    const b0 = floatWindow.getBounds();
    const probe = { x: b0.x + 137, y: b0.y + 73, width: b0.width, height: b0.height };
    floatWindow.setBounds(probe);
    const b1 = floatWindow.getBounds();
    floatWindow.setBounds({ x: b0.x, y: b0.y, width: b0.width, height: b0.height });
    const dx = b1.x - b0.x, dy = b1.y - b0.y;
    debugLog('coord: roundtrip dx=' + dx + ' dy=' + dy + ' (expect 137/73) mode=' + coordMode);
  } catch (e) { /* 自检失败不影响运行 */ }
}

// ============ 贴边挂件状态机 ============

const dockedState = { docked: false, edge: null, displayId: null }; // displayId：停靠时的显示器——展开/缩回几何必须用它，展开态窗口可能跨到邻屏
const expandedState = { active: false, edge: null }; // 悬停展开态（阻止轮询立即吸回）
let dockWatcher = null;
let barHoverTimer = null; // 条上悬停快轮询（穿透模式下渲染层事件链路失效，见 startBarHoverPoll）
let anchorDisplayId = null;   // 钉屏锚定
let lastDockEdge = null;      // 最近一次贴边方向（缩回兜底）
let expandedAt = 0;           // 展开完成时刻（缩回需驻留 1.2s）
let outStreak = 0;            // 连续出界轮次（连续 2 轮才缩回，滤坐标抖动）
let floatAnimating = false;
// 拖拽会话：WM_ENTERSIZEMOVE 时记录光标相对窗口原点的偏移。
// 偏移是同一单位系内的差值，与坐标单位无关——落点 = 松手光标 - 偏移 恒成立。
let manualDrag = null; // 自管拖拽会话 {dx, dy, timer}
// 输入存活探针：本机混合 DPI 下渲染层输入管道会自发失联（与程序化定位无关）。
// 主进程每 2s 注入一条 mouseMove（渲染层限频回声），1.5s 无回声即 reload 重建——
// 窗口几何/停靠状态全在主进程，重载对用户无感知。探针坐标 (10,60) 在内容区（头部是
// drag 区不投递 DOM 事件，且两种形态下都在窗口内）。
let lastRealInputAt = 0;      // 真实（OS 路由）鼠标事件到达渲染层的时刻
let probePendingAt = 0;       // 探针注入时刻（其回声不计入真实输入）
const insideMoveMarks = []; // 光标在窗口内移动的时间标记（滑动窗口，容忍动-停-动的手抖模式）
let lastCurPos = null;
let inputProbeTimer = null;
let probeFlip = false;       // 交替坐标：同位置注入会被 Chromium 当"无移动"丢弃（曾致连环误报 reload）
let probeMissStreak = 0;     // 连续 2 次无回声才判死（单次丢帧不 reload）

function startInputProbe() {
  if (inputProbeTimer) return;
  inputProbeTimer = setInterval(() => {
    if (!floatWindow || floatWindow.isDestroyed() || !floatWindow.isVisible() || floatAnimating || manualDrag) {
      probePendingAt = 0; probeMissStreak = 0; // 跳过期间不让计时老化（动画后误判超时→交互中被 reload）
      return;
    }
    try {
      if (floatWindow.webContents.isLoading()) { probePendingAt = 0; probeMissStreak = 0; return; }
      if (probePendingAt && Date.now() - probePendingAt > 1500) {
        probePendingAt = 0;
        if (++probeMissStreak >= 2) {
          probeMissStreak = 0;
          debugLog('probe: renderer input dead -> reload');
          lastRealInputAt = Date.now();
          floatWindow.webContents.reload();
        }
        return;
      }
      probePendingAt = Date.now();
      probeFlip = !probeFlip;
      // 注入点必须在【所有窗口形态】的视口内：停靠药丸最薄 58px，历史上的 (10|12, 60)
      // 落在上下药丸视口之外，回声丢失 → 空闲 8s 误判渲染层死亡 → reload 死循环（实测）。
      // (8|10, 25) 对四种贴边方向（≥58px 厚）与展开态全部有效；注入不经 OS 命中测试，
      // 透明余量点击穿透（ignore+forward）不影响回声（左停靠药丸穿透态 25s 零误报实测）。
      floatWindow.webContents.sendInputEvent({ type: 'mouseMove', x: probeFlip ? 8 : 10, y: 25 });
    } catch (e) { /* 探测失败下轮再试 */ }
  }, 2000);
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * 应用侧"预期尺寸"守卫：本机实测，长按（自管拖拽轮询重复定位）或停靠在屏幕边界附近时，
 * Windows 会反复重估窗口 DPI 使 Chromium 自发放大物理尺寸（每轮 ~20%，复利）。
 * 所有应用发起的尺寸设置都走 setFloatBounds 记录预期值；轮询发现偏差立即还原。
 */
let intendedSize = null;
let lastPlacedPos = { x: 0, y: 0 };
function setFloatBounds(rect) {
  if (floatWindow && !floatWindow.isDestroyed()) {
    intendedSize = { width: Math.round(rect.width), height: Math.round(rect.height) };
    lastPlacedPos = { x: Math.round(rect.x), y: Math.round(rect.y) };
    floatWindow.setBounds(rect);
  }
}

/**
 * 落定：把悬浮窗放到目标边界/形态。
 * - 同屏（与创建屏相同）：直接 setFloatBounds——实测渲染位置精确（每边截图验证），无闪烁
 * - 跨屏：本机 Chromium 跨屏移动后内容会画错屏幕（实测内容留在原地/画到别的屏），
 *   必须销毁并在目标屏重建（一次 ~200ms 闪烁，仅跨屏时发生）
 */
function settleFloat(target, docked, edge) {
  if (!floatWindow || floatWindow.isDestroyed()) return;
  const disp = displayForPoint({ x: target.x + target.width / 2, y: target.y + target.height / 2 });
  if (!disp) return;
  // 夹回目标屏内
  const tb = keepInsideOneDisplay({ x: target.x, y: target.y, width: target.width, height: target.height });
  const fb = settingsStore.get('floatBounds') || {};
  settingsStore.set('floatBounds', Object.assign({}, fb, {
    x: tb.x, y: tb.y, w: tb.width, h: tb.height,
    expandW: docked ? (fb.expandW || 340) : tb.width,
    expandH: docked ? (fb.expandH || 150) : tb.height,
    docked: !!docked, dockEdge: docked ? edge : null,
    displayId: disp.id,
  }));
  anchorDisplayId = disp.id; // 重锚定：跨屏转移后旧锚会使后续每次拖拽都被误判跨屏（实测）
  if (docked) {
    dockedState.docked = true;
    dockedState.edge = edge;
    dockedState.displayId = disp.id;
    lastDockEdge = edge;
  } else {
    dockedState.docked = false;
    dockedState.edge = null;
    dockedState.displayId = disp.id;
    // 注意：不清 expandedState——展开落定后仍处于"悬停展开态"（移开要缩回）。
    // 自由态（拖走/取消停靠）由调用方自行清理
  }
  debugLog('settle: disp=' + disp.id + ' created=' + floatCreatedDisplayId + ' target=' + Math.round(target.x) + ',' + Math.round(target.y));
  if (disp.id !== floatCreatedDisplayId) {
    // 跨屏：重建（推迟到下一事件循环——可能处于自家 WndProc 回调/IPC 处理器内，同步 destroy 会崩溃）
    pendingFloatInit = { docked: !!docked, edge: edge || null, displayId: disp.id };
    const oldWin = floatWindow;
    floatWindow = null;
    setTimeout(() => {
      try { if (oldWin && !oldWin.isDestroyed()) oldWin.destroy(); } catch (e) {}
      try { createFloatWindow(); } catch (e) { debugLog('float: recreate failed ' + e.message); }
    }, 0);
    debugLog('float: cross-display recreate -> ' + disp.id + ' at ' + tb.x + ',' + tb.y);
  } else {
    setFloatBounds(tb);
    if (docked) sendToFloat('dock-state', { docked: true, edge });
    else sendToFloat('dock-state', { docked: false, edge: null });
    debugLog('float: settled at ' + tb.x + ',' + tb.y + ' ' + tb.width + 'x' + tb.height + ' docked=' + !!docked + ' edge=' + edge);
  }
}

/** 悬浮窗当前所在显示器 id（按 HWND 中心） */
function floatCurrentDisplayId() {
  if (!floatWindow || floatWindow.isDestroyed()) return null;
  const b = floatWindow.getBounds();
  const d = displayForPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  return d ? d.id : null;
}

function createFloatWindow() {
  const fb = settingsStore.get('floatBounds') || {};
  const init = pendingFloatInit;
  pendingFloatInit = null;
  // 尺寸：展开态用 expandW/H；药丸态按贴边方向计算
  const sf0 = 1; // force-device-scale-factor=1 后所有屏均为 1x
  let w0 = fb.expandW || fb.w || 340, h0 = fb.expandH || fb.h || 150;
  let x0 = fb.x, y0 = fb.y;
  if (init && init.docked) {
    // 重建时保存的 fb.x/y/w/h 就是药丸的精确落点，直接使用
    if (fb.x !== undefined && fb.w) { x0 = fb.x; y0 = fb.y; w0 = fb.w; h0 = fb.h; }
  }
  // 透明窗口：混合 DPI 时代透明窗口的隐形/错位问题根源是内容映射错位（已由
  // force-device-scale-factor=1 根治）与遮挡检测（已禁用），透明窗口实测健康。
  // 透明让药丸可以只显示电量细条（其余区域透明），展开态恢复圆角。
  // 注意 Chromium 窗口有 58×47 物理像素硬下限——药丸窗口按下限创建，可见条贴边绘制。
  floatWindow = new BrowserWindow({
    width: w0,
    height: h0,
    x: x0 !== undefined ? x0 : undefined,
    y: y0 !== undefined ? y0 : undefined,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    // resizable=false 同时移除 WS_MAXIMIZEBOX：禁用 Windows Aero Snap（拖到屏幕边最大化）
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  floatWindow.setAlwaysOnTop(true, 'screen-saver');
  floatWindow.setMinimumSize(1, 1); // 尺寸完全由应用控制（240 下限会把药丸撑宽）
  // 透明悬浮窗被遮挡时不节流合成，防止表面被清空（与上方 disable-features 双保险）
  try { floatWindow.webContents.setBackgroundThrottling(false); } catch (e) {}
  if (dockWatcher) clearInterval(dockWatcher); // 重建路径防定时器泄漏
  dragEndHooked = false; // 新窗口需重新挂 WM_LBUTTONUP 兜底钩
  floatWindow.loadFile(path.join(__dirname, '..', 'renderer', 'floating.html'));
  // 渲染层 console 桥：mousemove 心跳始终计数（输入死亡检测用），其余仅 DEBUG 落盘
  try {
    floatWindow.webContents.on('console-message', (_e, _lvl, msg) => {
      if (typeof msg === 'string' && msg.indexOf('[float] mm') === 0) {
        // 探针回声（注入后 400ms 内）只清 probePending；其余 mm 记为真实输入
        if (probePendingAt && Date.now() - probePendingAt < 400) {
          probePendingAt = 0;
        } else {
          lastRealInputAt = Date.now();
        }
        return;
      }
      debugLog('rjs: ' + msg);
    });
  } catch (e) { /* 桥接失败不影响运行 */ }
  floatWindow.once('ready-to-show', () => {
    refreshLayout();
    // 创建屏锚定：必须在 refreshLayout 之后（构造期 layoutUnits 为空，只能拿到 null，
    // 会让首次停靠被误判跨屏而重建——停靠闪烁的根源，实测）
    {
      const b0 = floatWindow.getBounds();
      const d0 = displayForPoint({ x: b0.x + b0.width / 2, y: b0.y + b0.height / 2 });
      floatCreatedDisplayId = d0 ? d0.id : null;
      anchorDisplayId = d0 ? d0.id : anchorDisplayId;
    }
    installPinDisplay();
    // 恢复点夹回所在显示器工作区，保证完整可见；同步预期尺寸/落定点（防漂移守卫误判）
    try {
      const b = floatWindow.getBounds();
      const hit = waForPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
      let fx = b.x, fy = b.y;
      if (hit) {
        const wa = hit.wa;
        fx = clamp(b.x, wa.x, wa.x + wa.width - b.width);
        fy = clamp(b.y, wa.y, wa.y + wa.height - b.height);
        if (fx !== b.x || fy !== b.y) floatWindow.setPosition(fx, fy);
      }
      intendedSize = { width: b.width, height: b.height };
      lastPlacedPos = { x: Math.round(fx), y: Math.round(fy) };
      if (!(init && init.docked)) {
        settingsStore.set('floatBounds', Object.assign({}, settingsStore.get('floatBounds'),
          { x: fx, y: fy, w: b.width, h: b.height, docked: false, dockEdge: null }));
      }
    } catch (e) { /* 位置修正失败不影响显示 */ }
    if (init && init.docked) {
      // 以药丸形态重建：直接进入停靠态
      dockedState.docked = true;
      dockedState.edge = init.edge;
      dockedState.displayId = init.displayId;
      lastDockEdge = init.edge;
      floatWindow.show();
      sendToFloat('dock-state', { docked: true, edge: init.edge });
    } else {
      floatWindow.show();
    }
    verifyCoordAssumption();
  });

  floatWindow.on('close', (e) => {
    if (!quitting) { e.preventDefault(); floatWindow.hide(); }
  });

  dockWatcher = setInterval(edgeDockWatch, 250); // 轮询兜底（展开已由渲染层 mouseenter 即时驱动）
  startInputProbe();
  startBarHoverPoll();
}

/**
 * 自管拖拽：渲染层在标题栏 mousedown 时上报，主进程 16ms 轮询光标跟随移动窗口，
 * mouseup 时做贴边判定。不依赖 -webkit-app-region 的 OS modal 拖拽循环——
 * 该路径在本机混合 DPI 下合成器命中状态不稳定（实测反复复现、无法根治），
 * 而渲染层 DOM 事件流经证实可靠。顺带彻底绕开 Aero Snap。
 */
function startManualDrag() {
  if (manualDrag || dockedState.docked || floatAnimating) return;
  const b = floatWindow.getBounds();
  const cur = screen.getCursorScreenPoint();
  ensureDragEndHook();
  // 拖拽开始即锚定显示器（钉屏），拖动中目标中心离开锚定屏则不跟随
  if (anchorDisplayId === null) {
    const hit0 = waForPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    if (hit0) anchorDisplayId = hit0.display.id;
  }
  manualDrag = { dx: cur.x - b.x, dy: cur.y - b.y, timer: null, deadline: Date.now() + 15000 };
  manualDrag.timer = setInterval(() => {
    if (manualDrag && Date.now() > manualDrag.deadline) {
      stopManualDrag();
      onDragReleased();
      return;
    }
    if (!manualDrag || !floatWindow || floatWindow.isDestroyed()) { stopManualDrag(); return; }
    try {
      const c = screen.getCursorScreenPoint();
      let x = c.x - manualDrag.dx, y = c.y - manualDrag.dy;
      const size = floatWindow.getBounds();
      // 跨屏转移看【光标】：手在哪窗口去哪。不能用窗口中心判定——抓着宽窗口的
      // 一侧拖到屏幕边缘时中心早已越界，会被误判成转移（实测右贴边被传送到副屏）。
      const curDisp = displayForPoint(c);
      if (curDisp && anchorDisplayId !== null && curDisp.id !== anchorDisplayId) {
        const targetId = curDisp.id;
        stopManualDrag();
        // 落定目标以光标为中心（确保落在新屏上），settleFloat 负责夹回该屏内并重建
        settleFloat({
          x: Math.round(c.x - size.width / 2), y: Math.round(c.y - size.height / 2),
          width: size.width, height: size.height,
        }, false, null);
        debugLog('drag: cursor crossed to display ' + targetId);
        return;
      }
      // 光标仍在锚定屏：窗口完整夹回锚定屏（按锚定屏边界，不用相交最大屏——
      // 过半悬挑会被"相交最大"推到邻屏）
      const anchor = layoutUnits.find((d) => d.id === anchorDisplayId) || curDisp;
      if (anchor) {
        const ab = anchor.bounds;
        x = clamp(x, ab.x, ab.x + ab.width - size.width);
        y = clamp(y, ab.y, ab.y + ab.height - size.height);
      }
      // 同位跳过：重复定位（哪怕值相同）在边界区会引发 DPI 重估
      if (Math.round(x) !== Math.round(size.x) || Math.round(y) !== Math.round(size.y)) {
        floatWindow.setPosition(Math.round(x), Math.round(y));
      }
      // 尺寸漂移还原（跨屏 DPI 变更等非应用发起的缩放）
      if (intendedSize && (size.width !== intendedSize.width || size.height !== intendedSize.height)) {
        setFloatBounds({ x: Math.round(x), y: Math.round(y), width: intendedSize.width, height: intendedSize.height });
      }
    } catch (e) { /* 单步失败继续 */ }
  }, 16);
  debugLog('drag: manual start grab=' + JSON.stringify({ dx: manualDrag.dx, dy: manualDrag.dy }));
}

function stopManualDrag() {
  if (manualDrag && manualDrag.timer) clearInterval(manualDrag.timer);
  manualDrag = null;
}

// WM_LBUTTONUP 兜底：本机渲染层输入会自发失联，mouseup 可能丢失导致拖拽跟随失控
// （实测窗口一路跟到光标停泊点）。拖拽时窗口跟随光标，松手必然落在自己 hwnd 上，
// WndProc 层的 WM_LBUTTONUP 不经过渲染层，永远可达。常驻挂钩，回调内判会话。
let dragEndHooked = false;
function ensureDragEndHook() {
  if (dragEndHooked || !IS_WIN || !floatWindow || floatWindow.isDestroyed() ||
      typeof floatWindow.hookWindowMessage !== 'function') return;
  try {
    floatWindow.hookWindowMessage(0x0202, () => {
      if (!manualDrag) return;
      try {
        stopManualDrag();
        onDragReleased();
      } catch (e) { /* 收尾失败不影响窗口 */ }
    });
    dragEndHooked = true;
  } catch (e) { /* 钩子失败则依赖渲染层 mouseup */ }
}

/**
 * 拖拽结束（松手瞬间）：落点即当前 bounds（自管拖拽下位置由主进程逐帧设置，精确可信）。
 */
function onDragReleased() {
  if (floatAnimating) return;
  const b = floatWindow.getBounds();
  const ox = b.x, oy = b.y;
  const cur = screen.getCursorScreenPoint(); // 仅用于日志诊断

  // 拖走的是展开态窗口 → 脱离展开态（位置已改变，旧贴边方向失效）
  if (expandedState.active) {
    expandedState.active = false;
    expandedState.edge = null;
    lastDockEdge = null;
    dockedState.displayId = null;
    sendToFloat('dock-state', { docked: false, edge: null });
  }

  if (!settingsStore.get('edgeDock')) return;
  const hit = waForPoint({ x: ox + b.width / 2, y: oy + b.height / 2 });
  if (!hit) return;
  const { wa, sf } = hit;
  const SNAP = Math.round(48 * sf); // 光标距边 48 逻辑像素内即贴边
  // 主判据：【光标】到各工作区边的距离——用户拖向哪条边由光标表达（拖拽全程窗口被夹在屏内，
  // 不再依赖窗口悬挑）。回退：窗口边缘贴近某边（光标略偏内）也算候选，光标距离优先。
  const cand = [];
  if (cur.x <= wa.x + SNAP) cand.push(['left', 0, cur.x - wa.x]);
  if (cur.x >= wa.x + wa.width - SNAP) cand.push(['right', 0, (wa.x + wa.width) - cur.x]);
  if (cur.y <= wa.y + SNAP) cand.push(['top', 0, cur.y - wa.y]);
  if (cur.y >= wa.y + wa.height - SNAP) cand.push(['bottom', 0, (wa.y + wa.height) - cur.y]);
  if (!cand.length) {
    if (ox <= wa.x + SNAP) cand.push(['left', wa.x - ox, SNAP]);
    if (ox + b.width >= wa.x + wa.width - SNAP) cand.push(['right', (ox + b.width) - (wa.x + wa.width), SNAP]);
    if (oy <= wa.y + SNAP) cand.push(['top', wa.y - oy, SNAP]);
    if (oy + b.height >= wa.y + wa.height - SNAP) cand.push(['bottom', (oy + b.height) - (wa.y + wa.height), SNAP]);
  }
  debugLog('drag: release fit=' + Math.round(ox) + ',' + Math.round(oy) +
    ' cur=' + cur.x + ',' + cur.y +
    ' w=' + b.width + ' h=' + b.height + ' cand=' + JSON.stringify(cand) +
    ' wa=' + JSON.stringify(wa));
  if (!cand.length) {
    // 未贴边：在当前位置落定重建（拖拽增量移动后防表面脱钩）
    settleFloat({ x: ox, y: oy, width: b.width, height: b.height }, false, null);
    return;
  }
  cand.sort((a, b2) => (a[2] - b2[2]) || (b2[1] - a[1]));
  const edge = cand[0][0];
  dockFloat(edge, { x: ox, y: oy, width: b.width, height: b.height }, wa, hit.display, sf);
}

/** 钉屏：悬浮条锚定一块真实显示器，拖动不允许跨屏（跨屏 DPI 切换会渲染撕裂 + 坐标错乱） */
function installPinDisplay() {
  floatWindow.on('will-move', (e, newBounds) => {
    if (dockedState.docked || floatAnimating) return;
    const cx = newBounds.x + newBounds.width / 2, cy = newBounds.y + newBounds.height / 2;
    const hit = waForPoint({ x: cx, y: cy });
    if (!hit) return;
    if (anchorDisplayId === null) anchorDisplayId = hit.display.id;
    if (hit.display.id !== anchorDisplayId) {
      e.preventDefault();
      const anchor = layoutUnits.find((d) => d.id === anchorDisplayId) || layoutUnits[0];
      if (!anchor) return;
      const wa = anchor.workArea;
      const nx = clamp(newBounds.x, wa.x, Math.max(wa.x, wa.x + wa.width - newBounds.width));
      const ny = clamp(newBounds.y, wa.y, Math.max(wa.y, wa.y + wa.height - newBounds.height));
      floatWindow.setPosition(nx, ny);
    }
  });
}

/** 轮询兜底 + 停靠/展开态驱动 */
function edgeDockWatch() {
  if (floatAnimating) return; // 动画期不判定，杜绝状态机重入
  if (manualDrag) return;     // 自管拖拽期：拖拽循环全权拥有窗口，悬停展开/缩回判定必须让位
                              // （否则拖拽起步的光标抖动会触发"出界缩回"，药丸被拖到屏幕中间——实测）
  if (pendingFloatInit) return; // 重建进行中
  if (!floatWindow || floatWindow.isDestroyed() || !floatWindow.isVisible()) return;
  try { floatWindow.setAlwaysOnTop(true, 'screen-saver'); } catch (e) {}
  // 预期尺寸守卫：任何非应用发起的缩放（DPI 重估等）立即还原
  if (intendedSize && !manualDrag) {
    const cb = floatWindow.getBounds();
    if ((cb.width !== intendedSize.width || cb.height !== intendedSize.height)) {
      floatWindow.setBounds({ x: cb.x, y: cb.y, width: intendedSize.width, height: intendedSize.height });
    }
  }
  // 尺寸守卫：非应用发起的缩放（历史上的 DPI 膨胀）立即还原。
  // 位置不设守卫：所有合法定位都经 setFloatBounds 记录，外部移动源已不存在
  // （无拖拽区、不可 resize、拖拽走应用内路径）；位置守卫曾与落定定位竞态互打（实测）。
  // 跨屏移动由自管拖拽的越屏转移 + 下面的跨屏守卫处理。
  if (intendedSize && !manualDrag && !floatAnimating) {
    const cb = floatWindow.getBounds();
    if (cb.width !== intendedSize.width || cb.height !== intendedSize.height) {
      floatWindow.setBounds({ x: cb.x, y: cb.y, width: intendedSize.width, height: intendedSize.height });
    }
  }
  // 跨屏守卫：窗口被移到非创建屏（任何路径）→ 重建（本机 Chromium 跨屏内容映射错位）
  if (!manualDrag && floatCreatedDisplayId !== null) {
    const curDisp = floatCurrentDisplayId();
    if (curDisp !== null && curDisp !== floatCreatedDisplayId) {
      const wasDocked = dockedState.docked;
      const edge = dockedState.edge;
      debugLog('watch: float crossed display -> recreate on ' + curDisp);
      settleFloat(floatWindow.getBounds(), wasDocked, edge);
      return;
    }
  }
  const b = floatWindow.getBounds();
  const cur = screen.getCursorScreenPoint();
  // —— 输入心跳自愈：光标在窗口【内容区】持续移动但渲染层 1.5s 无任何鼠标事件 => reload 重建 ——
  // 注意：头部是 -webkit-app-region: drag 区，天生不向 DOM 投递鼠标事件（Electron 文档明载），
  // 光标只在头部/药丸上移动时无法区分健康与死亡，必须排除，否则会误报 reload 打断正常交互
  const curMoved = !lastCurPos || lastCurPos.x !== cur.x || lastCurPos.y !== cur.y;
  const hitInfo = waForPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  const headH = Math.round(34 * (hitInfo ? hitInfo.sf : 1));
  const curInBody = cur.x >= b.x && cur.x <= b.x + b.width && cur.y >= b.y + headH && cur.y <= b.y + b.height;
  const now = Date.now();
  if (curMoved && curInBody) insideMoveMarks.push(now);
  while (insideMoveMarks.length && now - insideMoveMarks[0] > 2400) insideMoveMarks.shift();
  if (insideMoveMarks.length >= 3 && now - lastRealInputAt > 1500 && !floatPassOn) {
    // 穿透态例外：ignore+forward 模式下渲染层收不到任何真实鼠标事件（forward 不转发，
    // 实测余量内颤动即触发误判），存活检测由输入探针负责（注入事件穿透态有效，实测）；
    // 用户扫过屏幕边缘的余量区不能被当成"渲染层死亡"
    insideMoveMarks.length = 0;
    lastRealInputAt = now;
    debugLog('watch: renderer input heartbeat lost -> reload');
    try { floatWindow.webContents.reload(); } catch (e) {}
  }
  lastCurPos = { x: cur.x, y: cur.y };
  const curIn = (r, m) => cur.x >= r.x - m && cur.x <= r.x + r.width + m && cur.y >= r.y - m && cur.y <= r.y + r.height + m;

  // —— 停靠态：光标碰到【可见电量条】→ 原地展开 ——
  // 命中区收紧到可见条（条 14px + 外侧/沿边 ±12）：透明余量已点击穿透，若余量悬停仍
  // 触发展开，弹出的展开窗会抢在用户点击之前覆盖光标，重新吃掉对下层应用的点击
  if (dockedState.docked) {
    const hit = waForPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    const m = Math.round(12 * (hit ? hit.sf : 1));
    const bar = pillBarHitRect(b, dockedState.edge || lastDockEdge || nearestEdgeFor(b), m);
    if (cur.x >= bar.x && cur.x <= bar.x + bar.width && cur.y >= bar.y && cur.y <= bar.y + bar.height) expandFloat();
    return;
  }

  // —— 悬停展开态：光标离开窗口（±24 逻辑像素容差）→ 缩回药丸 ——
  if (expandedState.active) {
    const hit = waForPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    if (!curIn(b, Math.round(24 * (hit ? hit.sf : 1)))) {
      // 展开后 1.2s 驻留期不缩回 + 连续 2 轮出界才缩（滤坐标抖动）
      if (Date.now() - expandedAt >= 700 && ++outStreak >= 2) { outStreak = 0; collapseFloat(); }
    } else {
      outStreak = 0;
    }
    return;
  }

  // 自由态不做事：拖拽判定完全由自管拖拽的 mouseup 驱动（精确、无时序猜测）
}

/** 边界补间动画（ease-out cubic，33 帧 × 10ms ≈ 330ms：高帧率丝滑，节奏从容不急促） */
function animateBounds(from, to, done) {
  floatAnimating = true;
  const steps = 33;
  let i = 0;
  const timer = setInterval(() => {
    i++;
    try {
      const t = i / steps;
      const ease = 1 - Math.pow(1 - t, 3);
      const cur = {
        x: Math.round(from.x + (to.x - from.x) * ease),
        y: Math.round(from.y + (to.y - from.y) * ease),
        width: Math.round(from.width + (to.width - from.width) * ease),
        height: Math.round(from.height + (to.height - from.height) * ease),
      };
      if (floatWindow && !floatWindow.isDestroyed()) floatWindow.setBounds(cur);
    } catch (e) { /* 单帧失败继续，不让标志卡死 */ }
    if (i >= steps) {
      clearInterval(timer);
      intendedSize = { width: Math.round(to.width), height: Math.round(to.height) };
      floatAnimating = false; if (done) done();
    }
  }, 10);
}

/** 跨屏守卫：透明窗口跨混合 DPI 显示器边界时渲染失败（挂件隐形的根源）。
 *  有邻居的内边界强制 2px 安全间隙；虚拟桌面外沿允许贴死（保持零缝隙观感）。 */
function keepInsideOneDisplay(rect) {
  const ds = layoutUnits;
  if (!ds.length) return rect;
  const vx0 = Math.min(...ds.map((d) => d.bounds.x));
  const vy0 = Math.min(...ds.map((d) => d.bounds.y));
  const vx1 = Math.max(...ds.map((d) => d.bounds.x + d.bounds.width));
  const vy1 = Math.max(...ds.map((d) => d.bounds.y + d.bounds.height));
  const M = 2;
  const limits = (b) => ({
    lox: b.x === vx0 ? b.x : b.x + M,
    loy: b.y === vy0 ? b.y : b.y + M,
    hix: b.x + b.width === vx1 ? b.x + b.width : b.x + b.width - M,
    hiy: b.y + b.height === vy1 ? b.y + b.height : b.y + b.height - M,
  });
  for (const d of ds) {
    const b = d.bounds;
    const L = limits(b);
    if (rect.x >= L.lox && rect.x + rect.width <= L.hix && rect.y >= L.loy && rect.y + rect.height <= L.hiy) return rect;
  }
  // 跨屏（或超界）：平移到相交面积最大的那块屏内
  let best = null, bestArea = 0;
  for (const d of ds) {
    const b = d.bounds;
    const ix = Math.max(0, Math.min(rect.x + rect.width, b.x + b.width) - Math.max(rect.x, b.x));
    const iy = Math.max(0, Math.min(rect.y + rect.height, b.y + b.height) - Math.max(rect.y, b.y));
    if (ix * iy > bestArea) { bestArea = ix * iy; best = d; }
  }
  if (!best) return rect;
  const b = best.bounds;
  const L = limits(b);
  return {
    x: clamp(rect.x, L.lox, Math.max(L.lox, L.hix - rect.width)),
    y: clamp(rect.y, L.loy, Math.max(L.loy, L.hiy - rect.height)),
    width: rect.width,
    height: rect.height,
  };
}

/**
 * 该屏该侧是否有邻居显示器（内边界）。
 * Chromium 会把过窄的窗口在右/下方向加宽 ~15px（实测 28px 请求 → 43~51px 实宽），
 * 内边界一侧的加宽会让窗口表面跨越物理显示器边界 → 合成/输入映射错乱
 * （内容偏移、贴边药丸隐形、拖拽区命中失败——实测"只贴右边"怪象的最终根源）。
 * 有邻居的一侧需要预留加宽补偿量。
 */
function neighborInset(display, edge) {
  if (!edge) return 0;
  const b = display.bounds;
  const hasNeighbor = layoutUnits.some((d) => {
    if (d.id === display.id) return false;
    const db = d.bounds;
    if (edge === 'right' || edge === 'left') {
      // 垂直方向有重叠且紧贴该侧
      const vOverlap = Math.min(b.y + b.height, db.y + db.height) - Math.max(b.y, db.y) > 0;
      if (!vOverlap) return false;
      return edge === 'right' ? Math.abs(db.x - (b.x + b.width)) < 4 : Math.abs(db.x + db.width - b.x) < 4;
    }
    const hOverlap = Math.min(b.x + b.width, db.x + db.width) - Math.max(b.x, db.x) > 0;
    if (!hOverlap) return false;
    return edge === 'bottom' ? Math.abs(db.y - (b.y + b.height)) < 4 : Math.abs(db.y + db.height - b.y) < 4;
  });
  return 0; // force-device-scale-factor=1 后各屏统一 1x，边界无 DPI 抖动，无需内缩
  // （历史：内缩曾把展开后的窗口推离光标，触发 展开↔缩回 振荡——悬停闪烁的根源）
}

/** 计算药丸在某边上的停靠位置（窗口单位；贴边方向 + 沿边跟随参考点） */
function pillBoundsFor(edge, wa, refX, refY, sf, display) {
  const PILL = 58, PILL_H = 47, PILL_LEN = Math.round(120 * sf); // 窗口厚度取 Chromium 硬下限（58宽/47高），可见细条 10px 贴边绘制，其余透明
  const inset = neighborInset(display, edge); // 内边界侧补偿加宽，防止表面跨界
  if (edge === 'left' || edge === 'right') {
    const y = Math.round(clamp(refY - PILL_LEN / 2, wa.y, wa.y + wa.height - PILL_LEN));
    return { x: edge === 'left' ? wa.x : wa.x + wa.width - PILL - inset, y, width: PILL, height: PILL_LEN };
  }
  const x = Math.round(clamp(refX - PILL_LEN / 2, wa.x, wa.x + wa.width - PILL_LEN));
  return { x, y: edge === 'top' ? wa.y : wa.y + wa.height - PILL - inset, width: PILL_LEN, height: PILL };
}

/** 药丸可见条命中区（窗口单位，主进程悬停展开轮询用）：可见条 10px + 内侧 4px 手感容差，
 *  外侧/沿边方向 ±m 容差（超出窗口范围，无点击争抢，保留旧的贴边悬停手感）。
 *  透明余量不参与悬停展开——它对输入完全穿透（见 float:click-through），若余量悬停仍
 *  触发展开，弹出的展开窗会抢在用户点击之前盖住光标，重新吃掉对下层应用的点击。 */
function pillBarHitRect(b, edge, m) {
  const T = 14; // 10px 可见条 + 4px 内侧容差（与渲染层 barRect(BAR_PAD) 一致）
  if (edge === 'left')   return { x: b.x - m, y: b.y - m, width: T + m, height: b.height + 2 * m };
  if (edge === 'right')  return { x: b.x + b.width - T, y: b.y - m, width: T + m, height: b.height + 2 * m };
  if (edge === 'top')    return { x: b.x - m, y: b.y - m, width: b.width + 2 * m, height: T + m };
  return { x: b.x - m, y: b.y + b.height - T, width: b.width + 2 * m, height: T + m }; // bottom
}

/** 药丸停靠态透明余量点击穿透开关（渲染层按可见条位置切换；forward 保持 mousemove 转发，
 *  穿透中仍能感知光标回到可见条上）。主进程只在展开/恢复时强制关穿透——若渲染层失联
 *  卡在穿透态，展开窗将收不到任何输入，这是危险方向，必须主进程兜底。 */
let floatPassOn = false;
function floatMousePass(on) {
  floatPassOn = !!on;
  try {
    if (floatWindow && !floatWindow.isDestroyed()) floatWindow.setIgnoreMouseEvents(!!on, { forward: true });
  } catch (e) { /* 失败保持现状 */ }
}

/** 条上悬停快速轮询（33ms）：穿透模式下渲染层收不到任何真实鼠标事件（forward 不转发
 *  实测），mouseenter ping 链路失效，悬停展开只能靠轮询——250ms 底轮询手感迟钝，
 *  用专用的快轮询把条上命中检测拉回即时（命中判定与 250ms 轮询完全一致）。 */
function startBarHoverPoll() {
  if (barHoverTimer) return;
  barHoverTimer = setInterval(() => {
    if (!dockedState.docked || floatAnimating || manualDrag || pendingFloatInit) return;
    if (!floatWindow || floatWindow.isDestroyed() || !floatWindow.isVisible()) return;
    try {
      const b = floatWindow.getBounds();
      const cur = screen.getCursorScreenPoint();
      const bar = pillBarHitRect(b, dockedState.edge || lastDockEdge || nearestEdgeFor(b), 12);
      if (cur.x >= bar.x && cur.x <= bar.x + bar.width && cur.y >= bar.y && cur.y <= bar.y + bar.height) expandFloat();
    } catch (e) { /* 下轮再试 */ }
  }, 33);
}

/** 停靠：缩成贴边药丸（b = 拖拽释放矩形，窗口单位） */
function dockFloat(edge, b, wa, display, sf) {
  if (dockedState.docked || floatAnimating) return;
  debugLog('dock: edge=' + edge);
  // 药丸沿边跟随释放位置（用释放矩形中心，松手后光标可能已经移走，不可依赖实时光标）
  const cx = b.x + b.width / 2, cy = b.y + b.height / 2;

  // 状态同步设置（不等动画）：动画期间 watch 已被 floatAnimating 挡住，状态必须即时一致
  dockedState.docked = true;
  dockedState.edge = edge;
  dockedState.displayId = display.id;
  lastDockEdge = edge;
  expandedState.active = false;
  expandedState.edge = null;

  // expandW/H 防漂移：仅当当前尺寸与已存展开尺寸接近（±20%）才更新，
  // 否则保留旧值（DPI 抖动/异常中间帧的尺寸不允许固化为展开尺寸）
  const prevFb = settingsStore.get('floatBounds') || {};
  // 尺寸防漂移：变化 >20% 视为异常帧不采纳；且必须有界（防跨屏 DPI 换算复利增长失控）
  const saneW = prevFb.expandW && Math.abs(b.width - prevFb.expandW) / prevFb.expandW <= 0.12;
  const saneH = prevFb.expandH && Math.abs(b.height - prevFb.expandH) / prevFb.expandH <= 0.12;
  const maxW = Math.round(620 * sf), maxH = Math.round(360 * sf);  // 远超缩放滑块 120% 的合法尺寸，仅拦截跑发放大
  const inRangeW = b.width >= Math.round(240 * sf) && b.width <= maxW;
  const inRangeH = b.height >= Math.round(120 * sf) && b.height <= maxH;
  settingsStore.set('floatBounds', {
    x: b.x, y: b.y, w: b.width, h: b.height, // 恢复点
    expandW: (saneW && inRangeW) ? b.width : (prevFb.expandW || 340),
    expandH: (saneH && inRangeH) ? b.height : (prevFb.expandH || 150),
    docked: true, dockEdge: edge,
    displayId: display.id,
  });
  floatWindow.setResizable(false);
  sendToFloat('dock-anim', { phase: 'collapse' });   // 壳内容先淡出
  const target = keepInsideOneDisplay(pillBoundsFor(edge, wa, cx, cy, sf, display));
  // 补间收缩（190ms）→ 落定（dock-state 在动画结束时才发：提前发会让药丸内容在
  // 全尺寸窗口里闪一帧，或让壳内容在药丸尺寸里被挤压——实测闪烁的根源）
  animateBounds({ x: b.x, y: b.y, width: b.width, height: b.height }, target, () => {
    settleFloat(target, true, edge);
  });
}

/** 光标悬停展开：从药丸原位沿贴边方向展开 */
function expandFloat() {
  if (!dockedState.docked || floatAnimating) return;
  floatMousePass(false); // 展开窗必须整窗可交互（渲染层 dock-state 也会关，此处主进程兜底）
  // edge 三源兜底：任何时序下都不能带着空 edge 展开（否则之后缩回全部静默失效）
  let effEdge = dockedState.edge || lastDockEdge || expandedState.edge;
  if (!effEdge) {
    effEdge = nearestEdgeFor(floatWindow.getBounds()); // 自愈：状态污染时按位置推算
    debugLog('expand: SELF_HEAL edge=' + effEdge);
  }
  const pill = floatWindow.getBounds();
  // 几何以【停靠时的显示器】为准：展开后的窗口身体可能跨到邻屏，用中心选屏会算错
  const dockedDisp = layoutUnits.find((d) => d.id === dockedState.displayId);
  const hit = dockedDisp
    ? { display: dockedDisp, wa: dockedDisp.workArea, sf: dockedDisp.scaleFactor }
    : waForPoint({ x: pill.x + pill.width / 2, y: pill.y + pill.height / 2 });
  if (!hit) return;
  const { wa, sf } = hit;
  const fb = settingsStore.get('floatBounds') || {};
  // 展开尺寸用独立的 expandW/expandH（用户真实调整的尺寸），w/h 是贴边恢复点，可能被污染
  const minW = Math.round(240 * sf), minH = Math.round(120 * sf);
  const w = Math.min(Math.round(620 * sf), Math.max(minW, fb.expandW || fb.w || Math.round(340 * sf)));
  const h = Math.min(Math.round(360 * sf), Math.max(minH, fb.expandH || fb.h || Math.round(150 * sf)));
  const pillCx = pill.x + pill.width / 2, pillCy = pill.y + pill.height / 2;
  // 内边界侧展开必须内缩：右/下对齐公式会让窗口边缘恰好压在物理显示器边界上，
  // 跨屏 DPI 重估反复触发（窗口漂到邻屏、尺寸错乱——实测）。内缩量视觉上是一条窄缝。
  let fx, fy;
  if (effEdge === 'left')  { fx = wa.x; fy = clamp(pillCy - h / 2, wa.y, wa.y + wa.height - h); }
  else if (effEdge === 'right') { fx = wa.x + wa.width - w; fy = clamp(pillCy - h / 2, wa.y, wa.y + wa.height - h); }
  else if (effEdge === 'top') { fx = clamp(pillCx - w / 2, wa.x, wa.x + wa.width - w); fy = wa.y; }
  else { fx = clamp(pillCx - w / 2, wa.x, wa.x + wa.width - w); fy = wa.y + wa.height - h; }

  // 状态同步设置（不等动画；渲染层 dock-state 延迟到动画结束，防内容闪帧）
  lastDockEdge = effEdge;
  expandedState.active = true;
  expandedState.edge = effEdge;
  dockedState.docked = false;
  dockedState.edge = null;
  sendToFloat('dock-state', { docked: false, edge: null }); // 立即切壳内容：随窗口长大被逐步展开（抽屉效果）
  sendToFloat('dock-anim', { phase: 'expand' });

  // 光标锚定折进目标计算（展开后的窗口必须盖住光标，否则缩回判定立即触发→振荡）
  let expandTo = keepInsideOneDisplay({ x: Math.round(fx), y: Math.round(fy), width: w, height: h });
  try {
    const cur = screen.getCursorScreenPoint();
    if (!(cur.x >= expandTo.x && cur.x <= expandTo.x + w && cur.y >= expandTo.y && cur.y <= expandTo.y + h)) {
      expandTo = keepInsideOneDisplay({
        x: Math.round(clamp(cur.x - w / 2, wa.x, wa.x + wa.width - w)),
        y: Math.round(clamp(cur.y - h / 2, wa.y, wa.y + wa.height - h)),
        width: w, height: h,
      });
    }
  } catch (e) { /* 锚定失败按原位展开 */ }

  // 补间展开（壳内容已可见：随窗口长大被逐步展开）→ 落定 + 驻留计时起点
  animateBounds({ x: pill.x, y: pill.y, width: pill.width, height: pill.height }, expandTo, () => {
    if (!floatWindow || floatWindow.isDestroyed()) return;
    settleFloat(expandTo, false, null);
    expandedAt = Date.now();
    outStreak = 0;
  });
}

function nearestEdgeFor(b) {
  const hit = waForPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  if (!hit) return 'right';
  const wa = hit.wa;
  const dl = Math.abs(b.x - wa.x), dr = Math.abs(wa.x + wa.width - (b.x + b.width));
  const dt = Math.abs(b.y - wa.y), db = Math.abs(wa.y + wa.height - (b.y + b.height));
  const min = Math.min(dl, dr, dt, db);
  return min === dl ? 'left' : min === dr ? 'right' : min === dt ? 'top' : 'bottom';
}

/** 鼠标移开：缩回贴边药丸 */
function collapseFloat() {
  if (!expandedState.active || floatAnimating) return;
  const effEdge = lastDockEdge || expandedState.edge || nearestEdgeFor(floatWindow.getBounds());
  const b = floatWindow.getBounds();
  // 同 expandFloat：以停靠时的显示器为准
  const dockedDisp = layoutUnits.find((d) => d.id === dockedState.displayId) ||
    (dockedState.displayId === null ? null : null);
  const hit = dockedDisp
    ? { display: dockedDisp, wa: dockedDisp.workArea, sf: dockedDisp.scaleFactor }
    : waForPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  if (!hit) return;
  const { wa, sf } = hit;
  const cx = b.x + b.width / 2, cy = b.y + b.height / 2;

  // 状态同步设置（不等动画）
  dockedState.docked = true;
  dockedState.edge = effEdge;
  lastDockEdge = effEdge;
  expandedState.active = false;
  expandedState.edge = null;

  floatWindow.setResizable(false);
  sendToFloat('dock-anim', { phase: 'collapse' });  // 壳内容随收缩淡出
  const pill = keepInsideOneDisplay(pillBoundsFor(effEdge, wa, cx, cy, sf, hit.display));
  animateBounds({ x: b.x, y: b.y, width: b.width, height: b.height }, pill, () => {
    if (floatWindow && !floatWindow.isDestroyed()) settleFloat(pill, true, effEdge); // 含 dock-state
  });
}

/** 从停靠态恢复完整悬浮条（托盘"找回悬浮条"用） */
function undockFloat() {
  if (!floatWindow || floatWindow.isDestroyed()) return;
  if (!dockedState.docked && !expandedState.active) {
    floatWindow.show();
    return;
  }
  floatMousePass(false); // 恢复整窗交互（渲染层 dock-state 兜底之外的主进程保险）
  const fb = settingsStore.get('floatBounds') || {};
  const w = fb.w || 340, h = fb.h || 150;
  // 在停靠时的那块显示器范围内恢复
  let restoreX = fb.x, restoreY = fb.y;
  try {
    if (fb.displayId) {
      const disp = layoutUnits.find((s) => s.id === fb.displayId);
      if (disp) {
        const wa = disp.workArea;
        restoreX = clamp(restoreX, wa.x, wa.x + wa.width - w);
        restoreY = clamp(restoreY, wa.y, wa.y + wa.height - h);
      }
    }
  } catch (e) { /* 原始位置不可用则直接用 */ }
  settleFloat({ x: restoreX, y: restoreY, width: w, height: h }, false, null);
  lastDockEdge = null;
  dockedState.docked = false;
  dockedState.edge = null;
  dockedState.displayId = null;
  expandedState.active = false;
  expandedState.edge = null;
  settingsStore.set('floatBounds', Object.assign({}, fb, { docked: false, dockEdge: null }));
  sendToFloat('dock-state', { docked: false, edge: null });
  sendToFloat('dock-anim', { phase: 'expand' });
  floatWindow.show();
}

/** 显示器热插拔/分辨率变化：刷新布局 + 夹回可见区；停靠态按原边重贴，避免药丸悬空或隐形 */
function reclampFloat() {
  refreshLayout();
  anchorDisplayId = null; // 显示器拓扑变化，重新锚定
  if (!floatWindow || floatWindow.isDestroyed() || floatAnimating || !floatWindow.isVisible()) return;
  try {
    const b = floatWindow.getBounds();
    const hit = waForPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    if (!hit) return;
    const wa = hit.wa;
    if (dockedState.docked && dockedState.edge) {
      const pill = keepInsideOneDisplay(pillBoundsFor(dockedState.edge, wa, b.x + b.width / 2, b.y + b.height / 2, hit.sf, hit.display));
      setFloatBounds(pill);
    } else {
      const nx = clamp(b.x, wa.x, wa.x + wa.width - b.width);
      const ny = clamp(b.y, wa.y, wa.y + wa.height - b.height);
      if (nx !== b.x || ny !== b.y) floatWindow.setPosition(nx, ny);
    }
  } catch (e) { /* 拓扑过渡期失败忽略，下个事件再试 */ }
}

/** 悬浮条缩放：窗口尺寸随比例缩放（内容端用 CSS zoom 等比渲染） */
function applyFloatScale(prevScale, newScale) {
  if (!floatWindow || floatWindow.isDestroyed()) return;
  if (!prevScale || prevScale <= 0) prevScale = 100;
  const ratio = newScale / prevScale;
  if (dockedState.docked) undockFloat();
  const b = floatWindow.getBounds();
  const fb = settingsStore.get('floatBounds') || {};
  const w = Math.max(220, Math.round(b.width * ratio));
  const h = Math.max(96, Math.round(b.height * ratio));
  setFloatBounds({ width: w, height: h });
  settingsStore.set('floatBounds', Object.assign({}, fb, { w, h }));
}

// ---------- 数据广播 ----------
function sendToFloat(channel, payload) {
  if (floatWindow && !floatWindow.isDestroyed()) floatWindow.webContents.send(channel, payload);
}
function sendToMain(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/**
 * 常规广播只含设备与设置（每 30s 一次）；历史/使用数据量大（30 天采样），
 * 走 history:get / usage:get 按需拉取，避免每次广播序列化大 JSON。
 */
function fullState() {
  return {
    devices: battery.devices,
    hasRealData: battery.hasRealData,
    bleError: battery.bleError,
    hidAvailable: battery.hidAvailable,
    adaptation: adaptationList(),
    demoMode: battery.demoMode,
    docked: dockedState.docked,
    dockEdge: dockedState.edge,
    settings: settingsStore.get(),
  };
}

let lastBroadcastSig = '';
function broadcastState() {
  const payload = fullState();
  // 去重：设备/设置无变化时跳过 IPC 与渲染层重绘（updatedAt 每轮都变，不参与签名）
  const sig = JSON.stringify([
    payload.settings, payload.docked, payload.dockEdge,
    payload.devices.map((d) => [d.id, d.name, d.percent, d.charging, d.connected, !!d.wired]),
  ]);
  if (sig === lastBroadcastSig) return;
  lastBroadcastSig = sig;
  sendToMain('state', payload);
  sendToFloat('state', payload);
  updateTrayTooltip(payload.devices);
}

/** 托盘悬停提示：实时最低电量（扫一眼托盘就知道要不要充电） */
function updateTrayTooltip(devices) {
  if (!tray || tray.isDestroyed()) return;
  try {
    const ds = (devices || []).filter((d) => d.connected && !d.wired && typeof d.percent === 'number' && d.percent >= 0);
    if (ds.length) {
      const min = Math.min(...ds.map((d) => d.percent));
      const charging = ds.some((d) => d.charging) ? ' ⚡' : '';
      tray.setToolTip('PowerDock · 最低 ' + min + '%' + charging);
    } else {
      tray.setToolTip('PowerDock · 未发现供电设备');
    }
  } catch (e) { /* 提示更新失败无碍 */ }
}

// ---------- 历史采样 + 使用统计 ----------
const SAMPLE_INTERVAL = 2 * 60 * 1000; // 常规 2 分钟一个采样点
let lastSample = 0;
const lastSampledPercent = {}; // 电量变化即时采样，让历史曲线"立刻能用"
let usageTick = null;
let lastUsageAt = 0;
let lastUsageDiskAt = 0; // 使用统计磁盘落盘节流（内存实时累计，5 分钟一次写盘）

/** 本地时区日期键（toISOString 是 UTC，+8 时区下"一天"会错位到早上 8 点） */
function localDayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function tickPersistence() {
  const now = Date.now();

  // 电量历史：定期采样 + 电量变化 ≥2% 即时采样
  const due = now - lastSample >= SAMPLE_INTERVAL;
  const changed = battery.devices.some((d) =>
    typeof d.percent === 'number' && d.percent >= 0 &&
    lastSampledPercent[d.id] !== undefined && Math.abs(d.percent - lastSampledPercent[d.id]) >= 2);
  if (due || changed || lastSample === 0) {
    lastSample = now;
    const samples = historyStore.get('samples') || {};
    const cutoff = now - 30 * 24 * 3600 * 1000; // 保留 30 天
    for (const d of battery.devices) {
      if (typeof d.percent !== 'number' || d.percent < 0) continue;
      if (!samples[d.id]) samples[d.id] = [];
      samples[d.id].push([now, d.percent]);
      lastSampledPercent[d.id] = d.percent;
      samples[d.id] = samples[d.id].filter(([t]) => t >= cutoff).slice(-8640);
    }
    historyStore.set('samples', samples);
  }

  // 使用时长：按真实流逝时间累计（setInterval 有漂移，固定 +0.5 会越走越慢）
  if (lastUsageAt) {
    const dayKey = localDayKey(now);
    const days = usageStore.get('days') || {};
    if (!days[dayKey]) days[dayKey] = {};
    const addMinutes = (now - lastUsageAt) / 60000;
    for (const d of battery.devices) {
      if (!d.connected) continue;
      days[dayKey][d.id] = days[dayKey][d.id] || { name: d.name, minutes: 0 };
      days[dayKey][d.id].name = d.name;
      days[dayKey][d.id].minutes += addMinutes;
    }
    // 只保留 60 天
    const cutoffDay = localDayKey(now - 60 * 24 * 3600 * 1000);
    for (const k of Object.keys(days)) if (k < cutoffDay) delete days[k];
    usageStore.setMemory('days', days); // 每轮只进内存
    if (now - lastUsageDiskAt >= 5 * 60 * 1000) { lastUsageDiskAt = now; usageStore.set('days', days); }
  }
  lastUsageAt = now;
}

// ---------- 设备热插拔：WM_DEVICECHANGE 系统广播（零依赖，插拔 ~1.5s 后发现） ----------
let hotplugTimer = null;
function installHotplugWatch() {
  const win = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : floatWindow;
  if (!IS_WIN || !win || typeof win.hookWindowMessage !== 'function') return;
  try {
    win.hookWindowMessage(0x0219, () => {
      // 去抖：一次插拔会连发多条（设备+接口+ arrive/remove），等静默 1.5s 再扫
      clearTimeout(hotplugTimer);
      hotplugTimer = setTimeout(() => {
        debugLog('hotplug: device change -> rescan');
        battery.rescan(); // force=true：绕过系统电池/BLE 缓存，新设备立即全量可见
      }, 1500);
    });
  } catch (e) { /* 钩子失败退回 30s 轮询 */ }
}

// ---------- 低电量通知 ----------
function checkLowBattery(devices) {
  const th = Number(settingsStore.get('lowBatteryThreshold') || 20);
  const enabled = settingsStore.get('notifyEnabled', true);
  for (const d of devices) {
    if (!d.connected || typeof d.percent !== 'number' || d.percent < 0) continue;
    if (enabled && d.percent <= th && !notified[d.id]) {
      notified[d.id] = true;
      if (Notification.isSupported()) {
        const demoTag = d.via === '演示数据' ? '【演示】' : '';
        const n = new Notification({
          title: demoTag + '电量偏低：' + d.name,
          body: '当前电量 ' + d.percent + '%，建议尽快充电。',
          icon: getIcon(),
        });
        n.on('click', showMainPanel); // 点击通知跳转主面板
        n.show();
      }
    } else if (d.percent > th + 10 && notified[d.id]) {
      notified[d.id] = false; // 回充后重置，允许下次再提醒
    }
  }
}

// ---------- 托盘 ----------
function createTray() {
  const iconPath = path.join(app.getAppPath(), 'build', 'icon_v2.png');
  const img = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : null;
  tray = img && !img.isEmpty() ? new Tray(img.resize({ width: 16, height: 16 })) : new Tray(nativeImage.createEmpty());
  const menu = Menu.buildFromTemplate([
    { label: '显示主面板', click: showMainPanel },
    { label: '显示/隐藏悬浮条', click: () => {
      if (!floatWindow) return;
      floatWindow.isVisible() ? floatWindow.hide() : floatWindow.show();
    } },
    { label: '找回悬浮条（取消贴边）', click: () => {
      if (!floatWindow) return;
      undockFloat();
      // 放到锚定屏（无锚则主屏）工作区中央——不恢复历史坐标（可能跨屏/在屏外）
      const anchor = (anchorDisplayId && layoutUnits.find((d) => d.id === anchorDisplayId)) ||
        displayForPoint(screen.getCursorScreenPoint()) || layoutUnits[0];
      if (!anchor) return;
      anchorDisplayId = anchor.id;
      const wa = anchor.workArea;
      const fb = settingsStore.get('floatBounds') || {};
      const w = fb.w || 340, h = fb.h || 150;
      setFloatBounds({ x: wa.x + Math.round((wa.width - w) / 2), y: wa.y + Math.round((wa.height - h) / 2), width: w, height: h });
      floatWindow.show();
      floatWindow.focus();
    } },
    { type: 'separator' },
    { label: '立即刷新电量', click: () => battery.rescan() },
    { type: 'separator' },
    { label: '退出 PowerDock', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setToolTip('PowerDock 设备电量管理');
  tray.setContextMenu(menu);
  tray.on('double-click', showMainPanel);
}

// ---------- IPC ----------
function registerIpc() {
  ipcMain.handle('state:get', () => fullState());
  ipcMain.handle('history:get', () => historyStore.get('samples') || {});
  ipcMain.handle('usage:get', () => usageStore.get('days') || {});

  ipcMain.handle('settings:set', (e, patch) => {
    const prevScale = Number(settingsStore.get('floatScale') || 100);
    settingsStore.patch(patch);
    if ('demoMode' in patch) battery.setDemoMode(patch.demoMode);
    if ('showWired' in patch) { battery.showWired = !!patch.showWired; battery.rescan(); }
    if ('launchAtLogin' in patch) {
      app.setLoginItemSettings({ openAtLogin: !!patch.launchAtLogin });
    }
    if ('floatScale' in patch) applyFloatScale(prevScale, Number(patch.floatScale || 100));
    broadcastState();
    return settingsStore.get();
  });

  ipcMain.handle('float:drag-start', () => { startManualDrag(); return true; });
  // 悬停即时展开（渲染层 mouseenter 上报，消除轮询迟滞）；光标位置由主进程复核
  ipcMain.handle('float:hover', () => {
    if (!dockedState.docked || floatAnimating || manualDrag) return false;
    try {
      const b = floatWindow.getBounds();
      const cur = screen.getCursorScreenPoint();
      const m = 16;
      if (cur.x >= b.x - m && cur.x <= b.x + b.width + m && cur.y >= b.y - m && cur.y <= b.y + b.height + m) {
        expandFloat();
      }
    } catch (e) { /* 复核失败交回轮询 */ }
    return true;
  });
  ipcMain.handle('float:drag-end', () => {
    if (manualDrag) {
      stopManualDrag();
      onDragReleased();
    }
    return true;
  });
  // 药丸停靠态：渲染层按可见条位置开关透明余量点击穿透（forward 保持 mousemove 转发，
  // 穿透中渲染层仍能感知光标回到条上并恢复交互；输入探针走 sendInputEvent 不受影响）
  ipcMain.handle('float:click-through', (_e, on) => { floatMousePass(on); return true; });
  ipcMain.handle('panel:show', () => { showMainPanel(); return true; });
  ipcMain.handle('devices:rescan', () => { battery.rescan(); return true; });
  ipcMain.handle('float:show', () => { if (floatWindow) floatWindow.show(); return true; });
  ipcMain.handle('float:hide', () => { if (floatWindow) floatWindow.hide(); return true; });
  ipcMain.handle('float:corner', (e, corner) => {
    // 靠右下角 / 自由
    if (!floatWindow) return false;
    if (corner === 'right-bottom') {
      const b = floatWindow.getBounds();
      const hit = waForPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
      if (hit) {
        const wa = hit.wa;
        const M = Math.round(12 * hit.sf);
        floatWindow.setPosition(wa.x + wa.width - b.width - M, wa.y + wa.height - b.height - M);
      }
    }
    settingsStore.set('floatCorner', corner);
    return true;
  });

  ipcMain.handle('window:minimize', () => { if (mainWindow) mainWindow.minimize(); });
  ipcMain.handle('window:close', () => { if (mainWindow) mainWindow.hide(); });
  ipcMain.handle('app:quit', () => { quitting = true; app.quit(); });
}

// ---------- 生命周期 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', showMainPanel);

  app.whenReady().then(() => detectUiZoom()).then((z) => {
    uiZoom = z;
    applyFirstRunZoom();
    registerIpc();
    createMainWindow();
    createFloatWindow();
    createTray();
    installHotplugWatch();

    // 显示器热插拔 / 分辨率缩放变化：刷新布局 + 夹回可见区
    screen.on('display-removed', reclampFloat);
    screen.on('display-metrics-changed', reclampFloat);

    battery.on('updated', (payload) => {
      broadcastState();
      checkLowBattery(payload.devices);
    });

    battery.setDemoMode(!!settingsStore.get('demoMode', true));
    battery.start(IS_SMOKE ? 1500 : 30000);
    usageTick = setInterval(tickPersistence, IS_SMOKE ? 500 : 30000);

    if (IS_SMOKE) {
      setTimeout(() => {
        console.log('SMOKE_OK devices=' + battery.devices.length);
        app.exit(0);
      }, 5000);
    }
  });

  app.on('before-quit', () => {
    quitting = true;
    battery.stop();
    if (usageTick) clearInterval(usageTick);
    if (dockWatcher) clearInterval(dockWatcher);
    stopManualDrag();
    try { if (tray) tray.destroy(); } catch (e) {}
    try { battery.stop(); } catch (e) {}
    settingsStore._flush(); historyStore._flush(); usageStore._flush();
  });

  // 关闭主面板 = 隐藏到托盘；真正退出走托盘菜单
  app.on('window-all-closed', () => { /* keep running in tray */ });
}
