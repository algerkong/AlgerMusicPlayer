/**
 * 用 audio 元素读取远端音频的真实时长，与播放器（audioService）同一套加载与解码路径：
 * 这里加载失败的地址播放时同样会失败。
 *
 * @returns 时长（秒，流式地址可能是 Infinity）；'error' 表示不是可解码的音频；
 *          'timeout' 表示限时内没拿到元数据
 */
export const probeMediaDuration = (
  url: string,
  timeoutMs: number
): Promise<number | 'error' | 'timeout'> => {
  if (typeof Audio === 'undefined') return Promise.resolve('error');

  return new Promise((resolve) => {
    const audio = new Audio();
    audio.crossOrigin = 'anonymous';
    audio.preload = 'metadata';

    const finish = (result: number | 'error' | 'timeout') => {
      clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      // 释放连接：只要元数据，不要继续缓冲音频
      audio.removeAttribute('src');
      audio.load();
      resolve(result);
    };

    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    audio.onloadedmetadata = () => finish(audio.duration);
    audio.onerror = () => finish('error');
    audio.src = url;
  });
};
