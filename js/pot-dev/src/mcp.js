/**
 * pot MCP（stdio，JSON-RPC 2.0，每行一条消息）。
 * 只是 Dev Server HTTP 接口的薄封装，让 AI 编程工具直接操作运行中的游戏。
 */
const readline = require('readline')
const { client } = require('./client')

const PROTOCOL_VERSION = '2024-11-05'

const tools = [
  { name: 'pot_init', description: '在指定目录创建新的 pot 游戏项目：生成 manifest.json、tsconfig.json、默认 src/plugins/game.tsx 与 data/coins.json，按当前 pot-dev 版本从 GitHub Releases 下载对应版本的 kits 到 .pot/kits 与 Runner API .d.ts 到 .pot/types，并生成 .pot/tsconfig.base.json 与 .pot/types.d.ts', inputSchema: { type: 'object', properties: { dir: { type: 'string', description: '目标游戏目录（默认当前目录）' }, id: { type: 'string', description: '游戏唯一 ID（必填，如 pot.my-game）' }, name: { type: 'string', description: '游戏显示名称（必填）' }, version: { type: 'string', description: '版本号（默认 0.1.0）' }, apiVersion: { type: 'string', description: 'API 版本（默认 0.1）' }, plugin: { type: 'string', description: '入口插件名（默认 game）' }, force: { type: 'boolean' }, skipKits: { type: 'boolean' }, skipTypes: { type: 'boolean' }, kitsUrl: { type: 'string' }, typesUrl: { type: 'string' } }, required: ['id', 'name'] } },
  { name: 'pot_run', description: '管理并启动与当前 pot-dev 版本匹配的预编译 Runner（首次自动下载并缓存到公共目录 ~/.pot/runners/<版本>/，跨游戏复用）。action=start（默认）会自动拉起/复用后台 Dev Server 并运行目标游戏；action=stop 关闭 Runner；action=status 查看缓存与连接状态；action=install 仅预下载缓存', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['start', 'stop', 'status', 'install'], description: '默认 start' }, target: { type: 'string', description: '游戏目录、.potg 文件或 http(s) URL（start 时可选）' }, reset: { type: 'boolean' }, noDev: { type: 'boolean' }, jsDebug: { type: 'number', description: '开启 V8 inspector 端口（如 9229）' }, force: { type: 'boolean' }, runnerUrl: { type: 'string' }, runnerPath: { type: 'string' } } } },
  { name: 'pot_status', description: 'Dev Server 与 Runner 状态：是否连接、Runner 正在运行的游戏（id、来源、单元）、最近一次热重载结果。Runner 自己监听游戏文件并热重载，改完源码后用它或 pot_logs 看结果', inputSchema: { type: 'object', properties: {} } },
  { name: 'pot_logs', description: '读取日志（Runner 日志 + Dev Server 日志，报错栈直接指向 TS 源码行）。用 since 增量读取', inputSchema: { type: 'object', properties: { since: { type: 'number', description: '只返回 sn 大于此值的日志' }, level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'] }, limit: { type: 'number' } } } },
  { name: 'pot_open', description: '让 Runner 打开游戏：本地游戏目录 / .potg 文件（绝对路径或相对 Dev Server root）或 http(s) URL。Runner 自己读取源码、监听变化、热重载。reset=true 清空该游戏存档', inputSchema: { type: 'object', properties: { target: { type: 'string' }, reset: { type: 'boolean' } }, required: ['target'] } },
  { name: 'pot_restart', description: '冷重启当前游戏（重建 JS 环境）。默认保留 state；reset=true 清空 state', inputSchema: { type: 'object', properties: { reset: { type: 'boolean' } } } },
  { name: 'pot_reload', description: '强制热重载指定单元（一般不需要，保存文件后 Runner 会自动重载）', inputSchema: { type: 'object', properties: { units: { type: 'array', items: { type: 'string' } } }, required: ['units'] } },
  { name: 'pot_check', description: '在本机对游戏目录做类型检查 + 试打包（不需要 Runner）。返回错误列表', inputSchema: { type: 'object', properties: { dir: { type: 'string', description: '游戏目录绝对路径' } }, required: ['dir'] } },
  { name: 'pot_web', description: '把游戏构建成网页（index.html + pot-web.js + game.js），静态托管即可在浏览器里玩，不需要 Runner。out 缺省 <游戏目录>/.pot/web', inputSchema: { type: 'object', properties: { dir: { type: 'string', description: '游戏目录绝对路径' }, out: { type: 'string', description: '输出目录' } }, required: ['dir'] } },
  { name: 'pot_eval', description: '在 Runner 的 JS 运行时中执行代码。可用变量：runtime、ctx（根上下文）、pot。表达式直接返回值；多语句请用 return', inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } },
  { name: 'pot_state', description: '读写 state。action: keys | get | set | reset', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['keys', 'get', 'set', 'reset'] }, key: { type: 'string' }, value: {} } } },
  { name: 'pot_blocks', description: '列出积木、预制件、界面标签、内置节点、套件（名字、层、一句话说明、属性及缺省值；套件给出用法与是否已引入，未引入套件里的积木标 available），不需要 Runner。dir 为游戏目录（缺省只列系统级与套件）；kit 按套件名（逗号分隔）过滤；keyword 按名字和说明过滤；name 按精确名（逗号分隔）批量取详情', inputSchema: { type: 'object', properties: { dir: { type: 'string' }, kit: { type: 'string' }, keyword: { type: 'string' }, name: { type: 'string' } } } },
  { name: 'pot_eject', description: '把套件 kits/<kit> 复制进游戏的 src/kits/<kit>/，并把游戏源码里的 @pot/kit/<kit> 改成相对路径；之后副本归游戏所有，可随意改', inputSchema: { type: 'object', properties: { kit: { type: 'string' }, dir: { type: 'string', description: '游戏目录绝对路径' } }, required: ['kit', 'dir'] } },
  { name: 'pot_test', description: '在无画面宿主上跑游戏的 tests/*.json（没有时跑冒烟测试），不需要 Runner。支持 filter（单个脚本路径或关键字）、verbose（输出终态 vars/实体/日志）与 update（写回 World 哈希）', inputSchema: { type: 'object', properties: { dir: { type: 'string' }, filter: { type: 'string', description: '单个测试脚本路径或名称关键字（可选）' }, verbose: { type: 'boolean', description: '是否输出终态 vars、实体列表与日志' }, update: { type: 'boolean' } }, required: ['dir'] } },
  { name: 'pot_record', description: '在 Runner 里录制指令。action: start | stop | status；stop 返回 { steps, input, expect }，可直接存成 tests/*.json', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['start', 'stop', 'status'] } }, required: ['action'] } },
  { name: 'pot_query', description: '查询运行时。what: info（总体）| objects（场景对象，可按 unit 过滤）| data（数据文件依赖）| cache | modules（源码模块依赖图）| world（tick、流程、vars、实体；unit 作为标签或预制件筛选）| tree（场景树视图：key 路径、属性、源位置；unit 作为挂载 id）', inputSchema: { type: 'object', properties: { what: { type: 'string', enum: ['info', 'objects', 'data', 'cache', 'modules', 'world', 'tree'] }, unit: { type: 'string' } } } },
  { name: 'pot_world', description: '运行期按 key 路径改场景属性（写法同标签属性）。action: set（path、patch）| clear | list；mount 缺省 game；save 为真时写进游戏的 data/overrides.json（覆盖层）', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['set', 'clear', 'list'] }, path: { type: 'string' }, patch: { type: 'object' }, mount: { type: 'string' }, save: { type: 'boolean' } }, required: ['action'] } },
  { name: 'pot_block_verify', description: '在 Runner 里用同一段输入分别跑积木的 TS 与原生（C#）实现，逐步比较 World 哈希与积木字段，并给出两种实现的耗时。test 为 pot-dev test 脚本路径（绝对路径或相对游戏目录），没有时零输入；steps 缺省取脚本的 steps 或 600', inputSchema: { type: 'object', properties: { block: { type: 'string' }, test: { type: 'string' }, steps: { type: 'number' }, tolerance: { type: 'number' } }, required: ['block'] } },
  { name: 'pot_plugins', description: '已加载单元及其挂载点', inputSchema: { type: 'object', properties: {} } },
  { name: 'pot_leaks', description: '泄漏检查：最近一次热重载未回收的旧版本、对象数、定时器数', inputSchema: { type: 'object', properties: {} } },
  { name: 'pot_time', description: '控制游戏时间。action: get | pause | resume | step（frames）| scale（value）', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'pause', 'resume', 'step', 'scale'] }, frames: { type: 'number' }, value: { type: 'number' } } } },
  { name: 'pot_input', description: '注入虚拟输入。action: axis（name,x,y,frames 可选）| key（name, mode: down/up/tap）| text（text：键入的文字，\\b 退格、\\n 回车）| clear', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['axis', 'key', 'text', 'clear'] }, name: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, frames: { type: 'number' }, mode: { type: 'string', enum: ['down', 'up', 'tap'] }, text: { type: 'string' } }, required: ['action'] } },
  { name: 'pot_screenshot', description: '截取 Runner 当前画面（PNG）', inputSchema: { type: 'object', properties: { width: { type: 'number', description: '缩放到的宽度，默认 640' } } } },
  { name: 'pot_perf', description: '性能概况：采样 seconds 秒（默认 3）的帧率、帧间隔、JS tick 与其中 UI 提交耗时、tick 之外的时间，附宿主快照（窗口是否激活、帧率上限、vSync、分辨率、画质、gfx 统计、V8 inspector 端口）和判读提示。先用它分清是 JS 还是渲染的问题；窗口未激活时 Runner 会被限速，数据不可比', inputSchema: { type: 'object', properties: { seconds: { type: 'number' } } } },
  { name: 'pot_profile', description: 'JS CPU profile：连 Runner 的 V8 inspector（Runner 需以 -potJsDebug=9229 启动）采样 seconds 秒（默认 3），存 .cpuprofile，返回自身耗时、包含耗时、库内耗时（cordis 代理、vendor、Puerts 胶水）按最近的项目调用方归并，以及同期 pot-dev perf 的每帧毫秒。focus 为函数名或“文件:行”片段时再给出它的调用方与三层调用链', inputSchema: { type: 'object', properties: { seconds: { type: 'number' }, focus: { type: 'string' }, top: { type: 'number' }, out: { type: 'string', description: '.cpuprofile 输出路径，默认当前目录 profile.cpuprofile' }, inspect: { type: 'number', description: 'inspector 端口，默认取 Runner 上报的' }, host: { type: 'string' } } } },
]

