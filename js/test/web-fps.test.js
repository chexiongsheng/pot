/**
 * Web 帧率显示（004 第 20.6 节）：web/fps.ts 的平滑与写元素。
 * 第一个样本直接取值，之后每帧逼近 5%；忽略不大于 0 的帧间隔；显示的整数不变时不写元素；没有元素时只计数。
 */
const test = require('node:test')
const assert = require('node:assert')
const { loadWebPot } = require('./helpers')

const web = () => loadWebPot().web

/** 记录写入次数的假元素 */
function fakeEl() {
  const el = { writes: 0, text: '' }
  Object.defineProperty(el, 'textContent', {
    get: () => el.text,
    set: (v) => {
      el.writes++
      el.text = v
    },
  })
  return el
}

test('FpsMeter：第一个样本直接取值，之后每帧向 1/dt 逼近 5%', () => {
  const el = fakeEl()
  const m = new (web().FpsMeter)(el)
  m.frame(1 / 60)
  assert.ok(Math.abs(m.fps - 60) < 1e-9)
  assert.strictEqual(el.textContent, '60fps')
  m.frame(1 / 30)
  assert.ok(Math.abs(m.fps - (60 + (30 - 60) * 0.05)) < 1e-9)
  assert.strictEqual(el.textContent, '59fps')
  for (let i = 0; i < 300; i++) m.frame(1 / 30)
  assert.strictEqual(el.textContent, '30fps')
})

test('FpsMeter：忽略不大于 0 的帧间隔；整数不变时不写元素', () => {
  const el = fakeEl()
  const m = new (web().FpsMeter)(el)
  m.frame(0)
  m.frame(-0.005)
  m.frame(NaN)
  assert.strictEqual(m.fps, 0)
  assert.strictEqual(el.writes, 0)
  for (let i = 0; i < 10; i++) m.frame(1 / 60)
  assert.strictEqual(el.writes, 1)
  assert.strictEqual(el.textContent, '60fps')
})

test('FpsMeter：没有元素时只计数', () => {
  const m = new (web().FpsMeter)(null)
  m.frame(0.02)
  assert.ok(Math.abs(m.fps - 50) < 1e-9)
})

test('FrameDiag 与 composeRenderStats：支持后端与线程标签、无 DOM 元素返回文本及扩展渲染统计', () => {
  const W = web()
  assert.strictEqual(W.diagTagOf('webgpu', true), '[wgpu·W]')
  assert.strictEqual(W.diagTagOf('webgl2', false), '[gl2·M]')
  const el = fakeEl()
  const d = new W.FrameDiag('?potDiag=1', el, '[wgpu·W]')
  assert.strictEqual(d.on, true)
  let out = null
  for (let i = 0; i < 31; i++) {
    out = d.frame(1 / 60, 1.2, 2.3, 0.4, i * 1, 0, 0, 12, 3, 2, 60)
  }
  assert.ok(out && out.startsWith('[wgpu·W] 60fps '))
  assert.strictEqual(el.textContent, out)

  const headless = new W.FrameDiag('?potDiag=1', null, '[gl2·W]', true)
  assert.strictEqual(headless.on, true)
  let hOut = null
  for (let i = 0; i < 31; i++) hOut = headless.frame(1 / 60, 1, 1, 0.2, i, 0, 0, 5, 1, 0, 60)
  assert.ok(hOut && hOut.startsWith('[gl2·W] 60fps '))

  const scene = new W.WebScene()
  const stats = JSON.parse(W.composeRenderStats(scene, {
    kind: 'webgpu',
    gfx: null,
    render() {},
    extraStats: () => ({ bundleHits: 397, dynamicDraws: 14, uboUploadBytes: 4096 }),
    dispose() {},
  }, true))
  assert.strictEqual(stats.backend, 'webgpu')
  assert.strictEqual(stats.worker, true)
  assert.strictEqual(stats.bundleHits, 397)
  assert.strictEqual(stats.dynamicDraws, 14)
  assert.strictEqual(stats.uboUploadBytes, 4096)
})

