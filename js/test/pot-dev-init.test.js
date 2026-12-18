const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const { createZip, extractZip } = require('../pot-dev/src/zip')
const { initGame } = require('../pot-dev/src/init')
const { checkGame } = require('../pot-dev/src/builder')
const { testGame } = require('../pot-dev/src/gametest')
const { KITS_DIR } = require('../pot-dev/src/paths')
const { buildCoreTypes } = require('../scripts/build-types')
const { stampSkillDir } = require('../scripts/stamp-skill')
const { buildKitsAssetUrl, downloadKits } = require('../pot-dev/src/kits')
const { buildTypesAssetUrl, downloadTypes } = require('../pot-dev/src/types')

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-init-test-'))
  return Promise.resolve().then(() => fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }))
}

function packLocalKitsZip(outFile) {
  const entries = []
  const walk = (sub) => {
    const dir = sub ? path.join(KITS_DIR, sub) : KITS_DIR
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = sub ? `${sub}/${e.name}` : e.name
      if (e.isDirectory()) walk(rel)
      else if (e.isFile()) entries.push({ name: `kits/${rel}`, data: fs.readFileSync(path.join(KITS_DIR, rel)) })
    }
  }
  walk('')
  fs.writeFileSync(outFile, createZip(entries))
  return outFile
}

function packLocalTypesZip(tmpDir, outFile) {
  const typesDir = path.join(tmpDir, 'built-types')
  const count = buildCoreTypes(typesDir)
  assert.ok(count > 10, `生成的 .d.ts 数量过少：${count}`)
  const entries = []
  const walk = (sub) => {
    const dir = sub ? path.join(typesDir, sub) : typesDir
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = sub ? `${sub}/${e.name}` : e.name
      if (e.isDirectory()) walk(rel)
      else if (e.isFile()) entries.push({ name: `types/${rel}`, data: fs.readFileSync(path.join(typesDir, rel)) })
    }
  }
  walk('')
  fs.writeFileSync(outFile, createZip(entries))
  return outFile
}

test('zip createZip / extractZip 支持 stripPrefix 并阻止路径穿越', async () => {
  await withTemp((tmp) => {
    const buf = createZip([
      { name: 'kits/demo/index.ts', data: 'export default 42\n' },
      { name: 'kits/demo/data.json', data: '{"ok":true}\n' },
    ])
    const out = path.join(tmp, 'out')
    const written = extractZip(buf, out, { stripPrefix: 'kits' })
    assert.deepEqual(written.sort(), ['demo/data.json', 'demo/index.ts'])
    assert.equal(fs.readFileSync(path.join(out, 'demo/index.ts'), 'utf8'), 'export default 42\n')

    const bad = createZip([{ name: '../escape.txt', data: 'nope' }])
    assert.throws(() => extractZip(bad, out), /非法路径/)
  })
})

test('pot-dev init 非交互模式缺必填参数会报错，交互模式通过 prompt 收集必填字段', async () => {
  await withTemp(async (tmp) => {
    const noTtyDir = path.join(tmp, 'no-tty')
    const missing = await initGame({ dir: noTtyDir, skipKits: true, skipTypes: true })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /--id/)
    assert.match(missing.error, /--name/)

    const answers = ['', 'bad id!', 'pot.prompt-game', 'Prompt Game']
    const asked = []
    const dir = path.join(tmp, 'prompt-game')
    const res = await initGame({
      dir,
      skipKits: true,
      skipTypes: true,
      prompt: async (q) => {
        asked.push(q)
        return answers.shift() ?? ''
      },
    })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.manifest.id, 'pot.prompt-game')
    assert.equal(res.manifest.name, 'Prompt Game')
    assert.equal(res.manifest.version, '0.1.0')
    assert.equal(res.manifest.apiVersion, '0.1')
    assert.deepEqual(res.manifest.plugins, ['game'])
    assert.ok(asked.length >= 4)

    // 再次初始化不带 force 应拒绝覆盖
    const again = await initGame({ dir, id: 'pot.other', name: 'Other', skipKits: true, skipTypes: true })
    assert.equal(again.ok, false)
    assert.match(again.error, /已存在/)
  })
})

