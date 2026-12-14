import * as fs from 'fs';
import iconv from 'iconv-lite';
import { pipeline } from 'stream/promises';

import type { DownloadTags } from './downloadMetadata';

/**
 * MP3 标签写入：ID3v2.3（UTF-16）+ ID3v1.1（GBK）。
 *
 * 不用 music-metadata 写 MP3：它目前只产出 ID3v2.4 且不写 ID3v1，
 * 酷狗、部分车机和旧版 Windows 播放器存在 ID3v2.4 兼容风险（#793）。
 * ID3v2.3 + UTF-16 是各家播放器、Windows 资源管理器和车机都认的写法；
 * 文件尾再补一份 ID3v1（GBK），照顾只读 ID3v1 的播放器。
 * 同时剥离源站残留的 ID3v2 / ID3v1 / APEv2 标签，避免旧标签覆盖新元数据。
 */

const ID3V2_HEADER_SIZE = 10;
const ID3V2_FOOTER_SIZE = 10;
const ID3V2_FLAG_FOOTER = 0x10;
/** ID3v2 头部的长度字段是 28 位 syncsafe 整数 */
const ID3V2_MAX_BODY_SIZE = 0x0fffffff;
const ID3V1_SIZE = 128;
const ID3V1_TEXT_SIZE = 30;
const ID3V1_GENRE_NONE = 0xff;
const APE_FOOTER_SIZE = 32;
const APE_PREAMBLE = 'APETAGEX';
const APE_FLAG_HAS_HEADER = 0x80000000;
const APE_FLAG_IS_HEADER = 0x20000000;

const ENCODING_LATIN1 = 0x00;
const ENCODING_UTF16 = 0x01;
const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);
const PICTURE_TYPE_FRONT_COVER = 0x03;
/** USLT 的 ISO-639-2 语言代码，沿用旧版写入的值 */
const LYRICS_LANGUAGE = 'chi';

function stripNul(text: string): string {
  return text.replace(/\0/g, '');
}

function encodeUtf16(text: string): Buffer {
  return Buffer.concat([UTF16LE_BOM, Buffer.from(stripNul(text), 'utf16le')]);
}

function buildFrame(id: string, parts: Buffer[]): Buffer {
  const header = Buffer.alloc(10);
  header.write(id, 0, 4, 'latin1');
  // ID3v2.3 的帧长度是普通 32 位整数，不是 syncsafe
  header.writeUInt32BE(
    parts.reduce((size, part) => size + part.length, 0),
    4
  );
  return Buffer.concat([header, ...parts]);
}

function buildTextFrame(id: string, text: string | undefined): Buffer[] {
  const cleaned = text ? stripNul(text) : '';
  return cleaned ? [buildFrame(id, [Buffer.of(ENCODING_UTF16), encodeUtf16(cleaned)])] : [];
}

/**
 * 生成完整的 ID3v2.3 标签。文本帧排在前面，体积大的封面放最后。
 */
