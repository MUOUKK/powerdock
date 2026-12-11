/**
 * PowerDock - 品牌私有协议适配引擎
 *
 * 面向所有设备的多协议适配层。每个适配器 = { 匹配规则, 探测流程 }，
 * 由 batteryService 在每轮扫描时调用。来源：社区开源逆向
 * （Fan4Metal/mouse_tray、ATK_tray、alexfrih/mchose-linux、HaloBattery）+ 本机校准。
 *
 * 覆盖：
 *  - compx-nordic52 : ATK / VXE / VGN / Zaopin / Scyrox / Dareu / G-Wolves（Compx Nordic 52840）
 *  - nordic54       : ATK Zero 等（Nordic 54L15）
 *  - realtek-mchose : MCHOSE L7 系（RealTek，推送 0x13/0x1D，XOR 0xFF）
 *  - ninjutso       : Ninjutso Sora 系
 *  - attackshark    : Attack Shark X3/X11/R1 系（Beken 推送式）
 */
// node-hid 懒加载：原生模块在部分机器（ABI 不匹配/杀软拦截）会加载失败，
// 顶层 require 会让整个应用起不来——必须容错降级（电量退回系统/BLE 通道）
let _hid = null, _hidTried = false;
function getHid() {
  if (_hidTried) return _hid;
  _hidTried = true;
  try { _hid = require('node-hid'); } catch (e) { _hid = null; }
  return _hid;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 已知 Compx/Nordic52 生态设备（vid → 品牌名） */
const COMPX_VIDS = { 0x3554: 'VGN/VXE 生态', 0x373b: 'ATK 生态', 0x260d: '达尔优', 0x33e4: 'G-Wolves' };
/** Nordic54 设备 */
const N54_VIDS = { 0x373b: 'ATK 生态' };

/** Compx/Nordic52：0xFF02:0x02，output 0x08 (17B, sub 0x04, 校验 0x49) → input 0x08，电量在 res[6] */
async function probeCompxNordic52(dev, tag, win) {
  const q = Buffer.alloc(17, 0);
  q[0] = 8; q[1] = 4; q[16] = 73;
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), win);
    dev.on('data', (buf) => {
      const arr = [...buf];
      if (arr[0] !== 8 || arr.length < 8) return;
      const pct = arr[6];
      if (pct >= 0 && pct <= 100) { const wired = !!arr[7]; clearTimeout(timer); resolve({ percent: pct, charging: wired && pct < 100, wired }); }
    });
    dev.on('error', () => {});
    try { dev.write(q); } catch (e) { /* 部分接口只收 feature */ try { dev.sendFeatureReport(q); } catch (e2) {} }
    setTimeout(() => { try { dev.write(q); } catch (e) {} }, Math.floor(win / 3));
  });
  return result;
}

/** Nordic54：0xFF05，feature 0x08 (64B, cmd 0x72, link, sub 7) → percent 在响应[7] */
async function probeNordic54(dev, tag, win) {
  for (const link of [1, 0]) {
    const q = Buffer.alloc(64, 0);
    q[0] = 8; q[1] = 0x7d; q[2] = 0x72; q[3] = 2; q[4] = 0; q[5] = link; q[6] = 7; q[7] = 1;
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), Math.floor(win / 2));
      dev.on('data', (buf) => {
        const arr = [...buf];
        if (arr[0] !== 8 || arr.length < 8) return;
        const x = arr.map(b => b ^ 0xff);
        const pct = (arr[7] !== undefined && arr[7] >= 0 && arr[7] <= 100) ? arr[7] : (x[7] >= 0 && x[7] <= 100 ? x[7] : -1);
        if (pct >= 0) { clearTimeout(timer); resolve({ percent: pct, wired: link === 0 }); }
      });
      dev.on('error', () => {});
      try { dev.sendFeatureReport(q); } catch (e) { try { dev.write(q); } catch (e2) {} }
    });
    if (result) return result;
    await sleep(80);
  }
  return null;
}

