<template>
  <header
    id="title-bar"
    :class="{ 'title-bar--mac': isMac }"
    :style="nativeTitlebarStyle"
    @dblclick="handleTitleBarDblClick"
  >
    <div class="title-bar__leading">
      <!-- 应用标题：Mac 靠左侧紧随控制按钮，其他系统靠左 -->
      <span class="title-bar__brand" :class="{ 'title-bar__brand--mac': isElectron && isMac }">
        Alger Music
      </span>
    </div>

    <!-- 中间空白可拖拽区域 -->
    <div class="title-bar__spacer" />

    <div class="title-bar__trailing">
      <n-button
        v-if="!isElectron"
        class="title-bar__download"
        type="primary"
        size="small"
        text
        :title="t('comp.titleBar.download')"
        @click="openDownloadPage"
      >
        <i class="ri-download-line" aria-hidden="true" />
        {{ t('comp.titleBar.download') }}
      </n-button>

      <template v-if="isElectron">
        <button
          v-if="isMac && isFullScreen"
          class="window-control window-control--utility"
          type="button"
          :aria-label="t('comp.titleBar.minimize')"
          :title="t('comp.titleBar.minimize')"
          @click.stop="minimizeWindow"
        >
          <i class="ri-subtract-line" aria-hidden="true" />
        </button>

        <button
          class="window-control window-control--utility"
          type="button"
          :aria-label="t('comp.titleBar.miniPlayer')"
          :title="t('comp.titleBar.miniPlayer')"
          @click.stop="miniWindow"
        >
          <i class="ri-picture-in-picture-line" aria-hidden="true" />
        </button>

        <!-- Windows 和 Linux 控制按钮保持在右上角常规顺序 -->
        <div v-if="!isMac" class="window-controls window-controls--desktop">
          <button
            class="window-control window-control--desktop"
            type="button"
            :aria-label="t('comp.titleBar.minimize')"
            :title="t('comp.titleBar.minimize')"
            @click.stop="minimizeWindow"
          >
            <i class="ri-subtract-line" aria-hidden="true" />
          </button>
          <button
            class="window-control window-control--desktop"
            type="button"
            :aria-label="isMaximized ? t('comp.titleBar.restore') : t('comp.titleBar.maximize')"
            :title="isMaximized ? t('comp.titleBar.restore') : t('comp.titleBar.maximize')"
            @click.stop="toggleMaximizeWindow"
          >
            <i
              :class="isMaximized ? 'ri-checkbox-multiple-blank-line' : 'ri-checkbox-blank-line'"
              aria-hidden="true"
            />
          </button>
          <button
            class="window-control window-control--desktop window-control--close"
            type="button"
            :aria-label="t('comp.titleBar.close')"
            :title="t('comp.titleBar.close')"
            @click.stop="requestClose"
          >
            <i class="ri-close-line" aria-hidden="true" />
          </button>
        </div>
      </template>
    </div>
  </header>

  <!-- 关闭确认弹窗：与展开歌词视图共用（#492） -->
  <close-app-confirm-modal
    v-model:show="showCloseModal"
    v-model:remember-choice="rememberChoice"
    @action="confirmCloseAction"
  />
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';

import CloseAppConfirmModal from '@/components/common/CloseAppConfirmModal.vue';
import { useNativeTitlebar } from '@/hooks/useNativeTitlebar';
import { useWindowControls } from '@/hooks/useWindowControls';
import { isElectron } from '@/utils';

const { t } = useI18n();

const { isMac, isFullScreen, nativeTitlebarStyle } = useNativeTitlebar();
const isMaximized = ref(false);
let removeMaximizedStateListener: (() => void) | undefined;

const {
  showCloseModal,
  rememberChoice,
  minimizeWindow,
  miniWindow,
  toggleMaximizeWindow,
  requestClose,
  confirmCloseAction
} = useWindowControls();

const openDownloadPage = () => {
  if (!isElectron) {
    window.open('http://donate.alger.fun/download', '_blank');
  }
};

const handleTitleBarDblClick = (event: MouseEvent) => {
  const target = event.target as HTMLElement | null;
  // 避免在按钮或可交互控件上触发双击
  if (target?.closest('.window-control, .n-button, [data-no-drag]')) {
    return;
  }
  toggleMaximizeWindow();
};

const syncMaximizedState = async (): Promise<void> => {
  try {
    isMaximized.value = await window.api.isMaximized();
  } catch (error) {
    console.error('获取窗口最大化状态失败:', error);
  }
};

onMounted(() => {
  if (!isElectron) {
    return;
  }

  removeMaximizedStateListener = window.api.onWindowMaximizedState((maximized) => {
    isMaximized.value = maximized;
  });
  void syncMaximizedState();
});

onUnmounted(() => {
  removeMaximizedStateListener?.();
});
</script>

<style scoped lang="scss">
#title-bar {
  @apply relative z-[3000] flex select-none items-center justify-between;
  min-height: var(--native-titlebar-height, 40px);
  padding: 0 10px;
  color: var(--text-color);
  -webkit-app-region: drag;
}

.title-bar__leading,
.title-bar__trailing {
  @apply flex min-w-0 items-center;
}

.title-bar__trailing {
  justify-content: flex-end;
}

.title-bar__spacer {
  @apply flex-1 h-full min-w-4;
  -webkit-app-region: drag;
}

.title-bar__brand {
  @apply truncate text-xs font-medium tracking-wide text-neutral-600 dark:text-neutral-300;
  pointer-events: none;
}

.title-bar__brand--mac {
  margin-left: var(--native-titlebar-inset);
}

.title-bar__download {
  -webkit-app-region: no-drag;
}

.window-controls {
  @apply flex items-center;
  -webkit-app-region: no-drag;
}

.window-controls--desktop {
  @apply ml-1;
}

.window-control {
  @apply flex items-center justify-center border-0 p-0 transition-colors;
  color: rgb(75 85 99 / 0.85);
  background: transparent;
  -webkit-app-region: no-drag;
}

.window-control:hover {
  color: rgb(34 197 94);
}

.window-control:focus-visible {
  outline: 2px solid rgb(34 197 94 / 0.8);
  outline-offset: -2px;
}

.window-control--utility {
  width: 32px;
  height: 32px;
  border-radius: 6px;
  font-size: 17px;
}

.window-control--utility:hover,
.window-control--desktop:hover {
  background: rgb(0 0 0 / 0.06);
}

.window-control--desktop {
  width: 42px;
  height: 40px;
  font-size: 16px;
}

.window-control--close:hover {
  color: white;
  background: #e81123;
}

.dark .window-control {
  color: rgb(229 231 235 / 0.8);
}

.dark .window-control--utility:hover,
.dark .window-control--desktop:hover {
  background: rgb(255 255 255 / 0.1);
}

.dark .window-control--close:hover {
  color: white;
}

.title-bar--mac .title-bar__trailing {
  min-width: 0;
}
</style>
