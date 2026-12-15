#!/usr/bin/env node
/**
 * 把 games/ 下所有游戏打成网页，汇总成一个可直接部署到 GitHub Pages 的静态站点：
 *   <out>/index.html          游戏列表首页（每个游戏两个入口）
 *   <out>/<游戏目录名>/        Web 原生宿主版本（pot web，004 第 20 节；入口 index.html）
 *   <out>/<游戏目录名>_unity/  Unity WebGL 版本（入口 index.html）
 *   <out>/_shared/            跨游戏共享的文件（Unity 引擎、Web 运行时），按内容哈希命名
 *   <out>/_icons/             各游戏图标
 *
 * 用法：node tools/build-pages.js [--out site] [--unity Unity.exe] [--games hello,saltline] [--skip-unity]
 *
 * 先逐个构建 Web 原生版本（不需要 Unity，很快），再依次构建 Unity WebGL（同一个 player 工程不能并行出包）。
 * --skip-unity 只出 Web 原生版本，本地无 Unity 时预览站点用。
 * 单个游戏失败不中断，失败项在首页标注；两种版本全部失败时退出码为 1。
 * 在 GitHub Actions 中会输出 ::error:: 注解和 Step Summary。
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { releaseGame } = require('../js/devserver/release')
const { buildWeb } = require('../js/pot-dev/src/web')

const REPO = path.resolve(__dirname, '..')
const UNITY_SUFFIX = '_unity'

function parseArgs(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(argv[i])
    if (!m) continue
    flags[m[1]] = m[2] ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true')
  }
  return flags
}

function listGames(filter) {
  const root = path.join(REPO, 'games')
  const wanted = filter ? new Set(filter.split(',').map((s) => s.trim()).filter(Boolean)) : null
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'manifest.json')))
    .map((d) => d.name)
    .filter((name) => !wanted || wanted.has(name))
    .sort()
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const hashOf = (data) => crypto.createHash('sha256').update(data).digest('hex').slice(0, 16)

/**
 * 各游戏的 WebGL 产物里，引擎部分（wasm、framework、loader）只取决于 Unity 版本与 player 工程，所有游戏逐字节相同，
 * 只有 .data 是游戏自己的。把它们按内容哈希移到 <out>/_shared/，各游戏 index.html 改为引用共享文件：
 * 玩过一个游戏后再开另一个，约 9 MB 的引擎直接走浏览器缓存，只需下载游戏自己的 data。
 * 返回 { files, savedBytes }。只改 Unity 模板生成的 index.html 中的 loaderUrl / frameworkUrl / codeUrl。
 */
function shareEngine(out, dirs) {
  const shared = path.join(out, '_shared')
  const KINDS = [
    { key: 'loaderUrl', re: /\.loader\.js$/ },
    { key: 'frameworkUrl', re: /\.framework\.js(\.unityweb|\.gz|\.br)?$/ },
    { key: 'codeUrl', re: /\.wasm(\.unityweb|\.gz|\.br)?$/ },
  ]
  const seen = new Map()
  let savedBytes = 0
  for (const dir of dirs) {
    const gameOut = path.join(out, dir)
    const indexPath = path.join(gameOut, 'index.html')
    const buildDir = path.join(gameOut, 'Build')
    if (!fs.existsSync(indexPath) || !fs.existsSync(buildDir)) continue
    let html = fs.readFileSync(indexPath, 'utf8')
    for (const file of fs.readdirSync(buildDir)) {
      const kind = KINDS.find((k) => k.re.test(file))
      if (!kind) continue
      const src = path.join(buildDir, file)
      const data = fs.readFileSync(src)
      const suffix = file.slice(file.indexOf('.'))
      const name = `${hashOf(data)}${suffix}`
      // 模板里写的是 buildUrl + "/<file>"（loaderUrl 同理），整段替换为相对游戏目录的共享路径
      const pattern = new RegExp(`(${kind.key}\\s*[:=]\\s*)buildUrl\\s*\\+\\s*"/${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`)
      if (!pattern.test(html)) continue
      html = html.replace(pattern, `$1"../_shared/${name}"`)
      fs.mkdirSync(shared, { recursive: true })
      if (seen.has(name)) savedBytes += data.length
      else fs.copyFileSync(src, path.join(shared, name))
      seen.set(name, (seen.get(name) ?? 0) + 1)
      fs.rmSync(src)
    }
    fs.writeFileSync(indexPath, html)
  }
  return { files: seen, savedBytes }
}

/**
 * Web 原生版本的 pot-web.js（运行时核心 + Web 宿主，约 0.9 MB）与游戏无关，各游戏逐字节相同。
 * 同样按内容哈希移到 <out>/_shared/pot-web.<hash>.js，改写 index.html 文件表（#pot-files）里的 pot-web.js。
 * 哈希进文件名，运行时更新后浏览器不会拿到旧缓存。返回 { files, savedBytes }。
 */