test('pot-dev init 生成完整合法 TS 项目：下载 kits 与 Runner API .d.ts、tsc 零错、IDE 类型可跳转、check 与 test 均通过', async () => {
  await withTemp(async (tmp) => {
    const kitsZip = packLocalKitsZip(path.join(tmp, 'pot-kits-test.zip'))
    const typesZip = packLocalTypesZip(tmp, path.join(tmp, 'pot-types-test.zip'))
    const gameDir = path.join(tmp, 'my-coin-game')
    const res = await initGame({
      dir: gameDir,
      id: 'pot.coin-demo',
      name: 'Coin Demo',
      kitsUrl: kitsZip,
      typesUrl: typesZip,
    })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.kits.source, 'release')
    assert.equal(res.coreTypes.source, 'release')
    assert.ok(fs.existsSync(path.join(gameDir, 'manifest.json')))
    assert.ok(fs.existsSync(path.join(gameDir, 'tsconfig.json')))
    assert.ok(fs.existsSync(path.join(gameDir, 'src/plugins/game.tsx')))
    assert.ok(fs.existsSync(path.join(gameDir, 'data/coins.json')))
    assert.ok(fs.existsSync(path.join(gameDir, '.pot/kits/topdown/index.ts')))
    assert.ok(fs.existsSync(path.join(gameDir, '.pot/types/index.d.ts')))
    assert.ok(fs.existsSync(path.join(gameDir, '.pot/types/.pot-types-meta.json')))
    assert.ok(fs.existsSync(path.join(gameDir, '.pot/tsconfig.base.json')))
    assert.ok(fs.existsSync(path.join(gameDir, '.pot/types.d.ts')))

    const baseCfg = JSON.parse(fs.readFileSync(path.join(gameDir, '.pot/tsconfig.base.json'), 'utf8'))
    assert.deepEqual(baseCfg.compilerOptions.paths['@pot/core'], ['./types/index.d.ts'])
    assert.deepEqual(baseCfg.compilerOptions.paths['@pot/core/jsx-runtime'], ['./types/jsx-runtime.d.ts'])
    assert.deepEqual(baseCfg.compilerOptions.paths['@pot/core/jsx-dev-runtime'], ['./types/jsx-dev-runtime.d.ts'])
    assert.deepEqual(baseCfg.compilerOptions.paths['@pot/kit/*'], ['./kits/*'])
    assert.ok(Array.isArray(baseCfg.compilerOptions.paths.cordis) && baseCfg.compilerOptions.paths.cordis.length === 1)

    // 直接运行 tsc --noEmit 验证独立 TS 项目可编译
    const tsc = require.resolve('typescript/bin/tsc')
    const tscRun = spawnSync(process.execPath, [tsc, '--noEmit', '--pretty', 'false', '-p', gameDir], { encoding: 'utf8' })
    assert.equal(tscRun.status, 0, `${tscRun.stdout}\n${tscRun.stderr}`)

    // 使用 TypeScript Language Service 验证 IDE 类型跳转（defineGame → .pot/types/world/game.d.ts，topdown → .pot/kits/topdown/index.ts）
    const ts = require('typescript')
    const configPath = path.join(gameDir, 'tsconfig.json')
    const read = ts.readConfigFile(configPath, ts.sys.readFile)
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, gameDir)
    const lsHost = {
      getScriptFileNames: () => parsed.fileNames,
      getScriptVersion: () => '1',
      getScriptSnapshot: (f) => (fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined),
      getCurrentDirectory: () => gameDir,
      getCompilationSettings: () => parsed.options,
      getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
    }
    const ls = ts.createLanguageService(lsHost)
    const gameFile = path.join(gameDir, 'src/plugins/game.tsx')
    const srcText = fs.readFileSync(gameFile, 'utf8')
    const posDefineGame = srcText.indexOf('defineGame(')
    const defsCore = ls.getDefinitionAtPosition(gameFile, posDefineGame)
    assert.ok(defsCore && defsCore.length > 0, 'IDE 无法跳转到 defineGame 定义')
    assert.match(defsCore[0].fileName.replace(/\\/g, '/'), /\.pot\/types\/world\/game\.d\.ts$/)

    const posTopdown = srcText.indexOf('topdown', srcText.indexOf('kits:'))
    const defsKit = ls.getDefinitionAtPosition(gameFile, posTopdown)
    assert.ok(defsKit && defsKit.length > 0, 'IDE 无法跳转到 topdown 定义')

    const checkRes = await checkGame(gameDir)
    assert.equal(checkRes.ok, true, JSON.stringify(checkRes))

    const testRes = await testGame(gameDir)
    assert.equal(testRes.ok, true, JSON.stringify(testRes))
  })
})

