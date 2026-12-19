import * as mm from 'music-metadata';

import { writeMp3Tags } from './id3Writer';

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

/** 与 Electron `nativeImage` 形状兼容的最小封面图像接口，便于纯 Node 单测注入。 */
export type ResizableCoverImage = {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: {
    width: number;
    height: number;
    quality?: 'good' | 'better' | 'best';
  }): ResizableCoverImage;
  toJPEG(quality: number): Buffer;
};

export type CoverImageCodec = {
  createFromBuffer(buffer: Buffer): ResizableCoverImage;
};

export type CompressCoverOptions = {
  maxBytes?: number;
  maxDimension?: number;
  jpegQuality?: number;
};

/** 封面超过该体积（2MB）时触发压缩，避免大封面拖慢写入或超出部分播放器/容器限制（#462）。 */
export const MAX_COVER_SIZE_BYTES = 2 * 1024 * 1024;
export const MAX_COVER_DIMENSION = 1600;
export const COVER_JPEG_QUALITY = 80;

/**
 * 走 music-metadata ID3v2 写入器的容器（ADTS AAC / WAV）选项：
 * - `id3TextEncoding: 'utf-16'`：避免部分播放器无法解码 UTF-8 编码的 ID3 文本帧；
 * - `replaceId3: true`：替换源文件自带的旧 ID3v2.2/2.3/2.4 与尾部 ID3v1，避免旧版本写入报错或残留。
 */
export const ID3_WRITE_OPTIONS: DownloadWriteOptions = {
  id3TextEncoding: 'utf-16',
  replaceId3: true
};

/**
 * 非 ID3 容器（FLAC / M4A / Ogg / Opus / APE / WV / WMA 等）的写入选项：
 * - `stripFlacId3: true`：自动剥离源站 FLAC 头部非法附加的 ID3v2 标签；对其他容器由 music-metadata 自动忽略。
 */
export const DEFAULT_WRITE_OPTIONS: DownloadWriteOptions = {
  stripFlacId3: true
};

/** ID3 SYLT / music-metadata 的毫秒时间戳格式 */
const TIMESTAMP_FORMAT_MILLISECONDS = 2;
/** MP4 trkn atom 使用 uint16 存音轨号 */
const MAX_TRACK_NUMBER = 0xffff;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const ID3_EXTS = new Set(['.aac', '.wav']);
const LRC_LINE_REGEX = /(?:^|[\r\n])[ \t]*\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?]/;
const NATIVE_LYRICS_IDS = new Set(['USLT', 'ULT', 'LYRICS', 'UNSYNCEDLYRICS', '©LYR', 'WM/LYRICS']);
const USLT_LANGUAGE = 'chi';

function stripNul(value: string): string {
  return value.replace(/\0/g, '');
}

/**
 * 从下载歌曲信息中提取艺术家名称，多个艺术家使用中文顿号连接。
 * 与旧版下载标签写入行为保持一致。
 */
export function getDownloadArtistNames(info: DownloadTagInfo | null | undefined): string {
  const names = (info?.ar || info?.song?.artists)
    ?.map((artist) => stripNul(artist.name ?? ''))
    .filter(Boolean);
  return names && names.length > 0 ? names.join('、') : '未知艺术家';
}

/**
 * 按文件头判断封面 MIME。封面未经缩放时保留源站原图，可能是 PNG。
 */
function getCoverMime(coverImageBuffer: Buffer): string {
  return coverImageBuffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
    ? 'image/png'
    : 'image/jpeg';
}

/**
 * 压缩超过阈值（默认 2MB）的下载封面图片（#462）：
 * - 空数据返回 null；
 * - 未超过阈值时保留原图，不做重编码；
 * - 超过阈值时使用注入的图像编解码器（主进程传入 Electron `nativeImage`）解码：
 *   - 无法解码或产出空字节时返回 null，避免写入损坏封面；
 *   - 最长边大于 `maxDimension`（默认 1600px）时等比缩放，否则跳过无意义的 resize；
 *   - 转为 JPEG（默认质量 80），仅在体积确实变小时采用压缩结果；
 *   - 编解码过程抛异常时回退原图。
 */
