import * as fs from 'fs';
import * as mm from 'music-metadata';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  type DownloadTags,
  MP3_WRITE_OPTIONS,
  readEmbeddedLyrics,
  toTagPatch
} from '../src/main/modules/downloadMetadata';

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

const syncsafe = (bytes: Buffer, offset: number): number =>
  ((bytes[offset] & 0x7f) << 21) |
  ((bytes[offset + 1] & 0x7f) << 14) |
  ((bytes[offset + 2] & 0x7f) << 7) |
  (bytes[offset + 3] & 0x7f);

/** 列出 ID3v2.4 标签里的帧：帧 ID 与文本编码字节 */
function listFrames(tag: Buffer): Array<{ id: string; encoding: number }> {
  const frames: Array<{ id: string; encoding: number }> = [];
  let offset = 10;
  const end = 10 + syncsafe(tag, 6);
  while (offset + 10 <= end && tag[offset] !== 0) {
    const size = syncsafe(tag, offset + 4);
    frames.push({ id: tag.toString('latin1', offset, offset + 4), encoding: tag[offset + 10] });
    offset += 10 + size;
  }
  return frames;
}

describe('MP3 tag writing (#793)', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mp3-tags-'));
    file = path.join(dir, 'song.tmp');
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('writes UTF-16 text frames, drops the source tags and keeps the audio byte-identical', async () => {
    await fs.promises.writeFile(file, Buffer.concat([LEGACY_ID3V2, AUDIO, LEGACY_ID3V1]));

    await mm.updateFile(file, toTagPatch(TAGS), MP3_WRITE_OPTIONS);

    const written = await fs.promises.readFile(file);
    expect(written.toString('latin1', 0, 3)).toBe('ID3');
    const tagSize = 10 + syncsafe(written, 6);
    // 旧 ID3v1 被丢弃，音频数据原样保留在新标签之后
    expect(written.subarray(tagSize).equals(AUDIO)).toBe(true);

    const frames = listFrames(written.subarray(0, tagSize));
    const textFrames = frames.filter(
      (frame) => frame.id.startsWith('T') || frame.id === 'USLT' || frame.id === 'SYLT'
    );
    expect(textFrames.map((frame) => frame.id)).toEqual(
      expect.arrayContaining(['TIT2', 'TPE1', 'TALB'])
    );
    // 0x01 = UTF-16 带 BOM；不能是 0x03（UTF-8）
    for (const frame of textFrames) {
      expect(frame, frame.id).toMatchObject({ encoding: 0x01 });
    }
    expect(frames.some((frame) => frame.encoding === 0x03)).toBe(false);

    const { common, native } = await mm.parseFile(file, { duration: false });
    // LRC 原样存进 USLT，时间轴不丢
    expect(native['ID3v2.4'].find((tag) => tag.id === 'USLT')?.value).toMatchObject({
      text: LRC
    });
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
    // 读回时按毫秒时间轴重建 LRC
    expect(await readEmbeddedLyrics(file)).toBe('[00:01.000]别来无恙\n[00:05.500]你在心上');
    expect(await fs.promises.readdir(dir)).toEqual(['song.tmp']);
  });

  it('keeps characters outside the BMP and non-Chinese scripts intact', async () => {
    await fs.promises.writeFile(file, AUDIO);

    await mm.updateFile(
      file,
      toTagPatch({ title: '밤편지 🌙', artist: 'IU', album: 'Palette' }),
      MP3_WRITE_OPTIONS
    );

    const { common } = await mm.parseFile(file, { duration: false });
    expect(common.title).toBe('밤편지 🌙');
    expect((await fs.promises.readFile(file)).subarray(-AUDIO.length).equals(AUDIO)).toBe(true);
  });
});
