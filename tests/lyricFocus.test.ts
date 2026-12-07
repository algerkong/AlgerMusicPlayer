import { describe, expect, it } from 'vitest';

import { getLyricFocusBlur, LYRIC_FOCUS_MAX_BLUR } from '@/utils/lyricFocus';

describe('viewport lyric focus', () => {
  it('keeps neighboring central lines readable without a playback index', () => {
    expect(getLyricFocusBlur(180, 60, 600)).toBe(0);
    expect(getLyricFocusBlur(260, 60, 600)).toBe(0);
    expect(getLyricFocusBlur(340, 60, 600)).toBe(0);
  });

  it('continuously clears the same line as scrolling brings it into the reading band', () => {
    const positions = [-60, 0, 50, 100, 150, 200];
    const blur = positions.map((top) => getLyricFocusBlur(top, 60, 600));
    expect(blur[0]).toBe(LYRIC_FOCUS_MAX_BLUR);
    for (let i = 1; i < blur.length - 1; i++) {
      expect(blur[i]).toBeLessThan(blur[i - 1]);
    }
    expect(blur.at(-1)).toBe(0);
  });

  it('fades toward both viewport edges symmetrically', () => {
    for (const top of [0, 50, 100, 150, 200]) {
      expect(getLyricFocusBlur(top, 60, 600)).toBeCloseTo(
        getLyricFocusBlur(600 - top - 60, 60, 600)
      );
    }
  });

  it('has no blur jump at the clear-band boundaries', () => {
    expect(getLyricFocusBlur(149.9, 60, 600)).toBeLessThan(0.001);
    expect(getLyricFocusBlur(150.1, 60, 600)).toBe(0);
    expect(getLyricFocusBlur(389.9, 60, 600)).toBe(0);
    expect(getLyricFocusBlur(390.1, 60, 600)).toBeLessThan(0.001);
  });

  it('keeps a tall wrapped lyric readable when its center is outside the viewport', () => {
    expect(getLyricFocusBlur(-600, 1200, 600)).toBe(0);
    expect(getLyricFocusBlur(150, 900, 600)).toBe(0);
  });

  it('scales with viewport and lyric size instead of using fixed row distances', () => {
    expect(getLyricFocusBlur(50, 60, 600)).toBeCloseTo(getLyricFocusBlur(100, 120, 1200));
  });

  it('caps distant lyrics without letting blur grow outside the viewport', () => {
    expect(getLyricFocusBlur(-2000, 60, 600)).toBe(LYRIC_FOCUS_MAX_BLUR);
    expect(getLyricFocusBlur(2000, 60, 600)).toBe(LYRIC_FOCUS_MAX_BLUR);
  });
});
