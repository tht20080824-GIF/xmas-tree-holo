import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

import { FramePacer, QualityGovernor, writeMatrixXY } from '../js/perf.js';
import { selectAssetSources, selectDelegates } from '../js/hands.js';

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');

// 动态定位本地 three.module.js（源码发货包未拉 vendor 时退回独立矩阵参考校验，不导致单测崩溃）
let THREE = null;
for (const rel of ['../vendor/three.module.js', '../../vendor/three.module.js']) {
  const full = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), rel);
  if (fs.existsSync(full)) {
    THREE = await import(url.pathToFileURL(full).href);
    break;
  }
}

test('FramePacer：60Hz 屏带 ±1ms 抖动时 100% 放行，不出现 60↔30 拍频丢帧', () => {
  const pacer = new FramePacer({ targetFps: 60 });
  let now = 1000;
  let rendered = 0;
  const jitter = [0.6, -0.8, 0.4, -0.5, 0.9, -0.7, 0.2, -0.3];

  for (let i = 0; i < 120; i++) {
    now += 1000 / 60 + jitter[i % jitter.length];
    const r = pacer.tick(now);
    if (r.render) {
      rendered++;
      assert.ok(Math.abs(r.dt - 1 / 60) < 1e-6, `正常 60Hz 帧应输出平滑 dt，实际 ${r.dt}`);
    }
  }

  assert.equal(rendered, 120, '60Hz 屏不能软件吞帧');
  assert.ok(pacer.fps >= 58 && pacer.fps <= 61, `60Hz 屏 FPS 应稳在 60 附近，实际 ${pacer.fps}`);
});

test('FramePacer：120Hz 高刷屏带 ±0.4ms 抖动时稳锁 60fps（不掉成 40fps）', () => {
  const pacer = new FramePacer({ targetFps: 60 });
  let now = 1000;
  let rendered = 0;
  const jitter = [0.35, -0.35, 0.2, -0.25, 0.4, -0.3];

  // 模拟 2 秒（240 次 120Hz rAF）
  for (let i = 0; i < 240; i++) {
    now += 1000 / 120 + jitter[i % jitter.length];
    const r = pacer.tick(now);
    if (r.render) rendered++;
  }

  assert.ok(rendered >= 116 && rendered <= 124, `2 秒内应渲染约 120 帧，实际 ${rendered}`);
  assert.ok(pacer.fps >= 57 && pacer.fps <= 61, `120Hz 屏应稳锁 60fps，实际 ${pacer.fps}`);
});

test('FramePacer：144Hz 高刷屏下输出接近 60fps 且无剧烈抖动', () => {
  const pacer = new FramePacer({ targetFps: 60 });
  let now = 1000;
  let rendered = 0;

  for (let i = 0; i < 288; i++) {
    now += 1000 / 144;
    if (pacer.tick(now).render) rendered++;
  }

  assert.ok(rendered >= 110 && rendered <= 130, `2 秒内应渲染接近 120 帧，实际 ${rendered}`);
  assert.ok(pacer.fps >= 54 && pacer.fps <= 61, `144Hz 屏 FPS 应落在 54~61，实际 ${pacer.fps}`);
});

test('FramePacer：后台切回 reset() 后不补帧跳变，dt 封顶 50ms', () => {
  const pacer = new FramePacer({ targetFps: 60 });
  pacer.tick(1000);
  pacer.tick(1016.67);

  // 切后台 10 秒后回来
  pacer.reset(11000);
  const r = pacer.tick(11016.67);
  assert.equal(r.render, true);
  assert.ok(r.dt <= 0.05 && r.dt > 0, `reset 后 dt 应受限且平滑，实际 ${r.dt}`);
});

