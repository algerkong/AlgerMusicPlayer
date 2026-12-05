import type { SongResult } from '@/types/music';

/**
 * 从 localStorage 获取项目，带类型安全和错误处理
 */
export function getLocalStorageItem<T>(key: string, defaultValue: T): T {
  try {
    const item = localStorage.getItem(key);
    return item ? JSON.parse(item) : defaultValue;
  } catch {
    return defaultValue;
  }
}

/**
 * 设置 localStorage 项目，自动序列化
 */
export function setLocalStorageItem<T>(key: string, value: T): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    console.error(`Failed to save to localStorage: ${key}`, error);
  }
}

export function readPlaybackProgress(songId: SongResult['id']): number {
  const saved = getLocalStorageItem<{ songId?: SongResult['id']; progress?: number }>(
    'playProgress',
    {}
  );
  return saved?.songId === songId && Number.isFinite(saved.progress) && saved.progress! >= 0
    ? saved.progress!
    : 0;
}

export function savePlaybackProgress(songId: SongResult['id'], progress: number): void {
  if (!songId || !Number.isFinite(progress) || progress < 0) return;
  setLocalStorageItem('playProgress', { songId, progress });
}

/**
 * 比较B站视频ID的辅助函数
 */
export const isBilibiliIdMatch = (id1: string | number, id2: string | number): boolean => {
  const str1 = String(id1);
  const str2 = String(id2);

  // 如果两个ID都不包含--分隔符，直接比较
  if (!str1.includes('--') && !str2.includes('--')) {
    return str1 === str2;
  }

  // 处理B站视频ID
  if (str1.includes('--') || str2.includes('--')) {
    // 尝试从ID中提取bvid和cid
    const extractBvIdAndCid = (str: string) => {
      if (!str.includes('--')) return { bvid: '', cid: '' };
      const parts = str.split('--');
      if (parts.length >= 3) {
        // bvid--pid--cid格式
        return { bvid: parts[0], cid: parts[2] };
      } else if (parts.length === 2) {
        // 旧格式或其他格式
        return { bvid: '', cid: parts[1] };
      }
      return { bvid: '', cid: '' };
    };

    const { bvid: bvid1, cid: cid1 } = extractBvIdAndCid(str1);
    const { bvid: bvid2, cid: cid2 } = extractBvIdAndCid(str2);

    // 如果两个ID都有bvid，比较bvid和cid
    if (bvid1 && bvid2) {
      return bvid1 === bvid2 && cid1 === cid2;
    }

    // 其他情况，只比较cid部分
    if (cid1 && cid2) {
      return cid1 === cid2;
    }
  }

  // 默认情况，直接比较完整ID
  return str1 === str2;
};

/**
 * Fisher-Yates 洗牌算法
 * @param list 歌曲列表
 * @param currentSong 当前歌曲（会被放在第一位）
 */
export const performShuffle = (list: SongResult[], currentSong?: SongResult): SongResult[] => {
  if (list.length <= 1) return [...list];

  const result: SongResult[] = [];
  const remainingSongs = [...list];

  // 如果指定了当前歌曲，先把它放在第一位
  if (currentSong && currentSong.id) {
    const currentSongIndex = remainingSongs.findIndex((song) => song.id === currentSong.id);
    if (currentSongIndex !== -1) {
      // 把当前歌曲放在第一位
      result.push(remainingSongs.splice(currentSongIndex, 1)[0]);
    }
  }

  // 对剩余歌曲进行洗牌
  if (remainingSongs.length > 0) {
    // Fisher-Yates 洗牌算法
    for (let i = remainingSongs.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [remainingSongs[i], remainingSongs[j]] = [remainingSongs[j], remainingSongs[i]];
    }

    // 把洗牌后的歌曲添加到结果中
    result.push(...remainingSongs);
  }

  return result;
};

const preloadedCovers = new Map<string, { image: HTMLImageElement; promise: Promise<void> }>();
const MAX_PRELOADED_COVERS = 8;

/** 预热与全屏播放器一致的封面，并保留解码后的图片。 */
export const preloadCoverImage = (
  picUrl: string,
  getImgUrl: (url: string, size: string) => string
): Promise<void> => {
  if (!picUrl) return Promise.resolve();
  const imageUrl = getImgUrl(picUrl, '500y500');
  const cached = preloadedCovers.get(imageUrl);
  if (cached) return cached.promise;

  const image = new Image();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const cleanup = (): void => {
    image.onload = null;
    image.onerror = null;
  };
  const fail = (error: unknown): void => {
    cleanup();
    if (preloadedCovers.get(imageUrl)?.promise === promise) preloadedCovers.delete(imageUrl);
    reject(error);
  };
  image.onload = () => {
    void image.decode().then(() => {
      cleanup();
      resolve();
    }, fail);
  };
  image.onerror = () => fail(new Error(`封面加载失败: ${imageUrl}`));
  preloadedCovers.set(imageUrl, { image, promise });
  if (preloadedCovers.size > MAX_PRELOADED_COVERS) {
    preloadedCovers.delete(preloadedCovers.keys().next().value!);
  }
  image.src = imageUrl;
  return promise;
};
