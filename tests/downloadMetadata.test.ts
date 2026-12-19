import * as fs from 'fs';
import * as mm from 'music-metadata';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildDownloadTags,
  compressOversizedCover,
  COVER_JPEG_QUALITY,
  type CoverImageCodec,
  detectAudioExtensionFromMetadata,
  extractLyricsText,
  getDownloadArtistNames,
  MAX_COVER_DIMENSION,
  MAX_COVER_SIZE_BYTES,
  readEmbeddedLyrics,
  type ResizableCoverImage,
  toTagPatch,
  writeDownloadTags
} from '../src/main/modules/downloadMetadata';

const lyricsTag = (tag: Partial<mm.ILyricsTag>): mm.ILyricsTag => ({
  contentType: 1,
  timeStampFormat: 0,
  syncText: [],
  ...tag
});

const SAMPLE_JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(200, 0x11),
  Buffer.from([0xff, 0xd9])
]);

/** 最小合法 FLAC 文件（fLaC + 34 字节 STREAMINFO + 4 字节伪音频数据） */
function makeMinimalFlac(prefix: Buffer = Buffer.alloc(0)): Buffer {
  const streamInfo = Buffer.alloc(34);
  streamInfo.writeUInt16BE(4096, 0); // min block size
  streamInfo.writeUInt16BE(4096, 2); // max block size
  // sample rate 44100 (20 bits) | channels-1=1 (3 bits) | bps-1=15 (5 bits) | total samples high 4 bits = 0
  streamInfo[10] = 0x0a;
  streamInfo[11] = 0xc4;
  streamInfo[12] = 0x42;
  streamInfo[13] = 0xf0;
  const header = Buffer.from([0x80, 0x00, 0x00, 34]); // lastBlock=1, type=0 (STREAMINFO), length=34
  return Buffer.concat([
    prefix,
    Buffer.from('fLaC'),
    header,
    streamInfo,
    Buffer.from([0xff, 0xf8, 0x69, 0x00])
  ]);
}

/** 最小合法 WAV 文件（RIFF WAVE + fmt + data） */
function makeMinimalWav(extraChunks: Buffer[] = []): Buffer {
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 4, 'ascii');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8); // PCM
  fmt.writeUInt16LE(2, 10); // channels
  fmt.writeUInt32LE(44100, 12); // sampleRate
  fmt.writeUInt32LE(44100 * 4, 16); // byteRate
  fmt.writeUInt16LE(4, 20); // blockAlign
  fmt.writeUInt16LE(16, 22); // bitsPerSample

  const data = Buffer.alloc(16);
  data.write('data', 0, 4, 'ascii');
  data.writeUInt32LE(8, 4);

  const body = Buffer.concat([Buffer.from('WAVE'), fmt, data, ...extraChunks]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 4, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

/** 最小合法 ADTS AAC 文件（4 帧，每帧 16 字节） */
function makeMinimalAdtsAac(): Buffer {
  const frameLen = 16;
  const frame = Buffer.alloc(frameLen);
  // syncword 0xFFF, ID=0 (MPEG-4), layer=00, protection_absent=1
  frame[0] = 0xff;
  frame[1] = 0xf1;
  // profile=01 (AAC LC), sampling_freq_idx=0100 (44.1kHz), private=0, channel_cfg=010 (stereo)
  frame[2] = 0x50;
  frame[3] = 0x80 | ((frameLen >> 11) & 0x03);
  frame[4] = (frameLen >> 3) & 0xff;
  frame[5] = ((frameLen & 0x07) << 5) | 0x1f;
  frame[6] = 0xfc;
  return Buffer.concat(Array.from({ length: 4 }, () => Buffer.from(frame)));
}

/** 最小合法 MP4/M4A 文件（ftyp + moov(mvhd) + mdat） */
function makeAtom(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, 4, 'ascii');
  return Buffer.concat([head, payload]);
}

