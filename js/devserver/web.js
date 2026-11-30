/**
 * pot web（004 第 20.6、20.7 节）：把游戏构建成可直接静态托管的网页。
 *   index.html   全屏画布与加载提示，依次加载 pot-web.js、game.js，再调 pot.web.boot()
 *   pot-web.js   dist/web.js 的副本（运行时核心 + Web 宿主，globalThis.pot）
 *   game.js      globalThis.__potFiles = { 路径: 文本 } 与屏蔽层包裹的 globalThis.__potBundle
 * 浏览器里只跑发布包：先 buildRelease 到临时目录，再把产物转成上面三个文件。
 */
const fs = require('fs')
const path = require('path')
const { buildRelease, walk } = require('./builder')

const WEB_DIST = path.resolve(__dirname, '../dist/web.js')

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

function indexHtml(title) {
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
<script src="pot-web.js"></script>
<script src="game.js"></script>
<script>pot.web.boot()</script>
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
  if (!fs.existsSync(WEB_DIST)) throw new Error(`找不到 ${WEB_DIST}：先在 js 目录执行 npm run build`)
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
    const { shieldModuleSource } = require('./headless').loadPot()
    const manifest = JSON.parse(files['manifest.json'])
    const game =
      `/* ${manifest.id ?? 'game'} ${manifest.version ?? ''}：pot web 生成，请勿手改 */\n` +
      `globalThis.__potFiles = ${JSON.stringify(files)};\n` +
      `globalThis.__potBundle = ${shieldModuleSource(bundle)};\n`

    fs.rmSync(outDir, { recursive: true, force: true })
    fs.mkdirSync(outDir, { recursive: true })
    fs.copyFileSync(WEB_DIST, path.join(outDir, 'pot-web.js'))
    fs.writeFileSync(path.join(outDir, 'game.js'), game)
    fs.writeFileSync(path.join(outDir, 'index.html'), indexHtml(manifest.name ?? manifest.id ?? 'pot'))
    const bytes = ['index.html', 'pot-web.js', 'game.js'].reduce((n, f) => n + fs.statSync(path.join(outDir, f)).size, 0)
    return {
      outDir,
      files: Object.keys(files).length,
      bytes,
      units: release.units,
      kits: release.kits,
      ...(skipped.length ? { skipped, warning: `跳过 ${skipped.length} 个二进制文件：Web 宿主暂只打包文本文件` } : {}),
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

module.exports = { buildWeb, indexHtml }
