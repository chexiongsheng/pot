/**
 * 资源路径解析：
 * - @pot/core 类型声明：优先用打包生成的 assets/types/*.d.ts（IDE 类型跳转清晰），
 *   仓库内尚未执行 npm run build 时回退到 js/runtime/src/*.ts。
 * - kits 套件目录：优先用环境变量 POT_KITS_DIR，其次游戏项目自己的 .pot/kits/（从 GitHub Releases 下载），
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
const RUNTIME_SRC_DIR = IN_REPO ? path.join(REPO_JS_DIR, 'runtime/src') : path.join(ASSETS_DIR, 'types')
const CORE_TYPES_DIR = path.join(ASSETS_DIR, 'types')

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

/** 按游戏目录解析生效的 kits 目录：POT_KITS_DIR > <gameDir>/.pot/kits > 仓库 kits/ > 内置 assets/kits */
function resolveKitsDir(gameDir) {
  const envDir = process.env.POT_KITS_DIR
  if (envDir && fs.existsSync(envDir)) return path.resolve(envDir)
  if (gameDir) {
    const local = path.join(path.resolve(gameDir), '.pot', 'kits')
    if (hasAnyKit(local)) return local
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

/**
 * 解析 @pot/core 入口类型声明路径：
 * 优先 assets/types/*.d.ts（npm 包必带，仓库内 npm run build 后也存在），
 * 否则在仓库开发模式下回退到 js/runtime/src/*.ts。
 */
function resolveCoreTypes() {
  if (fs.existsSync(path.join(CORE_TYPES_DIR, 'index.d.ts'))) {
    return {
      dir: CORE_TYPES_DIR,
      isDeclaration: true,
      index: path.join(CORE_TYPES_DIR, 'index.d.ts'),
      jsxRuntime: path.join(CORE_TYPES_DIR, 'jsx-runtime.d.ts'),
      jsxDevRuntime: path.join(CORE_TYPES_DIR, 'jsx-dev-runtime.d.ts'),
    }
  }
  const srcDir = path.join(REPO_JS_DIR, 'runtime/src')
  return {
    dir: srcDir,
    isDeclaration: false,
    index: path.join(srcDir, 'index.ts'),
    jsxRuntime: path.join(srcDir, 'jsx-runtime.ts'),
    jsxDevRuntime: path.join(srcDir, 'jsx-dev-runtime.ts'),
  }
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
  CORE_TYPES_DIR,
  hasAnyKit,
  resolveKitsDir,
  resolveFallbackKitsDir,
  resolveCoreTypes,
  resolveDistFile,
  resolveWebDist,
  resolveCoreFile,
}
