/**
 * Web 宿主的离屏与输出（004 第 20.3 节 web-3）：调色、bloom 等已由运行时用 gfx 后处理链实现（见 effects-post.test.js），
 * web/post.ts 只剩离屏、解析、深度拷贝与转 sRGB。GPU 部分在浏览器里验证。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadWebPot } = require('./helpers')

const web = () => loadWebPot().web

test('渲染缩放：取整且至少 1 像素', () => {
  const w = web()
  const q = w.defaultQuality()
  assert.deepEqual(w.scaledSize(1000, 500, q), [1000, 500])
  assert.deepEqual(w.scaledSize(1000, 501, { ...q, renderScale: 0.5 }), [500, 251])
  assert.deepEqual(w.scaledSize(1, 1, { ...q, renderScale: 0.25 }), [1, 1])
})

test('Web 宿主不再做调色：后处理 CPU 函数已移除', () => {
  const w = web()
  for (const k of ['gradeColor', 'bakeLut', 'bloomParams', 'gradeParams', 'neutralTonemap', 'acesTonemap']) assert.equal(w[k], undefined, k)
})
