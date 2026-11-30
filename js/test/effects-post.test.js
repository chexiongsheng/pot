const test = require('node:test')
const assert = require('node:assert/strict')
const { startGame } = require('./helpers')

/** 004 第 21.6 节：scene.post 的调色、bloom 等由运行时用 gfx 后处理链实现，与游戏的 gfx.post 由 GfxService 统一发送 */

async function setup(setupHost) {
  const g = await startGame(new Map([
    ['manifest.json', JSON.stringify({ id: 'post', plugins: ['a'] })],
    ['src/plugins/a.js', `export const name = 'a'\nexport function apply() {}\n`],
  ]), { setupHost })
  return { ...g, scene: g.runtime.root.scene, gfx: g.runtime.root.gfx }
}

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-5, `${msg ?? ''} ${a} ≈ ${b}`)
const bind = (engine, i) => engine.bakeBinds.get(engine.post.passes[i].bind)
const disabled = (engine) => [...engine.postDisabled].sort((a, b) => a - b)
const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i)

const GAME = `#include <pot/post>
uniform sampler2D tScene;
uniform float uK;
out vec4 fragColor;
void main() { fragColor = texture(tScene, vUv) * uK; }
`

test('内置后处理：19 个 pass（bloom 金字塔、Uber、FXAA），stage 0；宿主只收 enabled: 0 与 SSAO 参数', async () => {
  const { scene, engine } = await setup()
  scene.post({ bloom: 1, exposure: 1, ao: 0.5, vignetteColor: [1, 0, 0] })
  const post = engine.post
  assert.ok(post, '发送了内置链')
  assert.equal(post.stage, 0)
  assert.equal(post.passes.length, 19)
  const programs = post.passes.map((p) => p.program)
  assert.deepEqual(programs, [
    'pot:post:prefilter',
    ...range(0, 5).flatMap(() => ['pot:post:blurH', 'pot:post:blurV']),
    ...range(0, 5).map(() => 'pot:post:upsample'),
    'pot:post:uber', 'pot:post:uber', 'pot:post:fxaa',
  ])
  assert.deepEqual(post.passes[0].inputs, ['uSource=scene'])
  assert.equal(post.passes[0].output, '__pot_bloom_d0')
  assert.deepEqual(post.passes[1].inputs, ['uSource=__pot_bloom_d0'])
  assert.equal(post.passes[1].output, '__pot_bloom_u1')
  assert.equal(post.passes[2].output, '__pot_bloom_d1')
  assert.deepEqual(post.passes[11].inputs, ['uSource=__pot_bloom_d4', 'uLow=__pot_bloom_d5'])
  assert.deepEqual(post.passes[12].inputs, ['uSource=__pot_bloom_d3', 'uLow=__pot_bloom_u4'])
  assert.equal(post.passes[15].output, '__pot_bloom_u0')
  assert.equal(post.passes[16].output, 'screen')
  assert.deepEqual(post.passes[16].inputs, ['uSource=scene', 'uBloom=__pot_bloom_u0'])
  assert.equal(post.passes[17].output, '__pot_uber')
  assert.deepEqual(post.passes[18].inputs, ['uSource=__pot_uber'])
  assert.equal(post.passes[18].output, 'screen')
  const d5 = post.targets.find((t) => t.name === '__pot_bloom_d5')
  near(d5.scale, 1 / 64, '第 6 级为 1/64')
  assert.equal(post.targets.find((t) => t.name === '__pot_uber').format, 'srgb')
  assert.deepEqual(disabled(engine), [17, 18], '无抗锯齿时只开直接写 screen 的 Uber')

  for (const p of post.passes) assert.ok(engine.programs.has(p.program))
  assert.equal(engine.bakes.length, 1, '烘焙一次 LUT')
  const lutBake = engine.bakes[0]
  assert.equal(lutBake.program, 'pot:post:lut')
  assert.equal(lutBake.width, 1024)
  assert.equal(lutBake.height, 32)
  assert.match(lutBake.targets, /^rgba16f,0,1,1/)
  near(lutBake.uniforms.uTonemap[0], 2, '第一次调用 tonemap 设为 ACES')

  const uber = bind(engine, 16)
  assert.equal(uber.textures.uLut, scene.effects.post.lut.id)
  near(uber.uniforms.uExposure[0], 2)
  near(uber.uniforms.uBloomIntensity[0], 1)
  assert.deepEqual(uber.uniforms.uVColor, [1, 0, 0], '暗角颜色原样')
  near(bind(engine, 0).uniforms.uKnee[0], bind(engine, 0).uniforms.uThreshold[0] * 0.5)
  near(bind(engine, 11).uniforms.uScatter[0], 0.05 + 0.9 * 0.7)

  assert.deepEqual(engine.renderState.post, { enabled: 0, ao: 0.5 })
})

