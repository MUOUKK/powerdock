<div align="center">

<img src="build/icon_v2.png" alt="PowerDock" width="128">

# 🔋 PowerDock

**Peripheral battery monitor for Windows — an edge-docking floating pill + full panel for your mouse, headset and more**

**Windows 外设电量监控悬浮条**——鼠标、耳机等设备的电量，贴在屏幕边缘，一眼可见

[![Version](https://img.shields.io/badge/version-1.1.4-1F6FEB)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-8B5CF6?style=flat&logo=opensourceinitiative&logoColor=white)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows-F43F5E?style=flat&logo=windows&logoColor=white)]()
[![Electron](https://img.shields.io/badge/Electron-33-47848F?style=flat&logo=electron&logoColor=white)]()
[![Author](https://img.shields.io/badge/Author-MUOUKK-10B981?style=flat&logo=github&logoColor=white)](https://github.com/MUOUKK)

</div>

## 🔍 What is PowerDock?

PowerDock is an **open-source peripheral battery monitor for Windows** built with Electron. It shows the battery level of your mouse, headset, keyboard and other devices as a **tiny transparent pill docked to any screen edge**, with a full management panel on demand.

**Keywords**: battery monitor, peripheral battery, mouse battery indicator, headset battery, Bluetooth BLE battery, HID battery report, GATT Battery Service, floating widget, edge docking, screen edge pill, Electron app, Windows desktop gadget, device dashboard, battery notification, 外设电量监控, 鼠标电量, 耳机电量, 电量悬浮条, 桌面电量挂件

- **Three battery channels**: HID brand-specific protocols (direct read, no driver install), Bluetooth GATT Battery Service (BLE), and system batteries (built-in / controllers) — fallback chain built in
- **Edge-docking pill**: a 10px transparent battery strip hugs any of the four screen edges; hover to expand, drag to re-dock, fully click-through outside the visible strip
- **Hybrid-DPI hardening**: years-long battle-tested fixes for multi-monitor mixed-DPI window positioning, input-routing death and compositor invisibility (see project history)
- **Full panel**: device list sorted by battery, usage statistics with history, 11-color theme swatches, low-battery notifications, tray tooltip with lowest battery
- **Hot-plug ready**: `WM_DEVICECHANGE` broadcast → rescan in ~2s, no restart needed

## ✨ 特性

- 🔋 **三通道电量读取**：HID 品牌协议直读（免驱）→ 蓝牙 GATT Battery Service（BLE）→ 系统电池，自动回退
- 💊 **贴边药丸悬浮条**：10px 透明电量细条，四边任贴；悬停展开成完整挂件，拖拽换边，透明余量完全点击穿透
- 🖥️ **多屏 / 混合 DPI 适配**：统一缩放根治跨屏内容错位；显示器热插拔自动重排
- 📊 **主面板**：设备列表按电量升序、使用时长统计与历史曲线、11 色主题色板
- 🔔 **低电量通知**：点击直达主面板；托盘悬停实时显示全局最低电量
- ⚡ **设备热插拔**：系统广播驱动，插拔 ~2 秒自动刷新，无需重启
- 🛡️ **健壮性**：node-hid 原生模块损坏时自动降级 BLE/系统电池；便携版数据目录持久化；输入失联自愈

## 🚀 快速开始

### 环境要求

- Windows 10 / 11
- Node.js 18+ 与 npm

### 开发运行

```bash
git clone https://github.com/MUOUKK/powerdock.git
cd powerdock
npm install
npm start
```

### 打包安装版 / 便携版

```bash
npm run dist    # electron-builder，输出到 dist2/
```

## 📁 目录结构

```
src/main/main.js               主进程：窗口、贴边停靠、拖拽、热插拔
src/main/batteryService.js     电量服务：HID / BLE / 系统电池三通道 + 缓存
src/main/brands.js             品牌识别
src/main/deviceProtocols.js    各品牌 HID 电量协议实现
src/main/store.js              设置持久化
src/preload.js                 安全桥接
src/renderer/                  主面板与悬浮条 UI（原生 HTML/CSS/JS）
build/                         应用图标
package.json                   electron-builder 打包配置（NSIS 安装版 + 便携版）
```

## ❓ FAQ

**Q: PowerDock 是什么？**
A: 一个开源的 Windows 外设电量监控工具（Electron），把鼠标/耳机等设备电量以透明贴边悬浮条常驻屏幕边缘，另有完整管理面板。

**Q: 支持哪些设备？**
A: 常见鼠标 / 耳机 / 键盘的 HID 电量协议（brands.js 内置品牌识别）、支持 GATT Battery Service 的 BLE 设备、以及系统电池（含手柄等）。未识别品牌自动回退系统通道。

**Q: 和 MouseDock 有什么区别？**
A: PowerDock 开源免费（MIT），多显示器 / 混合 DPI 场景深度适配，四边可贴、点击穿透、热插拔即插即显。

**Q: 为什么悬浮条在高分屏上偏小？**
A: 应用统一 1x 缩放以根治混合 DPI 内容错位，高 DPI 下控件按 CSS 像素 1:1 呈现（更锐利但小一号），可在设置页调整「悬浮条缩放」。

## 🔒 隐私说明

- 全部电量数据只在本地读取与保存，无任何账号、联网上传或遥测
- 设置与历史数据存放在用户数据目录；便携版随 exe 目录持久化

## ⚠️ 免责声明

> [!WARNING]
> 部分品牌的 HID 电量协议系社区逆向所得，仅供个人使用；厂商固件更新可能导致个别设备读数失效，欢迎提 Issue 反馈设备型号。

## 📄 License

[MIT](LICENSE)
