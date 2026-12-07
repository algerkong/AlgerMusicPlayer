import type { BrowserWindow, MenuItem, MenuItemConstructorOptions } from 'electron';
import { app, ipcMain, Menu, shell } from 'electron';

import i18n from '../../i18n/main';
import {
  NATIVE_MENU_CHANNELS,
  NATIVE_MENU_COMMANDS,
  type NativeMenuCommand,
  type NativeMenuState
} from '../../shared/nativeMenu';
import { normalizeShortcutAccelerator, normalizeShortcutsConfig } from '../../shared/shortcuts';
import { getSharedStore } from './config';

const PROJECT_URL = 'https://github.com/algerkong/AlgerMusicPlayer';
const store = getSharedStore();
const t = i18n.global.t.bind(i18n.global);
let mainWindow: BrowserWindow | null = null;
let menuState: NativeMenuState | null = null;
let menuLocale = '';
let initialized = false;
const commandItems = new Map<NativeMenuCommand, MenuItem>();
const readyCommands = [
  'openSettings',
  'openLocalMusic',
  'openDownloads',
  'zoomIn',
  'zoomOut',
  'resetZoom',
  'showMainWindow',
  'minimizeWindow',
  'checkUpdates'
] as const;

const sendCommand = (command: NativeMenuCommand): void => {
  if (!mainWindow || mainWindow.isDestroyed() || !menuState) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send(NATIVE_MENU_CHANNELS.command, command);
  // 原生 checkbox 会先自行取反；只以渲染进程确认的状态为准。
  applyMenuState();
};

const updateItem = (
  command: NativeMenuCommand,
  enabled: boolean,
  checked?: boolean,
  label?: string
): void => {
  const item = commandItems.get(command)!;
  if (item.enabled !== enabled) item.enabled = enabled;
  if (checked !== undefined && item.checked !== checked) item.checked = checked;
  if (label !== undefined && item.label !== label) item.label = label;
};

const applyMenuState = (): void => {
  if (!commandItems.size) return;
  const ready = Boolean(mainWindow && !mainWindow.isDestroyed() && menuState);
  const hasSong = ready && Boolean(menuState?.hasSong);
  const hasQueue = ready && Boolean(menuState?.hasQueue);

  for (const command of readyCommands) updateItem(command, ready);
  updateItem(
    'togglePlay',
    hasSong,
    undefined,
    t(menuState?.playing ? 'common.tray.pause' : 'common.tray.play')
  );
  updateItem('prevPlay', hasQueue);
  updateItem('nextPlay', hasQueue);
  updateItem('volumeUp', ready && (menuState?.volume ?? 0) < 1);
  updateItem('volumeDown', ready && (menuState?.volume ?? 0) > 0);
  updateItem('toggleMute', ready, menuState?.muted ?? false);
  updateItem('toggleFavorite', hasSong, menuState?.favorite ?? false);
  updateItem(
    'cyclePlayMode',
    ready && Boolean(menuState?.canChangePlayMode),
    undefined,
    menuState ? `${t('menu.playMode')}: ${menuState.playModeText}` : t('menu.playMode')
  );
  updateItem('togglePlayerLyrics', hasSong, menuState?.musicFull ?? false);
  updateItem('toggleDesktopLyrics', hasSong, menuState?.desktopLyrics ?? false);
  updateItem('toggleFocusLyrics', ready, menuState?.focusLyrics ?? false);
  updateItem('toggleMiniPlayer', ready, menuState?.miniMode ?? false);
  updateItem('toggleFullScreen', ready, ready && mainWindow!.isFullScreen());
};

