import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { preloadCoverImage } from '@/utils/playerUtils';

class ControlledImage {
  static instances: ControlledImage[] = [];
  src = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  decoding = Promise.withResolvers<void>();

  constructor() {
    ControlledImage.instances.push(this);
  }

  decode(): Promise<void> {
    return this.decoding.promise;
  }
}

beforeEach(() => {
  ControlledImage.instances = [];
  vi.stubGlobal('Image', ControlledImage);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('decoded cover preloading', () => {
  it('makes concurrent consumers wait until the shared image is decoded', async () => {
    const first = preloadCoverImage('https://example.com/decoded.jpg', (url) => url);
    const second = preloadCoverImage('https://example.com/decoded.jpg', (url) => url);
    let ready = false;
    void first.then(() => {
      ready = true;
    });
    const image = ControlledImage.instances[0];
    image.onload?.();
    await Promise.resolve();
    expect(ready).toBe(false);

    image.decoding.resolve();
    await Promise.all([first, second]);
    expect(ready).toBe(true);
  });

  it('allows a new preload after the previous image request failed', async () => {
    const failed = preloadCoverImage('https://example.com/retry.jpg', (url) => url);
    const failure = expect(failed).rejects.toThrow('封面加载失败');
    ControlledImage.instances[0].onerror?.();
    await failure;

    const retry = preloadCoverImage('https://example.com/retry.jpg', (url) => url);
    const image = ControlledImage.instances.at(-1)!;
    image.onload?.();
    image.decoding.resolve();
    await expect(retry).resolves.toBeUndefined();
  });
});
