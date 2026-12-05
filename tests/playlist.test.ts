import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePlayerCoreStore } from '@/store/modules/playerCore';
import { usePlaylistStore } from '@/store/modules/playlist';
import type { ILyric, SongResult } from '@/types/music';

const mocks = vi.hoisted(() => ({
  settings: { setData: { singleSongPlayMode: 'replace' } },
  intelligence: { isIntelligenceMode: false, clearIntelligenceMode: vi.fn() },
  getSongDetail: vi.fn(),
  preload: vi.fn(),
  loadLrc: vi.fn(),
  colors: vi.fn(),
  audio: {
    play: vi.fn(),
    pause: vi.fn(),
    stop: vi.fn(),
    setVolume: vi.fn(),
    setPlaybackRate: vi.fn(),
    getCurrentSound: vi.fn(),
    getCurrentTrack: vi.fn()
  },
  dispatchEvent: vi.fn()
}));

class TestImage {
  static instances: TestImage[] = [];
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  complete = false;
  naturalWidth = 0;
  private url = '';

  constructor() {
    TestImage.instances.push(this);
  }

  set src(url: string) {
    this.url = url;
    queueMicrotask(() => {
      this.complete = true;
      this.naturalWidth = 500;
      this.onload?.();
    });
  }

  get src(): string {
    return this.url;
  }

  async decode(): Promise<void> {}
}

vi.mock('naive-ui', () => ({
  createDiscreteApi: () => ({ message: { error: vi.fn(), warning: vi.fn(), info: vi.fn() } })
}));
vi.mock('@/../i18n/renderer', () => ({ default: { global: { t: (key: string) => key } } }));
vi.mock('@/api/music', () => ({ getParsingMusicUrl: vi.fn() }));
vi.mock('@/hooks/usePlayerHooks', () => ({
  useSongDetail: () => ({ getSongDetail: mocks.getSongDetail }),
  loadLrc: mocks.loadLrc
}));
vi.mock('@/services/audioService', () => ({ audioService: mocks.audio }));
vi.mock('@/services/preloadService', () => ({ preloadService: { load: mocks.preload } }));
vi.mock('@/store/modules/settings', () => ({ useSettingsStore: () => mocks.settings }));
vi.mock('@/store/modules/intelligenceMode', () => ({
  useIntelligenceModeStore: () => mocks.intelligence
}));
vi.mock('@/store/modules/sleepTimer', () => ({ useSleepTimerStore: () => ({}) }));
vi.mock('@/utils', () => ({ getImgUrl: (url: string) => url }));
vi.mock('@/utils/linearColor', () => ({
  getImageLinearBackground: mocks.colors
}));
vi.mock('@/services/SongSourceConfigManager', () => ({
  SongSourceConfigManager: { clearTriedSources: vi.fn() }
}));
vi.mock('@/store/modules/playHistory', () => ({
  usePlayHistoryStore: () => ({ addMusic: vi.fn() })
}));

const makeSong = (id: number): SongResult =>
  ({
    id,
    name: String(id),
    source: 'netease',
    picUrl: '',
    lyric: { lrcArray: [{ text: 'Test' }], lrcTimeArray: [0] }
  }) as SongResult;

const lyricsFor = (id: string | number): ILyric => ({
  lrcArray: [{ text: `Lyrics ${id}`, trText: '', startTime: 1000 }],
  lrcTimeArray: [1]
});

beforeEach(() => {
  TestImage.instances = [];
  vi.stubGlobal('Image', TestImage);
  mocks.loadLrc.mockImplementation(async (id) => lyricsFor(id));
  mocks.colors.mockImplementation(async (url) => ({
    backgroundColor: `background:${url}`,
    primaryColor: `primary:${url}`
  }));
});

