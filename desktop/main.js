// 轻松日程 · 桌面壳
//
// 职责：把同目录上一级的本地 Web 服务（server.mjs）包进一个独立应用窗口。
// 启动顺序：探测已在运行的实例 → 没有则用 Electron 自带 Node 拉起 server.mjs
//          → 从 stdout 解析真实端口 → 加载页面。
// 退出时只清理自己拉起的子进程，用户手动开着的服务不受影响。

const electron = require('electron');

// 以纯 Node 方式启动时（例如环境里残留 ELECTRON_RUN_AS_NODE=1），
// require('electron') 只会返回二进制路径，这里给出可读的提示而不是 TypeError。
if (typeof electron === 'string' || !electron.app) {
  console.error(
    [
      '轻松日程桌面版必须由 Electron 启动。',
      '当前进程带有 ELECTRON_RUN_AS_NODE，已退化为纯 Node 模式。',
      '请清除该环境变量后重新打开，或直接双击桌面上的「轻松日程」图标。',
    ].join('\n'),
  );
  process.exit(1);
}

const { app, BrowserWindow, Menu, shell, dialog, Tray, Notification, nativeImage, powerMonitor } = electron;
const { shouldStartSilently, syncAutoLaunch } = require('./auto-launch.cjs');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');

const ROOT = [path.resolve(__dirname, '..'), process.resourcesPath, path.dirname(process.execPath)]
  .find(dir => dir && fs.existsSync(path.join(dir, 'server.mjs'))) || path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'server.mjs');
const ICON = path.join(__dirname, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const APP_ID = 'com.qingsong.rili.desktop';

const PORT_START = Number(process.env.PORT) || 7788;
const PORT_TRIES = process.env.PORT ? 1 : 20;
const STARTUP_TIMEOUT_MS = 20000;

let mainWindow = null;
let serverProc = null;
let serverUrl = null;
let ownsServer = false;
let quitting = false;
let restarting = false;
let updateState = null;
let tray, stream, reconnectTimer, heartbeat, forceShow = false, navigating = null;
let launchedSilently = false, trayHintShown = false, balloonPayload = null;
let prefs = { autoLaunch: false, silentLaunch: false, closeToTray: true };
let prefsLoaded = false, syncChain = Promise.resolve(), status = {};
let autoLaunchApplied = false, autoLaunchError = null, lastNotifyError = null;
const delivered = new Map();
const activeNotifications = new Set();

/** 只探测桌面协议，避免加载整份日程或附着到不支持托盘的旧服务。 */
function probe(port, timeout = 1200) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/api/desktop/prefs', timeout },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 65536) req.destroy();
        });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            resolve(res.statusCode === 200 && typeof data.autoLaunch === 'boolean' && typeof data.closeToTray === 'boolean');
          } catch {
            resolve(false);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.on('close', () => resolve(false));
  });
}

/** 依次探测端口，返回已在运行的服务地址 */
async function findRunningServer() {
  for (let i = 0; i < PORT_TRIES; i += 1) {
    const port = PORT_START + i;
    if (await probe(port)) return `http://127.0.0.1:${port}`;
  }
  return null;
}

/** 用 Electron 自带的 Node 跑 server.mjs，并从日志里拿到实际端口 */
function startServer() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(SERVER_ENTRY)) {
      reject(new Error(`未找到服务入口：${SERVER_ENTRY}`));
      return;
    }

    serverProc = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      env: { ...process.env, NO_OPEN: '1', ELECTRON_RUN_AS_NODE: '1', NODE_USE_ENV_PROXY: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    ownsServer = true;

    let settled = false;
    let buffer = '';

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };

    const handleChunk = (text) => {
      if (settled) return;
      buffer += text;
      const match = buffer.match(/http:\/\/127\.0\.0\.1:(\d{2,5})/);
      if (match) finish(resolve, `http://127.0.0.1:${match[1]}`);
    };

    serverProc.stdout.setEncoding('utf8');
    serverProc.stdout.on('data', handleChunk);
    serverProc.stderr.setEncoding('utf8');
    serverProc.stderr.on('data', (chunk) => {
      process.stderr.write(chunk);
      handleChunk(chunk);
    });

    serverProc.on('error', (err) => finish(reject, err));
    serverProc.on('exit', (code) => {
      if (!settled) finish(reject, new Error(`服务进程提前退出（code ${code}）`));
      else if (!quitting) {
        dialog.showErrorBox('轻松日程', '后台服务已停止，请重新打开应用。');
        app.quit();
      }
    });

    const timer = setTimeout(() => {
      finish(reject, new Error(`启动超时（${STARTUP_TIMEOUT_MS / 1000} 秒内未就绪）`));
    }, STARTUP_TIMEOUT_MS);
  });
}

