/**
 * 手部追踪封装：MediaPipe HandLandmarker + 摄像头。
 *
 * 性能与加载策略：
 * 1. 全链路单飞（single-flight）+ IndexedDB 永久缓存：彻底杜绝 8.3MB WASM 被重复下载 2~3 次，
 *    实例化 HandLandmarker 后立刻 revokeObjectURL 释放内存。
 * 2. 智能选源：海外静态托管（thtdh007.cn / github.io / netlify.app）优先走国内加速镜像
 *    cdn.jsdmirror.com，四路并行下载；失败/超时自动回退同源 vendor/ → 官方 CDN；
 *    本地/局域网/国内自建仍优先同源 vendor/。
 * 3. 手机端直走 CPU（WASM SIMD/XNNPACK）delegate，跳过 GPU delegate 建第二 WebGL 上下文
 *    导致的 4~10 秒主线程冻结、显存争抢与二次初始化。
 * 4. 摄像头采集按端降载（手机 320×240、桌面 480×360），识别节流（手机 20/12fps、桌面 30/15fps），
 *    不再调用会引发 iOS/macOS 顿挫的 applyConstraints，并修复双检测循环。
 */

const MIRROR_MP = 'https://cdn.jsdmirror.com/npm/@mediapipe/tasks-vision@0.10.3/vision_bundle.mjs';
const MIRROR_WASM_JS = 'https://cdn.jsdmirror.com/npm/@mediapipe/tasks-vision@0.10.3/wasm/vision_wasm_internal.js';
const MIRROR_WASM_BIN = 'https://cdn.jsdmirror.com/npm/@mediapipe/tasks-vision@0.10.3/wasm/vision_wasm_internal.wasm';
const MIRROR_MODEL = 'https://cdn.jsdmirror.com/gh/tht20080824-GIF/xmas-tree-holo@main/docs/vendor/mediapipe/hand_landmarker.task';

const CDN_MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/vision_bundle.mjs';
const CDN_WASM_JS = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm/vision_wasm_internal.js';
const CDN_WASM_BIN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm/vision_wasm_internal.wasm';
const CDN_MODEL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const OVERSEAS_STATIC_RE = /(^|\.)(thtdh007\.cn|github\.io|netlify\.app)$/i;

const IDB_NAME = 'holo-cache';
const IDB_STORE = 'files';

const CACHE_KEY = {
  wasmJs: 'holo-vision-wasm-js-v1',
  wasmBin: 'holo-vision-wasm-bin-v1',
  model: 'holo-hand-model-v1',
};

// 估算字节权重，用于无 Content-Length 时也能算平稳百分比
const EST_BYTES = {
  wasmJs: 320_000,
  wasmBin: 8_300_000,
  model: 7_800_000,
};

/**
 * 纯函数：根据当前域名和是否有本地 vendor 决定各资源的下载优先级链。
 * - 海外静态托管（thtdh007.cn / github.io / netlify.app）：国内加速镜像 → 同源 vendor → 官方 CDN
 * - 本地 / 局域网 / 国内自建：同源 vendor → 国内加速镜像 → 官方 CDN
 * - 无 vendor 单文件版：国内加速镜像 → 官方 CDN
 */
export function selectAssetSources({ hostname = '', hasVendor = true, baseHref = 'http://localhost/' } = {}) {
  const preferMirror = OVERSEAS_STATIC_RE.test(hostname);
  const local = hasVendor ? {
    mp: new URL('vendor/tasks-vision.js', baseHref).href,
    wasmJs: new URL('vendor/mediapipe/wasm/vision_wasm_internal.js', baseHref).href,
    wasmBin: new URL('vendor/mediapipe/wasm/vision_wasm_internal.wasm', baseHref).href,
    model: new URL('vendor/mediapipe/hand_landmarker.task', baseHref).href,
  } : null;

  const order = (localUrl, mirrorUrl, cdnUrl) => {
    if (preferMirror) return localUrl ? [mirrorUrl, localUrl, cdnUrl] : [mirrorUrl, cdnUrl];
    return localUrl ? [localUrl, mirrorUrl, cdnUrl] : [mirrorUrl, cdnUrl];
  };

  return {
    preferMirror,
    mp: order(local?.mp, MIRROR_MP, CDN_MP),
    wasmJs: order(local?.wasmJs, MIRROR_WASM_JS, CDN_WASM_JS),
    wasmBin: order(local?.wasmBin, MIRROR_WASM_BIN, CDN_WASM_BIN),
    model: order(local?.model, MIRROR_MODEL, CDN_MODEL),
  };
}

