const { app, BrowserWindow, Menu, session, shell, ipcMain, powerSaveBlocker } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { registerScheme, registerHandler } = require('./protocol');
const { applyPendingUpdate, startUpdateChecker, checkAndDownload, readStagedVersion } = require('./updater');

// package.json is named "eise" now, but builds up to and including 2026.09.19
// shipped as "nuxt-app" and Electron derived the app name from it. setName keeps
// the menu titles right on any build; LEGACY_APP_NAME below is only about
// finding the profile those older installs left on disk.
const APP_NAME = 'Eise';
const LEGACY_APP_NAME = 'nuxt-app';
app.setName(APP_NAME);
useExistingProfileIfPresent();

/**
 * Electron derives the userData directory name from the app name, so renaming the
 * app would point existing installs at an empty directory and strand the profile
 * they already have under the old name: the downloaded app-files, a staged update,
 * localStorage and the first-launch marker. Keep using that directory when it is
 * already there rather than moving anything — nothing on disk changes either way.
 * Fresh installs get a directory named after the app. An explicit --user-data-dir
 * always wins and short-circuits this entirely, so a test build can be launched
 * against a throwaway profile without reading the real one.
 */
function useExistingProfileIfPresent() {
  if (process.argv.some(arg => arg.startsWith('--user-data-dir'))) return;
  try {
    const existing = path.join(app.getPath('appData'), LEGACY_APP_NAME);
    const hasProfile = fs.existsSync(path.join(existing, 'app-files')) ||
      fs.existsSync(path.join(existing, 'first-launch.json'));
    if (hasProfile) app.setPath('userData', existing);
  } catch (err) {
    console.error('Could not resolve the existing profile, using the default:', err.message);
  }
}

// Enable WebGPU.
app.commandLine.appendSwitch('enable-unsafe-webgpu');

/**
 * Chromium feature flags. appendSwitch REPLACES the value for a switch rather
 * than appending to it, so every feature has to go through this one
 * comma-joined call.
 *
 * SharedArrayBuffer: ffmpeg.wasm's pthread runtime needs SAB, and SAB is gated
 * behind cross-origin isolation. protocol.js sets COOP/COEP on every app://
 * response, but Chromium does not grant cross-origin isolation to a custom
 * non-HTTP scheme, so `crossOriginIsolated` is false and SAB is undefined in
 * the renderer. The result was that FFmpeg threw FFmpegUnsupportedError before
 * it ever loaded, for every desktop install, for at least 90 days — and because
 * the thrown error's handler shows a card and returns without a terminal event,
 * it produced silent and cancelled jobs rather than anything reportable.
 *
 * Vulkan is a Linux concern only: WebGPU goes through Metal on macOS and D3D12
 * on Windows, so forcing it there buys nothing.
 */
const chromiumFeatures = ['SharedArrayBuffer'];
if (process.platform === 'linux') {
  chromiumFeatures.push('Vulkan');
}
app.commandLine.appendSwitch('enable-features', chromiumFeatures.join(','));

/**
 * GPU stability switches. Stacking issues long compute dispatches, which is the
 * exact shape of work Chromium's GPU watchdog and crash limiter are tuned
 * against, and `device_lost` is the largest gpu_condition bucket in analytics.
 *
 * The watchdog is raised rather than disabled (--disable-gpu-watchdog also
 * exists) so a genuinely wedged GPU still recovers instead of hanging the app
 * forever. Without --disable-gpu-process-crash-limit, Chromium quietly falls
 * back to software rendering after a few GPU-process crashes, which presents as
 * "it still runs but is impossibly slow" rather than as an error anyone can
 * report. --ignore-gpu-blocklist is worth the risk of a suspect driver, because
 * a blocklisted adapter means no WebGPU at all, i.e. a dead window.
 */
app.commandLine.appendSwitch('gpu-watchdog-timeout-seconds', '60');
app.commandLine.appendSwitch('disable-gpu-process-crash-limit');
app.commandLine.appendSwitch('ignore-gpu-blocklist');

// Long stacks have to survive the window being minimized or hidden. Pairs with
// backgroundThrottling: false on the BrowserWindow below.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// Register custom protocol scheme — must happen before app ready
registerScheme();

/**
 * Resolve which directory to serve static files from.
 * Prefers userData/app-files/ (updated version) over bundled resources/app-files/.
 */
function getAppFilesDir() {
  const updated = path.join(app.getPath('userData'), 'app-files');
  if (fs.existsSync(path.join(updated, 'index.html'))) {
    return updated;
  }
  // Bundled copy inside packaged app
  const bundled = path.join(process.resourcesPath || path.join(__dirname, '..'), 'app-files');
  if (fs.existsSync(path.join(bundled, 'index.html'))) {
    return bundled;
  }
  // Dev mode: use dist/ directly
  return path.join(__dirname, '..', 'dist');
}

