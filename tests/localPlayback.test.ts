import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as PlaybackController from '@/services/playbackController';
import type { playbackRequestManager } from '@/services/playbackRequestManager';
import type { SongResult } from '@/types/music';
import { restoreLocalPlayback } from '@/utils/localPlayback';
import { minifyHistoryEntry, minifySongList } from '@/utils/persistedSong';

const mocks = vi.hoisted(() => ({
  getPaths: vi.fn(),
  resolveSong: vi.fn(),
  addMusic: vi.fn(),
  audio: {
    play: vi.fn(),
    stop: vi.fn(),
    pause: vi.fn(),
    setVolume: vi.fn(),
    setPlaybackRate: vi.fn(),
    getCurrentSound: vi.fn(() => null)
  }
}));

vi.mock('naive-ui', () => ({
  createDiscreteApi: () => ({ message: { error: vi.fn(), warning: vi.fn() } })
}));
vi.mock('@/../i18n/renderer', () => ({ default: { global: { t: (key: string) => key } } }));
vi.mock('@/api/music', () => ({
  getMusicLrc: vi.fn(async () => ({ data: { lrc: { lyric: '' } } })),
  getParsingMusicUrl: vi.fn()
}));
vi.mock('@/services/musicSource/registry', () => ({ useMusicSourceRegistry: vi.fn() }));
vi.mock('@/services/musicSource/resolver', () => ({ resolveSong: mocks.resolveSong }));
vi.mock('@/services/audioService', () => ({ audioService: mocks.audio }));
vi.mock('@/services/SongSourceConfigManager', () => ({
  SongSourceConfigManager: { clearTriedSources: vi.fn() }
}));
vi.mock('@/store', () => ({ useSettingsStore: vi.fn() }));
vi.mock('@/store/modules/localMusic', () => ({
  useLocalMusicStore: () => ({ getFilePaths: mocks.getPaths })
}));
vi.mock('@/store/modules/playlist', () => ({ usePlaylistStore: () => ({ playList: [] }) }));
vi.mock('@/store/modules/playHistory', () => ({
  usePlayHistoryStore: () => ({ addMusic: mocks.addMusic })
}));
vi.mock('@/utils', () => ({ isElectron: false, getImgUrl: (url: string) => url }));
vi.mock('@/utils/linearColor', () => ({
  getImageLinearBackground: async () => ({ backgroundColor: '', primaryColor: '' })
}));

const track = (id: string | number, playMusicUrl?: string) =>
  ({
    id,
    name: 'Same title',
    ar: [{ id: 0, name: 'Artist' }],
    source: 'netease',
    count: 5,
    playMusicUrl
  }) as SongResult;

