/**
 * pot-dev web 构建期 GLSL ES → WGSL 离线预转译与持久缓存管线（009 第 3.2 节）：
 * 1. 无画面宿主全流程预热（覆盖开始态、全部 flow 状态、全部已登记预制件与内置天气/粒子/后处理效果），100% 捕获宏展开后的最终 (vs, fs)
 * 2. 静态补充扫描暂存目录中的独立 .frag / .vert 文件
 * 3. 计算与运行时一致的 FNV-1a 64 位 shaderKey，读写 <gameDir>/.pot/shader-cache/<key>.json 实现二次构建 0ms 命中
 */
const fs = require('fs')
const path = require('path')
const { loadPot, HeadlessEngine, loadGame } = require('./headless')
const { transpileGlslPairToWgsl } = require('./glsl-wgsl-gen')

const CACHE_VERSION = 2

function normalizeShaderSource(s) {
  return String(s ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

/** 计算 (vs, fs) 规范化文本的 FNV-1a 64 位哈希（16 位小写十六进制，与浏览器 wgpu-gfx.ts 逐位一致） */
function computeShaderKey(vs, fs) {
  const text = normalizeShaderSource(vs) + '\0' + normalizeShaderSource(fs)
  let h = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i))
    h = (h * prime) & mask
  }
  return h.toString(16).padStart(16, '0')
}

/** 在无画面宿主中运行游戏、遍历流程状态、实例化预制件并按需触发内置效果，收集全部展开后的 GLSL 对 */
async function collectRuntimeShaders(gameDir, bundleText = '') {
  const collected = new Map()
  if (!gameDir || !fs.existsSync(path.join(gameDir, 'manifest.json'))) return collected

  const origProgram = HeadlessEngine.prototype.gfxProgram
  const origInstances = HeadlessEngine.prototype.gfxInstances
  HeadlessEngine.prototype.gfxProgram = function (name, vs, fs) {
    if (vs && fs) collected.set(computeShaderKey(vs, fs), { name, vs, fs })
    return ''
  }
  HeadlessEngine.prototype.gfxInstances = function () {
    return ''
  }

  let runtime = null
  try {
    const loaded = await loadGame(gameDir)
    runtime = loaded.runtime
    for (let i = 0; i < 3; i++) runtime.tick(1 / 60)

    const w = runtime.root?.world
    if (w) {
      for (const st of w.flowStates || []) {
        try {
          w.goto(st)
          for (let i = 0; i < 2; i++) runtime.tick(1 / 60)
        } catch {}
      }
      // 实例化全部登记的预制件，确保运行中后期才刷出的敌人/特效（如 Gull 警戒锥着色器）也能在构建期被捕获
      const prefabNames = typeof w.registry?.prefabNames === 'function' ? w.registry.prefabNames() : []
      let spawnedAny = false
      for (const pName of prefabNames) {
        if (pName === 'entity') continue
        try {
          w.spawn(pName, { at: [0, -500, 0] })
          spawnedAny = true
        } catch {}
      }
      if (spawnedAny) {
        for (let i = 0; i < 2; i++) {
          try { runtime.tick(1 / 60) } catch {}
        }
      }
    }

    // 若打包产物引用了内置天气、粒子迸发或后处理接口，一并收集对应内置着色器
    if (/\bweather\s*\(/.test(bundleText)) {
      try { runtime.scene.weather({ rain: 0.5 }) } catch {}
    }
    if (/\bburst\s*\(/.test(bundleText)) {
      try { runtime.scene.burst({ position: [0, 1, 0], count: 1 }) } catch {}
    }
    if (/\bpost\s*\(/.test(bundleText)) {
      try {
        runtime.scene.post({ enabled: true, bloom: 0.5, antialias: 'fxaa', tonemap: 'aces' })
        runtime.tick(1 / 60)
      } catch {}
    }
  } catch {
    // 个别非标准测试工程在无画面预热异常时不阻断静态扫描与构建
  } finally {
    HeadlessEngine.prototype.gfxProgram = origProgram
    if (origInstances) HeadlessEngine.prototype.gfxInstances = origInstances
    else delete HeadlessEngine.prototype.gfxInstances
    try { await runtime?.stop?.() } catch {}
  }
  return collected
}

/** 静态扫描文件表中的 data/**\/*.frag|*.vert，补充未被首帧触发的独立着色器对 */
function collectStaticFileShaders(files, collected) {
  if (!files) return
  const pot = loadPot()
  if (typeof pot.preprocess !== 'function') return

  const read = (rel) => {
    const clean = rel.replace(/^data\//, '')
    if (Object.prototype.hasOwnProperty.call(files, `data/${clean}`)) return files[`data/${clean}`]
    if (Object.prototype.hasOwnProperty.call(files, clean)) return files[clean]
    throw new Error(`找不到着色器包含文件：${rel}`)
  }

  const fragKeys = Object.keys(files).filter((k) => /^data\/.*\.frag$/.test(k))
  for (const fk of fragKeys) {
    const rel = fk.slice(5)
    const baseVert = `data/${rel.replace(/\.frag$/, '.vert')}`
    const candidates = Object.prototype.hasOwnProperty.call(files, baseVert)
      ? [{ path: rel.replace(/\.frag$/, '.vert') }]
      : [{ library: 'pot/standard.vert' }, { library: 'pot/fullscreen.vert' }]
    for (const vEntry of candidates) {
      try {
        const vs = pot.preprocess('vertex', vEntry, read, {}).code
        const fsSrc = pot.preprocess('fragment', { path: rel }, read, {}).code
        const key = computeShaderKey(vs, fsSrc)
        if (!collected.has(key)) collected.set(key, { name: `static:${rel}`, vs, fs: fsSrc })
      } catch {}
    }
  }
}

/**
 * 编译单个游戏的全部 WebGPU 着色器变体并维护 .pot/shader-cache/ 缓存
 */
async function compileWebShaders(gameDir, files, bundleText = '', options = {}) {
  const cacheDir = options.cacheDir ?? (gameDir ? path.join(gameDir, '.pot/shader-cache') : null)
  const collected = await collectRuntimeShaders(gameDir, bundleText)
  collectStaticFileShaders(files, collected)

  const shaders = {}
  let compiledCount = 0
  let cachedCount = 0
  const errors = []

  if (collected.size > 0 && cacheDir) {
    fs.mkdirSync(cacheDir, { recursive: true })
  }

  for (const [key, item] of [...collected.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const cacheFile = cacheDir ? path.join(cacheDir, `${key}.json`) : null
    if (cacheFile && fs.existsSync(cacheFile)) {
      try {
        const hit = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
        if (hit && hit.v === CACHE_VERSION && hit.entry) {
          shaders[key] = hit.entry
          cachedCount++
          continue
        }
      } catch {}
    }
    try {
      const entry = transpileGlslPairToWgsl(item.vs, item.fs)
      shaders[key] = entry
      compiledCount++
      if (cacheFile) {
        fs.writeFileSync(cacheFile, JSON.stringify({ v: CACHE_VERSION, name: item.name, entry }), 'utf8')
      }
    } catch (e) {
      errors.push({ name: item.name, key, error: String(e?.message ?? e) })
    }
  }

  return { shaders, compiled: compiledCount, cached: cachedCount, errors }
}

module.exports = { computeShaderKey, collectRuntimeShaders, collectStaticFileShaders, compileWebShaders, transpileGlslPairToWgsl }
