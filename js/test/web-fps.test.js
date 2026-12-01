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