export function buildId3v2Tag(tags: DownloadTags): Buffer {
  const frames = [
    ...buildTextFrame('TIT2', tags.title),
    ...buildTextFrame('TPE1', tags.artist),
    ...buildTextFrame('TPE2', tags.artist),
    ...buildTextFrame('TALB', tags.album),
    ...buildTextFrame('TRCK', tags.track ? String(tags.track) : undefined),
    ...buildTextFrame('TYER', tags.year)
  ];

  const lyrics = tags.lyrics ? stripNul(tags.lyrics) : '';
  if (lyrics) {
    frames.push(
      buildFrame('USLT', [
        Buffer.of(ENCODING_UTF16),
        Buffer.from(LYRICS_LANGUAGE, 'latin1'),
        // 空的内容描述 + UTF-16 终止符
        UTF16LE_BOM,
        Buffer.alloc(2),
        encodeUtf16(lyrics)
      ])
    );
  }

  if (tags.cover && tags.cover.data.length > 0) {
    frames.push(
      buildFrame('APIC', [
        Buffer.of(ENCODING_LATIN1),
        Buffer.from(tags.cover.mime, 'latin1'),
        // MIME 终止符、图片类型、空描述的终止符
        Buffer.of(0x00, PICTURE_TYPE_FRONT_COVER, 0x00),
        tags.cover.data
      ])
    );
  }

  const bodySize = frames.reduce((size, frame) => size + frame.length, 0);
  if (bodySize > ID3V2_MAX_BODY_SIZE) {
    throw new Error(`ID3v2 tag too large: ${bodySize} bytes`);
  }

  const header = Buffer.alloc(ID3V2_HEADER_SIZE);
  header.write('ID3', 0, 3, 'latin1');
  header[3] = 0x03; // 版本 2.3.0，标志位全 0
  header[6] = (bodySize >>> 21) & 0x7f;
  header[7] = (bodySize >>> 14) & 0x7f;
  header[8] = (bodySize >>> 7) & 0x7f;
  header[9] = bodySize & 0x7f;

  return Buffer.concat([header, ...frames]);
}

/**
 * 把文本编码成定长的 GBK 字段，超长时在字符边界截断。
 * 含 GBK 无法表示的字符（如韩文）时返回 null。
 */
function encodeGbkField(text: string): Buffer | null {
  const field = Buffer.alloc(ID3V1_TEXT_SIZE);
  let offset = 0;

  for (const char of stripNul(text)) {
    const bytes = iconv.encode(char, 'gbk');
    if (iconv.decode(bytes, 'gbk') !== char) return null;
    if (offset + bytes.length > ID3V1_TEXT_SIZE) break;
    bytes.copy(field, offset);
    offset += bytes.length;
  }

  return field;
}

/**
 * 生成 ID3v1.1 标签。歌名或歌手无法用 GBK 表示时返回 null：
 * 宁可不写，也不让优先读 ID3v1 的播放器显示成问号。
 */
export function buildId3v1Tag(tags: DownloadTags): Buffer | null {
  const cleanTitle = tags.title ? stripNul(tags.title) : '';
  if (!cleanTitle) return null;

  const title = encodeGbkField(cleanTitle);
  const artist = encodeGbkField(tags.artist);
  if (!title || !artist) return null;

  const tag = Buffer.alloc(ID3V1_SIZE);
  tag.write('TAG', 0, 3, 'latin1');
  title.copy(tag, 3);
  artist.copy(tag, 33);
  encodeGbkField(tags.album)?.copy(tag, 63);
  if (tags.year && /^\d{4}$/.test(tags.year)) tag.write(tags.year, 93, 4, 'latin1');
  // ID3v1.1：注释区最后两个字节是 0x00 + 音轨号
  if (tags.track && tags.track <= 0xff) tag[126] = tags.track;
  tag[127] = ID3V1_GENRE_NONE;

  return tag;
}

/**
 * 若 [start, end) 末尾存在 APEv1 / APEv2 标签（无论是否带只读标志），返回剥离后的新 end。
 */
async function tryStripTrailingApe(
  file: fs.promises.FileHandle,
  start: number,
  end: number
): Promise<number | null> {
  if (end - start < APE_FOOTER_SIZE) return null;

  const footer = Buffer.alloc(APE_FOOTER_SIZE);
  await file.read(footer, 0, APE_FOOTER_SIZE, end - APE_FOOTER_SIZE);
  if (footer.toString('latin1', 0, 8) !== APE_PREAMBLE) return null;

  const version = footer.readUInt32LE(8);
  const tagSize = footer.readUInt32LE(12);
  const flags = footer.readUInt32LE(20);
  if ((version !== 1000 && version !== 2000) || tagSize < APE_FOOTER_SIZE) return null;
  // Footer 不应带 isHeader 标志位
  if ((flags & APE_FLAG_IS_HEADER) !== 0) return null;

  let apeStart = end - tagSize;
  if (apeStart < start) return null;

  if ((flags & APE_FLAG_HAS_HEADER) !== 0) {
    if (apeStart - APE_FOOTER_SIZE < start) return null;
    const header = Buffer.alloc(8);
    await file.read(header, 0, 8, apeStart - APE_FOOTER_SIZE);
    if (header.toString('latin1', 0, 8) !== APE_PREAMBLE) return null;
    apeStart -= APE_FOOTER_SIZE;
  }

  return apeStart;
}

