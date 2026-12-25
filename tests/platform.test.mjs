import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

import {
  detectPlatform,
  classifyGpuRenderer,
  buildPerformanceProfile,
  normalizeWheelDelta,
  getViewportSize,
} from '../js/platform.js';
import { selectDelegates } from '../js/hands.js';

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');

test('平台识别：苹果手机 iOS Safari 与老款小屏 iPhone 分档', () => {
  const iphone15 = detectPlatform({
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      maxTouchPoints: 5,
      hardwareConcurrency: 6,
    },
    window: { innerWidth: 393, innerHeight: 852, devicePixelRatio: 3 },
    coarsePointer: true,
    finePointer: false,
    hoverCapable: false,
  });
  assert.equal(iphone15.os, 'ios');
  assert.equal(iphone15.browser, 'safari');
  assert.equal(iphone15.isPhone, true);
  assert.equal(iphone15.needsCameraGesture, true);
  const p15 = buildPerformanceProfile(iphone15);
  assert.equal(p15.tier, 'medium');
  assert.equal(p15.useOctahedron, true);
  assert.equal(p15.maxPixelRatio, 1.25);

  const iphoneSE = detectPlatform({
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
      maxTouchPoints: 5,
    },
    window: { innerWidth: 375, innerHeight: 667, devicePixelRatio: 2 },
    coarsePointer: true,
  });
  const pSE = buildPerformanceProfile(iphoneSE);
  assert.equal(pSE.tier, 'low');
  assert.equal(pSE.maxPixelRatio, 1.0);
});

test('平台识别：iPadOS 桌面 UA 伪装仍能识别为 iOS 平板而非 macOS', () => {
  const ipad = detectPlatform({
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      maxTouchPoints: 5,
      hardwareConcurrency: 8,
    },
    window: { innerWidth: 1024, innerHeight: 768, devicePixelRatio: 2 },
    coarsePointer: true,
    finePointer: false,
    hoverCapable: false,
  });
  assert.equal(ipad.os, 'ios');
  assert.equal(ipad.isTablet, true);
  assert.equal(ipad.isMobile, true);
  assert.equal(ipad.needsCameraGesture, true);
});

test('平台识别：安卓高中低端机与微信内置 WebView 分档', () => {
  const androidMid = detectPlatform({
    navigator: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36',
      maxTouchPoints: 5,
      hardwareConcurrency: 8,
      deviceMemory: 8,
    },
    window: { innerWidth: 412, innerHeight: 915, devicePixelRatio: 2.625 },
    coarsePointer: true,
  });
  assert.equal(androidMid.os, 'android');
  assert.equal(androidMid.browser, 'chrome');
  assert.equal(buildPerformanceProfile(androidMid).tier, 'medium');

  const wechatLow = detectPlatform({
    navigator: {
      userAgent: 'Mozilla/5.0 (Linux; Android 12; Redmi Note 11; wv) AppleWebKit/537.36 MicroMessenger/8.0.50 Mobile Safari/537.36',
      maxTouchPoints: 5,
      hardwareConcurrency: 8,
      deviceMemory: 4,
    },
    window: { innerWidth: 393, innerHeight: 873, devicePixelRatio: 2.75 },
    coarsePointer: true,
  });
  assert.equal(wechatLow.isWeChat, true);
  assert.equal(wechatLow.isAndroidWebView, true);
  const pLow = buildPerformanceProfile(wechatLow);
  assert.equal(pLow.tier, 'low');
  assert.equal(pLow.treeParticles, 550);
  assert.equal(pLow.bloomScale, 0.25);
});

