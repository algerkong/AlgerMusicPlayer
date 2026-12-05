import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadLrc } from '@/hooks/usePlayerHooks';

const mocks = vi.hoisted(() => ({
  isElectron: false,
  getMusicLrc: vi.fn(),
  getEmbeddedLyrics: vi.fn(),
  invoke: vi.fn()
}));

vi.mock('naive-ui', () => ({ createDiscreteApi: () => ({ message: { warning: vi.fn() } }) }));
vi.mock('@/../i18n/renderer', () => ({ default: { global: { t: (key: string) => key } } }));
vi.mock('@/api/music', () => ({ getMusicLrc: mocks.getMusicLrc }));
vi.mock('@/services/musicSource/registry', () => ({ useMusicSourceRegistry: vi.fn() }));
vi.mock('@/services/musicSource/resolver', () => ({ resolveSong: vi.fn() }));
vi.mock('@/store', () => ({ useSettingsStore: vi.fn() }));
vi.mock('@/utils', () => ({
  get isElectron() {
    return mocks.isElectron;
  }
}));

beforeEach(() => {
  mocks.isElectron = false;
  mocks.invoke.mockResolvedValue(undefined);
  mocks.getEmbeddedLyrics.mockResolvedValue(null);
  mocks.getMusicLrc.mockImplementation(async (id: number) => ({
    data: { lrc: { lyric: `[00:01.00]Lyrics ${id}` } }
  }));
  vi.stubGlobal('window', {
    api: { getEmbeddedLyrics: mocks.getEmbeddedLyrics },
    electron: { ipcRenderer: { invoke: mocks.invoke } }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('preloaded lyrics', () => {
  it('shares an in-flight parse and retains the result for later playback', async () => {
    const response = Promise.withResolvers<{ data: { lrc: { lyric: string } } }>();
    mocks.getMusicLrc.mockReturnValueOnce(response.promise);
    const preload = loadLrc(1001);
    const playback = loadLrc(1001);
    response.resolve({ data: { lrc: { lyric: '[00:01.00]Preloaded lyrics' } } });
    const results = await Promise.all([preload, playback]);

    expect(results.map((result) => result.lrcArray[0].text)).toEqual([
      'Preloaded lyrics',
      'Preloaded lyrics'
    ]);
    expect(results[0].lrcTimeArray).toEqual([1]);
    mocks.getMusicLrc.mockRejectedValueOnce(new Error('Offline'));
    expect((await loadLrc(1001)).lrcArray[0].text).toBe('Preloaded lyrics');
  });

  it('does not cache an empty fallback caused by a failed request', async () => {
    mocks.getMusicLrc.mockRejectedValueOnce(new Error('Offline'));
    expect((await loadLrc(2001)).lrcArray).toEqual([]);
    expect((await loadLrc(2001)).lrcArray[0].text).toBe('Lyrics 2001');
  });

  it('preloads embedded lyrics instead of treating a local path hash as an online ID', async () => {
    mocks.isElectron = true;
    mocks.getEmbeddedLyrics.mockResolvedValueOnce('[00:01.00]Embedded lyrics');
    const lyrics = await loadLrc('123abc', 'local:////Music/local-song.mp3');

    expect(lyrics.lrcArray[0].text).toBe('Embedded lyrics');
    expect(lyrics.lrcTimeArray).toEqual([1]);
    expect(mocks.getMusicLrc).not.toHaveBeenCalled();
  });

  it('reuses online lyrics for cached audio without embedded lyrics', async () => {
    expect((await loadLrc(3001)).lrcArray[0].text).toBe('Lyrics 3001');
    mocks.isElectron = true;
    mocks.getMusicLrc.mockRejectedValueOnce(new Error('Offline'));

    const lyrics = await loadLrc(3001, 'local:////Cache/3001.mp3');
    expect(lyrics.lrcArray[0].text).toBe('Lyrics 3001');
  });

  it('normalizes Windows local paths before reading their embedded lyrics', async () => {
    mocks.isElectron = true;
    mocks.getEmbeddedLyrics.mockImplementation(async (path: string) =>
      path === 'C:/Music/song.mp3' ? '[00:01.00]Windows lyrics' : null
    );

    const lyrics = await loadLrc('windows-hash', 'local:////C:/Music/song.mp3');
    expect(lyrics.lrcArray[0].text).toBe('Windows lyrics');
  });

  it('never fetches an unrelated song when a local hash has no embedded lyrics', async () => {
    mocks.isElectron = true;
    const lyrics = await loadLrc('456abc', 'local:////Music/no-lyrics.mp3');

    expect(lyrics.lrcArray).toEqual([]);
    expect(mocks.getMusicLrc).not.toHaveBeenCalled();
  });

  it('keeps embedded lyrics separate for different files with the same song ID', async () => {
    mocks.isElectron = true;
    mocks.getEmbeddedLyrics.mockImplementation(
      async (path: string) =>
        `[00:01.00]${path.endsWith('first.mp3') ? 'First file' : 'Second file'}`
    );

    const first = await loadLrc(4001, 'local:////Music/first.mp3');
    const second = await loadLrc(4001, 'local:////Music/second.mp3');
    expect(first.lrcArray[0].text).toBe('First file');
    expect(second.lrcArray[0].text).toBe('Second file');
  });
});
