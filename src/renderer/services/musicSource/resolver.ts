/**
 * 统一音源解析器（重构后的唯一解析管线）
 *
 * resolveSong：按注册表顺序逐 provider 尝试，单步预算 + 整链预算，
 * 失败缓存跳过，统一校验（可播 + 时长与歌曲信息一致）与 API 端点二次解析，
 * 返回 attempts 归因。
 * 取代旧的「getSongUrl 内联降级链 + MusicParser 策略工厂」双轨编排。
 */
import { SongSourceConfigManager } from '@/services/SongSourceConfigManager';
import { useSettingsStore } from '@/store';
import type { SongResult } from '@/types/music';
import { isElectron } from '@/utils';
import { getSongDurationSeconds, isSongDurationMatched } from '@/utils/songMatch';

import {
  buildPluginMediaUrl,
  type PluginMediaSource,
  validatePluginMediaSource
} from '../../../shared/musicSourcePlugin';
import { inferPluginAudioFormat, qualityToBitrate } from '../musicSourcePluginProtocol';
import { MusicResolveCache } from './cache';
import { probeMediaDuration } from './mediaProbe';
import { useMusicSourceRegistry } from './registry';
import type { MediaVerdict, MediaVerifier, ResolveAttempt, ResolveSongResult } from './types';

const STAGE_BUDGET_MS = 15_000;
const CHAIN_BUDGET_MS = 30_000;
const PROBE_TIMEOUT_MS = 8_000;

export type ResolveSongOptions = {
  /** 歌曲级音源覆盖（缺省取全局启用集合） */
  sourceKeys?: string[];
  quality?: string;
  /** 下载场景（netease provider 切换 VIP 下载口，跳过磁盘播放缓存） */
  isDownload?: boolean;
  /** 命中 URL 缓存时仍强制重新解析 */
  force?: boolean;
};

// ─── 命中地址校验（生态实测：LX 源近半返回端点/外链/失效链） ─────────────

/**
 * 用 Range 请求确认 URL 返回的是音频，并换成最终的音频地址：
 * 跟随重定向后的地址，或 JSON 端点里的真实地址。
 *
 * 99 份真实语料实测的命中形态：audio 直链（多数）、PHP/JSON 端点（需二次
 * 请求提取）、163 outer 外链（可能 302 到音频或返回 HTML）、失效端点（403/404）。
 *
 * 判定（Range 0-8191 轻量探测，经主进程绕过 CORS）：
 *  - 2xx/206 + audio|octet-stream|video|mpeg → 可用，返回重定向后的最终地址
 *  - 2xx + JSON → 提取内层 url 字段再验一层（限深 2，防循环）
 *  - 其余（HTML 错误页 / 403 / 404 / 5xx）→ 不可用
 * 非 Electron 环境（Web 版）无主进程桥，乐观放行。
 *
 * 必须返回最终地址：跳转型端点每次请求可能跳到不同的文件（实测同一个地址
 * 有时给完整版、有时给 12 秒片段），只有把校验过的那个文件地址交给播放器才算数。
 */
