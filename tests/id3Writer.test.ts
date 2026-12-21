import * as fs from 'fs';
import iconv from 'iconv-lite';
import * as mm from 'music-metadata';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  type DownloadTags,
  readEmbeddedLyrics,
  writeDownloadTags
} from '../src/main/modules/downloadMetadata';
import { buildId3v1Tag } from '../src/main/modules/id3Writer';

/** 20 个 MPEG-1 Layer III 帧（128 kbps / 44.1 kHz，每帧 417 字节） */
const AUDIO = Buffer.concat(
  Array.from({ length: 20 }, () => {
    const frame = Buffer.alloc(417);
    frame.set([0xff, 0xfb, 0x90, 0x00]);
    return frame;
  })
);

/** 源站文件自带的 ID3v2.4 标签：一个 TSSE 帧 */
const LEGACY_ID3V2 = Buffer.concat([
  Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0f]),
  Buffer.from('TSSE'),
  Buffer.from([0x00, 0x00, 0x00, 0x05, 0x00, 0x00, 0x03]),
  Buffer.from('Lavf')
]);

const LEGACY_ID3V1 = Buffer.concat([Buffer.from('TAGold title'), Buffer.alloc(128 - 12)]);

const LRC =
  '[offset:+2000]\n{"t":0,"c":[{"tx":"作词: 张三"}]}\n[00:01.00]别来无恙\n[00:05.50]你在心上';

/** 大于 128 字节的封面，确保覆盖 ID3v2.3 32 位大端帧长与 ID3v2.4 syncsafe 帧长的差异 */
const LARGE_COVER = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(300, 0x42),
  Buffer.from([0xff, 0xd9])
]);

const TAGS: DownloadTags = {
  title: '别来无恙',
  artist: '任素汐',
  album: '浮尘几章',
  track: 3,
  year: '2024',
  cover: {
    mime: 'image/jpeg',
    data: LARGE_COVER
  },
  lyrics: LRC
};

const readGbk = (tag: Buffer, start: number, end: number): string =>
  iconv.decode(tag.subarray(start, end), 'gbk').replace(/\0+$/, '');

/** 构造 APEv2 标签（可配置 header 与只读标志） */
function buildApeV2Tag(
  items: Array<{ key: string; value: string; readOnly?: boolean }>,
  options: { withHeader?: boolean; tagReadOnly?: boolean } = {}
): Buffer {
  const { withHeader = true, tagReadOnly = false } = options;
  const itemBuffers = items.map(({ key, value, readOnly }) => {
    const valBuf = Buffer.from(value, 'utf-8');
    const keyBuf = Buffer.from(`${key}\0`, 'ascii');
    const head = Buffer.alloc(8);
    head.writeUInt32LE(valBuf.length, 0);
    head.writeUInt32LE(readOnly ? 1 : 0, 4);
    return Buffer.concat([head, keyBuf, valBuf]);
  });

  const itemsBuf = Buffer.concat(itemBuffers);
  const tagSize = itemsBuf.length + 32; // 不含 header，含 footer
  const baseFlags = (withHeader ? 0x80000000 : 0) | (tagReadOnly ? 1 : 0);

  const makeHeaderOrFooter = (isHeader: boolean): Buffer => {
    const buf = Buffer.alloc(32);
    buf.write('APETAGEX', 0, 8, 'ascii');
    buf.writeUInt32LE(2000, 8);
    buf.writeUInt32LE(tagSize, 12);
    buf.writeUInt32LE(items.length, 16);
    buf.writeUInt32LE((baseFlags | (isHeader ? 0x20000000 : 0)) >>> 0, 20);
    return buf;
  };

  return withHeader
    ? Buffer.concat([makeHeaderOrFooter(true), itemsBuf, makeHeaderOrFooter(false)])
    : Buffer.concat([itemsBuf, makeHeaderOrFooter(false)]);
}