test('平台识别：Windows 触屏笔记本不误判为手机，macOS / Linux / 软件 GPU 正确分档', () => {
  const winTouch = detectPlatform({
    navigator: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
      platform: 'Win32',
      maxTouchPoints: 10,
      hardwareConcurrency: 12,
      deviceMemory: 16,
    },
    window: { innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1.5 },
    coarsePointer: false,
    finePointer: true,
    hoverCapable: true,
  });
  assert.equal(winTouch.os, 'windows');
  assert.equal(winTouch.browser, 'edge');
  assert.equal(winTouch.isDesktop, true);
  assert.equal(winTouch.isMobile, false);
  assert.equal(winTouch.needsCameraGesture, false);
  assert.equal(buildPerformanceProfile(winTouch).tier, 'ultra');

  const linuxFx = detectPlatform({
    navigator: {
      userAgent: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0',
      platform: 'Linux x86_64',
      hardwareConcurrency: 8,
    },
    window: { innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1 },
    finePointer: true,
    hoverCapable: true,
  });
  assert.equal(linuxFx.os, 'linux');
  assert.equal(linuxFx.browser, 'firefox');
  assert.equal(buildPerformanceProfile(linuxFx).tier, 'high');

  // 软件渲染器（SwiftShader / llvmpipe / Basic Render）强制落 low 档且关 Bloom 与 PMREM，delegate 直走 CPU
  const swGpu = classifyGpuRenderer('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)');
  assert.equal(swGpu.isSoftware, true);
  const swProfile = buildPerformanceProfile(linuxFx, swGpu);
  assert.equal(swProfile.tier, 'low');
  assert.equal(swProfile.bloomEnabled, false);
  assert.equal(swProfile.useEnvMap, false);
  assert.deepEqual(selectDelegates({ mobile: false, isSoftware: true }), ['CPU']);

  // 低端移动 Mali-G52 识别
  assert.equal(classifyGpuRenderer('Mali-G52 MC2').isLowMobileGpu, true);
  // 老核显 Intel UHD 识别并降到 medium
  const uhd = classifyGpuRenderer('ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0)');
  assert.equal(uhd.isIntegratedDesktop, true);
  assert.equal(buildPerformanceProfile(winTouch, uhd).tier, 'medium');
});

test('跨系统滚轮归一化：Firefox 行模式、macOS 触控板捏合与高速滚轮封顶', () => {
  const chromeWheel = normalizeWheelDelta({ deltaY: 100, deltaMode: 0, ctrlKey: false });
  const firefoxLine = normalizeWheelDelta({ deltaY: 3, deltaMode: 1, ctrlKey: false });
  assert.ok(Math.abs(chromeWheel - firefoxLine) < 10, `Firefox 行滚轮应与 Chrome 像素滚轮接近: ${firefoxLine} vs ${chromeWheel}`);

  const macPinch = normalizeWheelDelta({ deltaY: -10, deltaMode: 0, ctrlKey: true });
  assert.ok(macPinch < -15, `macOS 触控板捏合应有明显缩放手感，实际 ${macPinch}`);

  assert.equal(normalizeWheelDelta({ deltaY: 9999, deltaMode: 0 }), 180);
  assert.equal(normalizeWheelDelta({ deltaY: -9999, deltaMode: 0 }), -180);
});

test('视口尺寸优先 visualViewport（防 iOS/Android 地址栏伸缩裁切）', () => {
  const vp = getViewportSize({ innerWidth: 390, innerHeight: 844, visualViewport: { width: 390, height: 742.4 } });
  assert.deepEqual(vp, { width: 390, height: 742 });
});

