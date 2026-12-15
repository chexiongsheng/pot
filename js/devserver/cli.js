#!/usr/bin/env node
/**
 * pot 仓库构建与发布命令行（游戏开发相关命令已剥离至独立 npm 包 pot-dev，见 js/pot-dev/cli.js）：
 *   pot build <游戏目录> <输出目录>           发布构建（manifest.json + bundle.cjs + data/）
 *   pot pack <游戏目录> [输出.potg]           打包为 .potg，Runner 可直接打开
 *   pot web <游戏目录> [输出目录]             构建网页（index.html + pot-web.js + game.js，缺省 <游戏目录>/.pot/web），静态托管即可玩
 *   pot stage <游戏目录> <暂存目录>           只暂存（game/ + release.json + 图标），供 Unity 菜单 pot/Build Game 使用
 *   pot release <游戏目录> [--platform win64|android|webgl|macos|ios[,…]] [--unity Unity.exe] [--out 目录]
 *                                           出包：TS 编译 → 暂存 → Unity -batchmode 打包（通用工程 player/），不用打开编辑器；ios 产出 Xcode 工程
 *   pot runner [--platform win64|android|macos|ios[,…]] [--unity Unity.exe|Unity.app] [--out 目录]
 *                                           构建 Runner（runner/ 工程），默认输出 release/runner/<平台>/PotRunner.exe|.apk|.app（ios 为 Xcode 工程目录）
 *   pot native [--platform win64|webgl|android|macos|ios[,…]] [--force] [--unity Unity.exe]
 *                                           检查/构建原生库 pot_gfx（release、runner 构建前会自动检查，缺了才编；--force 强制重建）
 */
const fs = require('fs')
const path = require('path')

function parseArgs(argv) {
  const args = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=')
      if (v !== undefined) flags[k] = v
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i]
      else flags[k] = true
    } else {
      args.push(a)
    }
  }
  return { args, flags }
}

function print(value) {
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}

function exitBy(result) {
  print(result)
  process.exitCode = result && result.ok === false ? 1 : 0
}

async function main() {
  const [command = 'help', ...rest] = process.argv.slice(2)
  const { args, flags } = parseArgs(rest)

  switch (command) {
    case 'build': {
      const { buildRelease } = require('../pot-dev/src/builder')
      if (args.length < 2) throw new Error('用法：pot build <游戏目录> <输出目录>')
      return print(await buildRelease(path.resolve(args[0]), path.resolve(args[1])))
    }
    case 'pack': {
      const { packGame } = require('../pot-dev/src/builder')
      if (args.length < 1) throw new Error('用法：pot pack <游戏目录> [输出文件.potg]')
      return print(await packGame(path.resolve(args[0]), args[1] && path.resolve(args[1])))
    }
    case 'web': {
      const { buildWeb } = require('../pot-dev/src/web')
      if (args.length < 1) throw new Error('用法：pot web <游戏目录> [输出目录]')
      return print(await buildWeb(path.resolve(args[0]), args[1] && path.resolve(args[1])))
    }
    case 'stage': {
      const { stageGame } = require('./release')
      if (args.length < 2) throw new Error('用法：pot stage <游戏目录> <暂存目录>')
      const res = await stageGame(path.resolve(args[0]), path.resolve(args[1]))
      return print({ stageDir: res.stageDir, units: res.units, release: res.config })
    }
    case 'release': {
      const { releaseGame } = require('./release')
      if (args.length < 1) throw new Error('用法：pot release <游戏目录> [--platform win64|android|webgl|macos|ios] [--unity Unity.exe] [--out 输出目录] [--project Unity 工程]')
      const platforms = String(flags.platform ?? 'win64').split(',')
      const results = []
      for (const platform of platforms) {
        results.push(await releaseGame(args[0], { platform, unity: flags.unity, out: platforms.length > 1 && flags.out ? path.join(flags.out, platform) : flags.out, project: flags.project }))
        if (!results[results.length - 1].ok) break
      }
      const brief = results.map((r) => ({ ok: r.ok, platform: r.platform, output: r.output, seconds: r.seconds, log: r.log, ...(r.ok ? {} : { exitCode: r.exitCode, errors: r.errors }) }))
      return exitBy(brief.length === 1 ? brief[0] : { ok: brief.every((r) => r.ok), results: brief })
    }
    case 'runner': {
      const { releaseRunner, defaultPlatform } = require('./release')
      const platforms = String(flags.platform ?? defaultPlatform()).split(',')
      const results = []
      for (const platform of platforms) {
        results.push(await releaseRunner({ platform, unity: flags.unity, out: platforms.length > 1 && flags.out ? path.join(flags.out, platform) : flags.out }))
        if (!results[results.length - 1].ok) break
      }
      const brief = results.map((r) => ({ ok: r.ok, platform: r.platform, output: r.output, seconds: r.seconds, log: r.log, ...(r.ok ? {} : { exitCode: r.exitCode, errors: r.errors }) }))
      return exitBy(brief.length === 1 ? brief[0] : { ok: brief.every((r) => r.ok), results: brief })
    }
    case 'native': {
      const { ensureNative, normalizeNativePlatform, hostPlatform } = require('./native')
      const { findUnity } = require('./release')
      let unity = null
      try { unity = findUnity(flags.unity) } catch {}
      const results = String(flags.platform ?? hostPlatform()).split(',').map((p) => ensureNative(normalizeNativePlatform(p), { unity, force: !!flags.force }))
      return exitBy({ ok: true, results })
    }
    case 'help':
    case '--help':
    case '-h': {
      const text = fs.readFileSync(__filename, 'utf8')
      const doc = /\/\*\*([\s\S]*?)\*\//.exec(text)[1].replace(/^ \* ?/gm, '')
      return print(doc.trim())
    }
    default:
      throw new Error(`未知命令：${command}（游戏开发命令请用 pot-dev，或运行 pot help 查看构建命令）`)
  }
}

main().catch((error) => {
  console.error(error?.message ?? error)
  process.exit(1)
})
