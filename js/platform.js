/**
 * 跨端系统检测与分级性能配置（纯函数，无 DOM 副作用，可单测）。
 *
 * 覆盖：
 * - 苹果手机 / iPad（iOS / iPadOS，含桌面 UA 伪装的 iPad）
 * - 安卓手机 / 平板（Chrome / 厂商浏览器 / 微信 / QQ / WebView，低中高端分档）
 * - 电脑端（macOS / Windows / Linux，含触屏笔记本防误判、核显/软件渲染降档）
 */

/**
 * 解析操作系统、浏览器、触控形态与硬件信号。
 * @param {object} [env] 可注入测试环境，默认读取当前浏览器全局对象
 */
export function detectPlatform(env) {
  const nav = env?.navigator ?? (typeof navigator !== 'undefined' ? navigator : {});
  const win = env?.window ?? (typeof window !== 'undefined' ? window : {});

  const ua = String(nav.userAgent || '');
  const platform = String(nav.platform || '');
  const maxTouchPoints = Number(nav.maxTouchPoints || 0);
  const cores = Number(nav.hardwareConcurrency || 0);
  const memoryGB = Number(nav.deviceMemory || 0); // Safari/Firefox 为 0（不暴露）
  const dpr = Number(win.devicePixelRatio || 1);
  const width = Number(win.innerWidth || 1280);
  const height = Number(win.innerHeight || 720);
  const minSide = Math.min(width, height);
  const maxSide = Math.max(width, height);

  const matchMedia = typeof win.matchMedia === 'function' ? win.matchMedia.bind(win) : null;
  const coarsePointer = env?.coarsePointer ?? Boolean(matchMedia?.('(pointer: coarse)')?.matches);
  const finePointer = env?.finePointer ?? Boolean(matchMedia?.('(pointer: fine)')?.matches);
  const hoverCapable = env?.hoverCapable ?? Boolean(matchMedia?.('(hover: hover)')?.matches);
  const reducedMotion = env?.reducedMotion ?? Boolean(matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

  // --- 操作系统判定 ---
  const isIPhoneOrIPod = /iPhone|iPod/i.test(ua);
  const isIPadUA = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && maxTouchPoints > 1);
  const isIOS = isIPhoneOrIPod || isIPadUA;
  const isAndroid = /Android/i.test(ua);
  const isMacOS = !isIOS && (/Mac OS X|Macintosh/i.test(ua) || /Mac/i.test(platform));
  const isWindows = /Windows NT|Win32|Win64/i.test(ua) || /Win/i.test(platform);
  const isLinux = !isAndroid && (/Linux|X11/i.test(ua) || /Linux/i.test(platform));

  const os = isIOS ? 'ios'
    : isAndroid ? 'android'
      : isMacOS ? 'macos'
        : isWindows ? 'windows'
          : isLinux ? 'linux'
            : 'other';

  // --- 浏览器与内置 WebView 判定 ---
  const isWeChat = /MicroMessenger/i.test(ua);
  const isQQ = /\bQQ\/|MQQBrowser/i.test(ua);
  const isInAppBrowser = isWeChat || isQQ || /Weibo|BytedanceWebview|AlipayClient|DingTalk|BaiduBoxApp/i.test(ua);
  const isAndroidWebView = isAndroid && (/; wv\)/i.test(ua) || isInAppBrowser);
  const isEdge = /EdgA|EdgiOS|Edg\//i.test(ua);
  const isFirefox = /Firefox|FxiOS/i.test(ua);
  const isChrome = !isEdge && /Chrome|CriOS/i.test(ua);
  const isSafari = !isChrome && !isEdge && !isFirefox && /Safari/i.test(ua);

  const browser = isWeChat ? 'wechat'
    : isQQ ? 'qq'
      : isAndroidWebView ? 'webview'
        : isEdge ? 'edge'
          : isFirefox ? 'firefox'
            : isChrome ? 'chrome'
              : isSafari ? 'safari'
                : 'other';

  // --- 设备形态判定：避免把 Windows 触屏笔记本误判成手机 ---
  const isDesktopTouchLaptop = (isWindows || isMacOS || isLinux) && finePointer && hoverCapable;
  const isTablet = isIPadUA || (isAndroid && !/Mobile/i.test(ua) && minSide >= 600);
  const isPhone = isIPhoneOrIPod
    || (isAndroid && !isTablet)
    || (!isDesktopTouchLaptop && !isTablet && (coarsePointer || minSide < 720));
  const isMobile = isPhone || isTablet;
  const isTouchPrimary = isMobile || (coarsePointer && !finePointer);

  // iOS/iPadOS 与移动端浏览器要求用户点击后才能调起摄像头
  const needsCameraGesture = isMobile || isIOS || isInAppBrowser;

  return {
    os,
    browser,
    isIOS,
    isAndroid,
    isMacOS,
    isWindows,
    isLinux,
    isPhone,
    isTablet,
    isMobile,
    isDesktop: !isMobile,
    isTouchPrimary,
    isInAppBrowser,
    isWeChat,
    isAndroidWebView,
    isSafari,
    isFirefox,
    needsCameraGesture,
    reducedMotion,
    cores,
    memoryGB,
    dpr,
    width,
    height,
    minSide,
    maxSide,
  };
}

