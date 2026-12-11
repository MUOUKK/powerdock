/**
 * PowerDock - 品牌适配表（扩展接口）
 *
 * 真实电量来源分三层，按优先级合并：
 *  1. BLE GATT Battery Service（0x180F）—— 蓝牙连接的设备通用，Windows 原生可读
 *  2. 品牌私有协议 —— 各家 2.4G 接收器为 HID RawReport 私有协议，需逐型号逆向，
 *     在此处注册 protocol reader（readViaReceiver(deviceInfo) => percent）
 *  3. 演示数据 —— 无真实设备时填充界面
 *
 * 新增品牌适配时：在 BRANDS 增加条目，并实现对应的 receiverReader。
 */
const BRANDS = [
  { key: 'atk',    name: 'ATK',          receiver: false },
  { key: 'vxe',    name: 'VXE',          receiver: false },
  { key: 'vgn',    name: 'VGN',          receiver: false },
  { key: 'scyrox', name: 'Scyrox 塞格斯', receiver: false },
  { key: 'ninjutso', name: 'Ninjutso',   receiver: false },
  { key: 'rapoo',  name: '雷柏 RAPOO',    receiver: false },
  { key: 'logitech', name: '罗技 Logitech', receiver: true },  // 罗技 HID++ 协议（路线图）
  { key: 'razer',  name: '雷蛇 Razer',    receiver: false },
  { key: 'mchose', name: '迈从 MCHOSE',   receiver: false },
  { key: 'lamzu',  name: '兰族 LAMZU',    receiver: false },
  { key: 'incott', name: '因科特 Incott',  receiver: false },
  { key: 'rog',    name: 'ROG',          receiver: false },
  { key: 'pulsar', name: '派世 Pulsar',   receiver: false },
  { key: 'vaxee',  name: 'VAXEE',        receiver: false },
  { key: 'finalmouse', name: 'Finalmouse', receiver: false },
  { key: 'rawm',   name: '仁魔 RAWM',     receiver: false },
  { key: 'attackshark', name: 'Attack Shark', receiver: false },
  { key: 'akko',   name: 'Akko',         receiver: false },
  { key: 'angrymiao', name: '怒喵 Angry Miao', receiver: false },
  { key: 'g-wolves', name: 'G-Wolves',   receiver: false },
  { key: 'lunafury', name: 'LunaFury',   receiver: false },
  { key: 'ipi',    name: 'IPI',          receiver: false },
  { key: 'zynoo',  name: 'ZYNOO',        receiver: false },
  { key: 'crdrako', name: 'CRDRAKO',    receiver: false },
];

/** 接收器 VID → 品牌/设备类型映射（实测采集） */
const RECEIVER_VIDS = {
  0x3554: { brand: 'mchose', name: '迈从 MCHOSE', device: 'mouse' },  // 2.4G Wireless Receiver (PID_FA09)
};

/** 根据设备名猜测品牌（用于界面展示） */
function detectBrand(deviceName = '', vendorId) {
  const n = deviceName.toLowerCase();
  for (const b of BRANDS) {
    const probe = b.key.replace(/[^a-z0-9]/g, '');
    if (probe && n.includes(probe)) return b;
    const en = b.name.split(' ')[0].toLowerCase();
    if (en && n.includes(en)) return b;
  }
  if (vendorId && RECEIVER_VIDS[vendorId]) return RECEIVER_VIDS[vendorId];
  return null;
}

module.exports = { BRANDS, detectBrand, RECEIVER_VIDS };
