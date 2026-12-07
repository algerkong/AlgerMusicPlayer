/**
 * 歌词单词数据接口
 */
export interface WordData {
  /** 单词文本内容 */
  readonly text: string;
  /** 开始时间（毫秒） */
  readonly startTime: number;
  /** 持续时间（毫秒） */
  readonly duration: number;
  /** 该单词后是否有空格 */
  readonly space?: boolean;
}

/**
 * 歌词行数据接口
 */
export interface LyricLine {
  /** 行开始时间（毫秒） */
  readonly startTime: number;
  /** 行持续时间（毫秒） */
  readonly duration: number;
  /** 完整文本内容 */
  readonly fullText: string;
  /** 单词数组 */
  readonly words: readonly WordData[];
}

/**
 * 元数据接口
 */
export interface MetaData {
  /** 时间戳（可选，不带时间的元数据为 undefined） */
  readonly time?: number;
  /** 内容 */
  readonly content: string;
}

/**
 * 解析结果接口
 */
export interface ParsedLyrics {
  /** 元数据数组 */
  readonly metadata: readonly MetaData[];
  /** 歌词行数组 */
  readonly lyrics: readonly LyricLine[];
}

/**
 * 自定义解析错误类
 */
export class LyricParseError extends Error {
  constructor(
    message: string,
    public readonly line?: string
  ) {
    super(message);
    this.name = 'LyricParseError';
  }
}

/**
 * 解析结果类型
 */
export type ParseResult<T> =
  { success: true; data: T } | { success: false; error: LyricParseError };

// Numeric timing tokens are delimiters; ordinary parentheses/brackets remain lyric text.
const LINE_TIME_PATTERN = /^\[(\d+),(\d+)\](.*)$/;
const PREFIX_WORD_PATTERN = /\((\d+),(\d+),\d+\)|<(\d+),(\d+),\d+>/g;
const SUFFIX_WORD_PATTERN = /\((\d+),(\d+)\)/g;
const CLOCK_WORD_PATTERN = /<([^>\r\n]+)>|\[([^\]\r\n]+)\]/g;
const CLOCK_PATTERN = /^(?:(\d+):)?(\d{1,3}):(\d{1,2})(?:[.,](\d{1,6}))?$/;

/**
 * 时间格式化函数
 * @param ms 毫秒数
 * @returns 格式化的时间字符串
 */
