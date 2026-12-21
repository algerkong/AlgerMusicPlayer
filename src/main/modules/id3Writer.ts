import * as fs from 'fs';
import iconv from 'iconv-lite';
import * as mm from 'music-metadata';
import { buffer } from 'stream/consumers';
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
 * 若 offset 处是 ID3v2 标签，返回其结束位置，否则返回 null。
 */
async function getId3v2End(file: fs.promises.FileHandle, offset: number): Promise<number | null> {
  const header = Buffer.alloc(ID3V2_HEADER_SIZE);
  const { bytesRead } = await file.read(header, 0, ID3V2_HEADER_SIZE, offset);
  if (bytesRead < ID3V2_HEADER_SIZE || header.toString('latin1', 0, 3) !== 'ID3') return null;

  const bodySize =
    ((header[6] & 0x7f) << 21) |
    ((header[7] & 0x7f) << 14) |
    ((header[8] & 0x7f) << 7) |
    (header[9] & 0x7f);
  // 只有 ID3v2.4 才定义了 0x10 footer 标志位，ID3v2.3 的保留位不能多跳 10 字节
  const bodyEnd = offset + ID3V2_HEADER_SIZE + bodySize;
  if (header[3] < 4 || (header[5] & ID3V2_FLAG_FOOTER) === 0) return bodyEnd;
  // 声明了 footer 却没有写入时，多跳 10 字节会丢掉音频
  const footer = Buffer.alloc(3);
  await file.read(footer, 0, 3, bodyEnd);
  return footer.toString('latin1') === '3DI' ? bodyEnd + ID3V2_FOOTER_SIZE : bodyEnd;
}

/**
 * 返回 offset 起第一个非零字节的位置；其后全为零时返回文件末尾。
 */
async function skipZeroPadding(file: fs.promises.FileHandle, offset: number): Promise<number> {
  const chunk = Buffer.alloc(64 * 1024);
  let position = offset;
  for (;;) {
    const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) return position;
    const index = chunk.subarray(0, bytesRead).findIndex((byte) => byte !== 0);
    if (index !== -1) return position + index;
    position += bytesRead;
  }
}

/**
 * ID3v2 的长度字段是 syncsafe 整数，每个字节的最高位必须为 0。
 */
async function hasValidId3v2Size(file: fs.promises.FileHandle, offset: number): Promise<boolean> {
  const size = Buffer.alloc(4);
  const { bytesRead } = await file.read(size, 0, 4, offset + 6);
  return bytesRead === 4 && size.every((byte) => byte < 0x80);
}

/**
 * offset 处是否为 MPEG / ADTS 帧同步字。
 */
async function isFrameSync(file: fs.promises.FileHandle, offset: number): Promise<boolean> {
  const sync = Buffer.alloc(2);
  const { bytesRead } = await file.read(sync, 0, 2, offset);
  return bytesRead === 2 && sync[0] === 0xff && (sync[1] & 0xe0) === 0xe0;
}

/**
 * offset 处是否为完整 MP4 box：长度必须容纳头部且不超过文件范围，类型为可打印 4CC。
 * 不能仅凭类型判断，短零填充之后的 MPEG 帧数据也可能恰好是可打印字符。
 */
async function isMp4Box(
  file: fs.promises.FileHandle,
  offset: number,
  end: number
): Promise<boolean> {
  const header = Buffer.alloc(8);
  const { bytesRead } = await file.read(header, 0, header.length, offset);
  if (bytesRead !== header.length) return false;
  const size = header.readUInt32BE(0);
  return (
    size >= header.length &&
    size <= end - offset &&
    header.subarray(4).every((byte) => byte >= 0x20 && byte < 0x7f)
  );
}

/**
 * 找出音频数据的范围：跳过文件头的 ID3v2 标签（可能有多个）和文件尾的 APEv2 / ID3v1 标签。
 * 标签之前可能有填充的零字节，随标签一起剥离；最后一个标签之后的填充属于音频部分，原样保留，
 * paddingEnd 是这段填充的结束位置。
 */
