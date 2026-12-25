/**
 * 帧率稳控、自适应画质治理与实例矩阵直写工具（纯逻辑，无 DOM / three.js 依赖，可单测）。
 *
 * 解决三类实机卡顿：
 * 1. 60Hz 屏软件卡死 16.67ms 周期会与原生 VSync 拍频丢帧（60↔30fps 抖动）；
 *    高刷屏（120/144Hz）缺少半周期容差时，rAF ±0.5ms 抖动也会跳成 40fps。
 * 2. WebGL composer.render() 只是异步提交命令，手机 GPU 满载掉到 25fps 时 CPU 耗时
 *    可能只有 4ms；只看 renderCost 永远不降画质，必须结合真实 FPS 双信号判定。
 * 3. 每帧对数千颗粒子调用 Object3D.updateMatrix()（Euler → Quaternion → compose）
 *    存在大量三角与对象拷贝开销；仅绕 X/Y 旋转且等比缩放时可直接手写 4×4 矩阵。
 */

export const TARGET_FPS = 60;
export const FRAME_INTERVAL = 1000 / TARGET_FPS;

export class FramePacer {
  constructor({ targetFps = TARGET_FPS } = {}) {
    this.targetFps = targetFps;
    this.interval = 1000 / targetFps;
    this.rafGap = this.interval;
    this._lastRafAt = 0;
    this._nextFrameAt = 0;
    this._lastRenderAt = 0;

    this._emaFrameMs = this.interval;
    this._winStart = 0;
    this._winFrames = 0;
    this.fps = targetFps;
  }

  /** 页面切后台回来或卡顿恢复时重置时钟，防止补帧跳变 */
  reset(now = 0) {
    this._lastRafAt = now;
    this._nextFrameAt = 0;
    this._lastRenderAt = now;
    this._winStart = now;
    this._winFrames = 0;
  }

  /**
   * 判断本次 rAF 是否应该渲染。
   * - ~60Hz 屏（rafGap >= 13.5ms）：全部放行，完全交给原生 VSync 稳锁 60fps，绝不软件丢帧。
   * - ≥90Hz 高刷屏：按目标周期推进，带 0.45 * rafGap 半周期容差吸收抖动。
   *
   * @param {number} now 毫秒时间戳
   * @returns {{ render: boolean, dt: number, realGap: number }}
   */
  tick(now) {
    if (this._lastRafAt > 0) {
      const gap = now - this._lastRafAt;
      if (gap > 1 && gap < 120) {
        this.rafGap += (gap - this.rafGap) * 0.12;
      }
    }
    this._lastRafAt = now;

    const highRefresh = this.rafGap < 13.5;

    if (highRefresh) {
      if (!this._nextFrameAt) {
        this._nextFrameAt = now + this.interval;
      } else {
        const tol = Math.min(this.rafGap * 0.45, this.interval * 0.35);
        if (now + tol < this._nextFrameAt) {
          return { render: false, dt: 0, realGap: 0 };
        }
        this._nextFrameAt += this.interval;
        if (now - this._nextFrameAt > this.interval * 1.5) {
          this._nextFrameAt = now + this.interval;
        }
      }
    } else {
      this._nextFrameAt = 0;
    }

    const rawGapMs = this._lastRenderAt > 0 ? Math.max(1, now - this._lastRenderAt) : this.interval;
    this._lastRenderAt = now;

    // 500ms 滑动窗口 + 帧耗时平滑算真实 FPS
    if (!this._winStart) this._winStart = now;
    this._winFrames++;
    if (rawGapMs < 200) {
      this._emaFrameMs += (rawGapMs - this._emaFrameMs) * 0.12;
    }
    const winSpan = now - this._winStart;
    if (winSpan >= 500) {
      const winFps = (this._winFrames * 1000) / winSpan;
      const emaFps = 1000 / Math.max(this._emaFrameMs, 1);
      this.fps = Math.min(this.targetFps + 1, winFps * 0.65 + emaFps * 0.35);
      this._winStart = now;
      this._winFrames = 0;
    }

    const realGap = rawGapMs / 1000;
    const dt = Math.min(
      rawGapMs > this.interval * 1.45 ? realGap : this.interval / 1000,
      0.05,
    );

    return { render: true, dt, realGap };
  }
}

