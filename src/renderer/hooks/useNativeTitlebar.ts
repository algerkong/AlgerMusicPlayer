import { createSharedComposable, useDebounceFn, useEventListener } from '@vueuse/core';
import type { ComputedRef, CSSProperties, Ref } from 'vue';
import { computed, onMounted, onScopeDispose, ref } from 'vue';

import { useZoom } from '@/hooks/useZoom';
import { isElectron } from '@/utils';

type NativeTitlebar = {
  isMac: boolean;
  isFullScreen: Ref<boolean>;
  nativeTitlebarStyle: ComputedRef<CSSProperties>;
};

export const useNativeTitlebar = createSharedComposable((): NativeTitlebar => {
  const isMac = isElectron && window.electron.ipcRenderer.sendSync('get-platform') === 'darwin';
  const isFullScreen = ref(false);
  const { zoomFactor, initZoomFactor } = useZoom();

  if (isMac) {
    const removeFullScreenListener = window.api.onWindowFullScreenState((fullscreen) => {
      isFullScreen.value = fullscreen;
    });
    onScopeDispose(removeFullScreenListener);
    useEventListener(window, 'resize', useDebounceFn(initZoomFactor, 100));

    onMounted(async () => {
      try {
        isFullScreen.value = await window.api.isFullScreen();
        await initZoomFactor();
      } catch (error) {
        console.error('获取 macOS 标题栏状态失败:', error);
      }
    });
  }

  // 原生按钮以系统像素布局，预留空间不应跟随页面缩放一起缩小。
  const nativeTitlebarStyle = computed<CSSProperties>(() =>
    isMac
      ? {
          '--native-titlebar-height': `${40 / zoomFactor.value}px`,
          '--native-titlebar-inset': `${88 / zoomFactor.value}px`
        }
      : {}
  );

  return { isMac, isFullScreen, nativeTitlebarStyle };
});
