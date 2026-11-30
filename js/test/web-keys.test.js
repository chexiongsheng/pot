/**
 * Web 宿主输入（004 第 20.4、20.10 节）：键名映射、move 轴合成、边沿只在一帧内为真
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadWebPot } = require('./helpers')

const web = () => loadWebPot().web

test('web-keys：DOM code 到 Unity 键名', () => {
  const { keyNameOf, mouseButtonName, normalizeKeyName } = web()
  const cases = {
    KeyW: 'w', KeyZ: 'z', Digit1: 'alpha1', Digit0: 'alpha0', Numpad3: 'keypad3', F1: 'f1', F12: 'f12',
    Space: 'space', Escape: 'escape', Enter: 'return', Tab: 'tab', Backspace: 'backspace',
    ShiftLeft: 'leftshift', ShiftRight: 'rightshift', ControlLeft: 'leftcontrol', AltRight: 'rightalt',
    ArrowUp: 'uparrow', ArrowDown: 'downarrow', ArrowLeft: 'leftarrow', ArrowRight: 'rightarrow',
    Minus: 'minus', Equal: 'equals', BracketLeft: 'leftbracket', Backquote: 'backquote', NumpadEnter: 'keypadenter',
    IntlRo: '',
  }
  for (const [code, name] of Object.entries(cases)) assert.equal(keyNameOf(code), name, code)
  assert.equal(mouseButtonName(0), 'mouse0')
  assert.equal(mouseButtonName(2), 'mouse1', '右键是 Unity 的 mouse1')
  assert.equal(mouseButtonName(1), 'mouse2', '中键是 Unity 的 mouse2')
  assert.equal(normalizeKeyName('Space'), 'space')
  assert.equal(normalizeKeyName('1'), 'alpha1')
  assert.equal(normalizeKeyName('LeftCommand'), 'leftmeta')
})

test('web-keys：move 轴与 look 轴', () => {
  const { WebInput } = web()
  const input = new WebInput()
  assert.deepEqual(input.axis('move'), [0, 0])
  input.keyEvent('KeyW', true)
  input.keyEvent('KeyD', true)
  assert.deepEqual(input.axis('move'), [1, 1], '不归一化')
  input.keyEvent('ArrowLeft', true)
  assert.deepEqual(input.axis('move'), [0, 1], '左右同时按为 0')
  input.keyEvent('KeyA', true)
  assert.deepEqual(input.axis('move'), [0, 1], 'A 与左方向键同时按仍只减 1')
  input.moveEvent(100, 50, 10, -20)
  input.moveEvent(110, 40, 10, 0)
  assert.deepEqual(input.axis('look'), [2, 2], 'y 向上为正，× 0.1')
  assert.deepEqual([input.mouseX, input.mouseY], [110, 40])
  input.endFrame()
  assert.deepEqual(input.axis('look'), [0, 0])
  assert.deepEqual(input.axis('nope'), [0, 0])
})

test('web-keys：按下、抬起边沿只在一帧内为真；失焦放开所有键', () => {
  const { WebInput } = web()
  const input = new WebInput()
  input.keyEvent('Space', true)
  assert.equal(input.key('space', 1), true)
  assert.equal(input.key('Space', 0), true)
  input.keyEvent('Space', true) // 自动重复
  input.endFrame()
  assert.equal(input.key('space', 1), false)
  assert.equal(input.key('space', 0), true)
  input.keyEvent('Space', true)
  assert.equal(input.key('space', 1), false, '按住时的重复事件不产生新边沿')
  input.keyEvent('Space', false)
  assert.equal(input.key('space', 2), true)
  assert.equal(input.key('space', 0), false)
  input.endFrame()
  assert.equal(input.key('space', 2), false)

  input.keyEvent('Digit2', true)
  assert.equal(input.key('2', 1), true)
  assert.equal(input.key('alpha2', 0), true)
  input.buttonEvent(0, true)
  assert.equal(input.key('mouse0', 0), true)
  input.endFrame()
  input.blur()
  assert.equal(input.key('alpha2', 0), false)
  assert.equal(input.key('mouse0', 2), true)
})

test('web-keys：同一帧按下又抬起时，本帧算按住，抬起推迟到下一帧', () => {
  const { WebInput } = web()
  const input = new WebInput()
  // 触屏轻点时浏览器补发的 mousedown、mouseup 一起到达
  input.buttonEvent(0, true)
  input.buttonEvent(0, false)
  assert.equal(input.key('mouse0', 1), true, '本帧按下')
  assert.equal(input.key('mouse0', 0), true, '本帧仍按住')
  assert.equal(input.key('mouse0', 2), false, '本帧不报抬起')
  input.endFrame()
  assert.equal(input.key('mouse0', 0), false)
  assert.equal(input.key('mouse0', 1), false)
  assert.equal(input.key('mouse0', 2), true, '下一帧报抬起')
  input.endFrame()
  assert.equal(input.key('mouse0', 2), false)
  // 按下、抬起、再按下都在同一帧：保持按住，不推迟抬起
  input.keyEvent('Space', true)
  input.keyEvent('Space', false)
  input.keyEvent('Space', true)
  input.endFrame()
  assert.equal(input.key('space', 0), true)
  assert.equal(input.key('space', 2), false)
})

test('web-keys：触屏第一根手指模拟 mouse0，touches() 给出全部触点', () => {
  const { WebInput } = web()
  const input = new WebInput()
  assert.equal(input.touches(), null, '没碰过触屏时为 null')
  // 轻点：鼠标先移到触点，同帧抬起也能被界面看到；抬起的手指本帧带 ended=1 再出现一次
  input.touchStart(1, 300, 100)
  input.touchEnd(1)
  assert.deepEqual([input.mouseX, input.mouseY], [300, 100])
  assert.equal(input.key('mouse0', 1), true)
  assert.equal(input.key('mouse0', 0), true)
  assert.deepEqual(input.touches(), [1, 300, 100, 1])
  input.endFrame()
  assert.equal(input.key('mouse0', 2), true)
  assert.deepEqual(input.touches(), [], '抬起的手指下一帧不再出现')
  input.endFrame()

  // 拖动：第一根手指同时模拟鼠标，计入 look；move 轴只读键盘
  input.keyEvent('KeyW', true)
  input.touchStart(2, 100, 200)
  input.touchMove(2, 140, 200)
  input.touchMove(2, 100, 40)
  assert.deepEqual(input.axis('look'), [0, 16], '(40, 0) 与 (-40, -160) 两次位移 × 0.1，y 取反')
  assert.deepEqual(input.axis('move'), [0, 1], '摇杆在运行时 touch.ts，宿主的 move 只读键盘')
  input.endFrame()

  // 第二根手指：鼠标仍跟第一根
  input.touchStart(3, 350, 50)
  assert.equal(input.key('mouse0', 1), false)
  assert.deepEqual([input.mouseX, input.mouseY], [100, 40])
  assert.deepEqual(input.touches(), [2, 100, 40, 0, 3, 350, 50, 0])
  input.touchEnd(2)
  assert.equal(input.key('mouse0', 2), true)
  input.endFrame()
  input.touchStart(4, 380, 60)
  assert.equal(input.key('mouse0', 1), true, '模拟鼠标的手指抬起后，下一根按下的手指接替')
  input.blur()
  assert.equal(input.key('mouse0', 0), false)
  assert.deepEqual(input.touches(), [3, 350, 50, 1, 4, 380, 60, 1], '失焦时所有手指标为抬起')
  input.touchMode = false
  assert.equal(input.touches(), null, '回到鼠标后为 null')
})

test('web-keys：滚轮格数与键入文字', () => {
  const { WebInput } = web()
  const input = new WebInput()
  input.wheelEvent(-100, 0)
  assert.equal(input.wheel(), 1, '向上一格')
  input.wheelEvent(3, 1)
  assert.equal(input.wheel(), 0)
  input.textEvent('a')
  input.textEvent('\b')
  assert.equal(input.textInput(), 'a\b')
  assert.equal(input.textInput(), 'a\b', '同一帧多次读取相同')
  input.endFrame()
  assert.equal(input.wheel(), 0)
  assert.equal(input.textInput(), '')
})