test('内置后处理：bloom 为 0 关 bloom 组；fxaa、smaa 切到 Uber → __pot_uber → FXAA；enabled: false 撤链', async () => {
  const { scene, engine } = await setup()
  scene.post({})
  assert.deepEqual(disabled(engine), [...range(0, 16), 17, 18], 'bloom 缺省为 0')
  near(bind(engine, 16).uniforms.uBloomIntensity[0], 0)

  scene.post({ antialias: 'fxaa', bloom: 0.5 })
  assert.deepEqual(disabled(engine), [16])
  scene.post({ antialias: 'smaa' })
  assert.deepEqual(disabled(engine), [16], 'SMAA 按 FXAA 处理')
  near(bind(engine, 17).uniforms.uBloomIntensity[0], 0.5, '两个 Uber pass 一起更新')
  const calls = engine.postCalls
  scene.post({ antialias: 'none', bloom: 0 })
  assert.deepEqual(disabled(engine), [...range(0, 16), 17, 18])
  assert.equal(engine.postCalls, calls, '只改参数与开关时不重发链')

  scene.post({ enabled: false })
  assert.equal(engine.post, null)
  assert.equal(scene.effects.post.chain, undefined)
  scene.post({ vignette: 0.3 })
  assert.equal(engine.post.passes.length, 19, '再次调用（enabled 缺省为真）重建')
  near(bind(engine, 16).uniforms.uVignette[0], 0.9)
  assert.equal(bind(engine, 16).textures.uLut, scene.effects.post.lut.id, '重建后 LUT 仍绑定')
})

test('内置后处理：只有调色参数变化时重烘 LUT，旧 LUT 释放', async () => {
  const { scene, engine } = await setup()
  scene.post({ tonemap: 'neutral' })
  assert.equal(engine.bakes.length, 1)
  near(engine.bakes[0].uniforms.uTonemap[0], 1)
  const first = scene.effects.post.lut.id

  scene.post({ exposure: 2, bloom: 1, vignette: 0.5, grain: 0.3, chromatic: 0.4 })
  assert.equal(engine.bakes.length, 1, '曝光、bloom、暗角、颗粒、色差不影响 LUT')
  near(bind(engine, 16).uniforms.uExposure[0], 4)
  near(bind(engine, 16).uniforms.uGrain[0], 0.3)
  near(bind(engine, 16).uniforms.uChroma[0], 0.02)

  scene.post({ saturation: 20, temperature: 10 })
  assert.equal(engine.bakes.length, 2)
  const g = engine.bakes[1].uniforms
  near(g.uSaturation[0], 1.2)
  assert.notDeepEqual(g.uBalance, [1, 1, 1])
  const second = scene.effects.post.lut.id
  assert.notEqual(second, first)
  assert.equal(engine.textures.has(first), false, '旧 LUT 已释放')
  assert.equal(bind(engine, 16).textures.uLut, second)
  assert.equal(bind(engine, 17).textures.uLut, second)

  scene.post({ shadows: [1, 0.9, 0.8, 0.1] })
  assert.equal(engine.bakes.length, 3, '阴影色调属于调色')
})

test("内置后处理与游戏链 after: 'urp' 拼成一条 stage 0 链：内置写 __pot_ldr，游戏链 scene 改读它，下标偏移", async () => {
  const { scene, engine, gfx } = await setup()
  scene.post({ bloom: 1 })
  const shader = gfx.shader({ name: 'game:a', fullscreen: true, fragmentSource: GAME })
  const chain = gfx.post({ passes: [{ shader, output: 'screen', inputs: { tScene: 'scene' }, uniforms: { uK: 0.5 } }], after: 'urp' })
  const post = engine.post
  assert.equal(post.stage, 0)
  assert.equal(post.passes.length, 20)
  assert.equal(post.passes[16].output, '__pot_ldr', '内置链写 screen 的 pass 改写中间目标')
  assert.equal(post.passes[18].output, '__pot_ldr')
  assert.ok(post.targets.some((t) => t.name === '__pot_ldr' && t.format === 'rgba16f'))
  assert.equal(post.passes[19].program, 'game:a')
  assert.equal(post.passes[19].output, 'screen')
  assert.deepEqual(post.passes[19].inputs, ['tScene=__pot_ldr'])
  near(bind(engine, 19).uniforms.uK[0], 0.5)
  assert.deepEqual(disabled(engine), [17, 18], '重发后补发内置链关掉的 pass')
  assert.equal(chain.active, true)
  assert.equal(scene.effects.post.chain.active, true)

  chain.enable(0, false)
  assert.deepEqual(disabled(engine), [17, 18, 19], '游戏链下标加上内置链的 pass 数')
  chain.setPass(0, { uK: 2 })
  near(bind(engine, 19).uniforms.uK[0], 2)
  scene.post({ antialias: 'fxaa' })
  assert.deepEqual(disabled(engine), [16, 19])

  chain.destroy()
  assert.equal(engine.post.passes.length, 19, '游戏链撤掉后只剩内置链')
  assert.equal(engine.post.passes[16].output, 'screen')
  assert.deepEqual(disabled(engine), [16])
  assert.equal(bind(engine, 17).textures.uLut, scene.effects.post.lut.id, '重发时按记录的值重建绑定')
})