export const formatTime = (ms: number): string => {
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const milliseconds = ms % 1000;
  return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}.${milliseconds.toString().padStart(3, '0')}`;
};

/**
 * 解析元数据行
 * @param line 元数据行字符串
 * @returns 解析结果
 */
const parseMetadata = (line: string): ParseResult<MetaData> => {
  try {
    const data = JSON.parse(line);

    // 类型守卫：检查数据结构
    if (typeof data !== 'object' || data === null) {
      return {
        success: false,
        error: new LyricParseError('元数据格式无效：不是有效的对象', line)
      };
    }

    // 检查必须有 c 字段（内容数组）
    if (!Array.isArray(data.c)) {
      return {
        success: false,
        error: new LyricParseError('元数据格式无效：缺少 c 字段', line)
      };
    }

    // t 字段（时间戳）是可选的
    if (data.t !== undefined && typeof data.t !== 'number') {
      return {
        success: false,
        error: new LyricParseError('元数据格式无效：t 字段必须是数字', line)
      };
    }

    const content = data.c
      .filter((item: any) => item && typeof item.tx === 'string')
      .map((item: any) => item.tx)
      .join('');

    return {
      success: true,
      data: {
        time: data.t,
        content
      }
    };
  } catch (error) {
    return {
      success: false,
      error: new LyricParseError(
        `JSON解析失败: ${error instanceof Error ? error.message : '未知错误'}`,
        line
      )
    };
  }
};

type ParsedLine = {
  startTime: number;
  duration: number;
  fullText: string;
  words: WordData[];
};

// Three integer colon fields mean hours:minutes:seconds, not legacy mm:ss:ff.
const parseClock = (value: string): number | null => {
  const match = CLOCK_PATTERN.exec(value);
  if (!match) return null;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (seconds >= 60 || (match[1] !== undefined && minutes >= 60)) return null;
  const fraction = Number((match[4] || '').padEnd(3, '0').slice(0, 3));
  const time = ((hours * 60 + minutes) * 60 + seconds) * 1000 + fraction;
  return Number.isSafeInteger(time) ? time : null;
};

const appendWord = (words: WordData[], text: string, startTime: number, duration: number): void => {
  const trimmed = text.trim();
  if (words.length && !words[words.length - 1].space && /^\s/.test(text)) {
    const previous = words[words.length - 1];
    words[words.length - 1] = { ...previous, space: true };
  }
  if (trimmed) {
    words.push({ text: trimmed, startTime, duration, space: /\s$/.test(text) });
  }
};

const parseWordLine = (startTime: number, duration: number, content: string): ParsedLine => {
  const words: WordData[] = [];
  const parts: string[] = [];
  PREFIX_WORD_PATTERN.lastIndex = 0;
  let token = PREFIX_WORD_PATTERN.exec(content);
  if (token) {
    const prefix = content.slice(0, token.index);
    parts.push(prefix);
    appendWord(words, prefix, startTime, 0);
    while (token) {
      const next = PREFIX_WORD_PATTERN.exec(content);
      const text = content.slice(token.index + token[0].length, next?.index ?? content.length);
      const wordStart = token[1] !== undefined ? Number(token[1]) : startTime + Number(token[3]);
      const wordDuration = Number(token[2] ?? token[4]);
      parts.push(text);
      appendWord(words, text, wordStart, wordDuration);
      token = next;
    }
  } else {
    // QRC attaches absolute-ms timing tuples after, rather than before, each text span.
    SUFFIX_WORD_PATTERN.lastIndex = 0;
    let position = 0;
    while ((token = SUFFIX_WORD_PATTERN.exec(content)) !== null) {
      const text = content.slice(position, token.index);
      parts.push(text);
      appendWord(words, text, Number(token[1]), Number(token[2]));
      position = token.index + token[0].length;
    }
    const tail = content.slice(position);
    parts.push(tail);
    if (words.length && tail.trim()) appendWord(words, tail, startTime + duration, 0);
  }
  return { startTime, duration, fullText: parts.join('').trim(), words };
};

const parseClockLine = (startTime: number, content: string): ParsedLine => {
  const tokens: Array<{ startTime: number; index: number; end: number }> = [];
  CLOCK_WORD_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CLOCK_WORD_PATTERN.exec(content)) !== null) {
    const time = parseClock(match[1] ?? match[2]);
    if (time !== null)
      tokens.push({ startTime: time, index: match.index, end: CLOCK_WORD_PATTERN.lastIndex });
  }
  if (!tokens.length) return { startTime, duration: 0, fullText: content.trim(), words: [] };

  const words: WordData[] = [];
  const parts: string[] = [];
  const prefix = content.slice(0, tokens[0].index);
  parts.push(prefix);
  appendWord(words, prefix, startTime, Math.max(0, tokens[0].startTime - startTime));
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const next = tokens[index + 1];
    const text = content.slice(token.end, next?.index ?? content.length);
    parts.push(text);
    appendWord(
      words,
      text,
      token.startTime,
      next ? Math.max(0, next.startTime - token.startTime) : 0
    );
  }
  const last = tokens[tokens.length - 1];
  const duration = content.slice(last.end).trim() ? 0 : Math.max(0, last.startTime - startTime);
  return { startTime, duration, fullText: parts.join('').trim(), words };
};

const finishLyrics = (lines: ParsedLine[], boundaries: number[], offset: number): LyricLine[] => {
  const timed = lines.some((line) => line.startTime >= 0) || boundaries.length > 0;
  const lyrics =
    timed && lines.some((line) => line.startTime < 0)
      ? lines.filter((line) => line.startTime >= 0)
      : lines;
  const shift = (time: number): number => Math.max(0, time - offset);
  if (offset) {
    for (const line of lyrics) {
      if (line.startTime < 0) continue;
      const oldStart = line.startTime;
      line.startTime = shift(oldStart);
      if (line.duration > 0)
        line.duration = Math.max(0, shift(oldStart + line.duration) - line.startTime);
      line.words = line.words.map((word) => {
        const startTime = shift(word.startTime);
        return {
          ...word,
          startTime,
          duration: Math.max(0, shift(word.startTime + word.duration) - startTime)
        };
      });
    }
  }
  lyrics.sort((a, b) => a.startTime - b.startTime);
  const eventTimes = new Set<number>();
  for (const line of lyrics) if (line.startTime >= 0) eventTimes.add(line.startTime);
  for (const time of boundaries) eventTimes.add(shift(time));
  const events = [...eventTimes].sort((a, b) => a - b);
  let eventIndex = 0;
  for (const line of lyrics) {
    if (line.startTime < 0) continue;
    while (eventIndex < events.length && events[eventIndex] <= line.startTime) eventIndex++;
    // Zero means the last untimed-end LRC line can remain visible, not an invented 3-second end.
    if (!line.duration && eventIndex < events.length)
      line.duration = events[eventIndex] - line.startTime;
    if (line.duration > 0 && line.words.some((word) => !word.duration)) {
      line.words = line.words.map((word, index) =>
        word.duration
          ? word
          : {
              ...word,
              duration: Math.max(
                0,
                (line.words[index + 1]?.startTime ?? line.startTime + line.duration) -
                  word.startTime
              )
            }
      );
    }
  }
  return lyrics;
};

/**
 * 主解析函数
 * @param lyricsStr 歌词字符串
 * @returns 解析结果
 */
export const parseLyrics = (lyricsStr: string): ParseResult<ParsedLyrics> => {
  if (typeof lyricsStr !== 'string') {
    return { success: false, error: new LyricParseError('输入参数必须是字符串') };
  }
  const metadata: MetaData[] = [];
  const lyrics: ParsedLine[] = [];
  const boundaries: number[] = [];
  let offset = 0;
  let firstError: LyricParseError | undefined;
  for (const sourceLine of lyricsStr.split(/\r\n|\n|\r/)) {
    let line = sourceLine.trim();
    if (!line) continue;
    if (/^\{\s*"/.test(line)) {
      const result = parseMetadata(line);
      if (result.success) metadata.push(result.data);
      else firstError ??= result.error;
      continue;
    }
    const wordHeader = LINE_TIME_PATTERN.exec(line);
    if (wordHeader) {
      const startTime = Number(wordHeader[1]);
      const duration = Number(wordHeader[2]);
      if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(duration)) {
        firstError ??= new LyricParseError('逐字歌词时间值无效', line);
        continue;
      }
      const parsed = parseWordLine(startTime, duration, wordHeader[3]);
      if (parsed.fullText) lyrics.push(parsed);
      else boundaries.push(startTime);
      continue;
    }

    const times: number[] = [];
    let invalidTime = false;
    while (line.startsWith('[')) {
      const tag = /^\[([^\]]*)\]/.exec(line);
      if (!tag) break;
      const time = parseClock(tag[1]);
      if (time !== null) {
        times.push(time);
      } else {
        const meta = /^([a-z][\w-]*):(.*)$/i.exec(tag[1]);
        if (meta && !times.length) {
          metadata.push({ content: tag[0] });
          if (meta[1].toLowerCase() === 'offset' && /^[+-]?\d+$/.test(meta[2].trim())) {
            const value = Number(meta[2]);
            if (Number.isSafeInteger(value)) offset = value;
          }
        } else {
          invalidTime = /^\d[^\]]*[:,]/.test(tag[1]);
          break;
        }
      }
      line = line.slice(tag[0].length).trimStart();
    }
    if (invalidTime) {
      firstError ??= new LyricParseError('LRC歌词时间值无效', sourceLine);
      continue;
    }
    if (times.length) {
      if (!line.trim()) {
        boundaries.push(...times);
        continue;
      }
      const parsed = parseClockLine(times[0], line);
      for (let index = 0; index < times.length; index++) {
        const time = times[index];
        const delta = time - parsed.startTime;
        lyrics.push(
          index
            ? {
                ...parsed,
                startTime: time,
                words: delta
                  ? parsed.words.map((word) => ({ ...word, startTime: word.startTime + delta }))
                  : parsed.words
              }
            : parsed
        );
      }
    } else if (line.trim()) {
      lyrics.push({ startTime: -1, duration: 0, fullText: line.trim(), words: [] });
    }
  }
  if (!lyrics.length && !metadata.length && !boundaries.length && firstError) {
    return { success: false, error: firstError };
  }
  return { success: true, data: { metadata, lyrics: finishLyrics(lyrics, boundaries, offset) } };
};

/**
 * 导出默认解析函数（向后兼容）
 */
export default parseLyrics;