/**
 * 双信号自适应画质治理器：同时观察真实 FPS 与 CPU 渲染提交耗时。
 * 优先逐级降 DPR；移动端若 DPR 已触底仍低于 48fps，再关 Bloom 兜底保流畅。
 */
export class QualityGovernor {
  constructor({
    basePr = 1.5,
    minPr = 0.75,
    mobile = false,
    checkIntervalSec = 1.0,
  } = {}) {
    this.basePr = basePr;
    this.minPr = Math.min(minPr, basePr);
    this.pr = basePr;
    this.mobile = mobile;
    this.checkIntervalSec = checkIntervalSec;
    this.bloomEnabled = true;

    this._elapsed = 0;
    this._slowRounds = 0;
    this._fastRounds = 0;
    this._cooldown = 0;
  }

  /**
   * @param {number} dt 秒
   * @param {{ fps: number, renderCost: number }} stats
   * @returns {null | { pr: number, bloomEnabled: boolean, changed: boolean }}
   */
  update(dt, { fps, renderCost }) {
    this._elapsed += dt;
    if (this._elapsed < this.checkIntervalSec) return null;
    this._elapsed = 0;

    if (this._cooldown > 0) {
      this._cooldown--;
      return null;
    }

    const isVerySlow = fps < 42 || renderCost > 16;
    const isSlow = fps < 50 || renderCost > 13;
    const isFast = fps >= 58 && renderCost < 8.5;

    let changed = false;

    if (isSlow) {
      this._slowRounds += isVerySlow ? 2 : 1;
      this._fastRounds = 0;

      if (this._slowRounds >= 2) {
        this._slowRounds = 0;
        if (this.pr > this.minPr + 0.01) {
          const step = isVerySlow ? 0.2 : 0.15;
          this.pr = Math.max(this.minPr, Math.round((this.pr - step) * 100) / 100);
          changed = true;
        } else if (this.mobile && this.bloomEnabled && fps < 48) {
          this.bloomEnabled = false;
          changed = true;
        }
      }
    } else if (isFast) {
      this._fastRounds++;
      this._slowRounds = 0;

      // 提高回升门槛并加冷却，避免反复重建 WebGL FBO 造成周期性卡顿
      if (this._fastRounds >= 10) {
        this._fastRounds = 0;
        if (!this.bloomEnabled) {
          this.bloomEnabled = true;
          changed = true;
        } else if (this.pr < this.basePr - 0.01) {
          this.pr = Math.min(this.basePr, Math.round((this.pr + 0.1) * 100) / 100);
          changed = true;
        }
      }
    } else {
      this._slowRounds = 0;
      this._fastRounds = 0;
    }

    if (changed) this._cooldown = 3;
    return changed ? { pr: this.pr, bloomEnabled: this.bloomEnabled, changed } : null;
  }
}

/**
 * 直接向 Float32Array 写入列主序 4×4 变换矩阵（Euler XYZ 且 rz = 0，等比缩放 s）。
 * 与 THREE.Object3D(position, rotation(rx, ry, 0), scale(s, s, s)).updateMatrix() 数学等价。
 */
export function writeMatrixXY(out, offset, px, py, pz, rx, ry, s) {
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);

  out[offset] = cy * s;
  out[offset + 1] = sx * sy * s;
  out[offset + 2] = -cx * sy * s;
  out[offset + 3] = 0;

  out[offset + 4] = 0;
  out[offset + 5] = cx * s;
  out[offset + 6] = sx * s;
  out[offset + 7] = 0;

  out[offset + 8] = sy * s;
  out[offset + 9] = -sx * cy * s;
  out[offset + 10] = cx * cy * s;
  out[offset + 11] = 0;

  out[offset + 12] = px;
  out[offset + 13] = py;
  out[offset + 14] = pz;
  out[offset + 15] = 1;
}
