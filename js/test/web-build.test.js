/**
 * pot web 构建（004 第 20.6、20.7 节）：产出 index.html、pot-web.js、game.js；
 * game.js 在独立 vm 上下文里执行后 __potFiles、__potBundle 可用，屏蔽名单里的名字在游戏代码里为 undefined，
 * 可移植清单里的全局对象照常可用。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const vm = require('vm')
const { loadPot } = require('./helpers')

const pot = loadPot()

function makeGame(root) {
  const dir = path.join(root, 'game')
  fs.mkdirSync(path.join(dir, 'src/plugins'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id: 'pot.web-probe', name: '探针 <&>', plugins: ['probe'] }))
  fs.writeFileSync(path.join(dir, 'data/info.json'), JSON.stringify({ hello: '世界' }))
  fs.writeFileSync(path.join(dir, 'data/blob.bin'), Buffer.from([0, 1, 2, 255]))
  const blocked = pot.BLOCKED_GLOBALS.map((n) => `${JSON.stringify(n)}: typeof ${n}`).join(',\n  ')
  fs.writeFileSync(path.join(dir, 'src/plugins/probe.ts'), `export const name = 'probe'
export function apply() {}
export const blocked: Record<string, string> = {
  ${blocked}
}
export const portable = { setTimeout: typeof setTimeout, console: typeof console, globalThis: typeof globalThis }
`)
  return dir
}

test('pot web：产出三个文件，game.js 带文件表与屏蔽层包裹的 bundle', async () => {
  const { buildWeb } = require('../pot-dev/src/web')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-web-build-'))
  try {
    const dir = makeGame(root)
    const out = path.join(root, 'site')
    const result = await buildWeb(dir, out)
    assert.deepStrictEqual(fs.readdirSync(out).sort(), ['game.js', 'index.html', 'pot-web.js'])
    assert.ok(!fs.existsSync(path.join(dir, '.pot/web-stage')), '临时目录已删除')
    assert.deepStrictEqual(result.skipped, ['data/blob.bin'])

    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8')
    assert.ok(html.includes('<title>探针 &lt;&amp;&gt;</title>'))
    const order = ['pot-web.js', 'game.js', 'pot.web.boot()'].map((s) => html.indexOf(s))
    assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), '依次加载 pot-web.js、game.js 再 boot')
    assert.ok(html.includes('id="pot"') && html.includes('id="pot-loading"'))
    assert.ok(html.includes('<div class="pot-title">探针 &lt;&amp;&gt;</div>'), '加载界面显示游戏名')
    assert.ok(html.includes('<div class="pot-bar pot-indeterminate"><i></i></div>') && html.includes('class="pot-text"'), '进度条与文字')
    const table = JSON.parse(/<script id="pot-files" type="application\/json">(.*?)<\/script>/.exec(html)[1])
    assert.deepStrictEqual(table, ['pot-web.js', 'game.js'].map((f) => [f, fs.statSync(path.join(out, f)).size]), '文件表带两个脚本的字节数')
    assert.ok(!html.includes('<script src='), '不再用同步 script 标签')

    // 独立上下文：放上浏览器与 Node 的专有全局，检查游戏代码里看不到它们
    const sandbox = { console, setTimeout, clearTimeout }
    for (const n of pot.BLOCKED_GLOBALS) sandbox[n] = { leaked: n }
    const context = vm.createContext(sandbox)
    vm.runInContext(fs.readFileSync(path.join(out, 'game.js'), 'utf8'), context, { filename: 'game.js' })
    const files = context.__potFiles
    assert.deepStrictEqual(Object.keys(files).sort(), ['data/info.json', 'manifest.json'])
    assert.deepStrictEqual(JSON.parse(files['data/info.json']), { hello: '世界' })
    assert.strictEqual(typeof context.__potBundle, 'function')

    const module = { exports: {} }
    const require = (name) => {
      throw new Error(`未预期的 require：${name}`)
    }
    context.__potBundle(module.exports, require, module, 'bundle.cjs')
    const probe = module.exports.units.probe
    const blocked = JSON.parse(JSON.stringify(probe.blocked))
    for (const n of pot.BLOCKED_GLOBALS) assert.strictEqual(blocked[n], 'undefined', `${n} 应被屏蔽`)
    assert.deepStrictEqual(JSON.parse(JSON.stringify(probe.portable)), { setTimeout: 'function', console: 'object', globalThis: 'object' })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 在 vm 里跑 index.html 的下载脚本：假的 DOM（加载界面、script 标签插入后异步执行）与假的 fetch（分块返回）。
 * sources 为 { 文件名: 脚本文本 }；fetchable(name) 为假时 fetch 返回 404。返回执行记录与进度文字。
 */
