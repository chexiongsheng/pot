const test = require('node:test')
const assert = require('node:assert/strict')
const { loadPot } = require('./helpers')
const { startWorld, world, byPath } = require('./world-helpers')

// 宿主插值路径（006 第 4 节，第 1 项）：给 MockEngine 装上用 pot.TransformTargets 实现的插值表

const LOOK = `
import { defineBlock } from '@pot/core'
import type { Context } from '@pot/core'
export const look = defineBlock({
  name: 'look', about: '方块外观', props: {},
  view: { enter(me, e, ctx) { return ctx.scene.spawn({ shape: 'cube', name: 'look', scale: 0.5 }) } },
})
export function registerLook(ctx: Context) { ctx.effect(() => ctx.world.registry.addBlock(look)) }
`

const near = (a, b, msg) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-5, `${msg}：${a} ≈ ${b}`))

function interpHost(host) {
  const pot = loadPot()
  const engine = host.engine
  const table = new pot.TransformTargets(
    (ids, data, n) => engine.setTransforms(ids.slice(0, n).buffer, data.slice(0, n * 10).buffer, n, 7),
    (id) => engine.objects.has(id),
  )
  engine.table = table
  engine.targetCalls = 0
  engine.targetObjects = 0
  engine.interpCalls = 0
  engine.setTransformTargets = (ids, data, count, step) => {
    engine.targetCalls++
    engine.targetObjects += count
    return table.set(new Int32Array(ids), new Float32Array(data), count, step)
  }
  engine.interpolate = (alpha) => {
    engine.interpCalls++
    return table.interpolate(alpha)
  }
}

async function start(body) {
  return startWorld({
    prelude: `import { registerLook } from '../lib/look'\nconst Box = definePrefab('box', { look: true, mover: true })\n`,
    body: `registerLook(ctx)\n${body}`,
  }, { extra: { 'src/lib/look.ts': LOOK }, start: { setupHost: interpHost } })
}

const counts = (engine) => [engine.targetCalls, engine.interpCalls, engine.transformCalls ?? 0]

test('TransformTargets：插值、step 收敛、已销毁对象移出', () => {
  const pot = loadPot()
  const alive = new Set([7, 8])
  let last = null
  const t = new pot.TransformTargets((ids, data, n) => { last = { ids: [...ids.subarray(0, n)], data: [...data.subarray(0, n * 10)] } }, (id) => alive.has(id))
  const q90 = pot.eulerToQuaternion(0, 90, 0)
  const rec = (cur, curQ, prev, prevQ, s = 1) => [...cur, ...curQ, s, s, s, ...prev, ...prevQ, 0, 0, 0]
  const data = new Float32Array([
    ...rec([2, 0, 0], q90, [0, 0, 0], [0, 0, 0, 1], 3),
    ...rec([1, 1, 1], [0, 0, 0, 1], [1, 1, 1], [0, 0, 0, 1]),
  ])
  assert.equal(t.set(new Int32Array([7, 8]), data, 2, true), 2)
  assert.equal(t.interpolate(0.5), 1, '静止的 8 写完移出')
  assert.deepEqual(last.ids, [7, 8])
  near(last.data.slice(0, 3), [1, 0, 0], '位置中点')
  near(last.data.slice(3, 7), pot.eulerToQuaternion(0, 45, 0), '旋转中点')
  near(last.data.slice(7, 10), [3, 3, 3], '缩放取本步')
  near(last.data.slice(10, 13), [1, 1, 1], '静止目标')
  // 跨步但没登记：收敛到本步
  assert.equal(t.set(new Int32Array(0), new Float32Array(0), 0, false), 1)
  t.interpolate(0.25)
  near(last.data.slice(0, 3), [0.5, 0, 0], '没跨步时保持 (上一步, 本步)')
  t.set(new Int32Array(0), new Float32Array(0), 0, true)
  assert.equal(t.interpolate(0.25), 0)
  near(last.data.slice(0, 3), [2, 0, 0], '收敛')
  // 已销毁的对象移出
  t.set(new Int32Array([7]), data, 1, true)
  alive.delete(7)
  last = null
  assert.equal(t.interpolate(0.5), 0)
  assert.equal(last, null)
})