function makeMinimalM4a(): Buffer {
  const ftypPayload = Buffer.concat([
    Buffer.from('M4A ', 'ascii'),
    Buffer.alloc(4),
    Buffer.from('M4A isom', 'ascii')
  ]);
  const ftyp = makeAtom('ftyp', ftypPayload);
  const mdat = makeAtom('mdat', Buffer.alloc(16));

  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt32BE(1000, 12); // timescale
  mvhdPayload.writeUInt32BE(1000, 16); // duration
  mvhdPayload.writeUInt32BE(0x00010000, 20); // rate 1.0
  mvhdPayload.writeUInt16BE(0x0100, 24); // volume 1.0
  mvhdPayload.writeUInt32BE(0x00010000, 36); // matrix
  mvhdPayload.writeUInt32BE(0x00010000, 52);
  mvhdPayload.writeUInt32BE(0x40000000, 68);
  mvhdPayload.writeUInt32BE(2, 96); // next_track_ID

  const stcoPayload = Buffer.alloc(12);
  stcoPayload.writeUInt32BE(1, 4); // entry_count = 1
  stcoPayload.writeUInt32BE(ftyp.length + 8, 8); // mdat payload offset
  const trak = makeAtom(
    'trak',
    makeAtom('mdia', makeAtom('minf', makeAtom('stbl', makeAtom('stco', stcoPayload))))
  );

  const moov = makeAtom('moov', Buffer.concat([makeAtom('mvhd', mvhdPayload), trak]));
  return Buffer.concat([ftyp, mdat, moov]);
}

/** 源站旧 ID3v2.3 标签 */
function makeLegacyId3v23Tag(): Buffer {
  const text = Buffer.from('\0Old Title', 'latin1');
  const frameHeader = Buffer.alloc(10);
  frameHeader.write('TIT2', 0, 4, 'latin1');
  frameHeader.writeUInt32BE(text.length, 4);
  const body = Buffer.concat([frameHeader, text]);
  const header = Buffer.alloc(10);
  header.write('ID3', 0, 3, 'latin1');
  header[3] = 0x03;
  header[9] = body.length;
  return Buffer.concat([header, body]);
}

describe('extractLyricsText', () => {
  it('rebuilds LRC from millisecond-synced lyrics so the time axis survives', () => {
    const lyrics = [
      lyricsTag({
        timeStampFormat: 2,
        text: '第一行\nline one\n第二行',
        syncText: [
          { timestamp: 1000, text: '第一行' },
          { timestamp: 1000, text: 'line one' },
          { timestamp: 62500, text: '第二行' }
        ]
      })
    ];

    expect(extractLyricsText(lyrics)).toBe(
      '[00:01.000]第一行\n[00:01.000]line one\n[01:02.500]第二行'
    );
  });

  it('preserves [offset:...] and NetEase JSON lines from native LRC tags under music-metadata 13', () => {
    const rawLrc =
      '[offset:+2000]\n{"t":0,"c":[{"tx":"作词: 张三"}]}\n[00:05.00]第一句\n无时间戳备注';
    const parsedLyrics = [
      lyricsTag({
        timeStampFormat: 2,
        text: '{"t":0,"c":[{"tx":"作词: 张三"}]}\n第一句\n无时间戳备注',
        syncText: [{ timestamp: 5000, text: '第一句' }]
      })
    ];
    const native: mm.INativeTags = {
      'ID3v2.3': [{ id: 'USLT', value: { language: 'chi', descriptor: '', text: rawLrc } }]
    };

    expect(extractLyricsText(parsedLyrics, native)).toBe(rawLrc);
  });

  it('prefers timed SYLT over plain-text USLT when native USLT has no timestamps', () => {
    const lyrics = [
      lyricsTag({ text: 'plain line' }),
      lyricsTag({
        timeStampFormat: 2,
        text: 'synced line',
        syncText: [{ timestamp: 1500, text: 'synced line' }]
      })
    ];
    const native: mm.INativeTags = {
      'ID3v2.3': [{ id: 'USLT', value: { text: 'plain line' } }]
    };

    expect(extractLyricsText(lyrics, native)).toBe('[00:01.500]synced line');
  });

  it('returns unsynchronized text verbatim, including LRC stored in USLT', () => {
    const lrc = '[00:01.00]第一行\n[00:02.50]第二行';
    expect(extractLyricsText([lyricsTag({ text: lrc })])).toBe(lrc);
  });

  it('falls back to plain text when timestamps are not in milliseconds', () => {
    const lyrics = [
      lyricsTag({
        timeStampFormat: 1,
        text: 'a\nb',
        syncText: [
          { timestamp: 10, text: 'a' },
          { timestamp: 20, text: 'b' }
        ]
      })
    ];

    expect(extractLyricsText(lyrics)).toBe('a\nb');
  });

  it('skips empty entries and returns null when nothing is embedded', () => {
    expect(extractLyricsText([lyricsTag({ text: '' }), lyricsTag({ text: 'x' })])).toBe('x');
    expect(extractLyricsText([lyricsTag({ text: '' })])).toBeNull();
    expect(extractLyricsText(undefined)).toBeNull();
  });
});

