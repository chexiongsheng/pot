#!/usr/bin/env node
/**
 * pot-dev 命令行（游戏开发工具，独立 npm 包，无需 clone pot 仓库）：
 *   pot-dev init [目录] [--id <id>] [--name <名称>] [--version 0.1.0] [--api-version 0.1] [--plugin game] [--force] [--skip-kits] [--skip-types]
 *                                                新建游戏项目（缺必填项时进入交互模式；生成 manifest.json、tsconfig.json、默认游戏模块、按当前 pot-dev 版本下载对应 kits 与 Runner API .d.ts 并生成类型）
 *   pot-dev kits update [游戏目录] [--kits-url <URL>]
 *                                                按当前 pot-dev 版本从 GitHub Releases 下载/更新对应官方 kits 到 <游戏目录>/.pot/kits 并刷新 tsconfig 引用
 *   pot-dev types update [游戏目录] [--types-url <URL>]
 *                                                按当前 pot-dev 版本从 GitHub Releases 下载/更新对应 Runner API .d.ts 到 <游戏目录>/.pot/types 并刷新 tsconfig 引用
 *   pot-dev run [游戏目录|.potg|URL] [--port 7788] [--reset] [--no-dev] [--js-debug 9229] [--wait] [--runner-url <URL>] [--runner-path <路径>]
 *   pot-dev run install [--force] | run status | run stop | run path
 *                                                按当前 pot-dev 版本自动下载并缓存对应 Runner 到公共目录（~/.pot/runners/<版本>/），自动拉起后台 Dev Server 并运行游戏（立即返回 JSON）
 *   pot-dev dev [--daemon | start | stop | status] [--port 7788] [--root 目录]
 *                                                启动/管理 Dev Server（AI ↔ Runner 通道；加 --daemon 或 dev start 在后台启动并立即返回；dev stop 关闭；/files/ 提供 root 下的文件给手机 Runner）
 *   pot-dev open <游戏目录|.potg|URL> [--reset]   让已连接的 Runner 打开游戏（--reset 清空存档）
 *   pot-dev restart [--reset]                    冷重启当前游戏（默认保留 state）
 *   pot-dev check <游戏目录>                      试打包 + 求值校验（defineGame 游戏）+ 生成 .pot/types.d.ts + tsc 类型检查
 *   pot-dev types <游戏目录>                      只生成 .pot/types.d.ts（游戏自写积木的属性、vars 的类型）
 *   pot-dev test [游戏目录] [测试文件或关键字] [--filter <过滤>] [--verbose] [--update] [--json]
 *                                                在无画面宿主上跑 tests/*.json（没有时跑冒烟）；支持单测过滤、--verbose 输出终态 vars/实体/日志、--update 写回 World 哈希
 *   pot-dev record start [--reset] | record stop <文件.json> [--name 名字]
 *                                                在 Runner 里录制指令，停止时写成 pot-dev test 的脚本（--reset 先清空存档重开）
 *   pot-dev blocks [关键字] [--kit 套件1,套件2] [--name 名1,名2] [--dir 游戏目录] [--json]
 *                                                列出积木、预制件、界面标签、内置节点（系统级加游戏自写的）；--kit / --name 可批量查看 props 默认值与 state，不需要 Runner
 *   pot-dev eject --kit <名字> [游戏目录]         把套件复制进游戏 src/kits/<名字>/ 并改写 import（之后归游戏所有）
 *   pot-dev build <游戏目录> <输出目录>            发布构建（manifest.json + bundle.cjs + data/）
 *   pot-dev pack <游戏目录> [输出.potg]            打包为 .potg，Runner 可直接打开
 *   pot-dev web <游戏目录> [输出目录]              构建网页（index.html + pot-web.js + game.js，缺省 <游戏目录>/.pot/web），静态托管即可玩
 *   pot-dev release [游戏目录] [--platform win64|macos|android|webgl|ios[,…]] [--unity <路径>] [--out <目录>] [--repo <pot仓库>]
 *   pot-dev release prepare [--force] | release status | release path
 *                                                多平台独立出包（自动按当前 pot-dev 版本下载/缓存同 tag pot 仓库到 ~/.pot/repos/<版本>/、准备依赖并调用 Unity 打包）
 *   pot-dev mcp [--port 7788]                    以 stdio MCP 方式暴露调试工具
 *   pot-dev status | logs [--follow] [--level error]
 *   pot-dev eval <代码> | state [keys|get|set|reset] [key] [json] | query [info|objects|data|cache|modules|world|tree] [unit|筛选|挂载]
 *   pot-dev world set <key 路径> <补丁 JSON> [--mount game] [--save] | world clear [--mount game] [--save] | world list
 *                                                运行期按 key 路径改属性；--save 写进游戏的 data/overrides.json（覆盖层）
 *   pot-dev block verify <积木> [--test tests/x.json] [--steps 600] [--tolerance 1e-9]
 *                                                在 Runner 里用同一段输入分别跑 TS 与原生（C#）实现，逐步比较并给出耗时
 *   pot-dev plugins | leaks | reload <单元...> | time [get|pause|resume|step|scale] [n]
 *   pot-dev input axis <name> <x> <y> [frames] | input key <name> [down|up|tap] | input text <文字> | input clear
 *                                                input text 里 \n 为回车、\b 为退格
 *   pot-dev screenshot [输出文件.png] [宽度]
 *   pot-dev perf [秒=3] [--json]                 帧率、帧间隔、JS tick 与 UI 提交耗时、宿主快照（窗口激活、帧率上限、gfx 统计）与判读提示
 *   pot-dev profile [秒=3] [--focus 函数名或 文件:行] [--top 25] [--out profile.cpuprofile] [--inspect 9229] [--host IP] [--json]
 *                                                连 Runner 的 V8 inspector 采 JS CPU profile（Runner 需以 -potJsDebug=9229 启动），
 *                                                汇总自身/包含耗时、库内耗时按项目调用方归并，同时跑 pot-dev perf 给出每帧毫秒
 *   pot-dev <子命令> --help                      查看对应子命令用法与示例
 *
 * Runner 不依赖 Dev Server：直接运行 PotRunner.exe <游戏目录>（macOS 为 PotRunner.app）即可试玩，改源码自动热重载。
 */
