const { contextBridge, ipcRenderer } = require('electron');

// Injected by the main process via webPreferences.additionalArguments. Exposed
// synchronously (not over invoke()) because beacon.js reads it while building
// the very first event body.
const INSTALL_ID_PREFIX = '--eise-install-id=';
const installIdArg = process.argv.find(arg => arg.startsWith(INSTALL_ID_PREFIX));
const installId = installIdArg ? installIdArg.slice(INSTALL_ID_PREFIX.length) : null;

contextBridge.exposeInMainWorld('electronAPI', {
  installId,
  getVersion: () => ipcRenderer.invoke('get-app-version'),
  onUpdateAvailable: (cb) => {
    ipcRenderer.on('update-available', (_event, info) => cb(info));
  },
  onUpdateReady: (cb) => {
    ipcRenderer.on('update-ready', () => cb());
  },
  // A background update that could not be downloaded. Nothing used to hear
  // about these, which is why a six-week outage went unreported.
  onUpdateFailed: (cb) => {
    ipcRenderer.on('update-failed', (_event, info) => cb(info));
  },
  // Update controls for the Settings page. A web bundle can self-update past
  // the shell it runs in, so the renderer must feature-detect these rather
  // than assume they exist: an installer from before this shipped has no
  // handler for them.
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  getStagedUpdate: () => ipcRenderer.invoke('get-staged-update'),
  restartApp: () => ipcRenderer.invoke('restart-app'),
  startPowerSaveBlocker: () => ipcRenderer.invoke('power-save-blocker-start'),
  stopPowerSaveBlocker: () => ipcRenderer.invoke('power-save-blocker-stop'),
  getPlatformInfo: () => ipcRenderer.invoke('get-platform-info'),
  consumeFirstLaunch: () => ipcRenderer.invoke('consume-first-launch')
});