describe('buildDownloadTags & toTagPatch', () => {
  it('strips NUL characters, filters publishTime=0, uint16-overflow track, and empty cover', () => {
    const artistNames = getDownloadArtistNames({
      ar: [{ name: '歌手\0A' }, { name: '歌手B' }]
    });
    expect(artistNames).toBe('歌手A、歌手B');

    const tags = buildDownloadTags(
      {
        name: '歌\0名',
        no: 70000,
        publishTime: 0,
        al: { name: '专\0辑' }
      },
      artistNames,
      'fallback',
      Buffer.alloc(0),
      '[00:01.00]歌\0词'
    );

    expect(tags).toEqual({
      title: '歌名',
      artist: '歌手A、歌手B',
      album: '专辑',
      track: undefined,
      year: undefined,
      cover: undefined,
      lyrics: '[00:01.00]歌词'
    });

    const patch = toTagPatch(tags);
    expect(patch).toEqual({
      title: '歌名',
      artist: '歌手A、歌手B',
      albumArtist: '歌手A、歌手B',
      album: '专辑',
      track: null,
      date: null,
      picture: null,
      lyrics: { language: 'chi', text: '[00:01.00]歌词' }
    });
  });

  it('clears trackTotal explicitly when writing a valid track number', () => {
    const tags = buildDownloadTags(
      { name: 'Song', no: 3, publishTime: Date.UTC(2024, 5, 1) },
      'Artist',
      'Song',
      SAMPLE_JPEG,
      ''
    );

    expect(tags.year).toBe('2024');
    expect(tags.track).toBe(3);

    const patch = toTagPatch(tags);
    expect(patch.track).toEqual({ no: 3, of: null });
    expect(patch.lyrics).toBeNull();
    expect(patch.date).toBe('2024');
  });
});

describe('detectAudioExtensionFromMetadata', () => {
  it('distinguishes MP4/M4A and ADTS AAC from MP3 accurately', () => {
    expect(detectAudioExtensionFromMetadata('M4A/isom/iso2', 'MPEG-4/AAC')).toBe('.m4a');
    expect(detectAudioExtensionFromMetadata('MPEG-4', 'MPEG-4/AAC')).toBe('.m4a');
    expect(detectAudioExtensionFromMetadata('ADTS/MPEG-4', 'AAC')).toBe('.aac');
    expect(detectAudioExtensionFromMetadata('ADTS/MPEG-2', 'AAC')).toBe('.aac');
    expect(detectAudioExtensionFromMetadata('MPEG', 'MPEG 1 Layer 3')).toBe('.mp3');
    expect(detectAudioExtensionFromMetadata('Ogg', 'FLAC')).toBe('.ogg');
    expect(detectAudioExtensionFromMetadata('Ogg', 'Opus')).toBe('.ogg');
    expect(detectAudioExtensionFromMetadata('FLAC', 'FLAC')).toBe('.flac');
    expect(detectAudioExtensionFromMetadata('WAVE', 'PCM')).toBe('.wav');
    expect(detectAudioExtensionFromMetadata('ASF/audio', 'WMA')).toBe('.wma');
    expect(detectAudioExtensionFromMetadata("Monkey's Audio", "Monkey's Audio")).toBe('.ape');
    expect(detectAudioExtensionFromMetadata('', '', 'flac')).toBe('.flac');
  });
});

