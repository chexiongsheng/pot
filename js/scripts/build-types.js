#!/usr/bin/env node
/**
 * 用 tsc 编译 js/runtime/src（不含 web/），生成 @pot/core 与 jsx-runtime 的完整 .d.ts 类型声明。
 * 供 CI Release 打包 pot-types-<版本>.zip（随 Runner 一起发布）及本地开发/测试使用。
 *
 * 用法：
 *   node js/scripts/build-types.js --out <输出目录>
 *   （缺省输出到 js/dist/types）
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const JS_DIR = path.resolve(__dirname, '..')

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

/** 生成 @pot/core .d.ts 声明文件到 outDir（先清空 outDir），返回生成的文件数量 */
function buildCoreTypes(outDir) {
  const target = path.resolve(outDir)
  const runtimeSrc = path.join(JS_DIR, 'runtime/src')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-types-dts-'))
  try {
    fs.rmSync(target, { recursive: true, force: true })
    fs.mkdirSync(target, { recursive: true })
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
        outDir: target.replace(/\\/g, '/'),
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
    const tsc = require.resolve('typescript/bin/tsc', { paths: [JS_DIR, __dirname] })
    const res = spawnSync(process.execPath, [tsc, '-p', cfgPath, '--pretty', 'false'], {
      cwd: JS_DIR,
      encoding: 'utf8',
    })
    if (res.status !== 0) {
      throw new Error(`生成 @pot/core .d.ts 失败：\n${res.stdout ?? ''}${res.stderr ?? ''}`)
    }
    for (const req of ['index.d.ts', 'jsx-runtime.d.ts', 'jsx-dev-runtime.d.ts']) {
      if (!fs.existsSync(path.join(target, req))) {
        throw new Error(`生成 @pot/core .d.ts 缺少入口声明：${req}`)
      }
    }
    return countFiles(target)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2)
  let outDir = path.join(JS_DIR, 'dist/types')
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) outDir = argv[++i]
    else if (argv[i].startsWith('--out=')) outDir = argv[i].slice('--out='.length)
  }
  const count = buildCoreTypes(outDir)
  console.log(`[build-types] 已生成 ${count} 个 .d.ts 声明文件 → ${path.resolve(outDir)}`)
}

module.exports = { buildCoreTypes }