test('QualityGovernor：手机 GPU 满载（FPS 低但 CPU renderCost 仅 4ms）也能降 DPR 并关 Bloom 兜底，且带冷却防抖动', () => {
  const gov = new QualityGovernor({ basePr: 1.25, minPr: 0.65, mobile: true, checkIntervalSec: 1.0 });

  // 连续模拟 GPU 瓶颈（含每次调档后的 3 秒冷却防反复重建 FBO）：fps=35, renderCost=4ms
  for (let s = 0; s < 25; s++) {
    gov.update(1.0, { fps: 35, renderCost: 4 });
  }

  assert.equal(gov.pr, 0.65, '应逐级把 DPR 降到底部 0.65');
  assert.equal(gov.bloomEnabled, false, '移动端 DPR 触底仍 <48fps 时应关 Bloom 兜底');

  // 恢复流畅后需度过冷却 + 连续 10 轮满帧，优先恢复 Bloom，再逐步升回 DPR
  for (let s = 0; s < 13; s++) {
    gov.update(1.0, { fps: 60, renderCost: 5 });
  }
  assert.equal(gov.bloomEnabled, true, '持续稳帧后应优先恢复 Bloom');
  assert.equal(gov.pr, 0.65, '刚恢复 Bloom 这一轮先不升 DPR，防震荡');

  for (let s = 0; s < 14; s++) {
    gov.update(1.0, { fps: 60, renderCost: 5 });
  }
  assert.ok(gov.pr > 0.65, '继续满帧后应逐步回升 DPR');
});

test('QualityGovernor：桌面端降到 minPr 后不关闭 Bloom', () => {
  const gov = new QualityGovernor({ basePr: 1.5, minPr: 0.75, mobile: false, checkIntervalSec: 1.0 });
  for (let s = 0; s < 30; s++) {
    gov.update(1.0, { fps: 40, renderCost: 18 });
  }
  assert.equal(gov.pr, 0.75);
  assert.equal(gov.bloomEnabled, true, '桌面端不应自动关 Bloom');
});

test('writeMatrixXY：与 THREE.Object3D.updateMatrix（及独立矩阵乘法）误差 < 1e-6', () => {
  const obj = THREE ? new THREE.Object3D() : null;
  const out = new Float32Array(16 * 50);

  // 独立参考：计算 T(px,py,pz) * Rx(rx) * Ry(ry) * S(s) 对任意测试向量的变换结果
  const refTransform = (v, px, py, pz, rx, ry, s) => {
    const sx = v[0] * s;
    const sy = v[1] * s;
    const sz = v[2] * s;
    // Ry
    const cy = Math.cos(ry), sny = Math.sin(ry);
    const x1 = cy * sx + sny * sz;
    const y1 = sy;
    const z1 = -sny * sx + cy * sz;
    // Rx
    const cx = Math.cos(rx), snx = Math.sin(rx);
    return [
      x1 + px,
      cx * y1 - snx * z1 + py,
      snx * y1 + cx * z1 + pz,
    ];
  };

  let maxErr = 0;
  const probe = [1.3, -2.1, 0.7];
  for (let i = 0; i < 50; i++) {
    const px = Math.sin(i * 1.7) * 12;
    const py = Math.cos(i * 2.3) * 10;
    const pz = Math.sin(i * 0.9 + 1) * 14;
    const rx = (i * 0.43) % (Math.PI * 2);
    const ry = (i * 0.71) % (Math.PI * 2);
    const s = 0.25 + (i % 7) * 0.31;

    writeMatrixXY(out, i * 16, px, py, pz, rx, ry, s);

    // 用矩阵直接变换测试点，与分步旋转缩放平移对比
    const o = i * 16;
    const tx = out[o] * probe[0] + out[o + 4] * probe[1] + out[o + 8] * probe[2] + out[o + 12];
    const ty = out[o + 1] * probe[0] + out[o + 5] * probe[1] + out[o + 9] * probe[2] + out[o + 13];
    const tz = out[o + 2] * probe[0] + out[o + 6] * probe[1] + out[o + 10] * probe[2] + out[o + 14];
    const [rx0, ry0, rz0] = refTransform(probe, px, py, pz, rx, ry, s);
    maxErr = Math.max(maxErr, Math.abs(tx - rx0), Math.abs(ty - ry0), Math.abs(tz - rz0));

    if (obj) {
      obj.position.set(px, py, pz);
      obj.rotation.set(rx, ry, 0);
      obj.scale.setScalar(s);
      obj.updateMatrix();
      for (let k = 0; k < 16; k++) {
        const err = Math.abs(out[o + k] - obj.matrix.elements[k]);
        if (err > maxErr) maxErr = err;
      }
    }
  }

  assert.ok(maxErr < 1e-6, `writeMatrixXY 最大误差 ${maxErr} 超过 1e-6`);
});