export function compressOversizedCover(
  buffer: Buffer,
  codec: CoverImageCodec,
  options: CompressCoverOptions = {}
): Buffer | null {
  if (!buffer || buffer.length === 0) {
    return null;
  }

  const maxBytes = options.maxBytes ?? MAX_COVER_SIZE_BYTES;
  if (buffer.length <= maxBytes) {
    return buffer;
  }

  const maxDimension = options.maxDimension ?? MAX_COVER_DIMENSION;
  const jpegQuality = options.jpegQuality ?? COVER_JPEG_QUALITY;

  try {
    const image = codec.createFromBuffer(buffer);
    if (image.isEmpty()) {
      return null;
    }

    const { width, height } = image.getSize();
    if (width <= 0 || height <= 0) {
      return null;
    }

    let outputImage = image;
    if (width > maxDimension || height > maxDimension) {
      const ratio = Math.min(maxDimension / width, maxDimension / height);
      outputImage = image.resize({
        width: Math.max(1, Math.round(width * ratio)),
        height: Math.max(1, Math.round(height * ratio)),
        quality: 'good'
      });
    }

    const jpegBuffer = outputImage.toJPEG(jpegQuality);
    if (!jpegBuffer || jpegBuffer.length === 0) {
      return null;
    }

    return jpegBuffer.length < buffer.length ? jpegBuffer : buffer;
  } catch (error) {
    console.error('Failed to compress oversized cover image:', error);
    return buffer;
  }
}

function getTrackNumber(value: number | string | undefined): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number.parseInt(String(value), 10);
  return Number.isFinite(number) && number > 0 && number <= MAX_TRACK_NUMBER ? number : undefined;
}

