/**
 * pot web（004 第 20.6、20.7 节）：把游戏构建成可直接静态托管的网页。
 *   index.html   全屏画布与加载界面，按字节显示下载进度地加载 pot-web.js、game.js，再调 pot.web.boot()
 *   pot-web.js   web.js 的副本（运行时核心 + Web 宿主，globalThis.pot）
 *   game.js      globalThis.__potFiles = { 路径: 文本 } 与屏蔽层包裹的 globalThis.__potBundle
 * 浏览器里只跑发布包：先 buildRelease 到临时目录，再把产物转成上面三个文件。
 */
const fs = require('fs')
const path = require('path')
const { buildRelease, walk } = require('./builder')
const { resolveWebDist } = require('./paths')
const { compileWebShaders } = require('./wgsl-cook')

/** 按 UTF-8 解码；不是合法文本（含 NUL 或解码失败）时返回 null */
function asText(buf) {
  if (buf.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
}

/**
 * 页面里的下载脚本（004 第 20.6 节），原样内联进 index.html，在浏览器里执行（这里不调用）。
 * 按 #pot-files 的 [[文件名, 字节数], ...] 顺序 fetch，进度 = 已读字节 ÷ 总字节（流读出的是解压后的字节，与压缩无关）；
 * 读完包成 Blob（末尾加 sourceURL，报错里仍是原文件名）用 <script> 加载，不用 eval；全部加载后调 pot.web.boot()。
 * file: 协议、没有 fetch 或流、读取或 Blob 脚本失败时退回 <script src>，进度条改为来回滑块。
 * 只用 ES5 语法与浏览器全局，不能引用本文件里的其他东西。
 */
function webLoader() {
  var root = document.getElementById('pot-loading')
  var bar = root && root.querySelector('.pot-bar')
  var fill = bar && bar.querySelector('i')
  var text = root && root.querySelector('.pot-text')
  var files = JSON.parse(document.getElementById('pot-files').textContent)
  var total = 0
  var loaded = 0
  for (var k = 0; k < files.length; k++) total += files[k][1]
  function slide() {
    if (!fill) return
    bar.classList.add('pot-indeterminate')
    fill.style.width = ''
  }
  function show() {
    if (!fill || !text) return
    var p = Math.min(1, loaded / total)
    bar.classList.remove('pot-indeterminate')
    fill.style.width = p * 100 + '%'
    text.textContent = Math.round(p * 100) + '%  下载'
  }
  function script(src, onload, onerror) {
    var s = document.createElement('script')
    s.src = src
    s.onload = onload
    s.onerror = onerror
    document.body.appendChild(s)
  }
  function fail(name) {
    if (!root) return console.error('下载失败：' + name)
    root.className = 'pot-error'
    root.textContent = '下载失败：' + name
  }
  function load(i) {
    if (i === files.length) return pot.web.boot()
    var name = files[i][0]
    var next = function () {
      load(i + 1)
    }
    var plain = function () {
      slide()
      script(name, next, function () {
        fail(name)
      })
    }
    if (location.protocol === 'file:' || typeof fetch !== 'function' || typeof ReadableStream !== 'function' || !(total > 0)) return plain()
    var start = loaded
    var retry = function () {
      loaded = start
      plain()
    }
    fetch(name)
      .then(function (r) {
        if (!r.ok || !r.body) throw new Error('HTTP ' + r.status)
        var reader = r.body.getReader()
        var parts = []
        var read = function () {
          return reader.read().then(function (c) {
            if (c.done) return
            parts.push(c.value)
            loaded += c.value.length
            show()
            return read()
          })
        }
        return read().then(function () {
          parts.push('\n//# sourceURL=' + new URL(name, location.href).href + '\n')
          var url = URL.createObjectURL(new Blob(parts, { type: 'text/javascript' }))
          script(
            url,
            function () {
              URL.revokeObjectURL(url)
              next()
            },
            function () {
              URL.revokeObjectURL(url)
              retry()
            },
          )
        })
      })
      .catch(retry)
  }
  load(0)
}

/** 页面；files 为按加载顺序的 [[文件名, 字节数], ...] */
function indexHtml(title, files = [['pot-web.js', 0], ['game.js', 0]]) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=no">
<title>${escapeHtml(title)}</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #1a1a1f; overscroll-behavior: none;
    -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent; }
  #pot { position: fixed; inset: 0; touch-action: none; }
  #pot-loading { position: fixed; inset: 0; z-index: 10; display: flex; flex-direction: column; align-items: center; justify-content: center;
    background: #0e0f12; color: #b3bdc7; font: 13px "Microsoft YaHei", "PingFang SC", sans-serif; pointer-events: none; }
  #pot-loading .pot-title { color: #ebeff5; font-size: 26px; font-weight: bold; margin-bottom: 28px; text-align: center; }
  #pot-loading .pot-bar { position: relative; width: min(520px, calc(100% - 64px)); height: 6px; background: rgba(255, 255, 255, 0.12); overflow: hidden; }
  #pot-loading .pot-bar > i { position: absolute; left: 0; top: 0; bottom: 0; width: 0; background: rgba(89, 191, 255, 0.95); }
  #pot-loading .pot-bar.pot-indeterminate > i { width: 22%; animation: pot-slide 1.25s ease-in-out infinite alternate; }
  @keyframes pot-slide { from { transform: translateX(0); } to { transform: translateX(354.55%); } }
  #pot-loading .pot-text { margin-top: 12px; white-space: pre-wrap; text-align: center; }
  #pot-loading.pot-error { display: block; padding: 16px; background: rgba(14, 15, 18, 0.88); color: #ff8080;
    font: 13px Consolas, monospace; white-space: pre-wrap; overflow: auto; pointer-events: auto; -webkit-user-select: text; user-select: text; }
