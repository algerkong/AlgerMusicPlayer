import { useEventListener, useResizeObserver } from '@vueuse/core';
import { computed, type MaybeRefOrGetter, onScopeDispose, type Ref, toValue, watch } from 'vue';

import type { LyricConfig } from '@/types/lyric';
import { getLyricFocusBlur, LYRIC_FOCUS_MAX_BLUR } from '@/utils/lyricFocus';

type LyricFocusOptions = {
  scroller: MaybeRefOrGetter<HTMLElement | null | undefined>;
  content?: MaybeRefOrGetter<HTMLElement | null | undefined>;
  enabled: MaybeRefOrGetter<boolean>;
  lyrics: MaybeRefOrGetter<readonly unknown[]>;
  activeIndex: MaybeRefOrGetter<number>;
  config: Ref<LyricConfig>;
};

type LineMetrics = {
  element: HTMLElement;
  top: number;
  height: number;
  blur: number;
};

export function useLyricFocus(options: LyricFocusOptions): void {
  const scroller = computed(() => toValue(options.scroller));
  const content = computed(() => (options.content ? toValue(options.content) : scroller.value));
  let lines: LineMetrics[] = [];
  let frame = 0;
  let needsMeasure = true;

  const update = (): void => {
    frame = 0;
    const container = scroller.value;
    if (!toValue(options.enabled) || !container || container.clientHeight === 0) return;

    const viewportHeight = container.clientHeight;
    const scrollTop = container.scrollTop;
    if (needsMeasure) {
      const containerTop = container.getBoundingClientRect().top;
      lines = Array.from(
        container.querySelectorAll<HTMLElement>('[data-lyric-line]'),
        (element) => ({
          element,
          top: element.getBoundingClientRect().top - containerTop + scrollTop,
          height: element.offsetHeight,
          blur: -1
        })
      );
      needsMeasure = false;
    }

    // Scroll frames use cached geometry and only write visible lines; no Vue list rerender.
    for (const line of lines) {
      const top = line.top - scrollTop;
      if (top + line.height < -32 || top > viewportHeight + 32) continue;
      const blur = Math.round(getLyricFocusBlur(top, line.height, viewportHeight) * 1000) / 1000;
      if (blur === line.blur) continue;
      line.blur = blur;
      line.element.style.setProperty('--lyric-focus-blur', `${blur}px`);
      line.element.style.setProperty(
        '--lyric-focus-opacity',
        (0.72 - (0.3 * blur) / LYRIC_FOCUS_MAX_BLUR).toFixed(3)
      );
    }
  };

  const schedule = (measure = false): void => {
    needsMeasure ||= measure;
    if (toValue(options.enabled) && !frame) frame = requestAnimationFrame(update);
  };

  useEventListener(scroller, 'scroll', () => schedule(), { passive: true });
  useResizeObserver([scroller, content], () => schedule(true));
  watch(
    [
      scroller,
      () => toValue(options.enabled),
      () => toValue(options.lyrics),
      () => toValue(options.activeIndex)
    ],
    () => schedule(true),
    { immediate: true, flush: 'post' }
  );
  watch(options.config, () => schedule(true), { deep: true, flush: 'post' });
  onScopeDispose(() => {
    if (frame) cancelAnimationFrame(frame);
  });
}
