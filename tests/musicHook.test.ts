import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EffectScope, effectScope, nextTick, reactive } from 'vue';

import {
  correctionTime,
  getLrcIndex,
  getLrcStyle,
  initMusicHook,
  isCurrentLrc,
  isLyricWindowOpen,
  lrcArray,
  lrcTimeArray,
  lyricLoading,
  type MusicHookPlayer,
  nowTime,
  sendLyricToWin
} from '@/hooks/MusicHook';
import type { ILyric, ILyricText, SongResult } from '@/types/music';

const mocks = vi.hoisted(() => {
  const sendLyric = vi.fn();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('document', {
    createElement: vi.fn(() => ({})),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  });
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    // Resolve timer functions at call time so each case can install its own fake clock.
    setInterval: (callback: () => void, delay?: number) => globalThis.setInterval(callback, delay),
    clearInterval: (handle: number | NodeJS.Timeout) => globalThis.clearInterval(handle),
    api: { sendLyric },
    electron: { ipcRenderer: { sendSync: () => 'darwin' } }
  });
  return {
    isElectron: false,
    sendLyric,
    loadLrc: vi.fn<(id: string | number, url?: string) => Promise<ILyric>>(),
    translateLyrics: vi.fn<(lines: ILyricText[]) => Promise<ILyricText[]>>()
  };
});

vi.mock('@/services/audioService', () => ({
  audioService: { getCurrentSound: () => null, on: vi.fn() }
}));
vi.mock('@/hooks/usePlayerHooks', () => ({ loadLrc: mocks.loadLrc }));
vi.mock('@/services/lyricTranslation', () => ({ translateLyrics: mocks.translateLyrics }));
vi.mock('@/utils', () => ({
  get isElectron() {
    return mocks.isElectron;
  }
}));
vi.mock('@/utils/linearColor', () => ({
  getTextColors: () => ({ primary: '#fff', active: '#fff', theme: '#fff' })
}));

const lyric = (text: string): ILyric => ({
  lrcArray: [{ text, trText: '', startTime: 1000 }],
  lrcTimeArray: [1]
});
type LyricState = {
  play: boolean;
  isPlay: boolean;
  userPlayIntent: boolean;
  playMusic: Pick<SongResult, 'id' | 'name' | 'picUrl' | 'ar' | 'dt' | 'playMusicUrl' | 'lyric'>;
};

const createState = (id: number, prepared?: ILyric): LyricState =>
  reactive({
    play: false,
    isPlay: false,
    userPlayIntent: false,
    playMusic: {
      id,
      name: String(id),
      picUrl: '',
      ar: [],
      dt: 180000,
      playMusicUrl: `https://example.com/${id}.mp3`,
      lyric: prepared
    }
  });
let scope: EffectScope;

const initialize = (state: LyricState): void => {
  // This in-process fixture supplies only the playback fields read by the lyric watchers.
  const store = state as unknown as MusicHookPlayer;
  scope.run(() => initMusicHook(store));
};

beforeEach(() => {
  vi.useFakeTimers();
  scope = effectScope();
  mocks.translateLyrics.mockImplementation(async (lines) => lines);
  mocks.loadLrc.mockResolvedValue(lyric('Fetched lyrics'));
});

afterEach(() => {
  scope.stop();
  mocks.isElectron = false;
  isLyricWindowOpen.value = false;
  correctionTime.value = 0;
  vi.clearAllTimers();
  vi.useRealTimers();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('lyric hydration during track changes', () => {
  it('shows preloaded lyrics immediately while translation is still pending', async () => {
    const translation = Promise.withResolvers<ILyricText[]>();
    mocks.translateLyrics.mockReturnValueOnce(translation.promise);
    initialize(createState(5101, lyric('Prepared lyrics')));

    expect(lrcArray.value[0].text).toBe('Prepared lyrics');
    expect(lyricLoading.value).toBe(true);
    translation.resolve(lyric('Translated lyrics').lrcArray);
    await nextTick();

    expect(lrcArray.value[0].text).toBe('Translated lyrics');
    expect(lyricLoading.value).toBe(false);
  });

  it('keeps the loading state until an uncached lyric request finishes', async () => {
    const request = Promise.withResolvers<ILyric>();
    mocks.loadLrc.mockReturnValueOnce(request.promise);
    initialize(createState(5201));

    expect(lyricLoading.value).toBe(true);
    expect(lrcArray.value).toEqual([]);
    request.resolve(lyric('Loaded lyrics'));
    await nextTick();

    expect(lrcArray.value[0].text).toBe('Loaded lyrics');
    expect(lyricLoading.value).toBe(false);
  });

  it('does not replace the next song with a late translation of the previous one', async () => {
    const first = Promise.withResolvers<ILyricText[]>();
    const second = Promise.withResolvers<ILyricText[]>();
    mocks.translateLyrics.mockImplementation((lines) =>
      lines[0].text === 'First lyrics' ? first.promise : second.promise
    );
    const state = createState(5301, lyric('First lyrics'));
    initialize(state);
    state.playMusic = { ...state.playMusic, id: 5302, lyric: lyric('Second lyrics') };
    await nextTick();
    expect(lrcArray.value[0].text).toBe('Second lyrics');

    first.resolve(lyric('Old translation').lrcArray);
    await nextTick();
    expect(lrcArray.value[0].text).toBe('Second lyrics');
    expect(lyricLoading.value).toBe(true);
    second.resolve(lyric('New translation').lrcArray);
    await nextTick();

    expect(lrcArray.value[0].text).toBe('New translation');
    expect(lyricLoading.value).toBe(false);
  });
  it('hydrates raw lyrics onto the same seconds timeline and leaves silent intervals inactive', async () => {
    const state = createState(5401);
    state.playMusic.lyric = '[00:01]One\n[00:03]\n[00:05]Five' as unknown as ILyric;
    initialize(state);
    await nextTick();
    expect(lrcArray.value.map((line) => [line.text, line.startTime])).toEqual([
      ['One', 1000],
      ['Five', 5000]
    ]);
    expect(lrcTimeArray.value).toEqual([1, 5]);
    expect(getLrcIndex(0)).toBe(-1);
    expect(isCurrentLrc(0, 0)).toBe(false);
    nowTime.value = 2;
    expect(getLrcStyle(0).backgroundImage).toContain('50%');
    nowTime.value = 4;
    expect(getLrcIndex(4)).toBe(-1);
    expect(getLrcStyle(0)).toEqual({});
    expect(getLrcIndex(5)).toBe(1);
  });
  it.each([
    [2.8, 0.5, 3.3, 1],
    [1.2, -0.5, 0.7, -1]
  ])(
    'sends corrected seconds across a lyric boundary (%s, %s)',
    async (time, correction, corrected, index) => {
      const state = createState(5501);
      state.playMusic.lyric = '[00:01]One\n[00:03]Three' as unknown as ILyric;
      initialize(state);
      await nextTick();
      correctionTime.value = correction;
      nowTime.value = time;
      mocks.isElectron = true;
      isLyricWindowOpen.value = true;
      sendLyricToWin();
      const payload = JSON.parse(mocks.sendLyric.mock.calls.at(-1)![0]);
      expect(payload.nowTime).toBeCloseTo(corrected);
      expect(payload.lrcTimeArray).toEqual([1, 3]);
      expect(payload.nowIndex).toBe(index);
    }
  );
});
