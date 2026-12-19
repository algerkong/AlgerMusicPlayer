import * as fs from 'fs';
import iconv from 'iconv-lite';
import * as mm from 'music-metadata';
import { pipeline } from 'stream/promises';

import type { DownloadTags } from './downloadMetadata';

/**
 * MP3 标签写入：ID3v2.3（UTF-16）+ ID3v1.1（GBK）。
 *
 * ID3v2.3 由 music-metadata 写入：它与 UTF-16 是各家播放器、Windows 资源管理器和车机都认的写法，
 * 而酷狗、部分车机和旧版 Windows 播放器存在 ID3v2.4 兼容风险（#793）。
 * music-metadata 不写 ID3v1，所以文件尾由这里再补一份（GBK），照顾只读 ID3v1 的播放器。
 * 写入前先剥离源站残留的 ID3v2 / ID3v1 / APEv2 标签，避免旧标签覆盖新元数据，
 * 源站标签损坏或不规范时也不影响写入。
 */

const ID3V2_HEADER_SIZE = 10;
const ID3V2_FOOTER_SIZE = 10;
const ID3V2_FLAG_FOOTER = 0x10;
const ID3V1_SIZE = 128;
const ID3V1_TEXT_SIZE = 30;
const ID3V1_GENRE_NONE = 0xff;
const APE_FOOTER_SIZE = 32;
const APE_PREAMBLE = 'APETAGEX';
const APE_FLAG_HAS_HEADER = 0x80000000;
const APE_FLAG_IS_HEADER = 0x20000000;

/**
 * 空的 ID3v2.3 标签，放在音频前面交给 music-metadata 填充。
 * 有了它，标签与首个 MPEG 帧之间的填充字节会原样保留。
 */
const EMPTY_ID3V2_TAG = Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]);

function stripNul(text: string): string {
  return text.replace(/\0/g, '');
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
 * 在同目录的暂存文件上完成全部步骤再改名覆盖，不把整首歌读进内存；
 * 失败时原文件不动。暂存文件以 .tmp 结尾，异常退出后由下载管理器启动时回收。
 */
export async function writeMp3Tags(
  filePath: string,
  tags: DownloadTags,
  patch: Parameters<typeof mm.updateFile>[1]
): Promise<void> {
  const stagingPath = `${filePath}.id3.tmp`;

  try {
    const source = await fs.promises.open(filePath, 'r');
    try {
      const { start, end } = await locateAudio(source);
      await pipeline(async function* () {
        yield EMPTY_ID3V2_TAG;
        if (end > start) {
          yield* source.createReadStream({ start, end: end - 1, autoClose: false });
        }
      }, fs.createWriteStream(stagingPath));
    } finally {
      // 改名前先关句柄：Windows 上覆盖一个仍被打开的文件会失败
      await source.close();
    }

    const { format } = await mm.updateFile(stagingPath, patch, { id3Version: 3 });
    // 扩展名误判时内容可能是 ADTS AAC，不补 ID3v1
    const id3v1 = format === 'mp3' ? buildId3v1Tag(tags) : null;
    if (id3v1) await fs.promises.appendFile(stagingPath, id3v1);

    await fs.promises.rename(stagingPath, filePath);
  } catch (error) {
    await fs.promises.rm(stagingPath, { force: true });
    throw error;
  }
}
