import { createPinia, disposePinia, type Pinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSettingsStore } from '@/store/modules/settings';
import { applyTheme, getCurrentTheme, type ThemeType, transitionTheme } from '@/utils/theme';

vi.mock('@/router/home', () => ({ default: [] }));
vi.mock('@/store/modules/menu', () => ({ useMenuStore: () => ({ setMenus: vi.fn() }) }));
vi.mock('@/utils', () => ({ isElectron: false }));

type TestTransition = {
  ready: Promise<void>;
  finished: Promise<void>;
  updateCallbackDone: Promise<void>;
  skipTransition: () => void;
  complete: () => void;
  oldTheme: ThemeType;
  newTheme: ThemeType | null;
};

let classes: Set<string>;
let styles: Map<string, string>;
let storage: Map<string, string>;
let systemDark: boolean;
let reducedMotion: boolean;
let skipSnapshot: boolean;
let themeListeners: Set<(event: { matches: boolean }) => void>;
let transitions: TestTransition[];
let onTransition: ((transition: TestTransition) => void) | undefined;
let pinia: Pinia;
let page: {
  hidden: boolean;
  documentElement: {
    classList: {
      add: (...names: string[]) => void;
      remove: (...names: string[]) => void;
      contains: (name: string) => boolean;
    };
    style: {
      setProperty: (name: string, value: string) => void;
      removeProperty: (name: string) => void;
    };
    offsetWidth: number;
  };
  startViewTransition?: (update: () => Promise<void>) => TestTransition;
};

const visibleTheme = (): ThemeType => (classes.has('dark') ? 'dark' : 'light');

const startViewTransition = vi.fn((update: () => Promise<void>): TestTransition => {
  const ready = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  let skipped = skipSnapshot;
  const updateCallbackDone = Promise.resolve().then(update);
  const transition: TestTransition = {
    ready: ready.promise,
    finished: finished.promise,
    updateCallbackDone,
    oldTheme: visibleTheme(),
    newTheme: null,
    complete: () => finished.resolve(),
    skipTransition: () => {
      skipped = true;
      ready.reject(new DOMException('Transition skipped', 'AbortError'));
      void updateCallbackDone.then(
        () => finished.resolve(),
        (error) => finished.reject(error)
      );
    }
  };

  void updateCallbackDone.then(
    () => {
      transition.newTheme = visibleTheme();
      if (skipped) {
        ready.reject(new DOMException('Snapshot skipped', 'AbortError'));
        finished.resolve();
      } else {
        ready.resolve();
      }
    },
    (error) => {
      ready.reject(error);
      finished.reject(error);
    }
  );

  transitions.push(transition);
  onTransition?.(transition);
  return transition;
});

beforeEach(() => {
  classes = new Set();
  styles = new Map();
  storage = new Map();
  systemDark = false;
  reducedMotion = false;
  skipSnapshot = false;
  themeListeners = new Set();
  transitions = [];
  onTransition = undefined;
  page = {
    hidden: false,
    documentElement: {
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name)
      },
      style: {
        setProperty: (name, value) => {
          styles.set(name, value);
        },
        removeProperty: (name) => {
          styles.delete(name);
        }
      },
      offsetWidth: 1200
    },
    startViewTransition
  };
  vi.stubGlobal('document', page);
  vi.stubGlobal('navigator', { userAgent: 'Vitest' });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value)
  });
  vi.stubGlobal('window', {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: vi.fn(),
    matchMedia: (query: string) => ({
      get matches() {
        return query.includes('prefers-reduced-motion') ? reducedMotion : systemDark;
      },
      addEventListener: (_type: string, handler: (event: { matches: boolean }) => void) => {
        themeListeners.add(handler);
      },
      removeEventListener: (_type: string, handler: (event: { matches: boolean }) => void) => {
        themeListeners.delete(handler);
      }
    })
  });
  pinia = createPinia();
  setActivePinia(pinia);
});

afterEach(() => {
  disposePinia(pinia);
  vi.unstubAllGlobals();
});

const createSettings = async (
  initial: ThemeType = 'light',
  preferences: Record<string, unknown> = {}
) => {
  storage.set('theme', initial);
  storage.set('appSettings', JSON.stringify({ manualTheme: initial, ...preferences }));
  const settings = useSettingsStore();
  await settings.initializeTheme();
  return settings;
};

const completeTransition = async (transition: TestTransition): Promise<void> => {
  await transition.ready;
  transition.complete();
  await transition.finished;
};

