import { describe, expect, it, vi } from 'vitest';

import { formatCacheSize, formatFileSize } from '../src/renderer/utils/fileSize';

vi.mock('@/store/modules/settings', () => ({ useSettingsStore: () => ({}) }));

describe('formatFileSize', () => {
  it('moves up a unit when rounding reaches 1024', () => {
    expect(formatFileSize(1048524)).toBe('1023.9 KB');
    expect(formatFileSize(1048575)).toBe('1.0 MB');
    expect(formatFileSize(1024 ** 3 - 1)).toBe('1.0 GB');
  });

  it('keeps the existing output elsewhere', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(512)).toBe('512.0 B');
    expect(formatFileSize(1536)).toBe('1.5 KB');
    expect(formatFileSize(20 * 1024 * 1024)).toBe('20.0 MB');
  });

  it('shows sizes past 1 TB in TB', () => {
    expect(formatFileSize(1024 ** 4 * 2)).toBe('2.0 TB');
  });
});

describe('formatCacheSize', () => {
  it('moves up a unit when rounding reaches 1024', () => {
    expect(formatCacheSize(1048575)).toBe('1.0 MB');
    expect(formatCacheSize(1024 ** 3 - 1)).toBe('1.0 GB');
  });

  it('drops the decimal once the rounded value reaches 10', () => {
    expect(formatCacheSize(10239)).toBe('10 KB');
    expect(formatCacheSize(9.5 * 1024)).toBe('9.5 KB');
    expect(formatCacheSize(12 * 1024 * 1024)).toBe('12 MB');
    expect(formatCacheSize(0)).toBe('0 B');
  });
});

describe('formatNumber', () => {
  it('moves from 万 to 亿 when rounding reaches 10000万', async () => {
    vi.stubGlobal('window', {});
    const { formatNumber } = await import('../src/renderer/utils');
    expect(formatNumber(99_940_000)).toBe('9994.0万');
    expect(formatNumber(99_999_999)).toBe('1.0亿');
    expect(formatNumber(123_456_789)).toBe('1.2亿');
    expect(formatNumber(12_345)).toBe('1.2万');
    expect(formatNumber(9_999)).toBe('9999');
  });
});
