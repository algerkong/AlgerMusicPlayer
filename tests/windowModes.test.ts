import type { BrowserWindow } from 'electron';
import type * as ElectronModule from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRenderer, type Ref, ref } from 'vue';

import type * as WindowModule from '../src/main/modules/window';
import type * as WindowSizeModule from '../src/main/modules/window-size';
import { useLyricWindowControls } from '../src/renderer/hooks/useWindowControls';

type Rectangle = { x: number; y: number; width: number; height: number };

type TestWindow = BrowserWindow & {
  bounds: Rectangle;
  normalBounds: Rectangle;
  geometryWrites: string[];
  fullScreenRequests: boolean[];
  fullScreenRequestBounds: Rectangle[];
  nativeButtonsVisible: boolean;
  fullScreenable: boolean;
  completeFullScreen: (fullscreen: boolean, bounds?: Rectangle) => void;
};

const fixture = vi.hoisted(() => {
  const values = new Map<string, unknown>();
  return {
    values,
    store: {
      get: vi.fn((key: string, fallback?: unknown) => values.get(key) ?? fallback),
      set: vi.fn((key: string, value: unknown) => values.set(key, value)),
      delete: vi.fn((key: string) => values.delete(key)),
      onDidChange: vi.fn()
    },
    primary: {
      id: 1,
      scaleFactor: 2,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 24, width: 1920, height: 1056 }
    },
    secondary: {
      id: 2,
      scaleFactor: 3,
      bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
      workArea: { x: 1920, y: 24, width: 2560, height: 1416 }
    }
  };
});