describe('writeDownloadTags for MP3', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'id3-writer-'));
    file = path.join(dir, 'song.tmp');
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('replaces the source tags with ID3v2.3 + ID3v1 and keeps the audio byte-identical', async () => {
    await fs.promises.writeFile(file, Buffer.concat([LEGACY_ID3V2, AUDIO, LEGACY_ID3V1]));

    await writeDownloadTags(file, '.mp3', TAGS);

    const written = await fs.promises.readFile(file);
    expect([...written.subarray(0, 5)]).toEqual([0x49, 0x44, 0x33, 0x03, 0x00]);
    const id3v2Size =
      10 + ((written[6] << 21) | (written[7] << 14) | (written[8] << 7) | written[9]);
    expect(written.subarray(id3v2Size, written.length - 128).equals(AUDIO)).toBe(true);

    const id3v1 = written.subarray(-128);
    expect(id3v1.toString('latin1', 0, 3)).toBe('TAG');
    expect(readGbk(id3v1, 3, 33)).toBe('别来无恙');
    expect(readGbk(id3v1, 33, 63)).toBe('任素汐');
    expect(readGbk(id3v1, 63, 93)).toBe('浮尘几章');
    expect(id3v1.toString('latin1', 93, 97)).toBe('2024');
    expect(id3v1[126]).toBe(3);

    const { common, native } = await mm.parseFile(file, { duration: false });
    expect(Object.keys(native)).toContain('ID3v2.3');
    expect(Object.keys(native)).not.toContain('ID3v2.4');
    expect(common).toMatchObject({
      title: '别来无恙',
      artist: '任素汐',
      albumArtist: '任素汐',
      album: '浮尘几章',
      year: 2024,
      trackNumber: 3
    });
    expect(common.picture?.[0]).toMatchObject({ format: 'image/jpeg', type: 'Cover (front)' });
    expect(Buffer.from(common.picture![0].data).equals(LARGE_COVER)).toBe(true);
    // 完整保留 [offset:...] 与网易云 JSON 词曲行
    expect(await readEmbeddedLyrics(file)).toBe(LRC);
    expect(await fs.promises.readdir(dir)).toEqual(['song.tmp']);
  });

  it('strips trailing read-only APEv2 + ID3v1 tags so stale APEv2 cannot shadow ID3v2', async () => {
    const readOnlyApe = buildApeV2Tag(
      [
        { key: 'Artist', value: 'Stale APE Artist', readOnly: true },
        { key: 'Title', value: 'Stale APE Title', readOnly: true }
      ],
      { withHeader: true, tagReadOnly: true }
    );
    await fs.promises.writeFile(
      file,
      Buffer.concat([LEGACY_ID3V2, AUDIO, readOnlyApe, LEGACY_ID3V1])
    );

    await writeDownloadTags(file, '.mp3', TAGS);

    const written = await fs.promises.readFile(file);
    const id3v2Size =
      10 + ((written[6] << 21) | (written[7] << 14) | (written[8] << 7) | written[9]);
    expect(written.subarray(id3v2Size, written.length - 128).equals(AUDIO)).toBe(true);

    const { common, native } = await mm.parseFile(file, { duration: false });
    expect(native.APEv2).toBeUndefined();
    expect(common.title).toBe('别来无恙');
    expect(common.artist).toBe('任素汐');
  });

  it('strips a 131-byte trailing APEv2 tag without mistaking its header for ID3v1', async () => {
    // header(32) + item(8 + key 'Artist\0'(7) + value(52) = 67) + footer(32) = 131 bytes
    // 距文件尾 128 字节恰好落在 header "APETAGEX" 的 "TAG" 上
    const ape131 = buildApeV2Tag([{ key: 'Artist', value: 'X'.repeat(52) }], { withHeader: true });
    expect(ape131.length).toBe(131);
    await fs.promises.writeFile(file, Buffer.concat([AUDIO, ape131]));

    await writeDownloadTags(file, '.mp3', { title: '밤편지 🌙', artist: 'IU', album: 'Palette' });

    const written = await fs.promises.readFile(file);
    const id3v2Size =
      10 + ((written[6] << 21) | (written[7] << 14) | (written[8] << 7) | written[9]);
    expect(written.subarray(id3v2Size).equals(AUDIO)).toBe(true);
    const { common, native } = await mm.parseFile(file, { duration: false });
    expect(native.APEv2).toBeUndefined();
    expect(common.title).toBe('밤편지 🌙');
    expect(common.artist).toBe('IU');
  });

  it('handles non-standard ID3v2.3 reserved flag bit 0x10 without dropping audio bytes', async () => {
    // ID3v2.3 头部第 5 字节 0x10 是保留位，不代表 10 字节 footer
    const nonStandardV23 = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x10, 0x00, 0x00, 0x00, 0x0f]),
      Buffer.from('TSSE'),
      Buffer.from([0x00, 0x00, 0x00, 0x05, 0x00, 0x00, 0x00]),
      Buffer.from('Lavf')
    ]);
    await fs.promises.writeFile(file, Buffer.concat([nonStandardV23, AUDIO]));

    await writeDownloadTags(file, '.mp3', { title: '밤편지', artist: 'IU', album: 'Palette' });

    const written = await fs.promises.readFile(file);
    const id3v2Size =
      10 + ((written[6] << 21) | (written[7] << 14) | (written[8] << 7) | written[9]);
    expect(written.subarray(id3v2Size).equals(AUDIO)).toBe(true);
  });

  it('strips NUL characters and ignores empty cover buffers', async () => {
    await fs.promises.writeFile(file, AUDIO);

    await writeDownloadTags(file, '.mp3', {
      title: '歌\0名',
      artist: '歌\0手',
      album: '专\0辑',
      lyrics: '[00:01.00]第一\0句',
      cover: { mime: 'image/jpeg', data: Buffer.alloc(0) }
    });

    const { common } = await mm.parseFile(file, { duration: false });
    expect(common.title).toBe('歌名');
    expect(common.artist).toBe('歌手');
    expect(common.album).toBe('专辑');
    expect(common.picture).toBeUndefined();
    expect(await readEmbeddedLyrics(file)).toBe('[00:01.00]第一句');
  });

  it('keeps padding between the source tag and the first MPEG frame', async () => {
    const padded = Buffer.concat([Buffer.alloc(1044), AUDIO]);
    await fs.promises.writeFile(file, Buffer.concat([LEGACY_ID3V2, padded]));

    await writeDownloadTags(file, '.mp3', { title: '밤편지', artist: 'IU', album: 'Palette' });

    const written = await fs.promises.readFile(file);
    const id3v2Size =
      10 + ((written[6] << 21) | (written[7] << 14) | (written[8] << 7) | written[9]);
    expect(written.subarray(id3v2Size).equals(padded)).toBe(true);
  });

  it('writes the year as TYER and keeps a slash in the artist name', async () => {
    await fs.promises.writeFile(file, AUDIO);

    await writeDownloadTags(file, '.mp3', {
      title: 'T.N.T.',
      artist: 'AC/DC',
      album: 'T.N.T.',
      year: '1975'
    });

    const { common, native } = await mm.parseFile(file, { duration: false, id3v23Separator: '' });
    const frames = native['ID3v2.3'].map(({ id }) => id);
    expect(frames).toContain('TYER');
    expect(frames).not.toContain('TDRC');
    expect(common.artist).toBe('AC/DC');
    expect(common.year).toBe(1975);
  });

  it('strips source tags separated by zero padding, whatever their version', async () => {
    const padding = Buffer.alloc(64);
    const id3v24 = Buffer.from(LEGACY_ID3V2);
    id3v24[3] = 4;
    await fs.promises.writeFile(
      file,
      Buffer.concat([LEGACY_ID3V2, padding, id3v24, padding, AUDIO])
    );

    await writeDownloadTags(file, '.mp3', { title: '밤편지', artist: 'IU', album: 'Palette' });

    const written = await fs.promises.readFile(file);
    const id3v2Size =
      10 + ((written[6] << 21) | (written[7] << 14) | (written[8] << 7) | written[9]);
    expect(written.subarray(id3v2Size).equals(Buffer.concat([padding, AUDIO]))).toBe(true);
    expect((await mm.parseFile(file, { duration: false })).common.title).toBe('밤편지');
  });

  it('strips a source tag which follows leading zero padding', async () => {
    const padding = Buffer.alloc(64);
    await fs.promises.writeFile(file, Buffer.concat([padding, LEGACY_ID3V2, padding, AUDIO]));

    await writeDownloadTags(file, '.mp3', { title: '밤편지', artist: 'IU', album: 'Palette' });

    const written = await fs.promises.readFile(file);
    const id3v2Size =
      10 + ((written[6] << 21) | (written[7] << 14) | (written[8] << 7) | written[9]);
    expect(written.subarray(id3v2Size).equals(Buffer.concat([padding, AUDIO]))).toBe(true);
    const { common, native } = await mm.parseFile(file, { duration: false });
    expect(Object.keys(native)).toEqual(['ID3v2.3']);
    expect(common.title).toBe('밤편지');
  });

  describe.each([
    ['a single MPEG frame', AUDIO.subarray(0, 417)],
    [
      'a single MPEG frame with printable side information',
      Buffer.concat([Buffer.from([0xff, 0xfb, 0x40, 0x40]), Buffer.alloc(178, 0x41)])
    ],
    [
      'free-format MPEG audio with printable payload',
      Buffer.concat(
        Array.from({ length: 5 }, () =>
          Buffer.concat([Buffer.from([0xff, 0xfb, 0x00, 0x64]), Buffer.alloc(496, 0x41)])
        )
      )
    ],
    [
      'free-format MPEG audio',
      Buffer.concat(
        Array.from({ length: 5 }, () =>
          Buffer.concat([Buffer.from([0xff, 0xfb, 0x00, 0x64]), Buffer.alloc(496)])
        )
      )
    ]
  ])('%s behind zero padding', (_, audio) => {
    it.each([1, 2, 3, 4, 64, 70000])('is tagged with %d bytes of padding', async (padding) => {
      const padded = Buffer.concat([Buffer.alloc(padding), audio]);
      for (const sourceTag of [Buffer.alloc(0), LEGACY_ID3V2]) {
        await fs.promises.writeFile(file, Buffer.concat([sourceTag, padded]));

        await writeDownloadTags(file, '.mp3', TAGS);

        const written = await fs.promises.readFile(file);
        const id3v2Size =
          10 + ((written[6] << 21) | (written[7] << 14) | (written[8] << 7) | written[9]);
        expect(written.subarray(id3v2Size, -128).equals(padded)).toBe(true);
        expect((await mm.parseFile(file, { duration: false })).common.title).toBe(TAGS.title);
      }
    });
  });

  it.each([
    ['missing', 0, Buffer.alloc(0)],
    ['missing', 64, Buffer.alloc(0)],
    ['present', 0, Buffer.from([0x33, 0x44, 0x49, 4, 0, 0x10, 0, 0, 0, 10])],
    ['present', 64, Buffer.from([0x33, 0x44, 0x49, 4, 0, 0x10, 0, 0, 0, 10])]
  ])('keeps all audio when the ID3v2.4 footer is %s, behind %d zeros', async (_, zeros, footer) => {
    const header = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0x10, 0, 0, 0, 10]);
    await fs.promises.writeFile(
      file,
      Buffer.concat([Buffer.alloc(zeros), header, Buffer.alloc(10), footer, AUDIO])
    );

    await writeDownloadTags(file, '.mp3', TAGS);

    const written = await fs.promises.readFile(file);
    const id3v2Size =
      10 + ((written[6] << 21) | (written[7] << 14) | (written[8] << 7) | written[9]);
    expect(written.subarray(id3v2Size, -128).equals(AUDIO)).toBe(true);
  });

  it('refuses an M4A whose first box size looks like an MPEG frame sync', async () => {
    const source = Buffer.alloc(0xfffc + 8);
    source.writeUInt32BE(0xfffc, 0);
    source.write('free', 4, 'latin1');
    source.writeUInt32BE(8, 0xfffc);
    source.write('moov', 0xfffc + 4, 'latin1');
    await fs.promises.writeFile(file, source);

    await expect(writeDownloadTags(file, '.mp3', TAGS)).rejects.toThrow();

    expect((await fs.promises.readFile(file)).equals(source)).toBe(true);
  });

  it.each([64, 70000])(
    'drops no audio when a malformed ID3 header follows %d bytes of padding',
    async (padding) => {
      // 长度字节的最高位为 1；忽略它会得到 770，跳过的范围落在音频里
      const malformed = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0x80, 0x80, 0x86, 0x82]);
      const source = Buffer.concat([Buffer.alloc(padding), malformed, AUDIO]);
      await fs.promises.writeFile(file, source);

      await expect(writeDownloadTags(file, '.mp3', TAGS)).rejects.toThrow();

      expect((await fs.promises.readFile(file)).equals(source)).toBe(true);
      expect(await fs.promises.readdir(dir)).toEqual(['song.tmp']);
    }
  );

  it.each([
    ['no source tag', Buffer.alloc(0)],
    ['a source tag', LEGACY_ID3V2]
  ])('keeps more than 1 MiB of padding before the audio, with %s', async (_, sourceTag) => {
    const padded = Buffer.concat([Buffer.alloc(1024 * 1024 + 4096), AUDIO]);
    await fs.promises.writeFile(file, Buffer.concat([sourceTag, padded, LEGACY_ID3V1]));

    await writeDownloadTags(file, '.mp3', TAGS);

    const written = await fs.promises.readFile(file);
    const id3v2Size =
      10 + ((written[6] << 21) | (written[7] << 14) | (written[8] << 7) | written[9]);
    expect(written.subarray(id3v2Size, -128).equals(padded)).toBe(true);
    expect(readGbk(written.subarray(-128), 3, 33)).toBe('别来无恙');
    const { common } = await mm.parseFile(file, { duration: false });
    expect(common.title).toBe('别来无恙');
    expect(await fs.promises.readdir(dir)).toEqual(['song.tmp']);
  });

  it.each([
    ['24', 24],
    ['12024', undefined]
  ])('keeps the other tags when the year is %s', async (year, expected) => {
    await fs.promises.writeFile(file, AUDIO);

    await writeDownloadTags(file, '.mp3', { title: 'T', artist: 'A', album: 'B', year });

    const { native } = await mm.parseFile(file, { duration: false });
    const frames = native['ID3v2.3'];
    expect(frames.find(({ id }) => id === 'TIT2')?.value).toBe('T');
    const tyer = frames.find(({ id }) => id === 'TYER')?.value;
    expect(tyer === undefined ? undefined : Number(tyer)).toBe(expected);
  });

  it('omits ID3v1 when the title has no GBK representation', async () => {
    await fs.promises.writeFile(file, AUDIO);

    await writeDownloadTags(file, '.mp3', { title: '밤편지 🌙', artist: 'IU', album: 'Palette' });

    const written = await fs.promises.readFile(file);
    expect(written.subarray(-AUDIO.length).equals(AUDIO)).toBe(true);
    const { common } = await mm.parseFile(file, { duration: false });
    expect(common.title).toBe('밤편지 🌙');
  });

  it('leaves the file untouched when the existing ID3v2 tag claims more bytes than the file has', async () => {
    const truncated = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x7f, 0x7f, 0x7f]),
      AUDIO
    ]);
    await fs.promises.writeFile(file, truncated);

    await expect(writeDownloadTags(file, '.mp3', TAGS)).rejects.toThrow(
      'ID3v2 tag exceeds file size'
    );

    expect((await fs.promises.readFile(file)).equals(truncated)).toBe(true);
    expect(await fs.promises.readdir(dir)).toEqual(['song.tmp']);
  });
});

describe('buildId3v1Tag', () => {
  it('truncates long fields on a character boundary', () => {
    // 每个汉字在 GBK 里占 2 字节，前面的 1 个 ASCII 字符让 30 字节的边界落在汉字中间
    const tag = buildId3v1Tag({ title: `A${'山'.repeat(20)}`, artist: '草东没有派对', album: '' });

    expect(readGbk(tag!, 3, 33)).toBe(`A${'山'.repeat(14)}`);
    expect(readGbk(tag!, 33, 63)).toBe('草东没有派对');
  });
});
