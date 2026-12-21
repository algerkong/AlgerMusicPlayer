// v5.1.0 的队列精简会移除本地 URL，播放失败后历史和当前歌曲还可能带有网络地址。
import type { SongResult } from '@/types/music';
import type { MusicHistoryItem } from '@/utils/persistedSong';

import { filePathToLocalUrl } from '../../shared/localUrl';

type Track = Pick<SongResult, 'id' | 'source' | 'ar' | 'playMusicUrl' | 'isPodcast'>;

// toSongResult 使用文件路径的十六进制哈希和占位歌手。仍须由曲库主键确认，
// 不能按标题匹配，也不能把普通数字 ID 或已有本地缓存地址改写成曲库路径。
export function needsLocalPlaybackPath(song: Track): song is Track & { id: string } {
  return (
    typeof song.id === 'string' &&
    /^[a-f0-9]{1,8}$/.test(song.id) &&
    song.source === 'netease' &&
    !song.isPodcast &&
    song.ar?.[0]?.id === 0 &&
    !song.playMusicUrl?.startsWith('local://')
  );
}

export function restoreLocalPlaybackTrack<T extends Track>(
  song: T,
  paths: ReadonlyMap<string, string>
): T {
  const path = needsLocalPlaybackPath(song) && paths.get(song.id);
  return path ? { ...song, playMusicUrl: filePathToLocalUrl(path) } : song;
}

function restoreTracks<T extends Track>(tracks: T[], paths: ReadonlyMap<string, string>): T[] {
  let restored = tracks;
  for (let index = 0; index < tracks.length; index++) {
    const song = restoreLocalPlaybackTrack(tracks[index], paths);
    if (song === tracks[index]) continue;
    if (restored === tracks) restored = tracks.slice();
    restored[index] = song;
  }
  return restored;
}

export async function restoreLocalPlayback(
  core: { playMusic: SongResult; playMusicUrl: string },
  queue: { playList: SongResult[]; originalPlayList: SongResult[] },
  history: { musicHistory: MusicHistoryItem[] },
  getPaths: (ids: string[]) => Promise<Map<string, string>>,
  getGeneration: () => number
): Promise<void> {
  const tracks: Track[] = [
    core.playMusic,
    ...queue.playList,
    ...queue.originalPlayList,
    ...history.musicHistory
  ];
  const ids = new Set<string>();
  for (const song of tracks) {
    if (needsLocalPlaybackPath(song)) ids.add(song.id);
  }
  if (!ids.size) return;

  const generation = getGeneration();
  let paths: Map<string, string>;
  try {
    paths = await getPaths([...ids]);
  } catch (error) {
    console.warn('恢复本地歌曲路径失败:', error);
    return;
  }
  if (!paths.size) return;

  // 当前音源由播放请求持有；启动迁移不能改写已经开始的播放或暂停请求。
  if (generation === 0 && generation === getGeneration()) {
    const current = restoreLocalPlaybackTrack(core.playMusic, paths);
    if (current !== core.playMusic) {
      core.playMusic = current;
      core.playMusicUrl = current.playMusicUrl!;
    }
  }
  // 查询期间可能更换列表；无实际变化时保留引用，避免取消在途预加载。
  queue.playList = restoreTracks(queue.playList, paths);
  queue.originalPlayList = restoreTracks(queue.originalPlayList, paths);
  history.musicHistory = restoreTracks(history.musicHistory, paths);
}