async function callTool(api, name, args = {}, port = 7788) {
  switch (name) {
    case 'pot_init': return require('./init').initGame(args)
    case 'pot_run': {
      const runner = require('./runner')
      const action = args.action ?? 'start'
      if (action === 'install') return runner.ensureRunner({ force: !!args.force, runnerUrl: args.runnerUrl, runnerPath: args.runnerPath, quiet: true })
      if (action === 'stop') return runner.stopRunner({ port, standalone: !!args.noDev })
      if (action === 'status') return runner.runnerStatus({ port })
      return runner.runRunner({ target: args.target, port, reset: !!args.reset, noDev: !!args.noDev, jsDebug: args.jsDebug, force: !!args.force, runnerUrl: args.runnerUrl, runnerPath: args.runnerPath, quiet: true })
    }
    case 'pot_status': return api.status()
    case 'pot_logs': return api.logs(args.since ?? 0, args.level, args.limit ?? 200)
    case 'pot_open': return api.open(args.target, { reset: !!args.reset })
    case 'pot_restart': return api.call({ type: 'restart', reset: !!args.reset })
    case 'pot_reload': return api.call({ type: 'reload', units: args.units ?? [] })
    case 'pot_check': return require('./builder').checkGame(args.dir)
    case 'pot_web': {
      const path = require('path')
      const data = await require('./web').buildWeb(path.resolve(args.dir), args.out && path.resolve(args.out))
      return { ok: true, data }
    }
    case 'pot_eval': return api.call({ type: 'eval', code: args.code })
    case 'pot_state': return api.call({ type: 'state', ...args })
    case 'pot_blocks': {
      const { items } = await require('./headless').listBlocks(args.dir ? require('path').resolve(args.dir) : null)
      const word = args.keyword?.toLowerCase()
      const nameSet = args.name ? new Set(String(args.name).split(',').map((s) => s.trim()).filter(Boolean)) : null
      const kitSet = args.kit ? new Set(String(args.kit).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) : null
      return {
        ok: true,
        data: items.filter((i) =>
          (!nameSet || nameSet.has(i.name))
          && (!kitSet || kitSet.has(String(i.layer).toLowerCase()))
          && (!word || i.name.toLowerCase().includes(word) || String(i.about).toLowerCase().includes(word)),
        ),
      }
    }
    case 'pot_eject': return require('./eject').ejectKit(args.kit, require('path').resolve(args.dir))
    case 'pot_test': return require('./gametest').testGame(require('path').resolve(args.dir), { update: !!args.update, filter: args.filter, verbose: !!args.verbose })
    case 'pot_record': return api.call({ type: 'record', action: args.action })
    case 'pot_query': return api.call({ type: 'query', ...args })
    case 'pot_world': return api.call({ type: 'world', ...args })
    case 'pot_block_verify': {
      let script = null
      if (args.test) {
        const path = require('path'), fs = require('fs')
        let file = args.test
        if (!path.isAbsolute(file)) {
          const status = await api.status().catch(() => null)
          if (status?.game?.dir) file = path.resolve(status.game.dir, file)
        }
        script = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      }
      return api.call({ type: 'verify', block: args.block, script, steps: args.steps, tolerance: args.tolerance, timeout: 600000 })
    }
    case 'pot_plugins': return api.call({ type: 'plugins' })
    case 'pot_leaks': return api.call({ type: 'leaks' })
    case 'pot_time': return api.call({ type: 'time', ...args })
    case 'pot_input': return api.call({ type: 'input', ...args })
    case 'pot_screenshot': return api.call({ type: 'screenshot', width: args.width ?? 640 })
    case 'pot_perf': {
      const ms = Math.round(Number(args.seconds ?? 3) * 1000)
      const res = await api.call({ type: 'perf', ms, timeout: ms + 20000 })
      return res.ok ? { ...res, text: require('./profile').formatPerf(res.data) } : res
    }
    case 'pot_profile': return require('./profile').runProfile(api, { ms: Math.round(Number(args.seconds ?? 3) * 1000), focus: args.focus, top: args.top, out: args.out, inspect: args.inspect, host: args.host })
    default: throw new Error(`未知工具：${name}`)
  }
}

