import { is } from '@electron-toolkit/utils';
import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  nativeImage,
  screen,
  session,
  shell
} from 'electron';
import { join } from 'path';

import { getSharedStore } from './config';
import {
  canResizeNormalWindow,
  getWindowModeController,
  initializeWindowMode,
  isMiniWindow
} from './window-mode';
import type { WindowState } from './window-size';
import {
  applyContentZoom,
  applyInitialState,
  calculateMinimumWindowSize,
  DEFAULT_MAIN_HEIGHT,
  DEFAULT_MAIN_WIDTH,
  DEFAULT_MINI_HEIGHT,
  DEFAULT_MINI_WIDTH,
  getWindowOptions,
  getWindowState,
  initWindowSizeHandlers,
  saveWindowState
} from './window-size';

const store = getSharedStore();

// 保存主窗口引用，以便在 activate 事件中使用
let mainWindowInstance: BrowserWindow | null = null;
let isPlaying = false;
let isAppQuitting = false;
// 保存 macOS 下最大化（铺满工作区）前的正常窗口位置与大小
let macPreMaximizedBounds: Electron.Rectangle | null = null;
let isMacWorkAreaMaximized = false;

type LyricWindowControlsState = { scopeId: number; active: boolean; showButtons: boolean };
const lyricWindowControls = new WeakMap<BrowserWindow, LyricWindowControlsState>();

function applyNativeWindowButtonVisibility(win: BrowserWindow): void {
  if (process.platform !== 'darwin' || win.isDestroyed()) return;
  const lyricControls = lyricWindowControls.get(win);
  win.setWindowButtonVisibility(
    !isMiniWindow(win) && (!lyricControls?.active || lyricControls.showButtons)
  );
}

function getWindowController(win: BrowserWindow) {
  const existingController = getWindowModeController(win);
  if (existingController) return existingController;
  let preMiniModeState: WindowState = getWindowState() || {
    width: DEFAULT_MAIN_WIDTH,
    height: DEFAULT_MAIN_HEIGHT,
    isMaximized: false
  };

  return initializeWindowMode(win, {
    captureNormalState: () => {
      preMiniModeState = saveWindowState(win);
      if (win.isFullScreen() || getWindowModeController(win)?.isFullScreenTransitioning) {
        preMiniModeState = { ...win.getNormalBounds(), isMaximized: preMiniModeState.isMaximized };
      }
      if (process.platform === 'darwin' && isMacWorkAreaMaximized && macPreMaximizedBounds) {
        preMiniModeState = { ...macPreMaximizedBounds, isMaximized: true };
      }
    },
    enterMini: () => {
      const display = screen.getDisplayMatching(win.getBounds());
      const { width, x, y } = display.workArea;
      isMacWorkAreaMaximized = false;
      win.unmaximize();
      if (process.platform === 'darwin') {
        win.setFullScreenable(false);
        applyNativeWindowButtonVisibility(win);
      }
      win.setMinimumSize(DEFAULT_MINI_WIDTH, DEFAULT_MINI_HEIGHT);
      win.setMaximumSize(DEFAULT_MINI_WIDTH, DEFAULT_MINI_HEIGHT);
      win.setSize(DEFAULT_MINI_WIDTH, DEFAULT_MINI_HEIGHT, false);
      win.setPosition(x + width - DEFAULT_MINI_WIDTH - 20, y + 20, false);
      win.setAlwaysOnTop(true);
      win.setSkipTaskbar(false);
      win.setResizable(false);
      win.webContents.setZoomFactor(1);
      win.webContents.send('navigate', '/mini');
      win.webContents.send('mini-mode', true);
    },
    restoreMain: () => {
      win.setResizable(true);
      win.setMaximumSize(0, 0);
      const { minWidth, minHeight } = calculateMinimumWindowSize();
      win.setMinimumSize(minWidth, minHeight);
      win.setAlwaysOnTop(false);
      win.setSkipTaskbar(false);
      if (process.platform === 'darwin') {
        win.setFullScreenable(true);
        applyNativeWindowButtonVisibility(win);
      }

      if (preMiniModeState.x !== undefined && preMiniModeState.y !== undefined) {
        win.setBounds(
          {
            x: preMiniModeState.x,
            y: preMiniModeState.y,
            width: preMiniModeState.width,
            height: preMiniModeState.height
          },
          false
        );
      } else {
        win.setSize(preMiniModeState.width, preMiniModeState.height, false);
        win.center();
      }
      if (preMiniModeState.isMaximized) {
        if (process.platform === 'darwin') {
          macPreMaximizedBounds = win.getBounds();
          isMacWorkAreaMaximized = true;
          win.setBounds(screen.getDisplayMatching(macPreMaximizedBounds).workArea, false);
          win.webContents.send('window-maximized-state', true);
        } else {
          win.maximize();
        }
      }
      applyContentZoom(win);
      win.webContents.send('navigate', '/');
      win.webContents.send('mini-mode', false);
    }
  });
}