export const updateApplicationMenu = (): void => {
  const isMac = process.platform === 'darwin';
  const shortcuts = normalizeShortcutsConfig(store.get('shortcuts'));
  const assignedKeys = new Set(
    Object.values(shortcuts)
      .filter((shortcut) => shortcut.enabled)
      .map((shortcut) => shortcut.key)
  );
  const accelerator = (key: string): string => {
    const normalized = normalizeShortcutAccelerator(key);
    return normalized && assignedKeys.has(normalized) ? '' : key;
  };
  const action = (
    command: NativeMenuCommand,
    label: string,
    options?: MenuItemConstructorOptions
  ): MenuItemConstructorOptions => ({
    id: command,
    label,
    click: () => sendCommand(command),
    ...options
  });
  const role = (
    name: MenuItemConstructorOptions['role'],
    key?: string
  ): MenuItemConstructorOptions => ({
    role: name,
    ...(key ? { accelerator: accelerator(key) } : {})
  });
  const template: MenuItemConstructorOptions[] = [];
  if (isMac) {
    template.push({
      label: app.getName(),
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        action('openSettings', t('common.settings'), {
          accelerator: accelerator('CommandOrControl+,')
        }),
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        role('hide', 'CommandOrControl+H'),
        role('hideOthers', 'CommandOrControl+Alt+H'),
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    });
  }
  template.push({
    label: t('menu.file'),
    submenu: [
      action('openLocalMusic', t('menu.localMusic'), {
        accelerator: accelerator('CommandOrControl+O')
      }),
      action('openDownloads', t('menu.downloads'), {
        accelerator: accelerator('CommandOrControl+J')
      }),
      ...(!isMac
        ? [
            action('openSettings', t('common.settings'), {
              accelerator: accelerator('CommandOrControl+,')
            }),
            { type: 'separator' as const }
          ]
        : []),
      { role: 'close', label: t('menu.closeWindow') },
      ...(!isMac
        ? [
            {
              label: t('common.tray.quit'),
              accelerator: accelerator('CommandOrControl+Q'),
              click: () => app.quit()
            }
          ]
        : [])
    ]
  });
  template.push({
    label: t('menu.edit'),
    submenu: [
      role('undo', 'CommandOrControl+Z'),
      role('redo', isMac ? 'CommandOrControl+Shift+Z' : 'CommandOrControl+Y'),
      { type: 'separator' },
      role('cut', 'CommandOrControl+X'),
      role('copy', 'CommandOrControl+C'),
      role('paste', 'CommandOrControl+V'),
      role('pasteAndMatchStyle', 'CommandOrControl+Shift+Alt+V'),
      { role: 'delete' },
      { type: 'separator' },
      role('selectAll', 'CommandOrControl+A')
    ]
  });
  template.push({
    label: t('menu.playback'),
    submenu: [
      action('prevPlay', t('common.tray.prev')),
      action('togglePlay', t('common.tray.play')),
      action('nextPlay', t('common.tray.next')),
      { type: 'separator' },
      action('volumeUp', t('menu.volumeUp')),
      action('volumeDown', t('menu.volumeDown')),
      action('toggleMute', t('menu.mute'), { type: 'checkbox' }),
      { type: 'separator' },
      action('toggleFavorite', t('common.tray.favorite'), { type: 'checkbox' }),
      action('cyclePlayMode', t('menu.playMode'))
    ]
  });
  template.push({
    label: t('menu.view'),
    submenu: [
      action('togglePlayerLyrics', t('menu.playerLyrics'), {
        type: 'checkbox',
        accelerator: accelerator('CommandOrControl+L')
      }),
      action('toggleDesktopLyrics', t('menu.desktopLyrics'), {
        type: 'checkbox',
        accelerator: accelerator('CommandOrControl+Shift+L')
      }),
      action('toggleFocusLyrics', t('menu.focusLyrics'), { type: 'checkbox' }),
      { type: 'separator' },
      action('toggleMiniPlayer', t('menu.miniPlayer'), {
        type: 'checkbox',
        accelerator: accelerator('CommandOrControl+Shift+M')
      }),
      action('toggleFullScreen', t('menu.fullScreen'), {
        type: 'checkbox',
        accelerator: isMac ? 'Control+Command+F' : accelerator('F11')
      }),
      { type: 'separator' },
      action('zoomIn', t('menu.zoomIn'), { accelerator: accelerator('CommandOrControl+Plus') }),
      action('zoomOut', t('menu.zoomOut'), { accelerator: accelerator('CommandOrControl+-') }),
      action('resetZoom', t('menu.resetZoom'), { accelerator: accelerator('CommandOrControl+0') })
    ]
  });
  template.push({
    role: 'windowMenu',
    label: t('menu.window'),
    submenu: [
      action('showMainWindow', t('menu.showMainWindow')),
      action('minimizeWindow', t('menu.minimize'), {
        accelerator: accelerator('CommandOrControl+M')
      }),
      ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const }] : [])
    ]
  });
  template.push({
    role: 'help',
    label: t('menu.help'),
    submenu: [
      action('checkUpdates', t('menu.checkUpdates')),
      { type: 'separator' },
      {
        label: t('menu.projectWebsite'),
        click: () => {
          shell
            .openExternal(PROJECT_URL)
            .catch((error) => console.error('打开项目主页失败:', error));
        }
      },
      {
        label: t('menu.feedback'),
        click: () => {
          shell
            .openExternal(`${PROJECT_URL}/issues`)
            .catch((error) => console.error('打开问题反馈失败:', error));
        }
      },
      ...(!isMac
        ? [{ type: 'separator' as const }, { role: 'about' as const, label: t('menu.about') }]
        : [])
    ]
  });

  const menu = Menu.buildFromTemplate(template);
  commandItems.clear();
  for (const command of NATIVE_MENU_COMMANDS)
    commandItems.set(command, menu.getMenuItemById(command)!);
  Menu.setApplicationMenu(menu);
  menuLocale = i18n.global.locale;
  applyMenuState();
};

export const initializeApplicationMenu = (window: BrowserWindow): void => {
  mainWindow = window;
  menuState = null;
  if (!initialized) {
    initialized = true;
    app.setAboutPanelOptions({
      applicationName: 'Alger Music Player',
      applicationVersion: app.getVersion(),
      authors: ['Alger'],
      website: PROJECT_URL
    });
    ipcMain.on(NATIVE_MENU_CHANNELS.state, (event, state: NativeMenuState) => {
      if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents)
        return;
      menuState = state;
      if (menuLocale !== i18n.global.locale) updateApplicationMenu();
      else applyMenuState();
    });
    store.onDidChange('shortcuts', updateApplicationMenu);
    app.on('browser-window-created', (_event, createdWindow) => {
      if (process.platform !== 'darwin') {
        createdWindow.setAutoHideMenuBar(true);
        createdWindow.setMenuBarVisibility(false);
      }
    });
  }
  if (process.platform !== 'darwin') {
    window.setAutoHideMenuBar(true);
    window.setMenuBarVisibility(false);
  }
  window.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainWindow !== window || inPlace || !mainFrame) return;
    menuState = null;
    applyMenuState();
  });
  window.on('enter-full-screen', applyMenuState);
  window.on('leave-full-screen', applyMenuState);
  window.on('focus', () => {
    if (menuLocale !== i18n.global.locale) updateApplicationMenu();
  });
  window.on('closed', () => {
    if (mainWindow !== window) return;
    mainWindow = null;
    menuState = null;
    applyMenuState();
  });
  updateApplicationMenu();
};