/**
 * 检测 WebGL 渲染器字符串是否为软件渲染（llvmpipe / SwiftShader / Basic Render Driver 等）
 * 或已知低端移动 GPU。
 */
export function classifyGpuRenderer(rendererStr = '') {
  const s = String(rendererStr || '');
  const isSoftware = /SwiftShader|llvmpipe|softpipe|Software|Microsoft Basic Render|Google SwiftShader|Apple Software/i.test(s);
  const isLowMobileGpu = /Mali-4\d\d|Mali-T\d\d\d|Mali-G3\d|Mali-G5[12]|Adreno\s*\(TM\)\s*[345]\d\d|Adreno\s*\(TM\)\s*61[0-9]|PowerVR\s*(GE|SGX)/i.test(s);
  const isIntegratedDesktop = /Intel\(R\)\s*(HD|UHD)\s*Graphics|Mesa Intel/i.test(s);
  return { isSoftware, isLowMobileGpu, isIntegratedDesktop };
}

/**
 * 按平台与 GPU 能力输出 4 档运行配置：low / medium / high / ultra。
 * 目标：所有系统稳住 60fps、不黑屏、不发热卡死。
 */
export function buildPerformanceProfile(plat, gpuInfo = {}) {
  const { isSoftware = false, isLowMobileGpu = false, isIntegratedDesktop = false } = gpuInfo;

  let tier;
  if (isSoftware) {
    tier = 'low';
  } else if (plat.isPhone) {
    const lowAndroid = plat.isAndroid && (
      isLowMobileGpu
      || plat.isAndroidWebView
      || (plat.memoryGB > 0 && plat.memoryGB <= 4)
      || (plat.cores > 0 && plat.cores <= 4)
    );
    const olderIOS = plat.isIOS && (plat.minSide <= 375 && plat.dpr <= 2);
    tier = (lowAndroid || olderIOS) ? 'low' : (plat.isIOS ? 'medium' : 'medium');
  } else if (plat.isTablet) {
    tier = (isLowMobileGpu || (plat.memoryGB > 0 && plat.memoryGB <= 4)) ? 'low' : 'medium';
  } else {
    // 电脑端（macOS / Windows / Linux）
    if ((plat.cores > 0 && plat.cores <= 4) || (plat.memoryGB > 0 && plat.memoryGB <= 4) || isIntegratedDesktop) {
      tier = 'medium';
    } else if (plat.cores >= 8 && !plat.isFirefox) {
      tier = 'ultra';
    } else {
      tier = 'high';
    }
  }

  const presets = {
    low: {
      tier: 'low',
      maxPixelRatio: plat.isMobile ? 1.0 : 1.25,
      minPixelRatio: 0.6,
      bloomEnabled: !isSoftware,
      bloomScale: 0.25,
      treeParticles: plat.isMobile ? 550 : 900,
      snowCount: 160,
      ribbonCount: 2400,
      ornamentGifts: 2,
      ornamentBows: 2,
      ornamentDensity: 0.35,
      introCount: 4000,
      textCount: 4500,
      vortexCount: 700,
      defaultPhotos: 4,
      useOctahedron: true,
      useEnvMap: !isSoftware,
      camWidth: 320,
      camHeight: 240,
      handFpsActive: 15,
      handFpsIdle: 8,
      maxPointSize: 48,
    },
    medium: {
      tier: 'medium',
      maxPixelRatio: plat.isMobile ? 1.25 : 1.5,
      minPixelRatio: plat.isMobile ? 0.65 : 0.75,
      bloomEnabled: true,
      bloomScale: plat.isMobile ? 0.35 : 0.45,
      treeParticles: plat.isMobile ? 800 : 1200,
      snowCount: plat.isMobile ? 260 : 450,
      ribbonCount: plat.isMobile ? 3500 : 6000,
      ornamentGifts: plat.isMobile ? 3 : 4,
      ornamentBows: 2,
      ornamentDensity: plat.isMobile ? 0.45 : 0.75,
      introCount: plat.isMobile ? 6000 : 11000,
      textCount: plat.isMobile ? 6000 : 9500,
      vortexCount: plat.isMobile ? 1000 : 1800,
      defaultPhotos: 5,
      useOctahedron: plat.isMobile,
      useEnvMap: true,
      camWidth: plat.isMobile ? 320 : 480,
      camHeight: plat.isMobile ? 240 : 360,
      handFpsActive: plat.isMobile ? 20 : 25,
      handFpsIdle: plat.isMobile ? 10 : 12,
      maxPointSize: plat.isMobile ? 56 : 80,
    },
    high: {
      tier: 'high',
      maxPixelRatio: 1.75,
      minPixelRatio: 0.75,
      bloomEnabled: true,
      bloomScale: 0.5,
      treeParticles: 1600,
      snowCount: 700,
      ribbonCount: 9000,
      ornamentGifts: 5,
      ornamentBows: 3,
      ornamentDensity: 1.0,
      introCount: 15000,
      textCount: 12000,
      vortexCount: 2400,
      defaultPhotos: 6,
      useOctahedron: false,
      useEnvMap: true,
      camWidth: 480,
      camHeight: 360,
      handFpsActive: 30,
      handFpsIdle: 15,
      maxPointSize: 96,
    },
    ultra: {
      tier: 'ultra',
      maxPixelRatio: 2.0,
      minPixelRatio: 0.75,
      bloomEnabled: true,
      bloomScale: 0.5,
      treeParticles: 1600,
      snowCount: 700,
      ribbonCount: 9000,
      ornamentGifts: 5,
      ornamentBows: 3,
      ornamentDensity: 1.0,
      introCount: 17000,
      textCount: 14000,
      vortexCount: 2600,
      defaultPhotos: 6,
      useOctahedron: false,
      useEnvMap: true,
      camWidth: 480,
      camHeight: 360,
      handFpsActive: 30,
      handFpsIdle: 15,
      maxPointSize: 110,
    },
  };

  return presets[tier];
}

