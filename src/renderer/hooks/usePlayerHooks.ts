import { cloneDeep } from 'lodash';
import { createDiscreteApi } from 'naive-ui';

import i18n from '@/../i18n/renderer';
import { getMusicLrc } from '@/api/music';
import { useMusicSourceRegistry } from '@/services/musicSource/registry';
import { resolveSong } from '@/services/musicSource/resolver';
import { playbackRequestManager } from '@/services/playbackRequestManager';
import { useSettingsStore } from '@/store';
import type { ILyric, ILyricText, IWordData, SongResult } from '@/types/music';
import { isElectron } from '@/utils';
import { parseLyrics as parseYrcLyrics } from '@/utils/yrcParser';

const { message } = createDiscreteApi(['message']);

/** 未配置音源提醒节流：切歌连播时不要每首都弹 */
let noSourceHintAt = 0;
const NO_SOURCE_HINT_INTERVAL = 5 * 60 * 1000;

/**
 * VIP/无版权歌曲播放失败且没有任何可用的解析音源时提醒用户。
 * 判定：启用集合里除「网易云官方」外没有任何可用 provider（没装插件、
 * 也没启用 gdmusic/pyncmd/自定义API）—— 这时官方受限歌曲必然无法播放。
 */
const warnIfNoSourceConfigured = (): void => {
  if (Date.now() - noSourceHintAt < NO_SOURCE_HINT_INTERVAL) return;
  try {
    const settingsStore = useSettingsStore();
    const { orderedProviders } = useMusicSourceRegistry();
    const enabled = settingsStore.setData?.enabledMusicSources || [];
    const hasResolvable = orderedProviders(enabled).some((p) => p.key !== 'netease');
    if (!hasResolvable) {
      noSourceHintAt = Date.now();
      message.warning(i18n.global.t('player.reparse.noSourceConfigured'), { duration: 6000 });
    }
  } catch {
    // store 未就绪等场景不打扰播放链路
  }
};

type DiskCacheResolveResult = {
  url?: string;
  cached?: boolean;
  queued?: boolean;
};

const getSongArtistText = (songData: SongResult): string => {
  if (songData?.ar?.length) {
    return songData.ar.map((artist) => artist.name).join(' / ');
  }

  if (songData?.song?.artists?.length) {
    return songData.song.artists.map((artist) => artist.name).join(' / ');
  }

  return '';
};

const resolveCachedPlaybackUrl = async (
  url: string | null | undefined,
  songData: SongResult
): Promise<string | null | undefined> => {
  if (!url || !isElectron || !/^https?:\/\//i.test(url)) {
    return url;
  }

  try {
    const result = (await window.electron.ipcRenderer.invoke('resolve-cached-music-url', {
      songId: Number(songData.id),
      source: songData.source,
      url,
      title: songData.name,
      artist: getSongArtistText(songData)
    })) as DiskCacheResolveResult;

    if (result?.url) {
      return result.url;
    }
  } catch (error) {
    console.warn('解析缓存播放地址失败，回退到在线地址:', error);
  }

  return url;
};

/**
 * 获取歌曲播放URL（独立函数）
 *
 * 重构后唯一的编排：本地直通 → resolveSong（统一注册表按用户排序逐源
 * 尝试：自定义API/网易云官方/插件/GD/unblock 同一条链）→ 磁盘播放缓存。
 * 旧的「内联降级 + MusicParser 策略工厂」双轨编排已收敛进 resolver。
 */
export const getSongUrl = async (
  id: string | number,
  songData: SongResult,
  isDownloaded: boolean = false,
  requestId?: string
) => {
  const numericId = typeof id === 'string' ? parseInt(id, 10) : id;

  const ensureRequestValid = () => {
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      console.log(`[getSongUrl] 请求已失效: ${requestId}`);
      throw new Error('Request cancelled');
    }
  };

  try {
    ensureRequestValid();

    if (songData.playMusicUrl) {
      if (isDownloaded) return songData.playMusicUrl;
      return await resolveCachedPlaybackUrl(songData.playMusicUrl, songData);
    }

    const result = await resolveSong(cloneDeep(songData), { isDownload: isDownloaded });
    ensureRequestValid();

    if (!result) {
      console.warn(`[getSongUrl] 全部音源未命中: ${songData.name}(${numericId})`);
      // 官方受限歌曲 + 没有任何可用解析源：提醒用户去配置音源
      warnIfNoSourceConfigured();
      return null;
    }

    console.log(
      `[getSongUrl] 解析成功: ${result.providerName} → ${result.media.url.slice(0, 60)}…`
    );
    if (isDownloaded) {
      return { url: result.media.url, type: result.media.format, br: result.media.br } as any;
    }
    return await resolveCachedPlaybackUrl(result.media.url, songData);
  } catch (error) {
    if ((error as Error).message === 'Request cancelled') {
      throw error;
    }
    console.error(`[getSongUrl] 解析异常: ${songData.name}(${numericId})`, error);
    return null;
  }
};