async function locateAudio(
  file: fs.promises.FileHandle
): Promise<{ start: number; paddingEnd: number; end: number }> {
  const { size } = await file.stat();

  let start = 0;
  let paddingEnd = 0;
  while (start <= size) {
    paddingEnd = await skipZeroPadding(file, start);
    const tagEnd = await getId3v2End(file, paddingEnd);
    if (tagEnd === null) break;
    // 填充之后的标签头若已损坏，长度不可信，按它跳过会丢掉音频
    if (paddingEnd > start && (tagEnd > size || !(await hasValidId3v2Size(file, paddingEnd)))) {
      break;
    }
    start = tagEnd;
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

  return { start, paddingEnd: Math.min(paddingEnd, end), end };
}

/**
 * ID3v2.3 的年份固定为四位数字：不足四位补零，超出范围则不写，避免整个写入失败。
 */
function toId3v23Year(year: string | undefined): string | null {
  return year && /^\d{1,4}$/.test(year) ? year.padStart(4, '0') : null;
}

/**
 * 把 header 和源文件的 [start, end) 写入 targetPath。
 */
async function writeWithHeader(
  source: fs.promises.FileHandle,
  header: Buffer,
  start: number,
  end: number,
  targetPath: string
): Promise<void> {
  await pipeline(async function* () {
    yield header;
    if (end > start) {
      yield* source.createReadStream({ start, end: end - 1, autoClose: false });
    }
  }, fs.createWriteStream(targetPath));
}

/**
 * 读取文件头的 ID3v2 标签。
 */
async function readId3v2Tag(filePath: string): Promise<Buffer> {
  const file = await fs.promises.open(filePath, 'r');
  try {
    const tagEnd = await getId3v2End(file, 0);
    if (tagEnd === null) throw new Error('Missing ID3v2 tag');
    const tag = await buffer(
      file.createReadStream({ start: 0, end: tagEnd - 1, autoClose: false })
    );
    if (tag.length !== tagEnd) throw new Error('Truncated ID3v2 tag');
    return tag;
  } finally {
    await file.close();
  }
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
    let format: string;
    try {
      const { start, paddingEnd, end } = await locateAudio(source);
      // 填充之后紧接 MPEG 帧时，先略过填充、写好标签再放回：
      // 隔着填充时 music-metadata 要连续两帧才认作音频，且只查找 1 MiB；紧跟标签则一帧即可
      const detachPadding =
        paddingEnd > start &&
        (await isFrameSync(source, paddingEnd)) &&
        !(await isMp4Box(source, start, end));
      const stagedStart = detachPadding ? paddingEnd : start;
      await writeWithHeader(source, EMPTY_ID3V2_TAG, stagedStart, end, stagingPath);

      ({ format } = await mm.updateFile(
        stagingPath,
        { ...patch, date: toId3v23Year(tags.year) },
        { id3Version: 3 }
      ));
      // 扩展名误判时内容可能是 FLAC 等其他格式，前面的空 ID3v2 标签会留在文件里，不能用它覆盖原文件
      if (format !== 'mp3' && format !== 'aac') {
        throw new Error(`Not an MPEG audio file: ${format}`);
      }
      // 标签已写好，把先前略过的填充放回标签与音频之间
      if (detachPadding) {
        await writeWithHeader(source, await readId3v2Tag(stagingPath), start, end, stagingPath);
      }
    } finally {
      // 改名前先关句柄：Windows 上覆盖一个仍被打开的文件会失败
      await source.close();
    }

    // ADTS AAC 不补 ID3v1
    const id3v1 = format === 'mp3' ? buildId3v1Tag(tags) : null;
    if (id3v1) await fs.promises.appendFile(stagingPath, id3v1);

    await fs.promises.rename(stagingPath, filePath);
  } catch (error) {
    await fs.promises.rm(stagingPath, { force: true });
    throw error;
  }
}
