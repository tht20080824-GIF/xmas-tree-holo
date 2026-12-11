/**
 * 手部追踪封装：MediaPipe HandLandmarker + 摄像头。
 *
 * 加载策略（专治手机首次加载慢、吃内存）：
 * 1. 单飞（single-flight）+ IndexedDB 永久缓存：同一份 wasm/模型全生命周期绝不重复下载，
 *    二次打开 0 流量秒开；初始化完立刻 revokeObjectURL 释放内存。
 * 2. 智能选源：本地/国内自建优先同源 vendor；GitHub Pages/Netlify 等海外站点优先国内
 *    镜像（cdn.jsdmirror.com，实测提速 5~6 倍），超时或失败自动回退同源 vendor → 官方 CDN。
 * 3. 四路全并行：tasks-vision.js、wasm.js、wasm.bin、hand_landmarker.task 同步拉取，
 *    并流式回报下载百分比给 HUD。
 * 4. 移动端直走 CPU（WASM SIMD / XNNPACK）delegate，跳过 GPU delegate 建第二 WebGL
 *    上下文编译 Shader 造成的 4~10 秒冻结与显存争抢。
 */

const MIRROR_MP = 'https://cdn.jsdmirror.com/npm/@mediapipe/tasks-vision@0.10.3/vision_bundle.mjs';
const MIRROR_WASM_JS = 'https://cdn.jsdmirror.com/npm/@mediapipe/tasks-vision@0.10.3/wasm/vision_wasm_internal.js';
const MIRROR_WASM_BIN = 'https://cdn.jsdmirror.com/npm/@mediapipe/tasks-vision@0.10.3/wasm/vision_wasm_internal.wasm';
const MIRROR_MODEL = 'https://cdn.jsdmirror.com/gh/thtdh007/THTdh007@main/docs/vendor/mediapipe/hand_landmarker.task';

const CDN_MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/vision_bundle.mjs';
const CDN_WASM_JS = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm/vision_wasm_internal.js';
const CDN_WASM_BIN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm/vision_wasm_internal.wasm';
const CDN_MODEL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const BASE = typeof document !== 'undefined' ? document.baseURI : 'http://localhost/';
const HAS_VENDOR = typeof window === 'undefined' ? true : !window.__HOLO_NO_VENDOR__;

const LOCAL_MP = new URL('vendor/tasks-vision.js', BASE).href;
const LOCAL_WASM_JS = new URL('vendor/mediapipe/wasm/vision_wasm_internal.js', BASE).href;
const LOCAL_WASM_BIN = new URL('vendor/mediapipe/wasm/vision_wasm_internal.wasm', BASE).href;
const LOCAL_MODEL = new URL('vendor/mediapipe/hand_landmarker.task', BASE).href;

/** 判断当前站点是否属于国内访问较慢的海外静态托管 */
export function isOverseasStaticHost(hostname = '') {
  const h = String(hostname || '').toLowerCase();
  return (
    h === 'thtdh007.cn' ||
    h.endsWith('.thtdh007.cn') ||
    h.endsWith('.github.io') ||
    h.endsWith('.netlify.app') ||
    h.endsWith('.vercel.app') ||
    h.endsWith('.pages.dev')
  );
}