const fs = require('fs')
const path = require('path')
const { client } = require('./src/client')

const BOOLEAN_FLAGS = new Set([
  'force', 'skip-kits', 'skip-types', 'skip-puerts', 'skip-font', 'reset', 'update',
  'follow', 'json', 'save', 'daemon', 'verbose', 'quiet', 'help',
  'no-dev', 'wait', 'new',
])

const COMMAND_HELP = {
  init: [
    '用法：pot-dev init [目录] [--id <游戏ID>] [--name <游戏名>] [--version 0.1.0] [--api-version 0.1] [--plugin game] [--force] [--skip-kits] [--skip-types]',
    '说明：新建 pot 游戏项目并按当前 pot-dev 版本自动下载对应 kits 与 Runner API .d.ts。缺 --id / --name 且在交互终端时进入问答模式。',
    '示例：pot-dev init ./my-game --id pot.my-game --name "My Game"',
  ].join('\n'),
  kits: [
    '用法：pot-dev kits update [游戏目录] [--kits-url <URL>]',
    '说明：按当前 pot-dev 版本从 GitHub Releases 下载/更新官方套件到 <游戏目录>/.pot/kits。',
  ].join('\n'),
  types: [
    '用法：pot-dev types [游戏目录] | pot-dev types update [游戏目录] [--types-url <URL>]',
    '说明：默认生成游戏的 .pot/types.d.ts；加 update 时按当前 pot-dev 版本重新下载 Runner API .d.ts 到 .pot/types。',
  ].join('\n'),
  run: [
    '用法：pot-dev run [游戏目录|.potg|URL] [--port 7788] [--reset] [--no-dev] [--js-debug 9229] [--wait] [--runner-url <URL>] [--runner-path <路径>] [--cache-dir <目录>] [--force]',
    '      pot-dev run install [--force] [--runner-url <URL>]   仅预下载对应版本 Runner 到公共缓存，不启动窗口',
    '      pot-dev run status [--port 7788]                     查看 Runner 公共缓存与运行/连接状态',
    '      pot-dev run stop [--port 7788]                       关闭由 pot-dev run 启动的 Runner 进程',
    '      pot-dev run path                                     输出当前锁定版本 Runner 的可执行文件路径',
    '说明：按当前 pot-dev 版本自动下载并缓存 Runner 到 ~/.pot/runners/<版本>/（跨游戏共享，可用 POT_RUNNER_CACHE 覆盖）。',
    '      默认自动拉起/复用后台 Dev Server，非阻塞启动 Runner 并等待连接就绪后立即返回 JSON；已有 Runner 在线时直接复用并打开目标游戏。',
    '      未传参数且当前目录含 manifest.json 时，默认打开当前目录。',
    '示例：pot-dev run .  |  pot-dev run ./my-game --reset  |  pot-dev run . --js-debug 9229  |  pot-dev run stop',
  ].join('\n'),
  dev: [
    '用法：pot-dev dev [--daemon | start | stop | status] [--port 7788] [--root 目录] [--quiet]',
    '说明：启动或管理 AI ↔ Runner 之间的 Dev Server。',
    '  pot-dev dev --daemon / start  在后台启动（若端口已在运行则直接复用），就绪后立即返回 JSON 并退出（AI/脚本首选）',
    '  pot-dev dev stop              停止指定端口上的 Dev Server',
    '  pot-dev dev status            检查指定端口上的 Dev Server 是否运行',
    '  pot-dev dev                   前台阻塞运行（仅适合人工在独立终端窗口运行）',
  ].join('\n'),
  open: [
    '用法：pot-dev open <游戏目录|.potg|URL> [--reset] [--port 7788]',
    '说明：让已连接的 Runner 打开指定游戏；加 --reset 清空该游戏存档。',
  ].join('\n'),
  restart: [
    '用法：pot-dev restart [--reset] [--port 7788]',
    '说明：冷重启 Runner 当前游戏；默认保留 state，加 --reset 清空 state 与存档。',
  ].join('\n'),
  check: [
    '用法：pot-dev check [游戏目录]',
    '说明：执行试打包、可移植全局对象检查、defineGame 无画面逐状态求值、生成 .pot/types.d.ts 与 tsc 类型检查（不需要 Runner）。',
  ].join('\n'),
  test: [
    '用法：pot-dev test [游戏目录] [测试文件或关键字] [--filter <过滤>] [--verbose] [--update] [--json]',
    '说明：在无画面宿主上运行 tests/*.json（无脚本时跑 300 步冒烟）。',
    '  单个测试：pot-dev test . tests/aim.json  或  pot-dev test tests/aim.json  或  pot-dev test . aim',
    '  终态诊断：加 --verbose 输出终态 flow、完整 vars、实体列表与运行日志；失败时默认附带精简 flow/vars',
    '  更新哈希：加 --update 在断言通过后将新 World 哈希写回测试文件',
  ].join('\n'),
  record: [
    '用法：pot-dev record start [--reset] | pot-dev record stop <文件.json> [--name 名字] | pot-dev record status',
    '说明：在 Runner 中录制玩家操作并保存为 pot-dev test 可回放的 JSON 测试脚本。',
  ].join('\n'),
  blocks: [
    '用法：pot-dev blocks [关键字] [--kit <套件1,套件2>] [--name <名1,名2>] [--dir <游戏目录>] [--json]',
    '说明：列出系统级、套件与游戏自写的积木、预制件、界面标签和内置节点（不需要 Runner）。',
    '  批量查详情：--kit fps,realistic 输出目标套件全部积木/预制件的 props 默认值与 state 字段；--name moveFps,gunFps 按精确名称批量输出 JSON',
  ].join('\n'),
  eject: [
    '用法：pot-dev eject --kit <套件名> [游戏目录]',
    '说明：把官方套件复制到游戏的 src/kits/<套件名>/ 并自动改写 import 路径。',
  ].join('\n'),
  build: '用法：pot-dev build <游戏目录> <输出目录>',
  pack: '用法：pot-dev pack <游戏目录> [输出.potg]',
  web: '用法：pot-dev web <游戏目录> [输出目录]',
  release: [
    '用法：pot-dev release [游戏目录] [--platform win64|macos|android|webgl|ios[,…]] [--unity <Unity路径>] [--out <输出目录>] [--project <Unity工程>] [--repo <本地pot仓库>] [--repo-url <URL>] [--cache-dir <目录>] [--puerts-dir <目录>] [--puerts-version <版本>] [--skip-puerts] [--skip-font] [--force]',
    '      pot-dev release prepare [--force] [--repo <目录>] [--repo-url <URL>] [--puerts-dir <目录>]  仅预下载并准备同版本 pot 仓库与依赖，不触发 Unity 出包',
    '      pot-dev release status [--repo <目录>] [--cache-dir <目录>]                                   查看同版本 pot 仓库缓存与依赖就绪状态',
    '      pot-dev release path [--repo <目录>] [--cache-dir <目录>]                                     输出同版本 pot 仓库缓存路径',
    '说明：自动按当前 pot-dev 版本号下载并缓存对应 tag（v<版本>）的 pot 仓库到 ~/.pot/repos/<版本>/（跨游戏共享，可用 POT_REPO_CACHE 覆盖），',
    '      准备 js 依赖与 Puerts 后转发调用仓库内的 js/devserver/cli.js release 通过本机 Unity -batchmode 出包。',
    '      未传 --out 时默认输出到 <游戏目录>/.pot/release/<平台>/；--platform 缺省时 macOS 为 macos、其他为 win64。',
    '示例：pot-dev release . --platform win64  |  pot-dev release ./my-game --platform macos,ios --unity /Applications/Unity/.../Unity.app',
  ].join('\n'),
  mcp: '用法：pot-dev mcp [--port 7788]',
  status: '用法：pot-dev status [--port 7788]',
  logs: '用法：pot-dev logs [--since <sn>] [--level debug|info|warn|error] [--limit 200] [--follow] [--port 7788]',
  reload: '用法：pot-dev reload <单元名...>',
  eval: [
    '用法：pot-dev eval "<JS代码>" [--port 7788]',
    '说明：在 Runner JS 运行时执行代码。可用变量：runtime、ctx（根上下文）、pot。',
    '注意：单表达式直接返回值；含分号/const 等多语句时必须显式 return（或包在 (() => { ... })() 中），否则返回 null。',
    '示例：pot-dev eval "ctx.world.emitUI(\'start\')"',
  ].join('\n'),
  state: '用法：pot-dev state [keys|get|set|reset] [key] [json]',
  query: '用法：pot-dev query [info|objects|data|cache|modules|world|tree] [unit|筛选|挂载]',
  world: '用法：pot-dev world set <key路径> <补丁JSON> [--mount game] [--save] | world clear [--mount game] [--save] | world list',
  block: '用法：pot-dev block verify <积木名> [--test tests/x.json] [--steps 600] [--tolerance 1e-9]',
  time: [
    '用法：pot-dev time [get | pause | resume | step <帧数> | scale <倍率>] [--port 7788]',
    '说明：控制系统时钟。step <n> 会暂停并精确推进 n 个固定步；在 pause 状态下触发 emitUI/goto 后需配合 time step 1 生效。',
  ].join('\n'),
  input: [
    '用法：',
    '  pot-dev input axis <轴名> <x> <y> [持续帧数]',
    '  pot-dev input key <动作名> [down|up|tap]',
    '  pot-dev input text <文字>    （\\n 为回车、\\b 为退格）',
    '  pot-dev input clear',
    '示例：pot-dev input key fire tap  |  pot-dev input axis move 0 1 30',
  ].join('\n'),
  screenshot: '用法：pot-dev screenshot [输出文件.png] [宽度=640] [--port 7788]',
  perf: '用法：pot-dev perf [秒=3] [--json] [--port 7788]',
  profile: '用法：pot-dev profile [秒=3] [--focus 函数名或文件:行] [--top 25] [--out profile.cpuprofile] [--inspect 9229] [--host IP] [--json]',
}

