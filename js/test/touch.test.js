/**
 * 触屏层（004 第 6.6、20.4 节）：宿主给触点列表，摇杆、视角拖动与屏幕按钮在运行时 touch.ts
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadPot, startGame, frames } = require('./helpers')

const GAME = 'src/plugins/game.tsx'
const near = (a, b, msg, eps = 1e-9) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < eps, `${msg}：${a} ≈ ${b}`))

/** 假宿主：780×390，布局比例正好为 1 */
function pad() {
  const { TouchPad } = loadPot()
  const engine = { list: null, touches() { return this.list }, screen: () => [780, 390] }
  const p = new TouchPad()
  const frame = (...list) => {
    engine.list = list.length === 1 && list[0] === null ? null : list
    p.sample(engine)
  }
  return { p, frame }
}

test('touch：没有配置时只有左半屏摇杆，y 向上为正，超出满量程按长度归一', () => {
  const { STICK_RANGE, TOUCH_BASE } = loadPot()
  assert.equal(STICK_RANGE, 58)
  assert.equal(TOUCH_BASE, 390)
  const { p, frame } = pad()
  frame(null)
  assert.equal(p.active, false)
  assert.equal(p.stick(), null)
  frame(1, 100, 200, 0)
  assert.equal(p.active, true)
  assert.equal(p.shown, false)
  assert.deepEqual(p.stick(), [0, 0])
  frame(1, 129, 200, 0)
  assert.deepEqual(p.stick(), [0.5, 0])
  frame(1, 100, 40, 0, 2, 500, 100, 0)
  assert.deepEqual(p.stick(), [0, 1])
  assert.equal(p.maskMouse, false, '没有布局时不屏蔽鼠标模拟')
  assert.deepEqual(p.look, [0, 0], '没有布局时没有视角拖动')
  frame(1, 100, 40, 1, 2, 520, 100, 0)
  assert.equal(p.stick(), null, '摇杆手指抬起')
  frame(2, 520, 100, 0, 3, 600, 300, 0)
  assert.equal(p.stick(), null, '右半屏按下的手指不是摇杆')
  frame(null)
  assert.equal(p.active, false, '回到鼠标')
})

test('touch：按钮按下与边沿、同帧轻点、带 look 的按钮、切换式、直接给键', () => {
  const { p, frame } = pad()
  const bad = p.configure({
    buttons: {
      fire: { action: 'fire', label: '开火', at: [-50, -50], size: 60, look: true },
      aim: { action: 'aim', at: [-150, -50], toggle: true },
      pause: { key: 'Escape', at: [-30, 30], size: 40 },
      nope: { action: 'nope', at: [0, 0] },
    },
  }, { fire: ['Mouse0', 'f'], aim: 'mouse1' })
  assert.deepEqual(bad, ['nope'])

  // 缺省 show: lock，游戏没请求锁定时不显示
  frame(1, 730, 340, 0)
  assert.equal(p.shown, false)
  assert.equal(p.key('mouse0', 0), false)
  frame(1, 730, 340, 1)
  p.wantLock = true

  frame(2, 730, 340, 0)
  assert.equal(p.shown, true)
  assert.equal(p.maskMouse, true)
  assert.equal(p.key('mouse0', 0), true, 'action 换成映射的第一个键（小写）')
  assert.equal(p.key('MOUSE0', 1), true)
  frame(2, 740, 330, 0)
  near(p.look, [1, 1], '带 look 的按钮拖动转视角')
  assert.equal(p.key('mouse0', 1), false)
  frame(2, 740, 330, 1)
  assert.equal(p.key('mouse0', 0), true, '抬起这一帧仍算按住')
  frame()
  assert.equal(p.key('mouse0', 0), false)
  assert.equal(p.key('mouse0', 2), true)

  // 同帧按下又抬起：本帧按住并有按下边沿，下一帧抬起
  frame(3, 735, 345, 1)
  assert.equal(p.key('mouse0', 1), true)
  assert.equal(p.key('mouse0', 0), true)
  frame()
  assert.equal(p.key('mouse0', 2), true)

  // 切换式：点一下按住，再点一下放开
  frame(4, 630, 340, 1)
  assert.equal(p.key('mouse1', 1), true)
  frame()
  frame()
  assert.equal(p.key('mouse1', 0), true, '手指抬起后仍按住')
  frame(5, 630, 340, 0)
  assert.equal(p.key('mouse1', 0), false)
  assert.equal(p.key('mouse1', 2), true)
  frame(5, 630, 340, 1)

  // 直接给键；判定半径放大 15%
  frame(6, 750 + 22, 30, 0)
  assert.equal(p.key('escape', 1), true)
  frame(6, 750 + 22, 30, 1)
  frame(7, 750 + 24, 30, 0)
  assert.equal(p.key('escape', 0), false, '超出 1.15 倍半径')
  frame(7, 774, 30, 1)
  frame()
})

