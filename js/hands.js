/**
 * 手部追踪封装：MediaPipe HandLandmarker + 摄像头。
 *
 * 优先级：本地 vendor 文件 → CDN。
 * 本地优先是因为 jsdelivr 在国内经常慢到离谱（模型 8MB+），
 * 但如果你只拷了 js 没拷 vendor，它会自动退回 CDN，不至于直接废掉。
 *
 * 任何一步失败都只抛错、不阻塞页面：main.js 会接住错误并切到触摸/鼠标模式。
 *
 * 单文件版本里没有 vendor 目录，构建时会把 window.__HOLO_NO_VENDOR__ 设为 true，
 * 这里就会直接走 CDN，不会先撞一次 404。
 */

// 必须用官方 ESM 入口 vision_bundle.mjs：
// jsdelivr 的 `+esm` 会重写内部地址，wasm 加载器拿不到 ModuleFactory，
// 报「ModuleFactory not set」——单文件版（GitHub Pages / 隧道）就是这样彻底没手势的。
const CDN_MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/vision_bundle.mjs';

// 用 document.baseURI 而不是 import.meta.url：打包成单文件（经典脚本）后
// import.meta 是不存在的语法，直接用会让整个 bundle 解析失败。
const BASE = document.baseURI;
const HAS_VENDOR = !window.__HOLO_NO_VENDOR__;

const LOCAL_MP = new URL('vendor/tasks-vision.js', BASE).href;
const LOCAL_WASM = new URL('vendor/mediapipe/wasm', BASE).href;
const LOCAL_MODEL = new URL('vendor/mediapipe/hand_landmarker.task', BASE).href;

const CDN_WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm';
const CDN_MODEL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

/** 极简 IndexedDB 封装：只存 Blob/ArrayBuffer，够用就行 */
const IDB_NAME = 'holo-cache';
const IDB_STORE = 'files';

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await idbOpen();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } finally { db.close(); }
}