describe('single-song queue preference (#766)', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
    vi.stubGlobal('window', {});
    setActivePinia(createPinia());
    mocks.settings.setData.singleSongPlayMode = 'replace';
    mocks.preload.mockResolvedValue('');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('replaces the queue with the song context and selects the clicked song', () => {
    const queue = usePlaylistStore();
    const songs = [makeSong(1), makeSong(2), makeSong(3)];
    queue.setPlayList([makeSong(99)]);

    queue.prepareSongPlayback(songs[1], songs);

    expect(queue.playList.map((song) => song.id)).toEqual([1, 2, 3]);
    expect(queue.playListIndex).toBe(1);
    expect(queue.playList).not.toBe(songs);
  });

  it('adds only the selected song when the add option is selected', () => {
    mocks.settings.setData.singleSongPlayMode = 'add';
    const queue = usePlaylistStore();
    const current = makeSong(99);
    queue.setPlayList([current, makeSong(100)]);
    usePlayerCoreStore().playMusic = current;
    const songs = [makeSong(1), makeSong(2), makeSong(3)];

    queue.prepareSongPlayback(songs[1], songs);

    expect(queue.playList.map((song) => song.id)).toEqual([99, 2, 100]);
    expect(queue.playListIndex).toBe(1);
  });

  it('selects an existing song without duplicating or moving it in add mode', () => {
    mocks.settings.setData.singleSongPlayMode = 'add';
    const queue = usePlaylistStore();
    const songs = [makeSong(1), makeSong(2), makeSong(3)];
    queue.setPlayList(songs);
    usePlayerCoreStore().playMusic = songs[0];

    queue.prepareSongPlayback(songs[2], songs);

    expect(queue.playList.map((song) => song.id)).toEqual([1, 2, 3]);
    expect(queue.playListIndex).toBe(2);
  });

  it('does not discard next-play edits when toggling the current song', () => {
    const queue = usePlaylistStore();
    const songs = [makeSong(1), makeSong(2), makeSong(3)];
    queue.setPlayList(songs);
    usePlayerCoreStore().playMusic = songs[0];
    queue.addToNextPlay(makeSong(99));
    const editedQueue = queue.playList;

    queue.prepareSongPlayback(songs[0], songs);

    expect(queue.playList).toBe(editedQueue);
    expect(queue.playList.map((song) => song.id)).toEqual([1, 99, 2, 3]);
  });

  it('selects the correct index in shuffle mode and preserves the original order', () => {
    const queue = usePlaylistStore();
    queue.playMode = 2;
    const songs = [makeSong(1), makeSong(2), makeSong(3)];

    queue.prepareSongPlayback(songs[1], songs);
    expect(queue.playList[queue.playListIndex].id).toBe(2);
    expect(queue.originalPlayList.map((song) => song.id)).toEqual([1, 2, 3]);

    usePlayerCoreStore().playMusic = songs[1];
    queue.restoreOriginalOrder();
    expect(queue.playList.map((song) => song.id)).toEqual([1, 2, 3]);
    expect(queue.playListIndex).toBe(1);
  });

  it('falls back to adding the song when there is no valid list context', () => {
    const queue = usePlaylistStore();
    queue.setPlayList([makeSong(99)]);

    queue.prepareSongPlayback(makeSong(1), []);
    expect(queue.playList.map((song) => song.id)).toEqual([99, 1]);
    expect(queue.playListIndex).toBe(1);
  });

  it('leaves FM mode even when the new context contains only one local song', () => {
    const core = usePlayerCoreStore();
    core.isFmPlaying = true;
    const queue = usePlaylistStore();
    const song = { ...makeSong(1), playMusicUrl: 'local:////Music/one.mp3' };

    queue.prepareSongPlayback(song, [song]);
    expect(core.isFmPlaying).toBe(false);
  });

  it('ignores old preloads after the user replaces the queue', async () => {
    const queue = usePlaylistStore();
    const oldSong = makeSong(1);
    let resolve!: (song: SongResult) => void;
    mocks.getSongDetail.mockReturnValueOnce(
      new Promise<SongResult>((done) => {
        resolve = done;
      })
    );
    queue.setPlayList([oldSong]);
    const fetching = queue.fetchSongs(0, 1);
    queue.setPlayList([makeSong(2)]);
    resolve({ ...oldSong, playMusicUrl: 'https://example.com/old.mp3' });
    await fetching;

    expect(queue.playList.map((song) => song.id)).toEqual([2]);
    expect(mocks.preload).not.toHaveBeenCalled();
  });

  it('still enriches the queue when a preload belongs to the current list', async () => {
    const queue = usePlaylistStore();
    const song = makeSong(1);
    mocks.getSongDetail.mockResolvedValueOnce({
      ...song,
      playMusicUrl: 'https://example.com/one.mp3'
    });
    queue.setPlayList([song]);
    await queue.fetchSongs(0, 1);

    expect(queue.playList[0].playMusicUrl).toBe('https://example.com/one.mp3');
    expect(mocks.preload).toHaveBeenCalledTimes(1);
  });
});