/**
 * 找出音频数据的范围：跳过文件头的 ID3v2 标签（可能有多个）和文件尾的 APEv2 / ID3v1 标签。
 */
async function locateAudio(file: fs.promises.FileHandle): Promise<{ start: number; end: number }> {
  const { size } = await file.stat();
  const header = Buffer.alloc(ID3V2_HEADER_SIZE);

  let start = 0;
  while (start + ID3V2_HEADER_SIZE <= size) {
    await file.read(header, 0, ID3V2_HEADER_SIZE, start);
    if (header.toString('latin1', 0, 3) !== 'ID3') break;
    const bodySize =
      ((header[6] & 0x7f) << 21) |
      ((header[7] & 0x7f) << 14) |
      ((header[8] & 0x7f) << 7) |
      (header[9] & 0x7f);
    // 只有 ID3v2.4 才定义了 0x10 footer 标志位，ID3v2.3 的保留位不能多跳 10 字节
    const footerSize =
      header[3] >= 4 && (header[5] & ID3V2_FLAG_FOOTER) !== 0 ? ID3V2_FOOTER_SIZE : 0;
    start += ID3V2_HEADER_SIZE + bodySize + footerSize;
  }
  // 标签长度超出文件说明文件已损坏或不完整，不能按这个偏移去截音频
  if (start > size) throw new Error('ID3v2 tag exceeds file size');

  let end = size;
  const id3v1Marker = Buffer.alloc(3);
  while (end > start) {
    // 优先检测 APEv2：131 字节的 APEv2 距尾 128 字节处正好落在 "APETAGEX" 中的 "TAG" 上
    const apeStart = await tryStripTrailingApe(file, start, end);
    if (apeStart !== null) {
      end = apeStart;
      continue;
    }
    if (end - start >= ID3V1_SIZE) {
      await file.read(id3v1Marker, 0, 3, end - ID3V1_SIZE);
      if (id3v1Marker.toString('latin1', 0, 3) === 'TAG') {
        end -= ID3V1_SIZE;
        continue;
      }
    }
    break;
  }

  return { start, end };
}

/**
 * 用新标签替换 MP3 文件里原有的 ID3v2 / ID3v1 / APEv2 标签，音频数据原样保留。
 *
 * 流式写到同目录的暂存文件再改名覆盖，不把整首歌读进内存；
 * 失败时原文件不动。暂存文件以 .tmp 结尾，异常退出后由下载管理器启动时回收。
 */
export async function writeMp3Tags(filePath: string, tags: DownloadTags): Promise<void> {
  const id3v2 = buildId3v2Tag(tags);
  const id3v1 = buildId3v1Tag(tags);
  const stagingPath = `${filePath}.id3.tmp`;

  try {
    const source = await fs.promises.open(filePath, 'r');
    try {
      const { start, end } = await locateAudio(source);
      await pipeline(async function* () {
        yield id3v2;
        if (end > start) {
          yield* source.createReadStream({ start, end: end - 1, autoClose: false });
        }
        if (id3v1) yield id3v1;
      }, fs.createWriteStream(stagingPath));
    } finally {
      // 改名前先关句柄：Windows 上覆盖一个仍被打开的文件会失败
      await source.close();
    }
    await fs.promises.rename(stagingPath, filePath);
  } catch (error) {
    await fs.promises.rm(stagingPath, { force: true });
    throw error;
  }
}