describe('page-wide theme changes', () => {
  it.each(['light', 'dark'] as const)(
    'switches from %s with consistent snapshots and persistence',
    async (initial) => {
      const store = await createSettings(initial);
      const target = initial === 'light' ? 'dark' : 'light';
      const pending = store.toggleTheme();
      const transition = transitions[0];
      await transition.ready;

      expect(transition.oldTheme).toBe(initial);
      expect(transition.newTheme).toBe(target);
      expect(store.theme).toBe(target);
      expect(getCurrentTheme()).toBe(target);
      expect(JSON.parse(storage.get('appSettings')!).manualTheme).toBe(target);

      transition.complete();
      await pending;
      expect(classes.has('theme-transitioning')).toBe(false);
      expect(styles.has('--theme-reveal-duration')).toBe(false);
    }
  );

  it('restores the saved theme without animating startup', async () => {
    const store = await createSettings('dark');
    expect(store.theme).toBe('dark');
    expect(visibleTheme()).toBe('dark');
    expect(startViewTransition).not.toHaveBeenCalled();
  });

  it('keeps the last choice when clicked twice before the first snapshot updates', async () => {
    const store = await createSettings();
    const first = store.toggleTheme();
    const second = store.toggleTheme();
    await Promise.all([first, second]);

    expect(store.theme).toBe('light');
    expect(visibleTheme()).toBe('light');
    expect(getCurrentTheme()).toBe('light');
    expect(store.setData.manualTheme).toBe('light');
    expect(classes.has('theme-transitioning')).toBe(false);
  });

  it('coalesces three rapid clicks into the final dark theme', async () => {
    const store = await createSettings();
    const first = store.toggleTheme();
    const next = Promise.withResolvers<TestTransition>();
    onTransition = next.resolve;
    const second = store.toggleTheme();
    const third = store.toggleTheme();
    const finalTransition = await next.promise;
    await completeTransition(finalTransition);
    await Promise.all([first, second, third]);

    expect(finalTransition.newTheme).toBe('dark');
    expect(store.theme).toBe('dark');
    expect(getCurrentTheme()).toBe('dark');
    expect(store.setData.manualTheme).toBe('dark');
    expect(classes.has('theme-transitioning')).toBe(false);
  });

  it('can reverse an animation after the new theme has rendered', async () => {
    const store = await createSettings();
    const first = store.toggleTheme();
    await transitions[0].ready;
    const next = Promise.withResolvers<TestTransition>();
    onTransition = next.resolve;
    const second = store.toggleTheme();
    const finalTransition = await next.promise;
    await completeTransition(finalTransition);
    await Promise.all([first, second]);

    expect(finalTransition.oldTheme).toBe('dark');
    expect(finalTransition.newTheme).toBe('light');
    expect(store.theme).toBe('light');
    expect(getCurrentTheme()).toBe('light');
    expect(classes.has('theme-transitioning')).toBe(false);
  });

  it.each(['unsupported', 'reduced motion', 'disabled animation', 'hidden document'] as const)(
    'switches all theme state immediately for %s',
    async (mode) => {
      const store = await createSettings();
      if (mode === 'unsupported') page.startViewTransition = undefined;
      if (mode === 'reduced motion') reducedMotion = true;
      if (mode === 'disabled animation') store.setSetData({ noAnimate: true });
      if (mode === 'hidden document') page.hidden = true;

      await store.toggleTheme();
      expect(store.theme).toBe('dark');
      expect(visibleTheme()).toBe('dark');
      expect(getCurrentTheme()).toBe('dark');
      expect(store.setData.manualTheme).toBe('dark');
      expect(classes.has('theme-transitioning')).toBe(false);
      expect(startViewTransition).not.toHaveBeenCalled();
    }
  );

  it('still applies the new theme if the browser cannot capture an animation', async () => {
    const store = await createSettings();
    skipSnapshot = true;
    await store.toggleTheme();

    expect(store.theme).toBe('dark');
    expect(visibleTheme()).toBe('dark');
    expect(getCurrentTheme()).toBe('dark');
    expect(classes.has('theme-transitioning')).toBe(false);
  });

  it('shares the transition with system appearance changes and stops following after a manual toggle', async () => {
    const store = await createSettings();
    systemDark = true;
    const automatic = store.setAutoTheme(true);
    await completeTransition(transitions[0]);
    await automatic;
    expect(store.theme).toBe('dark');
    expect(store.setData.autoTheme).toBe(true);

    systemDark = false;
    themeListeners.forEach((handler) => handler({ matches: false }));
    await completeTransition(transitions[1]);
    expect(store.theme).toBe('light');
    expect(visibleTheme()).toBe('light');

    const manual = store.toggleTheme();
    await completeTransition(transitions[2]);
    await manual;
    expect(store.setData.autoTheme).toBe(false);
    themeListeners.forEach((handler) => handler({ matches: false }));
    expect(store.theme).toBe('dark');
    expect(visibleTheme()).toBe('dark');
  });

  it('restores automatic appearance without a startup animation', async () => {
    systemDark = true;
    const store = await createSettings('light', { autoTheme: true });
    expect(store.theme).toBe('dark');
    expect(visibleTheme()).toBe('dark');
    expect(startViewTransition).not.toHaveBeenCalled();
  });

  it('cleans up after a failed DOM update so subsequent changes still work', async () => {
    await expect(
      transitionTheme(
        () => {
          throw new Error('Update failed');
        },
        { animate: false }
      )
    ).rejects.toThrow('Update failed');
    expect(classes.has('theme-transitioning')).toBe(false);

    await transitionTheme(() => applyTheme('dark'), { animate: false });
    expect(visibleTheme()).toBe('dark');
    expect(classes.has('theme-transitioning')).toBe(false);
  });
});
