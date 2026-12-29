const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

// Pick the unit after rounding, so 1,048,575 bytes reads 1.0 MB and not 1024.0 KB
const formatWithUnit = (bytes: number, decimals: (value: number) => number) => {
  let value = bytes;
  let unit = 0;
  while (unit < BYTE_UNITS.length - 1 && Number(value.toFixed(decimals(value))) >= 1024) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(decimals(value))} ${BYTE_UNITS[unit]}`;
};

/** Download sizes: always one decimal, e.g. 1.5 KB, 20.0 MB */
export const formatFileSize = (bytes: number) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  return formatWithUnit(bytes, () => 1);
};

/** Cache sizes: one decimal below 10, none from 10 up, e.g. 9.5 MB, 12 MB */
export const formatCacheSize = (bytes: number) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  return formatWithUnit(bytes, (value) => (Number(value.toFixed(1)) >= 10 ? 0 : 1));
};
