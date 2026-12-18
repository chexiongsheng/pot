/**
 * 资源路径解析：
 * - @pot/core 类型声明：优先用环境变量 POT_TYPES_DIR，其次游戏项目自己的 .pot/types/（从 GitHub Releases 下载的 pot-types-*.zip），
 *   仓库内开发时回退到 js/runtime/src/*.ts；npm 包不再内置 .d.ts。
 * - kits 套件目录：优先用环境变量 POT_KITS_DIR，其次游戏项目自己的 .pot/kits/（从 GitHub Releases 下载的 pot-kits-*.zip），
 *   再其次仓库内 kits/ 或随包发布的 assets/kits/。
 */
const fs = require('fs')
const path = require('path')

const PKG_DIR = path.resolve(__dirname, '..')
const ASSETS_DIR = path.join(PKG_DIR, 'assets')
const REPO_JS_DIR = path.resolve(PKG_DIR, '..')
const REPO_DIR = path.resolve(REPO_JS_DIR, '..')

const IN_REPO =
  fs.existsSync(path.join(REPO_JS_DIR, 'runtime/src/index.ts')) &&
  fs.existsSync(path.join(REPO_DIR, 'kits'))

const DEFAULT_KITS_DIR = IN_REPO ? path.join(REPO_DIR, 'kits') : path.join(ASSETS_DIR, 'kits')
const KITS_DIR = DEFAULT_KITS_DIR
const RUNTIME_SRC_DIR = path.join(REPO_JS_DIR, 'runtime/src')

const CORE_DTS_ENTRIES = ['index.d.ts', 'jsx-runtime.d.ts', 'jsx-dev-runtime.d.ts']

function hasAnyKit(dir) {
  if (!dir || !fs.existsSync(dir)) return false
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some(
      (e) => e.isDirectory() && ['index.ts', 'index.tsx', 'index.js'].some((f) => fs.existsSync(path.join(dir, e.name, f)))
    )
  } catch {
    return false
  }
}

function hasCoreTypes(dir) {
  if (!dir || !fs.existsSync(dir)) return false
  return CORE_DTS_ENTRIES.every((f) => fs.existsSync(path.join(dir, f)))
}

