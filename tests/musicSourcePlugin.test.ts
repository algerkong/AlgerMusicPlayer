import { describe, expect, it } from 'vitest';

import {
  getMusicFreeQualityLadder,
  getPluginQuality,
  inferPluginAudioFormat,
  qualityToBitrate
} from '../src/renderer/services/musicSourcePluginProtocol';
import {
  getMusicSourcePluginId,
  getMusicSourcePluginKey,
  isMusicSourcePluginKey
} from '../src/renderer/types/musicSourcePlugin';
import {
  detectMusicSourcePluginDialect,
  hashMusicSource,
  parseMusicFreeVars,
  parseMusicSourcePluginMeta,
  sanitizeMusicSourcePlatform
} from '../src/renderer/utils/musicSourcePlugin';
import { isSongDurationMatched, rankMusicFreeMatches } from '../src/renderer/utils/songMatch';
import {
  buildPluginMediaUrl,
  parsePluginMediaUrl,
  validatePluginMediaSource
} from '../src/shared/musicSourcePlugin';

const NATIVE_SOURCE = `/**
 * @name 测试音源
 * @version 1.2.0
 * @author tester
 * @var token | 访问令牌 | secret | required | 请输入令牌
 */
module.exports = {
  platform: 'test-source',
  getMediaSource: async (item, quality, ctx) => ({ url: 'https://example.com/a.mp3' })
};`;

const MUSICFREE_SOURCE = `module.exports = {
  platform: 'demo',
  userVariables: [{ key: 'apikey', name: 'API Key', type: 'password' }],
  getMediaSource: async (musicBase, quality) => 'https://example.com/b.flac'
};`;

const LX_SOURCE = `/*!


*/
const { EVENT_NAMES } = globalThis.lx;
globalThis.lx.on(EVENT_NAMES.request, () => {});`;

describe('detectMusicSourcePluginDialect', () => {
  it('识别 Alger 原生插件', () => {
    expect(detectMusicSourcePluginDialect(NATIVE_SOURCE)).toBe('native');
  });

  it('识别 MusicFree 插件', () => {
    expect(detectMusicSourcePluginDialect(MUSICFREE_SOURCE)).toBe('musicfree');
  });

  it('识别 LX Music 插件', () => {
    expect(detectMusicSourcePluginDialect(LX_SOURCE)).toBe('lxmusic');
  });

  it('空内容返回 null', () => {
    expect(detectMusicSourcePluginDialect('')).toBeNull();
    expect(detectMusicSourcePluginDialect('const x = 1;')).toBeNull();
  });
});

describe('parseMusicSourcePluginMeta', () => {
  it('解析原生插件元信息与变量', () => {
    const meta = parseMusicSourcePluginMeta(NATIVE_SOURCE);
    expect(meta.name).toBe('测试音源');
    expect(meta.version).toBe('1.2.0');
    expect(meta.author).toBe('tester');
    expect(meta.platform).toBe('test-source');
    expect(meta.vars).toHaveLength(1);
    expect(meta.vars[0]).toMatchObject({
      key: 'token',
      label: '访问令牌',
      type: 'secret',
      required: true
    });
  });

  it('无元信息时回退到 platform 字段', () => {
    const meta = parseMusicSourcePluginMeta(MUSICFREE_SOURCE);
    expect(meta.platform).toBe('demo');
    expect(meta.name).toBe('demo');
  });
});

describe('parseMusicFreeVars', () => {
  it('归一化 MusicFree userVariables', () => {
    const vars = parseMusicFreeVars([
      { key: 'apikey', name: 'API Key', type: 'password' },
      { key: 'homepage', title: '主页', type: 'text' },
      'invalid'
    ]);
    expect(vars).toHaveLength(2);
    expect(vars[0]).toMatchObject({ key: 'apikey', type: 'secret' });
    expect(vars[1]).toMatchObject({ key: 'homepage', type: 'text' });
  });
});

