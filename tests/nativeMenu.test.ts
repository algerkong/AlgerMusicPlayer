import { EventEmitter } from 'node:events';

import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type mainI18n from '../src/i18n/main';
import type * as MenuModule from '../src/main/modules/menu';
import { NATIVE_MENU_CHANNELS, type NativeMenuState } from '../src/shared/nativeMenu';

type FixtureMenuItem = Omit<MenuItemConstructorOptions, 'submenu'> & {
  enabled: boolean;
  checked: boolean;
  submenu?: FixtureMenu;
};
type FixtureMenu = {
  items: FixtureMenuItem[];
  findItem: (id: string) => FixtureMenuItem | undefined;
  getMenuItemById: (id: string) => FixtureMenuItem;
};
type FixtureApp = EventEmitter & {
  getName: () => string;
  getVersion: () => string;
  setAboutPanelOptions: () => void;
  quit: () => void;
};

const fixture = vi.hoisted(() => ({
  app: null as FixtureApp | null,
  ipc: null as EventEmitter | null,
  // The native boundary mock initializes the menu before any test interaction.
  menu: null as unknown as FixtureMenu,
  shortcuts: undefined as unknown,
  store: { get: vi.fn(), onDidChange: vi.fn() }
}));

vi.mock('../src/main/modules/config', () => ({ getSharedStore: () => fixture.store }));
vi.mock('electron', () => {
  class TestMenu {
    items: FixtureMenuItem[];
    constructor(options: MenuItemConstructorOptions[]) {
      this.items = options.map((option) => ({
        ...option,
        enabled: option.enabled ?? true,
        checked: option.checked ?? false,
        submenu: Array.isArray(option.submenu) ? new TestMenu(option.submenu) : undefined
      }));
    }
    findItem(id: string): FixtureMenuItem | undefined {
      for (const item of this.items) {
        if (item.id === id) return item;
        const nested = item.submenu?.findItem(id);
        if (nested) return nested;
      }
      return undefined;
    }
    getMenuItemById(id: string): FixtureMenuItem {
      const item = this.findItem(id);
      if (!item) throw new Error(`Missing native menu item: ${id}`);
      return item;
    }
    static buildFromTemplate(options: MenuItemConstructorOptions[]): TestMenu {
      return new TestMenu(options);
    }
    static setApplicationMenu(menu: TestMenu): void {
      fixture.menu = menu;
    }
  }
  fixture.app = Object.assign(new EventEmitter(), {
    getName: () => 'AlgerMusicPlayer',
    getVersion: () => '5.1.0',
    setAboutPanelOptions: vi.fn(),
    quit: vi.fn()
  });
  fixture.ipc = new EventEmitter();
  return {
    app: fixture.app,
    BrowserWindow: class {},
    ipcMain: fixture.ipc,
    Menu: TestMenu,
    MenuItem: class {},
    shell: { openExternal: vi.fn().mockResolvedValue(undefined) }
  };
});

let win: BrowserWindow;
let webContents: EventEmitter;
let fullScreen: boolean;
let menuModule: typeof MenuModule;
let i18n: typeof mainI18n;
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;

const state = (overrides: Partial<NativeMenuState> = {}): NativeMenuState => ({
  hasSong: false,
  hasQueue: false,
  playing: false,
  volume: 0.5,
  muted: false,
  favorite: false,
  playModeText: '列表循环',
  canChangePlayMode: true,
  musicFull: false,
  desktopLyrics: false,
  focusLyrics: false,
  miniMode: false,
  ...overrides
});
const publish = (next: NativeMenuState, sender: unknown = webContents): void => {
  fixture.ipc!.emit(NATIVE_MENU_CHANNELS.state, { sender }, next);
};

beforeEach(async () => {
  // Reload the module-level menu/IPC singleton; static imports would share the previous window.
  vi.resetModules();
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  fixture.app?.removeAllListeners();
  fixture.ipc?.removeAllListeners();
  fixture.shortcuts = undefined;
  fixture.store.get.mockImplementation(() => fixture.shortcuts);
  fullScreen = false;
  webContents = Object.assign(new EventEmitter(), { send: vi.fn() });
  // Electron's OS boundary is mocked with the window methods exercised by menus.
  win = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => false,
    isMinimized: () => false,
    isFullScreen: () => fullScreen,
    show: vi.fn(),
    focus: vi.fn(),
    restore: vi.fn(),
    setAutoHideMenuBar: vi.fn(),
    setMenuBarVisibility: vi.fn()
  }) as unknown as BrowserWindow;
  menuModule = await import('../src/main/modules/menu');
  i18n = (await import('../src/i18n/main')).default;
  i18n.global.locale = 'zh-CN';
  menuModule.initializeApplicationMenu(win);
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platformDescriptor);
});