export function isWindowMaximized(win: BrowserWindow): boolean {
  if (!win || win.isDestroyed()) return false;
  if (win.isFullScreen()) return true;

  if (process.platform === 'darwin') {
    if (isMacWorkAreaMaximized) return true;
    try {
      const currentBounds = win.getBounds();
      const display = screen.getDisplayMatching(currentBounds);
      const { workArea } = display;
      const isMatchingWorkArea =
        Math.abs(currentBounds.x - workArea.x) <= 2 &&
        Math.abs(currentBounds.y - workArea.y) <= 2 &&
        Math.abs(currentBounds.width - workArea.width) <= 2 &&
        Math.abs(currentBounds.height - workArea.height) <= 2;
      return isMatchingWorkArea;
    } catch {
      return false;
    }
  }

  return win.isMaximized();
}

export function toggleWindowMaximize(win: BrowserWindow): void {
  if (!win || win.isDestroyed()) return;
  const controller = getWindowController(win);
  if (win.isFullScreen() || controller.isFullScreenTransitioning) {
    controller.setFullScreen(false);
    return;
  }
  if (controller.isMiniMode || controller.isChangingMode) {
    controller.setMiniMode(false);
    return;
  }

  if (process.platform === 'darwin') {
    const currentBounds = win.getBounds();
    const display = screen.getDisplayMatching(currentBounds);
    const { workArea } = display;

    const isMatchingWorkArea =
      Math.abs(currentBounds.x - workArea.x) <= 2 &&
      Math.abs(currentBounds.y - workArea.y) <= 2 &&
      Math.abs(currentBounds.width - workArea.width) <= 2 &&
      Math.abs(currentBounds.height - workArea.height) <= 2;

    if (isMacWorkAreaMaximized || isMatchingWorkArea) {
      // 还原窗口
      isMacWorkAreaMaximized = false;
      if (
        macPreMaximizedBounds &&
        macPreMaximizedBounds.width >= 900 &&
        macPreMaximizedBounds.height >= 640
      ) {
        win.setBounds(macPreMaximizedBounds, true);
      } else {
        win.setSize(DEFAULT_MAIN_WIDTH, DEFAULT_MAIN_HEIGHT, true);
        win.center();
      }
      win.webContents.send('window-maximized-state', false);
    } else {
      // 铺满屏幕
      macPreMaximizedBounds = currentBounds;
      isMacWorkAreaMaximized = true;
      win.setBounds(workArea, true);
      win.webContents.send('window-maximized-state', true);
    }
    return;
  }

  // Windows / Linux: 原生 API
  if (win.isMaximized()) {
    win.unmaximize();
  } else {
    win.maximize();
  }
}

/**
 * 设置应用退出状态
 */
export function setAppQuitting(quitting: boolean) {
  isAppQuitting = quitting;
}

/**
 * 初始化代理设置
 */
function initializeProxy() {
  const defaultConfig = {
    enable: false,
    protocol: 'http',
    host: '127.0.0.1',
    port: 7890
  };

  const proxyConfig = store.get('set.proxyConfig', defaultConfig) as {
    enable: boolean;
    protocol: string;
    host: string;
    port: number;
  };

  if (proxyConfig?.enable) {
    const proxyRules = `${proxyConfig.protocol}://${proxyConfig.host}:${proxyConfig.port}`;
    session.defaultSession.setProxy({ proxyRules });
  } else {
    session.defaultSession.setProxy({ proxyRules: '' });
  }
}