describe('upcoming song metadata preloading', () => {
  const songsFor = (label: string, count = 5): SongResult[] =>
    Array.from({ length: count }, (_, index) => ({
      ...makeSong(index + 1),
      picUrl: `https://example.com/${label}-${index + 1}.jpg`,
      lyric: undefined
    }));
  const flushPreloads = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(200);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
  };
  const loadedCoverUrls = (): string[] =>
    TestImage.instances
      .filter((image) => image.complete && image.naturalWidth > 0)
      .map((image) => image.src)
      .sort();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
    vi.stubGlobal('document', { title: '' });
    vi.stubGlobal('window', { dispatchEvent: mocks.dispatchEvent });
    setActivePinia(createPinia());
    mocks.getSongDetail.mockImplementation(async (song) => ({
      ...song,
      playMusicUrl: `https://example.com/${song.id}.mp3`
    }));
    mocks.preload.mockResolvedValue('');
    mocks.audio.play.mockResolvedValue(undefined);
    mocks.audio.getCurrentSound.mockReturnValue(null);
    mocks.audio.getCurrentTrack.mockReturnValue(null);
  });

  afterEach(() => {
    usePlaylistStore().setPlayList([]);
    usePlayerCoreStore().handlePause();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('warms covers and lyrics for the next three songs', async () => {
    const queue = usePlaylistStore();
    const songs = songsFor('three');
    queue.setPlayList(songs);
    queue.preloadNextSongs(0);
    await flushPreloads();

    expect(queue.playList.slice(1, 4).map((song) => song.lyric?.lrcArray[0].text)).toEqual([
      'Lyrics 2',
      'Lyrics 3',
      'Lyrics 4'
    ]);
    expect(loadedCoverUrls()).toEqual(
      songs
        .slice(1, 4)
        .map((song) => song.picUrl)
        .sort()
    );
    expect(queue.playList[3].backgroundColor).toBe(`background:${songs[3].picUrl}`);
    expect(queue.playList[4].lyric).toBeUndefined();
  });

  it('does not wrap a sequential preload past the end of the queue', async () => {
    const queue = usePlaylistStore();
    const songs = songsFor('sequential');
    queue.setPlayList(songs);
    queue.playListIndex = 3;
    queue.preloadNextSongs(3);
    await flushPreloads();

    expect(queue.playList[4].lyric?.lrcArray[0].text).toBe('Lyrics 5');
    expect(queue.playList[0].lyric).toBeUndefined();
    expect(loadedCoverUrls()).toEqual([songs[4].picUrl]);
  });

  it('wraps the preload window in queue order without including the current song', async () => {
    const queue = usePlaylistStore();
    const songs = songsFor('wrap');
    queue.playMode = 2;
    queue.setPlayList(songs, true, false, true);
    queue.playListIndex = 4;
    queue.preloadNextSongs(4);
    await flushPreloads();

    expect(queue.playList.slice(0, 3).map((song) => song.lyric?.lrcArray[0].text)).toEqual([
      'Lyrics 1',
      'Lyrics 2',
      'Lyrics 3'
    ]);
    expect(loadedCoverUrls()).toEqual(
      songs
        .slice(0, 3)
        .map((song) => song.picUrl)
        .sort()
    );
    expect(queue.playList[4].lyric).toBeUndefined();
  });

  it('makes metadata available before a slow audio URL and keeps it when that URL arrives', async () => {
    const queue = usePlaylistStore();
    const song = songsFor('slow', 1)[0];
    const { promise, resolve } = Promise.withResolvers<SongResult>();
    mocks.getSongDetail.mockReturnValueOnce(promise);
    queue.setPlayList([song]);
    const preload = queue.fetchSongs(0, 1);
    await flushPreloads();

    expect(queue.playList[0].lyric?.lrcArray[0].text).toBe('Lyrics 1');
    expect(loadedCoverUrls()).toEqual([song.picUrl]);
    expect(queue.playList[0].playMusicUrl).toBeUndefined();
    resolve({ ...song, playMusicUrl: 'https://example.com/ready.mp3' });
    await preload;

    expect(queue.playList[0].playMusicUrl).toBe('https://example.com/ready.mp3');
    expect(queue.playList[0].lyric?.lrcArray[0].text).toBe('Lyrics 1');
    expect(queue.playList[0].backgroundColor).toBe(`background:${song.picUrl}`);
  });

  it('does not write old metadata into a replacement queue', async () => {
    const queue = usePlaylistStore();
    const oldSong = songsFor('stale', 1)[0];
    const lyrics = Promise.withResolvers<ILyric>();
    const detail = Promise.withResolvers<SongResult>();
    mocks.loadLrc.mockReturnValueOnce(lyrics.promise);
    mocks.getSongDetail.mockReturnValueOnce(detail.promise);
    queue.setPlayList([oldSong]);
    const preload = queue.fetchSongs(0, 1);
    const replacement = songsFor('replacement', 2)[1];
    queue.setPlayList([replacement]);
    lyrics.resolve(lyricsFor(oldSong.id));
    detail.resolve({ ...oldSong, playMusicUrl: 'https://example.com/stale.mp3' });
    await preload;

    expect(queue.playList[0]).toEqual(replacement);
    expect(queue.playList[0].lyric).toBeUndefined();
    expect(queue.playList[0].playMusicUrl).toBeUndefined();
  });

  it('keeps the newest preload when overlapping URL requests finish out of order', async () => {
    const queue = usePlaylistStore();
    const song = songsFor('overlap', 1)[0];
    const first = Promise.withResolvers<SongResult>();
    const second = Promise.withResolvers<SongResult>();
    mocks.getSongDetail.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    queue.setPlayList([song]);
    const firstPreload = queue.fetchSongs(0, 1);
    const secondPreload = queue.fetchSongs(0, 1);
    second.resolve({ ...song, playMusicUrl: 'https://example.com/newest.mp3' });
    await secondPreload;
    first.resolve({ ...song, playMusicUrl: 'https://example.com/obsolete.mp3' });
    await firstPreload;

    expect(queue.playList[0].playMusicUrl).toBe('https://example.com/newest.mp3');
    expect(queue.playList[0].lyric?.lrcArray[0].text).toBe('Lyrics 1');
  });

  it('aligns direct playback and preloads metadata before its audio URL resolves', async () => {
    const queue = usePlaylistStore();
    const songs = songsFor('early');
    const core = usePlayerCoreStore();
    core.playMusic = songs[3];
    const current = Promise.withResolvers<SongResult>();
    mocks.getSongDetail.mockImplementation(async (song: SongResult) =>
      song.id === 1
        ? current.promise
        : { ...song, playMusicUrl: `https://example.com/${song.id}.mp3` }
    );
    queue.setPlayList(songs);
    const playback = core.setPlayMusic(songs[0]);
    await vi.dynamicImportSettled();
    await flushPreloads();

    expect(queue.playListIndex).toBe(0);
    expect(core.playMusic.playLoading).toBe(true);
    expect(queue.playList[3].lyric?.lrcArray[0].text).toBe('Lyrics 4');
    current.resolve({ ...songs[0], playMusicUrl: 'https://example.com/current.mp3' });
    expect(await playback).toBe(true);
  });
});

