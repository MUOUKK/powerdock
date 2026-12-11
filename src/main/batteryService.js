/**
 * PowerDock - 电量服务 v3
 *
 * 读取来源（按优先级合并，全部真实）：
 *  1. 系统电池层 —— Win32_Battery（实现标准 HID 电池规范的设备会出现在这里）
 *  2. 品牌协议层 —— 各品牌接收器/设备的私有 HID 协议（deviceProtocols.js 适配引擎）
 *  3. HID 通用层 —— 标准 HID 电池用量页(0x85) + 厂商私有页；打不开的系统键鼠接口
 *     用来识别"有线设备"显示供电状态
 *  4. BLE GATT 层 —— 蓝牙直连设备的电池服务（0x180F/0x2A19）
 *  5. 演示模式 —— 无任何真实数据时兜底
 *
 * 性能设计（每轮 poll 不再全量硬扫）：
 *  - HID 枚举（node-hid，纯内存）：每轮都跑
 *  - 品牌协议探测（要打开设备收发）：每轮跑，但带负缓存——探测失败的视频接口 10 分钟内不重试
 *  - 系统电池（PowerShell 进程）：2 分钟缓存
 *  - BLE（PowerShell + WinRT，最重）：5 分钟缓存
 *  - 已成功读到电量的 HID 接口会动态排除出品牌协议探测（避免同一接口被两套协议各读一次）
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const Store = require('./store');
const { detectBrand } = require('./brands');
const { scanBrandProtocols } = require('./deviceProtocols');

/** PowerShell WinRT 脚本（ASCII only，经 -EncodedCommand 传入，避免中文路径编码问题） */
const PS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]0x0060 + '1' })[0]
function Await($WinRtTask, $ResultType, $TimeoutMs) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  if (-not $netTask.Wait($TimeoutMs)) { return $null }
  return $netTask.Result
}
[Windows.Devices.Enumeration.DeviceInformation,Windows.Devices.Enumeration,ContentType=WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.BluetoothLEDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceService,Windows.Devices.Bluetooth.GenericAttributeProfile,ContentType=WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristic,Windows.Devices.Bluetooth.GenericAttributeProfile,ContentType=WindowsRuntime] | Out-Null

