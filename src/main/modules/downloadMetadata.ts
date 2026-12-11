import type { FlacTags } from 'flac-tagger';
import * as mm from 'music-metadata';

type DownloadTagPatch = Parameters<typeof mm.updateFile>[1];
type DownloadWriteOptions = NonNullable<Parameters<typeof mm.updateFile>[2]>;

type DownloadTagInfo = {
  name?: string;
  no?: number | string;
  publishTime?: number | string | Date;
  al?: { name?: string };
  song?: {
    album?: { name?: string };
    artists?: Array<{ name?: string }>;
  };
  ar?: Array<{ name?: string }>;
};

/** 下载歌曲要写入文件的标签，与具体容器格式无关。 */
export type DownloadTags = {
  title?: string;
  artist: string;
  album: string;
  track?: number;
  year?: string;
  cover?: { mime: string; data: Buffer };
  lyrics?: string;
};

/**
 * MP3 的写入选项。
 *
 * - `id3TextEncoding: 'utf-16'`：ID3 文本帧用 UTF-16 编码。music-metadata 默认写 UTF-8，
 *   酷狗等播放器读不出 UTF-8，导入后歌名显示成文件名、歌手显示「未知歌手」，
 *   也就匹配不到歌词和评论（#793）。UTF-16 是各家播放器都认的编码。
 * - `replaceId3: true`：丢弃源站文件自带的 ID3v2 / ID3v1 标签，只保留本次写入的内容，
 *   避免残留的旧 ID3v1 被只读 ID3v1 的播放器读到。
 */
export const MP3_WRITE_OPTIONS: DownloadWriteOptions = {
  id3TextEncoding: 'utf-16',
  replaceId3: true
};

/** ID3 SYLT / music-metadata 的毫秒时间戳格式 */
const TIMESTAMP_FORMAT_MILLISECONDS = 2;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

/**
 * 从下载歌曲信息中提取艺术家名称，多个艺术家使用中文顿号连接。
 * 与旧版下载标签写入行为保持一致。
 */
export function getDownloadArtistNames(info: DownloadTagInfo | null | undefined): string {
  return (
    (info?.ar || info?.song?.artists)?.map((artist) => artist.name).join('\u3001') || '未知艺术家'
  );
}

/**
 * 按文件头判断封面 MIME。封面未经缩放时保留源站原图，可能是 PNG。
 */
function getCoverMime(coverImageBuffer: Buffer): string {
  return coverImageBuffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
    ? 'image/png'
    : 'image/jpeg';
}

function getTrackNumber(value: number | string | undefined): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number.parseInt(String(value), 10);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function getYear(value: number | string | Date | undefined): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : String(date.getFullYear());
}

function formatLrcTimestamp(milliseconds: number): string {
  const total = Math.round(milliseconds);
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const millis = total % 1000;
  return `[${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}]`;
}

/**
 * 将下载歌曲信息整理成待写入的标签。各容器格式的写入器都从这一份数据取值，
 * 保证 MP3 / FLAC / M4A 等文件里的歌名、歌手、专辑一致。
 */
export function buildDownloadTags(
  info: DownloadTagInfo | null | undefined,
  artistNames: string,
  taskFilename: string,
  coverImageBuffer: Buffer | null,
  lyricsContent: string
): DownloadTags {
  return {
    title: info?.name || undefined,
    artist: artistNames,
    album: info?.al?.name || info?.song?.album?.name || info?.name || taskFilename,
    track: getTrackNumber(info?.no),
    year: getYear(info?.publishTime),
    cover: coverImageBuffer
      ? { mime: getCoverMime(coverImageBuffer), data: coverImageBuffer }
      : undefined,
    lyrics: lyricsContent || undefined
  };
}

/**
 * FLAC 的 Vorbis Comment。没有值的字段不写，避免文件里出现空的 TRACKNUMBER / DATE。
 */
export function toFlacTags(tags: DownloadTags): FlacTags {
  const tagMap: FlacTags['tagMap'] = { ARTIST: tags.artist, ALBUM: tags.album };
  if (tags.title) tagMap.TITLE = tags.title;
  if (tags.lyrics) tagMap.LYRICS = tags.lyrics;
  if (tags.track) tagMap.TRACKNUMBER = String(tags.track);
  if (tags.year) tagMap.DATE = tags.year;

  return {
    tagMap,
    picture: tags.cover ? { buffer: tags.cover.data, mime: tags.cover.mime } : undefined
  };
}

/**
 * music-metadata 的通用标签补丁，用于 FLAC 以外的容器（MP3、M4A、Ogg、Opus 等），
 * 由它按容器映射到 ID3v2、iTunes 原子或 Vorbis Comment。
 */
export function toTagPatch(tags: DownloadTags): DownloadTagPatch {
  return {
    title: tags.title,
    artist: tags.artist,
    albumArtist: tags.artist,
    album: tags.album,
    track: tags.track ? { no: tags.track } : undefined,
    date: tags.year,
    picture: tags.cover
      ? [{ type: 'Cover (front)', format: tags.cover.mime, data: tags.cover.data }]
      : undefined,
    lyrics: tags.lyrics
  };
}

/**
 * 从 music-metadata 的 common.lyrics 中取出歌词文本。
 *
 * music-metadata 12 会把 Vorbis LYRICS 里的 LRC 和 ID3 SYLT 解析成 syncText，
 * 此时 text 只剩去掉时间轴的纯文本。渲染进程依赖 LRC 时间戳做歌词滚动，
 * 所以带毫秒时间轴的歌词要还原成 LRC。
 */
export function extractLyricsText(lyrics: mm.ILyricsTag[] | undefined): string | null {
  const entry = lyrics?.find((item) => item.syncText.length > 0 || item.text);
  if (!entry) return null;

  const isTimed =
    entry.timeStampFormat === TIMESTAMP_FORMAT_MILLISECONDS &&
    entry.syncText.length > 0 &&
    entry.syncText.every((line) => typeof line.timestamp === 'number');
  if (isTimed) {
    return entry.syncText
      .map((line) => `${formatLrcTimestamp(line.timestamp as number)}${line.text}`)
      .join('\n');
  }

  return entry.text || entry.syncText.map((line) => line.text).join('\n') || null;
}

/**
 * 读取内嵌歌词。music-metadata 将 ID3 USLT/SYLT、Vorbis LYRICS/UNSYNCEDLYRICS 等
 * 格式统一映射到 common.lyrics，因此无需按扩展名分支。
 *
 * 不做 access 预检：直接读，缺文件时靠 ENOENT 返回 null，省掉慢盘上的一轮 stat。
 */
export async function readEmbeddedLyrics(filePath: string): Promise<string | null> {
  try {
    const metadata = await mm.parseFile(filePath);
    return extractLyricsText(metadata.common.lyrics);
  } catch (error: any) {
    // 文件已被外部删除是预期情况，静默返回 null
    if (error?.code === 'ENOENT') return null;
    console.error('Error reading embedded lyrics:', error);
    return null;
  }
}