function findRepoKitsFrom(startDir) {
  let cur = path.resolve(startDir)
  for (let i = 0; i < 5; i++) {
    const kits = path.join(cur, 'kits')
    if (fs.existsSync(path.join(cur, 'packages', 'com.pot.core')) && hasAnyKit(kits)) return kits
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

/** 按游戏目录解析生效的 kits 目录：POT_KITS_DIR > <gameDir>/.pot/kits > 游戏所在仓库 kits/ > 默认套件目录 */
function resolveKitsDir(gameDir) {
  const envDir = process.env.POT_KITS_DIR
  if (envDir && fs.existsSync(envDir)) return path.resolve(envDir)
  if (gameDir) {
    const local = path.join(path.resolve(gameDir), '.pot', 'kits')
    if (hasAnyKit(local)) return local
    const repoKits = findRepoKitsFrom(gameDir)
    if (repoKits) return repoKits
  }
  return DEFAULT_KITS_DIR
}

/** 查找本地兜底的套件目录（仓库内 kits/ 或随包发布的 assets/kits/） */
function resolveFallbackKitsDir() {
  const candidates = IN_REPO
    ? [path.join(REPO_DIR, 'kits'), path.join(ASSETS_DIR, 'kits')]
    : [path.join(ASSETS_DIR, 'kits')]
  return candidates.find((d) => hasAnyKit(d)) ?? null
}

/** 查找本地兜底的类型目录（仅在 pot 仓库内开发时存在 js/runtime/src） */
function resolveFallbackTypesDir() {
  if (IN_REPO && fs.existsSync(path.join(RUNTIME_SRC_DIR, 'index.ts'))) return RUNTIME_SRC_DIR
  return null
}

/**
 * 解析 @pot/core 入口类型声明路径：
 * 1. 环境变量 POT_TYPES_DIR（含 index.d.ts）
 * 2. 游戏本地 <gameDir>/.pot/types/（pot-dev init / pot-dev types update 从 GitHub Releases 下载）
 * 3. 仓库开发模式下回退到 js/runtime/src/*.ts
 * 4. 均不存在时返回 null（调用方提示执行 pot-dev types update）
 */
function resolveCoreTypes(gameDir) {
  const envDir = process.env.POT_TYPES_DIR ? path.resolve(process.env.POT_TYPES_DIR) : null
  if (envDir && hasCoreTypes(envDir)) {
    return {
      dir: envDir,
      isDeclaration: true,
      index: path.join(envDir, 'index.d.ts'),
      jsxRuntime: path.join(envDir, 'jsx-runtime.d.ts'),
      jsxDevRuntime: path.join(envDir, 'jsx-dev-runtime.d.ts'),
    }
  }
  if (gameDir) {
    const local = path.join(path.resolve(gameDir), '.pot', 'types')
    if (hasCoreTypes(local)) {
      return {
        dir: local,
        isDeclaration: true,
        index: path.join(local, 'index.d.ts'),
        jsxRuntime: path.join(local, 'jsx-runtime.d.ts'),
        jsxDevRuntime: path.join(local, 'jsx-dev-runtime.d.ts'),
      }
    }
  }
  if (IN_REPO && fs.existsSync(path.join(RUNTIME_SRC_DIR, 'index.ts'))) {
    return {
      dir: RUNTIME_SRC_DIR,
      isDeclaration: false,
      index: path.join(RUNTIME_SRC_DIR, 'index.ts'),
      jsxRuntime: path.join(RUNTIME_SRC_DIR, 'jsx-runtime.ts'),
      jsxDevRuntime: path.join(RUNTIME_SRC_DIR, 'jsx-dev-runtime.ts'),
    }
  }
  return null
}

/** 解析 pot-dev 依赖中的 cordis .d.ts 入口，保证独立游戏目录下的 .pot/types/*.d.ts 能解析 'cordis' */
function resolveCordisTypes() {
  try {
    const pkgPath = require.resolve('cordis/package.json')
    const dts = path.join(path.dirname(pkgPath), 'lib', 'index.d.ts')
    if (fs.existsSync(dts)) return dts
  } catch {}
  return null
}

/** 查找 core.cjs / devtools.cjs */
function resolveDistFile(name, pkg) {
  const candidates = IN_REPO
    ? [
        path.join(REPO_JS_DIR, 'dist', name),
        path.join(REPO_DIR, 'packages', pkg, 'Runtime/Resources/pot', name),
        path.join(ASSETS_DIR, 'dist', name),
      ]
    : [path.join(ASSETS_DIR, 'dist', name)]
  return candidates.find((f) => fs.existsSync(f)) ?? candidates[0]
}

/** 查找 web.js（pot-dev web 用） */
function resolveWebDist() {
  const candidates = IN_REPO
    ? [path.join(REPO_JS_DIR, 'dist/web.js'), path.join(ASSETS_DIR, 'dist/web.js')]
    : [path.join(ASSETS_DIR, 'dist/web.js')]
  return candidates.find((f) => fs.existsSync(f)) ?? candidates[0]
}

/** 查找 core.cjs（pot-dev profile 标出源文件分段用） */
function resolveCoreFile() {
  return resolveDistFile('core.cjs', 'com.pot.core')
}

module.exports = {
  PKG_DIR,
  ASSETS_DIR,
  IN_REPO,
  KITS_DIR,
  DEFAULT_KITS_DIR,
  RUNTIME_SRC_DIR,
  hasAnyKit,
  hasCoreTypes,
  resolveKitsDir,
  resolveFallbackKitsDir,
  resolveFallbackTypesDir,
  resolveCoreTypes,
  resolveCordisTypes,
  resolveDistFile,
  resolveWebDist,
  resolveCoreFile,
}