function getYear(value: number | string | Date | undefined): string | undefined {
  if (
    value === undefined ||
    value === null ||
    value === '' ||
    value === 0 ||
    (typeof value === 'string' && value.trim() === '0')
  ) {
    return undefined;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const year = date.getFullYear();
  return Number.isFinite(year) && year > 0 ? String(year) : undefined;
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
  const title = stripNul(info?.name ?? '') || undefined;
  const artist = stripNul(artistNames) || '未知艺术家';
  const album = stripNul(info?.al?.name || info?.song?.album?.name || info?.name || taskFilename);
  const lyrics = stripNul(lyricsContent) || undefined;

  return {
    title,
    artist,
    album,
    track: getTrackNumber(info?.no),
    year: getYear(info?.publishTime),
    cover:
      coverImageBuffer && coverImageBuffer.length > 0
        ? { mime: getCoverMime(coverImageBuffer), data: coverImageBuffer }
        : undefined,
    lyrics
  };
}

/**
 * music-metadata 的通用标签补丁，用于全部容器（MP3、FLAC、M4A、Ogg、Opus、WAV、AAC 等）。
 *
 * 对缺失的可选字段和 track.of 显式传 null：在未开启 replaceId3 的容器（如 FLAC / M4A / Ogg）中，
 * undefined 表示保留源站旧值、null 才表示清除，避免源站脏封面、旧歌词或旧总轨数混入成品文件。
 */
export function toTagPatch(tags: DownloadTags): DownloadTagPatch {
  const title = tags.title ? stripNul(tags.title) : '';
  const artist = stripNul(tags.artist);
  const album = stripNul(tags.album);
  const lyrics = tags.lyrics ? stripNul(tags.lyrics) : '';
  const validTrack =
    tags.track !== undefined &&
    Number.isInteger(tags.track) &&
    tags.track > 0 &&
    tags.track <= MAX_TRACK_NUMBER
      ? tags.track
      : undefined;

  return {
    title: title || null,
    artist: artist || null,
    albumArtist: artist || null,
    album: album || null,
    track: validTrack ? { no: validTrack, of: null } : null,
    date: tags.year ?? null,
    picture:
      tags.cover && tags.cover.data.length > 0
        ? [{ type: 'Cover (front)', format: tags.cover.mime, data: tags.cover.data }]
        : null,
    lyrics: lyrics ? { language: USLT_LANGUAGE, text: lyrics } : null
  };
}

/**
 * 根据 music-metadata 解析出的 container / codec 推断音频文件扩展名。
 * 优先按具体容器名匹配，避免宽泛的 'MPEG' 抢先命中 'MPEG-4/AAC' 或 'ADTS/MPEG-4'。
 */
export function detectAudioExtensionFromMetadata(
  container: string | undefined,
  codec: string | undefined,
  fallbackType?: string
): string {
  const c = (container || '').toUpperCase();
  const k = (codec || '').toUpperCase();

  if (c.includes('ADTS')) return '.aac';
  if (c.includes('OGG')) return '.ogg';
  if (c.includes('FLAC')) return '.flac';
  if (
    c.includes('M4A') ||
    c.includes('MP4') ||
    c.includes('MPEG-4') ||
    c.includes('ISOM') ||
    c.includes('QUICKTIME')
  ) {
    return '.m4a';
  }
  if (c.includes('WAVE') || c.includes('WAV')) return '.wav';
  if (c === 'MPEG' || c.includes('MP3') || k.includes('LAYER 3') || k.includes('MP3')) {
    return '.mp3';
  }
  if (c.includes('ASF') || k.includes('WMA')) return '.wma';
  if (c.includes('MONKEY') || c === 'APE') return '.ape';
  if (c.includes('WAVPACK')) return '.wv';
  if (c.includes('MUSEPACK')) return '.mpc';

  if (k.includes('FLAC')) return '.flac';
  if (k.includes('VORBIS') || k.includes('OPUS')) return '.ogg';
  if (k.includes('PCM')) return '.wav';
  if (k.includes('AAC')) return '.aac';

  return `.${(fallbackType || 'mp3').replace(/^\./, '').toLowerCase()}`;
}

/**
 * 为下载完成的音频文件写入统一标签：
 * - MP3：走 id3Writer（music-metadata ID3v2.3 + ID3v1.1 GBK，并剥离源站旧 ID3 / APEv2）；
 * - AAC / WAV：走 music-metadata ID3v2（UTF-16 + replaceId3），遇真实容器不符时自动降级重试；
 * - FLAC / M4A / Ogg / Opus 等其余容器：统一走 music-metadata（FLAC 自动剥离非法前导 ID3）。
 */
export async function writeDownloadTags(
  filePath: string,
  fileFormat: string,
  tags: DownloadTags
): Promise<void> {
  const format = fileFormat.toLowerCase();
  const patch = toTagPatch(tags);
  if (format === '.mp3') {
    await writeMp3Tags(filePath, tags, patch);
    return;
  }

  if (ID3_EXTS.has(format)) {
    try {
      await mm.updateFile(filePath, patch, ID3_WRITE_OPTIONS);
      return;
    } catch (error) {
      if (error instanceof mm.UnsupportedFeatureError) {
        await mm.updateFile(filePath, patch, DEFAULT_WRITE_OPTIONS);
        return;
      }
      throw error;
    }
  }

  await mm.updateFile(filePath, patch, DEFAULT_WRITE_OPTIONS);
}

function extractNativeLyricsTexts(native: mm.INativeTags | undefined): string[] {
  if (!native) return [];

  const texts: string[] = [];
  for (const tags of Object.values(native)) {
    for (const tag of tags) {
      if (!NATIVE_LYRICS_IDS.has(tag.id.toUpperCase())) continue;
      const value = tag.value as unknown;
      const raw =
        typeof value === 'string'
          ? value
          : value &&
              typeof value === 'object' &&
              'text' in value &&
              typeof (value as { text?: unknown }).text === 'string'
            ? (value as { text: string }).text
            : '';
      if (raw.trim()) {
        texts.push(raw);
      }
    }
  }
  return texts;
}

function isTimedLyricsEntry(entry: mm.ILyricsTag): boolean {
  return (
    entry.timeStampFormat === TIMESTAMP_FORMAT_MILLISECONDS &&
    entry.syncText.length > 0 &&
    entry.syncText.every((line) => typeof line.timestamp === 'number')
  );
}

function hasLrcTimestamp(text: string): boolean {
  const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return LRC_LINE_REGEX.test(normalized);
}

/**
 * 从 music-metadata 解析结果中取出歌词文本。
 *
 * music-metadata 13 会对 ID3 USLT 和 Vorbis LYRICS 中的 LRC 执行 parseLrc()，
 * 解析过程中会跳过 `[offset:...]` 偏移标签，且不把网易云 JSON 词曲行和无时间戳行放入 syncText。
 * 因此若 native 中原本就保存着带 LRC 时间标签的文本，优先原样返回；
 * 仅对二进制同步歌词（如 ID3 SYLT）或未传入 native 时从 syncText 重建 LRC。
 */
export function extractLyricsText(
  lyrics: mm.ILyricsTag[] | undefined,
  native?: mm.INativeTags
): string | null {
  const nativeTexts = extractNativeLyricsTexts(native);
  const rawLrc = nativeTexts.find(hasLrcTimestamp);
  if (rawLrc) return rawLrc;

  const timedEntry = lyrics?.find(isTimedLyricsEntry);
  if (timedEntry) {
    return timedEntry.syncText
      .map((line) => `${formatLrcTimestamp(line.timestamp as number)}${line.text}`)
      .join('\n');
  }

  const entry = lyrics?.find((item) => item.text || item.syncText.length > 0);
  if (entry) {
    return entry.text || entry.syncText.map((line) => line.text).join('\n') || null;
  }

  return nativeTexts[0] ?? null;
}

/**
 * 读取内嵌歌词。music-metadata 将 ID3 USLT/SYLT、Vorbis LYRICS/UNSYNCEDLYRICS 等
 * 格式统一解析，因此无需按扩展名分支。
 *
 * 不做 access 预检：直接读，缺文件时靠 ENOENT 返回 null，省掉慢盘上的一轮 stat。
 */
export async function readEmbeddedLyrics(filePath: string): Promise<string | null> {
  try {
    const metadata = await mm.parseFile(filePath);
    return extractLyricsText(metadata.common.lyrics, metadata.native);
  } catch (error: any) {
    // 文件已被外部删除是预期情况，静默返回 null
    if (error?.code === 'ENOENT') return null;
    console.error('Error reading embedded lyrics:', error);
    return null;
  }
}
