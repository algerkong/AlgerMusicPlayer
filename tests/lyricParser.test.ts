import { describe, expect, it } from 'vitest';

import { parseLrcToILyric } from '@/utils/localMusicUtils';

import { findCurrentLyricIndex, parsePlayerLyrics } from '../src/shared/lyricUtils';
import { parseLyrics } from '../src/shared/yrcParser';

const parsed = (text: string) => {
  const result = parseLyrics(text);
  if (!result.success) throw result.error;
  return result.data;
};

describe('lyric formats and timing', () => {
  it.each([
    ['2:03', 123000],
    ['00:01.1', 1100],
    ['00:01.02', 1020],
    ['00:01.123', 1123],
    ['00:01.123456', 1123],
    ['00:01,25', 1250],
    ['123:04.5', 7384500],
    ['01:02:03.4', 3723400],
    ['01:02:03', 3723000]
  ])('parses the timestamp %s without exposing it as text', (tag, time) => {
    expect(parsed(`[${tag}]Lyric`).lyrics.map((line) => [line.startTime, line.fullText])).toEqual([
      [time, 'Lyric']
    ]);
  });

  it('expands repeated prefix timestamps, preserving text/time pairs after sorting', () => {
    const { lyrics } = parsed('[00:05][00:01.2]Again\n[00:03]Middle');
    expect(lyrics.map((line) => [line.startTime, line.fullText])).toEqual([
      [1200, 'Again'],
      [3000, 'Middle'],
      [5000, 'Again']
    ]);
    expect(lyrics.every((line) => !line.words.length)).toBe(true);
  });

  it('retains literal parentheses and whitespace in YRC with nonzero flags', () => {
    const line = parsed('[1000,700](1000,300,7)Hi (there) (1300,400,2)again').lyrics[0];
    expect(line.fullText).toBe('Hi (there) again');
    expect(line.words).toEqual([
      { text: 'Hi (there)', startTime: 1000, duration: 300, space: true },
      { text: 'again', startTime: 1300, duration: 400, space: false }
    ]);
  });

  it('does not sort word text into the wrong lexical order', () => {
    const line = parsed('[1000,1000](1400,300,0)First (1000,400,0)second').lyrics[0];
    expect(line.words.map((word) => [word.text, word.startTime])).toEqual([
      ['First', 1400],
      ['second', 1000]
    ]);
    expect(line.fullText).toBe('First second');
  });

  it('keeps text when a millisecond-timed line has no word tuples', () => {
    expect(parsed('[5000,1000]Whole line').lyrics[0]).toMatchObject({
      startTime: 5000,
      duration: 1000,
      fullText: 'Whole line',
      words: []
    });
  });

  it('distinguishes absolute QRC suffix times from relative KRC prefix times', () => {
    const qrc = parsed('[5000,1000]Hi (there) (5000,500)again(5500,500)').lyrics[0];
    const krc = parsed('[5000,1000]<0,500,0>Hi (there) <500,500,0>again').lyrics[0];
    expect(qrc.fullText).toBe('Hi (there) again');
    expect(krc.fullText).toBe(qrc.fullText);
    expect(qrc.words.map((word) => [word.text, word.startTime, word.duration])).toEqual([
      ['Hi (there)', 5000, 500],
      ['again', 5500, 500]
    ]);
    expect(krc.words).toEqual(qrc.words);
  });

  it.each([
    ['[00:01]<00:01.2>Hello <00:01.5>world<00:02>', 1200, 300],
    ['[00:01]Hello [00:01.5]world[00:02]', 1000, 500]
  ] as const)(
    'parses inline word clocks and a terminal end marker: %s',
    (source, firstStart, firstDuration) => {
      const line = parsed(source).lyrics[0];
      expect(line).toMatchObject({ startTime: 1000, duration: 1000, fullText: 'Hello world' });
      expect(line.words.map((word) => [word.text, word.startTime, word.duration])).toEqual([
        ['Hello', firstStart, firstDuration],
        ['world', 1500, 500]
      ]);
    }
  );

  it('shifts repeated enhanced lyrics and their word clocks together', () => {
    const lines = parsed('[00:01][00:03]<00:01.2>Hello<00:02>').lyrics;
    expect(
      lines.map((line) => [line.startTime, line.words[0].startTime, line.words[0].duration])
    ).toEqual([
      [1000, 1200, 800],
      [3000, 3200, 800]
    ]);
  });

  it.each([
    ['+500', 500],
    ['-500', 1500]
  ])('applies offset %s once to line and word clocks', (offset, start) => {
    const line = parsed(`[offset:${offset}]\n[1000,500](1000,500,0)Word`).lyrics[0];
    expect([line.startTime, line.words[0].startTime, line.duration]).toEqual([start, start, 500]);
  });

  it('does not apply an offset twice to repeated identical prefix times', () => {
    expect(
      parsed('[offset:500]\n[00:01][00:01]Repeated').lyrics.map((line) => line.startTime)
    ).toEqual([500, 500]);
  });

  it('filters credits and physical blank lines with CRLF and lone-CR separators', () => {
    const result = parsed(
      '\uFEFF[ar:Artist]\r\n[ti:]\r\n\r\n{ "c": [{"tx":"Credit"}], "t": 0 }\r[00:01]One\r[00:02]Two'
    );
    expect(result.lyrics.map((line) => line.fullText)).toEqual(['One', 'Two']);
    expect(result.metadata).toEqual([
      { content: '[ar:Artist]' },
      { content: '[ti:]' },
      { time: 0, content: 'Credit' }
    ]);
  });

  it('keeps useful lyrics when metadata or individual timing rows are malformed', () => {
    const result = parsed('[ar:Artist]\n[ti:Title]\n[by:Author]\n[00:99]Bad\n[00:01]Good');
    expect(result.lyrics.map((line) => [line.startTime, line.fullText])).toEqual([[1000, 'Good']]);
  });

  it('preserves simultaneous bilingual rows and uses the next distinct time for both durations', () => {
    const lines = parsed('[00:01]Original\n[00:03]Next\n[00:01]译文').lyrics;
    expect(lines.map((line) => [line.fullText, line.startTime, line.duration])).toEqual([
      ['Original', 1000, 2000],
      ['译文', 1000, 2000],
      ['Next', 3000, 0]
    ]);
  });

  it('removes empty display rows without losing an intentional silent interval', () => {
    const result = parsePlayerLyrics('[00:01]A\n[00:03]\n\n[00:05]B');
    expect(result.lrcArray.map((line) => line.text)).toEqual(['A', 'B']);
    expect(result.lrcTimeArray).toEqual([1, 5]);
    expect(findCurrentLyricIndex(result.lrcTimeArray, 0, result.lrcArray)).toBe(-1);
    expect(findCurrentLyricIndex(result.lrcTimeArray, 2, result.lrcArray)).toBe(0);
    expect(findCurrentLyricIndex(result.lrcTimeArray, 3, result.lrcArray)).toBe(-1);
    expect(findCurrentLyricIndex(result.lrcTimeArray, 4.9, result.lrcArray)).toBe(-1);
    expect(findCurrentLyricIndex(result.lrcTimeArray, 5, result.lrcArray)).toBe(1);
    expect(findCurrentLyricIndex(result.lrcTimeArray, 100, result.lrcArray)).toBe(1);
  });

  it('keeps the first simultaneous row as the current lyric, not whichever row was last', () => {
    const result = parsePlayerLyrics('[00:01]Original\n[00:01]译文\n[00:03]Next');
    expect(findCurrentLyricIndex(result.lrcTimeArray, 1.5, result.lrcArray)).toBe(0);
  });

  it('retains plain text, literal bracket labels and the no-time sentinel', () => {
    const result = parsePlayerLyrics('[Chorus]\n\n[1989] memories\nSing (again)');
    expect(result.lrcArray.map((line) => line.text)).toEqual([
      '[Chorus]',
      '[1989] memories',
      'Sing (again)'
    ]);
    expect(result.lrcTimeArray).toEqual([-1, -1, -1]);
    expect(findCurrentLyricIndex(result.lrcTimeArray, 100, result.lrcArray)).toBe(0);
  });

  it('uses the same ordered seconds axis for embedded local lyrics', () => {
    const result = parseLrcToILyric('[01:05.8]Later\n[00:01.25]Earlier');
    expect(result?.lrcTimeArray).toEqual([1.25, 65.8]);
    expect(result?.lrcArray.map((line) => [line.text, line.startTime])).toEqual([
      ['Earlier', 1250],
      ['Later', 65800]
    ]);
  });
});