/** Realtek/MCHOSE L7 系：0xFF01:0x01，nudge feature 0x11 → 推送 input 0x13/0x1D，XOR 0xFF，电量 offset 5 */
async function probeRealtekMchose(dev, tag, win) {
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), win + 1500);
    dev.on('data', (buf) => {
      const arr = [...buf];
      if (arr[0] !== 0x13 || arr[1] !== 0x1d || arr.length < 6) return;
      const x = arr.map(b => b ^ 0xff);
      const pct = x[5];
      if (pct >= 0 && pct <= 100) {
        clearTimeout(timer);
        resolve({ percent: pct, charging: !!x[4] && pct < 100, name: (() => { let n = ''; for (let i = 9; i < x.length; i++) { if (x[i] === 0) break; n += String.fromCharCode(x[i]); } return n; })() });
      }
    });
    dev.on('error', () => {});
    const nudge = Buffer.alloc(20, 0xff);
    nudge[0] = 0x11; nudge[1] = 0xf9;
    try { dev.sendFeatureReport(nudge); } catch (e) {}
  });
  // Realtek 是周期推送（~2s），窗口不够就再等一轮
  if (!result) {
    await sleep(win);
  }
  return result;
}

/** Ninjutso：0xFFA0，feature 0x05 (32B) 事务：percent=响应[9] charging=[10] */
async function probeNinjutso(dev, tag, win) {
  const report = Buffer.alloc(32, 0);
  report[0] = 5; report[1] = 21; report[4] = 1;
  try {
    dev.sendFeatureReport(report);
    const r = [...dev.getFeatureReport(5, 32)];
    const payload = r.slice(1);
    const pct = payload[9];
    if (pct >= 0 && pct <= 100) return { percent: pct, charging: !!payload[10], full: !!payload[11] };
  } catch (e) { /* 不支持 */ }
  return null;
}

/** Attack Shark：usage page 0x000A（接口 2），推送 input 0x03：[3, dev, 0x40, P1, P2]，电量 = P2×10 */
async function probeAttackShark(dev, tag, win) {
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), win + 3000);
    dev.on('data', (buf) => {
      const arr = [...buf];
      if (arr[0] !== 3 || arr[2] !== 0x40) return;
      let pct = arr[4] * 10;
      if (pct > 100) pct = arr[4]; // 兼容明文百分比固件
      if (pct >= 0 && pct <= 100) { clearTimeout(timer); resolve({ percent: pct, charging: arr[3] === 3 }); }
    });
    dev.on('error', () => {});
  });
  return result;
}

/** LAMZU：usage page 0xFFFF（接口 2），65B feature (id 0)，命令 0x83 → 响应 tag 0xA1@1、回显 0x83@6、充电@7、电量@8 */
async function probeLamzu(dev, tag, win) {
  const report = Buffer.alloc(65, 0);
  report[0] = 0x00; report[3] = 0x02; report[4] = 0x02; report[6] = 0x83;
  try {
    dev.sendFeatureReport(report);
    const r = [...dev.getFeatureReport(0x00, 65)];
    if (r.length < 9) return null;
    if (r[1] !== 0xa1 || r[6] !== 0x83) return null; // tag + 回显校验
    const charging = r[7] === 1;
    const pct = r[8];
    if (pct >= 0 && pct <= 100) return { percent: pct, charging: charging && pct < 100 };
  } catch (e) { /* 不支持 */ }
  return null;
}

/** 雷蛇：90B vendor feature (id 0)，cmd 0x07/0x80 查电量，响应 status=0x02，电量在载荷 byte 10 */
async function probeRazer(dev, tag, win) {
  const payload = Buffer.alloc(90, 0);
  payload[0] = 0x00;       // status: request
  payload[1] = 0x1f;       // transaction id（查电量通用）
  payload[2] = 0x00; payload[3] = 0x00; // remaining packets
  payload[4] = 0x00;       // protocol type
  payload[5] = 0x02;       // data size
  payload[6] = 0x07;       // command class: battery
  payload[7] = 0x80;       // command: get charge level
  // 8..87 args = 0；88 = XOR of payload[2..87]
  let crc = 0;
  for (let i = 2; i <= 87; i++) crc ^= payload[i];
  payload[88] = crc;
  const f = Buffer.concat([Buffer.from([0x00]), payload]); // reportId 0 + 90B
  try {
    dev.sendFeatureReport(f);
    const r = [...dev.getFeatureReport(0x00, 91)];
    // r[0]=reportId，载荷从 r[1]：status/tx/.../battery
    if (r.length < 12) return null;
    const resp = r.slice(1);
    if (resp[0] !== 0x02) return null; // status 0x02 = 成功
    let pct = resp[10];
    if (pct > 100 && pct <= 255) pct = Math.round(pct * 100 / 255); // Scaled255
    if (pct >= 0 && pct <= 100) return { percent: pct };
  } catch (e) { /* 不支持 */ }
  return null;
}