/** 根据设备/浏览器/GPU 返回首选 delegate：手机、Safari（防双 WebGL 争抢 Metal 阻塞）与软件渲染直走 CPU */
export function selectDelegates(opts = false) {
  const mobile = typeof opts === 'object' ? !!opts.mobile : !!opts;
  const isSoftware = typeof opts === 'object' ? !!opts.isSoftware : false;
  const isSafari = typeof opts === 'object' ? !!opts.isSafari : false;
  return (mobile || isSoftware || isSafari) ? ['CPU'] : ['GPU', 'CPU'];
}

function withTimeout(promise, ms, label = 'TIMEOUT') {
  let timer = 0;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function idbOpen() {
  return withTimeout(new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('NO_IDB')); return; }
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('IDB_BLOCKED'));
    } catch (err) {
      reject(err);
    }
  }), 2000, 'IDB_OPEN_TIMEOUT');
}

async function idbGet(key) {
  const db = await idbOpen();
  try {
    return await withTimeout(new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    }), 2000, 'IDB_GET_TIMEOUT');
  } finally { db.close(); }
}

async function idbPut(key, value) {
  const db = await idbOpen();
  try {
    await withTimeout(new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    }), 3000, 'IDB_PUT_TIMEOUT');
  } finally { db.close(); }
}

function isAbortError(err) {
  return !!err && (err.name === 'AbortError' || err.code === 20);
}

async function fetchArrayBuffer(url, { timeoutMs = 20000, signal, minBytes = 1024, onProgress } = {}) {
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) {
      const e = new Error('Aborted');
      e.name = 'AbortError';
      throw e;
    }
    signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(new Error('TIMEOUT')), timeoutMs);

  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: 'force-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const totalHeader = Number(res.headers?.get?.('content-length') || 0);
    if (!res.body || typeof res.body.getReader !== 'function') {
      const buf = await res.arrayBuffer();
      if (buf.byteLength < minBytes) throw new Error(`TRUNCATED ${buf.byteLength}`);
      onProgress?.(buf.byteLength, buf.byteLength);
      return buf;
    }

    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress?.(loaded, totalHeader || loaded);
    }

    if (loaded < minBytes) throw new Error(`TRUNCATED ${loaded}`);
    const out = new Uint8Array(loaded);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    onProgress?.(loaded, loaded);
    return out.buffer;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}

export class HandTracker {
  constructor({
    video,
    onHand,
    onStatus = () => {},
    onFps = () => {},
    onCameraReady = () => {},
    onProgress = () => {},
    mobile = false,
    profile = null,
    isSoftware = false,
    isSafari = false,
  }) {
    this.video = video;
    this.onHand = onHand;
    this.onStatus = onStatus;
    this.onFps = onFps;
    this.onCameraReady = onCameraReady;
    this.onProgress = onProgress;
    this.mobile = !!mobile;
    this.isSoftware = !!isSoftware;
    this.isSafari = !!isSafari;
    this._camW = profile?.camWidth ?? (this.mobile ? 320 : 480);
    this._camH = profile?.camHeight ?? (this.mobile ? 240 : 360);

    this.landmarker = null;
    this.stream = null;
    this.running = false;
    this._loopActive = false;
    this._timerId = 0;
    this._lastVideoTime = -1;
    this._lastDetectTs = 0;
    this._lastFpsAt = 0;
    this._fpsActive = profile?.handFpsActive ?? (this.mobile ? 16 : 18);
    this._fpsIdle = profile?.handFpsIdle ?? 8;
    this._fpsTarget = this._fpsIdle;
    this._lastDetectAt = 0;
    this._detectCostMs = 0;
    this._frames = 0;

    // 全链路单飞表：key -> Promise<ArrayBuffer | Module>
    this._inflight = new Map();
    this._assetsPromise = null;
    this._warmupCtrl = null;
    this._lastPct = -1;
    this._progressState = {
      wasmJs: { loaded: 0, total: EST_BYTES.wasmJs },
      wasmBin: { loaded: 0, total: EST_BYTES.wasmBin },
      model: { loaded: 0, total: EST_BYTES.model },
    };
  }

