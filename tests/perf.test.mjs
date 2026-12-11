import test from 'node:test';
import assert from 'node:assert/strict';

import { FramePacer, QualityGovernor } from '../js/perf.js';
import { pickAssetUrls, isOverseasStaticHost, isLocalHost } from '../js/hands.js';

test('FramePacer：60Hz 屏幕带 ±0.6ms 抖动时绝不误丢帧', () => {
  const pacer = new FramePacer({ targetFps: 60 });
  const jitter = [0.4, -0.5, 0.3, -0.4, 0.6, -0.3, 0.2, -0.6];
  let rendered = 0;
  let now = 1000;
  for (let i = 0; i < 180; i++) {
    now += 1000 / 60 + jitter[i % jitter.length];
    const r = pacer.tick(now);
    if (r.render) rendered++;
  }
  assert.equal(rendered, 180, '60Hz 原生 VSync 不应出现拍频丢帧');
  assert.ok(pacer.fps >= 58 && pacer.fps <= 61, `期望约 60fps，实际 ${pacer.fps}`);
});

test('FramePacer：120Hz 高刷屏带抖动时稳定隔帧输出 60fps', () => {
  const pacer = new FramePacer({ targetFps: 60 });
  const jitter = [0.3, -0.4, 0.2, -0.3, 0.5, -0.2];
  let rendered = 0;
  let now = 1000;
  // 先热身让 rafGap 收敛到 8.33ms
  for (let i = 0; i < 30; i++) {
    now += 1000 / 120;
    pacer.tick(now);
  }
  const start = now;
  for (let i = 0; i < 240; i++) {
    now += 1000 / 120 + jitter[i % jitter.length];
    if (pacer.tick(now).render) rendered++;
  }
  const elapsedSec = (now - start) / 1000;
  const actualFps = rendered / elapsedSec;
  assert.ok(actualFps >= 58.5 && actualFps <= 61.5, `120Hz 屏应稳在 60fps，实际 ${actualFps.toFixed(2)}`);
});

test('FramePacer：144Hz 高刷屏稳定节流到约 60fps', () => {
  const pacer = new FramePacer({ targetFps: 60 });
  let now = 1000;
  for (let i = 0; i < 40; i++) {
    now += 1000 / 144;
    pacer.tick(now);
  }
  let rendered = 0;
  const start = now;
  for (let i = 0; i < 288; i++) {
    now += 1000 / 144;
    if (pacer.tick(now).render) rendered++;
  }
  const actualFps = rendered / ((now - start) / 1000);
  assert.ok(actualFps >= 56 && actualFps <= 62, `144Hz 屏应接近 60fps，实际 ${actualFps.toFixed(2)}`);
});

test('QualityGovernor：GPU 瓶颈（低 FPS 但低 CPU renderCost）能触发降 DPR', () => {
  const gov = new QualityGovernor({ basePr: 1.25, minPr: 0.65, mobile: true, checkIntervalSec: 1.0 });
  // 模拟手机 GPU 瓶颈：renderCost 只有 4ms，但真实 fps 掉到 32
  const res = gov.update(1.0, { fps: 32, renderCost: 4 });
  assert.ok(res && res.changed, '真实 FPS 掉到 32 时必须触发降级');
  assert.ok(res.pr < 1.25, `DPR 应下降，当前 ${res.pr}`);
});

test('QualityGovernor：移动端 DPR 触底后仍卡顿，自动关闭 Bloom 兜底', () => {
  const gov = new QualityGovernor({ basePr: 0.65, minPr: 0.65, mobile: true, checkIntervalSec: 1.0 });
  const res = gov.update(1.0, { fps: 36, renderCost: 5 });
  assert.ok(res && res.changed);
  assert.equal(res.bloomEnabled, false, 'DPR 已触底且 <48fps 时移动端应关 Bloom 保流畅');
});

test('QualityGovernor：连续稳帧后逐步恢复画质，不来回震荡', () => {
  const gov = new QualityGovernor({ basePr: 1.25, minPr: 0.75, mobile: true, checkIntervalSec: 1.0 });
  gov.update(1.0, { fps: 35, renderCost: 5 });
  const lowered = gov.pr;
  assert.ok(lowered < 1.25);

  // 4 轮内不应过早回升
  for (let i = 0; i < 4; i++) {
    assert.equal(gov.update(1.0, { fps: 60, renderCost: 4 }), null);
  }
  // 第 5 轮稳帧后恢复一档
  const up = gov.update(1.0, { fps: 60, renderCost: 4 });
  assert.ok(up && up.pr > lowered, '持续稳帧后应平滑回升 DPR');
});

test('HandTracker 选源：本地直走 vendor，海外静态站优先镜像，国内自建优先同源', () => {
  const cfg = { local: 'LOCAL', mirror: 'MIRROR', cdn: 'CDN', hasVendor: true };
  assert.equal(isLocalHost('127.0.0.1'), true);
  assert.equal(isLocalHost('192.168.1.10'), true);
  assert.equal(isOverseasStaticHost('thtdh007.cn'), true);
  assert.equal(isOverseasStaticHost('thtdh007.github.io'), true);
  assert.equal(isOverseasStaticHost('demo.netlify.app'), true);

  assert.deepEqual(pickAssetUrls({ ...cfg, hostname: '127.0.0.1' }), ['LOCAL']);
  assert.deepEqual(pickAssetUrls({ ...cfg, hostname: 'thtdh007.cn' }), ['MIRROR', 'LOCAL', 'CDN']);
  assert.deepEqual(pickAssetUrls({ ...cfg, hostname: 'oss.myshop.cn' }), ['LOCAL', 'MIRROR', 'CDN']);
  assert.deepEqual(pickAssetUrls({ ...cfg, hostname: 'thtdh007.cn', hasVendor: false }), ['MIRROR', 'CDN']);
});
