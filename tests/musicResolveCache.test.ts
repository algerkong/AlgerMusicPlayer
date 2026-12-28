import { expect, it, vi } from 'vitest';

import { MusicResolveCache } from '@/services/musicSource/cache';

vi.mock('@/services/musicDB', () => ({
  musicDB: { deleteData: vi.fn() }
}));

it('isolates failed sources and clears them only for the song being retried (#812)', async () => {
  MusicResolveCache.addFailedCache(1, 'migu');
  MusicResolveCache.addFailedCache(10, 'migu');
  expect(MusicResolveCache.isInFailedCache(1, 'migu')).toBe(true);
  expect(MusicResolveCache.isInFailedCache(1, 'kugou')).toBe(false);

  await MusicResolveCache.clearMusicCache(1);
  expect(MusicResolveCache.isInFailedCache(1, 'migu')).toBe(false);
  expect(MusicResolveCache.isInFailedCache(10, 'migu')).toBe(true);
});
