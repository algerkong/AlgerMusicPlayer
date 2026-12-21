import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadLrc, useSongDetail } from '@/hooks/usePlayerHooks';
import type { SongResult } from '@/types/music';

const mocks = vi.hoisted(() => ({
  isElectron: false,
  getMusicLrc: vi.fn(),
  getEmbeddedLyrics: vi.fn(),
  getFilePaths: vi.fn(),
  invoke: vi.fn()
}));

vi.mock('naive-ui', () => ({ createDiscreteApi: () => ({ message: { warning: vi.fn() } }) }));
vi.mock('@/../i18n/renderer', () => ({ default: { global: { t: (key: string) => key } } }));
vi.mock('@/api/music', () => ({ getMusicLrc: mocks.getMusicLrc }));
vi.mock('@/services/musicSource/registry', () => ({ useMusicSourceRegistry: vi.fn() }));
vi.mock('@/services/musicSource/resolver', () => ({ resolveSong: vi.fn() }));
vi.mock('@/store', () => ({ useSettingsStore: vi.fn() }));
vi.mock('@/store/modules/localMusic', () => ({
  useLocalMusicStore: () => ({ getFilePaths: mocks.getFilePaths })
}));
vi.mock('@/utils', () => ({
  get isElectron() {
    return mocks.isElectron;
  }
}));

beforeEach(() => {
  mocks.isElectron = false;
  mocks.invoke.mockResolvedValue(undefined);
  mocks.getEmbeddedLyrics.mockResolvedValue(null);
  mocks.getFilePaths.mockResolvedValue(new Map());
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
  it('aligns equal-count translations by timestamp instead of array position', async () => {
    mocks.getMusicLrc.mockResolvedValueOnce({
      data: {
        lrc: { lyric: '[00:01]One\n[00:03]Three' },
        tlyric: { lyric: '[00:03]译三\n[00:05]译五' }
      }
    });
    const result = await loadLrc(6101);
    expect(result.lrcArray.map((line) => [line.text, line.trText])).toEqual([
      ['One', ''],
      ['Three', '译三']
    ]);
    expect(result.lrcTimeArray).toEqual([1, 3]);
  });

  it('consumes a nearby translation only once and reserves exact matches first', async () => {
    mocks.getMusicLrc.mockResolvedValueOnce({
      data: {
        lrc: { lyric: '[00:01]One\n[00:01.1]Two' },
        tlyric: { lyric: '[00:01.05]译文' }
      }
    });
    expect((await loadLrc(6102)).lrcArray.map((line) => line.trText)).toEqual(['译文', '']);
    mocks.getMusicLrc.mockResolvedValueOnce({
      data: {
        lrc: { lyric: '[00:01]One\n[00:01.1]Two' },
        tlyric: { lyric: '[00:01.1]第二行译文' }
      }
    });
    expect((await loadLrc(6103)).lrcArray.map((line) => line.trText)).toEqual(['', '第二行译文']);
  });

  it('does not force a translation onto a different verse outside the timing tolerance', async () => {
    mocks.getMusicLrc.mockResolvedValueOnce({
      data: {
        lrc: { lyric: '[00:01]One\n[00:03]Three' },
        tlyric: { lyric: '[00:01.8]Wrong one\n[00:03.8]Wrong three' }
      }
    });
    expect((await loadLrc(6104)).lrcArray.map((line) => line.trText)).toEqual(['', '']);
  });

  it('uses original LRC text as a timing bridge for separately timed YRC translations', async () => {
    mocks.getMusicLrc.mockResolvedValueOnce({
      data: {
        yrc: { lyric: '[5000,500](5000,500,0)Hello\n[8000,500](8000,500,0)Again' },
        lrc: { lyric: '[00:04.5]Hello\n[00:07.5]Again' },
        tlyric: { lyric: '[00:04.5]你好\n[00:07.5]再来' }
      }
    });
    const result = await loadLrc(6105);
    expect(result.lrcTimeArray).toEqual([5, 8]);
    expect(result.lrcArray.map((line) => line.trText)).toEqual(['你好', '再来']);
    expect(result.lrcArray[0].words?.[0].startTime).toBe(5000);
  });

  it('prefers YRC-specific translation clocks and falls back from unusable YRC', async () => {
    mocks.getMusicLrc.mockResolvedValueOnce({
      data: {
        yrc: { lyric: '[5000,500](5000,500,0)Hello' },
        lrc: { lyric: '[00:04.5]Hello' },
        tlyric: { lyric: '[00:04.5]普通译文' },
        ytlyric: { lyric: '[00:05]逐字对应译文' }
      }
    });
    expect((await loadLrc(6106)).lrcArray[0].trText).toBe('逐字对应译文');
    mocks.getMusicLrc.mockResolvedValueOnce({
      data: {
        yrc: { lyric: '[bad]' },
        lrc: { lyric: '[00:02]Valid line' }
      }
    });
    const fallback = await loadLrc(6107);
    expect(fallback.lrcArray.map((line) => line.text)).toEqual(['Valid line']);
    expect(fallback.lrcTimeArray).toEqual([2]);
    expect(fallback.hasWordByWord).toBe(false);
  });

  it('retains positional translation only for wholly unsynchronized text', async () => {
    mocks.getMusicLrc.mockResolvedValueOnce({
      data: {
        lrc: { lyric: '原文一\n原文二' },
        tlyric: { lyric: '译文一\n译文二' }
      }
    });
    const result = await loadLrc(6108);
    expect(result.lrcArray.map((line) => line.trText)).toEqual(['译文一', '译文二']);
    expect(result.lrcTimeArray).toEqual([-1, -1]);
  });
});