test('stage 0 游戏链独占：内置链不生效，游戏链撤掉后恢复', async () => {
  const { scene, engine, gfx } = await setup()
  scene.post({ bloom: 1, exposure: 1 })
  const shader = gfx.shader({ name: 'game:a', fullscreen: true, fragmentSource: GAME })
  const chain = gfx.post({ passes: [{ shader, output: 'screen', inputs: { tScene: 'scene' }, uniforms: { uK: 1 } }] })
  assert.equal(engine.post.passes.length, 1)
  assert.equal(engine.post.stage, 0)
  assert.equal(scene.effects.post.chain.active, false)

  scene.post({ exposure: 2 })
  assert.equal(engine.post.passes.length, 1, '内置链不生效期间改参数不影响游戏链')
  chain.destroy()
  assert.equal(engine.post.passes.length, 19)
  near(bind(engine, 16).uniforms.uExposure[0], 4, '恢复时用最新参数')
  assert.equal(scene.effects.post.chain.active, true)
})

test('内置后处理：宿主没有 gfxInstances 时回退到宿主 post，参数原样发送', async () => {
  const { scene, engine } = await setup((host) => { host.engine.gfxInstances = undefined })
  assert.equal(scene.effects.available, false)
  scene.post({ saturation: -18, bloom: 1, tonemap: 'neutral', filter: [1, 0.5, 0.5] })
  assert.equal(engine.post, undefined)
  const p = engine.renderState.post
  assert.equal(p.saturation, -18)
  assert.equal(p.bloom, 1)
  assert.equal(p.tonemap, 1)
  assert.equal(p.enabled, undefined)
  assert.equal(p.filter.length, 4)
})

test('内置后处理参数换算：白平衡、阴影高光偏移、对比度、饱和度、滤色、bloom 阈值软膝 scatter 与 tint 归一化', async () => {
  const { scene, engine } = await setup()
  const lut = () => engine.bakes[engine.bakes.length - 1].uniforms
  scene.post({ tonemap: 'none' })
  for (const v of lut().uBalance) near(v, 1, '缺省白平衡为 1')
  assert.deepEqual([...lut().uShadows], [1, 1, 1])
  near(lut().uTonemap[0], 0)

  scene.post({ temperature: 40, shadows: [1, 1, 1, 0.1], highlights: [0, 0, 0, -0.5], contrast: 50, saturation: -100, filter: [0.5, 1, 1] })
  const g = lut()
  assert.ok(g.uBalance[0] > g.uBalance[2], '色温为正时偏暖')
  near(g.uShadows[0], 1.4, '正偏移 × 4')
  assert.equal(g.uHighlights[0], 0, '负偏移 × 1，不小于 0')
  near(g.uContrast[0], 1.5)
  near(g.uSaturation[0], 0)
  assert.ok(Math.abs(g.uFilter[0] - 0.21404) < 1e-4, '滤色转线性')
  assert.deepEqual([...g.uMidtones], [1, 1, 1])

  scene.post({ bloom: 0.6, bloomThreshold: 1, bloomScatter: 0, bloomTint: [1, 0.5, 0.5] })
  near(bind(engine, 0).uniforms.uThreshold[0], 1)
  near(bind(engine, 0).uniforms.uKnee[0], 0.5)
  for (let i = 11; i <= 15; i++) near(bind(engine, i).uniforms.uScatter[0], 0.05)
  const t = bind(engine, 16).uniforms.uBloomTint
  near(t[0] * 0.2126729 + t[1] * 0.7151522 + t[2] * 0.072175, 1, 'tint 按亮度归一化')
  assert.ok(t[0] > t[1])
  near(bind(engine, 16).uniforms.uBloomIntensity[0], 0.6)
  scene.post({ bloomScatter: 1, bloomTint: [0, 0, 0] })
  near(bind(engine, 11).uniforms.uScatter[0], 0.95)
  assert.deepEqual([...bind(engine, 16).uniforms.uBloomTint], [1, 1, 1], '全黑 tint 退回白色')
})