/**
 * 归一化各操作系统/浏览器的滚轮与触控板缩放增量：
 * - Firefox (Windows/Linux) deltaMode=1 (LINE) 数值只有 ±3，需按行高放大
 * - macOS 触控板双指捏合（ctrlKey=true）数值小且密，放大后手感一致
 * - 限制单次最大步进，防止 Windows 高速滚轮一滚飞出视口
 */
export function normalizeWheelDelta({ deltaY = 0, deltaMode = 0, ctrlKey = false } = {}) {
  let d = Number(deltaY) || 0;
  if (deltaMode === 1) d *= 32;        // DOM_DELTA_LINE（Firefox）
  else if (deltaMode === 2) d *= 400;  // DOM_DELTA_PAGE
  if (ctrlKey) d *= 3.5;               // macOS / 笔记本触控板双指捏合
  const scaled = d * 0.6;
  return Math.max(-180, Math.min(180, scaled));
}

/**
 * 获取当前真实视口宽高：优先 visualViewport（修复 iOS Safari / Android Chrome 地址栏伸缩裁切）。
 */
export function getViewportSize(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return { width: 1280, height: 720 };
  const vv = win.visualViewport;
  const width = Math.max(1, Math.round((vv && vv.width) || win.innerWidth || 1280));
  const height = Math.max(1, Math.round((vv && vv.height) || win.innerHeight || 720));
  return { width, height };
}