vi.mock('../src/main/modules/config', () => ({ getSharedStore: () => fixture.store }));
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('../src/renderer/utils', () => ({ isElectron: true }));
vi.mock('../src/renderer/store/modules/settings', () => ({ useSettingsStore: vi.fn() }));
vi.mock('electron', async () => {
  // Electron mocks are hoisted before value imports; load the emitter at this module boundary.
  const { EventEmitter } = await import('node:events');
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => fixture.primary,
    getAllDisplays: () => [fixture.primary, fixture.secondary],
    getDisplayMatching: (bounds: Rectangle) =>
      bounds.x >= fixture.secondary.bounds.x ? fixture.secondary : fixture.primary
  });
  const app = Object.assign(new EventEmitter(), {
    isReady: () => true,
    getAppPath: () => '/app',
    quit: vi.fn()
  });
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: vi.fn(),
    removeHandler: vi.fn()
  });

  class MockBrowserWindow extends EventEmitter {
    bounds: Rectangle;
    normalBounds: Rectangle;
    geometryWrites: string[] = [];
    fullScreenRequests: boolean[] = [];
    fullScreenRequestBounds: Rectangle[] = [];
    nativeButtonsVisible = true;
    fullScreenable = true;
    private fullscreen = false;
    private maximized = false;
    private minimized = false;
    private visible = false;
    private destroyed = false;
    private minimum = [0, 0];
    private maximum = [0, 0];
    private zoom = 1;
    webContents = Object.assign(new EventEmitter(), {
      owner: this,
      mainFrame: {},
      send: vi.fn(),
      getZoomFactor: () => this.zoom,
      setZoomFactor: vi.fn((zoom: number) => {
        this.zoom = zoom;
      }),
      setWindowOpenHandler: vi.fn(),
      openDevTools: vi.fn()
    });

    constructor(options: Electron.BrowserWindowConstructorOptions) {
      super();
      this.bounds = {
        x: options.x ?? 100,
        y: options.y ?? 120,
        width: options.width ?? 1200,
        height: options.height ?? 780
      };
      this.normalBounds = { ...this.bounds };
    }

    static fromWebContents(sender: { owner: MockBrowserWindow }) {
      return sender.owner;
    }
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return this.visible;
    }
    isFullScreen() {
      return this.fullscreen;
    }
    isMaximized() {
      return this.maximized;
    }
    isMinimized() {
      return this.minimized;
    }
    getBounds() {
      return { ...this.bounds };
    }
    getNormalBounds() {
      return { ...this.normalBounds };
    }
    getSize() {
      return [this.bounds.width, this.bounds.height];
    }
    getPosition() {
      return [this.bounds.x, this.bounds.y];
    }
    getMinimumSize() {
      return this.minimum;
    }
    getMaximumSize() {
      return this.maximum;
    }
    setMinimumSize(width: number, height: number) {
      this.geometryWrites.push('minimum');
      this.minimum = [width, height];
    }
    setMaximumSize(width: number, height: number) {
      this.geometryWrites.push('maximum');
      this.maximum = [width, height];
    }
    setSize(width: number, height: number) {
      this.geometryWrites.push('size');
      this.bounds.width = this.maximum[0] ? Math.min(width, this.maximum[0]) : width;
      this.bounds.height = this.maximum[1] ? Math.min(height, this.maximum[1]) : height;
      if (!this.fullscreen && !this.maximized) this.normalBounds = { ...this.bounds };
      this.emit('resize');
    }
    setPosition(x: number, y: number) {
      this.geometryWrites.push('position');
      this.bounds.x = x;
      this.bounds.y = y;
      if (!this.fullscreen && !this.maximized) this.normalBounds = { ...this.bounds };
      this.emit('move');
    }
    setBounds(bounds: Rectangle) {
      this.geometryWrites.push('bounds');
      this.bounds = { ...bounds };
      if (!this.fullscreen && !this.maximized) this.normalBounds = { ...bounds };
      this.emit('resize');
      this.emit('move');
    }
    center() {
      this.setPosition(100, 120);
    }
    maximize() {
      this.geometryWrites.push('maximize');
      this.maximized = true;
      this.bounds = { ...screen.getDisplayMatching(this.bounds).workArea };
      this.emit('maximize');
      this.emit('resize');
    }
    unmaximize() {
      this.geometryWrites.push('unmaximize');
      if (!this.maximized) return;
      this.maximized = false;
      this.bounds = { ...this.normalBounds };
      this.emit('unmaximize');
      this.emit('resize');
    }
    setFullScreen(fullscreen: boolean) {
      this.fullScreenRequests.push(fullscreen);
      this.fullScreenRequestBounds.push({ ...this.bounds });
    }
    completeFullScreen(fullscreen: boolean, bounds?: Rectangle) {
      this.fullscreen = fullscreen;
      this.bounds = { ...(bounds ?? (fullscreen ? fixture.primary.bounds : this.normalBounds)) };
      this.emit(fullscreen ? 'enter-full-screen' : 'leave-full-screen');
      this.emit('resize');
      this.emit('move');
    }
    minimize() {
      this.minimized = true;
    }
    show() {
      this.visible = true;
      this.emit('show');
    }
    hide() {
      this.visible = false;
    }
    destroy() {
      this.destroyed = true;
    }
    setWindowButtonVisibility(visible: boolean) {
      this.nativeButtonsVisible = visible;
    }
    setFullScreenable(enabled: boolean) {
      this.fullScreenable = enabled;
    }
    setAlwaysOnTop() {}
    setSkipTaskbar() {}
    setResizable() {}
    setThumbarButtons() {}
    removeMenu() {}
    loadURL() {
      return Promise.resolve();
    }
    loadFile() {
      return Promise.resolve();
    }
  }

  return {
    app,
    ipcMain,
    screen,
    BrowserWindow: MockBrowserWindow,
    session: { defaultSession: { setProxy: vi.fn() } },
    shell: { openExternal: vi.fn(() => Promise.resolve()) },
    nativeImage: { createFromPath: vi.fn() },
    globalShortcut: { register: vi.fn() }
  };
});

const normalBounds = { x: 100, y: 120, width: 1200, height: 780 };
const normalState = { ...normalBounds, isMaximized: false };
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
let win: TestWindow;
let electron: typeof ElectronModule;
let windowModule: typeof WindowModule;
let sizeModule: typeof WindowSizeModule;

const send = (channel: string, ...args: unknown[]) =>
  electron.ipcMain.emit(
    channel,
    { sender: win.webContents, senderFrame: win.webContents.mainFrame },
    ...args
  );
const miniNotifications = () =>
  vi.mocked(win.webContents.send).mock.calls.filter(([channel]) => channel === 'mini-mode');

// A host renderer runs Vue lifecycle hooks without requiring a browser DOM.
const lyricControlsRenderer = createRenderer<object, object>({
  createElement: () => ({}),
  createText: (text) => ({ text }),
  createComment: (text) => ({ text }),
  setText: (node, text) => Object.assign(node, { text }),
  setElementText: (node, text) => Object.assign(node, { text }),
  parentNode: () => null,
  nextSibling: () => null,
  insert: vi.fn(),
  remove: vi.fn(),
  patchProp: vi.fn()
});