function stopServer() {
  if (!serverProc || !ownsServer) return;
  const pid = serverProc.pid;
  serverProc = null;
  try {
    // Windows 上按进程树结束，避免残留 node 子进程
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    /* 忽略清理失败 */
  }
}

/** 优雅停止自启服务进程并最多等待 timeoutMs，避免重启时端口残留占用 */
function stopServerGracefully(timeoutMs = 3000) {
  if (!serverProc || !ownsServer) return Promise.resolve();
  const proc = serverProc;
  const pid = proc.pid;
  serverProc = null;
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    let forceTimer = null;
    let maxTimer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      clearTimeout(maxTimer);
      resolve();
    };
    proc.once('exit', done);
    proc.once('close', done);

    try {
      if (process.platform === 'win32') {
        // 先尝试温和关闭，超时后强制结束进程树
        spawn('taskkill', ['/PID', String(pid), '/T'], { windowsHide: true });
        forceTimer = setTimeout(() => {
          try {
            spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
          } catch {}
        }, Math.min(1200, Math.floor(timeoutMs / 2)));
      } else {
        process.kill(pid, 'SIGTERM');
        forceTimer = setTimeout(() => {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }, Math.min(1800, Math.floor(timeoutMs * 0.65)));
      }
    } catch {
      done();
      return;
    }

    maxTimer = setTimeout(done, timeoutMs);
  });
}

async function relaunchForUpdate() {
  if (restarting) return;
  restarting = true;
  quitting = true;
  clearInterval(heartbeat);
  clearTimeout(reconnectTimer);
  stream?.destroy();
  stream = null;
  try {
    await stopServerGracefully(3000);
  } catch {}
  try {
    tray?.destroy();
    tray = null;
  } catch {}
  try {
    app.relaunch();
  } catch (err) {
    console.error('应用重启安排失败:', err);
  }
  app.exit(0);
}

