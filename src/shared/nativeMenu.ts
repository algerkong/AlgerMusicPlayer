export const NATIVE_MENU_CHANNELS = {
  command: 'native-menu:command',
  state: 'native-menu:state'
} as const;

export const NATIVE_MENU_COMMANDS = [
  'openSettings',
  'openLocalMusic',
  'openDownloads',
  'togglePlay',
  'prevPlay',
  'nextPlay',
  'volumeUp',
  'volumeDown',
  'toggleMute',
  'toggleFavorite',
  'cyclePlayMode',
  'togglePlayerLyrics',
  'toggleDesktopLyrics',
  'toggleFocusLyrics',
  'toggleMiniPlayer',
  'toggleFullScreen',
  'zoomIn',
  'zoomOut',
  'resetZoom',
  'showMainWindow',
  'minimizeWindow',
  'checkUpdates'
] as const;

export type NativeMenuCommand = (typeof NATIVE_MENU_COMMANDS)[number];

export type NativeMenuState = {
  hasSong: boolean;
  hasQueue: boolean;
  playing: boolean;
  volume: number;
  muted: boolean;
  favorite: boolean;
  playModeText: string;
  canChangePlayMode: boolean;
  musicFull: boolean;
  desktopLyrics: boolean;
  focusLyrics: boolean;
  miniMode: boolean;
};