describe('playback failure retry (#799)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
    vi.stubGlobal('document', { title: '' });
    vi.stubGlobal('window', { dispatchEvent: mocks.dispatchEvent });
    setActivePinia(createPinia());
    mocks.getSongDetail.mockImplementation(async (song) => ({
      ...song,
      playMusicUrl: `https://example.com/${song.id}.mp3`
    }));
    mocks.audio.play.mockResolvedValue(undefined);
    mocks.audio.getCurrentSound.mockReturnValue(null);
    mocks.audio.getCurrentTrack.mockReturnValue(null);
    mocks.preload.mockResolvedValue('');
  });

  afterEach(() => {
    usePlaylistStore().setPlayList([]);
    usePlayerCoreStore().handlePause();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('cancels the scheduled skip when the user retries the failed song', async () => {
    const queue = usePlaylistStore();
    const core = usePlayerCoreStore();
    const songs = [makeSong(1), makeSong(2), makeSong(3)];
    core.playMusic = songs[0];
    queue.setPlayList(songs);
    mocks.getSongDetail.mockRejectedValueOnce(new Error('Source unavailable'));

    expect(await queue.nextPlay()).toBe(false);
    expect(await queue.setPlay(songs[1])).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);

    expect(core.playMusic.id).toBe(songs[1].id);
    expect(core.isPlay).toBe(true);
    expect(queue.playListIndex).toBe(1);
    expect(mocks.audio.play).toHaveBeenCalledTimes(1);
    expect(mocks.audio.play.mock.calls[0][0]).toBe('https://example.com/2.mp3');
  });

  it('does not let a stale skip interrupt a retry still resolving its URL', async () => {
    const queue = usePlaylistStore();
    const core = usePlayerCoreStore();
    const songs = [makeSong(1), makeSong(2), makeSong(3)];
    core.playMusic = songs[0];
    queue.setPlayList(songs);
    mocks.getSongDetail.mockRejectedValueOnce(new Error('Source unavailable'));
    expect(await queue.nextPlay()).toBe(false);

    const { promise, resolve } = Promise.withResolvers<SongResult>();
    mocks.getSongDetail.mockReturnValueOnce(promise);
    const retry = queue.setPlay(songs[1]);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(500);
    expect(core.playMusic.id).toBe(songs[1].id);
    expect(core.playMusic.playLoading).toBe(true);

    resolve({ ...songs[1], playMusicUrl: 'https://example.com/retried.mp3' });
    expect(await retry).toBe(true);
    expect(core.playMusic.id).toBe(songs[1].id);
    expect(queue.playListIndex).toBe(1);
    expect(mocks.audio.play).toHaveBeenCalledTimes(1);
    expect(mocks.audio.play.mock.calls[0][0]).toBe('https://example.com/retried.mp3');
  });
});
