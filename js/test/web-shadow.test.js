/**
 * Web 宿主的主光级联阴影（004 第 20.3 节 web-3）：web/shadow.ts 的级联划分、包围球、图集布局、矩阵与淡出。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadWebPot } = require('./helpers')

const web = () => loadWebPot().web
const near = (a, b, eps = 1e-4) => Math.abs(a - b) <= eps

/** 列主序 4×4 乘点 */
function mul(m, p, o = 0) {
  const r = [0, 0, 0, 0]
  for (let i = 0; i < 4; i++) r[i] = m[o + i] * p[0] + m[o + 4 + i] * p[1] + m[o + 8 + i] * p[2] + m[o + 12 + i]
  return r
}

test('cascadeFars：按 PotPipeline 分割比例，最后一级等于距离，级联数夹到 1..4', () => {
  const W = web()
  assert.deepEqual(W.cascadeFars(1, 100), [100])
  assert.deepEqual(W.cascadeFars(2, 100), [25, 100])
  assert.deepEqual(W.cascadeFars(3, 100).map((x) => +x.toFixed(6)), [10, 30, 100])
  assert.deepEqual(W.cascadeFars(4, 100).map((x) => +x.toFixed(6)), [4, 13, 38, 100])
  assert.equal(W.cascadeFars(9, 50).length, 4)
  assert.deepEqual(W.cascadeFars(0, 50), [50])
})

test('sliceSphere：近、远截面角点到球心等距；中心越过远平面时取远截面外接圆', () => {
  const W = web()
  const k2 = 0.3
  const { z, r } = W.sliceSphere(1, 10, k2)
  assert.ok(near(z, (11 * 1.3) / 2))
  // 角点到视轴的距离 = 深度·sqrt(k2)
  const dn = Math.hypot(z - 1, Math.sqrt(k2) * 1)
  const df = Math.hypot(10 - z, Math.sqrt(k2) * 10)
  assert.ok(near(dn, r) && near(df, r))
  const wide = W.sliceSphere(5, 6, 4)
  assert.equal(wide.z, 6)
  assert.ok(near(wide.r, 12))
})

test('shadowAtlas：1 级整张，2 级左右两块，3、4 级 2×2，分辨率下限 256', () => {
  const W = web()
  assert.deepEqual(W.shadowAtlas(1, 2048), { width: 2048, height: 2048, tile: 2048 })
  assert.deepEqual(W.shadowAtlas(2, 2048), { width: 2048, height: 1024, tile: 1024 })
  assert.deepEqual(W.shadowAtlas(3, 4096), { width: 4096, height: 4096, tile: 2048 })
  assert.deepEqual(W.shadowAtlas(4, 4096), { width: 4096, height: 4096, tile: 2048 })
  assert.deepEqual(W.shadowAtlas(1, 10), { width: 256, height: 256, tile: 256 })
})

