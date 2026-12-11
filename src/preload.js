/**
 * PowerDock 预加载桥：安全暴露最小 IPC 面
 * - state:get / settings:set / devices:rescan  常规状态与设置
 * - history:get / usage:get                    大数据按需拉取（不进常规广播）
 * - panel:show                                 悬浮条双击打开主面板
 * - setClickThrough                            药丸停靠态透明余量点击穿透开关
 * - dock-anim / dock-state                     贴边动画与状态（主进程 → 渲染层）
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('powerdock', {
  getState: () => ipcRenderer.invoke('state:get'),
  getHistory: () => ipcRenderer.invoke('history:get'),
  getUsage: () => ipcRenderer.invoke('usage:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  rescan: () => ipcRenderer.invoke('devices:rescan'),

  dragStart: () => ipcRenderer.invoke('float:drag-start'),
  hoverPing: () => ipcRenderer.invoke('float:hover'),
  dragEnd: () => ipcRenderer.invoke('float:drag-end'),
  setClickThrough: (on) => ipcRenderer.invoke('float:click-through', on),
  showMainPanel: () => ipcRenderer.invoke('panel:show'),
  minimize: () => ipcRenderer.invoke('window:minimize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  quit: () => ipcRenderer.invoke('app:quit'),
  floatCorner: (c) => ipcRenderer.invoke('float:corner', c),

  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
  onDockState: (cb) => ipcRenderer.on('dock-state', (_e, s) => cb(s)),
  onDockAnim: (cb) => ipcRenderer.on('dock-anim', (_e, a) => cb(a)),
});