  _sources() {
    const baseHref = typeof document !== 'undefined' ? document.baseURI : 'http://localhost/';
    const hostname = typeof location !== 'undefined' ? location.hostname : '';
    const hasVendor = typeof window === 'undefined' ? true : !window.__HOLO_NO_VENDOR__;
    return selectAssetSources({ hostname, hasVendor, baseHref });
  }

  _emitProgress(slot, loaded, total) {
    const s = this._progressState[slot];
    if (!s) return;
    s.loaded = loaded;
    if (total > 0) s.total = Math.max(total, loaded);
    let sumLoaded = 0;
    let sumTotal = 0;
    for (const k of Object.keys(this._progressState)) {
      sumLoaded += this._progressState[k].loaded;
      sumTotal += this._progressState[k].total;
    }
    const pct = Math.min(100, Math.max(0, Math.round((sumLoaded / Math.max(1, sumTotal)) * 100)));
    if (pct !== this._lastPct) {
      this._lastPct = pct;
      this.onProgress(pct);
    }
  }

  /**
   * 单飞 + IndexedDB 永久缓存拉取二进制资源。
   * 同一份资源无论 warmup 与 start 并发调用多少次，都只发一次网络请求。
   */
  _fetchCached({ slot, key, urls, minBytes, timeoutMs, signal }) {
    const existing = this._inflight.get(key);
    if (existing) return existing;

    const job = (async () => {
      try {
        const cached = await idbGet(key);
        if (cached && cached.byteLength >= minBytes) {
          this._emitProgress(slot, cached.byteLength, cached.byteLength);
          return cached;
        }
      } catch (err) {
        console.warn(`[hands] 读 ${slot} 本地缓存失败：`, err);
      }

      let lastErr = null;
      for (const url of urls) {
        if (signal?.aborted) {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          throw e;
        }
        try {
          const buf = await fetchArrayBuffer(url, {
            timeoutMs,
            signal,
            minBytes,
            onProgress: (loaded, total) => this._emitProgress(slot, loaded, total),
          });
          idbPut(key, buf).catch((e) => console.warn(`[hands] 写 ${slot} 缓存失败：`, e));
          return buf;
        } catch (err) {
          if (isAbortError(err) && signal?.aborted) throw err;
          lastErr = err;
          console.warn(`[hands] 拉取 ${slot} 失败（${url}），切换下一个源：`, err?.message || err);
        }
      }
      throw lastErr || new Error(`LOAD_${slot}_FAILED`);
    })();

    this._inflight.set(key, job);
    // 失败或取消时清掉占位，允许后续真正启用摄像头时重新拉取
    job.catch(() => {
      if (this._inflight.get(key) === job) this._inflight.delete(key);
    });
    return job;
  }

  _loadMediapipe(urls) {
    const key = 'mp-module';
    const existing = this._inflight.get(key);
    if (existing) return existing;

    const job = (async () => {
      let lastErr = null;
      for (const url of urls) {
        try {
          return await import(url);
        } catch (err) {
          lastErr = err;
          console.warn(`[hands] 加载 tasks-vision 失败（${url}），尝试备用源：`, err?.message || err);
        }
      }
      throw lastErr || new Error('LOAD_MP_FAILED');
    })();

    this._inflight.set(key, job);
    job.catch(() => {
      if (this._inflight.get(key) === job) this._inflight.delete(key);
    });
    return job;
  }

