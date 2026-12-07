export const LYRIC_FOCUS_MAX_BLUR = 2.4;

/** Keep a readable central band, including any multi-line lyric that overlaps it. */
export function getLyricFocusBlur(
  lineTop: number,
  lineHeight: number,
  viewportHeight: number
): number {
  const fadeDistance = viewportHeight * 0.35;
  const distance = Math.max(
    fadeDistance - (lineTop + lineHeight),
    lineTop - (viewportHeight - fadeDistance),
    0
  );
  const progress = Math.min(distance / fadeDistance, 1);
  return LYRIC_FOCUS_MAX_BLUR * progress * progress * (3 - 2 * progress);
}