function parseArgs(argv) {
  const args = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h') {
      flags.help = true
    } else if (a.startsWith('--')) {
      const body = a.slice(2)
      const eq = body.indexOf('=')
      if (eq >= 0) {
        flags[body.slice(0, eq)] = body.slice(eq + 1)
      } else if (BOOLEAN_FLAGS.has(body)) {
        flags[body] = true
      } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        flags[body] = argv[++i]
      } else {
        flags[body] = true
      }
    } else {
      args.push(a)
    }
  }
  return { args, flags }
}

/**
 * 解析 pot-dev test 的位置参数：
 * - `pot-dev test` → dir=cwd, filter=null
 * - `pot-dev test <dir> [filter]` → dir=<dir>, filter=[filter]
 * - `pot-dev test tests/aim.json` → 自动向上定位含 manifest.json 的游戏目录，filter='tests/aim.json'
 */
function resolveTestArgs(args, flags, cwd = process.cwd()) {
  const explicitFilter = flags.filter && flags.filter !== true ? String(flags.filter) : undefined
  if (!args.length) {
    return { dir: path.resolve(cwd, flags.dir ?? '.'), filter: explicitFilter }
  }
  const first = path.resolve(cwd, args[0])
  const looksLikeJsonFile = args[0].endsWith('.json') || (fs.existsSync(first) && fs.statSync(first).isFile())
  if (looksLikeJsonFile && !fs.existsSync(path.join(first, 'manifest.json'))) {
    let cur = path.dirname(first)
    let foundDir = null
    while (true) {
      if (fs.existsSync(path.join(cur, 'manifest.json'))) {
        foundDir = cur
        break
      }
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    return {
      dir: path.resolve(cwd, flags.dir ?? foundDir ?? '.'),
      filter: explicitFilter ?? first,
    }
  }
  return {
    dir: path.resolve(cwd, flags.dir ?? args[0]),
    filter: explicitFilter ?? args[1],
  }
}

function print(value) {
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}

function exitBy(result) {
  print(result)
  process.exitCode = result && result.ok === false ? 1 : 0
}

/** 读 pot-dev test 脚本：先按当前目录找，再按 Runner 正在运行的游戏目录找 */
async function readTestScript(api, file) {
  const candidates = [path.resolve(file)]
  if (!path.isAbsolute(file)) {
    const status = await api.status().catch(() => null)
    const dir = status?.game?.dir
    if (dir) candidates.push(path.resolve(dir, file))
  }
  const hit = candidates.find((f) => fs.existsSync(f))
  if (!hit) throw new Error(`找不到测试脚本 ${file}（找过：${candidates.join('、')}）`)
  return JSON.parse(fs.readFileSync(hit, 'utf8').replace(/^\uFEFF/, ''))
}

function parseValue(text) {
  if (text === undefined) return undefined
  try { return JSON.parse(text) } catch { return text }
}

function formatBriefJson(obj, maxLen = 280) {
  const s = JSON.stringify(obj)
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s
}

async function main() {
  const [command = 'help', ...rest] = process.argv.slice(2)
  const { args, flags } = parseArgs(rest)
  const port = Number(flags.port ?? process.env.POT_PORT ?? 7788)
  const api = client(port)

  if (flags.help && !['help', '--help', '-h'].includes(command)) {
    const canonical = command === 'new' || command === 'create' ? 'init' : command
    if (COMMAND_HELP[canonical]) return print(COMMAND_HELP[canonical])
    const text = fs.readFileSync(__filename, 'utf8')
    const doc = /\/\*\*([\s\S]*?)\*\//.exec(text)[1].replace(/^ \* ?/gm, '')
    return print(doc.trim())
  }

  switch (command) {
    case 'version':
    case '--version':
    case '-v': {
      console.log(require('./package.json').version)
      return
    }
    case 'init':
    case 'new':
    case 'create': {
      const { initGame } = require('./src/init')
      const result = await initGame({
        dir: flags.dir ?? args[0] ?? '.',
        id: flags.id === true ? '' : flags.id,
        name: flags.name === true ? '' : flags.name,
        version: flags.version === true ? undefined : flags.version,
        apiVersion: (flags['api-version'] ?? flags.apiVersion) === true ? undefined : (flags['api-version'] ?? flags.apiVersion),
        plugin: flags.plugin === true ? undefined : flags.plugin,
        force: !!flags.force,
        skipKits: !!flags['skip-kits'],
        kitsUrl: flags['kits-url'] === true ? undefined : flags['kits-url'],
        skipTypes: !!flags['skip-types'],
        typesUrl: flags['types-url'] === true ? undefined : flags['types-url'],
      })
      return exitBy(result)
    }
    case 'kits': {
      const [action = 'update', targetDir] = args
      if (action !== 'update') return exitBy({ ok: false, error: '用法：pot-dev kits update [游戏目录] [--kits-url <URL>]' })
      const gameDir = path.resolve(flags.dir ?? targetDir ?? '.')
      const { downloadKits } = require('./src/kits')
      const { ensureTsconfigBase } = require('./src/builder')
      const res = await downloadKits(path.join(gameDir, '.pot/kits'), {
        kitsUrl: flags['kits-url'] === true ? undefined : flags['kits-url'],
      })
      if (res.ok && fs.existsSync(path.join(gameDir, 'tsconfig.json'))) ensureTsconfigBase(gameDir)
      return exitBy(res)
    }
    case 'run': {
      const { ensureRunner, runRunner, stopRunner, runnerStatus } = require('./src/runner')
      const sub = args[0]
      const strFlag = (k) => (flags[k] === true ? undefined : flags[k])
      const cacheDir = strFlag('cache-dir') ?? strFlag('cacheDir')
      const runnerUrl = strFlag('runner-url') ?? strFlag('runnerUrl')
      const runnerPath = strFlag('runner-path') ?? strFlag('runnerPath')
      if (sub === 'install') {
        return exitBy(await ensureRunner({
          force: !!flags.force,
          cacheDir,
          runnerUrl,
          runnerPath,
          quiet: !!flags.quiet,
        }))
      }
      if (sub === 'stop') {
        return exitBy(await stopRunner({ port, standalone: !!flags['no-dev'] }))
      }
      if (sub === 'status') {
        return exitBy(await runnerStatus({ port, cacheDir }))
      }
      if (sub === 'path') {
        const st = await runnerStatus({ port, cacheDir })
        if (!st.runnerPath) return exitBy({ ok: false, error: `当前平台（${st.platform}）暂无预编译 Runner` })
        console.log(st.runnerPath)
        return
      }
      return exitBy(await runRunner({
        target: sub,
        port,
        root: strFlag('root'),
        noDev: !!flags['no-dev'],
        reset: !!flags.reset,
        jsDebug: flags['js-debug'] ?? flags.jsDebug,
        wait: !!flags.wait,
        newWindow: !!flags.new,
        force: !!flags.force,
        cacheDir,
        runnerUrl,
        runnerPath,
        quiet: !!flags.quiet,
        timeoutMs: strFlag('timeout') ? Number(strFlag('timeout')) : undefined,
        cliPath: __filename,
      }))
    }
    case 'dev': {
      const sub = args[0]
      if (flags.daemon || sub === 'start') {
        const { startDaemon } = require('./src/daemon')
        return exitBy(await startDaemon({ cliPath: __filename, port, root: path.resolve(flags.root ?? '.') }))
      }
      if (sub === 'stop') {
        const { stopDaemon } = require('./src/daemon')
        return exitBy(await stopDaemon(port))
      }
      if (sub === 'status') {
        const { daemonStatus } = require('./src/daemon')
        return exitBy(await daemonStatus(port))
      }
      const { DevServer } = require('./src/server')
      if (sub) console.log('提示：Dev Server 不再需要游戏路径。启动后用 pot-dev open <游戏目录> 让 Runner 打开游戏')
      const server = new DevServer({ root: path.resolve(flags.root ?? '.'), port, quiet: !!flags.quiet })
      server.onShutdown = () => process.exit(0)
      await server.start()
      const stop = () => server.close().finally(() => process.exit(0))
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
      return
    }
    case 'open': {
      if (!args[0]) throw new Error('用法：pot-dev open <游戏目录|.potg|URL> [--reset]')
      const target = /^https?:\/\//i.test(args[0]) ? args[0] : path.resolve(args[0])
      return exitBy(await api.open(target, { reset: !!flags.reset }))
    }
    case 'restart':
      return exitBy(await api.call({ type: 'restart', reset: !!flags.reset }))
    case 'check': {
      const { checkGame } = require('./src/builder')
      return exitBy(await checkGame(path.resolve(args[0] ?? '.')))
    }
    case 'test': {
      const { testGame } = require('./src/gametest')
      const { dir, filter } = resolveTestArgs(args, flags)
      const verbose = !!flags.verbose
      const result = await testGame(dir, { update: !!flags.update, filter, verbose })
      if (flags.json || result.error) return exitBy(result)
      for (const r of result.results) {
        console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.file ? `（${r.file}）` : ''}${r.hash ? `  tick ${r.tick}  hash ${r.hash}` : ''}`)
        for (const f of r.failures) console.log(`     ${f}`)
        if (verbose) {
          if (r.flow !== undefined) console.log(`     flow: ${r.flow}`)
          if (r.vars) console.log(`     vars: ${JSON.stringify(r.vars)}`)
          if (r.entities) {
            console.log(`     entities (${r.entities.length}/${r.entityCount}):`)
            for (const e of r.entities) {
              const label = e.name || e.prefab || `#${e.id}`
              const tags = e.tags?.length ? ` [${e.tags.join(',')}]` : ''
              const bKeys = Object.keys(e.b ?? {})
              console.log(`       #${e.id} ${label}${tags} at=${JSON.stringify(e.pos)} rot=${JSON.stringify(e.rot)}${bKeys.length ? ` b=${JSON.stringify(e.b)}` : ''}`)
            }
          }
          if (r.logs?.length) {
            console.log(`     logs (${r.logs.length}):`)
            for (const l of r.logs) console.log(`       [${l.level}] ${l.text}`)
          }
        } else if (!r.ok && r.vars) {
          console.log(`     终态：flow=${r.flow ?? '?'}  vars=${formatBriefJson(r.vars)}（加 --verbose 查看完整实体与日志）`)
        }
      }
      console.log(result.ok ? `全部通过（${result.results.length}）` : '有失败')
      process.exitCode = result.ok ? 0 : 1
      return
    }
    case 'record': {
      const [action = 'status', file] = args
      if (action === 'start' && flags.reset) {
        const r = await api.call({ type: 'restart', reset: true })
        if (!r.ok) return exitBy(r)
        await new Promise((res) => setTimeout(res, 1500))
      }
      const res = await api.call({ type: 'record', action })
      if (action !== 'stop' || !res.ok) return exitBy(res)
      if (!file) return exitBy({ ok: false, error: '用法：pot-dev record stop <文件.json> [--name 名字]' })
      const script = { name: flags.name ?? path.basename(file, '.json'), steps: res.data.steps, input: res.data.input, expect: res.data.expect }
      const out = path.resolve(file)
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.writeFileSync(out, JSON.stringify(script, null, 2) + '\n', 'utf8')
      return print({ ok: true, file: out, steps: script.steps, inputs: script.input.length })
    }
    case 'types': {
      if (args[0] === 'update') {
        const gameDir = path.resolve(flags.dir ?? args[1] ?? '.')
        const { downloadTypes } = require('./src/types')
        const { ensureTsconfigBase } = require('./src/builder')
        const res = await downloadTypes(path.join(gameDir, '.pot/types'), {
          typesUrl: flags['types-url'] === true ? undefined : flags['types-url'],
        })
        if (res.ok && fs.existsSync(path.join(gameDir, 'tsconfig.json'))) ensureTsconfigBase(gameDir)
        return exitBy(res)
      }
      const { generateGameTypes } = require('./src/builder')
      return exitBy(await generateGameTypes(path.resolve(args[0] ?? '.')))
    }
    case 'blocks': {
      const { listBlocks } = require('./src/headless')
      const dir = path.resolve(flags.dir ?? '.')
      const { game, items } = await listBlocks(dir)
      const splitList = (v) => String(v).split(',').map((s) => s.trim()).filter(Boolean)
      if (flags.name && flags.name !== true) {
        const names = splitList(flags.name)
        const nameSet = new Set(names)
        const found = items.filter((i) => nameSet.has(i.name))
        if (!found.length) return exitBy({ ok: false, error: `没有 ${names.join(', ')}` })
        const missing = names.filter((n) => !found.some((i) => i.name === n))
        if (missing.length) console.error(`提示：未找到 ${missing.join(', ')}`)
        return print(names.length === 1 && found.length === 1 ? found[0] : found)
      }
      if (flags.kit && flags.kit !== true) {
        const kits = splitList(flags.kit).map((s) => s.toLowerCase())
        const kitSet = new Set(kits)
        const hit = items.filter((i) => kitSet.has(String(i.layer).toLowerCase()))
        if (!hit.length) return exitBy({ ok: false, error: `找不到套件：${kits.join(', ')}` })
        if (flags.json) return print(hit)
        const KIND = { block: '积木', prefab: '预制件', ui: '界面', node: '节点', kit: '套件' }
        for (const i of hit) {
          if (i.kind === 'kit') {
            const mark = i.imported ? '（已引入）' : `（未引入：${i.usage}）`
            const req = i.requires?.length ? `  依赖: ${i.requires.join(', ')}` : ''
            console.log(`=== 套件 ${i.name}${mark}：${i.about}${req} ===`)
          } else if (i.kind === 'block') {
            console.log(`[${i.layer}] ${KIND.block} ${i.name}：${i.about}`)
            if (i.props && Object.keys(i.props).length) console.log(`  props: ${JSON.stringify(i.props)}`)
            if (i.state && Object.keys(i.state).length) console.log(`  state: ${JSON.stringify(i.state)}`)
          } else if (i.kind === 'prefab') {
            console.log(`[${i.layer}] ${KIND.prefab} ${i.name}：${i.about}`)
            if (i.tags?.length) console.log(`  tags: ${JSON.stringify(i.tags)}`)
            if (i.blocks && Object.keys(i.blocks).length) console.log(`  blocks: ${JSON.stringify(i.blocks)}`)
          }
        }
        return
      }
      const word = args[0]?.toLowerCase()
      const hit = word ? items.filter((i) => i.name.toLowerCase().includes(word) || String(i.about).toLowerCase().includes(word)) : items
      if (flags.json) return print(hit)
      const KIND = { block: '积木', prefab: '预制件', ui: '界面', node: '节点', kit: '套件' }
      const brief = (i) => {
        if (i.kind === 'kit') return [...i.blocks, ...i.prefabs].join(', ')
        if (i.kind === 'block') return Object.keys(i.props).join(', ')
        if (i.kind === 'prefab') return Object.keys(i.blocks).join(' + ') || '（空）'
        return Object.keys(i.props).filter((k) => !['at', 'w', 'h', 'grow', 'pad', 'hidden'].includes(k)).join(', ')
      }
      console.log(game ? `游戏 ${game}（系统级 + 套件 + 游戏自写）` : '系统级与套件（不在用 defineGame 的游戏目录下）')
      for (const i of hit) {
        const mark = i.kind === 'kit' ? (i.imported ? '（已引入）' : `（未引入：${i.usage}）`) : i.available ? '（未引入）' : ''
        console.log(`[${i.layer}] ${KIND[i.kind]} ${i.name}${mark}：${i.about}${brief(i) ? `  {${brief(i)}}` : ''}`)
      }
      console.log('详情：pot-dev blocks --kit <套件1,套件2>  或  pot-dev blocks --name <名1,名2>')
      return
    }
    case 'eject': {
      if (!flags.kit || flags.kit === true) return exitBy({ ok: false, error: '用法：pot-dev eject --kit <名字> [游戏目录]' })
      return exitBy(require('./src/eject').ejectKit(flags.kit, path.resolve(args[0] ?? '.')))
    }
    case 'build': {
      const { buildRelease } = require('./src/builder')
      if (args.length < 2) throw new Error('用法：pot-dev build <游戏目录> <输出目录>')
      return print(await buildRelease(path.resolve(args[0]), path.resolve(args[1])))
    }
    case 'pack': {
      const { packGame } = require('./src/builder')
      if (args.length < 1) throw new Error('用法：pot-dev pack <游戏目录> [输出文件.potg]')
      return print(await packGame(path.resolve(args[0]), args[1] && path.resolve(args[1])))
    }
    case 'web': {
      const { buildWeb } = require('./src/web')
      if (args.length < 1) throw new Error('用法：pot-dev web <游戏目录> [输出目录]')
      return print(await buildWeb(path.resolve(args[0]), args[1] && path.resolve(args[1])))
    }
    case 'release': {
      const { preparePotRepo, releaseStatus, releaseGameWithPotRepo } = require('./src/release')
      const sub = args[0]
      const strFlag = (k) => (flags[k] === true ? undefined : flags[k])
      const common = {
        force: !!flags.force,
        quiet: !!flags.quiet,
        repo: strFlag('repo'),
        repoUrl: strFlag('repo-url') ?? strFlag('repoUrl'),
        cacheDir: strFlag('cache-dir') ?? strFlag('cacheDir'),
        puertsDir: strFlag('puerts-dir') ?? strFlag('puertsDir'),
        puertsVersion: strFlag('puerts-version') ?? strFlag('puertsVersion'),
        puertsBase: strFlag('puerts-base') ?? strFlag('puertsBase'),
        skipPuerts: !!flags['skip-puerts'],
        skipFont: !!flags['skip-font'],
      }
      if (sub === 'prepare') {
        return exitBy(await preparePotRepo(common))
      }
      if (sub === 'status') {
        return exitBy(releaseStatus(common))
      }
      if (sub === 'path') {
        const st = releaseStatus(common)
        console.log(st.repoDir)
        return
      }
      const res = await releaseGameWithPotRepo({
        ...common,
        gameDir: flags.dir ?? sub ?? '.',
        platform: strFlag('platform'),
        out: strFlag('out'),
        unity: strFlag('unity'),
        project: strFlag('project'),
      })
      if (res.exitCode === undefined) return exitBy(res)
      process.exitCode = res.exitCode
      return
    }
    case 'mcp':
      return require('./src/mcp').runMcp(port)
    case 'status':
      return print(await api.status())
    case 'logs': {
      let since = Number(flags.since ?? 0)
      const show = (logs) => {
        for (const l of logs) {
          console.log(`#${l.sn} [${l.source}] ${l.level}: ${l.text}`)
          since = Math.max(since, l.sn)
        }
      }
      show(await api.logs(since, flags.level, Number(flags.limit ?? 200)))
      if (!flags.follow) return
      for (;;) {
        await new Promise((r) => setTimeout(r, 500))
        show(await api.logs(since, flags.level))
      }
    }
    case 'reload':
      return exitBy(await api.call({ type: 'reload', units: args }))
    case 'eval': {
      const code = args.join(' ').trim()
      if (!code) return exitBy({ ok: false, error: COMMAND_HELP.eval })
      return exitBy(await api.call({ type: 'eval', code }))
    }
    case 'state': {
      const [action = 'keys', key, value] = args
      return exitBy(await api.call({ type: 'state', action, key, value: parseValue(value) }))
    }
    case 'block': {
      const [action, name] = args
      if (action !== 'verify' || !name) return exitBy({ ok: false, error: '用法：pot-dev block verify <积木> [--test tests/x.json] [--steps 600] [--tolerance 1e-9]' })
      const script = flags.test ? await readTestScript(api, flags.test) : null
      return exitBy(await api.call({ type: 'verify', block: name, script, steps: flags.steps, tolerance: flags.tolerance, timeout: 600000 }))
    }
    case 'world': {
      const [action = 'list', p, patch] = args
      const msg = { type: 'world', action, mount: flags.mount, save: !!flags.save }
      if (action === 'set') Object.assign(msg, { path: p, patch: parseValue(patch) })
      if (action === 'clear' && flags.save && !flags.mount) msg.mount = 'game'
      return exitBy(await api.call(msg))
    }
    case 'query':
      return exitBy(await api.call({ type: 'query', what: args[0] ?? 'info', unit: args[1] }))
    case 'plugins':
    case 'leaks':
      return exitBy(await api.call({ type: command }))
    case 'perf': {
      const ms = Math.round(Number(args[0] ?? 3) * 1000)
      const res = await api.call({ type: 'perf', ms, timeout: ms + 20000 })
      if (!res.ok || flags.json) return exitBy(res)
      return print(require('./src/profile').formatPerf(res.data))
    }
    case 'profile': {
      const res = await require('./src/profile').runProfile(api, {
        ms: Math.round(Number(args[0] ?? 3) * 1000),
        out: flags.out, top: flags.top, focus: flags.focus, interval: flags.interval,
        host: flags.host, inspect: flags.inspect, perf: !flags['no-perf'],
      })
      if (!res.ok) return exitBy(res)
      if (flags.json) return exitBy({ ok: true, data: res.data })
      return print(res.text)
    }
    case 'time': {
      const [action = 'get', n] = args
      return exitBy(await api.call({ type: 'time', action, frames: n && +n, value: n && +n }))
    }
    case 'input': {
      const [action, name, a, b, c] = args
      if (action === 'axis') return exitBy(await api.call({ type: 'input', action, name, x: +a, y: +b, frames: c ? +c : 0 }))
      if (action === 'key') return exitBy(await api.call({ type: 'input', action, name, mode: a ?? 'tap' }))
      if (action === 'text') return exitBy(await api.call({ type: 'input', action, text: String(name ?? '').replace(/\\n/g, '\n').replace(/\\b/g, '\b') }))
      if (!action || action === 'clear') return exitBy(await api.call({ type: 'input', action: 'clear' }))
      return exitBy({ ok: false, error: `未知 input 子命令：${action}\n${COMMAND_HELP.input}` })
    }
    case 'screenshot': {
      const out = path.resolve(args[0] ?? 'screenshot.png')
      const res = await api.call({ type: 'screenshot', width: Number(args[1] ?? 640) })
      if (!res.ok) return exitBy(res)
      fs.writeFileSync(out, Buffer.from(res.data.png, 'base64'))
      return print({ ok: true, file: out, width: res.data.width, height: res.data.height })
    }
    case 'help':
    case '--help':
    case '-h': {
      const text = fs.readFileSync(__filename, 'utf8')
      const doc = /\/\*\*([\s\S]*?)\*\//.exec(text)[1].replace(/^ \* ?/gm, '')
      return print(doc.trim())
    }
    default:
      throw new Error(`未知命令：${command}，运行 pot-dev help 查看用法`)
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error?.message ?? String(error))
    process.exit(1)
  })
}

module.exports = { parseArgs, resolveTestArgs, COMMAND_HELP }