</style>
</head>
<body>
<div id="pot"></div>
<div id="pot-loading"><div class="pot-title">${escapeHtml(title)}</div><div class="pot-bar pot-indeterminate"><i></i></div><div class="pot-text">加载中…</div></div>
<script id="pot-files" type="application/json">${JSON.stringify(files).replace(/</g, '\\u003c')}</script>
<script>(${webLoader.toString()})()</script>
</body>
</html>
`
}

/**
 * 构建网页。outDir 缺省 <游戏目录>/.pot/web（先清空）。
 * 返回 { outDir, files, bytes, units, kits, skipped }；skipped 为跳过的二进制文件（web-2 起支持贴图与音频）。
 */
async function buildWeb(gameDir, outDir) {
  gameDir = path.resolve(gameDir)
  outDir = path.resolve(outDir ?? path.join(gameDir, '.pot/web'))
  const webDist = resolveWebDist()
  if (!fs.existsSync(webDist)) throw new Error(`找不到 ${webDist}：仓库内请先在 js 目录执行 npm run build`)
  const stage = path.join(gameDir, '.pot/web-stage')
  try {
    const release = await buildRelease(gameDir, stage)
    const files = {}
    const skipped = []
    for (const rel of walk(stage).sort()) {
      if (rel === 'bundle.cjs') continue
      const text = asText(fs.readFileSync(path.join(stage, rel)))
      if (text === null) skipped.push(rel)
      else files[rel] = text
    }
    const bundle = fs.readFileSync(path.join(stage, 'bundle.cjs'), 'utf8')
    const cooked = await compileWebShaders(gameDir, files, bundle)
    const { shieldModuleSource } = require('./headless').loadPot()
    const manifest = JSON.parse(files['manifest.json'])
    const game =
      `/* ${manifest.id ?? 'game'} ${manifest.version ?? ''}：pot web 生成，请勿手改 */\n` +
      `globalThis.__potFiles = ${JSON.stringify(files)};\n` +
      `globalThis.__potShaders = ${JSON.stringify(cooked.shaders)};\n` +
      `globalThis.__potBundle = ${shieldModuleSource(bundle)};\n`

    fs.rmSync(outDir, { recursive: true, force: true })
    fs.mkdirSync(outDir, { recursive: true })
    fs.copyFileSync(webDist, path.join(outDir, 'pot-web.js'))
    fs.writeFileSync(path.join(outDir, 'game.js'), game)
    const scripts = ['pot-web.js', 'game.js'].map((f) => [f, fs.statSync(path.join(outDir, f)).size])
    fs.writeFileSync(path.join(outDir, 'index.html'), indexHtml(manifest.name ?? manifest.id ?? 'pot', scripts))
    const bytes = ['index.html', 'pot-web.js', 'game.js'].reduce((n, f) => n + fs.statSync(path.join(outDir, f)).size, 0)
    return {
      outDir,
      files: Object.keys(files).length,
      shaders: Object.keys(cooked.shaders).length,
      bytes,
      units: release.units,
      kits: release.kits,
      ...(skipped.length ? { skipped, warning: `跳过 ${skipped.length} 个二进制文件：Web 宿主暂只打包文本文件` } : {}),
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

module.exports = { buildWeb, indexHtml, webLoader }