const verifyMediaUrl = async (
  url: string,
  headers?: Record<string, string>,
  depth = 0
): Promise<string | null> => {
  if (!isElectron || typeof window.api?.lxMusicHttpRequest !== 'function') return url;
  if (depth > 2) return url;

  try {
    const requestId = `verify_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const response = await window.api.lxMusicHttpRequest({
      url,
      options: {
        method: 'GET',
        headers: { ...(headers || {}), Range: 'bytes=0-8191' },
        timeout: 10000
      },
      requestId
    });

    const status = response?.statusCode ?? 0;
    if (status < 200 || status >= 400) return null;

    const contentType = String(response?.headers?.['content-type'] || '');
    if (/audio\/|octet-stream|video\/|mpeg/i.test(contentType)) {
      return typeof response.url === 'string' && response.url ? response.url : url;
    }

    // JSON 端点：提取内层真实 URL 再验一层
    const body = response?.body;
    if (body && typeof body === 'object') {
      const raw = body as Record<string, any>;
      const inner = raw.url || raw.data?.url || raw.audio_url || raw.link || raw.src;
      if (typeof inner === 'string' && /^https?:\/\//i.test(inner) && inner !== url) {
        return verifyMediaUrl(inner, undefined, depth + 1);
      }
    }
    // 2xx 但既不是音频也提取不到 URL（HTML 跳转页/错误页）
    return null;
  } catch {
    return null;
  }
};

const INVALID_URL: MediaVerdict = { media: null, reason: 'invalid-url' };

/**
 * 校验 provider 命中的地址，通过后才允许进入缓存与播放链路：
 * 必须能播，且实际时长与歌曲信息里的时长对得上。
 *
 * 时长对不上的地址是另一首歌、另一个版本或试听片段。不校验的话它会被当成解析成功
 * 直接播放并写入缓存，排在后面的音源再也轮不到。
 *
 * 时长用 audio 元素量，量的是换成最终地址之后的那个文件。
 * 歌曲信息里没有时长时无从比对，只做可播校验。
 */
const verifyMedia = async (
  raw: PluginMediaSource,
  expectedSeconds: number
): Promise<MediaVerdict> => {
  const source = validatePluginMediaSource(raw);
  if (!source) return INVALID_URL;

  const url = await verifyMediaUrl(source.url, source.headers);
  const media = url ? validatePluginMediaSource({ ...source, url }) : null;
  if (!media) return INVALID_URL;
  if (expectedSeconds <= 0) return { media };

  const actualSeconds = await probeMediaDuration(
    buildPluginMediaUrl(media.url, media.headers),
    PROBE_TIMEOUT_MS
  );
  if (typeof actualSeconds !== 'number') return INVALID_URL;

  if (!isSongDurationMatched(actualSeconds, expectedSeconds)) {
    console.warn(
      `[resolver] 时长对不上，已拒绝: 实际 ${actualSeconds.toFixed(1)}s / 应为 ${expectedSeconds.toFixed(1)}s`,
      media.url.slice(0, 80)
    );
    return { media: null, reason: 'duration-mismatch' };
  }
  return { media };
};

/** 一次解析内共用的校验器：同一地址只校验一次（provider 预校验过的，resolver 复核时直接取结论） */
const createMediaVerifier = (song: SongResult): MediaVerifier => {
  const expectedSeconds = getSongDurationSeconds(song);
  const verdicts = new Map<string, Promise<MediaVerdict>>();

  return (raw) => {
    const key = buildPluginMediaUrl(raw.url, raw.headers);
    let verdict = verdicts.get(key);
    if (!verdict) {
      verdict = verifyMedia(raw, expectedSeconds);
      verdicts.set(key, verdict);
      const pending = verdict;
      // 端点被换成内层地址后，provider 返回的是内层地址，同样要能命中
      void pending.then(({ media }) => {
        if (media) verdicts.set(buildPluginMediaUrl(media.url, media.headers), pending);
      });
    }
    return verdict;
  };
};

// ─── 主入口 ──────────────────────────────────────────────────────────────

/** 参与键：歌曲级覆盖优先，否则全局启用集合 */
const effectiveSourceKeys = (songId: number): string[] | undefined => {
  const songConfig = SongSourceConfigManager.getConfig(songId);
  if (songConfig && songConfig.sources.length > 0) return songConfig.sources;
  return undefined;
};

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
  ]);

/**
 * 统一解析入口。返回 null = 全部音源未命中。
 * 成功结果的 url 已按需包装 pluginmedia://（带请求头的直链走主进程代理）。
 */
export const resolveSong = async (
  song: SongResult,
  options: ResolveSongOptions = {}
): Promise<ResolveSongResult | null> => {
  const settingsStore = useSettingsStore();
  const { orderedProviders, findProvider } = useMusicSourceRegistry();

  const sourceKeys = options.sourceKeys ?? effectiveSourceKeys(song.id as number);
  const quality = options.quality || settingsStore.setData?.musicQuality || 'higher';
  const globalKeys: string[] = settingsStore.setData?.enabledMusicSources || [];

  const songId = Number(song.id);

  // URL 缓存（键含参与音源集合，配置变化自动失效）
  if (!options.force) {
    const cached = await MusicResolveCache.getCachedMusicUrl(songId, sourceKeys ?? globalKeys);
    if (cached) {
      return {
        media: validatePluginMediaSource({
          url: cached.url,
          format: cached.format,
          br: cached.br
        })!,
        providerKey: cached.providerKey,
        providerName: cached.providerName,
        attempts: [
          { providerKey: cached.providerKey, ok: true, reason: 'no-source', detail: 'cache-hit' }
        ]
      };
    }
  }

  // Web 端没有主进程桥：插件沙箱、unblock 代理、Range 校验、pluginmedia:// 包装
  // 都依赖 Electron。原先这里是非 Electron 直接 return null，导致 Web/PWA 解析不出
  // 任何播放地址（整个播放链路失效）。Web 只能走纯 HTTP 的内置网易云源。
  let candidates = orderedProviders(sourceKeys);
  if (!isElectron) {
    const netease = findProvider('netease');
    candidates = netease && netease.available !== false ? [netease] : [];
  }
  const attempts: ResolveAttempt[] = [];
  const chainStart = Date.now();
  const chainDeadline = chainStart + CHAIN_BUDGET_MS;
  const verify = createMediaVerifier(song);

  for (const provider of candidates) {
    const stageStart = Date.now();
    if (stageStart >= chainDeadline) {
      attempts.push({
        providerKey: provider.key,
        ok: false,
        reason: 'timeout',
        detail: 'chain-budget'
      });
      continue;
    }

    if (MusicResolveCache.isInFailedCache(songId, provider.key)) {
      attempts.push({ providerKey: provider.key, ok: false, reason: 'skipped' });
      continue;
    }

    try {
      const raw = await withTimeout(
        provider.resolve(song, quality, { isDownload: options.isDownload, verify }),
        STAGE_BUDGET_MS
      );
      if (!raw) {
        attempts.push({
          providerKey: provider.key,
          ok: false,
          reason: 'no-source',
          costMs: Date.now() - stageStart
        });
        MusicResolveCache.addFailedCache(songId, provider.key);
        continue;
      }

      // 校验也纳入单步预算：失效端点/HTML 页/时长对不上当场判失败降级，不进缓存
      const verdict = await withTimeout(verify(raw), STAGE_BUDGET_MS);
      if (!verdict.media) {
        attempts.push({
          providerKey: provider.key,
          ok: false,
          reason: 'no-source',
          detail: verdict.reason,
          costMs: Date.now() - stageStart
        });
        MusicResolveCache.addFailedCache(songId, provider.key);
        continue;
      }
      const media = verdict.media;

      attempts.push({ providerKey: provider.key, ok: true, costMs: Date.now() - stageStart });
      const result: ResolveSongResult = {
        media: {
          url: buildPluginMediaUrl(media.url, media.headers),
          format: media.format || inferPluginAudioFormat(media.url, media.br),
          br: media.br ?? qualityToBitrate(quality),
          headers: media.headers
        },
        providerKey: provider.key,
        providerName: provider.name,
        attempts
      };
      await MusicResolveCache.setCachedMusicUrl(
        songId,
        {
          url: media.url,
          format: result.media.format,
          br: result.media.br,
          providerKey: provider.key,
          providerName: provider.name
        },
        sourceKeys ?? globalKeys
      );
      return result;
    } catch (error) {
      const isTimeout = (error as Error).message === 'timeout';
      attempts.push({
        providerKey: provider.key,
        ok: false,
        reason: isTimeout ? 'timeout' : 'error',
        detail: (error as Error).message?.slice(0, 120),
        costMs: Date.now() - stageStart
      });
      MusicResolveCache.addFailedCache(songId, provider.key);
    }
  }

  if (attempts.length) {
    console.warn(
      `[resolver] 全部音源未命中: ${song.name}(${songId})`,
      attempts.map((a) => `${a.providerKey}:${a.reason}`).join(', ')
    );
  }
  return null;
};

export { MusicResolveCache };