function shareWebRuntime(out, dirs) {
  const shared = path.join(out, '_shared')
  const seen = new Map()
  let savedBytes = 0
  for (const dir of dirs) {
    const indexPath = path.join(out, dir, 'index.html')
    const src = path.join(out, dir, 'pot-web.js')
    if (!fs.existsSync(indexPath) || !fs.existsSync(src)) continue
    const html = fs.readFileSync(indexPath, 'utf8')
    // index.html 的 #pot-files 文件表里是 ["pot-web.js",字节数]，内容不变，字节数照旧
    const entry = '["pot-web.js",'
    if (!html.includes(entry)) continue
    const data = fs.readFileSync(src)
    const name = `pot-web.${hashOf(data)}.js`
    fs.mkdirSync(shared, { recursive: true })
    if (seen.has(name)) savedBytes += data.length
    else fs.copyFileSync(src, path.join(shared, name))
    seen.set(name, (seen.get(name) ?? 0) + 1)
    fs.rmSync(src)
    fs.writeFileSync(indexPath, html.replace(entry, `["../_shared/${name}",`))
  }
  return { files: seen, savedBytes }
}

function renderIndex(entries, unityBuilt) {
  const link = (e, kind, label) => {
    const r = e[kind]
    if (!r) return ''
    const href = kind === 'web' ? `${e.dir}/` : `${e.dir}${UNITY_SUFFIX}/`
    return r.ok ? `<a class="btn ${kind}" href="${escapeHtml(href)}">${label}</a>` : `<span class="btn failed" title="本次构建失败">${label}（构建失败）</span>`
  }
  const cards = entries
    .map((e) => {
      const icon = e.icon ? `<img src="_icons/${escapeHtml(e.icon)}" alt="">` : `<div class="ph">${escapeHtml(e.name.slice(0, 1))}</div>`
      const links = [link(e, 'web', 'Web 原生'), link(e, 'unity', 'Unity')].filter(Boolean).join('')
      const failed = !e.web?.ok && !e.unity?.ok
      return `<div class="card${failed ? ' dim' : ''}">${icon}<h2>${escapeHtml(e.name)}</h2><p>${escapeHtml(e.dir)} · v${escapeHtml(e.version)}</p><div class="links">${links}</div></div>`
    })
    .join('\n    ')
  const sha = process.env.GITHUB_SHA ? process.env.GITHUB_SHA.slice(0, 7) : 'local'
  const kinds = unityBuilt ? 'Web 原生宿主 + Unity WebGL 构建' : 'Web 原生宿主构建'
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>pot demos</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #15171c; color: #e6e6e6; }
    header { padding: 24px 32px; }
    h1 { margin: 0 0 4px; font-size: 24px; }
    header p { margin: 0; color: #8a8f99; font-size: 13px; }
    main { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 16px; padding: 0 32px 32px; }
    .card { background: #20232b; border-radius: 10px; padding: 16px; }
    .card img, .card .ph { display: block; width: 64px; height: 64px; border-radius: 12px; object-fit: cover; }
    .card .ph { display: flex; align-items: center; justify-content: center; background: #3a3f4c; font-size: 28px; }
    .card h2 { font-size: 16px; margin: 12px 0 4px; }
    .card p { margin: 0; font-size: 12px; color: #8a8f99; }
    .links { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    .btn { padding: 6px 12px; border-radius: 6px; font-size: 13px; color: inherit; text-decoration: none; background: #3a3f4c; transition: background .15s; }
    a.btn.web { background: #2f6feb; }
    a.btn.web:hover { background: #4183f5; }
    a.btn.unity:hover { background: #4a5060; }
    .btn.failed { color: #ff7b72; background: #2b2125; font-size: 12px; }
    .dim { opacity: .5; }
  </style>
</head>
<body>
  <header>
    <h1>pot demos</h1>
    <p>${kinds} · ${escapeHtml(sha)} · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC</p>
  </header>
  <main>
    ${cards}
  </main>
</body>
</html>
`
}

function reportError(kind, dir, errors) {
  for (const e of errors.slice(-10)) console.log(`  ${e}`)
  if (process.env.GITHUB_ACTIONS) console.log(`::error title=${kind} 构建失败 ${dir}::${(errors.slice(-3).join(' | ') || '见日志').replace(/\r?\n/g, ' ')}`)
}

async function buildWebEntry(out, gameDir, dir) {
  const r = { ok: false, seconds: 0, errors: [] }
  const t0 = Date.now()
  try {
    const res = await buildWeb(gameDir, path.join(out, dir))
    r.ok = true
    if (res.warning) console.log(`  ${res.warning}：${res.skipped.join(', ')}`)
  } catch (error) {
    r.errors = [String(error?.message ?? error)]
  }
  r.seconds = Math.round((Date.now() - t0) / 100) / 10
  if (!r.ok) {
    fs.rmSync(path.join(out, dir), { recursive: true, force: true })
    reportError('Web 原生', dir, r.errors)
  }
  return r
}

async function buildUnityEntry(out, gameDir, dir, unity) {
  const r = { ok: false, seconds: 0, errors: [] }
  const target = path.join(out, dir + UNITY_SUFFIX)
  try {
    const res = await releaseGame(gameDir, { platform: 'webgl', unity, out: target })
    r.ok = res.ok
    r.seconds = res.seconds
    r.errors = res.errors ?? []
  } catch (error) {
    r.errors = [String(error?.message ?? error)]
  }
  if (!r.ok) {
    fs.rmSync(target, { recursive: true, force: true })
    reportError('Unity WebGL', dir, r.errors)
  }
  return r
}

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  const out = path.resolve(REPO, flags.out ?? 'site')
  const withUnity = flags['skip-unity'] !== 'true'
  const games = listGames(flags.games)
  if (games.length === 0) throw new Error('games/ 下没有找到包含 manifest.json 的游戏')
  fs.rmSync(out, { recursive: true, force: true })
  fs.mkdirSync(out, { recursive: true })

  const entries = games.map((dir) => {
    const gameDir = path.join(REPO, 'games', dir)
    const manifest = JSON.parse(fs.readFileSync(path.join(gameDir, 'manifest.json'), 'utf8'))
    return { dir, gameDir, manifest, name: manifest.name ?? dir, version: manifest.version ?? '0.0.0', icon: null, web: null, unity: null }
  })

  for (const e of entries) {
    console.log(`\n===== ${e.dir}（${e.name}）· Web 原生 =====`)
    e.web = await buildWebEntry(out, e.gameDir, e.dir)
  }
  if (withUnity) {
    for (const e of entries) {
      console.log(`\n===== ${e.dir}（${e.name}）· Unity WebGL =====`)
      e.unity = await buildUnityEntry(out, e.gameDir, e.dir, flags.unity)
    }
  }

  for (const e of entries) {
    if (!e.web?.ok && !e.unity?.ok) continue
    const iconSrc = path.join(e.gameDir, e.manifest.release?.icon ?? e.manifest.icon ?? 'icon.png')
    if (fs.existsSync(iconSrc) && /\.(png|jpe?g)$/i.test(iconSrc)) {
      e.icon = `${e.dir}${path.extname(iconSrc).toLowerCase()}`
      fs.mkdirSync(path.join(out, '_icons'), { recursive: true })
      fs.copyFileSync(iconSrc, path.join(out, '_icons', e.icon))
    }
  }

  const engine = shareEngine(out, entries.filter((e) => e.unity?.ok).map((e) => e.dir + UNITY_SUFFIX))
  if (engine.files.size) console.log(`\n共享 Unity 引擎文件 ${engine.files.size} 个（_shared/），跨游戏重复的 ${(engine.savedBytes / 1048576).toFixed(1)} MB 只保留一份`)
  const runtime = shareWebRuntime(out, entries.filter((e) => e.web?.ok).map((e) => e.dir))
  if (runtime.files.size) console.log(`共享 Web 运行时 ${runtime.files.size} 个（_shared/），跨游戏重复的 ${(runtime.savedBytes / 1048576).toFixed(1)} MB 只保留一份`)

  fs.writeFileSync(path.join(out, 'index.html'), renderIndex(entries, withUnity))
  fs.writeFileSync(path.join(out, '.nojekyll'), '')

  const cell = (r) => (r ? `${r.ok ? '成功' : '失败'}（${r.seconds}s）` : '跳过')
  const lines = ['| 游戏 | Web 原生 | Unity WebGL |', '|---|---|---|', ...entries.map((e) => `| ${e.dir} | ${cell(e.web)} | ${cell(e.unity)} |`)]
  console.log(`\n${lines.join('\n')}`)
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## 网页构建\n\n${lines.join('\n')}\n`)

  const webOk = entries.filter((e) => e.web?.ok).length
  const unityOk = entries.filter((e) => e.unity?.ok).length
  console.log(`\n站点：${out}（Web 原生成功 ${webOk}/${entries.length}${withUnity ? `，Unity 成功 ${unityOk}/${entries.length}` : ''}）`)
  if (webOk + unityOk === 0) process.exitCode = 1
}

module.exports = { shareEngine, shareWebRuntime, renderIndex }

if (require.main === module) main().catch((error) => {
  console.error(error?.stack ?? error)
  process.exitCode = 1
})
