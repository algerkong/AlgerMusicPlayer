import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SongResult } from '@/types/music';
import type * as Utils from '@/utils';

const mocks = vi.hoisted(() => ({
  isElectron: false,
  settings: { setData: {}, isMobile: false }
}));

vi.mock('@/store/modules/settings', () => ({
  useSettingsStore: () => mocks.settings
}));

vi.mock('@/utils', async (importOriginal) => {
  const { normalizeMediaUrl } = await importOriginal<typeof Utils>();
  return {
    get isElectron() {
      return mocks.isElectron;
    },
    getImgUrl: (url: string) => url,
    normalizeMediaUrl
  };
});

class TestAudio extends EventTarget {
  static instances: TestAudio[] = [];

  src = '';
  currentTime = 0;
  duration = 180;
  readyState = 0;
  paused = true;
  ended = false;
  volume = 1;
  error: { code: number; message: string } | null = null;
  load = vi.fn(() => {
    this.currentTime = 0;
    this.readyState = 0;
  });
  play = vi.fn(async () => {
    this.paused = false;
  });
  pause = vi.fn(() => {
    this.paused = true;
  });

  constructor() {
    super();
    TestAudio.instances.push(this);
  }

  removeAttribute(name: string): void {
    if (name === 'src') this.src = '';
  }

  fail(code = 2): void {
    this.error = { code, message: 'Test media error' };
    this.dispatchEvent(new Event('error'));
  }

  ready(): void {
    this.error = null;
    this.readyState = 4;
    this.dispatchEvent(new Event('canplay'));
  }
}

class TestAudioParam {
  constructor(public value: number) {}

  cancelScheduledValues(): void {}

  setValueAtTime(value: number): void {
    this.value = value;
  }
}

class TestAudioNode {
  outputs = new Set<TestAudioNode>();
  type = '';
  frequency = { value: 0 };
  Q = { value: 1 };
  gain: TestAudioParam;

  constructor(
    readonly kind: 'source' | 'filter' | 'gain' | 'destination',
    readonly context?: TestAudioContext
  ) {
    this.gain = new TestAudioParam(kind === 'gain' ? 1 : 0);
  }

  connect(target: TestAudioNode): TestAudioNode {
    if (!target) throw new TypeError('Missing audio destination');
    if (this.kind === 'filter' && this.context?.failFilterConnections) {
      throw new Error('EQ connection failed');
    }
    this.outputs.add(target);
    return target;
  }

  disconnect(): void {
    this.outputs.clear();
  }
}

class TestAudioContext extends EventTarget {
  static instances: TestAudioContext[] = [];
  static boundAudio = new WeakSet<TestAudio>();
  static failFilterCreation = false;

  state = 'running';
  currentTime = 0;
  destination = new TestAudioNode('destination');
  source = new TestAudioNode('source');
  failFilterConnections = false;
  private audio: TestAudio | null = null;

  constructor() {
    super();
    TestAudioContext.instances.push(this);
  }

  createMediaElementSource(audio: TestAudio): TestAudioNode {
    if (TestAudioContext.boundAudio.has(audio)) {
      throw new DOMException('Audio element already bound', 'InvalidStateError');
    }
    TestAudioContext.boundAudio.add(audio);
    this.audio = audio;
    return this.source;
  }

  createGain(): TestAudioNode {
    return new TestAudioNode('gain', this);
  }

  createBiquadFilter(): TestAudioNode {
    if (TestAudioContext.failFilterCreation) throw new Error('EQ initialization failed');
    return new TestAudioNode('filter', this);
  }

  async resume(): Promise<void> {
    this.state = 'running';
  }

  async close(): Promise<void> {
    this.state = 'closed';
  }

  outputVolume(): number {
    // Flat EQ passes the signal unchanged; sum all audible paths to the destination.
    const level = (node: TestAudioNode): number => {
      if (node === this.destination) return 1;
      let output = 0;
      for (const target of node.outputs) output += level(target);
      return output * (node.kind === 'gain' ? node.gain.value : 1);
    };
    return (this.audio?.volume ?? 0) * level(this.source);
  }
}

const makeSong = (id: string | number, url: string): SongResult =>
  ({
    id,
    name: String(id),
    source: 'netease',
    playMusicUrl: url,
    picUrl: '',
    ar: [],
    al: { name: '' }
  }) as SongResult;