test('pot-dev CLI 支持 --version 且 parseArgs 不吞布尔开关后的位置参数', () => {
  const { parseArgs } = require('../pot-dev/cli')
  const pkg = require('../pot-dev/package.json')
  const r1 = parseArgs(['--force', 'my-game', '--id', 'pot.a', '--kits-url=https://example.com/a.zip?sig=x=1', '--skip-types'])
  assert.deepEqual(r1.args, ['my-game'])
  assert.equal(r1.flags.force, true)
  assert.equal(r1.flags['skip-types'], true)
  assert.equal(r1.flags.id, 'pot.a')
  assert.equal(r1.flags['kits-url'], 'https://example.com/a.zip?sig=x=1')

  const r2 = parseArgs(['--reset', 'games/demo'])
  assert.deepEqual(r2.args, ['games/demo'])
  assert.equal(r2.flags.reset, true)

  const cliPath = path.resolve(__dirname, '../pot-dev/cli.js')
  for (const arg of ['--version', '-v', 'version']) {
    const out = spawnSync(process.execPath, [cliPath, arg], { encoding: 'utf8' })
    assert.equal(out.status, 0, `${arg}: ${out.stderr}`)
    assert.equal(out.stdout.trim(), pkg.version)
  }
})

test('pot-dev 下载 kits 与 .d.ts 默认严格锁定自身版本号（不请求 releases/latest）', async () => {
  await withTemp(async (tmp) => {
    const pkg = require('../pot-dev/package.json')
    const ver = pkg.version
    const kitsZipBuf = fs.readFileSync(packLocalKitsZip(path.join(tmp, `pot-kits-${ver}.zip`)))
    const typesZipBuf = fs.readFileSync(packLocalTypesZip(tmp, path.join(tmp, `pot-types-${ver}.zip`)))

    const kitsUrlInfo = buildKitsAssetUrl()
    const typesUrlInfo = buildTypesAssetUrl()
    assert.equal(kitsUrlInfo.version, `v${ver}`)
    assert.equal(kitsUrlInfo.url, `https://github.com/chexiongsheng/pot/releases/download/v${ver}/pot-kits-${ver}.zip`)
    assert.equal(typesUrlInfo.version, `v${ver}`)
    assert.equal(typesUrlInfo.url, `https://github.com/chexiongsheng/pot/releases/download/v${ver}/pot-types-${ver}.zip`)

    const requested = []
    const server = http.createServer((req, res) => {
      requested.push(req.url)
      if (req.url === `/releases/download/v${ver}/pot-kits-${ver}.zip`) {
        res.writeHead(200, { 'Content-Type': 'application/zip' })
        return res.end(kitsZipBuf)
      }
      if (req.url === `/releases/download/v${ver}/pot-types-${ver}.zip`) {
        res.writeHead(200, { 'Content-Type': 'application/zip' })
        return res.end(typesZipBuf)
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address()
      const base = `http://127.0.0.1:${port}`
      const kitsDir = path.join(tmp, 'kits-out')
      const typesDir = path.join(tmp, 'types-out')

      const kRes = await downloadKits(kitsDir, { releasesBase: base, fallback: false })
      assert.equal(kRes.ok, true, JSON.stringify(kRes))
      assert.equal(kRes.version, `v${ver}`)
      assert.equal(kRes.url, `${base}/releases/download/v${ver}/pot-kits-${ver}.zip`)

      const tRes = await downloadTypes(typesDir, { releasesBase: base, fallback: false })
      assert.equal(tRes.ok, true, JSON.stringify(tRes))
      assert.equal(tRes.version, `v${ver}`)
      assert.equal(tRes.url, `${base}/releases/download/v${ver}/pot-types-${ver}.zip`)

      assert.deepEqual(requested, [
        `/releases/download/v${ver}/pot-kits-${ver}.zip`,
        `/releases/download/v${ver}/pot-types-${ver}.zip`,
      ])
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

test('stamp-skill.js 按 pot-dev 版本替换 SKILL.md 占位符，且保留游戏 manifest 默认参数 --version 0.1.0', async () => {
  await withTemp((tmp) => {
    const res = stampSkillDir({ outDir: tmp, version: '0.9.5' })
    assert.equal(res.version, '0.9.5')
    assert.ok(res.replacements >= 15, `替换次数偏少：${res.replacements}`)

    const stamped = fs.readFileSync(path.join(res.dir, 'SKILL.md'), 'utf8')
    assert.match(stamped, /锁定版本.*`0\.9\.5`/)
    assert.match(stamped, /npm install -g pot-dev@0\.9\.5/)
    assert.match(stamped, /npx pot-dev@0\.9\.5/)
    assert.match(stamped, /releases\/tag\/v0\.9\.5/)
    assert.match(stamped, /~\/\.pot\/runners\/0\.9\.5\//)
    assert.match(stamped, /--version 0\.1\.0/)
    // 除游戏默认值 --version 0.1.0 外，不应再残留任何 0.1.0 占位符
    const withoutGameDefault = stamped.replace(/--version 0\.1\.0/g, '')
    assert.equal(withoutGameDefault.includes('0.1.0'), false, 'SKILL.md 中仍有未替换的 0.1.0 占位符')

    // 确认模板 manifest.json 的游戏默认版本未被篡改，且原 SKILL.md 未被修改
    const tplManifest = JSON.parse(fs.readFileSync(path.join(res.dir, 'templates/game/manifest.json'), 'utf8'))
    assert.equal(tplManifest.version, '0.1.0')
    const origSkill = fs.readFileSync(path.resolve(__dirname, '../../skills/pot-game-dev/SKILL.md'), 'utf8')
    assert.match(origSkill, /npm install -g pot-dev@0\.1\.0/)
  })
})

test('pot-dev 子命令支持 --help / -h 且 input 未知子命令直接本地报错', () => {
  const cliPath = path.resolve(__dirname, '../pot-dev/cli.js')
  const helpInput = spawnSync(process.execPath, [cliPath, 'input', '--help'], { encoding: 'utf8' })
  assert.equal(helpInput.status, 0, helpInput.stderr)
  assert.match(helpInput.stdout, /input key <动作名>/)

  const helpTest = spawnSync(process.execPath, [cliPath, 'test', '-h'], { encoding: 'utf8' })
  assert.equal(helpTest.status, 0, helpTest.stderr)
  assert.match(helpTest.stdout, /--verbose/)

  const helpDev = spawnSync(process.execPath, [cliPath, 'dev', '--help'], { encoding: 'utf8' })
  assert.equal(helpDev.status, 0, helpDev.stderr)
  assert.match(helpDev.stdout, /--daemon/)

  const badInput = spawnSync(process.execPath, [cliPath, 'input', 'down', 'fire'], { encoding: 'utf8' })
  assert.equal(badInput.status, 1)
  assert.match(badInput.stdout, /未知 input 子命令：down/)
  assert.match(badInput.stdout, /input key <动作名>/)
})

test('pot-dev test 支持 UTF-8 BOM 容错、单文件/关键字过滤、自动推导目录及 --verbose / 失败终态诊断', async () => {
  await withTemp(async (tmp) => {
    const src = path.resolve(__dirname, '../../games/hello-tsx')
    const gameDir = path.join(tmp, 'hello-tsx')
    fs.cpSync(src, gameDir, { recursive: true, filter: (f) => !f.includes(`${path.sep}.pot`) })
    const testsDir = path.join(gameDir, 'tests')
    fs.mkdirSync(testsDir, { recursive: true })

    // 带 UTF-8 BOM 的通过脚本
    const passScript = {
      name: '开始进局（带BOM）',
      steps: 10,
      input: [{ at: 0, emit: 'start' }],
      expect: { flow: 'play', vars: { score: 0 } },
    }
    fs.writeFileSync(path.join(testsDir, '01-start.json'), '\uFEFF' + JSON.stringify(passScript, null, 2), 'utf8')

    // 故意失败的脚本，用于验证失败终态输出与单测过滤
    const failScript = {
      name: '故意失败验证终态',
      steps: 10,
      input: [{ at: 0, emit: 'start' }],
      expect: { flow: 'play', vars: { score: 99 } },
    }
    fs.writeFileSync(path.join(testsDir, '02-fail.json'), JSON.stringify(failScript, null, 2), 'utf8')

    // 1. 按关键字过滤单测 + verbose
    const onlyStart = await testGame(gameDir, { filter: '01-start', verbose: true })
    assert.equal(onlyStart.ok, true, JSON.stringify(onlyStart))
    assert.equal(onlyStart.results.length, 1)
    assert.equal(onlyStart.results[0].flow, 'play')
    assert.equal(onlyStart.results[0].vars.score, 0)
    assert.ok(onlyStart.results[0].entityCount > 0)
    assert.ok(Array.isArray(onlyStart.results[0].entities) && onlyStart.results[0].entities.length > 0)

    // 2. 失败用例即使未开启 verbose 也返回 vars 便于诊断
    const onlyFail = await testGame(gameDir, { filter: '02-fail' })
    assert.equal(onlyFail.ok, false)
    assert.equal(onlyFail.results.length, 1)
    assert.equal(onlyFail.results[0].vars.score, 0)
    assert.equal(onlyFail.results[0].entities, undefined)

    // 3. 过滤词未命中任何脚本应报错而非静默通过
    const miss = await testGame(gameDir, { filter: 'no-such-test' })
    assert.equal(miss.ok, false)
    assert.match(miss.error, /找不到匹配的测试脚本/)

    // 4. resolveTestArgs 支持直接传 tests/01-start.json 自动向上找游戏目录
    const { resolveTestArgs } = require('../pot-dev/cli')
    const resolved = resolveTestArgs(['tests/01-start.json'], {}, gameDir)
    assert.equal(resolved.dir, gameDir)
    assert.equal(resolved.filter, path.join(gameDir, 'tests/01-start.json'))

    // 5. CLI 端到端测试：单测 --verbose 与失败终态打印
    const cliPath = path.resolve(__dirname, '../pot-dev/cli.js')
    const runVerbose = spawnSync(process.execPath, [cliPath, 'test', path.join(testsDir, '01-start.json'), '--verbose'], { encoding: 'utf8' })
    assert.equal(runVerbose.status, 0, `${runVerbose.stdout}\n${runVerbose.stderr}`)
    assert.match(runVerbose.stdout, /flow: play/)
    assert.match(runVerbose.stdout, /entities \(/)

    const runFail = spawnSync(process.execPath, [cliPath, 'test', gameDir, '02-fail'], { encoding: 'utf8' })
    assert.equal(runFail.status, 1)
    assert.match(runFail.stdout, /终态：flow=play/)
  })
})

test('pot-dev dev --daemon / status / stop：后台就绪即返回、支持复用且可优雅关闭', async () => {
  // 先探测一个空闲端口
  const freePort = await new Promise((resolve, reject) => {
    const srv = http.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
    srv.on('error', reject)
  })
  const cliPath = path.resolve(__dirname, '../pot-dev/cli.js')
  const runCli = (args) => {
    const r = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 15000 })
    return { status: r.status, json: JSON.parse(r.stdout), stderr: r.stderr }
  }

  try {
    const started = runCli(['dev', '--daemon', '--port', String(freePort)])
    assert.equal(started.status, 0, started.stderr)
    assert.equal(started.json.ok, true)
    assert.equal(started.json.daemon, true)
    assert.equal(started.json.port, freePort)

    // 再次启动同一端口应直接复用而不报错
    const reused = runCli(['dev', 'start', '--port', String(freePort)])
    assert.equal(reused.status, 0, reused.stderr)
    assert.equal(reused.json.ok, true)
    assert.equal(reused.json.alreadyRunning, true)

    const st = runCli(['dev', 'status', '--port', String(freePort)])
    assert.equal(st.status, 0)
    assert.equal(st.json.running, true)
    assert.equal(typeof st.json.pid, 'number')

    const stopped = runCli(['dev', 'stop', '--port', String(freePort)])
    assert.equal(stopped.status, 0)
    assert.equal(stopped.json.stopped, true)

    const after = runCli(['dev', 'status', '--port', String(freePort)])
    assert.equal(after.status, 0)
    assert.equal(after.json.running, false)
  } finally {
    // 兜底清理，防止测试异常残留后台进程
    spawnSync(process.execPath, [cliPath, 'dev', 'stop', '--port', String(freePort)], { encoding: 'utf8', timeout: 5000 })
  }
})

test('pot-dev dev stop 遇到不支持 /shutdown 且无 pid 的旧版服务时返回 stillRunning=true 而非误报未运行', async () => {
  const { stopDaemon } = require('../pot-dev/src/daemon')
  const srv = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ root: '.', port: 0, runner: { connected: false } }))
    }
    res.writeHead(404)
    res.end(JSON.stringify({ ok: false, error: 'not found' }))
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = srv.address()
    const res = await stopDaemon(port)
    assert.equal(res.ok, false)
    assert.equal(res.stopped, false)
    assert.equal(res.stillRunning, true)
    assert.match(res.error, /仍在运行/)
  } finally {
    await new Promise((resolve) => srv.close(resolve))
  }
})

test('pot-dev blocks 支持 --kit 与逗号分隔 --name 批量输出 props 默认值与 state', () => {
  const cliPath = path.resolve(__dirname, '../pot-dev/cli.js')
  const gameDir = path.resolve(__dirname, '../../games/hello-tsx')

  const byKit = spawnSync(process.execPath, [cliPath, 'blocks', '--dir', gameDir, '--kit', 'fps,realistic'], { encoding: 'utf8' })
  assert.equal(byKit.status, 0, byKit.stderr)
  assert.match(byKit.stdout, /=== 套件 fps/)
  assert.match(byKit.stdout, /\[fps\] 积木 gunFps/)
  assert.match(byKit.stdout, /props:.*"hitscan":"world"/)
  assert.match(byKit.stdout, /state:.*"mag"/)
  assert.match(byKit.stdout, /=== 套件 realistic/)
  assert.match(byKit.stdout, /\[realistic\] 积木 atmosphere/)

  const byNames = spawnSync(process.execPath, [cliPath, 'blocks', '--dir', gameDir, '--name', 'moveFps,gunFps'], { encoding: 'utf8' })
  assert.equal(byNames.status, 0, byNames.stderr)
  const arr = JSON.parse(byNames.stdout)
  assert.equal(Array.isArray(arr), true)
  assert.deepEqual(arr.map((x) => x.name).sort(), ['gunFps', 'moveFps'])
  assert.ok(arr.find((x) => x.name === 'gunFps').props.hitscan === 'world')
})

test('pot-dev run 按自身版本号锁定下载 Runner 到公共缓存，第二次直接复用且支持 --force 重下', async () => {
  const { buildRunnerAssetUrl, ensureRunner, detectRunnerPlatform, META_FILE } = require('../pot-dev/src/runner')
  const pkg = require('../pot-dev/package.json')
  const ver = pkg.version

  // 验证各平台 URL 构造与不支持平台提示
  const winUrl = buildRunnerAssetUrl(ver, undefined, 'win32', 'x64')
  assert.equal(winUrl.version, `v${ver}`)
  assert.equal(winUrl.url, `https://github.com/chexiongsheng/pot/releases/download/v${ver}/PotRunner-${ver}-win64.zip`)
  const macUrl = buildRunnerAssetUrl(ver, undefined, 'darwin', 'arm64')
  assert.equal(macUrl.url, `https://github.com/chexiongsheng/pot/releases/download/v${ver}/PotRunner-${ver}-macos.zip`)
  assert.throws(() => buildRunnerAssetUrl(ver, undefined, 'linux', 'x64'), /暂无预编译 Runner/)

  const plat = detectRunnerPlatform()
  if (!plat) return

  await withTemp(async (tmp) => {
    const cacheDir = path.join(tmp, 'shared-runners')
    const zipBuf = createZip([
      { name: plat.execRel.replace(/\\/g, '/'), data: 'mock-runner-binary' },
      { name: 'README.txt', data: 'ok\n' },
    ])
    const expectedPath = `/releases/download/v${ver}/${plat.assetName(ver)}`
    const requested = []
    const srv = http.createServer((req, res) => {
      requested.push(req.url)
      if (req.url === expectedPath) {
        res.writeHead(200, { 'content-type': 'application/zip' })
        return res.end(zipBuf)
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    try {
      const base = `http://127.0.0.1:${srv.address().port}`
      // 首次下载到公共缓存
      const first = await ensureRunner({ cacheDir, releasesBase: base, quiet: true })
      assert.equal(first.ok, true, JSON.stringify(first))
      assert.equal(first.cached, false)
      assert.equal(first.source, 'release')
      assert.equal(first.version, `v${ver}`)
      assert.ok(fs.existsSync(first.executable))
      assert.ok(fs.existsSync(path.join(first.dir, META_FILE)))
      assert.deepEqual(requested, [expectedPath])

      // 第二次直接命中公共缓存，不发任何 HTTP 请求
      const second = await ensureRunner({ cacheDir, releasesBase: base, quiet: true })
      assert.equal(second.ok, true)
      assert.equal(second.cached, true)
      assert.equal(second.source, 'cache')
      assert.equal(second.executable, first.executable)
      assert.equal(requested.length, 1)

      // force: true 时重新下载
      const forced = await ensureRunner({ cacheDir, releasesBase: base, force: true, quiet: true })
      assert.equal(forced.ok, true)
      assert.equal(forced.cached, false)
      assert.equal(requested.length, 2)
    } finally {
      await new Promise((resolve) => srv.close(resolve))
    }
  })
})

test('pot-dev run 完整生命周期：自动起后台 Dev Server、连上 Runner 立即返回、复用在线 Runner 切游戏、status 与 stop', async () => {
  const { parseArgs } = require('../pot-dev/cli')
  const parsed = parseArgs(['--no-dev', '--reset', 'games/hello-tsx'])
  assert.deepEqual(parsed.args, ['games/hello-tsx'])
  assert.equal(parsed.flags['no-dev'], true)
  assert.equal(parsed.flags.reset, true)

  const cliPath = path.resolve(__dirname, '../pot-dev/cli.js')
  const helpOut = spawnSync(process.execPath, [cliPath, 'run', '--help'], { encoding: 'utf8' })
  assert.equal(helpOut.status, 0, helpOut.stderr)
  assert.match(helpOut.stdout, /pot-dev run install/)
  assert.match(helpOut.stdout, /pot-dev run stop/)

  const freePort = await new Promise((resolve, reject) => {
    const srv = http.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
    srv.on('error', reject)
  })

  await withTemp(async (tmp) => {
    const wsPath = require.resolve('ws')
    const eventsFile = path.join(tmp, 'runner-events.jsonl')
    const mockScript = path.join(tmp, 'mock-runner.js')
    fs.writeFileSync(mockScript, [
      `const fs = require('fs')`,
      `const { WebSocket } = require(${JSON.stringify(wsPath)})`,
      `const args = process.argv.slice(2)`,
      `const serverArg = args.find((a) => a.startsWith('-potServer='))`,
      `const kitsArg = args.find((a) => a.startsWith('-potKits='))`,
      `const openArg = args.find((a) => a.startsWith('-potOpen='))`,
      `const dbgArg = args.find((a) => a.startsWith('-potJsDebug='))`,
      `fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ event: 'start', args, kits: kitsArg?.slice(9), open: openArg?.slice(9), jsDebug: dbgArg?.slice(12) }) + '\\n')`,
      `const ws = new WebSocket(serverArg.slice(11))`,
      `ws.on('open', () => {`,
      `  ws.send(JSON.stringify({ type: 'hello', platform: 'mock', device: 'test', game: openArg ? { id: 'mock.game', dir: openArg.slice(9) } : null }))`,
      `})`,
      `ws.on('message', (raw) => {`,
      `  const msg = JSON.parse(String(raw))`,
      `  fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ event: 'msg', msg }) + '\\n')`,
      `  if (msg.type === 'open') {`,
      `    ws.send(JSON.stringify({ type: 'event', name: 'game', data: { id: 'mock.reopened', dir: msg.target, reset: !!msg.reset } }))`,
      `    ws.send(JSON.stringify({ type: 'result', id: msg.id, ok: true, data: { opened: msg.target, reset: !!msg.reset } }))`,
      `  }`,
      `})`,
      `setInterval(() => {}, 10000)`,
    ].join('\n'), 'utf8')

    let mockExec
    if (process.platform === 'win32') {
      mockExec = path.join(tmp, 'mock-runner.cmd')
      fs.writeFileSync(mockExec, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8')
    } else {
      mockExec = path.join(tmp, 'mock-runner.sh')
      fs.writeFileSync(mockExec, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8')
      fs.chmodSync(mockExec, 0o755)
    }

    const gameDir = path.resolve(__dirname, '../../games/hello-tsx')
    const runCli = (args) => {
      const r = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 20000 })
      return { status: r.status, json: JSON.parse(r.stdout), stderr: r.stderr }
    }

    try {
      // 1. 启动 Runner 并自动拉起后台 Dev Server
      const started = runCli(['run', gameDir, '--port', String(freePort), '--js-debug', '9229', '--runner-path', mockExec, '--quiet'])
      assert.equal(started.status, 0, `${started.stderr}\n${JSON.stringify(started.json)}`)
      assert.equal(started.json.ok, true)
      assert.equal(started.json.connected, true)
      assert.equal(started.json.port, freePort)
      assert.equal(started.json.target, gameDir)
      assert.equal(typeof started.json.pid, 'number')

      // 2. 再次 pot-dev run --reset 应复用在线 Runner 而不是重复拉起新进程
      const reused = runCli(['run', gameDir, '--port', String(freePort), '--reset', '--runner-path', mockExec, '--quiet'])
      assert.equal(reused.status, 0, JSON.stringify(reused.json))
      assert.equal(reused.json.ok, true)
      assert.equal(reused.json.reusedRunner, true)
      assert.equal(reused.json.open.ok, true)
      assert.equal(reused.json.open.data.reset, true)

      const events = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      assert.equal(events.filter((e) => e.event === 'start').length, 1)
      assert.equal(events[0].jsDebug, '9229')
      assert.equal(events[0].kits, KITS_DIR)
      assert.ok(events.some((e) => e.event === 'msg' && e.msg.type === 'open' && e.msg.reset === true))

      // 3. status 检查
      const st = runCli(['run', 'status', '--port', String(freePort)])
      assert.equal(st.status, 0)
      assert.equal(st.json.process.running, true)
      assert.equal(st.json.devServer.runnerConnected, true)

      // 4. stop 关闭 Runner 进程
      const stopped = runCli(['run', 'stop', '--port', String(freePort)])
      assert.equal(stopped.status, 0, JSON.stringify(stopped.json))
      assert.equal(stopped.json.stopped, true)

      const stAfter = runCli(['run', 'status', '--port', String(freePort)])
      assert.equal(stAfter.status, 0)
      assert.equal(stAfter.json.process.running, false)
    } finally {
      spawnSync(process.execPath, [cliPath, 'run', 'stop', '--port', String(freePort)], { encoding: 'utf8', timeout: 5000 })
      spawnSync(process.execPath, [cliPath, 'dev', 'stop', '--port', String(freePort)], { encoding: 'utf8', timeout: 5000 })
    }
  })
})


