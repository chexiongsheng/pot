const test = require('node:test')
const assert = require('node:assert/strict')
const { startGame } = require('./helpers')

/** 004 第 21.4 节：雨丝由运行时用 gfx 绘制（EffectsService），宿主只收湿润参数与 strands: 0 */

async function setup(setupHost) {
  const g = await startGame(new Map([
    ['manifest.json', JSON.stringify({ id: 'rain', plugins: ['a'] })],
    ['src/plugins/a.js', `export const name = 'a'\nexport function apply() {}\n`],
  ]), { setupHost })
  return { ...g, scene: g.runtime.root.scene }
}

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-5, `${msg ?? ''} ${a} ≈ ${b}`)
const rainObj = (engine) => engine.byName('pot:rain')[0]

test('雨丝：走 gfx 时建 pot:rain 实体，绑定预乘、透明队列、双面、不写深度、不剔除、不投影；宿主只收 strands: 0', async () => {
  const { scene, engine } = await setup()
  scene.weather({ rain: 0.6, wetness: 0.3, puddles: 0.2 })
  const o = rainObj(engine)
  assert.ok(o, '建了 pot:rain')
  assert.equal(o.gfx.flags, 2 | (3 << 3) | 256, 'cull none、premultiplied、不写深度、关视锥剔除')
  assert.equal(o.gfx.queue, 1)
  assert.equal(o.gfx.shadows, 0)
  assert.ok(engine.programs.has(o.gfx.program))
  assert.match(engine.programs.get(o.gfx.program).vs, /aRnd/)
  assert.equal(o.visible, true)

  assert.equal(o.gfx.instances.count, 8000, '缺省 8000 滴')
  assert.equal(o.gfx.instances.layout, 'aRnd:4')
  assert.equal(o.gfx.instances.data.length, 8000 * 4)
  assert.ok(o.gfx.instances.data.every((v) => v >= 0 && v < 1))

  const u = o.gfx.uniforms
  near(u.uIntensity[0], 0.6)
  near(u.uSpeed[0], 11)
  near(u.uLen[0], 0.9)
  near(u.uWidth[0], 0.012)
  assert.deepEqual(u.uBox, [28, 18, 28])
  near(u.uWind[0], 1.2); near(u.uWind[1], 0.4)
  near(u.uRainColor[3], 0.35, 'alpha 不转线性')
  assert.ok(u.uRainColor[0] < 0.7, 'rgb 转线性')

  const w = engine.renderState.weather
  assert.equal(w.strands, 0)
  near(w.rain, 0.6); near(w.wetness, 0.3); near(w.puddles, 0.2)
  assert.equal(w.drops, undefined, '雨滴参数不再发给宿主')
  assert.equal(w.rainColor, undefined)
})

test('雨丝：参数局部覆盖；drops 夹到 100..60000、变化才重传；不给 rain 保持开关；rain 为 0 隐藏', async () => {
  const { scene, engine } = await setup()
  scene.weather({ rain: 1, drops: 5, speed: 20, wind: [0, 0], rainColor: [1, 1, 1, 0.5] })
  const o = rainObj(engine)
  assert.equal(o.gfx.instances.count, 100)
  near(o.gfx.uniforms.uSpeed[0], 20)
  near(o.gfx.uniforms.uRainColor[0], 1)
  near(o.gfx.uniforms.uRainColor[3], 0.5)

  scene.weather({ drops: 1e6, length: 2 })
  assert.equal(o.gfx.instances.count, 60000)
  near(o.gfx.uniforms.uLen[0], 2)
  near(o.gfx.uniforms.uSpeed[0], 20, '没给的字段不变')
  near(o.gfx.uniforms.uIntensity[0], 1)

  scene.weather({ rain: 0 })
  assert.equal(o.visible, false, 'rain 为 0 隐藏')
  scene.weather({ wetness: 0.5, width: 0.02 })
  assert.equal(o.visible, false, '不给 rain 时保持关闭，不按旧强度重新出现')
  scene.weather({ rain: 0.2 })
  assert.equal(o.visible, true)
  near(o.gfx.uniforms.uIntensity[0], 0.2)
  near(o.gfx.uniforms.uWidth[0], 0.02, '关闭期间改的参数也生效')
  assert.equal(engine.byName('pot:rain').length, 1, '只建一次')
})

test('雨丝：没下过雨时只改湿润不建实体；drops 为 0 表示地图自己画雨，不画雨丝', async () => {
  const { scene, engine } = await setup()
  scene.weather({ wetness: 0.4 })
  assert.equal(rainObj(engine), undefined)
  assert.equal(engine.renderState.weather.strands, 0)

  scene.weather({ rain: 0.5, drops: 0 })
  const o = rainObj(engine)
  assert.ok(!o || o.visible === false, 'drops 为 0 不显示')
  assert.equal(scene.effects.rain.cfg.drops, 0)
  scene.weather({ speed: 5 })
  assert.equal(scene.effects.rain.cfg.drops, 0, '没给 drops 时不变')
  scene.weather({ drops: 300 })
  assert.equal(rainObj(engine).visible, true)
  assert.equal(rainObj(engine).gfx.instances.count, 300)
})

test('雨丝：宿主没有 gfxInstances 时回退到宿主 weather，参数原样发送', async () => {
  const { scene, engine } = await setup((host) => { host.engine.gfxInstances = undefined })
  assert.equal(scene.effects.available, false)
  scene.weather({ rain: 0.7, drops: 2000, rainColor: [1, 0, 0] })
  assert.equal(rainObj(engine), undefined)
  const w = engine.renderState.weather
  near(w.rain, 0.7)
  assert.equal(w.drops, 2000)
  assert.equal(w.strands, undefined)
  assert.equal(w.rainColor.length, 4)
})
