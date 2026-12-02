// 画面（renderer）からメイン処理を呼ぶための窓口。
const { contextBridge, ipcRenderer } = require('electron');

const call = (name) => (...args) => ipcRenderer.invoke(name, ...args);
const on = (channel) => (fn) => {
  const h = (_e, data) => fn(data);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('launcher', {
  room: {
    status: call('room:status'),
    create: call('room:create'),
    unlock: call('room:unlock'),
    lock: call('room:lock'),
    rename: call('room:rename'),
    changePass: call('room:changePass'),
    reset: call('room:reset'),
  },
  catalog: call('catalog:load'),
  installed: call('apps:installed'),
  check: call('apps:check'),
  install: call('apps:install'),
  uninstall: call('apps:uninstall'),
  play: call('apps:play'),
  running: call('apps:running'),
  openFolder: call('apps:openFolder'),
  openRepo: call('apps:openRepo'),
  selfUpdate: { install: call('launcher:installUpdate'), check: call('launcher:checkUpdate') },
  openData: call('launcher:openData'),
  onProgress: on('progress'),
  onRunning: on('running'),
  onSelfUpdate: on('self-update'),
});