describe('validatePluginMediaSource', () => {
  it('接受合法返回值', () => {
    const media = validatePluginMediaSource({
      url: 'https://example.com/a.mp3',
      headers: { Referer: 'https://example.com' },
      format: 'MP3',
      br: 320000
    });
    expect(media).toMatchObject({ url: 'https://example.com/a.mp3', format: 'mp3', br: 320000 });
  });

  it('拒绝非 http(s) URL', () => {
    expect(validatePluginMediaSource({ url: 'file:///etc/passwd' })).toBeNull();
    expect(validatePluginMediaSource({ url: 'javascript:alert(1)' })).toBeNull();
  });

  it('拒绝非法请求头', () => {
    expect(
      validatePluginMediaSource({ url: 'https://a.com/a.mp3', headers: { Host: 'evil.com' } })
    ).toBeNull();
    expect(
      validatePluginMediaSource({ url: 'https://a.com/a.mp3', headers: { Bad: 'a\r\nX: y' } })
    ).toBeNull();
  });
});

describe('plugin media url codec', () => {
  it('无请求头时直接透传原 URL', () => {
    expect(buildPluginMediaUrl('https://example.com/a.mp3')).toBe('https://example.com/a.mp3');
  });

  it('编码后可还原 URL 与请求头', () => {
    const proxied = buildPluginMediaUrl('https://example.com/a.mp3', {
      Referer: 'https://example.com',
      'User-Agent': 'Alger/1.0'
    });
    expect(proxied.startsWith('pluginmedia://')).toBe(true);
    const parsed = parsePluginMediaUrl(proxied);
    expect(parsed).toEqual({
      url: 'https://example.com/a.mp3',
      headers: { Referer: 'https://example.com', 'User-Agent': 'Alger/1.0' }
    });
  });

  it('拒绝伪造的非 http 目标', () => {
    const forged = `pluginmedia://p/?d=${encodeURIComponent(
      JSON.stringify({ url: 'file:///etc/passwd' })
    )}`;
    expect(parsePluginMediaUrl(forged)).toBeNull();
    expect(parsePluginMediaUrl('pluginmedia://p/')).toBeNull();
    expect(parsePluginMediaUrl('https://example.com')).toBeNull();
  });
});

describe('musicSourcePluginProtocol', () => {
  it('音质映射到各方言', () => {
    expect(getPluginQuality('lossless', 'musicfree')).toBe('super');
    expect(getPluginQuality('exhigh', 'musicfree')).toBe('high');
    expect(getPluginQuality('lossless', 'lxmusic')).toBe('flac');
    expect(getPluginQuality('exhigh', 'native')).toBe('exhigh');
  });

  it('MusicFree 音质阶梯从目标开始降级', () => {
    // 目标档优先，随后按剩余档位依次补齐
    expect(getMusicFreeQualityLadder('standard')).toEqual(['low', 'standard', 'high', 'super']);
    expect(getMusicFreeQualityLadder('lossless')).toEqual(['super', 'high', 'standard', 'low']);
  });

  it('从 URL 推断音频格式', () => {
    expect(inferPluginAudioFormat('https://a.com/x.flac?sign=1')).toBe('flac');
    expect(inferPluginAudioFormat('https://a.com/x', 999000)).toBe('flac');
    expect(inferPluginAudioFormat('https://a.com/x')).toBe('mp3');
  });

  it('qualityToBitrate 数值合理', () => {
    expect(qualityToBitrate('standard')).toBe(128000);
    expect(qualityToBitrate('unknown')).toBe(320000);
  });
});

describe('plugin source key helpers', () => {
  it('plugin key 读写对称', () => {
    const key = getMusicSourcePluginKey('abc123');
    expect(key).toBe('plugin:abc123');
    expect(isMusicSourcePluginKey(key)).toBe(true);
    expect(isMusicSourcePluginKey('gdmusic')).toBe(false);
    expect(getMusicSourcePluginId(key)).toBe('abc123');
    expect(getMusicSourcePluginId('gdmusic')).toBe('gdmusic');
  });
});

