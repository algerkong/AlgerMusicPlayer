// v5.1.0 的队列精简会移除本地 URL，播放失败后历史和当前歌曲还可能带有网络地址。
import type { SongResult } from '@/types/music';
import type { MusicHistoryItem } from '@/utils/persistedSong';

import { filePathToLocalUrl } from '../../shared/localUrl';

type Track = Pick<SongResult, 'id' | 'source' | 'ar' | 'playMusicUrl' | 'isPodcast'>;

// toSongResult 使用文件路径的十六进制哈希和占位歌手。仍须由曲库主键确认，
// 不能按标题匹配，也不能把普通数字 ID 或已有本地缓存地址改写成曲库路径。
function needsPath(song: Track): song is Track & { id: string } {
  return (
    typeof song.id === 'string' &&
    /^[a-f0-9]{1,8}$/.test(song.id) &&
    song.source === 'netease' &&
    !song.isPodcast &&
    song.ar?.[0]?.id === 0 &&
    !song.playMusicUrl?.startsWith('local://')
  );
}

export async function restoreLocalPlayback(
  core: { playMusic: SongResult; playMusicUrl: string },
  queue: { playList: SongResult[]; originalPlayList: SongResult[] },
  history: { musicHistory: MusicHistoryItem[] },
  getPaths: (ids: string[]) => Promise<Map<string, string>>
) {
  const tracks: Track[] = [
    core.playMusic,
    ...queue.playList,
    ...queue.originalPlayList,
    ...history.musicHistory
  ];
  const ids = new Set(tracks.filter(needsPath).map((song) => song.id));
  if (!ids.size) return;

  let paths: Map<string, string>;
  try {
    paths = await getPaths([...ids]);
  } catch (error) {
    console.warn('恢复本地歌曲路径失败:', error);
    return;
  }
  if (!paths.size) return;

  // 查询期间可能切歌或更换列表，只处理当前状态。播放列表使用 shallowRef。
  function restore<T extends Track>(song: T): T {
    const path = needsPath(song) && paths.get(song.id);
    return path ? { ...song, playMusicUrl: filePathToLocalUrl(path) } : song;
  }

  const current = restore(core.playMusic);
  if (current !== core.playMusic) {
    core.playMusic = current;
    core.playMusicUrl = current.playMusicUrl!;
  }
  queue.playList = queue.playList.map(restore);
  queue.originalPlayList = queue.originalPlayList.map(restore);
  history.musicHistory = history.musicHistory.map(restore);
}