async function runLoader({ protocol = 'http:', fetchable = () => true } = {}) {
  const { webLoader } = require('../pot-dev/src/web')
  const { resolveObjectURL } = require('buffer')
  const sources = {
    'pot-web.js': 'order.push("web"); globalThis.pot = { web: { boot() { order.push("boot") } } }\n',
    'game.js': 'order.push("game") // 中文注释占多个字节\n',
  }
  const table = Object.keys(sources).map((f) => [f, Buffer.byteLength(sources[f])])
  const el = () => {
    const classes = new Set()
    return { textContent: '', className: '', style: { width: '' }, classes, classList: { add: (n) => classes.add(n), remove: (n) => classes.delete(n) } }
  }
  const fill = el(), text = el(), title = el()
  const bar = Object.assign(el(), { querySelector: (s) => (s === 'i' ? fill : null) })
  bar.classes.add('pot-indeterminate')
  const root = Object.assign(el(), { querySelector: (s) => ({ '.pot-bar': bar, '.pot-text': text, '.pot-title': title })[s] ?? null })
  const files = { textContent: JSON.stringify(table) }
  const log = { order: [], tags: [], texts: [], widths: [], sourceURLs: [], revoked: 0 }
  let finish
  const done = new Promise((resolve) => (finish = resolve))
  const context = vm.createContext({
    order: log.order,
    console,
    JSON,
    Math,
    location: { protocol, href: `${protocol}//example.test/game/` },
    URL: Object.assign(function (rel, base) { return new URL(rel, base) }, {
      createObjectURL: (blob) => URL.createObjectURL(blob),
      revokeObjectURL: (url) => { log.revoked++; URL.revokeObjectURL(url) },
    }),
    Blob,
    ReadableStream,
    fetch: async (name) => {
      if (!fetchable(name)) return new Response('missing', { status: 404 })
      const bytes = Buffer.from(sources[name])
      // 分三块，检查进度逐块增加
      const cut = [0, Math.floor(bytes.length / 3), Math.floor((bytes.length * 2) / 3), bytes.length]
      let i = 0
      const body = new ReadableStream({
        pull(c) {
          if (i < 3) c.enqueue(new Uint8Array(bytes.subarray(cut[i], cut[++i])))
          else c.close()
        },
      })
      return new Response(body)
    },
    document: {
      getElementById: (id) => ({ 'pot-loading': root, 'pot-files': files })[id] ?? null,
      createElement: () => ({}),
      body: {
        appendChild(s) {
          log.tags.push(s.src.startsWith('blob:') ? 'blob' : s.src)
          setImmediate(async () => {
            let source = sources[s.src]
            if (s.src.startsWith('blob:')) {
              source = await resolveObjectURL(s.src).text()
              log.sourceURLs.push(/\/\/# sourceURL=(\S+)/.exec(source)?.[1])
            }
            if (source === undefined) return s.onerror()
            vm.runInContext(source, context)
            s.onload()
            if (log.order.includes('boot')) finish()
          })
        },
      },
    },
  })
  // 记下每次进度变化
  let last = ''
  const timer = setInterval(() => {
    if (text.textContent !== last) {
      last = text.textContent
      log.texts.push(last)
      log.widths.push(fill.style.width)
    }
  }, 0)
  vm.runInContext(`(${webLoader.toString()})()`, context)
  await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error('超时：' + JSON.stringify(log))), 3000))]).finally(() => clearInterval(timer))
  log.bar = bar
  log.text = text.textContent
  log.width = fill.style.width
  return log
}

test('下载脚本：fetch 按字节报进度，Blob 脚本带 sourceURL，依次执行后 boot', async () => {
  const log = await runLoader()
  assert.deepStrictEqual(log.order, ['web', 'game', 'boot'])
  assert.deepStrictEqual(log.tags, ['blob', 'blob'])
  assert.deepStrictEqual(log.sourceURLs, ['http://example.test/game/pot-web.js', 'http://example.test/game/game.js'])
  assert.strictEqual(log.revoked, 2)
  assert.strictEqual(log.text, '100%  下载')
  assert.strictEqual(log.width, '100%')
  assert.ok(!log.bar.classes.has('pot-indeterminate'), '已知进度不画滑块')
})

test('下载脚本：file: 协议直接用 script 标签，进度条为滑块', async () => {
  const log = await runLoader({ protocol: 'file:' })
  assert.deepStrictEqual(log.order, ['web', 'game', 'boot'])
  assert.deepStrictEqual(log.tags, ['pot-web.js', 'game.js'])
  assert.ok(log.bar.classes.has('pot-indeterminate'))
})

test('下载脚本：某个文件 fetch 失败时退回 script 标签，其余照常', async () => {
  const log = await runLoader({ fetchable: (name) => name !== 'game.js' })
  assert.deepStrictEqual(log.order, ['web', 'game', 'boot'])
  assert.deepStrictEqual(log.tags, ['blob', 'game.js'])
  assert.ok(log.bar.classes.has('pot-indeterminate'), '退回后改为滑块')
})