const mountLyricControls = (active: Ref<boolean>, showButtons: Ref<boolean>) => {
  const app = lyricControlsRenderer.createApp({
    setup() {
      useLyricWindowControls(active, showButtons);
      return () => null;
    }
  });
  app.mount({});
  return app;
};

beforeEach(async () => {
  vi.useFakeTimers();
  // Reload the main-process singletons after resetting the Electron boundary for each event order.
  vi.resetModules();
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  fixture.values.clear();
  fixture.values.set('windowState', { ...normalState });
  fixture.secondary.scaleFactor = 3;
  electron = await import('electron');
  electron.ipcMain.removeAllListeners();
  electron.app.removeAllListeners();
  electron.screen.removeAllListeners();
  windowModule = await import('../src/main/modules/window');
  sizeModule = await import('../src/main/modules/window-size');
  win = windowModule.createMainWindow({} as Electron.NativeImage) as TestWindow;
  windowModule.initializeWindowManager();
  let nextLyricControlsScope = 0;
  vi.stubGlobal('window', {
    electron: { ipcRenderer: { sendSync: () => process.platform } },
    api: {
      beginLyricWindowControls: (showButtons: boolean) => {
        const scopeId = ++nextLyricControlsScope;
        send('lyric-window-controls', scopeId, 'enter', showButtons);
        return scopeId;
      },
      setLyricWindowControls: (scopeId: number, action: string, showButtons: boolean) =>
        send('lyric-window-controls', scopeId, action, showButtons)
    }
  });
  win.geometryWrites = [];
  fixture.store.set.mockClear();
  vi.mocked(win.webContents.send).mockClear();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', platformDescriptor);
  vi.unstubAllGlobals();
});

