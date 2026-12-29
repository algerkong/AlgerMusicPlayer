// 歌词解析与译文对齐，主进程（下载）与渲染进程（播放）共用
import { formatTime, parseLyrics } from './yrcParser';

// 逐字歌词单词数据
export interface IWordData {
  text: string;
  startTime: number;
  duration: number;
  space?: boolean;
}

export interface ILyricText {
  text: string;
  trText: string;
  words?: IWordData[];
  hasWordByWord?: boolean;
  startTime?: number;
  duration?: number;
}

export interface ILyric {
  lrcTimeArray: number[];
  lrcArray: ILyricText[];
  // 新增字段标识是否包含逐字歌词
  hasWordByWord?: boolean;
}

type PlayerLyrics = ILyric & { hasWordByWord: boolean };

/** Parser/word times remain milliseconds; only the player's parallel time axis uses seconds. */
export const parsePlayerLyrics = (text: string): PlayerLyrics => {
  const result = parseLyrics(text);
  if (!result.success) {
    console.error('歌词解析失败:', result.error.message);
    return { lrcArray: [], lrcTimeArray: [], hasWordByWord: false };
  }
  const lrcArray: ILyricText[] = [];
  const lrcTimeArray: number[] = [];
  let hasWordByWord = false;
  for (const line of result.data.lyrics) {
    const hasWords = line.words.length > 0;
    hasWordByWord ||= hasWords;
    lrcArray.push({
      text: line.fullText,
      trText: '',
      words: hasWords ? (line.words as IWordData[]) : undefined,
      hasWordByWord: hasWords,
      startTime: line.startTime,
      duration: line.duration
    });
    lrcTimeArray.push(line.startTime < 0 ? -1 : line.startTime / 1000);
  }
  return { lrcArray, lrcTimeArray, hasWordByWord };
};

/** Keep simultaneous rows in source order, and do not highlight lyrics before/after their interval. */
export const findCurrentLyricIndex = (
  times: readonly number[],
  time: number,
  lines?: readonly ILyricText[]
): number => {
  if (!times.length || times[times.length - 1] < 0) return 0;
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (times[middle] <= time) low = middle + 1;
    else high = middle;
  }
  if (!low) return -1;
  const groupEnd = low;
  const start = times[low - 1];
  high = low;
  low = 0;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (times[middle] < start) low = middle + 1;
    else high = middle;
  }
  for (let index = low; index < groupEnd; index++) {
    const duration = lines?.[index]?.duration;
    if (!duration || time < start + duration / 1000) return index;
  }
  return -1;
};

const TRANSLATION_TOLERANCE_MS = 300;
const normalizeText = (text: string): string => text.replace(/\s+/g, '');

/** Independent translation streams need time alignment, never an equal-count positional shortcut. */
export const alignLyricTranslations = (
  original: ILyricText[],
  translated: readonly ILyricText[],
  timingReference?: readonly ILyricText[]
): void => {
  if (!original.length || !translated.length) return;
  if (
    original.every((line) => line.startTime === -1) &&
    translated.every((line) => line.startTime === -1)
  ) {
    if (original.length === translated.length) {
      original.forEach((line, index) => {
        line.trText = translated[index].text;
      });
    }
    return;
  }

  // NetEase's ordinary LRC is a text bridge when YRC and translation clocks differ.
  const reference = timingReference?.length
    ? new Map<string, { lines: ILyricText[]; next: number }>()
    : undefined;
  for (const line of timingReference || []) {
    if (line.startTime === undefined || line.startTime < 0) continue;
    const key = normalizeText(line.text);
    const entry = reference!.get(key);
    if (entry) entry.lines.push(line);
    else reference!.set(key, { lines: [line], next: 0 });
  }
  const originalTimes = original.map((line) => {
    const entry = reference?.get(normalizeText(line.text));
    const match = entry?.lines[entry.next];
    if (match) {
      entry!.next++;
      return match.startTime!;
    }
    return line.startTime ?? -1;
  });
  const translations = new Map<number, number[]>();
  translated.forEach((line, index) => {
    if (line.startTime === undefined || line.startTime < 0) return;
    const entries = translations.get(line.startTime);
    if (entries) entries.push(index);
    else translations.set(line.startTime, [index]);
  });
  const heads = new Map<number, number>();
  const used = new Uint8Array(translated.length);
  const unmatched: number[] = [];
  originalTimes.forEach((time, index) => {
    if (time < 0) return;
    const entries = translations.get(time);
    const head = heads.get(time) || 0;
    const match = entries?.[head];
    if (match === undefined) unmatched.push(index);
    else {
      original[index].trText = translated[match].text;
      used[match] = 1;
      heads.set(time, head + 1);
    }
  });
  if (!unmatched.length) return;
  const remaining: number[] = [];
  translated.forEach((line, index) => {
    if (!used[index] && (line.startTime ?? -1) >= 0) remaining.push(index);
  });
  let sourceIndex = 0;
  let translationIndex = 0;
  while (sourceIndex < unmatched.length && translationIndex < remaining.length) {
    const source = unmatched[sourceIndex];
    const target = remaining[translationIndex];
    const diff = originalTimes[source] - translated[target].startTime!;
    if (Math.abs(diff) > TRANSLATION_TOLERANCE_MS) {
      if (diff > 0) translationIndex++;
      else sourceIndex++;
      continue;
    }
    const nextSource = unmatched[sourceIndex + 1];
    const nextTarget = remaining[translationIndex + 1];
    if (
      nextSource !== undefined &&
      Math.abs(originalTimes[nextSource] - translated[target].startTime!) < Math.abs(diff)
    ) {
      sourceIndex++;
    } else if (
      nextTarget !== undefined &&
      Math.abs(originalTimes[source] - translated[nextTarget].startTime!) < Math.abs(diff)
    ) {
      translationIndex++;
    } else {
      original[source].trText = translated[target].text;
      sourceIndex++;
      translationIndex++;
    }
  }
};

/**
 * Merge original LRC lyrics and translated LRC lyrics into a single LRC string.
 */
export function mergeLrcWithTranslation(originalText: string, translationText: string): string {
  const { lrcArray } = parsePlayerLyrics(originalText);
  alignLyricTranslations(lrcArray, parsePlayerLyrics(translationText).lrcArray);
  const mergedLines: string[] = [];
  lrcArray.forEach((line, index) => {
    const start = line.startTime ?? -1;
    const tag = start < 0 ? '' : `[${formatTime(start)}]`;
    mergedLines.push(`${tag}${line.text}`);
    if (line.trText) mergedLines.push(`${tag}${line.trText}`);
    if (start >= 0 && line.duration) {
      const end = start + line.duration;
      if (index === lrcArray.length - 1 || end < (lrcArray[index + 1].startTime ?? end)) {
        mergedLines.push(`[${formatTime(end)}]`);
      }
    }
  });
  return mergedLines.join('\n');
}