describe('restoreLocalPlayback', () => {
  it('repairs old URLs by library ID before playback and retains them after serialization', async () => {
    const remote = 'https://example.com/other.mp3';
    const core = { playMusic: track('abc', remote), playMusicUrl: remote };
    const queue = {
      playList: [track('123'), track('abc')],
      originalPlayList: [track('abc'), track('123')]
    };
    const history = { musicHistory: [minifyHistoryEntry(track('abc'))] };
    const paths = new Map([
      ['abc', 'D:\\Music\\first #1.flac'],
      ['123', 'D:\\Music\\second.flac']
    ]);
    const lookup = vi.fn(async () => paths);

    await restoreLocalPlayback(core, queue, history, lookup, () => 0);
    expect(lookup).toHaveBeenCalledWith(['abc', '123']);
    const first = 'local:///D%3A/Music/first%20%231.flac';
    const second = 'local:///D%3A/Music/second.flac';
    expect(core.playMusicUrl).toBe(first);
    expect(core.playMusic.playMusicUrl).toBe(first);
    expect(minifySongList(queue.playList).map((s) => s.playMusicUrl)).toEqual([second, first]);
    expect(queue.originalPlayList.map((s) => s.playMusicUrl)).toEqual([first, second]);
    expect(history.musicHistory[0]).toMatchObject({ count: 5, playMusicUrl: first });

    await restoreLocalPlayback(core, queue, history, lookup, () => 0);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('leaves online songs, cached audio and unmatched IDs alone', async () => {
    const online = track('123');
    online.ar[0].id = 42;
    const core = { playMusic: online, playMusicUrl: '' };
    const queue = {
      playList: [track(123), track('123', 'local:///cache.mp3'), track('abc')],
      originalPlayList: []
    };
    const lookup = vi.fn(async () => new Map([['123', '/wrong.flac']]));
    await restoreLocalPlayback(core, queue, { musicHistory: [] }, lookup, () => 0);
    expect(lookup).toHaveBeenCalledWith(['abc']);
    expect(core.playMusicUrl).toBe('');
    expect(queue.playList.map((s) => s.playMusicUrl)).toEqual([
      undefined,
      'local:///cache.mp3',
      undefined
    ]);
  });

  it('keeps untouched queue and history references when only the current song is repaired', async () => {
    const core = { playMusic: track('abc'), playMusicUrl: '' };
    const queue = { playList: [track(1)], originalPlayList: [track(2)] };
    const history = { musicHistory: [minifyHistoryEntry(track(3))] };
    const playList = queue.playList;
    const originalPlayList = queue.originalPlayList;
    const musicHistory = history.musicHistory;

    await restoreLocalPlayback(
      core,
      queue,
      history,
      async () => new Map([['abc', '/Music/song.flac']]),
      () => 0
    );

    expect(core.playMusicUrl).toBe('local:////Music/song.flac');
    expect(queue.playList).toBe(playList);
    expect(queue.originalPlayList).toBe(originalPlayList);
    expect(history.musicHistory).toBe(musicHistory);
  });

  it('does not replace the current audio URL if playback already started before migration', async () => {
    const remote = 'https://example.com/playing.mp3';
    const song = track('abc', remote);
    const core = { playMusic: song, playMusicUrl: remote };
    const queue = { playList: [track('abc')], originalPlayList: [] };

    await restoreLocalPlayback(
      core,
      queue,
      { musicHistory: [] },
      async () => new Map([['abc', '/Music/song.flac']]),
      () => 1
    );

    expect(core.playMusic).toBe(song);
    expect(core.playMusicUrl).toBe(remote);
    expect(queue.playList[0].playMusicUrl).toBe('local:////Music/song.flac');
  });

  it('leaves state intact when the library lookup fails', async () => {
    const core = { playMusic: track('abc'), playMusicUrl: '' };
    const queue = { playList: [track('abc')], originalPlayList: [] };
    const song = core.playMusic;
    const playList = queue.playList;

    await restoreLocalPlayback(
      core,
      queue,
      { musicHistory: [] },
      async () => {
        throw new Error('Database unavailable');
      },
      () => 0
    );

    expect(core.playMusic).toBe(song);
    expect(core.playMusicUrl).toBe('');
    expect(queue.playList).toBe(playList);
  });

  it('does not restore lists cleared while the library lookup is pending', async () => {
    const lookup = Promise.withResolvers<Map<string, string>>();
    const core = { playMusic: track('abc'), playMusicUrl: '' };
    const queue = { playList: [track('abc')], originalPlayList: [track('abc')] };
    const history = { musicHistory: [minifyHistoryEntry(track('abc'))] };
    let generation = 0;
    const restoring = restoreLocalPlayback(
      core,
      queue,
      history,
      () => lookup.promise,
      () => generation
    );
    generation++;
    core.playMusic = {} as SongResult;
    queue.playList = [];
    queue.originalPlayList = [];
    history.musicHistory = [];
    lookup.resolve(new Map([['abc', '/Music/song.flac']]));
    await restoring;

    expect(core.playMusic).toEqual({});
    expect(core.playMusicUrl).toBe('');
    expect(queue.playList).toEqual([]);
    expect(queue.originalPlayList).toEqual([]);
    expect(history.musicHistory).toEqual([]);
  });
});

// 使用真实 Pinia、playTrack 和 getSongDetail，仅隔离音频设备与曲库 I/O。
describe('playback during legacy local restoration', () => {
  let core: { playMusic: SongResult; playMusicUrl: string };
  let controller: typeof PlaybackController;
  let requests: typeof playbackRequestManager;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal('localStorage', { getItem: () => null });
    vi.stubGlobal('document', { title: '' });
    vi.stubGlobal('window', { dispatchEvent: vi.fn(), addEventListener: vi.fn() });
    mocks.audio.play.mockResolvedValue(undefined);
    mocks.getPaths.mockReset();
    setActivePinia(createPinia());
    // resetModules 后重新加载，确保控制器与真实 store 使用同一个请求管理单例。
    const { usePlayerCoreStore } = await import('@/store/modules/playerCore');
    core = usePlayerCoreStore();
    ({ playbackRequestManager: requests } = await import('@/services/playbackRequestManager'));
    controller = await import('@/services/playbackController');
  });

  afterEach(async () => {
    await vi.dynamicImportSettled();
    vi.unstubAllGlobals();
  });

  it.each(['migration first', 'playback first'])(
    'plays the library file when the lookups finish %s',
    async (order) => {
      const migration = Promise.withResolvers<Map<string, string>>();
      const playbackLookup = Promise.withResolvers<Map<string, string>>();
      const lookupStarted = Promise.withResolvers<void>();
      const paths = new Map([['abc', 'D:\\Music\\song #1.flac']]);
      mocks.getPaths.mockImplementation(() => {
        lookupStarted.resolve();
        return playbackLookup.promise;
      });
      const song = track('abc', 'https://example.com/wrong-version.mp3');
      core.playMusic = song;
      core.playMusicUrl = song.playMusicUrl!;
      const queue = { playList: [track('abc')], originalPlayList: [track('abc')] };
      const history = { musicHistory: [minifyHistoryEntry(track('abc'))] };
      const restoring = restoreLocalPlayback(
        core,
        queue,
        history,
        () => migration.promise,
        () => requests.getGeneration()
      );
      const playback = controller.playTrack({ ...song });
      await lookupStarted.promise;

      if (order === 'migration first') {
        migration.resolve(paths);
        await restoring;
        expect(core.playMusicUrl).toBe('');
        expect(mocks.audio.play).not.toHaveBeenCalled();
        playbackLookup.resolve(paths);
        expect(await playback).toBe(true);
      } else {
        playbackLookup.resolve(paths);
        expect(await playback).toBe(true);
        const playingSong = core.playMusic;
        migration.resolve(paths);
        await restoring;
        expect(core.playMusic).toBe(playingSong);
      }

      const url = 'local:///D%3A/Music/song%20%231.flac';
      expect(mocks.audio.play.mock.calls.map(([audioUrl]) => audioUrl)).toEqual([url]);
      expect(core.playMusicUrl).toBe(url);
      expect(core.playMusic.playMusicUrl).toBe(url);
      expect(queue.playList[0].playMusicUrl).toBe(url);
      expect(history.musicHistory[0]).toMatchObject({ count: 5, playMusicUrl: url });
      expect(mocks.resolveSong).not.toHaveBeenCalled();
    }
  );

  it('keeps the newly selected song when the old local lookup finishes later', async () => {
    const migration = Promise.withResolvers<Map<string, string>>();
    const playbackLookup = Promise.withResolvers<Map<string, string>>();
    const lookupStarted = Promise.withResolvers<void>();
    mocks.getPaths.mockImplementation(() => {
      lookupStarted.resolve();
      return playbackLookup.promise;
    });
    const song = track('abc', 'https://example.com/old.mp3');
    core.playMusic = song;
    const queue = { playList: [track('abc')], originalPlayList: [] };
    const restoring = restoreLocalPlayback(
      core,
      queue,
      { musicHistory: [] },
      () => migration.promise,
      () => requests.getGeneration()
    );
    const oldPlayback = controller.playTrack({ ...song });
    await lookupStarted.promise;
    const selected = track(77, 'https://example.com/selected.mp3');
    expect(await controller.playTrack(selected)).toBe(true);
    const paths = new Map([['abc', '/Music/old.flac']]);
    migration.resolve(paths);
    await restoring;
    playbackLookup.resolve(paths);
    expect(await oldPlayback).toBe(false);

    expect(core.playMusic.id).toBe(77);
    expect(core.playMusicUrl).toBe(selected.playMusicUrl);
    expect(mocks.audio.play.mock.calls.map(([url]) => url)).toEqual([selected.playMusicUrl]);
    expect(queue.playList[0].playMusicUrl).toBe('local:////Music/old.flac');
    expect(mocks.resolveSong).not.toHaveBeenCalled();
  });
});
