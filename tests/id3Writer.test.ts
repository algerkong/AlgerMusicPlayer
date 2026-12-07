import * as fs from 'fs';
import iconv from 'iconv-lite';
import * as mm from 'music-metadata';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type DownloadTags, readEmbeddedLyrics } from '../src/main/modules/downloadMetadata';
import { buildId3v1Tag, writeMp3Tags } from '../src/main/modules/id3Writer';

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

const LRC = '[00:01.00]别来无恙\n[00:05.50]你在心上';

const TAGS: DownloadTags = {
  title: '别来无恙',
  artist: '任素汐',
  album: '浮尘几章',
  track: 3,
  year: '2024',
  cover: {
    mime: 'image/jpeg',
    data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9])
  },
  lyrics: LRC
};

const readGbk = (tag: Buffer, start: number, end: number): string =>
  iconv.decode(tag.subarray(start, end), 'gbk').replace(/\0+$/, '');

describe('writeMp3Tags', () => {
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

    await writeMp3Tags(file, TAGS);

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
    expect(Buffer.from(common.picture![0].data).equals(TAGS.cover!.data)).toBe(true);
    // USLT 里的 LRC 读回时按毫秒时间轴重新生成，时间不变
    expect(await readEmbeddedLyrics(file)).toBe('[00:01.000]别来无恙\n[00:05.500]你在心上');
    expect(await fs.promises.readdir(dir)).toEqual(['song.tmp']);
  });

  it('omits ID3v1 when the title has no GBK representation', async () => {
    await fs.promises.writeFile(file, AUDIO);

    await writeMp3Tags(file, { title: '밤편지', artist: 'IU', album: 'Palette' });

    const written = await fs.promises.readFile(file);
    expect(written.subarray(-AUDIO.length).equals(AUDIO)).toBe(true);
    const { common } = await mm.parseFile(file, { duration: false });
    expect(common.title).toBe('밤편지');
  });

  it('leaves the file untouched when the existing ID3v2 tag claims more bytes than the file has', async () => {
    const truncated = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x7f, 0x7f, 0x7f]),
      AUDIO
    ]);
    await fs.promises.writeFile(file, truncated);

    await expect(writeMp3Tags(file, TAGS)).rejects.toThrow('ID3v2 tag exceeds file size');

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