/**
 * Stable identifier for this installation, stored next to the profile.
 *
 * Sessions are per-launch by design, so on desktop they can never show whether
 * anyone came back: every Electron session in analytics is a single day. This
 * is the cross-launch dimension, sent as `user_id` on every event and never
 * used for anything else. It stays in userData rather than localStorage so the
 * renderer cannot read or forge it, and so it survives the auto-updater
 * swapping out the web bundle underneath.
 */
function getInstallId() {
  const file = path.join(app.getPath('userData'), 'install-id');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f-]{36}$/i.test(existing)) return existing;
  } catch {
    // No id yet, or an unreadable one. Either way, mint a replacement.
  }
  const id = crypto.randomUUID();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, id, 'utf8');
  } catch (err) {
    // A read-only profile directory costs us cross-launch attribution, not the
    // app. Carry on with an id that lasts only as long as this process.
    console.error('Could not persist the install id:', err.message);
  }
  return id;
}

function createWindow(appFilesDir) {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // Read by preload.js off process.argv. Passed as an argument rather than
      // over IPC because the beacon needs it synchronously, before the first
      // page script runs.
      additionalArguments: [`--eise-install-id=${getInstallId()}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // needed for WebWorker GPU access
      backgroundThrottling: false // keep stacking running when minimized/hidden
    }
  });

  // Inject COOP/COEP headers for SharedArrayBuffer support
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Cross-Origin-Embedder-Policy': ['require-corp'],
        'Cross-Origin-Opener-Policy': ['same-origin']
      }
    });
  });

  // Open external links in system browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Also intercept navigation to external URLs
  win.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('http')) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  // EISE_RENDERER_LOG=1 mirrors the renderer's console into the main process
  // stdout. Renderer output normally only exists inside devtools, which makes a
  // headless or scripted run of the app produce no diagnostics at all. Off by
  // default so shipped builds stay quiet. Deliberately does NOT open devtools:
  // the point of the mirror is not needing it, and it is a keystroke away.
  if (process.env.EISE_RENDERER_LOG === '1') {
    win.webContents.on('console-message', (...args) => {
      // Electron 35+ passes a single details object; older versions pass
      // (event, level, message, line, sourceId). Accept both.
      const details = args[0];
      const message = typeof details === 'object' && details !== null && 'message' in details
        ? details.message
        : args[2];
      const level = typeof details === 'object' && details !== null && 'level' in details
        ? details.level
        : args[1];
      console.log(`[renderer:${level}] ${message}`);
    });
    // Report the two capabilities that decide whether ffmpeg.wasm can run at
    // all, so a scripted launch answers that question without anyone having to
    // open a page and read it.
    win.webContents.on('did-finish-load', async () => {
      try {
        const probe = await win.webContents.executeJavaScript(
          '({ sab: typeof SharedArrayBuffer !== "undefined",'
          + '   coi: typeof crossOriginIsolated !== "undefined" ? crossOriginIsolated : null,'
          + '   origin: location.origin })',
        );
        console.log(`[probe] SharedArrayBuffer=${probe.sab} crossOriginIsolated=${probe.coi} origin=${probe.origin}`);
      } catch (err) {
        console.log('[probe] failed:', err.message);
      }
    });
  }

  // Register protocol file handler
  registerHandler(appFilesDir);

  // Load the app
  win.loadURL('app://eise/index.html');

  return win;
}

function readAppVersion() {
  try {
    const pkg = require('../package.json');
    return pkg.version || 'dev';
  } catch {
    return 'dev';
  }
}

/**
 * Manifest of the web bundle currently being served. The shell self-updates from
 * https://eise.app, so this moves independently of the installer version and is
 * the only thing that says which UI you are actually looking at.
 */
function readContentManifest(appFilesDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(appFilesDir, 'version.json'), 'utf8'));
  } catch {
    return null;
  }
}

// "2026-09-19T18:57:43.687Z" -> "2026-09-19 18:57 UTC"
function formatManifestDate(iso) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso || '');
  return m ? `${m[1]} ${m[2]} UTC` : (iso || 'unknown');
}

function describeWebRelease(appFilesDir) {
  const manifest = readContentManifest(appFilesDir);
  if (!manifest) return 'bundled with installer';
  const commit = manifest.commit ? ` (${manifest.commit})` : '';
  return `${formatManifestDate(manifest.version)}${commit}`;
}

/**
 * About panel showing both versions: the installer this machine downloaded, and
 * the web release the auto-updater has since swapped in.
 */
function configureAboutPanel(appFilesDir) {
  const appVersion = readAppVersion();
  const webRelease = describeWebRelease(appFilesDir);

  app.setAboutPanelOptions({
    applicationName: APP_NAME,
    // Windows and Linux render only applicationName/applicationVersion/copyright,
    // so both versions have to fit on this single line there.
    applicationVersion: `${appVersion} · web release ${webRelease}`,
    version: webRelease, // macOS shows this in parentheses after the version
    credits: `Installed build ${appVersion}\nWeb release ${webRelease}\nhttps://eise.app`,
    copyright: 'Copyright (c) 2026 eise.app'
  });
}

