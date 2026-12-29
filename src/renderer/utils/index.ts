import { computed } from 'vue';

import { useSettingsStore } from '@/store/modules/settings';

// 设置歌手背景图片
export const setBackgroundImg = (url: String) => {
  return `background-image:url(${url})`;
};
// 设置动画类型
export const setAnimationClass = (type: String) => {
  const settingsStore = useSettingsStore();
  if (settingsStore.setData && settingsStore.setData.noAnimate) {
    return '';
  }
  const speed = settingsStore.setData?.animationSpeed || 1;

  let speedClass = '';
  if (speed <= 0.3) speedClass = 'animate__slower';
  else if (speed <= 0.8) speedClass = 'animate__slow';
  else if (speed >= 2.5) speedClass = 'animate__faster';
  else if (speed >= 1.5) speedClass = 'animate__fast';

  return `animate__animated ${type}${speedClass ? ` ${speedClass}` : ''}`;
};
// 设置动画延时
export const setAnimationDelay = (index: number = 6, time: number = 50) => {
  const settingsStore = useSettingsStore();
  if (settingsStore.setData?.noAnimate) {
    return '';
  }
  const speed = settingsStore.setData?.animationSpeed || 1;
  return `animation-delay:${(index * time) / (speed * 2)}ms`;
};

// 计算动画延迟(秒) - 用于新的动画效果
// 根据动画速度配置自动调整延迟时间
export const calculateAnimationDelay = (index: any, baseDelay: number = 0.03): string => {
  const settingsStore = useSettingsStore();
  if (settingsStore.setData?.noAnimate) {
    return '0s';
  }
  const speed = settingsStore.setData?.animationSpeed || 1;
  // 速度越快，延迟应该越短，所以除以 speed
  const delay = (index * baseDelay) / speed;
  return `${delay.toFixed(3)}s`;
};

// 将秒转换为时长字符串：<1 小时为 mm:ss，>=1 小时进位为 h:mm:ss
export const secondToMinute = (s: number) => {
  if (!s || s < 0) {
    return '00:00';
  }
  const hour: number = Math.floor(s / 3600);
  const minute: number = Math.floor((s % 3600) / 60);
  const second: number = Math.floor(s % 60);
  const pad = (n: number): string => (n > 9 ? `${n}` : `0${n}`);
  if (hour > 0) {
    return `${hour}:${pad(minute)}:${pad(second)}`;
  }
  return `${pad(minute)}:${pad(second)}`;
};

// 格式化数字 千,万, 百万, 千万,亿
const units = [
  { value: 1e8, symbol: '亿' },
  { value: 1e4, symbol: '万' }
];

export const formatNumber = (num: string | number) => {
  num = Number(num);
  for (let i = 0; i < units.length; i++) {
    if (num >= units[i].value) {
      // 99,999,999 rounds to 10000.0万, which is 1.0亿
      const larger = units[i - 1];
      if (larger && Number((num / units[i].value).toFixed(1)) * units[i].value >= larger.value) {
        return `${(num / larger.value).toFixed(1)}${larger.symbol}`;
      }
      return `${(num / units[i].value).toFixed(1)}${units[i].symbol}`;
    }
  }
  return num.toString();
};

export const getImgUrl = (url: string | undefined, size: string = '') => {
  if (!url) return '';

  // base64 Data URL 和本地文件路径不需要添加尺寸参数
  if (url.startsWith('data:') || url.startsWith('local://')) return url;

  if (url.includes('thumbnail')) {
    // 只替换最后一个 thumbnail 参数的尺寸
    return url.replace(/thumbnail=\d+y\d+(?!.*thumbnail)/, `thumbnail=${size}`);
  }

  const imgUrl = `${url}?param=${size}`;
  return imgUrl;
};

export const isMobile = computed(() => {
  const settingsStore = useSettingsStore();
  return settingsStore.isMobile;
});

export const isElectron = (window as any).electron !== undefined;

export const isLyricWindow = computed(() => {
  return window.location.hash.includes('lyric');
});

export const getSetData = (): any => {
  let setData = null;
  if (window.electron) {
    setData = window.electron.ipcRenderer.sendSync('get-store-value', 'set');
  } else {
    const settingsStore = useSettingsStore();
    setData = settingsStore.setData;
  }
  return setData;
};

// 网易云 CDN 返回的音频地址是 http://，页面在 https 下会被浏览器按
// 混合内容拦截（iOS Safari 尤其严格），这些域名都支持 https，统一升级。
const HTTPS_CAPABLE_MEDIA_HOST = /(^|\.)(126\.net|163\.com)$/i;

export const normalizeMediaUrl = (url?: string): string => {
  if (!url || !url.startsWith('http://')) return url as string;
  if (typeof window === 'undefined' || window.location.protocol !== 'https:') return url;
  try {
    if (!HTTPS_CAPABLE_MEDIA_HOST.test(new URL(url).hostname)) return url;
  } catch {
    return url;
  }
  return `https://${url.slice('http://'.length)}`;
};
