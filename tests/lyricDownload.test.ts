import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useDownload } from '@/hooks/useDownload';
import type { SongResult } from '@/types/music';

import { parseLyrics } from '../src/shared/yrcParser';

const mocks = vi.hoisted(() => {
  const invoke = vi.fn();
  vi.stubGlobal('window', { electron: { ipcRenderer: { invoke, sendSync: () => '{songName}' } } });
  return {
    invoke,
    getMusicLrc: vi.fn(),
    message: { success: vi.fn(), warning: vi.fn(), error: vi.fn() }
  };
});
vi.mock('naive-ui', () => ({ useMessage: () => mocks.message }));
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/api/music', () => ({ getMusicLrc: mocks.getMusicLrc }));
vi.mock('@/store/modules/download', () => ({ useDownloadStore: () => ({}) }));
vi.mock('@/store/modules/player', () => ({ getSongUrl: vi.fn() }));
vi.mock('@/utils', () => ({ isElectron: true }));

const song = { id: 90001, name: 'Song', ar: [], al: { name: 'Album' } } as unknown as SongResult;

beforeEach(() => {
  mocks.invoke.mockResolvedValue({ success: true });
});

describe('downloaded lyric time/text correspondence', () => {
  it('normalizes expanded timestamps and offsets before matching translations', async () => {
    mocks.getMusicLrc.mockResolvedValueOnce({
      data: {
        lrc: { lyric: '[offset:500]\n[00:03][00:01.5]Again' },
        tlyric: { lyric: '[00:01.000]再来一\n[00:02.5]再来二' }
      }
    });
    await useDownload().downloadLyric(song);
    expect(mocks.invoke).toHaveBeenCalledWith('save-lyric-file', {
      filename: 'Song',
      lrcContent: '[00:01.000]Again\n[00:01.000]再来一\n[00:02.500]Again\n[00:02.500]再来二'
    });
  });

  it('retains silent-interval boundaries when translated LRC is exported and parsed again', async () => {
    mocks.getMusicLrc.mockResolvedValueOnce({
      data: {
        lrc: { lyric: '[00:01]A\n[00:03]\n[00:05]B' },
        tlyric: { lyric: '[00:01]译A\n[00:05]译B' }
      }
    });
    await useDownload().downloadLyric(song);
    const content = mocks.invoke.mock.calls[0][1].lrcContent;
    const result = parseLyrics(content);
    if (!result.success) throw result.error;
    expect(
      result.data.lyrics.map((line) => [line.fullText, line.startTime, line.duration])
    ).toEqual([
      ['A', 1000, 2000],
      ['译A', 1000, 2000],
      ['B', 5000, 0],
      ['译B', 5000, 0]
    ]);
    expect(content).toContain('[00:03.000]\n');
  });
});