describe('writeDownloadTags across containers', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'download-tags-'));
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('writes FLAC tags via music-metadata, strips leading ID3 and preserves LRC offset', async () => {
    const flacPath = path.join(dir, 'track.flac');
    await fs.promises.writeFile(flacPath, makeMinimalFlac(makeLegacyId3v23Tag()));

    const rawLrc = '[offset:+1500]\n[00:02.00]晴天';
    await writeDownloadTags(flacPath, '.flac', {
      title: '晴天',
      artist: '周杰伦',
      album: '叶惠美',
      track: 3,
      year: '2003',
      cover: { mime: 'image/jpeg', data: SAMPLE_JPEG },
      lyrics: rawLrc
    });

    const written = await fs.promises.readFile(flacPath);
    // 非法前导 ID3 已剥离，文件直接以 fLaC 开头
    expect(written.subarray(0, 4).toString('ascii')).toBe('fLaC');

    const { common } = await mm.parseFile(flacPath, { duration: false });
    expect(common).toMatchObject({
      title: '晴天',
      artist: '周杰伦',
      albumArtist: '周杰伦',
      album: '叶惠美',
      year: 2003,
      trackNumber: 3
    });
    expect(common.picture?.[0]?.format).toBe('image/jpeg');
    expect(Buffer.from(common.picture![0].data).equals(SAMPLE_JPEG)).toBe(true);
    expect(await readEmbeddedLyrics(flacPath)).toBe(rawLrc);
  });

  it('clears stale trackTotal, cover and lyrics on M4A and ignores overflowing track numbers', async () => {
    const m4aPath = path.join(dir, 'track.m4a');
    await fs.promises.writeFile(m4aPath, makeMinimalM4a());

    // 先写入源站旧标签（含 track 1/12、旧封面、旧歌词、旧年份）
    await mm.updateFile(m4aPath, {
      title: 'Old',
      artist: 'Old Artist',
      album: 'Old Album',
      track: { no: 1, of: 12 },
      date: '2010',
      picture: [{ type: 'Cover (front)', format: 'image/jpeg', data: SAMPLE_JPEG }],
      lyrics: '[00:01.00]Old lyrics'
    });

    // 再写入新标签：track=3 且无封面、无歌词、无年份
    await writeDownloadTags(m4aPath, '.m4a', {
      title: 'New',
      artist: 'New Artist',
      album: 'New Album',
      track: 3
    });

    const { common } = await mm.parseFile(m4aPath, { duration: false });
    expect(common.title).toBe('New');
    expect(common.artist).toBe('New Artist');
    expect(common.albumArtist).toBe('New Artist');
    expect(common.trackNumber).toBe(3);
    expect(common.trackTotal).toBeUndefined();
    expect(common.year).toBeUndefined();
    expect(common.picture).toBeUndefined();
    expect(await readEmbeddedLyrics(m4aPath)).toBeNull();

    // 超出 uint16 的音轨号在 toTagPatch 兜底过滤，不会导致写入失败
    await writeDownloadTags(m4aPath, '.m4a', {
      title: 'Safe',
      artist: 'Artist',
      album: 'Album',
      track: 70000
    });
    const afterOverflow = await mm.parseFile(m4aPath, { duration: false });
    expect(afterOverflow.common.title).toBe('Safe');
    expect(afterOverflow.common.trackNumber).toBeUndefined();
  });

  it('replaces legacy ID3v2.3 tags on WAV with UTF-16 ID3v2.4 and chi USLT language', async () => {
    const wavPath = path.join(dir, 'track.wav');
    const legacyId3 = makeLegacyId3v23Tag();
    const id3ChunkHead = Buffer.alloc(8);
    id3ChunkHead.write('id3 ', 0, 4, 'ascii');
    id3ChunkHead.writeUInt32LE(legacyId3.length, 4);
    const id3Chunk = Buffer.concat([
      id3ChunkHead,
      legacyId3,
      legacyId3.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0)
    ]);
    await fs.promises.writeFile(wavPath, makeMinimalWav([id3Chunk]));

    await writeDownloadTags(wavPath, '.wav', {
      title: '无损测试',
      artist: '歌手',
      album: '专辑',
      lyrics: '[00:01.00]测试歌词'
    });

    const { common, native } = await mm.parseFile(wavPath, { duration: false });
    expect(common.title).toBe('无损测试');
    expect(common.artist).toBe('歌手');
    expect(native['ID3v2.4']?.find((t) => t.id === 'USLT')?.value).toMatchObject({
      language: 'chi',
      text: '[00:01.00]测试歌词'
    });
    expect(await readEmbeddedLyrics(wavPath)).toBe('[00:01.00]测试歌词');
  });

  it('replaces legacy ID3v2.3 and strips trailing ID3v1 on ADTS AAC', async () => {
    const aacPath = path.join(dir, 'track.aac');
    const legacyId3v1 = Buffer.concat([Buffer.from('TAGold aac'), Buffer.alloc(128 - 10)]);
    await fs.promises.writeFile(
      aacPath,
      Buffer.concat([makeLegacyId3v23Tag(), makeMinimalAdtsAac(), legacyId3v1])
    );

    await writeDownloadTags(aacPath, '.aac', {
      title: 'AAC 歌曲',
      artist: 'AAC 歌手',
      album: 'AAC 专辑',
      lyrics: '[00:03.00]AAC 歌词'
    });

    const { common, native } = await mm.parseFile(aacPath, { duration: false });
    expect(native.ID3v1).toBeUndefined();
    expect(common.title).toBe('AAC 歌曲');
    expect(common.artist).toBe('AAC 歌手');
    expect(await readEmbeddedLyrics(aacPath)).toBe('[00:03.00]AAC 歌词');
  });

  it('retries without ID3 options if a non-ID3 container is misclassified as .aac', async () => {
    const m4aPath = path.join(dir, 'misclassified.aac');
    await fs.promises.writeFile(m4aPath, makeMinimalM4a());

    await writeDownloadTags(m4aPath, '.aac', {
      title: 'Fallback Title',
      artist: 'Fallback Artist',
      album: 'Fallback Album'
    });

    const { common } = await mm.parseFile(m4aPath, { duration: false });
    expect(common.title).toBe('Fallback Title');
    expect(common.artist).toBe('Fallback Artist');
  });

  it.each([
    ['M4A', makeMinimalM4a()],
    ['FLAC', makeMinimalFlac()]
  ])('rejects a %s file misclassified as .mp3 and leaves it untouched', async (_, content) => {
    const filePath = path.join(dir, 'misclassified.mp3');
    await fs.promises.writeFile(filePath, content);

    await expect(
      writeDownloadTags(filePath, '.mp3', { title: 'T', artist: 'A', album: 'B' })
    ).rejects.toThrow();

    expect((await fs.promises.readFile(filePath)).equals(content)).toBe(true);
    expect(await fs.promises.readdir(dir)).toEqual(['misclassified.mp3']);
  });
});