async function idbPut(key, value) {
  const db = await idbOpen();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export class HandTracker {
  constructor({ video, onHand, onStatus = () => {}, onFps = () => {}, onCameraReady = () => {}, mobile = false }) {
    this.video = video;
    this.onHand = onHand;
    this.onStatus = onStatus;
    this.onFps = onFps;
    this.onCameraReady = onCameraReady;
    this.mobile = mobile;

    this.landmarker = null;
    this.stream = null;
    this.running = false;
    this._loopToken = 0;       // 防止重复启动多条检测循环
    this._lastVideoTime = -1;
    this._lastFpsAt = 0;
    // 识别帧率上限：MediaPipe 跑在主线程，60fps 会把渲染帧打碎；
    // Rig 本身 60fps 指数平滑，手机 20fps / 桌面 30fps 手感无损且不抢渲染预算。
    this._activeFps = mobile ? 20 : 30;
    this._idleFps = mobile ? 12 : 15;
    this._fpsTarget = this._idleFps;
    this._lastDetectAt = 0;
    this._frames = 0;
  }

  /**
   * 动态 import：本地 vendor 缺文件时不至于让整个模块解析失败，
   * 而是回退到 CDN（静态 import 失败会直接白屏，这点很关键）。
   */
  async _loadMediapipe() {
    try {
      return await import(LOCAL_MP);
    } catch (err) {
      console.warn('[hands] 本地 tasks-vision 不可用，改用 CDN：', err);
      return await import(CDN_MP);
    }
  }

  /**
   * 模型字节：先查 IndexedDB，命中就零网络；没有才下载并存进去。
   *
   * 为什么要 IDB：GitHub Pages 给的是 cache-control: max-age=600，
   * 十分钟后浏览器就把 7.5MB 模型丢了，下次进来还得重下。
   * 存进 IDB 之后是永久缓存，第二次开始模型加载几乎是 0 秒。
   *
   * 只缓存字节，不改任何模型参数 —— 对手势判断零影响。
   */
  async _loadModelBytes(url) {
    const KEY = 'holo-hand-model-v1';

    try {
      const cached = await idbGet(KEY);
      if (cached && cached.byteLength > 1e6) {
        console.info('[hands] 模型命中本地缓存', (cached.byteLength / 1048576).toFixed(1), 'MB');
        return cached;
      }
    } catch (err) {
      console.warn('[hands] 读本地模型缓存失败：', err);
    }

    const res = await fetch(url, { cache: 'force-cache' });
    if (!res.ok) throw new Error(`model ${res.status}`);
    const buf = await res.arrayBuffer();
    try { await idbPut(KEY, buf); } catch (err) { console.warn('[hands] 写模型缓存失败：', err); }
    return buf;
  }

  /**
   * wasm 也走 IDB 缓存。
   * FilesetResolver.forVisionTasks(dir) 只返回 {wasmLoaderPath, wasmBinaryPath}，
   * 拿到后直接换成 blob URL 就行 —— 不用造什么假目录。
   * 这样 8.3MB 的 wasm 第二次开始是本地读取，零网络。
   */
  async _filesetWithCache(mp, wasmPath) {
    const { FilesetResolver } = mp;
    const base = wasmPath.replace(/\/?$/, '/');
    const fileset = await FilesetResolver.forVisionTasks(base);

    const JS_KEY = 'holo-vision-wasm-js-v1';
    const BIN_KEY = 'holo-vision-wasm-bin-v1';

    const [cachedJs, cachedBin] = await Promise.all([
      idbGet(JS_KEY).catch(() => null),
      idbGet(BIN_KEY).catch(() => null),
    ]);

    if (cachedJs && cachedBin) {
      console.info('[hands] wasm 命中本地缓存');
      fileset.wasmLoaderPath = URL.createObjectURL(new Blob([cachedJs], { type: 'text/javascript' }));
      fileset.wasmBinaryPath = URL.createObjectURL(new Blob([cachedBin], { type: 'application/wasm' }));
      return fileset;
    }

    // 未命中：后台悄悄下载并存入 IDB，这次仍用网络路径
    (async () => {
      try {
        const [jsRes, binRes] = await Promise.all([
          fetch(fileset.wasmLoaderPath),
          fetch(fileset.wasmBinaryPath),
        ]);
        if (!jsRes.ok || !binRes.ok) return;
        const [jsBuf, binBuf] = await Promise.all([jsRes.arrayBuffer(), binRes.arrayBuffer()]);
        await Promise.all([idbPut(JS_KEY, jsBuf), idbPut(BIN_KEY, binBuf)]);
        console.info('[hands] wasm 已写入本地缓存');
      } catch (err) {
        console.warn('[hands] wasm 缓存写入失败：', err);
      }
    })();

    return fileset;
  }

  async _createLandmarker(mp, wasmPath, modelPath) {
    const { HandLandmarker } = mp;
    // 并行：wasm 解析 和 模型下载 同时进行
    const [fileset, modelBuffer] = await Promise.all([
      this._filesetWithCache(mp, wasmPath),
      this._modelPromise || (this._modelPromise = this._loadModelBytes(modelPath).catch((err) => {
        console.warn('[hands] 模型加载失败，退回流式：', err);
        return null;
      })),
    ]);
    const make = (delegate) =>
      HandLandmarker.createFromOptions(fileset, {
        // 有预取到的字节就直接喂 buffer，省掉第二次网络往返
        baseOptions: modelBuffer
          ? { modelAssetBuffer: new Uint8Array(modelBuffer), delegate }
          : { modelAssetPath: modelPath, delegate },
        runningMode: 'VIDEO',
        numHands: 1,
        // 手机远景 + 手部运动模糊时默认 0.5 太严，手会一帧有、一帧没有；
        // 放到 0.4 让跟踪更连续（代价是偶尔误检，但有 StableCount 兜着）
        minHandDetectionConfidence: 0.4,
        minHandPresenceConfidence: 0.4,
        minTrackingConfidence: 0.4,
      });

    try {
      return await make('GPU');
    } catch (err) {
      // Safari / 老核显上 GPU delegate 经常直接挂，退回 CPU 还能跑
      console.warn('[hands] GPU 不可用，退回 CPU：', err);
      return await make('CPU');
    }
  }

  async start() {
    // 摄像头只在安全上下文可用：https、localhost。
    // 注意 Chrome 的 file:// 也算 secure context，但 getUserMedia 依旧会被拒，
    // 所以这里额外按协议拦掉 —— 免得白下 17MB 模型再弹失败。
    if (location.protocol === 'file:' || !window.isSecureContext) {
      const err = new Error('INSECURE_CONTEXT');
      err.name = 'InsecureContextError';
      throw err;
    }

    // —— 顺序很重要：先开摄像头（快），再在后台加载模型（慢，7.8MB）——
    // 以前是先下模型再开摄像头，网络慢的时候整页会卡在「正在启动…」好几分钟。
    // MediaPipe 内部会缩到 224×224：手机用 320×240、桌面用 480×360，
    // 识别精度不变，但每帧视频纹理上传开销直接降到 1/4。
    this.onStatus('requesting-camera');
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: this.mobile ? 320 : 480 },
        height: { ideal: this.mobile ? 240 : 360 },
        frameRate: { ideal: this.mobile ? 24 : 30, max: 30 },
        facingMode: 'user',
      },
      audio: false,
    });

    this.video.srcObject = this.stream;
    await this.video.play();

    this.running = true;
    const token = ++this._loopToken;
    this._tick(token);               // 只起一条检测循环（模型加载好后自动开始推理）
    this.onCameraReady();            // 摄像头就绪：主场景可以先开，模型慢慢加载
    this.onStatus('camera-ready');

    this.onStatus('loading-model');
    try {
      const mp = HAS_VENDOR
        ? await this._loadMediapipe()
        : await import(CDN_MP);
      try {
        // 单文件版没有 vendor 目录：直接走 CDN，不要先试本地路径。
        // 先试本地会 404，FilesetResolver 拿到坏结果后会一直报 ModuleFactory not set。
        if (!HAS_VENDOR) throw new Error('NO_VENDOR');
        this.landmarker = await this._createLandmarker(mp, LOCAL_WASM, LOCAL_MODEL);
      } catch (localErr) {
        console.warn('[hands] 本地模型不可用，尝试 CDN：', localErr);
        this.onStatus('loading-model-cdn');
        this.landmarker = await this._createLandmarker(mp, CDN_WASM, CDN_MODEL);
      }
      this.onStatus('ready');
    } catch (modelErr) {
      // 模型没加载成功不要连摄像头一起废掉：
      // 摄像头已经开着，CAM 预览继续显示，只是暂时没有手势。
      console.warn('[hands] 手势模型加载失败，保留摄像头预览：', modelErr);
      this.landmarker = null;
      this.onStatus('model-failed');
    }
  }

  /**
   * 预热：用户看开场动画的那十几秒，把 wasm 和模型先下进 HTTP 缓存。
   * 等他点「启用摄像头」时这两个已经是本地缓存，几乎瞬开。
   * 失败无所谓，真加载时会重试。
   */
  warmup() {
    if (!HAS_VENDOR || this._warmed) return;
    this._warmed = true;

    // wasm 用 <link rel=prefetch> 走浏览器最低优先级，不抢首屏带宽
    const addHint = (href, as) => {
      if (document.querySelector(`link[data-warm="${href}"]`)) return;
      const l = document.createElement('link');
      l.rel = 'prefetch';
      l.as = as;
      l.href = href;
      l.dataset.warm = href;
      l.crossOrigin = 'anonymous';
      document.head.appendChild(l);
    };
    addHint(new URL('vision_wasm_internal.wasm', LOCAL_WASM + '/').href, 'fetch');
    addHint(new URL('vision_wasm_internal.js', LOCAL_WASM + '/').href, 'script');

    // 模型已经有并行预取，这里只提前点火
    if (!this._modelPromise) {
      this._modelPromise = this._loadModelBytes(LOCAL_MODEL).catch(() => null);
    }
  }

  /** 有手 → activeFps（手机 20 / 桌面 30）；手离开 2 秒 → idleFps（手机 12 / 桌面 15） */
  setHandActive(active) {
    // 只改软件节流间隔，不再调 track.applyConstraints() —— 线上改摄像头帧率在 iOS/macOS 会引发画面顿挫
    this._fpsTarget = active ? this._activeFps : this._idleFps;
  }

  _tick = (token) => {
    if (!this.running || token !== this._loopToken) return;

    // 页面在后台就不做识别
    if (document.hidden) {
      this._scheduleNext(token);
      return;
    }

    if (!this.landmarker) {   // 模型还在后台加载
      this._scheduleNext(token);
      return;
    }

    const v = this.video;
    const nowMs = performance.now();
    const tooSoon = nowMs - (this._lastDetectAt || 0) < 1000 / this._fpsTarget - 1;

    if (!tooSoon && v.readyState >= 2 && v.currentTime !== this._lastVideoTime) {
      this._lastDetectAt = nowMs;
      this._lastVideoTime = v.currentTime;
      try {
        const result = this.landmarker.detectForVideo(v, performance.now());
        const lm = result?.landmarks?.[0] ?? null;
        this.onHand(lm);

        this._frames++;
        const now = performance.now();
        if (now - this._lastFpsAt > 500) {
          this.onFps(Math.round((this._frames * 1000) / (now - this._lastFpsAt)));
          this._frames = 0;
          this._lastFpsAt = now;
        }
      } catch (err) {
        console.warn('[hands] 单帧识别失败：', err);
      }
    }

    this._scheduleNext(token);
  };

  _scheduleNext(token) {
    const v = this.video;
    if (v?.requestVideoFrameCallback) v.requestVideoFrameCallback(() => this._tick(token));
    else requestAnimationFrame(() => this._tick(token));
  }

  stop() {
    this.running = false;
    this._loopToken++;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.landmarker?.close?.();
    this.landmarker = null;
  }
}