$selector = [Windows.Devices.Bluetooth.BluetoothLEDevice]::GetDeviceSelector()
$propNames = [string[]]@('System.Devices.Aep.IsConnected', 'System.Devices.Aep.Bluetooth.Addresss', 'System.ItemNameDisplay')
$found = Await ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($selector, $propNames)) ([Windows.Devices.Enumeration.DeviceInformationCollection]) 8000
$results = @()
foreach ($d in $found) {
  $isConnected = $false
  $addr = 0
  $name = ''
  try { $isConnected = [bool]$d.Properties['System.Devices.Aep.IsConnected'] } catch {}
  try { $addr = [UInt64]$d.Properties['System.Devices.Aep.Bluetooth.Addresss'] } catch {}
  try { $name = [string]$d.Properties['System.ItemNameDisplay'] } catch {}
  if (-not $isConnected -or $addr -eq 0) { continue }
  $ble = Await ([Windows.Devices.Bluetooth.BluetoothLEDevice]::FromBluetoothAddressAsync($addr)) ([Windows.Devices.Bluetooth.BluetoothLEDevice]) 6000
  if ($null -eq $ble -or $null -eq $ble.BluetoothAddress) { continue }
  if (-not $name) { $name = $ble.Name }
  $battery = -1
  try {
    $svcResult = Await ($ble.GetGattServicesForUuidAsync([Guid]'0000180f-0000-1000-8000-00805f9b34fb')) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattServicesResult]) 6000
    if ($null -ne $svcResult -and $svcResult.Services.Count -gt 0) {
      $svc = $svcResult.Services[0]
      $charResult = Await ($svc.GetCharacteristicsForUuidAsync([Guid]'00002a19-0000-1000-8000-00805f9b34fb')) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicsResult]) 6000
      if ($null -ne $charResult -and $charResult.Characteristics.Count -gt 0) {
        $read = Await ($charResult.Characteristics[0].ReadValueAsync()) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattReadResult]) 6000
        if ($null -ne $read -and $null -ne $read.Value) {
          $reader = [Windows.Storage.Streams.DataReader]::FromBuffer($read.Value)
          $battery = [int]$reader.ReadByte()
        }
      }
      try { $svc.Dispose() } catch {}
    }
  } catch {}
  try { $ble.Dispose() } catch {}
  $results += [PSCustomObject]@{ name = $name; address = ('' + $addr); percent = $battery }
}
$results | ConvertTo-Json -Compress
`;

/**
 * 实测型号类型表（vid:pid → 类型）：部分设备同时暴露鼠标+键盘系统接口（如键盘的启动鼠标口），
 * 仅凭 usage 分类会误判。命中本表的设备所有接口按表内类型归类。
 */
const DEVICE_TYPE_HINTS = {
  '0x3837:1014': 'mouse',     // MCHOSE A5 V3 Ultra+
  '0x3837:303c': 'keyboard',  // MCHOSE Ace 75（键盘，含启动鼠标接口）
  '0x3554:fa09': 'mouse',     // MCHOSE 2.4G 接收器
};

/** 展示名清理：去掉型号后缀括号等噪声 */
function cleanName(name) {
  return String(name || '').replace(/\(\d+\)$/, '').trim();
}

const DEMO_DEVICES = [
  { id: 'demo-mouse-1', name: 'Ninjutso Sora V3', type: 'mouse', percent: 77, connected: true },
  { id: 'demo-headset-1', name: 'VGN Siren V2', type: 'headset', percent: 50, connected: true },
  { id: 'demo-mouse-2', name: 'ATK F1 V3', type: 'mouse', percent: 63, connected: true },
  { id: 'demo-mouse-3', name: '雷柏 VT9S', type: 'mouse', percent: 85, connected: true },
];

const SYS_BATTERY_TTL = 2 * 60 * 1000;   // Win32_Battery 缓存
const BLE_TTL = 5 * 60 * 1000;           // BLE 扫描缓存（电量变化慢，无需每轮扫）

// ---------- MCHOSE 电池推送监听 ----------
// 接收器 feature 0x06 的电量是【链路会话快照】——实测 20h 不随放电刷新（56 种查询命令、
// 链路断开/重连均不更新：官方 M HUB 显示 32% 时它仍报 62%）。实时电量走固件推送帧：
// 链路建立/充电插入时 4d 帧 `4d 01 01 0d 00 06 00 00 02 00 00 [pct]` 携带当前电量
// （实测 pct=32 与官方 M HUB 完全一致）。常驻监听接收器与鼠标直连接口（Windows HID
// 输入报告向所有打开句柄广播，常驻句柄不影响既有扫描的临时打开/关闭）。
const _mchoseLive = new Map();      // key('rx'|'direct-<pid>'|'persisted') -> { percent, at }
const _mchoseListening = new Set(); // 已挂监听的 device path
let _mchoseStore = null;            // 实时电量持久化（重启不丢——内存态会被任何重启清空）
function attachMchoseListener(hid, d, onLive) {
  const isRx = d.vendorId === 0x3554 && d.productId === 0xfa09 && d.usagePage === 0xff04;
  const isDirect = d.vendorId === 0x3837 && d.usagePage === 0xff01 && d.usage === 1;
  if (!d.path || (!isRx && !isDirect) || _mchoseListening.has(d.path)) return;
  _mchoseListening.add(d.path); // 先占位：打不开（被独占）不反复重试，防扫描期抖动
  try {
    const dev = new hid.HID(d.path);
    const key = isRx ? 'rx' : 'direct-' + d.productId.toString(16);
    let last = -1;
    dev.on('error', () => {
      // 设备拔出/句柄死亡：解除占位，让下一次扫描重新挂监听（否则重插后永远收不到帧）
      try { dev.close(); } catch (e) {}
      _mchoseListening.delete(d.path);
    });
    dev.on('data', (buf) => {
      try {
        const a = [...buf];
        // [11]=0 是关机/链路断开帧（实测开关鼠标时出现），真电量恒为 1..100
        if (a[0] === 0x4d && a[1] === 0x01 && a[2] === 0x01 && a[3] === 0x0d && a[5] === 0x06 && a[11] >= 1 && a[11] <= 100) {
          if (a[11] !== last) {
            last = a[11];
            _mchoseLive.set(key, { percent: a[11], at: Date.now() });
            try { if (_mchoseStore) _mchoseStore.set('mchose', { percent: a[11], at: Date.now() }); } catch (e) {}
            setTimeout(onLive, 200); // 脱离数据事件上下文再触发重扫广播
          }
        }
      } catch (e) { /* 单帧解析失败忽略 */ }
    });
  } catch (e) { /* 打不开则放弃该路径，快照兜底 */ }
}
/** MCHOSE 实时电量：全部监听键中最新的一个（单接收器场景成立；多设备共享接收器需按槽位扩展） */
function mchoseLivePercent() {
  let newest = null;
  for (const v of _mchoseLive.values()) if (!newest || v.at > newest.at) newest = v;
  return newest;
}

class BatteryService extends EventEmitter {
  constructor(dataDir) {
    super();
    this.demoMode = true;       // 无真实数据时自动回落
    this.hasRealData = false;
    this.bleError = null;
    this.hidAvailable = false;  // node-hid 是否可用
    // 实时电量持久化：推送帧的值跨重启保留（内存态会被任何重启清空，曾致显示退回冻结快照）。
    // 注意：不可用历史采样做种子——历史里快照值与帧值混录无出处标记，会自毒（实测取到快照 62）。
    try {
      if (dataDir) {
        _mchoseStore = new Store(path.join(dataDir, 'live.json'), { mchose: null });
        const p = _mchoseStore.get('mchose');
        if (p && typeof p.percent === 'number' && typeof p.at === 'number') {
          _mchoseLive.set('persisted', { percent: p.percent, at: p.at });
        }
      }
    } catch (e) { /* 持久化失败不阻断，快照兜底 */ }
    this.showWired = true;      // 显示有线设备（垃圾系统设备已过滤）
    this._scanning = false;
    this._demoDrift = {};
    this.devices = this._driftDemo(); // 启动即显示演示数据，首轮真实扫描异步完成
    this._pollTimer = null;
    this._sysCache = null;  this._sysAt = 0;
    this._bleCache = null;  this._bleAt = 0;
    this._startedAt = Date.now();   // 首次 BLE 扫描推迟：蓝牙 WinRT 枚举 CPU 占用高，
                                    // 与启动初期用户交互（拖动悬浮条）撞车会卡顿（实测首拖卡死）
    this._lastPercentById = {};  // 充电推断用
  }

  start(pollMs = 30000) {
    this.poll(); // 立即首轮
    this._pollTimer = setInterval(() => this.poll(), pollMs);
  }

  stop() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    this._pollTimer = null;
  }

  setDemoMode(on) {
    this.demoMode = !!on;
    this.poll();
  }

  rescan() { this.poll(true); }

  /** 单轮采集。force=true 时绕过 PowerShell 层缓存（托盘"立即刷新"） */
  poll(force = false) {
    if (this._scanning) return;
    this._scanning = true;
    const now = Date.now();

    // 1) HID 枚举先跑（快、纯内存），其结果决定品牌协议的排除集
    this._scanHid()
      .then((hidResult) => {
        this.hidAvailable = hidResult.available;
        const exclude = new Set(hidResult.batteryInterfaces);

        // 2) 其余三层并行；PowerShell 层带 TTL 缓存
        const needSys = force || !this._sysCache || now - this._sysAt >= SYS_BATTERY_TTL;
        const needBle = (force || !this._bleCache || now - this._bleAt >= BLE_TTL) && now - this._startedAt >= 20000;
        const sysJob = needSys
          ? this._readSystemBattery().then((r) => { this._sysCache = r; this._sysAt = Date.now(); return r; })
            .catch(() => this._sysCache || [])
          : Promise.resolve(this._sysCache);
        const bleJob = needBle
          ? this._readBle().then((r) => { this._bleCache = r; this._bleAt = Date.now(); this.bleError = null; return r; })
            .catch((err) => { this.bleError = String(err && err.message || err); return this._bleCache || []; })
          : Promise.resolve(this._bleCache);
        const protoJob = scanBrandProtocols(exclude);

        return Promise.all([sysJob, bleJob, protoJob]).then(([sysBatteries, bleDevices, protoDevices]) =>
          this._merge({ sysBatteries, bleDevices, protoDevices, hidResult }));
      })
      .catch((err) => {
        this.bleError = String(err && err.message || err);
        this.hasRealData = false;
        this.devices = this.demoMode ? this._driftDemo() : [];
        this._emit();
      })
      .finally(() => { this._scanning = false; });
  }

  /**
   * 充电状态推断：协议层拿不到充电位的设备（多数品牌），用电量跨轮变化推断——
   * 上升=充电中，下降/持平=未充电。诚实且对所有设备通用。
   */
  _inferCharging(devices) {
    for (const d of devices) {
      if (typeof d.percent !== 'number' || d.percent < 0) continue;
      const prev = this._lastPercentById[d.id];
      if (prev !== undefined && d.percent > prev) d.charging = true;
      else if (prev !== undefined && d.percent < prev) d.charging = false;
      this._lastPercentById[d.id] = d.percent;
    }
  }

  /** 合并五层数据：系统电池 → 品牌协议 → HID → BLE → 演示 */
  _merge({ sysBatteries, bleDevices, protoDevices, hidResult }) {
    const merged = [];
    const seenNames = new Set();

    // —— 系统电池层：实现标准 HID 电池规范的设备（最通用、最可信） ——
    for (const sb of sysBatteries) {
      if (seenNames.has(sb.name)) continue;
      seenNames.add(sb.name);
      merged.push({
        id: 'sys-' + sb.pnpId,
        name: sb.name,
        type: 'device',
        percent: sb.percent,
        connected: true,
        via: '标准 HID 电池接口',
        updatedAt: Date.now(),
      });
    }

    // —— 品牌协议层：各品牌接收器私有协议（通用适配引擎） ——
    for (const pd of protoDevices) {
      if (seenNames.has(pd.name)) continue;
      seenNames.add(pd.name);
      merged.push({
        id: pd.id,
        name: pd.name,
        type: pd.type,
        percent: pd.percent,
        charging: !!pd.charging,
        connected: true,
        via: pd.via,
        brand: pd.brand,
        updatedAt: Date.now(),
      });
    }

    // —— HID 层：2.4G 接收器 + 有线设备 ——
    // 两遍合并：先收录读到电量的接口（真实电量优先），再补有线/无电量的
    const hidReal = hidResult.devices.filter((d) => d.percent >= 0 && d.percent <= 100);
    const hidWired = this.showWired
      ? hidResult.devices.filter((d) => !(d.percent >= 0 && d.percent <= 100) && (d.isSystemMouse || d.isSystemKeyboard || d.isHeadset || d.isVendorPage))
        .filter((d) => !/virtual|hidi2c|i2c|hid-compliant|composite|父系|系统/i.test(d.name || ''))
      : [];
    for (const d of [...hidReal, ...hidWired]) {
      const brand = detectBrand(d.name);
      const name = d.name || (brand ? brand.name : '无线设备');
      if (d.percent >= 0 && d.percent <= 100) {
        // 真实读到电量（标准/厂商 HID 电池接口）
        if (seenNames.has(name)) continue;
        seenNames.add(name);
        // 接收器品牌映射：读取对象其实是配对的鼠标
        let devName = name;
        let devType = d.type;
        const vbrand = detectBrand(name, d.vendorId);
        if (vbrand && vbrand.device) {
          devType = vbrand.device;
          if (/receiver|接收器/i.test(devName)) devName = vbrand.name + ' 2.4G 无线鼠标';
        }
        merged.push({
          id: d.id,
          name: devName,
          type: devType,
          percent: d.percent,
          charging: !!d.charging,
          connected: true,
          via: '2.4G · 私有协议',
          brand: (vbrand || brand) ? (vbrand || brand).name : '',
          updatedAt: Date.now(),
        });
      } else if (d.isSystemMouse || d.isSystemKeyboard || d.isHeadset || d.isVendorPage) {
        // 打不开的系统接口 = 有线/内置设备，显示供电状态；同名电量接口已收录则跳过
        if (seenNames.has(name)) continue;
        seenNames.add(name);
        const wirelessNoBatt = /wireless|无线|2.4g/i.test(name);
        merged.push({
          id: d.id,
          name,
          type: d.isSystemMouse ? 'mouse' : d.isSystemKeyboard ? 'keyboard' : d.isHeadset ? 'headset' : 'device',
          percent: -1,
          connected: true,
          wired: !wirelessNoBatt,
          via: wirelessNoBatt ? '无线连接' : '有线 · 供电中',
          brand: brand ? brand.name : '',
          updatedAt: Date.now(),
        });
      }
    }

    // —— BLE 层 ——
    const detected = (n) => detectBrand(n);
    for (const d of bleDevices) {
      const name = d.name || ('BLE-' + d.address);
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      merged.push({
        id: 'ble-' + d.address,
        name,
        type: 'device',
        percent: d.percent,
        connected: true,
        via: '蓝牙 GATT',
        brand: detected(name) ? detected(name).name : '',
        updatedAt: Date.now(),
      });
    }

    // —— 同一物理设备去重：品牌+类型相同的有线条目 = 无线条目的有线形态（鼠标边充电边用接收器） ——
    for (let i = merged.length - 1; i >= 0; i--) {
      const d = merged[i];
      if (d.wired && d.percent < 0) {
        const twin = merged.find((o) => !o.wired && o.brand && d.brand && o.brand === d.brand && o.type === d.type);
        if (twin) {
          // 用有线枚举的精确型号名替换泛化名
          if (/无线鼠标|Receiver|接收器/i.test(twin.name)) {
            twin.name = d.name.replace(/\(\d+\)$/, '');
          }
          merged.splice(i, 1);
        }
      }
    }

    this.hasRealData = merged.some((d) => !d.wired && d.percent >= 0);
    for (const d of merged) d.name = cleanName(d.name);
    this._inferCharging(merged.filter((d) => !d.wired && d.percent >= 0));
    const demo = this.hasRealData ? [] : (this.demoMode ? this._driftDemo() : []);
    // 真实设备优先展示，演示设备排后
    this.devices = [...merged.filter((d) => !d.wired && d.percent >= 0),
                    ...merged.filter((d) => d.wired || d.percent < 0),
                    ...demo];
    this._emit();
  }

  /** 系统电池层（通用）：Win32_Battery，排除内置 ACPI 电池；实现标准 HID 电池规范的鼠标/键盘/耳机会出现在这里 */
  _readSystemBattery() {
    if (os.platform() !== 'win32') return Promise.resolve([]);
    return new Promise((resolve) => {
      const script = "\$ProgressPreference = 'SilentlyContinue'; Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue | Where-Object { \$_.PNPDeviceID -and \$_.PNPDeviceID -notlike 'ACPI*' } | Select-Object Name, EstimatedChargeRemaining, PNPDeviceID | ConvertTo-Json -Compress";
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      const proc = spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], { windowsHide: true });
      let out = '';
      const killer = setTimeout(() => { try { proc.kill(); } catch (e) {} }, 15000);
      proc.stdout.on('data', (d) => { out += d; });
      proc.on('error', () => { clearTimeout(killer); resolve([]); });
      proc.on('close', () => {
        clearTimeout(killer);
        try {
          const t = out.trim();
          if (!t) return resolve([]);
          const parsed = JSON.parse(t);
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          resolve(arr.filter(b => typeof b.EstimatedChargeRemaining === 'number' && b.EstimatedChargeRemaining >= 0 && b.EstimatedChargeRemaining <= 100).map(b => ({
            name: (b.Name || '无线设备').trim(),
            percent: b.EstimatedChargeRemaining,
            pnpId: b.PNPDeviceID || '',
          })));
        } catch (e) { resolve([]); }
      });
    });
  }

  _readBle() {
    if (os.platform() !== 'win32') return Promise.resolve([]);
    return new Promise((resolve, reject) => {
      const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
      const proc = spawn('powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true });
      let out = '', err = '';
      const killer = setTimeout(() => { try { proc.kill(); } catch (e) {} }, 45000);
      proc.stdout.on('data', (d) => { out += d; });
      proc.stderr.on('data', (d) => { err += d; });
      proc.on('error', (e) => { clearTimeout(killer); reject(e); });
      proc.on('close', () => {
        clearTimeout(killer);
        if (err && err.trim()) console.warn('[battery] ps stderr:', err.trim().slice(0, 300));
        try {
          const trimmed = out.trim();
          if (!trimmed) return resolve([]);
          const parsed = JSON.parse(trimmed);
          resolve(Array.isArray(parsed) ? parsed : [parsed]);
        } catch (e) {
          resolve([]);
        }
      });
    });
  }

  /**
   * HID 扫描：2.4G 接收器电量 + 有线设备识别 + 品牌协议排除集
   * 依赖 node-hid（N-API 预编译，Electron 兼容）。缺失时返回 available=false，不阻断。
   *
   * batteryInterfaces：成功读到电量的接口 key（vid:pid:usagePage），
   * 交给品牌协议引擎排除——同一接口不允许两套协议各读一次。
   */
  _scanHid() {
    return new Promise((resolve) => {
      let hid;
      try { hid = require('node-hid'); } catch (e) {
        return resolve({ devices: [], available: false, batteryInterfaces: [] });
      }
      try {
        const list = hid.devices();
        const out = [];
        const batteryInterfaces = [];
        const seen = new Set();
        for (const d of list) {
          const key = d.path || [d.vendorId, d.productId, d.interface, d.usagePage, d.usage].join(':');
          if (seen.has(key)) continue;
          seen.add(key);
          if (!d.vendorId && !d.product) continue;
          attachMchoseListener(hid, d, () => { this.rescan(); });

          const isSystemMouse = d.usagePage === 1 && d.usage === 2;
          const isSystemKeyboard = d.usagePage === 1 && d.usage === 6;
          const isHeadset = d.usagePage === 12 || d.usagePage === 11; // Consumer / Telephony
          const isVendorPage = d.usagePage >= 0xFF00; // 厂商私有页（0xFF00-0xFFFF），2.4G 接收器常见
          let percent = -1;
          let charging = false;

          // 1) 标准 HID 电池用量页：Battery Strength feature report（reportId 0x06）
          if (d.usagePage === 133 && d.path) {
            try {
              const dev = new hid.HID(d.path);
              try {
              const r = [...dev.getFeatureReport(0x06, 64)].slice(1); // 剥离 reportId
              // 校准（对照 M HUB 解析器 + 用户实测）：payload[6] = 电量%；下限 1 防瞬态零读数
              if (r.length > 6 && r[6] >= 1 && r[6] <= 100) percent = r[6];
              } catch (e2) { /* 该接口无 battery feature，忽略 */ }
              try { dev.close(); } catch (e3) {}
            } catch (e) { /* Windows 拒绝打开系统键鼠 */ }
          }

          // 2) 厂商私有页（实测 2.4G 接收器，如 MCHOSE 0xFF04 接口）：feature 0x06 返回
          //    [06, 06, 00, 02, ...] —— 剥 id 跳 6 字节后 payload[6] 为电量，越界时尝试 3/5
          if (percent < 0 && isVendorPage && d.path && d.usage === 2) {
            try {
              const dev = new hid.HID(d.path);
              try {
                // 先发查询帧（06 87 00 00 01 00 02 00，触发固件刷新数据）
                try {
                  const q = Buffer.alloc(64, 0);
                  q[0] = 6; q[1] = 6; q[2] = 0x87; q[3] = 0; q[4] = 0; q[5] = 1; q[6] = 0; q[7] = 2;
                  dev.sendFeatureReport(q);
                } catch (e0) {}
                const r = [...dev.getFeatureReport(0x06, 64)].slice(1); // 剥离 reportId
                // 校准（M HUB 解析器对照 + 12/12 稳定性采样验证）：payload[6] = 电量%
                // 下限 1：设备忙/链路切换瞬态会读到全零，0% 永不显示（真 0% = 设备已死）
                if (r.length > 6 && r[6] >= 1 && r[6] <= 100) percent = r[6];
                // 快照语义修正（v1.1.4）：payload[6] 实为【链路会话快照】，不随放电刷新
                // （官方 M HUB 32% 时它仍报 62%）。推送帧的实时电量（4d 帧）存在则覆盖。
                if (d.vendorId === 0x3554 && d.productId === 0xfa09) {
                  const live = mchoseLivePercent();
                  if (live) percent = live.percent; // 帧值按构造永远比快照新，无条件优先
                }
              } catch (e2) {}
              try { dev.close(); } catch (e3) {}
            } catch (e) {}
          }

          if (percent >= 0) {
            batteryInterfaces.push(d.vendorId + ':' + d.productId + ':' + d.usagePage);
          }

          // 只保留有意义的条目：有电量读数的、或可识别类型的系统设备
          if (percent >= 0 || isSystemMouse || isSystemKeyboard || isHeadset || isVendorPage || (d.product && d.product.trim())) {
            const hint = DEVICE_TYPE_HINTS['0x' + d.vendorId.toString(16) + ':' + d.productId.toString(16)];
            let type = 'device';
            if (hint) type = hint;
            else if (isSystemMouse) type = 'mouse';
            else if (isSystemKeyboard) type = 'keyboard';
            else if (isHeadset) type = 'headset';
            else if (/mouse|鼠标/i.test(d.product || '')) type = 'mouse';
            else if (/keyboard|keyboard|键盘/i.test(d.product || '')) type = 'keyboard';
            else if (/headset|headphone|耳/i.test(d.product || '')) type = 'headset';
            out.push({
              vendorId: d.vendorId, productId: d.productId,
              id: 'hid-' + (d.vendorId || 0) + '-' + (d.productId || 0) + '-' + (d.interface || 0) + '-' + (d.usagePage || 0) + '-' + (d.usage || 0),
              name: (d.product || '').trim() || (d.manufacturer || '').trim(),
              type,
              percent,
              charging,
              isSystemMouse, isSystemKeyboard, isHeadset,
            });
          }
        }
        resolve({ devices: out, available: true, batteryInterfaces });
      } catch (e) {
        resolve({ devices: [], available: false, batteryInterfaces: [] });
      }
    });
  }

  /** 演示数据缓慢漂移，让曲线和百分比"活"起来 */
  _driftDemo() {
    return DEMO_DEVICES.map((d) => {
      if (this._demoDrift[d.id] === undefined) this._demoDrift[d.id] = d.percent;
      const cur = this._demoDrift[d.id];
      const next = Math.max(5, Math.min(100, cur + (Math.random() - 0.55) * 0.8));
      this._demoDrift[d.id] = next;
      return {
        id: d.id,
        name: d.name,
        type: d.type,
        percent: Math.round(next),
        connected: true,
        via: '演示数据',
        updatedAt: Date.now(),
      };
    });
  }

  _emit() {
    this.emit('updated', {
      devices: this.devices,
      hasRealData: this.hasRealData,
      bleError: this.bleError,
      hidAvailable: this.hidAvailable,
      demoMode: this.demoMode,
    });
  }
}

module.exports = { BatteryService, DEMO_DEVICES };
