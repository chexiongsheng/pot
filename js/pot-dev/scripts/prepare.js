#!/usr/bin/env node
/**
 * 打包 pot-dev 前准备内置资源到 js/pot-dev/assets/，使 npm 安装后无需 clone pot 仓库即可完整运行：
 *   assets/dist/core.cjs       无画面宿主与 profile 分段注释用
 *   assets/dist/devtools.cjs   无画面宿主用（源码加载器与热重载）
 *   assets/dist/web.js         pot-dev web 构建网页用
 *   assets/types/**            @pot/core 与 jsx-runtime 的 .d.ts 类型声明（供 IDE 跳转与 tsc 编译）
 *   assets/kits/**             官方套件离线兜底副本（新建项目默认从 GitHub Releases 下载最新 kits，下载失败时回退）
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const PKG_DIR = path.resolve(__dirname, '..')
const JS_DIR = path.resolve(PKG_DIR, '..')
const REPO_DIR = path.resolve(JS_DIR, '..')
const ASSETS_DIR = path.join(PKG_DIR, 'assets')

const DIST_FILES = ['core.cjs', 'devtools.cjs', 'web.js']
const KIT_FILE_RE = /\.(tsx?|js|json|vert|frag|glsl)$/

function copyDir(src, dst, filter) {
  if (!fs.existsSync(src)) throw new Error(`找不到源目录：${src}`)
  let count = 0
  const walk = (sub) => {
    const dir = sub ? path.join(src, sub) : src
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const rel = sub ? `${sub}/${entry.name}` : entry.name
      if (filter && !filter(rel, entry)) continue
      if (entry.isDirectory()) {
        walk(rel)
      } else if (entry.isFile()) {
        const target = path.join(dst, rel)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.copyFileSync(path.join(src, rel), target)
        count++
      }
    }
  }
  walk('')
  return count
}

function countFiles(dir) {
  if (!fs.existsSync(dir)) return 0
  let n = 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) n += countFiles(full)
    else if (entry.isFile()) n++
  }
  return n
}

function ensureDist() {
  const missing = DIST_FILES.filter((f) => !fs.existsSync(path.join(JS_DIR, 'dist', f)))
  if (!missing.length) return
  const buildScript = path.join(JS_DIR, 'scripts/build.js')
  if (!fs.existsSync(buildScript)) throw new Error(`缺少 ${missing.join('、')} 且找不到 ${buildScript}`)
  console.log(`[pot-dev] 缺少 js/dist/${missing.join(', ')}，先执行 js/scripts/build.js`)
  const res = spawnSync(process.execPath, [buildScript], { cwd: JS_DIR, stdio: 'inherit' })
  if (res.status !== 0) throw new Error(`js/scripts/build.js 失败（exit ${res.status}）`)
}

/** 用 tsc 编译 js/runtime/src（不含 web/）生成完整的 .d.ts 声明文件到 assets/types/ */
function emitCoreTypes(outDir) {
  const runtimeSrc = path.join(JS_DIR, 'runtime/src')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-dev-dts-'))
  try {
    const cfgPath = path.join(tmpDir, 'tsconfig.dts.json')
    const cfg = {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022', 'ESNext.Disposable'],
        strict: true,
        noImplicitAny: false,
        strictFunctionTypes: false,
        skipLibCheck: true,
        types: [],
        jsx: 'react-jsx',
        jsxImportSource: '@pot/core',
        declaration: true,
        emitDeclarationOnly: true,
        rootDir: runtimeSrc.replace(/\\/g, '/'),
        outDir: outDir.replace(/\\/g, '/'),
        paths: {
          '@pot/core': [`${runtimeSrc.replace(/\\/g, '/')}/index.ts`],
          '@pot/core/jsx-runtime': [`${runtimeSrc.replace(/\\/g, '/')}/jsx-runtime.ts`],
          '@pot/core/jsx-dev-runtime': [`${runtimeSrc.replace(/\\/g, '/')}/jsx-dev-runtime.ts`],
        },
      },
      include: [
        `${runtimeSrc.replace(/\\/g, '/')}/**/*.ts`,
        `${runtimeSrc.replace(/\\/g, '/')}/**/*.tsx`,
      ],
      exclude: [`${runtimeSrc.replace(/\\/g, '/')}/web/**`],
    }
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
    const tsc = require.resolve('typescript/bin/tsc')
    const res = spawnSync(process.execPath, [tsc, '-p', cfgPath, '--pretty', 'false'], {
      cwd: PKG_DIR,
      encoding: 'utf8',
    })
    if (res.status !== 0) {
      throw new Error(`生成 @pot/core .d.ts 失败：\n${res.stdout ?? ''}${res.stderr ?? ''}`)
    }
    for (const req of ['index.d.ts', 'jsx-runtime.d.ts', 'jsx-dev-runtime.d.ts']) {
      if (!fs.existsSync(path.join(outDir, req))) {
        throw new Error(`生成 @pot/core .d.ts 缺少入口声明：${req}`)
      }
    }
    return countFiles(outDir)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

function main() {
  ensureDist()
  fs.rmSync(ASSETS_DIR, { recursive: true, force: true })
  fs.mkdirSync(path.join(ASSETS_DIR, 'dist'), { recursive: true })
  for (const name of DIST_FILES) {
    fs.copyFileSync(path.join(JS_DIR, 'dist', name), path.join(ASSETS_DIR, 'dist', name))
  }
  const typesCount = emitCoreTypes(path.join(ASSETS_DIR, 'types'))
  const kitCount = copyDir(path.join(REPO_DIR, 'kits'), path.join(ASSETS_DIR, 'kits'), (rel, entry) => {
    if (entry.isDirectory()) return entry.name !== 'node_modules' && entry.name !== '.git'
    return KIT_FILE_RE.test(entry.name) && !entry.name.endsWith('.d.ts')
  })
  console.log(`[pot-dev] 已准备发布资源：${DIST_FILES.length} 个构建产物、${typesCount} 个 .d.ts 声明文件、${kitCount} 个兜底套件文件 → assets/`)
}

main()