describe('audio loading ownership (#769)', () => {
  let service: (typeof import('@/services/audioService'))['audioService'];
  let audio: TestAudio;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    TestAudio.instances = [];
    mocks.isElectron = false;
    TestAudioContext.instances = [];
    TestAudioContext.boundAudio = new WeakSet();
    TestAudioContext.failFilterCreation = false;
    vi.stubGlobal('Audio', TestAudio);
    vi.stubGlobal('AudioContext', TestAudioContext);
    vi.stubGlobal('MediaError', { MEDIA_ERR_SRC_NOT_SUPPORTED: 4 });
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('window', {
      location: { protocol: 'https:' },
      addEventListener: vi.fn()
    });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
    service = (await import('@/services/audioService')).audioService;
    audio = TestAudio.instances[0];
  });

  afterEach(() => {
    service.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    {
      protocol: 'https:',
      url: 'http://m801.music.126.net/audio.mp3?br=128000&id=1',
      expectedUrl: 'https://m801.music.126.net/audio.mp3?br=128000&id=1'
    },
    {
      protocol: 'https:',
      url: 'http://music.163.com/audio.mp3',
      expectedUrl: 'https://music.163.com/audio.mp3'
    },
    {
      protocol: 'http:',
      url: 'http://m801.music.126.net/audio.mp3',
      expectedUrl: 'http://m801.music.126.net/audio.mp3'
    },
    {
      protocol: 'https:',
      url: 'http://cdn.example.com/audio.mp3',
      expectedUrl: 'http://cdn.example.com/audio.mp3'
    },
    {
      protocol: 'https:',
      url: 'http://music.126.net.example.com/audio.mp3',
      expectedUrl: 'http://music.126.net.example.com/audio.mp3'
    }
  ])(
    'normalizes the media source on $protocol pages ($url)',
    async ({ protocol, url, expectedUrl }) => {
      window.location.protocol = protocol;
      const song = makeSong(1, url);
      const playback = service.play(url, song);
      audio.ready();

      await expect(playback).resolves.toBe(audio);
      expect(audio.src).toBe(expectedUrl);
    }
  );

  it('cancels a scheduled online retry when a local song starts', async () => {
    const remote = makeSong(1, 'https://example.com/old.mp3');
    const local = makeSong('local-song', 'local:////Music/current.mp3');
    let cancelled: Error | undefined;
    void service.play(remote.playMusicUrl!, remote).catch((error) => {
      cancelled = error;
    });
    audio.fail();

    service.stop();
    const playback = service.play(local.playMusicUrl!, local);
    audio.ready();
    await playback;
    await vi.advanceTimersByTimeAsync(2000);

    expect(audio.src).toBe(local.playMusicUrl);
    expect(service.getCurrentTrack()?.id).toBe(local.id);
    expect(cancelled?.name).toBe('AbortError');
  });

  it('settles a cancelled load without letting its listeners play the next song', async () => {
    const first = makeSong(1, 'https://example.com/first.mp3');
    const second = makeSong(2, 'https://example.com/second.mp3');
    let cancelled: Error | undefined;
    void service.play(first.playMusicUrl!, first).catch((error) => {
      cancelled = error;
    });

    const playback = service.play(second.playMusicUrl!, second);
    audio.ready();
    await playback;
    await Promise.resolve();

    expect(cancelled?.name).toBe('AbortError');
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(service.getCurrentTrack()?.id).toBe(second.id);
  });

  it('cancels retries on stop even when no replacement song is played', async () => {
    const song = makeSong(1, 'https://example.com/song.mp3');
    void service.play(song.playMusicUrl!, song).catch(() => {});
    audio.fail();
    service.stop();
    await vi.advanceTimersByTimeAsync(2000);

    expect(audio.src).toBe('');
    expect(service.getCurrentTrack()).toBeNull();
    expect(service.isLoading()).toBe(false);
  });

  it('never asks online parsers to replace a failed local file', async () => {
    const song = makeSong('123abc', 'local:////Music/missing.mp3');
    const expired = vi.fn();
    service.on('url_expired', expired);
    const playback = service.play(song.playMusicUrl!, song).catch((error) => error);
    audio.fail(4);

    expect(await playback).toBeInstanceOf(Error);
    expect(expired).not.toHaveBeenCalled();
    expect(audio.src).toBe(song.playMusicUrl);
  });

  it('still retries a transient failure of the current online song', async () => {
    const song = makeSong(1, 'https://example.com/song.mp3');
    const playback = service.play(song.playMusicUrl!, song);
    audio.fail();
    await vi.advanceTimersByTimeAsync(1000);
    audio.ready();

    await expect(playback).resolves.toBe(audio);
    expect(audio.load).toHaveBeenCalledTimes(2);
    expect(audio.play).toHaveBeenCalledTimes(1);
  });

  it('hands an invalid online source back to the caller without an in-band refresh', async () => {
    const song = makeSong(1, 'https://example.com/expired.mp3');
    const expired = vi.fn();
    service.on('url_expired', expired);
    const playback = service.play(song.playMusicUrl!, song).catch((error) => error);
    audio.fail(4);

    expect(await playback).toBeInstanceOf(Error);
    // code 4 的源本身无效，用同一 URL 重试没有意义，加载只应发生一次
    expect(audio.load).toHaveBeenCalledTimes(1);
    // 加载期间的失败由 playTrack 清缓存后重解析，此处不发 url_expired 抢占播放
    expect(expired).not.toHaveBeenCalled();
  });

  it('refreshes the URL when an online source goes invalid after loading', async () => {
    const song = makeSong(1, 'https://example.com/live.mp3');
    const expired = vi.fn();
    service.on('url_expired', expired);
    const playback = service.play(song.playMusicUrl!, song);
    audio.ready();
    await playback;

    audio.fail(4);

    expect(expired).toHaveBeenCalledExactlyOnceWith(song);
  });

  it('cancels autoplay when paused before the source becomes ready', async () => {
    const song = makeSong(1, 'https://example.com/slow.mp3');
    const playback = service.play(song.playMusicUrl!, song).catch((error) => error);
    service.pause();
    audio.ready();
    await vi.advanceTimersByTimeAsync(20000);

    expect(audio.play).not.toHaveBeenCalled();
    expect((await playback).name).toBe('AbortError');
    expect(service.isLoading()).toBe(false);
  });

  it('rejects playback when the browser refuses to play', async () => {
    const song = makeSong(1, 'https://example.com/song.mp3');
    const error = new DOMException('Autoplay blocked', 'NotAllowedError');
    audio.play.mockRejectedValueOnce(error);
    const playback = service.play(song.playMusicUrl!, song).catch((reason) => reason);
    audio.ready();

    expect(await playback).toBe(error);
    expect(service.isActuallyPlaying()).toBe(false);
  });

  it('times out a source that never emits canplay or error', async () => {
    const song = makeSong(1, 'https://example.com/stalled.mp3');
    let failure: Error | undefined;
    void service.play(song.playMusicUrl!, song).catch((error) => {
      failure = error;
    });
    await vi.advanceTimersByTimeAsync(60000);

    expect(failure).toBeInstanceOf(Error);
    expect(service.isLoading()).toBe(false);
  });

  it.each([[73], [15, 80, 32]])(
    'keeps the latest seek while the source is still loading (%j)',
    async (...targets) => {
      const song = makeSong(1, 'https://example.com/slow.mp3');
      const playback = service.play(song.playMusicUrl!, song, true, 0);
      expect(audio.readyState).toBe(0);
      for (const time of targets) service.seek(time);
      audio.ready();
      await playback;

      expect(audio.currentTime).toBe(targets.at(-1));
      expect(audio.load).toHaveBeenCalledTimes(1);
      expect(audio.paused).toBe(false);
    }
  );

  it('retains the requested position across a retry of the same loading song', async () => {
    const song = makeSong(1, 'https://example.com/slow.mp3');
    const playback = service.play(song.playMusicUrl!, song, true, 0);
    service.seek(73);
    audio.fail();
    await vi.advanceTimersByTimeAsync(1000);
    audio.ready();
    await playback;

    expect(audio.currentTime).toBe(73);
    expect(audio.paused).toBe(false);
  });

  it('does not carry a cancelled loading seek into the next song', async () => {
    const first = makeSong(1, 'https://example.com/slow.mp3');
    const cancelled = service.play(first.playMusicUrl!, first, true, 0).catch((error) => error);
    service.seek(73);
    service.stop();
    const next = makeSong(2, 'https://example.com/next.mp3');
    const playback = service.play(next.playMusicUrl!, next, true, 0);
    audio.ready();
    await playback;

    expect((await cancelled).name).toBe('AbortError');
    expect(audio.currentTime).toBe(0);
    expect(service.getCurrentTrack()?.id).toBe(next.id);
  });

  it('supports an explicit seek to zero when replaying the same URL', async () => {
    const song = makeSong(1, 'https://example.com/song.mp3');
    const first = service.play(song.playMusicUrl!, song);
    audio.ready();
    await first;
    audio.currentTime = 179;

    await service.play(song.playMusicUrl!, song, true, 0);
    expect(audio.currentTime).toBe(0);
  });

  it('clamps seek targets and ignores non-finite values', async () => {
    const song = makeSong(1, 'https://example.com/song.mp3');
    const playback = service.play(song.playMusicUrl!, song);
    audio.ready();
    await playback;

    service.seek(999);
    expect(audio.currentTime).toBe(audio.duration);
    service.seek(Number.NaN);
    expect(audio.currentTime).toBe(audio.duration);
    service.seek(-10);
    expect(audio.currentTime).toBe(0);
  });

  describe('volume safety (#799)', () => {
    it('applies the selected volume only once when EQ initializes', async () => {
      mocks.isElectron = true;
      service.setVolume(0.01);
      const song = makeSong(1, 'https://example.com/song.mp3');
      const playback = service.play(song.playMusicUrl!, song);
      audio.ready();
      await playback;
      const context = TestAudioContext.instances[0];

      expect(context.outputVolume()).toBeCloseTo(0.01, 8);
      service.setEQEnabled(false);
      expect(context.outputVolume()).toBeCloseTo(0.01, 8);
      service.setEQEnabled(true);
      expect(context.outputVolume()).toBeCloseTo(0.01, 8);
    });

    it('keeps volume and mute effective when EQ rewiring falls back', async () => {
      mocks.isElectron = true;
      const song = makeSong(1, 'https://example.com/song.mp3');
      const playback = service.play(song.playMusicUrl!, song);
      audio.ready();
      await playback;
      const context = TestAudioContext.instances[0];
      service.setVolume(0.01);
      context.failFilterConnections = true;
      service.setEQEnabled(true);

      expect(context.outputVolume()).toBeCloseTo(0.01, 8);
      service.setVolume(0);
      expect(context.outputVolume()).toBe(0);
      service.setVolume(0.02);
      expect(context.outputVolume()).toBeCloseTo(0.02, 8);
      context.failFilterConnections = false;
      service.setEQEnabled(false);
      service.setEQEnabled(true);
      expect(context.outputVolume()).toBeCloseTo(0.02, 8);
    });

    it('preserves a bound media source when EQ initialization fails', async () => {
      mocks.isElectron = true;
      TestAudioContext.failFilterCreation = true;
      service.setVolume(0.01);
      const first = makeSong(1, 'https://example.com/first.mp3');
      const firstPlayback = service.play(first.playMusicUrl!, first);
      audio.ready();
      await firstPlayback;
      const context = TestAudioContext.instances[0];
      expect(context.outputVolume()).toBeCloseTo(0.01, 8);

      TestAudioContext.failFilterCreation = false;
      service.stop();
      const second = makeSong(2, 'https://example.com/second.mp3');
      const secondPlayback = service.play(second.playMusicUrl!, second);
      audio.ready();
      await secondPlayback;

      expect(service.getCurrentTrack()?.id).toBe(second.id);
      expect(context.outputVolume()).toBeCloseTo(0.01, 8);
    });

    it('retains low volume when a failed source is replaced', async () => {
      mocks.isElectron = true;
      service.setVolume(0.01);
      const failed = makeSong(1, 'https://example.com/failed.mp3');
      const failedPlayback = service.play(failed.playMusicUrl!, failed).catch((error) => error);
      audio.fail(4);
      expect(await failedPlayback).toBeInstanceOf(Error);

      const next = makeSong(2, 'https://example.com/next.mp3');
      const playback = service.play(next.playMusicUrl!, next);
      audio.ready();
      await playback;

      expect(service.getCurrentTrack()?.id).toBe(next.id);
      expect(TestAudioContext.instances[0].outputVolume()).toBeCloseTo(0.01, 8);
    });
  });
});