/**
 * useSongUrl hook（兼容旧代码）
 */
export const useSongUrl = () => {
  return { getSongUrl };
};

/**
 * 使用新的yrcParser解析歌词（独立函数）
 */
const parseLyrics = (lyricsString: string): { lyrics: ILyricText[]; times: number[] } => {
  if (!lyricsString || typeof lyricsString !== 'string') {
    return { lyrics: [], times: [] };
  }

  try {
    const parseResult = parseYrcLyrics(lyricsString);

    if (!parseResult.success) {
      console.error('歌词解析失败:', parseResult.error.message);
      return { lyrics: [], times: [] };
    }

    const { lyrics: parsedLyrics } = parseResult.data;
    const lyrics: ILyricText[] = [];
    const times: number[] = [];

    for (const line of parsedLyrics) {
      // 检查是否有逐字歌词
      const hasWords = line.words && line.words.length > 0;

      lyrics.push({
        text: line.fullText,
        trText: '', // 翻译文本稍后处理
        words: hasWords ? (line.words as IWordData[]) : undefined,
        hasWordByWord: hasWords,
        startTime: line.startTime,
        duration: line.duration
      });

      // 时间数组使用秒为单位（与原有逻辑保持一致）
      times.push(line.startTime / 1000);
    }

    return { lyrics, times };
  } catch (error) {
    console.error('解析歌词时发生错误:', error);
    return { lyrics: [], times: [] };
  }
};

const LYRIC_FIELDS = ['lrc', 'yrc', 'tlyric'] as const;
const lyricRequests = new Map<string, Promise<ILyric>>();
const MAX_LYRIC_CACHE_ENTRIES = 30;

/** 加载歌词，预加载与当前播放共用正在加载和已解析的结果。 */
export const loadLrc = (id: string | number, playMusicUrl?: string): Promise<ILyric> => {
  const numericId = Number(id);
  const localUrl = isElectron && playMusicUrl?.startsWith('local:///') ? playMusicUrl : undefined;
  if (!localUrl && (!Number.isSafeInteger(numericId) || numericId <= 0)) {
    return Promise.resolve({ lrcTimeArray: [], lrcArray: [], hasWordByWord: false });
  }
  const key = localUrl ? `local:${id}:${localUrl}` : `netease:${numericId}`;
  const cached = lyricRequests.get(key);
  if (cached) return cached;

  const request = fetchLrc(numericId, localUrl).catch((error) => {
    if (lyricRequests.get(key) === request) lyricRequests.delete(key);
    console.error('Error loading lyrics:', error);
    return { lrcTimeArray: [], lrcArray: [], hasWordByWord: false };
  });
  lyricRequests.set(key, request);
  if (lyricRequests.size > MAX_LYRIC_CACHE_ENTRIES) {
    lyricRequests.delete(lyricRequests.keys().next().value!);
  }
  return request;
};

