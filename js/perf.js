/**
 * 帧率稳控与自适应画质（纯逻辑，无 DOM / three.js 依赖，可单测）。
 *
 * 解决两类真实卡顿：
 * 1. 60Hz 屏上用软件节拍器卡死 16.67ms，会和 VSync 拍频周期性丢帧（60↔30fps 抖动）；
 *    高刷屏（120/144Hz）缺少半周期容差，±0.5ms 抖动就会跳成 25ms（40fps）。
 * 2. WebGL 的 composer.render() 只是异步提交命令，手机 GPU 满载掉到 25fps 时 CPU 耗时
 *    仍只有 4ms；只看 renderCost 永远不会触发降画质，必须结合真实 FPS 一起判断。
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

    // 用窗口计数 + 帧耗时平滑算 FPS：不会因单帧毛刺剧烈跳变
    this._emaFrameMs = this.interval;
    this._winStart = 0;
    this._winFrames = 0;
    this.fps = targetFps;
  }

  /** 页面切后台回来或大卡顿后重置时钟，防止补帧跳变 */
  reset(now = 0) {
    this._lastRafAt = now;
    this._nextFrameAt = 0;
    this._lastRenderAt = now;
    this._winStart = now;
    this._winFrames = 0;
  }

  /**
   * 判断本次 rAF 是否应该渲染。
   * - ~60Hz 屏（rafGap >= 13.5ms）：全部放行，完全交给原生 VSync 锁 60fps，绝不软件丢帧。
   * - ≥90Hz 高刷屏：按目标周期推进，带 0.45 * rafGap 容差，吸收 rAF 抖动不误丢帧。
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

    // 60Hz（及更低刷新率）：永远放行，避免与 VSync 拍频抖动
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

    // 帧率统计：500ms 滑动窗口更新一次，兼顾实时与稳定
    if (!this._winStart) this._winStart = now;
    this._winFrames++;
    if (rawGapMs < 200) {
      this._emaFrameMs += (rawGapMs - this._emaFrameMs) * 0.12;
    }
    const winSpan = now - this._winStart;
    if (winSpan >= 500) {
      const winFps = (this._winFrames * 1000) / winSpan;
      const emaFps = 1000 / Math.max(this._emaFrameMs, 1);
      // 取两者融合并封顶 targetFps+1，HUD 读数干净可信
      this.fps = Math.min(this.targetFps + 1, winFps * 0.65 + emaFps * 0.35);
      this._winStart = now;
      this._winFrames = 0;
    }

    const realGap = rawGapMs / 1000;
    // 正常 60fps 节奏喂平滑 dt，避免 ±2ms rAF 抖动让粒子轻微抽动；真掉帧才按实际补齐
    const dt = Math.min(
      rawGapMs > this.interval * 1.45 ? realGap : this.interval / 1000,
      0.05,
    );

    return { render: true, dt, realGap };
  }
}

/**
 * 自适应画质治理器：同时观察「真实 FPS」和「CPU 渲染提交耗时」。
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

    // 真实 FPS 低于 53（GPU 或 CPU 瓶颈）或 CPU 提交超时，都算慢
    const isVerySlow = fps < 45 || renderCost > 16;
    const isSlow = fps < 53 || renderCost > 12.5;
    const isFast = fps >= 57.5 && renderCost < 8.5;

    let changed = false;

    if (isSlow) {
      this._slowRounds += isVerySlow ? 2 : 1;
      this._fastRounds = 0;

      if (this._slowRounds >= 2) {
        this._slowRounds = 0;
        if (this.pr > this.minPr + 0.01) {
          const step = isVerySlow ? 0.2 : 0.12;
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

      // 连续稳定才慢慢升回去，避免画质来回震荡
      if (this._fastRounds >= 5) {
        this._fastRounds = 0;
        if (!this.bloomEnabled) {
          this.bloomEnabled = true;
          changed = true;
        } else if (this.pr < this.basePr - 0.01) {
          this.pr = Math.min(this.basePr, Math.round((this.pr + 0.08) * 100) / 100);
          changed = true;
        }
      }
    } else {
      this._slowRounds = 0;
      this._fastRounds = 0;
    }

    return changed ? { pr: this.pr, bloomEnabled: this.bloomEnabled, changed } : null;
  }
}