test('hands 选源：海外静态站优先走国内加速镜像，再退回同源 vendor 与官方 CDN', () => {
  for (const host of ['thtdh007.cn', 'thtdh007.github.io', 'demo.netlify.app']) {
    const src = selectAssetSources({
      hostname: host,
      hasVendor: true,
      baseHref: `https://${host}/`,
    });
    assert.equal(src.preferMirror, true);
    assert.ok(src.wasmBin[0].startsWith('https://cdn.jsdmirror.com/'));
    assert.ok(src.wasmBin[1].startsWith(`https://${host}/vendor/`));
    assert.ok(src.wasmBin[2].startsWith('https://cdn.jsdelivr.net/'));
    assert.ok(src.model[0].startsWith('https://cdn.jsdmirror.com/'));
    assert.ok(src.model[1].startsWith(`https://${host}/vendor/`));
    assert.ok(src.model[2].startsWith('https://storage.googleapis.com/'));
  }
});

test('hands 选源：本地/局域网优先同源 vendor，单文件无 vendor 跳过本地', () => {
  const local = selectAssetSources({
    hostname: '127.0.0.1',
    hasVendor: true,
    baseHref: 'http://127.0.0.1:8767/',
  });
  assert.equal(local.preferMirror, false);
  assert.ok(local.wasmBin[0].startsWith('http://127.0.0.1:8767/vendor/'));
  assert.ok(local.wasmBin[1].startsWith('https://cdn.jsdmirror.com/'));

  const cdnOnly = selectAssetSources({
    hostname: '127.0.0.1',
    hasVendor: false,
    baseHref: 'http://127.0.0.1:8767/',
  });
  assert.equal(cdnOnly.wasmBin.length, 2);
  assert.ok(cdnOnly.wasmBin.every((u) => !u.includes('/vendor/')));
});

test('hands delegate：手机/Safari/软件GPU 直走 CPU，非 Safari 桌面先试 GPU 再退回 CPU', () => {
  assert.deepEqual(selectDelegates(true), ['CPU']);
  assert.deepEqual(selectDelegates({ mobile: false, isSafari: true }), ['CPU']);
  assert.deepEqual(selectDelegates({ mobile: false, isSoftware: true }), ['CPU']);
  assert.deepEqual(selectDelegates(false), ['GPU', 'CPU']);
});

test('回归守护：去重 WASM 预取、去 applyConstraints、修输入框快捷键、移动端去 backdrop-filter', () => {
  const handsSrc = fs.readFileSync(path.join(root, 'js/hands.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(root, 'js/main.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(root, 'css/app.css'), 'utf8');

  assert.ok(!handsSrc.includes("l.rel = 'prefetch'"), '不能再用 <link prefetch> 导致 WASM 重复下载');
  assert.ok(!/\.applyConstraints\s*\(/.test(handsSrc), '不能调 applyConstraints 导致摄像头顿挫');
  assert.ok(handsSrc.includes('revokeObjectURL'), '实例化后必须 revokeObjectURL 释放内存');
  const startBody = handsSrc.slice(handsSrc.indexOf('async start()'), handsSrc.indexOf('warmup()'));
  assert.ok(startBody.includes('_ensureLoop()') && !startBody.includes('_tick('), 'start() 应通过 _ensureLoop() 单次启动检测循环');
  assert.ok(mainSrc.includes("t.tagName === 'INPUT'"), '全局 keydown 必须过滤输入框防快捷键穿透');
  assert.ok(mainSrc.includes('translate3d('), '手部指示点应使用 translate3d');
  assert.ok(cssSrc.includes('backdrop-filter: none;'), '移动端应关闭 backdrop-filter 避免回读模糊');
});
