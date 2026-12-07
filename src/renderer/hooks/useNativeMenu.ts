import { useEventListener } from '@vueuse/core';
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';

import { isLyricWindowOpen, openLyric } from '@/hooks/MusicHook';
import { useFavorite } from '@/hooks/useFavorite';
import { usePlayMode } from '@/hooks/usePlayMode';
import { useZoom } from '@/hooks/useZoom';
import { usePlayerStore } from '@/store/modules/player';
import { useSettingsStore } from '@/store/modules/settings';
import { isElectron, isLyricWindow } from '@/utils';
import { handleShortcutAction } from '@/utils/appShortcuts';
import { LYRIC_CONFIG_CHANGE_EVENT, readLyricConfig, writeLyricConfig } from '@/utils/lyricConfig';

import type { NativeMenuCommand, NativeMenuState } from '../../shared/nativeMenu';

export const useNativeMenu = (): void => {
  if (!isElectron || isLyricWindow.value) return;

  const player = usePlayerStore();
  const settings = useSettingsStore();
  const router = useRouter();
  const { t, locale } = useI18n();
  const { toggleFavorite } = useFavorite();
  const { playModeText } = usePlayMode();
  const { initZoomFactor, increaseZoom, decreaseZoom, setZoom100 } = useZoom();
  const lyricConfig = ref(readLyricConfig());
  let mainViewGeneration = 0;
  let restorePromise: Promise<void> | null = null;
  let stopRestoreWatcher: (() => void) | undefined;

  useEventListener(window, LYRIC_CONFIG_CHANGE_EVENT, () => {
    lyricConfig.value = readLyricConfig();
  });

  const state = computed<NativeMenuState>(() => ({
    hasSong: Boolean(player.playMusic?.id),
    hasQueue: player.playList.length > 0 || player.isFmPlaying,
    playing: player.play,
    volume: player.volume,
    muted: player.isMuted,
    favorite: player.favoriteList.includes(player.playMusic?.id),
    playModeText: playModeText.value,
    canChangePlayMode: !player.isFmPlaying,
    musicFull: player.musicFull,
    desktopLyrics: isLyricWindowOpen.value,
    focusLyrics: lyricConfig.value.focusCurrentLyric,
    miniMode: settings.isMiniMode
  }));

  const ensureMainView = async (): Promise<void> => {
    if (settings.isMiniMode) {
      if (!restorePromise) {
        const { promise, resolve } = Promise.withResolvers<void>();
        restorePromise = promise;
        stopRestoreWatcher = watch(
          () => settings.isMiniMode,
          (mini) => {
            if (mini) return;
            stopRestoreWatcher?.();
            stopRestoreWatcher = undefined;
            restorePromise = null;
            resolve();
          },
          { flush: 'post' }
        );
        window.api.restore();
      }
      await restorePromise;
    }
    await nextTick();
  };

  const openMainPage = async (path: string): Promise<void> => {
    const generation = ++mainViewGeneration;
    await ensureMainView();
    if (generation !== mainViewGeneration) return;
    player.setMusicFull(false);
    await router.push(path);
  };

  const execute = async (command: NativeMenuCommand): Promise<void> => {
    switch (command) {
      case 'togglePlay':
      case 'prevPlay':
      case 'nextPlay':
      case 'volumeUp':
      case 'volumeDown':
        await handleShortcutAction(command);
        break;
      case 'toggleMute':
        player.toggleMute();
        break;
      case 'toggleFavorite':
        toggleFavorite();
        break;
      case 'cyclePlayMode':
        await player.togglePlayMode();
        break;
      case 'openSettings':
        await openMainPage('/set');
        break;
      case 'openLocalMusic':
        await openMainPage('/local-music');
        break;
      case 'openDownloads':
        await openMainPage('/downloads');
        break;
      case 'togglePlayerLyrics': {
        const generation = ++mainViewGeneration;
        const show = settings.isMiniMode || !player.musicFull;
        await ensureMainView();
        if (generation !== mainViewGeneration) return;
        if (router.currentRoute.value.path === '/mini') await router.push('/');
        await nextTick();
        if (generation === mainViewGeneration) player.setMusicFull(show);
        break;
      }
      case 'toggleDesktopLyrics':
        await openLyric();
        break;
      case 'toggleFocusLyrics':
        writeLyricConfig({
          ...lyricConfig.value,
          focusCurrentLyric: !lyricConfig.value.focusCurrentLyric
        });
        break;
      case 'toggleMiniPlayer':
        if (settings.isMiniMode) window.api.restore();
        else window.api.miniWindow();
        break;
      case 'toggleFullScreen':
        await ensureMainView();
        window.api.toggleFullScreen();
        break;
      case 'showMainWindow':
        await ensureMainView();
        break;
      case 'minimizeWindow':
        window.api.minimize();
        break;
      case 'zoomIn':
        await initZoomFactor();
        increaseZoom();
        break;
      case 'zoomOut':
        await initZoomFactor();
        decreaseZoom();
        break;
      case 'resetZoom':
        setZoom100();
        break;
      case 'checkUpdates':
        await openMainPage(
          router.currentRoute.value.path === '/mini' ? '/' : router.currentRoute.value.path
        );
        await window.api.checkAppUpdate(true);
        break;
    }
  };

  const removeCommandListener = window.api.onNativeMenuCommand((command) => {
    execute(command).catch((error) => {
      console.error('[NativeMenu] 菜单操作失败:', command, error);
      window.$message?.error(t('menu.actionFailed'));
    });
  });
  onScopeDispose(() => {
    removeCommandListener();
    stopRestoreWatcher?.();
  });
  watch(state, (nextState) => window.api.setNativeMenuState(nextState), { flush: 'post' });
  watch(locale, () => window.api.setNativeMenuState(state.value));
  onMounted(() => window.api.setNativeMenuState(state.value));
};