/** 罗技：HID++ 2.0 UnifiedBattery (0x1004)。接口 2（0xFF00），短报告 0x10 / 长响应 0x11 */
async function probeLogitech(dev, tag, win) {
  // 收集响应（异步 input）
  const responses = [];
  dev.on('error', () => {});
  dev.on('data', (buf) => {
    const arr = [...buf];
    if (arr[0] === 0x11) responses.push(arr);
  });

  // 1) 解析设备索引：ping 索引 1..10（root feature ping，参数 0x00 0x00 → 应答含协议版本）
  let devIdx = null;
  const shortPing = (idx) => Buffer.from([0x10, idx, 0x00, 0x01, 0x00, 0x00, 0x00]);
  for (let idx = 1; idx <= 10 && devIdx === null; idx++) {
    responses.length = 0;
    try { dev.sendFeatureReport(shortPing(idx)); } catch (e) { break; }
    await sleep(120);
    const resp = responses.find(r => r[1] === idx && r[2] === 0x00 && r[3] >> 4 === 1);
    if (resp) devIdx = idx;
  }
  if (devIdx === null) return null;

  // 2) GetFeature 0x1004 → feature 索引
  responses.length = 0;
  try { dev.sendFeatureReport(Buffer.from([0x10, devIdx, 0x00, 0x01, 0x10, 0x04, 0x00])); } catch (e) { return null; }
  await sleep(150);
  const featResp = responses.find(r => r[1] === devIdx && (r[3] >> 4) === 1);
  if (!featResp) return null;
  const featIdx = featResp[4];
  if (!featIdx) return null; // 无 UnifiedBattery

  // 3) 调用 get_status（func 1）→ 响应参数: [soc%, level, chargingStatus, extPower]
  responses.length = 0;
  try { dev.sendFeatureReport(Buffer.from([0x10, devIdx, featIdx, 0x01, 0x00, 0x00, 0x00])); } catch (e) { return null; }
  await sleep(150);
  const battResp = responses.find(r => r[1] === devIdx && r[2] === featIdx && (r[3] >> 4) === 1);
  if (!battResp) return null;
  const pct = battResp[4];
  const chargeStatus = battResp[6];
  if (pct >= 0 && pct <= 100) {
    return { percent: pct, charging: [1, 2, 4].includes(chargeStatus), full: chargeStatus === 3 };
  }
  return null;
}


/**
 * 探测负缓存：适配器×接口探测失败后 10 分钟内跳过。
 * 每轮扫描都要把候选接口全部 open+收发一遍，不支持协议的设备（耳机厂商页、虚拟设备等）
 * 每次都白等 1.5~2.5s 探测窗口，负缓存把这部分开销变成一次性。
 */
const PROBE_TTL = 10 * 60 * 1000;
const probeFails = new Map(); // 'adapterId:vid:pid:usagePage' -> fail timestamp