/**
 * macOS builds a correct default menu once app.setName() has run. Windows and
 * Linux have no About entry in the default menu at all, so give them one.
 */
function buildMenu() {
  if (process.platform === 'darwin') return;
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: `About ${APP_NAME}`, role: 'about' }] }
  ]));
}

// IPC handlers
ipcMain.handle('get-app-version', () => readAppVersion());

ipcMain.handle('get-platform-info', () => {
  const manifest = readContentManifest(getAppFilesDir());
  return {
    platform: process.platform,
    arch: process.arch,
    app_version: readAppVersion(),
    // app_version is frozen at whatever installer was downloaded; these two track
    // the web bundle the shell actually runs after a self-update.
    content_version: manifest?.version || null,
    content_commit: manifest?.commit || null,
    // Set only on the launch that applied an update, so the renderer can emit
    // one electron_update_applied for it and nothing on ordinary launches.
    applied_update: appliedUpdate,
    electron_version: process.versions.electron,
    chrome_version: process.versions.chrome,
  };
});

/**
 * Manual update check, for the button on the Settings page. The background
 * checker only runs 10 seconds after launch and then every few hours, and an
 * update it stages applies on the NEXT launch, so without this a user who
 * just heard a fix shipped has no way to pull it in and no way to see what
 * state they are in.
 *
 * Returns the updater's own result verbatim: offline / up-to-date / ready /
 * failed. The renderer decides the wording.
 */
ipcMain.handle('check-for-updates', async (event) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    return await checkAndDownload(win, getAppFilesDir());
  } catch (err) {
    console.error('Manual update check failed:', err);
    return { status: 'failed', reason: err.message || String(err) };
  }
});

/**
 * Restart into a staged update. applyPendingUpdate() runs on launch, so the
 * relaunched process is the one that swaps the files in.
 */
ipcMain.handle('restart-app', () => {
  app.relaunch();
  app.quit();
});

/**
 * What is waiting to be applied, so the Settings page can say "restart to
 * finish" on arrival rather than only after the user presses the button.
 */
ipcMain.handle('get-staged-update', () => readStagedVersion());

// Returns true the very first time it's called for this install, false forever
// after. State is persisted to a small JSON file in userData so it survives app
// updates but not a full uninstall/reinstall (which is what we want — a reinstall
// should count as a fresh first launch).
ipcMain.handle('consume-first-launch', () => {
  try {
    const marker = path.join(app.getPath('userData'), 'first-launch.json');
    if (fs.existsSync(marker)) return false;
    fs.writeFileSync(marker, JSON.stringify({ ts: Date.now(), version: readAppVersion() }));
    return true;
  } catch (e) {
    console.warn('consume-first-launch failed:', e);
    return false;
  }
});

let powerSaveBlockerId = null;
ipcMain.handle('power-save-blocker-start', () => {
  if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
    return powerSaveBlockerId;
  }
  powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
  return powerSaveBlockerId;
});
ipcMain.handle('power-save-blocker-stop', () => {
  if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
    powerSaveBlocker.stop(powerSaveBlockerId);
  }
  powerSaveBlockerId = null;
});

// Which release this launch swapped in, if any. Read once at startup and
// handed to the renderer with the platform info, because the apply happens
// before any window exists and is otherwise invisible to analytics.
let appliedUpdate = null;

app.whenReady().then(() => {
  // Apply any pending update before creating the window
  appliedUpdate = applyPendingUpdate();

  const appFilesDir = getAppFilesDir();
  console.log('Serving app from:', appFilesDir);

  // Read after applyPendingUpdate() so both reflect what is actually running.
  configureAboutPanel(appFilesDir);
  buildMenu();

  const win = createWindow(appFilesDir);

  // Start background update checker after a short delay.
  //
  // EISE_NO_UPDATE=1 skips it. The checker downloads the live eise.app bundle
  // into userData/app-files, and getAppFilesDir() prefers that over the bundled
  // copy, so without this a local test build silently becomes production on the
  // next launch and you debug the wrong code.
  if (process.env.EISE_NO_UPDATE === '1') {
    console.log('EISE_NO_UPDATE=1 — skipping the web bundle update checker');
  } else {
    setTimeout(() => startUpdateChecker(win, appFilesDir), 10_000);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(appFilesDir);
    }
  });
});

app.on('window-all-closed', () => {
  app.quit();
});