function buildMenu() {
  const template = [
    {
      label: '应用',
      submenu: [
        { label: '打开数据目录', click: () => shell.openPath(process.env.QINGSONG_DATA_DIR || path.join(ROOT, 'data')) },
        { type: 'separator' },
        { label: '退出', accelerator: process.platform === 'darwin' ? 'Cmd+Q' : undefined, role: 'quit' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', accelerator: 'CmdOrCtrl+R', role: 'reload' },
        { label: '强制重新加载', accelerator: 'CmdOrCtrl+Shift+R', role: 'forceReload' },
        { type: 'separator' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '开发者工具', accelerator: 'F12', role: 'toggleDevTools' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow(url) {
  const winIcon = [ICON, path.join(__dirname, 'build', 'icon.png')]
    .map(file => nativeImage.createFromPath(file))
    .find(image => !image.isEmpty()) || ICON;
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    title: '轻松日程',
    icon: winIcon,
    backgroundColor: '#f3eeee',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  if (process.platform === 'win32') {
    if (typeof mainWindow.setIcon === 'function') mainWindow.setIcon(winIcon);
    if (typeof mainWindow.setAppDetails === 'function') {
      mainWindow.setAppDetails({
        appId: APP_ID,
        appIconPath: ICON,
        appIconIndex: 0,
        relaunchCommand: `"${process.execPath}" "${__dirname}"`,
        relaunchDisplayName: '轻松日程',
      });
    }
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    mainWindow.focus();
  });
  for (const event of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore']) mainWindow.on(event, hello);
  mainWindow.webContents.on('did-finish-load', navigate);
  mainWindow.on('close', event => {
    if (quitting || !prefs.closeToTray || !tray) return;
    event.preventDefault();
    mainWindow.hide();
    if (!trayHintShown && process.platform === 'win32') {
      trayHintShown = true;
      balloonPayload = null;
      tray.displayBalloon({ title: '轻松日程已驻留托盘', content: '点击图标可恢复窗口，右键菜单可退出。' });
    }
  });

  // 站内链接留在窗口内，外部链接交给系统浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (!isInternal(target) && /^https?:\/\//i.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (!isInternal(target)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(target)) shell.openExternal(target);
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadURL(url);
}

function isInternal(target) {
  try { return new URL(target).origin === serverUrl; } catch { return false; }
}

async function request(route, body) {
  const res = await fetch(serverUrl + route, { method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const data = await res.json();
  if (!res.ok || data.ok === false) throw new Error(data.error || res.statusText);
  return data;
}

function hello() {
  if (!serverUrl || quitting) return;
  return request('/api/desktop/hello', { platform: process.platform, isPackaged: app.isPackaged,
    autoLaunchSupported: ['win32', 'darwin'].includes(process.platform), traySupported: !!tray,
    notificationSupported: Notification.isSupported(), launchedSilently, autoLaunchApplied, autoLaunchError, lastNotifyError,
    windowVisible: !!mainWindow?.isVisible() && !mainWindow.isMinimized(), windowFocused: !!mainWindow?.isFocused() }).catch(() => {});
}

function navigate() {
  if (!navigating || !mainWindow || mainWindow.webContents.isLoading() || !isInternal(mainWindow.webContents.getURL())) return;
  if (new URL(mainWindow.webContents.getURL()).pathname === '/bridge.html') {
    mainWindow.loadURL(serverUrl).catch(console.error);
    return;
  }
  const payload = navigating;
  navigating = null;
  mainWindow.webContents.executeJavaScript('window.__qingsongNavigate?.(' + JSON.stringify(payload) + ')').catch(console.error);
}

function showMainWindow(payload) {
  forceShow = true;
  if (payload?.tab) navigating = payload;
  if (!serverUrl || quitting) return;
  if (!mainWindow) return createWindow(serverUrl);
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  navigate();
}

function statusLine() {
  const s = status.scheduler || {};
  if (status.running) return '正在整理中…';
  if (s.status === 'no_groups') return '等待选择通知群';
  if (s.status === 'backend_not_ready') return '等待配置 AI 渠道';
  if (s.status === 'grace') return '唤醒后即将补跑';
  const at = s.pendingRetry?.nextRetryAt || s.nextRunAt;
  if (!at) return '未设置自动整理';
  return (s.pendingRetry ? '下次重试 ' : '下次整理 ') + new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function refreshTray() {
  if (!tray || quitting) return;
  const line = statusLine();
  tray.setToolTip('轻松日程 · ' + line);
  const toggle = (key, label) => ({ type: 'checkbox', label, checked: !!prefs[key], click: item => {
    request('/api/settings', { [key]: item.checked }).then(data => applyPrefs(data.settings)).catch(err => { console.error(err); refreshTray(); });
  } });
  const updateItems = (updateState?.state === 'ready' && updateState?.latest)
    ? [{
        label: `更新至 v${updateState.latest}（已下载）`,
        click: () => {
          request('/api/update/apply', { tag: updateState.tag, restart: true })
            .catch(() => showMainWindow({ tab: 'settings', stab: 'system' }));
        },
      }]
    : [];
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: line, enabled: false }, { label: '打开轻松日程', click: () => showMainWindow() },
    ...updateItems,
    { label: status.running ? '正在整理中…' : '立即整理', enabled: !status.running,
      click: () => request('/api/run', {}).catch(() => showMainWindow({ tab: 'settings', stab: 'ai' })) },
    { type: 'separator' },
    { label: '手机通道 · ' + ({ connected: '已加密连接', connecting: '正在连接', error: '连接异常' }[status.relayStatus] || '未开启'), enabled: false },
    { label: '发送今日汇总到手机', enabled: !!status.relayStatus && status.relayStatus !== 'disabled',
      click: () => request('/api/bridge/digest-now', {}).catch(console.error) },
    { type: 'separator' }, toggle('autoLaunch', '开机自动启动'), toggle('silentLaunch', '开机静默启动'),
    toggle('closeToTray', '关闭时最小化到托盘'), { type: 'separator' }, { label: '退出轻松日程', click: () => app.quit() },
  ]));
}

function createTray() {
  try {
    const files = [ICON, path.join(__dirname, 'build', 'icon.png')];
    const icon = files.map(file => nativeImage.createFromPath(file)).find(image => !image.isEmpty()) || nativeImage.createEmpty();
    tray = new Tray(icon);
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
    tray.on('balloon-click', () => showMainWindow(balloonPayload));
    refreshTray();
  } catch (error) { console.error('托盘不可用', error.message); }
}

function applyPrefs(next) {
  const changed = prefsLoaded ? next.autoLaunch !== prefs.autoLaunch || (next.autoLaunch && next.silentLaunch !== prefs.silentLaunch)
    : next.autoLaunch || next.autoLaunchRevision;
  prefs = { autoLaunch: next.autoLaunch, silentLaunch: next.silentLaunch, closeToTray: next.closeToTray };
  prefsLoaded = true;
  refreshTray();
  if (!changed) return;
  syncChain = syncChain.then(async () => {
    const result = await syncAutoLaunch({ platform: process.platform, enabled: next.autoLaunch, silent: next.silentLaunch,
      execPath: process.execPath, desktopDir: __dirname, isPackaged: app.isPackaged });
    if (!result.error) autoLaunchApplied = result.applied;
    autoLaunchError = result.error;
    hello();
  });
}

function notificationFailed(item, reason) {
  lastNotifyError = String(reason || '系统通知不可用');
  if (tray && process.platform === 'win32') {
    balloonPayload = item.payload;
    tray.displayBalloon({ title: item.title, content: item.body });
  }
  hello();
}

function deliver(item) {
  if (!item.id || item.expiresAt <= Date.now()) return;
  if (!delivered.has(item.id)) {
    delivered.set(item.id, item.expiresAt);
    try {
      if (!Notification.isSupported()) throw new Error('当前系统不支持原生通知');
      const note = new Notification({ title: item.title, body: item.body, icon: ICON });
      activeNotifications.add(note);
      note.once('show', () => { if (lastNotifyError) { lastNotifyError = null; hello(); } });
      note.once('click', () => { activeNotifications.delete(note); showMainWindow(item.payload); });
      note.once('close', () => activeNotifications.delete(note));
      note.once('failed', (_, error) => { activeNotifications.delete(note); notificationFailed(item, error); });
      note.show();
    } catch (error) { notificationFailed(item, error.message); }
  }
  request('/api/notifications/ack', { id: item.id }).catch(() => {});
}

async function pullPending() {
  try {
    const { notifications } = await request('/api/notifications/pending');
    for (const item of notifications) deliver(item);
    for (const [id, expiry] of delivered) if (expiry <= Date.now()) delivered.delete(id);
  } catch { /* 心跳和重连时再拉取 */ }
}

function connectStream() {
  if (quitting || stream) return;
  clearTimeout(reconnectTimer);
  const req = stream = http.get(serverUrl + '/api/desktop/stream', res => {
    if (res.statusCode !== 200) { res.resume(); req.destroy(); return; }
    res.setEncoding('utf8');
    let buffer = '';
    res.on('data', chunk => {
      buffer += chunk;
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const match = /^event: (\w+)\ndata: (.+)$/s.exec(event);
        if (!match) continue;
        try {
          const data = JSON.parse(match[2]);
          if (match[1] === 'prefs') applyPrefs(data);
          if (match[1] === 'status') { status = data; refreshTray(); }
          if (match[1] === 'update') { updateState = data; refreshTray(); }
          if (match[1] === 'restart') { void relaunchForUpdate(data); }
          if (match[1] === 'notification') deliver(data);
          if (match[1] === 'hello') { hello(); pullPending(); }
        } catch (error) { console.error(error.message); }
      }
    });
    res.on('error', () => req.destroy());
  });
  req.setTimeout(40_000, () => req.destroy());
  req.on('error', () => {});
  req.on('close', () => {
    if (stream !== req) return;
    stream = null;
    if (!quitting) reconnectTimer = setTimeout(connectStream, 2000);
  });
}

async function bootstrap() {
  try {
    launchedSilently = shouldStartSilently({ argv: process.argv,
      wasOpenedAsHidden: process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAsHidden });
    createTray();
    serverUrl = await findRunningServer() || await startServer();
    const data = await request('/api/state');
    status = { relayStatus: data.bridge?.relayStatus, running: data.state.running, scheduler: data.scheduler };
    updateState = await request('/api/update/status').catch(() => null);
    applyPrefs(data.settings);
    if (forceShow || !launchedSilently || !tray) showMainWindow();
    connectStream();
    hello();
    heartbeat = setInterval(() => { hello(); connectStream(); pullPending(); }, 15_000);
    const wake = () => {
      request('/api/scheduler/wake', {}).catch(console.error);
      connectStream();
      hello();
      pullPending();
    };
    powerMonitor.on('resume', wake);
    powerMonitor.on('unlock-screen', wake);
  } catch (err) {
    dialog.showErrorBox('轻松日程启动失败', String(err.message || err));
    app.quit();
  }
}

if (process.env.QINGSONG_DESKTOP_INSTANCE_LOCK !== '0' && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
  app.on('activate', () => { if (serverUrl) showMainWindow(); });
  app.setAppUserModelId(APP_ID);
  buildMenu();
  app.whenReady().then(bootstrap);
  app.on('window-all-closed', () => {
    if (quitting || !prefs.closeToTray || !tray) app.quit();
  });
  app.on('before-quit', () => {
    quitting = true;
    clearInterval(heartbeat);
    clearTimeout(reconnectTimer);
    stream?.destroy();
    tray?.destroy();
    tray = null;
    stopServer();
  });
  app.on('will-quit', stopServer);
}
