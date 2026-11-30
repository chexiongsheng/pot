/**
 * 粒子迸发由运行时模拟、用 gfx 实例绘制（004 第 21.5 节）。模拟照原 web/particles.ts（PotRender.Burst / Particles）。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { startGame, frames } = require('./helpers')

async function setup(setupHost) {
  const g = await startGame(new Map([
    ['manifest.json', JSON.stringify({ id: 'burst', plugins: ['a'] })],
    ['src/plugins/a.js', `export const name = 'a'\nexport function apply() {}\n`],
  ]), { setupHost })
  const scene = g.runtime.root.scene
  return { ...g, scene, fx: scene.effects }
}

/** 固定序列的随机数 */
function seq(values) {
  let i = 0
  return () => values[i++ % values.length]
}

let Sim
async function sim(raycast = null, rand = seq([0.5])) {
  if (!Sim) Sim = (await setup()).fx.particles.sim.constructor
  return new Sim(raycast, rand)
}

const near = (a, b, eps = 1e-5) => Math.abs(a - b) < eps

test('模拟：缺 pos 忽略、count 夹到 1 到 500、不认识的 kind 走 spark、每池上限 4000', async () => {
  const p = await sim()
  p.burst({ count: 10 })
  assert.equal(p.alive, 0)
  p.burst({ pos: [0, 0, 0], count: 0 })
  assert.equal(p.pool('spark').count, 1)
  p.burst({ pos: [0, 0, 0], count: 9999, kind: 'glow' })
  assert.equal(p.pool('glow').count, 500)
  p.burst({ pos: [0, 0, 0], kind: 'what' })
  assert.equal(p.pool('spark').count, 1 + 8)
  for (let i = 0; i < 10; i++) p.burst({ pos: [0, 0, 0], count: 500, kind: 'smoke' })
  assert.equal(p.pool('smoke').count, 4000)
})

test('模拟：颜色转线性后除以最大分量，速度、尺寸、寿命按 jitter 取值；spread < 1 时反向方向反射到正半球', async () => {
  // onUnitSphere 用两个随机数；随后 speed、size、life、rotation 各一个
  const p = await sim(null, seq([1, 0, 1, 0, 0.5, 0.5]))
  p.burst({ pos: [1, 2, 3], dir: [0, 0, 5], color: [2, 1, 0, 0.5], count: 1, spread: 0, speed: 4, speedJitter: 0.5, size: 0.1, sizeJitter: 0.5, life: 0.4, lifeJitter: 0.5 })
  const s = p.pool('spark')
  assert.deepEqual([...s.pos.slice(0, 3)], [1, 2, 3])
  const v = [...s.vel.slice(0, 3)]
  assert.ok(near(v[0], 0) && near(v[1], 0) && near(v[2], 6), String(v))
  assert.ok(near(s.size[0], 0.05))
  assert.ok(near(s.life[0], 0.4))
  const lin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
  const c = [...s.color.slice(0, 4)]
  assert.ok(near(c[0], 1) && near(c[1], lin(0.5)) && c[2] === 0 && c[3] === 0.5, String(c))

  const q = await sim(null, seq([0, 0, 0.5, 0.5, 0, 0.5]))
  q.burst({ pos: [0, 0, 0], dir: [0, 0, 1], count: 1, spread: 0.9, life: 0.01, lifeJitter: 1 })
  assert.ok(q.pool('spark').vel[2] >= 0)
  assert.equal(Math.fround(q.pool('spark').life[0]), Math.fround(0.02), '寿命下限 0.02')
})

test('模拟：spark 受重力、到寿命删除；smoke 上浮且减速；glow 不受重力', async () => {
  const p = await sim()
  const base = { pos: [0, 10, 0], dir: [1, 0, 0], count: 1, spread: 0, speedJitter: 0, sizeJitter: 0, lifeJitter: 0, life: 1 }
  p.burst({ ...base, kind: 'spark' })
  p.burst({ ...base, kind: 'smoke' })
  p.burst({ ...base, kind: 'glow' })
  p.update(0.1)
  const sp = p.pool('spark'), sm = p.pool('smoke'), gl = p.pool('glow')
  assert.ok(near(sp.vel[1], -0.981))
  assert.ok(sm.vel[1] > 0 && sm.vel[0] < 4)
  assert.equal(gl.vel[1], 0)
  assert.ok(near(gl.pos[0], 0.4))
  p.update(1)
  assert.equal(p.alive, 0)
})