describe('compressOversizedCover (#462)', () => {
  const createMockCodec = (config: {
    empty?: boolean;
    size?: { width: number; height: number };
    jpegOutput?: Buffer;
    throwOnDecode?: boolean;
  }) => {
    const resizeSpy = vi.fn();
    const toJpegSpy = vi.fn(() => config.jpegOutput ?? SAMPLE_JPEG);
    const makeImage = (): ResizableCoverImage => ({
      isEmpty: () => config.empty ?? false,
      getSize: () => config.size ?? { width: 3200, height: 2400 },
      resize: (opts) => {
        resizeSpy(opts);
        return makeImage();
      },
      toJPEG: (quality) => toJpegSpy(quality)
    });

    const createFromBuffer = vi.fn((_buffer: Buffer) => {
      if (config.throwOnDecode) {
        throw new Error('decode failed');
      }
      return makeImage();
    });

    const codec: CoverImageCodec = { createFromBuffer };
    return { codec, createFromBuffer, resizeSpy, toJpegSpy };
  };

  it('returns null for empty cover buffer without invoking codec', () => {
    const { codec, createFromBuffer } = createMockCodec({});
    expect(compressOversizedCover(Buffer.alloc(0), codec)).toBeNull();
    expect(createFromBuffer).not.toHaveBeenCalled();
  });

  it('returns original buffer untouched when size is within 2MB threshold', () => {
    const { codec, createFromBuffer } = createMockCodec({});
    const exactLimit = Buffer.alloc(MAX_COVER_SIZE_BYTES, 0x22);

    const result = compressOversizedCover(exactLimit, codec);

    expect(result).toBe(exactLimit);
    expect(createFromBuffer).not.toHaveBeenCalled();
  });

  it('scales oversized landscape and portrait images proportionally into 1600px and encodes JPEG 80', () => {
    const oversized = Buffer.alloc(MAX_COVER_SIZE_BYTES + 1, 0x33);

    const landscape = createMockCodec({ size: { width: 3200, height: 2400 } });
    const landscapeResult = compressOversizedCover(oversized, landscape.codec);
    expect(landscapeResult).toEqual(SAMPLE_JPEG);
    expect(landscape.resizeSpy).toHaveBeenCalledWith({
      width: MAX_COVER_DIMENSION,
      height: 1200,
      quality: 'good'
    });
    expect(landscape.toJpegSpy).toHaveBeenCalledWith(COVER_JPEG_QUALITY);

    const portrait = createMockCodec({ size: { width: 2000, height: 4000 } });
    const portraitResult = compressOversizedCover(oversized, portrait.codec);
    expect(portraitResult).toEqual(SAMPLE_JPEG);
    expect(portrait.resizeSpy).toHaveBeenCalledWith({
      width: 800,
      height: MAX_COVER_DIMENSION,
      quality: 'good'
    });
  });

  it('skips redundant resize when oversized cover is already within max dimensions', () => {
    const oversizedPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      Buffer.alloc(MAX_COVER_SIZE_BYTES, 0x44)
    ]);
    const { codec, resizeSpy, toJpegSpy } = createMockCodec({
      size: { width: 1200, height: 1200 }
    });

    const result = compressOversizedCover(oversizedPng, codec);

    expect(result).toEqual(SAMPLE_JPEG);
    expect(resizeSpy).not.toHaveBeenCalled();
    expect(toJpegSpy).toHaveBeenCalledWith(COVER_JPEG_QUALITY);

    // Compressed JPEG cover should be tagged as image/jpeg even when source was PNG
    const tags = buildDownloadTags({ name: 'Song' }, 'Artist', 'Song', result, '');
    expect(tags.cover?.mime).toBe('image/jpeg');
  });

  it('clamps resized dimensions to at least 1px for extreme aspect ratios', () => {
    const oversized = Buffer.alloc(MAX_COVER_SIZE_BYTES + 10, 0x55);
    const { codec, resizeSpy } = createMockCodec({ size: { width: 10000, height: 2 } });

    compressOversizedCover(oversized, codec);

    expect(resizeSpy).toHaveBeenCalledWith({
      width: MAX_COVER_DIMENSION,
      height: 1,
      quality: 'good'
    });
  });

  it('returns null when oversized cover cannot be decoded or encodes to empty buffer', () => {
    const oversized = Buffer.alloc(MAX_COVER_SIZE_BYTES + 10, 0x66);

    const unreadable = createMockCodec({ empty: true });
    expect(compressOversizedCover(oversized, unreadable.codec)).toBeNull();

    const zeroDim = createMockCodec({ size: { width: 0, height: 100 } });
    expect(compressOversizedCover(oversized, zeroDim.codec)).toBeNull();

    const emptyJpeg = createMockCodec({ jpegOutput: Buffer.alloc(0) });
    expect(compressOversizedCover(oversized, emptyJpeg.codec)).toBeNull();
  });

  it('keeps original buffer when re-encoded JPEG is not smaller than source', () => {
    const oversized = Buffer.alloc(MAX_COVER_SIZE_BYTES + 10, 0x77);
    const largerJpeg = Buffer.alloc(oversized.length + 100, 0x88);
    const { codec } = createMockCodec({
      size: { width: 1500, height: 1500 },
      jpegOutput: largerJpeg
    });

    expect(compressOversizedCover(oversized, codec)).toBe(oversized);
  });

  it('falls back to original buffer when codec throws unexpectedly', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const oversized = Buffer.alloc(MAX_COVER_SIZE_BYTES + 10, 0x99);
      const { codec } = createMockCodec({ throwOnDecode: true });

      expect(compressOversizedCover(oversized, codec)).toBe(oversized);
      expect(errorSpy).toHaveBeenCalledOnce();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