test('touch：视角拖动；隐藏时放开按钮，没抬起的手指继续屏蔽鼠标模拟、不改用途', () => {
  const { p, frame } = pad()
  p.configure({ show: 'always', look: 0.2, buttons: { aim: { key: 'mouse1', at: [-150, -50], toggle: true } } })
  frame(1, 600, 100, 0)
  frame(1, 610, 90, 0)
  near(p.look, [2, 2], '每像素 0.2，y 取反')
  frame(1, 610, 90, 0, 2, 630, 340, 1)
  assert.equal(p.key('mouse1', 0), true)

  p.configure({ show: 'never', buttons: { aim: { key: 'mouse1', at: [-150, -50], toggle: true } } })
  frame(1, 620, 80, 0)
  assert.equal(p.shown, false)
  assert.equal(p.key('mouse1', 0), false, '隐藏时放开切换式按钮')
  assert.equal(p.key('mouse1', 2), true)
  assert.deepEqual(p.look, [0, 0], '隐藏后不再转视角')
  assert.equal(p.maskMouse, true, '手指没抬起时继续屏蔽')
  frame(1, 620, 80, 1)
  assert.equal(p.maskMouse, false)

  // stick:false 关闭摇杆；zone 与 range 可配，range 乘布局比例
  p.configure({ show: 'always', stick: false })
  frame(3, 100, 200, 0)
  assert.equal(p.stick(), null)
  frame(3, 100, 200, 1)
  p.configure({ stick: { zone: 0.2, range: 40 } })
  frame(4, 200, 200, 0)
  assert.equal(p.stick(), null, 'zone 外')
  frame(4, 200, 200, 1, 5, 100, 200, 0)
  frame(5, 120, 200, 0)
  assert.deepEqual(p.stick(), [0.5, 0])
})

/** 记录绘制调用的假界面 */
function mockUi() {
  const calls = []
  return { calls, rect: (...a) => calls.push(['rect', ...a]), border: (...a) => calls.push(['border', ...a]), text: (...a) => calls.push(['text', ...a]) }
}

test('touch：浮动摇杆画在按下处，没按时不画；推到底向前时按住 sprint', () => {
  const { p, frame } = pad()
  const bad = p.configure({ show: 'always', stick: { zone: 0.45, sprint: 'sprint' }, buttons: {} }, { sprint: ['LeftShift'] })
  assert.deepEqual(bad, [])
  let ui = mockUi()
  frame()
  p.draw(ui)
  assert.equal(ui.calls.length, 0, '没按时不画摇杆')
  frame(1, 120, 300, 0)
  ui = mockUi()
  p.draw(ui)
  const ring = ui.calls.find((c) => c[0] === 'border')
  assert.deepEqual(ring.slice(1, 5), [120 - 58, 300 - 58, 116, 116], '底座以按下处为中心，半径 58')
  frame(1, 120, 250, 0)
  assert.equal(p.key('leftshift', 0), false, '没推到底')
  frame(1, 125, 200, 0)
  assert.equal(p.key('leftshift', 1), true, '推到底向前')
  frame(1, 200, 300, 0)
  assert.equal(p.key('leftshift', 2), true, '向右推到底不算')
  frame(1, 200, 300, 1)
  frame(2, 360, 300, 0)
  assert.equal(p.stick(), null, '屏宽 45% 以外不是摇杆')
  frame(2, 360, 300, 1)
})

