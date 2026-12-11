/**
 * PowerDock 轻量 JSON 持久化：原子写（临时文件 + 替换），防抖落盘
 */
const fs = require('fs');
const path = require('path');

class Store {
  constructor(filePath, defaults = {}) {
    this.filePath = filePath;
    this._timer = null;
    this.data = JSON.parse(JSON.stringify(defaults));
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      if (fs.existsSync(filePath)) {
        Object.assign(this.data, JSON.parse(fs.readFileSync(filePath, 'utf8')));
      }
    } catch (e) {
      console.warn('[store] load failed, using defaults:', e.message);
    }
  }

  get(key, fallback) {
    if (key === undefined) return this.data;
    const v = this.data[key];
    return v === undefined ? fallback : v;
  }

  set(key, value) {
    this.data[key] = value;
    this._schedule();
  }

  patch(obj) {
    Object.assign(this.data, obj);
    this._schedule();
  }

  /** 只更新内存不触发落盘（高频写入用；定期 set() 或退出 _flush() 收尾） */
  setMemory(key, value) {
    this.data[key] = value;
  }

  _schedule() {
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; this._flush(); }, 800);
  }

  /** 原子写：先写临时文件再替换；被杀软短暂锁文件时自动重试 */
  _flush() {
    try {
      const tmp = this.filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (e) {
      console.warn('[store] flush failed, retrying:', e.message);
      if (!this._retryTimer) {
        this._retryTimer = setTimeout(() => { this._retryTimer = null; this._flush(); }, 5000);
      }
    }
  }
}

module.exports = Store;
