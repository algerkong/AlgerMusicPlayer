import { describe, expect, it, vi } from 'vitest';

import type { SongResult } from '@/types/music';
import { restoreLocalPlayback } from '@/utils/localPlayback';
import { minifyHistoryEntry, minifySongList } from '@/utils/persistedSong';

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

    await restoreLocalPlayback(core, queue, history, lookup);
    expect(lookup).toHaveBeenCalledWith(['abc', '123']);
    const first = 'local:///D%3A/Music/first%20%231.flac';
    const second = 'local:///D%3A/Music/second.flac';
    expect(core.playMusicUrl).toBe(first);
    expect(core.playMusic.playMusicUrl).toBe(first);
    expect(minifySongList(queue.playList).map((s) => s.playMusicUrl)).toEqual([second, first]);
    expect(queue.originalPlayList.map((s) => s.playMusicUrl)).toEqual([first, second]);
    expect(history.musicHistory[0]).toMatchObject({ count: 5, playMusicUrl: first });

    await restoreLocalPlayback(core, queue, history, lookup);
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
    await restoreLocalPlayback(core, queue, { musicHistory: [] }, lookup);
    expect(lookup).toHaveBeenCalledWith(['abc']);
    expect(core.playMusicUrl).toBe('');
    expect(queue.playList.map((s) => s.playMusicUrl)).toEqual([
      undefined,
      'local:///cache.mp3',
      undefined
    ]);
  });
});
