/**
 * 跨平台歌曲匹配：把一首歌（歌名 / 歌手 / 专辑 / 时长）对到另一个平台的搜索结果上。
 * 原则是宁可匹配失败，也不返回另一首歌。
 */
import type { SongResult } from '@/types/music';

const PUNCTUATION = /[\s\-—_·・'"‘’“”!！?？.,，。&＆+]/g;

/**
 * 归一化文本用于匹配：去掉括号备注（Live/翻唱/伴奏等）、空白与常见标点，转小写
 */
export const normalizeSongText = (text: string): string => {
  const lower = text.toLowerCase();
  // 整个歌名都在括号里时退化为仅去标点，避免归一化成空串
  return (
    lower.replace(/[（(【[].*?[)）】\]]/g, '').replace(PUNCTUATION, '') ||
    lower.replace(PUNCTUATION, '')
  );
};

/** 歌名后面用连字符接的附注不算歌名：「海阔天空-《九五2班》网络电影插曲」 */
const TITLE_NOTE = /[-—–].*$/;

const BRACKETS = /[（(【[\])）】]/g;

/**
 * 歌手名的两种写法：去掉括号备注的，和带上括号里别名的。
 * 网易云的「冯沁苑(买辣椒也用券)」在酷我只叫「买辣椒也用券」。
 */
const getArtistForms = (name: string): string[] => {
  const plain = normalizeSongText(name);
  const withAlias = name.toLowerCase().replace(BRACKETS, '').replace(PUNCTUATION, '');
  return (plain === withAlias ? [plain] : [plain, withAlias]).filter(Boolean);
};

/** 版本标记：歌名相同但标记数量不同，说明是另一个版本（现场、伴奏、翻唱…） */
const VARIANT_MARK =
  /伴奏|纯音乐|翻唱|翻自|cover|live|现场|演唱会|remix|\bdj\b|ktv|instrumental|karaoke|demo|铃声|片段|钢琴|童声|亲子|加速|降调/gi;

/**
 * 同一个录音在不同平台、不同码率下的时长差在 1~2 秒内；
 * 差得更多的是另一个版本、试听片段或另一首歌。
 */
const DURATION_TOLERANCE_SECONDS = 3;

/** 歌曲信息（接口返回）里的时长，单位秒；没有时为 0 */
export const getSongDurationSeconds = (song: Pick<SongResult, 'dt' | 'duration'>): number =>
  (song.dt || song.duration || 0) / 1000;

/** 实际时长与歌曲信息里的时长是否对得上（秒）。读不出时长（NaN / Infinity）算对不上 */
export const isSongDurationMatched = (actualSeconds: number, expectedSeconds: number): boolean =>
  Number.isFinite(actualSeconds) &&
  Math.abs(actualSeconds - expectedSeconds) <= DURATION_TOLERANCE_SECONDS;

/** MusicFree 条目的 duration 约定为秒，个别插件给的是毫秒；缺失或非数字时为 0 */
const getCandidateDurationSeconds = (value: unknown): number => {
  if (typeof value !== 'number' || !(value > 0)) return 0;
  return value > 14_400 ? value / 1000 : value;
};

const SAME_ID_SCORE = 8;
const SAME_DURATION_SCORE = 4;
const SAME_ALBUM_SCORE = 2;

export type SongMatchTarget = {
  id: string;
  title: string;
  artists: string[];
  album: string;
  /** 秒；未知时为 0 */
  duration: number;
};

/**
 * 从 MusicFree 插件的搜索结果（title / artist / album / duration）里找出与目标同一首歌的条目，
 * 最可能的排在前面。
 *
 * 歌名必须相同（候选歌名后的连字符附注不计）、版本标记必须一致、
 * 目标有歌手时候选歌手必须对得上、条目自带时长时必须与目标时长对得上。
 * 这里放过的同名不同版本，由解析出地址后的实际时长校验兜底。
 * 排序：ID 相同 > 时长对得上 > 专辑相同，其余按搜索结果原有顺序。
 */
export const rankMusicFreeMatches = <T extends Record<string, unknown>>(
  candidates: T[],
  target: SongMatchTarget
): T[] => {
  const title = normalizeSongText(target.title);
  if (!title) return [];

  const artists = target.artists.flatMap(getArtistForms);
  const album = normalizeSongText(target.album);
  const variantMarks = target.title.match(VARIANT_MARK)?.length ?? 0;

  const ranked: Array<{ item: T; score: number }> = [];

  for (const item of candidates) {
    if (!item || item.id === undefined || item.id === null || item.id === '') continue;

    const candidateTitle = typeof item.title === 'string' ? item.title : '';
    if (
      normalizeSongText(candidateTitle) !== title &&
      normalizeSongText(candidateTitle.replace(TITLE_NOTE, '')) !== title
    ) {
      continue;
    }
    // 插件与目标同属一个平台时 ID 直接相等，不必再比歌手
    if (String(item.id) === target.id) {
      ranked.push({ item, score: SAME_ID_SCORE });
      continue;
    }
    if ((candidateTitle.match(VARIANT_MARK)?.length ?? 0) !== variantMarks) continue;

    if (artists.length > 0) {
      const candidateArtists = getArtistForms(typeof item.artist === 'string' ? item.artist : '');
      if (
        !candidateArtists.some((candidate) =>
          artists.some((name) => candidate.includes(name) || name.includes(candidate))
        )
      ) {
        continue;
      }
    }

    const candidateDuration = getCandidateDurationSeconds(item.duration);
    const sameDuration = target.duration > 0 && candidateDuration > 0;
    if (sameDuration && !isSongDurationMatched(candidateDuration, target.duration)) continue;

    const sameAlbum =
      !!album && normalizeSongText(typeof item.album === 'string' ? item.album : '') === album;
    ranked.push({
      item,
      score: (sameDuration ? SAME_DURATION_SCORE : 0) + (sameAlbum ? SAME_ALBUM_SCORE : 0)
    });
  }

  return ranked.sort((a, b) => b.score - a.score).map(({ item }) => item);
};