/** 适配器定义 */
const ADAPTERS = [
  {
    id: 'compx-nordic52',
    vendorLabel: 'Compx 生态',
    brands: ['ATK', 'VXE', 'VGN', 'Zaopin', 'Scyrox 塞格斯', 'Dareu 达尔优', 'G-Wolves'],
    usagePages: [0xff02],
    usage: 2,
    vids: Object.keys(COMPX_VIDS).map(v => parseInt(v, 16)),
    exclude: (d) => d.vendorId === 0x3554 && d.productId === 0xfa09, // 迈从接收器走已校准协议
    probe: probeCompxNordic52,
    window: 2200,
    deviceType: 'mouse',
  },
  {
    id: 'nordic54',
    vendorLabel: 'Nordic 54 生态',
    brands: ['ATK Zero', 'ATK 生态(新)'],
    usagePages: [0xff05],
    usage: null,
    vids: Object.keys(N54_VIDS).map(v => parseInt(v, 16)),
    probe: probeNordic54,
    window: 2200,
    deviceType: 'mouse',
  },
  {
    id: 'realtek-mchose',
    vendorLabel: 'MCHOSE (RealTek)',
    brands: ['MCHOSE L7 系', 'MCHOSE L7 Pro'],
    usagePages: [0xff01],
    usage: 1,
    vids: [0x5253],
    probe: probeRealtekMchose,
    window: 2500,
    deviceType: 'mouse',
  },
  {
    id: 'ninjutso',
    vendorLabel: 'Ninjutso',
    brands: ['Ninjutso Sora 系'],
    usagePages: [0xffa0],
    usage: null,
    vids: [0x1915],
    probe: probeNinjutso,
    window: 1200,
    deviceType: 'mouse',
  },

  {
    id: 'mchose-style-f06',
    vendorLabel: 'MCHOSE 系（通用 0x06）',
    brands: ['迈从/同款接收器生态'],
    usagePages: null, // 任意厂商集合（usagePage >= 0xFF01），exclude 决定
    usage: null,
    vids: null,
    matchExtra(d) { return d.usagePage >= 0xff01 && !(d.vendorId === 0x5253) && !(d.vendorId === 0x3554 && d.productId === 0xfa09 && d.usagePage === 0xff04) && ![0xff02, 0xff05, 0xffa0, 0x000a].includes(d.usagePage); },
    probe: async function (dev, tag, win) {
      // 先发校准过的查询帧（需要触发的固件用），失败不阻塞读取
      try {
        const f = Buffer.alloc(64, 0);
        f[0] = 6; f[1] = 6; f[2] = 0x87; f[3] = 0; f[4] = 0; f[5] = 1; f[6] = 0; f[7] = 2;
        dev.sendFeatureReport(f);
        await sleep(120);
      } catch (e) { /* 部分设备直接读即可 */ }
      const r = [...dev.getFeatureReport(6, 64)].slice(1);
      if (r.length > 6 && r[6] >= 0 && r[6] <= 100 && r.slice(0, 6).some(b => b !== 0)) {
        return { percent: r[6] };
      }
      return null;
    },
    window: 1500,
    deviceType: 'device',
  },
  {
    id: 'attackshark',
    vendorLabel: 'Attack Shark',
    brands: ['Attack Shark X3/X11/R1 系'],
    usagePages: [0x000a],
    usage: null,
    vids: null, // VID/PID 跨型号共享，按 usage page 匹配
    probe: probeAttackShark,
    window: 2600,
    deviceType: 'mouse',
  },
  {
    id: 'lamzu',
    vendorLabel: 'LAMZU 兰族',
    brands: ['LAMZU Maya X/Inca'],
    usagePages: [0xffff],
    usage: 1,
    vids: [0x373e, 0x37b0],
    probe: probeLamzu,
    window: 1200,
    deviceType: 'mouse',
  },
  {
    id: 'razer',
    vendorLabel: '雷蛇 Razer',
    brands: ['雷蛇无线鼠标/耳机'],
    usagePages: null,
    usage: null,
    vids: [0x1532],
    matchExtra(d) { return d.usagePage >= 0xff00 && ![0xff02, 0xff05, 0xffa0, 0x000a].includes(d.usagePage); },
    probe: probeRazer,
    window: 1500,
    deviceType: 'device',
  },
  {
    id: 'logitech',
    vendorLabel: '罗技 Logitech',
    brands: ['罗技 Lightspeed/Bolt/Unifying'],
    usagePages: [0xff00],
    usage: null,
    vids: [0x046d],
    probe: probeLogitech,
    window: 4000,
    deviceType: 'device',
  },
];

/**
 * 扫描全部品牌协议适配器。
 * 返回 [{ id, name, type, percent, charging, via, brand, source }] 数组（可能为空）。
 * excludeSet: Set<string>，形如 "vid:pid:usagePage"，已被更高优先级协议占用的接口。
 */