  /** 四路全并行准备：tasks-vision 模块 + wasm.js + wasm.wasm + hand_landmarker.task */
  _prepareAssets({ signal } = {}) {
    if (this._assetsPromise) return this._assetsPromise;
    const src = this._sources();

    const job = Promise.all([
      this._loadMediapipe(src.mp),
      this._fetchCached({
        slot: 'wasmJs',
        key: CACHE_KEY.wasmJs,
        urls: src.wasmJs,
        minBytes: 10_000,
        timeoutMs: 12_000,
        signal,
      }),
      this._fetchCached({
        slot: 'wasmBin',
        key: CACHE_KEY.wasmBin,
        urls: src.wasmBin,
        minBytes: 1_000_000,
        timeoutMs: 25_000,
        signal,
      }),
      this._fetchCached({
        slot: 'model',
        key: CACHE_KEY.model,
        urls: src.model,
        minBytes: 1_000_000,
        timeoutMs: 25_000,
        signal,
      }),
    ]).then(([mp, wasmJsBuf, wasmBinBuf, modelBuf]) => ({
      mp,
      wasmJsBuf,
      wasmBinBuf,
      modelBuf,
    }));

    this._assetsPromise = job;
    job.catch(() => {
      if (this._assetsPromise === job) this._assetsPromise = null;
    });
    return job;
  }