describe('native fullscreen and mini window modes', () => {
  it('uses real inset macOS controls while keeping Windows/Linux frameless', () => {
    expect(sizeModule.getWindowOptions()).toMatchObject({
      frame: true,
      titleBarStyle: 'hiddenInset'
    });
    for (const platform of ['win32', 'linux']) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      const options = sizeModule.getWindowOptions();
      expect(options.frame).toBe(false);
      expect(options.titleBarStyle).toBeUndefined();
    }
  });

  it('shows native buttons by default and scopes the lyric preference to the current screen', () => {
    expect(win.nativeButtonsVisible).toBe(true);
    send('lyric-window-controls', 1, 'enter', false);
    expect(win.nativeButtonsVisible).toBe(false);
    send('lyric-window-controls', 1, 'update', true);
    expect(win.nativeButtonsVisible).toBe(true);
    send('lyric-window-controls', 1, 'update', false);
    expect(win.nativeButtonsVisible).toBe(false);
    send('lyric-window-controls', 1, 'leave', true);
    expect(win.nativeButtonsVisible).toBe(true);
    send('lyric-window-controls', 1, 'update', false);
    send('lyric-window-controls', 1, 'enter', false);
    expect(win.nativeButtonsVisible).toBe(true);
    expect(win.geometryWrites).toEqual([]);
    expect(win.fullScreenRequests).toEqual([]);
  });

  it('restores native controls on lyric visibility exit and component unmount, stopping late updates', () => {
    const active = ref(true);
    const showButtons = ref(false);
    const app = mountLyricControls(active, showButtons);
    try {
      expect(win.nativeButtonsVisible).toBe(false);
      showButtons.value = true;
      expect(win.nativeButtonsVisible).toBe(true);
      active.value = false;
      showButtons.value = false;
      expect(win.nativeButtonsVisible).toBe(true);
      active.value = true;
      expect(win.nativeButtonsVisible).toBe(false);
    } finally {
      app.unmount();
    }
    expect(win.nativeButtonsVisible).toBe(true);
    active.value = false;
    active.value = true;
    showButtons.value = true;
    showButtons.value = false;
    expect(win.nativeButtonsVisible).toBe(true);
  });

  it('does not let a stale lyric scope change or release a newer screen preference', () => {
    send('lyric-window-controls', 1, 'enter', true);
    send('lyric-window-controls', 2, 'enter', false);
    send('lyric-window-controls', 1, 'leave', true);
    send('lyric-window-controls', 1, 'update', true);
    send('lyric-window-controls', 1, 'enter', true);
    expect(win.nativeButtonsVisible).toBe(false);
    send('lyric-window-controls', 2, 'leave', true);
    expect(win.nativeButtonsVisible).toBe(true);
  });

  it('keeps mini controls hidden and restores the latest active lyric preference in main mode', () => {
    send('lyric-window-controls', 1, 'enter', false);
    send('mini-window');
    send('lyric-window-controls', 1, 'update', true);
    expect(win.nativeButtonsVisible).toBe(false);
    send('restore-window');
    expect(win.nativeButtonsVisible).toBe(true);
    send('lyric-window-controls', 1, 'update', false);
    send('mini-window');
    send('restore-window');
    expect(win.nativeButtonsVisible).toBe(false);
    send('mini-window');
    send('lyric-window-controls', 1, 'leave', true);
    expect(win.nativeButtonsVisible).toBe(false);
    send('restore-window');
    expect(win.nativeButtonsVisible).toBe(true);
    expect(win.bounds).toEqual(normalBounds);
  });

  it('preserves lyric visibility across native fullscreen transitions without writing geometry', () => {
    send('lyric-window-controls', 1, 'enter', false);
    send('toggle-fullscreen');
    win.completeFullScreen(true, fixture.secondary.bounds);
    expect(win.nativeButtonsVisible).toBe(false);
    send('lyric-window-controls', 1, 'update', true);
    expect(win.nativeButtonsVisible).toBe(true);
    send('toggle-fullscreen');
    send('lyric-window-controls', 1, 'update', false);
    win.completeFullScreen(false);
    expect(win.nativeButtonsVisible).toBe(false);
    expect(win.bounds).toEqual(normalBounds);
    expect(win.geometryWrites).toEqual([]);
    expect(win.fullScreenRequests).toEqual([true, false]);
  });

  it('applies the latest scope after fullscreen mini transitions and rejects stale exit updates', () => {
    send('lyric-window-controls', 1, 'enter', false);
    send('toggle-fullscreen');
    win.completeFullScreen(true);
    send('mini-window');
    send('lyric-window-controls', 1, 'leave', true);
    send('lyric-window-controls', 2, 'enter', false);
    send('lyric-window-controls', 1, 'update', true);
    expect(win.geometryWrites).toEqual([]);
    win.completeFullScreen(false);
    expect(win.nativeButtonsVisible).toBe(false);
    send('restore-window');
    expect(win.nativeButtonsVisible).toBe(false);
    expect(win.bounds).toEqual(normalBounds);
    send('lyric-window-controls', 2, 'leave', true);
    expect(win.nativeButtonsVisible).toBe(true);
  });

  it('restores normal controls when the lyric renderer reloads or crashes, without exposing mini buttons', () => {
    send('lyric-window-controls', 1, 'enter', false);
    win.webContents.emit('did-start-navigation', {}, 'file:///app#route', true, true);
    expect(win.nativeButtonsVisible).toBe(false);
    win.webContents.emit('did-start-navigation', {}, 'file:///child', false, false);
    expect(win.nativeButtonsVisible).toBe(false);
    win.webContents.emit('did-start-navigation', {}, 'file:///app', false, true);
    expect(win.nativeButtonsVisible).toBe(true);
    send('lyric-window-controls', 1, 'enter', false);
    expect(win.nativeButtonsVisible).toBe(false);
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(win.nativeButtonsVisible).toBe(true);
    send('lyric-window-controls', 1, 'enter', false);
    send('mini-window');
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(win.nativeButtonsVisible).toBe(false);
    send('restore-window');
    expect(win.nativeButtonsVisible).toBe(true);
  });

  it('does not apply lyric button preferences from other windows or on other platforms', () => {
    const other = new electron.BrowserWindow({});
    electron.ipcMain.emit(
      'lyric-window-controls',
      { sender: other.webContents, senderFrame: other.webContents.mainFrame },
      1,
      'enter',
      false
    );
    expect(win.nativeButtonsVisible).toBe(true);
    expect((other as TestWindow).nativeButtonsVisible).toBe(true);
    electron.ipcMain.emit(
      'lyric-window-controls',
      { sender: win.webContents, senderFrame: {} },
      1,
      'enter',
      false
    );
    expect(win.nativeButtonsVisible).toBe(true);
    for (const platform of ['win32', 'linux']) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      send('lyric-window-controls', 1, 'enter', false);
      expect(win.nativeButtonsVisible).toBe(true);
    }
  });

  it('leaves fullscreen geometry and mode intact across display/Space changes and load events', () => {
    send('toggle-fullscreen');
    win.bounds = { ...fixture.secondary.bounds };
    win.emit('resize');
    win.webContents.emit('did-finish-load');
    win.emit('ready-to-show');
    send('resize-window', 900, 640);
    send('resize-mini-window', true);
    expect(sizeModule.saveWindowState(win)).toEqual(normalState);
    vi.advanceTimersByTime(1000);
    expect(win.geometryWrites).toEqual([]);
    expect(fixture.store.set).not.toHaveBeenCalled();

    win.completeFullScreen(true, fixture.secondary.bounds);
    electron.screen.emit('display-metrics-changed', {}, fixture.secondary, ['scaleFactor']);
    expect(win.webContents.getZoomFactor()).toBe(0.7);
    win.webContents.emit('did-finish-load');
    win.emit('ready-to-show');
    send('restore-window');
    send('resize-mini-window', false);
    expect(win.bounds).toEqual(fixture.secondary.bounds);
    expect(win.nativeButtonsVisible).toBe(true);

    win.bounds = { ...fixture.primary.bounds };
    win.emit('resize');
    win.emit('move');
    electron.screen.emit('display-metrics-changed', {}, fixture.primary, ['scaleFactor']);
    vi.advanceTimersByTime(1000);
    expect(win.bounds).toEqual(fixture.primary.bounds);
    expect(win.webContents.getZoomFactor()).toBe(0.8);
    expect(win.geometryWrites).toEqual([]);
    expect(fixture.values.get('windowState')).toEqual(normalState);
    expect(fixture.store.set).not.toHaveBeenCalled();
    expect(miniNotifications()).toEqual([]);
    expect(win.fullScreenRequests).toEqual([true]);
  });

  it('keeps native traffic-light fullscreen entry/leave independent of renderer mini mode', () => {
    win.completeFullScreen(true, fixture.secondary.bounds);
    sizeModule.applyInitialState(win);
    win.webContents.emit('did-finish-load');
    win.emit('ready-to-show');
    send('resize-mini-window', false);
    electron.screen.emit('display-metrics-changed', {}, fixture.secondary, ['scaleFactor']);
    expect(win.bounds).toEqual(fixture.secondary.bounds);
    expect(win.nativeButtonsVisible).toBe(true);
    win.completeFullScreen(false);
    vi.advanceTimersByTime(1000);
    expect(win.bounds).toEqual(normalBounds);
    expect(win.nativeButtonsVisible).toBe(true);
    expect(win.geometryWrites).toEqual([]);
    expect(win.fullScreenRequests).toEqual([]);
    expect(miniNotifications()).toEqual([]);
  });

  it('exits the native Space before applying mini constraints, then restores despite stale resizes', () => {
    send('toggle-fullscreen');
    win.completeFullScreen(true);
    send('mini-window');
    send('resize-mini-window', true);
    expect(win.fullScreenRequests).toEqual([true, false]);
    expect(win.geometryWrites).toEqual([]);
    expect(miniNotifications()).toEqual([]);

    win.completeFullScreen(false);
    expect(win.getSize()).toEqual([340, 64]);
    expect(miniNotifications()).toEqual([['mini-mode', true]]);
    expect(win.nativeButtonsVisible).toBe(false);
    expect(win.fullScreenable).toBe(false);
    send('resize-mini-window', true);
    expect(win.getSize()).toEqual([340, 400]);
    electron.screen.emit('display-metrics-changed', {}, fixture.primary, ['scaleFactor']);
    expect(win.webContents.getZoomFactor()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(fixture.store.set).not.toHaveBeenCalled();

    send('restore-window');
    const writesAfterRestore = [...win.geometryWrites];
    send('resize-mini-window', false);
    send('resize-mini-window', true);
    vi.advanceTimersByTime(1000);
    expect(win.bounds).toEqual(normalBounds);
    expect(win.getMaximumSize()).toEqual([0, 0]);
    expect(win.nativeButtonsVisible).toBe(true);
    expect(win.fullScreenable).toBe(true);
    expect(win.webContents.getZoomFactor()).toBe(0.8);
    expect(win.geometryWrites).toEqual(writesAfterRestore);
    expect(miniNotifications()).toEqual([
      ['mini-mode', true],
      ['mini-mode', false]
    ]);
  });

  it('serializes mini requests during fullscreen entry and cancels a pending mini restore', () => {
    send('toggle-fullscreen');
    send('mini-window');
    send('restore-window');
    send('resize-mini-window', false);
    win.completeFullScreen(true);
    expect(win.fullScreenRequests).toEqual([true, false]);
    expect(win.geometryWrites).toEqual([]);
    expect(miniNotifications()).toEqual([]);
    win.completeFullScreen(false);
    vi.advanceTimersByTime(1000);
    expect(win.bounds).toEqual(normalBounds);
    expect(miniNotifications()).toEqual([]);
  });

  it('restores the full main view before entering fullscreen from mini', () => {
    send('mini-window');
    send('resize-mini-window', true);
    send('toggle-fullscreen');
    expect(win.fullScreenRequests).toEqual([true]);
    expect(win.fullScreenRequestBounds).toEqual([normalBounds]);
    expect(win.getMaximumSize()).toEqual([0, 0]);
    expect(win.nativeButtonsVisible).toBe(true);
    expect(miniNotifications()).toEqual([
      ['mini-mode', true],
      ['mini-mode', false]
    ]);

    const writesBeforeNativeEntry = [...win.geometryWrites];
    send('resize-mini-window', false);
    win.completeFullScreen(true, fixture.secondary.bounds);
    win.webContents.emit('did-finish-load');
    win.emit('ready-to-show');
    vi.advanceTimersByTime(1000);
    expect(win.bounds).toEqual(fixture.secondary.bounds);
    expect(win.geometryWrites).toEqual(writesBeforeNativeEntry);
    expect(miniNotifications()).toEqual([
      ['mini-mode', true],
      ['mini-mode', false]
    ]);
  });

  it('protects a restored main window from queued mini resizes during the next fullscreen entry', () => {
    send('mini-window');
    send('restore-window');
    send('toggle-fullscreen');
    const writesBeforeNativeEntry = [...win.geometryWrites];
    send('resize-mini-window', true);
    win.webContents.emit('did-finish-load');
    win.emit('ready-to-show');
    win.completeFullScreen(true);
    send('resize-mini-window', false);
    vi.advanceTimersByTime(1000);
    expect(win.bounds).toEqual(fixture.primary.bounds);
    expect(win.geometryWrites).toEqual(writesBeforeNativeEntry);
    expect(miniNotifications()).toEqual([
      ['mini-mode', true],
      ['mini-mode', false]
    ]);
  });

  it('preserves macOS work-area maximization and its normal restore rectangle', () => {
    windowModule.toggleWindowMaximize(win);
    expect(win.bounds).toEqual(fixture.primary.workArea);
    send('toggle-fullscreen');
    win.completeFullScreen(true);
    send('mini-window');
    win.completeFullScreen(false);
    send('restore-window');
    expect(win.bounds).toEqual(fixture.primary.workArea);
    expect(windowModule.isWindowMaximized(win)).toBe(true);
    windowModule.toggleWindowMaximize(win);
    expect(win.bounds).toEqual(normalBounds);
  });

  it('preserves native maximization through mini mode on Windows', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    win.maximize();
    send('mini-window');
    send('restore-window');
    expect(win.isMaximized()).toBe(true);
    expect(win.getNormalBounds()).toEqual(normalBounds);
    send('resize-mini-window', false);
    expect(win.bounds).toEqual(fixture.primary.workArea);
  });

  it('waits for fullscreen leave before actual minimize and keeps native close-to-hide behavior', () => {
    send('toggle-fullscreen');
    win.completeFullScreen(true);
    send('minimize-window');
    expect(win.isMinimized()).toBe(false);
    expect(win.fullScreenRequests).toEqual([true, false]);
    expect(win.geometryWrites).toEqual([]);
    win.completeFullScreen(false);
    expect(win.isMinimized()).toBe(true);
    expect(win.nativeButtonsVisible).toBe(true);
    expect(miniNotifications()).toEqual([]);

    win.show();
    const preventDefault = vi.fn();
    win.emit('close', { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(win.isVisible()).toBe(false);
    expect(electron.app.quit).not.toHaveBeenCalled();
  });
});
