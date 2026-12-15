#!/usr/bin/env node
/**
 * 打包 pot-dev 前准备内置资源到 js/pot-dev/assets/，使 npm 安装后无需 clone pot 仓库即可完整运行：
 *   assets/dist/core.cjs       无画面宿主与 profile 分段注释用
 *   assets/dist/devtools.cjs   无画面宿主用（源码加载器与热重载）
 *   assets/dist/web.js         pot-dev web 构建网页用
 *   assets/kits/**             官方套件离线兜底副本（新建项目默认从 GitHub Releases 下载最新 kits，下载失败时回退）
 *
 * 注：@pot/core 的 .d.ts 类型声明随 Runner 在 GitHub Releases 中以 pot-types-<版本>.zip 发布，
 *     由 pot-dev init / pot-dev types update 下载到项目 .pot/types/，不再随 npm 包一起分发。
 */
const fs = require('fs')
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

function ensureDist() {
  const missing = DIST_FILES.filter((f) => !fs.existsSync(path.join(JS_DIR, 'dist', f)))
  if (!missing.length) return
  const buildScript = path.join(JS_DIR, 'scripts/build.js')
  if (!fs.existsSync(buildScript)) throw new Error(`缺少 ${missing.join('、')} 且找不到 ${buildScript}`)
  console.log(`[pot-dev] 缺少 js/dist/${missing.join(', ')}，先执行 js/scripts/build.js`)
  const res = spawnSync(process.execPath, [buildScript], { cwd: JS_DIR, stdio: 'inherit' })
  if (res.status !== 0) throw new Error(`js/scripts/build.js 失败（exit ${res.status}）`)
}

function main() {
  ensureDist()
  fs.rmSync(ASSETS_DIR, { recursive: true, force: true })
  fs.mkdirSync(path.join(ASSETS_DIR, 'dist'), { recursive: true })
  for (const name of DIST_FILES) {
    fs.copyFileSync(path.join(JS_DIR, 'dist', name), path.join(ASSETS_DIR, 'dist', name))
  }
  const kitCount = copyDir(path.join(REPO_DIR, 'kits'), path.join(ASSETS_DIR, 'kits'), (rel, entry) => {
    if (entry.isDirectory()) return entry.name !== 'node_modules' && entry.name !== '.git'
    return KIT_FILE_RE.test(entry.name) && !entry.name.endsWith('.d.ts')
  })
  console.log(`[pot-dev] 已准备发布资源：${DIST_FILES.length} 个构建产物、${kitCount} 个兜底套件文件 → assets/`)
}

main()
