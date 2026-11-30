/**
 * Web 加载界面（004 第 20.6 节）：web/splash.ts 的文字与进度条。
 * 进度未知时进度条加 pot-indeterminate（CSS 滑块）、不显示百分比；已知时设宽度与百分比；报错与隐藏；
 * 没有进度条的元素（自写的测试页面）只写文字。用假元素，不需要 DOM。
 */
const test = require('node:test')
const assert = require('node:assert')
const { loadWebPot } = require('./helpers')

const web = () => loadWebPot().web

function fakeEl(children = {}) {
  const classes = new Set()
  return {
    textContent: '',
    style: { display: '', width: '' },
    classes,
    classList: { add: (n) => classes.add(n), remove: (n) => classes.delete(n) },
    querySelector: (s) => children[s] ?? null,
  }
}

/** 照 index.html 的结构：.pot-bar > i、.pot-text */
function splashDom() {
  const fill = fakeEl()
  const bar = fakeEl({ i: fill })
  const text = fakeEl()
  const root = fakeEl({ '.pot-bar': bar, '.pot-text': text })
  return { root, bar, fill, text }
}

test('splashLabel：进度未知不显示百分比，已知时四舍五入并夹到 100%', () => {
  const { splashLabel } = web()
  assert.deepStrictEqual(splashLabel(-1, '启动'), { percent: null, label: '启动' })
  assert.deepStrictEqual(splashLabel(NaN, ''), { percent: null, label: '加载中' })
  assert.deepStrictEqual(splashLabel(0, '启动'), { percent: 0, label: '0%  启动' })
  assert.deepStrictEqual(splashLabel(0.426, '烘焙材质'), { percent: 43, label: '43%  烘焙材质' })
  assert.deepStrictEqual(splashLabel(1.5, '完成'), { percent: 100, label: '100%  完成' })
})

test('Splash：未知进度画滑块，已知进度设宽度，完成后隐藏', () => {
  const { root, bar, fill, text } = splashDom()
  const splash = new (web().Splash)(root)
  splash.progress(-1, '启动')
  assert.ok(bar.classes.has('pot-indeterminate'))
  assert.strictEqual(fill.style.width, '')
  assert.strictEqual(text.textContent, '启动')

  splash.progress(0.25, '加载 game')
  assert.ok(!bar.classes.has('pot-indeterminate'))
  assert.strictEqual(fill.style.width, '25%')
  assert.strictEqual(text.textContent, '25%  加载 game')

  splash.progress(-1, '预热')
  assert.ok(bar.classes.has('pot-indeterminate'), '回到未知时恢复滑块')
  assert.strictEqual(fill.style.width, '')

  splash.hide()
  assert.strictEqual(root.style.display, 'none')
})

test('Splash：报错换成错误文字，之后的进度与隐藏不再覆盖它', () => {
  const { root } = splashDom()
  const splash = new (web().Splash)(root)
  splash.hide()
  splash.error('启动失败：boom')
  assert.strictEqual(root.style.display, '')
  assert.ok(root.classes.has('pot-error'))
  assert.strictEqual(root.textContent, '启动失败：boom')
  splash.progress(0.5, '加载')
  splash.hide()
  assert.strictEqual(root.textContent, '启动失败：boom')
  assert.strictEqual(root.style.display, '')
})

test('Splash：没有进度条的元素只写文字；没有元素时报错打到控制台', () => {
  const root = fakeEl()
  const splash = new (web().Splash)(root)
  splash.progress(-1, '启动')
  assert.strictEqual(root.textContent, '启动')
  splash.progress(0.5, '加载')
  assert.strictEqual(root.textContent, '50%  加载')

  const errors = []
  const original = console.error
  console.error = (s) => errors.push(s)
  try {
    const none = new (web().Splash)(null)
    none.progress(0.5, '加载')
    none.hide()
    none.error('坏了')
  } finally {
    console.error = original
  }
  assert.deepStrictEqual(errors, ['坏了'])
})