  async _createLandmarker({ mp, wasmJsBuf, wasmBinBuf, modelBuf }) {
    const { HandLandmarker } = mp;
    const wasmLoaderUrl = URL.createObjectURL(new Blob([wasmJsBuf], { type: 'text/javascript' }));
    const wasmBinaryUrl = URL.createObjectURL(new Blob([wasmBinBuf], { type: 'application/wasm' }));
    const fileset = {
      wasmLoaderPath: wasmLoaderUrl,
      wasmBinaryPath: wasmBinaryUrl,
    };

    const make = (delegate) =>
      HandLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetBuffer: new Uint8Array(modelBuf),
          delegate,
        },
        runningMode: 'VIDEO',
        numHands: 1,
        minHandDetectionConfidence: 0.4,
        minHandPresenceConfidence: 0.4,
        minTrackingConfidence: 0.4,
      });

    try {
      const delegates = selectDelegates({
        mobile: this.mobile,
        isSoftware: this.isSoftware,
        isSafari: this.isSafari,
      });
      let lastErr = null;
      for (const d of delegates) {
        try {
          return await make(d);
        } catch (err) {
          lastErr = err;
          console.warn(`[hands] ${d} delegate 不可用：`, err?.message || err);
        }
      }
      throw lastErr || new Error('LANDMARKER_INIT_FAILED');
    } finally {
      // 实例化完成后立即释放临时 Blob URL，避免手机额外占住十几 MB 内存
      URL.revokeObjectURL(wasmLoaderUrl);
      URL.revokeObjectURL(wasmBinaryUrl);
    }
  }

  /** 三级降级打开摄像头：兼容 iOS Safari、安卓 WebView/厂商浏览器、Windows/Linux 老 USB 摄像头 */
  async _openCameraStream() {
    const media = navigator.mediaDevices;
    if (!media || typeof media.getUserMedia !== 'function') {
      const err = new Error('NO_MEDIA_DEVICES');
      err.name = 'InsecureContextError';
      throw err;
    }

    const attempts = [
      {
        video: {
          width: { ideal: this._camW },
          height: { ideal: this._camH },
          frameRate: { ideal: this._fpsActive, max: 30 },
          facingMode: 'user',
        },
        audio: false,
      },
      { video: { facingMode: 'user' }, audio: false },
      { video: true, audio: false },
    ];

    let lastErr = null;
    for (const constraints of attempts) {
      try {
        return await media.getUserMedia(constraints);
      } catch (err) {
        lastErr = err;
        // 明确拒权或无设备直接抛出，不要重复弹授权框
        if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError' || err.name === 'NotFoundError')) {
          throw err;
        }
        console.warn('[hands] 摄像头约束不兼容，降级重试：', err?.name || err);
      }
    }
    throw lastErr;
  }

  async start() {
    if (location.protocol === 'file:' || !window.isSecureContext) {
      const err = new Error('INSECURE_CONTEXT');
      err.name = 'InsecureContextError';
      throw err;
    }

    // —— 先开摄像头（快），同时并发准备模型（慢）——
    this.onStatus('requesting-camera');
    this.stream = await this._openCameraStream();

    // iOS Safari / 微信 X5 必须同时设置 inline + muted 属性，否则会弹系统全屏播放器
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.autoplay = true;
    this.video.setAttribute('playsinline', 'true');
    this.video.setAttribute('webkit-playsinline', 'true');
    this.video.setAttribute('x5-playsinline', 'true');
    this.video.srcObject = this.stream;
    await this.video.play();

    this.running = true;
    this._ensureLoop();
    this.onCameraReady();
    this.onStatus('camera-ready');

    this.onStatus('loading-model');
    try {
      // 若之前 warmup 被取消过，_assetsPromise 已清空，这里直接无 signal 重新拉
      const assets = await this._prepareAssets();
      this.landmarker = await this._createLandmarker(assets);
      this.onStatus('ready');
    } catch (modelErr) {
      console.warn('[hands] 手势模型加载失败，保留摄像头预览：', modelErr);
      this.landmarker = null;
      this.onStatus('model-failed');
    }
  }

  /**
   * 后台预热（可取消）：走同一套单飞 + IDB 缓存，绝不发 <link prefetch> 重复拉 WASM。
   */
  warmup() {
    if (typeof location !== 'undefined' && (location.protocol === 'file:' || !window.isSecureContext)) return;
    if (this._assetsPromise) return;
    this._warmupCtrl = new AbortController();
    this._prepareAssets({ signal: this._warmupCtrl.signal }).catch((err) => {
      if (!isAbortError(err)) console.warn('[hands] 预热失败（启用摄像头时会重试）：', err?.message || err);
    });
  }

  /** 用户点「先不用，用手指玩」时立即中止后台预热，节省手机流量与内存 */
  cancelWarmup() {
    if (!this._warmupCtrl) return;
    this._warmupCtrl.abort(new Error('USER_SKIPPED'));
    this._warmupCtrl = null;
  }

  /** 仅调软件检测节流频率，绝不调 track.applyConstraints（避免 iOS/macOS 顿挫） */
  setHandActive(active) {
    const target = active ? this._fpsActive : this._fpsIdle;
    if (this._fpsTarget !== target) this._fpsTarget = target;
  }

  _ensureLoop() {
    if (this._loopActive) return;
    this._loopActive = true;
    this._tick();
  }

  _tick = () => {
    if (!this.running) {
      this._loopActive = false;
      return;
    }

    if (document.hidden || !this.landmarker) {
      this._scheduleNext();
      return;
    }

    const v = this.video;
    const nowMs = performance.now();
    // 自适应推理节流：根据单次 detectForVideo 真实耗时动态放宽间隔，绝不抢占 60fps 主渲染循环
    const baseGap = 1000 / this._fpsTarget;
    const minGap = Math.min(140, Math.max(baseGap, this._detectCostMs * 3.5));
    const elapsed = nowMs - (this._lastDetectAt || 0);
    const tooSoon = elapsed < minGap - 1;

    if (!tooSoon && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0 && v.currentTime !== this._lastVideoTime) {
      this._lastDetectAt = nowMs;
      this._lastVideoTime = v.currentTime;
      try {
        // 严格递增整数时间戳：防止 Firefox / Windows 定时器精度归整触发 MediaPipe 时间戳冲突
        const t0 = performance.now();
        const ts = Math.max(this._lastDetectTs + 1, Math.round(t0));
        this._lastDetectTs = ts;
        const result = this.landmarker.detectForVideo(v, ts);
        const cost = performance.now() - t0;
        this._detectCostMs = this._detectCostMs ? (this._detectCostMs * 0.75 + cost * 0.25) : cost;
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

    this._scheduleNext(minGap);
  };

  _scheduleNext(minGap = 60) {
    if (!this.running) return;
    if (this._timerId) clearTimeout(this._timerId);
    // 按目标检测间隔调度，避免 60Hz 空转唤醒与渲染帧抢主线程
    const wait = document.hidden || !this.landmarker ? 160 : Math.max(20, Math.round(minGap * 0.85));
    this._timerId = setTimeout(() => {
      this._timerId = 0;
      this._tick();
    }, wait);
  }

  stop() {
    this.running = false;
    this._loopActive = false;
    if (this._timerId) {
      clearTimeout(this._timerId);
      this._timerId = 0;
    }
    this.cancelWarmup();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.landmarker?.close?.();
    this.landmarker = null;
  }
}