function setThumbarButtons(window: BrowserWindow) {
  window.setThumbarButtons([
    {
      tooltip: 'prev',
      icon: nativeImage.createFromPath(join(app.getAppPath(), 'resources/icons', 'prev.png')),
      click() {
        window.webContents.send('global-shortcut', 'prevPlay');
      }
    },

    {
      tooltip: isPlaying ? 'pause' : 'play',
      icon: nativeImage.createFromPath(
        join(app.getAppPath(), 'resources/icons', isPlaying ? 'pause.png' : 'play.png')
      ),
      click() {
        window.webContents.send('global-shortcut', 'togglePlay');
      }
    },

    {
      tooltip: 'next',
      icon: nativeImage.createFromPath(join(app.getAppPath(), 'resources/icons', 'next.png')),
      click() {
        window.webContents.send('global-shortcut', 'nextPlay');
      }
    }
  ]);
}

/**
 * 初始化窗口管理相关的IPC监听
 */
export function initializeWindowManager() {
  // 初始化代理设置
  initializeProxy();

  ipcMain.on('minimize-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      if (process.platform === 'darwin') {
        getWindowController(win).minimize();
      } else {
        win.minimize();
      }
    }
  });

  ipcMain.handle('is-window-maximized', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return Boolean(win && isWindowMaximized(win));
  });

  ipcMain.on('maximize-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      toggleWindowMaximize(win);
    }
  });

  ipcMain.handle('is-fullscreen', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return Boolean(win && !win.isDestroyed() && win.isFullScreen());
  });

  ipcMain.on('toggle-fullscreen', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      getWindowController(win).toggleFullScreen();
    }
  });

  ipcMain.on('lyric-window-controls', (event, scopeId, action, showButtons) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (
      process.platform !== 'darwin' ||
      !win ||
      win !== mainWindowInstance ||
      win.isDestroyed() ||
      event.senderFrame !== win.webContents.mainFrame ||
      !Number.isFinite(scopeId) ||
      scopeId <= 0 ||
      typeof showButtons !== 'boolean'
    ) {
      return;
    }

    const current = lyricWindowControls.get(win);
    if (action === 'enter' && scopeId > (current?.scopeId ?? 0)) {
      lyricWindowControls.set(win, { scopeId, active: true, showButtons });
    } else if (current?.active && current.scopeId === scopeId) {
      if (action === 'update') current.showButtons = showButtons;
      else if (action === 'leave') current.active = false;
      else return;
    } else {
      return;
    }
    applyNativeWindowButtonVisibility(win);
  });

  ipcMain.on('close-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      // 在 macOS 上，关闭窗口不应该退出应用，而是隐藏窗口
      if (process.platform === 'darwin') {
        win.hide();
      } else {
        win.destroy();
        app.quit();
      }
    }
  });

  // 强制退出应用（用于免责声明拒绝等场景）
  ipcMain.on('quit-app', () => {
    setAppQuitting(true);
    app.quit();
  });

  ipcMain.on('mini-tray', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      win.hide();
    }
  });

  ipcMain.on('mini-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) getWindowController(win).setMiniMode(true);
  });

  ipcMain.on('restore-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) getWindowController(win).setMiniMode(false);
  });

  ipcMain.on('update-play-state', (_, playing: boolean) => {
    isPlaying = playing;
    if (mainWindowInstance) {
      setThumbarButtons(mainWindowInstance);
    }
  });

  // 监听代理设置变化
  store.onDidChange('set.proxyConfig', () => {
    initializeProxy();
  });

  // 初始化窗口大小和缩放相关的IPC处理程序
  initWindowSizeHandlers(mainWindowInstance);
  // 监听 macOS 下点击 Dock 图标的事件
  app.on('activate', () => {
    // 当应用被激活时，检查主窗口是否存在
    if (mainWindowInstance && !mainWindowInstance.isDestroyed()) {
      // 如果窗口存在但被隐藏，则显示窗口
      if (!mainWindowInstance.isVisible()) {
        mainWindowInstance.show();
      }
    }
  });
}

/**
 * 创建主窗口
 */