test('touch：方形按钮按边长判定、画成直角；hidden 按钮由 setVisible 显示，藏起时放开', () => {
  const { p, frame } = pad()
  p.configure({
    show: 'always',
    buttons: {
      pause: { key: 'escape', label: '暂停', at: [-33, 33], size: 42, shape: 'square' },
      interact: { key: 'e', label: '交互', at: [-220, -130], size: 68, hidden: true },
      aim: { key: 'mouse1', at: [-150, -64], toggle: true },
    },
  })
  frame(1, 780 - 33 + 23, 33 + 23, 0)
  assert.equal(p.key('escape', 1), true, '方形角上也按得到')
  let ui = mockUi()
  p.draw(ui)
  const box = ui.calls.find((c) => c[0] === 'rect')
  assert.equal(box[6].radius, 0)
  assert.ok(ui.calls.some((c) => c[0] === 'text' && c[1] === '暂停' && c[4].size === 12))
  assert.ok(!ui.calls.some((c) => c[0] === 'text' && c[1] === '交互'), 'hidden 不画')
  frame(1, 770, 56, 1)
  frame(2, 560, 260, 0)
  assert.equal(p.key('e', 0), false, 'hidden 按不到')
  frame(2, 560, 260, 1)

  p.setVisible('interact', true)
  frame(3, 560, 260, 0)
  assert.equal(p.key('e', 1), true)
  p.setVisible('interact', false)
  frame(3, 560, 260, 0)
  assert.equal(p.key('e', 2), true, '按着时藏起就放开')
  frame(3, 560, 260, 1)

  frame(4, 630, 326, 1)
  frame()
  assert.equal(p.key('mouse1', 0), true)
  p.setVisible('aim', false)
  frame()
  assert.equal(p.key('mouse1', 2), true, '藏起切换式按钮时放开')
  p.setVisible('aim', true)
  frame()
  assert.equal(p.key('mouse1', 0), false, '再显示时不恢复')
  p.setVisible('interact', true)
  p.configure({ show: 'always', buttons: { interact: { key: 'e', at: [-220, -130], hidden: true } } })
  frame(5, 560, 260, 0)
  assert.equal(p.key('e', 0), false, '重新配置后回到 hidden 缺省')
  frame(5, 560, 260, 1)
})

test('touch：mergeTouch 后面的覆盖前面，stick 浅合并，buttons 按名字合并、null 删除', () => {
  const { mergeTouch } = loadPot()
  assert.equal(mergeTouch([undefined, null]), undefined)
  const t = mergeTouch([
    { stick: { zone: 0.4 }, look: 0.1, buttons: { fire: { action: 'fire', at: [-50, -50] }, aim: { action: 'aim', at: [-150, -50] } } },
    null,
    { show: 'always', stick: { range: 60 }, buttons: { fire: { label: '开火', size: 80 }, aim: null, jump: { action: 'jump', at: [-50, -150] } } },
  ])
  assert.equal(t.show, 'always')
  assert.deepEqual(t.stick, { zone: 0.4, range: 60 })
  assert.equal(t.look, 0.1)
  assert.deepEqual(t.buttons, { fire: { action: 'fire', at: [-50, -50], label: '开火', size: 80 }, jump: { action: 'jump', at: [-50, -150] } })
  assert.equal(mergeTouch([{ stick: { zone: 0.4 } }, { stick: false }]).stick, false)
})

const SOURCE = `import { defineGame, defineBlock } from '@pot/core'
import base from '@pot/kit/base'
const jumps = defineBlock({ name: 'jumps', about: '数跳', state: { n: 0 }, step(me, e, w) { if (w.cmd().pressed('jump')) me.n++ } })
export default defineGame({ kits: [base], blocks: [jumps], controls: { touch: { show: 'always', buttons: { aim: null, jump: { action: 'jump', label: '跳', at: [-50, -50] } } } }, scene: () => <entity key="e" jumps /> })
`
const KITS = new Map([['base/index.ts', `import { defineKit } from '@pot/core'
export default defineKit({ name: 'base', controls: { touch: { look: 0.2, buttons: { aim: { action: 'aim', at: [-150, -50] } } } } })
`]])

