import * as fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  initializeDownloadManager,
  setDownloadManagerWindow
} from '../src/main/modules/downloadManager';
import { readEmbeddedLyrics } from '../src/main/modules/downloadMetadata';
import type { DownloadStateChangeEvent } from '../src/shared/download';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
  config: new Map<string, unknown>()
}));
vi.mock('electron', () => ({
  app: { on: vi.fn(), getPath: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, payload: unknown) => unknown) =>
      mocks.handlers.set(channel, handler),
    on: vi.fn()
  },
  nativeImage: {},
  Notification: { isSupported: () => false },
  shell: {}
}));
vi.mock('electron-store', () => ({
  default: class {
    get = () => [];
    set = () => undefined;
  }
}));
vi.mock('../src/main/modules/config', () => ({ getStore: () => mocks.config }));

// 一帧静音 MP3（MPEG-1 Layer III，128kbps，44.1kHz）
const MP3_FRAME = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(413)]);

let server: Server;
let downloadPath: string;
let lyric: { lrc: { lyric: string }; tlyric: { lyric: string } };

beforeEach(async () => {
  server = createServer((req, res) => {
    if (req.url?.startsWith('/lyric')) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(lyric));
    } else {
      res.writeHead(200).end(Buffer.concat(Array(20).fill(MP3_FRAME)));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  downloadPath = fs.mkdtempSync(path.join(os.tmpdir(), 'alger-download-'));
  mocks.config.set('set.downloadPath', downloadPath);
  mocks.config.set('set.downloadNameFormat', '{songName}');
  mocks.config.set('set.downloadSaveLyric', true);
  mocks.config.set('set.musicApiPort', (server.address() as AddressInfo).port);
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(downloadPath, { recursive: true, force: true });
});

it('keeps translations with differently formatted time tags and pauses when saving a song', async () => {
  lyric = {
    lrc: { lyric: '[00:01.00]One\n[00:02.50][00:04.00]Again\n[00:05.00]\n[00:06.10]End' },
    tlyric: { lyric: '[00:01.000]一\n[00:02.500]再来\n[00:04.000]再来\n[00:06.120]完' }
  };
  initializeDownloadManager();
  await new Promise<void>((resolve, reject) => {
    const send = (channel: string, event: DownloadStateChangeEvent) => {
      if (channel !== 'download:state-change') return;
      if (event.state === 'completed') resolve();
      if (event.state === 'error') reject(new Error(event.task.error));
    };
    setDownloadManagerWindow({ isDestroyed: () => false, webContents: { send } } as any);
    mocks.handlers.get('download:add')!(null, {
      url: `http://localhost:${mocks.config.get('set.musicApiPort')}/song.mp3`,
      filename: 'Song',
      songInfo: { id: 90001, name: 'Song', picUrl: '', ar: [], al: { name: '', picUrl: '' } }
    });
  });

  const expected = [
    '[00:01.000]One',
    '[00:01.000]一',
    '[00:02.500]Again',
    '[00:02.500]再来',
    '[00:04.000]Again',
    '[00:04.000]再来',
    '[00:05.000]',
    '[00:06.100]End',
    '[00:06.100]完'
  ].join('\n');
  expect(fs.readFileSync(path.join(downloadPath, 'Song.lrc'), 'utf-8')).toBe(expected);
  expect(await readEmbeddedLyrics(path.join(downloadPath, 'Song.mp3'))).toBe(expected);
});