test('模拟：spark 碰到地面反弹（法向乘 0.3，整体乘 0.5，扣 0.2 寿命）', async () => {
  const ground = (ox, oy, oz, dx, dy, dz, max) => {
    if (dy >= 0) return null
    const t = oy / -dy
    return t <= 1 ? { id: 1, point: [ox + dx * t, 0, oz + dz * t], normal: [0, 1, 0], distance: t * max } : null
  }
  const p = await sim(ground)
  p.burst({ pos: [0, 0.05, 0], dir: [0, -1, 0], count: 1, spread: 0, speed: 10, speedJitter: 0, sizeJitter: 0, lifeJitter: 0, life: 1 })
  p.update(0.02)
  const s = p.pool('spark')
  assert.ok(s.vel[1] > 0)
  assert.ok(Math.abs(s.vel[1] - (10 + 0.981 * 0.02 * 10) * 0.3 * 0.5) < 0.05, String(s.vel[1]))
  assert.ok(s.pos[1] >= 0)
  assert.ok(near(s.age[0], 0.22))
})

test('绘制：首次迸发建齐三种实体（smoke、spark、glow），绑定、实例布局与曲线；宿主不再收到 burst', async () => {
  const { scene, engine, runtime } = await setup()
  assert.equal(engine.byName('pot:particles:spark').length, 0, '没迸发不建')
  scene.burst({ position: [0, 1, 0], count: 5, color: [1, 1, 1], speedJitter: 0, sizeJitter: 0, lifeJitter: 0, size: 0.2, life: 1 })
  assert.equal(engine.bursts, undefined)
  const ids = ['smoke', 'spark', 'glow'].map((k) => engine.byName('pot:particles:' + k)[0])
  assert.ok(ids.every(Boolean))
  assert.ok(ids[0].id < ids[1].id && ids[1].id < ids[2].id, '按 smoke、spark、glow 顺序建')
  const [smoke, spark, glow] = ids
  // cull none 2，不写深度，blend：alpha 1 / add 2，frustumCull 关 256
  assert.equal(smoke.gfx.flags, 2 | (1 << 3) | 256)
  assert.equal(spark.gfx.flags, 2 | (2 << 3) | 256)
  assert.equal(glow.gfx.flags, 2 | (2 << 3) | 256)
  for (const o of ids) {
    assert.equal(o.gfx.queue, 1)
    assert.equal(o.gfx.shadows, 0)
    assert.equal(o.gfx.program, spark.gfx.program, '三种共用一个程序')
  }
  assert.ok(near(spark.gfx.uniforms.uStretch[0], 0.035))
  assert.equal(glow.gfx.uniforms.uStretch[0], 0)
  assert.equal(spark.gfx.uniforms.uFogMode[0], 2)
  assert.equal(smoke.gfx.uniforms.uFogMode[0], 1)
  assert.match(engine.programs.get(spark.gfx.program).fs, /pot_FogFactor/)

  frames(runtime, 1, 0.5)
  let inst = spark.gfx.instances
  assert.equal(inst.count, 5)
  assert.equal(inst.layout, 'iPos:4;iVel:3;iColor:4')
  // t = 0.5：spark 尺寸不变，颜色 (1, 0.775, 0.65)，alpha 1
  assert.ok(near(inst.data[3], 0.2))
  assert.ok(near(inst.data[7], 1) && near(inst.data[8], 1 - 0.45 * 0.5) && near(inst.data[9], 1 - 0.7 * 0.5) && near(inst.data[10], 1), String(inst.data.slice(0, 11)))
  assert.equal(glow.gfx.instances, undefined, '没有粒子时实例数为 0')

  frames(runtime, 1, 0.6)
  assert.equal(spark.gfx.instances, undefined, '寿命到了，实例数回到 0')
})

test('绘制：暂停时不推进', async () => {
  const { scene, engine, runtime } = await setup()
  scene.burst({ kind: 'glow', position: [0, 0, 0], count: 3, life: 1, lifeJitter: 0 })
  frames(runtime, 1, 0.1)
  const glow = engine.byName('pot:particles:glow')[0]
  const before = [...glow.gfx.instances.data]
  runtime.root.clock.pause()
  frames(runtime, 5, 0.5)
  assert.deepEqual(glow.gfx.instances.data, before)
  assert.equal(scene.effects.particles.sim.alive, 3)
})

test('回退：宿主没有 gfxInstances 时交给 engine.burst；宿主也没有 burst 时静默', async () => {
  const { scene, engine } = await setup((host) => { host.engine.gfxInstances = undefined })
  scene.burst({ kind: 'smoke', position: [1, 2, 3], count: 4 })
  assert.equal(engine.bursts.length, 1)
  assert.deepEqual(engine.bursts[0].pos, [1, 2, 3])
  assert.equal(engine.bursts[0].kind, 'smoke')
  assert.equal(engine.byName('pot:particles:smoke').length, 0)

  const g = await setup((host) => { host.engine.gfxInstances = undefined; host.engine.burst = undefined })
  g.scene.burst({ position: [0, 0, 0] })
})
