import { nextTick } from 'vue';

export type ThemeType = 'dark' | 'light';

// 检测系统主题
export const getSystemTheme = (): ThemeType => {
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
};

// 应用主题
export const applyTheme = (theme: ThemeType): void => {
  // 使用 Tailwind 的暗色主题类
  if (theme === 'dark') {
    document.documentElement.classList.add('dark');
  } else {
    document.documentElement.classList.remove('dark');
  }

  // 保存主题到本地存储
  localStorage.setItem('theme', theme);
};

type ThemeTransitionOptions = {
  animate?: boolean;
  duration?: number;
};

let activeThemeTransition: ViewTransition | undefined;
let latestThemeRequest = 0;

// 快照覆盖整页，包括 Naive UI 弹层；连续切换只保留最后一次请求。
export const transitionTheme = async (
  update: () => void,
  { animate = true, duration = 650 }: ThemeTransitionOptions = {}
): Promise<void> => {
  const request = ++latestThemeRequest;
  const root = document.documentElement;
  const previousTransition = activeThemeTransition;

  try {
    if (previousTransition) {
      previousTransition.skipTransition();
      await previousTransition.finished;
    }

    if (request !== latestThemeRequest) return;

    root.classList.add('theme-transitioning');

    const updateDOM = async (): Promise<void> => {
      if (request !== latestThemeRequest) return;
      update();
      await nextTick();
    };

    if (
      !animate ||
      !document.startViewTransition ||
      document.hidden ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      await updateDOM();
      // 先提交最终样式，避免移除标记后触发组件各自的颜色过渡。
      void root.offsetWidth;
      return;
    }

    root.style.setProperty('--theme-reveal-duration', `${duration}ms`);
    const transition = document.startViewTransition(updateDOM);
    activeThemeTransition = transition;

    // 浏览器跳过快照时仍会执行 DOM 更新，并正常结束 finished。
    void transition.ready.catch(() => transition.skipTransition());
    await transition.finished;
  } finally {
    if (request === latestThemeRequest) {
      activeThemeTransition = undefined;
      root.classList.remove('theme-transitioning');
      root.style.removeProperty('--theme-reveal-duration');
    }
  }
};

// 获取当前主题
export const getCurrentTheme = (): ThemeType => {
  return (localStorage.getItem('theme') as ThemeType) || 'light';
};

// 监听系统主题变化
export const watchSystemTheme = (callback: (theme: ThemeType) => void) => {
  if (typeof window !== 'undefined' && window.matchMedia) {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (e: MediaQueryListEvent) => {
      callback(e.matches ? 'dark' : 'light');
    };

    mediaQuery.addEventListener('change', handler);

    // 返回清理函数
    return () => {
      mediaQuery.removeEventListener('change', handler);
    };
  }
  return () => {};
};
