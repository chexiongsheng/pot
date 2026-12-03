/**
 * 追踪代理解包（004 第 22.5 节）：经 ctx 拿到的服务是 cordis 追踪代理，每访问一次方法都要 ctx.extend 一个 shadow
 * 再包一层 Proxy。纯绘制的热点（每帧几百次 ui.rect / ui.line）改用原对象。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { startGame, frames } = require('./helpers')

const ORIGINAL = Symbol.for('cordis.original')

test('raw：普通对象原样返回，追踪代理取回原对象，可重复解包', async () => {
  const { pot, runtime } = await startGame(new Map([
    ['manifest.json', JSON.stringify({ id: 'proxy.raw', plugins: [] })],
  ]))
  const plain = { a: 1 }
  assert.equal(pot.raw(plain), plain, '普通对象原样返回')
  assert.equal(pot.raw(null), null, 'null 原样返回')
  assert.equal(pot.raw(undefined), undefined, 'undefined 原样返回')

  const ui = runtime.root.ui
  const unwrapped = pot.raw(ui)
  assert.notEqual(unwrapped, ui, 'ctx.ui 是追踪代理')
  assert.equal(unwrapped, ui[ORIGINAL], '解包结果就是代理记录的原对象')
  assert.equal(pot.raw(unwrapped), unwrapped, '原对象再解包还是自己')
  assert.equal(typeof unwrapped.rect, 'function', '原对象上方法可用')
  assert.ok(unwrapped instanceof pot.UIService, '原对象类型不变')
})

test('raw：解包后的服务方法照常工作，不依赖调用方 ctx', async () => {
  const { pot, runtime, engine } = await startGame(new Map([
    ['manifest.json', JSON.stringify({ id: 'proxy.call', plugins: [] })],
  ]))
  const ui = pot.raw(runtime.root.ui)
  ui.rect(1, 2, 3, 4, '#ff0000')
  ui.line(0, 0, 10, 10, '#00ff00', 2)
  runtime.root.ui.flush()
  const records = engine.ui.split('\u001e').map((s) => s.split('\u001f'))
  assert.deepEqual(records[0], ['r', '1', '2', '3', '4', 'ff0000ff', '0'])
  assert.deepEqual(records[1], ['l', '0', '0', '10', '10', '00ff00ff', '2'])
})

test('defineGame 的 ui 回调拿到的是原服务：gui.draw 与 render 不走代理', async () => {
  const files = new Map([
    ['manifest.json', JSON.stringify({ id: 'proxy.game', plugins: ['hud'] })],
  ])
  files.set('src/plugins/hud.ts', `
import { defineGame } from '@pot/core'
export default defineGame({
  ui: (w, gui) => {
    ;(globalThis as any).__guiDraw = gui.draw
    gui.draw.rect(1, 1, 2, 2, '#ffffff')
    return null as any
  },
})`)
  const { pot, runtime, engine } = await startGame(files)
  assert.deepEqual(runtime.failures, [])
  frames(runtime, 1)
  const draw = globalThis.__guiDraw
  assert.ok(draw, 'ui 回调被调用')
  assert.equal(draw, pot.raw(draw), 'gui.draw 已是原服务')
  assert.notEqual(draw, runtime.root.ui, '不是 ctx 上的代理')
  const records = engine.ui.split('\u001e').map((s) => s.split('\u001f'))
  assert.deepEqual(records[0], ['r', '1', '1', '2', '2', 'ffffffff', '0'], '绘制指令照常提交')
  delete globalThis.__guiDraw
})