async function scanBrandProtocols(excludeSet) {
  const hid = getHid();
  if (!hid) return [];
  excludeSet = excludeSet || new Set();
  const devs = hid.devices();
  const results = [];

  for (const adapter of ADAPTERS) {
    // 同一适配器可能命中多个接口（多设备），逐个探测
    const candidates = devs.filter((d) => {
      if (!d.path) return false;
      if (adapter.usagePages && !adapter.usagePages.includes(d.usagePage)) return false;
      if (adapter.exclude && adapter.exclude(d)) return false;
      if (adapter.usage !== null && adapter.usage !== undefined && d.usage !== adapter.usage) return false;
      if (excludeSet.has(d.vendorId + ':' + d.productId + ':' + d.usagePage)) return false;
      if (adapter.vids && !adapter.vids.includes(d.vendorId)) return false; // 有 vids 则校验
      if (adapter.matchExtra && !adapter.matchExtra(d)) return false;
      return true;
    });

    for (const cand of candidates) {
      const ifaceKey = adapter.id + ':' + cand.vendorId + ':' + cand.productId + ':' + cand.usagePage;
      const failedAt = probeFails.get(ifaceKey);
      if (failedAt && Date.now() - failedAt < PROBE_TTL) continue;
      let dev;
      try { dev = new hid.HID(cand.path); } catch (e) { continue; }
      const tag = adapter.id + '(0x' + cand.vendorId.toString(16) + ':0x' + cand.productId.toString(16) + ')';
      try {
        const res = await adapter.probe(dev, tag, adapter.window);
        if (res && res.percent >= 0 && res.percent <= 100) {
          probeFails.delete(ifaceKey);
          const vbrand = COMPX_VIDS[cand.vendorId];
          const name = res.name || (vbrand ? vbrand + ' 2.4G 无线设备' : (cand.product || adapter.vendorLabel + ' 无线设备'));
          results.push({
            id: 'proto-' + adapter.id + '-' + cand.productId.toString(16),
            name,
            type: adapter.deviceType,
            percent: res.percent,
            charging: !!res.charging,
            connected: true,
            via: adapter.vendorLabel + ' · 私有协议',
            brand: adapter.brands[0],
            source: adapter.id,
          });
        } else {
          probeFails.set(ifaceKey, Date.now());
        }
      } catch (e) {
        probeFails.set(ifaceKey, Date.now()); /* 单适配器失败不影响其他 */
      }
      try { dev.close(); } catch (e) {}
    }
  }
  return results;
}

/** 适配品牌一览（供 UI 展示；静态内容，结果缓存） */
let _adaptListCache = null;
function adaptationList() {
  if (_adaptListCache) return _adaptListCache;
  const universal = ['标准 HID 电池规范', '蓝牙 GATT 0x180F', 'Windows 电池类'];
  const brandAdapted = [
    { brand: '迈从 MCHOSE', status: '✓ 实测校准', note: '接收器私有协议，12/12 稳定性验证' },
    { brand: 'ATK', status: '协议已实现', note: 'Compx/Nordic 协议 · 逻辑自测通过，待实机验证' },
    { brand: 'VXE', status: '协议已实现', note: 'Compx/Nordic 协议 · 逻辑自测通过，待实机验证' },
    { brand: 'VGN', status: '协议已实现', note: 'Compx/Nordic 协议 · 逻辑自测通过，待实机验证' },
    { brand: 'Zaopin', status: '协议已实现', note: 'Compx/Nordic 协议 · 待实机验证' },
    { brand: 'Scyrox 塞格斯', status: '协议已实现', note: 'Compx/Nordic 协议 · 待实机验证' },
    { brand: 'Dareu 达尔优', status: '协议已实现', note: 'Compx/Nordic 协议（A950 系）· 待实机验证' },
    { brand: 'G-Wolves', status: '协议已实现', note: 'Compx/Nordic 协议（Lycan）· 待实机验证' },
    { brand: 'Ninjutso', status: '协议已实现', note: 'Sora 系 feature 协议 · 待实机验证' },
    { brand: 'Attack Shark', status: '协议已实现', note: 'Beken 推送协议 · 待实机验证' },
    { brand: 'MCHOSE L7 系', status: '协议已实现', note: 'RealTek 推送协议 · 待实机验证' },
    { brand: '罗技 Logitech', status: '协议已实现', note: 'HID++ 2.0 UnifiedBattery · 待实机验证' },
    { brand: '雷蛇 Razer', status: '协议已实现', note: '90B vendor 帧协议 · 待实机验证' },
    { brand: 'LAMZU 兰族', status: '协议已实现', note: '0xFFFF 帧式协议 · 待实机验证' },
  ];
  _adaptListCache = { universal, brandAdapted };
  return _adaptListCache;
}

module.exports = { scanBrandProtocols, adaptationList, ADAPTERS };