export function isLocalHost(hostname = '') {
  const h = String(hostname || '').toLowerCase();
  return (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '[::1]' ||
    /^192\.168\./.test(h) ||
    /^10\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

/** 按宿主环境决定候选下载顺序：本地只走本地，海外静态站优先镜像，其余优先同源再回退镜像 */
export function pickAssetUrls({ local, mirror, cdn, hostname, hasVendor = true }) {
  if (!hasVendor) return [mirror, cdn];
  if (isLocalHost(hostname)) return [local];
  if (isOverseasStaticHost(hostname)) return [mirror, local, cdn];
  return [local, mirror, cdn];
}

/** 极简 IndexedDB 封装：只存 ArrayBuffer，够用就行 */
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

/** 带首包超时与流式进度的单次拉取 */
async function fetchWithProgress(url, { signal, connectTimeoutMs = 5000, onProgress } = {}) {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), connectTimeoutMs);

  let res;
  try {
    res = await fetch(url, { cache: 'force-cache', signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const total = Number(res.headers.get('content-length') || 0);
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    onProgress?.(buf.byteLength, buf.byteLength || total);
    return buf;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException('Aborted', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress?.(loaded, total);
    }
  } finally {
    reader.releaseLock?.();
  }

  const out = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out.buffer;
}

export class HandTracker {
  constructor({
    video,
    onHand,
    onStatus = () => {},
    onProgress = () => {},
    onFps = () => {},
    onCameraReady = () => {},
    mobile = false,
  }) {
    this.video = video;
    this.onHand = onHand;
    this.onStatus = onStatus;
    this.onProgress = onProgress;
    this.onFps = onFps;
    this.onCameraReady = onCameraReady;
    this.mobile = mobile;

    this.landmarker = null;
    this.stream = null;
    this.running = false;
    this._loopToken = 0;       // 防止重复启动多条检测循环
    this._lastVideoTime = -1;
    this._lastFpsAt = 0;
    // 识别帧率上限：MediaPipe 跑在主线程，手机 18fps / 桌面 30fps，手感无损且不抢渲染预算
    this._activeFps = mobile ? 18 : 30;
    this._idleFps = mobile ? 10 : 15;
    this._fpsTarget = this._idleFps;
    this._lastDetectAt = 0;
    this._frames = 0;

    // 单飞资源缓存：warmup() 和 start() 共用同一份 Promise，绝不重复下载
    this._inflight = new Map();
    this._mpPromise = null;
    this._abortCtrl = null;
    this._progressMap = new Map(); // assetId -> { loaded, total }
  }

  _urls(kind) {
    const hostname = typeof location !== 'undefined' ? location.hostname : '';
    if (kind === 'mp') {
      return pickAssetUrls({ local: LOCAL_MP, mirror: MIRROR_MP, cdn: CDN_MP, hostname, hasVendor: HAS_VENDOR });
    }
    if (kind === 'wasm-js') {
      return pickAssetUrls({ local: LOCAL_WASM_JS, mirror: MIRROR_WASM_JS, cdn: CDN_WASM_JS, hostname, hasVendor: HAS_VENDOR });
    }
    if (kind === 'wasm-bin') {
      return pickAssetUrls({ local: LOCAL_WASM_BIN, mirror: MIRROR_WASM_BIN, cdn: CDN_WASM_BIN, hostname, hasVendor: HAS_VENDOR });
    }
    return pickAssetUrls({ local: LOCAL_MODEL, mirror: MIRROR_MODEL, cdn: CDN_MODEL, hostname, hasVendor: HAS_VENDOR });
  }

  _reportProgress(id, loaded, total) {
    this._progressMap.set(id, { loaded, total });
    let sumLoaded = 0;
    let sumTotal = 0;
    for (const v of this._progressMap.values()) {
      sumLoaded += v.loaded;
      sumTotal += Math.max(v.total, v.loaded);
    }
    if (sumTotal > 0) {
      const pct = Math.min(99, Math.round((sumLoaded / sumTotal) * 100));
      this.onProgress(pct, sumLoaded, sumTotal);
    }
  }

  /**
   * 单飞 + IndexedDB 缓存拉取：
   * - 命中 IDB：0 网络流量，毫秒返回
   * - 未命中：按候选源顺序拉取一次，成功后异步落盘 IDB
   */
  _fetchCached(cacheKey, kind, minBytes, fallbackSize) {
    if (this._inflight.has(cacheKey)) return this._inflight.get(cacheKey);

    const p = (async () => {
      try {
        const cached = await idbGet(cacheKey);
        if (cached && cached.byteLength >= minBytes) {
          this._reportProgress(kind, cached.byteLength, cached.byteLength);
          return cached;
        }
      } catch (err) {
        console.warn(`[hands] 读缓存 ${cacheKey} 失败：`, err);
      }

      const urls = this._urls(kind);
      const signal = this._abortCtrl?.signal;
      let lastErr = null;
      this._reportProgress(kind, 0, fallbackSize);

      for (let i = 0; i < urls.length; i++) {
        const url = urls[i];
        try {
          const buf = await fetchWithProgress(url, {
            signal,
            connectTimeoutMs: i === 0 && urls.length > 1 ? 4500 : 12000,
            onProgress: (loaded, total) => {
              this._reportProgress(kind, loaded, total || fallbackSize);
            },
          });
          if (buf.byteLength < minBytes) throw new Error(`文件不完整 (${buf.byteLength}B)`);
          this._reportProgress(kind, buf.byteLength, buf.byteLength);
          // 异步落盘，不阻塞引擎初始化
          idbPut(cacheKey, buf).catch((e) => console.warn(`[hands] 写缓存 ${cacheKey} 失败：`, e));
          return buf;
        } catch (err) {
          if (err?.name === 'AbortError' && signal?.aborted) throw err;
          lastErr = err;
          console.warn(`[hands] ${kind} 源 ${url} 失败，切下一个：`, err?.message || err);
        }
      }
      throw lastErr || new Error(`无法下载 ${kind}`);
    })();

    // 失败时清掉 in-flight，允许用户重试
    const wrapped = p.catch((err) => {
      this._inflight.delete(cacheKey);
      throw err;
    });
    this._inflight.set(cacheKey, wrapped);
    return wrapped;
  }

  _loadMediapipe() {
    if (this._mpPromise) return this._mpPromise;
    const urls = this._urls('mp');
    this._mpPromise = (async () => {
      let lastErr = null;
      for (const url of urls) {
        try {
          return await import(url);
        } catch (err) {
          lastErr = err;
          console.warn(`[hands] import ${url} 失败，切下一个：`, err?.message || err);
        }
      }
      throw lastErr || new Error('tasks-vision 加载失败');
    })().catch((err) => {
      this._mpPromise = null;
      throw err;
    });
    return this._mpPromise;
  }

  async _createLandmarker() {
    if (!this._abortCtrl || this._abortCtrl.signal.aborted) {
      this._abortCtrl = new AbortController();
    }

    // 四路全并行：JS 模块 + WASM loader + WASM binary + 模型字节同时拉，彻底消灭串行等待
    const [mp, wasmJsBuf, wasmBinBuf, modelBuf] = await Promise.all([
      this._loadMediapipe(),
      this._fetchCached('holo-vision-wasm-js-v1', 'wasm-js', 50_000, 205_000),
      this._fetchCached('holo-vision-wasm-bin-v1', 'wasm-bin', 1_000_000, 8_300_000),
      this._fetchCached('holo-hand-model-v1', 'model', 1_000_000, 7_800_000),
    ]);

    this.onStatus('init-engine');
    const wasmLoaderUrl = URL.createObjectURL(new Blob([wasmJsBuf], { type: 'text/javascript' }));
    const wasmBinaryUrl = URL.createObjectURL(new Blob([wasmBinBuf], { type: 'application/wasm' }));

    const fileset = { wasmLoaderPath: wasmLoaderUrl, wasmBinaryPath: wasmBinaryUrl };
    const { HandLandmarker } = mp;

    const make = (delegate, copyBuf = false) =>
      HandLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetBuffer: new Uint8Array(copyBuf ? modelBuf.slice(0) : modelBuf),
          delegate,
        },
        runningMode: 'VIDEO',
        numHands: 1,
        minHandDetectionConfidence: 0.4,
        minHandPresenceConfidence: 0.4,
        minTrackingConfidence: 0.4,
      });

    try {
      // 手机端直走 CPU（WASM SIMD + XNNPACK）：避免建第二个 WebGL 上下文编译 Shader
      // 导致的 4~10 秒主线程冻结、OOM 或失败后双倍初始化。
      if (this.mobile) {
        return await make('CPU', false);
      }
      try {
        return await make('GPU', true);
      } catch (err) {
        console.warn('[hands] GPU 不可用，退回 CPU：', err);
        return await make('CPU', false);
      }
    } finally {
      // 引擎已实例化，立即释放临时 Blob URL 降低手机内存峰值
      URL.revokeObjectURL(wasmLoaderUrl);
      URL.revokeObjectURL(wasmBinaryUrl);
    }
  }

  async start() {
    if (location.protocol === 'file:' || !window.isSecureContext) {
      const err = new Error('INSECURE_CONTEXT');
      err.name = 'InsecureContextError';
      throw err;
    }

    // 点「启用摄像头」就确保预热没被取消
    if (!this._abortCtrl || this._abortCtrl.signal.aborted) {
      this._abortCtrl = new AbortController();
    }

    // 申请摄像头的同时提前把模型/wasm 下载也点起来，不白等用户点「允许」的几秒
    this.warmup();

    this.onStatus('requesting-camera');
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: this.mobile ? 320 : 480 },
        height: { ideal: this.mobile ? 240 : 360 },
        frameRate: { ideal: this.mobile ? 20 : 30, max: 30 },
        facingMode: 'user',
      },
      audio: false,
    });

    this.video.srcObject = this.stream;
    await this.video.play();

    this.running = true;
    const token = ++this._loopToken;
    this._tick(token);               // 只起一条检测循环（模型加载好后自动开始推理）
    this.onCameraReady();            // 摄像头就绪：主场景先开，模型后台完成
    this.onStatus('loading-model');

    try {
      this.landmarker = await this._createLandmarker();
      this.onStatus('ready');
    } catch (modelErr) {
      if (modelErr?.name === 'AbortError') return;
      console.warn('[hands] 手势模型加载失败，保留摄像头预览：', modelErr);
      this.landmarker = null;
      this.onStatus('model-failed');
    }
  }

  /**
   * 后台单飞预热：复用同一组 _inflight Promise，绝不发重复请求。
   * 如果用户最后点「先不用，用手指玩」，调 cancelWarmup() 可立刻中止下载。
   */
  warmup() {
    if (this._warmed) return;
    if (typeof location !== 'undefined' && (location.protocol === 'file:' || !window.isSecureContext)) return;
    this._warmed = true;
    if (!this._abortCtrl || this._abortCtrl.signal.aborted) {
      this._abortCtrl = new AbortController();
    }
    this._loadMediapipe().catch(() => {});
    this._fetchCached('holo-vision-wasm-js-v1', 'wasm-js', 50_000, 205_000).catch(() => {});
    this._fetchCached('holo-vision-wasm-bin-v1', 'wasm-bin', 1_000_000, 8_300_000).catch(() => {});
    this._fetchCached('holo-hand-model-v1', 'model', 1_000_000, 7_800_000).catch(() => {});
  }

  /** 用户明确选择「先不用摄像头」时中止后台下载，省手机流量和内存 */
  cancelWarmup() {
    this._warmed = false;
    this._abortCtrl?.abort();
    this._abortCtrl = null;
    this._inflight.clear();
  }

  /** 有手 → activeFps（手机 18 / 桌面 30）；手离开 2 秒 → idleFps（手机 10 / 桌面 15） */
  setHandActive(active) {
    this._fpsTarget = active ? this._activeFps : this._idleFps;
  }

  _tick = (token) => {
    if (!this.running || token !== this._loopToken) return;

    if (document.hidden || !this.landmarker) {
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
    this._abortCtrl?.abort();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.landmarker?.close?.();
    this.landmarker = null;
  }
}