function toContent(name, result) {
  if (name === 'pot_screenshot' && result?.ok && result.data?.png) {
    return [{ type: 'image', data: result.data.png, mimeType: 'image/png' }, { type: 'text', text: `${result.data.width}x${result.data.height}` }]
  }
  if ((name === 'pot_perf' || name === 'pot_profile') && result?.ok && result.text) return [{ type: 'text', text: result.text }]
  return [{ type: 'text', text: JSON.stringify(result, null, 2) }]
}

function runMcp(port = 7788) {
  const api = client(port)
  const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', async (line) => {
    if (!line.trim()) return
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }
    const { id, method, params } = msg
    if (id === undefined) return // 通知
    try {
      let result
      switch (method) {
        case 'initialize':
          result = { protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'pot', version: require('../package.json').version } }
          break
        case 'ping':
          result = {}
          break
        case 'tools/list':
          result = { tools }
          break
        case 'tools/call': {
          try {
            const value = await callTool(api, params.name, params.arguments, port)
            result = { content: toContent(params.name, value), isError: value?.ok === false }
          } catch (error) {
            result = { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true }
          }
          break
        }
        default:
          return write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
      }
      write({ jsonrpc: '2.0', id, result })
    } catch (error) {
      write({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error?.message ?? error) } })
    }
  })
}

module.exports = { runMcp, tools, callTool }