async function fetchLrc(numericId: number, localUrl?: string): Promise<ILyric> {
  let lyricData: unknown;
  if (localUrl) {
    let filePath = decodeURIComponent(localUrl.replace('local:///', ''));
    if (/^\/[a-zA-Z]:\//.test(filePath)) filePath = filePath.slice(1);
    let embeddedLyrics: string | null = null;
    try {
      embeddedLyrics = await window.api.getEmbeddedLyrics(filePath);
    } catch (error) {
      console.warn('读取内嵌歌词失败:', error);
    }
    if (!embeddedLyrics) {
      return Number.isSafeInteger(numericId) && numericId > 0
        ? loadLrc(numericId)
        : { lrcTimeArray: [], lrcArray: [], hasWordByWord: false };
    }
    lyricData = { lrc: { lyric: embeddedLyrics } };
  }

  if (isElectron && !lyricData) {
    try {
      lyricData = await window.electron.ipcRenderer.invoke('get-cached-lyric', numericId);
    } catch (error) {
      console.warn('读取磁盘歌词缓存失败:', error);
    }
  }

  if (!lyricData) {
    const { data } = await getMusicLrc(numericId);
    lyricData = data;

    if (isElectron && lyricData) {
      void window.electron.ipcRenderer
        .invoke('cache-lyric', numericId, lyricData)
        .catch((error) => console.warn('写入磁盘歌词缓存失败:', error));
    }
  }

  const data = { lrc: '', yrc: '', tlyric: '' };
  if (lyricData && typeof lyricData === 'object') {
    for (const key of LYRIC_FIELDS) {
      const section: unknown = Reflect.get(lyricData, key);
      if (
        section &&
        typeof section === 'object' &&
        'lyric' in section &&
        typeof section.lyric === 'string'
      ) {
        data[key] = section.lyric;
      }
    }
  }
  const { lyrics, times } = parseLyrics(data.yrc || data.lrc);

  let hasWordByWord = false;
  for (const lyric of lyrics) {
    if (lyric.hasWordByWord) {
      hasWordByWord = true;
      break;
    }
  }

  if (data.tlyric) {
    const { lyrics: tLyrics } = parseLyrics(data.tlyric);
    if (tLyrics.length === lyrics.length) {
      lyrics.forEach((item, index) => {
        item.trText = item.text && tLyrics[index] ? tLyrics[index].text : '';
      });
    } else {
      const tLyricMap = new Map<number, string>();
      tLyrics.forEach((lyric) => {
        if (lyric.text && lyric.startTime !== undefined) {
          tLyricMap.set(lyric.startTime / 1000, lyric.text);
        }
      });
      lyrics.forEach((item, index) => {
        if (!item.text) {
          item.trText = '';
          return;
        }
        const currentTime = times[index];
        let closestTime = -1;
        let minDiff = 2.0;
        for (const [tTime] of tLyricMap.entries()) {
          const diff = Math.abs(tTime - currentTime);
          if (diff < minDiff) {
            minDiff = diff;
            closestTime = tTime;
          }
        }
        item.trText = closestTime !== -1 ? tLyricMap.get(closestTime) || '' : '';
      });
    }
  } else {
    lyrics.forEach((item) => {
      item.trText = '';
    });
  }
  return { lrcTimeArray: times, lrcArray: lyrics, hasWordByWord };
}

/**
 * useLyrics hook（兼容旧代码）
 */
export const useLyrics = () => {
  return { loadLrc, parseLyrics };
};

/**
 * 获取歌曲详情（优化版 - 只获取URL，背景色在播放后异步获取）
 */
export const useSongDetail = () => {
  const getSongDetail = async (playMusic: SongResult, requestId?: string) => {
    // 验证请求
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      console.log(`[getSongDetail] 请求已失效: ${requestId}`);
      throw new Error('Request cancelled');
    }

    if (playMusic.expiredAt && playMusic.expiredAt < Date.now()) {
      // 本地音乐（local:// 协议）不会过期，跳过清除
      if (!playMusic.playMusicUrl?.startsWith('local://')) {
        console.info(`歌曲已过期，重新获取: ${playMusic.name}`);
        playMusic.playMusicUrl = undefined;
      }
    }

    try {
      const playMusicUrl =
        playMusic.playMusicUrl || (await getSongUrl(playMusic.id, playMusic, false, requestId));

      // 验证请求
      if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
        console.log(`[getSongDetail] URL获取后请求已失效: ${requestId}`);
        throw new Error('Request cancelled');
      }

      playMusic.createdAt = Date.now();
      // 半小时后过期
      playMusic.expiredAt = playMusic.createdAt + 1800000;

      playMusic.playLoading = false;
      // 返回歌曲信息，背景色和歌词将在播放后异步加载
      return { ...playMusic, playMusicUrl } as SongResult;
    } catch (error) {
      if ((error as Error).message === 'Request cancelled') {
        throw error;
      }
      console.error('获取音频URL失败:', error);
      playMusic.playLoading = false;
      throw error;
    }
  };

  return { getSongDetail };
};