async function startTouchGame() {
  const files = new Map([['manifest.json', JSON.stringify({ id: 'touch.test', plugins: ['game'] })], [GAME, SOURCE]])
  const ctx = await startGame(files, { setupHost: (host) => { host.kits = KITS } })
  assert.deepEqual(ctx.runtime.failures, [])
  let list = null
  ctx.engine.touches = () => list
  ctx.engine.cursor = () => {}
  return { ...ctx, setTouches: (l) => { list = l } }
}

test('touch：World 的 controls.touch 与套件合并，按钮按动作的第一个键', async () => {
  const { runtime, setTouches } = await startTouchGame()
  const w = runtime.root.world
  const touch = w.controls.touch
  assert.equal(touch.look, 0.2)
  assert.deepEqual(Object.keys(touch.buttons), ['jump'], '游戏写 null 删掉套件的 aim')
  // 1280×720：布局比例 720 / 390
  const s = 720 / 390
  const x = 1280 - 50 * s, y = 720 - 50 * s
  const steps = (n) => { const target = w.tick + n; for (let i = 0; i < 10000 && w.tick < target; i++) runtime.tick(1 / 240) }
  setTouches([1, x, y, 0])
  steps(2)
  assert.equal(runtime.root.input.key('space'), true, 'jump 的第一个键 space')
  setTouches([1, x, y, 1])
  steps(1)
  setTouches([])
  steps(2)
  assert.equal(w.query()[0].b.jumps.n, 1)
})

test('touch：ctx.input 合并触屏层：摇杆代替 move，显示时屏蔽 mouse0、look 来自拖动，cursor() 返回请求的状态', async () => {
  const { runtime, engine, setTouches } = await startTouchGame()
  const input = runtime.root.input
  engine.keys.add('mouse0')
  engine.axes.look = [5, 5]
  engine.axes.move = [0, 1]
  frames(runtime, 1)
  assert.equal(input.touching(), false)
  assert.equal(input.key('mouse0'), true, '非触屏时读宿主')
  assert.equal(input.cursor(true), false, '非触屏时返回宿主的锁定状态')

  setTouches([1, 100, 600, 0])
  frames(runtime, 1)
  assert.equal(input.touching(), true)
  assert.equal(input.cursor(), true, '触屏时返回游戏请求的状态')
  assert.equal(input.key('mouse0'), false, '布局显示时屏蔽手指模拟的 mouse0')
  engine.keys.add('mouse1')
  engine.keys.add('mouse2')
  assert.equal(input.key('mouse1'), false, 'Unity 多指模拟出的 mouse1 也要屏蔽（否则右侧手指误开瞄准）')
  assert.equal(input.key('Mouse2'), false)
  engine.keys.delete('mouse1')
  engine.keys.delete('mouse2')
  assert.deepEqual(input.axis('look'), { x: 0, y: 0 }, '显示时 look 只来自拖动')
  assert.deepEqual(input.axis('move'), { x: 0, y: 0 }, '摇杆手指代替键盘')
  setTouches([1, 100, 600, 0, 2, 900, 300, 0])
  frames(runtime, 1)
  setTouches([1, 100, 600, 0, 2, 910, 300, 0])
  frames(runtime, 1)
  near([input.axis('look').x, input.axis('look').y], [2, 0], '套件的 look 0.2')

  input.touchControls(null)
  setTouches([])
  frames(runtime, 1)
  assert.deepEqual(input.axis('move'), { x: 0, y: 1 })
  assert.equal(input.key('mouse0'), true, '没有布局时不屏蔽')
  input.cursor(false)
  assert.equal(input.cursor(), false)
  setTouches(null)
  frames(runtime, 1)
  assert.equal(input.touching(), false)
})