test('computeShadows：球心映射到图集块中心，球内点落在块内，深度在 [0,1]，偏移为负', () => {
  const W = web()
  // 相机在 (1,2,3)，看向 +z；光源向下照（forward = -y），right = +x，up = +z
  const camWorld = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1]
  const s = W.computeShadows({
    camWorld, fov: 60, aspect: 16 / 9, near: 0.1, far: 1000,
    right: [1, 0, 0], up: [0, 0, 1], forward: [0, -1, 0],
    shadowDistance: 140, cascades: 4, resolution: 4096, soft: true,
  })
  assert.equal(s.count, 4)
  assert.equal(s.distance, 140)
  assert.deepEqual([s.atlasWidth, s.atlasHeight, s.tile], [4096, 4096, 2048])
  assert.deepEqual([...s.viewports], [0, 0, 2048, 2048, 2048, 0, 2048, 2048, 0, 2048, 2048, 2048, 2048, 2048, 2048, 2048])
  let prevR = 0
  for (let i = 0; i < 4; i++) {
    const c = [s.spheres[i * 4], s.spheres[i * 4 + 1], s.spheres[i * 4 + 2]]
    const r = s.spheres[i * 4 + 3]
    // 球心在视轴上（x、y 同相机），半径逐级增大
    assert.ok(near(c[0], 1) && near(c[1], 2) && c[2] > 3)
    assert.ok(r > prevR)
    prevR = r
    const texel = (2 * r) / 2048
    const ox = (i % 2) * 0.5, oy = (i >> 1) * 0.5
    // 球心 → 块中心（纹素对齐带来最多半个纹素的偏差）
    const p = mul(s.matrices, c, i * 16)
    assert.ok(Math.abs(p[0] - (ox + 0.25)) <= (texel / r) * 0.25 + 1e-6, `cascade ${i} u`)
    assert.ok(Math.abs(p[1] - (oy + 0.25)) <= (texel / r) * 0.25 + 1e-6, `cascade ${i} v`)
    assert.ok(p[2] > 0 && p[2] < 1)
    // 球边上的点仍在块内
    for (const q of [[c[0] + r * 0.99, c[1], c[2]], [c[0], c[1], c[2] - r * 0.99], [c[0], c[1] + r * 0.99, c[2]], [c[0], c[1] - r * 0.99, c[2]]]) {
      const t = mul(s.matrices, q, i * 16)
      assert.ok(t[0] >= ox - 1e-3 && t[0] <= ox + 0.5 + 1e-3, `cascade ${i} edge u ${t[0]}`)
      assert.ok(t[1] >= oy - 1e-3 && t[1] <= oy + 0.5 + 1e-3, `cascade ${i} edge v ${t[1]}`)
      assert.ok(t[2] >= 0 && t[2] <= 1)
    }
    // 离光源更近（y 更大）的点深度更小
    const hi = mul(s.matrices, [c[0], c[1] + r * 0.5, c[2]], i * 16)
    assert.ok(hi[2] < p[2])
    // viewProj 与 matrices 一致：裁剪坐标 ×0.5+0.5 后按块缩放平移
    const v = mul(s.viewProj, c, i * 16)
    assert.ok(near((v[0] * 0.5 + 0.5) * 0.5 + ox, p[0]) && near(v[2] * 0.5 + 0.5, p[2]))
    // 偏移：软阴影 0.6 纹素 ×2.5，负数
    assert.ok(near(s.bias[i * 2], -0.6 * texel * 2.5) && near(s.bias[i * 2 + 1], -0.6 * texel * 2.5))
  }
})

test('computeShadows：距离受远平面限制，距离不大于近平面时返回 null；1 级用整张图', () => {
  const W = web()
  const base = {
    camWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], fov: 60, aspect: 1, near: 0.3, far: 50,
    right: [1, 0, 0], up: [0, 0, 1], forward: [0, -1, 0], shadowDistance: 140, cascades: 1, resolution: 1024, soft: false,
  }
  const s = W.computeShadows(base)
  assert.equal(s.distance, 50)
  assert.equal(s.count, 1)
  assert.deepEqual([...s.viewports.slice(0, 4)], [0, 0, 1024, 1024])
  const p = mul(s.matrices, [s.spheres[0], s.spheres[1], s.spheres[2]])
  assert.ok(Math.abs(p[0] - 0.5) < 2e-3 && Math.abs(p[1] - 0.5) < 2e-3)
  const texel = (2 * s.spheres[3]) / 1024
  assert.ok(near(s.bias[0], -0.6 * texel))
  assert.equal(W.computeShadows({ ...base, shadowDistance: 0 }), null)
  assert.equal(W.computeShadows({ ...base, shadowDistance: 0.2 }), null)
})

test('shadowFade：最后 15% 距离（按平方）从 0 线性到 1', () => {
  const W = web()
  const [scale, bias] = W.shadowFade(100)
  const f = (d) => Math.min(1, Math.max(0, d * d * scale + bias))
  assert.equal(f(50), 0)
  assert.ok(near(f(85), 0, 1e-6))
  assert.ok(near(f(100), 1, 1e-6))
  assert.ok(f(92) > 0 && f(92) < 1)
})