test('插值表：静止实体登记一次就不再有桥调用，宿主写出的位姿正确', async () => {
  const { runtime, engine } = await start('w.mount(<><Box key="a" at={[1, 2, 3]} rot={[0, 90, 0]} scale={2} /><Box key="b" /></>)')
  assert.equal(runtime.root.scene.canInterpolate, true)
  for (let i = 0; i < 10; i++) runtime.tick(1 / 60)
  const before = counts(engine)
  for (let i = 0; i < 30; i++) runtime.tick(1 / 60)
  assert.deepEqual(counts(engine), before, '全静止：零桥调用')
  assert.equal(engine.table.size, 0)
  const e = byPath(runtime, 'box:a')
  const obj = engine.objects.get(world(runtime).view._entities.get(e.id).blocks.get('look').objs[0].id)
  near(obj.position, [1, 2, 3], '位置')
  near(obj.quaternion, [0, Math.SQRT1_2, 0, Math.SQRT1_2], '旋转')
  near(obj.scale, [1, 1, 1], '2 × 0.5')
})

test('插值表：运动时位置按 fixedAlpha 插值；停下后收敛到本步位姿并移出表', async () => {
  const { runtime, engine } = await start('w.mount(<><Box key="a" /><Box key="b" at={[5, 0, 0]} /></>)')
  engine.axes.move = [1, 0]
  for (let i = 0; i < 7; i++) runtime.tick(1 / 150)
  const w = world(runtime)
  const e = byPath(runtime, 'box:a')
  const prev = w.prev.get(e.id)
  const alpha = runtime.root.clock.fixedAlpha
  assert.ok(alpha > 0 && alpha < 1, `alpha = ${alpha}`)
  const obj = engine.objects.get(w.view._entities.get(e.id).blocks.get('look').objs[0].id)
  assert.ok(e.pos[0] !== prev.pos[0], '在动')
  near(obj.position, [prev.pos[0] + (e.pos[0] - prev.pos[0]) * alpha, 0, 0], '插值位置')
  assert.equal(engine.transformCalls, engine.interpCalls, '每次 interpolate 宿主写一次')

  engine.axes.move = [0, 0]
  let settled = false
  for (let i = 0; i < 120 && !settled; i++) {
    runtime.tick(1 / 60)
    settled = engine.table.size === 0
  }
  assert.ok(settled, '停下后表清空')
  const before = counts(engine)
  for (let i = 0; i < 10; i++) runtime.tick(1 / 60)
  assert.deepEqual(counts(engine), before, '停下后零桥调用')
  near(obj.position, [e.pos[0], e.pos[1], e.pos[2]], '收敛到本步')
})

test('插值表：实体消失时宿主对象销毁、目标移出；只登记变了的实体', async () => {
  const { runtime, engine } = await start('w.mount(<><Box key="a" /><Box key="b" at={[5, 0, 0]} /></>)')
  for (let i = 0; i < 5; i++) runtime.tick(1 / 60)
  // 只让 a 动：直接改位置（模拟一个步里改了 pos）
  const w = world(runtime)
  const a = byPath(runtime, 'box:a')
  const objs0 = engine.targetObjects
  a.pos[1] = 1
  runtime.tick(1 / 60)
  assert.equal(engine.targetObjects - objs0, 1, '只登记 a 的一个对象')
  w.destroy(byPath(runtime, 'box:b'))
  for (let i = 0; i < 3; i++) runtime.tick(1 / 60)
  assert.equal(engine.byName('look').length, 1)
  for (let i = 0; i < 30; i++) runtime.tick(1 / 60)
  assert.equal(engine.table.size, 0)
})
