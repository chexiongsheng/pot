const test = require('node:test')
const assert = require('node:assert/strict')
const { analyze, format } = require('../pot-dev/src/profile')

// (root) → tick（runtime/src/runtime.ts）→ emit（cordis）→ 匿名代理（cordis，自身耗时）
//                                     → frame（runtime/src/world/view.ts，自身耗时）
//        → (program)
function profile() {
  const f = (id, functionName, url, lineNumber, children = []) => ({ id, callFrame: { functionName, url, lineNumber, columnNumber: 0, scriptId: '1' }, children })
  return {
    nodes: [
      f(1, '(root)', '', -1, [2, 6]),
      f(2, 'tick', 'pot/core.cjs', 19, [3, 5]),
      f(3, 'emit', 'pot/core.cjs', 9, [4]),
      f(4, '', 'pot/core.cjs', 11),
      f(5, 'frame', 'pot/core.cjs', 29),
      f(6, '(program)', '', -1),
    ],
    startTime: 0,
    endTime: 10000,
    // 每个样本 1000µs：代理 3 次、frame 2 次、(program) 5 次
    samples: [4, 4, 4, 5, 5, 6, 6, 6, 6, 6],
    timeDeltas: [0, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000],
  }
}
const segments = [
  { line: 1, file: 'node_modules/cordis/lib/index.js' },
  { line: 15, file: 'runtime/src/runtime.ts' },
  { line: 25, file: 'runtime/src/world/view.ts' },
]

test('profile 汇总：core.cjs 行号标出源文件，库内耗时归到最近的项目调用方，focus 给出调用方', () => {
  const a = analyze(profile(), { top: 10, focus: 'view.ts', frames: 2, segments })
  assert.equal(a.totalMs, 10)
  assert.equal(a.idleMs, 4, '(program) 算 JS 外；最后一个样本没有后继间隔')
  assert.equal(a.jsMs, 6)
  const self = Object.fromEntries(a.self.map((r) => [r.fn, r.ms]))
  assert.equal(self['(anonymous) core.cjs:12 (node_modules/cordis/lib/index.js)'], 3)
  assert.equal(self['frame core.cjs:30 (runtime/src/world/view.ts)'], 2)
  const total = Object.fromEntries(a.total.map((r) => [r.fn, r.ms]))
  assert.equal(total['tick core.cjs:20 (runtime/src/runtime.ts)'], 5)
  assert.equal(total['(program)'], undefined, '特殊节点不进包含耗时表')
  assert.deepEqual(a.libCallers.map((r) => [r.fn, r.ms, r.perFrame]), [['tick core.cjs:20 (runtime/src/runtime.ts)', 3, 1.5]])
  assert.equal(a.focus.ms, 2)
  assert.deepEqual(a.focus.callers.map((r) => r.fn), ['tick core.cjs:20 (runtime/src/runtime.ts)'])
  const text = format({ analysis: a, file: 'x.cpuprofile', perf: null })
  assert.match(text, /JS 执行 6ms/)
  assert.match(text, /库内耗时/)
})
