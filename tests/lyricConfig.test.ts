import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LYRIC_CONFIG_STORAGE_KEY,
  readLyricConfig,
  writeLyricConfig
} from '../src/renderer/utils/lyricConfig';

const savedValues = new Map<string, string>();

beforeEach(() => {
  savedValues.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => savedValues.get(key) ?? null,
    setItem: (key: string, value: string) => savedValues.set(key, value)
  });
  vi.stubGlobal('window', { dispatchEvent: vi.fn() });
  vi.stubGlobal('CustomEvent', class extends Event {});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('lyric native-window button preference', () => {
  it('shows native controls for new configs and configs saved before the setting existed', () => {
    expect(readLyricConfig().showNativeWindowButtons).toBe(true);
    savedValues.set(LYRIC_CONFIG_STORAGE_KEY, JSON.stringify({ fontSize: 48, fontWeight: 700 }));
    expect(readLyricConfig()).toMatchObject({
      showNativeWindowButtons: true,
      fontSize: 48,
      fontWeight: 700
    });
  });

  it('persists both hidden and shown preferences without discarding other lyric settings', () => {
    const config = readLyricConfig();
    config.fontSize = 72;
    config.fontWeight = 900;
    config.showNativeWindowButtons = false;
    writeLyricConfig(config);
    expect(readLyricConfig()).toMatchObject({
      showNativeWindowButtons: false,
      fontSize: 72,
      fontWeight: 900
    });
    config.showNativeWindowButtons = true;
    writeLyricConfig(config);
    expect(readLyricConfig()).toMatchObject({
      showNativeWindowButtons: true,
      fontSize: 72,
      fontWeight: 900
    });
  });
});