describe('rankMusicFreeMatches', () => {
  const target = {
    id: '1974443814',
    title: '我记得',
    artists: ['赵雷'],
    album: '署前街少年',
    duration: 329
  };
  const rankedIds = (candidates: Array<Record<string, unknown>>, to = target) =>
    rankMusicFreeMatches(candidates, to).map((item) => item.id);

  it('同名同歌手的多个版本：时长对得上的在前，其次专辑相同，现场与翻唱不要', () => {
    expect(
      rankedIds([
        { id: 'live', title: '我记得 (Live版)', artist: '赵雷', album: '没有信号 LIVE' },
        { id: 'cover', title: '我记得（Cover 赵雷）', artist: '赵雷', album: '' },
        { id: 'unknown', title: '我记得', artist: '赵雷', album: '' },
        { id: 'album', title: '我记得', artist: '赵雷', album: '署前街少年' },
        { id: 'single', title: '我记得', artist: '赵雷', album: '', duration: 330 },
        { id: 'studio', title: '我记得', artist: '赵雷', album: '署前街少年', duration: 329 }
      ])
    ).toEqual(['studio', 'single', 'album', 'unknown']);
  });

  it('条目自带的时长对不上就不要，毫秒单位的时长照常比对', () => {
    expect(
      rankedIds([
        { id: 'concert', title: '我记得', artist: '赵雷', album: '署前街少年', duration: 385 },
        { id: 'clip', title: '我记得', artist: '赵雷', album: '署前街少年', duration: 60 },
        { id: 'ms', title: '我记得', artist: '赵雷', album: '', duration: 329891 }
      ])
    ).toEqual(['ms']);
  });

  it('歌手对不上、只有伴奏或歌名只是包含关系时不匹配', () => {
    expect(
      rankedIds([
        { id: 1, title: '我记得', artist: '赵广瑞', album: '赵雷2026北京鸟巢' },
        { id: 2, title: '我记得 (伴奏)', artist: '赵雷', album: '署前街少年' },
        { id: 3, title: '我记得你', artist: '赵雷', album: '' },
        { id: 4, title: '我记得', album: '' }
      ])
    ).toEqual([]);
  });

  it('括号备注、连字符附注、合作歌手与歌手别名写法不同仍算同一首', () => {
    expect(
      rankedIds([
        { id: 'kw', title: '我记得 (电视剧《小城》插曲)', artist: '赵雷&乐队', album: '' },
        { id: 'note', title: '我记得-《小城》网络电影插曲', artist: '赵雷', album: '' }
      ])
    ).toEqual(['kw', 'note']);
    expect(
      rankedIds([{ id: 'alias', title: '起风了', artist: '买辣椒也用券', album: '起风了' }], {
        ...target,
        title: '起风了',
        artists: ['冯沁苑(买辣椒也用券)']
      })
    ).toEqual(['alias']);
  });

  it('ID 相同的条目排最前（插件与歌曲同平台）', () => {
    expect(
      rankedIds([
        { id: 3436880847, title: '我记得', artist: '赵雷', album: '署前街少年', duration: 329 },
        { id: 1974443814, title: '我记得', artist: 'Zhao Lei', album: '' }
      ])
    ).toEqual([1974443814, 3436880847]);
  });

  it('原曲本身是现场版时只接受现场版', () => {
    expect(
      rankedIds(
        [
          { id: 'studio', title: '我记得', artist: '赵雷', album: '署前街少年' },
          { id: 'live', title: '我记得 (Live)', artist: '赵雷', album: '没有信号 LIVE' }
        ],
        { ...target, title: '我记得 (Live)', album: '' }
      )
    ).toEqual(['live']);
  });
});

describe('isSongDurationMatched', () => {
  it('同一录音的秒级误差算对得上', () => {
    expect(isSongDurationMatched(269.4, 269)).toBe(true);
    expect(isSongDurationMatched(267.5, 269)).toBe(true);
  });

  it('试听片段、另一个版本、读不出时长都算对不上', () => {
    expect(isSongDurationMatched(30, 269)).toBe(false);
    expect(isSongDurationMatched(60.1, 269)).toBe(false);
    expect(isSongDurationMatched(281, 269)).toBe(false);
    expect(isSongDurationMatched(Number.POSITIVE_INFINITY, 269)).toBe(false);
    expect(isSongDurationMatched(Number.NaN, 269)).toBe(false);
  });
});

describe('hashMusicSource & sanitizeMusicSourcePlatform', () => {
  it('相同源码哈希稳定', () => {
    expect(hashMusicSource(NATIVE_SOURCE)).toBe(hashMusicSource(NATIVE_SOURCE));
    expect(hashMusicSource(NATIVE_SOURCE)).not.toBe(hashMusicSource(MUSICFREE_SOURCE));
  });

  it('平台名清洗非法字符', () => {
    expect(sanitizeMusicSourcePlatform('My Source!$', 'fallback')).toBe('My-Source');
    expect(sanitizeMusicSourcePlatform('///', 'fallback')).toBe('fallback');
  });
});