test('跨端兼容性回归守护：着色器/FBO/上下文丢失/摄像头降级/无阻塞字体/100dvh', () => {
  const ribbonSrc = fs.readFileSync(path.join(root, 'js/ribbon.js'), 'utf8');
  const treeSrc = fs.readFileSync(path.join(root, 'js/tree.js'), 'utf8');
  const introSrc = fs.readFileSync(path.join(root, 'js/intro.js'), 'utf8');
  const handsSrc = fs.readFileSync(path.join(root, 'js/hands.js'), 'utf8');
  const touchSrc = fs.readFileSync(path.join(root, 'js/touch.js'), 'utf8');
  const gyroSrc = fs.readFileSync(path.join(root, 'js/gyro.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(root, 'css/app.css'), 'utf8');

  assert.ok(ribbonSrc.includes('max(0.0001, 1.0 - t)'), 'ribbon.js 必须避免 GLSL pow(0.0, y) NaN');
  assert.ok(ribbonSrc.includes('uMaxPointSize'), 'ribbon.js 必须支持硬件点尺寸上限');
  assert.ok(treeSrc.includes('webglcontextlost') && treeSrc.includes('webglcontextrestored'), 'tree.js 必须处理 WebGL 上下文丢失与恢复');
  assert.ok(treeSrc.includes('UnsignedByteType'), 'tree.js 必须有低端安卓半浮点 FBO 降级');
  assert.ok(treeSrc.includes('max(0.15, -mv.z)'), 'tree.js 消散着色器必须防 -mv.z 除零');
  assert.ok(introSrc.includes('uMaxPointSize') && introSrc.includes('UnsignedByteType'), 'intro.js 必须限制爆散点尺寸并支持 FBO 降级');
  assert.ok(handsSrc.includes('IDB_OPEN_TIMEOUT'), 'hands.js 必须给 IndexedDB 加超时防隐身模式挂死');
  assert.ok(handsSrc.includes('videoWidth > 0') && handsSrc.includes('_lastDetectTs'), 'hands.js 必须防首帧 0×0 与时间戳冲突');
  assert.ok(handsSrc.includes('webkit-playsinline') && handsSrc.includes('x5-playsinline'), 'hands.js 必须兼容 iOS Safari 与微信 X5 内联视频');
  assert.ok(touchSrc.includes('gesturestart'), 'touch.js 必须拦截 iOS Safari 原生双指缩放');
  assert.ok(gyroSrc.includes('270'), 'gyro.js 必须兼容 Android Chrome 横屏 270°');
  assert.ok(htmlSrc.includes('media="print"'), 'index.html Google 字体必须非阻塞加载');
  assert.ok(cssSrc.includes('100dvh') && cssSrc.includes('overscroll-behavior: none'), 'app.css 必须适配 100dvh 与防橡皮筋回弹');
  assert.ok(!cssSrc.includes('blur(14px)'), '桌面悬浮面板不能对活 WebGL 画布做 14px backdrop-filter 模糊');
  assert.ok(cssSrc.includes('#photo-viewer.on') && cssSrc.includes('backdrop-filter: blur(24px)'), '打开照片时应使用官网级全屏毛玻璃背景虚化');
  assert.ok(cssSrc.includes('.photo-viewer-frame'), '打开照片时应带实体相框（无光效）');
  assert.ok(!treeSrc.includes('focusGlow') && !treeSrc.includes('frameGlowTexture'), '打开照片不能叠加任何额外光效/辉光');
  assert.ok(treeSrc.includes('_bindPhotoAsset') && treeSrc.includes('new THREE.CanvasTexture(canvas)') && treeSrc.includes('fullSrc'), '上传照片必须按最终尺寸新建 CanvasTexture 防 WebGL2 黑框，并保留原图 fullSrc');
  const mainSrc = fs.readFileSync(path.join(root, 'js/main.js'), 'utf8');
  assert.ok(mainSrc.includes('photo-viewer-frame') && mainSrc.includes('photo-viewer-img') && mainSrc.includes('photo-open'), '打开照片应使用带相框的纯净查看器还原照片本体');
  assert.ok(handsSrc.includes('_detectCostMs'), 'hands.js 必须根据推理耗时自适应节流');
  const cfgSrc = fs.readFileSync(path.join(root, 'js/config.js'), 'utf8');
  assert.ok(/photos:\s*\{[\s\S]*?max:\s*15\b/.test(cfgSrc), '照片上限应为 15 张');
});