const legacyLocalSong = (playMusicUrl?: string): SongResult =>
  ({
    id: 'abc',
    name: 'Local song',
    source: 'netease',
    ar: [{ id: 0, name: 'Artist' }],
    playMusicUrl
  }) as SongResult;

describe('legacy local playback URLs', () => {
  it.each([undefined, 'https://example.com/wrong-version.mp3'])(
    'uses the library path instead of a legacy URL %s',
    async (url) => {
      mocks.getFilePaths.mockResolvedValue(new Map([['abc', 'C:\\Music\\song #1.flac']]));

      const result = await useSongDetail().getSongDetail(legacyLocalSong(url));

      expect(result.playMusicUrl).toBe('local:///C%3A/Music/song%20%231.flac');
      expect(result.id).toBe('abc');
    }
  );

  it('keeps an unmatched legacy URL unchanged', async () => {
    const url = 'https://example.com/unmatched.mp3';
    const result = await useSongDetail().getSongDetail(legacyLocalSong(url));

    expect(result.playMusicUrl).toBe(url);
  });

  it.each([
    { ...legacyLocalSong('https://example.com/online.mp3'), id: 123 },
    { ...legacyLocalSong('https://example.com/online.mp3'), ar: [{ id: 42, name: 'Artist' }] },
    { ...legacyLocalSong('https://example.com/podcast.mp3'), isPodcast: true },
    legacyLocalSong('local:////Cache/song.mp3')
  ])('does not rewrite online, podcast or cached audio URLs ($playMusicUrl)', async (song) => {
    const result = await useSongDetail().getSongDetail(song as SongResult);

    expect(result.playMusicUrl).toBe(song.playMusicUrl);
    expect(mocks.getFilePaths).not.toHaveBeenCalled();
  });

  it('does not fall back to an unrelated online URL when the library lookup fails', async () => {
    mocks.getFilePaths.mockRejectedValueOnce(new Error('Database unavailable'));

    await expect(
      useSongDetail().getSongDetail(legacyLocalSong('https://example.com/wrong-version.mp3'))
    ).rejects.toThrow('Database unavailable');
  });
});
