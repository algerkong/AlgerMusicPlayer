import * as fs from 'fs';
import type { ILyricsTag } from 'music-metadata';
import * as mm from 'music-metadata';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildDownloadTags,
  extractLyricsText,
  readEmbeddedLyrics,
  toTagPatch
} from '../src/main/modules/downloadMetadata';

const lyricsTag = (tag: Partial<ILyricsTag>): ILyricsTag => ({
  contentType: 1,
  timeStampFormat: 0,
  syncText: [],
  ...tag
});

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

describe('toTagPatch on FLAC', () => {
  /** FLAC 的 STREAMINFO：44.1 kHz / 双声道 / 16 bit */
  const STREAMINFO = Buffer.alloc(34);
  STREAMINFO.writeUInt16BE(4096, 0);
  STREAMINFO.writeUInt16BE(4096, 2);
  STREAMINFO.writeUInt32BE(((44100 << 12) | (1 << 9) | (15 << 4)) >>> 0, 10);

  /** 元数据块之后的字节，写标签时必须原样保留 */
  const AUDIO = Buffer.from(Array.from({ length: 256 }, (_, index) => index));

  const vorbisComment = (comments: string[]): Buffer => {
    const vendor = Buffer.from('test');
    const parts = [Buffer.alloc(4), vendor, Buffer.alloc(4)];
    parts[0].writeUInt32LE(vendor.length);
    parts[2].writeUInt32LE(comments.length);
    for (const comment of comments) {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(Buffer.byteLength(comment));
      parts.push(length, Buffer.from(comment));
    }
    return Buffer.concat(parts);
  };

  /** 最小的 FLAC 文件：STREAMINFO + 源站自带的 Vorbis Comment */
  const flacFile = (comments: string[]): Buffer => {
    const body = vorbisComment(comments);
    const header = Buffer.from([0x84, 0, 0, 0]);
    header.writeUIntBE(body.length, 1, 3);
    return Buffer.concat([
      Buffer.from('fLaC'),
      Buffer.from([0x00, 0, 0, STREAMINFO.length]),
      STREAMINFO,
      header,
      body,
      AUDIO
    ]);
  };

  const LRC = '[00:01.00]别来无恙\n[00:05.50]你在心上';
  const COVER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'download-metadata-'));
    file = path.join(dir, 'song.flac');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const nativeValues = (metadata: mm.IAudioMetadata, id: string) =>
    (metadata.native.vorbis ?? []).filter((tag) => tag.id === id).map((tag) => tag.value);

  it('writes title, artist, album, track, year, cover and LRC lyrics', async () => {
    fs.writeFileSync(file, flacFile(['TITLE=source title', 'ENCODER=Lavf']));
    const tags = buildDownloadTags(
      { name: '晴天', no: 3, publishTime: Date.UTC(2003, 6, 31), al: { name: '叶惠美' } },
      '周杰伦、杨瑞代',
      'song',
      COVER,
      LRC
    );

    await mm.updateFile(file, toTagPatch(tags));

    const metadata = await mm.parseFile(file);
    expect(metadata.format.container).toBe('FLAC');
    expect(metadata.common).toMatchObject({
      title: '晴天',
      artist: '周杰伦、杨瑞代',
      albumArtist: '周杰伦、杨瑞代',
      album: '叶惠美',
      date: '2003'
    });
    expect(metadata.common.trackNumber).toBe(3);
    expect(metadata.common.picture).toHaveLength(1);
    expect(metadata.common.picture?.[0].format).toBe('image/png');
    expect(Buffer.from(metadata.common.picture![0].data).equals(COVER)).toBe(true);

    // 歌词按原文存进 LYRICS，读回时时间轴还在
    expect(nativeValues(metadata, 'LYRICS')).toEqual([LRC]);
    expect(await readEmbeddedLyrics(file)).toBe('[00:01.000]别来无恙\n[00:05.500]你在心上');

    // 标题只留一份，源站的其他字段保留
    expect(nativeValues(metadata, 'TITLE')).toEqual(['晴天']);
    expect(nativeValues(metadata, 'ENCODER')).toEqual(['Lavf']);
  });

  it('keeps the bytes after the metadata blocks untouched', async () => {
    fs.writeFileSync(file, flacFile([]));

    await mm.updateFile(
      file,
      toTagPatch(buildDownloadTags({ name: 'a' }, 'b', 'song', COVER, LRC))
    );

    expect(fs.readFileSync(file).subarray(-AUDIO.length).equals(AUDIO)).toBe(true);
  });

  it('does not write empty fields when the song info is incomplete', async () => {
    fs.writeFileSync(file, flacFile([]));

    await mm.updateFile(file, toTagPatch(buildDownloadTags(null, '未知艺术家', 'song', null, '')));

    const metadata = await mm.parseFile(file);
    const ids = (metadata.native.vorbis ?? []).map((tag) => tag.id).sort();
    expect(ids).toEqual(['ALBUM', 'ALBUMARTIST', 'ARTIST']);
    expect(metadata.common.album).toBe('song');
  });
});
