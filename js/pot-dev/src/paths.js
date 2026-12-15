/**
 * 资源路径解析：在 pot 仓库内直接读源码与 js/dist（改源码立即生效），
 * 作为独立 npm 包 pot-dev 安装时读随包发布的 assets/。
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

const KITS_DIR = IN_REPO ? path.join(REPO_DIR, 'kits') : path.join(ASSETS_DIR, 'kits')
const RUNTIME_SRC_DIR = IN_REPO ? path.join(REPO_JS_DIR, 'runtime/src') : path.join(ASSETS_DIR, 'runtime/src')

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
  RUNTIME_SRC_DIR,
  resolveDistFile,
  resolveWebDist,
  resolveCoreFile,
}