describe('native menu state and fullscreen edges', () => {
  it('does not expose playback from another window and follows real player changes', () => {
    publish(state({ hasSong: true, playing: true, muted: true }), new EventEmitter());
    expect(fixture.menu.getMenuItemById('togglePlay').enabled).toBe(false);
    expect(fixture.menu.getMenuItemById('toggleMute').checked).toBe(false);

    publish(state({ hasSong: true, hasQueue: true, playing: true, favorite: true }));
    expect(fixture.menu.getMenuItemById('togglePlay').label).toBe('暂停');
    expect(fixture.menu.getMenuItemById('nextPlay').enabled).toBe(true);
    expect(fixture.menu.getMenuItemById('toggleFavorite').checked).toBe(true);
    publish(state({ hasSong: true, playing: false, favorite: false, muted: true }));
    expect(fixture.menu.getMenuItemById('togglePlay').label).toBe('播放');
    expect(fixture.menu.getMenuItemById('toggleFavorite').checked).toBe(false);
    expect(fixture.menu.getMenuItemById('toggleMute').checked).toBe(true);
  });

  it('does not retain an optimistic checkbox when the renderer action cannot complete', () => {
    publish(state({ hasSong: true }));
    const item = fixture.menu.getMenuItemById('toggleDesktopLyrics');
    item.checked = true; // Electron toggles checkbox state before invoking its click callback.
    // These application callbacks do not read Electron's click arguments.
    const click = item.click as unknown as () => void;
    click();
    expect(item.checked).toBe(false);
    publish(state({ hasSong: true, desktopLyrics: true }));
    expect(item.checked).toBe(true);
  });

  it('disables stale renderer actions during reload until the new renderer is ready', () => {
    publish(state({ hasSong: true, playing: true, musicFull: true }));
    webContents.emit('did-start-navigation', {}, 'file:///index.html', false, true);
    expect(fixture.menu.getMenuItemById('togglePlay').enabled).toBe(false);
    expect(fixture.menu.getMenuItemById('openSettings').enabled).toBe(false);
    expect(fixture.menu.getMenuItemById('togglePlayerLyrics').checked).toBe(false);
    publish(state({ hasSong: true, musicFull: true }));
    expect(fixture.menu.getMenuItemById('openSettings').enabled).toBe(true);
    expect(fixture.menu.getMenuItemById('togglePlayerLyrics').checked).toBe(true);
  });

  it('keeps menus usable while lazy resources, subframes and SPA routes load', () => {
    publish(state({ hasSong: true, musicFull: true, muted: true }));
    webContents.emit('did-start-loading');
    webContents.emit('did-start-navigation', {}, 'file:///devtools-frame.html', false, false);
    webContents.emit('did-start-navigation', {}, 'file:///index.html#/set', true, true);
    expect(fixture.menu.getMenuItemById('openDownloads').enabled).toBe(true);
    expect(fixture.menu.getMenuItemById('togglePlayerLyrics').checked).toBe(true);
    expect(fixture.menu.getMenuItemById('toggleMute').checked).toBe(true);
  });

  it('reflects native fullscreen entry and leave without trusting a lyric-page flag', () => {
    publish(state({ hasSong: true, musicFull: true }));
    expect(fixture.menu.getMenuItemById('toggleFullScreen').checked).toBe(false);
    fullScreen = true;
    win.emit('enter-full-screen');
    expect(fixture.menu.getMenuItemById('toggleFullScreen').checked).toBe(true);
    fullScreen = false;
    win.emit('leave-full-screen');
    expect(fixture.menu.getMenuItemById('toggleFullScreen').checked).toBe(false);
    expect(fixture.menu.getMenuItemById('togglePlayerLyrics').checked).toBe(true);
  });

  it('does not take over user-assigned menu accelerators', () => {
    fixture.shortcuts = { togglePlay: { key: 'CommandOrControl+M', enabled: true, scope: 'app' } };
    menuModule.updateApplicationMenu();
    publish(state());
    expect(fixture.menu.getMenuItemById('minimizeWindow').accelerator).toBe('');
    expect(fixture.menu.getMenuItemById('minimizeWindow').enabled).toBe(true);
  });

  it('keeps current lyric and sound states when changing the application menu language', () => {
    publish(state({ hasSong: true, musicFull: true, muted: true }));
    i18n.global.locale = 'en-US';
    menuModule.updateApplicationMenu();
    expect(fixture.menu.getMenuItemById('togglePlayerLyrics').label).toBe('Lyrics Page');
    expect(fixture.menu.getMenuItemById('togglePlayerLyrics').checked).toBe(true);
    expect(fixture.menu.getMenuItemById('toggleMute').label).toBe('Mute');
    expect(fixture.menu.getMenuItemById('toggleMute').checked).toBe(true);
  });
});