export function createMainWindow(icon: Electron.NativeImage): BrowserWindow {
  console.log('开始创建主窗口...');

  // 获取窗口创建选项
  const options = getWindowOptions();

  // 添加图标和预加载脚本
  options.icon = icon;
  options.webPreferences = {
    preload: join(__dirname, '../preload/index.js'),
    sandbox: false,
    contextIsolation: true,
    webSecurity: false
  };

  console.log(
    `创建窗口，使用选项: ${JSON.stringify({
      width: options.width,
      height: options.height,
      x: options.x,
      y: options.y,
      minWidth: options.minWidth,
      minHeight: options.minHeight
    })}`
  );

  // 创建窗口
  const mainWindow = new BrowserWindow(options);
  getWindowController(mainWindow);
  applyNativeWindowButtonVisibility(mainWindow);
  const resetLyricWindowControls = () => {
    lyricWindowControls.delete(mainWindow);
    applyNativeWindowButtonVisibility(mainWindow);
  };
  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) resetLyricWindowControls();
  });
  mainWindow.webContents.on('render-process-gone', resetLyricWindowControls);
  const syncMaximizedState = () => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window-maximized-state', isWindowMaximized(mainWindow));
    }
  };

  const syncFullScreenState = () => {
    if (!mainWindow.isDestroyed()) {
      applyNativeWindowButtonVisibility(mainWindow);
      mainWindow.webContents.send('window-fullscreen-state', mainWindow.isFullScreen());
      mainWindow.webContents.send('window-maximized-state', isWindowMaximized(mainWindow));
    }
  };

  mainWindow.on('maximize', syncMaximizedState);
  mainWindow.on('unmaximize', syncMaximizedState);
  mainWindow.on('enter-full-screen', syncFullScreenState);
  mainWindow.on('leave-full-screen', syncFullScreenState);

  // 监听 macOS 下用户拖动/改变窗口尺寸，若脱离了全屏工作区则自动重置最大化状态
  mainWindow.on('resize', () => {
    if (
      process.platform === 'darwin' &&
      isMacWorkAreaMaximized &&
      canResizeNormalWindow(mainWindow)
    ) {
      const bounds = mainWindow.getBounds();
      const display = screen.getDisplayMatching(bounds);
      const { workArea } = display;
      const isMatching =
        Math.abs(bounds.x - workArea.x) <= 2 &&
        Math.abs(bounds.y - workArea.y) <= 2 &&
        Math.abs(bounds.width - workArea.width) <= 2 &&
        Math.abs(bounds.height - workArea.height) <= 2;
      if (!isMatching) {
        isMacWorkAreaMaximized = false;
        syncMaximizedState();
      }
    }
  });

  const appOrigin = (() => {
    if (!is.dev || !process.env.ELECTRON_RENDERER_URL) return null;
    try {
      return new URL(process.env.ELECTRON_RENDERER_URL).origin;
    } catch {
      return null;
    }
  })();

  const shouldOpenInBrowser = (targetUrl: string): boolean => {
    try {
      const parsedUrl = new URL(targetUrl);
      if (parsedUrl.protocol === 'mailto:' || parsedUrl.protocol === 'tel:') {
        return true;
      }

      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return false;
      }

      if (appOrigin && parsedUrl.origin === appOrigin) {
        return false;
      }

      return true;
    } catch {
      return false;
    }
  };

  const openInSystemBrowser = (targetUrl: string) => {
    shell.openExternal(targetUrl).catch((error) => {
      console.error('打开外部链接失败:', targetUrl, error);
    });
  };

  // Windows / Linux retain their frameless client layout; macOS keeps the application menu.
  if (process.platform !== 'darwin') mainWindow.removeMenu();

  applyInitialState(mainWindow);

  mainWindow.on('show', () => {
    setThumbarButtons(mainWindow);
  });

  // 处理窗口关闭事件
  mainWindow.on('close', (event) => {
    // 在 macOS 上，阻止默认的关闭行为，改为隐藏窗口
    if (process.platform === 'darwin') {
      // 检查是否是应用正在退出
      if (!isAppQuitting) {
        event.preventDefault();
        mainWindow.hide();
        return;
      }
    }
    // 在其他平台上，或者应用正在退出时，允许正常关闭
  });

  mainWindow.on('ready-to-show', () => {
    // 显示窗口
    mainWindow.show();
    syncMaximizedState();
    // 应用页面内容缩放
    applyContentZoom(mainWindow);
  });

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!shouldOpenInBrowser(targetUrl)) return;
    event.preventDefault();
    openInSystemBrowser(targetUrl);
  });

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (shouldOpenInBrowser(details.url)) {
      openInSystemBrowser(details.url);
    }
    return { action: 'deny' };
  });

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env.ELECTRON_RENDERER_URL) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);

    // 注册快捷键 打开开发者工具
    globalShortcut.register('CommandOrControl+Shift+I', () => {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    });
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }

  initWindowSizeHandlers(mainWindow);

  // 保存主窗口引用
  mainWindowInstance = mainWindow;

  return mainWindow;
}
